import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, logger, ptree } from "@oh-my-pi/pi-utils";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../types";
import {
	BiomeCleanupError,
	BiomeNativeRun,
	BiomeRunOwner,
	type BiomeRunReport,
	type BiomeRunState,
	endRunLeftovers,
	killGroupOnExit,
	type LinterCliLimits,
	linterRunBounds,
	runBiome,
	watchTreeMemory,
} from "./biome-process";
import { disposeBiomeScans, nextBiomeRequest, scheduleBiomeScan } from "./biome-scheduler";

export const BIOME_ROOT_MARKERS = ["biome.json", "biome.jsonc"] as const;

/** The executable, arguments, project directory and run limits of the client a routed run is for. */
export interface BiomeRouteClient {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
	readonly limits: LinterCliLimits;
}

/**
 * A routed request whose caller stopped waiting before the native tree's exit was confirmed: the report of that run,
 * which the route's thread owns until the exit, and the failure the request got there.
 */
export interface BiomeRouteCleanup {
	readonly cleanup: BiomeRunReport;
	readonly message: string;
}

/**
 * Biome's native runs for this thread's clients, on the thread whose scheduler bounds the process's native scans and
 * whose exit kill ends a run's tree when the process exits.
 */
export interface BiomeRoute {
	/** Lint `filePath` for `client`; `budgetMs` is how long the caller waits ({@link LinterClient.lint}). */
	lint(
		client: BiomeRouteClient,
		filePath: string,
		signal: AbortSignal,
		budgetMs?: number,
	): Promise<{ readonly diagnostics: Diagnostic[] } | BiomeRouteCleanup>;
	/** Format `content` as `filePath` for `client` ({@link LinterClient.format}). */
	format(
		client: BiomeRouteClient,
		filePath: string,
		content: string,
		signal: AbortSignal,
	): Promise<{ readonly content: string } | BiomeRouteCleanup>;
}

let route: BiomeRoute | undefined;

/**
 * Send every lint and format of this thread's clients through `next`. Each thread loads its own scheduler, and a
 * worker thread's exit kills do not run when another thread ends the process, so a subagent worker routes its runs
 * to the main thread, which serves the whole process.
 */
export function setBiomeRoute(next: BiomeRoute): void {
	route = next;
}

function isRouteCleanup(outcome: object): outcome is BiomeRouteCleanup {
	return "cleanup" in outcome;
}

export interface LinterCliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	/** The bound that ended the run. The output of a run ended this way is incomplete and is dropped. */
	exceeded?: "timeout" | "memory";
}

/**
 * The failure of a `linter` run that a bound ended: the linter reported nothing, so the file is unverified, and a
 * client throws this instead of returning no diagnostics, which every caller reads as a clean file.
 */
export function linterBoundError(linter: string, exceeded: "timeout" | "memory"): Error {
	const bound = exceeded === "memory" ? "memory cap" : "time limit";
	return new Error(`${linter} ended at its ${bound}; the file is unverified`);
}

/**
 * Run a linter CLI; a spawn failure surfaces as `exitCode: -1` with the error in stderr.
 *
 * npm's `biome` is a Node wrapper whose native binary would outlive a kill of the wrapper alone, and a CLI can exit
 * and leave a process it started behind.
 * - On Linux the CLI runs under a child subreaper (ptree's `subreaper`), which leads its own process group. A process
 *   the CLI orphans becomes the subreaper's child, so the memory watch and every kill still reach it, and the run
 *   ends only once every process it started has ended: one left behind runs into the timeout or the memory cap.
 * - On other POSIX systems the CLI leads its own process group, and the end of every run kills what it left
 *   ({@link endRunLeftovers}).
 * - On Windows, which has no process groups, an abort, a bound or this process's exit requests termination of the
 *   tree under the run's first process. The exit does not wait for that termination, and a process the CLI leaves
 *   behind after it exited may survive.
 *
 * An abort of `signal` ends the run and rejects. The run's own wall-clock bound (the longer of `limits.timeoutMs`
 * and the caller's `limits.budgetMs`) and memory cap end it whatever the caller's signal does, and resolve with
 * `exceeded` set and no output. On POSIX the exit of this process kills the processes the native walk of parent links
 * from the run's first process finds, then the run's process group, which is not this process's, so a hangup of this
 * process's terminal does not reach it. A process that the walk does not find and that is not in the group survives,
 * such as one that left the group and that no parent link joins to the run any longer. That kill runs in the thread that
 * started the run ({@link killGroupOnExit}): a run a worker thread started survives this process's exit.
 */
