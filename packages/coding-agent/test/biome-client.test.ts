import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { clearLinterClientCache, runLinterRequest } from "../src/lsp/clients";
import { BiomeClient, runLinterCli } from "../src/lsp/clients/biome-client";
import type { LinterCliLimits } from "../src/lsp/clients/biome-process";
import { SwiftLintClient } from "../src/lsp/clients/swiftlint-client";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import { writeFakeExecutable } from "./helpers/fake-executable";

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
	tmp = TempDir.createSync("omp-biome-client-test-");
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
		`require("node:fs").writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));\n${start}`,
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
		`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${source}`,
	);
	return { command, pidFile };
}

describe("BiomeClient format", () => {
	test("formats the supplied content instead of stale on-disk content", async () => {
		const target = path.join(dir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(target, "export const stale = true;\n");
		const command = writeFakeExecutable(
			dir,
			"biome",
			`import * as fs from "node:fs";
const [command, flag, target] = process.argv.slice(2);
if (command !== "format" || flag !== "--write" || target !== ${JSON.stringify(target)}) process.exit(7);
if (fs.readFileSync(target, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
fs.writeFileSync(target, ${JSON.stringify(formatted)});
`,
		);
		expect(await client(command).format(target, unformatted)).toBe(formatted);
		expect(await Bun.file(target).text()).toBe(formatted);
	});

	test("returns the original content when Biome fails", async () => {
		const command = writeFakeExecutable(dir, "biome-failure", "process.exit(1);\n");
		const content = "export const value = 1;\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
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

	test("a format the runner's timeout ends after Biome began writing leaves the supplied content on disk", async () => {
		const target = path.join(dir, "example.ts");
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
			"biome-partial-format",
			`require("node:fs").writeFileSync(process.argv.at(-1), "export const val");\n${HANG}`,
		);
		const content = "export const value = 1;\n";
		const formatting = client(command, { timeoutMs: 4_000 }).format(target, content);
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);

		const outcome = await settleWithin(formatting, 15_000);

		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		expect(outcome).toEqual({ status: "fulfilled", value: content });
		expect(fs.readFileSync(target, "utf8")).toBe(content);
	}, 40_000);

	test("an aborted format ends Biome's tree and rejects without writing the file again", async () => {
		const target = path.join(dir, "example.ts");
		const partial = "export const val";
		const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
			"biome-aborted-format",
			`require("node:fs").writeFileSync(process.argv.at(-1), ${JSON.stringify(partial)});\n${HANG}`,
		);
		const controller = new AbortController();
		const formatting = client(command).format(target, "export const value = 1;\n", controller.signal);
		const child = await waitForPid(childPidFile);
		const wrapper = await waitForPid(wrapperPidFile);
		expect(await waitUntil(() => fs.readFileSync(target, "utf8") === partial, 5_000)).toBe(true);

		controller.abort();
		const outcome = await settleWithin(formatting, 15_000);

		expect(outcome.status).toBe("rejected");
		expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		// The caller that aborted owns the file now: a write-back here could land after that caller moved on.
		expect(fs.readFileSync(target, "utf8")).toBe(partial);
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
