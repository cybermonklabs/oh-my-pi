/**
 * Ownership marker for task-isolation sandboxes under `~/.omp/wt/`.
 *
 * Each isolation base dir (`ensureIsolation` in {@link ./worktree}) holds a
 * compact `m` mount plus this marker file naming the omp process that created
 * it. `omp worktree clear` consults the marker so it can distinguish a live
 * subagent's sandbox from a crashed run's leftover instead of deleting both.
 * The baseline dir an isolated run keeps beside its sandbox holds a record of
 * its own, naming the run that made it ({@link writeBaselineOwner}).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";

const { IsoBackendKind } = natives;

/** Marker file written into a task-isolation base dir identifying its owner. */
export const ISOLATION_OWNER_FILE = ".omp-isolation-owner.json";

/** Recorded owner of a task-isolation sandbox. */
export interface IsolationOwner {
	/** PID of the omp process that created and owns the sandbox. */
	pid: number;
	/** Task id the sandbox was materialised for. */
	id: string;
	/**
	 * Process-instance start-time token for {@link pid}, when the OS can report
	 * it. Distinguishes the owning process from an unrelated process that later
	 * inherits a recycled pid, so a crashed sandbox is never pinned live.
	 */
	startToken?: string;
	/**
	 * A token new to each launch that wrote the marker ({@link writeIsolationOwner}): one process may launch the same
	 * sandbox again, and the token tells its launches apart. Absent from markers written before it existed.
	 */
	launch?: string;
}

/**
 * The command that reads the start time of `pid` where `/proc` is not there, with the environment the text must
 * not depend on. Apple's `ps` takes its locale from the environment and prints `lstart` as local time, so the same
 * live process reads as two different strings to two omp processes whose `TZ` or locale differ — and each would
 * then take the other's slot as a recycled pid and remove its checkout. `LC_ALL=C TZ=UTC0` makes the text the same
 * for every reader.
 */
export function startTokenCommand(pid: number): string[] {
	return ["env", "LC_ALL=C", "TZ=UTC0", "ps", "-o", "lstart=", "-p", String(pid)];
}

/**
 * Boot-stable start-time token for `pid`, or `null` when the process is gone or
 * the platform cannot report it. Read from the same source on write and
 * validate so an exact string compare rejects a recycled pid.
 *
 * Linux reads `/proc/<pid>/stat` field 22 (start time in clock ticks since
 * boot); other Unixes shell out to `ps -o lstart`. Windows reports neither (a
 * `ps` found there knows other pids), yielding `null`: a pid-only liveness check.
 */
