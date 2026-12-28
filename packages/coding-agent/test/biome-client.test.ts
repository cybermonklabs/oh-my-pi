import { afterEach, beforeEach, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { logger, ptree, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../src/lsp/clients";
import { BiomeClient, type BiomeFormatGap, biomeFormatGaps, runLinterCli } from "../src/lsp/clients/biome-client";
import type { LinterCliLimits } from "../src/lsp/clients/biome-process";
import * as biomeProcess from "../src/lsp/clients/biome-process";
import { SwiftLintClient } from "../src/lsp/clients/swiftlint-client";
import * as lspConfig from "../src/lsp/config";
import { getDiagnosticsForFile } from "../src/lsp/diagnostics";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import { createLspWritethrough } from "../src/lsp/writethrough";
import type { FileDiagnosticsResult } from "../src/tools/details/lsp";
import { writeFakeExecutable } from "./helpers/fake-executable";
import {
	answersBiomeCheck,
	answersBiomeProbes,
	answersFormatWrite,
	formatErrorReport,
	UNCHANGED_REPORT,
	UNPROCESSED_REPORT,
	WRITE_MARK,
} from "./helpers/fake-biome";
import { withEnv } from "./helpers/Ucodingagen4";

const repoRoot = path.resolve(import.meta.dir, "../../..");

function resolveRepoBiome(): string | null {
	const platformPackages: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, string[]>>>> = {
		darwin: { arm64: ["cli-darwin-arm64"], x64: ["cli-darwin-x64"] },
		linux: { arm64: ["cli-linux-arm64", "cli-linux-arm64-musl"], x64: ["cli-linux-x64", "cli-linux-x64-musl"] },
		win32: { arm64: ["cli-win32-arm64"], x64: ["cli-win32-x64"] },
	};
	const executable = process.platform === "win32" ? "biome.exe" : "biome";
	for (const packageName of platformPackages[process.platform]?.[process.arch] ?? []) {
		try {
			return Bun.resolveSync(`@biomejs/${packageName}/${executable}`, repoRoot);
		} catch {}
	}
	return Bun.which("biome");
}

const repoBiome = resolveRepoBiome();
let tmp: TempDir;
let dir: string;
/** Pid files of stand-in processes; whatever a test leaves running is killed after it. */
let pidFiles: string[];

beforeEach(() => {
	tmp = TempDir.createSync("@omp-biome-client-test-");
	dir = fs.realpathSync(tmp.path());
	pidFiles = [];
});
afterEach(() => {
	mock.restore();
	for (const file of pidFiles) {
		const pid = readPid(file);
		if (pid !== undefined && isRunning(pid)) process.kill(pid, "SIGKILL");
	}
	tmp.remove();
});

/**
 * A format test that expects the format through standard input, which a Windows path never takes (its backslash sends
 * every format there to the base's `format --write`).
 */
const stdinTest = process.platform === "win32" ? test.skip : test;

// Every test here runs real processes, and some run Biome itself: on a loaded machine they pass the 5 s default.
setDefaultTimeout(30_000);

const client = (command: string, limits?: LinterCliLimits) =>
	new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, dir, limits);

/** `format` of `content` as `target` after writing it there, as the write-through writes content before its format. */
async function formatWritten(formatting: BiomeClient, target: string, content: string): Promise<string> {
	await Bun.write(target, content);
	return formatting.format(target, content);
}

/**
 * Child source: append to `runs` the run this is, one line: `--version`, `check` (the check of the file), `format`
 * (a format of standard input) or `write` (the base's `format --write`). Create the recorder during setup so that
 * recording a run does not change the configuration directory's change time.
 */
const recordsRun = (runs: string) => {
	fs.appendFileSync(runs, "");
	return `require("node:fs").appendFileSync(${JSON.stringify(runs)}, (process.argv.includes("--write") ? "write" : process.argv.includes("--reporter=json") ? "check" : process.argv[2]) + "\\n");\n`;
};

const MiB = 1024 * 1024;

function readPid(file: string): number | undefined {
	try {
		const pid = Number.parseInt(fs.readFileSync(file, "utf8"), 10);
		return pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `pid` is a live process: it exists and, on Linux, is not a zombie waiting for its reaper. */
function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform !== "linux") return true;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch {
		return false;
	}
}

// These helpers watch real stand-in processes that the code under test spawns and kills. Their lifetimes run on the
// OS clock, so fake timers cannot drive them; each wait polls for its condition and only bounds how long it waits.
async function waitUntil(condition: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
	return true;
}

async function waitForPid(file: string, ms = 15_000): Promise<number> {
	await waitUntil(() => readPid(file) !== undefined, ms);
	const pid = readPid(file);
	if (pid === undefined) throw new Error(`no pid in ${file} after ${ms}ms`);
	return pid;
}

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown } | { status: "pending" };

/** How `promise` stands `ms` after this call: settled, or still pending. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Outcome<T>> {
	return Promise.race([
		promise.then(
			(value): Outcome<T> => ({ status: "fulfilled", value }),
			(reason): Outcome<T> => ({ status: "rejected", reason }),
		),
		Bun.sleep(ms).then((): Outcome<T> => ({ status: "pending" })),
	]);
}

/** Child source: print one complete Biome report naming the linted file (the last argument). */
const PRINT_REPORT = `process.stdout.write(JSON.stringify({ diagnostics: [{
	category: "lint/suspicious/noDoubleEquals",
	severity: "error",
	message: "stand-in diagnostic",
	location: { path: process.argv[process.argv.length - 1], start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
}] }));
`;
/** Child source: never exit. */
const HANG = "setInterval(() => {}, 60_000);\n";
/** Child source: survive SIGTERM, as a process that traps it or is stuck in the kernel does. */
const IGNORE_TERM = `process.on("SIGTERM", () => {});\n`;
/** Child source: grow resident memory by 8 MiB every 20 ms up to 768 MiB, then idle. */
const ALLOCATE = `const held = [];
const grow = setInterval(() => {
	if (held.length >= 96) return clearInterval(grow);
	held.push(Buffer.alloc(8 * 1024 * 1024, 1));
}, 20);
setInterval(() => {}, 60_000);
`;

/**
 * A stand-in for npm's `biome` wrapper (`@biomejs/biome/bin/biome`): it starts `childSource` as a child with
 * inherited stdio and waits for it, as the wrapper's `spawnSync` runs the native binary. With `orphan`, the wrapper
 * exits once the child has started instead, and the kernel moves the child out of its tree. Each process writes its
 * pid to `<name>.wrapper.pid` / `<name>.child.pid`.
 */
function writeWrappedBiome(name: string, childSource: string, { orphan = false } = {}) {
	const childScript = path.join(dir, `${name}.child.js`);
	const childPidFile = path.join(dir, `${name}.child.pid`);
	const wrapperPidFile = path.join(dir, `${name}.wrapper.pid`);
	pidFiles.push(childPidFile, wrapperPidFile);
	fs.writeFileSync(
		childScript,
		`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${childSource}`,
	);
	const argv = `[${JSON.stringify(childScript)}, ...process.argv.slice(2)]`;
	const start = orphan
		? `require("node:child_process").spawn(process.execPath, ${argv}, { stdio: "inherit" }).unref();\n`
		: `const result = require("node:child_process").spawnSync(process.execPath, ${argv}, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`;
	const command = writeFakeExecutable(
		dir,
		name,
		`${answersBiomeProbes()}require("node:fs").writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));\n${start}`,
	);
	return { command, childPidFile, wrapperPidFile };
}

async function writeTarget(name = "example.ts"): Promise<string> {
	const target = path.join(dir, name);
	await Bun.write(target, "export const value = 1;\n");
	return target;
}

/** A stand-in CLI that writes its pid to `<name>.pid` and then runs `source`. */
function writeRecordedFake(name: string, source: string): { command: string; pidFile: string } {
	const pidFile = path.join(dir, `${name}.pid`);
	pidFiles.push(pidFile);
	const command = writeFakeExecutable(
		dir,
		name,
		`${answersBiomeProbes()}require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${source}`,
	);
	return { command, pidFile };
}

/**
 * Child source: write `output` where Biome writes a format's result: to standard output when Biome reads the content
 * from standard input (`--stdin-file-path`), and over the file it names last otherwise (`--write`).
 */
const emitFormatted = (output: string) => `{
	const args = process.argv.slice(2);
	if (args.some(arg => arg.startsWith("--stdin-file-path="))) process.stdout.write(${JSON.stringify(output)});
	else require("node:fs").writeFileSync(args.at(-1), ${JSON.stringify(output)});
}
`;

/** Child source: write `file` (to tell the test this point was reached). */
const touch = (file: string) => `require("node:fs").writeFileSync(${JSON.stringify(file)}, "");\n`;

/** Child source: write the content a format of standard input reads to `reached` (to tell the test that run started). */
const recordsContent = (reached: string) =>
	`if (process.argv.some(arg => arg.startsWith("--stdin-file-path="))) require("node:fs").writeFileSync(${JSON.stringify(reached)}, require("node:fs").readFileSync(0, "utf8"));\n`;

/**
 * Child source: a Biome `command` that logs as Biome 2.5.15 does. Its internal logs go to standard output, where the
 * formatted content and the lint report go too, unless the log level (`--log-level`, else `BIOME_LOG_LEVEL`) is `none`;
 * a second `--log-level` is refused. It formats standard input, or reports one finding for the linted file.
 */
const LOGGING_BIOME = (
	command: "format" | "lint",
) => `${answersBiomeProbes("2.5.15", { write: true })}import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== ${JSON.stringify(command)}) process.exit(7);
const levels = args.filter(arg => arg === "--log-level" || arg.startsWith("--log-level="));
if (levels.length > 1) process.exit(1);
const level = levels[0] === "--log-level" ? args[args.indexOf("--log-level") + 1] : levels[0]?.slice("--log-level=".length);
if ((level ?? process.env.BIOME_LOG_LEVEL ?? "none") !== "none") {
	process.stdout.write('{"level":"INFO","message":"Configuration file loaded"}\\n');
}
if (args[0] === "format") process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
else ${PRINT_REPORT}`;

/**
 * Child source: a Biome `command` whose parser treats help options as Biome 2.5.15 does: `--help`, `--help=<value>`, or
 * a short-option group holding `h` (`-h`, `-hV`) anywhere in the arguments prints the usage text to standard output and
 * exits 0. Otherwise it formats standard input, or reports one finding for the linted file.
 */
const HELP_BIOME = (command: "format" | "lint") => `${answersBiomeProbes()}import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== ${JSON.stringify(command)}) process.exit(7);
const help = (arg) => arg === "--help" || arg.startsWith("--help=") || (/^-[^-]/.test(arg) && arg.includes("h"));
if (args.some(help)) {
	process.stdout.write("Formats the specified files.\\n\\nUsage: format [--write] [PATH]...\\n");
	process.exit(0);
}
if (args[0] === "format") process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
else ${PRINT_REPORT}`;

