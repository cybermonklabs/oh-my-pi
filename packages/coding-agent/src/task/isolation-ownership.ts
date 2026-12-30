/**
 * Ownership of task-isolation sandboxes under `~/.omp/wt/`.
 *
 * Each isolation base dir (`ensureIsolation` in {@link ./worktree}) holds a
 * compact `m` mount plus a marker file naming the omp process that created
 * it. A run holds its slot through a kernel lease on a lock file beside the
 * slot ({@link takeIsolationSlot}), which the kernel drops when the process
 * dies: only a run that takes that lease may reclaim what the slot holds. The
 * marker names the run for messages and for `omp worktree clear`.
 * The baseline dir an isolated run keeps beside its sandbox holds a record of
 * its own, naming the run that made it ({@link writeBaselineOwner}).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { type FileLockHandle, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";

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
	/**
	 * The PID namespace {@link pid} is a pid of: the inode of `/proc/self/ns/pid` of the process that wrote the record,
	 * on Linux. A pid names a process only in its own PID namespace; a process in another one (another container, a run
	 * under `unshare --pid`) sees that pid as another process or as none (`ESRCH`), so it cannot tell whether the owner
	 * runs ({@link ownerLiveness}). Absent where the OS has no such file, and from records an older build wrote: where
	 * this process reads its own namespace, such a record is liveness unknown unless it was written before this host
	 * booted.
	 */
	pidNamespace?: number;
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

/**
 * The inode of this process's PID namespace (`/proc/self/ns/pid`), or `null` where the OS has none to read (it
 * names the namespace the process's pids are pids of; `unshare --pid` gives a child a new one).
 */
async function ownPidNamespace(): Promise<number | null> {
	if (process.platform !== "linux") return null;
	try {
		return (await fs.stat("/proc/self/ns/pid")).ino;
	} catch {
		return null;
	}
}

/** This host's boot time in ms since the epoch (`btime` in `/proc/stat`), or `null` where the OS has none to read. */
async function hostBootTime(): Promise<number | null> {
	if (process.platform !== "linux") return null;
	try {
		const btime = /^btime (\d+)$/m.exec(await Bun.file("/proc/stat").text());
		return btime ? Number(btime[1]) * 1000 : null;
	} catch {
		return null;
	}
}

/** This host's boot time, read once for this process. */
let bootTime: Promise<number | null> | undefined;

/**
 * Whether the record file `file` was last written before this host booted, so the process that wrote it is gone,
 * whatever its pid names now. `btime` is whole seconds, rounded down, so a record written in the second the host
 * booted does not pass. No boot time or no file: no proof.
 *
 * The limit of this proof: `btime` is the wall clock's time less the time since the boot, so a step of the wall clock
 * moves it. A record written after the boot but before the wall clock's first step forward after the boot (an NTP
 * sync soon after the boot) can carry an mtime before `btime` as a process reads it after that step, and its process
 * then reads as gone while it may run. Only a record written in that window can be misjudged so. The proof sees this
 * kernel's boot alone, too ({@link ownerLiveness}).
 */
async function writtenBeforeBoot(file: string): Promise<boolean> {
	bootTime ??= hostBootTime();
	const boot = await bootTime;
	if (boot === null) return false;
	const written = await fs.stat(file).then(
		stat => stat.mtimeMs,
		() => undefined,
	);
	return written !== undefined && written < boot;
}

/** This process's start token, read once: every isolated run it starts records the same one. */
let ownStartToken: Promise<string | null> | undefined;

/** This process's PID namespace, read once: a process stays in the one it started in. */
let ownNamespace: Promise<number | null> | undefined;

/**
 * This process, as the records it writes name it: its pid, its start token when the OS reports one, and the PID
 * namespace that pid is a pid of when the OS reports one.
 */
