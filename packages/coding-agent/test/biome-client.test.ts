import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../src/lsp/clients";
import { BiomeClient } from "../src/lsp/clients/biome-client";
import {
	BIOME_EXIT_UNOBSERVABLE,
	BiomeRunOwner,
	type LinterCliLimits,
	runBiome,
	runLinterCli,
} from "../src/lsp/clients/biome-process";
import { SwiftLintClient } from "../src/lsp/clients/swiftlint-client";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import { CTRL_C_DURING_SHUTDOWN } from "./helpers/exit-paths";
import { writeFakeExecutable } from "./helpers/fake-executable";
import { MARK_ENV, markedPids, markRuns, type RunMarks, survivorsAfter } from "./helpers/run-marks";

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
const linux = process.platform === "linux";
const windows = process.platform === "win32";
const LEFT_GROUP = " (Linux only: on macOS the supervisor reaches only the run's process group)";
/** The system C compiler, which builds {@link writeZombieLeaderCli}'s process; null where there is none. */
const cc = linux ? Bun.which("cc") : null;
const ccSkip = linux && !cc ? " (skipped: no C compiler)" : "";
const MiB = 1024 * 1024;

let tmp: TempDir;
let dir: string;
/** The mark this test's runs inherit ({@link markRuns}); everything still carrying it is killed after the test. */
let marked: RunMarks;

beforeEach(() => {
	tmp = TempDir.createSync("omp-biome-client-test-");
	dir = fs.realpathSync(tmp.path());
	marked = markRuns();
});
afterEach(async () => {
	mock.restore();
	marked.release();
	await tmp.remove();
});

const client = (command: string, limits?: LinterCliLimits) =>
	new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, dir, limits);

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown } | { status: "pending" };

// The stand-ins are real processes on the OS clock, so fake timers cannot drive them: each wait polls for its
// condition and only bounds how long it waits.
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

async function waitForFile(file: string, ms = 15_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!fs.existsSync(file)) {
		if (Date.now() >= deadline) throw new Error(`${file} did not appear within ${ms} ms`);
		await Bun.sleep(5);
	}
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
/**
 * Child source: begin Biome's output, then never exit. As Biome does, it formats the file its last argument names
 * under `--write`, and under `--stdin-file-path=<path>` it reads the content from stdin and writes stdout.
 */
const PARTIAL_FORMAT = `const fs = require("node:fs");
const last = process.argv.at(-1);
if (last.startsWith("--stdin-file-path=")) {
	fs.readFileSync(0);
	fs.writeSync(1, "export const val");
} else fs.writeFileSync(last, "export const val");
${HANG}`;
/** Child source: ignore SIGTERM. */
const IGNORE_TERM = `process.on("SIGTERM", () => {});\n`;
/** Child source: grow resident memory by 8 MiB every 20 ms up to 512 MiB, then idle. */
const ALLOCATE = `const held = [];
const grow = setInterval(() => {
	if (held.length >= 64) return clearInterval(grow);
	held.push(Buffer.alloc(8 * 1024 * 1024, 1));
}, 20);
setInterval(() => {}, 60_000);
`;
/** Child source: write 64 MiB to stdout. */
const FLOOD = `const chunk = Buffer.alloc(1024 * 1024, 120);
let left = 64;
const write = () => {
	while (left > 0) {
		left--;
		if (!process.stdout.write(chunk)) return process.stdout.once("drain", write);
	}
};
write();
setInterval(() => {}, 60_000);
`;

/**
 * A stand-in for npm's `biome` wrapper (`@biomejs/biome/bin/biome`): it starts `childSource` as a child with
 * inherited stdio and waits for it, as the wrapper's `spawnSync` runs the native binary. With `orphan`, a middle
 * process starts the child and exits once it runs, so the kernel moves the child out of the wrapper's tree, and the
 * wrapper then runs on. With `ownSession`, the child runs in a session and process group of its own, as under
 * `setsid` or GNU `timeout`. The child makes `<name>.ready` once it runs.
 */
