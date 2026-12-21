/**
 * Typed imports under a load's keys (R1's keys and mixed-form rule, route S).
 *
 * A typed import that a load writes or calls gets the file's own asset under a
 * key of that load: a graph file's own key, and any other file's
 * `P?mtime=<rank>` in a default load or `P?omp-context=<rank>` in a
 * `reload: false` load. So each file has one asset of each type in a load, a
 * reload gets the edited asset, and each load keeps its own. A file outside
 * the graph whose real path holds `?` gets no key. Each row reads the keys Bun
 * holds from `require.cache`.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
	__hostCopyAnswerForTests,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

/** A new real directory holding `files`. */
async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-typed-import-keys-")));
	tempRoots.push(dir);
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
	}
	return dir;
}

/** Rewrite `file` and move its mtime past any it had, as an edit between two loads does. */
async function editFile(file: string, content: string): Promise<void> {
	const before = await fs.stat(file);
	await fs.writeFile(file, content, "utf8");
	const bumped = new Date(Math.ceil(before.mtimeMs) + 2_000);
	await fs.utimes(file, bumped, bumped);
}

async function load(entry: string, options?: { reload?: boolean }): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry, options);
	assert(isRecord(loaded));
	return loaded;
}

/** The export `name` of `mod`, a module namespace or exports object. */
function member(mod: Record<string, unknown>, name: string): Record<string, unknown> {
	const value = mod[name];
	assert(isRecord(value), `no module ${name}`);
	return value;
}

/** The rank in the query of a load's key, as `import.meta.url` carries it. */
function rankOf(moduleUrl: unknown): string {
	assert(typeof moduleUrl === "string");
	const query = new URL(moduleUrl).searchParams;
	const rank = query.get("mtime") ?? query.get("omp-context");
	assert(rank !== null, `no load query in ${moduleUrl}`);
	return rank;
}

const hostRequire = createRequire(import.meta.url);

/** The keys Bun holds of the file `file`, sorted. */
function keysOf(file: string): string[] {
	return Object.keys(hostRequire.cache)
		.filter(key => key === file || key.startsWith(`${file}?`))
		.sort();
}

const ENTRY_DEFAULT_EXPORT = "export default function (pi) { void pi; }";
const PACKAGE_JSON = JSON.stringify({ name: "typed-import-keys", type: "module" });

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

/**
 * A JSON file that no graph holds, which the load's modules import in each
 * form: with and without a type (mixed.ts), as text and as JSON (two-types.ts),
 * only as JSON (only.ts), and by an `import()` whose options only run time
 * reads (runtime.ts).
 */