async function ownProcess(): Promise<Pick<IsolationOwner, "pid" | "startToken" | "pidNamespace">> {
	ownStartToken ??= processStartToken(process.pid);
	ownNamespace ??= ownPidNamespace();
	const [startToken, pidNamespace] = await Promise.all([ownStartToken, ownNamespace]);
	return {
		pid: process.pid,
		...(startToken ? { startToken } : {}),
		...(pidNamespace !== null ? { pidNamespace } : {}),
	};
}

/**
 * Whether `a` and `b` name the same process: the same pid in the same PID namespace, and the same start token or none
 * in either. A pid alone may have been recycled, or be another namespace's.
 */
function sameProcess(
	a: Pick<IsolationOwner, "pid" | "startToken" | "pidNamespace">,
	b: Pick<IsolationOwner, "pid" | "startToken" | "pidNamespace">,
) {
	return a.pid === b.pid && a.startToken === b.startToken && a.pidNamespace === b.pidNamespace;
}

/**
 * Record the current process as owner of the sandbox rooted at `baseDir`, with a new {@link IsolationOwner.launch}.
 *
 * Written before the isolation backend materialises `m` so a concurrent
 * `omp worktree clear` never sees an owner-less sandbox mid-creation. The run
 * writes it while it holds the slot's lease ({@link takeIsolationSlot}), in a
 * dir it made itself; the lease, not this file, says whose the slot is.
 */
export async function writeIsolationOwner(baseDir: string, id: string): Promise<void> {
	const { pid, startToken, pidNamespace } = await ownProcess();
	const owner: IsolationOwner = {
		pid,
		id,
		...(startToken ? { startToken } : {}),
		launch: crypto.randomUUID(),
		...(pidNamespace !== undefined ? { pidNamespace } : {}),
	};
	await fs.writeFile(path.join(baseDir, ISOLATION_OWNER_FILE), JSON.stringify(owner));
}

/**
 * The owner recorded in `file` (a sandbox's marker or a baseline dir's record), or `undefined` when there is no
 * verifiable owner: the file is missing, is not JSON, or names no positive integer pid or no string id. An empty
 * start token or launch, or a PID namespace that is no positive integer, counts as none.
 */
export async function readIsolationOwner(file: string): Promise<IsolationOwner | undefined> {
	return parseIsolationOwner(
		await Bun.file(file)
			.text()
			.catch(() => undefined),
	);
}

/** The owner a record's text names ({@link readIsolationOwner}), or `undefined` for no text or no verifiable owner. */
function parseIsolationOwner(text: string | undefined): IsolationOwner | undefined {
	if (text === undefined) return undefined;
	let decoded: unknown;
	try {
		decoded = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof decoded !== "object" || decoded === null || !("pid" in decoded) || !("id" in decoded)) return undefined;
	const { pid, id } = decoded;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof id !== "string") return undefined;
	const startToken = "startToken" in decoded ? decoded.startToken : undefined;
	const launch = "launch" in decoded ? decoded.launch : undefined;
	const pidNamespace = "pidNamespace" in decoded ? decoded.pidNamespace : undefined;
	return {
		pid,
		id,
		...(typeof startToken === "string" && startToken.length > 0 ? { startToken } : {}),
		...(typeof launch === "string" && launch.length > 0 ? { launch } : {}),
		...(typeof pidNamespace === "number" && Number.isInteger(pidNamespace) && pidNamespace > 0
			? { pidNamespace }
			: {}),
	};
}

/**
 * What a reader can tell of whether the process a record names still runs ({@link ownerLiveness}): `unknown` when the
 * record names a process in another PID namespace, or names none where this process reads its own.
 */
export type OwnerLiveness = "live" | "dead" | "unknown";

