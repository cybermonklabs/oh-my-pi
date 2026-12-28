import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, ptree, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../src/lsp/clients";
import { BiomeClient, runLinterCli } from "../src/lsp/clients/biome-client";
import type { LinterCliLimits } from "../src/lsp/clients/biome-process";
import { SwiftLintClient } from "../src/lsp/clients/swiftlint-client";
import { getDiagnosticsForFile } from "../src/lsp/diagnostics";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import type { FileDiagnosticsResult } from "../src/tools/details/lsp";
import { writeFakeExecutable } from "./helpers/fake-executable";
import { answersBiomeVersion } from "./helpers/fake-biome";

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

const client = (command: string, limits?: LinterCliLimits) =>
	new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, dir, limits);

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
		`${answersBiomeVersion()}require("node:fs").writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));\n${start}`,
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
		`${answersBiomeVersion()}require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${source}`,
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

/**
 * Child source: a Biome `command` that logs as Biome 2.5.15 does. Its internal logs go to standard output, where the
 * formatted content and the lint report go too, unless the log level (`--log-level`, else `BIOME_LOG_LEVEL`) is `none`;
 * a second `--log-level` is refused. It formats standard input, or reports one finding for the linted file.
 */
const LOGGING_BIOME = (command: "format" | "lint") => `${answersBiomeVersion()}import * as fs from "node:fs";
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
const HELP_BIOME = (command: "format" | "lint") => `${answersBiomeVersion()}import * as fs from "node:fs";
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
	test("formats the supplied content instead of stale on-disk content, and leaves the file to its caller", async () => {
		const target = path.join(dir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(target, "export const stale = true;\n");
		const command = writeFakeExecutable(
			dir,
			"biome",
			`${answersBiomeVersion()}import * as fs from "node:fs";
const args = process.argv.slice(2);
if (JSON.stringify(args) !== ${JSON.stringify(JSON.stringify(["format", "--log-level=none", `--stdin-file-path=${target}`]))}) process.exit(7);
if (fs.readFileSync(0, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
process.stdout.write(${JSON.stringify(formatted)});
`,
		);
		expect(await client(command).format(target, unformatted)).toBe(formatted);
		expect(await Bun.file(target).text()).toBe("export const stale = true;\n");
	});

	test("leaves the content as written unless `biome --version` prints Biome's own version line alone, naming 2.1.2 or later, since before 2.1.2 its format of standard input can miss the project's configuration and a launcher's own output could reach the file", async () => {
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
				`process.stdout.write(${JSON.stringify(banner)});\nif (process.argv[2] === "--version") {\n\tprocess.stdout.write(${JSON.stringify(printed)});\n\tprocess.exit(0);\n}\nprocess.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
			);
			results[name] = await client(command).format(path.join(dir, "example.ts"), content);
		}
		const formatted = "export const v: number = 1\n";
		expect(results).toEqual({
			"biome-1-9-4": content,
			"biome-2-0-0": content,
			"biome-2-1-1": content,
			"biome-2-1-2": formatted,
			"biome-2-5-15-blank-line": formatted,
			"biome-no-version": content,
			"biome-runtime-line-then-2-0-0": content,
			"biome-runtime-line-then-2-5-15": content,
			"biome-2-5-15-then-a-line": content,
			"biome-two-version-lines": content,
			"biome-banner-then-2-5-15": content,
		});
	});

	test("asks Biome for its version before and after every format, so a Biome changed behind the same launcher counts at once", async () => {
		const runs = path.join(dir, "runs");
		const versionFile = path.join(dir, "version");
		// A launcher that runs the Biome `versionFile` names, as npm's launcher runs the one `BIOME_BINARY` names: the
		// launcher's own file does not change when that Biome does.
		const command = writeFakeExecutable(
			dir,
			"biome-launcher",
			`const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(runs)}, process.argv[2] + "\\n");
if (process.argv[2] === "--version") {
	process.stdout.write("Version: " + fs.readFileSync(${JSON.stringify(versionFile)}, "utf8") + "\\n");
	process.exit(0);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
		);
		const target = path.join(dir, "example.ts");
		const content = "export const v:number=1\n";
		await Bun.write(versionFile, "2.5.15");
		const formatting = client(command);
		const formatted = [await formatting.format(target, content), await formatting.format(target, content)];
		await Bun.write(versionFile, "2.0.0");
		formatted.push(await formatting.format(target, content));
		expect({ formatted, runs: (await Bun.file(runs).text()).trim().split("\n") }).toEqual({
			formatted: ["export const v: number = 1\n", "export const v: number = 1\n", content],
			runs: ["--version", "format", "--version", "--version", "format", "--version", "--version"],
		});
	});

	test("keeps the content as written when `biome --version` after the format does not name the version it named before, as when the executable is replaced during the version probe", async () => {
		const content = "export const v:number=1\n";
		const results: Record<string, string> = {};
		// Each stand-in answers its first `--version` as Biome 2.5.15 and is then replaced, before the format, by what
		// prints `banner` before everything and names `version`: a launcher printing a line of its own, an earlier
		// Biome, or another Biome the gate admits. `unchanged` is replaced by the same Biome.
		for (const [name, banner, version] of [
			["unchanged", "", "2.5.15"],
			["launcher-banner", "Launching project Biome\n", "2.5.15"],
			["biome-2-0-0", "", "2.0.0"],
			["biome-2-4-15", "", "2.4.15"],
		] as const) {
			const replaced = path.join(dir, `${name}.replaced`);
			const command = writeFakeExecutable(
				dir,
				name,
				`const fs = require("node:fs");
const replaced = fs.existsSync(${JSON.stringify(replaced)});
if (replaced) process.stdout.write(${JSON.stringify(banner)});
if (process.argv[2] === "--version") {
	process.stdout.write("Version: " + (replaced ? ${JSON.stringify(version)} : "2.5.15") + "\\n");
	fs.writeFileSync(${JSON.stringify(replaced)}, "");
	process.exit(0);
}
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
			);
			results[name] = await client(command).format(path.join(dir, "example.ts"), content);
		}
		expect(results).toEqual({
			unchanged: "export const v: number = 1\n",
			"launcher-banner": content,
			"biome-2-0-0": content,
			"biome-2-4-15": content,
		});
	});

	test("takes only --config-path from the server's arguments, so no argument can make Biome write a file or print anything but the content", async () => {
		const target = path.join(dir, "example.ts");
		const argvFile = path.join(dir, "argv.json");
		const command = writeFakeExecutable(
			dir,
			"biome-recording",
			`${answersBiomeVersion()}import * as fs from "node:fs";
const recorded = fs.existsSync(${JSON.stringify(argvFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvFile)}, "utf8")) : [];
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify([...recorded, process.argv.slice(2)]));
process.stdout.write(fs.readFileSync(0, "utf8").replace(":number=", ": number = "));
`,
		);
		const withArgs = (args: string[]) =>
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
		const formatted = [
			await withArgs([
				"--config-path=cfg",
				"--write",
				"--indent-width=4",
				"--reporter-file=r.txt",
				"--",
				".",
			]).format(target, "export const v:number=1\n"),
			await withArgs(["--fix", "--config-path", "cfg2", "--staged", "example.ts"]).format(
				target,
				"export const v:number=1\n",
			),
		];
		expect({ formatted, argv: JSON.parse(await Bun.file(argvFile).text()) }).toEqual({
			formatted: Array(2).fill("export const v: number = 1\n"),
			argv: [
				["format", "--log-level=none", `--stdin-file-path=${target}`, "--config-path=cfg"],
				["format", "--log-level=none", `--stdin-file-path=${target}`, "--config-path", "cfg2"],
			],
		});
	});

	test.skipIf(repoBiome === null)(
		"write options in the server's arguments make a real Biome write no file and print nothing but the content",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const target = path.join(dir, "example.ts");
			const sibling = path.join(dir, "sibling.ts");
			await Bun.write(target, "export const v:number=1\n");
			await Bun.write(sibling, "export const s:number=1\n");
			const formatted: string[] = [];
			for (const args of [
				["--write", "--", "example.ts"],
				["--write", "--", "."],
			]) {
				const writing = new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				);
				formatted.push(await writing.format(target, "export const v:number=1\n"));
			}
			expect({
				formatted,
				target: await Bun.file(target).text(),
				sibling: await Bun.file(sibling).text(),
			}).toEqual({
				formatted: Array(2).fill("export const v: number = 1;\n"),
				target: "export const v:number=1\n",
				sibling: "export const s:number=1\n",
			});
		},
		20_000,
	);

	test("gives Biome the content without its byte-order mark and puts the mark back on the formatted content", async () => {
		const command = writeFakeExecutable(
			dir,
			"biome-no-mark",
			`${answersBiomeVersion()}const raw = require("node:fs").readFileSync(0);
const marked = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
// Biome before 2.5.15 writes a mark it reads on standard input back as U+FFFD.
process.stdout.write((marked ? "\\uFFFD" : "") + raw.subarray(marked ? 3 : 0).toString("utf8").replace("v=1", "v = 1;"));
`,
		);
		expect(await client(command).format(path.join(dir, "example.ts"), "\uFEFFexport const v=1\n")).toBe(
			"\uFEFFexport const v = 1;\n",
		);
	});

	test("returns the content as written when Biome's output loses or changes a character other than ASCII layout, or is empty", async () => {
		// The stand-ins print what Biome 1.9.4-2.2.7 (drops a zero-width joiner and what follows it in its cluster),
		// 1.9.4-2.5.0 (a control character as U+FFFD) and 2.4.0 (nothing, exit 0) print for content on standard input,
		// and an output that drops a control character, which the check counts as kept text too.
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
		];
		const results: string[] = [];
		for (const { name, script, content } of cases) {
			const command = writeFakeExecutable(
				dir,
				name,
				`${answersBiomeVersion()}const x = require("node:fs").readFileSync(0, "utf8").replace(/\\n$/, ";\\n");\nprocess.stdout.write(${script});\n`,
			);
			results.push(await client(command).format(path.join(dir, "example.ts"), content));
		}
		expect(results).toEqual(cases.map(({ content }) => content));
	});

	test("takes Biome's output that keeps every character other than ASCII layout, an empty format of blank content included", async () => {
		const command = writeFakeExecutable(
			dir,
			"biome-layout",
			`${answersBiomeVersion()}const x = require("node:fs").readFileSync(0, "utf8");\nprocess.stdout.write(x.trim() === "" ? "" : x.replace(/[ \\t]*=[ \\t]*/, " = ").replace(/\\r?\\n$/, ";\\n"));\n`,
		);
		const formatted = [
			await client(command).format(
				path.join(dir, "example.ts"),
				"export const t=`\u{1F469}\u200D\u{1F4BB} \x1b \u00E9`\r\n",
			),
			await client(command).format(path.join(dir, "example.ts"), "\n\t\n"),
		];
		expect(formatted).toEqual(["export const t = `\u{1F469}\u200D\u{1F4BB} \x1b \u00E9`;\n", ""]);
	});

	test.skipIf(repoBiome === null)(
		"keeps the byte-order mark of content a real Biome formats",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			expect(await client(repoBiome!).format(path.join(dir, "example.ts"), "\uFEFFexport const v:number=1\n")).toBe(
				"\uFEFFexport const v: number = 1;\n",
			);
		},
		20_000,
	);

	test("returns the original content when Biome fails", async () => {
		const command = writeFakeExecutable(dir, "biome-failure", `${answersBiomeVersion()}process.exit(1);\n`);
		const content = "export const value = 1;\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
	});

	test("returns the original content when the read of Biome's output fails part way", async () => {
		const command = writeFakeExecutable(
			dir,
			"biome-format",
			`${answersBiomeVersion()}process.stdout.write(require("node:fs").readFileSync(0, "utf8").replace(":number=", ": number = "));\n`,
		);
		const wait = ptree.ChildProcess.prototype.wait;
		spyOn(ptree.ChildProcess.prototype, "wait").mockImplementation(async function (
			this: ptree.ChildProcess,
			options?: ptree.WaitOptions,
		) {
			const result = await wait.call(this, options);
			// As a pipe read that fails part way reports it: the bytes read before the failure, and the failure.
			return { ...result, stdout: result.stdout.slice(0, 10), outputError: new Error("read failed") };
		});
		const content = "export const v:number=1\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
	});

	test("keeps Biome's own logs out of the formatted content, whatever log level the arguments or environment set", async () => {
		const command = writeFakeExecutable(dir, "biome-logging", LOGGING_BIOME("format"));
		const withArgs = (args: string[]) =>
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
		const target = path.join(dir, "example.ts");
		const formatted = [
			await withArgs(["--log-level=info", "--log-kind=json"]).format(target, "export const v:number=1\n"),
			await withArgs(["--log-level", "debug"]).format(target, "export const v:number=1\n"),
		];
		const level = process.env.BIOME_LOG_LEVEL;
		process.env.BIOME_LOG_LEVEL = "info";
		try {
			formatted.push(await withArgs([]).format(target, "export const v:number=1\n"));
		} finally {
			if (level === undefined) delete process.env.BIOME_LOG_LEVEL;
			else process.env.BIOME_LOG_LEVEL = level;
		}
		expect(formatted).toEqual(Array(3).fill("export const v: number = 1\n"));
	});

	test.skipIf(repoBiome === null)(
		"keeps a real Biome's own logs out of the formatted content",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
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
			const level = process.env.BIOME_LOG_LEVEL;
			process.env.BIOME_LOG_LEVEL = "info";
			try {
				expect([
					await logging.format(path.join(dir, "example.ts"), "export const v:number=1\n"),
					await client(repoBiome!).format(path.join(dir, "example.ts"), "export const v:number=1\n"),
				]).toEqual(Array(2).fill("export const v: number = 1;\n"));
			} finally {
				if (level === undefined) delete process.env.BIOME_LOG_LEVEL;
				else process.env.BIOME_LOG_LEVEL = level;
			}
		},
		20_000,
	);

	test("a help option in the server's arguments neither replaces the content with Biome's usage text nor stops the format", async () => {
		const command = writeFakeExecutable(dir, "biome-help", HELP_BIOME("format"));
		const withArgs = (args: string[]) =>
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
		const target = path.join(dir, "example.ts");
		const formatted: string[] = [];
		for (const args of [["--help"], ["-h"], ["-hV"], ["--help=true"], ["--indent-width=2", "--help"]]) {
			formatted.push(await withArgs(args).format(target, "export const v:number=1\n"));
		}
		expect(formatted).toEqual(Array(5).fill("export const v: number = 1\n"));
	});

	test.skipIf(repoBiome === null)(
		"a help option in the server's arguments does not put a real Biome's usage text in the formatted content",
		async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const formatted: string[] = [];
			for (const args of [["--help"], ["-hV"]]) {
				const helping = new BiomeClient(
					{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: repoBiome! },
					dir,
				);
				formatted.push(await helping.format(path.join(dir, "example.ts"), "export const v:number=1\n"));
			}
			expect(formatted).toEqual(Array(2).fill("export const v: number = 1;\n"));
		},
		20_000,
	);

	test("a format the time limit ends leaves the file as its caller wrote it", async () => {
		const target = path.join(dir, "example.json");
		const content = '{"original":true}\n';
		fs.writeFileSync(target, content);
		const { command } = writeRecordedFake(
			"biome-format-then-hang",
			`${IGNORE_TERM}${emitFormatted('{"formatter":true}\n')}${HANG}`,
		);

		const outcome = await settleWithin(client(command, { timeoutMs: 3_000 }).format(target, content), 15_000);

		expect(outcome).toEqual({ status: "fulfilled", value: content });
		expect(fs.readFileSync(target, "utf8")).toBe(content);
	}, 40_000);

	test("a format whose Biome fails part way leaves the file as its caller wrote it", async () => {
		const target = path.join(dir, "example.json");
		const content = '{"original":true}\n';
		fs.writeFileSync(target, content);
		const { command } = writeRecordedFake(
			"biome-format-then-fail",
			`${emitFormatted('{"formatter":true}\n')}process.exit(3);\n`,
		);

		expect(await client(command).format(target, content)).toBe(content);
		expect(fs.readFileSync(target, "utf8")).toBe(content);
	});

	test("a format whose Biome fails does not overwrite a write made while it ran", async () => {
		const target = path.join(dir, "example.json");
		const ready = path.join(dir, "formatter-ready");
		const go = path.join(dir, "formatter-go");
		fs.writeFileSync(target, '{"first":true}\n');
		const { command } = writeRecordedFake(
			"biome-format-wait-fail",
			`${emitFormatted('{"formatter":true}\n')}${touch(ready)}setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(go)})) process.exit(3); }, 10);\n`,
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
			`${emitFormatted('{"formatter":true}\n')}${touch(ready)}${HANG}`,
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
			`${answersBiomeVersion()}const fs = require("node:fs");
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
			expect(await client(command).format(name, "export const v:number=1\n")).toBe("export const v: number = 1\n");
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
});

