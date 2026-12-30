/**
 * Biome CLI-based linter client.
 * Uses Biome's CLI with JSON output instead of LSP (which has stale diagnostics issues).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type BoundedRunResult, logger, runBounded } from "@oh-my-pi/pi-utils";
import { hasRootMarkerAncestor } from "../../lsp/config";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../../lsp/types";

/**
 * A single diagnostic from Biome's `--reporter=json` output (Biome 2.x).
 * Positions are 1-indexed `{ line, column }` pairs; the path is relative to the CLI's cwd.
 */
interface BiomeDiagnostic {
	category: string; // e.g., "lint/correctness/noUnusedVariables"
	severity: string;
	message: string;
	location?: {
		path?: string;
		start?: { line: number; column: number };
		end?: { line: number; column: number };
	};
}

const SEVERITIES: Record<string, DiagnosticSeverity> = { error: 1, warning: 2, info: 3, hint: 4 };

/**
 * Wall-clock bound of one linter run when its caller grants no longer budget ({@link LinterCliLimits.budgetMs}), so
 * that a caller whose signal never fires (`format`) is still bounded. It is the longest budget a caller gives a
 * post-write lint with default settings: the floor of the deferred writethrough fetch (`writethrough.ts`), above its
 * 22 s per-server pipeline (12 s wait + 10 s grace, `diagnostics.ts`). A legitimate lint of one file in a large
 * monorepo took 11 to 16 s on a loaded machine.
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

/** Bounds of one {@link runLinterCli} run. */
export interface LinterCliLimits {
	/** The run's own wall-clock bound in ms; defaults to {@link LINTER_CLI_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** How long the caller waits for the run, in ms: the run's wall-clock bound is never shorter. */
	budgetMs?: number;
	/** Bound in bytes on the resident memory of the run's process tree; defaults to {@link LINTER_CLI_MAX_RSS_BYTES}. */
	maxRssBytes?: number;
	/** Bound in bytes on the stdout kept; defaults to {@link LINTER_CLI_MAX_STDOUT_BYTES}. */
	maxOutputBytes?: number;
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
 * `unverified` set and no output; a supervisor that failed is checked first, since its other fields may be partial.
 */
export async function runLinterCli(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
	limits: LinterCliLimits = {},
): Promise<LinterCliResult> {
	let result: BoundedRunResult;
	try {
		result = await runBounded([command, ...args], {
			cwd,
			signal,
			timeoutMs: Math.max(limits.timeoutMs ?? LINTER_CLI_TIMEOUT_MS, limits.budgetMs ?? 0),
			maxTreeRssBytes: limits.maxRssBytes ?? LINTER_CLI_MAX_RSS_BYTES,
			maxStdoutBytes: limits.maxOutputBytes ?? LINTER_CLI_MAX_STDOUT_BYTES,
			maxStderrBytes: LINTER_CLI_MAX_STDERR_BYTES,
		});
	} catch (err) {
		if (signal?.aborted) throw err;
		// The supervisor itself could not start (`runBounded` rejects only then): the linter never ran.
		const why = `the supervisor could not start: ${err instanceof Error ? err.message : String(err)}`;
		return { stdout: "", stderr: String(err), exitCode: -1, unverified: why };
	}
	signal?.throwIfAborted();
	const { stdout, stderr, exit, stopped, spawnError, supervisor } = result;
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

// Surface broken-binary / CLI failures once instead of silently reporting
// "no diagnostics" forever (and instead of spamming every writethrough).
const reportedBiomeFailures = new Set<string>();

function warnBiomeOnce(key: string, message: string, meta: Record<string, unknown>): void {
	if (reportedBiomeFailures.has(key)) return;
	reportedBiomeFailures.add(key);
	logger.warn(message, meta);
}

/** Biome CLI-based linter client: parses `--reporter=json` output into LSP diagnostics. */
export class BiomeClient implements LinterClient {
	#config: ServerConfig;
	#cwd: string;
	#limits: LinterCliLimits;

	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	constructor(config: ServerConfig, cwd: string, limits: LinterCliLimits = {}) {
		this.#config = config;
		this.#cwd = cwd;
		this.#limits = limits;
	}

	async format(filePath: string, content: string): Promise<string> {
		// Keep the standalone LinterClient contract: callers supply the content to
		// format, regardless of what is currently on disk.
		await Bun.write(filePath, content);
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["format", "--write", filePath],
			this.#cwd,
			undefined,
			this.#limits,
		);
		return result.exitCode === 0 ? await Bun.file(filePath).text() : content;
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[]> {
		if (!(await this.#inBiomeProject(filePath))) {
			logger.debug("Biome lint skipped: no Biome root marker in the file's directory or above", {
				cwd: this.#cwd,
				file: filePath,
			});
			return [];
		}
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["lint", "--reporter=json", filePath],
			this.#cwd,
			signal,
			{ ...this.#limits, budgetMs },
		);
		if (result.exceeded) {
			const error = linterBoundError("Biome lint", result.exceeded);
			warnBiomeOnce(`${result.exceeded}:${this.#cwd}`, error.message, { cwd: this.#cwd, file: filePath });
			throw error;
		}
		if (result.unverified) throw linterUnverifiedError("Biome lint", result.unverified);
		// Biome exits non-zero when diagnostics are found, so only an empty
		// stdout signals an actual run failure (missing binary, CLI error).
		if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
			warnBiomeOnce(`run:${this.#cwd}`, "Biome lint failed; reporting no diagnostics", {
				cwd: this.#cwd,
				stderr: result.stderr.slice(0, 500),
			});
			return [];
		}
		return this.#parseJsonOutput(result.stdout, filePath);
	}

	/**
	 * Whether a directory from `filePath`'s real path up to the filesystem root holds one of this server's root
	 * markers (`biome.json`, `biome.jsonc` by default), so that some Biome project claims the file. The session's cwd
	 * is no bound: a session started below a project's root still lints the project's files outside its directory. A
	 * path that cannot be resolved (missing, a dangling link) belongs to no project; a server configured without root
	 * markers lints every file, as `filterOrphanProjectDiagnostics` (`diagnostics.ts`) treats one.
	 */
	async #inBiomeProject(filePath: string): Promise<boolean> {
		const markers = this.#config.rootMarkers;
		if (markers.length === 0) return true;
		try {
			return hasRootMarkerAncestor(await fs.promises.realpath(path.resolve(this.#cwd, filePath)), markers);
		} catch {
			return false;
		}
	}

	#parseJsonOutput(jsonOutput: string, targetFile: string): Diagnostic[] {
		let parsed: { diagnostics?: BiomeDiagnostic[] };
		try {
			parsed = JSON.parse(jsonOutput);
		} catch {
			warnBiomeOnce(`parse:${this.#cwd}`, "Failed to parse Biome JSON output; reporting no diagnostics", {
				cwd: this.#cwd,
				file: targetFile,
			});
			return [];
		}

		const emitted = parsed.diagnostics ?? [];
		const target = path.resolve(targetFile);
		const diagnostics: Diagnostic[] = [];
		// Biome's JSON reporter is experimental and may reshape its output in
		// patch releases. Track whether any diagnostic carried a usable location
		// so a schema drift surfaces as a warning instead of a silent empty list.
		let sawUsableLocation = false;
		for (const diag of emitted) {
			const location = diag.location;
			if (!location?.path) continue;
			sawUsableLocation = true;
			if (path.resolve(this.#cwd, location.path) !== target) continue;

			// Biome positions are 1-indexed; LSP ranges are 0-indexed.
			const start = location.start;
			const end = location.end ?? start;
			const startLine = start?.line ?? 1;
			const startColumn = start?.column ?? 1;
			diagnostics.push({
				range: {
					start: { line: startLine - 1, character: startColumn - 1 },
					end: { line: (end?.line ?? startLine) - 1, character: (end?.column ?? startColumn) - 1 },
				},
				severity: Object.hasOwn(SEVERITIES, diag.severity) ? SEVERITIES[diag.severity] : 2,
				message: diag.message,
				source: "biome",
				code: diag.category,
			});
		}

		if (emitted.length > 0 && !sawUsableLocation) {
			warnBiomeOnce(
				`schema:${this.#cwd}`,
				"Biome diagnostics had no recognizable location; reporter schema may have changed",
				{ cwd: this.#cwd, file: targetFile, count: emitted.length },
			);
		}
		return diagnostics;
	}
}
