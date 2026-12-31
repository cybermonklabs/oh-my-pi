import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type BoundedRunResult, runBounded, WhichCachePolicy } from "@oh-my-pi/pi-utils";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { resolveCommand } from "./config";

/** Project type detection result */
export interface ProjectType {
	type: "rust" | "typescript" | "go" | "python" | "unknown";
	/** Checker argv; absent when no checker applies or its executable is not installed. */
	command?: string[];
	description: string;
	/** Reported in place of checker output when `command` is absent. */
	skipped?: string;
}

const UNSUPPORTED_PROJECT =
	"Cannot detect project type. Supported: Rust (Cargo.toml), TypeScript (tsconfig.json), Go (go.work/go.mod), Python (pyproject.toml)";

const TSC_NOT_FOUND =
	"TypeScript check skipped: no `tsc` in node_modules/.bin or on PATH, so the workspace was not type checked. Install `typescript` to enable it.";

/**
 * How many workspace checkers may run at once.
 *
 * Checkers like `cargo check` and `tsc` are each CPU- and memory-hungry and
 * already parallelize internally, so a polyglot root runs them a couple at a
 * time rather than launching every toolchain at once.
 */
const MAX_CONCURRENT_CHECKERS = 2;

/** Wall-clock bound of one checker run when its caller gives no budget: the `lsp` tool's longest timeout. */
export const WORKSPACE_CHECK_TIMEOUT_MS = 300_000;

/** Bytes of each of a checker's stdout and stderr that omp keeps; a checker that writes more is stopped. */
const WORKSPACE_CHECK_MAX_OUTPUT_BYTES = 4 * 1024 ** 2;

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/**
 * Bound on the resident memory of one checker run's process tree (Linux, macOS): half the memory this process may
 * use (its cgroup's limit where it has one, else the machine's), and at least 4 GiB. A build may legitimately run
 * large; the bound stops one that would take the machine down with it. The two checkers that may run at once can
 * together reach the whole limit.
 */
function workspaceCheckMaxRssBytes(): number {
	const effective = Math.min(process.constrainedMemory() || Number.POSITIVE_INFINITY, os.totalmem());
	return Math.max(4 * GiB, Math.floor(effective / 2));
}

/** @internal Bounds of the checker runs of one {@link runWorkspaceDiagnostics} call, for tests. */
export interface WorkspaceCheckLimits {
	/** Wall-clock bound in ms of each run when the caller gives no budget; defaults to {@link WORKSPACE_CHECK_TIMEOUT_MS}. */
	timeoutMs?: number;
	/** Bound in bytes on the resident memory of each run's process tree; defaults to half the memory omp may use. */
	maxRssBytes?: number;
	/** Bytes kept of each of a run's stdout and stderr; defaults to 4 MiB. */
	maxOutputBytes?: number;
}

/** A cap in GiB, or in MiB below 1 GiB. */
function formatCap(bytes: number): string {
	return bytes >= GiB ? `${Number((bytes / GiB).toFixed(1))} GiB` : `${Number((bytes / MiB).toFixed(1))} MiB`;
}

/**
 * Parse `go work edit -json` output into the `use` directories of a `go.work` file, as it names them: none for a
 * workspace with no `use` directive (Go then omits `Use`), and undefined for output that is not the JSON of a `go.work`
 * file, also one with a module entry that is not an object with a nonempty string `DiskPath` (Go drops an empty `use`
 * directory before it prints the listing, and skipping an entry would leave that module unchecked).
 */
function parseGoWorkspaceUseDirectories(output: string): string[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		return undefined;
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	if (!("Use" in parsed) || parsed.Use === null) return [];
	if (!Array.isArray(parsed.Use)) return undefined;

	const directories: string[] = [];
	for (const entry of parsed.Use) {
		if (!entry || typeof entry !== "object" || !("DiskPath" in entry) || typeof entry.DiskPath !== "string") {
			return undefined;
		}
		if (entry.DiskPath === "") return undefined;
		directories.push(entry.DiskPath);
	}
	return directories;
}

