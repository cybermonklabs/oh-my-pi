import { type NestedRepoPatch } from "./task-details";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { VcsCommitAuthor, VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	errorMessage,
	type FileLockHandle,
	formatBytes,
	getWorktreeDir,
	isEisdir,
	isEnoent,
	isEnotdir,
	logger,
	Snowflake,
	tryAcquireFileLock,
} from "@oh-my-pi/pi-utils";
import type { SettingValueOf } from "../config/registry";

import { patchSectionPaths, splitPatchSections } from "../utils/git-diff-paths";
import { parseGitBool } from "../utils/git-config";
import { withRepoLock } from "../utils/repo-lock";
import {
	captureSlot,
	confirmSlotReclaimable,
	confirmSlotUnchanged,
	ISOLATION_OWNER_FILE,
	needsNativeTeardown,
	readIsolationOwner,
	releaseIsolationSlotHold,
	takeIsolationSlot,
	writeIsolationOwner,
	writeRetainedBackend,
} from "./isolation-ownership";
import { mapWithConcurrencyLimit } from "./parallel";
import type { cfgIsolationBackend } from "./settings";

const { IsoBackendKind } = natives;

const TASK_ISOLATION_DIR_PREFIX = "t";
const TASK_ISOLATION_DIR_DIGEST_CHARS = 9;
const TASK_ISOLATION_MOUNT_DIR = "m";
const GIT_NETWORK_TIMEOUT_MS = 30 * 60 * 1000;
type IsoBackendKind = natives.IsoBackendKind;
async function diffTreeOrEmpty(repo: VcsGitRepo, base: string, head: string): Promise<string> {
	try {
		return await repo.diffTree(base, head, true);
	} catch (error) {
		if (vcs.isVcsError(error)) return "";
		throw error;
	}
}

/** Baseline state for a single git repository. */
export interface RepoBaseline {
	repoRoot: string;
	headCommit: string;
	staged: string;
	unstaged: string;
	untracked: string[];
	untrackedPatch: string;
}

/** Baseline state for the project, including any nested git repos. */
export interface WorktreeBaseline {
	root: RepoBaseline;
	/** Nested git repos (path relative to root.repoRoot). */
	nested: Array<{ relativePath: string; baseline: RepoBaseline }>;
}

/**
 * The root of the git work tree holding `cwd`, which isolated tasks copy and
 * merge back into.
 *
 * Throws when `cwd` is in a pure Jujutsu workspace, outside any git
 * repository, or in a bare repository's directory — a container whose `.git`
 * is bare and whose work trees live elsewhere — which has no work tree to copy.
 */
export async function getRepoRoot(cwd: string): Promise<string> {
	// Pure-jj check runs first so a jj workspace nested under an unrelated
	// outer Git checkout is rejected at its own root rather than silently
	// mutating the surrounding Git tree behind jj's back.
	if (vcs.isPureJj(cwd)) {
		throw new Error(
			"Isolated task execution requires a Git checkout, but this workspace is pure Jujutsu (`.jj/` without a colocated `.git/`). Run `jj git init --colocate` to add a Git checkout, or set `task.isolation.enabled: false` to disable task isolation.",
		);
	}

	const repo = vcs.git(cwd);
	if (!repo) throw new Error("Git repository not found for isolated task execution.");
	const { repoRoot, gitDir, commonDir } = repo.info();
	// A linked work tree's git dir differs from the common dir; git ignores
	// `core.bare` there, so only the main git dir can be bare.
	if (gitDir === commonDir && parseGitBool(await repo.configGet("core.bare")) === true) {
		// The listing names the bare repository itself too, by its real path, and
		// in git's forward-slash form on Windows; `path.resolve` normalizes both.
		const own = new Set(
			[repoRoot, gitDir, await fs.realpath(repoRoot), await fs.realpath(gitDir)].map(dir => path.resolve(dir)),
		);
		const worktrees = (await repo.worktrees()).map(entry => path.resolve(entry.path)).filter(dir => !own.has(dir));
		const remedy =
			worktrees.length > 0
				? `Start the session in one of its work trees: ${worktrees.join(", ")}`
				: "Add a work tree with `git worktree add` and start the session there";
		throw new Error(
			`Isolated task execution requires a Git work tree, but ${repoRoot} holds the bare repository ${gitDir} (core.bare=true). ${remedy}, or set \`task.isolation.enabled: false\` to disable task isolation.`,
		);
	}
	return repoRoot;
}

const GIT_NO_INDEX_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

export function getGitNoIndexNullPath(): string {
	return GIT_NO_INDEX_NULL_PATH;
}

/** Real path of the git common dir owning `dir`, or `undefined` outside any repo. */
async function realCommonDir(dir: string): Promise<string | undefined> {
	const commonDir = vcs.gitInfo(dir)?.commonDir;
	if (!commonDir) return undefined;
	// git writes realpath'd admin pointers; match them across symlinked
	// prefixes (macOS /var -> /private/var).
	return fs.realpath(commonDir).catch(() => path.resolve(commonDir));
}

/**
 * Find nested git repositories (non-submodule) under `repoRoot`.
 *
 * A directory whose common dir belongs to one of `ownRepos` is a linked
 * worktree of the same repository, not a nested repo, and is skipped with
 * everything under it. A copied isolation carries every in-tree linked
 * worktree (e.g. gitignored `.claude/worktrees/*`) whose `.git` pointer still
 * targets the source checkout's admin dir; baselining each one re-hashes its
 * whole tree against a foreign index and froze the host (#16068).
 */
async function discoverNestedRepos(repoRoot: string, ownRepos: readonly string[]): Promise<string[]> {
	// Get submodule paths so we can exclude them
	const submodulePaths = new Set(await vcs.requireGit(repoRoot).submodulePaths());
	const ownCommonDirs = new Set(
		(await Promise.all(ownRepos.map(realCommonDir))).filter((dir): dir is string => dir !== undefined),
	);

	// Find all .git dirs/files that aren't the root or known submodules
	const result: string[] = [];
	async function walk(dir: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			if (!entry.isDirectory()) continue;
			const full = path.join(dir, entry.name);
			const rel = path.relative(repoRoot, full);
			// Check if this directory is itself a git repo
			const gitDir = path.join(full, ".git");
			let hasGit = false;
			try {
				await fs.access(gitDir);
				hasGit = true;
			} catch {}
			if (hasGit && !submodulePaths.has(rel)) {
				const commonDir = await realCommonDir(full);
				if (commonDir && ownCommonDirs.has(commonDir)) continue;
				result.push(rel);
				// Don't recurse into nested repos — they manage their own tree
				continue;
			}
			await walk(full);
		}
	}
	await walk(repoRoot);
	return result;
}

/**
 * Ceiling on the working-tree content a single repo baseline may buffer in
 * memory. Baseline capture embeds every uncommitted byte — staged/unstaged
 * binary diffs plus a `--no-index` binary diff of each untracked file — into
 * in-memory strings (see {@link captureUntrackedPatch}). A binary diff is
 * ~1.3x the raw bytes, so a multi-GB working tree produces a single string
 * that blows past the engine's string limit and the process's memory, taking
 * the whole host down (issue #8939). `git ls-files --others
 * --exclude-standard` already omits gitignored bulk, so this only trips on
 * pathological non-ignored content; when it does we refuse the isolated spawn
 * with an actionable error instead of trapping the host.
 *
 * The staged and unstaged diffs are rendered under this budget inside the
 * native renderer: `maxInputBytes` refuses before loading blobs past it, and
 * `maxBytes` stops the patch output at it. Output size is unknowable before
 * rendering and can dwarf the working tree itself (index-vs-HEAD of a jj
 * conflict commit exported to git spans every conflict side), so the cap has
 * to stop the renderer rather than measure its output afterwards. The budget
 * bounds content, not RSS: a patch is briefly held twice while it crosses the
 * native boundary, and each nested repo is captured against its own budget.
 */
export const ISOLATION_BASELINE_MAX_CONTENT_BYTES = 1024 * 1024 * 1024;

