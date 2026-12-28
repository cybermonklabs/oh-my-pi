/**
 * An `import()` in a graph CommonJS file of a load runs in the frame of the loader's own CommonJS evaluator, which
 * Bun did not number under the file's key. A relative `import()` of a graph ES file from there gets the load's record
 * of that file: the object that another graph file's static import of it binds in that load, evaluated once per load,
 * as native Bun gives one record for both. Two default loads of one entry tell the load's record from the one that an
 * import of the file's plain path selects, which is the first load's. Each `import()` runs from the body while the
 * load evaluates it, and from a function that the body exported, called after both loads; one spells its specifier,
 * one computes it.
 *
 * A literal `import()` there of a file outside the graph resolves from the CommonJS file too, and gets what native Bun
 * gives: with a JSON type, the file's asset that every typed import of it in the load shares; with no type, the file's
 * untyped record, which the load's ES graph files share.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

const COMPAT_PATH = path.join(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts");

async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-commonjs-import-record-")));
	tempRoots.push(dir);
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
	}
	return dir;
}

/** What native Bun, with no loader, gives for `script` run in `dir`: the line it prints, parsed. */
async function nativeTwin(dir: string, script: string): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = out.split("\n").find(entry => entry.startsWith("OK "));
	if (!line) throw new Error(`native twin exited ${code} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
	return JSON.parse(line.slice("OK ".length));
}

const EVALUATIONS = "omp-commonjs-import-record-evaluations";

const FILES = {
	"package.json": JSON.stringify({ name: "commonjs-import-record", type: "module" }),
	"e.mjs": [
		`const log = (globalThis[Symbol.for(${JSON.stringify(EVALUATIONS)})] ??= []);`,
		"log.push(import.meta.dir);",
		'export const marker = "e";',
	].join("\n"),
	"c.cjs": [
		'const name = ["./e", "mjs"].join(".");',
		'exports.atLoad = import("./e.mjs");',
		"exports.atLoadComputed = import(name);",
		'exports.later = () => import("./e.mjs");',
		"exports.laterComputed = () => import(name);",
	].join("\n"),
	"index.mjs": [
		'import * as e from "./e.mjs";',
		'import c from "./c.cjs";',
		"export const fromStatic = e;",
		"export const atLoad = await c.atLoad;",
		"export const atLoadComputed = await c.atLoadComputed;",
		"export const later = c.later;",
		"export const laterComputed = c.laterComputed;",
		"export default function (pi) { void pi; }",
	].join("\n"),
};

/** Whether each `import()` of c.cjs gave `mod`'s own record of e.mjs, the one its static import binds. */
async function identities(mod: Record<string, unknown>): Promise<Record<string, boolean>> {
	assert(typeof mod.later === "function" && typeof mod.laterComputed === "function");
	const later: unknown = await mod.later();
	const laterComputed: unknown = await mod.laterComputed();
	return {
		atLoad: mod.atLoad === mod.fromStatic,
		atLoadComputed: mod.atLoadComputed === mod.fromStatic,
		later: later === mod.fromStatic,
		laterComputed: laterComputed === mod.fromStatic,
	};
}

/** How often e.mjs of `dir` was evaluated in this process. */
function evaluations(dir: string): number {
	const log: unknown = Reflect.get(globalThis, Symbol.for(EVALUATIONS));
	return Array.isArray(log) ? log.filter(entry => entry === dir).length : 0;
}

/**
 * A graph CommonJS file whose literal `import()` calls name d.json, a file outside the graph, from the body and from a
 * function it exported: with a JSON type, with options that only run time reads, and with no type. Each call settles to
 * the file's value or to the error it rejects with. An ES graph file imports d.json statically with a JSON type, and
 * another one with no type, so that no module imports it in two forms.
 */
const JSON_FILES = {
	"package.json": JSON.stringify({ name: "commonjs-import-json", type: "module" }),
	"d.json": '{ "version": 1 }\n',
	"c.cjs": [
		'const settle = reach => reach.then(m => m.default, error => error?.constructor?.name + ": " + error?.message);',
		'const options = { with: { type: "json" } };',
		'exports.typedAtLoad = settle(import("./d.json", { with: { type: "json" } }));',
		'exports.typedLater = () => settle(import("./d.json", { with: { type: "json" } }));',
		'exports.runtimeLater = () => settle(import("./d.json", options));',
		'exports.untypedAtLoad = settle(import("./d.json"));',
		'exports.untypedLater = () => settle(import("./d.json"));',
	].join("\n"),
	"typed.mjs": 'import typed from "./d.json" with { type: "json" };\nexport { typed };',
	"untyped.mjs": 'import untyped from "./d.json";\nexport { untyped };',
	"index.mjs": [
		'import c from "./c.cjs";',
		'import { typed } from "./typed.mjs";',
		'import { untyped } from "./untyped.mjs";',
		"export async function typedOutcome() {",
		"	const atLoad = await c.typedAtLoad;",
		"	const later = await c.typedLater();",
		"	const runtime = await c.runtimeLater();",
		"	return { value: atLoad, later: later === atLoad, runtime: runtime === atLoad, static: atLoad === typed };",
		"}",
		"export async function untypedOutcome() {",
		"	const atLoad = await c.untypedAtLoad;",
		"	const later = await c.untypedLater();",
		"	return { value: atLoad, later: later === atLoad, static: atLoad === untyped, apart: atLoad !== (await c.typedAtLoad) };",
		"}",
		"export default function (pi) { void pi; }",
	].join("\n"),
};

/** What the export `outcome` of JSON_FILES' index.mjs gives natively, and in a default and a `reload: false` load. */
async function jsonOutcomes(outcome: "typedOutcome" | "untypedOutcome"): Promise<Record<string, unknown>> {
	const twin = await nativeTwin(
		await writePackage(JSON_FILES),
		`const mod = await import("./index.mjs");\nconsole.log("OK " + JSON.stringify(await mod.${outcome}()));`,
	);
	const loads: Record<string, unknown> = {};
	for (const [name, options] of [
		["default", undefined],
		["reload: false", { reload: false }],
	] as const) {
		const mod = await loadLegacyPiModule(path.join(await writePackage(JSON_FILES), "index.mjs"), options);
		assert(isRecord(mod));
		const reach = mod[outcome];
		assert(typeof reach === "function");
		loads[name] = await reach();
	}
	return { native: twin, ...loads };
}

describe("a relative import() in a graph CommonJS file of a load", () => {
	it("gets the load's own record of a graph ES file, the static import's, from the body and from a function it exported, evaluated once per load, as native Bun gives one record", async () => {
		const dir = await writePackage(FILES);
		const twin = await nativeTwin(
			dir,
			[
				'const mod = await import("./index.mjs");',
				"const later = await mod.later();",
				"const laterComputed = await mod.laterComputed();",
				"const identities = {",
				"	atLoad: mod.atLoad === mod.fromStatic,",
				"	atLoadComputed: mod.atLoadComputed === mod.fromStatic,",
				"	later: later === mod.fromStatic,",
				"	laterComputed: laterComputed === mod.fromStatic,",
				"};",
				`const evaluations = globalThis[Symbol.for(${JSON.stringify(EVALUATIONS)})].length;`,
				'console.log("OK " + JSON.stringify({ identities, evaluations }));',
			].join("\n"),
		);
		const allSame = { atLoad: true, atLoadComputed: true, later: true, laterComputed: true };
		expect(twin).toEqual({ identities: allSame, evaluations: 1 });
		const first = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		const second = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		assert(isRecord(first) && isRecord(second));
		expect(second.fromStatic, "each default load has its own record of e.mjs").not.toBe(first.fromStatic);
		expect({ first: await identities(first), second: await identities(second) }).toEqual({
			first: allSame,
			second: allSame,
		});
		expect(evaluations(dir), "e.mjs runs once in each load").toBe(2);
	});
});

describe("a literal import() of a file outside the graph in a graph CommonJS file of a load", () => {
	it("with a JSON type gets the file's asset, which a second typed import(), a runtime-options import() and an ES graph file's static typed import share, in a default and a reload: false load, as native Bun gives", async () => {
		const asset = { value: { version: 1 }, later: true, runtime: true, static: true };
		expect(await jsonOutcomes("typedOutcome")).toEqual({ native: asset, default: asset, "reload: false": asset });
	});

	it("with no type gets the file's untyped record, which a second import() and an ES graph file's static import share apart from the typed asset, in a default and a reload: false load, as native Bun gives", async () => {
		const record = { value: { version: 1 }, later: true, static: true, apart: true };
		expect(await jsonOutcomes("untypedOutcome")).toEqual({
			native: record,
			default: record,
			"reload: false": record,
		});
	});

	it("of a missing file, with and without a JSON type, fails with the ResolveMessage that native Bun gives, whose message, referrer and requireStack, where present, name the CommonJS file by its key in the load where native names its plain path, in a default and a reload: false load", async () => {
		const files = {
			"package.json": JSON.stringify({ name: "commonjs-import-missing", type: "module" }),
			"c.cjs": [
				"const failure = reach => reach.then(() => null, error => {",
				"	const fields = { class: error?.constructor?.name };",
				'	for (const key of ["code", "message", "specifier", "referrer", "requireStack", "importKind"]) {',
				"		if (error?.[key] !== undefined) fields[key] = error[key];",
				"	}",
				"	return fields;",
				"});",
				'exports.untyped = () => failure(import("./missing.js"));',
				'exports.typed = () => failure(import("./missing.json", { with: { type: "json" } }));',
			].join("\n"),
			"index.mjs": [
				'import c from "./c.cjs";',
				"export const url = import.meta.url;",
				"export const failures = async () => ({ untyped: await c.untyped(), typed: await c.typed() });",
				"export default function (pi) { void pi; }",
			].join("\n"),
		};
		const named = (failures: unknown, importer: string): unknown =>
			JSON.parse(JSON.stringify(failures).replaceAll(importer, "<importer>"));
		const twinDir = await writePackage(files);
		const twin = named(
			await nativeTwin(
				twinDir,
				'const mod = await import("./index.mjs");\nconsole.log("OK " + JSON.stringify(await mod.failures()));',
			),
			path.join(twinDir, "c.cjs"),
		);
		expect(twin, "native names the CommonJS file").toMatchObject({
			untyped: { referrer: "<importer>" },
			typed: { referrer: "<importer>" },
		});
		const loads: Record<string, unknown> = {};
		for (const [name, options] of [
			["default", undefined],
			["reload: false", { reload: false }],
		] as const) {
			const dir = await writePackage(files);
			const mod = await loadLegacyPiModule(path.join(dir, "index.mjs"), options);
			assert(isRecord(mod) && typeof mod.url === "string" && typeof mod.failures === "function");
			// The entry and c.cjs, which it imports by a relative path, share the load's query.
			loads[name] = named(await mod.failures(), `${path.join(dir, "c.cjs")}${new URL(mod.url).search}`);
		}
		expect(loads).toEqual({ default: twin, "reload: false": twin });
	});
});

const MODULE_WRAPPER_PAIR = [
	"(function (exports, require, module, __filename, __dirname) { var WRAPPED = 'pair'; ",
	"\n});",
] as const;

const P5_FILES = {
	"package.json": JSON.stringify({ name: "p5-module-wrapper", type: "module" }),
	"r.cjs": [
		"module.exports = {",
		'	from: "file",',
		'	wrapped: typeof WRAPPED === "string" ? WRAPPED : null,',
		"	args: arguments.length,",
		"};",
	].join("\n"),
	"index.mjs": [
		'export const lazy = () => import("./r.cjs");',
		"export const url = import.meta.url;",
		"export default function (pi) { void pi; }",
	].join("\n"),
};

describe("CommonJS reach under overridden Module.wrapper", () => {
	it("an import of a graph CommonJS file under a user Module.wrapper gets the default export that native Bun's import gives", async () => {
		const dir = await writePackage(P5_FILES);
		const rPath = path.join(dir, "r.cjs");
		const entry = path.join(dir, "index.mjs");
		const twin = await nativeTwin(
			dir,
			[
				'const { default: Module } = await import("node:module");',
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				`const ns = await import(${JSON.stringify(rPath)});`,
				'console.log("OK " + JSON.stringify(ns.default));',
			].join("\n"),
		);
		expect(twin).toEqual({});
		const loaded = await nativeTwin(
			dir,
			[
				`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
				`const mod = await loadLegacyPiModule(${JSON.stringify(entry)});`,
				'const { default: Module } = await import("node:module");',
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				"const ns = await mod.lazy();",
				'console.log("OK " + JSON.stringify(ns.default));',
			].join("\n"),
		);
		expect(loaded).toEqual(twin);
	});

	it("the bridge's require of a graph CommonJS file under a user Module.wrapper wraps the body as native Bun's require does", async () => {
		const dir = await writePackage(P5_FILES);
		const rPath = path.join(dir, "r.cjs");
		const entry = path.join(dir, "index.mjs");
		const twin = await nativeTwin(
			dir,
			[
				'const { default: Module, createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				`console.log("OK " + JSON.stringify(req(${JSON.stringify(rPath)})));`,
			].join("\n"),
		);
		expect(twin).toEqual({ from: "file", wrapped: "pair", args: 5 });
		const loaded = await nativeTwin(
			dir,
			[
				`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
				`const mod = await loadLegacyPiModule(${JSON.stringify(entry)});`,
				'const { default: Module } = await import("node:module");',
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				`const key = ${JSON.stringify(rPath)} + new URL(mod.url).search;`,
				"const value = globalThis.__ompLegacyPiRequireGraphModule(key);",
				'console.log("OK " + JSON.stringify(value));',
			].join("\n"),
		);
		expect(loaded).toEqual(twin);
	});

	it("host code's require of a graph CommonJS file's plain path under a user Module.wrapper wraps the body as native Bun's require does", async () => {
		const dir = await writePackage(P5_FILES);
		const rPath = path.join(dir, "r.cjs");
		const entry = path.join(dir, "index.mjs");
		const twin = await nativeTwin(
			dir,
			[
				'const { default: Module, createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				`console.log("OK " + JSON.stringify(req(${JSON.stringify(rPath)})));`,
			].join("\n"),
		);
		expect(twin).toEqual({ from: "file", wrapped: "pair", args: 5 });
		const loaded = await nativeTwin(
			dir,
			[
				`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
				`await loadLegacyPiModule(${JSON.stringify(entry)});`,
				'const { default: Module, createRequire } = await import("node:module");',
				"const hostRequire = createRequire(import.meta.url);",
				`Module.wrapper = ${JSON.stringify(MODULE_WRAPPER_PAIR)};`,
				`console.log("OK " + JSON.stringify(hostRequire(${JSON.stringify(rPath)})));`,
			].join("\n"),
		);
		expect(loaded).toEqual(twin);
	});
});