describe("BiomeClient lint", () => {
	test("a lint's report is read without Biome's own logs, whatever log level the arguments or environment set", async () => {
		const command = writeFakeExecutable(dir, "biome-logging", LOGGING_BIOME("lint"));
		const withArgs = (args: string[]) =>
			new BiomeClient(
				{ command: "biome", args, fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
				dir,
			);
		const lint = async (client: BiomeClient) => {
			try {
				return (await client.lint(await writeTarget())).map(diagnostic => diagnostic.message);
			} finally {
				await client.dispose();
			}
		};
		const messages = [await lint(withArgs(["--log-level=info"]))];
		const level = process.env.BIOME_LOG_LEVEL;
		process.env.BIOME_LOG_LEVEL = "info";
		try {
			messages.push(await lint(withArgs([])));
		} finally {
			if (level === undefined) delete process.env.BIOME_LOG_LEVEL;
			else process.env.BIOME_LOG_LEVEL = level;
		}
		expect(messages).toEqual(Array(2).fill(["stand-in diagnostic"]));
	});

	test("a help option in the server's arguments does not replace the lint's report with Biome's usage text", async () => {
		const command = writeFakeExecutable(dir, "biome-help", HELP_BIOME("lint"));
		const helping = new BiomeClient(
			{ command: "biome", args: ["--help"], fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command },
			dir,
		);
		try {
			expect((await helping.lint(await writeTarget())).map(diagnostic => diagnostic.message)).toEqual([
				"stand-in diagnostic",
			]);
		} finally {
			await helping.dispose();
		}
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
	/** A stand-in Biome that appends `<subcommand> <cwd>` to `biome-runs` and reports one diagnostic on its file. */
	function writeCwdRecordingBiome(): { command: string; runs: string } {
		const runs = path.join(dir, "biome-runs");
		const command = writeFakeExecutable(
			dir,
			"biome-cwd-recording",
			`${answersBiomeVersion()}require("node:fs").appendFileSync(${JSON.stringify(runs)}, process.argv[2] + " " + process.cwd() + "\\n");\n${PRINT_REPORT}`,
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
