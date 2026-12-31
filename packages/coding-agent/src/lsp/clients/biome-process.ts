import { type BoundedRunResult, logger, runBounded } from "@oh-my-pi/pi-utils";

/**
 * Wall-clock bound of one linter run when its caller grants no longer budget ({@link LinterCliLimits.budgetMs}), so
 * that a caller without a signal, or whose signal never fires, is still bounded. It is the longest budget a caller
 * gives a post-write lint with default settings: the floor of the deferred writethrough fetch (`writethrough.ts`),
 * above its 22 s per-server pipeline (12 s wait + 10 s grace, `diagnostics.ts`). A legitimate lint of one file in a
 * large monorepo took 11 to 16 s on a loaded machine.
 */
export const LINTER_CLI_TIMEOUT_MS = 25_000;

/**
 * Bound on the resident memory of one linter run's whole process tree (Linux, macOS). The largest legitimate run
 * measured, one file in a large monorepo, peaked at 2.5 GiB; Biome runs that ran away reached 39 to 103 GiB.
 */
export const LINTER_CLI_MAX_RSS_BYTES = 4 * 1024 ** 3;

/** Bytes of a linter run's stdout that omp keeps; a run that writes more is stopped. */
export const LINTER_CLI_MAX_STDOUT_BYTES = 16 * 1024 ** 2;

/** Bytes of a linter run's stderr that omp keeps; a run that writes more is stopped. */
const LINTER_CLI_MAX_STDERR_BYTES = 1024 ** 2;

/** Bounds of one linter run. */
export interface LinterCliLimits {
	/** The run's own wall-clock bound in ms; defaults to {@link LINTER_CLI_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** How long the caller waits for the run, in ms: the run's wall-clock bound is never shorter. */
	budgetMs?: number;
	/**
	 * Bound in bytes on the resident memory of the run's process tree; defaults to {@link LINTER_CLI_MAX_RSS_BYTES}.
	 */
	maxRssBytes?: number;
	/** Bound in bytes on the stdout kept; defaults to {@link LINTER_CLI_MAX_STDOUT_BYTES}. */
	maxOutputBytes?: number;
}

/** The bounds a run with {@link LinterCliLimits} ends at, whatever its caller's signal does. */
export interface LinterRunBounds {
	timeoutMs: number;
	maxRssBytes: number;
	maxOutputBytes: number;
}

/** The wall-clock bound, memory cap and output cap a run with `limits` ends at, whatever its caller's signal does. */
export function linterRunBounds(limits: LinterCliLimits): LinterRunBounds {
	return {
		timeoutMs: Math.max(limits.timeoutMs ?? LINTER_CLI_TIMEOUT_MS, limits.budgetMs ?? 0),
		maxRssBytes: limits.maxRssBytes ?? LINTER_CLI_MAX_RSS_BYTES,
		maxOutputBytes: limits.maxOutputBytes ?? LINTER_CLI_MAX_STDOUT_BYTES,
	};
}

export interface LinterCliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** The bound that ended the run. The output of a run ended this way is incomplete and is dropped. */
	exceeded?: "timeout" | "memory" | "output";
	/**
	 * Why the run's end was not seen: its supervisor could not start or failed, it was stopped from outside, or the
	 * CLI was killed by a signal. Its output may be incomplete and is dropped.
	 */
	unverified?: string;
}

/**
 * The failure of a `linter` run that a bound ended: the linter reported nothing, so the file is unverified, and a
 * client throws this instead of returning no diagnostics, which every caller reads as a clean file.
 */
export function linterBoundError(linter: string, exceeded: "timeout" | "memory" | "output"): Error {
	const bound = { timeout: "time limit", memory: "memory cap", output: "output cap" }[exceeded];
	return new Error(`${linter} ended at its ${bound}; the file is unverified`);
}

/**
 * The failure of a `linter` run whose end was not seen ({@link LinterCliResult.unverified}): as with
 * {@link linterBoundError}, a client throws it instead of returning no diagnostics.
 */
export function linterUnverifiedError(linter: string, why: string): Error {
	return new Error(`${linter} did not finish (${why}); the file is unverified`);
}

/**
 * Start `command` bounded by `limits` through `runBounded` (`@oh-my-pi/pi-utils`), with `stdin` as its stdin when
 * given. Resolves with `runBounded`'s result, or with the error its supervisor could not start with: `runBounded`
 * rejects, or throws, only then.
 */