async function processStartToken(pid: number): Promise<string | null> {
	if (process.platform === "win32") return null;
	if (process.platform === "linux") {
		let stat: string;
		try {
			stat = await Bun.file(`/proc/${pid}/stat`).text();
		} catch {
			return null;
		}
		// The comm field (2) may embed spaces and parens, so parse the numeric
		// fields after the final ')'. `starttime` is field 22 overall, i.e. the
		// 20th token once `pid` and `(comm)` are dropped.
		const commEnd = stat.lastIndexOf(")");
		if (commEnd < 0) return null;
		const starttime = stat.slice(commEnd + 2).split(" ")[19];
		return starttime && starttime.length > 0 ? starttime : null;
	}
	let out: string;
	try {
		const read = Bun.spawn(startTokenCommand(pid), { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const [text, code] = await Promise.all([new Response(read.stdout).text(), read.exited]);
		if (code !== 0) return null;
		out = text;
	} catch {
		// No `ps` on this host: liveness falls back to the pid alone, as it does on Windows.
		return null;
	}
	const started = out.trim();
	return started.length > 0 ? started : null;
}

/** This process's start token, read once: every isolated run it starts records the same one. */
let ownStartToken: Promise<string | null> | undefined;

/** This process, as the records it writes name it: its pid, and its start token when the OS reports one. */
async function ownProcess(): Promise<Pick<IsolationOwner, "pid" | "startToken">> {
	ownStartToken ??= processStartToken(process.pid);
	const startToken = await ownStartToken;
	return { pid: process.pid, ...(startToken ? { startToken } : {}) };
}

/**
 * Whether `a` and `b` name the same process: the same pid, and the same start token or none in either. A pid alone
 * may have been recycled.
 */
function sameProcess(a: Pick<IsolationOwner, "pid" | "startToken">, b: Pick<IsolationOwner, "pid" | "startToken">) {
	return a.pid === b.pid && a.startToken === b.startToken;
}

/**
 * Record the current process as owner of the sandbox rooted at `baseDir`, with a new {@link IsolationOwner.launch}.
 *
 * Written before the isolation backend materialises `m` so a concurrent
 * `omp worktree clear` never sees an owner-less sandbox mid-creation.
 */
export async function writeIsolationOwner(baseDir: string, id: string): Promise<void> {
	const { pid, startToken } = await ownProcess();
	const owner: IsolationOwner = { pid, id, ...(startToken ? { startToken } : {}), launch: crypto.randomUUID() };
	// The marker is the claim: a slot already marked belongs to the run that marked it, and this write says so
	// rather than taking it over. Every caller makes the dir itself, so a marker here is another run's.
	await fs.writeFile(path.join(baseDir, ISOLATION_OWNER_FILE), JSON.stringify(owner), { flag: "wx" });
}

/**
 * The owner recorded in `file` (a sandbox's marker or a baseline dir's record), or `undefined` when there is no
 * verifiable owner: the file is missing, is not JSON, or names no positive integer pid or no string id. An empty
 * start token or launch counts as none.
 */
export async function readIsolationOwner(file: string): Promise<IsolationOwner | undefined> {
	let decoded: unknown;
	try {
		decoded = await Bun.file(file).json();
	} catch {
		return undefined;
	}
	if (typeof decoded !== "object" || decoded === null || !("pid" in decoded) || !("id" in decoded)) return undefined;
	const { pid, id } = decoded;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof id !== "string") return undefined;
	const startToken = "startToken" in decoded ? decoded.startToken : undefined;
	const launch = "launch" in decoded ? decoded.launch : undefined;
	return {
		pid,
		id,
		...(typeof startToken === "string" && startToken.length > 0 ? { startToken } : {}),
		...(typeof launch === "string" && launch.length > 0 ? { launch } : {}),
	};
}

/**
 * Whether the process `owner` names still runs. `process.kill(pid, 0)` can fail
 * with `EPERM` even when the process is alive, so only an explicit `ESRCH` ("no
 * such process") counts as dead; any other error is treated as alive to avoid
 * deleting a sandbox that is actually in use. When the owner carries a
 * {@link IsolationOwner.startToken}, a live pid whose current token no longer
 * matches is a recycled pid — a different process — and counts as dead.
 */
export async function isOwnerProcessLive(owner: Pick<IsolationOwner, "pid" | "startToken">): Promise<boolean> {
	try {
		process.kill(owner.pid, 0);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
	}
	// The pid is live (or unknowable via EPERM). Reject a recycled pid: if the
	// owner pinned its start-time token, the process wearing that pid now must
	// still present the same token.
	if (owner.startToken !== undefined) {
		const current = await processStartToken(owner.pid);
		if (current !== null && current !== owner.startToken) return false;
	}
	return true;
}

/**
 * Whether a live omp process still owns the sandbox at `baseDir`.
 *
 * A missing or malformed marker means no verifiable owner — a crashed run or a
 * sandbox from before markers existed, both safe to reclaim
 * ({@link readIsolationOwner}). Otherwise the owner's process decides
 * ({@link isOwnerProcessLive}).
 */
export async function hasLiveIsolationOwner(baseDir: string): Promise<boolean> {
	const owner = await readIsolationOwner(path.join(baseDir, ISOLATION_OWNER_FILE));
	return owner !== undefined && (await isOwnerProcessLive(owner));
}

/**
 * The slots the runs of this process hold open, by resolved dir: the agent id of the run working in each. A run takes
 * its slot as its workspace opens and gives it back when that workspace is torn down or retained, so a second session
 * of this process with the same agent id and repository root is told whose slot it is instead of reclaiming it. The
 * marker cannot say this: it names this very process, and what a run of this process left behind is reclaimable.
 */
const slotsHeldHere = new Map<string, string>();

/** Record that the run of agent `id` works in `baseDir`, until {@link releaseIsolationSlotHold}. */
export function holdIsolationSlot(baseDir: string, id: string): void {
	slotsHeldHere.set(path.resolve(baseDir), id);
}

/** Give back a hold {@link holdIsolationSlot} took; a dir no run of this process holds stays as it is. */
export function releaseIsolationSlotHold(baseDir: string): void {
	slotsHeldHere.delete(path.resolve(baseDir));
}

/**
 * Refuse the slot at `baseDir` while a run still works in it: a run of this process holding it open
 * ({@link holdIsolationSlot}), or a marker naming another process that still runs ({@link hasLiveIsolationOwner}).
 * That run works in this dir, and what it keeps there — a native mount, an ovnfs checkout record, a baseline — is its
 * own. No other run may remove any of it, so the one that wants the slot says whose it is and stops instead. A marker
 * of a run that is gone is reclaimed as before, and so is a slot this process left behind with no run holding it.
 */
export async function refuseLiveSlotHolder(baseDir: string): Promise<void> {
	const heldBy = slotsHeldHere.get(path.resolve(baseDir));
	if (heldBy !== undefined) {
		throw new Error(
			`isolation failed: the slot ${baseDir} belongs to the run of agent id ${JSON.stringify(heldBy)} in this process, whose workspace is open; its workspace stays as it is. Wait for that run to end, or start this run with a different agent id.`,
		);
	}
	const owner = await readIsolationOwner(path.join(baseDir, ISOLATION_OWNER_FILE));
	if (owner === undefined || owner.pid === process.pid) return;
	if (!(await isOwnerProcessLive(owner))) return;
	throw new Error(
		`isolation failed: the slot ${baseDir} belongs to the run of agent id ${JSON.stringify(owner.id)} in another omp process (pid ${owner.pid}), which still runs; its workspace stays as it is. Wait for that run to end, or start this run with a different agent id.`,
	);
}

/**
 * Infix of the private dir an isolated run keeps its baseline in (the parent checkout's uncommitted change). The dir
 * is beside the run's task-isolation dir, as `<task-isolation dir>.baseline-XXXXXX` (mode 0700, {@link makeBaselineDir}):
 * outside the dir a retained workspace moves, so the move never carries the baseline with it. Its name ties it to that
 * dir, which is named for the run's repository and agent id (`taskIsolationBaseDir`).
 */
const BASELINE_DIR_INFIX = ".baseline-";

/** The prefix of the baseline dir names of the run whose task-isolation dir is `baseDir`. */
export function isolationBaselinePrefix(baseDir: string): string {
	return `${baseDir}${BASELINE_DIR_INFIX}`;
}

/** The file in a baseline dir that holds the baseline itself. */
export const ISOLATION_BASELINE_FILE = "baseline.json";

/**
 * The record in a baseline dir naming the run that made it ({@link writeBaselineOwner}). Not named as a sandbox's
 * marker ({@link ISOLATION_OWNER_FILE}), which would make `omp worktree clear` read the baseline dir as a sandbox.
 */
export const ISOLATION_BASELINE_OWNER_FILE = "owner.json";

/** The only files a baseline dir holds. */
const BASELINE_DIR_FILES: ReadonlySet<string> = new Set([ISOLATION_BASELINE_FILE, ISOLATION_BASELINE_OWNER_FILE]);

/**
 * The task-isolation dir of the run whose baseline dir is `dir`, or `undefined` when `dir` is not named as one (see
 * {@link isolationBaselinePrefix}). The name alone does not make a baseline dir ({@link holdsOnlyBaselineFiles}). The
 * baseline is in use while the run that made it holds it ({@link hasLiveBaselineOwner}), whoever owns that dir now.
 */
export function isolationBaselineSlot(dir: string): string | undefined {
	const name = path.basename(dir);
	const at = name.lastIndexOf(BASELINE_DIR_INFIX);
	const suffix = name.slice(at + BASELINE_DIR_INFIX.length);
	if (at <= 0 || suffix.length === 0 || suffix.includes(".")) return undefined;
	return path.join(path.dirname(dir), name.slice(0, at));
}

/**
 * Whether `dir` holds nothing but a baseline dir's own files ({@link ISOLATION_BASELINE_FILE},
 * {@link ISOLATION_BASELINE_OWNER_FILE}), or nothing at all; `false` when it cannot be read. A dir named as a baseline
 * dir that holds anything else is not one (a legacy project dir whose name reads as one), and is never removed as one.
 */
export async function holdsOnlyBaselineFiles(dir: string): Promise<boolean> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
	return entries !== undefined && entries.every(entry => entry.isFile() && BASELINE_DIR_FILES.has(entry.name));
}