function writeWrappedBiome(name: string, childSource: string, { orphan = false, ownSession = false } = {}) {
	const childScript = path.join(dir, `${name}.child.js`);
	const ready = path.join(dir, `${name}.ready`);
	fs.writeFileSync(childScript, `${childSource}\nrequire("node:fs").writeFileSync(${JSON.stringify(ready)}, "");\n`);
	const argv = `[${JSON.stringify(childScript)}, ...process.argv.slice(2)]`;
	const spawn = `require("node:child_process").spawn(process.execPath, ${argv}, { stdio: "inherit", detached: ${ownSession} })`;
	if (orphan) {
		const middle = path.join(dir, `${name}.middle.js`);
		fs.writeFileSync(
			middle,
			`${spawn}.unref();
const until = Date.now() + 10_000;
while (!require("node:fs").existsSync(${JSON.stringify(ready)}) && Date.now() < until) Bun.sleepSync(5);
`,
		);
		const start = `require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(middle)}, ...process.argv.slice(2)], { stdio: "inherit" });
${HANG}`;
		return { command: writeFakeExecutable(dir, name, start), ready };
	}
	const start = ownSession
		? `${spawn}.on("exit", code => { process.exitCode = code ?? 1; });\n`
		: `const result = require("node:child_process").spawnSync(process.execPath, ${argv}, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`;
	return { command: writeFakeExecutable(dir, name, start), ready };
}

async function writeTarget(name = "example.ts"): Promise<string> {
	const target = path.join(dir, name);
	await Bun.write(target, "export const value = 1;\n");
	return target;
}

/** Biome's notice on stderr for a file its configuration ignores, which it then passes through unformatted. */
const IGNORED_NOTICE = "The content was not formatted because the path `<path>` is ignored.";