async function startLinterRun(
	command: string,
	args: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	limits: LinterCliLimits,
	stdin?: string,
): Promise<BoundedRunResult | Error> {
	const bounds = linterRunBounds(limits);
	try {
		return await runBounded([command, ...args], {
			cwd,
			stdin,
			signal,
			timeoutMs: bounds.timeoutMs,
			maxTreeRssBytes: bounds.maxRssBytes,
			maxStdoutBytes: bounds.maxOutputBytes,
			maxStderrBytes: LINTER_CLI_MAX_STDERR_BYTES,
		});
	} catch (err) {
		return err instanceof Error ? err : new Error(String(err));
	}
}

/**
 * What a linter run reports to its caller. A supervisor that could not start or that failed is checked first, since
 * the other fields of a failed one may be partial.
 */
function linterCliResult(command: string, run: BoundedRunResult | Error): LinterCliResult {
	if (run instanceof Error) {
		// The linter never ran.
		const why = `the supervisor could not start: ${run.message}`;
		return { stdout: "", stderr: String(run), exitCode: -1, unverified: why };
	}
	const { stdout, stderr, exit, stopped, spawnError, supervisor } = run;
	const failed = (why: string) => ({ stdout: "", stderr: `${stderr}\n${command}: ${why}`.trim(), exitCode: -1 });
	// A supervisor that failed, a stop from outside the run (omp's exit, a signal to its supervisor), or a CLI killed
	// by a signal: the run's end was not seen, so the file is unverified.
	const unverified = (why: string) => ({ ...failed(why), unverified: why });
	if (supervisor !== "ok") return unverified(supervisor.failed);
	if (stopped === "deadline") return { stdout: "", stderr, exitCode: -1, exceeded: "timeout" };
	if (stopped === "memory" || stopped === "output") return { stdout: "", stderr, exitCode: -1, exceeded: stopped };
	if (spawnError) return failed(spawnError);
	if (stopped) return unverified(`stopped (${stopped})`);
	if (!exit || "signal" in exit) return unverified(exit ? `killed by ${exit.signal}` : "no exit status");
	return { stdout, stderr, exitCode: exit.code };
}

/**
 * Run a linter CLI; a spawn failure (a missing binary) surfaces as `exitCode: -1` with the error in stderr.
 *
 * The run goes through `runBounded` (`@oh-my-pi/pi-utils`): npm's `biome` is a Node wrapper whose native binary would
 * outlive a kill of the wrapper alone, and a CLI can exit and leave a process it started running. On Linux every
 * process the CLI starts stays under the run's supervisor, which ends them all when the run ends, whatever their
 * process group or session; on macOS the run ends the CLI's process group, and a process that left it runs on. On
 * Windows a stop ends the process tree found under the CLI, and the run has no memory cap.
 *
 * An abort of `signal` ends the run and rejects once its processes are gone. The run's own wall-clock bound (the
 * longer of `limits.timeoutMs` and the caller's `limits.budgetMs`), its memory cap and its output cap end it whatever
 * the caller's signal does, and resolve with `exceeded` set and no output. A run whose end was not seen resolves with
 * `unverified` set and no output.
 */
export async function runLinterCli(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
	limits: LinterCliLimits = {},
): Promise<LinterCliResult> {
	const run = await startLinterRun(command, args, cwd, signal, limits);
	signal?.throwIfAborted();
	return linterCliResult(command, run);
}

/** How long a caller waits for a stopped run's processes to end before it stops waiting. */
export const BIOME_CLEANUP_DEADLINE_MS = 4_500;

export const BIOME_EXIT_UNOBSERVABLE = "Biome diagnostics incomplete: native process tree exit could not be observed";

/**
 * Where a native run stands: `running` while its caller waits on it, `pending` once the caller stopped waiting
 * before the run's end was confirmed, `unobservable` when that end cannot be confirmed.
 */
export type BiomeRunState = "running" | "pending" | "unobservable";

/** A native Biome run, from its start until its supervisor reports that every process of the run has ended. */
export class BiomeNativeRun {
	#state: BiomeRunState = "running";
	/** Resolves once the run's end is confirmed, and never when it cannot be. */
	readonly exited: Promise<void>;

	constructor(
		/** The CLI and its arguments. */
		readonly argv: readonly string[],
		/** The run's confirmed end, or the finding that it cannot be observed. */
		readonly outcome: Promise<"exited" | "unobservable">,
	) {
		this.exited = outcome.then(result => (result === "exited" ? undefined : new Promise<never>(() => {})));
		void outcome.then(result => {
			if (result === "unobservable") this.#mark("unobservable");
		});
	}

