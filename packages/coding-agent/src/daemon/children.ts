/**
 * {@link ManagedChild} over native raw fds: the daemon owns the pipe ends as
 * plain file descriptors, so a child keeps running and stays reachable across
 * an in-place `execReplace` of the daemon.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { FdStream, Process, type RawChild, type RawExit, reapChild, spawnRaw } from "@oh-my-pi/pi-natives";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { managedChildEnv } from "../subprocess/worker-client";
import type { ChildExit, ChildSpawn, ManagedChild, ManagedChildState } from "./module";
import type { StoredUnit } from "./store";

/** How long a reaped child's pipes get to deliver output written right before its exit. */
const OUTPUT_DRAIN_GRACE_MS = 2_000;

/** Allowed skew between a recorded and an observed process start time. */
const START_TIME_TOLERANCE_MS = 1_000;

type Liveness = "live" | "gone" | "unknown";

/** Start time of a live `pid` (ms since epoch), or undefined when it is gone or unknown. */
export function processStartTime(pid: number): number | undefined {
	return Process.fromPid(pid)?.startTime() ?? undefined;
}

/** Whether `pid` is alive and is still the process that started at `startedAt`. */
export function isSameProcess(pid: number, startedAt: number | undefined): boolean {
	const process = Process.fromPid(pid);
	if (!process || process.status() !== "running") return false;
	if (startedAt === undefined) return true;
	const observed = process.startTime();
	return observed !== null && Math.abs(observed - startedAt) <= START_TIME_TOLERANCE_MS;
}

export function isRecordedPipe({ proc, policy, snapshot }: Pick<StoredUnit, "proc" | "policy" | "snapshot">): boolean {
	return process.platform !== "win32" && !!proc && !proc.pty && policy.survive !== "detached" && !snapshot.adopted;
}

function unverifiedGroupLiveness(pgid: number): Liveness {
	if (pgid <= 1) return "unknown";
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
	}
	// A group number without a matching leader can belong to a different launch.
	return "unknown";
}

/** Check the recorded identity without treating an unreadable PID as gone. */
export function managedProcessLiveness(
	pid: number,
	startedAt: number | undefined,
	processStart: string | undefined,
	pipe?: { stopping?: boolean; requireReap?: boolean },
): Liveness {
	const target = Process.fromPid(pid);
	if (target) {
		const running = target.status() === "running";
		if (!running && !pipe) return "gone";
		if (processStart !== undefined) {
			const mark = target.startMark;
			if (mark === null) return "unknown";
			// A process group keeps its number reserved against PID reuse until it ends.
			if (mark !== processStart) return "gone";
		} else {
			if (pipe) return "unknown";
			if (startedAt !== undefined) {
				const observed = target.startTime();
				if (observed === null) return "unknown";
				if (Math.abs(observed - startedAt) > START_TIME_TOLERANCE_MS) return "gone";
			}
		}
		if (!pipe || running) return "live";
		if (pipe.requireReap) return "unknown";
		if (pipe.stopping) return "live";
		const group = groupLiveness(pid, true);
		// The pin records identity but cannot stop another daemon from reaping its child.
		const currentMark = Process.fromPid(pid)?.startMark;
		if (currentMark == null) return unverifiedGroupLiveness(pid);
		return currentMark === processStart ? group : "gone";
	}
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return pipe ? unverifiedGroupLiveness(pid) : "gone";
	}
	return "unknown";
}

/**
 * SIGKILL process group `pgid` until no live member is left; rejects at `timeoutMs` with one still
 * live, or when the group's members cannot be listed.
 *
 * The caller must hold the group's leader unreaped ({@link LaunchedChild.hold}). The kernel keeps a
 * group's number while any of its processes, a zombie included, is unreaped, so the held leader keeps
 * `pgid` naming this group alone. Without that hold the number can name another process's group once
 * the leader is reaped and the last member exits.
 */
export async function killHeldGroup(pgid: number, timeoutMs: number, name: string): Promise<void> {
	if (process.platform === "win32") return;
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const before = groupLiveness(pgid);
		// Members can change between listing and reading their state. Signal the
		// held group before confirming an apparently empty scan.
		Process.killGroup(pgid, os.constants.signals.SIGKILL);
		if (before === "gone" && groupLiveness(pgid) === "gone") return;
		if (performance.now() >= deadline) throw new Error(`Unit ${name} did not stop`);
		await Bun.sleep(10);
	}
}

interface ProcStat {
	state: string;
	parent: number;
	group: number;
	threadCount: number;
	startTick: string;
}

