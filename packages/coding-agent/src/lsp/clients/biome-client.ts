import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord, logger, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { RpcClosedError } from "../../thread/rpc";
import type { Diagnostic, DiagnosticSeverity, LinterClient, LinterFormatOutcome, ServerConfig } from "../types";
import {
	BiomeCleanupError,
	BiomeNativeRun,
	BiomeRouteClosedError,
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

/**
 * The executable, arguments, project directory and run limits of the client a routed
 * run is for, and for a format the asking thread's environment, which each run of the format takes, as the format's
 * runs had it there. A lint carries none: it runs in OMP's environment at its spawn, as every lint on that thread does.
 */
export interface BiomeRouteClient {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
	readonly limits: LinterCliLimits;
	readonly env?: Record<string, string | undefined>;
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
	/**
	 * Format `content` as `filePath` for `client` ({@link LinterClient.format}); `start` is the snapshot of the file
	 * ({@link fileSnapshot}) the asking thread took as the format began.
	 */
	format(
		client: BiomeRouteClient,
		filePath: string,
		content: string,
		signal: AbortSignal,
		start: string,
	): Promise<LinterFormatOutcome | BiomeRouteCleanup>;
}

let route: BiomeRoute | undefined;
/** Why the route's link closed, once a routed request found it closed. */
let routeClosed: string | undefined;

/**
 * Send every lint and format of this thread's clients through `next`. Each thread loads its own scheduler, and a
 * worker thread's exit kills do not run when another thread ends the process, so a subagent worker routes its runs
 * to the main thread, which serves the whole process. `undefined` runs them on this thread again.
 */
export function setBiomeRoute(next: BiomeRoute | undefined): void {
	route = next;
	routeClosed = undefined;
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
 * An abort of `signal` ends the run and rejects. The run's own wall-clock bound (the longer of `limits.timeoutMs` and
 * the caller's `limits.budgetMs`) and memory cap end it whatever the caller's signal does, and resolve with `exceeded`
 * set and no output. On POSIX the exit of this process kills the processes the native walk of parent links from the
 * run's first process finds, then the run's process group, which is not this process's, so a hangup of this process's
 * terminal does not reach it. A process that the walk does not find and that is not in the group survives, such as one
 * that left the group and that no parent link joins to the run any longer. That kill runs in the thread that started
 * the run ({@link killGroupOnExit}): a run a worker thread started survives this process's exit.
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
 * Biome writes its own logs to standard output, where `format` writes the formatted content, at a level such as `info`
 * that `--log-level` sets or, from Biome 2.4.0, `BIOME_LOG_LEVEL`. This option turns them off for a format, over
 * `BIOME_LOG_LEVEL` too.
 */
const BIOME_NO_LOGS = "--log-level=none";

/**
 * The options of Biome's `format` from 2.1.2 to 2.5.15 that only choose the configuration or set how content is
 * formatted, parsed or ignored. Each takes a value.
 */
const FORMAT_OPTIONS = new Set([
	"--config-path",
	"--format-with-errors",
	"--indent-style",
	"--indent-width",
	"--line-ending",
	"--line-width",
	"--attribute-position",
	"--bracket-same-line",
	"--bracket-spacing",
	"--delimiter-spacing",
	"--expand",
	"--trailing-newline",
	"--use-editorconfig",
	"--javascript-formatter-enabled",
	"--jsx-quote-style",
	"--quote-properties",
	"--trailing-commas",
	"--semicolons",
	"--arrow-parentheses",
	"--javascript-formatter-indent-style",
	"--javascript-formatter-indent-width",
	"--javascript-formatter-line-ending",
	"--javascript-formatter-line-width",
	"--javascript-formatter-quote-style",
	"--javascript-formatter-attribute-position",
	"--javascript-formatter-bracket-spacing",
	"--javascript-formatter-delimiter-spacing",
	"--javascript-formatter-expand",
	"--javascript-formatter-operator-linebreak",
	"--javascript-formatter-trailing-newline",
	"--json-parse-allow-comments",
	"--json-parse-allow-trailing-commas",
	"--json-formatter-enabled",
	"--json-formatter-indent-style",
	"--json-formatter-indent-width",
	"--json-formatter-line-ending",
	"--json-formatter-line-width",
	"--json-formatter-trailing-commas",
	"--json-formatter-expand",
	"--json-formatter-bracket-spacing",
	"--json-formatter-delimiter-spacing",
	"--json-formatter-trailing-newline",
	"--css-parse-css-modules",
	"--css-parse-tailwind-directives",
	"--graphql-formatter-enabled",
	"--graphql-formatter-indent-style",
	"--graphql-formatter-indent-width",
	"--graphql-formatter-line-ending",
	"--graphql-formatter-line-width",
	"--graphql-formatter-quote-style",
	"--graphql-formatter-trailing-newline",
	"--css-formatter-enabled",
	"--css-formatter-indent-style",
	"--css-formatter-indent-width",
	"--css-formatter-line-ending",
	"--css-formatter-line-width",
	"--css-formatter-quote-style",
	"--css-formatter-delimiter-spacing",
	"--css-formatter-trailing-newline",
	"--html-formatter-enabled",
	"--html-formatter-indent-style",
	"--html-formatter-indent-width",
	"--html-formatter-line-ending",
	"--html-formatter-line-width",
	"--html-formatter-attribute-position",
	"--html-formatter-bracket-same-line",
	"--html-formatter-whitespace-sensitivity",
	"--html-formatter-indent-script-and-style",
	"--html-formatter-self-close-void-elements",
	"--html-formatter-trailing-newline",
	"--vcs-enabled",
	"--vcs-client-kind",
	"--vcs-use-ignore-file",
	"--vcs-root",
	"--vcs-default-branch",
	"--files-max-size",
	"--files-ignore-unknown",
]);

/**
 * The options of Biome's `format` from 2.1.2 to 2.5.15 that choose files by their Git state: `--staged` and `--changed`
 * are switches, `--since` takes a value. The format of content on standard input does not apply them, so only the
 * check of which files Biome formats ({@link BiomeClient} `#formats`) takes them.
 */
const SELECTION_SWITCHES = new Set(["--staged", "--changed"]);
const SELECTION_OPTION = "--since";

/** Additional in-place options that do not name another file or change how Biome selects inputs. */
const IN_PLACE_OPTIONS: Readonly<Record<string, "switch" | "value">> = {
	"--colors": "value",
	"--diagnostic-level": "value",
	"--error-on-warnings": "switch",
	"--fix": "switch",
	"--log-kind": "value",
	"--log-level": "value",
	"--max-diagnostics": "value",
	"--no-errors-on-unmatched": "switch",
	"--reporter": "value",
	"--skip-parse-errors": "switch",
	"--verbose": "switch",
	"--write": "switch",
	"-h": "switch",
	"-hV": "switch",
};

/** What a format through standard input takes from the server's arguments ({@link formatArgs}). */
interface FormatArgs {
	/** The {@link FORMAT_OPTIONS} with their values, for every run of the format. */
	readonly format: string[];
	/** The selection options ({@link SELECTION_SWITCHES}, {@link SELECTION_OPTION}), for the check of the file only. */
	readonly selection: string[];
	/** The arguments need the native in-place command, even when they limit it to the target. */
	readonly inPlaceOnly: boolean;
}

/**
 * Parse the supported options and their values. An in-place format may use the additional switches above and a
 * final `--` before the caller's target. Refuse unknown arguments, extra paths, and missing option values. Biome
 * could otherwise consume the target as an option value or treat an extra path as another input.
 */
function formatArgs(args: readonly string[]): FormatArgs | undefined {
	const format: string[] = [];
	const selection: string[] = [];
	let inPlaceOnly = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const equals = arg.indexOf("=");
		const name = equals === -1 ? arg : arg.slice(0, equals);
		const inPlace = Object.hasOwn(IN_PLACE_OPTIONS, name) ? IN_PLACE_OPTIONS[name] : undefined;
		if ((inPlace === "switch" && equals === -1) || name === "--help" || (arg === "--" && index === args.length - 1)) {
			inPlaceOnly = true;
			continue;
		}
		if (SELECTION_SWITCHES.has(name)) {
			selection.push(arg);
			continue;
		}
		const selectsFiles = name === SELECTION_OPTION;
		if (!selectsFiles && inPlace !== "value" && !FORMAT_OPTIONS.has(name)) return undefined;
		if (inPlace === "value") inPlaceOnly = true;
		const kept = selectsFiles ? selection : format;
		if (equals !== -1) kept.push(arg);
		else if (index + 1 < args.length && !args[index + 1]!.startsWith("-")) kept.push(arg, args[++index]!);
		else return undefined;
	}
	return { format, selection, inPlaceOnly };
}

const BYTE_ORDER_MARK = "\uFEFF";

/**
 * Whether OMP takes `output` as the format of `input`: it must keep every character other than printable ASCII and
 * ASCII layout (space, tab, line breaks), in order, and be empty only for blank content. Biome breaks both for content
 * on standard input in some versions, exiting 0: 1.9.4 to 2.2.7 drop a zero-width joiner, a variation selector or a
 * combining mark; 1.9.4 to 2.5.0 print a control character or U+FEFF as U+FFFD; 2.4.0 prints nothing. A
 * format that turns other whitespace in code, such as a no-break space, into a space fails it too. Output that fails it
 * sends the format to the base's `format --write`.
 */
function isFormatOf(output: string, input: string): boolean {
	const kept = (text: string) => text.replace(/[\t\n\r\x20-\x7e]+/g, "");
	return kept(output) === kept(input) && (output.trim() !== "" || input.trim() === "");
}

/**
 * The first Biome version whose `format --stdin-file-path` formats content with the project's configuration as
 * `format --write` does. Checked from 2.0.0 to 2.5.15: before 2.1.2 the stdin format formats a file `.gitignore`
 * excludes under `vcs.useIgnoreFile` (2.0.0 to 2.1.1), skips a nested `root: false` configuration (2.0.0 to 2.0.6) or
 * skips a matching override (2.0.0). Biome 1 was not checked. An earlier Biome, or one whose `--version` names no
 * version, formats with the base's `format --write`. Even from 2.1.2 the stdin format does not choose files as
 * `format --write` does by size or Git state, which the check `#formats` of {@link BiomeClient} decides.
 */
const STDIN_FORMAT_SINCE = [2, 1, 2] as const;

/**
 * The version of a `biome --version` output that is Biome's alone, one line `Version: 2.5.15` with blank lines around
 * it, or undefined. A command that prints anything else there, such as a launcher's line of its own, can print it into
 * a format's output too, where it would pass for formatted content, so it formats with the base's `format --write`.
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

/**
 * The answer of `biome --version` for each executable file a format ran ({@link BiomeClient} `#executable`: its real
 * path, device, inode, size, and modification and change times), while its probe runs and after it exited 0: the
 * version as `X.Y.Z`, or null for output that is not Biome's version line alone. Formats that start while the probe
 * runs take its answer, so a file gets one probe. A probe that fails leaves no entry, so the next format asks again; a
 * file that changes gets a new key.
 */
const biomeVersions = new Map<string, Promise<string | null | undefined>>();

/**
 * The file at `target` as the keys of a format's inputs see it ({@link configurationKey}, the command's real file):
 * its device, inode, size, and modification and change times, or undefined when it cannot be read. A save, an atomic
 * save that renames a new file over it, a move, a removal and a change of mode each give another key, unless the
 * change keeps the device, inode and size and lands within the filesystem's timestamp granularity. The links on the
 * way to a configuration file, the file's own link among them, are keyed by {@link configurationKey}'s walk.
 */
async function fileKey(target: string): Promise<string | undefined> {
	const stat = await fs.stat(target, { bigint: true }).catch(() => undefined);
	return stat && JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

/** A gap of a format where a test changes the file ({@link biomeFormatGaps}). */
export type BiomeFormatGap = "begin" | "check" | "runs" | "commit";

/**
 * A test's hook at each gap of this thread's formats, unset otherwise: `begin`, once the format took its snapshot of
 * the file ({@link fileSnapshot}); `check`, after Biome's first check of the file; `runs`, after the format's last run
 * through standard input; `commit`, as the write-through's commit of Biome's result begins.
 */
export const biomeFormatGaps: { at?: (gap: BiomeFormatGap, file: string) => void | Promise<void> } = {};

/** Run the hook of {@link biomeFormatGaps} at `gap` of the format of `file`. */
export async function formatGap(gap: BiomeFormatGap, file: string): Promise<void> {
	await biomeFormatGaps.at?.(gap, file);
}

/** The file at a path as {@link fileSnapshot} found it. */
export interface FileSnapshot {
	/** Equal for two snapshots only when nothing changed the path, the file it names or the file's bytes in between. */
	readonly key: string;
	/** The file's text, as UTF-8; undefined when no file is there or it cannot be read. */
	readonly text: string | undefined;
	/** Device and inode of the bytes read, present only for a readable file that kept its identity during the read. */
	readonly identity?: string;
}

/**
 * The file at `file` as a format finds it: the path's own device, inode and change time, and for a link what it points
 * to; the device, inode, size, and modification and change times of the file the path names, before and after the read
 * of its bytes; and a hash of those bytes. A save, an atomic save (also one that renames a new file with the same text
 * over it), a move, a removal, a change of mode and a link at `file` pointed elsewhere each give another key, and so
 * does a save during the read, which leaves the two stats of that snapshot apart. No file there, and a file that
 * cannot be read, each give a key of their own.
 */
export async function fileSnapshot(file: string): Promise<FileSnapshot> {
	const own = await fs.lstat(file, { bigint: true }).catch(() => undefined);
	if (own === undefined) return { key: "null", text: undefined };
	const statIdentity = async () => {
		const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
		return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) : null;
	};
	const pointed = own.isSymbolicLink() ? await fs.readlink(file).catch(() => "") : null;
	const before = await statIdentity();
	const bytes = await fs.readFile(file).catch(() => undefined);
	const after = await statIdentity();
	const hash = bytes === undefined ? null : String(Bun.hash(bytes));
	const key = JSON.stringify([[own.dev, own.ino, own.ctimeNs].map(String), pointed, before, hash, after]);
	const identity =
		bytes !== undefined && before && after && before.every((value, index) => value === after[index])
			? `${before[0]}:${before[1]}`
			: undefined;
	return { key, text: bytes?.toString("utf8"), identity };
}

/**
 * The names of a Biome configuration file (`ConfigName` in `biome_fs`): `biome.json` and `biome.jsonc` from 2.1.2,
 * and `.biome.json` and `.biome.jsonc` too from 2.4.0.
 */
const CONFIG_NAMES = ["biome.json", "biome.jsonc", ".biome.json", ".biome.jsonc"];

/**
 * The other files Biome reads in a directory for a run: `.editorconfig`, the ignore files, and the manifests its scan
 * reads on the way to the target (`package.json`, `tsconfig.json`, `jsconfig.json`, `turbo.json` and
 * `pnpm-workspace.yaml`, `BiomePath::priority` in `biome_fs`).
 */
const DIRECTORY_INPUTS = [
	".editorconfig",
	".gitignore",
	".ignore",
	"package.json",
	"tsconfig.json",
	"jsconfig.json",
	"turbo.json",
	"pnpm-workspace.yaml",
];

/**
 * The files Bun reads as it starts in a directory, as the Linux subreaper that runs Biome there does (`ptree`): its
 * `bunfig.toml`, and the `.env` files whose variables it adds to the environment Biome gets, where that lacks them.
 * Which `.env.<mode>` files it reads follows `NODE_ENV`.
 */
const STARTUP_FILES = [
	"bunfig.toml",
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.production",
	".env.production.local",
	".env.test",
	".env.test.local",
];

/** Whether `value`, a decoded configuration, holds a property named `extends` or `plugins` at any depth. */
function namesOtherFiles(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(namesOtherFiles);
	return (
		isRecord(value) &&
		Object.entries(value).some(([name, item]) => name === "extends" || name === "plugins" || namesOtherFiles(item))
	);
}

/**
 * The key ({@link fileKey}, null where the file is absent) of each file a Biome run from 2.1.2 to 2.5.15 in `cwd`
 * with the format options `options` and the environment `env` can read as configuration for `target`, and the
 * identity of each directory and link the system visits to reach these files and `target`, links followed, in a fixed
 * order; undefined where one of these files can make Biome read a file outside them, and the format takes the base's
 * way. That is: a configuration file whose decoded content holds a property `extends` or `plugins` at any depth, sets
 * `vcs.root`, or that Bun cannot parse; `--vcs-root`
 * among the options; a `tsconfig.json` or `jsconfig.json` that extends a package or that Bun cannot parse; or a
 * startup file that holds the name of a variable `env` lacks and that names such a file (`BIOME_CONFIG_PATH`,
 * `XDG_CONFIG_HOME`, `HOME`). The files, from Biome's sources (the guide gives the lines):
 *
 * - in the client's directory, the target's directory, the real paths of these and each directory above them: each
 *   configuration name ({@link CONFIG_NAMES}), for the search of the root configuration up from the working
 *   directory, the project root above it, and the nested configurations on the way to the target; `.editorconfig`,
 *   found up from the working directory; `.gitignore` and `.ignore`, at the project root and nested; the manifests
 *   ({@link DIRECTORY_INPUTS}); and Git's `info/exclude` for a `.git` there, through a `.git` file's `gitdir:` and
 *   that directory's `commondir`;
 * - the file that `--config-path` or `BIOME_CONFIG_PATH` names, and each configuration name in it as a directory;
 * - each configuration name in the user's configuration directory (from 2.4.0): `$XDG_CONFIG_HOME/biome` or
 *   `~/.config/biome`, `~/Library/Application Support/biome` on macOS;
 * - the startup files ({@link STARTUP_FILES}) in the client's directory, and the files that the `tsconfig.json` and
 *   `jsconfig.json` of the directories above extend.
 */
export async function configurationKey(
	cwd: string,
	target: string,
	options: readonly string[],
	env: Record<string, string | undefined>,
): Promise<string | undefined> {
	if (options.some(option => option === "--vcs-root" || option.startsWith("--vcs-root="))) return undefined;
	const at = options.findIndex(option => option === "--config-path" || option.startsWith("--config-path="));
	const option = at === -1 ? undefined : options[at]!;
	const named =
		option === undefined ? env.BIOME_CONFIG_PATH : option.includes("=") ? option.slice(14) : options[at + 1];
	const given = named ? [path.resolve(cwd, named)] : [];
	const directories = new Set<string>();
	const real = await fs.realpath(target).catch(() => target);
	// A configuration the option or the variable names outside the client's directory makes its own directory the
	// project root, which Biome searches up from too.
	for (const start of [cwd, path.dirname(target), path.dirname(real), ...given, ...given.map(path.dirname)]) {
		for (const from of [start, await fs.realpath(start).catch(() => start)]) {
			for (let dir = path.resolve(from); !directories.has(dir); dir = path.dirname(dir)) directories.add(dir);
		}
	}
	let home = env.HOME;
	if (!home) {
		try {
			home = os.userInfo().homedir;
		} catch {}
	}
	const xdg = env.XDG_CONFIG_HOME;
	const user = !home
		? []
		: process.platform === "darwin"
			? [path.join(home, "Library", "Application Support", "biome")]
			: [path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".config"), "biome")];
	const configs = [
		...given,
		...[...directories, ...given, ...user].flatMap(dir => CONFIG_NAMES.map(name => path.join(dir, name))),
	];
	const read = (file: string) => fs.readFile(file, "utf8").catch(() => undefined);
	const git = await Promise.all(
		[...directories].map(async dir => {
			const dotGit = path.join(dir, ".git");
			const stat = await fs.stat(dotGit).catch(() => undefined);
			// A `.git` directory is not keyed itself: Git rewrites its index there. Its creation creates `info/exclude`.
			if (stat === undefined) return [dotGit];
			const linked = stat.isDirectory() ? undefined : /^gitdir:(.*)$/m.exec((await read(dotGit)) ?? "")?.[1]?.trim();
			if (!stat.isDirectory() && !linked) return [dotGit];
			const gitDir = linked ? path.resolve(dir, linked) : dotGit;
			const common = (await read(path.join(gitDir, "commondir")))?.split("\n")[0]?.trim();
			const exclude = path.join(common ? path.resolve(gitDir, common) : gitDir, "info", "exclude");
			return [...(linked ? [dotGit] : []), path.join(gitDir, "commondir"), exclude];
		}),
	);
	// The subreaper's Bun reads the `tsconfig.json` and `jsconfig.json` of each directory above its own and follows
	// their `extends`: a relative or absolute path is keyed, with `.json` added too; a package name, or a file that
	// cannot be parsed, sends the format to the base's way.
	const extended: string[] = [];
	const queue = [...directories].flatMap(dir => ["tsconfig.json", "jsconfig.json"].map(name => path.join(dir, name)));
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		const content = await read(file);
		if (content === undefined) continue;
		let parsed: unknown;
		try {
			parsed = Bun.JSONC.parse(content);
		} catch {
			return undefined;
		}
		const bases = isRecord(parsed) ? parsed.extends : undefined;
		for (const entry of Array.isArray(bases) ? bases : bases === undefined ? [] : [bases]) {
			if (typeof entry !== "string" || !(entry.startsWith(".") || path.isAbsolute(entry))) return undefined;
			const resolved = path.resolve(path.dirname(file), entry);
			for (const candidate of [resolved, `${resolved}.json`]) {
				if (extended.includes(candidate)) continue;
				extended.push(candidate);
				queue.push(candidate);
			}
		}
	}
	const mode = env.NODE_ENV;
	const startup = [...STARTUP_FILES, ...(mode ? [`.env.${mode}`, `.env.${mode}.local`] : [])].map(name =>
		path.join(cwd, name),
	);
	const files = [
		...configs,
		...[...directories].flatMap(dir => DIRECTORY_INPUTS.map(name => path.join(dir, name))),
		...git.flat(),
		...extended,
		...startup,
	];
	// Follow links before applying `..`. Key every recorded directory by change time as well as identity:
	// a directory moved away and restored can keep its inode, including when a link leads back to it.
	type WalkEntry = { key: string[]; directory: boolean; link?: string };
	const visited = new Map<string, Promise<WalkEntry | null>>();
	const walk = async (file: string) => {
		let at = path.parse(file).root;
		let pending = file.slice(at.length).split(path.sep).filter(Boolean);
		for (let links = 0; pending.length > 0;) {
			const component = pending.shift()!;
			if (component === ".") continue;
			if (component === "..") {
				at = path.dirname(at);
				continue;
			}
			const next = path.join(at, component);
			let own = visited.get(next);
			if (!own) {
				own = fs.lstat(next, { bigint: true }).then(
					async stat => {
						const directory = stat.isDirectory();
						const link = stat.isSymbolicLink() ? await fs.readlink(next) : undefined;
						const key = [String(stat.dev), String(stat.ino)];
						if (directory || link !== undefined) key.push(String(stat.ctimeNs));
						if (link !== undefined) key.push(link);
						return { key, directory, link };
					},
					() => null,
				);
				visited.set(next, own);
			}
			const found = await own;
			// Nothing past a path that is absent: its creation gives another key.
			if (found === null) return;
			if (found.link === undefined) {
				if (!found.directory) return;
				at = next;
				continue;
			}
			// The system gives up past 40 links, and so does Biome's read.
			if (++links > 40) return;
			const root = path.parse(found.link).root;
			if (root) at = root;
			pending = [...found.link.slice(root.length).split(path.sep).filter(Boolean), ...pending];
		}
	};
	await Promise.all([target, ...files].map(walk));
	const entries = await Promise.all(
		[...visited.keys()].sort().map(async file => [file, (await visited.get(file))?.key ?? null]),
	);
	const keys = await Promise.all(files.map(async file => [file, (await fileKey(file)) ?? null]));
	const key = JSON.stringify([...entries, ...keys]);
	for (const content of await Promise.all(configs.map(read))) {
		if (content === undefined) continue;
		let parsed: unknown;
		try {
			parsed = Bun.JSONC.parse(content);
		} catch {
			return undefined;
		}
		// Decoded, so a name written with escapes (`"\u0065xtends"`) counts as Biome reads it, and at any depth.
		if (namesOtherFiles(parsed)) return undefined;
		if (isRecord(parsed) && isRecord(parsed.vcs) && parsed.vcs.root !== undefined) return undefined;
	}
	const unset = ["BIOME_CONFIG_PATH", "XDG_CONFIG_HOME", "HOME"].filter(name => env[name] === undefined);
	for (const content of await Promise.all(startup.map(read))) {
		if (content !== undefined && unset.some(name => content.includes(name))) return undefined;
	}
	return key;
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
	/** {@link formatArgs} of the server's arguments; undefined when the format through standard input cannot take them. */
	readonly #formatArgs: FormatArgs | undefined;
	/** The raw arguments only when they leave the caller's file as the sole formatting input. */
	readonly #inPlaceArgs: readonly string[] | undefined;
	readonly #identity: string;
	readonly #limits: LinterCliLimits;
	/** The environment of this client's formats, as a worker's format on main has it; else each run takes OMP's. */
	readonly #env: Record<string, string | undefined> | undefined;

	/**
	 * `runs` owns the client's native runs; a client the main thread starts for a worker's request shares one. `env`,
	 * when given, is the environment of every run of the client's formats, as for a worker's format on main; a lint
	 * always runs in OMP's environment at its spawn.
	 */
	constructor(
		config: Pick<ServerConfig, "command" | "resolvedCommand" | "args"> & Partial<ServerConfig>,
		private readonly cwd: string,
		limits: LinterCliLimits = {},
		runs: BiomeRunOwner = new BiomeRunOwner(),
		env?: Record<string, string | undefined>,
	) {
		this.#command = config.resolvedCommand ?? config.command;
		this.#args = (config.args ?? []).filter(arg => arg !== "lsp-proxy");
		const args = formatArgs(this.#args);
		this.#formatArgs = args?.inPlaceOnly ? undefined : args;
		this.#inPlaceArgs = args && args.selection.length === 0 ? this.#args : undefined;
		this.#identity = JSON.stringify([cwd, this.#command, this.#args]);
		this.#limits = limits;
		this.#runs = runs;
		this.#env = env;
	}

	async format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		return (await this.formatOutcome(filePath, content, signal)).content;
	}

	/**
	 * {@link format}, and whether Biome wrote the file itself, as the base's `format --write` did ({@link #format}).
	 * `start`, for a format a worker sent here, is the snapshot of the file ({@link fileSnapshot}) the worker took as
	 * the format began, where the base wrote the content on the worker's thread.
	 */
	async formatOutcome(
		filePath: string,
		content: string,
		signal?: AbortSignal,
		start?: string,
	): Promise<LinterFormatOutcome> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		if (route) {
			combined.throwIfAborted();
			// The route carries the lifetime signal, so disposal cancels the request there. A success that arrives after
			// the caller stopped waiting is not taken: the caller may have written the file since.
			const current = route;
			const client = this.#routeClient(this.#env ?? { ...Bun.env });
			const target = path.isAbsolute(filePath) ? filePath : `${this.cwd}${path.sep}${filePath}`;
			const formatting = this.#routed(async () => {
				// The snapshot is taken here, as the format begins, and not where main starts it: a save in between came
				// after the base's write.
				const { key } = await fileSnapshot(target);
				await formatGap("begin", target);
				return current.format(client, filePath, content, combined, key);
			});
			return this.#join(
				formatting.then(outcome => {
					combined.throwIfAborted();
					return outcome;
				}),
			);
		}
		return this.#join(this.#format(filePath, content, combined, start));
	}

	#join<T>(pending: Promise<T>): Promise<T> {
		this.#pending.add(pending);
		const forget = () => this.#pending.delete(pending);
		void pending.then(forget, forget);
		return pending;
	}

	/**
	 * Biome formats `content` through standard input when that can stand for the base's `format --write <file>`
	 * ({@link #throughStdin}): the file then stays as its caller wrote it, and the caller writes the result. Otherwise
	 * Biome can format the file in place ({@link #formatWrite}) when the arguments leave it as the sole input.
	 * The path is resolved from the client's directory without normalization, so `link/..` names the parent of
	 * the link's target. The format through standard input runs only when every
	 * server argument is one it takes ({@link formatArgs}), `content` does not start with a byte-order mark, the path is
	 * absolute and normalized and holds no backslash, and the file holds `content`, as the base's format wrote it there
	 * first, with the same snapshot ({@link fileSnapshot}) from the format's begin to after the last run. The snapshot
	 * also decides each write of `content` on the base's way: the base wrote `content` as its format began, so the file
	 * gets it only while the snapshot is unchanged, and a file saved, moved or removed since is what the base's
	 * `format --write` found, which formats it in place. The result through standard input carries the snapshot, and the
	 * write-through writes it only over the file in that state. The base's result is the
	 * file read back with `Bun.file().text()`, which drops a leading byte-order mark: content with a mark takes the
	 * base's way. Biome 2.4.0 to 2.5.0 print a file name in the check's report as it is, so a backslash there can read
	 * as another name (`a\b.ts` as "a", a backspace and ".ts"): a path with one, every Windows path among them, takes
	 * the base's way. A file saved, moved or removed while the format through standard input ran keeps that save, and
	 * the result is `content`; a file that still holds `content` then is formatted in place without a second write of
	 * it. A format its caller's abort ends, or whose tree's exit is unconfirmed, rejects, as the base's did. The guide
	 * (`docs/lsp-config.md`) gives the cases.
	 */
	async #format(filePath: string, content: string, signal: AbortSignal, start?: string): Promise<LinterFormatOutcome> {
		signal.throwIfAborted();
		const target = path.isAbsolute(filePath) ? filePath : `${this.cwd}${path.sep}${filePath}`;
		// Taken where the base wrote `content` as its format began: by the worker, for a format it sent here.
		const key = start ?? (await fileSnapshot(target)).key;
		if (start === undefined) await formatGap("begin", target);
		const args = this.#formatArgs;
		if (
			args === undefined ||
			content.startsWith(BYTE_ORDER_MARK) ||
			target.includes("\\") ||
			path.resolve(target) !== target
		) {
			return this.#formatWrite(target, content, signal, key);
		}
		if ((await fs.readFile(target, "utf8").catch(() => undefined)) !== content) {
			// The base wrote `content` over the file as its format began ({@link #formatWrite} writes it while the
			// snapshot is unchanged), and formatted a save made after that write in place.
			return this.#formatWrite(target, content, signal, key);
		}
		try {
			const formatted = await this.#throughStdin(target, content, args, signal);
			if (formatted !== undefined && (await fileSnapshot(target)).key === key) {
				return { content: formatted, written: false, snapshot: key };
			}
		} catch (error) {
			if (signal.aborted || error instanceof BiomeCleanupError) throw error;
		}
		// The base's format writes `content` before Biome runs; a file that no longer holds it was saved since.
		if ((await fs.readFile(target, "utf8").catch(() => undefined)) !== content) return { content, written: false };
		return this.#formatWrite(target, content, signal, undefined);
	}

	/**
	 * Biome's format of `content`, which the file at `target` holds, through standard input, as the base's
	 * `format --write <file>` would have formatted the file; undefined when the format through standard input cannot
	 * stand for that, and the base's format runs instead. It stands for it only when the command's file is found
	 * ({@link #executable}) and its `biome --version` names Biome {@link STDIN_FORMAT_SINCE} or later
	 * ({@link #stdinFormats}), Biome's check of the file gives its report ({@link #formats}), and the command's file and
	 * every file Biome can read as configuration ({@link configurationKey}) are the same after the last run as before
	 * the first: a configuration file saved, created or removed in between, or one that names files outside these, sends
	 * the format to the base's way. So does another file a check names ({@link #formats}) whose snapshot
	 * ({@link fileSnapshot}) changed between the check that first named it and the last run. A file the check names no
	 * change for stays as written: the result is `content`. For a file it names a change for, Biome's format of
	 * `content` must exit 0 within its bounds with its output read whole, that output must keep `content`'s text
	 * ({@link isFormatOf}), and a second check after the format must name the change again, as Git's selection
	 * (`--staged`, `--changed`, `--since`) can change between the checks. Every run has the client's environment
	 * ({@link BiomeClient} `env`), else one copy of OMP's taken as this begins, `BIOME_CONFIG_PATH` included, as
	 * `format --write` had OMP's at its one spawn: a change to OMP's environment during the format reaches none of its
	 * runs.
	 */
	async #throughStdin(
		target: string,
		content: string,
		args: FormatArgs,
		signal: AbortSignal,
	): Promise<string | undefined> {
		// One environment for every run, so a change to OMP's during the format reaches none of them.
		const env = this.#env ?? { ...Bun.env };
		const executable = await this.#executable(env);
		// Taken before the first run, as the file key and the command's key are.
		const configuration = await configurationKey(this.cwd, target, args.format, env);
		if (executable === undefined || configuration === undefined) return undefined;
		if (!(await this.#stdinFormats(executable, env, signal))) return undefined;
		// The snapshot of each other file a check names, as the first check to name it found it.
		const others = new Map<string, string>();
		const changes = await this.#formats(target, args, env, signal, others);
		if (changes === undefined) return undefined;
		await formatGap("check", target);
		let formatted = content;
		if (changes) {
			const output = await this.#stdinFormat(target, content, args, env, signal);
			if (output === undefined || !isFormatOf(output, content)) return undefined;
			if ((await this.#formats(target, args, env, signal, others)) !== true) return undefined;
			formatted = output;
		}
		await formatGap("runs", target);
		// Another file the check named that changed since, a link to the file among them, is what the base's
		// `format --write` could have written through.
		for (const [name, key] of others) {
			if ((await fileSnapshot(name)).key !== key) return undefined;
		}
		if ((await this.#executable(env)) !== executable) return undefined;
		return (await configurationKey(this.cwd, target, args.format, env)) === configuration ? formatted : undefined;
	}

	/**
	 * Run `format --write` only with arguments that preserve the requested file as its sole input. Reject before
	 * writing content or spawning Biome when Git selection or other arguments could widen the command. Write the
	 * supplied bytes only while the caller's snapshot is current. A file saved since then can still be formatted
	 * in place. Check that the target is still a regular file before starting Biome.
	 */
	async #formatWrite(
		target: string,
		content: string,
		signal: AbortSignal,
		key: string | undefined,
	): Promise<LinterFormatOutcome> {
		signal.throwIfAborted();
		const args = this.#inPlaceArgs;
		if (args === undefined) {
			throw new Error(
				"Biome skipped in-place formatting because its arguments do not limit it to the requested file",
			);
		}
		const snapshot = await fileSnapshot(target);
		signal.throwIfAborted();
		if (snapshot.key === key) await Bun.write(target, content);
		const file = await fs.stat(target).catch(() => undefined);
		signal.throwIfAborted();
		if (!file?.isFile()) return { content, written: false };
		// Biome can inherit a log file from OMP or the Bun subreaper's .env files.
		const env = { ...(this.#env ?? Bun.env), BIOME_LOG_FILE: os.devNull };
		try {
			const result = await runBiome(
				["format", "--write", ...args, target],
				this.cwd,
				this.#command,
				signal,
				this.#limits,
				this.#runs,
				undefined,
				env,
			);
			return { content: result.ok && !result.exceeded ? await Bun.file(target).text() : content, written: true };
		} catch (error) {
			if (signal.aborted || error instanceof BiomeCleanupError) throw error;
			return { content, written: true };
		}
	}

	/**
	 * Whether the base's `format --write <file>` would have changed the file at `target`, as Biome's check of the file
	 * reports it: `biome format` of the file without `--write`, with the options and the selection options of
	 * {@link formatArgs}, writes nothing and reports in JSON, as a `format` error, each file it processed whose content
	 * its format would change. True when the report names the file so, false when it does not. With `--staged`,
	 * `--changed` or `--since`, Biome processes the files Git selects in place of the file named, as `format --write`
	 * did, so the file counts only when Git selects it. Undefined, and the base's format runs, unless the check exits 0
	 * or 1 within its bounds, its output is read whole and is Biome's JSON report, and every diagnostic in the report is
	 * a format's: a file Biome cannot parse or read, an option or a configuration it cannot read, and a report that is
	 * not JSON (2.4.0 to 2.5.0 print a file name with a quote, a tab or a line break in it as it is) send the format
	 * there. So does a report that names the file by another name, a link, its real path or a hard link, as Git selects
	 * a link's staged target: Biome formats that name with the configuration for that name, which can differ from the
	 * one for `target`; and one that names a file it cannot find, such as a link moved or removed after the check, which
	 * the base's `format --write` could have formatted the file through. `others` gets the snapshot
	 * ({@link fileSnapshot}) of each other file the report names, unless it has one, for the check after the last run.
	 * Checked from 2.1.2 to 2.5.15 against `format --write`: `files.maxSize` and `--files-max-size` (whose note on the
	 * file is not an error), `files.includes`, `formatter.includes`, a disabled formatter, an override, a nested
	 * configuration, `.gitignore` under `vcs.useIgnoreFile`, `--staged`, `--changed` and `--since` select the same
	 * files, and a file whose content needs no change gets no such error.
	 */
	async #formats(
		target: string,
		args: FormatArgs,
		env: Record<string, string | undefined>,
		signal: AbortSignal,
		others: Map<string, string>,
	): Promise<boolean | undefined> {
		const result = await runBiome(
			["format", BIOME_NO_LOGS, "--reporter=json", ...args.format, ...args.selection, target],
			this.cwd,
			this.#command,
			signal,
			this.#limits,
			this.#runs,
			undefined,
			env,
		);
		if (result.exceeded || result.outputError !== undefined) return undefined;
		if (result.exitCode !== 0 && result.exitCode !== 1) return undefined;
		let report: unknown;
		try {
			report = JSON.parse(result.stdout);
		} catch {
			return undefined;
		}
		if (!isRecord(report) || !Array.isArray(report.diagnostics)) return undefined;
		const diagnostics: unknown[] = report.diagnostics;
		if (!diagnostics.every(entry => isRecord(entry) && entry.category === "format")) return undefined;
		// Biome names a file relative to its working directory, as `{ file }` up to 2.3.15 and as a string from 2.4.0.
		const resolvedCwd = await fs.realpath(this.cwd).catch(() => path.resolve(this.cwd));
		const own = await fs.stat(target, { bigint: true }).catch(() => undefined);
		const identity = own && `${own.dev}:${own.ino}`;
		let named = false;
		for (const entry of diagnostics) {
			if (!isRecord(entry) || entry.severity !== "error") continue;
			const location = isRecord(entry.location) ? entry.location.path : undefined;
			const file = isRecord(location) ? location.file : location;
			if (typeof file !== "string" || file === "") continue;
			if (path.resolve(this.cwd, file) === target) {
				named = true;
				continue;
			}
			const name = path.resolve(resolvedCwd, file);
			const other = await fileSnapshot(name);
			if (identity === undefined || other.identity === undefined || other.identity === identity) return undefined;
			const first = others.get(name);
			if (first !== undefined && first !== other.key) return undefined;
			others.set(name, other.key);
		}
		return named;
	}

	/**
	 * One `biome format` of `input` as `target` through standard input, with the options of `args`: its output on exit 0
	 * when the run ended within its bounds and its output was read whole, or undefined.
	 */
	async #stdinFormat(
		target: string,
		input: string,
		args: FormatArgs,
		env: Record<string, string | undefined>,
		signal: AbortSignal,
	): Promise<string | undefined> {
		const result = await runBiome(
			["format", BIOME_NO_LOGS, `--stdin-file-path=${target}`, ...args.format],
			this.cwd,
			this.#command,
			signal,
			this.#limits,
			this.#runs,
			input,
			env,
		);
		return result.ok && !result.exceeded && result.outputError === undefined ? result.stdout : undefined;
	}

	/**
	 * The file this client's command runs, as {@link biomeVersions} keys it: its real path and its key ({@link fileKey}:
	 * device, inode, size, and modification and change times), so a file replaced, rewritten or reached through a
	 * retargeted link gets another key; undefined when no such file is found, and the format is then the base's. A
	 * command without a directory is looked up in the format's `PATH`; one with a directory is joined to the client's
	 * directory unless absolute, without normalizing, so `link/..` names what the launch runs.
	 */
	async #executable(env: Record<string, string | undefined>): Promise<string | undefined> {
		const command = this.#command;
		const file = /[\\/]/.test(command)
			? path.isAbsolute(command)
				? command
				: `${this.cwd}${path.sep}${command}`
			: Bun.which(command, { PATH: env.PATH ?? "", cwd: this.cwd });
		if (!file) return undefined;
		const real = await fs.realpath(file).catch(() => undefined);
		const key = real === undefined ? undefined : await fileKey(real);
		return key && JSON.stringify([real, key]);
	}

	/**
	 * What this client's `biome --version` names with Biome's version line alone ({@link biomeVersion}), as `X.Y.Z`;
	 * null when it exits 0 with other output; undefined when it fails, a bound ends it or its output cannot be read.
	 * Owned and bounded as every run of this client, in the format's environment.
	 */
	async #version(env: Record<string, string | undefined>, signal: AbortSignal): Promise<string | null | undefined> {
		const result = await runBiome(
			["--version"],
			this.cwd,
			this.#command,
			signal,
			this.#limits,
			this.#runs,
			undefined,
			env,
		);
		if (!result.ok || result.exceeded || result.outputError !== undefined) return undefined;
		return biomeVersion(result.stdout)?.join(".") ?? null;
	}

	/**
	 * Whether the Biome that the command's file `executable` ({@link #executable}) runs is {@link STDIN_FORMAT_SINCE} or
	 * later, as `biome --version` names it ({@link #version}). The first format that runs the file asks, and formats
	 * that start while it asks take its answer ({@link biomeVersions}), until their own caller's abort; a probe that
	 * fails gives them false, and leaves no answer for later formats. A launcher that runs another Biome while its own
	 * file stays the same (npm's launcher with another `BIOME_BINARY`) keeps the answer its file got.
	 */
	async #stdinFormats(
		executable: string,
		env: Record<string, string | undefined>,
		signal: AbortSignal,
	): Promise<boolean> {
		let answer = biomeVersions.get(executable);
		if (answer === undefined) {
			const probe = this.#version(env, signal);
			const shared = probe.catch(() => undefined);
			biomeVersions.set(executable, shared);
			void shared.then(named => {
				if (named === undefined && biomeVersions.get(executable) === shared) biomeVersions.delete(executable);
			});
			// The format that asks waits on its own probe, so the probe's abort or unconfirmed exit ends that format.
			answer = probe;
		} else {
			// Another format's probe: this format's abort ends its wait, while that probe goes on for its own format.
			answer = untilAborted(signal, answer);
		}
		const named = await answer;
		return !!named && versionAtLeast(named.split(".").map(Number), STDIN_FORMAT_SINCE);
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[]> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		combined.throwIfAborted();
		if (route) {
			// The route carries the lifetime signal, so disposal cancels the request there.
			const current = route;
			const linting = this.#routed(() => current.lint(this.#routeClient(), filePath, combined, budgetMs));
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
					["lint", "--reporter=json", "--no-errors-on-unmatched", "--verbose", ...this.#args, target],
					this.cwd,
					this.#command,
					scanSignal,
					bounds,
					// The scheduler gives the run, at its spawn, to the client of the earliest request still waiting, and
					// names it to a request that stops waiting while it goes on. The run takes OMP's environment then.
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

	/** The route's view of this client: a format carries the environment its runs take, a lint none. */
	#routeClient(env?: Record<string, string | undefined>): BiomeRouteClient {
		return { command: this.#command, args: this.#args, cwd: this.cwd, limits: this.#limits, env };
	}

	/**
	 * A run the route started on another thread. One whose exit is unconfirmed when its caller stops waiting is listed
	 * here until that thread confirms the exit, so the lease of the adapter that asked holds until then. A request the
	 * route's link closing ends before the other thread answered fails with {@link BiomeRouteClosedError}, and later
	 * requests fail at once: the link does not reopen.
	 */
	async #routed<T extends object>(send: () => Promise<T | BiomeRouteCleanup>): Promise<T> {
		if (routeClosed !== undefined) throw new Error(routeClosed);
		let outcome: T | BiomeRouteCleanup;
		try {
			outcome = await send();
		} catch (error) {
			if (!(error instanceof RpcClosedError)) throw error;
			routeClosed ??= error.message;
			throw new BiomeRouteClosedError(error.message, { cause: error });
		}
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