/** What one checker run left to report. */
interface CheckerRun {
	stdout: string;
	stderr: string;
	/** The checker's exit code; -1 when it did not exit on its own with a code. */
	exitCode: number;
	signalCode: NodeJS.Signals | null;
	/** Why the run did not verify the workspace, as the end of a sentence that starts "Failed to run <command>: ". */
	failure?: string;
	/** The output cap the run reached; its output is incomplete. */
	outputCapBytes?: number;
}

/**
 * Runs `command` in `cwd` to completion and collects its output, through `runBounded` (`@oh-my-pi/pi-utils`). On Linux
 * every process the checker starts (`cargo check` and `go build` run compilers under them) stays under the run's
 * supervisor, which ends them all when the run ends, whatever their process group or session; on macOS the run ends
 * the checker's process group, and a process that left it runs on. On Windows a stop ends the process tree found
 * under the checker, and the run has no memory cap.
 *
 * An abort of `signal` ends the run and throws `ToolAbortError` once its processes are gone. The run's wall-clock
 * bound (what is left of `deadline`, a `performance.now()` time, read right before the launch; else
 * `limits.timeoutMs`), its memory cap and its output cap end it whatever the caller's signal does.
 */
async function runChecker(
	command: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	deadline: number | undefined,
	limits: WorkspaceCheckLimits,
): Promise<CheckerRun> {
	const timeoutMs =
		deadline === undefined
			? (limits.timeoutMs ?? WORKSPACE_CHECK_TIMEOUT_MS)
			: Math.floor(deadline - performance.now());
	const maxRssBytes = limits.maxRssBytes ?? workspaceCheckMaxRssBytes();
	const maxOutputBytes = limits.maxOutputBytes ?? WORKSPACE_CHECK_MAX_OUTPUT_BYTES;
	if (timeoutMs <= 0) {
		// Nothing is left of the call's deadline: the run fails as one stopped at its time limit, and nothing starts.
		const failure = "the checker reached its time limit (0 s) before it started, so the workspace was not verified";
		return { stdout: "", stderr: "", exitCode: -1, signalCode: null, failure };
	}
	let result: BoundedRunResult;
	try {
		result = await runBounded(command, {
			cwd,
			signal,
			timeoutMs,
			maxTreeRssBytes: maxRssBytes,
			maxStdoutBytes: maxOutputBytes,
			maxStderrBytes: maxOutputBytes,
		});
	} catch (error) {
		throwIfAborted(signal);
		// `runBounded` rejects only when the supervisor itself could not start: the checker never ran.
		const detail = error instanceof Error ? error.message : String(error);
		const failure = `the checker was not seen to finish (the supervisor could not start: ${detail}), so the workspace was not verified`;
		return { stdout: "", stderr: "", exitCode: -1, signalCode: null, failure };
	}
	throwIfAborted(signal);
	const { stdout, stderr, exit, stopped, spawnError, supervisor } = result;
	const run: CheckerRun = { stdout, stderr, exitCode: -1, signalCode: null };
	const unverified = (detail: string): CheckerRun => ({
		...run,
		failure: `the checker ${detail}, so the workspace was not verified`,
	});
	// A supervisor that failed is checked first: its other fields, an output stop among them, may be partial.
	if (supervisor !== "ok") return unverified(`was not seen to finish (${supervisor.failed})`);
	if (stopped === "output") return { ...run, outputCapBytes: maxOutputBytes };
	if (stopped === "deadline") return unverified(`reached its time limit (${timeoutMs / 1000} s) and was stopped`);
	if (stopped === "memory") return unverified(`reached its memory cap (${formatCap(maxRssBytes)}) and was stopped`);
	if (spawnError) return { ...run, failure: spawnError };
	if (stopped) return unverified(`was stopped (${stopped})`);
	if (!exit) return unverified("reported no exit status");
	return "code" in exit ? { ...run, exitCode: exit.code } : { ...run, signalCode: exit.signal };
}