	get state(): BiomeRunState {
		return this.#state;
	}

	/** The caller stopped waiting while the run's end is unconfirmed. */
	abandon(): void {
		if (this.#state === "running") this.#mark("pending");
	}

	#mark(state: BiomeRunState): void {
		this.#state = state;
		logger.warn("Biome native process tree exit unconfirmed; its run stays owned until it exits", {
			argv: this.argv,
			state,
		});
	}
}

/**
 * Owns native runs from their start until each run's end is confirmed. A run whose end is not confirmed stays owned
 * until it ends or this process ends; its supervisor keeps its bounds and its stop on this process's exit meanwhile.
 */
export class BiomeRunOwner {
	readonly #runs = new Set<BiomeNativeRun>();

	add(run: BiomeNativeRun): void {
		this.#runs.add(run);
		void run.exited.then(() => this.#runs.delete(run));
	}

	/** Owned runs whose end is not confirmed. */
	get runs(): BiomeNativeRun[] {
		return [...this.#runs];
	}

	/**
	 * Start one {@link BIOME_CLEANUP_DEADLINE_MS} deadline, call `stop` to end the owner's work, then wait for the
	 * completion `stop` returns and for the confirmed end of every owned run, all within that deadline. Runs still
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
			runs: this.runs.map(run => ({ argv: run.argv, state: run.state })),
		});
	}
}

/** A run whose caller stopped waiting before its end was confirmed; the run's owner keeps it until then. */
export class BiomeCleanupError extends Error {
	constructor(readonly run: BiomeNativeRun) {
		super(
			run.state === "unobservable"
				? BIOME_EXIT_UNOBSERVABLE
				: "Biome diagnostics incomplete: native process tree cleanup is still pending",
		);
	}
}

/**
 * Run the Biome CLI as {@link runLinterCli} does, and resolve with its report. `owner` owns the run from its start
 * until the run's supervisor reports that every process of the run has ended; a supervisor that failed, or that did
 * not finish its stop by `runBounded`'s own backstop, leaves that end unobservable. The caller's abort and the run's
 * wall-clock bound each start a {@link BIOME_CLEANUP_DEADLINE_MS} deadline (a memory or output stop, which the
 * supervisor makes on its own, falls under the wall-clock bound's); a run whose end is not confirmed by then, or
 * cannot be, rejects with {@link BiomeCleanupError}, and its owner keeps it.
 *
 * The CLI reads `stdin`, when given, on its stdin.
 */
export async function runBiome(
	args: string[],
	cwd: string,
	command: string,
	signal: AbortSignal | undefined,
	limits: LinterCliLimits,
	owner: BiomeRunOwner,
	stdin?: string,
): Promise<LinterCliResult> {
	signal?.throwIfAborted();
	const argv = [command, ...args];
	const started = startLinterRun(command, args, cwd, signal, limits, stdin);
	// A supervisor that could not start ran nothing; one that reported has seen every process of the run end.
	const outcome = started.then(run => {
		if (run instanceof Error || run.supervisor === "ok") return "exited" as const;
		logger.warn("Biome run's supervisor failed, so the end of its processes cannot be observed", {
			argv,
			why: run.supervisor.failed,
		});
		return "unobservable" as const;
	});
	const run = new BiomeNativeRun(argv, outcome);
	owner.add(run);
	const { promise: overdue, resolve: markOverdue } = Promise.withResolvers<"overdue">();
	let overdueTimer: NodeJS.Timeout | undefined;
	const startCleanupDeadline = () => {
		overdueTimer ??= setTimeout(() => markOverdue("overdue"), BIOME_CLEANUP_DEADLINE_MS);
	};
	const boundTimer = setTimeout(startCleanupDeadline, linterRunBounds(limits).timeoutMs);
	signal?.addEventListener("abort", startCleanupDeadline, { once: true });
	try {
		if ((await Promise.race([outcome, overdue])) !== "exited") {
			run.abandon();
			throw new BiomeCleanupError(run);
		}
		const report = await started;
		signal?.throwIfAborted();
		return linterCliResult(command, report);
	} finally {
		signal?.removeEventListener("abort", startCleanupDeadline);
		clearTimeout(boundTimer);
		clearTimeout(overdueTimer);
	}
}