describe("BiomeClient format", () => {
	// Planted faults: (a) `--write <path>` in place of the content on stdin (the stand-in then exits 7, as it would
	// for any argument list but Biome's stdin form); (b) the client writes the file itself, here the content it was
	// given before the run.
	test("formats the supplied content through stdin and stdout, and leaves the file to its caller", async () => {
		const target = path.join(dir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(target, "export const stale = true;\n");
		const command = writeFakeExecutable(
			dir,
			"biome",
			`import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.join(" ") !== ${JSON.stringify(`format --stdin-file-path=${target}`)}) process.exit(7);
if (fs.readFileSync(0, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
process.stdout.write(${JSON.stringify(formatted)});
`,
		);
		expect(await client(command).format(target, unformatted)).toBe(formatted);
		expect(await Bun.file(target).text()).toBe("export const stale = true;\n");
	});

	// The format's content reaches Biome through a file named from TMPDIR, which can be relative to the host's
	// directory while Biome runs in the project's. Planted fault: the run gets that file's path as the host names it,
	// relative to the host's directory, so Biome's stdin cannot be opened and the format returns its content unchanged.
	test("formats from a host whose TMPDIR is relative and whose directory is not the project's", async () => {
		const project = path.join(dir, "project");
		const hostDir = path.join(dir, "host");
		fs.mkdirSync(project);
		fs.mkdirSync(path.join(hostDir, "tmp"), { recursive: true });
		const target = path.join(project, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		const command = writeFakeExecutable(
			dir,
			"biome-stdin",
			`import * as fs from "node:fs";
if (fs.readFileSync(0, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
process.stdout.write(${JSON.stringify(formatted)});
`,
		);
		const host = path.join(dir, "format-host.ts");
		fs.writeFileSync(
			host,
			`import { BiomeClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-client"))};
const [command, target, cwd, content] = process.argv.slice(2);
const client = new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, cwd);
const output = await client.format(target, content);
await client.dispose();
console.log(JSON.stringify(output));
`,
		);
		const run = Bun.spawn([process.execPath, host, command, target, project, unformatted], {
			cwd: hostDir,
			env: { ...Bun.env, TMPDIR: "tmp", [MARK_ENV]: marked.mark },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = [new Response(run.stdout).text(), new Response(run.stderr).text()];
		// A real host process and its run, on the OS clock.
		const exited = await settleWithin(run.exited, 15_000);
		if (exited.status === "pending") run.kill("SIGKILL");
		expect({ exited: exited.status, code: run.exitCode }, await stderr).toEqual({ exited: "fulfilled", code: 0 });
		expect(JSON.parse(await stdout)).toBe(formatted);
		expect(fs.readdirSync(path.join(hostDir, "tmp"))).toEqual([]);
	}, 30_000);

	// Planted fault: the output of a run that exited non-zero is returned, here the stand-in's partial output.
	test("returns the original content when Biome fails, whatever it printed", async () => {
		const command = writeFakeExecutable(
			dir,
			"biome-failure",
			`process.stdout.write("export const val");\nprocess.exit(1);\n`,
		);
		const content = "export const value = 1;\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
	});

	// Biome 2.5 passes the content of an ignored file through to stdout; this stand-in prints nothing, as a Biome that
	// did not would, so only the notice keeps the content. Planted fault: the notice is not honoured, and the format
	// returns the empty output.
	test("keeps the content of a file Biome reports it did not format", async () => {
		const target = path.join(dir, "ignored.ts");
		const command = writeFakeExecutable(
			dir,
			"biome-ignored",
			`process.stderr.write(${JSON.stringify(IGNORED_NOTICE)}.replace("<path>", process.argv.at(-1).replace("--stdin-file-path=", "")) + "\\n");\n`,
		);
		const content = "export const value:number=1\n";
		expect(await client(command).format(target, content)).toBe(content);
	});

	// A whitespace-only file formats to an empty one: an empty output is Biome's result unless it says otherwise.
	test.skipIf(repoBiome === null)(
		"formats through stdin with a real Biome, honoring config includes and file types, and writes no file",
		async () => {
			await Bun.write(
				path.join(dir, "biome.json"),
				JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**"] } }),
			);
			const cases = [
				["src/configured.ts", "export const v:number=1\n", "export const v: number = 1;\n"],
				["src/blank.ts", "\n\n", ""],
				["excluded/excluded.ts", "export const v:number=1\n", "export const v:number=1\n"],
				["src/notes.txt", "hello   world\n", "hello   world\n"],
			] as const;
			const results: string[] = [];
			for (const [file, content] of cases) {
				await Bun.write(path.join(dir, file), "on disk\n");
				results.push(await client(repoBiome!).format(path.join(dir, file), content));
			}
			expect(results).toEqual(cases.map(([, , formatted]) => formatted));
			expect(cases.map(([file]) => fs.readFileSync(path.join(dir, file), "utf8"))).toEqual(
				cases.map(() => "on disk\n"),
			);
		},
	);
});

describe("BiomeClient lint", () => {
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

// Each run here has a 600 s deadline unless the test is about the deadline, so only the mechanism under test can end
// it inside the test's window. A stop grants 1 s before its SIGKILL, and a window that waits for a stop leaves several
// seconds over that for a loaded host (3 s was seen exceeded once). These tests read liveness through
// `helpers/run-marks.ts`, on Linux and on macOS.
const LONG = { timeoutMs: 600_000 } satisfies LinterCliLimits;

describe.skipIf(windows)("BiomeClient bounds on the Biome process tree", () => {
	// B1. Planted fault: the runner ends only the supervisor's direct child (the wrapper).
	test("an aborted lint ends the wrapper and the Biome binary under it, and rejects", async () => {
		const { command, ready } = writeWrappedBiome("biome-wrapped-hang", HANG);
		const controller = new AbortController();
		const linting = client(command, LONG).lint(await writeTarget(), controller.signal);
		await waitForFile(ready);
		expect(markedPids(marked.mark).length).toBeGreaterThanOrEqual(3);

		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(linting, 8_000);

		expect(outcome.status).toBe("rejected");
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// B10. The process writes the time its SIGTERM arrived by the wall clock, which this test reads too; the stop
	// grants it the 1 s grace, then the SIGKILL ends it, and the lint settles right after that.
	// Planted fault: a 4.5 s grace, which the 8 s window alone lets pass.
	test("an aborted lint ends a SIGTERM-ignoring process whose parent already exited", async () => {
		const term = path.join(dir, "biome-orphaning-hang.term");
		const recordTerm = `process.on("SIGTERM", () => {
	require("node:fs").writeFileSync(${JSON.stringify(term)}, String(Date.now()));
});
`;
		const { command, ready } = writeWrappedBiome("biome-orphaning-hang", recordTerm + HANG, { orphan: true });
		const controller = new AbortController();
		const linting = client(command, LONG).lint(await writeTarget(), controller.signal);
		await waitForFile(ready);

		controller.abort(new Error("the caller ended"));
		const outcome = await settleWithin(linting, 8_000);
		const settled = Date.now();

		expect(outcome.status).toBe("rejected");
		expect(markedPids(marked.mark)).toEqual([]);
		const afterTerm = settled - Number(fs.readFileSync(term, "utf8"));
		expect(afterTerm).toBeGreaterThanOrEqual(900);
		expect(afterTerm).toBeLessThan(2_000);
	}, 30_000);

	for (const ownSession of [false, true]) {
		test.skipIf(ownSession && !linux)(
			`a run whose CLI exits while a process it started lives on${ownSession ? " in a session of its own" : ""} ends with the CLI's result and leaves nothing${ownSession ? LEFT_GROUP : ""}`,
			async () => {
				const exited = path.join(dir, "straggler.exited");
				const command = writeFakeExecutable(
					dir,
					"biome-straggler",
					`require("node:child_process").spawn("sleep", ["600"], { stdio: "ignore", detached: ${ownSession} }).unref();
process.stdout.write("done");
require("node:fs").writeFileSync(${JSON.stringify(exited)}, "");
`,
				);
				const run = runLinterCli(command, [], dir, undefined, LONG);
				await waitForFile(exited);
				const outcome = await settleWithin(run, 8_000);

				expect(outcome).toEqual({ status: "fulfilled", value: { stdout: "done", stderr: "", exitCode: 0 } });
				expect(markedPids(marked.mark)).toEqual([]);
			},
			30_000,
		);
	}

	// B2. Planted fault: the client returns [] on `exceeded`.
	test("the time limit ends a lint whose caller never aborts, and the lint fails", async () => {
		const { command } = writeWrappedBiome("biome-wrapped-timeout", PRINT_REPORT + HANG);
		const outcome = await settleWithin(client(command, { timeoutMs: 1_000 }).lint(await writeTarget()), 8_000);

		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "Biome lint ended at its time limit; the file is unverified" }),
		});
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// Planted fault: format returns Biome's stdout whatever the run's outcome (a run a bound ended has none).
	test("the time limit ends a format whose Biome never exits, keeping the content", async () => {
		const { command } = writeWrappedBiome("biome-wrapped-format", HANG);
		const content = "export const value = 1;\n";
		const formatting = client(command, { timeoutMs: 1_000 }).format(path.join(dir, "example.ts"), content);

		const outcome = await settleWithin(formatting, 8_000);

		expect(outcome).toEqual({ status: "fulfilled", value: content });
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// Planted faults: (a) `--write <path>` in place of stdin, so the stand-in writes its partial output into the file;
	// (b) format returns Biome's stdout whatever the run's outcome. The stand-in begins its output before it makes its
	// ready file; the 3 s time limit leaves its start time to spare.
	test("a format the time limit ends after Biome began its output returns the supplied content and writes nothing", async () => {
		const target = path.join(dir, "example.ts");
		await Bun.write(target, "on disk\n");
		const { command, ready } = writeWrappedBiome("biome-partial-format", PARTIAL_FORMAT);
		const content = "export const value = 1;\n";
		const formatting = client(command, { timeoutMs: 3_000 }).format(target, content);
		await waitForFile(ready);
		const whileRunning = fs.readFileSync(target, "utf8");

		const outcome = await settleWithin(formatting, 10_000);

		expect(outcome).toEqual({ status: "fulfilled", value: content });
		expect({ whileRunning, after: fs.readFileSync(target, "utf8") }).toEqual({
			whileRunning: "on disk\n",
			after: "on disk\n",
		});
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	// Planted fault: format does not give its signal to the run, which then lasts to its 600 s bound.
	test("an aborted format ends Biome's tree, rejects, and writes nothing", async () => {
		const target = path.join(dir, "example.ts");
		await Bun.write(target, "on disk\n");
		const { command, ready } = writeWrappedBiome("biome-aborted-format", PARTIAL_FORMAT);
		const controller = new AbortController();
		const formatting = client(command, LONG).format(target, "export const value = 1;\n", controller.signal);
		await waitForFile(ready);

		controller.abort(new Error("the write's budget elapsed"));
		const outcome = await settleWithin(formatting, 8_000);

		expect(outcome.status).toBe("rejected");
		expect(markedPids(marked.mark)).toEqual([]);
		expect(fs.readFileSync(target, "utf8")).toBe("on disk\n");
	}, 30_000);

	// Planted fault: format returns Biome's stdout whatever the run's outcome (the output cap drops what it kept).
	test("the output cap ends a format whose Biome writes more than it, keeping the content", async () => {
		const { command } = writeWrappedBiome("biome-wrapped-format-flood", FLOOD);
		const content = "export const value = 1;\n";
		const formatting = client(command, { ...LONG, maxOutputBytes: MiB }).format(
			path.join(dir, "example.ts"),
			content,
		);

		const outcome = await settleWithin(formatting, 8_000);

		expect(outcome).toEqual({ status: "fulfilled", value: content });
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	test("the output cap ends a lint whose Biome writes more than it, and the lint fails", async () => {
		const { command } = writeWrappedBiome("biome-wrapped-flood", FLOOD);
		const outcome = await settleWithin(
			client(command, { ...LONG, maxOutputBytes: MiB }).lint(await writeTarget()),
			8_000,
		);

		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "Biome lint ended at its output cap; the file is unverified" }),
		});
		expect(markedPids(marked.mark)).toEqual([]);
	}, 30_000);

	test("the memory cap ends a Biome tree that outgrows it, and the lint fails with one warning", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const { command } = writeWrappedBiome("biome-wrapped-allocate", PRINT_REPORT + ALLOCATE);
		const linting = client(command, { ...LONG, maxRssBytes: 128 * MiB }).lint(await writeTarget());

		const outcome = await settleWithin(linting, 10_000);

		expect(outcome).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "Biome lint ended at its memory cap; the file is unverified" }),
		});
		expect(markedPids(marked.mark)).toEqual([]);
		const biomeWarnings = warn.mock.calls.map(([message]) => String(message)).filter(m => m.startsWith("Biome"));
		expect(biomeWarnings).toEqual([expect.stringContaining("memory cap")]);
	}, 30_000);

	test.skipIf(!linux)(
		`a process orphaned into a session of its own still counts toward the memory cap${LEFT_GROUP}`,
		async () => {
			const { command } = writeWrappedBiome("biome-orphaned-allocate", ALLOCATE, { orphan: true, ownSession: true });
			const result = await runLinterCli(command, [], dir, undefined, { ...LONG, maxRssBytes: 128 * MiB });

			expect(result.exceeded).toBe("memory");
			expect(markedPids(marked.mark)).toEqual([]);
		},
		30_000,
	);

	test.skipIf(!linux || !cc)(
		`a process whose main thread exited still counts toward the memory cap (Linux only: the process watches its own /proc stat)${ccSkip}`,
		async () => {
			const command = writeZombieLeaderCli("biome-zombie-leader", 320);
			const result = await runLinterCli(command, [], dir, undefined, { ...LONG, maxRssBytes: 256 * MiB });

			expect(result.exceeded).toBe("memory");
			expect(markedPids(marked.mark)).toEqual([]);
		},
		30_000,
	);

	// B3. Planted fault: the runner ignores `budgetMs`.
	test("a lint whose caller grants a longer budget than the runner's own runs to that budget", async () => {
		const command = writeFakeExecutable(dir, "biome-slow", `setTimeout(() => {\n${PRINT_REPORT}}, 2_500);\n`);
		const linting = client(command, { timeoutMs: 1_000 }).lint(await writeTarget(), undefined, 8_000);

		const outcome = await settleWithin(linting, 15_000);

		expect(outcome).toMatchObject({ status: "fulfilled", value: [{ message: "stand-in diagnostic" }] });
	}, 30_000);

	// B4. Planted fault: the supervisor ignores the host's death. Nothing else can end the run within 3 s: its deadline
	// is 600 s and the binary never exits.
	for (const ownSession of [false, true]) {
		test.skipIf(ownSession && !linux).each([
			["process.exit", 0],
			["a Ctrl-C during shutdown", 130],
		] as const)(
			`%s of the process that runs the lint ends a SIGTERM-ignoring Biome binary ${ownSession ? `in a session of its own${LEFT_GROUP}` : "in the run's process group"}`,
			async (exit, code) => {
				const { command, ready } = writeWrappedBiome(
					ownSession ? "biome-exit-own-session" : "biome-exit-group",
					IGNORE_TERM + HANG,
					{
						ownSession,
					},
				);
				const host = await lintFromHost(
					command,
					ready,
					exit === "process.exit" ? "process.exit(0);" : CTRL_C_DURING_SHUTDOWN,
				);

				expect(host.exitCode, host.stderr).toBe(code);
				expect(await survivorsAfter(marked.mark, 3_000)).toEqual([]);
			},
			60_000,
		);
	}

	// B5 (round-9 finding 2). Planted fault: the hard stop kills a listed set once and returns, without the loop that
	// ends at ECHILD. The worker left the run's group and holds a child of its own before the host dies, so a single
	// listing of the supervisor's children cannot hold that child whatever the timing: it moves to the supervisor only
	// once the worker is dead.
	test.skipIf(!linux)(
		`a worker that left the run's group, and what it starts with setsid() once the host is gone, are all ended${LEFT_GROUP}`,
		async () => {
			const ready = path.join(dir, "late-setsid.ready");
			const worker = path.join(dir, "late-setsid.sh");
			fs.writeFileSync(
				worker,
				`#!/bin/sh
trap '' TERM
setsid sh -c 'trap "" TERM; exec sleep 600' &
: > "${ready}"
while kill -0 "$HOST_PID" 2>/dev/null; do sleep 0.01; done
setsid sh -c 'trap "" TERM; sleep 600 & exec sleep 600' &
exec sleep 600
`,
			);
			fs.chmodSync(worker, 0o755);
			const command = writeFakeExecutable(
				dir,
				"biome-late-setsid",
				`require("node:child_process").spawn("setsid", [${JSON.stringify(worker)}], { stdio: "ignore" });\n${IGNORE_TERM}${HANG}`,
			);
			const host = await lintFromHost(command, ready, "process.exit(0);");

			expect(host.exitCode, host.stderr).toBe(0);
			expect(await survivorsAfter(marked.mark, 3_000)).toEqual([]);
		},
		60_000,
	);
});

/**
 * Lint with `command` from a host process that runs `exit` (statements) once `ready` exists, with a run deadline of
 * 600 s. The host passes its pid to the run as `HOST_PID`. Returns how the host exited.
 */
async function lintFromHost(
	command: string,
	ready: string,
	exit: string,
): Promise<{ exitCode: number | null; stderr: string }> {
	const host = path.join(dir, "lint-host.ts");
	fs.writeFileSync(
		host,
		`import * as fs from "node:fs";
import { BiomeClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-client"))};
const [command, target, cwd, ready] = process.argv.slice(2);
Bun.env.HOST_PID = String(process.pid);
const client = new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, cwd, { timeoutMs: 600_000 });
void client.lint(target).catch(() => {});
while (!fs.existsSync(ready)) await Bun.sleep(5);
${exit}
`,
	);
	const run = Bun.spawn([process.execPath, host, command, await writeTarget(), dir, ready], {
		env: { ...Bun.env, [MARK_ENV]: marked.mark },
		stdout: "ignore",
		stderr: "pipe",
	});
	const stderr = new Response(run.stderr).text();
	const exited = await settleWithin(run.exited, 30_000);
	if (exited.status === "pending") run.kill("SIGKILL");
	return { exitCode: run.exitCode, stderr: await stderr };
}

/**
 * A CLI whose main thread exits at once while its other thread, once the process's own stat reads as a zombie, takes
 * `mib` MiB of resident memory and holds it: the process's own status then has no VmRSS line. Built with {@link cc}.
 */
function writeZombieLeaderCli(name: string, mib: number): string {
	const source = path.join(dir, `${name}.c`);
	const binary = path.join(dir, name);
	fs.writeFileSync(
		source,
		`#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static size_t bytes;
static volatile char *held;

static int leader_exited(void) {
	char stat[512];
	FILE *file = fopen("/proc/self/stat", "r");
	if (!file) return 0;
	size_t length = fread(stat, 1, sizeof stat - 1, file);
	fclose(file);
	stat[length] = 0;
	char *end = strrchr(stat, ')');
	return end && end[1] == ' ' && end[2] == 'Z';
}

static void *hold(void *unused) {
	(void)unused;
	while (!leader_exited()) usleep(10000);
	held = malloc(bytes);
	if (!held) return NULL;
	for (size_t offset = 0; offset < bytes; offset += 4096) held[offset] = 1;
	for (;;) pause();
	return NULL;
}

int main(int argc, char **argv) {
	if (argc < 2) return 2;
	bytes = strtoull(argv[1], NULL, 10) << 20;
	pthread_t thread;
	if (pthread_create(&thread, NULL, hold, NULL) != 0) return 2;
	pthread_exit(NULL);
}
`,
	);
	const build = Bun.spawnSync([cc ?? "cc", "-O1", "-pthread", "-o", binary, source], { stderr: "pipe" });
	if (build.exitCode !== 0) throw new Error(`cc failed: ${build.stderr.toString()}`);
	const command = path.join(dir, `${name}.sh`);
	fs.writeFileSync(command, `#!/bin/sh\nexec '${binary}' ${mib}\n`);
	fs.chmodSync(command, 0o755);
	return command;
}

describe.skipIf(windows)("SwiftLintClient bounds", () => {
	const swiftlint = (command: string, limits: LinterCliLimits) =>
		new SwiftLintClient(
			{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
			dir,
			limits,
		);

	// B2. Planted fault: the client returns [] on `exceeded`.
	test.each([
		["time limit", HANG, { timeoutMs: 1_000 }],
		["output cap", FLOOD, { ...LONG, maxOutputBytes: MiB }],
		["memory cap", ALLOCATE, { ...LONG, maxRssBytes: 128 * MiB }],
	] as const)(
		"a SwiftLint run its %s ends fails instead of reporting the file clean",
		async (bound, source, limits) => {
			const command = writeFakeExecutable(dir, "swiftlint-stand-in", source);
			const outcome = await settleWithin(
				swiftlint(command, limits).lint(await writeTarget("example.swift")),
				10_000,
			);

			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: `SwiftLint ended at its ${bound}; the file is unverified` }),
			});
			expect(markedPids(marked.mark)).toEqual([]);
		},
		30_000,
	);
});

