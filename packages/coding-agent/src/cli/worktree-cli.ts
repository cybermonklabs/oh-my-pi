/**
 * CLI handler for `omp worktree` — list and clean up agent-managed worktrees.
 *
 * Layout under `~/.omp/wt/`:
 *
 *   - **PR-checkout worktrees** (`tools/gh.ts`): a regular git worktree dir
 *     containing a `.git` *file* that points back at
 *     `<parent-repo>/.git/worktrees/<name>/`.
 *   - **Task-isolation dirs** (`task/worktree.ts`): a wrapper dir with a
 *     compact `m` subdir mounted/cloned by `natives.isoStart`. Legacy `merged`
 *     subdirs are still recognized. `ensureIsolation` writes an ownership
 *     marker naming the live omp process; a
 *     sandbox whose owner is still running is reported `live` and never
 *     removed without `--all`, so `clear` reclaims only crashed leftovers.
 *     A dir named as a slot (`isTaskIsolationSlot`), whatever it holds, is
 *     removed only under the slot's lease, `--all` too: one a run holds the
 *     lease of is refused by name.
 *     An ovnfs-backed sandbox has no `m`; its record names the ovnfs checkout,
 *     which `clear` removes first (`task/ovnfs.ts`).
 *   - **Task-isolation baselines** (`task/isolation-runner.ts`): the private
 *     dir `<sandbox>.baseline-XXXXXX` beside a sandbox, where its run keeps the
 *     parent checkout's uncommitted change, with a record naming that run.
 *     `clear` keeps it while that run holds it, whoever owns the sandbox now,
 *     and removes it once the run is gone or done with it. A dir with that
 *     name that holds anything else is no baseline, and is scanned as any dir.
 *
 * Legacy entries from before the encoding change keep working because git still
 * tracks them by branch name. This command exists to GC them on demand.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getWorktreesDir, isEnoent, isFileLockHeld, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Settings } from "../config/settings";
import {
	describeSlotMarker,
	hasLiveBaselineOwner,
	hasLiveIsolationOwner,
	holdsOnlyBaselineFiles,
	ISOLATION_OWNER_FILE,
	isolationBaselineSlot,
	readRetainedMountBackend,
} from "../task/isolation-ownership";
import { OVNFS_CHECKOUT_FILE, releaseOvnfsCheckout } from "../task/ovnfs";
import { formatIsolationBackend, isTaskIsolationSlot, parseIsolationBackend } from "../task/worktree";

import { cfgIsolationBackend, cfgWorktreeClone } from "../task/settings";

type WorktreeKind = "pr-checkout" | "task-isolation" | "task-baseline" | "empty" | "stray";

const TASK_ISOLATION_MOUNT_DIRS = ["m", "merged"] as const;

export interface WorktreeEntry {
	/** Absolute path to the worktree dir (or stray container) under `~/.omp/wt/`. */
	path: string;
	/** Classification of what we found on disk. */
	kind: WorktreeKind;
	/** Parent repo root, when this is a registered git worktree. */
	parentRepo?: string;
	/** Branch name extracted from the parent's tracking file, when available. */
	branch?: string;
	/** When set, the entry is unhealthy and `omp worktree clear` will remove it. */
	orphanReason?: string;
}

export interface AddWorktreeOptions {
	cwd?: string;
	path: string;
	commit?: string;
	branch?: string;
	forceBranch?: string;
	detach: boolean;
	quiet: boolean;
	/** Lock the new worktree, as `git worktree add --lock`. */
	lock: boolean;
	/** The lock's reason, as `git worktree add --reason`; requires {@link lock}. */
	reason?: string;
}

/**
 * The reason git records for `git worktree add --lock` without `--reason`. git
 * writes it translated (`_("added with --lock")`); this is its untranslated
 * text, which git writes under the C locale.
 */
const GIT_DEFAULT_LOCK_REASON = "added with --lock";

export interface ListWorktreesOptions {
	json: boolean;
}

export interface ClearWorktreesOptions {
	/** Remove every entry, including live PR-checkout worktrees. */
	all: boolean;
	/** Print what would be removed without touching the filesystem. */
	dryRun: boolean;
	json: boolean;
}
/**
 * Run native teardown on a retained workspace before recursive removal.
 * Recursive `rm` through a live overlay mount destroys the preserved upper
 * layer entry by entry and then fails on the mountpoint itself (likewise a
 * Btrfs subvolume root, removable only via subvolume delete) — and mounts
 * survive the owning session, so the reclaim path (unlike teardown) cannot
 * rely on the creator to stop them. Side-effect-free without a retained-
 * backend sidecar (returns false); throws when the sidecar cannot be read
 * or teardown itself fails, so the caller skips removal instead of
 * traversing a possibly live mount — the entry is then reported failed
 * with the error, data intact.
 */