export async function runLinterCli(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
	limits: LinterCliLimits = {},
): Promise<LinterCliResult> {
	const { timeoutMs, maxRssBytes } = linterRunBounds(limits);
	const supervised = process.platform === "linux";
	let child: ptree.ChildProcess;
	try {
		child = ptree.spawn([command, ...args], {
			cwd,
			signal,
			timeout: timeoutMs,
			detached: true,
			subreaper: supervised,
		});
	} catch (err) {
		if (signal?.aborted) throw err;
		return { stdout: "", stderr: String(err), exitCode: -1 };
	}
	using running = child;
	const cancelExitKill = killGroupOnExit(running);
	let overMemory = false;
	const stopWatch =
		process.platform === "linux"
			? watchTreeMemory(running.pid, maxRssBytes, () => {
					overMemory = true;
					running.kill(new ptree.AbortError(new Error(`exceeded ${maxRssBytes} bytes of memory`), ""), -1);
				})
			: undefined;
	try {
		const result = await running.wait({ allowNonZero: true, allowAbort: true });
		signal?.throwIfAborted();
		if (overMemory) return { stdout: "", stderr: result.stderr, exitCode: -1, exceeded: "memory" };
		if (result.exitError instanceof ptree.TimeoutError) {
			return { stdout: "", stderr: result.stderr, exitCode: -1, exceeded: "timeout" };
		}
		return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? -1 };
	} finally {
		cancelExitKill();
		stopWatch?.();
		if (!supervised && process.platform !== "win32") endRunLeftovers(running);
	}
}

// A bound that ends a run is logged once per bound and project directory, not on every writethrough.
const reportedBiomeFailures = new Set<string>();

function warnBiomeOnce(key: string, message: string, meta: Record<string, unknown>): void {
	if (reportedBiomeFailures.has(key)) return;
	reportedBiomeFailures.add(key);
	logger.warn(message, meta);
}

async function snapshotState(target: string): Promise<string> {
	return String(Bun.hash(await Bun.file(target).arrayBuffer()));
}

function parseSeverity(severity: string): DiagnosticSeverity | undefined {
	switch (severity) {
		case "fatal":
		case "error":
			return 1;
		case "warning":
			return 2;
		case "information":
		case "info":
			return 3;
		case "hint":
			return 4;
		default:
			return undefined;
	}
}

function reportError(message: string, stderr = ""): Error {
	const detail = stderr.trim().replace(/\s+/g, " ").slice(0, 1_000);
	return new Error(`Biome diagnostics incomplete: ${message}${detail ? ` (${detail})` : ""}`);
}

function position(value: unknown): { line: number; character: number } | undefined {
	if (
		!isRecord(value) ||
		typeof value.line !== "number" ||
		typeof value.column !== "number" ||
		!Number.isInteger(value.line) ||
		!Number.isInteger(value.column) ||
		value.line < 1 ||
		value.column < 1
	)
		return undefined;
	return { line: value.line - 1, character: value.column - 1 };
}

/**
 * Biome writes its own logs to standard output, where `format` writes the formatted content and `lint` its report,
 * unless their level is `none`. This option sets it so, over `BIOME_LOG_LEVEL` too.
 */
const BIOME_NO_LOGS = "--log-level=none";