function readProcStat(file: string): ProcStat | null | undefined {
	try {
		const stat = fs.readFileSync(file, "utf8");
		const end = stat.lastIndexOf(")");
		if (end < 0) return null;
		const fields = stat.slice(end + 2).split(" ");
		const [state, parent, group] = fields;
		const startTick = fields[19];
		if (state?.length !== 1 || !parent || !/^\d+$/.test(parent) || !group || !/^\d+$/.test(group)) return null;
		if (!startTick || !/^\d+$/.test(startTick)) return null;
		return { state, parent: Number(parent), group: Number(group), threadCount: Number(fields[17]), startTick };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ESRCH" ? undefined : null;
	}
}

function isExitedProcState(state: string): boolean {
	return state === "Z" || state === "X";
}

function linuxThreadGroupLiveness(pid: string, pgid: number): Liveness {
	const taskDir = `/proc/${pid}/task`;
	try {
		const threads = fs.readdirSync(taskDir).filter(tid => /^\d+$/.test(tid));
		if (threads.length === 0) return "unknown";
		let incomplete = false;
		for (const tid of threads) {
			if (tid === pid) continue;
			const thread = readProcStat(`${taskDir}/${tid}/stat`);
			if (thread?.group !== pgid) incomplete = true;
			else if (!isExitedProcState(thread.state)) return "live";
		}
		const later = fs.readdirSync(taskDir).filter(tid => /^\d+$/.test(tid));
		// A sibling can exec under the leader's ID while its own ID disappears.
		const leader = readProcStat(`/proc/${pid}/stat`);
		if (leader?.group !== pgid) return "unknown";
		if (!isExitedProcState(leader.state)) return "live";
		const listed = new Set(threads);
		return incomplete || later.length !== listed.size || later.some(tid => !listed.has(tid)) ? "unknown" : "gone";
	} catch {
		return "unknown";
	}
}

/** Query the launch group by membership. An unreadable entry can still belong to it. */
function groupLiveness(pgid: number, verifyListing = false): Liveness {
	if (process.platform === "linux") {
		const entries = fs.readdirSync("/proc");
		for (const entry of entries) {
			if (!/^\d+$/.test(entry)) continue;
			const member = readProcStat(`/proc/${entry}/stat`);
			if (member === null) return "unknown";
			if (member?.group !== pgid) continue;
			if (!isExitedProcState(member.state)) return "live";
			// An exited main thread with no siblings needs no task listing.
			if (member.threadCount === 1) continue;
			const threads = linuxThreadGroupLiveness(entry, pgid);
			if (threads !== "gone") return threads;
		}
		if (verifyListing) {
			const listed = new Set(entries);
			if (fs.readdirSync("/proc").some(entry => /^\d+$/.test(entry) && !listed.has(entry))) return "unknown";
		}
		return "gone";
	}
	const listing = Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid=,stat="], { stdout: "pipe", stderr: "pipe" });
	if (!listing.success) throw new Error(`ps failed: ${listing.stderr.toString().trim()}`);
	for (const line of listing.stdout.toString().split("\n")) {
		const [pid, group, state] = line.trim().split(/\s+/);
		if (Number(group) === pgid && Number(pid) > 0 && !state?.startsWith("Z")) return "live";
	}
	return "gone";
}

function exitedProcessParent(pid: number): number | undefined {
	const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "ppid=,stat="], { stdout: "pipe", stderr: "pipe" });
	if (!result.success) return undefined;
	const [parent, state] = result.stdout.toString().trim().split(/\s+/);
	if (parent && /^\d+$/.test(parent) && state?.startsWith("Z")) return Number(parent);
}

export interface RecoveredPipeTarget {
	pid: number;
	processStart?: string;
	/** Field 22 from the previous image, sampled before it gave up the wait. */
	startTick?: string;
}

function inspectInheritedPipe({ pid, processStart, startTick }: RecoveredPipeTarget, allowUnmarkedReap: boolean) {
	const target = Process.fromPid(pid);
	if (!target) return undefined;
	const running = target.status() === "running";
	const stat = process.platform === "linux" ? readProcStat(`/proc/${pid}/stat`) : undefined;
	if (process.platform === "linux" && !stat) return undefined;
	if (!running && stat && (stat.threadCount !== 1 || !isExitedProcState(stat.state))) return undefined;
	const parent = stat?.parent ?? (running ? target.ppid : exitedProcessParent(pid));
	if (parent == null) return undefined;
	const verified = processStart !== undefined || startTick !== undefined;
	if (processStart !== undefined) {
		const mark = target.startMark;
		if (mark !== processStart && (mark !== null || startTick === undefined)) return undefined;
	}
	if (startTick !== undefined && stat?.startTick !== startTick) return undefined;
	if (!verified && (!allowUnmarkedReap || running || parent !== process.pid)) return undefined;
	return { target, parent, running, verified, startTick: stat?.startTick };
}