/**
 * Why the outcome of a discovery run (`go work edit -json`, `go env GOWORK`) is unknown, as the end of a sentence that
 * starts "Failed to run <command>: " (its supervisor did not start or failed, a bound or something outside stopped
 * it, it passed its output cap, a signal killed it, or it could not be started); undefined where it exited with a code.
 */
function discoveryFailure(run: CheckerRun): string | undefined {
	if (run.failure) return run.failure;
	if (run.outputCapBytes !== undefined) {
		return `the checker passed its output cap (${formatCap(run.outputCapBytes)}) and was stopped, so the workspace was not verified`;
	}
	if (run.signalCode) return `the checker was killed by ${run.signalCode}, so the workspace was not verified`;
	return undefined;
}

/**
 * The `go build` command for a `go.work` workspace, from a `go work edit -json` run that lists its modules and a
 * `go env GOWORK` run that names the `go.work` file Go selected, each with the bounds of the check; or, where a run's
 * outcome is unknown ({@link discoveryFailure}), the listing's output is not the JSON of a `go.work` file, or
 * `go env GOWORK` exits non-zero or prints no absolute path, the report that the workspace was not verified. Only an
 * ordinary non-zero exit of the listing, or valid output that names no module, falls back to building every package
 * below the root.
 */
async function resolveGoWorkspaceDiagnosticsCommand(
	cwd: string,
	signal: AbortSignal | undefined,
	deadline: number | undefined,
	limits: WorkspaceCheckLimits,
): Promise<{ command: string[] } | { failed: string }> {
	const failed = (command: string[], detail: string) => ({ failed: `Failed to run ${command.join(" ")}: ${detail}` });
	const fallback = { command: ["go", "build", "./..."] };
	const listing = ["go", "work", "edit", "-json"];
	const run = await runChecker(listing, cwd, signal, deadline, limits);
	const listingFailure = discoveryFailure(run);
	if (listingFailure) return failed(listing, listingFailure);
	if (run.exitCode !== 0) return fallback;
	const directories = parseGoWorkspaceUseDirectories(run.stdout);
	if (!directories) {
		return failed(
			listing,
			"the checker's output is not the JSON of a go.work file, so the workspace was not verified",
		);
	}
	if (directories.length === 0) return fallback;

	// Go reads each use directory against the directory of the go.work file it selected, spelled as Go spells its
	// working directory: the path PWD names where PWD names that directory (a checkout opened through a symlink), else
	// the physical path. A pattern spelled the other way lies outside every module Go sees.
	const workfile = ["go", "env", "GOWORK"];
	const located = await runChecker(workfile, cwd, signal, deadline, limits);
	const workfileFailure = discoveryFailure(located);
	if (workfileFailure) return failed(workfile, workfileFailure);
	if (located.exitCode !== 0) {
		return failed(workfile, `the checker exited with code ${located.exitCode}, so the workspace was not verified`);
	}
	const goWork = located.stdout.replace(/\r?\n$/, "");
	if (!path.isAbsolute(goWork)) {
		return failed(
			workfile,
			"the checker's output is not the path of a go.work file, so the workspace was not verified",
		);
	}
	const root = path.dirname(goWork);
	// The host's path rules, as Go's own `go work use` applies them: `go build` reads a pattern that is not absolute by
	// other rules (it turns backslashes into slashes, and reads one without a leading ./ or ../ as an import path), so
	// a relative pattern can name another directory than the listing's, or none.
	const patterns = new Set(directories.map(directory => path.join(path.resolve(root, directory), "...")));
	return { command: ["go", "build", ...patterns] };
}