/**
 * Thrown when a repo's uncommitted content exceeds the isolation-snapshot
 * budget. Surfaced verbatim so the caller can report the real cause
 * (oversized working tree) rather than masking it as a missing git repository.
 *
 * `contentBytes` is the measured total when the untracked stat pass tripped
 * the budget, and `undefined` when a staged or unstaged diff crossed it while
 * rendering — the renderer stops at the cap, so the full size is unknown.
 */
export class IsolationBaselineTooLargeError extends Error {
	constructor(
		readonly repoRoot: string,
		readonly contentBytes: number | undefined,
		readonly budgetBytes: number = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
	) {
		const measured =
			contentBytes === undefined
				? `more than ${formatBytes(budgetBytes)} of uncommitted content`
				: `${formatBytes(contentBytes)} of uncommitted content, over the ${formatBytes(budgetBytes)} isolation-snapshot budget`;
		super(
			`Working tree at ${repoRoot} carries ${measured}. ` +
				`Isolated task snapshots buffer this content in memory, so proceeding would exhaust the host. ` +
				`Commit or gitignore the bulk (untracked files that aren't ignored are the usual culprit), ` +
				`or set \`task.isolation.enabled: false\` to run tasks without isolation.`,
		);
		this.name = "IsolationBaselineTooLargeError";
	}
}

/** Sum untracked entry sizes without following symlinks, skipping entries that vanished. */
async function sumUntrackedBytes(repoRoot: string, untracked: readonly string[]): Promise<number> {
	if (untracked.length === 0) return 0;
	const { results } = await mapWithConcurrencyLimit([...untracked], 16, async entry => {
		try {
			const stat = await fs.lstat(path.join(repoRoot, entry));
			return stat.isFile() ? stat.size : 0;
		} catch {
			return 0;
		}
	});
	return results.reduce((total: number, size) => total + (size ?? 0), 0);
}

async function captureUntrackedPatch(
	repoRoot: string,
	untracked: readonly string[],
	repo: VcsGitRepo = vcs.requireGit(repoRoot),
): Promise<string> {
	if (untracked.length === 0) return "";
	const nullPath = getGitNoIndexNullPath();
	// Bound concurrent native encodes so large untracked sets do not hold every
	// file and binary patch in memory at once.
	const { results: untrackedDiffs } = await mapWithConcurrencyLimit([...untracked], 8, async entry => {
		try {
			return await repo.diffNoIndex(nullPath, entry, true);
		} catch (error) {
			if (vcs.isVcsError(error)) return "";
			throw error;
		}
	});
	return untrackedDiffs.filter((diff): diff is string => !!diff?.trim()).join("\n");
}

/**
 * Capture a repo's pre-spawn baseline: head, staged and unstaged binary diffs,
 * and the untracked-file patch, keeping the buffered content under
 * `budgetBytes`. The two diffs are rendered natively under the remaining
 * budget, so an oversized change set fails inside the renderer instead of
 * after the whole patch is in memory.
 */
async function captureRepoBaseline(repoRoot: string, budgetBytes: number): Promise<RepoBaseline> {
	const repo = vcs.requireGit(repoRoot);
	const headCommit = (await repo.headSha()) ?? "";
	let staged: string;
	let unstaged: string;
	try {
		staged = await repo.diffText({
			binary: true,
			cached: true,
			maxBytes: budgetBytes,
			maxInputBytes: budgetBytes,
		});
		// The renderer's cap and the budget are UTF-8 bytes; a render that
		// succeeded is at most `budgetBytes` of them, so the remainder is never
		// negative.
		const remainingBudget = budgetBytes - Buffer.byteLength(staged);
		unstaged = await repo.diffText({
			binary: true,
			maxBytes: remainingBudget,
			maxInputBytes: remainingBudget,
		});
	} catch (error) {
		if (vcs.isVcsError(error) && error.code === "OutputTooLarge") {
			throw new IsolationBaselineTooLargeError(repoRoot, undefined, budgetBytes);
		}
		throw error;
	}
	const untracked = await repo.lsFiles(true, true);
	// Gate before capturing the untracked patch: that step embeds every
	// untracked byte into one in-memory string, so an oversized tree must be
	// refused here rather than after buffering gigabytes (#8939). Untracked
	// bytes come from stat (no reads); staged/unstaged are already rendered
	// binary diffs, charged at their byte size.
	const untrackedBytes = await sumUntrackedBytes(repoRoot, untracked);
	const contentBytes = untrackedBytes + Buffer.byteLength(staged) + Buffer.byteLength(unstaged);
	if (contentBytes > budgetBytes) {
		throw new IsolationBaselineTooLargeError(repoRoot, contentBytes, budgetBytes);
	}
	const untrackedPatch = await captureUntrackedPatch(repoRoot, untracked, repo);
	return { repoRoot, headCommit, staged, unstaged, untracked, untrackedPatch };
}

interface SyntheticTreeOptions {
	readonly threeWay?: boolean;
}

async function writeSyntheticTree(
	repoDir: string,
	baseTreeish: string,
	patches: readonly string[],
	options: SyntheticTreeOptions = {},
): Promise<string> {
	const tempIndex = path.join(os.tmpdir(), `omp-task-index-${Snowflake.next()}`);
	const repo = vcs.requireGit(repoDir);
	try {
		await repo.readTree(baseTreeish, tempIndex);
		for (const patch of patches) {
			if (!patch.trim()) continue;
			await repo.applyPatch(patch, {
				cached: true,
				indexPath: tempIndex,
				threeWay: options.threeWay,
			});
		}
		return await repo.writeTree(tempIndex);
	} finally {
		await fs.rm(tempIndex, { force: true });
	}
}

/**
 * Capture the baseline of `repoRoot` and every nested repo under it. Each repo
 * baseline may buffer at most `budgetBytes` of uncommitted content (the
 * isolation-snapshot budget, {@link ISOLATION_BASELINE_MAX_CONTENT_BYTES}).
 * Linked worktrees of any repo in `ownRepos` are not nested repos (see
 * {@link discoverNestedRepos}).
 */
export async function captureBaseline(
	repoRoot: string,
	budgetBytes: number = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
	ownRepos: readonly string[] = [repoRoot],
): Promise<WorktreeBaseline> {
	const [root, nestedPaths] = await Promise.all([
		captureRepoBaseline(repoRoot, budgetBytes),
		discoverNestedRepos(repoRoot, ownRepos),
	]);
	const nested = await Promise.all(
		nestedPaths.map(async relativePath => ({
			relativePath,
			baseline: await captureRepoBaseline(path.join(repoRoot, relativePath), budgetBytes),
		})),
	);
	return { root, nested };
}

/**
 * Capture the baseline of a freshly materialised isolation and rebind it to
 * the parent checkout at `repoRoot`.
 *
 * The isolation is a point-in-time copy of the parent's working tree, so its
 * own state is the only exact baseline: a baseline read from the live parent
 * before or after the copy also absorbs whatever other agents or merges wrote
 * in between, and that drift would surface as this task's changes.
 *
 * Copied linked worktrees may point at either the isolation's or the parent's
 * admin dir, so both count as the root repository.
 */
export async function captureIsolationBaseline(
	isolationDir: string,
	repoRoot: string,
	budgetBytes: number = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
): Promise<WorktreeBaseline> {
	const { root, nested } = await captureBaseline(isolationDir, budgetBytes, [isolationDir, repoRoot]);
	return {
		root: { ...root, repoRoot },
		nested: nested.map(({ relativePath, baseline }) => ({
			relativePath,
			baseline: { ...baseline, repoRoot: path.join(repoRoot, relativePath) },
		})),
	};
}

/**
 * The baseline untracked paths that the checkout a delta lands in no longer
 * holds: the path is absent, or a parent component is a regular file (ENOTDIR).
 * Any other lstat error is real and is rethrown. Empty when the delta stays in
 * the checkout it was captured from: there an absent path is the task's own
 * deletion.
 */
async function parentVanishedUntracked(repoDir: string, rb: RepoBaseline): Promise<Set<string>> {
	const vanished = new Set<string>();
	if (repoDir === rb.repoRoot || rb.untracked.length === 0) return vanished;
	await mapWithConcurrencyLimit([...rb.untracked], 16, async entry => {
		try {
			await fs.lstat(path.join(rb.repoRoot, entry));
		} catch (error) {
			if (!isEnoent(error) && !isEnotdir(error)) throw error;
			vanished.add(entry);
		}
	});
	return vanished;
}