/**
 * Whether the process `owner` names still runs, as the record file `recordFile` names it. A record that names
 * another PID namespace than this process's ({@link IsolationOwner.pidNamespace}) reads `unknown`: there this
 * process's pids are other processes, so `process.kill` answers `ESRCH` for an owner that runs, and a live answer may
 * be another process. A record that names no PID namespace (an older build's) reads `unknown` too where this process
 * reads its own: its pid may be another namespace's, so an `ESRCH` here proves nothing. One proof overrides that: such
 * a record file last written before this host booted names a process that is gone, so it reads `dead`. Otherwise
 * `process.kill(pid, 0)` decides: it can fail with `EPERM` even when the process is alive, so only an explicit `ESRCH`
 * ("no such process") counts as dead, and any other error as alive, to avoid deleting a sandbox that is actually in
 * use. When the owner carries a {@link IsolationOwner.startToken}, a live pid whose current token no longer matches is
 * a recycled pid — a different process — and counts as dead.
 *
 * The boundary of this check: it sees processes of this kernel only. The namespace is the inode of
 * `/proc/self/ns/pid`, read on Linux alone; elsewhere no record names one, and a pid is judged as this host's. A
 * process behind another kernel that shares the slot's dir (a gVisor sandbox, a VM) names a namespace inode of that
 * kernel, which can equal one of this kernel's, and its pid then reads as this kernel's; the slot's lease, a lock of
 * this kernel, does not reach that process either. The boot proof reads this kernel's boot alone, and such a process
 * may have started before it and still run. A record of another namespace, which such a process names, stays
 * `unknown` however old it is. An older build's record names no namespace to tell such a process by: a writer behind
 * another kernel or sandbox whose record predates this kernel's boot reads as `dead`, while it may still run.
 */
export async function ownerLiveness(
	owner: Pick<IsolationOwner, "pid" | "startToken" | "pidNamespace">,
	recordFile?: string,
): Promise<OwnerLiveness> {
	const own = (await ownProcess()).pidNamespace;
	if (owner.pidNamespace !== undefined && owner.pidNamespace !== own) return "unknown";
	if (owner.pidNamespace === undefined && own !== undefined) {
		return recordFile !== undefined && (await writtenBeforeBoot(recordFile)) ? "dead" : "unknown";
	}
	try {
		process.kill(owner.pid, 0);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ESRCH") return "dead";
	}
	// The pid is live (or unknowable via EPERM). Reject a recycled pid: if the
	// owner pinned its start-time token, the process wearing that pid now must
	// still present the same token.
	if (owner.startToken !== undefined) {
		const current = await processStartToken(owner.pid);
		if (current !== null && current !== owner.startToken) return "dead";
	}
	return "live";
}

/**
 * Whether the process `owner` names, as the record file `recordFile` names it, may still run: it does, or this
 * process cannot tell ({@link ownerLiveness}, whose boundary holds here too: it sees processes of this kernel only).
 * Each reader keeps what such a process may still use.
 */
export async function isOwnerProcessLive(
	owner: Pick<IsolationOwner, "pid" | "startToken" | "pidNamespace">,
	recordFile?: string,
): Promise<boolean> {
	return (await ownerLiveness(owner, recordFile)) !== "dead";
}

/**
 * What the marker of the sandbox at `baseDir` names, and what this process can tell of whether that process still
 * runs ({@link ownerLiveness}); `undefined` for no verifiable owner — a crashed run or a sandbox from before markers
 * existed, both safe to reclaim ({@link readIsolationOwner}).
 */
export async function isolationOwnerLiveness(
	baseDir: string,
): Promise<{ owner: IsolationOwner; liveness: OwnerLiveness } | undefined> {
	const file = path.join(baseDir, ISOLATION_OWNER_FILE);
	const owner = await readIsolationOwner(file);
	return owner === undefined ? undefined : { owner, liveness: await ownerLiveness(owner, file) };
}

/**
 * Whether a live omp process may still own the sandbox at `baseDir`: its marker names a process that runs, or one
 * this process cannot judge ({@link isolationOwnerLiveness}).
 */
export async function hasLiveIsolationOwner(baseDir: string): Promise<boolean> {
	const marker = await isolationOwnerLiveness(baseDir);
	return marker !== undefined && marker.liveness !== "dead";
}

/**
 * What the owner record of the baseline dir `dir` names ({@link writeBaselineOwner}), and what this process can tell
 * of whether that process still runs ({@link ownerLiveness}); `undefined` for no record.
 */
