import { afterEach, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import Module, { createRequire } from "node:module";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

const probePath = path.resolve(import.meta.dir, "../fixtures/legacy-pi-require-cache-clear-probe.ts");
const tempDirs: TempDir[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

// #15799: `stealthy-require` (via `request-promise`) deletes every `require.cache`
// key and assigns them back. Under Bun that also unloaded the host's ES modules,
// so the next host import evaluated a second, uninitialized settings singleton.
it("keeps host modules loaded when extension CommonJS clears and restores require.cache", async () => {
	const dir = TempDir.createSync("@omp-require-cache-clear-");
	tempDirs.push(dir);
	await Bun.write(dir.join("package.json"), JSON.stringify({ name: "cache-clearing-extension", version: "1.0.0" }));
	await Bun.write(
		dir.join("dep.cjs"),
		[
			"const saved = Object.assign({}, require.cache);",
			"for (const key in require.cache) delete require.cache[key];",
			"Object.assign(require.cache, saved);",
			"module.exports = { cleared: Object.keys(require.cache).length === Object.keys(saved).length };",
		].join("\n"),
	);
	await Bun.write(dir.join("index.mjs"), "import dep from './dep.cjs';\nexport const cleared = dep.cleared;\n");

	// Subprocess: without the guard the probe's whole module graph is unloaded.
	const proc = Bun.spawn([process.execPath, probePath, dir.join("index.mjs")], {
		cwd: path.resolve(import.meta.dir, "../.."),
		env: { ...process.env, PI_CODING_AGENT_DIR: dir.join("agent") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ cleared: true, settingsInitialized: true });
});

/** Each fixture file that logs its runs pushes its own path here, in this process and in a native twin alike. */
const RUNS = "omp-require-cache-delete-runs";
const LOG_RUN = `(globalThis[Symbol.for(${JSON.stringify(RUNS)})] ??= []).push(__filename);`;
const COUNT_RUNS = `const runsOf = file => (globalThis[Symbol.for(${JSON.stringify(RUNS)})] ?? []).filter(entry => entry === file).length;`;
const ENTRY_EXPORT = "export default function (pi) { void pi; }";

function runsOf(file: string): number {
	const log: unknown = Reflect.get(globalThis, Symbol.for(RUNS));
	return Array.isArray(log) ? log.filter(entry => entry === file).length : 0;
}

/** A fresh fixture directory, named by its real path, since the loader keys graph files by real path. */
async function writeFixture(files: Record<string, string>): Promise<string> {
	const dir = TempDir.createSync("@omp-require-cache-delete-");
	tempDirs.push(dir);
	const root = fs.realpathSync(dir.path());
	for (const [name, text] of Object.entries(files)) await Bun.write(path.join(root, name), text);
	return root;
}

/** What `script`, run by this Bun with no loader in `dir`, prints after `OK `, parsed. */
async function nativeTwin(dir: string, script: string): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").find(entry => entry.startsWith("OK "));
	if (!line) throw new Error(`native twin exited ${exitCode} with no outcome:\n${stdout}\n${stderr.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length));
}

/** A default load of `entry` in this process, as a record of its exports. */
async function loadEntry(entry: string): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry);
	assert(isRecord(loaded));
	return loaded;
}

/** A target that requires a dependency, and a second graph file that requires both. */
const TARGET_FILES = {
	"package.json": JSON.stringify({ name: "require-cache-delete", type: "module" }),
	"dep.cjs": `${LOG_RUN}\nmodule.exports = { from: "dep" };\n`,
	"target.cjs": `${LOG_RUN}\nconst dep = require("./dep.cjs");\nmodule.exports = { from: "target", dep };\n`,
	"second.cjs": 'module.exports = { target: require("./target.cjs"), dep: require("./dep.cjs") };\n',
};

describe("a delete from require.cache of a graph CommonJS file's key", () => {
	it("by the path that require.resolve gives, in a graph CommonJS file, runs only that file again under the load's key, as native Bun runs it again", async () => {
		const files = {
			...TARGET_FILES,
			"drive.cjs": [
				"exports.run = () => {",
				'	const first = require("./target.cjs");',
				'	const resolved = require.resolve("./target.cjs");',
				"	const has = resolved in require.cache;",
				"	const readIsFirst = require.cache[resolved]?.exports === first;",
				"	const deleted = delete require.cache[resolved];",
				"	const hasAfterDelete = resolved in require.cache;",
				'	const again = require("./target.cjs");',
				'	const second = require("./second.cjs");',
				"	return {",
				"		has,",
				"		readIsFirst,",
				"		deleted,",
				"		hasAfterDelete,",
				"		againIsFirst: again === first,",
				"		againDepIsFirstDep: again.dep === first.dep,",
				"		secondTargetIsAgain: second.target === again,",
				"		secondDepIsFirstDep: second.dep === first.dep,",
				"		readIsAgain: require.cache[resolved]?.exports === again,",
				"	};",
				"};",
			].join("\n"),
			"index.mjs": `import drive from "./drive.cjs";\nexport const run = drive.run;\n${ENTRY_EXPORT}\n`,
		};
		const twinDir = await writeFixture(files);
		const twin = await nativeTwin(
			twinDir,
			[
				COUNT_RUNS,
				'const mod = await import("./index.mjs");',
				"const outcome = mod.run();",
				`const targetRuns = runsOf(${JSON.stringify(path.join(twinDir, "target.cjs"))});`,
				`const depRuns = runsOf(${JSON.stringify(path.join(twinDir, "dep.cjs"))});`,
				'console.log("OK " + JSON.stringify({ ...outcome, targetRuns, depRuns }));',
			].join("\n"),
		);
		expect(twin).toMatchObject({ has: true, deleted: true, hasAfterDelete: false, targetRuns: 2, depRuns: 1 });

		const dir = await writeFixture(files);
		const mod = await loadEntry(path.join(dir, "index.mjs"));
		assert(typeof mod.run === "function");
		const outcome: unknown = mod.run();
		assert(isRecord(outcome));
		expect<unknown>({
			...outcome,
			targetRuns: runsOf(path.join(dir, "target.cjs")),
			depRuns: runsOf(path.join(dir, "dep.cjs")),
		}).toEqual(twin);
	});

	it("by a sweep of the listed keys, from a graph ES file's createRequire, makes the next import run the file again, as native Bun's import does", async () => {
		const files = {
			...TARGET_FILES,
			"index.mjs": [
				'import { createRequire } from "node:module";',
				"const req = createRequire(import.meta.url);",
				"export async function run() {",
				'	const required = req("./target.cjs");',
				'	const file = req.resolve("./target.cjs");',
				'	const swept = Object.keys(req.cache).filter(key => key === file || key.startsWith(file + "?"));',
				"	for (const key of swept) delete req.cache[key];",
				'	const imported = (await import("./target.cjs")).default;',
				'	const second = req("./second.cjs");',
				"	return {",
				"		sweptOne: swept.length === 1,",
				"		importedIsRequired: imported === required,",
				"		importedDepIsRequiredDep: imported.dep === required.dep,",
				"		secondTargetIsImported: second.target === imported,",
				"	};",
				"}",
				ENTRY_EXPORT,
			].join("\n"),
		};
		const twinDir = await writeFixture(files);
		const twin = await nativeTwin(
			twinDir,
			[
				COUNT_RUNS,
				'const mod = await import("./index.mjs");',
				"const outcome = await mod.run();",
				`const targetRuns = runsOf(${JSON.stringify(path.join(twinDir, "target.cjs"))});`,
				`const depRuns = runsOf(${JSON.stringify(path.join(twinDir, "dep.cjs"))});`,
				'console.log("OK " + JSON.stringify({ ...outcome, targetRuns, depRuns }));',
			].join("\n"),
		);
		expect(twin).toMatchObject({ importedIsRequired: false, targetRuns: 2, depRuns: 1 });

		const dir = await writeFixture(files);
		const mod = await loadEntry(path.join(dir, "index.mjs"));
		assert(typeof mod.run === "function");
		const outcome: unknown = await mod.run();
		assert(isRecord(outcome));
		expect<unknown>({
			...outcome,
			targetRuns: runsOf(path.join(dir, "target.cjs")),
			depRuns: runsOf(path.join(dir, "dep.cjs")),
		}).toEqual(twin);
	});

	it("by plain path empties only the calling load's key, and a sweep of the listed keys reaches another load's key", async () => {
		const dir = await writeFixture({
			...TARGET_FILES,
			"index.mjs": [
				'import { createRequire } from "node:module";',
				"const req = createRequire(import.meta.url);",
				'const file = req.resolve("./target.cjs");',
				'export const requireTarget = () => req("./target.cjs");',
				"export const deleteByName = () => delete req.cache[file];",
				"export const sweep = () =>",
				"	Object.keys(req.cache)",
				'		.filter(key => key === file || key.startsWith(file + "?"))',
				"		.map(key => delete req.cache[key]);",
				ENTRY_EXPORT,
			].join("\n"),
		});
		const entry = path.join(dir, "index.mjs");
		const targetFile = path.join(dir, "target.cjs");
		const first = await loadEntry(entry);
		const second = await loadEntry(entry);
		const { requireTarget: requireA, deleteByName, sweep } = first;
		const { requireTarget: requireB } = second;
		assert(
			typeof requireA === "function" &&
				typeof requireB === "function" &&
				typeof deleteByName === "function" &&
				typeof sweep === "function",
		);
		const aFirst: unknown = requireA();
		const bFirst: unknown = requireB();
		const runsBefore = runsOf(targetFile);
		const deleted: unknown = deleteByName();
		const bAgain: unknown = requireB();
		const aAgain: unknown = requireA();
		const runsAfterName = runsOf(targetFile);
		const swept: unknown = sweep();
		const bAfterSweep: unknown = requireB();
		const runsAfterSweep = runsOf(targetFile);
		assert(isRecord(aFirst) && isRecord(bFirst) && isRecord(aAgain) && isRecord(bAfterSweep));
		expect({
			loadsApart: aFirst !== bFirst,
			runsBefore,
			deleted,
			otherLoadKeeps: bAgain === bFirst,
			callerRunsAgain: aAgain !== aFirst,
			callerKeepsDep: aAgain.dep === aFirst.dep,
			runsByName: runsAfterName - runsBefore,
			everySweptDeleted: Array.isArray(swept) && swept.length > 1 && swept.every(Boolean),
			sweepReachesOtherLoad: bAfterSweep !== bFirst,
			otherLoadKeepsDep: bAfterSweep.dep === bFirst.dep,
			runsBySweep: runsAfterSweep - runsAfterName,
		}).toEqual({
			loadsApart: true,
			runsBefore: 2,
			deleted: true,
			otherLoadKeeps: true,
			callerRunsAgain: true,
			callerKeepsDep: true,
			runsByName: 1,
			everySweptDeleted: true,
			sweepReachesOtherLoad: true,
			otherLoadKeepsDep: true,
			runsBySweep: 1,
		});
	});

	it("by the file's own body during a require from code outside every load stays empty, so the next require runs the body again, as native Bun gives", async () => {
		const SELF = "omp-require-cache-self-delete";
		const files = {
			"package.json": JSON.stringify({ name: "require-cache-self-delete", type: "module" }),
			"self.cjs": [
				`const state = ((globalThis[Symbol.for(${JSON.stringify(SELF)})] ??= {})[__dirname] ??= { runs: 0 });`,
				"state.runs += 1;",
				'exports.from = "body" + state.runs;',
				"if (state.runs === 1) delete require.cache[__filename];",
			].join("\n"),
			"index.mjs": `export const lazy = () => import("./self.cjs");\nexport const url = import.meta.url;\n${ENTRY_EXPORT}\n`,
		};
		const twinDir = await writeFixture(files);
		const twinFile = path.join(twinDir, "self.cjs");
		const twin = await nativeTwin(
			twinDir,
			[
				'const { createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				`const file = ${JSON.stringify(twinFile)};`,
				"const first = req(file);",
				"const entryAfterReturn = file in req.cache;",
				"const next = req(file);",
				`const runs = globalThis[Symbol.for(${JSON.stringify(SELF)})][${JSON.stringify(twinDir)}].runs;`,
				'console.log("OK " + JSON.stringify({ first: first.from, entryAfterReturn, next: next.from, same: next === first, runs }));',
			].join("\n"),
		);
		expect(twin).toEqual({ first: "body1", entryAfterReturn: false, next: "body2", same: false, runs: 2 });

		const dir = await writeFixture(files);
		const mod = await loadEntry(path.join(dir, "index.mjs"));
		assert(typeof mod.url === "string");
		const file = path.join(dir, "self.cjs");
		const key = `${file}${new URL(mod.url).search}`;
		const hostRequire = createRequire(import.meta.url);
		const first: unknown = hostRequire(file);
		const entryAfterReturn = key in hostRequire.cache;
		const next: unknown = hostRequire(file);
		const states: unknown = Reflect.get(globalThis, Symbol.for(SELF));
		const state = isRecord(states) ? states[dir] : undefined;
		assert(isRecord(first) && isRecord(next) && isRecord(state));
		expect<unknown>({
			first: first.from,
			entryAfterReturn,
			next: next.from,
			same: next === first,
			runs: state.runs,
		}).toEqual(twin);
	});
});

describe("another entry under a graph CommonJS file's key", () => {
	it("answers the loader's require bridge with that entry's exports and no run, as native Bun's require of the plain key gives it, until the load's own module is put back", async () => {
		const files = {
			"package.json": JSON.stringify({ name: "require-cache-other-entry", type: "module" }),
			"target.cjs": `${LOG_RUN}\nmodule.exports = { from: "target" };\n`,
			"index.mjs": `import target from "./target.cjs";\nexport const first = target;\nexport const url = import.meta.url;\n${ENTRY_EXPORT}\n`,
		};
		const twinDir = await writeFixture(files);
		const twinFile = path.join(twinDir, "target.cjs");
		const twin = await nativeTwin(
			twinDir,
			[
				COUNT_RUNS,
				'const { default: Module, createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				'const { first } = await import("./index.mjs");',
				`const key = ${JSON.stringify(twinFile)};`,
				"const saved = req.cache[key];",
				"const loadedModule = new Module(key);",
				"loadedModule.loaded = true;",
				'loadedModule.exports = { from: "B" };',
				"const unloadedModule = new Module(key);",
				"unloadedModule.loaded = false;",
				'unloadedModule.exports = { from: "U" };',
				'const answers = [loadedModule, unloadedModule, { exports: { from: "V" } }].map(entry => {',
				"	req.cache[key] = entry;",
				"	return req(key) === entry.exports;",
				"});",
				"req.cache[key] = saved;",
				"const putBackIsFirst = req(key) === first;",
				'console.log("OK " + JSON.stringify({ answers, putBackIsFirst, runs: runsOf(key) }));',
			].join("\n"),
		);
		expect(twin).toEqual({ answers: [true, true, true], putBackIsFirst: true, runs: 1 });

		const dir = await writeFixture(files);
		const mod = await loadEntry(path.join(dir, "index.mjs"));
		assert(typeof mod.url === "string");
		const file = path.join(dir, "target.cjs");
		const key = `${file}${new URL(mod.url).search}`;
		const bridge = Reflect.get(globalThis, "__ompLegacyPiRequireGraphModule") as (key: string) => unknown;
		assert(typeof bridge === "function");
		const hostRequire = createRequire(import.meta.url);
		const saved = hostRequire.cache[key];
		const loadedModule = new Module(key);
		loadedModule.loaded = true;
		loadedModule.exports = { from: "B" };
		const unloadedModule = new Module(key);
		unloadedModule.loaded = false;
		unloadedModule.exports = { from: "U" };
		const entries: { exports: unknown }[] = [loadedModule, unloadedModule, { exports: { from: "V" } }];
		const answers = entries.map(entry => {
			hostRequire.cache[key] = entry as unknown as NodeJS.Module;
			return bridge(key) === entry.exports;
		});
		hostRequire.cache[key] = saved;
		expect<unknown>({ answers, putBackIsFirst: bridge(key) === mod.first, runs: runsOf(file) }).toEqual(twin);
	});
});

describe("the cache of a createRequire result in a graph ES file", () => {
	it("lists an ES graph file's key, and a delete of that key makes the next import evaluate the file again, as Bun's own cache does", async () => {
		const files = {
			"package.json": JSON.stringify({ name: "require-cache-create-require-es", type: "module" }),
			"leaf.mjs": `(globalThis[Symbol.for(${JSON.stringify(RUNS)})] ??= []).push(import.meta.dir);\nexport const url = import.meta.url;\n`,
			"index.mjs": [
				'import { createRequire } from "node:module";',
				'import * as leaf from "./leaf.mjs";',
				"const req = createRequire(import.meta.url);",
				"export async function run() {",
				'	const key = req.resolve("./leaf.mjs") + new URL(leaf.url).search;',
				"	const listed = Object.keys(req.cache).includes(key);",
				"	const deleted = delete req.cache[key];",
				'	const again = await import("./leaf.mjs");',
				"	return { listed, deleted, againIsFirst: again === leaf };",
				"}",
				ENTRY_EXPORT,
			].join("\n"),
		};
		const twinDir = await writeFixture(files);
		const twin = await nativeTwin(
			twinDir,
			[
				`const runsOf = dir => (globalThis[Symbol.for(${JSON.stringify(RUNS)})] ?? []).filter(entry => entry === dir).length;`,
				'const mod = await import("./index.mjs");',
				"const outcome = await mod.run();",
				`console.log("OK " + JSON.stringify({ ...outcome, runs: runsOf(${JSON.stringify(twinDir)}) }));`,
			].join("\n"),
		);
		expect(twin).toEqual({ listed: true, deleted: true, againIsFirst: false, runs: 2 });

		const dir = await writeFixture(files);
		const mod = await loadEntry(path.join(dir, "index.mjs"));
		assert(typeof mod.run === "function");
		const outcome: unknown = await mod.run();
		assert(isRecord(outcome));
		expect<unknown>({ ...outcome, runs: runsOf(dir) }).toEqual(twin);
	});
});