/**
 * Detect every project type present at the workspace root.
 *
 * Detection used to return on the first matching marker, so a polyglot root
 * (for example `Cargo.toml` alongside `tsconfig.json`) only ever ran the
 * highest-priority checker and silently skipped the rest: the workspace was
 * reported as verified while whole languages went unchecked. Every marker is
 * collected instead, in the original priority order, so single-language roots
 * keep their exact previous result while polyglot roots check everything.
 *
 * `go.work` still wins over `go.mod` and `pyproject.toml` over
 * `pyrightconfig.json` — those pairs are two markers for one toolchain, not
 * two separate languages. A `go.work` workspace's modules are listed by a
 * `go work edit -json` run, and the `go.work` file Go selected is named by a
 * `go env GOWORK` run, each bounded by `deadline` (a `performance.now()` time)
 * and `limits`; a run whose outcome is unknown makes the Go entry report that
 * the workspace was not verified.
 */
export async function detectProjectTypes(
	cwd: string,
	signal?: AbortSignal,
	deadline?: number,
	limits: WorkspaceCheckLimits = {},
): Promise<ProjectType[]> {
	const detected: ProjectType[] = [];
	const marker = (name: string) => fs.existsSync(path.join(cwd, name));

	if (marker("Cargo.toml")) {
		const command = ["cargo", "check", "--message-format=short"];
		detected.push({ type: "rust", command, description: "Rust (cargo check)" });
	}

	if (marker("tsconfig.json")) {
		// Resolve `tsc` like the language servers are resolved (project bin, then PATH).
		// Never go through a package runner: `npx tsc` without a local `typescript`
		// downloads and runs the unrelated registry package named `tsc`.
		const tsc = resolveCommand("tsc", cwd, { cache: WhichCachePolicy.Fresh });
		const description = "TypeScript (tsc --noEmit)";
		detected.push(
			tsc
				? { type: "typescript", command: [tsc, "--noEmit"], description }
				: { type: "typescript", description, skipped: TSC_NOT_FOUND },
		);
	}

	// Check for Go workspaces before single-module Go projects.
	if (marker("go.work")) {
		const description = "Go workspace (go build)";
		const resolved = await resolveGoWorkspaceDiagnosticsCommand(cwd, signal, deadline, limits);
		detected.push(
			"command" in resolved
				? { type: "go", command: resolved.command, description }
				: { type: "go", description, skipped: resolved.failed },
		);
	} else if (marker("go.mod")) {
		detected.push({ type: "go", command: ["go", "build", "./..."], description: "Go (go build)" });
	}

	if (marker("pyproject.toml") || marker("pyrightconfig.json")) {
		detected.push({ type: "python", command: ["pyright"], description: "Python (pyright)" });
	}

	if (detected.length === 0) {
		return [{ type: "unknown", description: "Unknown project type" }];
	}
	return detected;
}

/** Interpret an empty checker result without mistaking a crash for a clean workspace. */
export function interpretEmptyDiagnosticsResult(
	exitCode: number,
	signalCode: NodeJS.Signals | number | null,
	command: readonly string[],
): string {
	if (exitCode === 0) return "No issues found";
	const detail = signalCode ? `was killed by ${signalCode}` : `exited with code ${exitCode}`;
	return `Failed to run ${command.join(" ")}: the checker ${detail} without reporting anything, so the workspace was not verified`;
}

/** Join per-language descriptions for the aggregate header. */
export function combineProjectDescriptions(projectTypes: readonly ProjectType[]): string {
	return projectTypes.map(projectType => projectType.description).join(" + ");
}

/**
 * Label each section when more than one checker ran.
 *
 * A single detected language keeps the bare output it has always produced, so
 * existing callers and their expectations are untouched.
 */
export function combineDiagnosticsOutputs(sections: readonly { description: string; output: string }[]): string {
	if (sections.length === 1) return sections[0]?.output ?? "";
	return sections.map(section => `=== ${section.description} ===\n${section.output}`).join("\n\n");
}