export async function baselineOwnerLiveness(
	dir: string,
): Promise<{ owner: IsolationOwner; liveness: OwnerLiveness } | undefined> {
	const file = path.join(dir, ISOLATION_BASELINE_OWNER_FILE);
	const owner = await readIsolationOwner(file);
	return owner === undefined ? undefined : { owner, liveness: await ownerLiveness(owner, file) };
}

/**
 * The words for the run a record names whose liveness this process cannot judge ({@link ownerLiveness} `unknown`):
 * one in another PID namespace, or one an older build's record names with no namespace. `record` is what names it: a
 * slot's marker, or a baseline's owner record. For a message to quote.
 */
export async function describeUnjudgedOwner(
	owner: Pick<IsolationOwner, "id" | "pid" | "pidNamespace">,
	record: "marker" | "baseline" = "marker",
) {
	const names = record === "marker" ? "the slot's marker names" : "the baseline's owner record names";
	const run = `${names} the run of agent id ${JSON.stringify(owner.id)}, pid ${owner.pid}`;
	if (owner.pidNamespace === undefined) {
		return `${run}, and names no PID namespace (an older build's ${record === "marker" ? "marker" : "record"}, written since this host booted), so this process cannot tell whether that run is alive`;
	}
	const own = (await ownProcess()).pidNamespace;
	return `${run} in the PID namespace ${owner.pidNamespace}, which is not this process's (${own ?? "none it can read"}), so this process cannot tell whether that run is alive`;
}

/**
 * Check `captured`, what the run of agent `id` read of the slot `baseDir` whose lease it holds ({@link captureSlot},
 * the slot's marker among it), before that run reclaims what another run left there. The marker is judged as the
 * snapshot holds it, after the snapshot was taken, so a process that does not take the lease (an older build, or a
 * run that lost its lease) and wrote its marker before the snapshot is judged, and one that writes it after differs
 * from the snapshot:
 *
 * - A marker that names another process that runs, or one this process cannot judge ({@link ownerLiveness}: another
 *   PID namespace's, or an older build's marker that names no namespace and was written since this host booted),
 *   refuses the slot: that process may write there, and this run removes none of it. The refusal goes to the log, as
 *   a reclaim this run skipped, and is thrown; it names `omp worktree clear --all` as the way to remove the slot.
 * - A marker that names this process is an earlier run's of this process, whose work is reclaimed; one that names a
 *   process that is gone, or no marker, leaves the slot to this run.
 * - Then the marker is read again: one that appeared or changed since the snapshot refuses the slot.
 *
 * Each later move or removal checks the snapshot again first ({@link confirmSlotUnchanged}).
 */
export async function confirmSlotReclaimable(baseDir: string, id: string, captured: SlotSnapshot): Promise<void> {
	if (!(ISOLATION_OWNER_FILE in captured)) throw new Error(`the snapshot of the slot ${baseDir} holds no marker`);
	const markerText = captured[ISOLATION_OWNER_FILE];
	const owner = parseIsolationOwner(markerText);
	if (owner !== undefined && !sameProcess(owner, await ownProcess())) {
		const liveness = await ownerLiveness(owner, path.join(baseDir, ISOLATION_OWNER_FILE));
		if (liveness === "live") {
			logger.warn("isolation: skipped reclaiming a slot whose marker names a live process that holds no lease", {
				dir: baseDir,
				agentId: id,
				ownerId: owner.id,
				ownerPid: owner.pid,
			});
			throw new Error(
				`isolation failed: the slot ${baseDir} is in use by another omp process, which does not hold the slot's lease (the slot's marker names the run of agent id ${JSON.stringify(owner.id)}, pid ${owner.pid}, which is alive); this run (agent id ${JSON.stringify(id)}) removes none of it. Wait for that run to end, or start this run with a different agent id.`,
			);
		}
		if (liveness === "unknown") {
			logger.warn(
				owner.pidNamespace === undefined
					? "isolation: skipped reclaiming a slot whose marker names no PID namespace, an older build's written since this host booted, for a process that holds no lease"
					: "isolation: skipped reclaiming a slot whose marker names a process in another PID namespace that holds no lease",
				{
					dir: baseDir,
					agentId: id,
					ownerId: owner.id,
					ownerPid: owner.pid,
					ownerPidNamespace: owner.pidNamespace,
				},
			);
			throw new Error(
				`isolation failed: the slot ${baseDir} may be in use by another omp process, which does not hold the slot's lease (${await describeUnjudgedOwner(owner)}); this run (agent id ${JSON.stringify(id)}) removes none of it. Wait for that run to end, or start this run with a different agent id; once that run is gone, \`omp worktree clear --all\` removes the slot.`,
			);
		}
	}
	await slotTestHooks.afterSlotSnapshot(baseDir);
	const markerNow = await Bun.file(path.join(baseDir, ISOLATION_OWNER_FILE))
		.text()
		.catch(() => undefined);
	if (markerNow !== markerText) {
		throw new Error(
			`isolation failed: the marker of the slot ${baseDir} ${markerText === undefined ? "appeared" : "changed"} after the run of agent id ${JSON.stringify(id)} took the slot's lease and read the slot, so a process that does not take the lease writes there; this run removes and moves nothing of it. Stop that process, or start this run with a different agent id.`,
		);
	}
}

