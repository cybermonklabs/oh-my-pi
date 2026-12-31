import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, logger, ptree } from "@oh-my-pi/pi-utils";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../types";
import {
	BiomeCleanupError,
	BiomeRunOwner,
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

/** The executable, arguments and project directory of the client a lint runs for. */
export interface BiomeLintClient {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
}

/**
 * Runs a lint for `client` on the thread whose scheduler bounds the process's native scans. `budgetMs` is how long
 * the caller waits for it ({@link LinterClient.lint}).
 */
export type BiomeLintRoute = (
	client: BiomeLintClient,
	filePath: string,
	signal: AbortSignal,
	budgetMs?: number,
) => Promise<Diagnostic[]>;

let lintRoute: BiomeLintRoute | undefined;

/**
 * Send every lint of this thread's clients through `route`. Each thread loads
 * its own scheduler, so a subagent worker routes its lints to the main
 * thread's, which serves the whole process.
 */
export function setBiomeLintRoute(route: BiomeLintRoute): void {
	lintRoute = route;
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
 * `exceeded` set and no output. On POSIX the exit of this process kills the run's process group, which is not this
 * process's, so a hangup of this process's terminal does not reach it; a process that left that group survives.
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

/** The native CLI preserves configured project/type rules and plugins. */
export class BiomeClient implements LinterClient {
	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	readonly #lifetime = new AbortController();
	/** Caller-facing completions of formats and routed lints, which `dispose` joins. */
	readonly #pending = new Set<Promise<unknown>>();
	/** Every native run this client starts, lint and format alike, until its tree's exit is confirmed. */
	readonly #runs = new BiomeRunOwner();
	readonly #command: string;
	readonly #args: string[];
	readonly #identity: string;
	readonly #limits: LinterCliLimits;

	constructor(
		config: Pick<ServerConfig, "command" | "resolvedCommand" | "args"> & Partial<ServerConfig>,
		private readonly cwd: string,
		limits: LinterCliLimits = {},
	) {
		this.#command = config.resolvedCommand ?? config.command;
		this.#args = (config.args ?? []).filter(arg => arg !== "lsp-proxy");
		this.#identity = JSON.stringify([cwd, this.#command, this.#args]);
		this.#limits = limits;
	}

	format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		return this.#join(this.#format(filePath, content, combined));
	}

	#join<T>(pending: Promise<T>): Promise<T> {
		this.#pending.add(pending);
		const forget = () => this.#pending.delete(pending);
		void pending.then(forget, forget);
		return pending;
	}

	async #format(filePath: string, content: string, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		// Keep the standalone LinterClient contract: callers supply the content to
		// format, regardless of what is currently on disk.
		await Bun.write(filePath, content);
		try {
			const result = await runBiome(
				["format", "--write", ...this.#args, filePath],
				this.cwd,
				this.#command,
				signal,
				this.#limits,
				this.#runs,
			);
			if (result.ok && !result.exceeded) return await Bun.file(filePath).text();
		} catch (error) {
			// An abort, the caller's or this client's disposal, ends the run and rejects here once its process tree has
			// ended or its cleanup deadline has passed, and writes nothing: the caller that aborted may have stopped
			// waiting, and a later write of `content` would revert whatever was written since.
			if (signal.aborted) throw error;
			if (error instanceof BiomeCleanupError) {
				// A bound ended the run while the caller still waits, but the tree's exit is not confirmed: put back the
				// content the caller supplied before rejecting. A process of that tree may still write the file.
				await Bun.write(filePath, content).catch(() => {});
				throw error;
			}
		}
		// A run that failed, or that a bound ended, may have written part of its output: the file holds what this returns.
		await Bun.write(filePath, content);
		return content;
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[]> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		combined.throwIfAborted();
		if (lintRoute) {
			// The route carries the lifetime signal, so disposal cancels the request there.
			return this.#join(
				lintRoute({ command: this.#command, args: this.#args, cwd: this.cwd }, filePath, combined, budgetMs),
			);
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
			async scanSignal => {
				if ((await snapshotState(target)) !== state) {
					throw reportError("cancelled: target was superseded before analysis");
				}
				// `--no-errors-on-unmatched` keeps a target that configuration leaves unprocessed from failing.
				// `--verbose` makes Biome report why it did not process a target, so the report can be classified.
				const result = await runBiome(
					["lint", "--reporter=json", "--no-errors-on-unmatched", "--verbose", ...this.#args, target],
					this.cwd,
					this.#command,
					scanSignal,
					bounds,
					this.#runs,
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
		);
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