/**
 * The vanished paths the task left as the isolation held them at baseline: their
 * section in the current untracked patch equals their baseline section. Those are
 * no change of the task's, so the delta leaves them out. A vanished path the task
 * modified or created keeps its section and lands as a creation.
 */
function unchangedVanished(vanished: ReadonlySet<string>, baselinePatch: string, currentPatch: string): Set<string> {
	if (vanished.size === 0) return new Set();
	const baselineSections = patchSectionsByPath(baselinePatch);
	const currentSections = patchSectionsByPath(currentPatch);
	return new Set([...vanished].filter(file => currentSections.get(file) === baselineSections.get(file)));
}

/**
 * The `diff --git` section of `patch` for each file it touches, keyed by that path.
 * Trailing newlines are dropped: captureUntrackedPatch joins the per-file diffs
 * with a newline, so a section ends in one newline or two depending on whether
 * another file follows it in that patch.
 */
function patchSectionsByPath(patch: string): Map<string, string> {
	const sections = new Map<string, string>();
	for (const section of splitPatchSections(patch)) {
		const body = section.replace(/\n+$/, "");
		for (const file of patchSectionPaths(section)) sections.set(file, body);
	}
	return sections;
}

async function captureRepoDeltaPatch(repoDir: string, rb: RepoBaseline, objectRepoDir = repoDir): Promise<string> {
	const repo = vcs.requireGit(repoDir);
	const objectRepo = objectRepoDir === repoDir ? repo : vcs.requireGit(objectRepoDir);
	const currentHead = (await repo.headSha()) ?? "";
	const currentStaged = await repo.diffText({ binary: true, cached: true });
	const currentUnstaged = await repo.diffText({ binary: true });
	const vanished = await parentVanishedUntracked(repoDir, rb);
	const currentUntracked = await repo.lsFiles(true, true);
	const currentUntrackedPatch = await captureUntrackedPatch(repoDir, currentUntracked, repo);
	const unchanged = unchangedVanished(vanished, rb.untrackedPatch, currentUntrackedPatch);
	const committedPatch =
		currentHead && currentHead !== rb.headCommit ? await diffTreeOrEmpty(repo, rb.headCommit, currentHead) : "";

	const baselineTree = await writeSyntheticTree(objectRepoDir, rb.headCommit, [
		rb.staged,
		rb.unstaged,
		vanished.size === 0 ? rb.untrackedPatch : omitPatchFiles(rb.untrackedPatch, vanished),
	]);
	const currentTree = await writeSyntheticTree(objectRepoDir, rb.headCommit, [
		committedPatch,
		currentStaged,
		currentUnstaged,
		unchanged.size === 0 ? currentUntrackedPatch : omitPatchFiles(currentUntrackedPatch, unchanged),
	]);

	return diffTreeOrEmpty(objectRepo, baselineTree, currentTree);
}

function patchTouchedFiles(patch: string): string[] {
	const files = new Set<string>();
	for (const section of splitPatchSections(patch)) {
		for (const file of patchSectionPaths(section)) files.add(file);
	}
	return [...files];
}

export interface DeltaPatchResult {
	rootPatch: string;
	nestedPatches: NestedRepoPatch[];
}