function jsonFiles(): Record<string, string> {
	return {
		"package.json": PACKAGE_JSON,
		"d.json": '{ "version": 1 }\n',
		"mixed.ts": [
			'import untyped from "./d.json";',
			'import typed from "./d.json" with { type: "json" };',
			"export { untyped, typed };",
		].join("\n"),
		"two-types.ts": [
			'import text from "./d.json" with { type: "text" };',
			'import typed from "./d.json" with { type: "json" };',
			"export { text, typed };",
		].join("\n"),
		"only.ts": ['import typed from "./d.json" with { type: "json" };', "export { typed };"].join("\n"),
		"runtime.ts": [
			'const options = { with: { type: "json" } };',
			'export const load = () => import("./d.json", options);',
		].join("\n"),
		"index.ts": [
			'import * as mixed from "./mixed.ts";',
			'import * as twoTypes from "./two-types.ts";',
			'import * as only from "./only.ts";',
			'import * as runtime from "./runtime.ts";',
			"export const url = import.meta.url;",
			"export { mixed, twoTypes, only, runtime };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/** The module that the runtime-options `import()` of the entry's `runtime` module gets. */
async function runtimeImport(mod: Record<string, unknown>): Promise<Record<string, unknown>> {
	const runtime = member(mod, "runtime");
	assert(typeof runtime.load === "function");
	const imported: unknown = await runtime.load();
	assert(isRecord(imported));
	return imported;
}

async function runtimeJson(mod: Record<string, unknown>): Promise<unknown> {
	return (await runtimeImport(mod)).default;
}

describe("typed imports under a load's keys", () => {
	it("gives every JSON import of a file that no graph holds one object under d.json?mtime=<rank> in a default load, apart from the untyped record", async () => {
		const dir = await writePackage(jsonFiles());
		const json = path.join(dir, "d.json");
		const mod = await load(path.join(dir, "index.ts"));
		const rank = rankOf(mod.url);
		const only = member(mod, "only").typed;
		expect(only).toEqual({ version: 1 });
		expect(member(mod, "mixed").typed, "a module that imports d.json with and without a type").toBe(only);
		expect(member(mod, "twoTypes").typed, "a module that imports d.json as text and as JSON").toBe(only);
		expect(await runtimeJson(mod), "an import() whose options only run time reads").toBe(only);
		expect(member(mod, "twoTypes").text).toBe('{ "version": 1 }\n');
		expect(member(mod, "mixed").untyped, "the untyped import is a record apart, as natively").not.toBe(only);
		expect(keysOf(json)).toEqual([`${json}?mtime=${rank}`]);
	});

	it("gives a reload: false load's JSON imports one object under d.json?omp-context=<rank>, the same one on a repeated call, and a module that imports it with and without a type a second object", async () => {
		const dir = await writePackage(jsonFiles());
		const json = path.join(dir, "d.json");
		const entry = path.join(dir, "index.ts");
		const mod = await load(entry, { reload: false });
		const rank = rankOf(mod.url);
		const only = member(mod, "only").typed;
		expect(only).toEqual({ version: 1 });
		expect(await runtimeJson(mod), "an import() whose options only run time reads").toBe(only);
		// The load answers no untyped import of a file outside its graph from a file it does not tag, so a module
		// that imports the file in two forms gets Bun's own resolution of both: R1's mixed-form limit.
		const mixed = member(mod, "mixed").typed;
		expect(mixed).toEqual({ version: 1 });
		expect(mixed, "the mixed module's JSON import is a second object").not.toBe(only);
		expect(member(mod, "twoTypes").typed, "so is the two-types module's").toBe(mixed);
		expect(keysOf(json)).toEqual([json, `${json}?omp-context=${rank}`]);

		const again = await load(entry, { reload: false });
		expect(member(again, "only").typed, "a repeated reload: false call").toBe(only);
		expect(await runtimeJson(again), "a repeated call's runtime import()").toBe(only);
		expect(keysOf(json)).toEqual([json, `${json}?omp-context=${rank}`]);
	});

	it("gives two reload: false entries that import d.json only as JSON an object each, and a repeated call of the first its first object", async () => {
		const dir = await writePackage({
			"package.json": PACKAGE_JSON,
			"d.json": '{ "version": 1 }\n',
			"a.ts": [
				'import typed from "./d.json" with { type: "json" };',
				"export { typed };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
			"b.ts": [
				'import typed from "./d.json" with { type: "json" };',
				"export { typed };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const a = (await load(path.join(dir, "a.ts"), { reload: false })).typed;
		const b = (await load(path.join(dir, "b.ts"), { reload: false })).typed;
		expect(a).toEqual({ version: 1 });
		expect(b).toEqual({ version: 1 });
		expect(b, "A's object is not B's").not.toBe(a);
		expect((await load(path.join(dir, "a.ts"), { reload: false })).typed).toBe(a);
	});

	it("gives a reload the edited JSON under d.json?mtime=<rank> of the reload, one object across its mixed, two-types and JSON-only modules", async () => {
		const dir = await writePackage(jsonFiles());
		const json = path.join(dir, "d.json");
		const entry = path.join(dir, "index.ts");
		const first = member(await load(entry), "only").typed;
		await editFile(json, '{ "version": 2 }\n');
		const mod = await load(entry);
		const rank = rankOf(mod.url);
		const only = member(mod, "only").typed;
		expect(only).toEqual({ version: 2 });
		expect(only, "the reload's own object").not.toBe(first);
		expect(member(mod, "mixed").typed).toBe(only);
		expect(member(mod, "twoTypes").typed).toBe(only);
		expect(keysOf(json)).toContain(`${json}?mtime=${rank}`);
	});

	it("gives a graph .ts that modules import as text one text asset under its key in the load, for a mixed and a text-only module, a CommonJS runtime-options import() and host code's typed import through record", async () => {
		const g2Source = 'export const g = "g2";\n';
		const dir = await writePackage({
			"package.json": PACKAGE_JSON,
			"g2.ts": g2Source,
			"mixed.ts": [
				'import * as code from "./g2.ts";',
				'import * as text from "./g2.ts" with { type: "text" };',
				"export { code, text };",
			].join("\n"),
			"text-only.ts": ['import * as text from "./g2.ts" with { type: "text" };', "export { text };"].join("\n"),
			"runtime.cjs": [
				'const options = { with: { type: "text" } };',
				'exports.load = () => import("./g2.ts", options);',
			].join("\n"),
			"index.ts": [
				'import * as mixed from "./mixed.ts";',
				'import * as textOnly from "./text-only.ts";',
				'import runtime from "./runtime.cjs";',
				"export const url = import.meta.url;",
				"export { mixed, textOnly, runtime };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const g2 = path.join(dir, "g2.ts");
		const mod = await load(path.join(dir, "index.ts"));
		const rank = rankOf(mod.url);
		const mixed = member(mod, "mixed");
		const text = member(mixed, "text");
		expect(member(mixed, "code").g, "g2.ts runs as code").toBe("g2");
		expect(text.default).toBe(g2Source);
		expect(member(member(mod, "textOnly"), "text"), "the text-only module's text asset").toBe(text);
		expect(await runtimeImport(mod), "a CommonJS import() whose options only run time reads").toBe(text);
		expect(keysOf(g2)).toEqual([`${g2}?mtime=${rank}`]);
		// A path that host code imports outside every load.
		const host: unknown = await import(g2, { with: { type: "text" } });
		expect(host, "host code's typed import of the held plain path").toBe(text);
	});

	it("gives a file that a package-dependency file imports by a bare specifier with and without a JSON type a second object", async () => {
		const dir = await writePackage({
			"package.json": PACKAGE_JSON,
			"node_modules/datapkg/package.json": JSON.stringify({ name: "datapkg", version: "1.0.0" }),
			"node_modules/datapkg/d.json": '{ "version": 1 }\n',
			"node_modules/user/package.json": JSON.stringify({
				name: "user",
				version: "1.0.0",
				type: "module",
				exports: { ".": "./index.ts" },
			}),
			"node_modules/user/index.ts": [
				'import untyped from "datapkg/d.json";',
				'import typed from "datapkg/d.json" with { type: "json" };',
				"export { untyped, typed };",
			].join("\n"),
			"index.ts": [
				'import * as user from "user";',
				'import typed from "datapkg/d.json" with { type: "json" };',
				"export const url = import.meta.url;",
				"export { user, typed };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const json = path.join(dir, "node_modules/datapkg/d.json");
		const mod = await load(path.join(dir, "index.ts"));
		const rank = rankOf(mod.url);
		const own = mod.typed;
		expect(own).toEqual({ version: 1 });
		const user = member(mod, "user").typed;
		expect(user).toEqual({ version: 1 });
		expect(user, "the package-dependency file's JSON import is a second object").not.toBe(own);
		expect(keysOf(json)).toEqual([json, `${json}?mtime=${rank}`]);
	});

	it("gives a path imported as text and as TOML, in one file and in two files of one load, the one shared asset that native Bun gives", async () => {
		const dir = await writePackage({
			"package.json": PACKAGE_JSON,
			"d.toml": "version = 1\n",
			"one-file.ts": [
				'import text from "./d.toml" with { type: "text" };',
				'import toml from "./d.toml" with { type: "toml" };',
				"export { text, toml };",
			].join("\n"),
			"text-file.ts": ['import text from "./d.toml" with { type: "text" };', "export { text };"].join("\n"),
			"toml-file.ts": ['import toml from "./d.toml" with { type: "toml" };', "export { toml };"].join("\n"),
			"index.ts": [
				'import * as oneFile from "./one-file.ts";',
				'import * as textFile from "./text-file.ts";',
				'import * as tomlFile from "./toml-file.ts";',
				"const forms = [oneFile.text, oneFile.toml, textFile.text, tomlFile.toml].map(value =>",
				"	typeof value === 'string' ? (value === 'version = 1\\n' ? 'text' : 'other') : value?.version === 1 ? 'toml' : 'other',",
				");",
				// Which type's asset the imports share follows the order in which Bun's fetches finish, natively too.
				"export const summary = {",
				"	read: forms.every(form => form !== 'other'),",
				"	oneFile: forms[0] === forms[1],",
				"	twoFiles: forms[2] === forms[3],",
				"	oneAsset: new Set(forms).size === 1,",
				"};",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const twin = await nativeTwin(
			dir,
			'const { summary } = await import("./index.ts");\nconsole.log("OK " + JSON.stringify(summary));',
		);
		const mod = await load(path.join(dir, "index.ts"));
		expect(mod.summary).toEqual(twin);
	});

	it("gives an owned require of d.json Bun's own require.cache entry, not a load's key", async () => {
		const dir = await writePackage({
			"package.json": PACKAGE_JSON,
			"d.json": '{ "version": 1 }\n',
			"c.cjs": 'exports.required = require("./d.json");',
			"e.ts": 'export const required = require("./d.json");',
			"index.ts": [
				'import c from "./c.cjs";',
				'import { required } from "./e.ts";',
				"export const fromCommonJs = c.required;",
				"export const fromEs = required;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const json = path.join(dir, "d.json");
		const mod = await load(path.join(dir, "index.ts"));
		expect(keysOf(json)).toEqual([json]);
		const entry = hostRequire.cache[json];
		assert(entry);
		expect(mod.fromCommonJs, "a graph CommonJS file's require").toBe(entry.exports);
		expect(mod.fromEs, "a graph ES file's require").toBe(entry.exports);
	});

	it("fails a JSON-typed static import of a named export that d.json lacks, in a graph module that the entry reaches by import() after the load settles, with the native twin's error class and message, and leaves the load's key, d.json?mtime=<rank> in a default load and d.json?omp-context=<rank> in a reload: false load, as d.json's only require.cache key", async () => {
		const files = {
			"package.json": PACKAGE_JSON,
			"d.json": '{ "version": 1 }\n',
			"missing.ts": ['import { missing } from "./d.json" with { type: "json" };', "export { missing };"].join("\n"),
			"index.ts": [
				"export const url = import.meta.url;",
				"export const reach = () =>",
				"	import('./missing.ts').then(",
				"		() => 'loaded',",
				"		error => error?.constructor?.name + ' ' + String(error?.message),",
				"	);",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		};
		const run = async (options?: { reload: false }) => {
			const dir = await writePackage(files);
			const json = path.join(dir, "d.json");
			const twin = await nativeTwin(
				dir,
				'const { reach } = await import("./index.ts");\nconsole.log("OK " + JSON.stringify(await reach()));',
			);
			const mod = await load(path.join(dir, "index.ts"), options);
			assert(typeof mod.reach === "function");
			const outcome: unknown = await mod.reach();
			return { twin, outcome, json, rank: rankOf(mod.url), keys: keysOf(json) };
		};
		const tagged = await run();
		const context = await run({ reload: false });
		expect(tagged.twin, "native Bun's import fails").not.toBe("loaded");
		expect({ default: tagged.outcome, "reload: false": context.outcome }).toEqual({
			default: tagged.twin,
			"reload: false": context.twin,
		});
		expect({ default: tagged.keys, "reload: false": context.keys }).toEqual({
			default: [`${tagged.json}?mtime=${tagged.rank}`],
			"reload: false": [`${context.json}?omp-context=${context.rank}`],
		});
	});

	// Windows file names cannot hold `?`.
	it.skipIf(process.platform === "win32")(
		"gives a file outside the graph whose real path holds ? what native Bun gives in each form, under no load key",
		async () => {
			const dir = await writePackage({
				"package.json": PACKAGE_JSON,
				"q?x/d.json": '{ "version": 1 }\n',
				"typed.ts": ['import typed from "./data/d.json" with { type: "json" };', "export { typed };"].join("\n"),
				"untyped.ts": ['import untyped from "./data/d.json";', "export { untyped };"].join("\n"),
				"both.ts": [
					'import untyped from "./data/d.json";',
					'import typed from "./data/d.json" with { type: "json" };',
					"export { untyped, typed };",
				].join("\n"),
				"c.cjs": 'exports.required = () => require("./data/d.json");',
				"dynamic.ts": 'export const imported = () => import("./data/d.json", { with: { type: "json" } });',
				"index.ts": [
					"const reaches = {",
					"	typed: () => import('./typed.ts').then(m => m.typed),",
					"	untyped: () => import('./untyped.ts').then(m => m.untyped),",
					"	bothUntyped: () => import('./both.ts').then(m => m.untyped),",
					"	bothTyped: () => import('./both.ts').then(m => m.typed),",
					"	required: () => import('./c.cjs').then(m => m.default.required()),",
					"	imported: () => import('./dynamic.ts').then(m => m.imported()).then(m => m.default),",
					"};",
					"const shown = error =>",
					"	error?.constructor?.name + ' ' + String(error?.message).replaceAll(import.meta.dir, '<root>').replace(/\\?(?:mtime|omp-context)=\\d+/g, '');",
					"export async function outcomes() {",
					"	const outcomes = {};",
					"	for (const [name, reach] of Object.entries(reaches)) {",
					"		outcomes[name] = await reach().then(value => 'value ' + JSON.stringify(value), shown);",
					"	}",
					"	return outcomes;",
					"}",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			await fs.symlink(path.join(dir, "q?x"), path.join(dir, "data"));
			const twin = await nativeTwin(
				dir,
				'const { outcomes } = await import("./index.ts");\nconsole.log("OK " + JSON.stringify(await outcomes()));',
			);
			const mod = await load(path.join(dir, "index.ts"));
			assert(typeof mod.outcomes === "function");
			expect(await mod.outcomes()).toEqual(twin);
			expect(
				Object.keys(hostRequire.cache).filter(key => key.startsWith(dir) && key.includes("d.json?")),
				"the load makes no key for the file",
			).toEqual([]);
		},
	);

	it("gives no answer for a host copy whose real path holds ?, so the import gets Bun's own resolution, and the host copy itself for any other", () => {
		const root = path.join(os.tmpdir(), "omp-host-copy");
		expect(__hostCopyAnswerForTests(path.join(root, "q?x/pi-coding-agent/src/index.ts"))).toBeNull();
		const plain = path.join(root, "qx/pi-coding-agent/src/index.ts");
		expect(__hostCopyAnswerForTests(plain)).toEqual({ key: plain });
	});

	it("runs a file outside the load's graph that a graph file imports with a JavaScript-family type, such as a .txt file imported with type js, under P?mtime=<rank> in a default load and under P?omp-context=<rank> in a reload: false load, and its import.meta.url shows that key", async () => {
		const types = ["js", "jsx", "ts", "tsx"] as const;
		const urlSource = "export const url = import.meta.url;\n";
		const typedImport = (file: string, type: string): string => `import("./${file}", { with: { type: "${type}" } })`;
		const files: Record<string, string> = {
			"package.json": PACKAGE_JSON,
			"node_modules/dep/package.json": JSON.stringify({
				name: "dep",
				version: "1.0.0",
				type: "module",
				exports: "./index.js",
			}),
			"node_modules/dep/index.js": [
				"export const urls = {",
				...types.map(type => `	${type}: () => ${typedImport(`${type}.txt`, type)}.then(m => m.url),`),
				"};",
			].join("\n"),
			"index.ts": [
				...types.map(type => `import * as ${type}Static from "./${type}-static.ts";`),
				'import * as dep from "dep";',
				"export const url = import.meta.url;",
				'const frame = reach => reach.then(() => null, error => String(error.stack).split("\\n")[1].trim());',
				"export const outcomes = async () => ({",
				...types.map(type =>
					[
						`	${type}: {`,
						`		static: ${type}Static.url,`,
						`		dynamic: (await ${typedImport(`${type}.txt`, type)}).url,`,
						`		dependency: await dep.urls.${type}(),`,
						`		thrown: await frame(${typedImport(`${type}-throws.txt`, type)}),`,
						"	},",
					].join("\n"),
				),
				"});",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		};
		for (const type of types) {
			files[`${type}.txt`] = urlSource;
			files[`${type}-throws.txt`] = `${urlSource}throw new Error("${type}-throws.txt throws");\n`;
			files[`${type}-static.ts`] =
				`import * as s from "./${type}.txt" with { type: "${type}" };\nexport const url = s.url;\n`;
			files[`node_modules/dep/${type}.txt`] = urlSource;
		}
		const received: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		for (const [mode, options, query] of [
			["default", undefined, "mtime"],
			["reload: false", { reload: false }, "omp-context"],
		] as const) {
			const dir = await writePackage(files);
			const mod = await load(path.join(dir, "index.ts"), options);
			assert(typeof mod.outcomes === "function");
			received[mode] = await mod.outcomes();
			const key = `?${query}=${rankOf(mod.url)}`;
			const url = (file: string): string => `${Bun.pathToFileURL(path.join(dir, file)).href}${key}`;
			expected[mode] = Object.fromEntries(
				types.map(type => [
					type,
					{
						static: url(`${type}.txt`),
						dynamic: url(`${type}.txt`),
						dependency: url(`node_modules/dep/${type}.txt`),
						thrown: `at ${path.join(dir, `${type}-throws.txt`)}${key}:2:11`,
					},
				]),
			);
		}
		expect(received.default, "a default load").toEqual(expected.default);
		expect(received["reload: false"], "a reload: false load").toEqual(expected["reload: false"]);
	});

	it("gives a graph file that a graph file imports with a JavaScript-family type, s.js, s.jsx, s.ts and s.tsx each with its own type and a .js file with type ts, the load's key as its import.meta.url, and a graph g.ts that is imported as code and as text the load's key for its code, its own text for the text import, and that one key in require.cache, P?mtime=<rank> in a default load and P?omp-context=<rank> in a reload: false load", async () => {
		const types = ["js", "jsx", "ts", "tsx"] as const;
		const urlSource = "export const url = import.meta.url;\n";
		const typedImport = (file: string, type: string): string => `import("./${file}", { with: { type: "${type}" } })`;
		const files: Record<string, string> = {
			"package.json": PACKAGE_JSON,
			"s.js": urlSource,
			"s.jsx": urlSource,
			"s.ts": urlSource,
			"s.tsx": urlSource,
			"other.js": urlSource,
			"g.ts": urlSource,
			"index.ts": [
				'import * as g from "./g.ts";',
				"export const url = import.meta.url;",
				"export const outcomes = async () => ({",
				...types.map(type => `	${type}: (await ${typedImport(`s.${type}`, type)}).url,`),
				`	jsAsTs: (await ${typedImport("other.js", "ts")}).url,`,
				`	text: (await ${typedImport("g.ts", "text")}).default,`,
				"	code: g.url,",
				"});",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		};
		const received: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		const receivedKeys: Record<string, string[]> = {};
		const expectedKeys: Record<string, string[]> = {};
		for (const [mode, options, query] of [
			["default", undefined, "mtime"],
			["reload: false", { reload: false }, "omp-context"],
		] as const) {
			const dir = await writePackage(files);
			const mod = await load(path.join(dir, "index.ts"), options);
			assert(typeof mod.outcomes === "function");
			received[mode] = await mod.outcomes();
			receivedKeys[mode] = keysOf(path.join(dir, "g.ts"));
			const key = `?${query}=${rankOf(mod.url)}`;
			const url = (file: string): string => `${Bun.pathToFileURL(path.join(dir, file)).href}${key}`;
			expected[mode] = {
				...Object.fromEntries(types.map(type => [type, url(`s.${type}`)])),
				jsAsTs: url("other.js"),
				text: urlSource,
				code: url("g.ts"),
			};
			expectedKeys[mode] = [`${path.join(dir, "g.ts")}${key}`];
		}
		expect(received).toEqual(expected);
		expect(receivedKeys, "g.ts's require.cache keys").toEqual(expectedKeys);
	});

	it("runs a file outside the load's graph that a graph CommonJS file imports with a JavaScript-family type, such as a .txt file imported with type js, under P?omp-context=<rank> in a reload: false load as under P?mtime=<rank> in a default load, and its import.meta.url shows that key", async () => {
		const types = ["js", "jsx", "ts", "tsx"] as const;
		const files: Record<string, string> = {
			"package.json": PACKAGE_JSON,
			"c.cjs": [
				'const settle = reach => reach.then(m => m.url, error => error?.constructor?.name + ": " + error?.message);',
				"exports.urls = async () => ({",
				...types.map(type => `	${type}: await settle(import("./${type}.txt", { with: { type: "${type}" } })),`),
				"});",
			].join("\n"),
			"index.ts": [
				'import c from "./c.cjs";',
				"export const url = import.meta.url;",
				"export const urls = c.urls;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		};
		for (const type of types) files[`${type}.txt`] = "export const url = import.meta.url;\n";
		const received: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		for (const [mode, options, query] of [
			["default", undefined, "mtime"],
			["reload: false", { reload: false }, "omp-context"],
		] as const) {
			const dir = await writePackage(files);
			const mod = await load(path.join(dir, "index.ts"), options);
			assert(typeof mod.urls === "function");
			received[mode] = await mod.urls();
			const key = `?${query}=${rankOf(mod.url)}`;
			expected[mode] = Object.fromEntries(
				types.map(type => [type, `${Bun.pathToFileURL(path.join(dir, `${type}.txt`)).href}${key}`]),
			);
		}
		expect(received).toEqual(expected);
	});
});
