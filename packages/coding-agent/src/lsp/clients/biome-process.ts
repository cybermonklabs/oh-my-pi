import * as fs from "node:fs";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { logger, postmortem, ptree } from "@oh-my-pi/pi-utils";

/**
 * Wall-clock bound of one linter run when its caller grants no longer budget ({@link LinterCliLimits.budgetMs}), so
 * that a caller whose signal never fires (`format`) is still bounded. It is the longest budget a caller gives a
 * post-write lint with default settings: the floor of the deferred writethrough fetch (`writethrough.ts`), above its
 * 22 s per-server pipeline (12 s wait + 10 s grace, `diagnostics.ts`). A legitimate lint of one file in a large
 * monorepo took 11 to 16 s on a loaded machine.
 */
export const LINTER_CLI_TIMEOUT_MS = 25_000;

/**
 * Bound on the resident memory of one linter run's whole process tree (Linux). The largest legitimate run measured,
 * one file in a large monorepo, peaked at 2.5 GiB; Biome runs that ran away reached 39 to 103 GiB.
 */
export const LINTER_CLI_MAX_RSS_BYTES = 4 * 1024 ** 3;

/** How often the memory cap reads the tree's resident memory; Biome was measured growing up to about 0.4 GiB/s. */
const RSS_POLL_MS = 250;

/** Bounds of one linter run. */
export interface LinterCliLimits {
	/** The run's own wall-clock bound in ms; defaults to {@link LINTER_CLI_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** How long the caller waits for the run, in ms: the run's wall-clock bound is never shorter. */
	budgetMs?: number;
	/** Bound in bytes on the resident memory of the run's process tree (Linux); defaults to {@link LINTER_CLI_MAX_RSS_BYTES}. */
	maxRssBytes?: number;
}

/** The wall-clock bound and memory cap a run with `limits` ends at, whatever its caller's signal does. */
export function linterRunBounds(limits: LinterCliLimits): { timeoutMs: number; maxRssBytes: number } {
	return {
		timeoutMs: Math.max(limits.timeoutMs ?? LINTER_CLI_TIMEOUT_MS, limits.budgetMs ?? 0),
		maxRssBytes: limits.maxRssBytes ?? LINTER_CLI_MAX_RSS_BYTES,
	};
}

/** The VmRSS of a `/proc` status file in bytes; null when it cannot be read or has no VmRSS line. */
function statusResidentBytes(statusPath: string): number | null {
	try {
		const match = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(statusPath, "utf8"));
		return match ? Number(match[1]) * 1024 : null;
	} catch {
		return null;
	}
}

/**
 * Resident memory of `pid` in bytes, from `/proc`; 0 when it has ended or cannot be read. A process whose main thread
 * exited while its other threads run on shows no VmRSS for its pid, so the threads' own status files are read too:
 * they share one address space, and the first that reports it counts.
 */
function residentBytes(pid: number): number {
	const own = statusResidentBytes(`/proc/${pid}/status`);
	if (own !== null) return own;
	for (const tid of taskIds(pid)) {
		const shared = statusResidentBytes(`/proc/${pid}/task/${tid}/status`);
		if (shared !== null) return shared;
	}
	return 0;
}

/** Thread ids of `pid`, from `/proc/<pid>/task`; empty when it has ended or cannot be read. */
function taskIds(pid: number): string[] {
	try {
		return fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		return [];
	}
}

/**
 * Every {@link RSS_POLL_MS}, sum the resident memory of the process tree under `rootPid` and call `onExceeded` once
 * when the sum passes `maxBytes`. A process stays counted from the first poll that sees it until it ends, so a
 * descendant whose parent died (and which the kernel moved out of the tree) still counts. A process whose native
 * handle cannot be read drops out of the watch; the run's timeout still bounds it. Linux only: it reads `/proc`.
 * Returns the function that stops the watch.
 */