describe("BiomeClient format", () => {
	stdinTest(
		"formats content the file holds through standard input and leaves the file to its caller, and formats content the file does not hold as the base did, writing it to the file and running `format --write`",
		async () => {
			const target = path.join(dir, "example.ts");
			const unformatted = "export const value:number=1\n";
			const formatted = "export const value: number = 1;\n";
			const runs = path.join(dir, "runs");
			const command = writeFakeExecutable(
				dir,
				"biome",
				`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}import * as fs from "node:fs";
const args = process.argv.slice(2);
if (JSON.stringify(args) !== ${JSON.stringify(JSON.stringify(["format", "--log-level=none", `--stdin-file-path=${target}`]))}) process.exit(7);
if (fs.readFileSync(0, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
process.stdout.write(${JSON.stringify(formatted)});
`,
			);
			const formatting = client(command);
			const held = await formatWritten(formatting, target, unformatted);
			const heldFile = await Bun.file(target).text();
			await Bun.write(target, "export const stale = true;\n");
			const stale = await formatting.format(target, unformatted);
			expect({
				held,
				heldFile,
				stale,
				staleFile: await Bun.file(target).text(),
				runs: (await Bun.file(runs).text()).trim().split("\n"),
			}).toEqual({
				held: formatted,
				heldFile: unformatted,
				stale: unformatted + WRITE_MARK,
				staleFile: unformatted + WRITE_MARK,
				runs: ["--version", "check", "format", "check", "write"],
			});
		},
	);

	stdinTest(
		"formats through standard input only when `biome --version` prints Biome's own version line alone, naming 2.1.2 or later, and otherwise as the base did, with `format --write`, since before 2.1.2 its format of standard input can miss the project's configuration and a launcher's own output could reach the file",
		async () => {
			const content = "export const v:number=1\n";
			const results: Record<string, string> = {};
			// What each stand-in prints for `--version`, and before everything it prints (`banner`): Biome prints
			// `Version: <version>` and a blank line, and a launcher can print its own lines too.
			for (const [name, printed, banner] of [
				["biome-1-9-4", "Version: 1.9.4\n", ""],
				["biome-2-0-0", "Version: 2.0.0\n", ""],
				["biome-2-1-1", "Version: 2.1.1\n", ""],
				["biome-2-1-2", "Version: 2.1.2\n", ""],
				["biome-2-5-15-blank-line", "Version: 2.5.15\n\n", ""],
				["biome-no-version", "", ""],
				["biome-runtime-line-then-2-0-0", "Node Version: 22.0.0\nVersion: 2.0.0\n", ""],
				["biome-runtime-line-then-2-5-15", "Node Version: 22.0.0\nVersion: 2.5.15\n", ""],
				["biome-2-5-15-then-a-line", "Version: 2.5.15\ndone\n", ""],
				["biome-two-version-lines", "Version: 22.0.0\nVersion: 2.0.0\n", ""],
				["biome-banner-then-2-5-15", "Version: 2.5.15\n", "Launching project Biome\n"],
			] as const) {
				const command = writeFakeExecutable(
					dir,
					name,
					`process.stdout.write(${JSON.stringify(banner)});\nif (process.argv[2] === "--version") {\n\tprocess.stdout.write(${JSON.stringify(printed)});\n\tprocess.exit(0);\n}\n${answersBiomeCheck({ write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
				);
				results[name] = await formatWritten(client(command), path.join(dir, "example.ts"), content);
			}
			const formatted = "export const v: number = 1\n";
			const written = content + WRITE_MARK;
			expect(results).toEqual({
				"biome-1-9-4": written,
				"biome-2-0-0": written,
				"biome-2-1-1": written,
				"biome-2-1-2": formatted,
				"biome-2-5-15-blank-line": formatted,
				"biome-no-version": written,
				"biome-runtime-line-then-2-0-0": written,
				"biome-runtime-line-then-2-5-15": written,
				"biome-2-5-15-then-a-line": written,
				"biome-two-version-lines": written,
				"biome-banner-then-2-5-15": written,
			});
		},
	);

	stdinTest(
		"asks Biome for its version on the first format that runs the command's file and again once that file changes, and keeps the answer while a launcher runs another Biome from the same file",
		async () => {
			const runs = path.join(dir, "runs");
			const versionFile = path.join(dir, "version");
			// A launcher that runs the Biome `versionFile` names, as npm's launcher runs the one `BIOME_BINARY` names: the
			// launcher's own file does not change when that Biome does.
			const command = writeFakeExecutable(
				dir,
				"biome-launcher",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: " + fs.readFileSync(${JSON.stringify(versionFile)}, "utf8") + "\\n");
	process.exit(0);
}
${answersBiomeCheck({ write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			await Bun.write(versionFile, "2.5.15");
			const formatting = client(command);
			const formatted = [
				await formatWritten(formatting, target, content),
				await formatWritten(formatting, target, content),
			];
			await Bun.write(versionFile, "2.0.0");
			formatted.push(await formatWritten(formatting, target, content));
			// The launcher's own file changes, so the next format asks again.
			fs.appendFileSync(command, process.platform === "win32" ? "rem changed\r\n" : "# changed\n");
			formatted.push(await formatWritten(formatting, target, content));
			expect({ formatted, runs: (await Bun.file(runs).text()).trim().split("\n") }).toEqual({
				formatted: [...Array(3).fill("export const v: number = 1\n"), content + WRITE_MARK],
				runs: [
					"--version",
					"check",
					"format",
					"check",
					"check",
					"format",
					"check",
					"check",
					"format",
					"check",
					"--version",
					"write",
				],
			});
		},
	);

	stdinTest("asks Biome for its version again once the link the command names points at another Biome", async () => {
		const runs = path.join(dir, "runs");
		const biome = (version: string) =>
			writeFakeExecutable(
				dir,
				`biome-${version}`,
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: ${version}\\n");
	process.exit(0);
}
${answersBiomeCheck({ write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
		const link = path.join(dir, "biome");
		fs.symlinkSync(biome("2.5.15"), link);
		const formatting = client(link);
		const target = path.join(dir, "example.ts");
		const content = "export const v:number=1\n";
		const formatted = [await formatWritten(formatting, target, content)];
		fs.unlinkSync(link);
		fs.symlinkSync(biome("2.0.0"), link);
		formatted.push(await formatWritten(formatting, target, content));
		expect({ formatted, runs: (await Bun.file(runs).text()).trim().split("\n") }).toEqual({
			formatted: ["export const v: number = 1\n", content + WRITE_MARK],
			runs: ["--version", "check", "format", "check", "--version", "write"],
		});
	});

	stdinTest(
		"formats as the base did, with `format --write`, when the file the command runs changes during the format, as an install or an update of Biome changes it",
		async () => {
			const content = "export const v:number=1\n";
			const results: Record<string, string> = {};
			// Each stand-in formats as Biome 2.5.15 does. During its run `during` (once), it adds a line to the command's
			// file in place, renames a copy of the file over it, or writes the same bytes over it in place and puts its
			// modification time back, as an install that keeps the files' times (npm's) can; `unchanged` does none. With
			// `noChange`, its check names no change, so the content would stay as written.
			for (const [name, during, how, noChange] of [
				["unchanged", "", "", false],
				["rewritten-during-version", "--version", "rewrite", false],
				["replaced-during-version", "--version", "rename", false],
				["rewritten-during-check", "check", "rewrite", false],
				["rewritten-during-a-check-that-names-no-change", "check", "rewrite", true],
				["replaced-during-format", "format", "rename", false],
				["restamped-during-format", "format", "restamp", false],
			] as const) {
				const launcher = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
				const done = path.join(dir, `${name}.done`);
				const command = writeFakeExecutable(
					dir,
					name,
					`const fs = require("node:fs");
const run = process.argv.includes("--reporter=json") && !process.argv.includes("--write") ? "check" : process.argv[2];
if (run === ${JSON.stringify(during)} && !fs.existsSync(${JSON.stringify(done)})) {
	fs.writeFileSync(${JSON.stringify(done)}, "");
	if (${JSON.stringify(how)} === "rewrite") fs.appendFileSync(${JSON.stringify(launcher)}, "\\n");
	else if (${JSON.stringify(how)} === "restamp") {
		fs.writeFileSync(${JSON.stringify(launcher)}, fs.readFileSync(${JSON.stringify(launcher)}));
		fs.utimesSync(${JSON.stringify(launcher)}, 499162500, 499162500);
	} else {
		fs.copyFileSync(${JSON.stringify(launcher)}, ${JSON.stringify(`${launcher}.new`)});
		fs.renameSync(${JSON.stringify(`${launcher}.new`)}, ${JSON.stringify(launcher)});
	}
}
if (run === "check" && ${noChange}) {
	process.stdout.write(${JSON.stringify(UNCHANGED_REPORT)});
	process.exit(0);
}
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
				);
				// The file's times, in whole seconds, are npm's for every file it installs, which `restamp` puts back.
				fs.utimesSync(launcher, 499162500, 499162500);
				results[name] = await formatWritten(client(command), path.join(dir, "example.ts"), content);
			}
			expect(results).toEqual({
				unchanged: "export const v: number = 1\n",
				"rewritten-during-version": content + WRITE_MARK,
				"replaced-during-version": content + WRITE_MARK,
				"rewritten-during-check": content + WRITE_MARK,
				"rewritten-during-a-check-that-names-no-change": content + WRITE_MARK,
				"replaced-during-format": content + WRITE_MARK,
				"restamped-during-format": content + WRITE_MARK,
			});
		},
	);

	stdinTest.each([
		["Biome's check of the file", "check", ["--version", "check", "write"]],
		["Biome's format of standard input", "format", ["--version", "check", "format", "write"]],
	] as const)(
		"formats as the base did, with `format --write`, when a bound ends %s",
		async (_name, hangs, expected) => {
			const content = "export const v:number=1\n";
			const runs = path.join(dir, `bound-${hangs}.runs`);
			// The run `hangs` names never exits, so its bound ends it; the stand-in answers every other run as Biome
			// 2.5.15 does. A bound-ended run reports no output and exit -1 (`biome-process.ts`), so that format is the
			// base's: it writes the content and runs `format --write`, which adds the mark.
			const command = writeFakeExecutable(
				dir,
				`biome-bound-${hangs}`,
				`const fs = require("node:fs");
${recordsRun(runs)}if ((process.argv.includes("--write") ? "write" : process.argv.includes("--reporter=json") ? "check" : process.argv[2]) === ${JSON.stringify(hangs)}) {
	${HANG}} else {
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
}
`,
			);
			const target = path.join(dir, `bound-${hangs}.ts`);
			const result = await formatWritten(client(command, { timeoutMs: 2_000 }), target, content);

			expect({ result, runs: (await Bun.file(runs).text()).trim().split("\n") }).toEqual({
				result: content + WRITE_MARK,
				runs: [...expected],
			});
		},
	);

	stdinTest(
		"gives the format, its check of the file and its version probes OMP's `BIOME_CONFIG_PATH`, as the base's `format --write` got it, so all read the configuration it names",
		async () => {
			const seen = path.join(dir, "seen");
			await Bun.write(seen, "");
			// A Biome whose project turns formatting off: it formats, and its check reports the file processed, only when
			// `BIOME_CONFIG_PATH` names a configuration that turns it on, as Biome 2.5.15 does for `format --write` and for
			// standard input alike, and records each run that sees the variable.
			const command = writeFakeExecutable(
				dir,
				"biome-config-path",
				`const fs = require("node:fs");
const check = process.argv.includes("--reporter=json");
if (process.env.BIOME_CONFIG_PATH !== undefined) fs.appendFileSync(${JSON.stringify(seen)}, (check ? "check" : process.argv[2]) + "\\n");
if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
if (check && process.env.BIOME_CONFIG_PATH === undefined) {
	process.stdout.write(${JSON.stringify(UNPROCESSED_REPORT)});
	process.exit(0);
}
${answersBiomeCheck()}const input = fs.readFileSync(0, "utf8");
process.stdout.write(process.env.BIOME_CONFIG_PATH === undefined ? input : input.replace(":number=", ": number = "));
`,
			);
			const content = "export const v:number=1\n";
			const before = Bun.env.BIOME_CONFIG_PATH;
			Bun.env.BIOME_CONFIG_PATH = path.join(dir, "enables-formatting.json");
			try {
				expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(
					"export const v: number = 1\n",
				);
			} finally {
				if (before === undefined) delete Bun.env.BIOME_CONFIG_PATH;
				else Bun.env.BIOME_CONFIG_PATH = before;
			}
			expect((await Bun.file(seen).text()).trim().split("\n")).toEqual(["--version", "check", "format", "check"]);
		},
	);

	stdinTest(
		"writes Biome's output without formatting it again, as the base's `format --write` wrote it, so content a release formats differently a second time gets the first output",
		async () => {
			const formats = path.join(dir, "formats");
			await Bun.write(formats, "");
			// A release whose format of its own output changes it once more.
			const command = writeFakeExecutable(
				dir,
				"biome-unstable",
				`${answersBiomeProbes()}const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(formats)}, "format\\n");
const input = fs.readFileSync(0, "utf8");
process.stdout.write(input.includes(": number = 1;") ? input.replace("1;", "2;") : input.replace(":number=1", ": number = 1;"));
`,
			);
			const formatted = await formatWritten(
				client(command),
				path.join(dir, "example.ts"),
				"export const v:number=1\n",
			);
			expect({ formatted, formats: (await Bun.file(formats).text()).trim().split("\n") }).toEqual({
				formatted: "export const v: number = 1;\n",
				formats: ["format"],
			});
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when a launcher prints a line of its own on every run or every format, and takes the output of a Biome that prints only the format; what a launcher adds only to the format of standard input reaches the content, as the guide says",
		async () => {
			const content = "export const v:number=1\n";
			const results: Record<string, string> = {};
			// Each launcher runs a stand-in Biome 2.5.15 (`out`: its version line, its JSON report of the check, or its
			// format of standard input, which drops leading blank lines as Biome does) and prints only to standard output:
			// `stock` adds nothing; a banner on every format, the check included; a launcher that takes its banner off the
			// content before Biome formats it and prints it on every format; a header printed whenever Biome printed
			// output; a blank line before everything, `--version` included; and a banner on the format of standard input
			// alone, which no run before the content's shows.
			for (const [name, launcher] of [
				["stock", "process.stdout.write(out);"],
				["banner", 'if (format) process.stdout.write("Launching project Biome\\n");\nprocess.stdout.write(out);'],
				[
					"banner-taken-off-input",
					'if (format) process.stdout.write("Launching project Biome\\n");\nprocess.stdout.write(out);',
				],
				[
					"header-when-output",
					'if (format && out !== "") process.stdout.write("// formatted by biome\\n");\nprocess.stdout.write(out);',
				],
				["blank-line", 'process.stdout.write("\\n");\nprocess.stdout.write(out);'],
				[
					"banner-on-standard-input",
					'if (stdin) process.stdout.write("Launching project Biome\\n");\nprocess.stdout.write(out);',
				],
			] as const) {
				const banner = name === "banner-taken-off-input" ? "Launching project Biome\n" : "";
				const command = writeFakeExecutable(
					dir,
					name,
					`${answersFormatWrite()}const fs = require("node:fs");
const args = process.argv.slice(2);
const format = args[0] === "format";
const stdin = args.some(arg => arg.startsWith("--stdin-file-path="));
let input = stdin ? fs.readFileSync(0, "utf8") : "";
if (${JSON.stringify(banner)} !== "" && input.startsWith(${JSON.stringify(banner)})) input = input.slice(${banner.length});
const out = !format
	? "Version: 2.5.15\\n"
	: stdin
		? input.replace(/^\\n+/, "").replace(":number=1", ": number = 1;")
		: ${formatErrorReport("args.at(-1)")};
${launcher}
if (format && !stdin) process.exitCode = 1;
`,
				);
				results[name] = await formatWritten(client(command), path.join(dir, "example.ts"), content);
			}
			expect(results).toEqual({
				stock: "export const v: number = 1;\n",
				banner: content + WRITE_MARK,
				"banner-taken-off-input": content + WRITE_MARK,
				"header-when-output": content + WRITE_MARK,
				"blank-line": "\nexport const v: number = 1;\n",
				"banner-on-standard-input": "Launching project Biome\nexport const v: number = 1;\n",
			});
		},
	);

	stdinTest(
		"formats through standard input or in place when the server's arguments keep its target in scope",
		async () => {
			const target = path.join(dir, "example.ts");
			const argvFile = path.join(dir, "argv.json");
			await Bun.write(argvFile, "[]");
			const command = writeFakeExecutable(
				dir,
				"biome-recording",
				`${answersBiomeProbes("2.5.15", { write: true })}import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(2)]));
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			// The stand-in records only its formats of standard input; its `format --write` adds the mark to the file, which
			// the format then returns.
			const withArgs = (args: string[]) =>
				new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					dir,
				);
			const content = "export const v:number=1\n";
			const taken = [
				"--config-path",
				"cfg2",
				"--indent-style",
				"space",
				"--javascript-formatter-quote-style=single",
			];
			const formatted: Record<string, string> = {};
			for (const [name, args] of [
				["format options", taken],
				["--skip-parse-errors", ["--indent-width=4", "--skip-parse-errors"]],
				["write and stdout reporter options", ["--config-path=cfg", "--write", "--reporter=json"]],
				["log level", ["--log-level", "none", "--indent-style=space"]],
			] as const) {
				formatted[name] = await formatWritten(withArgs([...args]), target, content);
			}
			for (const args of [
				["--write", "--reporter-file=r.txt", "--reporter=json"],
				["--", ".", "--line-width=40"],
				["--fix", "example.ts"],
				["--log-level", "--", "--indent-style=space"],
				["--skip-parse-errors", "--staged"],
				["--reporter=json", "--changed", "--since=main"],
				["--log-file=other.ts"],
			]) {
				await expect(formatWritten(withArgs(args), target, content)).rejects.toThrow(/requested file/);
				expect(await Bun.file(target).text()).toBe(content);
			}
			expect({ formatted, argv: JSON.parse(await Bun.file(argvFile).text()) }).toEqual({
				formatted: {
					"format options": "export const v: number = 1\n",
					"--skip-parse-errors": content + WRITE_MARK,
					"write and stdout reporter options": content + WRITE_MARK,
					"log level": content + WRITE_MARK,
				},
				argv: [["format", "--log-level=none", `--stdin-file-path=${target}`, ...taken]],
			});
		},
	);

	test("runs only in-place formatting when safe options end with a separator before the requested file", async () => {
		const target = path.join(dir, "example.ts");
		const argvFile = path.join(dir, "argv.json");
		const command = writeFakeExecutable(
			dir,
			"biome-recording-all",
			`import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(2)]));
${answersBiomeProbes("2.5.15", { write: true })}`,
		);
		const args = ["--config-path=cfg", "--skip-parse-errors", "--"];
		const formatted = await formatWritten(
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			),
			target,
			"export const v:number=1\n",
		);
		expect({ formatted, argv: JSON.parse(await Bun.file(argvFile).text()) }).toEqual({
			formatted: `export const v:number=1\n${WRITE_MARK}`,
			argv: [["format", "--write", ...args, target]],
		});
	});

	test("refuses in-place formatting when the requested file could become a missing option's value", async () => {
		const argvFile = path.join(dir, "argv.json");
		const command = writeFakeExecutable(
			dir,
			"biome-valueless",
			`import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(2)]));
