import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { acquireLinterClient, clearLinterClientCache, runLinterRequest } from "../src/lsp/clients";
import { BiomeClient } from "../src/lsp/clients/biome-client";
import { nextBiomeRequest, scheduleBiomeScan } from "../src/lsp/clients/biome-scheduler";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import { writeFakeExecutable } from "./helpers/fake-executable";

const tempDirs: string[] = [];
const ownedClients: BiomeClient[] = [];
const repoRoot = path.resolve(import.meta.dir, "../../..");

function resolveRepoBiome(): string | null {
	const platformPackages: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, string[]>>>> = {
		darwin: { arm64: ["cli-darwin-arm64"], x64: ["cli-darwin-x64"] },
		linux: {
			arm64: ["cli-linux-arm64", "cli-linux-arm64-musl"],
			x64: ["cli-linux-x64", "cli-linux-x64-musl"],
		},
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

afterEach(async () => {
	await Promise.all(ownedClients.splice(0).map(client => client.dispose()));
	await clearLinterClientCache();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
});

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-biome-client-test-"));
	tempDirs.push(dir);
	return dir;
}

async function createFakeBiomeCommand(
	tempDir: string,
	expectedInput: string,
	formattedOutput: string,
): Promise<string> {
	const expectedInputPath = path.join(tempDir, "expected-input.ts");
	const formattedOutputPath = path.join(tempDir, "formatted-output.ts");
	await Bun.write(expectedInputPath, expectedInput);
	await Bun.write(formattedOutputPath, formattedOutput);
	return writeFakeExecutable(
		tempDir,
		"biome",
		`import * as fs from "node:fs";
const [command, flag, target] = process.argv.slice(2);
if (command !== "format") process.exit(7);
if (flag !== "--write") process.exit(8);
if (target !== ${JSON.stringify(path.join(tempDir, "example.ts"))}) process.exit(10);
if (fs.readFileSync(target, "utf8") !== fs.readFileSync(${JSON.stringify(expectedInputPath)}, "utf8")) process.exit(9);
fs.copyFileSync(${JSON.stringify(formattedOutputPath)}, target);
`,
	);
}

function biomeConfig(command: string): ServerConfig {
	return {
		command: "biome",
		fileTypes: [".ts"],
		rootMarkers: [],
		resolvedCommand: command,
	};
}

describe("BiomeClient format", () => {
	test("formats the supplied content instead of stale on-disk content", async () => {
		const tempDir = await makeTempDir();
		const targetFile = path.join(tempDir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(targetFile, "export const stale = true;\n");
		const command = await createFakeBiomeCommand(tempDir, unformatted, formatted);
		const result = await new BiomeClient(biomeConfig(command), tempDir).format(targetFile, unformatted);

		expect(result).toBe(formatted);
		expect(await Bun.file(targetFile).text()).toBe(formatted);
	});

	test.skipIf(repoBiome === null)("formats config-included TypeScript with a real Biome", async () => {
		const root = await fs.realpath(await makeTempDir());
		await Bun.write(
			path.join(root, "biome.json"),
			JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**/*.ts"] } }),
		);
		const targetFile = path.join(root, "src", "configured.ts");
		const unformatted = "export const configured:number=1\n";
		await Bun.write(targetFile, unformatted);

		const result = await new BiomeClient(biomeConfig(repoBiome as string), root).format(targetFile, unformatted);

		expect(result).toBe("export const configured: number = 1;\n");
	});

	test.skipIf(repoBiome === null)("leaves config-excluded content unchanged with a real Biome", async () => {
		const root = await fs.realpath(await makeTempDir());
		await Bun.write(
			path.join(root, "biome.json"),
			JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**/*.ts"] } }),
		);
		const targetFile = path.join(root, "excluded", "excluded.ts");
		const unformatted = "export const excluded:number=1\n";
		await Bun.write(targetFile, unformatted);

		const result = await new BiomeClient(biomeConfig(repoBiome as string), root).format(targetFile, unformatted);

		expect(result).toBe(unformatted);
	});

	test("returns the original content when Biome fails", async () => {
		const tempDir = await makeTempDir();
		const command = writeFakeExecutable(tempDir, "biome-failure", "process.exit(1);\n");
		const targetFile = path.join(tempDir, "example.ts");
		const content = "export const value = 1;\n";

		const result = await new BiomeClient(biomeConfig(command), tempDir).format(targetFile, content);

		expect(result).toBe(content);
	});
});

describe("BiomeClient lint", () => {
	test("cancels a hung Biome process when diagnostics are aborted", async () => {
		const tempDir = await makeTempDir();
		// Never exits on its own: the timer keeps the hung stub alive until the abort kills it.
		const command = writeFakeExecutable(tempDir, "biome-hang", "setInterval(() => {}, 60_000);\n");
		const targetFile = path.join(tempDir, "example.ts");
		await Bun.write(targetFile, "export const value = 1;\n");
		const started = Date.now();

		let rejected = false;
		try {
			await new BiomeClient(biomeConfig(command), tempDir).lint(targetFile, AbortSignal.timeout(50));
		} catch {
			rejected = true;
		}

		expect(rejected).toBe(true);
		expect(Date.now() - started).toBeLessThan(2_000);
	}, 5_000);

	test.skipIf(repoBiome === null)("surfaces Biome 2.x --reporter=json diagnostics", async () => {
		const tempDir = await makeTempDir();
		await Bun.write(
			path.join(tempDir, "biome.json"),
			`${JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } })}\n`,
		);
		const targetFile = path.join(tempDir, "lint-me.ts");
		// `x == 2` triggers lint/suspicious/noDoubleEquals (a recommended rule).
		await Bun.write(targetFile, "const x: number = 1;\nif (x == 2) {\n}\n");

		const diagnostics = await new BiomeClient(biomeConfig(repoBiome as string), tempDir).lint(targetFile);

		const doubleEquals = diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals");
		expect(doubleEquals).toBeDefined();
		expect(doubleEquals?.source).toBe("biome");
		expect(doubleEquals?.severity).toBe(1);
		expect(doubleEquals?.message).toContain("==");
		// Biome reports `==` at line 2, columns 7-9 (1-indexed); LSP ranges are
		// 0-indexed, so the mapping must land on line 1, characters 6-8.
		expect(doubleEquals?.range).toEqual({
			start: { line: 1, character: 6 },
			end: { line: 1, character: 8 },
		});
	});

	test.skipIf(repoBiome === null)(
		"ignores excluded files but reports included findings with a real Biome",
		async () => {
			const root = await fs.realpath(await makeTempDir());
			await Bun.write(
				path.join(root, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { includes: ["**", "!excluded/**"] },
				}),
			);
			const excludedTarget = path.join(root, "excluded", "lint-me.ts");
			const includedTarget = path.join(root, "included", "lint-me.ts");
			const content = "const x: number = 1;\nif (x == 2) {\n}\n";
			await Bun.write(excludedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = new BiomeClient(biomeConfig(repoBiome as string), root);
			ownedClients.push(biome);

			await expect(biome.lint(excludedTarget)).resolves.toEqual([]);
			const diagnostics = await biome.lint(includedTarget);
			expect(diagnostics.find(d => d.code === "lint/suspicious/noDoubleEquals")).toBeDefined();
		},
	);

	test.skipIf(repoBiome === null)(
		"reports a file type Biome cannot handle as incomplete with a real Biome",
		async () => {
			const root = await fs.realpath(await makeTempDir());
			await Bun.write(
				path.join(root, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const target = path.join(root, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = new BiomeClient(biomeConfig(repoBiome as string), root);
			ownedClients.push(biome);

			await expect(biome.lint(target)).rejects.toThrow(
				/unsupported file type: Biome could not determine the language/,
			);
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores an unknown file type Biome is configured to ignore with a real Biome",
		async () => {
			const root = await fs.realpath(await makeTempDir());
			await Bun.write(
				path.join(root, "biome.json"),
				JSON.stringify({
					linter: { enabled: true, rules: { recommended: true } },
					files: { ignoreUnknown: true },
				}),
			);
			const target = path.join(root, "notes.txt");
			await Bun.write(target, "plain notes\n");
			const biome = new BiomeClient(biomeConfig(repoBiome as string), root);
			ownedClients.push(biome);

			await expect(biome.lint(target)).resolves.toEqual([]);
		},
	);

	test.skipIf(repoBiome === null)(
		"ignores a Biome-protected file but reports included findings with a real Biome",
		async () => {
			const root = await fs.realpath(await makeTempDir());
			await Bun.write(
				path.join(root, "biome.json"),
				JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
			);
			const protectedTarget = path.join(root, "package-lock.json");
			const includedTarget = path.join(root, "included.json");
			const content = '{"a":1,"a":2}\n';
			await Bun.write(protectedTarget, content);
			await Bun.write(includedTarget, content);
			const biome = new BiomeClient(biomeConfig(repoBiome as string), root);
			ownedClients.push(biome);

			await expect(biome.lint(protectedTarget)).resolves.toEqual([]);
			const diagnostics = await biome.lint(includedTarget);
			expect(diagnostics.find(d => d.code === "lint/suspicious/noDuplicateObjectKeys")).toBeDefined();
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
		const { client, target } = await lintFixture(`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}, ${JSON.stringify(finding)}]
}));
process.stderr.write("native diagnostic context\\n");
`);
		await expect(client.lint(target)).rejects.toThrow(reason);
	});

	test("returns a located target error alongside a protection note", async () => {
		const { client, target } = await lintFixture(`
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
`);
		expect(await client.lint(target)).toEqual([
			{
				range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
				severity: 1,
				source: "biome",
				code: "lint/suspicious/noDoubleEquals",
				message: "Use strict equality",
			},
		]);
	});

	test("keeps a located project info diagnostic when no files were processed", async () => {
		const { client, target } = await lintFixture(`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: { changed: 0, unchanged: 0 },
	diagnostics: [{
		category: "project", severity: "info", message: "Located project information",
		location: { path: target, start: { line: 2, column: 3 }, end: { line: 2, column: 5 } }
	}]
}));
`);
		expect(await client.lint(target)).toEqual([
			{
				range: { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
				severity: 3,
				source: "biome",
				code: "project",
				message: "Located project information",
			},
		]);
	});

	test.each([
		{ name: "missing", summary: undefined },
		{ name: "changed-file", summary: { changed: 1, unchanged: 0 } },
		{ name: "unchanged-file", summary: { changed: 0, unchanged: 1 } },
	])("rejects a protection-shaped note with a $name summary", async ({ summary }) => {
		const { client, target } = await lintFixture(`
const target = process.argv.at(-1);
console.log(JSON.stringify({
	summary: ${JSON.stringify(summary)},
	diagnostics: [{
		category: "project", severity: "info", message: "Protected by Biome",
		location: { path: target, start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
	}]
}));
`);
		await expect(client.lint(target)).rejects.toThrow(/unusable diagnostic location/);
	});

	test.skipIf(repoBiome === null)("returns no diagnostics for a clean file", async () => {
		const tempDir = await makeTempDir();
		await Bun.write(
			path.join(tempDir, "biome.json"),
			`${JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } })}\n`,
		);
		const targetFile = path.join(tempDir, "clean.ts");
		await Bun.write(targetFile, "export const value = 1;\n");

		const diagnostics = await new BiomeClient(biomeConfig(repoBiome as string), tempDir).lint(targetFile);

		expect(diagnostics).toEqual([]);
	});
});

async function lintFixture(
	source: string,
): Promise<{ root: string; target: string; command: string; client: BiomeClient }> {
	const root = await makeTempDir();
	const target = path.join(root, "target.ts");
	await Bun.write(target, "export const value = 1;\n");
	const command = writeFakeExecutable(root, "biome-lifecycle", source);
	const client = new BiomeClient({ ...biomeConfig(command), command }, root);
	ownedClients.push(client);
	return { root, target, command, client };
}

async function waitForFile(file: string): Promise<void> {
	// Real child processes publish readiness through the filesystem. A mocked
	// clock cannot drive their startup or process-tree termination.
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		if (
			await fs.stat(file).then(
				() => true,
				() => false,
			)
		)
			return;
		await Bun.sleep(10);
	}
	throw new Error(`Fixture did not create ${file}`);
}

describe("Biome lifecycle", () => {
	test.each([
		{ name: "missing report", output: "", code: 1, reason: /no JSON report/ },
		{ name: "malformed JSON", output: "{broken", code: 0, reason: /malformed JSON/ },
		{ name: "missing diagnostics array", output: "{}", code: 0, reason: /diagnostics array/ },
		{
			name: "report for another target",
			output:
				'{"diagnostics":[{"message":"wrong target","severity":"error","location":{"path":"other.ts","start":{"line":1,"column":1}}}]}',
			code: 0,
			reason: /target/,
		},
		{
			name: "unusable diagnostic",
			output: '{"diagnostics":[{"message":"schema drift","severity":"error"}]}',
			code: 0,
			reason: /location/,
		},
		{ name: "failed command despite empty JSON", output: '{"diagnostics":[]}', code: 7, reason: /code 7/ },
	])("does not report $name as a clean file", async ({ output, code, reason }) => {
		const { client, target } = await lintFixture(
			`process.stdout.write(${JSON.stringify(output)}); process.exit(${code});`,
		);
		await expect(client.lint(target)).rejects.toThrow(reason);
	});

	test.each([
		{ name: "missing", output: "" },
		{ name: "malformed", output: "{broken" },
	])("retains CLI stderr when an exit-1 $name report is unusable", async ({ output }) => {
		const { client, target } = await lintFixture(`
process.stdout.write(${JSON.stringify(output)});
process.stderr.write("  Invalid configuration:\\n\\tunknown field badOption\\n");
process.exit(1);
`);
		await expect(client.lint(target)).rejects.toThrow("badOption");
	});

	test("retains CLI stderr when a report uses an unrecognized severity", async () => {
		const { client, target } = await lintFixture(`
const target = process.argv.at(-1);
process.stdout.write(JSON.stringify({ diagnostics: [{ message: "drift", severity: "bogus", location: { path: target, start: { line: 1, column: 1 } } }] }));
process.stderr.write("schema version mismatch\\n");
`);
		await expect(client.lint(target)).rejects.toThrow(
			/unrecognized diagnostic severity: bogus.*schema version mismatch/,
		);
	});

	test("distinguishes valid empty success from findings at lint exit 1", async () => {
		const { client, target } = await lintFixture(`
const fs = require("node:fs");
const target = process.argv.at(-1);
const dirty = fs.readFileSync(target, "utf8").includes("dirty");
console.log(JSON.stringify({diagnostics: dirty ? [{
	category: "lint/suspicious/noDoubleEquals", severity: "error", message: "Use strict equality",
	location: {path: target, start: {line: 1, column: 2}, end: {line: 1, column: 4}}
}] : []}));
process.exit(dirty ? 1 : 0);
`);
		expect(await client.lint(target)).toEqual([]);
		await Bun.write(target, "dirty\n");
		expect(await client.lint(target)).toEqual([
			{
				range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } },
				severity: 1,
				source: "biome",
				code: "lint/suspicious/noDoubleEquals",
				message: "Use strict equality",
			},
		]);
	});

	test("serializes projects, coalesces queued consumers and cancels only their own work", async () => {
		const root = await makeTempDir();
		const gate = path.join(root, "release");
		const log = path.join(root, "attempts");
		const lock = path.join(root, "lock");
		const overlap = path.join(root, "overlap");
		const command = writeFakeExecutable(
			root,
			"biome-queue",
			`
const fs = require("node:fs");
const path = require("node:path");
const target = path.basename(process.argv.at(-1));
let ownsLock = false;
try { fs.closeSync(fs.openSync(${JSON.stringify(lock)}, "wx")); ownsLock = true; }
catch { fs.writeFileSync(${JSON.stringify(overlap)}, "overlap"); }
fs.appendFileSync(${JSON.stringify(log)}, target + "\\n");
fs.writeFileSync(${JSON.stringify(root)} + "/" + target + ".started", "started");
if (target === "first.ts") while (!fs.existsSync(${JSON.stringify(gate)})) await Bun.sleep(10);
if (ownsLock) fs.unlinkSync(${JSON.stringify(lock)});
console.log('{"diagnostics":[]}');
`,
		);
		const other = path.join(root, "other");
		await fs.mkdir(other);
		const first = path.join(root, "first.ts");
		const second = path.join(other, "second.ts");
		const queued = path.join(other, "queued.ts");
		await Promise.all([first, second, queued].map(file => Bun.write(file, "export const value = 1;\n")));
		const a = new BiomeClient(biomeConfig(command), root);
		const b = new BiomeClient(biomeConfig(command), other);
		ownedClients.push(a, b);
		const active = a.lint(first);
		await waitForFile(path.join(root, "first.ts.started"));
		const one = new AbortController();
		const cancelled = new AbortController();
		const abandoned = b.lint(second, one.signal).then(
			() => "completed",
			error => String(error),
		);
		const retained = b.lint(second);
		const neverStarted = b.lint(queued, cancelled.signal).then(
			() => "completed",
			error => String(error),
		);
		try {
			// Allow independently launched OS processes to contend for the lock.
			// Coalescing is also checked by the final attempt count, not timing.
			await Bun.sleep(100);
			one.abort(new Error("one consumer cancelled"));
			cancelled.abort(new Error("queued request cancelled"));
		} finally {
			await Bun.write(gate, "release");
		}
		await Promise.all([active, retained]);
		expect(await abandoned).toMatch(/cancel/i);
		expect(await neverStarted).toMatch(/cancel/i);
		const attempts = (await Bun.file(log).text()).trim().split("\n");
		expect(attempts.filter(file => file === "second.ts")).toHaveLength(1);
		expect(attempts).not.toContain("queued.ts");
		expect(await Bun.file(overlap).exists()).toBe(false);
		// A completed result must not be reused after dependency/config changes.
		await Bun.write(path.join(other, "dependency.ts"), "export const changed = true;\n");
		await Bun.write(path.join(other, "biome.json"), '{"linter":{"enabled":true}}\n');
		await b.lint(second);
		expect((await Bun.file(log).text()).split("\n").filter(file => file === "second.ts")).toHaveLength(2);
	}, 10_000);

	test("does not reuse an active snapshot after dependency and configuration changes", async () => {
		const root = await makeTempDir();
		const dependency = path.join(root, "dependency.ts");
		const config = path.join(root, "biome.json");
		const started = path.join(root, "started");
		const release = path.join(root, "release");
		const target = path.join(root, "target.ts");
		await Bun.write(target, "export const unchanged = 1;\n");
		await Bun.write(dependency, "old dependency");
		await Bun.write(config, '{"formatter":{"indentWidth":2}}\n');
		const command = writeFakeExecutable(
			root,
			"biome-active-snapshot",
			`
const fs = require("node:fs");
const target = process.argv.at(-1);
const snapshot = fs.readFileSync(${JSON.stringify(dependency)}, "utf8") + ":" +
	JSON.parse(fs.readFileSync(${JSON.stringify(config)}, "utf8")).formatter.indentWidth;
if (!fs.existsSync(${JSON.stringify(started)})) {
	fs.writeFileSync(${JSON.stringify(started)}, "started");
	while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
}
console.log(JSON.stringify({diagnostics:[{message:snapshot, severity:"warning", category:"lint/snapshot",
	location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
`,
		);
		const client = new BiomeClient(biomeConfig(command), root);
		ownedClients.push(client);
		const active = client.lint(target);
		await waitForFile(started);
		let latest: Promise<Diagnostic[]> | undefined;
		try {
			await Bun.write(dependency, "new dependency");
			await Bun.write(config, '{"formatter":{"indentWidth":4}}\n');
			latest = client.lint(target);
		} finally {
			await Bun.write(release, "release");
		}
		await active;
		expect((await latest)?.map(diagnostic => diagnostic.message)).toEqual(["new dependency:4"]);
	}, 10_000);

	test("a superseded active target cannot clear the latest state's finding", async () => {
		const root = await makeTempDir();
		const started = path.join(root, "started");
		const command = writeFakeExecutable(
			root,
			"biome-superseded",
			`
const fs = require("node:fs");
const target = process.argv.at(-1);
const content = fs.readFileSync(target, "utf8").trim();
if (content === "old") {
	fs.writeFileSync(${JSON.stringify(started)}, "started");
	await Bun.sleep(30000);
}
console.log(JSON.stringify({diagnostics:[{message:content, severity:"error", category:"lint/test",
	location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
process.exit(1);
`,
		);
		const target = path.join(root, "target.ts");
		await Bun.write(target, "old\n");
		const client = new BiomeClient(biomeConfig(command), root);
		ownedClients.push(client);
		const controller = new AbortController();
		let settled = false;
		const old = client.lint(target, controller.signal).then(
			() => {
				settled = true;
				return "completed";
			},
			error => {
				settled = true;
				return String(error);
			},
		);
		try {
			await waitForFile(started);
			await Bun.write(target, "latest\n");
			const latest = await client.lint(target);
			expect(settled).toBe(true);
			expect(await old).toMatch(/supersed|cancel/i);
			expect(latest.map(diagnostic => diagnostic.message)).toEqual(["latest"]);
		} finally {
			controller.abort(new Error("test cleanup"));
			await old;
		}
	}, 10_000);

	test("queues a same-state request under another identity behind the active scan instead of cancelling it", async () => {
		const target = "/biome-identity-queue/target.ts";
		const events: string[] = [];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finding = (message: string): Diagnostic => ({
			message,
			severity: 2,
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		});
		// Two sessions resolve different executables or arguments for the same unchanged bytes.
		const first = scheduleBiomeScan({}, nextBiomeRequest(), target, "unchanged", "identity-a", async signal => {
			events.push("a started");
			signal.addEventListener("abort", () => events.push("a aborted"), { once: true });
			started.resolve();
			await release.promise;
			events.push("a finished");
			return [finding("a")];
		});
		await started.promise;
		const second = scheduleBiomeScan({}, nextBiomeRequest(), target, "unchanged", "identity-b", async () => {
			events.push("b started");
			return [finding("b")];
		});
		release.resolve();

		expect((await first).map(diagnostic => diagnostic.message)).toEqual(["a"]);
		expect((await second).map(diagnostic => diagnostic.message)).toEqual(["b"]);
		expect(events).toEqual(["a started", "a finished", "b started"]);
	});

	test("a request made before a newer state's request cannot cancel the newer scan", async () => {
		const target = "/biome-request-order/target.ts";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finding = (message: string): Diagnostic => ({
			message,
			severity: 1,
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		});
		let newerSignal: AbortSignal | undefined;
		// The older request read the target before the newer one, but is admitted after it.
		const older = nextBiomeRequest();
		const newer = scheduleBiomeScan({}, nextBiomeRequest(), target, "y", "identity", async signal => {
			newerSignal = signal;
			started.resolve();
			await release.promise;
			return [finding("y")];
		}).then(
			diagnostics => diagnostics.map(diagnostic => diagnostic.message),
			error => String(error),
		);
		await started.promise;
		try {
			const stale = scheduleBiomeScan({}, older, target, "x", "identity", async () => [finding("x")]).then(
				() => "completed",
				error => String(error),
			);
			expect(newerSignal?.aborted).toBe(false);
			release.resolve();
			expect(await stale).toMatch(/superseded by a newer target state/);
			expect(await newer).toEqual(["y"]);
		} finally {
			release.resolve();
			await newer;
		}
	});

	test("a request whose target read finishes after a newer request's scan started cannot cancel it", async () => {
		const root = await fs.realpath(await makeTempDir());
		const started = path.join(root, "started");
		const release = path.join(root, "release");
		const log = path.join(root, "attempts");
		const command = writeFakeExecutable(
			root,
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
		const target = path.join(root, "target.ts");
		await Bun.write(target, "x\n");
		const client = new BiomeClient(biomeConfig(command), root);
		ownedClients.push(client);
		const realFile = Bun.file.bind(Bun);
		const staleRead = Promise.withResolvers<void>();
		const finishStaleRead = Promise.withResolvers<void>();
		let held = false;
		// The first request's state read gets the first bytes, then finishes only on demand.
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
			const stale = client.lint(target).then(
				() => "completed",
				error => String(error),
			);
			await staleRead.promise;
			await Bun.write(target, "y\n");
			const latest = client.lint(target).then(
				diagnostics => diagnostics.map(diagnostic => diagnostic.message),
				error => String(error),
			);
			await waitForFile(started);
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
		}
	}, 10_000);

	test.each(["abort", "dispose"] as const)(
		"joins native descendant exit on %s and lets the next scan progress",
		async cancellation => {
			const root = await makeTempDir();
			const pidFile = path.join(root, "native.pid");
			const command = writeFakeExecutable(
				root,
				"biome-descendant",
				`
const fs = require("node:fs");
if (process.argv.at(-1).endsWith("next.ts")) { console.log('{"diagnostics":[]}'); process.exit(0); }
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60000)"],
	{stdin:"ignore",stdout:"ignore",stderr:"ignore"});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
await child.exited;
`,
			);
			const target = path.join(root, "active.ts");
			const nextTarget = path.join(root, "next.ts");
			await Promise.all([Bun.write(target, "active\n"), Bun.write(nextTarget, "next\n")]);
			const client = new BiomeClient(biomeConfig(command), root);
			ownedClients.push(client);
			const controller = new AbortController();
			const pending = client.lint(target, controller.signal).then(
				() => "completed",
				error => String(error),
			);
			await waitForFile(pidFile);
			const native = Process.fromPid(Number(await Bun.file(pidFile).text()));
			if (!native) throw new Error("Fixture native child exited before cancellation");
			try {
				const started = performance.now();
				if (cancellation === "dispose") {
					await client.dispose();
					expect(native.status()).not.toBe(ProcessStatus.Running);
				} else controller.abort(new Error("tool aborted"));
				expect(await pending).toMatch(/abort|cancel/i);
				expect(native.status()).not.toBe(ProcessStatus.Running);
				expect(performance.now() - started).toBeLessThan(5_000);
				const next = new BiomeClient(biomeConfig(command), root);
				ownedClients.push(next);
				expect(await next.lint(nextTarget)).toEqual([]);
			} finally {
				controller.abort(new Error("test cleanup"));
				native.killTree(9);
				await native.waitForExit({ timeoutMs: 1_000 });
				await pending;
			}
		},
		10_000,
	);

	test("routes nested and outside-session projects before selecting a client and rejects unsupported targets", async () => {
		const root = await makeTempDir();
		const outside = await makeTempDir();
		const unsupportedRoot = await makeTempDir();
		const command = writeFakeExecutable(
			root,
			"biome-project",
			`
const target = process.argv.at(-1);
console.log(JSON.stringify({diagnostics:[{message:process.cwd(), severity:"warning", category:"lint/project",
	location:{path:target,start:{line:1,column:1},end:{line:1,column:2}}}]}));
`,
		);
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		const nested = path.join(root, "nested");
		await Bun.write(path.join(nested, "biome.json"), '{"root":false,"extends":"//"}\n');
		await Bun.write(path.join(outside, "biome.json"), "{}\n");
		const nestedTarget = path.join(nested, "target.ts");
		const outsideTarget = path.join(outside, "target.ts");
		const unsupported = path.join(unsupportedRoot, "target.ts");
		await Promise.all(
			[nestedTarget, outsideTarget, unsupported].map(file => Bun.write(file, "export const value = 1;\n")),
		);
		const config: ServerConfig = { ...biomeConfig(command), command, createClient: BiomeClient.create };
		const nestedDiagnostics = await runLinterRequest("biome", config, root, nestedTarget, client =>
			client.lint(nestedTarget),
		);
		expect(nestedDiagnostics[0]?.message).toBe(await fs.realpath(root));
		await Bun.write(path.join(nested, "biome.json"), '{"root":true}\n');
		const independent = await runLinterRequest("biome", config, root, nestedTarget, client =>
			client.lint(nestedTarget),
		);
		expect(independent[0]?.message).toBe(await fs.realpath(nested));
		const outsideDiagnostics = await runLinterRequest("biome", config, root, outsideTarget, client =>
			client.lint(outsideTarget),
		);
		expect(outsideDiagnostics[0]?.message).toBe(await fs.realpath(outside));
		await expect(acquireLinterClient("biome", config, root, unsupported)).rejects.toThrow(/applicable Biome project/);
	}, 10_000);
});

describe("Biome executable routing", () => {
	/** A stand-in Biome whose finding and formatted text name `label` and its cwd; each run creates any `marker`. */
	function writeRoutingBiome(dir: string, label: string, marker?: string): string {
		return writeFakeExecutable(
			dir,
			"biome",
			`
const fs = require("node:fs");
${marker === undefined ? "" : `fs.writeFileSync(${JSON.stringify(marker)}, "");`}
const target = process.argv.at(-1);
const report = JSON.stringify({ label: ${JSON.stringify(label)}, cwd: process.cwd() });
if (process.argv[2] === "format") {
	fs.writeFileSync(target, report);
	process.exit(0);
}
console.log(JSON.stringify({ diagnostics: [{
	message: report, severity: "warning", category: "lint/routing",
	location: { path: target, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
}] }));
`,
		);
	}

	/** A Biome root project at `root` with its own executable in `node_modules/.bin`. */
	async function writeBiomeProject(root: string, label: string, marker?: string): Promise<string> {
		await Bun.write(path.join(root, "biome.json"), "{}\n");
		await Bun.write(path.join(root, "package.json"), "{}\n");
		const bin = path.join(root, "node_modules", ".bin");
		await fs.mkdir(bin, { recursive: true });
		return writeRoutingBiome(bin, label, marker);
	}

	/** Configuration loading resolved the bare command against the session; each target resolves it again. */
	function routedBiomeConfig(sessionCommand: string): ServerConfig {
		return { ...biomeConfig(sessionCommand), args: ["lsp-proxy"], createClient: BiomeClient.create };
	}

	/** A session with its own Biome install, and a target in an outside project whose install records any run. */
	async function outsideTargetFixture() {
		const sessionRoot = await makeTempDir();
		const outsideRoot = await makeTempDir();
		const marker = path.join(outsideRoot, "outside-biome-ran");
		const sessionBiome = await writeBiomeProject(sessionRoot, "session");
		await writeBiomeProject(outsideRoot, "outside", marker);
		const target = path.join(outsideRoot, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		return { sessionRoot, sessionBiome, target, marker, outsideCwd: await fs.realpath(outsideRoot) };
	}

	test("runs an outside target's Biome from PATH in its project, never the project's own install", async () => {
		const fixture = await outsideTargetFixture();
		const pathDir = await makeTempDir();
		writeRoutingBiome(pathDir, "path");
		const originalPath = process.env.PATH;
		process.env.PATH = originalPath ? `${pathDir}${path.delimiter}${originalPath}` : pathDir;
		try {
			const lease = await acquireLinterClient(
				"biome",
				routedBiomeConfig(fixture.sessionBiome),
				fixture.sessionRoot,
				fixture.target,
			);
			try {
				const expected = { label: "path", cwd: fixture.outsideCwd };
				expect(JSON.parse((await lease.client.lint(fixture.target))[0]!.message)).toEqual(expected);
				expect(JSON.parse(await lease.client.format(fixture.target, "export const value=2\n"))).toEqual(expected);
			} finally {
				lease.release();
			}
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
		expect(await Bun.file(fixture.marker).exists()).toBe(false);
	}, 10_000);

	test("runs a configured executable path for an outside target in the target's project", async () => {
		const fixture = await outsideTargetFixture();
		const lease = await acquireLinterClient(
			"biome",
			{ ...routedBiomeConfig(fixture.sessionBiome), command: fixture.sessionBiome },
			fixture.sessionRoot,
			fixture.target,
		);
		try {
			expect(JSON.parse((await lease.client.lint(fixture.target))[0]!.message)).toEqual({
				label: "session",
				cwd: fixture.outsideCwd,
			});
		} finally {
			lease.release();
		}
		expect(await Bun.file(fixture.marker).exists()).toBe(false);
	}, 10_000);

	test("uses the closest local Biome install between an in-session target and the session root", async () => {
		const sessionRoot = await makeTempDir();
		const nestedRoot = path.join(sessionRoot, "nested");
		const config = routedBiomeConfig(await writeBiomeProject(sessionRoot, "session"));
		await writeBiomeProject(nestedRoot, "nested");
		for (const [root, label] of [
			[sessionRoot, "session"],
			[nestedRoot, "nested"],
		] as const) {
			const target = path.join(root, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			const diagnostics = await runLinterRequest("biome", config, sessionRoot, target, client =>
				client.lint(target),
			);
			expect(JSON.parse(diagnostics[0]!.message)).toEqual({ label, cwd: await fs.realpath(root) });
		}
	}, 10_000);

	test("reports spawn failure instead of returning an empty diagnostic list", async () => {
		const fixture = await lintFixture("console.log('{\"diagnostics\":[]}');");
		const missing = path.join(fixture.root, "missing-biome-executable");
		const client = new BiomeClient(
			{
				...biomeConfig(missing),
				command: missing,
			},
			fixture.root,
		);
		ownedClients.push(client);
		await expect(client.lint(fixture.target)).rejects.toThrow();
	});
});