describe("CommonJS text registration on non-attributed routes", () => {
	it("a createRequire from process.getBuiltinModule in a graph CommonJS file gets its own load's records, one evaluation per load, as native Bun gets one record", async () => {
		const evalKey = "omp-p6-builtin-create-require-evals";
		const files = {
			"package.json": JSON.stringify({ name: "p6-builtin-create-require", type: "module" }),
			"dep.mjs": [
				`const log = (globalThis[Symbol.for(${JSON.stringify(evalKey)})] ??= []);`,
				"log.push(import.meta.dir);",
				"export const token = {};",
			].join("\n"),
			"c.cjs": [
				"exports.loadDep = () => {",
				'	const mod = process.getBuiltinModule("module");',
				"	const ownRequire = mod.createRequire(__filename);",
				'	return ownRequire("./dep.mjs");',
				"};",
				"exports.dep = exports.loadDep();",
			].join("\n"),
			"index.mjs": [
				'import * as dep from "./dep.mjs";',
				'import c from "./c.cjs";',
				"export const fromStatic = dep;",
				"export const same = c.dep === dep;",
				"export const tokenSame = c.dep.token === dep.token;",
				"export const loadDep = c.loadDep;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		};
		const dir = await writePackage(files);
		const twin = await nativeTwin(
			dir,
			[
				'const mod = await import("./index.mjs");',
				`const evaluations = globalThis[Symbol.for(${JSON.stringify(evalKey)})].length;`,
				'console.log("OK " + JSON.stringify({ same: mod.same, tokenSame: mod.tokenSame, laterSame: mod.loadDep() === mod.fromStatic, evaluations }));',
			].join("\n"),
		);
		expect(twin).toEqual({ same: true, tokenSame: true, laterSame: true, evaluations: 1 });
		const first = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		const second = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		assert(
			isRecord(first) &&
				isRecord(second) &&
				typeof first.loadDep === "function" &&
				typeof second.loadDep === "function",
		);
		expect(second.fromStatic, "each default load has its own dep.mjs record").not.toBe(first.fromStatic);
		// Calling first's getBuiltinModule("module") after second loads rules out plain-table fallback to the newest load.
		expect({
			first: { same: first.same, tokenSame: first.tokenSame, laterSame: first.loadDep() === first.fromStatic },
			second: { same: second.same, tokenSame: second.tokenSame, laterSame: second.loadDep() === second.fromStatic },
		}).toEqual({
			first: { same: true, tokenSame: true, laterSame: true },
			second: { same: true, tokenSame: true, laterSame: true },
		});
		const log: unknown = Reflect.get(globalThis, Symbol.for(evalKey));
		expect(Array.isArray(log) ? log.filter(entry => entry === dir).length : 0, "dep.mjs runs once per load").toBe(2);
	});

	it("a literal import of a package root from a graph CommonJS file gets the package's module target, where native Bun gets its main", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "p6-literal-package-import", type: "module" }),
			"node_modules/base/package.json": JSON.stringify({
				name: "base",
				version: "1.0.0",
				main: "main.cjs",
				module: "module.mjs",
			}),
			"node_modules/base/main.cjs": 'module.exports = { marker: "main.cjs" };\n',
			"node_modules/base/module.mjs": 'export const marker = "module.mjs";\n',
			"c.cjs": [
				'const name = ["base"].join("/");',
				'exports.literal = () => import("base").then(m => m.marker);',
				"exports.computed = () => import(name).then(m => m.marker);",
			].join("\n"),
			"index.mjs": [
				'import c from "./c.cjs";',
				"export const literal = await c.literal();",
				"export const computed = await c.computed();",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});
		const twin = await nativeTwin(
			dir,
			'const mod = await import("./index.mjs");\nconsole.log("OK " + JSON.stringify({ literal: mod.literal, computed: mod.computed }));',
		);
		expect(twin).toEqual({ literal: "main.cjs", computed: "main.cjs" });
		const loaded = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		assert(isRecord(loaded));
		expect({ literal: loaded.literal, computed: loaded.computed }).toEqual({
			literal: "module.mjs",
			computed: "main.cjs",
		});
	});
});