export function watchTreeMemory(rootPid: number, maxBytes: number, onExceeded: () => void): () => void {
	let root: Process | null = null;
	try {
		root = Process.fromPid(rootPid);
	} catch {}
	if (!root) return () => {};
	const watched = new Map<number, Process>([[root.pid, root]]);
	const timer = setInterval(() => {
		let total = 0;
		// A Map visits the entries added while it is iterated, so one pass walks the whole tree.
		for (const [pid, proc] of watched) {
			try {
				if (proc.status() !== ProcessStatus.Running) {
					watched.delete(pid);
					continue;
				}
				for (const child of proc.children()) if (!watched.has(child.pid)) watched.set(child.pid, child);
			} catch {
				watched.delete(pid);
				continue;
			}
			total += residentBytes(pid);
		}
		if (total <= maxBytes) return;
		clearInterval(timer);
		onExceeded();
	}, RSS_POLL_MS);
	return () => clearInterval(timer);
}

/**
 * Kill the process tree `run` leads when this process exits, which a hangup of this process's terminal does not
 * reach. On POSIX the native walk from `root`, `run`'s first process pinned at its spawn, reads the live descendants
 * through parent links, which a process keeps when it starts a new session and so leaves the run's process group, and
 * signals them; then the group is signalled. The walk's snapshot is not proven complete: a process it does not find,
 * such as one started after the walk read its parent, gets only the group's signal, so it survives once it has left
 * the group. Without a handle only the group is signalled.
 * The kill runs in the thread that registered it: a process exit that another thread starts does not run a worker
 * thread's `exit` handlers, so a run a worker started is not killed then. Returns the function that cancels the kill.
 */
export function killGroupOnExit(run: ptree.ChildProcess, root: Process | null = pinProcess(run.pid)): () => void {
	// Synchronous, as a handler of the `exit` event must be.
	return postmortem.register(
		`linter-cli:${run.pid}`,
		() => {
			if (process.platform === "win32") return run.kill();
			try {
				root?.killTree(9);
			} catch {}
			try {
				process.kill(-run.pid, "SIGKILL");
			} catch {}
		},
		{ exitOnly: true },
	);
}

/** A native handle pinned to the process `pid` names now; null when none can be opened. */
function pinProcess(pid: number): Process | null {
	try {
		return Process.fromPid(pid);
	} catch {
		return null;
	}
}

/**
 * End what a POSIX run without a subreaper can leave behind once its CLI exited: a process the CLI started that
 * outlived it (its output sent elsewhere, a daemon), in the run's process group. The group's id is not reused while a
 * member lives, so the signal reaches only that group; once the group is empty, the id reaches another group only if
 * a process took it and made itself a group leader between the leader's reap and this signal.
 */
export function endRunLeftovers(run: ptree.ChildProcess): void {
	try {
		process.kill(-run.pid, "SIGKILL");
	} catch {}
}

/** How long a caller waits for a stopped run's tree to exit before it stops waiting. */
export const BIOME_CLEANUP_DEADLINE_MS = 4_500;

export const BIOME_EXIT_UNOBSERVABLE = "Biome diagnostics incomplete: native process tree exit could not be observed";

/**
 * Where a native run's tree stands: `running` from its spawn, also after its caller stopped waiting, until a stop's
 * cleanup deadline ({@link BIOME_CLEANUP_DEADLINE_MS}) passes with the tree's exit unconfirmed; `pending` from then
 * until that exit is confirmed; `unobservable` when that exit cannot be confirmed.
 */
export type BiomeRunState = "running" | "pending" | "unobservable";

/**
 * A run as it crosses a thread link from the thread that owns it: its id there, its pid, where it stood then, and two
 * promises that settle on the receiving thread when they settle on the owner's: its outcome, and `abandoned`, true
 * once the owner marks it `pending`, false when its outcome settles first.
 */
export interface BiomeRunReport {
	readonly id: string;
	readonly pid: number;
	readonly state: BiomeRunState;
	readonly outcome: Promise<"exited" | "unobservable">;
	readonly abandoned: Promise<boolean>;
}

/**
 * The mirrors on this thread of runs other threads own, by run id, until the owner confirms each one's exit; one whose
 * exit cannot be confirmed stays, as it stays owned.
 */
const mirrors = new Map<string, BiomeNativeRun>();

