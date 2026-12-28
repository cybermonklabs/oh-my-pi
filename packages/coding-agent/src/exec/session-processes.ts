/**
 * Processes a session's bash tool calls left running after the calls returned.
 *
 * Every bash tool run carries {@link BASH_SESSION_ENV}`=`{@link bashSessionTag}: the session
 * id plus the pid of the omp process that ran the call. Descendants inherit it across
 * reparenting and `setsid`, so the environment is the membership test (`cmd &`, `(cmd &)`,
 * `nohup cmd &`), together with the externals the session's shells hold (macOS hides the
 * environment of Apple-signed binaries). The pid decides ownership ({@link ownedTagged}):
 * another live omp opening the same session id (`omp render` on a copy of a live session, a
 * second resume) never sees, reminds about, or reaps the processes of the one running it,
 * while the orphans of an omp that is gone (crashed or killed before its session-end reap)
 * pass to the process resuming the session. Only roots are reported: a member whose parent is
 * not a member. Their descendants belong to them. A process that detached itself into a session
 * of its own ({@link detachedItself}) only inherited the tag: it and the root above it are left
 * alone.
 */
import {
	type HeldProcess,
	killProcessFamily,
	listProcessesWithEnvPrefix,
	processInfo,
	type TaggedProcess,
} from "@oh-my-pi/pi-natives";
import { isPidAlive } from "@oh-my-pi/pi-utils";

/** Environment variable naming the agent session whose bash tool call started a process. */
export const BASH_SESSION_ENV = "OMP_BASH_SESSION";

/**
 * {@link BASH_SESSION_ENV} value for the processes this omp process's bash calls start under
 * `sessionId`; empty when there is no session.
 */
export function bashSessionTag(sessionId: string): string {
	return sessionId ? `${sessionId}@${process.pid}` : "";
}

/** How many session runs started in this omp process ({@link beginSessionRun}), plus how many ended. */
let sessionRunEdges = 0;
/** Session runs started and not finished ({@link beginSessionRun}). */
let sessionRunsInFlight = 0;

/**
 * Starts counting a run that can leave a process a session's shell holds or that carries a
 * session's tag, from the moment that run's child is spawned: a command on a session shell (the
 * bash tool's, the user's, the evaluator's) counts from the spawn of its child until that child
 * settles, which outlasts the call that started it when a timeout or an abort leaves it running;
 * a bash tool call counts for its whole length, because it spawns on paths of its own (its pty,
 * its services). Returns the call that ends it. A listing of a session can be read as "nothing of
 * it can exist" only while no run is in flight and none started or ended
 * ({@link sessionRunEdgeCount}, {@link runsInFlight}): what a running command spawns after that
 * appears with no event here, because the shell spawns it, not this process.
 */
export function beginSessionRun(): () => void {
	sessionRunEdges++;
	sessionRunsInFlight++;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		sessionRunEdges++;
		sessionRunsInFlight--;
	};
}

/**
 * Counts one moment at which processes of a session became visible to a listing again: a shell
 * published in `retainedShells` after its release, which no scan sees while it is in neither map.
 * A listing taken before it is not read as quiet afterwards.
 */
export function noteSessionProcessesVisible(): void {
	sessionRunEdges++;
}

/** How many run starts and ends this process has counted ({@link beginSessionRun}). */
export function sessionRunEdgeCount(): number {
	return sessionRunEdges;
}

/** How many session runs are in flight ({@link beginSessionRun}). */
export function runsInFlight(): number {
	return sessionRunsInFlight;
}

/** {@link sessionRunEdgeCount} when this process minted each session id ({@link noteMintedSessionId}). */
const mintedAtRun = new Map<string, number>();

/**
 * Records that this process minted `sessionId`, at the current run-edge count, and returns it. No
 * earlier process ran a session this process minted, so nothing carries its tag or sits in its
 * shells until a run starts.
 */
export function noteMintedSessionId(sessionId: string): string {
	mintedAtRun.set(sessionId, sessionRunEdges);
	return sessionId;
}

/** The run-edge count when this process minted `sessionId`; undefined for an id it did not mint. */
export function sessionMintedAtRun(sessionId: string): number | undefined {
	return mintedAtRun.get(sessionId);
}

/** A leftover root: `nohup` when it ignores SIGHUP, else `&`. */
export interface LeftoverProcess {
	pid: number;
	command: string;
	/** ms since the epoch */
	startedAt: number;
	kind: "&" | "nohup";
}