describe("plain unloaded cache entries under import", () => {
	it("an import of a key under which user code put a plain object with loaded: false runs the file's body and replaces the entry, as native Bun's import does", async () => {
		const evalKey = "omp-g-plain-unloaded-import-evals";
		const files = {
			"package.json": JSON.stringify({ name: "plain-unloaded-import", type: "module" }),
			"target.cjs": [
				`const log = (globalThis[Symbol.for(${JSON.stringify(evalKey)})] ??= []);`,
				"log.push(__filename);",
				'module.exports = { tag: "body" };',
			].join("\n"),
			"index.mjs": [
				'export const lazy = () => import("./target.cjs");',
				"export const url = import.meta.url;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		};
		const twinDir = await writePackage(files);
		const twinTarget = path.join(twinDir, "target.cjs");
		const twin = await nativeTwin(
			twinDir,
			[
				'const { createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				'const fake = { loaded: false, exports: { tag: "V" } };',
				`const key = ${JSON.stringify(twinTarget)};`,
				"req.cache[key] = fake;",
				"const ns = await import(key);",
				`const runs = (globalThis[Symbol.for(${JSON.stringify(evalKey)})] ?? []).length;`,
				'console.log("OK " + JSON.stringify({ defaultTag: ns.default?.tag, fakeLoaded: fake.loaded, fakeExportsTag: fake.exports?.tag, fakeHasFilename: "filename" in fake, cacheReplaced: req.cache[key] !== fake, cacheLoaded: req.cache[key]?.loaded, cacheExportsSame: req.cache[key]?.exports === ns.default, runs }));',
			].join("\n"),
		);
		expect(twin).toEqual({
			defaultTag: "body",
			fakeLoaded: false,
			fakeExportsTag: "V",
			fakeHasFilename: false,
			cacheReplaced: true,
			cacheLoaded: true,
			cacheExportsSame: true,
			runs: 1,
		});

		const dir = await writePackage(files);
		const targetPath = path.join(dir, "target.cjs");
		const mod = await loadLegacyPiModule(path.join(dir, "index.mjs"));
		assert(isRecord(mod) && typeof mod.url === "string");
		const key = `${targetPath}${new URL(mod.url).search}`;
		const hostRequire = createRequire(import.meta.url);
		const fake: Record<string, unknown> = { loaded: false, exports: { tag: "V" } };
		hostRequire.cache[key] = fake as unknown as NodeJS.Module;
		const ns: unknown = await import(key);
		assert(isRecord(ns) && isRecord(ns.default));
		const log: unknown = Reflect.get(globalThis, Symbol.for(evalKey));
		const runs = Array.isArray(log) ? log.filter(entry => entry === targetPath).length : 0;
		const fakeExports = fake.exports;
		expect({
			defaultTag: ns.default.tag,
			fakeLoaded: fake.loaded,
			fakeExportsTag: isRecord(fakeExports) ? fakeExports.tag : undefined,
			fakeHasFilename: "filename" in fake,
			cacheReplaced: hostRequire.cache[key] !== (fake as unknown as NodeJS.Module),
			cacheLoaded: hostRequire.cache[key]?.loaded,
			cacheExportsSame: hostRequire.cache[key]?.exports === ns.default,
			runs,
		}).toEqual(twin);
	});
});

describe("a graph file's module kind by reach", () => {
	for (const ext of ["cjs", "cts"] as const) {
		it(`a graph CommonJS file's require of a typeless .${ext} file with "use strict" and import.meta gets its ES module, as native Bun`, async () => {
			const runsKey = `omp-strict-meta-require-${ext}`;
			const files = {
				"package.json": JSON.stringify({ name: `strict-meta-${ext}` }),
				[`subject.${ext}`]: [
					'"use strict";',
					`(globalThis[Symbol.for(${JSON.stringify(runsKey)})] ??= []).push(typeof arguments);`,
					"import.meta.url;",
				].join("\n"),
				"c.cjs": [
					`const subject = require("./subject.${ext}");`,
					"module.exports = { kind: Object.prototype.toString.call(subject), names: Object.keys(subject) };",
				].join("\n"),
				"index.mjs": [
					'import c from "./c.cjs";',
					"export const required = c;",
					"export default function (pi) { void pi; }",
				].join("\n"),
			};
			const twin = await nativeTwin(
				await writePackage(files),
				[
					'const mod = await import("./index.mjs");',
					`console.log("OK " + JSON.stringify({ required: mod.required, runs: globalThis[Symbol.for(${JSON.stringify(runsKey)})] }));`,
				].join("\n"),
			);
			expect(twin).toEqual({ required: { kind: "[object Module]", names: [] }, runs: ["undefined"] });
			const mod = await loadLegacyPiModule(path.join(await writePackage(files), "index.mjs"));
			assert(isRecord(mod));
			expect({ required: mod.required, runs: Reflect.get(globalThis, Symbol.for(runsKey)) }).toEqual(twin);
		});
	}

	it("a .mjs file in a type: commonjs package that an import reaches and a require reaches first is one CommonJS record with one body run, where native Bun gives an ES module", async () => {
		const runsKey = "omp-require-first-mjs";
		const files = {
			"package.json": JSON.stringify({ name: "require-first-mjs", type: "commonjs" }),
			"subject.mjs": `(globalThis[Symbol.for(${JSON.stringify(runsKey)})] ??= []).push(typeof arguments);\n`,
			"c.cjs": 'module.exports = () => require("./subject.mjs");',
			"index.mjs": [
				'import c from "./c.cjs";',
				"export const viaRequire = c;",
				'export const viaImport = () => import("./subject.mjs");',
				"export default function (pi) { void pi; }",
			].join("\n"),
		};
		const twin = await nativeTwin(
			await writePackage(files),
			[
				'const mod = await import("./index.mjs");',
				"const required = mod.viaRequire();",
				"const imported = await mod.viaImport();",
				'console.log("OK " + JSON.stringify({',
				"	requireKind: Object.prototype.toString.call(required),",
				"	importNames: Object.keys(imported).sort(),",
				'	defaultIsRequired: "default" in imported ? imported.default === required : null,',
				`	runs: globalThis[Symbol.for(${JSON.stringify(runsKey)})],`,
				"}));",
			].join("\n"),
		);
		// Native Bun's require of a .mjs file makes it an ES module whatever its package's type.
		expect(twin).toEqual({ requireKind: "[object Module]", importNames: [], defaultIsRequired: null, runs: ["undefined"] });
		const mod = await loadLegacyPiModule(path.join(await writePackage(files), "index.mjs"));
		assert(isRecord(mod) && typeof mod.viaRequire === "function" && typeof mod.viaImport === "function");
		const required: unknown = mod.viaRequire();
		const imported: unknown = await mod.viaImport();
		assert(isRecord(imported));
		expect({
			requireKind: Object.prototype.toString.call(required),
			importNames: Object.keys(imported).sort(),
			defaultIsRequired: "default" in imported ? imported.default === required : null,
			runs: Reflect.get(globalThis, Symbol.for(runsKey)),
		}).toEqual({ requireKind: "[object Object]", importNames: ["default"], defaultIsRequired: true, runs: ["object"] });
	});
});
