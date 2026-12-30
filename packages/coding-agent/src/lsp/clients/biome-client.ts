/**
 * Biome CLI-based linter client.
 * Uses Biome's CLI with JSON output instead of LSP (which has stale diagnostics issues).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { logger, postmortem, ptree } from "@oh-my-pi/pi-utils";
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
 * that a caller without a signal, or whose signal never fires, is still bounded. It is the longest budget a caller
 * gives a post-write lint with default settings: the floor of the deferred writethrough fetch (`writethrough.ts`),
 * above its 22 s per-server pipeline (12 s wait + 10 s grace, `diagnostics.ts`). A legitimate lint of one file in a
 * large monorepo took 11 to 16 s on a loaded machine.
 */
export const LINTER_CLI_TIMEOUT_MS = 25_000;

/**
 * Bound on the resident memory of one linter run's whole process tree (Linux). The largest legitimate run measured,
 * one file in a large monorepo, peaked at 2.5 GiB; Biome runs that ran away reached 39 to 103 GiB.
 */
export const LINTER_CLI_MAX_RSS_BYTES = 4 * 1024 ** 3;

/** How often the memory cap reads the tree's resident memory; Biome was measured growing up to about 0.4 GiB/s. */
const RSS_POLL_MS = 250;

/** Bounds of one {@link runLinterCli} run. */
export interface LinterCliLimits {
	/** The run's own wall-clock bound in ms; defaults to {@link LINTER_CLI_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** How long the caller waits for the run, in ms: the run's wall-clock bound is never shorter. */
	budgetMs?: number;
	/** Bound in bytes on the resident memory of the run's process tree (Linux); defaults to {@link LINTER_CLI_MAX_RSS_BYTES}. */
	maxRssBytes?: number;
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

/** Resident memory of `pid` in bytes, from `/proc/<pid>/status`; 0 when it has ended or cannot be read. */
function residentBytes(pid: number): number {
	try {
		const match = /^VmRSS:\s+(\d+) kB$/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
		return match ? Number(match[1]) * 1024 : 0;
	} catch {
		return 0;
	}
}

/**
 * Every {@link RSS_POLL_MS}, sum the resident memory of the process tree under `rootPid` and call `onExceeded` once
 * when the sum passes `maxBytes`. A process stays counted from the first poll that sees it until it ends, so a
 * descendant whose parent died (and which the kernel moved out of the tree) still counts. A process whose native
 * handle cannot be read drops out of the watch; the run's timeout still bounds it. Linux only: it reads `/proc`.
 * Returns the function that stops the watch.
 */
function watchTreeMemory(rootPid: number, maxBytes: number, onExceeded: () => void): () => void {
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
	const { maxRssBytes = LINTER_CLI_MAX_RSS_BYTES } = limits;
	const timeoutMs = Math.max(limits.timeoutMs ?? LINTER_CLI_TIMEOUT_MS, limits.budgetMs ?? 0);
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
	// Synchronous, as a handler of the `exit` event must be.
	const cancelExitKill = postmortem.register(
		`linter-cli:${running.pid}`,
		() => {
			if (process.platform === "win32") return running.kill();
			try {
				process.kill(-running.pid, "SIGKILL");
			} catch {}
		},
		{ exitOnly: true },
	);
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

/**
 * End what a POSIX run without a subreaper can leave behind once its CLI exited: a process the CLI started that
 * outlived it (its output sent elsewhere, a daemon), in the run's process group. The group's id is not reused while a
 * member lives, so the signal reaches only that group; once the group is empty, the id reaches another group only if
 * a process took it and made itself a group leader between the leader's reap and this signal.
 */
function endRunLeftovers(run: ptree.ChildProcess): void {
	try {
		process.kill(-run.pid, "SIGKILL");
	} catch {}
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

	async format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		signal?.throwIfAborted();
		// Keep the standalone LinterClient contract: callers supply the content to
		// format, regardless of what is currently on disk.
		await Bun.write(filePath, content);
		// An abort ends the run and rejects here once its process tree has ended, and writes nothing: the caller that
		// aborted may have stopped waiting, and a later write of `content` would revert whatever was written since.
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["format", "--write", filePath],
			this.#cwd,
			signal,
			this.#limits,
		);
		if (result.exitCode === 0) return await Bun.file(filePath).text();
		// A run that failed, or that a bound ended, may have written part of its output: the file holds what this returns.
		await Bun.write(filePath, content);
		return content;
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