/**
 * What the marker of the slot `baseDir` says of the run it names, for a refusal to quote: the marker may still be an
 * earlier run's, so it is quoted as what the slot says, not as the run that holds the slot's lease.
 */
export async function describeSlotMarker(baseDir: string): Promise<string> {
	const owner = await readIsolationOwner(path.join(baseDir, ISOLATION_OWNER_FILE));
	return owner === undefined
		? "the slot names no run yet"
		: `the slot's marker names the run of agent id ${JSON.stringify(owner.id)}, pid ${owner.pid}`;
}

/**
 * How long a run waits for the run of this process that holds its slot and has not opened its workspace yet: a
 * launch still opening, or a cancelled launch whose late cleanup still runs under the slot's lease. A cancelled
 * checkout request ends as soon as the daemon reads the cancel; this bound covers a holder that never ends, which
 * keeps the slot while this run says so.
 */
const SLOT_HOLDER_WAIT_MS = 30_000;

/** A run of this process that holds a slot's lease. */
interface SlotHolder {
	/** The agent id of the run. */
	id: string;
	/** The kernel lease on the slot's lock file; kept here, so it lives exactly as long as the hold. */
	lease: FileLockHandle;
	/** Set once the run's workspace is open in the slot: a run that then wants the slot is refused at once. */
	open: boolean;
	/** The checkout request this run's record in the slot stands for, once it wrote one (ovnfs). */
	request?: string;
	/** Settles when the run opens its workspace or gives the slot back. */
	changed: PromiseWithResolvers<void>;
}

/** The runs of this process that hold a slot's lease, by resolved slot dir. */
const slotHolders = new Map<string, SlotHolder>();

/** A slot whose lease this run holds ({@link takeIsolationSlot}). */
export interface SlotHold {
	/** The checkout request of the last run of this process that this run waited for, when that run wrote one. */
	readonly waited: string | undefined;
	/** Name the checkout request this run's record stands for, so that a run waiting for this one knows it. */
	recordRequest(token: string): void;
	/** The run's workspace is open: a run that wants the slot from now on is refused at once. */
	markOpen(): void;
	/** Give the slot back: its lease ends, and a run waiting for it may take it. Calling it again does nothing. */
	release(): void;
}

/**
 * Give back the slot `key` that `holder` holds. The lease is let go of even when its lock file cannot be removed; that
 * file then stays, reads as not held, and the next run that takes the slot removes it as it gives the slot back. The
 * removal's error, which names the file and the errno, goes to the log.
 */
function releaseHolder(key: string, holder: SlotHolder): void {
	if (slotHolders.get(key) === holder) slotHolders.delete(key);
	try {
		holder.lease.release();
	} catch (err) {
		logger.warn("isolation: the slot's lease is let go, but its lock file could not be removed", {
			dir: key,
			agentId: holder.id,
			error: err instanceof Error ? err.message : String(err),
		});
	} finally {
		holder.changed.resolve();
	}
}