type BunSpawnOptions = Bun.SpawnOptions.SpawnOptions<
	Bun.SpawnOptions.Writable,
	Bun.SpawnOptions.Readable,
	Bun.SpawnOptions.Readable
>;

/**
 * Swap the script of each run's supervisor (the spawn whose environment carries the run's spec) for one that exits 70
 * at once, as a supervisor whose own script failed does; the linter never starts. `swapped()` counts the swaps.
 */
function failSupervisors(): { swapped: () => number; restore: () => void } {
	const realSpawn = Bun.spawn;
	let swapped = 0;
	const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: BunSpawnOptions) => {
		if (options?.env?.OMP_BOUNDED_RUN_SPEC === undefined) return realSpawn(cmd, options);
		swapped++;
		const script = cmd.indexOf("-e") + 1;
		return realSpawn(
			cmd.map((arg, index) => (index === script ? "process.exit(70)" : arg)),
			options,
		);
	}) as typeof Bun.spawn);
	return { swapped: () => swapped, restore: () => spawn.mockRestore() };
}

describe.skipIf(windows)("linter runs whose supervisor fails", () => {
	// B7. Planted fault: a failed supervisor read as a failed CLI run, so the lint reports the file clean.
	test("a SwiftLint run whose supervisor fails rejects as unverified", async () => {
		const supervisors = failSupervisors();
		try {
			const command = writeFakeExecutable(dir, "linter-never-run", PRINT_REPORT);
			const linting = new SwiftLintClient(
				{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
				dir,
				LONG,
			).lint(await writeTarget("example.swift"));
			const outcome = await settleWithin(linting, 10_000);

			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({
					message: "SwiftLint did not finish (the supervisor's script failed); the file is unverified",
				}),
			});
			// Control: the run started one supervisor, and its script was the one swapped.
			expect(supervisors.swapped()).toBe(1);
		} finally {
			supervisors.restore();
		}
	});

	// A failed supervisor has not seen the run's processes end, so a Biome run's owner keeps it as unobservable, and
	// the scheduler then starts no further Biome scan in this process: hence `runBiome` with an owner of its own here,
	// not a lint. Planted fault: a failed supervisor read as the run's confirmed end, so the owner lets the run go.
	test("a Biome run whose supervisor fails rejects, and its owner keeps it as unobservable", async () => {
		const supervisors = failSupervisors();
		try {
			const command = writeFakeExecutable(dir, "linter-never-run", PRINT_REPORT);
			const owner = new BiomeRunOwner();
			const running = runBiome(["lint", await writeTarget()], dir, command, undefined, LONG, owner);
			const outcome = await settleWithin(running, 10_000);

			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: BIOME_EXIT_UNOBSERVABLE }),
			});
			expect(owner.runs.map(run => run.state)).toEqual(["unobservable"]);
			// Control: the run started one supervisor, and its script was the one swapped.
			expect(supervisors.swapped()).toBe(1);
		} finally {
			supervisors.restore();
		}
	});
});