/**
 * Record, in the baseline dir `dir` of agent `id`'s run in the task-isolation dir `slot`, the run that made it: this
 * process, and the launch the slot's marker names when that marker names this process (the run's own launch, written
 * as its workspace opened). Mode 0600; fails when a record is there already.
 */
export async function writeBaselineOwner(dir: string, slot: string, id: string): Promise<void> {
	const self = await ownProcess();
	const marker = await readIsolationOwner(path.join(slot, ISOLATION_OWNER_FILE));
	const launch = marker !== undefined && sameProcess(marker, self) ? marker.launch : undefined;
	const record: IsolationOwner = {
		pid: self.pid,
		id,
		...(self.startToken ? { startToken: self.startToken } : {}),
		...(launch ? { launch } : {}),
	};
	await fs.writeFile(path.join(dir, ISOLATION_BASELINE_OWNER_FILE), JSON.stringify(record), {
		mode: 0o600,
		flag: "wx",
	});
}

/** Where {@link makeBaselineDir} makes a baseline dir, inside the task-isolation dir, before it holds its record. */
const BASELINE_STAGING_PREFIX = "baseline-staging-";

/** How many names {@link makeBaselineDir} tries for a baseline dir before it gives up. */
const BASELINE_NAME_ATTEMPTS = 8;