/**
 * The server's configured arguments as a Biome run takes them. Dropped: the built-in `lsp-proxy` mode; every
 * `--log-level`, which Biome refuses beside {@link BIOME_NO_LOGS}; and help options, on which Biome writes its usage
 * text to standard output, where `format` writes the formatted content and `lint` its report, and exits 0.
 */
function runArgs(args: readonly string[]): string[] {
	const kept: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--log-level") index++;
		else if (arg !== "lsp-proxy" && !arg.startsWith("--log-level=") && !isHelpOption(arg)) kept.push(arg);
	}
	return kept;
}

/**
 * Whether Biome 2.5.15 prints its usage text for `arg`, wherever it stands: `--help`, `--help=<value>`, or a group of
 * short options holding `h` (`-h`, `-hV`).
 */
function isHelpOption(arg: string): boolean {
	return arg === "--help" || arg.startsWith("--help=") || (/^-[^-]/.test(arg) && arg.includes("h"));
}

/**
 * The `--config-path` options of `args` (`--config-path=<path>` or `--config-path <path>`), the only ones a format
 * takes: others can make Biome write files (`--write`, a path after `--`) or print other text where the formatted
 * content goes.
 */
function configPathArgs(args: readonly string[]): string[] {
	const kept: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg.startsWith("--config-path=")) kept.push(arg);
		else if (arg === "--config-path" && index + 1 < args.length) kept.push(arg, args[++index]!);
	}
	return kept;
}

const BYTE_ORDER_MARK = "\uFEFF";

/**
 * Whether OMP takes `output` as the format of `input`: it must keep every character other than printable ASCII and
 * ASCII layout (space, tab, line breaks), in order, and be empty only for blank content. Biome breaks both for content
 * on standard input in some versions, exiting 0: 1.9.4 to 2.2.7 drop a zero-width joiner, a variation selector or a
 * combining mark; 1.9.4 to 2.5.0 print a control character or a byte-order mark as U+FFFD; 2.4.0 prints nothing. A
 * format that turns other whitespace in code, such as a no-break space, into a space is refused too.
 */
function isFormatOf(output: string, input: string): boolean {
	const kept = (text: string) => text.replace(/[\t\n\r\x20-\x7e]+/g, "");
	return kept(output) === kept(input) && (output.trim() !== "" || input.trim() === "");
}

/**
 * The first Biome version whose `format --stdin-file-path` applies the project's configuration as `format --write`
 * does. Checked from 2.0.0 to 2.5.15: before 2.1.2 the stdin format formats a file `.gitignore` excludes under
 * `vcs.useIgnoreFile` (2.0.0 to 2.1.1), skips a nested `root: false` configuration (2.0.0 to 2.0.6) or skips a
 * matching override (2.0.0). Biome 1 was not checked.
 */
const STDIN_FORMAT_SINCE = [2, 1, 2] as const;

/**
 * The version of a `biome --version` output that is Biome's alone, one line `Version: 2.5.15` with blank lines around
 * it, or undefined. A command that prints anything else there, such as a launcher's line of its own, can print it into
 * a format's output too, where it would pass for formatted content.
 */
function biomeVersion(output: string): readonly number[] | undefined {
	const named = /^Version:[ \t]*v?(\d+\.\d+\.\d+)$/.exec(output.trim())?.[1];
	return named?.split(".").map(Number);
}

function versionAtLeast(version: readonly number[], least: readonly number[]): boolean {
	for (let index = 0; index < least.length; index++) {
		if (version[index] !== least[index]) return version[index]! > least[index]!;
	}
	return true;
}

/** The native CLI preserves configured project/type rules and plugins. */
export class BiomeClient implements LinterClient {
	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	readonly #lifetime = new AbortController();
	/** Caller-facing completions of formats and routed lints, which `dispose` joins. */
	readonly #pending = new Set<Promise<unknown>>();
	/**
	 * Every native run of this client's formats, every lint run the scheduler gives one of its requests at the run's
	 * spawn, and every routed run another thread reported, until its tree's exit is confirmed.
	 */
	readonly #runs: BiomeRunOwner;
	readonly #command: string;
	readonly #args: string[];
	readonly #formatArgs: string[];
	readonly #identity: string;
	readonly #limits: LinterCliLimits;