// The supervisor's environment carries each of the linter's variables as `OMP_BOUNDED_RUN_ENV_<n>=NAME=value`, so a
// variable whose `NAME=value` is 131,060 bytes fits the linter's own exec (Linux takes at most 131,071 bytes and a NUL
// per string) but not the supervisor's.
describe.skipIf(windows)("linter runs whose supervisor cannot start", () => {
	const HUGE_ENV = "OMP_BIOME_TEST_HUGE";

	// B8. Planted fault: a supervisor that cannot start read as a failed CLI run, so the lint reports the file clean.
	test.skipIf(!linux).each(["Biome lint", "SwiftLint"] as const)(
		"a %s run whose supervisor cannot start rejects as unverified (Linux only: an exec takes at most 128 KiB per string)",
		async linter => {
			const command = writeFakeExecutable(dir, "linter-never-run", PRINT_REPORT);
			Bun.env[HUGE_ENV] = "x".repeat(131_060 - HUGE_ENV.length - 1);
			try {
				// Control: the linter alone starts with this environment.
				const direct = Bun.spawn([command, "probe"], { cwd: dir, env: Bun.env, stdout: "pipe", stderr: "ignore" });
				expect(await direct.exited).toBe(0);
				const linting =
					linter === "SwiftLint"
						? new SwiftLintClient(
								{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
								dir,
								LONG,
							).lint(await writeTarget("example.swift"))
						: client(command, LONG).lint(await writeTarget());
				const outcome = await settleWithin(linting, 10_000);

				expect(outcome).toMatchObject({
					status: "rejected",
					reason: expect.objectContaining({
						message: expect.stringMatching(
							new RegExp(
								`^${linter} did not finish \\(the supervisor could not start: .*(E2BIG|argument list too long).*\\); the file is unverified$`,
								"i",
							),
						),
					}),
				});
			} finally {
				delete Bun.env[HUGE_ENV];
			}
		},
	);

	// Control of the decision that a missing SwiftLint keeps the result it had before, no diagnostics and no throw,
	// while a missing Biome reports its diagnostics incomplete, naming the spawn error.
	// B9. On the Windows path (process.platform reads win32, so runBounded runs the linter itself) the same holds.
	// Planted fault: the Windows path throws the spawn error, so the lint rejects as if its supervisor could not start.
	test.each([
		["Biome lint", process.platform],
		["SwiftLint", process.platform],
		["Biome lint", "win32"],
		["SwiftLint", "win32"],
	] as const)(
		"a %s run whose linter cannot be found does not reject as unverified (%s path)",
		async (linter, platform) => {
			const command = path.join(dir, "no-such-linter");
			const target = await writeTarget(linter === "SwiftLint" ? "example.swift" : undefined);
			const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
			try {
				const linting =
					linter === "SwiftLint"
						? new SwiftLintClient(
								{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
								dir,
								LONG,
							).lint(target)
						: client(command, LONG).lint(target);
				const outcome = await settleWithin(linting, 10_000);

				if (linter === "SwiftLint") expect(outcome).toEqual({ status: "fulfilled", value: [] });
				else {
					expect(outcome).toMatchObject({
						status: "rejected",
						reason: expect.objectContaining({
							message: `Biome diagnostics incomplete: command exited with code -1 (${command}: ENOENT)`,
						}),
					});
				}
			} finally {
				if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
			}
		},
	);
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