${answersBiomeProbes("2.5.15", { write: true })}`,
		);
		const target = path.join(dir, "example.ts");
		const content = "export const v:number=1\n";
		const original = "export const original=0\n";
		await Bun.write(target, original);
		const argsTried = [["--config-path"], ["--indent-width"], ["--indent-width", "--line-width=100"]];
		for (const args of argsTried) {
			const formatting = new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
			await expect(formatting.format(target, content)).rejects.toThrow(/requested file/);
			expect(await Bun.file(target).text()).toBe(original);
		}
		expect(await Bun.file(argvFile).exists()).toBe(false);
	});

	test.skipIf(repoBiome === null)(
		"preserves a target-local parse option and refuses an extra directory with stock Biome",
		async () => {
			const target = path.join(dir, "example.ts");
			const sibling = path.join(dir, "sibling.ts");
			const results: Record<string, { formatted: unknown; target: string; sibling: string }> = {};
			for (const [name, config, args, content] of [
				[
					"--skip-parse-errors with format on errors",
					{ formatter: { formatWithErrors: true } },
					["--skip-parse-errors"],
					"const a={b:1};\nconst broken = ;\n",
				],
				["paths after --", {}, ["--", "."], "export const v:number=1\n"],
			] as const) {
				await Bun.write(path.join(dir, "biome.json"), JSON.stringify(config));
				await Bun.write(sibling, "export const s:number=1\n");
				const formatting = new BiomeClient(
					{ command: "biome", args: [...args], fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				);
				results[name] = {
					formatted: await formatWritten(formatting, target, content).catch((error: unknown) => error),
					target: await Bun.file(target).text(),
					sibling: await Bun.file(sibling).text(),
				};
			}
			expect(results).toEqual({
				"--skip-parse-errors with format on errors": {
					formatted: "const a={b:1};\nconst broken = ;\n",
					target: "const a={b:1};\nconst broken = ;\n",
					sibling: "export const s:number=1\n",
				},
				"paths after --": {
					formatted: expect.any(Error),
					target: "export const v:number=1\n",
					sibling: "export const s:number=1\n",
				},
			});
		},
		20_000,
	);

	test.skipIf(repoBiome === null)(
		"does not format files inside a directory that replaced the requested file",
		async () => {
			const target = path.join(dir, "example.ts");
			const inside = path.join(target, "inside.ts");
			const input = "export const value={a:1}\n";
			const insideInput = "export const untouched={b:2}\n";
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			await Bun.write(target, input);
			biomeFormatGaps.at = async (gap, file) => {
				if (gap !== "begin" || file !== target) return;
				await fsp.rename(target, path.join(dir, "saved.ts"));
				await Bun.write(inside, insideInput);
			};
			const formatting = new BiomeClient({ command: repoBiome!, args: ["--log-level=none"] }, dir);
			try {
				await formatting.formatOutcome(target, input);
				expect(await Bun.file(inside).text()).toBe(insideInput);
			} finally {
				biomeFormatGaps.at = undefined;
				await formatting.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"formatter options in the server's arguments reach a real Biome, as they reached the base's `format --write`",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const spaced = new BiomeClient(
				{
					command: "biome",
					args: ["--indent-style=space", "--indent-width=4"],
					fileTypes: [".ts"],
					rootMarkers: [],
					resolvedCommand: repoBiome!,
				},
				dir,
			);
			// The caller writes the content first, as the write-through does: Biome checks the file before formatting.
			const target = path.join(dir, "example.ts");
			await Bun.write(target, "function f(){return 1}\n");
			expect(await spaced.format(target, "function f(){return 1}\n")).toBe("function f() {\n    return 1;\n}\n");
		},
		20_000,
	);

	test.skipIf(repoBiome === null)(
		"the JSON formatter's options in the server's arguments reach a real Biome, as they reached the base's `format --write`",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const spaced = new BiomeClient(
				{
					command: "biome",
					args: [
						"--json-formatter-indent-style=space",
						"--json-formatter-indent-width=4",
						"--json-formatter-expand=always",
					],
					fileTypes: [".json"],
					rootMarkers: [],
					resolvedCommand: repoBiome!,
				},
				dir,
			);
			const target = path.join(dir, "example.json");
			await Bun.write(target, '{"a":1,"b":[1,2]}\n');
			expect(await spaced.format(target, '{"a":1,"b":[1,2]}\n')).toBe(
				'{\n    "a": 1,\n    "b": [\n        1,\n        2\n    ]\n}\n',
			);
		},
		20_000,
	);

	test.skipIf(repoBiome === null)(
		"leaves a file that the project's `files.maxSize` or `--files-max-size` leaves out as written, at the limit too, as the base's `format --write` did",
		async () => {
			const content = "export const unformatted={a:1}\n";
			const target = path.join(dir, "example.ts");
			const results: Record<string, string> = {};
			for (const [name, config, args] of [
				["under the limit", { files: { maxSize: 512 } }, []],
				["at the limit", { files: { maxSize: Buffer.byteLength(content) } }, []],
				["over the limit", { files: { maxSize: 16 } }, []],
				["over --files-max-size", {}, ["--files-max-size=16"]],
			] as const) {
				await Bun.write(path.join(dir, "biome.json"), JSON.stringify(config));
				// The caller writes the content first, as the write-through does: Biome checks the file it holds.
				await Bun.write(target, content);
				const sized = new BiomeClient(
					{ command: "biome", args: [...args], fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				);
				results[name] = await sized.format(target, content);
			}
			expect(results).toEqual({
				"under the limit": "export const unformatted = { a: 1 };\n",
				"at the limit": content,
				"over the limit": content,
				"over --files-max-size": content,
			});
		},
		30_000,
	);

	test.skipIf(repoBiome === null)(
		"formats a file that `--staged`, `--changed` or `--since` in the server's arguments leaves out only once Git selects it, as the base's `format --write` did",
		async () => {
			const content = "export const unformatted={a:1}\n";
			const formatted = "export const unformatted = { a: 1 };\n";
			const git = (...args: string[]) => {
				const result = Bun.spawnSync(
					[
						"git",
						"-c",
						"user.name=OMP",
						"-c",
						"user.email=omp@example.com",
						"-c",
						"commit.gpgsign=false",
						...args,
					],
					{ cwd: dir, env: { ...process.env } },
				);
				if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
			};
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ vcs: { enabled: true, clientKind: "git", useIgnoreFile: true, defaultBranch: "main" } }),
			);
			await Bun.write(path.join(dir, ".gitignore"), "ignored.ts\n");
			git("init", "-q", "-b", "main");
			git("add", "biome.json", ".gitignore");
			git("commit", "-q", "-m", "project");
			git("checkout", "-q", "-b", "work");
			const format = async (args: string[], target: string) => {
				// The caller writes the content first, as the write-through does: Biome checks the file it holds.
				await Bun.write(target, content);
				return new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				).format(target, content);
			};
			const results: Record<string, string> = {};
			const staged = path.join(dir, "staged.ts");
			if (process.platform === "win32") {
				const other = path.join(dir, "other.ts");
				await Bun.write(other, content);
				git("add", "other.ts");
				await expect(format(["--staged"], staged)).rejects.toThrow(/requested file/);
				expect(await Bun.file(other).text()).toBe(content);
				return;
			}
			results["--staged, untracked"] = await format(["--staged"], staged);
			// With another file staged, Biome formats that one in place of the file named.
			await Bun.write(path.join(dir, "other.ts"), content);
			git("add", "other.ts");
			results["--staged, another file staged"] = await format(["--staged"], staged);
			git("add", "staged.ts");
			results["--staged, staged"] = await format(["--staged"], staged);
			for (const args of [["--changed"], ["--changed", "--since=main"]]) {
				const name = `${args.length}-changed.ts`;
				const target = path.join(dir, name);
				results[`${args.join(" ")}, untracked`] = await format(args, target);
				// Committed on the branch, then edited: Git counts it changed since `main`.
				await Bun.write(target, formatted);
				git("add", name);
				git("commit", "-q", "-m", name, "--", name);
				results[`${args.join(" ")}, changed`] = await format(args, target);
			}
			expect(results).toEqual({
				"--staged, untracked": content,
				"--staged, another file staged": content,
				"--staged, staged": formatted,
				"--changed, untracked": content,
				"--changed, changed": formatted,
				"--changed --since=main, untracked": content,
				"--changed --since=main, changed": formatted,
			});
		},
		30_000,
	);

	const stagedFallbackCases = [
		"quiet",
		"Git index refresh",
		...(process.platform === "linux" ? ["first-use Biome cache"] : []),
	];
	test.skipIf(repoBiome === null || process.platform === "win32").each(stagedFallbackCases)(
		"leaves the staged sibling untouched during a %s format",
		async trigger => {
			const target = path.join(dir, "target.ts");
			const sibling = path.join(dir, "sibling.ts");
			const targetInput = "export const target={value:1}\n";
			const siblingInput = "export const sibling={value:2}\n";
			const targetFormatted = "export const target = { value: 1 };\n";
			const home = path.join(dir, "home");
			const cache = path.join(home, ".cache", "biome");
			await fsp.mkdir(home);
			if (trigger !== "first-use Biome cache") await fsp.mkdir(cache, { recursive: true });
			const env = {
				HOME: home,
				XDG_CONFIG_HOME: undefined,
				XDG_CACHE_HOME: undefined,
				BIOME_CONFIG_PATH: undefined,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			};
			const git = (...args: string[]) => {
				const result = Bun.spawnSync(
					[
						"git",
						"-c",
						"user.name=OMP",
						"-c",
						"user.email=omp@example.com",
						"-c",
						"commit.gpgsign=false",
						...args,
					],
					{ cwd: dir, env: { ...Bun.env, ...env } },
				);
				if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
				return result.stdout.toString();
			};
			git("init", "-q");
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ vcs: { enabled: true, clientKind: "git" }, formatter: { indentStyle: "space" } }),
			);
			await Bun.write(target, "export const target = 0;\n");
			await Bun.write(sibling, "export const sibling = 0;\n");
			git("add", "--", "biome.json", "target.ts", "sibling.ts");
			git("commit", "-q", "-m", "fixture");
			await Bun.write(target, targetInput);
			await Bun.write(sibling, siblingInput);
			git("add", "--", "target.ts", "sibling.ts");
			const stale = new Date((await fsp.stat(target)).mtimeMs - 120_000);
			await fsp.utimes(target, stale, stale);
			expect(git("diff", "--cached", "--name-only")).toBe("sibling.ts\ntarget.ts\n");
			const gitDir = path.join(dir, ".git");
			const beforeHome = await fsp.stat(home, { bigint: true });
			const runs: string[] = [];
			const runBiome = biomeProcess.runBiome;
			spyOn(biomeProcess, "runBiome").mockImplementation((...args) => {
				const options = args[0];
				runs.push(
					options.includes("--write")
						? "write"
						: options.some(option => option.startsWith("--stdin-file-path="))
							? "stdin"
							: options.includes("--reporter=json")
								? "check"
								: options[0]!,
				);
				return runBiome(...args);
			});
			let visitedCheck = false;
			biomeFormatGaps.at = async (gap, file) => {
				if (gap !== "check" || file !== target) return;
				visitedCheck = true;
				const before = await fsp.stat(gitDir, { bigint: true });
				if (trigger === "Git index refresh") git("update-index", "--refresh");
				const after = await fsp.stat(gitDir, { bigint: true });
				expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
				expect(after.ctimeNs !== before.ctimeNs).toBe(trigger === "Git index refresh");
				expect(git("diff", "--cached", "--name-only")).toBe("sibling.ts\ntarget.ts\n");
				expect(await Bun.file(sibling).text()).toBe(siblingInput);
			};
			const formatting = new BiomeClient({ command: repoBiome!, args: ["--staged"] }, dir);
			try {
				const outcome = await withEnv(env, () => formatting.formatOutcome(target, targetInput)).catch(
					(error: unknown) => error,
				);
				expect(visitedCheck).toBe(true);
				if (trigger === "first-use Biome cache") {
					expect((await fsp.stat(cache)).isDirectory()).toBe(true);
					expect((await fsp.stat(home, { bigint: true })).ctimeNs).not.toBe(beforeHome.ctimeNs);
				}
				expect(await Bun.file(sibling).text()).toBe(siblingInput);
				expect(git("show", ":sibling.ts")).toBe(siblingInput);
				expect(await Bun.file(target).text()).toBe(targetInput);
				if (trigger === "quiet") {
					expect(outcome).toMatchObject({ content: targetFormatted, written: false });
				} else {
					expect(outcome).toBeInstanceOf(Error);
				}
				expect(runs.filter(run => run !== "--version")).toEqual(["check", "stdin", "check"]);
			} finally {
				biomeFormatGaps.at = undefined;
				await formatting.dispose();
			}
		},
	);

	stdinTest(
		"uses Git selection for the file check and refuses an incomplete `--since` without starting a write",
		async () => {
			const target = path.join(dir, "example.ts");
			const argvFile = path.join(dir, "argv.json");
			await Bun.write(argvFile, "[]");
			const command = writeFakeExecutable(
				dir,
				"biome-recording-all",
				`import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(2)]));
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const withArgs = (args: string[]) =>
				new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					dir,
				);
			const content = "export const v:number=1\n";
			const selected = await formatWritten(
				withArgs(["--staged", "--indent-width=2", "--since", "main", "--changed"]),
				target,
				content,
			);
			await expect(formatWritten(withArgs(["--changed", "--since"]), target, content)).rejects.toThrow(
				/requested file/,
			);
			const stdin = ["format", "--log-level=none", `--stdin-file-path=${target}`, "--indent-width=2"];
			const check = [
				"format",
				"--log-level=none",
				"--reporter=json",
				"--indent-width=2",
				"--staged",
				"--since",
				"main",
				"--changed",
				target,
			];
			expect({ selected, argv: JSON.parse(await Bun.file(argvFile).text()) }).toEqual({
				selected: "export const v: number = 1\n",
				argv: [["--version"], check, stdin, check],
			});
		},
	);

	stdinTest(
		"keeps the content as written, without a format, when Biome's check of the file names no change its format would make to it, and formats as the base did, with `format --write`, when the check gives no report, other output, a diagnostic other than a format's, or another exit",
		async () => {
			const content = "export const v:number=1\n";
			const results: Record<string, { content: string; runs: string[] }> = {};
			const parseError = JSON.stringify({
				diagnostics: [
					{ category: "parse", severity: "error", location: { path: path.join(dir, "example.ts") } },
					{ category: "format", severity: "error", location: { path: path.join(dir, "example.ts") } },
				],
			});
			for (const [name, answer, exit] of [
				["unprocessed", UNPROCESSED_REPORT, 1],
				["processed, no change", UNCHANGED_REPORT, 0],
				["no report", "", 1],
				["not JSON", "Checked 1 file\n", 1],
				// As Biome 2.4.0 to 2.5.0 print a file name that holds a quote.
				[
					"a name printed unescaped",
					'{"diagnostics":[{"category":"format","severity":"error","location":{"path":"draft "copy".ts"}}]}\n',
					1,
				],
				["a parse error", parseError, 1],
				["exit 2", UNCHANGED_REPORT, 2],
			] as const) {
				const runs = path.join(dir, `${name}.runs`);
				const command = writeFakeExecutable(
					dir,
					`biome-${name.replaceAll(/\W+/g, "-")}`,
					`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	process.stdout.write(${JSON.stringify(answer)});
	process.exit(${exit});
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
				);
				results[name] = {
					content: await formatWritten(client(command), path.join(dir, "example.ts"), content),
					runs: (await Bun.file(runs).text()).trim().split("\n"),
				};
			}
			const kept = { content, runs: ["--version", "check"] };
			const written = { content: content + WRITE_MARK, runs: ["--version", "check", "write"] };
			expect(results).toEqual({
				unprocessed: kept,
				"processed, no change": kept,
				"no report": written,
				"not JSON": written,
				"a name printed unescaped": written,
				"a parse error": written,
				"exit 2": written,
			});
		},
	);

	stdinTest("takes each option of Biome's JSON formatter from the server's arguments, with its value", async () => {
		const target = path.join(dir, "example.json");
		const argvFile = path.join(dir, "argv.json");
		await Bun.write(argvFile, "[]");
		const command = writeFakeExecutable(
			dir,
			"biome-recording-json",
			`${answersBiomeProbes()}import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(5)]));
process.stdout.write(fs.readFileSync(0, "utf8"));
`,
		);
		const options = [
			"--json-formatter-enabled=true",
			"--json-formatter-indent-style=space",
			"--json-formatter-indent-width=4",
			"--json-formatter-line-ending=lf",
			"--json-formatter-line-width=40",
			"--json-formatter-trailing-commas=none",
			"--json-formatter-expand=always",
			"--json-formatter-bracket-spacing=true",
			"--json-formatter-delimiter-spacing=false",
			"--json-formatter-trailing-newline=true",
		];
		const recording = new BiomeClient(
			{ command: "biome", args: options, fileTypes: [".json"], rootMarkers: [], resolvedCommand: command },
			dir,
		);
		expect(await formatWritten(recording, target, '{ "a": 1 }\n')).toBe('{ "a": 1 }\n');
		expect(JSON.parse(await Bun.file(argvFile).text())).toEqual([options]);
	});

	test("formats content that starts with a byte-order mark as the base did, with `format --write`, and gives the file read back as the base read it, without the mark", async () => {
		const runs = path.join(dir, "mark.runs");
		const command = writeFakeExecutable(
			dir,
			"biome-mark",
			`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace("v=1", "v = 1;"));\n`,
		);
		const target = path.join(dir, "example.ts");
		const content = "\uFEFFexport const v=1\n";
		// The base read the file back with `Bun.file().text()`, which drops a leading mark; the file keeps it.
		expect(await formatWritten(client(command), target, content)).toBe(`export const v=1\n${WRITE_MARK}`);
		expect(await fs.promises.readFile(target, "utf8")).toBe(content + WRITE_MARK);
		expect((await Bun.file(runs).text()).trim().split("\n")).toEqual(["write"]);
	});

	test("formats a file whose path holds a backslash as the base did, with `format --write`, as Biome 2.4.0 to 2.5.0 print such a name in the check's report unescaped, where it reads as another name", async () => {
		const runs = path.join(dir, "backslash.runs");
		const command = writeFakeExecutable(
			dir,
			"biome-backslash",
			`${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.4.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	// As 2.4.0 to 2.5.0 print the name: as it is, so \`a\\b.ts\` reads back as "a", a backspace and ".ts".
	const name = require("node:path").relative(process.cwd(), process.argv.at(-1));
	process.stdout.write('{"diagnostics":[{"category":"format","severity":"error","location":{"path":"' + name + '"}}]}\\n');
	process.exit(1);
}
process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
		);
		const content = "export const v:number=1\n";
		expect(await formatWritten(client(command), path.join(dir, "a\\b.ts"), content)).toBe(content + WRITE_MARK);
		expect((await Bun.file(runs).text()).trim().split("\n")).toEqual(["write"]);
	});

	test("formats a path with `..` after a link as the base did, at the file the system resolves, and leaves the file the path names without the link untouched", async () => {
		const runs = path.join(dir, "link-parent.runs");
		const command = writeFakeExecutable(
			dir,
			"biome-link-parent",
			`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
		);
		fs.mkdirSync(path.join(dir, "work", "sub"), { recursive: true });
		fs.symlinkSync(path.join(dir, "work", "sub"), path.join(dir, "link"));
		fs.writeFileSync(path.join(dir, "target.ts"), "export const root = 1;\n");
		// The system resolves `link/..` to `work`, the parent of the link's target, where `path.resolve` gives `dir`.
		const target = `${dir}/link/../target.ts`;
		const content = "export const v:number=1\n";
		expect(await formatWritten(client(command), target, content)).toBe(content + WRITE_MARK);
		expect({
			resolved: fs.readFileSync(path.join(dir, "work", "target.ts"), "utf8"),
			lexical: fs.readFileSync(path.join(dir, "target.ts"), "utf8"),
			runs: (await Bun.file(runs).text()).trim().split("\n"),
		}).toEqual({ resolved: content + WRITE_MARK, lexical: "export const root = 1;\n", runs: ["write"] });
	});

	stdinTest(
		"formats as the base did, with `format --write`, when the check names the file by another name, its real path, another link to it or a hard link, as Git selects a staged name, whose configuration can differ",
		async () => {
			const runs = path.join(dir, "real-name.runs");
			const named = path.join(dir, "real-name.named");
			const command = writeFakeExecutable(
				dir,
				"biome-real-name",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	process.stdout.write(${formatErrorReport(`fs.readFileSync(${JSON.stringify(named)}, "utf8")`)});
	process.exit(1);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const real = path.join(dir, "real.ts");
			fs.writeFileSync(real, "");
			fs.symlinkSync("real.ts", path.join(dir, "link.ts"));
			fs.symlinkSync("real.ts", path.join(dir, "picked.ts"));
			fs.linkSync(real, path.join(dir, "hard.ts"));
			const content = "export const v:number=1\n";
			const names = ["real.ts", "picked.ts", "hard.ts"];
			const outcomes = [];
			for (const name of names) {
				fs.writeFileSync(named, name);
				fs.writeFileSync(runs, "");
				const result = await formatWritten(client(command), path.join(dir, "link.ts"), content);
				const ran = (await Bun.file(runs).text()).trim().split("\n");
				outcomes.push({ name, result, runs: ran.filter(run => run !== "--version") });
			}
			expect(outcomes).toEqual(
				names.map(name => ({ name, result: content + WRITE_MARK, runs: ["check", "write"] })),
			);
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when another name the check gives for the file is gone once the check ended, as a staged link moved after the check, which the base's `format --write` could have formatted the file through",
		async () => {
			const runs = path.join(dir, "moved-name.runs");
			const command = writeFakeExecutable(
				dir,
				"biome-moved-name",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	process.stdout.write(${formatErrorReport(JSON.stringify("picked.ts"))});
	// The link moves as the check ends, before OMP reads its report.
	fs.renameSync("picked.ts", "moved.ts");
	process.exit(1);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const target = path.join(dir, "example.ts");
			fs.symlinkSync("example.ts", path.join(dir, "picked.ts"));
			const content = "export const v:number=1\n";
			const result = await formatWritten(client(command), target, content);
			const ran = (await Bun.file(runs).text()).trim().split("\n");
			expect({ result, runs: ran.filter(run => run !== "--version") }).toEqual({
				result: content + WRITE_MARK,
				runs: ["check", "write"],
			});
		},
	);

	stdinTest.each(["a link to the requested file", "a missing file"])(
		"uses format --write when a file reported as distinct becomes %s during its snapshot",
		async change => {
			const target = path.join(dir, "example.ts");
			const other = path.join(dir, "other.ts");
			const replacement = path.join(dir, "next");
			const content = "export const v:number=1\n";
			fs.writeFileSync(other, content);
			if (change === "a link to the requested file") fs.symlinkSync("example.ts", replacement);
			const command = writeFakeExecutable(
				dir,
				"biome-report-other",
				`const fs = require("node:fs");
if (process.argv.includes("--reporter=json")) {
	process.stdout.write(${formatErrorReport(JSON.stringify("other.ts"))});
	process.exit(1);
}
${answersBiomeProbes("2.5.15", { write: true })}`,
			);
			const stat = fsp.stat;
			let switched = false;
			spyOn(fsp, "stat").mockImplementation((async (...args: unknown[]) => {
				const result: unknown = await Reflect.apply(stat, fsp, args);
				if (args[0] === other && !switched) {
					switched = true;
					if (change === "a missing file") fs.unlinkSync(other);
					else fs.renameSync(replacement, other);
				}
				return result;
			}) as typeof fsp.stat);
			const result = await formatWritten(client(command), target, content);
			expect(switched).toBe(true);
			expect(result).toBe(content + WRITE_MARK);
		},
	);

	test("does not write the fallback input if cancellation arrives during the fallback snapshot", async () => {
		const target = path.join(dir, "example.ts");
		const disk = "export const onDisk = 1;\n";
		fs.writeFileSync(target, disk);
		const command = writeFakeExecutable(dir, "biome-cancel-write", answersBiomeProbes("2.5.15", { write: true }));
		const formatting = new BiomeClient({ command, args: ["--log-level=none"] }, dir);
		const controller = new AbortController();
		const reason = new Error("cancel during fallback snapshot");
		const readFile = fsp.readFile;
		let reads = 0;
		spyOn(fsp, "readFile").mockImplementation((async (...args: unknown[]) => {
			const result: unknown = await Reflect.apply(readFile, fsp, args);
			if (args[0] === target && ++reads === 2) controller.abort(reason);
			return result;
		}) as typeof fsp.readFile);
		await expect(formatting.format(target, "export const requested=2\n", controller.signal)).rejects.toBe(reason);
		expect(controller.signal.aborted).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe(disk);
	});

	stdinTest(
		"formats as the base did, with `format --write`, when another file the check names changes before the last run ends, as a file that became a link to the file, which the base's `format --write` could have formatted the file through",
		async () => {
			const runs = path.join(dir, "other-name.runs");
			const other = path.join(dir, "other.ts");
			const command = writeFakeExecutable(
				dir,
				"biome-other-name",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	const report = JSON.parse(${formatErrorReport("process.argv.at(-1)")});
	report.diagnostics.push(...JSON.parse(${formatErrorReport(JSON.stringify("other.ts"))}).diagnostics);
	process.stdout.write(JSON.stringify(report));
	process.exit(1);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			const outcomes = [];
			// No change; a change between the checks, which the second check then sees as it is; and one after the last run.
			for (const at of [undefined, "check", "runs"]) {
				fs.writeFileSync(other, "export const other = 1;\n");
				fs.writeFileSync(runs, "");
				biomeFormatGaps.at = gap => {
					if (gap === at) fs.writeFileSync(other, "export const other = 2;\n");
				};
				try {
					const result = await formatWritten(client(command), target, content);
					const ran = (await Bun.file(runs).text()).trim().split("\n");
					outcomes.push({ at, result, runs: ran.filter(run => run !== "--version") });
				} finally {
					biomeFormatGaps.at = undefined;
				}
			}
			expect(outcomes).toEqual([
				{ at: undefined, result: "export const v: number = 1\n", runs: ["check", "format", "check"] },
				{ at: "check", result: content + WRITE_MARK, runs: ["check", "format", "check", "write"] },
				{ at: "runs", result: content + WRITE_MARK, runs: ["check", "format", "check", "write"] },
			]);
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when a second check after the format through standard input no longer names the change, as after a configuration saved between the runs",
		async () => {
			const runs = path.join(dir, "second-check.runs");
			const checks = path.join(dir, "second-check.count");
			const command = writeFakeExecutable(
				dir,
				"biome-second-check",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	// The first check names the change; the configuration saved after it leaves the file out.
	const first = !fs.existsSync(${JSON.stringify(checks)});
	fs.writeFileSync(${JSON.stringify(checks)}, "");
	if (first) {
		process.stdout.write(${formatErrorReport("process.argv.at(-1)")});
		process.exit(1);
	}
	process.stdout.write(${JSON.stringify(UNPROCESSED_REPORT)});
	process.exit(0);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const content = "export const v:number=1\n";
			expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(content + WRITE_MARK);
			expect((await Bun.file(runs).text()).trim().split("\n")).toEqual([
				"--version",
				"check",
				"format",
				"check",
				"write",
			]);
		},
	);

	stdinTest(
		"formats a file that still holds the content in place when the format through standard input cannot stand, without writing the content again, so a save made just before Biome starts is what Biome formats, as at the base",
		async () => {
			const command = writeFakeExecutable(
				dir,
				"biome-in-place",
				`if (process.argv[2] === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersFormatWrite()}if (process.argv.includes("--reporter=json")) {
	// A parse error: the format through standard input cannot stand.
	process.stdout.write('{"diagnostics":[{"category":"parse","severity":"error"}]}\\n');
	process.exit(1);
}
process.exit(1);
`,
			);
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			await Bun.write(target, content);
			const write = spyOn(Bun, "write");
			expect(await client(command).format(target, content)).toBe(content + WRITE_MARK);
			expect(write.mock.calls.filter(([destination]) => destination === target)).toEqual([]);
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when the file is saved and then saved back to the content while the format through standard input runs, so its check may have read the other save",
		async () => {
			const runs = path.join(dir, "save-back.runs");
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			const command = writeFakeExecutable(
				dir,
				"biome-save-back",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv.includes("--reporter=json") && !fs.existsSync(${JSON.stringify(`${runs}.saved`)})) {
	fs.writeFileSync(${JSON.stringify(`${runs}.saved`)}, "");
	fs.writeFileSync(${JSON.stringify(target)}, "export const other = 2;\\n");
	// Waits 30 ms, longer than a filesystem timestamp tick, so the save back gets a later modification time.
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
	fs.writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)});
}
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			expect(await formatWritten(client(command), target, content)).toBe(content + WRITE_MARK);
			expect((await Bun.file(runs).text()).trim().split("\n")).toEqual([
				"--version",
				"check",
				"format",
				"check",
				"write",
			]);
		},
	);

	stdinTest(
		"formats a save made as the format begins in place, as the base's `format --write` formatted a save made after its write, and writes the content over a file that held other content before the format began, as the base did",
		async () => {
			const command = writeFakeExecutable(
				dir,
				"biome-entry",
				`${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const target = path.join(dir, "example.ts");
			const saved = path.join(dir, "example.saved");
			const content = "export const v:number=1\n";
			const stat = fsp.stat;
			const outcomes = [];
			for (const save of [false, true]) {
				fs.writeFileSync(target, "export const before = 0;\n");
				fs.writeFileSync(saved, "export const saved = 2;\n");
				let hit = false;
				const hook = spyOn(fsp, "stat").mockImplementation((async (
					file: string,
					options?: { bigint?: boolean },
				) => {
					const result = await stat(file, options);
					// The format's first key of the file is where it begins: an editor's atomic save lands right after it.
					if (save && !hit && file === target && options?.bigint) {
						hit = true;
						fs.renameSync(saved, target);
					}
					return result;
				}) as unknown as typeof fsp.stat);
				try {
					const result = await client(command).format(target, content);
					outcomes.push({ save, hit, result, file: fs.readFileSync(target, "utf8") });
				} finally {
					hook.mockRestore();
				}
			}
			expect(outcomes).toEqual([
				{ save: false, hit: false, result: content + WRITE_MARK, file: content + WRITE_MARK },
				{
					save: true,
					hit: true,
					result: `export const saved = 2;\n${WRITE_MARK}`,
					file: `export const saved = 2;\n${WRITE_MARK}`,
				},
			]);
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when the configuration is saved during the format through standard input, also back to what it held or where none was, and through standard input when it stays the same",
		async () => {
			const content = "export const v:number=1\n";
			const width = (indentWidth: number) => JSON.stringify({ formatter: { indentWidth } });
			const scenarios: [string, { start?: string; atFormat?: string; atCheck?: string }][] = [
				["unchanged", { start: width(2) }],
				["A-B-C", { start: width(2), atFormat: width(8), atCheck: width(4) }],
				["A-B-A", { start: width(2), atFormat: width(8), atCheck: width(2) }],
				["created", { atFormat: width(8) }],
			];
			const outcomes = [];
			for (const [name, { start, atFormat, atCheck }] of scenarios) {
				const cwd = path.join(dir, name);
				fs.mkdirSync(cwd);
				const runs = path.join(cwd, "config.runs");
				if (start !== undefined) fs.writeFileSync(path.join(cwd, "biome.json"), start);
				if (atFormat !== undefined) fs.writeFileSync(path.join(cwd, "at-format.json"), atFormat);
				if (atCheck !== undefined) fs.writeFileSync(path.join(cwd, "at-check.json"), atCheck);
				const command = writeFakeExecutable(
					cwd,
					"biome-config-states",
					`const fs = require("node:fs");
${recordsRun(runs)}const run = process.argv.includes("--write") ? "write" : process.argv.includes("--reporter=json") ? "check" : process.argv[2];
const width = () => {
	try {
		return JSON.parse(fs.readFileSync("biome.json", "utf8")).formatter.indentWidth;
	} catch {
		return "none";
	}
};
// The saves under test: a configuration renamed into place as the format of standard input starts, and another as
// the second check starts.
const checks = fs.readFileSync(${JSON.stringify(runs)}, "utf8").split("\\n").filter(line => line === "check").length;
if (run === "format" && fs.existsSync("at-format.json")) fs.renameSync("at-format.json", "biome.json");
if (run === "check" && checks === 2 && fs.existsSync("at-check.json")) fs.renameSync("at-check.json", "biome.json");
if (run === "--version") {
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
if (run === "write") {
	fs.appendFileSync(process.argv.at(-1), "// write " + width() + "\\n");
	process.exit(0);
}
if (run === "check") {
	process.stdout.write(${formatErrorReport("process.argv.at(-1)")});
	process.exit(1);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = ") + "// format " + width() + "\\n");
`,
				);
				const formatting = new BiomeClient(
					{ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					cwd,
				);
				const result = await formatWritten(formatting, path.join(cwd, "example.ts"), content);
				const ran = (await Bun.file(runs).text()).trim().split("\n");
				outcomes.push({ name, result, runs: ran.filter(run => run !== "--version") });
			}
			expect(outcomes).toEqual([
				{
					name: "unchanged",
					result: "export const v: number = 1\n// format 2\n",
					runs: ["check", "format", "check"],
				},
				{ name: "A-B-C", result: `${content}// write 4\n`, runs: ["check", "format", "check", "write"] },
				{ name: "A-B-A", result: `${content}// write 2\n`, runs: ["check", "format", "check", "write"] },
				{ name: "created", result: `${content}// write 8\n`, runs: ["check", "format", "check", "write"] },
			]);
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when a configuration names other files (`extends`, `plugins`, also written with escapes or nested, `vcs.root`), `--vcs-root` is among the server's arguments, a `.env` file of the client's directory sets `BIOME_CONFIG_PATH`, a configuration or a `tsconfig.json` cannot be parsed, or a `tsconfig.json` extends a package, and through standard input when only a value mentions those names",
		async () => {
			const content = "export const v:number=1\n";
			const scenarios: [string, Record<string, string>, string[]][] = [
				["none", { "biome.json": JSON.stringify({ formatter: { indentWidth: 2 } }) }, []],
				["extends", { "biome.json": JSON.stringify({ extends: ["./base.json"] }) }, []],
				["plugins", { "biome.jsonc": JSON.stringify({ plugins: ["./rule.grit"] }) }, []],
				["escaped extends", { "biome.json": '{"\\u0065xtends":["./base.json"]}' }, []],
				["nested plugins", { "biome.json": JSON.stringify({ overrides: [{ plugins: ["./rule.grit"] }] }) }, []],
				[
					"values only",
					{ "biome.json": JSON.stringify({ files: { includes: ["**", "!extends", "!plugins"] } }) },
					[],
				],
				["vcs.root", { "biome.json": JSON.stringify({ vcs: { root: ".." } }) }, []],
				["--vcs-root", { "biome.json": "{}" }, ["--vcs-root=.."]],
				[".env", { "biome.json": "{}", ".env": "BIOME_CONFIG_PATH=other.json\n" }, []],
				["a configuration that does not parse", { "biome.json": '{"formatter": }' }, []],
				[
					"a `tsconfig.json` that extends a package",
					{
						"biome.json": "{}",
						"tsconfig.json": JSON.stringify({ extends: "@tsconfig/node20/tsconfig.json" }),
					},
					[],
				],
				["a `tsconfig.json` that does not parse", { "biome.json": "{}", "tsconfig.json": '{"extends": }' }, []],
			];
			const before = Bun.env.BIOME_CONFIG_PATH;
			delete Bun.env.BIOME_CONFIG_PATH;
			const outcomes = [];
			try {
				for (const [index, [name, files, args]] of scenarios.entries()) {
					const cwd = path.join(dir, `case-${index}`);
					fs.mkdirSync(cwd);
					for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), text);
					const runs = path.join(cwd, "names.runs");
					const command = writeFakeExecutable(
						cwd,
						"biome-names",
						`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
					);
					const formatting = new BiomeClient(
						{ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command, args },
						cwd,
					);
					const result = await formatWritten(formatting, path.join(cwd, "example.ts"), content);
					outcomes.push({ name, result, runs: (await Bun.file(runs).text()).trim().split("\n") });
				}
			} finally {
				if (before !== undefined) Bun.env.BIOME_CONFIG_PATH = before;
			}
			expect(outcomes).toEqual(
				scenarios.map(([name]) =>
					name === "none" || name === "values only"
						? { name, result: "export const v: number = 1\n", runs: ["--version", "check", "format", "check"] }
						: { name, result: content + WRITE_MARK, runs: ["write"] },
				),
			);
		},
	);

	stdinTest.each([
		["`biome.json` in the client's directory", "proj/biome.json", "{}"],
		["a nested `biome.jsonc` on the way to the target, created", "proj/src/biome.jsonc", undefined],
		["a `.biome.json` above the client's directory", ".biome.json", "{}"],
		["`.editorconfig` on the way to the target", "proj/src/.editorconfig", "[*]\n"],
		["`.gitignore` in the client's directory", "proj/.gitignore", "dist/\n"],
		["`.ignore` on the way to the target, created", "proj/src/.ignore", undefined],
		["Git's `info/exclude` of a linked worktree", "store/info/exclude", ""],
		["the file `BIOME_CONFIG_PATH` names", "elsewhere/custom.json", "{}"],
		["a configuration in the user's configuration directory, created", "xdg/biome/biome.json", undefined],
		["`package.json` on the way to the target", "proj/src/package.json", "{}"],
		["a file a `tsconfig.json` extends", "shared/base.json", "{}"],
		["`.env` in the client's directory, created", "proj/.env", undefined],
		["`bunfig.toml` in the client's directory", "proj/bunfig.toml", ""],
	])(
		"formats as the base did, with `format --write`, when %s changes during the format through standard input",
		async (_name, changed, initial) => {
			const proj = path.join(dir, "proj");
			fs.mkdirSync(path.join(proj, "src"), { recursive: true });
			fs.mkdirSync(path.join(dir, "store", "worktrees", "w"), { recursive: true });
			fs.mkdirSync(path.join(dir, "store", "info"));
			fs.writeFileSync(path.join(dir, "store", "worktrees", "w", "commondir"), "../..\n");
			fs.writeFileSync(path.join(proj, ".git"), "gitdir: ../store/worktrees/w\n");
			fs.mkdirSync(path.join(dir, "elsewhere"));
			fs.mkdirSync(path.join(dir, "shared"));
			fs.writeFileSync(path.join(dir, "shared", "base.json"), "{}");
			fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({ extends: "../shared/base.json" }));
			const file = path.join(dir, changed);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			if (initial !== undefined) fs.writeFileSync(file, initial);
			const runs = path.join(proj, "kinds.runs");
			const command = writeFakeExecutable(
				proj,
				"biome-kinds",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "format" && process.argv.some(arg => arg.startsWith("--stdin-file-path="))) {
	fs.appendFileSync(${JSON.stringify(file)}, "\\n");
}
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const saved = { BIOME_CONFIG_PATH: Bun.env.BIOME_CONFIG_PATH, XDG_CONFIG_HOME: Bun.env.XDG_CONFIG_HOME };
			Bun.env.BIOME_CONFIG_PATH = path.join(dir, "elsewhere", "custom.json");
			Bun.env.XDG_CONFIG_HOME = path.join(dir, "xdg");
			try {
				const formatting = new BiomeClient(
					{ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					proj,
				);
				const content = "export const v:number=1\n";
				expect(await formatWritten(formatting, path.join(proj, "src", "example.ts"), content)).toBe(
					content + WRITE_MARK,
				);
				expect((await Bun.file(runs).text()).trim().split("\n")).toEqual([
					"--version",
					"check",
					"format",
					"check",
					"write",
				]);
			} finally {
				for (const [name, value] of Object.entries(saved)) {
					if (value === undefined) delete Bun.env[name];
					else Bun.env[name] = value;
				}
			}
		},
	);

	stdinTest.each([
		["a link to a directory on the target's path", "link", "link/example.ts"],
		["`biome.json`, a link to a file,", "proj/biome.json", "proj/example.ts"],
		["the user's configuration directory, a link to a directory,", "xdg/biome", "proj/example.ts"],
		["a link to a directory that `biome.json`, a link to a file, reaches", "current", "proj/example.ts"],
	])(
		"formats as the base did, with `format --write`, when %s points elsewhere and back during the format through standard input, as Biome can read the other configuration then",
		async (_name, link, file) => {
			const at = path.join(dir, link);
			const runs = path.join(dir, "link-back.runs");
			fs.mkdirSync(path.join(dir, "proj"), { recursive: true });
			fs.mkdirSync(path.dirname(at), { recursive: true });
			for (const side of ["a-side", "b-side"]) {
				const config = JSON.stringify({ root: false, side });
				const sidePath = path.join(path.dirname(at), side);
				if (link.endsWith(".json")) {
					fs.writeFileSync(sidePath, config);
				} else {
					fs.mkdirSync(sidePath);
					fs.writeFileSync(path.join(sidePath, "biome.json"), config);
				}
			}
			fs.symlinkSync("a-side", at);
			if (link === "current") fs.symlinkSync("../current/biome.json", path.join(dir, "proj", "biome.json"));
			const command = writeFakeExecutable(
				dir,
				"biome-link-back",
				`const fs = require("node:fs");
${recordsRun(runs)}if (process.argv[2] === "format" && process.argv.some(arg => arg.startsWith("--stdin-file-path="))) {
	// The link pointed at the other side and back, each by an atomic rename.
	for (const side of ["b-side", "a-side"]) {
		fs.symlinkSync(side, ${JSON.stringify(`${at}.next`)});
		fs.renameSync(${JSON.stringify(`${at}.next`)}, ${JSON.stringify(at)});
	}
}
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const saved = Bun.env.XDG_CONFIG_HOME;
			Bun.env.XDG_CONFIG_HOME = path.join(dir, "xdg");
			try {
				const content = "export const v:number=1\n";
				expect(await formatWritten(client(command), path.join(dir, file), content)).toBe(content + WRITE_MARK);
				expect((await Bun.file(runs).text()).trim().split("\n")).toEqual([
					"--version",
					"check",
					"format",
					"check",
					"write",
				]);
			} finally {
				if (saved === undefined) delete Bun.env.XDG_CONFIG_HOME;
				else Bun.env.XDG_CONFIG_HOME = saved;
			}
		},
	);

	stdinTest(
		"a format that waits on another format's `biome --version` ends at its own caller's abort, while that probe goes on for the format that started it",
		async () => {
			const signals = path.join(dir, "signals");
			await fsp.mkdir(signals);
			const reached = path.join(signals, "probe.reached");
			const release = path.join(signals, "probe.release");
			const command = writeFakeExecutable(
				dir,
				"biome-slow-probe",
				`const fs = require("node:fs");
if (process.argv[2] === "--version") {
	fs.writeFileSync(${JSON.stringify(reached)}, "");
	// Waits, 10 ms at a time, until the test releases the probe.
	while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	process.stdout.write("Version: 2.5.15\\n");
	process.exit(0);
}
${answersBiomeCheck({ write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const first = path.join(dir, "first.ts");
			const second = path.join(dir, "second.ts");
			const content = "export const v:number=1\n";
			await Bun.write(first, content);
			await Bun.write(second, content);
			const owner = client(command).format(first, content);
			// Polls every 10 ms until the first format's probe runs.
			while (!fs.existsSync(reached)) await Bun.sleep(10);
			const controller = new AbortController();
			const waiting = client(command).format(second, content, controller.signal);
			// Gives the second format 100 ms to reach its wait on that probe before its caller aborts.
			await Bun.sleep(100);
			controller.abort();
			const outcome = await settleWithin(waiting, 2_000);
			fs.writeFileSync(release, "");
			expect({ status: outcome.status, owner: await owner, second: fs.readFileSync(second, "utf8") }).toEqual({
				status: "rejected",
				owner: "export const v: number = 1\n",
				second: content,
			});
		},
	);

	stdinTest(
		"keys the command's file as the launch runs it, so a command path with `..` after a link, absolute or relative to the client's directory, names the file the system resolves",
		async () => {
			fs.mkdirSync(path.join(dir, "sub", "inner"), { recursive: true });
			fs.symlinkSync(path.join("sub", "inner"), path.join(dir, "link"));
			const runs = path.join(dir, "dotdot.runs");
			writeFakeExecutable(
				path.join(dir, "sub"),
				"biome-dotdot",
				`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const content = "export const v:number=1\n";
			for (const command of [`${dir}/link/../biome-dotdot`, "link/../biome-dotdot"]) {
				expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(
					"export const v: number = 1\n",
				);
			}
			// The second command runs the same file, so its format takes the first one's version answer.
			expect((await Bun.file(runs).text()).trim().split("\n")).toEqual([
				"--version",
				"check",
				"format",
				"check",
				"check",
				"format",
				"check",
			]);
		},
	);

	stdinTest(
		"gives every run of a format through standard input the environment OMP had as it began, so a change to OMP's environment during the format reaches none of them",
		async () => {
			const signals = path.join(dir, "signals");
			await fsp.mkdir(signals);
			const seen = path.join(signals, "env.seen");
			const reached = path.join(signals, "env.reached");
			const changed = path.join(signals, "env.changed");
			const command = writeFakeExecutable(
				dir,
				"biome-env-change",
				`const fs = require("node:fs");
const check = process.argv.includes("--reporter=json") && !process.argv.includes("--write");
fs.appendFileSync(${JSON.stringify(seen)}, (check ? "check" : process.argv[2]) + " " + process.env.BIOME_CONFIG_PATH + "\\n");
if (check && !fs.existsSync(${JSON.stringify(reached)})) {
	fs.writeFileSync(${JSON.stringify(reached)}, "");
	// Waits, 10 ms at a time, until the test has changed OMP's environment.
	while (!fs.existsSync(${JSON.stringify(changed)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			const before = Bun.env.BIOME_CONFIG_PATH;
			Bun.env.BIOME_CONFIG_PATH = "first.json";
			try {
				await Bun.write(target, content);
				const formatting = client(command).format(target, content);
				// Polls every 10 ms until the first check runs; the stand-in waits there for the change below.
				while (!fs.existsSync(reached)) await Bun.sleep(10);
				Bun.env.BIOME_CONFIG_PATH = "second.json";
				fs.writeFileSync(changed, "");
				expect(await formatting).toBe("export const v: number = 1\n");
			} finally {
				if (before === undefined) delete Bun.env.BIOME_CONFIG_PATH;
				else Bun.env.BIOME_CONFIG_PATH = before;
			}
			expect((await Bun.file(seen).text()).trim().split("\n")).toEqual(
				["--version", "check", "format", "check"].map(run => `${run} first.json`),
			);
		},
	);

	test("formats as the base did, with `format --write`, when Biome's output of standard input loses or changes a character other than ASCII layout, turns a no-break space into a space, or is empty", async () => {
		// The stand-ins print what Biome 1.9.4-2.2.7 (drops a zero-width joiner and what follows it in its cluster),
		// 1.9.4-2.5.0 (a control character as U+FFFD) and 2.4.0 (nothing, exit 0) print for content on standard input,
		// an output that drops a control character, which the check counts as kept text too, and what every release
		// prints for a no-break space between tokens, which `format --write` turns into a space too.
		const cases = [
			{
				name: "biome-drops-joiner",
				script: `x.replace(/\\u200D\\u{1F4BB}/u, "")`,
				content: "export const t = `\u{1F469}\u200D\u{1F4BB}`\n",
			},
			{
				name: "biome-replaces-control",
				script: `x.replace("\\x1b", "\\uFFFD")`,
				content: "export const t = `\x1b[2J`\n",
			},
			{
				name: "biome-drops-control",
				script: `x.replace("\\x1b", "")`,
				content: "export const t = `\x1b[2J`\n",
			},
			{ name: "biome-prints-nothing", script: `""`, content: "export const t = 1\n" },
			{
				name: "biome-turns-no-break-space-into-space",
				script: `x.replace("\\u00A0", " ")`,
				content: "export const\u00A0t = 1\n",
			},
		];
		const results: string[] = [];
		for (const { name, script, content } of cases) {
			const command = writeFakeExecutable(
				dir,
				name,
				`${answersBiomeProbes("2.5.15", { write: true })}const x = require("node:fs").readFileSync(0, "utf8").replace(/\\n$/, ";\\n");\nprocess.stdout.write(${script});\n`,
			);
			results.push(await formatWritten(client(command), path.join(dir, "example.ts"), content));
		}
		expect(results).toEqual(cases.map(({ content }) => content + WRITE_MARK));
	});

	stdinTest(
		"takes Biome's output that keeps every character other than ASCII layout, an empty format of blank content included",
		async () => {
			const command = writeFakeExecutable(
				dir,
				"biome-layout",
				`${answersBiomeProbes()}const x = require("node:fs").readFileSync(0, "utf8");\nprocess.stdout.write(x.trim() === "" ? "" : x.replace(/[ \\t]*=[ \\t]*/, " = ").replace(/;?\\r?\\n$/, ";\\n"));\n`,
			);
			const formatted = [
				await formatWritten(
					client(command),
					path.join(dir, "example.ts"),
					"export const t=`\u{1F469}\u200D\u{1F4BB} \x1b \u00E9`\r\n",
				),
				await formatWritten(client(command), path.join(dir, "example.ts"), "\n\t\n"),
			];
			expect(formatted).toEqual(["export const t = `\u{1F469}\u200D\u{1F4BB} \x1b \u00E9`;\n", ""]);
		},
	);

	test.skipIf(repoBiome === null)(
		"formats content with a byte-order mark with a real Biome as the base did: `format --write` formats the file, and the file read back has no mark",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const target = path.join(dir, "example.ts");
			await Bun.write(target, "\uFEFFexport const v:number=1\n");
			expect(await client(repoBiome!).format(target, "\uFEFFexport const v:number=1\n")).toBe(
				"export const v: number = 1;\n",
			);
		},
		20_000,
	);

	test("returns the original content when Biome fails, through standard input and with the base's `format --write`", async () => {
		const command = writeFakeExecutable(dir, "biome-failure", `${answersBiomeProbes()}process.exit(1);\n`);
		const content = "export const value = 1;\n";
		expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(content);
	});

	stdinTest(
		"formats as the base did, with `format --write`, when the read of Biome's output of standard input fails part way",
		async () => {
			const runs = path.join(dir, "format-read.runs");
			const command = writeFakeExecutable(
				dir,
				"biome-format",
				`${recordsRun(runs)}${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const wait = ptree.ChildProcess.prototype.wait;
			let failed = false;
			spyOn(ptree.ChildProcess.prototype, "wait").mockImplementation(async function (
				this: ptree.ChildProcess,
				options?: ptree.WaitOptions,
			) {
				const result = await wait.call(this, options);
				// The read of the format of standard input alone fails, once: its output is the format, which only that
				// run prints. As a pipe read that fails part way reports it: the bytes read before the failure, and the
				// failure.
				if (failed || !result.stdout.startsWith("export const v: number = 1")) return result;
				failed = true;
				return { ...result, stdout: result.stdout.slice(0, 10), outputError: new Error("read failed") };
			});
			const content = "export const v:number=1\n";
			expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(content + WRITE_MARK);
			expect({ failed, runs: (await Bun.file(runs).text()).trim().split("\n") }).toEqual({
				failed: true,
				runs: ["--version", "check", "format", "write"],
			});
		},
	);

	stdinTest(
		"formats as the base did, with `format --write`, when the read of Biome's check of the file fails part way",
		async () => {
			const command = writeFakeExecutable(
				dir,
				"biome-format-check-read",
				`${answersBiomeProbes("2.5.15", { write: true })}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const wait = ptree.ChildProcess.prototype.wait;
			let failed = false;
			spyOn(ptree.ChildProcess.prototype, "wait").mockImplementation(async function (
				this: ptree.ChildProcess,
				options?: ptree.WaitOptions,
			) {
				const result = await wait.call(this, options);
				// The read of the check alone fails after its whole report arrived, so the failure alone, and not a
				// report cut short, sends the format to the base's way.
				if (failed || !result.stdout.startsWith("{")) return result;
				JSON.parse(result.stdout);
				failed = true;
				return { ...result, outputError: new Error("read failed") };
			});
			const content = "export const v:number=1\n";
			expect(await formatWritten(client(command), path.join(dir, "example.ts"), content)).toBe(content + WRITE_MARK);
			expect(failed).toBe(true);
		},
	);

	stdinTest(
		"keeps Biome's own logs out of the formatted content, whatever log level the arguments or environment set: a log option in the arguments sends the format to the base's `format --write`, which writes the file",
		async () => {
			const command = writeFakeExecutable(dir, "biome-logging", LOGGING_BIOME("format"));
			const withArgs = (args: string[]) =>
				new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
					dir,
				);
			const target = path.join(dir, "example.ts");
			const content = "export const v:number=1\n";
			const formatted = [
				await formatWritten(withArgs(["--log-level=info", "--log-kind=json"]), target, content),
				await formatWritten(withArgs(["--log-level", "debug"]), target, content),
			];
			const level = process.env.BIOME_LOG_LEVEL;
			process.env.BIOME_LOG_LEVEL = "info";
			try {
				formatted.push(await formatWritten(withArgs([]), target, content));
			} finally {
				if (level === undefined) delete process.env.BIOME_LOG_LEVEL;
				else process.env.BIOME_LOG_LEVEL = level;
			}
			expect(formatted).toEqual([content + WRITE_MARK, content + WRITE_MARK, "export const v: number = 1\n"]);
		},
	);

	test.skipIf(repoBiome === null)(
		"keeps stock Biome's logs out of both the formatted content and an unrelated file",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			await Bun.write(path.join(dir, "example.ts"), "export const v:number=1\n");
			const sibling = path.join(dir, "sibling.ts");
			const siblingContent = "export const untouched=1\n";
			await Bun.write(sibling, siblingContent);
			const logging = new BiomeClient(
				{
					command: "biome",
					args: ["--log-level=info", "--log-kind=json"],
					fileTypes: [".ts"],
					rootMarkers: [],
					resolvedCommand: repoBiome!,
				},
				dir,
			);
			const target = path.join(dir, "example.ts");
			const input = "export const v:number=1\n";
			const inPlace = await withEnv({ BIOME_LOG_FILE: sibling }, () => formatWritten(logging, target, input));
			const stdin = await withEnv({ BIOME_LOG_LEVEL: "info" }, () =>
				formatWritten(client(repoBiome!), target, input),
			);
			expect([inPlace, stdin]).toEqual(Array(2).fill("export const v: number = 1;\n"));
			expect(await Bun.file(sibling).text()).toBe(siblingContent);
		},
		20_000,
	);

	test("a help option in the server's arguments sends the format to the base's `format --write`, where Biome prints its usage text and writes nothing, so the content stays as written", async () => {
		const command = writeFakeExecutable(dir, "biome-help", HELP_BIOME("format"));
		const withArgs = (args: string[]) =>
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
		const target = path.join(dir, "example.ts");
		const formatted: string[] = [];
		for (const args of [["--help"], ["-h"], ["-hV"], ["--help=true"], ["--indent-width=2", "--help"]]) {
			formatted.push(await formatWritten(withArgs(args), target, "export const v:number=1\n"));
		}
		expect(formatted).toEqual(Array(5).fill("export const v:number=1\n"));
	});

	test.skipIf(repoBiome === null)(
		"a help option in the server's arguments sends a real Biome's format to the base's `format --write`, which prints the usage text and writes nothing",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			await Bun.write(path.join(dir, "example.ts"), "export const v:number=1\n");
			const formatted: string[] = [];
			for (const args of [["--help"], ["-hV"]]) {
				const helping = new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				);
				formatted.push(await formatWritten(helping, path.join(dir, "example.ts"), "export const v:number=1\n"));
			}
			expect(formatted).toEqual(Array(2).fill("export const v:number=1\n"));
		},
		20_000,
	);

	stdinTest(
		"a format the time limit ends, through standard input and then with the base's `format --write`, leaves the file as its caller wrote it",
		async () => {
			const target = path.join(dir, "example.json");
			const reached = path.join(dir, "content-run");
			const runs = path.join(dir, "runs");
			const content = '{"original":true}\n';
			fs.writeFileSync(target, content);
			const { command } = writeRecordedFake(
				"biome-format-hang",
				`${IGNORE_TERM}${recordsRun(runs)}${recordsContent(reached)}${HANG}`,
			);

			const outcome = await settleWithin(client(command, { timeoutMs: 3_000 }).format(target, content), 30_000);

			expect(outcome).toEqual({ status: "fulfilled", value: content });
			expect(fs.readFileSync(target, "utf8")).toBe(content);
			expect(fs.readFileSync(reached, "utf8")).toBe(content);
			expect((await Bun.file(runs).text()).trim().split("\n")).toEqual(["format", "write"]);
		},
		60_000,
	);

	test.skipIf(process.platform === "win32")(
		"a format whose Biome fails part way returns the content, with the file as the base's `format --write` left it",
		async () => {
			const target = path.join(dir, "example.json");
			const reached = path.join(dir, "content-run");
			const content = '{"original":true}\n';
			fs.writeFileSync(target, content);
			const { command } = writeRecordedFake(
				"biome-format-then-fail",
				`${recordsContent(reached)}${emitFormatted('{"formatter":true}\n')}process.exit(3);\n`,
			);

			expect(await client(command).format(target, content)).toBe(content);
			expect(fs.readFileSync(target, "utf8")).toBe('{"formatter":true}\n');
			expect(fs.readFileSync(reached, "utf8")).toBe(content);
		},
	);

	test("a format whose Biome fails does not overwrite a write made while it ran", async () => {
		const target = path.join(dir, "example.json");
		const ready = path.join(dir, "formatter-ready");
		const go = path.join(dir, "formatter-go");
		fs.writeFileSync(target, '{"first":true}\n');
		const { command } = writeRecordedFake(
			"biome-format-wait-fail",
			`${recordsContent(path.join(dir, "content-run"))}${emitFormatted('{"formatter":true}\n')}${touch(ready)}setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(go)})) process.exit(3); }, 10);\n`,
		);
		const formatting = client(command).format(target, '{"first":true}\n');
		expect(await waitUntil(() => fs.existsSync(ready), 10_000)).toBe(true);

		fs.writeFileSync(target, '{"newer":true}\n');
		fs.writeFileSync(go, "");
		const outcome = await settleWithin(formatting, 10_000);

		expect(outcome).toEqual({ status: "fulfilled", value: '{"first":true}\n' });
		expect(fs.readFileSync(target, "utf8")).toBe('{"newer":true}\n');
	}, 40_000);

	test("a format its caller aborts does not overwrite a write made after the abort", async () => {
		const target = path.join(dir, "example.json");
		const ready = path.join(dir, "formatter-ready");
		fs.writeFileSync(target, '{"first":true}\n');
		const { command } = writeRecordedFake(
			"biome-format-then-hang",
			`${recordsContent(path.join(dir, "content-run"))}${emitFormatted('{"formatter":true}\n')}${touch(ready)}${HANG}`,
		);
		const controller = new AbortController();
		const formatting = client(command).format(target, '{"first":true}\n', controller.signal);
		formatting.catch(() => {});
		expect(await waitUntil(() => fs.existsSync(ready), 10_000)).toBe(true);

		controller.abort(new Error("the caller ended"));
		// The caller has moved on: the file is its own again.
		fs.writeFileSync(target, '{"second":true}\n');
		const outcome = await settleWithin(formatting, 10_000);

		expect(outcome.status).toBe("rejected");
		expect(fs.readFileSync(target, "utf8")).toBe('{"second":true}\n');
	}, 40_000);

	test("a format whose caller already aborted writes nothing, starts nothing and rejects", async () => {
		const target = path.join(dir, "never-written.ts");
		const { command, pidFile } = writeRecordedFake("biome-format-aborted", "");

		const outcome = await settleWithin(
			client(command).format(target, "export const value = 1;\n", AbortSignal.abort(new Error("the caller ended"))),
			10_000,
		);

		expect(outcome.status).toBe("rejected");
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.existsSync(pidFile)).toBe(false);
	});

	test("a relative path names the file under the client's directory, not the process's", async () => {
		const name = `relative-${path.basename(dir)}.ts`;
		const stray = path.resolve(name);
		const command = writeFakeExecutable(
			dir,
			"biome-relative",
			`${answersBiomeProbes()}const fs = require("node:fs");
const format = text => text.replace(":number=", ": number = ");
const args = process.argv.slice(2);
if (args.some(arg => arg.startsWith("--stdin-file-path="))) {
	if (args.at(-1) !== ${JSON.stringify(`--stdin-file-path=${path.join(dir, name)}`)}) process.exit(7);
	process.stdout.write(format(fs.readFileSync(0, "utf8")));
} else {
	fs.writeFileSync(args.at(-1), format(fs.readFileSync(args.at(-1), "utf8")));
}
`,
		);
		try {
			// The file holds the content, so Biome formats it through standard input; then it does not, so the base's
			// `format --write` writes the content and formats the file.
			await Bun.write(path.join(dir, name), "export const v:number=1\n");
			const formatted = [await client(command).format(name, "export const v:number=1\n")];
			fs.rmSync(path.join(dir, name));
			formatted.push(await client(command).format(name, "export const v:number=1\n"));
			expect(formatted).toEqual(Array(2).fill("export const v: number = 1\n"));
			expect(fs.existsSync(stray)).toBe(false);
		} finally {
			fs.rmSync(stray, { force: true });
		}
	});

	test.skipIf(repoBiome === null)("honors config includes with a real Biome", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**/*.ts"] } }),
		);
		const results: string[] = [];
		for (const file of ["src/configured.ts", "excluded/excluded.ts"]) {
			await Bun.write(path.join(dir, file), "export const v:number=1\n");
			results.push(await client(repoBiome!).format(path.join(dir, file), "export const v:number=1\n"));
		}
		expect(results).toEqual(["export const v: number = 1;\n", "export const v:number=1\n"]);
	});

	stdinTest(
		"runs one `biome --version` for the formats that start together on a command's file, and each takes its answer",
		async () => {
			const runs = path.join(dir, "runs");
			const command = writeFakeExecutable(
				dir,
				"biome-together",
				`${recordsRun(runs)}${answersBiomeProbes()}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const content = "export const v:number=1\n";
			const targets = ["a.ts", "b.ts", "c.ts"].map(name => path.join(dir, name));
			for (const target of targets) await Bun.write(target, content);
			const formatting = client(command);
			const formatted = await Promise.all(targets.map(target => formatting.format(target, content)));
			const recorded = (await Bun.file(runs).text()).trim().split("\n");
			expect({ formatted, versions: recorded.filter(run => run === "--version").length }).toEqual({
				formatted: Array(3).fill("export const v: number = 1\n"),
				versions: 1,
			});
		},
	);

	test.skipIf(repoBiome === null)(
		"formats with a real Biome as the base did, with `format --write`, content the file does not hold, whitespace a format of standard input fails the output check on, and a file Biome formats despite its parse error",
		async () => {
			const target = path.join(dir, "example.ts");
			const results: Record<string, { formatted: string; file: string }> = {};
			for (const [name, config, before, content] of [
				["a file holding other content", {}, "const stale = 1;\n", "const  fresh= 2\n"],
				["a no-break space between tokens", {}, undefined, "const\u00A0x=1\n"],
				["a form feed between statements", {}, undefined, "const x=1;\fconst y=2\n"],
				["a line separator between statements", {}, undefined, "const x=1\u2028const y=2\n"],
				[
					"a parse error with format on errors",
					{ formatter: { formatWithErrors: true } },
					undefined,
					"const  a= 1\nconst broken = ;\n",
				],
			] as const) {
				await Bun.write(path.join(dir, "biome.json"), JSON.stringify(config));
				// The file holds `before` when given, else the content, as the write-through wrote it.
				await Bun.write(target, before ?? content);
				results[name] = {
					formatted: await client(repoBiome!).format(target, content),
					file: await Bun.file(target).text(),
				};
			}
			expect(results).toEqual({
				"a file holding other content": { formatted: "const fresh = 2;\n", file: "const fresh = 2;\n" },
				"a no-break space between tokens": { formatted: "const x = 1;\n", file: "const x = 1;\n" },
				"a form feed between statements": {
					formatted: "const x = 1;\nconst y = 2;\n",
					file: "const x = 1;\nconst y = 2;\n",
				},
				"a line separator between statements": {
					formatted: "const x = 1;\nconst y = 2;\n",
					file: "const x = 1;\nconst y = 2;\n",
				},
				// Biome writes the format and exits non-zero for the parse error, so the base's format returned the
				// content as written while the file holds Biome's format.
				"a parse error with format on errors": {
					formatted: "const  a= 1\nconst broken = ;\n",
					file: "const a = 1;\nconst broken = ;\n",
				},
			});
		},
		30_000,
	);
});

describe("BiomeClient lint", () => {
	test("passes the server's arguments to `biome lint` as the base did, log and help options included", async () => {
		const argvFile = path.join(dir, "lint-argv.jsonl");
		const command = writeFakeExecutable(
			dir,
			"biome-lint-argv",
			`require("node:fs").appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n${PRINT_REPORT}`,
		);
		const target = fs.realpathSync(await writeTarget());
		const configured = [["--log-level=info"], ["--log-level", "debug"], ["--help"], ["--max-diagnostics=5", "-hV"]];
		for (const args of configured) {
			const linting = new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
			try {
				await linting.lint(target);
			} finally {
				await linting.dispose();
			}
		}
		const argv = fs
			.readFileSync(argvFile, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(argv).toEqual(
			configured.map(args => ["lint", "--reporter=json", "--no-errors-on-unmatched", "--verbose", ...args, target]),
		);
	});

	test("a request whose target read finishes after a newer request's scan started cannot cancel it", async () => {
		const started = path.join(dir, "started");
		const release = path.join(dir, "release");
		const log = path.join(dir, "attempts");
		const command = writeFakeExecutable(
			dir,
			"biome-request-order",
			`
const fs = require("node:fs");
const target = process.argv.at(-1);
const content = fs.readFileSync(target, "utf8").trim();
fs.appendFileSync(${JSON.stringify(log)}, content + "\\n");
fs.writeFileSync(${JSON.stringify(started)}, "started");
while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
console.log(JSON.stringify({diagnostics:[{message:content, severity:"error", category:"lint/test",
	location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
process.exit(1);
`,
		);
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "x\n");
		const biome = client(command);
		const realFile = Bun.file.bind(Bun);
		const staleRead = Promise.withResolvers<void>();
		const finishStaleRead = Promise.withResolvers<void>();
		let held = false;
		// Hold the first request's bytes until the newer request starts its native scan.
		const fileSpy = spyOn(Bun, "file").mockImplementation((source, options) => {
			const file = realFile(source as string, options);
			if (held || String(source) !== target) return file;
			held = true;
			const bytes = file.arrayBuffer();
			file.arrayBuffer = async () => {
				const read = await bytes;
				staleRead.resolve();
				await finishStaleRead.promise;
				return read;
			};
			return file;
		});
		try {
			const stale = biome.lint(target).then(
				() => "completed",
				error => String(error),
			);
			await staleRead.promise;
			await Bun.write(target, "y\n");
			const latest = biome.lint(target).then(
				diagnostics => diagnostics.map(diagnostic => diagnostic.message),
				error => String(error),
			);
			// The real child publishes readiness through the filesystem; fake timers cannot drive it.
			const deadline = Date.now() + 5_000;
			while (!(await Bun.file(started).exists())) {
				if (Date.now() > deadline) throw new Error(`Fixture did not create ${started}`);
				await Bun.sleep(10);
			}
			finishStaleRead.resolve();
			const staleOutcome = await stale;
			await Bun.write(release, "release");
			expect({
				stale: staleOutcome,
				latest: await latest,
				attempts: (await Bun.file(log).text()).trim().split("\n"),
			}).toEqual({
				stale: expect.stringMatching(/superseded by a newer target state/),
				latest: ["y"],
				attempts: ["y"],
			});
		} finally {
			finishStaleRead.resolve();
			await Bun.write(release, "release");
			fileSpy.mockRestore();
			await biome.dispose();
		}
	}, 10_000);

	test("a lint runs in OMP's environment as Biome starts, `BIOME_CONFIG_PATH` included, not as the request was made", async () => {
		const started = path.join(dir, "started");
		const release = path.join(dir, "release");
		// Reports the configuration its environment names; its lint of `first.ts` holds the one native scan until the
		// test releases it, so the lint of `second.ts` waits.
		const command = writeFakeExecutable(
			dir,
			"biome-lint-env",
			`
const fs = require("node:fs");
const target = process.argv.at(-1);
if (target.endsWith("first.ts")) {
	fs.writeFileSync(${JSON.stringify(started)}, "started");
	while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
}
console.log(JSON.stringify({diagnostics:[{message:process.env.BIOME_CONFIG_PATH ?? "unset", severity:"error",
	category:"lint/test", location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
process.exit(1);
`,
		);
		const first = await writeTarget("first.ts");
		const second = await writeTarget("second.ts");
		const biome = client(command);
		const before = Bun.env.BIOME_CONFIG_PATH;
		Bun.env.BIOME_CONFIG_PATH = "at-request.json";
		try {
			const holding = biome.lint(first);
			// The real child publishes readiness through the filesystem; fake timers cannot drive it.
			expect(await waitUntil(() => fs.existsSync(started), 5_000)).toBe(true);
			const waiting = biome.lint(second);
			Bun.env.BIOME_CONFIG_PATH = "at-spawn.json";
			await Bun.write(release, "release");
			expect({
				first: (await holding).map(diagnostic => diagnostic.message),
				second: (await waiting).map(diagnostic => diagnostic.message),
			}).toEqual({ first: ["at-request.json"], second: ["at-spawn.json"] });
		} finally {
			await Bun.write(release, "release");
			if (before === undefined) delete Bun.env.BIOME_CONFIG_PATH;
			else Bun.env.BIOME_CONFIG_PATH = before;
			await biome.dispose();
		}
	}, 10_000);

	test("cancels a hung Biome process when diagnostics are aborted", async () => {
		const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
		const target = await writeTarget();
		const started = Date.now();
		await expect(client(command).lint(target, AbortSignal.timeout(50))).rejects.toBeDefined();
		expect(Date.now() - started).toBeLessThan(2_000);
	}, 5_000);

	test.each([
		{ name: "missing", output: "" },
		{ name: "malformed", output: "{broken" },
	])("retains CLI stderr when an exit-1 $name report is unusable", async ({ output }) => {
		const target = path.join(dir, "unusable.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-unusable-report",
			`
process.stdout.write(${JSON.stringify(output)});
process.stderr.write("  Invalid configuration:\\n\\tunknown field badOption\\n");
process.exit(1);
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow("badOption");
		} finally {
			await biome.dispose();
		}
	});

	test("retains CLI stderr when a report uses an unrecognized severity", async () => {
		const target = path.join(dir, "severity.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-unknown-severity",
			`
const target = process.argv.at(-1);
process.stdout.write(JSON.stringify({ diagnostics: [{ message: "drift", severity: "bogus", location: { path: target, start: { line: 1, column: 1 } } }] }));
process.stderr.write("schema version mismatch\\n");
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(
				/unrecognized diagnostic severity: bogus.*schema version mismatch/,
			);
		} finally {
			await biome.dispose();
		}
	});

	test.skipIf(repoBiome === null)("maps Biome 2.x --reporter=json diagnostics to 0-indexed LSP ranges", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
		);
		await Bun.write(path.join(dir, "lint-me.ts"), "const x: number = 1;\nif (x == 2) {\n}\n");
		await Bun.write(path.join(dir, "clean.ts"), "export const value = 1;\n");

		const diagnostics = await client(repoBiome!).lint(path.join(dir, "lint-me.ts"));
		expect(diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals")).toMatchObject({
			source: "biome",
			severity: 1,
			message: expect.stringContaining("=="),
			range: { start: { line: 1, character: 6 }, end: { line: 1, character: 8 } },
		});
		expect(await client(repoBiome!).lint(path.join(dir, "clean.ts"))).toEqual([]);
	});

	test.skipIf(repoBiome === null)(
		"ignores excluded files but reports included findings with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { includes: ["**", "!excluded/**"] },
				}),
			);
			const excludedTarget = path.join(dir, "excluded", "lint-me.ts");
			const includedTarget = path.join(dir, "included", "lint-me.ts");
			const content = "const x: number = 1;\nif (x == 2) {\n}\n";
			await Bun.write(excludedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(excludedTarget)).resolves.toEqual([]);
				const diagnostics = await biome.lint(includedTarget);
				expect(diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals")).toBeDefined();
			} finally {
				await biome.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"reports a file type Biome cannot handle as incomplete with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const target = path.join(dir, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(target)).rejects.toThrow(
					/unsupported file type: Biome could not determine the language/,
				);
			} finally {
				await biome.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores an unknown file type Biome is configured to ignore with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { ignoreUnknown: true },
				}),
			);
			const target = path.join(dir, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(target)).resolves.toEqual([]);
			} finally {
				await biome.dispose();
			}
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores a Biome-protected file but reports included findings with a real Biome",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const protectedTarget = path.join(dir, "package-lock.json");
			const includedTarget = path.join(dir, "included.json");
			const content = '{"a":1,"a":2}\n';
			await Bun.write(protectedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = client(repoBiome!);
			try {
				await expect(biome.lint(protectedTarget)).resolves.toEqual([]);
				const diagnostics = await biome.lint(includedTarget);
				expect(diagnostics.find(d => d.code === "lint/suspicious/noDuplicateObjectKeys")).toBeDefined();
			} finally {
				await biome.dispose();
			}
		},
	);

	test.each([
		{
			name: "a foreign-target finding",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "error",
				message: "Use strict equality",
				location: { path: "other.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 3 } },
			},
			reason: /no diagnostics attributable to the requested target.*native diagnostic context/,
		},
		{
			name: "a target finding without a start",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "error",
				message: "Use strict equality",
				location: { path: "target.ts", end: { line: 1, column: 3 } },
			},
			reason: /unusable diagnostic location.*native diagnostic context/,
		},
		{
			name: "a target finding with an invalid severity",
			finding: {
				category: "lint/suspicious/noDoubleEquals",
				severity: "bogus",
				message: "Use strict equality",
				location: { path: "target.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 3 } },
			},
			reason: /unrecognized diagnostic severity: bogus.*native diagnostic context/,
		},
		{
			name: "a target missing-handler diagnostic",
			finding: {
				category: "files/missingHandler",
				severity: "warning",
				message: "Biome could not determine the language of the file.",
				location: { path: "target.ts", start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
			},
			reason: /unsupported file type: Biome could not determine the language.*native diagnostic context/,
		},
	])("does not let a protection note hide $name", async ({ finding, reason }) => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-mixed",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}, ${JSON.stringify(finding)}]
}));
process.stderr.write("native diagnostic context\\n");
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(reason);
		} finally {
			await biome.dispose();
		}
	});

	test("returns a located target error alongside a protection note", async () => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-finding",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}, {
		category: "lint/suspicious/noDoubleEquals", severity: "error", message: "Use strict equality",
		location: { path: target, start: { line: 2, column: 3 }, end: { line: 2, column: 5 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			expect(await biome.lint(target)).toEqual([
				{
					range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
					severity: 1,
					source: "biome",
					code: "lint/suspicious/noDoubleEquals",
					message: "Use strict equality",
				},
			]);
		} finally {
			await biome.dispose();
		}
	});

	test("keeps a located project info diagnostic when no files were processed", async () => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-located-project",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Located project information",
		location: { path: target, start: { line: 2, column: 3 }, end: { line: 2, column: 5 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			expect(await biome.lint(target)).toEqual([
				{
					range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
					severity: 3,
					source: "biome",
					code: "project",
					message: "Located project information",
				},
			]);
		} finally {
			await biome.dispose();
		}
	});

	test.each([
		{ name: "missing", summary: undefined },
		{ name: "changed-file", summary: { changed: 1, unchanged: 0 } },
		{ name: "unchanged-file", summary: { changed: 0, unchanged: 1 } },
	])("rejects a protection-shaped note with a $name summary", async ({ summary }) => {
		const target = path.join(dir, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const command = writeFakeExecutable(
			dir,
			"biome-protected-summary",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: ${JSON.stringify(summary)},
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}]
}));
`,
		);
		const biome = client(command);
		try {
			await expect(biome.lint(target)).rejects.toThrow(/unusable diagnostic location/);
		} finally {
			await biome.dispose();
		}
	});
});

describe.skipIf(process.platform === "win32")("BiomeClient bounds on the Biome process tree", () => {
	test("an aborted lint ends every process Biome started, the wrapper's child included", async () => {
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-hang", HANG);
		const controller = new AbortController();
		const linting = client(command).lint(await writeTarget(), controller.signal);
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);

		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(linting, 10_000);

		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		expect(outcome.status).toBe("rejected");
	}, 40_000);

	test("an aborted lint ends a process Biome started whose parent already exited", async () => {
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-orphaning-hang", HANG, {
			orphan: true,
		});
		const controller = new AbortController();
		const linting = client(command).lint(await writeTarget(), controller.signal);
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);
		expect(await waitUntil(() => !isRunning(wrapper), 10_000)).toBe(true);

		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(linting, 10_000);

		expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
		expect(outcome.status).toBe("rejected");
	}, 40_000);

	test("the runner's timeout ends a lint whose caller never aborts, and the lint fails", async () => {
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-timeout", PRINT_REPORT + HANG);
		const linting = client(command, { timeoutMs: 4_000 }).lint(await writeTarget());
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);

		const outcome = await settleWithin(linting, 15_000);

		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: expect.stringContaining("time limit") }),
		});
	}, 40_000);

	test("a lint whose caller grants a longer budget than the runner's own runs to that budget", async () => {
		const { command } = writeRecordedFake("biome-slow", `setTimeout(() => {\n${PRINT_REPORT}}, 2_500);\n`);
		const linting = client(command, { timeoutMs: 1_000 }).lint(await writeTarget(), undefined, 8_000);

		const outcome = await settleWithin(linting, 15_000);

		expect(outcome).toMatchObject({ status: "fulfilled", value: [{ message: "stand-in diagnostic" }] });
	}, 40_000);

	test("a run whose CLI exits while a process it started lives on leaves no process behind", async () => {
		const childScript = path.join(dir, "straggler.child.js");
		const childPidFile = path.join(dir, "straggler.child.pid");
		pidFiles.push(childPidFile);
		fs.writeFileSync(childScript, HANG);
		// The CLI records its child's pid itself: a kill can come before the child runs any code of its own.
		const { command } = writeRecordedFake(
			"biome-straggler",
			`const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
child.unref();
`,
		);

		const outcome = await settleWithin(runLinterCli(command, [], dir, undefined, { timeoutMs: 3_000 }), 15_000);
		const child = await waitForPid(childPidFile, 0);

		expect(outcome.status).toBe("fulfilled");
		expect(await waitUntil(() => !isRunning(child), 1_000)).toBe(true);
	}, 40_000);

	test("the runner's timeout ends a format whose Biome never exits, keeping the content", async () => {
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-format", HANG);
		const content = "export const value = 1;\n";
		const formatting = client(command, { timeoutMs: 4_000 }).format(path.join(dir, "example.ts"), content);
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);

		const outcome = await settleWithin(formatting, 15_000);

		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		expect(outcome).toEqual({ status: "fulfilled", value: content });
	}, 40_000);

	test("the exit of the process that runs the lint ends Biome's tree", async () => {
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-exit", HANG);
		const host = path.join(dir, "exit-mid-lint.ts");
		fs.writeFileSync(
			host,
			`import * as fs from "node:fs";
import { BiomeClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-client"))};
const [command, target, cwd, childPidFile] = process.argv.slice(2);
void new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, cwd).lint(target);
while (!/^[0-9]+$/.test(fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8") : "")) await Bun.sleep(25);
process.exit(0);
`,
		);
		const run = Bun.spawn([process.execPath, host, command, await writeTarget(), dir, childPidFile], {
			stdout: "ignore",
			stderr: "pipe",
		});
		const exit = await settleWithin(run.exited, 20_000);
		if (exit.status === "pending") run.kill("SIGKILL");
		const stderr = await new Response(run.stderr).text();
		const child = await waitForPid(childPidFile, 0);
		const wrapper = await waitForPid(wrapperPidFile, 0);

		expect(exit, stderr).toEqual({ status: "fulfilled", value: 0 });
		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
	}, 40_000);

	test.skipIf(process.platform !== "linux")(
		"a Biome tree that outgrows the memory cap is ended, and the lint fails with one warning",
		async () => {
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
				"biome-wrapped-allocate",
				PRINT_REPORT + ALLOCATE,
			);
			const linting = client(command, { maxRssBytes: 256 * MiB }).lint(await writeTarget());
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);

			const outcome = await settleWithin(linting, 20_000);

			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("memory cap") }),
			});
			const biomeWarnings = warn.mock.calls.map(([message]) => String(message)).filter(m => m.startsWith("Biome"));
			expect(biomeWarnings).toEqual([expect.stringContaining("memory cap")]);
		},
		40_000,
	);

	test.skipIf(process.platform !== "linux")(
		"a process the CLI orphans before the memory watch first looks still counts toward the cap",
		async () => {
			const childScript = path.join(dir, "orphan.child.js");
			const childPidFile = path.join(dir, "orphan.child.pid");
			pidFiles.push(childPidFile);
			fs.writeFileSync(
				childScript,
				"const held = Buffer.alloc(140 * 1024 * 1024, 1);\nsetInterval(() => held[0]++, 60_000);\n",
			);
			// A shell backgrounds the child, records its pid and exits at once: the child is orphaned within a
			// millisecond or so.
			const command = path.join(dir, "biome-orphaning.sh");
			fs.writeFileSync(
				command,
				`#!/bin/sh\n'${process.execPath}' '${childScript}' &\necho $! > '${childPidFile}'\nexit 0\n`,
			);
			fs.chmodSync(command, 0o755);

			const result = await runLinterCli(command, [], dir, undefined, { maxRssBytes: 128 * MiB, timeoutMs: 10_000 });
			const child = await waitForPid(childPidFile, 0);

			expect(result.exceeded).toBe("memory");
			expect(await waitUntil(() => !isRunning(child), 1_000)).toBe(true);
		},
		40_000,
	);
});

describe.skipIf(process.platform !== "linux")("BiomeClient ends every process of Biome's tree", () => {
	/** A stand-in that starts a child in a new session (the child leaves the run's process group) and waits for it. */
	function writeNewSessionBiome(name: string): { command: string; childPidFile: string } {
		const childScript = path.join(dir, `${name}.child.js`);
		const childPidFile = path.join(dir, `${name}.child.pid`);
		pidFiles.push(childPidFile);
		fs.writeFileSync(
			childScript,
			`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${IGNORE_TERM}${HANG}`,
		);
		const command = writeFakeExecutable(
			dir,
			name,
			`const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit", detached: true });
child.on("exit", code => process.exit(code ?? 1));
`,
		);
		return { command, childPidFile };
	}

	/**
	 * Start a Biome run of a new-session stand-in in a separate process, which exits once the stand-in's child has
	 * started and while it is still alive. Returns that exit and the child's pid.
	 *
	 * The run starts outside the lint scheduler, so its exit kill is all that ends the tree: at exit the scheduler also
	 * cancels its scans, and the stop that starts reaches the tree too while the processes the exit kill signalled
	 * have not exited yet, which made the outcome depend on timing.
	 */
	async function exitMidRun(name: string) {
		const { command, childPidFile } = writeNewSessionBiome(name);
		const host = path.join(dir, `${name}.host.ts`);
		fs.writeFileSync(
			host,
			`import * as fs from "node:fs";
import { BiomeRunOwner, runBiome } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-process"))};
const [command, target, cwd, childPidFile] = process.argv.slice(2);
void runBiome(["lint", target], cwd, command, undefined, {}, new BiomeRunOwner()).catch(() => {});
let child = 0;
while (!(child > 0)) {
	await Bun.sleep(25);
	child = Number.parseInt(fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8") : "", 10);
}
// Throws, and so fails the exit, when the child has already ended.
process.kill(child, 0);
process.exit(0);
`,
		);
		const run = Bun.spawn([process.execPath, host, command, await writeTarget(), dir, childPidFile], {
			stdout: "ignore",
			stderr: "pipe",
		});
		const exit = await settleWithin(run.exited, 20_000);
		if (exit.status === "pending") run.kill("SIGKILL");
		const stderr = await new Response(run.stderr).text();
		const child = readPid(childPidFile);
		if (child === undefined) throw new Error(`the stand-in's child never started:\n${stderr}`);
		return { exit, stderr, child };
	}

	test("the exit of the process that runs Biome ends Biome's tree, a child in a new session included", async () => {
		const { exit, stderr, child } = await exitMidRun("biome-new-session");

		expect(exit, stderr).toEqual({ status: "fulfilled", value: 0 });
		expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
	}, 40_000);

	test("an aborted lint ends a child that started a new session and ignores SIGTERM", async () => {
		const { command, childPidFile } = writeNewSessionBiome("biome-new-session-abort");
		const controller = new AbortController();
		const linting = client(command).lint(await writeTarget(), controller.signal);
		const child = await waitForPid(childPidFile);

		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(linting, 10_000);

		expect(outcome.status).toBe("rejected");
		expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
	}, 40_000);

	const PYTHON = Bun.which("python3");

	/** Whether a thread of `pid` still runs; a leader that exited shows as a zombie while its other threads run. */
	function threadsRun(pid: number): boolean {
		let tasks: string[];
		try {
			tasks = fs.readdirSync(`/proc/${pid}/task`);
		} catch {
			return false;
		}
		return tasks.some(tid => {
			try {
				const stat = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
				return !"ZX".includes(stat[stat.lastIndexOf(")") + 2]!);
			} catch {
				return false;
			}
		});
	}

	/**
	 * A Python stand-in that leaves the run's process group for a session of its own, writes its pid, and writes to
	 * a beat file every 20 ms on a second thread, which waits until the main thread has exited (pthread_exit): the
	 * process then shows as a zombie while that thread runs. `holdBytes` is held on that thread, from then on.
	 */
	function writeLeaderExitsStandIn(name: string, holdBytes = 0): { command: string; pidFile: string } {
		const pidFile = path.join(dir, `${name}.pid`);
		const beat = path.join(dir, `${name}.beat`);
		pidFiles.push(pidFile);
		const command = path.join(dir, name);
		fs.writeFileSync(
			command,
			`#!${PYTHON}
import ctypes, os, threading, time
try:
    os.setsid()
except PermissionError:
    if os.fork():
        os._exit(0)
    os.setsid()
def leader_exited():
    with open(f"/proc/{os.getpid()}/stat") as stat:
        fields = stat.read()
    return fields[fields.rindex(")") + 2] == "Z"
def work():
    while not leader_exited():
        time.sleep(0.005)
    held = b"\\x01" * ${holdBytes}
    with open(${JSON.stringify(beat)}, "a") as out:
        while True:
            out.write(".")
            out.flush()
            time.sleep(0.02)
open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))
threading.Thread(target=work).start()
ctypes.CDLL(None).pthread_exit(None)
`,
			{ mode: 0o755 },
		);
		return { command, pidFile };
	}

	test.skipIf(!PYTHON)(
		"an aborted lint ends a CLI whose main thread exited while another thread runs",
		async () => {
			const { command, pidFile } = writeLeaderExitsStandIn("biome-leader-exits");
			const controller = new AbortController();
			const linting = client(command).lint(await writeTarget(), controller.signal);
			const pid = await waitForPid(pidFile);
			try {
				expect(await waitUntil(() => !isRunning(pid) && threadsRun(pid), 5_000)).toBe(true);

				controller.abort(new Error("the caller ended"));
				const outcome = await settleWithin(linting, 10_000);

				expect(outcome.status).toBe("rejected");
				expect(await waitUntil(() => !threadsRun(pid), 5_000)).toBe(true);
			} finally {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		},
		40_000,
	);

	test.skipIf(!PYTHON)(
		"the memory cap counts the memory of a CLI whose main thread exited while another thread holds it",
		async () => {
			const { command, pidFile } = writeLeaderExitsStandIn("biome-leader-exits-holds", 256 * MiB);
			const linting = client(command, { maxRssBytes: 128 * MiB, timeoutMs: 15_000 }).lint(await writeTarget());
			const pid = await waitForPid(pidFile);
			try {
				const outcome = await settleWithin(linting, 20_000);

				expect(outcome).toMatchObject({
					status: "rejected",
					reason: expect.objectContaining({ message: expect.stringContaining("memory cap") }),
				});
				expect(await waitUntil(() => !threadsRun(pid), 5_000)).toBe(true);
			} finally {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		},
		40_000,
	);
});

describe.skipIf(process.platform === "win32")("SwiftLintClient bounds", () => {
	test("a SwiftLint run the runner's timeout ends fails instead of reporting the file clean", async () => {
		const { command } = writeRecordedFake("swiftlint-hang", HANG);
		const linting = new SwiftLintClient(
			{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
			dir,
			{ timeoutMs: 1_000 },
		).lint(await writeTarget("example.swift"));

		const outcome = await settleWithin(linting, 15_000);

		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: expect.stringContaining("time limit") }),
		});
	}, 40_000);
});

describe.skipIf(process.platform === "win32")("post-write diagnostics of a Biome lint a bound ends", () => {
	// The adapters these lints lease stay in the shared cache under the test's directory until it is cleared.
	afterEach(() => clearLinterClientCache(dir));

	/** A Biome server whose stand-in hangs. */
	const hungBiome = (name: string) => {
		const { command, pidFile } = writeRecordedFake(name, HANG);
		const config: ServerConfig = {
			command: "biome",
			fileTypes: [".ts"],
			rootMarkers: [],
			resolvedCommand: command,
			createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd),
		};
		return { config, pidFile };
	};
	const clean: ServerConfig = {
		command: "clean-linter",
		fileTypes: [".ts"],
		rootMarkers: [],
		createClient: () => ({ format: async (_file, content) => content, lint: async () => [] }),
	};

	/** Expect `result` to name Biome as unverified, not to read as clean, and the stand-in, which started, to have ended. */
	async function expectUnverified(result: FileDiagnosticsResult | undefined, pidFile: string) {
		expect(result?.summary).not.toBe("OK");
		expect(result?.incomplete?.map(entry => entry.server)).toEqual(["biome"]);
		const pid = readPid(pidFile);
		expect(pid).toBeDefined();
		expect(await waitUntil(() => !isRunning(pid!), 5_000)).toBe(true);
	}

	test("names a Biome lint the diagnostics budget cut off as unverified when another server reports the file clean", async () => {
		const { config, pidFile } = hungBiome("biome-hang-past-budget");
		const result = await getDiagnosticsForFile(
			await writeTarget(),
			dir,
			[
				["biome", config],
				["clean", clean],
			],
			{ pipelineBudgetMs: 1_500 },
		);

		await expectUnverified(result, pidFile);
	}, 40_000);

	test("names a Biome lint an outer deadline cut off as unverified when another server reports the file clean", async () => {
		const { config, pidFile } = hungBiome("biome-hang-past-deadline");
		// A deferred fetch hands its own deadline in as the caller's signal.
		const result = await getDiagnosticsForFile(
			await writeTarget(),
			dir,
			[
				["biome", config],
				["clean", clean],
			],
			{ signal: AbortSignal.timeout(1_500), pipelineBudgetMs: 20_000 },
		);

		await expectUnverified(result, pidFile);
	}, 40_000);
});

describe("Biome runs from its project's root", () => {
	/**
	 * A stand-in Biome that appends `<subcommand> <cwd>` to `biome-runs`, reports one diagnostic on its file, and
	 * formats content as already formatted.
	 */
	function writeCwdRecordingBiome(): { command: string; runs: string } {
		const runs = path.join(dir, "biome-runs");
		const command = writeFakeExecutable(
			dir,
			"biome-cwd-recording",
			`${answersBiomeProbes()}require("node:fs").appendFileSync(${JSON.stringify(runs)}, process.argv[2] + " " + process.cwd() + "\\n");
if (process.argv[2] === "format") process.stdout.write(require("node:fs").readFileSync(0, "utf8"));
else ${PRINT_REPORT}`,
		);
		return { command, runs };
	}

	async function lintAndFormat(command: string, sessionCwd: string, target: string) {
		const config: ServerConfig = {
			command,
			fileTypes: [".ts", ".json"],
			rootMarkers: ["biome.json", "biome.jsonc"],
			createClient: BiomeClient.create,
		};
		try {
			await runLinterRequest("biome", config, sessionCwd, target, client => client.lint(target));
			await runLinterRequest("biome", config, sessionCwd, target, client =>
				client.format(target, fs.readFileSync(target, "utf8")),
			);
		} finally {
			await clearLinterClientCache(sessionCwd);
		}
	}

	test("a file of a project nested below the session cwd is linted and formatted from that project's root", async () => {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const project = path.join(dir, "worktrees", "checkout");
		await Bun.write(path.join(project, "biome.json"), "{}\n");
		const target = path.join(project, "src", "inside.ts");
		await Bun.write(target, "export const value = 1;\n");
		const { command, runs } = writeCwdRecordingBiome();

		await lintAndFormat(command, dir, target);

		// The format runs Biome on the content once (the probes before it answer without recording).
		expect(fs.readFileSync(runs, "utf8")).toBe(`lint ${project}\nformat ${project}\n`);
	});

	test("a file above the session cwd and below the project's biome.json is linted and formatted from the project's root", async () => {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const sub = path.join(dir, "sub");
		fs.mkdirSync(sub);
		const target = await writeTarget("above.ts");
		const { command, runs } = writeCwdRecordingBiome();

		await lintAndFormat(command, sub, target);

		expect(fs.readFileSync(runs, "utf8")).toBe(`lint ${dir}\nformat ${dir}\n`);
	});
});

describe("BiomeClient project marker", () => {
	/** A client with Biome's own root markers (`defaults.json`), run from `cwd`. */
	const markedClient = (command: string, cwd = dir) =>
		new BiomeClient(
			{
				command: "biome",
				fileTypes: [".ts", ".json"],
				rootMarkers: ["biome.json", "biome.jsonc"],
				resolvedCommand: command,
			},
			cwd,
		);

	/** A stand-in Biome that records each run in `biome-ran` and reports one diagnostic on the linted file. */
	function writeRecordingBiome(): { command: string; ran: string } {
		const ran = path.join(dir, "biome-ran");
		const command = writeFakeExecutable(
			dir,
			"biome-recording",
			`require("node:fs").appendFileSync(${JSON.stringify(ran)}, process.argv[process.argv.length - 1] + "\\n");\n${PRINT_REPORT}`,
		);
		return { command, ran };
	}

	const expected: Diagnostic[] = [
		{
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
			severity: 1,
			message: "stand-in diagnostic",
			source: "biome",
			code: "lint/suspicious/noDoubleEquals",
		},
	];

	test("a file with no Biome marker in its directory or above, or a link to one, has no applicable project and starts no Biome process", async () => {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const outside = TempDir.createSync("@omp-biome-client-outside-");
		try {
			const outsideFile = path.join(fs.realpathSync(outside.path()), "headwatch-known.json");
			await Bun.write(outsideFile, '{"known":true}\n');
			const linkOut = path.join(dir, "link-out.json");
			fs.symlinkSync(outsideFile, linkOut);
			const { command, ran } = writeRecordingBiome();
			const config: ServerConfig = {
				command,
				fileTypes: [".ts", ".json"],
				rootMarkers: ["biome.json", "biome.jsonc"],
				createClient: BiomeClient.create,
			};

			for (const target of [outsideFile, linkOut]) {
				await expect(runLinterRequest("biome", config, dir, target, client => client.lint(target))).rejects.toThrow(
					/applicable Biome project/,
				);
			}
			expect(fs.existsSync(ran)).toBe(false);
		} finally {
			await clearLinterClientCache(dir);
			outside.remove();
		}
	});

	test("a file below a Biome marker is linted from a session cwd below that marker", async () => {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const sub = path.join(dir, "sub");
		fs.mkdirSync(sub);
		const { command } = writeRecordingBiome();
		const target = path.join(dir, "bad.json");
		await Bun.write(target, '{"a":1,"a":2}\n');

		expect(await markedClient(command, sub).lint(target)).toEqual(expected);
	});

	test.skipIf(repoBiome === null)(
		"a real Biome reports an error in a file above the session cwd and below the project's biome.json",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const sub = path.join(dir, "sub");
			fs.mkdirSync(sub);
			const target = path.join(dir, "bad.json");
			await Bun.write(target, '{"a":1,"a":2}\n');

			const diagnostics = await markedClient(repoBiome!, sub).lint(target);

			expect(diagnostics).toContainEqual(expect.objectContaining({ source: "biome", severity: 1 }));
		},
	);

	test("a file below a Biome marker reports Biome's diagnostics, also through a linked project root", async () => {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const { command } = writeRecordingBiome();
		const target = await writeTarget("inside.ts");
		expect(await markedClient(command).lint(target)).toEqual(expected);

		const elsewhere = TempDir.createSync("@omp-biome-client-link-");
		try {
			const linkedRoot = path.join(elsewhere.path(), "project");
			fs.symlinkSync(dir, linkedRoot);
			expect(await markedClient(command, linkedRoot).lint(path.join(linkedRoot, "inside.ts"))).toEqual(expected);
		} finally {
			elsewhere.remove();
		}
	});
});