/**
 * What a listing of a session's leftovers saw: the leftover roots, and whether any process
 * carried the session's tag (this omp process's or another's, a leftover or not) or was held by
 * the session's shells. Without one, nothing becomes a leftover of the session until a run starts.
 */
export interface LeftoverListing {
	roots: LeftoverProcess[];
	sawSessionProcess: boolean;
}

/**
 * Leftover roots of the processes tagged with `sessionId` that this omp process owns
 * ({@link ownedTagged}) plus `held` (externals the session's
 * shells hold: macOS hides the env of platform binaries, so the tag scan misses
 * `/bin/sleep 9 &`), minus the roots holding one of `excludedPids` (running bash calls,
 * service units) or a process that detached itself in their tree. A held process the shell's
 * `nohup` started is `nohup` even though that `nohup` leaves SIGHUP unmasked. Beside an excluded
 * pid, what hangs below a live process that cannot be read is left out too: it may be a service's.
 *
 * `excludedAfterScan` is read once the process table is collected and joins `excludedPids`
 * before any root is chosen: pids that keep changing (a running job's externals) and were
 * started during the scan go through the same ancestry checks as the rest.
 */
export function listLeftoverProcesses(
	sessionId: string,
	held: readonly HeldProcess[],
	excludedPids: Iterable<number>,
	excludedAfterScan: () => Iterable<number>,
): LeftoverListing {
	if (!sessionId) return { roots: [], sawSessionProcess: false };
	const tagged = listProcessesWithEnvPrefix(BASH_SESSION_ENV, `${sessionId}@`);
	const sawSessionProcess = tagged.length > 0 || held.length > 0;
	const procs = ownedTagged(sessionId, tagged);
	const seen = new Set(procs.map(proc => proc.pid));
	const unseen = held.filter(proc => !seen.has(proc.pid)).map(proc => proc.pid);
	if (unseen.length > 0) procs.push(...processInfo(unseen));
	const detached = new Set(held.filter(proc => proc.detached).map(proc => proc.pid));
	const excluded = new Set(excludedPids);
	for (const pid of excludedAfterScan()) excluded.add(pid);
	const ownTag = bashSessionTag(sessionId);
	for (const proc of procs) if (detachedItself(proc, ownTag)) excluded.add(proc.pid);
	// Real ppids for pids the env scan misses (macOS hides the env of Apple-signed binaries), looked
	// up one level of parents at a time; a lookup reads the pids it is asked for and no others.
	const realPpids = new Map<number, number>();
	if (excluded.size > 0) {
		const known = new Map(procs.map(proc => [proc.pid, proc.ppid]));
		const attempted = new Set<number>();
		let frontier = new Set<number>([...excluded, process.pid]);
		for (const ppid of known.values()) if (ppid > 1 && !known.has(ppid)) frontier.add(ppid);
		while (frontier.size > 0) {
			frontier = new Set([...frontier].filter(pid => !attempted.has(pid)));
			for (const pid of frontier) attempted.add(pid);
			for (const proc of processInfo([...frontier])) {
				known.set(proc.pid, proc.ppid);
				realPpids.set(proc.pid, proc.ppid);
				if (proc.ppid > 1 && proc.ppid !== proc.pid && !known.has(proc.ppid)) frontier.add(proc.ppid);
			}
		}
		// A pid without a record that signal 0 still finds is one the system hides, as Linux `hidepid` hides
		// `sudo` (or a zombie nobody has reaped yet): what stands above it is unknown. Above omp itself that
		// says nothing about the processes omp started.
		const ownChain = new Set<number>();
		for (let pid: number | undefined = process.pid; pid !== undefined && !ownChain.has(pid); pid = known.get(pid)) {
			ownChain.add(pid);
		}
		for (const pid of attempted) {
			if (!known.has(pid) && !ownChain.has(pid) && isPidAlive(pid)) excluded.add(pid);
		}
	}
	return { roots: leftoverRoots(procs, excluded, detached, realPpids), sawSessionProcess };
}

/**
 * Whether `proc`, tagged `ownTag` by this omp process, detached itself from the bash call that
 * started it (`setsid`: a daemon such as `ovnfs serve`, `setsid cmd`). The shell makes each
 * external it spawns a session leader that stays this process's child until it exits, so a
 * session leader with another parent started its session itself. Undecidable for the orphans of
 * a gone omp: the shell's own externals lost their parent too, so those stay leftovers.
 */
function detachedItself(proc: TaggedProcess, ownTag: string): boolean {
	return proc.envValue === ownTag && proc.sid === proc.pid && proc.ppid !== process.pid;
}