export async function stopRetainedMount(dir: string): Promise<boolean> {
	const backend = await readRetainedMountBackend(dir);
	if (backend === undefined) return false;
	for (const name of TASK_ISOLATION_MOUNT_DIRS) {
		const candidate = path.join(dir, name);
		if (
			await fs
				.stat(candidate)
				.then(stat => stat.isDirectory())
				.catch(() => false)
		) {
			await natives.isoStop(backend, candidate);
			return true;
		}
	}
	return false;
}

export async function addWorktree(options: AddWorktreeOptions): Promise<void> {
	if (options.branch && options.forceBranch) {
		throw new Error("fatal: options '-b' and '-B' cannot be used together");
	}
	if (options.reason !== undefined && !options.lock) {
		throw new Error("fatal: the option '--reason' requires '--lock'");
	}
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const repository = vcs.requireGit(cwd);
	const worktreePath = path.resolve(cwd, options.path);
	// An add of this path that died before it finished (a signal, a timeout's
	// kill) left a registration that says so. It goes first and the tree it
	// made is emptied, so the path can be added again; one it cannot prove
	// abandoned is refused here, before any branch is made.
	for (const note of await repository.worktreeReclaimAbandoned(worktreePath)) {
		console.error(chalk.dim(`note: ${note}`));
	}
	try {
		const stat = await fs.stat(worktreePath);
		const nonEmpty = !stat.isDirectory() || (await fs.readdir(worktreePath)).length > 0;
		if (nonEmpty) throw new Error(`fatal: '${options.path}' already exists`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}

	const settings = await Settings.init({ cwd });
	let ref: string;
	let detach = false;
	let createdBranch: string | undefined;
	if (options.branch || options.forceBranch) {
		const branch = options.branch ?? options.forceBranch;
		if (!branch) throw new Error("branch name is required");
		await repository.createBranch(branch, options.commit ?? "HEAD", Boolean(options.forceBranch));
		ref = branch;
		createdBranch = branch;
	} else if (options.detach) {
		ref = options.commit ?? "HEAD";
		detach = true;
	} else if (options.commit) {
		ref = options.commit;
		detach = !(await repository.refExists(`refs/heads/${options.commit}`));
	} else {
		const branch = path.basename(worktreePath);
		if (!(await repository.refExists(`refs/heads/${branch}`))) {
			await repository.createBranch(branch, "HEAD", false);
			createdBranch = branch;
		}
		ref = branch;
	}

	const commit = await repository.commitDetails(ref);
	const shortSha = commit.sha.slice(0, 7);
	const subject = commit.message.split("\n", 1)[0];
	if (!options.quiet) {
		const preparation = createdBranch
			? `new branch '${createdBranch}'`
			: detach
				? `detached HEAD ${shortSha}`
				: `checking out '${ref}'`;
		console.log(`Preparing worktree (${preparation})`);
	}
	const result = await repository.worktreeAdd(worktreePath, ref, {
		detach,
		clone: cfgWorktreeClone.get(settings),
		backend: parseIsolationBackend(cfgIsolationBackend.get(settings)),
		lock: options.lock ? (options.reason ?? GIT_DEFAULT_LOCK_REASON) : undefined,
	});
	if (!options.quiet) {
		console.log(`HEAD is now at ${shortSha} ${subject}`);
		if (result.clonedWith != null) {
			console.log(`Cloned from ${repository.info().repoRoot} via ${formatIsolationBackend(result.clonedWith)}`);
		}
	}
	if (result.cloneError) {
		console.error(chalk.dim(`warning: worktree clone fell back to plain checkout: ${result.cloneError}`));
	}
	for (const note of result.notes) {
		console.error(chalk.dim(`note: ${note}`));
	}
	const hook = await vcs.runPostCheckoutHook(repository.info().repoRoot, worktreePath, commit.sha);
	process.stderr.write(hook.stdout);
	process.stderr.write(hook.stderr);
	if (hook.exitCode !== 0) process.exitCode = hook.exitCode;
}

export async function listWorktrees(options: ListWorktreesOptions): Promise<void> {
	const entries = await scanWorktrees();
	if (options.json) {
		console.log(JSON.stringify(entries, null, 2));
		return;
	}
	if (entries.length === 0) {
		console.log(chalk.dim(`No agent-managed worktrees found under ${getWorktreesDir()}.`));
		return;
	}
	let live = 0;
	let orphaned = 0;
	for (const entry of entries) {
		const tag = entry.orphanReason ? chalk.yellow("orphaned") : chalk.green("live    ");
		const detail = formatEntryDetail(entry);
		console.log(`${tag}  ${entry.path}`);
		if (detail) console.log(`          ${chalk.dim(detail)}`);
		if (entry.orphanReason) orphaned += 1;
		else live += 1;
	}
	console.log(chalk.dim(`\n${live} live · ${orphaned} orphaned · ${entries.length} total`));
}

export async function clearWorktrees(options: ClearWorktreesOptions): Promise<{ removed: number; failed: number }> {
	const entries = await scanWorktrees();
	const targets = options.all ? entries : entries.filter(entry => entry.orphanReason !== undefined);

	if (targets.length === 0) {
		if (options.json) {
			console.log(JSON.stringify({ removed: 0, kept: entries.length }));
		} else {
			console.log(chalk.dim(options.all ? "No worktrees to remove." : "No orphaned worktrees to remove."));
		}
		return { removed: 0, failed: 0 };
	}

	if (options.dryRun) {
		if (options.json) {
			console.log(JSON.stringify({ wouldRemove: targets.map(t => t.path) }, null, 2));
		} else {
			for (const target of targets) {
				console.log(`${chalk.yellow("would remove")}  ${target.path}`);
			}
			console.log(chalk.dim(`\n${targets.length} dir${targets.length === 1 ? "" : "s"} would be removed.`));
		}
		return { removed: 0, failed: 0 };
	}

	const results: { path: string; ok: boolean; error?: string }[] = [];
	const parentsToPrune = new Set<string>();
	for (const target of targets) {
		try {
			if (target.kind === "pr-checkout" && target.parentRepo && !target.orphanReason) {
				// Live worktree: ask git to remove it cleanly. If git refuses (locked,
				// dirty, etc.), fall back to fs.rm and rely on `worktree prune` to
				// clean the bookkeeping on the parent side.
				const removed = await vcs.git(target.parentRepo)?.worktreeRemove(target.path, true);
				if (!removed) {
					await fs.rm(target.path, { recursive: true, force: true });
					parentsToPrune.add(target.parentRepo);
				}
			} else if (takesSlotLease(target)) {
				await removeTaskIsolationDir(target.path, options.all === true);
			} else {
				await fs.rm(target.path, { recursive: true, force: true });
				if (target.parentRepo) parentsToPrune.add(target.parentRepo);
			}
			results.push({ path: target.path, ok: true });
		} catch (err) {
			results.push({ path: target.path, ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	}

	// Best-effort: drop stale entries from each affected parent's `.git/worktrees/`.
	for (const parent of parentsToPrune) {
		try {
			await vcs.requireGit(parent).worktreePrune();
		} catch {
			/* parent repo may already be gone or pruned — ignore */
		}
	}

	const succeeded = results.filter(r => r.ok).length;
	const failed = results.length - succeeded;

	if (options.json) {
		console.log(JSON.stringify({ removed: succeeded, failed, results }, null, 2));
		return { removed: succeeded, failed };
	}

	for (const result of results) {
		if (result.ok) {
			console.log(`${chalk.green("removed")}  ${result.path}`);
		} else {
			console.log(`${chalk.red("failed ")}  ${result.path}`);
			if (result.error) console.log(`          ${chalk.dim(result.error)}`);
		}
	}
	console.log(chalk.dim(`\n${succeeded} removed${failed > 0 ? ` · ${chalk.red(`${failed} failed`)}` : ""}`));
	return { removed: succeeded, failed };
}

// ───────────────────────────────────────────────────────────────────────────
// Scanner
// ───────────────────────────────────────────────────────────────────────────

async function scanWorktrees(): Promise<WorktreeEntry[]> {
	const root = getWorktreesDir();
	let topLevel: string[];
	try {
		topLevel = await fs.readdir(root);
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}

	const entries: WorktreeEntry[] = [];
	for (const name of topLevel) {
		const dir = path.join(root, name);
		const stat = await fs.stat(dir).catch(() => null);
		if (!stat?.isDirectory()) continue;

		const direct = (await classifyDir(dir)) ?? (await classifyBaseline(dir));
		if (direct) {
			entries.push(direct);
			continue;
		}

		// Legacy nesting: ~/.omp/wt/<encoded-project>/<branch-or-id>
		let children: string[];
		try {
			children = await fs.readdir(dir);
		} catch {
			continue;
		}
		let nested = 0;
		for (const child of children) {
			const childDir = path.join(dir, child);
			const childStat = await fs.stat(childDir).catch(() => null);
			if (!childStat?.isDirectory()) continue;
			const childClassified = await classifyDir(childDir);
			if (childClassified) {
				entries.push(childClassified);
				nested += 1;
			}
		}
		if (nested === 0) {
			entries.push({
				path: dir,
				kind: children.length === 0 ? "empty" : "stray",
				orphanReason: children.length === 0 ? "empty directory" : "no recognizable worktree contents",
			});
		}
	}
	return entries;
}

async function classifyDir(dir: string): Promise<WorktreeEntry | null> {
	const gitEntry = path.join(dir, ".git");
	const gitStat = await fs.stat(gitEntry).catch(() => null);
	if (gitStat?.isFile()) {
		return classifyPrCheckout(dir, gitEntry);
	}
	// A task-isolation sandbox is identified by its ownership marker — written
	// before the backend materialises the mount — by the record of the ovnfs
	// checkout it stands for, or by the `m`/`merged` mount dir itself (legacy
	// dirs and crashed pre-marker runs). Recognizing the marker or the record
	// alone keeps an in-progress sandbox from being mistaken for a stray during
	// the window before the mount materialises, and keeps a record's checkout
	// from being dropped with its dir.
	let isIsolation =
		(await Bun.file(path.join(dir, ISOLATION_OWNER_FILE)).exists()) ||
		(await Bun.file(path.join(dir, OVNFS_CHECKOUT_FILE)).exists());
	if (!isIsolation) {
		for (const mountDir of TASK_ISOLATION_MOUNT_DIRS) {
			const mountStat = await fs.stat(path.join(dir, mountDir)).catch(() => null);
			if (mountStat?.isDirectory()) {
				isIsolation = true;
				break;
			}
		}
	}
	if (!isIsolation) return null;
	const live = slotLeaseHeld(dir) || (await hasLiveIsolationOwner(dir));
	return {
		path: dir,
		kind: "task-isolation",
		// Only after confirming no live owner is the "no live task" claim true.
		// A running subagent's sandbox stays live so `clear` won't delete it.
		orphanReason: live ? undefined : "task-isolation leftover (no live task owns it)",
	};
}

/**
 * Whether a run holds the lease of the slot `dir` (`takeIsolationSlot`), seen without taking it. Only a dir named as a
 * slot has a lease; a probe that cannot tell reads as not held, and the removal then takes the lease itself.
 */
function slotLeaseHeld(dir: string): boolean {
	if (!isTaskIsolationSlot(dir)) return false;
	try {
		return isFileLockHeld(dir);
	} catch {
		return false;
	}
}

/**
 * Whether `clear` removes `entry` as a task-isolation dir ({@link removeTaskIsolationDir}): a sandbox, or a dir named as
 * a slot whatever the scan found in it. An empty slot may be one a run took a moment ago and has not written to yet.
 */
function takesSlotLease(entry: WorktreeEntry): boolean {
	if (entry.kind === "task-isolation") return true;
	return (entry.kind === "empty" || entry.kind === "stray") && isTaskIsolationSlot(entry.path);
}

/**
 * Remove the task-isolation dir `dir`: stop a retained mount, remove the ovnfs checkouts its record names, then the
 * dir. A dir named as a slot is removed only while this command holds the slot's lease, so no run opens in it
 * meanwhile, `--all` (`all`) too; one a run holds is refused by name, with what its marker says. Under the lease the
 * marker is read again: a live process that writes there without the lease keeps the slot, except with `--all`. A
 * checkout that cannot be removed keeps the dir, and the error names it. The lease's release removes the slot's lock
 * file, as a run's does; a lock file it cannot remove stays, reads as not held, and is named in a warning.
 */
async function removeTaskIsolationDir(dir: string, all: boolean): Promise<void> {
	if (!isTaskIsolationSlot(dir)) {
		await removeIsolationContents(dir);
		return;
	}
	const lease = tryAcquireFileLock(dir, { removeOnRelease: true });
	if (lease === null) {
		throw new Error(
			`a run holds the lease of the slot ${dir} (${await describeSlotMarker(dir)}); its workspace stays as it is`,
		);
	}
	try {
		if (!all && (await hasLiveIsolationOwner(dir))) {
			throw new Error(
				`a live process that holds no lease writes in the slot ${dir} (${await describeSlotMarker(dir)}); its workspace stays as it is`,
			);
		}
		await removeIsolationContents(dir);
	} finally {
		try {
			lease.release();
		} catch (err) {
			console.error(chalk.dim(`warning: ${err instanceof Error ? err.message : String(err)}`));
		}
	}
}

/** Stop the retained mount of the task-isolation dir `dir`, remove the ovnfs checkouts its record names, then `dir`. */
async function removeIsolationContents(dir: string): Promise<void> {
	await stopRetainedMount(dir);
	await releaseOvnfsCheckout(dir);
	await fs.rm(dir, { recursive: true, force: true });
}

/**
 * The dir an isolated run keeps its baseline in, beside its sandbox (see `isolationBaselineSlot`), when `dir` is named
 * as one and holds nothing but a baseline's own files (`holdsOnlyBaselineFiles`); anything else is no baseline. In use
 * while the run that made it holds it (`hasLiveBaselineOwner`), whoever owns the sandbox now; else left over from a run
 * whose process died, that launched the sandbox again, or that was done with it and could not remove it.
 */
async function classifyBaseline(dir: string): Promise<WorktreeEntry | null> {
	const slot = isolationBaselineSlot(dir);
	if (slot === undefined || !(await holdsOnlyBaselineFiles(dir))) return null;
	return {
		path: dir,
		kind: "task-baseline",
		orphanReason: (await hasLiveBaselineOwner(dir, slot))
			? undefined
			: "task-isolation baseline leftover (the run that made it is gone or done with it)",
	};
}

async function classifyPrCheckout(dir: string, gitEntry: string): Promise<WorktreeEntry> {
	let contents: string;
	try {
		contents = await fs.readFile(gitEntry, "utf8");
	} catch (err) {
		return {
			path: dir,
			kind: "pr-checkout",
			orphanReason: `cannot read .git file: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
	const parentGitDir = match?.[1];
	if (!parentGitDir) {
		return { path: dir, kind: "pr-checkout", orphanReason: "malformed .git file (no gitdir line)" };
	}
	// parentGitDir is `<parent-repo>/.git/worktrees/<name>`; back out the repo root.
	const parentRepo = path.dirname(path.dirname(path.dirname(parentGitDir)));
	const branch = await readWorktreeBranch(path.join(parentGitDir, "HEAD"));

	const parentDirStat = await fs.stat(parentGitDir).catch(() => null);
	if (!parentDirStat?.isDirectory()) {
		return {
			path: dir,
			kind: "pr-checkout",
			parentRepo,
			branch,
			orphanReason: "parent repo no longer tracks this worktree",
		};
	}
	const parentRepoStat = await fs.stat(parentRepo).catch(() => null);
	if (!parentRepoStat?.isDirectory()) {
		return {
			path: dir,
			kind: "pr-checkout",
			parentRepo,
			branch,
			orphanReason: "parent repo missing",
		};
	}
	return { path: dir, kind: "pr-checkout", parentRepo, branch };
}

async function readWorktreeBranch(headFile: string): Promise<string | undefined> {
	try {
		const head = (await fs.readFile(headFile, "utf8")).trim();
		const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
		return refMatch?.[1];
	} catch {
		return undefined;
	}
}

function formatEntryDetail(entry: WorktreeEntry): string {
	const parts: string[] = [];
	if (entry.kind === "pr-checkout") {
		const repo = entry.parentRepo ? path.basename(entry.parentRepo) : "unknown repo";
		const branch = entry.branch ?? "unknown branch";
		parts.push(`${repo} · ${branch}`);
	} else if (entry.kind === "task-isolation") {
		parts.push("task-isolation sandbox");
	} else if (entry.kind === "task-baseline") {
		parts.push("task-isolation baseline");
	} else if (entry.kind === "empty") {
		parts.push("legacy project shell");
	} else {
		parts.push("unrecognized contents");
	}
	if (entry.orphanReason) parts.push(entry.orphanReason);
	return parts.join(" — ");
}