/** A native Biome run, from the spawn of its process tree until that tree's exit is confirmed. */
export class BiomeNativeRun {
	#state: BiomeRunState;
	readonly #abandoned = Promise.withResolvers<boolean>();
	/** Resolves once the tree's exit is confirmed, and never when it cannot be. */
	readonly exited: Promise<void>;

	constructor(
		readonly pid: number,
		/** The tree's confirmed exit, or the finding that it cannot be observed. */
		readonly outcome: Promise<"exited" | "unobservable">,
		state: BiomeRunState = "running",
		/** The run's id on the thread that owns it; a mirror keeps its owner's. */
		readonly id: string = crypto.randomUUID(),
	) {
		this.#state = state;
		if (state === "pending") this.#abandoned.resolve(true);
		this.exited = outcome.then(result => (result === "exited" ? undefined : new Promise<never>(() => {})));
		void outcome.then(result => {
			this.#abandoned.resolve(false);
			if (result === "unobservable" && this.#state !== "unobservable") this.#mark("unobservable");
		});
	}

	/**
	 * The run of another thread that `report` describes, for a client here that waits on it: its exit is confirmed
	 * when the owning thread confirms it, a link to that thread that closes first leaves it unobservable, and it turns
	 * `pending` when the owner marks it so. Each run has one mirror on this thread, whichever reports name it.
	 */
	static mirror(report: BiomeRunReport): BiomeNativeRun {
		// A known run's own `abandoned` turns its mirror pending: main settles it before it sends any later report. This
		// report's promises are imports of their own, which a closing link rejects, so they are observed here too.
		const known = mirrors.get(report.id);
		if (known) {
			void report.outcome.catch(() => {});
			void report.abandoned.catch(() => {});
			return known;
		}
		const outcome = report.outcome.catch(() => "unobservable" as const);
		const run = new BiomeNativeRun(report.pid, outcome, report.state, report.id);
		mirrors.set(report.id, run);
		void report.abandoned.then(
			abandoned => abandoned && run.abandon(),
			() => {},
		);
		void outcome.then(result => {
			if (result === "exited") mirrors.delete(report.id);
		});
		return run;
	}

	/** This run as it crosses a thread link; {@link mirror} rebuilds it on the other side. */
	report(): BiomeRunReport {
		return {
			id: this.id,
			pid: this.pid,
			state: this.#state,
			outcome: this.outcome,
			abandoned: this.#abandoned.promise,
		};
	}

	get state(): BiomeRunState {
		return this.#state;
	}

	/** The caller stopped waiting while the tree's exit is unconfirmed. */
	abandon(): void {
		if (this.#state === "running") this.#mark("pending");
	}

	#mark(state: BiomeRunState): void {
		this.#state = state;
		if (state === "pending") this.#abandoned.resolve(true);
		logger.warn("Biome native process tree exit unconfirmed; its run stays owned until it exits", {
			pid: this.pid,
			state,
		});
	}
}

/**
 * Owns native runs from the spawn of their trees until each tree's exit is confirmed. A run whose exit is not
 * confirmed stays owned, with its exit kill and leftover kill, until it exits or this process ends; its memory watch
 * samples it until then, unless the watch's cap has already stopped it.
 */
export class BiomeRunOwner {
	readonly #runs = new Set<BiomeNativeRun>();
	readonly #observed = new Set<BiomeNativeRun>();

	/** `parent`, when given, takes each run this owner takes too, as main's list of routed runs does a request's. */
	constructor(private readonly parent?: BiomeRunSink) {}

