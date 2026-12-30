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
 *     removed without `--all`, so `clear` reclaims only crashed leftovers. A
 *     marker whose process this process cannot judge (one in another PID
 *     namespace, or an older build's that names no namespace and was written
 *     since this host booted) keeps its sandbox too, named as such.
 *     A dir named as a slot (`isTaskIsolationSlot`), whatever it holds or looks
 *     like (a `.git` file too), is removed only under the slot's lease, `--all`
 *     too: one a run holds the lease of is refused by name, and a dry run does
 *     not list it as one that would go. Without `--all`, the marker is read
 *     under the lease, judged, and read again just before the removal: one that
 *     appeared or changed meanwhile keeps the slot.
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
	baselineOwnerLiveness,
	captureSlot,
	describeUnjudgedOwner,
	describeSlotMarker,
	hasLiveBaselineOwner,
	hasLiveIsolationOwner,
	holdsOnlyBaselineFiles,
	ISOLATION_OWNER_FILE,
	isolationBaselineSlot,
	isolationOwnerLiveness,
	readRetainedMountBackend,
	slotTestHooks,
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
	/**
	 * Why `omp worktree clear` keeps a task-isolation sandbox or baseline it cannot judge: its marker or owner record
	 * names a process in another PID namespace, or names none (an older build's) and was written since this host
	 * booted, so this process cannot read whether that process runs.
	 */
	keptReason?: string;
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
	// Kept because this process cannot tell whether the process their marker or record names runs.
	const unjudged = entries.filter(entry => entry.keptReason !== undefined && !targets.includes(entry));
	const livenessUnknown = unjudged.map(entry => ({ path: entry.path, reason: entry.keptReason }));
	const printUnjudged = () => {
		for (const entry of unjudged) {
			console.log(`${chalk.cyan("kept   ")}  ${entry.path}`);
			console.log(`          ${chalk.dim(entry.keptReason)}`);
		}
	};

	if (targets.length === 0) {
		if (options.json) {
			console.log(
				JSON.stringify({ removed: 0, kept: entries.length, ...(unjudged.length > 0 ? { livenessUnknown } : {}) }),
			);
		} else {
			printUnjudged();
			console.log(chalk.dim(options.all ? "No worktrees to remove." : "No orphaned worktrees to remove."));
		}
		return { removed: 0, failed: 0 };
	}

	if (options.dryRun) {
		// A slot a run holds the lease of is refused whatever it holds, so it is not one that would go.
		const refused = targets.filter(target => slotLeaseHeld(target.path));
		const wouldRemove = targets.filter(target => !refused.includes(target));
		if (options.json) {
			console.log(
				JSON.stringify(
					{
						wouldRemove: wouldRemove.map(t => t.path),
						...(refused.length > 0 ? { wouldRefuse: refused.map(t => t.path) } : {}),
						...(unjudged.length > 0 ? { livenessUnknown } : {}),
					},
					null,
					2,
				),
			);
		} else {
			for (const target of wouldRemove) {
				console.log(`${chalk.yellow("would remove")}  ${target.path}`);
			}
			for (const target of refused) {
				console.log(`${chalk.red("would refuse")}  ${target.path}`);
				console.log(`              ${chalk.dim("a run holds the lease of this slot")}`);
			}
			printUnjudged();
			console.log(chalk.dim(`\n${wouldRemove.length} dir${wouldRemove.length === 1 ? "" : "s"} would be removed.`));
		}
		return { removed: 0, failed: 0 };
	}

	const results: { path: string; ok: boolean; error?: string }[] = [];
	const parentsToPrune = new Set<string>();
	for (const target of targets) {
		try {
			// The slot's lease comes before what the dir looks like: a dir named as a slot is removed only under it.
			if (isTaskIsolationSlot(target.path)) {
				await underSlotLease(target.path, options.all === true, () => removeEntry(target, parentsToPrune));
			} else {
				await removeEntry(target, parentsToPrune);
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
		console.log(
			JSON.stringify(
				{ removed: succeeded, failed, results, ...(unjudged.length > 0 ? { livenessUnknown } : {}) },
				null,
				2,
			),
		);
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
	printUnjudged();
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
	const held = slotLeaseHeld(dir);
	const live = held || (await hasLiveIsolationOwner(dir));
	// A marker this process cannot judge keeps its sandbox as live; `clear` names why.
	const marker = live && !held ? await isolationOwnerLiveness(dir) : undefined;
	return {
		path: dir,
		kind: "task-isolation",
		// Only after confirming no live owner is the "no live task" claim true.
		// A running subagent's sandbox stays live so `clear` won't delete it.
		orphanReason: live ? undefined : "task-isolation leftover (no live task owns it)",
		...(marker?.liveness === "unknown"
			? {
					keptReason: `liveness unknown: ${await describeUnjudgedOwner(marker.owner)}; \`omp worktree clear --all\` removes it`,
				}
			: {}),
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
 * Remove `entry` as the scan found it: a live PR checkout through git, a task-isolation dir (a sandbox, or a dir
 * named as a slot that holds nothing the scan knows) with what it holds ({@link removeIsolationContents}), anything
 * else recursively.
 */
async function removeEntry(entry: WorktreeEntry, parentsToPrune: Set<string>): Promise<void> {
	if (entry.kind === "pr-checkout" && entry.parentRepo && !entry.orphanReason) {
		// Live worktree: ask git to remove it cleanly. If git refuses (locked,
		// dirty, etc.), fall back to fs.rm and rely on `worktree prune` to
		// clean the bookkeeping on the parent side.
		const removed = await vcs.git(entry.parentRepo)?.worktreeRemove(entry.path, true);
		if (!removed) {
			await fs.rm(entry.path, { recursive: true, force: true });
			parentsToPrune.add(entry.parentRepo);
		}
		return;
	}
	if (
		entry.kind === "task-isolation" ||
		((entry.kind === "empty" || entry.kind === "stray") && isTaskIsolationSlot(entry.path))
	) {
		await removeIsolationContents(entry.path);
		return;
	}
	await fs.rm(entry.path, { recursive: true, force: true });
	if (entry.parentRepo) parentsToPrune.add(entry.parentRepo);
}

/**
 * Run `remove` on the dir `dir`, named as a slot, while this command holds the slot's lease, so no run opens in it
 * meanwhile, `--all` (`all`) too, and whatever the dir holds: a `.git` file, a marker, nothing. A slot a run holds the
 * lease of is refused by name, with what its marker says. Without `--all`, the marker is read under the lease first
 * ({@link captureSlot}) and judged after that read: one that names a live process that writes there without the lease
 * keeps the slot, and so does one that names a process in another PID namespace, whose liveness this process cannot
 * read. The marker is then read again just before `remove`: one that appeared or changed since the first read keeps
 * the slot, since a process that takes no lease writes there. With `--all` the marker decides nothing. The lease's
 * release removes the slot's lock file, as a run's does; a lock file it cannot remove stays, reads as not held, and is
 * named in a warning.
 */
async function underSlotLease(dir: string, all: boolean, remove: () => Promise<void>): Promise<void> {
	const lease = tryAcquireFileLock(dir, { removeOnRelease: true });
	if (lease === null) {
		throw new Error(
			`a run holds the lease of the slot ${dir} (${await describeSlotMarker(dir)}); its workspace stays as it is`,
		);
	}
	try {
		if (!all) {
			const captured = await captureSlot(dir, [ISOLATION_OWNER_FILE]);
			if (await hasLiveIsolationOwner(dir)) {
				const marker = await isolationOwnerLiveness(dir);
				throw new Error(
					marker?.liveness === "unknown"
						? `a process that holds no lease may write in the slot ${dir} (${await describeUnjudgedOwner(marker.owner)}); its workspace stays as it is, and \`omp worktree clear --all\` removes it`
						: `a live process that holds no lease writes in the slot ${dir} (${await describeSlotMarker(dir)}); its workspace stays as it is`,
				);
			}
			await slotTestHooks.afterSlotSnapshot(dir);
			const now = await captureSlot(dir, [ISOLATION_OWNER_FILE]);
			if (now[ISOLATION_OWNER_FILE] !== captured[ISOLATION_OWNER_FILE]) {
				throw new Error(
					`the marker of the slot ${dir} ${captured[ISOLATION_OWNER_FILE] === undefined ? "appeared" : "changed"} after this command took the slot's lease and read it, so a process that holds no lease writes there (${await describeSlotMarker(dir)}); its workspace stays as it is`,
				);
			}
		}
		await remove();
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
	const live = await hasLiveBaselineOwner(dir, slot);
	// A record this process cannot judge keeps its baseline as live; `clear` names why.
	const record = live ? await baselineOwnerLiveness(dir) : undefined;
	return {
		path: dir,
		kind: "task-baseline",
		orphanReason: live
			? undefined
			: "task-isolation baseline leftover (the run that made it is gone or done with it)",
		...(record?.liveness === "unknown"
			? {
					keptReason: `liveness unknown: ${await describeUnjudgedOwner(record.owner, "baseline")}; \`omp worktree clear --all\` removes it`,
				}
			: {}),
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
	if (entry.keptReason) parts.push(entry.keptReason);
	return parts.join(" — ");
}