/**
 * Take the slot at `baseDir` for the run of agent `id`: the kernel lease on `<baseDir>.lock`, a lock file beside the
 * slot in the worktrees dir (never inside an overlay). The lease lasts until {@link SlotHold.release} or
 * {@link releaseIsolationSlotHold}, or until this process dies, when the kernel drops it. Only the run holding the
 * lease may remove or move what the slot holds, so two runs never reclaim one slot. The release removes the lock file
 * while it still holds the lease (`removeOnRelease`): a process that opened the file before the removal and locks it
 * after finds the path gone or naming a new file, and does not keep that lock. A lease that ends with its process
 * leaves its lock file, and the next run that takes the slot removes it as it gives the slot back.
 *
 * A slot a run of this process holds is refused at once when that run's workspace is open, and waited for (up to
 * {@link SLOT_HOLDER_WAIT_MS}) while it is not, since that run is still opening or a cancelled launch's late cleanup
 * still runs. A slot whose lease another process holds is refused at once. Each refusal names the slot and the
 * agent ids.
 */
export async function takeIsolationSlot(baseDir: string, id: string): Promise<SlotHold> {
	const key = path.resolve(baseDir);
	await fs.mkdir(path.dirname(key), { recursive: true });
	let waited: string | undefined;
	for (;;) {
		const holder = slotHolders.get(key);
		if (holder?.open) {
			throw new Error(
				`isolation failed: the slot ${baseDir} belongs to the run of agent id ${JSON.stringify(holder.id)} in this process, whose workspace is open; this run (agent id ${JSON.stringify(id)}) takes none of it. Wait for that run to end, or start this run with a different agent id.`,
			);
		}
		if (holder !== undefined) {
			await waitForSlotHolder(baseDir, key, holder, id);
			waited = holder.request;
			continue;
		}
		let lease: FileLockHandle | null;
		try {
			lease = tryAcquireFileLock(key, { removeOnRelease: true });
		} catch (err) {
			throw new Error(
				`isolation failed: could not take the lease on the lock file of the slot ${baseDir} for the run of agent id ${JSON.stringify(id)}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		if (lease === null) {
			// The lease says only that another process holds the slot. The marker may still be an earlier run's, until
			// the holder writes its own, so it is quoted as what the slot says, not as the holder.
			const marker = await describeSlotMarker(baseDir);
			throw new Error(
				`isolation failed: the slot ${baseDir} is held by another omp process, which holds the slot's lease (${marker}); this run (agent id ${JSON.stringify(id)}) takes none of it. Wait for that run to end, or start this run with a different agent id.`,
			);
		}
		const taken: SlotHolder = { id, lease, open: false, changed: Promise.withResolvers<void>() };
		slotHolders.set(key, taken);
		return {
			waited,
			recordRequest: token => {
				taken.request = token;
			},
			markOpen: () => {
				taken.open = true;
				taken.changed.resolve();
			},
			release: () => releaseHolder(key, taken),
		};
	}
}

/**
 * Wait until `holder`, the run of this process holding the slot at `baseDir`, opens its workspace or gives the slot
 * back. Once {@link SLOT_HOLDER_WAIT_MS} has passed with that run still holding the slot unopened, the run of agent
 * `id` is refused; a holder that ended by then is not, and the caller looks at the slot again.
 */
async function waitForSlotHolder(baseDir: string, key: string, holder: SlotHolder, id: string): Promise<void> {
	const expiry = Promise.withResolvers<"expired">();
	const timer = setTimeout(() => expiry.resolve("expired"), SLOT_HOLDER_WAIT_MS);
	try {
		const outcome = await Promise.race([holder.changed.promise.then(() => "changed" as const), expiry.promise]);
		if (outcome === "expired" && slotHolders.get(key) === holder && !holder.open) {
			throw new Error(
				`isolation failed: the slot ${baseDir} is held by the run of agent id ${JSON.stringify(holder.id)} in this process, which has neither opened its workspace nor given the slot back after ${SLOT_HOLDER_WAIT_MS} ms; this run (agent id ${JSON.stringify(id)}) takes none of it. Wait for that run to end, or start this run with a different agent id.`,
			);
		}
	} finally {
		clearTimeout(timer);
	}
}