/**
 * The processes of `tagged` (scanned for `sessionId`'s tag prefix) this omp process owns: those
 * its own bash calls tagged, and those whose tagging omp is gone. A tag's owner is live while a
 * process holds its pid that started no later than the tagged process; one started after it took
 * a reused pid. `lookup` resolves the owner pids ({@link processInfo}).
 */
export function ownedTagged(
	sessionId: string,
	tagged: readonly TaggedProcess[],
	lookup: (pids: number[]) => TaggedProcess[] = processInfo,
): TaggedProcess[] {
	const prefix = `${sessionId}@`;
	const ownerOf = (proc: TaggedProcess): number | undefined => {
		const owner = proc.envValue?.startsWith(prefix) ? proc.envValue.slice(prefix.length) : "";
		return /^[1-9]\d*$/.test(owner) ? Number(owner) : undefined;
	};
	const foreign = new Set<number>();
	for (const proc of tagged) {
		const owner = ownerOf(proc);
		if (owner !== undefined && owner !== process.pid) foreign.add(owner);
	}
	const holders = new Map(foreign.size > 0 ? lookup([...foreign]).map(proc => [proc.pid, proc]) : []);
	return tagged.filter(proc => {
		const owner = ownerOf(proc);
		if (owner === undefined) return false;
		if (owner === process.pid) return true;
		const holder = holders.get(owner);
		return holder === undefined || holder.startedAt > proc.startedAt;
	});
}

/**
 * Tagged roots of `tagged` neither in `excluded` nor descended (within `tagged`) from it; a
 * root is `nohup` when it ignores SIGHUP or is in `detached`. `realPpids` carries ppids for
 * pids missing from `tagged` (macOS hides the env of Apple-signed binaries); without it the
 * excluded-ancestor checks only see the tagged chain. Pure: all lookups happen up front.
 */
export function leftoverRoots(
	tagged: readonly TaggedProcess[],
	excluded: ReadonlySet<number>,
	detached: ReadonlySet<number> = new Set(),
	realPpids: ReadonlyMap<number, number> = new Map(),
): LeftoverProcess[] {
	const byPid = new Map(tagged.map(proc => [proc.pid, proc]));
	/** Real ppid of `pid`: the tagged entry when present, else the pre-resolved snapshot. */
	const ppidOf = (pid: number): number => byPid.get(pid)?.ppid ?? realPpids.get(pid) ?? 0;
	const roots: LeftoverProcess[] = [];
	if (excluded.size === 0) {
		for (const proc of tagged) {
			if (byPid.has(proc.ppid)) continue;
			roots.push({
				pid: proc.pid,
				command: proc.command,
				startedAt: proc.startedAt,
				kind: proc.ignoresHangup || detached.has(proc.pid) ? "nohup" : "&",
			});
		}
		return roots;
	}
	// The root above an excluded pid owns it: killing that root's family would take it down.
	const excludedRoots = new Set<number>();
	for (const pid of excluded) {
		let top: number | undefined;
		for (let cur = pid; cur > 1; cur = ppidOf(cur)) {
			if (byPid.has(cur)) top = cur;
			if (ppidOf(cur) === cur) break;
		}
		if (top !== undefined) excludedRoots.add(top);
	}
	/** A tagged process is under an excluded pid when its real parent chain reaches one: the
	 * env scan misses Apple-signed intermediates (macOS), so the tagged chain alone is not enough. */
	const underExcluded = (proc: TaggedProcess): boolean => {
		for (let cur = proc.ppid; cur > 1; cur = ppidOf(cur)) {
			if (excluded.has(cur) || ppidOf(cur) === cur) return excluded.has(cur);
		}
		return false;
	};
	for (const proc of tagged) {
		if (byPid.has(proc.ppid) || excludedRoots.has(proc.pid) || underExcluded(proc)) continue;
		roots.push({
			pid: proc.pid,
			command: proc.command,
			startedAt: proc.startedAt,
			kind: proc.ignoresHangup || detached.has(proc.pid) ? "nohup" : "&",
		});
	}
	return roots;
}

/**
 * SIGKILLs the families of the `&` leftovers; `nohup`'d processes and everything under them
 * survive. Returns the number of processes signalled.
 */
export function killLeftoverProcesses(leftovers: readonly LeftoverProcess[]): number {
	const pids = leftovers.filter(proc => proc.kind === "&").map(proc => proc.pid);
	if (pids.length === 0) return 0;
	return killProcessFamily(pids, { spareHangupIgnoring: true });
}