/** A format test that needs a real Biome and the format through standard input. */
const realStdinTest = repoBiome === null || process.platform === "win32" ? test.skip : test;

/**
 * The native Biome that `repoBiome` starts when it is npm's Node wrapper, else `repoBiome`: a run of it skips the
 * wrapper's Node start, and a write-through's format must end within the write's 5 s budget on a busy machine.
 */
const nativeBiome = (() => {
	if (repoBiome === null) return null;
	try {
		return Bun.resolveSync(
			`@biomejs/cli-${process.platform}-${process.arch}/biome`,
			path.dirname(fs.realpathSync(repoBiome)),
		);
	} catch {
		return repoBiome;
	}
})();

describe("BiomeClient format: a change to the file at each gap of a write-through's format", () => {
	const CONTENT = "export const v:number=1\n";
	const SAVED = "export const saved:number=2\n";
	const formatted = (text: string) => text.replace(/:number=(\d)\n$/, ": number = $1;\n");
	type Change =
		| "an atomic save of the same text"
		| "an atomic save of other text"
		| "a rename"
		| "a link switch"
		| "a removal";
	const changes: Change[] = [
		"an atomic save of the same text",
		"an atomic save of other text",
		"a rename",
		"a link switch",
		"a removal",
	];
	/**
	 * What the file holds after the write-through, by gap: a change as the format begins came after the base's write of
	 * the content, and the base's `format --write` formatted it in place; one after Biome's check, or after the last run,
	 * is kept as it is, or formatted in place where the file still holds the content; one as the commit begins is kept.
	 */
	const expected: Record<BiomeFormatGap, Record<Change, string>> = {
		begin: {
			"an atomic save of the same text": formatted(CONTENT),
			"an atomic save of other text": formatted(SAVED),
			"a rename": "absent",
			"a link switch": formatted(CONTENT),
			"a removal": "absent",
		},
		check: {
			"an atomic save of the same text": formatted(CONTENT),
			"an atomic save of other text": SAVED,
			"a rename": "absent",
			"a link switch": formatted(CONTENT),
			"a removal": "absent",
		},
		runs: {
			"an atomic save of the same text": formatted(CONTENT),
			"an atomic save of other text": SAVED,
			"a rename": "absent",
			"a link switch": formatted(CONTENT),
			"a removal": "absent",
		},
		commit: {
			"an atomic save of the same text": CONTENT,
			"an atomic save of other text": SAVED,
			"a rename": "absent",
			"a link switch": CONTENT,
			"a removal": "absent",
		},
	};
	const gaps: BiomeFormatGap[] = ["begin", "check", "runs", "commit"];

	/** A write-through of `CONTENT` to `example.ts` with a real Biome and `args`; `change` runs at `gap`, once. */
	async function writeThrough(gap?: BiomeFormatGap | "commit read", change?: Change, args: string[] = []) {
		await Bun.write(path.join(dir, "biome.json"), "{}\n");
		const target = path.join(dir, "example.ts");
		if (change === "a link switch") {
			fs.writeFileSync(path.join(dir, "a.ts"), "");
			fs.writeFileSync(path.join(dir, "b.ts"), CONTENT);
			fs.symlinkSync("a.ts", target);
		}
		// An explicit path: Biome's project resolution looks a bare command up in the project and on `PATH`.
		const biome: ServerConfig = {
			command: nativeBiome!,
			args,
			fileTypes: [".ts"],
			rootMarkers: [],
			resolvedCommand: nativeBiome!,
			isLinter: true,
			createClient: BiomeClient.create,
		};
		spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", biome]]);
		const staged = path.join(dir, "staged");
		let fired = false;
		const applyChange = (file: string) => {
			if (fired) return;
			fired = true;
			if (change === "an atomic save of the same text" || change === "an atomic save of other text") {
				fs.writeFileSync(staged, change === "an atomic save of the same text" ? CONTENT : SAVED);
				fs.renameSync(staged, file);
			} else if (change === "a rename") {
				fs.renameSync(file, path.join(dir, "moved.ts"));
			} else if (change === "a link switch") {
				fs.symlinkSync("b.ts", staged);
				fs.renameSync(staged, file);
			} else {
				fs.rmSync(file);
			}
		};
		biomeFormatGaps.at = (at, file) => {
			if (gap === "commit read" && at === "commit") {
				const readFile = fsp.readFile;
				spyOn(fsp, "readFile").mockImplementation((async (...args: unknown[]) => {
					const result: unknown = await Reflect.apply(readFile, fsp, args);
					if (args[0] === file) applyChange(file);
					return result;
				}) as typeof fsp.readFile);
			} else if (at === gap) {
				applyChange(file);
			}
		};
		try {
			await createLspWritethrough(dir, { enableFormat: true, enableDiagnostics: false })(target, CONTENT);
			return { fired, disk: fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "absent" };
		} finally {
			biomeFormatGaps.at = undefined;
			await clearLinterClientCache(dir);
		}
	}

	realStdinTest.each(["direct link", "link with parent traversal", "real directory"])(
		"uses format --write when a configuration's %s is switched away and restored between native runs",
		async layout => {
			const project = path.join(dir, "project");
			const target = path.join(project, "target.ts");
			const current = path.join(dir, "current");
			const input = "function demo(){return 1}\n";
			const twoSpaces = "function demo() {\n  return 1;\n}\n";
			const eightSpaces = "function demo() {\n        return 1;\n}\n";
			fs.mkdirSync(project);
			for (const side of ["a", "b"]) {
				fs.mkdirSync(path.join(dir, side, "inner"), { recursive: true });
				fs.writeFileSync(
					path.join(dir, side, "biome.json"),
					JSON.stringify({
						formatter: { indentStyle: "space", indentWidth: side === "a" ? 2 : 8 },
						files: { maxSize: side === "a" ? 2048 : 16 },
					}),
				);
			}
			const traverseParent = layout === "link with parent traversal";
			fs.symlinkSync(
				traverseParent ? "../current/../biome.json" : "../current/biome.json",
				path.join(project, "biome.json"),
			);
			let currentSide: string | undefined;
			const select = (side: string) => {
				if (layout === "real directory") {
					if (currentSide !== undefined) fs.renameSync(current, path.join(dir, currentSide));
					fs.renameSync(path.join(dir, side), current);
					currentSide = side;
				} else {
					fs.symlinkSync(traverseParent ? `${side}/inner` : side, `${current}.next`);
					fs.renameSync(`${current}.next`, current);
				}
			};
			const base = (side: string) => {
				select(side);
				fs.writeFileSync(target, input);
				Bun.spawnSync([nativeBiome!, "format", "--write", target], { cwd: project });
				return fs.readFileSync(target, "utf8");
			};
			expect(base("a")).toBe(twoSpaces);
			expect(base("b")).toBe(input);
			select("a");
			let selected = false;
			let observedStdin: string | undefined;
			const runBiome = biomeProcess.runBiome;
			spyOn(biomeProcess, "runBiome").mockImplementation(async (...args) => {
				const result = await runBiome(...args);
				if (args[0].some(argument => argument.startsWith("--stdin-file-path="))) {
					observedStdin = result.stdout;
					select("a");
				}
				return result;
			});
			biomeFormatGaps.at = (gap, file) => {
				if (gap !== "check" || file !== target) return;
				select("b");
				selected = true;
			};
			try {
				const formatting = new BiomeClient({ command: nativeBiome! }, project);
				const outcome = await formatting.formatOutcome(target, input);
				expect(selected).toBe(true);
				expect(observedStdin).toBe(eightSpaces);
				expect({ content: outcome.content, written: outcome.written }).toEqual({
					content: twoSpaces,
					written: true,
				});
				expect(fs.readFileSync(target, "utf8")).toBe(twoSpaces);
			} finally {
				biomeFormatGaps.at = undefined;
			}
		},
	);

	realStdinTest("writes with the restored configuration when its link revisits a replaced ancestor", async () => {
		const current = path.join(dir, "current");
		const project = path.join(current, "project");
		const target = path.join(project, "target.ts");
		const input = "function demo(){return 1}\n";
		const twoSpaces = "function demo() {\n  return 1;\n}\n";
		const eightSpaces = "function demo() {\n        return 1;\n}\n";
		for (const [side, width, maxSize] of [
			["a", 2, 2048],
			["b", 8, 16],
		] as const) {
			const tree = path.join(dir, side);
			await Bun.write(
				path.join(tree, "settings.json"),
				JSON.stringify({ formatter: { indentStyle: "space", indentWidth: width }, files: { maxSize } }),
			);
			await Bun.write(path.join(tree, "project", "target.ts"), input);
			await fsp.symlink("../settings.json", path.join(tree, "project", "biome.json"));
		}

		let active: "a" | "b" | undefined;
		const select = (side: "a" | "b") => {
			if (active !== undefined) fs.renameSync(current, path.join(dir, active));
			fs.renameSync(path.join(dir, side), current);
			active = side;
		};
		const stockFormat = async (side: "a" | "b", exitCode: number, disk: string) => {
			select(side);
			const result = Bun.spawnSync([nativeBiome!, "format", "--write", target], { cwd: project });
			expect(result.exitCode).toBe(exitCode);
			expect(await Bun.file(target).text()).toBe(disk);
			await Bun.write(target, input);
		};
		await stockFormat("a", 0, twoSpaces);
		await stockFormat("b", 1, input);
		select("a");
		const before = await fsp.stat(current, { bigint: true });

		let observedStdin: string | undefined;
		const runBiome = biomeProcess.runBiome;
		spyOn(biomeProcess, "runBiome").mockImplementation(async (...args) => {
			const result = await runBiome(...args);
			if (args[0].some(argument => argument.startsWith("--stdin-file-path="))) {
				observedStdin = result.stdout;
				select("a");
			}
			return result;
		});
		biomeFormatGaps.at = (gap, file) => {
			if (gap === "check" && file === target) select("b");
		};
		const biome: ServerConfig = {
			command: nativeBiome!,
			fileTypes: [".ts"],
			rootMarkers: [],
			resolvedCommand: nativeBiome!,
			isLinter: true,
			createClient: BiomeClient.create,
		};
		spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", biome]]);
		try {
			await createLspWritethrough(project, { enableFormat: true, enableDiagnostics: false })(target, input);
			const after = await fsp.stat(current, { bigint: true });
			expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
			expect(after.ctimeNs).not.toBe(before.ctimeNs);
			expect(observedStdin).toBe(eightSpaces);
			expect(await Bun.file(path.join(dir, "b", "project", "target.ts")).text()).toBe(input);
			expect(await Bun.file(target).text()).toBe(twoSpaces);
		} finally {
			biomeFormatGaps.at = undefined;
			await clearLinterClientCache(project);
		}
	});

	realStdinTest(
		"formats through standard input and writes the result when nothing changes the file",
		async () => {
			expect(await writeThrough()).toEqual({ fired: false, disk: formatted(CONTENT) });
		},
		20_000,
	);

	realStdinTest("keeps a same-text atomic save after the commit read and before its final stat", async () => {
		expect(await writeThrough("commit read", "an atomic save of the same text")).toEqual({
			fired: true,
			disk: CONTENT,
		});
	});

	realStdinTest.each(gaps.flatMap(gap => changes.map((change): [Change, BiomeFormatGap] => [change, gap])))(
		"leaves %s at the format's gap `%s` as the base's format left it, and writes no result over it",
		async (change, gap) => {
			expect(await writeThrough(gap, change)).toEqual({ fired: true, disk: expected[gap][change] });
		},
		20_000,
	);

	realStdinTest.each(["an atomic save of other text", "a rename"] satisfies Change[])(
		"leaves %s as a format that takes the base's way begins as the base's format left it, without the content written over it",
		async change => {
			// A log option sends the format to the base's way from its start.
			expect(await writeThrough("begin", change, ["--log-level=none"])).toEqual({
				fired: true,
				disk: expected.begin[change],
			});
		},
		20_000,
	);

	stdinTest(
		"writes Biome's result once, and reports no failed format, when the write's budget ends after that commit",
		async () => {
			const command = writeFakeExecutable(
				dir,
				"biome-commit-once",
				`${answersBiomeProbes()}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			const biome: ServerConfig = {
				command,
				fileTypes: [".ts"],
				rootMarkers: [],
				resolvedCommand: command,
				isLinter: true,
				createClient: BiomeClient.create,
			};
			spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
			spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", biome]]);
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const target = path.join(dir, "example.ts");
			try {
				// The caller's hook outlasts the write's 5 s budget, so the stop commits again after Biome's result landed.
				const result = await createLspWritethrough(dir, { enableFormat: true, enableDiagnostics: false })(
					target,
					CONTENT,
					undefined,
					undefined,
					undefined,
					undefined,
					() => Bun.sleep(5_500),
				);
				expect({
					final: result.finalContent,
					formatter: result.diagnostics?.formatter,
					disk: fs.readFileSync(target, "utf8"),
				}).toEqual({
					final: "export const v: number = 1\n",
					formatter: undefined,
					disk: "export const v: number = 1\n",
				});
			} finally {
				await clearLinterClientCache(dir);
			}
		},
		20_000,
	);
});