/** Settle an inherited pipe whose descriptors could not be attached. */
export async function reapInheritedPipe(
	identity: RecoveredPipeTarget,
	allowUnmarkedReap: boolean,
	stop?: { gracefulMs: number; timeoutMs: number; name: string },
): Promise<boolean> {
	const child = inspectInheritedPipe(identity, allowUnmarkedReap);
	if (!child) return false;
	if (stop && child.verified && child.parent === process.pid) {
		const { gracefulMs, timeoutMs, name } = stop;
		if (child.running && !(await child.target.terminate({ group: false, gracefulMs, timeoutMs }))) return false;
		const stopped = inspectInheritedPipe(identity, false);
		if (!stopped || stopped.running || stopped.parent !== process.pid) return false;
		// This recovery owns the wait. Holding the unreaped leader reserves its group number.
		await killHeldGroup(identity.pid, timeoutMs, name);
	} else if (child.running) {
		return false;
	}
	if (groupLiveness(identity.pid, true) !== "gone") return false;
	const drained = inspectInheritedPipe(identity, allowUnmarkedReap);
	if (!drained || drained.running || drained.startTick !== child.startTick) return false;
	// A same-parent zombie can be collected once its group drains, even without a launch mark.
	if (drained.parent === process.pid) await reapChild(identity.pid);
	return true;
}

/** Output delivered to a sink, buffered until the sink is attached. */
class OutputChannel {
	#sink: ((chunk: Uint8Array) => void) | undefined;
	#pending: Uint8Array[] = [];