/**
 * Make the baseline dir of agent `id`'s run in the task-isolation dir `slot` (mode 0700) and return it: a dir beside
 * `slot` named for it ({@link isolationBaselinePrefix}) that holds the run's record ({@link writeBaselineOwner}) from
 * the moment it has that name, so `omp worktree clear` never finds it without one. The dir is made inside `slot` first,
 * where `clear` sees only the live sandbox (a crash leaves it there, and `clear` removes it with the dead sandbox), and
 * moved beside `slot` once the record is in it, under a name nothing holds: a move replaces an empty dir of the same
 * name. When it cannot be made, nothing of it is left.
 */
export async function makeBaselineDir(slot: string, id: string): Promise<string> {
	const staging = await fs.mkdtemp(path.join(slot, BASELINE_STAGING_PREFIX));
	try {
		await writeBaselineOwner(staging, slot, id);
		for (let attempt = 1; attempt <= BASELINE_NAME_ATTEMPTS; attempt++) {
			// Six random characters, as `fs.mkdtemp` would add; a move would replace an empty dir of the same name.
			const dir = `${isolationBaselinePrefix(slot)}${crypto.randomUUID().slice(0, 6)}`;
			const taken = await fs.lstat(dir).then(
				() => true,
				() => false,
			);
			if (taken) continue;
			try {
				await fs.rename(staging, dir);
				return dir;
			} catch (error) {
				// Another dir took the name since: try the next one.
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
			}
		}
		throw new Error(`no free baseline dir name beside ${slot} after ${BASELINE_NAME_ATTEMPTS} tries`);
	} catch (error) {
		await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
}

/** Remove the record in the baseline dir `dir`: its run is done with the baseline. Best effort; never throws. */
export async function withdrawBaselineOwner(dir: string): Promise<void> {
	try {
		await fs.rm(path.join(dir, ISOLATION_BASELINE_OWNER_FILE), { force: true });
	} catch {
		// The record stays: the baseline then goes once its run's process is gone, or launched the slot again.
	}
}

/**
 * Whether the run that made the baseline dir `dir`, beside the task-isolation dir `slot`, still holds it: its record
 * is there ({@link withdrawBaselineOwner} removes it once the run is done with it), its process is live, and that
 * process has not launched the slot again since. A process holds one launch of a slot at a time (the agent id must be
 * free before its workspace opens), so when the slot's marker names the record's process with another launch, the run
 * that made the baseline is over. Another process owning the slot changes nothing.
 */
export async function hasLiveBaselineOwner(dir: string, slot: string): Promise<boolean> {
	const record = await readIsolationOwner(path.join(dir, ISOLATION_BASELINE_OWNER_FILE));
	if (record === undefined || !(await isOwnerProcessLive(record))) return false;
	if (record.launch === undefined) return true;
	const marker = await readIsolationOwner(path.join(slot, ISOLATION_OWNER_FILE));
	return !(marker?.launch !== undefined && sameProcess(marker, record) && marker.launch !== record.launch);
}

/** Sidecar recording the native-teardown backend of a retained workspace. */
export const RETAINED_BACKEND_FILE = ".omp-retained-backend.json";

/**
 * Backends whose workspaces `omp worktree clear` must not remove with plain
 * recursive `rm`, but route through native `isoStop` teardown instead:
 * mounts (overlayfs, projfs), where `rm` destroys the preserved layer and
 * fails on the mountpoint, and Btrfs subvolumes, whose root is only removable
 * via subvolume delete (its `stop` falls back to plain `rm` for ordinary
 * dirs, so routing it is always safe). Plain-copy and reflink backends need
 * no teardown — and their `stop` routines delete data themselves, so they
 * must never be routed through it.
 *
 * Notably absent: ZFS clones also need dataset-aware teardown, but `isoStop`
 * locates the dataset by its recorded mountpoint property, which no longer
 * matches after the retain rename — that needs pi-iso mount-table support
 * before a sidecar here could help.
 */
export function needsNativeTeardown(backend: unknown): backend is number {
	return backend === IsoBackendKind.Overlayfs || backend === IsoBackendKind.Projfs || backend === IsoBackendKind.Btrfs;
}

/**
 * Record which backend built a retained workspace, so cleanup can route it
 * through native teardown before removal. Best-effort: retention stays valid
 * without it (the workspace merely falls back to plain recursive removal).
 */
export async function writeRetainedBackend(baseDir: string, backend: number): Promise<void> {
	await Bun.write(
		path.join(baseDir, RETAINED_BACKEND_FILE),
		JSON.stringify({ backend, retainedAt: new Date().toISOString() }),
	);
}

/**
 * Backend recorded for a retained workspace when it needs native teardown
 * before remove. `undefined` only when no sidecar exists. Any other read
 * problem (permissions, I/O, malformed JSON) throws instead of reading as
 * absent: the workspace may be a live mount whose guard must not be silently
 * bypassed — the caller then leaves it in place rather than removing through
 * the mount. A well-formed record for a backend needing no teardown keeps
 * today's removal behavior.
 */
export async function readRetainedMountBackend(dir: string): Promise<number | undefined> {
	const sidecar = path.join(dir, RETAINED_BACKEND_FILE);
	if (!(await Bun.file(sidecar).exists())) return undefined;
	const decoded: unknown = await Bun.file(sidecar).json();
	if (typeof decoded !== "object" || decoded === null || !("backend" in decoded)) {
		throw new Error(`retained-mount metadata at ${sidecar} is malformed`);
	}
	const backend = decoded.backend;
	if (typeof backend !== "number" || !Number.isInteger(backend)) {
		throw new Error(`retained-mount metadata at ${sidecar} is malformed`);
	}
	if (!needsNativeTeardown(backend)) return undefined;
	return backend;
}
