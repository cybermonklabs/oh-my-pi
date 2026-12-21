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
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-commonjs-import-record-")));
	tempRoots.push(dir);
	for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(dir, rel), text, "utf8");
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