	push(chunk: Uint8Array): void {
		if (this.#sink) this.#sink(chunk);
		else this.#pending.push(chunk);
	}

	attach(sink: (chunk: Uint8Array) => void): void {
		if (this.#sink) throw new Error("Output sink already attached");
		this.#sink = sink;
		const pending = this.#pending;
		this.#pending = [];
		for (const chunk of pending) sink(chunk);
	}
}

// The pause pair is Unix-only in the natives; Windows never re-execs, so there is nothing to pause.
function pauseStream(stream: FdStream): Promise<void> {
	return typeof stream.pause === "function" ? stream.pause() : Promise.resolve();
}

function resumeStream(stream: FdStream): void {
	if (typeof stream.resume === "function") stream.resume();
}

/** A pipe child whose leader the daemon keeps unreaped while it signals the leader's process group by number. */
export interface LaunchedChild extends ManagedChild {
	/** The leader, pinned before anything could reap it; undefined on Windows, where nothing is held. */
	readonly pin: Process | undefined;
	/**
	 * Keep the leader unreaped, so its PID, which is also its process group's number, names this
	 * child's group alone, until the returned function is called (once). Undefined without a pin, and
	 * once the reap has been asked for.
	 */
	hold(): (() => void) | undefined;
	/** Release the hold a unit launch starts with ({@link spawnManagedChild} `holdLaunch`); later calls do nothing. */
	releaseLaunch(): void;
	/** Same-boot identity for a successor, sampled only while this object still owns the wait. */
	inheritedStartTick(): string | undefined;
}

class RawManagedChild implements LaunchedChild {
	readonly pid: number;
	readonly exited: Promise<ChildExit>;
	readonly pin: Process | undefined;
	readonly #trackGroup: boolean;
	readonly #startedAt: number;
	readonly #processStart: string | undefined;
	readonly #fds: { stdin: number; stdout: number; stderr: number };
	readonly #stdin: FdStream;
	readonly #stdoutStream: FdStream;
	readonly #stderrStream: FdStream;
	readonly #stdout = new OutputChannel();
	readonly #stderr = new OutputChannel();
	#done = false;
	#running = true;
	#inputClosed = false;
	#holds = 0;
	#exitSeen = false;
	/** Set in the turn the reap is asked for: from then on the PID may name another process. */
	#reaping = false;
	#groupCheck?: NodeJS.Timeout;
	readonly #reapAsked = Promise.withResolvers<void>();
	#releaseLaunch: () => void = () => {};

	constructor(state: ManagedChildState, pin: Process | undefined, holdLaunch: boolean, trackGroup: boolean) {
		this.pid = state.pid;
		this.pin = process.platform === "win32" ? undefined : pin;
		this.#trackGroup = trackGroup;
		this.#startedAt = state.startedAt;
		this.#processStart = state.processStart;
		this.#fds = { stdin: state.stdin, stdout: state.stdout, stderr: state.stderr };
		if (holdLaunch) this.#releaseLaunch = this.hold() ?? (() => {});
		const { pid, startedAt } = state;
		const stdin = new FdStream(state.stdin);
		this.#stdin = stdin;
		const stdout = new FdStream(state.stdout);
		const stderr = new FdStream(state.stderr);
		this.#stdoutStream = stdout;
		this.#stderrStream = stderr;
		const stdoutClosed = Promise.withResolvers<void>();
		const stderrClosed = Promise.withResolvers<void>();
		stdout.start(
			chunk => this.#stdout.push(chunk),
			() => stdoutClosed.resolve(),
		);
		stderr.start(
			chunk => this.#stderr.push(chunk),
			() => stderrClosed.resolve(),
		);
		this.exited = (async (): Promise<ChildExit> => {
			let exit: ChildExit;
			try {
				const result = await this.#reap();
				exit = { exitCode: result.exitCode ?? undefined, signal: result.signal ?? undefined };
				this.#running = false;
			} catch (error) {
				// A failed wait cannot prove that this is still our unreaped child.
				this.#running = false;
				logger.debug("reapChild failed; polling the process instead", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
				while (managedProcessLiveness(pid, startedAt, state.processStart) !== "gone") await Bun.sleep(250);
				exit = {};
			}
			// Output written right before exit is still in the pipes. The grace timer is cleared
			// once they close: left pending it would hold an in-process host's exit for its full length.
			const grace = Promise.withResolvers<void>();
			const graceTimer = setTimeout(grace.resolve, OUTPUT_DRAIN_GRACE_MS);
			try {
				await Promise.race([Promise.all([stdoutClosed.promise, stderrClosed.promise]), grace.promise]);
			} finally {
				clearTimeout(graceTimer);
			}
			this.#done = true;
			this.closeInput();
			stdout.close();
			stderr.close();
			return exit;
		})();
	}

	inheritedStartTick(): string | undefined {
		if (process.platform !== "linux" || this.#reaping) return undefined;
		const stat = readProcStat(`/proc/${this.pid}/stat`);
		return stat?.parent === process.pid ? stat.startTick : undefined;
	}

	get running(): boolean {
		return this.#running;
	}

	hold(): (() => void) | undefined {
		if (!this.pin || this.#reaping) return undefined;
		this.#holds++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
			this.#askReapWhenFree();
		};
	}

	releaseLaunch(): void {
		this.#releaseLaunch();
		this.#releaseLaunch = () => {};
	}

	/** Wait for the leader's exit without collecting it, then reap it once no hold is left. */
	async #reap(): Promise<RawExit> {
		if (this.pin) {
			const exited = await this.pin.waitForExit().catch(error => {
				logger.debug("Waiting for a child's exit failed", { pid: this.pid, error: errorMessage(error) });
				return false;
			});
			if (!exited && this.#trackGroup) {
				while (this.pin.status() === "running") await Bun.sleep(100);
			}
			if (exited || this.#trackGroup) this.#running = false;
			this.#exitSeen = true;
			this.#askReapWhenFree();
		} else this.#askReap();
		await this.#reapAsked.promise;
		return reapChild(this.pid);
	}

	#askReapWhenFree(): void {
		if (!this.#exitSeen || this.#holds !== 0 || this.#reaping) return;
		if (this.#trackGroup && !this.#running) {
			try {
				if (groupLiveness(this.pid, true) === "gone") {
					this.#askReap();
					return;
				}
			} catch {
				// Without a readable census this group has not been shown to be empty.
			}
			this.#groupCheck ??= setTimeout(() => {
				this.#groupCheck = undefined;
				this.#askReapWhenFree();
			}, 100);
			return;
		}
		this.#askReap();
	}

	#askReap(): void {
		clearTimeout(this.#groupCheck);
		this.#reaping = true;
		this.#reapAsked.resolve();
	}

	write(data: string | Uint8Array): boolean {
		if (this.#done || this.#inputClosed) return false;
		return this.#stdin.write(data);
	}

	closeInput(): void {
		if (this.#inputClosed) return;
		this.#inputClosed = true;
		this.#stdin.close();
	}

	drained(): Promise<void> {
		return this.#stdin.drained();
	}

	onStdout(sink: (chunk: Uint8Array) => void): void {
		this.#stdout.attach(sink);
	}

	onStderr(sink: (chunk: Uint8Array) => void): void {
		this.#stderr.attach(sink);
	}

	async pauseOutput(): Promise<void> {
		await Promise.all([pauseStream(this.#stdoutStream), pauseStream(this.#stderrStream)]);
	}

	resumeOutput(): void {
		resumeStream(this.#stdoutStream);
		resumeStream(this.#stderrStream);
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		if (this.#done) return;
		if (process.platform === "win32") {
			if (this.#running) Process.fromPid(this.pid)?.killTree();
			return;
		}
		// The leader may have moved out of its original group. Its pin still
		// names it, while numeric group signalling requires an unreaped hold.
		this.pin?.signal(os.constants.signals[signal]);
		const release = this.hold();
		if (!release) return;
		try {
			signalProcessNumber(-this.pid, signal);
		} finally {
			release();
		}
	}

	state(): ManagedChildState {
		return { pid: this.pid, startedAt: this.#startedAt, processStart: this.#processStart, ...this.#fds };
	}
}

/** A spawn refused when the leader could not be pinned and the group kill was attempted. */
export class UnpinnedSpawnError extends Error {
	readonly pid: number;
	/** Resolves to whether the group is gone and the leader was reaped. */
	readonly cleanup: Promise<boolean>;

	constructor(pid: number, cleanup: Promise<boolean>) {
		super(`Cannot pin process ${pid} at spawn; requested SIGKILL`);
		this.name = "UnpinnedSpawnError";
		this.pid = pid;
		this.cleanup = cleanup;
	}
}

/**
 * Spawn spec in its own process group, readdressing only an omp child's private handoff. With
 * `holdLaunch` the leader stays unreaped until {@link LaunchedChild.releaseLaunch}. Throws
 * {@link UnpinnedSpawnError} when the child cannot be pinned (outside Windows).
 */
export function spawnManagedChild(
	spec: ChildSpawn,
	options: { holdLaunch?: boolean; trackGroup?: boolean } = {},
): LaunchedChild {
	const raw = spawnRaw({
		application: spec.application,
		args: spec.args,
		env: managedChildEnv(spec.env),
		cwd: spec.cwd,
	});
	// Nothing reaps the child before the constructor asks, so this pin names it alone.
	const pin = Process.fromPid(raw.pid) ?? undefined;
	if (!pin && process.platform !== "win32") throw killUnpinned(raw);
	return new RawManagedChild(
		{
			pid: raw.pid,
			startedAt: pin?.startTime() ?? Date.now(),
			processStart: pin?.startMark ?? undefined,
			stdin: raw.stdin,
			stdout: raw.stdout,
			stderr: raw.stderr,
		},
		pin,
		options.holdLaunch === true,
		options.trackGroup === true,
	);
}

function signalProcessNumber(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch {
		// A signal to one target can fail independently of the other.
	}
}

/** Stop the unreaped raw child and its original group before collecting it. */
function killUnpinned(raw: RawChild): UnpinnedSpawnError {
	signalProcessNumber(raw.pid, "SIGKILL");
	signalProcessNumber(-raw.pid, "SIGKILL");
	for (const fd of new Set([raw.stdin, raw.stdout, raw.stderr])) {
		try {
			fs.closeSync(fd);
		} catch {
			// Not open.
		}
	}
	// This launcher owns the raw child even without a pin. Keep it unreaped until
	// the group has stopped or the cleanup deadline expires.
	const cleanup = Promise.resolve().then(async () => {
		let groupGone = false;
		try {
			await killHeldGroup(raw.pid, 2_000, String(raw.pid));
			groupGone = true;
		} catch (error) {
			logger.warn("Unpinned child group cleanup could not be verified", {
				pid: raw.pid,
				error: errorMessage(error),
			});
		}
		try {
			await reapChild(raw.pid);
			return groupGone;
		} catch (error) {
			logger.warn("Unpinned child could not be reaped", { pid: raw.pid, error: errorMessage(error) });
			return false;
		}
	});
	return new UnpinnedSpawnError(raw.pid, cleanup);
}

/** Re-attach to an inherited child whose identity can still be verified. */
export function adoptChild(state: ManagedChildState, trackGroup = false): LaunchedChild | undefined {
	const target = Process.fromPid(state.pid);
	// The pipe's inherited descriptors establish ownership across the exec.
	if (!target || (!trackGroup && target.status() !== "running")) return undefined;
	if (state.processStart === undefined) {
		const observed = target.startTime();
		if (observed === null || Math.abs(observed - state.startedAt) > START_TIME_TOLERANCE_MS) return undefined;
	} else if (target.startMark !== state.processStart) {
		return undefined;
	}
	return new RawManagedChild(state, target, false, trackGroup);
}