	add(run: BiomeNativeRun): void {
		this.#runs.add(run);
		this.parent?.add(run);
		void run.exited.then(() => this.#runs.delete(run));
	}

	/**
	 * Note `run`, a scan's run that went at its spawn to another client's request while a request of this owner's
	 * client shared the scan, until its exit is confirmed. It is not owned, and {@link runs} does not list it.
	 */
	observe(run: BiomeNativeRun): void {
		this.#observed.add(run);
		void run.exited.then(() => this.#observed.delete(run));
	}

	/** Owned runs whose trees' exit is not confirmed. */
	get runs(): BiomeNativeRun[] {
		return [...this.#runs];
	}

	/** The runs {@link observe} noted whose trees' exit is not confirmed. */
	get observed(): BiomeNativeRun[] {
		return [...this.#observed];
	}

	/**
	 * Start one {@link BIOME_CLEANUP_DEADLINE_MS} deadline, call `stop` to end the owner's work, then wait for the
	 * completion `stop` returns and for the confirmed exit of every owned tree, all within that deadline. Runs still
	 * unconfirmed when it passes stay owned, and are logged.
	 */
	async close(stop: () => Promise<unknown>): Promise<void> {
		const { promise: elapsed, resolve } = Promise.withResolvers<true>();
		const timer = setTimeout(() => resolve(true), BIOME_CLEANUP_DEADLINE_MS);
		try {
			let late = await Promise.race([stop().then(() => false), elapsed]);
			while (!late && this.#runs.size > 0) {
				late = await Promise.race([Promise.all(this.runs.map(run => run.exited)).then(() => false), elapsed]);
			}
		} finally {
			clearTimeout(timer);
		}
		if (this.#runs.size === 0) return;
		logger.warn("Biome client disposed while native process trees it owns have not exited", {
			runs: this.runs.map(run => ({ pid: run.pid, state: run.state })),
		});
	}
}

/**
 * A run whose caller stopped waiting before its tree's exit was confirmed; the run's owner keeps it until then.
 * `message`, when given, is the failure the caller got where the run is owned, for a thread that mirrors the run.
 */
export class BiomeCleanupError extends Error {
	constructor(
		readonly run: BiomeNativeRun,
		message?: string,
	) {
		super(
			message ??
				(run.state === "unobservable"
					? BIOME_EXIT_UNOBSERVABLE
					: "Biome diagnostics incomplete: native process tree cleanup is still pending"),
		);
	}
}

/**
 * A request that stopped waiting while the native run it shared with other requests went on for them: `run` is that
 * run, which the owner it went to at its spawn keeps until its tree's exit is confirmed.
 */
export class BiomeLeftRunError extends Error {
	constructor(
		message: string,
		readonly run: BiomeNativeRun,
	) {
		super(message);
	}
}

/**
 * A routed request whose link to the thread that runs it closed before that thread answered: a run it started there
 * for the request may go on, and this thread can no longer see its exit, so the request's adapter keeps its lease until
 * this process ends, as for a run whose exit cannot be confirmed. No run is listed for it: this thread knows none.
 */
export class BiomeRouteClosedError extends Error {
	/** Never resolves. */
	readonly exited = new Promise<void>(() => {});
}

/**
 * What takes each native run {@link runBiome} starts, at its spawn; a scan's request whose client does not take its
 * run is shown it through `observe`.
 */
export type BiomeRunSink = Pick<BiomeRunOwner, "add"> & Partial<Pick<BiomeRunOwner, "observe">>;

/** A Biome run's report; `exceeded` names the bound that ended the run, whose output is then dropped. */
export interface BiomeRunResult extends ptree.ExecResult {
	exceeded?: "timeout" | "memory";
}

/**
 * Run the CLI and join native descendants, not merely the package-manager wrapper. The run ends at the bounds of
 * `limits` ({@link linterRunBounds}) whatever `signal` does, and resolves with `exceeded` set and no output. `owner`
 * owns the run from the spawn of its tree until that tree's exit is confirmed. `input`, when given, is the CLI's
 * standard input; `env`, when given, its environment, which is otherwise this process's.
 */
export async function runBiome(
	args: string[],
	cwd: string,
	command: string,
	signal: AbortSignal | undefined,
	limits: LinterCliLimits,
	owner: BiomeRunSink,
	input?: string,
	env?: Record<string, string | undefined>,
): Promise<BiomeRunResult> {
	signal?.throwIfAborted();
	const { timeoutMs, maxRssBytes } = linterRunBounds(limits);
	// Aborted only by `stop`, after it has pinned the tree: ptree's abort handling also cuts off its output readers.
	const cutoff = new AbortController();
	using child = ptree.spawn([command, ...args], {
		cwd,
		detached: true,
		subreaper: true,
		signal: cutoff.signal,
		stdin: input === undefined ? "ignore" : Buffer.from(input),
		env,
	});
	// Re-checked at the stop when no handle opens now, if tree exit needs explicit observation.
	const initialRoot = pinProcess(child.pid);
	const cancelExitKill = killGroupOnExit(child, initialRoot);
	const observed: Process[] = [];
	let observationFailed = false;
	let stoppedBy: "abort" | "timeout" | "memory" | undefined;
	let overdueTimer: NodeJS.Timeout | undefined;
	const { promise: overdue, resolve: markOverdue } = Promise.withResolvers<"overdue">();
	// The caller's abort, the run's timeout and its memory cap all stop the run here, so each pins the tree before
	// signalling and gives the caller the same cleanup deadline; the tree's exit is then confirmed only once every
	// pinned process is seen gone, not when the stop procedure completes or the subreaper dies.
	const stop = (cause: "abort" | "timeout" | "memory", reason: ptree.Exception) => {
		if (stoppedBy) return;
		stoppedBy = cause;
		// Pin identities before signalling a wrapper that can exit immediately.
		// Linux's subreaper also retains descendants that detach during cleanup.
		try {
			const root = initialRoot ?? Process.fromPid(child.pid);
			if (root) {
				const seen = new Set<number>();
				const push = (handle: Process) => {
					if (seen.has(handle.pid)) return;
					seen.add(handle.pid);
					observed.push(handle);
				};
				push(root);
				for (let i = 0; i < observed.length; i++) {
					for (const descendant of observed[i]!.children()) push(descendant);
				}
			} else if (child.exitCode === null) {
				observationFailed = true;
			}
		} catch {
			observationFailed = true;
		}
		// Reuse ptree escalation and adopted-child sweeps, without a polite grace.
		child.kill(reason, -1);
		// The exit report must not wait for EOF on a pipe that a process outside the tree may hold; the pinned
		// processes, not the pipes, confirm the exit.
		cutoff.abort(reason);
		overdueTimer = setTimeout(() => markOverdue("overdue"), BIOME_CLEANUP_DEADLINE_MS);
	};
	const stopWatch =
		process.platform === "linux"
			? watchTreeMemory(child.pid, maxRssBytes, () =>
					stop("memory", new ptree.AbortError(new Error(`exceeded ${maxRssBytes} bytes of memory`), "")),
				)
			: undefined;
	const timeout = setTimeout(() => stop("timeout", new ptree.TimeoutError(timeoutMs, "")), timeoutMs);
	const abort = () => stop("abort", new ptree.AbortError(signal?.reason, ""));
	const result = child.wait({ allowNonZero: true, allowAbort: true });
	const outcome = (async (): Promise<"exited" | "unobservable"> => {
		try {
			await result;
			const exits = await Promise.all(observed.map(handle => handle.waitForExit()));
			return observationFailed || exits.some(done => !done) ? "unobservable" : "exited";
		} catch {
			return "unobservable";
		}
	})();
	const run = new BiomeNativeRun(child.pid, outcome);
	owner.add(run);
	// The exit kill and the leftover kill guard the tree until its exit is confirmed, not until the caller stops waiting;
	// the memory watch samples it until then too, unless its cap stops the run first.
	void run.exited.then(() => {
		cancelExitKill();
		stopWatch?.();
		if (process.platform !== "linux" && process.platform !== "win32") endRunLeftovers(child);
	});
	signal?.addEventListener("abort", abort, { once: true });
	try {
		if ((await Promise.race([outcome, overdue])) !== "exited") {
			run.abandon();
			throw new BiomeCleanupError(run);
		}
		const report = await result;
		if (signal?.aborted) throw signal.reason;
		// A run a bound ended reports nothing usable, even when its leader exited 0 before the bound.
		const ended = { ...report, stdout: "", ok: false, exitCode: -1 };
		if (stoppedBy === "memory") return { ...ended, exceeded: "memory" };
		if (stoppedBy === "timeout" || report.exitError instanceof ptree.TimeoutError) {
			return { ...ended, exceeded: "timeout" };
		}
		if (report.exitError?.aborted) throw report.exitError;
		return report;
	} finally {
		signal?.removeEventListener("abort", abort);
		clearTimeout(timeout);
		clearTimeout(overdueTimer);
	}
}
