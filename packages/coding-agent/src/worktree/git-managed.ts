/**
 * Managed linked worktrees and native/task-isolation directories.
 *
 * A dir named as a task-isolation slot (`isTaskIsolationSlot`) is judged by the
 * slot's lease (`takeIsolationSlot`) before anything it holds: a slot a run
 * holds the lease of is live, whatever it holds, and is never descended into
 * as a legacy project dir whose children could be removed one by one. Every
 * removal of a slot, or of an entry inside one, runs under the slot's lease,
 * `--all` too; one a run holds the lease of is refused by name. Under the
 * lease the slot's marker is read again, whatever the scan made of the slot:
 * one that appeared or changed since the scan keeps the slot.
 *
 * A live registered PR checkout (only `--all` removes one) is removed by
 * `git worktree remove` without `--force`, so git refuses it while it has a
 * modified or untracked file; before that, one with an edit git status does
 * not show (a file marked assume-unchanged or skip-worktree) is kept.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getWorktreesDir, isEnoent, isFileLockHeld, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import {
	captureSlot,
	describeSlotMarker,
	describeUnjudgedOwner,
	ISOLATION_OWNER_FILE,
	isolationOwnerLiveness,
	readRetainedMountBackend,
	slotTestHooks,
} from "../task/isolation-ownership";
import { isTaskIsolationSlot } from "../task/worktree";
import { releaseOvnfsCheckout } from "../ovnfs/task-record";
import type { ManagedWorktree } from "./backend";
import { OVNFS_RECORD_DIR } from "./ovnfs-records";

type WorktreeKind = Exclude<ManagedWorktree["kind"], "ovnfs">;
const TASK_ISOLATION_MOUNT_DIRS = ["m", "merged"] as const;

interface DiskEntry {
	path: string;
	/** Classification of what we found on disk. */
	kind: WorktreeKind;
	/** Parent repo root, when this is a registered git worktree. */
	parentRepo?: string;
	/** Branch name extracted from the parent's tracking file, when available. */
	branch?: string;
	/** When set, the entry is unhealthy and `omp worktree clear` will remove it. */
	orphanReason?: string;
	/** Why `omp worktree clear` keeps a sandbox it cannot judge ({@link ManagedWorktree.keptReason}). */
	keptReason?: string;
	/** The slot whose lease guards this entry's removal: the entry itself, or the slot dir that holds it. */
	slot?: string;
	/**
	 * The text of the slot's marker as the scan read it, before it judged what the slot holds; `undefined` for none.
	 * A marker that reads otherwise as the entry is removed was written since the scan.
	 */
	slotMarker?: string;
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
async function stopRetainedMount(dir: string): Promise<boolean> {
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

/** Discover entries in the OMP worktree directory, including legacy nested entries. */
export async function managedGitWorktrees(): Promise<ManagedWorktree[]> {
	return (await scanWorktrees()).map(entry => {
		const { slotMarker: _, ...shown } = entry;
		return { ...shown, remove: () => removeEntry(entry), refusalNow: () => refusalNow(entry) };
	});
}

async function removeEntry(entry: DiskEntry): Promise<void> {
	if (entry.slot !== undefined) {
		await underSlotLease(entry.slot, entry, () => removeContents(entry));
		return;
	}
	await removeContents(entry);
}

async function removeContents(entry: DiskEntry): Promise<void> {
	if (isLiveCheckout(entry)) {
		await removeLiveCheckout(entry);
		return;
	}
	const parent = entry.parentRepo ? vcs.git(entry.parentRepo) : null;
	if (entry.kind === "task-isolation") {
		await stopRetainedMount(entry.path);
		await releaseOvnfsCheckout(entry.path);
	}
	await fs.rm(entry.path, { recursive: true, force: true });
	await parent?.worktreePrune().catch(() => {});
}

/** A registered PR checkout that its parent repo still tracks: only `--all` removes one. */
function isLiveCheckout(entry: DiskEntry): boolean {
	return entry.kind === "pr-checkout" && entry.orphanReason === undefined;
}

/**
 * Why a live registered checkout stays: it has staged, unstaged or untracked changes, or edits git status does not
 * show ({@link unwatchedEdits}). `undefined` for none.
 */
async function uncommittedRefusal(entry: DiskEntry): Promise<string | undefined> {
	if (!isLiveCheckout(entry)) return undefined;
	const remedy = `Commit or discard them, or remove it with \`git worktree remove --force ${entry.path}\``;
	if (await vcs.git(entry.path)?.isDirty()) {
		return `the checkout ${entry.path} has uncommitted changes (staged, unstaged or untracked files); it stays as it is. ${remedy}`;
	}
	const unwatched = await unwatchedEdits(entry.path);
	if (unwatched.length === 0) return undefined;
	const named = unwatched.slice(0, 5).join(", ") + (unwatched.length > 5 ? ` and ${unwatched.length - 5} more` : "");
	return `the checkout ${entry.path} has edited tracked files that its check of git status did not see, such as files marked assume-unchanged or skip-worktree (${named}); it stays as it is. ${remedy}`;
}

/** Variables that point git at another repository than the one its working dir is in. */
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;

interface GitResult {
	code: number;
	out: Uint8Array;
	err: string;
}

/**
 * Run git in `cwd`, with the variables that point it at another repository removed and `env` added; `input` goes to
 * its stdin.
 */
async function runGit(
	cwd: string,
	args: string[],
	options: { input?: Uint8Array; env?: Record<string, string> } = {},
): Promise<GitResult> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of GIT_LOCATION_ENV) delete env[name];
	Object.assign(env, options.env);
	const child = Bun.spawn(["git", "-C", cwd, ...args], {
		env,
		stdin: options.input ?? "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).arrayBuffer(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, out: new Uint8Array(out), err };
}

function gitFailure(command: string, checkout: string, result: GitResult): Error {
	return new Error(`\`git ${command}\` exited ${result.code} in the checkout ${checkout}: ${result.err.trim()}`);
}

/** The records of git's `-z` output, as raw bytes: a file name need not be UTF-8. */
function nulRecords(bytes: Uint8Array): Uint8Array[] {
	const records: Uint8Array[] = [];
	let start = 0;
	for (let at = 0; at <= bytes.length; at++) {
		if (at < bytes.length && bytes[at] !== 0) continue;
		if (at > start) records.push(bytes.subarray(start, at));
		start = at + 1;
	}
	return records;
}

/** Tag of `git ls-files -v` for skip-worktree; a lower-case tag is assume-unchanged. */
const SKIP_WORKTREE_TAG = "S";

/**
 * The tracked files of the checkout `checkout` whose content on disk differs from its index, also those that git
 * status does not show because they are marked assume-unchanged or skip-worktree, so that neither
 * {@link uncommittedRefusal}'s status check nor `git worktree remove` sees their edits. Git makes the comparison, in a
 * copy of the checkout's index in which each marked entry is added again with its mode and blob, without the marks
 * and with no stat data: git then compares the content of each such file, whatever its time and size, and a symlink,
 * a filter and a file name count as git counts them. The checkout's own index stays as it is. A file not on disk is no
 * edit: a sparse checkout leaves skip-worktree files out. Throws when git cannot make the check.
 */
async function unwatchedEdits(checkout: string): Promise<string[]> {
	const listed = await runGit(checkout, ["ls-files", "-v", "-s", "-z"]);
	if (listed.code !== 0) throw gitFailure("ls-files", checkout, listed);
	// Each record is `<tag> <mode> <blob> <stage>\t<file>`; `--index-info` reads `<mode> <blob> <stage>\t<file>`.
	const marked: Uint8Array[] = [];
	for (const record of nulRecords(listed.out)) {
		const tab = record.indexOf(0x09);
		const head = /^(\S) (\d+ [0-9a-f]+ \d)$/.exec(new TextDecoder().decode(record.subarray(0, tab)));
		if (tab < 0 || !head || (head[1] !== SKIP_WORKTREE_TAG && !/^[a-z]$/.test(head[1]))) continue;
		marked.push(Buffer.from(`${head[2]}\t`), record.subarray(tab + 1), Buffer.from([0]));
	}
	if (marked.length === 0) return [];
	const located = await runGit(checkout, ["rev-parse", "--git-path", "index"]);
	if (located.code !== 0) throw gitFailure("rev-parse --git-path index", checkout, located);
	const index = path.resolve(checkout, new TextDecoder().decode(located.out).trim());
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clear-index-"));
	try {
		const copy = path.join(scratch, "index");
		await fs.copyFile(index, copy);
		const env = { GIT_INDEX_FILE: copy };
		// The checkout's settings must not mark the added entries again: `core.ignoreStat` marks each one assume-unchanged.
		const config = ["-c", "core.ignoreStat=false", "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false"];
		const readded = await runGit(checkout, [...config, "update-index", "-z", "--index-info"], {
			input: Buffer.concat(marked),
			env,
		});
		if (readded.code !== 0) throw gitFailure("update-index --index-info", checkout, readded);
		// Exits 1 when a file differs from the index; `diff-files` names those files.
		await runGit(checkout, [...config, "update-index", "-q", "--refresh"], { env });
		const changed = await runGit(checkout, [...config, "diff-files", "--name-only", "-z", "--diff-filter=d"], {
			env,
		});
		if (changed.code !== 0) throw gitFailure("diff-files", checkout, changed);
		const decoder = new TextDecoder();
		return nulRecords(changed.out).map(file => decoder.decode(file));
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

/**
 * Remove a live registered checkout with `git worktree remove` without `--force`. Git checks the checkout again as it
 * removes it, so it refuses one with a modified or untracked file, also one written after {@link uncommittedRefusal}
 * looked; the checkout then stays, and git's words are in the error. What git does not check is not kept: an edit to a
 * file marked assume-unchanged or skip-worktree made after {@link unwatchedEdits} looked, and an ignored file, which
 * git removes with the checkout.
 */
async function removeLiveCheckout(entry: DiskEntry): Promise<void> {
	const refusal = await uncommittedRefusal(entry);
	if (refusal !== undefined) throw new Error(refusal);
	const removed = await runGit(entry.path, ["worktree", "remove", entry.path]);
	if (removed.code !== 0) {
		throw new Error(
			`git did not remove the checkout ${entry.path} (\`git worktree remove\` exited ${removed.code}: ${removed.err.trim()}); what git keeps stays as it is`,
		);
	}
}

/**
 * Whether a run holds the lease of the slot `dir` (`takeIsolationSlot`), seen without taking it, with the option the
 * lease is taken with. A probe that cannot tell reads as not held; the removal then takes the lease itself, and is
 * refused if a run holds it.
 */
function slotLeaseHeld(dir: string): boolean {
	try {
		return isFileLockHeld(dir, { removeOnRelease: true });
	} catch {
		return false;
	}
}

/** The refusal of a slot whose lease a run holds. */
async function leaseHeldRefusal(slot: string): Promise<string> {
	return `a run holds the lease of the slot ${slot} (${await describeSlotMarker(slot)}); it stays as it is`;
}

/** The text of the marker in `dir`, `undefined` for none. */
async function readMarker(dir: string): Promise<string | undefined> {
	return (await captureSlot(dir, [ISOLATION_OWNER_FILE]))[ISOLATION_OWNER_FILE];
}

/**
 * The owner check of an entry with a slot, made under the slot's lease before its removal and by `--dry-run`, which
 * passes the slot's marker as it reads it now (`slotMarkerNow`). Whatever the scan made of the entry (a sandbox, an
 * empty or stray dir, a checkout), a slot marker that reads otherwise than the scan read it was written since by a
 * process that holds no lease, an older build's run that opened in the slot: the entry stays. A sandbox the scan found
 * removable stays when its marker names a process that may still write there without the lease. The reason it stays,
 * or `undefined` when it may go.
 */
async function ownerRefusal(entry: DiskEntry, slotMarkerNow: string | undefined): Promise<string | undefined> {
	const slot = entry.slot;
	if (slot === undefined) return undefined;
	if (slotMarkerNow !== entry.slotMarker) {
		return `the marker of the slot ${slot} ${entry.slotMarker === undefined ? "appeared" : "changed"} after this command scanned the slot, so a process that holds no lease writes there (${await describeSlotMarker(slot)}); it stays as it is`;
	}
	if (entry.kind !== "task-isolation" || entry.orphanReason === undefined) return undefined;
	const marker = await isolationOwnerLiveness(entry.path);
	if (marker === undefined || marker.liveness === "dead") return undefined;
	return marker.liveness === "unknown"
		? `a process that holds no lease may write in the slot ${entry.path} (${await describeUnjudgedOwner(marker.owner)}); it stays as it is, and \`omp worktree clear --all\` removes it`
		: `a live process that holds no lease writes in the slot ${entry.path} (${await describeSlotMarker(entry.path)}); it stays as it is`;
}

/**
 * Why `remove` would keep `entry` now, for `omp worktree clear --dry-run`: the checks its removal makes (the slot's
 * lease, seen without taking it; the owner check; uncommitted changes of a live checkout), and nothing removed.
 * `undefined` when it would remove the entry.
 */
async function refusalNow(entry: DiskEntry): Promise<string | undefined> {
	if (entry.slot !== undefined) {
		if (slotLeaseHeld(entry.slot)) return leaseHeldRefusal(entry.slot);
		const refusal = await ownerRefusal(entry, await readMarker(entry.slot));
		if (refusal !== undefined) return refusal;
	}
	return uncommittedRefusal(entry);
}

/**
 * Run `remove` on `entry`, the slot `slot` or an entry inside it, while this command holds the slot's lease, so no
 * run opens in the slot meanwhile, whatever the entry holds: a slot a run holds the lease of is refused by name, with
 * what its marker says. Under the lease the markers of the slot and of the entry are read, and the owner check
 * ({@link ownerRefusal}) judges them, whatever the scan made of the entry; then they are read again, and one that
 * appeared or changed between those reads keeps the entry too. The lease's release removes the slot's lock file, as a
 * run's does; a lock file it cannot remove stays, reads as not held, and is named in a warning.
 */
async function underSlotLease(slot: string, entry: DiskEntry, remove: () => Promise<void>): Promise<void> {
	const lease = tryAcquireFileLock(slot, { removeOnRelease: true });
	if (lease === null) throw new Error(await leaseHeldRefusal(slot));
	try {
		const dirs = entry.path === slot ? [slot] : [slot, entry.path];
		const captured = await Promise.all(dirs.map(readMarker));
		const refusal = await ownerRefusal(entry, captured[0]);
		if (refusal !== undefined) throw new Error(refusal);
		await slotTestHooks.afterSlotSnapshot(entry.path);
		const now = await Promise.all(dirs.map(readMarker));
		const changed = dirs.findIndex((_, index) => now[index] !== captured[index]);
		if (changed !== -1) {
			throw new Error(
				`the marker of the slot ${dirs[changed]} ${captured[changed] === undefined ? "appeared" : "changed"} after this command took the slot's lease and read it, so a process that holds no lease writes there (${await describeSlotMarker(dirs[changed])}); it stays as it is`,
			);
		}
		await remove();
	} finally {
		try {
			lease.release();
		} catch (err) {
			logger.warn("worktree clear: the slot's lease is let go, but its lock file could not be removed", {
				dir: slot,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

async function scanWorktrees(): Promise<DiskEntry[]> {
	const root = getWorktreesDir();
	let topLevel: string[];
	try {
		// In name order, so a listing and the order of removals are the same on every filesystem.
		topLevel = (await fs.readdir(root)).sort();
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}

	const entries: DiskEntry[] = [];
	for (const name of topLevel) {
		if (name === OVNFS_RECORD_DIR) continue;
		const dir = path.join(root, name);
		const stat = await fs.stat(dir).catch(() => null);
		if (!stat?.isDirectory()) continue;

		// The slot's lease comes before what the dir holds: a slot a run holds is live, and so is all it holds. Its
		// marker is read before what it holds is judged, so a marker written meanwhile reads otherwise at the removal.
		const slot = isTaskIsolationSlot(dir) ? dir : undefined;
		const held = slot !== undefined && slotLeaseHeld(slot);
		const slotMarker = slot === undefined ? undefined : await readMarker(slot);
		const guard = (entry: DiskEntry): DiskEntry =>
			slot === undefined
				? entry
				: { ...entry, slot, slotMarker, ...(held ? { orphanReason: undefined, keptReason: undefined } : {}) };

		const direct = await classifyDir(dir);
		if (direct) {
			entries.push(guard(direct));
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
				entries.push(guard(childClassified));
				nested += 1;
			}
		}
		if (nested === 0) {
			entries.push(
				guard({
					path: dir,
					kind: children.length === 0 ? "empty" : "stray",
					orphanReason: children.length === 0 ? "empty directory" : "no recognizable worktree contents",
				}),
			);
		}
	}
	return entries;
}

async function classifyDir(dir: string): Promise<DiskEntry | null> {
	const gitEntry = path.join(dir, ".git");
	const gitStat = await fs.stat(gitEntry).catch(() => null);
	if (gitStat?.isFile()) {
		return classifyPrCheckout(dir, gitEntry);
	}
	// A task-isolation sandbox is identified by its ownership marker — written
	// before the backend materialises the mount — or by the `m`/`merged` mount
	// dir itself (legacy dirs and crashed pre-marker runs). Recognizing the
	// marker alone keeps an in-progress sandbox from being mistaken for a stray
	// during the window between marker creation and mount materialisation.
	let isIsolation = await Bun.file(path.join(dir, ISOLATION_OWNER_FILE)).exists();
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
	const marker = await isolationOwnerLiveness(dir);
	const live = marker !== undefined && marker.liveness !== "dead";
	return {
		path: dir,
		kind: "task-isolation",
		// Only after confirming no live owner is the "no live task" claim true.
		// A running subagent's sandbox stays live so `clear` won't delete it.
		orphanReason: live ? undefined : "task-isolation leftover (no live task owns it)",
		// A marker this process cannot judge keeps its sandbox as live; `clear` names why.
		...(marker?.liveness === "unknown"
			? {
					keptReason: `liveness unknown: ${await describeUnjudgedOwner(marker.owner)}; \`omp worktree clear --all\` removes it`,
				}
			: {}),
	};
}

async function classifyPrCheckout(dir: string, gitEntry: string): Promise<DiskEntry> {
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
	// Git reads a relative gitdir (written under `worktree.useRelativePaths`) from the checkout, not the cwd.
	const parentGitDir = match ? path.resolve(dir, match[1]) : undefined;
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