	/** `runs` owns the client's native runs; a client the main thread starts for a worker's lint shares one. */
	constructor(
		config: Pick<ServerConfig, "command" | "resolvedCommand" | "args"> & Partial<ServerConfig>,
		private readonly cwd: string,
		limits: LinterCliLimits = {},
		runs: BiomeRunOwner = new BiomeRunOwner(),
	) {
		this.#command = config.resolvedCommand ?? config.command;
		this.#args = runArgs(config.args ?? []);
		this.#formatArgs = configPathArgs(this.#args);
		this.#identity = JSON.stringify([cwd, this.#command, this.#args]);
		this.#limits = limits;
		this.#runs = runs;
	}

	format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		if (route) {
			combined.throwIfAborted();
			// The route carries the lifetime signal, so disposal cancels the request there.
			const formatting = this.#routed(route.format(this.#routeClient(), filePath, content, combined));
			return this.#join(formatting.then(outcome => outcome.content));
		}
		return this.#join(this.#format(filePath, content, combined));
	}

	#join<T>(pending: Promise<T>): Promise<T> {
		this.#pending.add(pending);
		const forget = () => this.#pending.delete(pending);
		void pending.then(forget, forget);
		return pending;
	}

	/**
	 * Biome reads `content` from its standard input and writes the formatted content to its standard output;
	 * `--stdin-file-path` names the file only for Biome's configuration, ignore rules and language. Of the server's
	 * arguments the format takes only `--config-path`, so nothing here or in Biome writes a file: a format that fails,
	 * that a bound or an abort ends, or whose tree's exit is unconfirmed leaves the file as its caller wrote it. A
	 * format whose output read failed part way returns `content` too, not the part read, and so does a format whose
	 * output is not a format of `content` (see {@link isFormatOf}). Biome gets `content` without a leading byte-order
	 * mark, which the formatted content gets back. Only Biome {@link STDIN_FORMAT_SINCE} or later formats; with an
	 * earlier Biome, or one that names no version, `content` stays as written. `biome --version` runs again after the
	 * format, and the output counts only when that probe names the version the first one named; otherwise `content`
	 * stays as written, with a warning. The command opens its executable anew for each run, so one replaced between the
	 * probe and the format (a retargeted link, a launcher's `BIOME_BINARY`) would format as another Biome, or as a
	 * launcher that prints its own line. A replacement undone within the format, before the second probe, is not
	 * detected.
	 */
	async #format(filePath: string, content: string, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		const target = path.resolve(this.cwd, filePath);
		const mark = content.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
		const input = content.slice(mark.length);
		try {
			const version = await this.#stdinFormatVersion(signal);
			if (version === undefined) return content;
			const result = await runBiome(
				["format", BIOME_NO_LOGS, `--stdin-file-path=${target}`, ...this.#formatArgs],
				this.cwd,
				this.#command,
				signal,
				this.#limits,
				this.#runs,
				input,
			);
			if (result.ok && !result.exceeded && result.outputError === undefined) {
				if (!isFormatOf(result.stdout, input)) {
					logger.warn("Biome format output is not a format of the content; the content is kept as written", {
						path: target,
					});
					return content;
				}
				const after = await this.#version(signal);
				if (after === version) return mark + result.stdout;
				warnBiomeOnce(
					`format-version-changed:${this.#command}:${version}:${after ?? "unknown"}`,
					"`biome --version` named another version, or none, after the format than before it; the content is kept as written",
					{ command: this.#command, before: version, after: after ?? "unknown" },
				);
			}
		} catch (error) {
			if (signal.aborted || error instanceof BiomeCleanupError) throw error;
		}
		return content;
	}

	/**
	 * The version this client's `biome --version` names with Biome's version line alone ({@link biomeVersion}), as
	 * `X.Y.Z`, or undefined. Owned and bounded as every run of this client.
	 */
	async #version(signal: AbortSignal): Promise<string | undefined> {
		const result = await runBiome(["--version"], this.cwd, this.#command, signal, this.#limits, this.#runs);
		if (!result.ok || result.exceeded || result.outputError !== undefined) return undefined;
		return biomeVersion(result.stdout)?.join(".");
	}

	/**
	 * The version of this client's Biome when it is {@link STDIN_FORMAT_SINCE} or later, as its `biome --version` says
	 * before each format ({@link #version}); otherwise undefined, with a warning. The answer is not remembered: the Biome
	 * a command runs can change while the command's own file does not (a launcher's `BIOME_BINARY`, a retargeted link).
	 */
	async #stdinFormatVersion(signal: AbortSignal): Promise<string | undefined> {
		const named = await this.#version(signal);
		if (named !== undefined && versionAtLeast(named.split(".").map(Number), STDIN_FORMAT_SINCE)) return named;
		warnBiomeOnce(
			`format-version:${this.#command}:${named ?? "unknown"}`,
			`Biome formats through standard input from ${STDIN_FORMAT_SINCE.join(".")}, when \`biome --version\` prints only its version line; this command leaves the content as written`,
			{ command: this.#command, version: named ?? "unknown" },
		);
		return undefined;
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[]> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		combined.throwIfAborted();
		if (route) {
			// The route carries the lifetime signal, so disposal cancels the request there.
			const linting = this.#routed(route.lint(this.#routeClient(), filePath, combined, budgetMs));
			return this.#join(linting.then(outcome => outcome.diagnostics));
		}
		// Numbered before the reads below, which can finish after a later request's.
		const request = nextBiomeRequest();
		const resolvedCwd = await fs.realpath(this.cwd).catch(() => path.resolve(this.cwd));
		const target = await fs.realpath(path.resolve(resolvedCwd, filePath));
		if (!(await fs.stat(target)).isFile()) throw reportError("target is not a regular file");
		const state = await snapshotState(target);
		combined.throwIfAborted();
		const bounds = linterRunBounds({ ...this.#limits, budgetMs });
		return scheduleBiomeScan(
			this,
			request,
			target,
			state,
			// Requests share a native attempt only at equal bounds, so no caller inherits another's shorter limit.
			JSON.stringify([this.#identity, bounds.timeoutMs, bounds.maxRssBytes]),
			async (scanSignal, track) => {
				if ((await snapshotState(target)) !== state) {
					throw reportError("cancelled: target was superseded before analysis");
				}
				// `--no-errors-on-unmatched` keeps a target that configuration leaves unprocessed from failing.
				// `--verbose` makes Biome report why it did not process a target, so the report can be classified.
				const result = await runBiome(
					[
						"lint",
						"--reporter=json",
						"--no-errors-on-unmatched",
						"--verbose",
						BIOME_NO_LOGS,
						...this.#args,
						target,
					],
					this.cwd,
					this.#command,
					scanSignal,
					bounds,
					// The scheduler gives the run, at its spawn, to the client of the earliest request still waiting, and
					// names it to a request that stops waiting while it goes on.
					{ add: track },
				);
				if (result.exceeded) {
					const error = linterBoundError("Biome lint", result.exceeded);
					warnBiomeOnce(`${result.exceeded}:${this.cwd}`, error.message, { cwd: this.cwd, file: target });
					throw error;
				}
				if (result.exitCode !== 0 && result.exitCode !== 1) {
					throw reportError(`command exited with code ${result.exitCode}`, result.stderr);
				}
				const diagnostics = this.#parseJsonOutput(result.stdout, target, resolvedCwd, result.stderr);
				if (result.exitCode === 1 && diagnostics.length === 0) {
					throw reportError("command failed without target lint findings", result.stderr);
				}
				if ((await snapshotState(target)) !== state) {
					throw reportError("cancelled: target changed during analysis");
				}
				return diagnostics;
			},
			combined,
			this.#runs,
		);
	}

	#routeClient(): BiomeRouteClient {
		return { command: this.#command, args: this.#args, cwd: this.cwd, limits: this.#limits };
	}

	/**
	 * A run the route started on another thread. One whose exit is unconfirmed when its caller stops waiting is listed
	 * here until that thread confirms the exit, so the lease of the adapter that asked holds until then.
	 */
	async #routed<T extends object>(request: Promise<T | BiomeRouteCleanup>): Promise<T> {
		const outcome = await request;
		if (!isRouteCleanup(outcome)) return outcome;
		const run = BiomeNativeRun.mirror(outcome.cleanup);
		this.#runs.add(run);
		throw new BiomeCleanupError(run, outcome.message);
	}

	#parseJsonOutput(output: string, target: string, resolvedCwd: string, stderr: string): Diagnostic[] {
		let parsed: unknown;
		try {
			parsed = JSON.parse(output);
		} catch {
			throw reportError(output.trim() ? "malformed JSON report" : "no JSON report", stderr);
		}
		if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics))
			throw reportError("missing diagnostics array", stderr);
		const diagnostics: Diagnostic[] = [];
		const summary = parsed.summary;
		const unprocessed = isRecord(summary) && summary.changed === 0 && summary.unchanged === 0;
		let protectedNotes = 0;
		for (const entry of parsed.diagnostics) {
			if (!isRecord(entry) || typeof entry.message !== "string" || typeof entry.severity !== "string") {
				throw reportError("unusable diagnostic in JSON report", stderr);
			}
			const location = entry.location;
			if (!isRecord(location) || typeof location.path !== "string" || !location.path) {
				throw reportError(`diagnostic without a target location: ${entry.message}`, stderr);
			}
			if (path.resolve(resolvedCwd, location.path) !== target) continue;
			if (entry.category === "files/missingHandler") {
				throw reportError(`unsupported file type: ${entry.message}`, stderr);
			}
			if (
				entry.category === "project" &&
				parseSeverity(entry.severity) === 3 &&
				unprocessed &&
				isRecord(location.start) &&
				location.start.line === 0 &&
				location.start.column === 0 &&
				isRecord(location.end) &&
				location.end.line === 0 &&
				location.end.column === 0
			) {
				// Biome's protected-file note has no span and leaves the target unprocessed: alone, an empty report.
				protectedNotes++;
				continue;
			}
			const start = position(location.start);
			const end = location.end === undefined ? start : position(location.end);
			if (!start || !end || end.line < start.line || (end.line === start.line && end.character < start.character)) {
				throw reportError("unusable diagnostic location in JSON report", stderr);
			}
			const severity = parseSeverity(entry.severity);
			if (severity === undefined) {
				throw reportError(`unrecognized diagnostic severity: ${entry.severity}`, stderr);
			}
			diagnostics.push({
				range: { start, end },
				severity,
				message: entry.message,
				source: "biome",
				code: typeof entry.category === "string" ? entry.category : undefined,
			});
		}
		if (parsed.diagnostics.length > protectedNotes && diagnostics.length === 0) {
			throw reportError("report has no diagnostics attributable to the requested target", stderr);
		}
		return diagnostics;
	}

	/**
	 * Cancel this client's work, then wait for its caller-facing completions and for its native trees' confirmed
	 * exit, returning at most 4.5 s after the call ({@link BiomeRunOwner.close}). Runs still unconfirmed stay owned,
	 * and {@link nativeRuns} lists them.
	 */
	dispose(): Promise<void> {
		return this.#runs.close(() => {
			const scans = disposeBiomeScans(this);
			this.#lifetime.abort(new Error("Biome client disposed"));
			return Promise.all([scans, Promise.allSettled(this.#pending)]);
		});
	}

	/** Native runs whose trees' exit is not confirmed, with where each stands. */
	nativeRuns(): { pid: number; state: BiomeRunState }[] {
		return this.#runs.runs.map(run => ({ pid: run.pid, state: run.state }));
	}
}