/** Run a bounded number of tasks at a time, preserving input order in the results. */
async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const results: R[] = new Array(items.length);
	let cursor = 0;

	const worker = async (): Promise<void> => {
		while (true) {
			const index = cursor++;
			const item = items[index];
			if (index >= items.length || item === undefined) return;
			results[index] = await run(item);
		}
	};

	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/** Run one language's checker and render its output. */
async function runProjectDiagnostics(
	cwd: string,
	projectType: ProjectType,
	signal: AbortSignal | undefined,
	deadline: number | undefined,
	limits: WorkspaceCheckLimits,
): Promise<string> {
	const command = projectType.command;
	if (!command) return projectType.skipped ?? UNSUPPORTED_PROJECT;
	try {
		const { stdout, stderr, exitCode, signalCode, failure, outputCapBytes } = await runChecker(
			command,
			cwd,
			signal,
			deadline,
			limits,
		);
		throwIfAborted(signal);
		if (failure) return `Failed to run ${command.join(" ")}: ${failure}`;
		const combined = (stdout + stderr).trim();
		if (outputCapBytes !== undefined) {
			// The checker was stopped mid-run: what it wrote is a part of the report, and its exit status is no verdict.
			const shown = combined.split("\n").slice(0, 50).join("\n");
			return `${shown}\n[checker output passed ${formatCap(outputCapBytes)}; the checker was stopped, so the workspace was only partly checked]`;
		}
		if (!combined) {
			// A checker that exits non-zero without writing a single byte never
			// inspected the workspace: it failed to start (missing toolchain),
			// crashed, or was killed (OOM). Reporting "No issues found" there
			// tells the agent the workspace is clean when nothing actually
			// checked it. A non-zero exit *with* output is the normal way
			// tsc/cargo/pyright report diagnostics and still falls through to
			// the branch below. Mirrors the exit-status gate
			// `resolveGoWorkspaceDiagnosticsCommand` already applies above.
			return interpretEmptyDiagnosticsResult(exitCode, signalCode, command);
		}
		// Limit output length. The cap is per language so a noisy checker
		// cannot crowd its siblings out of a polyglot report.
		const lines = combined.split("\n");
		if (lines.length > 50) {
			return `${lines.slice(0, 50).join("\n")}\n[…${lines.length - 50}ln elided…]`;
		}
		return combined;
	} catch (e) {
		if (signal?.aborted) {
			throw new ToolAbortError();
		}
		return `Failed to run ${command.join(" ")}: ${e}`;
	}
}

/**
 * Run workspace diagnostics command and parse output. `budgetMs` is how long the caller waits for the result, in
 * total: it sets one deadline on the monotonic clock for the whole call, and the discovery runs (`go work edit -json`,
 * `go env GOWORK`) and each checker run get what is left of it right before their launch, so a checker queued behind
 * others gets less. One with nothing left is not started and reports its time limit. Without a budget each run is
 * bounded by {@link WORKSPACE_CHECK_TIMEOUT_MS}.
 */
export async function runWorkspaceDiagnostics(
	cwd: string,
	signal?: AbortSignal,
	budgetMs?: number,
	limits: WorkspaceCheckLimits = {},
): Promise<{ output: string; projectType: ProjectType; projectTypes: ProjectType[] }> {
	throwIfAborted(signal);
	const deadline = budgetMs === undefined ? undefined : performance.now() + budgetMs;
	const projectTypes = await detectProjectTypes(cwd, signal, deadline, limits);
	const primary = projectTypes[0] ?? { type: "unknown" as const, description: "Unknown project type" };
	// Keep the single-language shape byte-identical; only name every checker
	// when more than one actually ran.
	const projectType =
		projectTypes.length > 1 ? { ...primary, description: combineProjectDescriptions(projectTypes) } : primary;

	const outputs = await mapWithConcurrency(projectTypes, MAX_CONCURRENT_CHECKERS, async detectedType => ({
		description: detectedType.description,
		output: await runProjectDiagnostics(cwd, detectedType, signal, deadline, limits),
	}));

	return { output: combineDiagnosticsOutputs(outputs), projectType, projectTypes };
}