async function hasGitEntry(dir: string): Promise<boolean> {
	try {
		await fs.lstat(path.join(dir, ".git"));
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

export async function captureDeltaPatch(isolationDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult> {
	// Synthetic tree construction may read a new gitlink commit before the
	// root patch exists. Keep isolation-local objects in the source ODB first;
	// this does not change its refs, HEAD, or index. Submodules added inside
	// the isolation have no source checkout or `modules/<name>` admin dir (a
	// patch apply never creates one), so their objects go to the source root
	// ODB — the only store that survives isolation cleanup.
	const sourceRoot = baseline.root.repoRoot;
	const relativePaths = new Set([
		...(await vcs.requireGit(sourceRoot).submodulePaths()),
		...(await vcs.requireGit(isolationDir).submodulePaths()),
	]);
	for (const relativePath of relativePaths) {
		const isolatedDir = path.join(isolationDir, relativePath);
		const sourceDir = path.join(sourceRoot, relativePath);
		if (!(await hasGitEntry(isolatedDir))) continue;
		await vcs.copyGitObjects(isolatedDir, (await hasGitEntry(sourceDir)) ? sourceDir : sourceRoot);
	}
	const rootPatch = await captureRepoDeltaPatch(isolationDir, baseline.root, baseline.root.repoRoot);
	const nestedPatches: NestedRepoPatch[] = [];

	for (const { relativePath, baseline: nb } of baseline.nested) {
		const nestedDir = path.join(isolationDir, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
		} catch {
			continue;
		}
		const patch = await captureRepoDeltaPatch(nestedDir, nb, nb.repoRoot);
		if (patch.trim()) nestedPatches.push({ relativePath, patch });
	}

	return { rootPatch, nestedPatches };
}

/**
 * The message `generate` writes for `diff`, or `null` when there is no generator or it fails: the message is optional
 * and the commit it names is not, so a failed generator is logged and the caller's fallback message is used.
 */
async function optionalCommitMessage(
	generate: ((diff: string) => Promise<string | null>) | undefined,
	diff: string,
): Promise<string | null> {
	if (!generate) return null;
	try {
		return await generate(diff);
	} catch (error) {
		// A formatter that cannot throw: the generator may reject with any value, and the fallback message must follow.
		let reason: string;
		try {
			reason = String(error);
		} catch {
			reason = "[unprintable thrown value]";
		}
		logger.warn("Isolation commit message generation failed; the fallback message is used", { error: reason });
		return null;
	}
}

/**
 * Apply nested repo patches directly to their working directories after parent merge.
 *
 * Pre-existing dirty state in a nested repo is stashed before the patch is
 * applied and popped back (with `--index` so staged WIP stays staged) after
 * the commit, so unrelated user edits never get folded into the agent's
 * commit. A failing `git stash pop` (e.g. user edits collide with the patched
 * lines) leaves the stash entry intact, emits a `logger.warn`, and is
 * returned to the caller as a human-readable warning string — the agent
 * commit already landed, so this is a partial success the workflow needs to
 * see, not a thrown failure.
 *
 * Returns the collected stash-restore warnings (empty when every nested repo
 * was restored cleanly). Throws when the patch apply itself fails.
 *
 * @param commitMessage Optional async function to generate a commit message from the combined diff.
 *                      If omitted or returns null, falls back to a generic message.
 */
export async function applyNestedPatches(
	repoRoot: string,
	patches: NestedRepoPatch[],
	commitMessage?: (diff: string) => Promise<string | null>,
): Promise<string[]> {
	const warnings: string[] = [];
	// Group patches by target repo to apply all at once and commit
	const byRepo = new Map<string, NestedRepoPatch[]>();
	for (const p of patches) {
		if (!p.patch.trim()) continue;
		const group = byRepo.get(p.relativePath) ?? [];
		group.push(p);
		byRepo.set(p.relativePath, group);
	}

	for (const [relativePath, repoPatches] of byRepo) {
		const nestedDir = path.join(repoRoot, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
		} catch (error) {
			// Skipping the patch would report it applied while nothing holds it but its file: the caller's apply-failure
			// path names that file and keeps it. fs.access rejects with a system Error, so errorMessage cannot throw.
			throw new Error(
				`Nested repo \`${relativePath}\` is not a git repository at ${nestedDir}: ` +
					`its patch was not applied (${errorMessage(error)}).`,
			);
		}
		const combinedDiff = repoPatches.map(p => p.patch).join("\n");
		const touchedFiles = [...new Set(repoPatches.flatMap(p => patchTouchedFiles(p.patch)))];

		// Concurrent merge-backs would interleave stash/apply/commit on the
		// same nested repo and drop each other's edits; serialize per repo.
		await withRepoLock(nestedDir, async () => {
			const repository = vcs.requireGit(nestedDir);
			// Preserve any pre-existing dirty state (tracked + untracked) so we
			// commit only the agent delta, not the user's in-flight work. The
			// label names the stash entry in the warning when it is not restored.
			const stashLabel = `omp-isolation-${Snowflake.next()}`;
			const stashed = (await repository.isDirty()) ? await repository.stashPush(stashLabel) : false;
			try {
				for (const { patch } of repoPatches) {
					await repository.applyPatch(patch, {});
				}
				if (await repository.isDirty()) {
					if (touchedFiles.length === 0) {
						throw new Error(`Nested repo patch for ${relativePath} did not include stageable file paths.`);
					}
					const msg =
						(await optionalCommitMessage(commitMessage, combinedDiff)) ?? "changes from isolated task(s)";
					await repository.stageFiles(touchedFiles);
					await repository.commitCreate(msg, {});
				}
			} finally {
				if (stashed) {
					const restored = await repository.stashTryPop(true).catch(() => false);
					if (!restored) {
						logger.warn("Pre-existing nested-repo dirty state could not be auto-restored", {
							nestedDir,
							stash: stashLabel,
						});
						warnings.push(
							`Pre-existing dirty state in nested repo \`${relativePath}\` could not be auto-restored ` +
								`after the agent commit; stash entry \`${stashLabel}\` preserved ` +
								`(git stash list in \`${nestedDir}\`).`,
						);
					}
				}
			}
		});
	}
	return warnings;
}

// ═══════════════════════════════════════════════════════════════════════════
// Unified isolation lifecycle — picks the best backend via the PAL and
// returns the merged-view path together with the resolved kind.
// ═══════════════════════════════════════════════════════════════════════════

/** User-facing backend names exposed by the `isolation.backend` setting. */
export type IsolationBackendSetting = SettingValueOf<typeof cfgIsolationBackend>;

/**
 * Translate an {@link IsolationBackendSetting} to the native backend hint.
 * `"auto"` returns `undefined`, allowing the PAL resolver to pick.
 */
export function parseIsolationBackend(backend: IsolationBackendSetting): IsoBackendKind | undefined {
	switch (backend) {
		case "auto":
			return undefined;
		case "apfs":
			return IsoBackendKind.Apfs;
		case "btrfs":
			return IsoBackendKind.Btrfs;
		case "zfs":
			return IsoBackendKind.Zfs;
		case "reflink":
			return IsoBackendKind.LinuxReflink;
		case "overlayfs":
			return IsoBackendKind.Overlayfs;
		case "projfs":
			return IsoBackendKind.Projfs;
		case "block-clone":
			return IsoBackendKind.WindowsBlockClone;
		case "rcopy":
			return IsoBackendKind.Rcopy;
	}
}

/** Return the canonical setting label for a resolved native backend. */
export function formatIsolationBackend(backend: IsoBackendKind): Exclude<IsolationBackendSetting, "auto"> {
	switch (backend) {
		case IsoBackendKind.Apfs:
			return "apfs";
		case IsoBackendKind.Btrfs:
			return "btrfs";
		case IsoBackendKind.Zfs:
			return "zfs";
		case IsoBackendKind.LinuxReflink:
			return "reflink";
		case IsoBackendKind.Overlayfs:
			return "overlayfs";
		case IsoBackendKind.Projfs:
			return "projfs";
		case IsoBackendKind.WindowsBlockClone:
			return "block-clone";
		case IsoBackendKind.Rcopy:
			return "rcopy";
	}
}

export interface IsolationHandle {
	/** Merged view materialised by the backend; pass this to the task. */
	mergedDir: string;
	/** Backend the PAL actually used. */
	backend: IsoBackendKind;
	/** True when the resolver downgraded from `preferred` to `backend`. */
	fellBack: boolean;
	/** Optional reason associated with `fellBack`. */
	fallbackReason: string | null;
}

/**
 * Materialise `merged` for a single task. `preferred` is a hint — when
 * its prerequisites are missing the PAL silently falls back, and the
 * caller learns about that through `IsolationHandle.fellBack` +
 * `fallbackReason`.
 */

/**
 * Deterministic task-isolation dir of one run (`repoRoot` + agent id) under the
 * worktrees dir: it holds the owner marker and either the native `m` mount or
 * the record of an ovnfs checkout (see `./ovnfs`).
 */
export function taskIsolationBaseDir(repoRoot: string, id: string): string {
	const key = `${path.resolve(repoRoot)}\0${id}`;
	const digest = Bun.hash(key).toString(16).padStart(16, "0").slice(-TASK_ISOLATION_DIR_DIGEST_CHARS);
	return getWorktreeDir(`${TASK_ISOLATION_DIR_PREFIX}${digest}`);
}

/** The names {@link taskIsolationBaseDir} gives; only a dir with such a name is a slot a run takes the lease of. */
const TASK_ISOLATION_SLOT_NAME = new RegExp(
	`^${TASK_ISOLATION_DIR_PREFIX}[0-9a-f]{${TASK_ISOLATION_DIR_DIGEST_CHARS}}$`,
);

/** Whether `dir` is named as a run's slot ({@link taskIsolationBaseDir}), whose lease a run takes as it opens. */
export function isTaskIsolationSlot(dir: string): boolean {
	return TASK_ISOLATION_SLOT_NAME.test(path.basename(dir));
}

/**
 * Submodule pointers in copied checkouts may target the source admin directory
 * or one under the root `.git` that detach removes. Materialize missing trees
 * from parents down, then detach admin state from leaves up.
 */
async function detachSubmodules(sourceRoot: string, isolationRoot: string): Promise<void> {
	const paths = await vcs.requireGit(sourceRoot).submodulePaths();
	const initialized: Array<{ sourceDir: string; isolatedDir: string; isFile: boolean }> = [];
	for (const relativePath of paths) {
		const sourceDir = path.join(sourceRoot, relativePath);
		const isolatedDir = path.join(isolationRoot, relativePath);
		try {
			await fs.lstat(path.join(sourceDir, ".git"));
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		let isolatedEntry;
		try {
			isolatedEntry = await fs.lstat(path.join(isolatedDir, ".git"));
		} catch (error) {
			if (!isEnoent(error)) throw error;
			// `git worktree add` (rcopy) checks out gitlinks but not their trees.
			await fs.cp(sourceDir, isolatedDir, { recursive: true });
			isolatedEntry = await fs.lstat(path.join(isolatedDir, ".git"));
		}
		initialized.push({ sourceDir, isolatedDir, isFile: isolatedEntry.isFile() });
	}
	for (const { sourceDir, isolatedDir, isFile } of initialized.reverse()) {
		if (!isFile) continue;
		const info = vcs.requireGit(sourceDir).info();
		// A relative pointer into the copied root `.git/modules` becomes
		// dangling after root detach; read from the source until detached.
		await fs.writeFile(path.join(isolatedDir, ".git"), `gitdir: ${info.gitDir}\n`);
		await vcs.detachGitDir(isolatedDir, info.commonDir);
	}
}

/**
 * The lock that the rcopy starts of one repository take, a file beside its git common dir. Each start registers its
 * tree with `git worktree add` (in `isoStart`), then deletes that registration again (`detachGitDir`), and git takes
 * no lock there: an add that reads a registration another add is still writing, or one a detach is deleting, dies
 * (`fatal: failed to read .git/worktrees/m/commondir: Success`), and its subagent never starts.
 *
 * Limits: git commands that are not omp's, and older omp builds, take no lock; the one retry is the only defence
 * there. omp's native adds outside isolation (`omp worktree add`, a PR checkout) take no lock either. The lock covers
 * the whole checkout, so rcopy starts of one repository run one at a time. A hook that starts an isolated run of the
 * same repository from inside a locked start (a `post-checkout` hook the add runs) waits for the lock, until that
 * run's abort signal stops it; a caller with no signal waits as long as the holder lives. A native lock on
 * registrations in another file does not exclude this one. `detachGitDir` reads the registration, deletes the tree's
 * `.git`, then deletes the registration it read: an outside `git worktree prune` and `git worktree add` between those
 * steps can give that name to another tree, and the detach deletes it. It also leaves a registration whose `gitdir`
 * is relative (`worktree.useRelativePaths`) in place; a later rcopy start at that path can then fail (`missing but
 * already registered worktree`) until a `git worktree prune`.
 */
const ISOLATED_START_LOCK = "omp-isolated-start";
/** How long a start waits before it tries {@link ISOLATED_START_LOCK} again while another start holds it. */
const ISOLATED_START_LOCK_POLL_MS = 50;

/** Take the rcopy start lock of the repository whose git common dir is `commonDir`, as soon as no start holds it. */
async function takeIsolatedStartLock(commonDir: string, signal: AbortSignal | undefined): Promise<FileLockHandle> {
	const file = path.join(commonDir, ISOLATED_START_LOCK);
	for (;;) {
		signal?.throwIfAborted();
		let lock: FileLockHandle | null;
		try {
			lock = tryAcquireFileLock(file, { removeOnRelease: true });
		} catch (err) {
			throw new Error(`isolation failed: could not take the isolated-start lock ${file}.lock: ${errorMessage(err)}`);
		}
		if (lock) return lock;
		await scheduler.wait(ISOLATED_START_LOCK_POLL_MS, { signal });
	}
}

/** Let go of the rcopy start lock; a lock file that could not be removed reads as not held, and is logged. */
function releaseIsolatedStartLock(lock: FileLockHandle, commonDir: string): void {
	try {
		lock.release();
	} catch (err) {
		logger.warn("isolation: the isolated-start lock is let go, but its lock file could not be removed", {
			commonDir,
			error: errorMessage(err),
		});
	}
}

/** An rcopy start whose worktree registration went, or names another tree, once `git worktree add` returned. */
class WorktreeRegistrationLost extends Error {}

/**
 * The error of the native rcopy start's own registration check (`check_registration`, crates/iso/src/rcopy.rs): its
 * `git worktree add` exited 0, but the registration went, or names another tree. That check runs right after the add,
 * under the native registration lock, and again once the tree is checked out, so it fails the start before
 * {@link checkWorktreeRegistration} reads the tree.
 */
const NATIVE_REGISTRATION_LOST = /^WorktreeRegistrationLost: /;

/**
 * Whether rcopy's `git worktree add` died on a registration that another git command was writing or deleting. The
 * add's own stderr (rcopy reports it as `git worktree add (exit <code>): <stderr>`) has a line of git's own that says
 * so: it failed to read the `commondir`, `gitdir` or `HEAD` of a registration
 * (`fatal: failed to read <path>: <error>`), or a registration, or a file in one, is missing
 * (`fatal: <text> '<path>': No such file or directory`, or the path bare after `fatal: `). The path is
 * `<commonDir>/worktrees/<id>…` as git spells the common dir: from the checkout (`.git`), or absolute, given or real.
 * A wrong answer either way costs little, so the match stays simple. A false positive, such as a registration whose
 * `commondir` stays unreadable, costs one more start: the cleanup removes only this run's own tree, never another
 * tree's registration, and a second failure surfaces unchanged. A race that git reports otherwise, such as a lost
 * registration that first shows as a failed `git apply` of the source's staged changes, is not retried: the start
 * fails as it does without the retry. git's errno does not reach here, only its stderr, so there is no other key.
 */
async function isRegistrationRace(message: string, repoRoot: string, commonDir: string): Promise<boolean> {
	const stderr = /^git worktree add \(exit [^)]*\): ([\s\S]*)$/.exec(message)?.[1];
	if (stderr === undefined) return false;
	// Windows paths as git prints them: forward slashes, and `\\?\D:\…` as `D:/…`, `\\?\UNC\server\…` as `//server/…`.
	// Other verbatim paths (`\\?\Volume{…}\…`) keep their prefix, so they never match.
	const plain = (text: string) =>
		process.platform === "win32"
			? text.replaceAll("\\", "/").replace(/\/\/\?\/(?:([a-z]:)|unc\/)/gi, (_, drive?: string) => drive ?? "//")
			: text;
	const [realRoot, realCommon] = await Promise.all(
		[repoRoot, commonDir].map(dir => fs.realpath(dir).catch(() => dir)),
	);
	const spellings = new Set(
		[path.relative(repoRoot, commonDir), path.relative(realRoot, realCommon), commonDir, realCommon]
			.filter(dir => dir !== "")
			.map(dir => `${RegExp.escape(plain(dir).replace(/\/+$/, ""))}/worktrees/`),
	);
	const text = plain(stderr);
	const named = (...names: (string | undefined)[]) => names.every(name => name !== "." && name !== "..");
	for (const registrations of spellings) {
		const unread = new RegExp(
			`^(?:fatal|error): failed to read ${registrations}([^/\\n]+)/(?:commondir|gitdir|HEAD): `,
			"gm",
		);
		// The path is bare right after the prefix, or quoted after a space: `\1` closes the quote if one opened.
		const missing = new RegExp(
			`^(?:fatal|error): (?:[^'\\n]* (')|)${registrations}([^/\\n']+)(?:/([^/\\n']+))?\\1: No such file or directory\\r?$`,
			"gm",
		);
		for (const [, id] of text.matchAll(unread)) if (named(id)) return true;
		for (const [, , id, name] of text.matchAll(missing)) if (named(id, name)) return true;
	}
	return false;
}

/** Whether `a` and `b` name one file: by real path, else by device and inode. */
async function namesOneFile(a: string, b: string): Promise<boolean> {
	const [realA, realB] = await Promise.all([a, b].map(file => fs.realpath(file).catch(() => undefined)));
	if (realA !== undefined && realA === realB) return true;
	const [statA, statB] = await Promise.all([a, b].map(file => fs.stat(file, { bigint: true }).catch(() => undefined)));
	return (
		statA !== undefined &&
		statB !== undefined &&
		statA.ino !== 0n &&
		statA.dev === statB.dev &&
		statA.ino === statB.ino
	);
}

/** `target` as git reads it from a file in `dir`: a relative path from the real path of `dir`. */
async function resolveFrom(dir: string, target: string): Promise<string> {
	return path.isAbsolute(target) ? target : path.resolve(await fs.realpath(dir), target);
}

/**
 * Check that the tree `git worktree add` made at `tree` is registered as itself: its `.git` file names a registration
 * (`gitdir: <admin>`), and that registration's `gitdir` names `<tree>/.git` back. Git's add exits 0 when a
 * `git worktree prune` took the registration while the add ran, or another add then took its name; the tree would then
 * read another tree's HEAD and index, or none.
 */
async function checkWorktreeRegistration(tree: string): Promise<void> {
	const entry = path.join(tree, ".git");
	const lost = (what: string) =>
		new WorktreeRegistrationLost(
			`isolation failed: the rcopy start of ${tree} lost its worktree registration: ${what}`,
		);
	let pointer: string;
	try {
		pointer = (await fs.readFile(entry, "utf8")).trim();
	} catch (err) {
		if (isEnoent(err)) throw lost(`${entry} is gone`);
		if (isEisdir(err)) throw lost(`${entry} is a dir, not a registration's link`);
		throw err;
	}
	if (!pointer.startsWith("gitdir:")) throw lost(`${entry} names no registration`);
	const admin = await resolveFrom(tree, pointer.slice("gitdir:".length).trim());
	let back: string;
	try {
		back = await resolveFrom(admin, (await fs.readFile(path.join(admin, "gitdir"), "utf8")).trim());
	} catch (err) {
		if (!isEnoent(err) && !isEnotdir(err)) throw err;
		throw lost(`the registration ${admin} is gone`);
	}
	if (!(await namesOneFile(back, entry))) throw lost(`the registration ${admin} names ${back}, another tree`);
}

/**
 * Materialise `mergedDir` from `repoRoot` with the backend `candidate`, and sever its git metadata from the source
 * checkout. An rcopy start runs under the repository's start lock ({@link ISOLATED_START_LOCK}), checks the
 * registration its add made ({@link checkWorktreeRegistration}), and starts once more when its add died on a
 * registration race or its registration was lost; the cleanup before that removes only the tree it made.
 */
async function startIsolation(
	candidate: IsoBackendKind,
	repoRoot: string,
	mergedDir: string,
	sourceCommonDir: string,
	signal: AbortSignal | undefined,
): Promise<void> {
	const lock = candidate === IsoBackendKind.Rcopy ? await takeIsolatedStartLock(sourceCommonDir, signal) : undefined;
	try {
		for (let attempt = 1; ; attempt++) {
			let started = false;
			try {
				await natives.isoStart(candidate, repoRoot, mergedDir);
				started = true;
				if (candidate === IsoBackendKind.Rcopy) await checkWorktreeRegistration(mergedDir);
				break;
			} catch (err) {
				const message = errorMessage(err);
				const lost =
					err instanceof WorktreeRegistrationLost ||
					(!started &&
						candidate === IsoBackendKind.Rcopy &&
						(NATIVE_REGISTRATION_LOST.test(message) ||
							(await isRegistrationRace(message, repoRoot, sourceCommonDir))));
				if (candidate !== IsoBackendKind.Rcopy || !lost || attempt > 1) throw err;
				logger.warn("isolation: an rcopy start lost its worktree registration; it starts once more", {
					mergedDir,
					error: message,
				});
				// The tree this start made. A registration it lost stays: it may name another tree.
				await fs.rm(mergedDir, { recursive: true, force: true });
			}
		}
		// Sever the isolation's git metadata from the source checkout. Copy
		// backends duplicate `repoRoot`'s `.git` verbatim — a linked-worktree
		// pointer file (or the rcopy `git worktree add` registration) leaves
		// the isolation sharing the source's HEAD/index/ref namespace, so a
		// task's git operations would mutate the parent checkout and stack
		// parallel task branches. Detaching gives each isolation a private,
		// frozen repo that still borrows the source object DB via alternates.
		await detachSubmodules(repoRoot, mergedDir);
		await vcs.detachGitDir(mergedDir, sourceCommonDir);
	} finally {
		if (lock) releaseIsolatedStartLock(lock, sourceCommonDir);
	}
}

export async function ensureIsolation(
	baseCwd: string,
	id: string,
	preferred?: IsoBackendKind,
	signal?: AbortSignal,
): Promise<IsolationHandle> {
	const repoRoot = await getRepoRoot(baseCwd);
	const sourceCommonDir = vcs.requireGit(repoRoot).info().commonDir;
	const baseDir = taskIsolationBaseDir(repoRoot, id);
	const mergedDir = path.join(baseDir, TASK_ISOLATION_MOUNT_DIR);
	const resolution = await natives.isoResolve(preferred ?? null);
	const candidates = resolution.candidates.length > 0 ? resolution.candidates : [resolution.kind];
	let fallbackReason = resolution.reason ?? null;

	// The slot's lease is this run's from before it looks at the slot until its workspace is torn down or retained:
	// a slot another run still works in holds that run's mount and its files, and this run takes none of it.
	const hold = await takeIsolationSlot(baseDir, id);
	let opened = false;
	try {
		await reclaimNativeSlot(baseDir, id);
		for (const candidate of candidates) {
			// Claim ownership before the backend materialises `m`. Backends only
			// create/replace `mergedDir` (and overlay upper/work), never the base
			// dir, so the marker survives `isoStart` — and a concurrent
			// `omp worktree clear` never sees this sandbox without a live owner,
			// even while a large clone is still in progress.
			await fs.mkdir(baseDir, { recursive: true });
			await writeIsolationOwner(baseDir, id);
			try {
				await startIsolation(candidate, repoRoot, mergedDir, sourceCommonDir, signal);
				// The slot is this run's while its workspace stands: another run with this id is refused it.
				hold.markOpen();
				opened = true;
				return {
					mergedDir,
					backend: candidate,
					fellBack: candidate !== resolution.kind || resolution.fellBack,
					fallbackReason,
				};
			} catch (err) {
				// The dir this run made itself, under the slot's lease.
				await fs.rm(baseDir, { recursive: true, force: true });
				const message = errorMessage(err);
				if (!natives.isoIsUnavailableError(message)) {
					throw err;
				}
				fallbackReason ??= message;
			}
		}
	} finally {
		if (!opened) hold.release();
	}

	throw new Error(fallbackReason ?? "No isolation backend is available.");
}

/**
 * Empty the slot `baseDir`, whose lease the run of agent `id` holds, of what a run that no longer holds it left: a run
 * that died, or an earlier run of this process. The slot is read first, and its marker judged as read
 * ({@link confirmSlotReclaimable}): one that names another process that runs, or one this process cannot judge (another
 * PID namespace's, or an older build's that names none), refuses the slot before anything is removed, as does a
 * marker that appeared or changed since that read: that process writes there without the lease. The removal acts only
 * on what the run read ({@link confirmSlotUnchanged}), and is reported with the slot and the agent id that left it.
 */
async function reclaimNativeSlot(baseDir: string, id: string): Promise<void> {
	const present = await fs.stat(baseDir).then(
		() => true,
		(err: unknown) => {
			if (isEnoent(err)) return false;
			throw err;
		},
	);
	if (!present) return;
	const captured = await captureSlot(baseDir, [ISOLATION_OWNER_FILE]);
	await confirmSlotReclaimable(baseDir, id, captured);
	const owner = await readIsolationOwner(path.join(baseDir, ISOLATION_OWNER_FILE));
	logger.warn("reclaiming an isolation slot a run left behind; its workspace is removed", {
		dir: baseDir,
		agentId: id,
		...(owner === undefined ? {} : { ownerId: owner.id, ownerPid: owner.pid }),
	});
	await confirmSlotUnchanged(baseDir, id, captured, "remove");
	await fs.rm(baseDir, { recursive: true, force: true });
}

/**
 * Tear down a handle returned by {@link ensureIsolation}. When native teardown fails for a mount or
 * subvolume backend, the workspace is kept with a retained-backend sidecar (recursive `rm` would
 * traverse the live mount); `omp worktree clear` retries the teardown later.
 */
export async function cleanupIsolation(handle: IsolationHandle): Promise<void> {
	const baseDir = path.dirname(handle.mergedDir);
	try {
		try {
			await natives.isoStop(handle.backend, handle.mergedDir);
		} catch (err) {
			const retain = needsNativeTeardown(handle.backend);
			logger.warn("isolation backend stop failed during cleanup", {
				backend: handle.backend,
				mergedDir: handle.mergedDir,
				error: err instanceof Error ? err.message : String(err),
				retained: retain,
			});
			if (retain) {
				try {
					await writeRetainedBackend(baseDir, handle.backend);
				} catch (writeErr) {
					logger.warn("retained-backend record write failed; unmount the workspace manually", {
						mergedDir: handle.mergedDir,
						error: writeErr instanceof Error ? writeErr.message : String(writeErr),
					});
				}
				return;
			}
		}
		await fs.rm(baseDir, { recursive: true, force: true });
	} finally {
		// This run is done with the slot, whether its workspace went or stays for `omp worktree clear`.
		releaseIsolationSlotHold(baseDir);
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Branch-mode isolation
// ═══════════════════════════════════════════════════════════════════════════

export interface CommitToBranchResult {
	branchName?: string;
	/** Root delta the branch was built from; lets callers detect whether a later capture changed anything. */
	rootPatch: string;
	nestedPatches: NestedRepoPatch[];
	/**
	 * SHA of the parent-repo commit the task branch was created on top of, so
	 * {@link mergeTaskBranches} can cherry-pick the range `baseSha..branchName`
	 * and preserve every agent commit's message and author.
	 */
	baseSha?: string;
}

function baselineHasRootWip(baseline: RepoBaseline): boolean {
	return !!(baseline.staged.trim() || baseline.unstaged.trim() || baseline.untrackedPatch.trim());
}

/**
 * Baseline WIP context needed to safely apply a delta patch whose hunks were
 * captured against `HEAD + WIP` (see {@link captureRepoDeltaPatch}). Passed
 * whenever {@link baselineHasRootWip} is true so {@link patchTree} can replay
 * the WIP first, then rewind WIP-only files after applying the delta.
 */
interface BaselineWipContext {
	readonly staged: string;
	readonly unstaged: string;
	readonly untrackedPatch: string;
}

function collectWipPatches(wip: BaselineWipContext | undefined): string[] {
	if (!wip) return [];
	return [wip.staged, wip.unstaged, wip.untrackedPatch].filter(p => p.trim());
}

/** Keep only the `diff --git` sections of `patch` that touch one of `files`. */
function filterPatchFiles(patch: string, files: ReadonlySet<string>): string {
	return splitPatchSections(patch)
		.filter(section => patchSectionPaths(section).some(file => files.has(file)))
		.join("");
}

/** Drop the `diff --git` sections of `patch` that touch one of `files`. */
function omitPatchFiles(patch: string, files: ReadonlySet<string>): string {
	return splitPatchSections(patch)
		.filter(section => !patchSectionPaths(section).some(file => files.has(file)))
		.join("");
}

/**
 * Resolve the tree `parentSha + patchText` in `repoDir` through a temporary
 * index — no checkout, so nothing lingers on disk if the process dies.
 *
 * Tries the two clean paths first; both yield an agent-only tree:
 *   1. Plain apply — works when the WIP context matches the parent.
 *   2. `--3way` — works when the WIP-side blob is tracked and in the ODB
 *      (captureDeltaPatch seeded it while writing the synthetic baseline
 *      tree); the 3-way merge subtracts the WIP.
 *
 * If both fail (untracked WIP files, staged-new WIP files, or overlap that
 * --3way can't resolve — see #4136), replay the WIP first so the delta's
 * context lines match, then rewind WIP-only files to the parent. Files touched
 * by BOTH WIP and delta keep their combined state; merge-back reconciles the
 * WIP side because the cherry-pick refuses to overwrite dirty paths.
 */
async function patchTree(
	repoDir: string,
	parentSha: string,
	taskId: string,
	patchText: string,
	baselineWip?: BaselineWipContext,
): Promise<string> {
	let plainErr: vcs.VcsError;
	try {
		return await writeSyntheticTree(repoDir, parentSha, [patchText]);
	} catch (err) {
		if (!vcs.isVcsError(err)) throw err;
		plainErr = err;
	}
	let threeWayErr: vcs.VcsError;
	try {
		return await writeSyntheticTree(repoDir, parentSha, [patchText], { threeWay: true });
	} catch (err) {
		if (!vcs.isVcsError(err)) throw err;
		threeWayErr = err;
	}
	const wipPatches = collectWipPatches(baselineWip);
	const logContext = {
		taskId,
		threeWayStderr: threeWayErr.stderr.slice(0, 2000),
		initialStderr: plainErr.stderr.slice(0, 2000),
		patchSize: patchText.length,
		patchHead: patchText.slice(0, 500),
	};
	if (wipPatches.length === 0) {
		logger.error("commitToBranch: git apply --3way failed", logContext);
		throw new Error(`git apply --3way failed for task ${taskId}: ${logContext.threeWayStderr}`);
	}
	try {
		const withWip = await writeSyntheticTree(repoDir, parentSha, wipPatches);
		const deltaFiles = new Set(patchTouchedFiles(patchText));
		const wipOnly = new Set(wipPatches.flatMap(patchTouchedFiles).filter(f => !deltaFiles.has(f)));
		// WIP-only files are untouched by the delta, so their post-delta state
		// is the WIP state; diffing it back to the parent rewinds them.
		const rewind =
			wipOnly.size > 0
				? filterPatchFiles(await diffTreeOrEmpty(vcs.requireGit(repoDir), withWip, parentSha), wipOnly)
				: "";
		return await writeSyntheticTree(repoDir, parentSha, [...wipPatches, patchText, rewind]);
	} catch (wipErr) {
		if (!vcs.isVcsError(wipErr)) throw wipErr;
		const stderr = wipErr.stderr.slice(0, 2000);
		logger.error("commitToBranch: git apply with baseline WIP failed", { ...logContext, stderr });
		throw new Error(`git apply with baseline WIP failed for task ${taskId}: ${stderr}`);
	}
}

/** Commit `parentSha + patchText` as a detached commit object; returns its sha. */
async function commitPatch(
	repoDir: string,
	parentSha: string,
	taskId: string,
	patchText: string,
	message: string,
	author?: VcsCommitAuthor,
	baselineWip?: BaselineWipContext,
): Promise<string> {
	const tree = await patchTree(repoDir, parentSha, taskId, patchText, baselineWip);
	return vcs.requireGit(repoDir).commitTree(tree, [parentSha], message, author);
}

interface FilteredAgentReplayOptions {
	baseline: WorktreeBaseline;
	commitMessage?: (diff: string) => Promise<string | null>;
	fallbackMessage: string;
	isolationDir: string;
	isolationHead: string;
	repoRoot: string;
	rootPatch: string;
	taskId: string;
}

/**
 * `treeish` with the baseline WIP applied, or bare `treeish` when the WIP does
 * not apply there (it was captured against the baseline commit).
 */
async function dirtyTreeAt(repoDir: string, treeish: string, baselineWip: readonly string[]): Promise<string> {
	try {
		return await writeSyntheticTree(repoDir, treeish, baselineWip);
	} catch (error) {
		if (!vcs.isVcsError(error)) throw error;
		return writeSyntheticTree(repoDir, treeish, []);
	}
}

/**
 * Rewrite each agent commit against the captured baseline WIP so user
 * staged/unstaged/untracked changes never enter the task history. Returns the
 * tip commit (the baseline sha when nothing survived filtering).
 */
async function replayFilteredAgentCommits(opts: FilteredAgentReplayOptions): Promise<string> {
	const baselineSha = opts.baseline.root.headCommit;
	const repo = vcs.requireGit(opts.repoRoot);
	const isolationRepo = vcs.requireGit(opts.isolationDir);
	const agentCommits = await isolationRepo.revListRange(baselineSha, opts.isolationHead);
	const baselineWip = [opts.baseline.root.staged, opts.baseline.root.unstaged, opts.baseline.root.untrackedPatch];
	// Seed the parent ODB with the dirty-side blobs needed by `git apply
	// --3way`. Isolation repositories can read parent objects, but the parent
	// cannot read objects created only inside isolation.
	await writeSyntheticTree(opts.repoRoot, baselineSha, baselineWip);
	const dirtyBaselineTree = await writeSyntheticTree(opts.isolationDir, baselineSha, baselineWip);
	// The agent can branch from a commit older than the baseline (`git switch
	// -c work <older>`). Measure its work from where it forked, or every state
	// below also undoes what the baseline commit added since that fork.
	const forkSha = (await isolationRepo.mergeBase(baselineSha, opts.isolationHead)) ?? baselineSha;
	const dirtyForkTree =
		forkSha === baselineSha ? dirtyBaselineTree : await dirtyTreeAt(opts.isolationDir, forkSha, baselineWip);
	let tip = baselineSha;
	let previousFilteredTree = baselineSha;

	for (const commitSha of agentCommits) {
		const taskStatePatch = await diffTreeOrEmpty(isolationRepo, dirtyForkTree, `${commitSha}^{tree}`);
		// The delta is captured against `HEAD + baseline WIP`, so synthesise the
		// filtered tree through `patchTree` with that WIP context: hunks that
		// touch WIP paths — including deletions of untracked WIP the agent never
		// committed — replay against the WIP state and are rewound afterwards
		// instead of failing against the clean baseline tree with
		// "patch does not apply: … does not exist".
		const currentFilteredTree = await patchTree(
			opts.repoRoot,
			baselineSha,
			opts.taskId,
			taskStatePatch,
			opts.baseline.root,
		);
		const commitPatchText = await diffTreeOrEmpty(repo, previousFilteredTree, currentFilteredTree);
		if (commitPatchText.trim()) {
			const details = await isolationRepo.commitDetails(commitSha);
			tip = await commitPatch(
				opts.repoRoot,
				tip,
				opts.taskId,
				commitPatchText,
				details.message || commitSha,
				details.author,
			);
		}
		previousFilteredTree = currentFilteredTree;
	}
	// `rootPatch` is measured from the dirty baseline; rebase it onto the fork
	// point like the commits above. Both the no-commit path and the leftover
	// below use it.
	const finalStatePatch =
		forkSha === baselineSha
			? opts.rootPatch
			: await diffTreeOrEmpty(
					isolationRepo,
					dirtyForkTree,
					await writeSyntheticTree(opts.isolationDir, dirtyBaselineTree, [opts.rootPatch]),
				);
	if (tip === baselineSha) {
		// No filtered commit landed. Synthesising `HEAD + rootPatch` fails
		// whenever rootPatch's WIP context can't be applied to a HEAD-only
		// index (untracked WIP + agent modifies, staged-new WIP + agent
		// modifies — see #4136), so collapse the isolation output onto a
		// single WIP-seeded commit, matching the no-agent-commit path. This
		// also covers an agent that committed only baseline WIP.
		if (!finalStatePatch.trim()) return tip;
		const msg = (await optionalCommitMessage(opts.commitMessage, finalStatePatch)) || opts.fallbackMessage;
		return commitPatch(opts.repoRoot, tip, opts.taskId, finalStatePatch, msg, undefined, opts.baseline.root);
	}
	// Reconstruct the final HEAD-derived tree with the same dirty-side blobs
	// and 3-way synthesis used above; anything left is uncommitted work. The
	// same WIP context applies: `rootPatch` is captured against `HEAD + WIP`,
	// so synthesise through `patchTree` or hunks touching WIP paths fail on the
	// clean baseline tree ("patch does not apply: … does not exist").
	const finalFilteredTree = await patchTree(
		opts.repoRoot,
		baselineSha,
		opts.taskId,
		finalStatePatch,
		opts.baseline.root,
	);
	const leftoverPatch = await diffTreeOrEmpty(repo, previousFilteredTree, finalFilteredTree);
	if (!leftoverPatch.trim()) return tip;
	const msg = (await optionalCommitMessage(opts.commitMessage, leftoverPatch)) || opts.fallbackMessage;
	return commitPatch(opts.repoRoot, tip, opts.taskId, leftoverPatch, msg);
}

/**
 * Capture task-only changes from the isolation worktree onto a parent-repo
 * branch named `omp/task/${taskId}`. Only root-repo changes go on the branch;
 * nested-repo patches are returned separately because the parent git can't
 * track files inside gitlinks.
 *
 * Commits are built as detached objects through temporary indexes and the
 * branch ref is written once the whole chain exists, so no checkout is ever
 * materialised and a crash mid-capture leaves no branch or worktree behind.
 *
 * If the agent committed inside isolation (HEAD moved past
 * `baseline.root.headCommit`), clean-baseline runs fetch the raw commit range
 * into the parent repo and later cherry-pick `baseSha..branchName`, preserving
 * every message and author verbatim. Dirty-baseline runs rewrite each agent
 * commit against the captured baseline WIP before committing it to the task
 * branch, so user staged/unstaged/untracked changes present at isolation
 * start are not replayed into the parent commit history.
 *
 * If the agent did not commit, the captured delta is collapsed onto a single
 * branch commit with an AI-generated (or fallback) message.
 *
 * Returns `null` when no root or nested changes exist. `delta` is the run's
 * change set when the caller already read it (as {@link captureDeltaPatch}
 * would); otherwise it is captured here.
 */
export async function commitToBranch(
	isolationDir: string,
	baseline: WorktreeBaseline,
	taskId: string,
	description: string | undefined,
	commitMessage?: (diff: string) => Promise<string | null>,
	delta?: DeltaPatchResult,
): Promise<CommitToBranchResult | null> {
	const baselineSha = baseline.root.headCommit;
	const isolationRepo = vcs.requireGit(isolationDir);
	const isolationHead = (await isolationRepo.headSha()) ?? "";
	const agentCommitted = isolationHead !== "" && isolationHead !== baselineSha;

	const { rootPatch, nestedPatches } = delta ?? (await captureDeltaPatch(isolationDir, baseline));
	if (!rootPatch.trim() && nestedPatches.length === 0) return null;
	if (!rootPatch.trim()) return { rootPatch, nestedPatches };

	const repoRoot = baseline.root.repoRoot;
	const repo = vcs.requireGit(repoRoot);
	const branchName = `omp/task/${taskId}`;
	const fallbackMessage = description || taskId;

	let tip: string;
	if (agentCommitted && baselineHasRootWip(baseline.root)) {
		tip = await replayFilteredAgentCommits({
			baseline,
			commitMessage,
			fallbackMessage,
			isolationDir,
			isolationHead,
			repoRoot,
			rootPatch,
			taskId,
		});
	} else if (agentCommitted) {
		// Transfer the agent's commit objects (which live in isolation's `.git`,
		// stranded once `cleanupIsolation` tears the workspace down) into the
		// parent repo's object DB and create the branch at the agent's HEAD.
		// `+HEAD:…` force-overwrites a stale branch from a prior run.
		await repo.fetch(isolationDir, "HEAD", `refs/heads/${branchName}`, GIT_NETWORK_TIMEOUT_MS);
		tip = isolationHead;
		// Leftover = anything still uncommitted in isolation on top of the
		// agent's last commit (staged, unstaged, untracked). The agent didn't
		// commit it, so it goes in as one AI-summarized trailing commit.
		const leftoverPatch = await captureRepoDeltaPatch(isolationDir, {
			repoRoot: isolationDir,
			headCommit: isolationHead,
			staged: "",
			unstaged: "",
			untracked: [],
			untrackedPatch: "",
		});
		if (leftoverPatch.trim()) {
			const msg = (await optionalCommitMessage(commitMessage, leftoverPatch)) || fallbackMessage;
			tip = await commitPatch(repoRoot, tip, taskId, leftoverPatch, msg);
		}
	} else {
		const msg = (await optionalCommitMessage(commitMessage, rootPatch)) || fallbackMessage;
		const wip = baselineHasRootWip(baseline.root) ? baseline.root : undefined;
		tip = await commitPatch(repoRoot, baselineSha, taskId, rootPatch, msg, undefined, wip);
	}

	if (tip === baselineSha) return { rootPatch, baseSha: baselineSha, nestedPatches };
	await repo.createBranch(branchName, tip, true);
	return { branchName, baseSha: baselineSha, rootPatch, nestedPatches };
}

export interface MergeBranchResult {
	merged: string[];
	failed: string[];
	conflict?: string;
}

/**
 * Cherry-pick task branch commits sequentially onto HEAD. When `baseSha` is
 * provided the cherry-pick uses the inclusive range `baseSha..branchName`,
 * replaying every commit individually and preserving each commit's message
 * and author. When omitted, the branch is cherry-picked as a single commit
 * (legacy callers).
 *
 * The working tree is never stashed: each pick rewrites only the paths it
 * changes and is refused when one of them carries uncommitted edits, so
 * unrelated dirty files (and LFS checkouts) are left untouched.
 *
 * Stops on the first conflict and reports which branches succeeded.
 */
export async function mergeTaskBranches(
	repoRoot: string,
	branches: Array<{ branchName: string; taskId: string; description?: string; baseSha?: string }>,
): Promise<MergeBranchResult> {
	// Serialize against other in-process git mutations on this repo: concurrent
	// background merges would race on HEAD and the index.
	return withRepoLock(repoRoot, async () => {
		const repo = vcs.requireGit(repoRoot);
		const merged: string[] = [];
		for (const { branchName, baseSha } of branches) {
			try {
				const revisions = baseSha ? await repo.revListRange(baseSha, branchName) : [branchName];
				for (const revision of revisions) {
					try {
						await repo.cherryPick(revision);
					} catch (error) {
						if (!vcs.isEmptyCherryPick(error)) throw error;
					}
				}
			} catch (error) {
				const stderr = vcs.isVcsError(error)
					? error.stderr.trim()
					: error instanceof Error
						? error.message
						: String(error);
				return {
					merged,
					failed: branches.slice(merged.length).map(b => b.branchName),
					conflict: `${branchName}: ${stderr}`,
				};
			}
			merged.push(branchName);
		}
		return { merged, failed: [] };
	});
}

/** Clean up temporary task branches. */
export async function cleanupTaskBranches(repoRoot: string, branches: string[]): Promise<void> {
	const repo = vcs.requireGit(repoRoot);
	for (const branch of branches) {
		try {
			await repo.deleteBranch(branch, true);
		} catch {
			// Best-effort cleanup matches the old façade's tryDelete semantics.
		}
	}
}
