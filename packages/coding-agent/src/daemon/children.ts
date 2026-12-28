/**
 * {@link ManagedChild} over native raw fds: the daemon owns the pipe ends as
 * plain file descriptors, so a child keeps running and stays reachable across
 * an in-place `execReplace` of the daemon.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { FdStream, Process, reapChild, spawnRaw } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { managedChildEnv } from "../subprocess/worker-client";
import type { ChildExit, ChildSpawn, ManagedChild, ManagedChildState } from "./module";

/** How long a reaped child's pipes get to deliver output written right before its exit. */
const OUTPUT_DRAIN_GRACE_MS = 2_000;

/** Allowed skew between a recorded and an observed process start time. */
const START_TIME_TOLERANCE_MS = 1_000;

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

/** Liveness check for a managed child, preferring the kernel start mark when recorded. */
export function isSameManagedProcess(
	pid: number,
	startedAt: number | undefined,
	processStart: string | undefined,
): boolean {
	if (processStart === undefined) return isSameProcess(pid, startedAt);
	const target = Process.fromPid(pid);
	if (target) return target.status() === "running" && (target.startMark === null || target.startMark === processStart);
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code !== "ESRCH" && code !== "EPERM";
	}
}

/**
 * SIGKILL what is left of a launched unit's process group after its leader has exited: a member keeps
 * the group, whose id is the leader's PID, out of reach of a walk from the leader. Resolves once no
 * live member remains; rejects at `timeoutMs` with members still running.
 *
 * The group is never signalled by its number. The kernel frees the number with the group's last
 * process and can give it to an unrelated process, whose group the number then names. Each member is
 * signalled through its own pinned identity instead, once the pin shows it still in the group. No
 * process is given the number while a member holds it, so a holder of the leader's PID that runs, or
 * that started at another mark than `leaderMark`, means the launch's group is gone, and nothing is
 * signalled. A reissued number whose holder has exited too, leaving its own group behind, is not told
 * apart: no process interface names the group a number belonged to.
 */
export async function killLeftoverGroup(
	pgid: number,
	leaderMark: string | undefined,
	timeoutMs: number,
	name: string,
): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const holder = Process.fromPid(pgid);
		if (
			holder &&
			(holder.status() === "running" ||
				(leaderMark !== undefined && holder.startMark !== null && holder.startMark !== leaderMark))
		)
			return;
		const members = liveGroupMembers(pgid);
		if (members.length === 0) return;
		for (const member of members) member.signal(os.constants.signals.SIGKILL);
		if (performance.now() >= deadline) throw new Error(`Unit ${name} did not stop`);
		await Bun.sleep(10);
	}
}

/** Pinned live processes of group `pgid`. */
function liveGroupMembers(pgid: number): Process[] {
	const members: Process[] = [];
	for (const pid of groupCandidates(pgid)) {
		const member = Process.fromPid(pid);
		// The status read after the group read shows the PID named the pinned process throughout.
		if (member && member.groupId() === pgid && member.status() === "running") members.push(member);
	}
	return members;
}

/** PIDs listed in group `pgid` (Linux `/proc`, elsewhere `ps`), each to confirm through a pin. */
function groupCandidates(pgid: number): number[] {
	if (process.platform === "win32") return [];
	const candidates: number[] = [];
	if (process.platform === "linux") {
		for (const entry of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			let stat: string;
			try {
				stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
			} catch {
				continue;
			}
			// Fields after the command: state, parent, process group.
			const group = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2];
			if (Number(group) === pgid) candidates.push(Number(entry));
		}
		return candidates;
	}
	const listing = Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid="], { stdout: "pipe", stderr: "pipe" });
	if (!listing.success) throw new Error(`ps failed: ${listing.stderr.toString().trim()}`);
	for (const line of listing.stdout.toString().split("\n")) {
		const [pid, group] = line.trim().split(/\s+/).map(Number);
		if (group === pgid && pid !== undefined && pid > 0) candidates.push(pid);
	}
	return candidates;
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

class RawManagedChild implements ManagedChild {
	readonly pid: number;
	readonly exited: Promise<ChildExit>;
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
	/** A successful reap releases PID ownership before the output drain finishes. */
	#reaped = false;
	#inputClosed = false;

	constructor(state: ManagedChildState) {
		this.pid = state.pid;
		this.#startedAt = state.startedAt;
		this.#processStart = state.processStart;
		this.#fds = { stdin: state.stdin, stdout: state.stdout, stderr: state.stderr };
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
				const result = await reapChild(pid);
				this.#reaped = true;
				exit = { exitCode: result.exitCode ?? undefined, signal: result.signal ?? undefined };
				this.#running = false;
			} catch (error) {
				// A failed wait cannot prove that this is still our unreaped child.
				this.#running = false;
				logger.debug("reapChild failed; polling the process instead", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
				while (isSameManagedProcess(pid, startedAt, state.processStart)) await Bun.sleep(250);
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

	get running(): boolean {
		return this.#running;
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
		if (this.#done || this.#reaped) return;
		try {
			if (process.platform === "win32") Process.fromPid(this.pid)?.killTree();
			else process.kill(-this.pid, signal);
		} catch {
			try {
				process.kill(this.pid, signal);
			} catch {
				// Already gone.
			}
		}
	}

	state(): ManagedChildState {
		return { pid: this.pid, startedAt: this.#startedAt, processStart: this.#processStart, ...this.#fds };
	}
}

/** Spawn spec in its own process group, readdressing only an omp child's private handoff. */
export function spawnManagedChild(spec: ChildSpawn): ManagedChild {
	const raw = spawnRaw({
		application: spec.application,
		args: spec.args,
		env: managedChildEnv(spec.env),
		cwd: spec.cwd,
	});
	return new RawManagedChild({
		pid: raw.pid,
		startedAt: processStartTime(raw.pid) ?? Date.now(),
		processStart: Process.fromPid(raw.pid)?.startMark ?? undefined,
		stdin: raw.stdin,
		stdout: raw.stdout,
		stderr: raw.stderr,
	});
}

/** Re-attach to a child that survived a re-exec; undefined when the pid is gone or now names another process. */
export function adoptChild(state: ManagedChildState): ManagedChild | undefined {
	if (state.processStart === undefined) {
		if (!isSameProcess(state.pid, state.startedAt)) return undefined;
	} else {
		const target = Process.fromPid(state.pid);
		if (!target || target.status() !== "running" || target.startMark !== state.processStart) return undefined;
	}
	return new RawManagedChild(state);
}