/** Give back the slot at `baseDir` that a run of this process holds ({@link takeIsolationSlot}); none held, nothing done. */
export function releaseIsolationSlotHold(baseDir: string): void {
	const key = path.resolve(baseDir);
	const holder = slotHolders.get(key);
	if (holder !== undefined) releaseHolder(key, holder);
}

/** The agent id of the run of this process that holds the slot at `baseDir`, if one does. */
export function isolationSlotHolder(baseDir: string): string | undefined {
	return slotHolders.get(path.resolve(baseDir))?.id;
}

/** What a run does to a slot whose lease it holds, after {@link confirmSlotUnchanged}. */
export type SlotAction = "remove" | "remove-checkout" | "move";

/** Points a test can hold a run at. They do nothing in production. */
export const slotTestHooks = {
	/** Runs as a run holding a slot's lease is about to check the slot again and then act on it. */
	beforeSlotAction: async (_baseDir: string, _action: SlotAction): Promise<void> => {},
	/**
	 * Runs as a process holding a slot's lease (a run that reclaims the slot, or `omp worktree clear`) has judged the
	 * marker it read, before it reads the marker again.
	 */
	afterSlotSnapshot: async (_baseDir: string): Promise<void> => {},
};

/** What a run read of a slot whose lease it holds: the text of each named file in it, `undefined` for none. */
export type SlotSnapshot = Record<string, string | undefined>;

/** The text of each file `names` in the slot `baseDir`, as {@link confirmSlotUnchanged} compares it. */
export async function captureSlot(baseDir: string, names: readonly string[]): Promise<SlotSnapshot> {
	const snapshot: SlotSnapshot = {};
	for (const name of names) {
		snapshot[name] = await Bun.file(path.join(baseDir, name))
			.text()
			.catch(() => undefined);
	}
	return snapshot;
}

/**
 * Check, right before the run of agent `id` acts on the slot `baseDir` whose lease it holds, that each file it read
 * there still reads as `captured`. A run removes or moves only what it read under the lease; a file that changed
 * since was written by a process that does not take the lease, so the run acts on nothing and says so.
 */
export async function confirmSlotUnchanged(
	baseDir: string,
	id: string,
	captured: SlotSnapshot,
	action: SlotAction,
): Promise<void> {
	await slotTestHooks.beforeSlotAction(baseDir, action);
	const now = await captureSlot(baseDir, Object.keys(captured));
	const changed = Object.keys(captured).filter(name => now[name] !== captured[name]);
	if (changed.length === 0) return;
	throw new Error(
		`isolation failed: ${changed.join(" and ")} in the slot ${baseDir} changed after the run of agent id ${JSON.stringify(id)} took the slot's lease and read it, so a process that does not take the lease writes there; this run removes and moves nothing of it. Stop that process, or start this run with a different agent id.`,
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
		...(self.pidNamespace !== undefined ? { pidNamespace: self.pidNamespace } : {}),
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
 * is there ({@link withdrawBaselineOwner} removes it once the run is done with it), its process is live or this
 * process cannot judge it ({@link baselineOwnerLiveness}), and that process has not launched the slot again since. A
 * process holds one launch of a slot at a time (the agent id must be free before its workspace opens), so when the
 * slot's marker names the record's process with another launch, the run that made the baseline is over. Another
 * process owning the slot changes nothing.
 */
export async function hasLiveBaselineOwner(dir: string, slot: string): Promise<boolean> {
	const baseline = await baselineOwnerLiveness(dir);
	if (baseline === undefined || baseline.liveness === "dead") return false;
	const record = baseline.owner;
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
