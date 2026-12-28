/**
 * R1's eighth difference: a graph file whose real path holds `?` is keyed, shown and resolved by its real path. Bun
 * splits a key that a load made at its load query, and the loader answers the keys it made itself, so neither cuts
 * such a key at its first `?`. A specifier that a source writes splits as the official release splits it, the loader's
 * `require` included; only a key that a load made names its file. An entry whose real path holds `?` is still refused.
 */
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

const PACKAGE_DIR = path.join(import.meta.dir, "../..");
const COMPAT_PATH = path.join(PACKAGE_DIR, "src/extensibility/plugins/legacy-pi-compat.ts");
const HOOK_CHILD = path.join(import.meta.dir, "../fixtures/legacy-pi-key-split/hook-importer.ts");
const ENTRY_DEFAULT_EXPORT = "export default function (pi) { void pi; }";
const PACKAGE_JSON = JSON.stringify({ name: "key-split", type: "module" });
const LIMIT =
	'Bun cannot load a module from a path that contains "?". Move the files to a directory whose path has no "?".';

/** A new real directory holding `files`, and a symbolic link at each key of `links` to the path it maps to. */
async function writeTree(files: Record<string, string>, links: Record<string, string> = {}): Promise<string> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-key-split-")));
	tempRoots.push(root);
	for (const [rel, text] of Object.entries(files)) {
		const abs = path.join(root, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
	}
	for (const [link, target] of Object.entries(links)) {
		await fs.mkdir(path.dirname(path.join(root, link)), { recursive: true });
		await fs.symlink(path.join(root, target), path.join(root, link));
	}
	return root;
}

const EVALUATION_LOG = "omp.test.key-split";

/** The statement with which a file under test appends `value` to the evaluation log of `id`. */
function logEvaluation(id: string, value: string): string {
	return `((globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})] ??= {})[${JSON.stringify(id)}] ??= []).push(${value});`;
}

function evaluations(id: string): string[] {
	const log: unknown = Reflect.get(globalThis, Symbol.for(EVALUATION_LOG));
	const entries = isRecord(log) ? log[id] : undefined;
	return Array.isArray(entries) ? entries.map(String) : [];
}

const MODES = [
	{ name: "a default load", options: {}, query: "mtime" },
	{ name: "a reload: false load", options: { reload: false }, query: "omp-context" },
] as const;

async function load(entry: string, options: { reload?: boolean } = {}): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry, options);
	assert(isRecord(loaded));
	return loaded;
}

function rankOf(moduleUrl: unknown): string {
	assert(typeof moduleUrl === "string");
	const query = new URL(moduleUrl).searchParams;
	const rank = query.get("mtime") ?? query.get("omp-context");
	assert(rank !== null, `no load query in ${moduleUrl}`);
	return rank;
}

function record(mod: Record<string, unknown>, name: string): Record<string, unknown> {
	const value = mod[name];
	assert(isRecord(value), `no record ${name}`);
	return value;
}

function call(mod: Record<string, unknown>, name: string, ...args: unknown[]): unknown {
	const fn = mod[name];
	assert(typeof fn === "function", `no function ${name}`);
	return fn(...args);
}

function markerOf(value: unknown): unknown {
	assert(isRecord(value), "no module");
	return value.marker;
}

const hostRequire = createRequire(import.meta.url);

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

// Windows file names cannot hold `?`.
describe.skipIf(process.platform === "win32")("a graph file whose real path holds ?", () => {
	for (const mode of MODES) {
		it(`has one record and its real path in every path value, reached through a ?-free link, by its real path and by require(), in ${mode.name}`, async () => {
			const id = `one-record.${mode.query}`;
			const root = await writeTree(
				{
					"package.json": PACKAGE_JSON,
					"q?x/f.ts": [
						'import { fileURLToPath } from "node:url";',
						logEvaluation(`${id}.f`, "import.meta.url"),
						"export const obj = {};",
						"export const paths = {",
						"	url: import.meta.url,",
						"	path: import.meta.path,",
						"	dir: import.meta.dir,",
						"	file: fileURLToPath(import.meta.url),",
						"};",
						'export function boom() { throw new Error("boom"); }',
					].join("\n"),
					"q?x/g.ts": 'export { obj } from "./f.ts";',
					"q?x/h.cjs": [
						logEvaluation(`${id}.h`, "__filename"),
						"module.exports = { filename: __filename, dirname: __dirname };",
					].join("\n"),
					"ext/c.cjs": 'module.exports = { f: require("../lnk/f.ts"), h: require("../lnk/h.cjs") };',
					"ext/index.ts": [
						'import { obj as viaLink, paths, boom } from "../lnk/f.ts";',
						'import { obj as viaReal } from "../lnk/g.ts";',
						'import h from "../lnk/h.cjs";',
						'import c from "./c.cjs";',
						"export const url = import.meta.url;",
						"export { viaLink, viaReal, paths, boom, h, c };",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				},
				{ lnk: "q?x" },
			);
			const realDir = path.join(root, "q?x");
			const realF = path.join(realDir, "f.ts");
			const realH = path.join(realDir, "h.cjs");
			const mod = await load(path.join(root, "ext/index.ts"), mode.options);
			const rank = rankOf(mod.url);
			expect(evaluations(`${id}.f`), "one evaluation of f.ts").toHaveLength(1);
			expect(evaluations(`${id}.h`), "one evaluation of h.cjs").toHaveLength(1);
			expect(mod.viaReal, "the relative import from g.ts, by f.ts's real path").toBe(mod.viaLink);
			expect(record(record(mod, "c"), "f").obj, "the require from c.cjs").toBe(mod.viaLink);
			expect(record(mod, "c").h, "h.cjs's import and its require").toBe(mod.h);
			expect(mod.paths).toEqual({
				url: `${url.pathToFileURL(realF).href}?${mode.query}=${rank}`,
				path: realF,
				dir: realDir,
				file: realF,
			});
			expect(mod.h).toEqual({ filename: realH, dirname: realDir });
			expect(Object.keys(hostRequire.cache)).toContain(`${realH}?${mode.query}=${rank}`);
			let stack = "";
			try {
				call(mod, "boom");
			} catch (error) {
				stack = error instanceof Error ? String(error.stack) : "";
			}
			expect(stack, "the stack of an error thrown in f.ts names its real path").toContain(`${realF}?`);
		});

		it(`resolves each request from its real path where the link's parent and its target's parent differ, in ${mode.name}`, async () => {
			const root = await writeTree(
				{
					"package.json": PACKAGE_JSON,
					"m.ts": 'export const m = "m-real";',
					"m.cjs": 'exports.m = "m-real";',
					"deep/m.ts": 'export const m = "m-link";',
					"deep/m.cjs": 'exports.m = "m-link";',
					"q?x/node_modules/pkgq/package.json": JSON.stringify({ name: "pkgq", main: "index.js" }),
					"q?x/node_modules/pkgq/index.js": 'exports.p = "pkg-q";',
					"q?x/f.ts": [
						'import { createRequire } from "node:module";',
						'import { m as staticM } from "../m.ts";',
						'import { p } from "pkgq";',
						'const literal = (await import("../m.ts")).m;',
						'const name = ["..", "m.ts"].join("/");',
						"const computed = (await import(name)).m;",
						'const required = require("../m.cjs").m;',
						'const resolved = require.resolve("../m.cjs");',
						'const metaResolved = import.meta.resolve("../m.ts");',
						"const own = createRequire(import.meta.url);",
						'const created = own("../m.cjs").m;',
						'const createdResolved = own.resolve("../m.cjs");',
						"export const results = { staticM, p, literal, computed, required, resolved, metaResolved, created, createdResolved };",
					].join("\n"),
					"ext/index.ts": ['export { results } from "../deep/lnk/f.ts";', ENTRY_DEFAULT_EXPORT].join("\n"),
				},
				{ "deep/lnk": "q?x" },
			);
			const mod = await load(path.join(root, "ext/index.ts"), mode.options);
			const results = record(mod, "results");
			const metaResolved = String(results.metaResolved);
			expect<Record<string, unknown>>({
				...results,
				metaResolved: metaResolved.startsWith("file:") ? url.fileURLToPath(metaResolved) : metaResolved,
			}).toEqual({
				staticM: "m-real",
				p: "pkg-q",
				literal: "m-real",
				computed: "m-real",
				required: "m-real",
				resolved: path.join(root, "m.cjs"),
				metaResolved: path.join(root, "m.ts"),
				created: "m-real",
				createdResolved: path.join(root, "m.cjs"),
			});
		});

		it(`refuses an entry whose real path holds ?, by its real path and through a ?-free link, in ${mode.name}`, async () => {
			const root = await writeTree({ "q?x/ext/index.ts": ENTRY_DEFAULT_EXPORT }, { "plain-link": "q?x" });
			const entry = path.join(root, "q?x/ext/index.ts");
			const refusal = `Cannot load ${entry}: ${LIMIT}`;
			await expect(loadLegacyPiModule(entry, mode.options)).rejects.toThrow(refusal);
			await expect(loadLegacyPiModule(path.join(root, "plain-link/ext/index.ts"), mode.options)).rejects.toThrow(
				refusal,
			);
		});
	}

	it("requires a file under a ? directory from a graph CommonJS file through the key the load pinned, before any import reaches it", async () => {
		const root = await writeTree(
			{
				"package.json": PACKAGE_JSON,
				"q?x/f.cjs": [logEvaluation("require-first.f", "__filename"), "module.exports = { obj: {} };"].join("\n"),
				"ext/c.cjs": 'module.exports = require("../lnk/f.cjs");',
				"ext/index.ts": [
					'import c from "./c.cjs";',
					"export const url = import.meta.url;",
					"export { c };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			},
			{ lnk: "q?x" },
		);
		const realF = path.join(root, "q?x/f.cjs");
		const outcome = await load(path.join(root, "ext/index.ts")).then(
			mod => ({ mod, error: undefined }),
			(error: unknown) => ({ mod: undefined, error: String(error) }),
		);
		expect(outcome.error, "the load requires f.cjs through the key it pinned").toBeUndefined();
		assert(outcome.mod);
		const key = `${realF}?mtime=${rankOf(outcome.mod.url)}`;
		expect(evaluations("require-first.f")).toEqual([realF]);
		expect(hostRequire.cache[key]?.exports, "the load's record under its key").toBe(outcome.mod.c);
	});

	it("gives host code's and a graph file's import() and require() of its require.cache key the load's one record, and the same string under a rank no load made the file at its first-? cut, as native Bun", async () => {
		const root = await writeTree(
			{
				"package.json": PACKAGE_JSON,
				q: 'module.exports = { marker: "first-?-cut" };',
				"q?x/f.cjs": [
					logEvaluation("recorded-key.f", "__filename"),
					'module.exports = { marker: "f.cjs", obj: {} };',
				].join("\n"),
				"ext/e.ts": [
					"export const imp = specifier => import(specifier);",
					"export const req = specifier => require(specifier);",
				].join("\n"),
				"ext/index.ts": [
					'import f from "../lnk/f.cjs";',
					'import * as e from "./e.ts";',
					"export const url = import.meta.url;",
					"export { f, e };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			},
			{ lnk: "q?x" },
		);
		const realF = path.join(root, "q?x/f.cjs");
		const mod = await load(path.join(root, "ext/index.ts"));
		const key = `${realF}?mtime=${rankOf(mod.url)}`;
		const e = record(mod, "e");
		const own = mod.f;
		expect(hostRequire(key), "host code's require of the key").toBe(own);
		expect<unknown>(record(await import(key), "default"), "host code's import() of the key").toBe(own);
		expect(call(e, "req", key), "a graph file's require of the key").toBe(own);
		const imported = await call(e, "imp", key);
		assert(isRecord(imported));
		expect(imported.default, "a graph file's import() of the key").toBe(own);
		expect(markerOf(hostRequire(key)), "the key gives f.cjs's own exports, not q's at its first-? cut").toBe("f.cjs");
		expect(evaluations("recorded-key.f"), "one evaluation of f.cjs").toEqual([realF]);

		const unmade = `${realF}?mtime=1`;
		const twin = await nativeTwin(
			root,
			[
				`const unmade = ${JSON.stringify(unmade)};`,
				"const required = require(unmade).marker;",
				"const imported = (await import(unmade)).default.marker;",
				'console.log("OK " + JSON.stringify({ required, imported }));',
			].join("\n"),
		);
		expect(twin).toEqual({ required: "first-?-cut", imported: "first-?-cut" });
		const fromGraph = await call(e, "imp", unmade);
		assert(isRecord(fromGraph));
		expect({
			hostRequired: markerOf(hostRequire(unmade)),
			hostImported: markerOf(record(await import(unmade), "default")),
			graphRequired: markerOf(call(e, "req", unmade)),
			graphImported: markerOf(fromGraph.default),
		}).toEqual({
			hostRequired: "first-?-cut",
			hostImported: "first-?-cut",
			graphRequired: "first-?-cut",
			graphImported: "first-?-cut",
		});
		expect(evaluations("recorded-key.f"), "the unmade rank evaluates f.cjs no more").toEqual([realF]);
	});

	it("gives a require() and an import() of a load's key from a graph file's plain-path record the load's one record of a file under a ? directory that no request reached yet, not the file at the key's first-? cut", async () => {
		const root = await writeTree(
			{
				"package.json": PACKAGE_JSON,
				q: 'module.exports = { marker: "first-?-cut" };',
				"q?x/f.cjs": [
					logEvaluation("plain-referrer.f", "__filename"),
					'module.exports = { marker: "f.cjs", obj: {} };',
				].join("\n"),
				"ext/e.ts": [
					"export const imp = specifier => import(specifier);",
					"export const req = specifier => require(specifier);",
				].join("\n"),
				"ext/index.ts": [
					'import "./e.ts";',
					'export const lazy = () => import("../lnk/f.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			},
			{ lnk: "q?x" },
		);
		// Host code's own record of e.ts, at its plain path, made before a load holds the file.
		const e: unknown = await import(path.join(root, "ext/e.ts"));
		assert(isRecord(e));
		const mod = await load(path.join(root, "ext/index.ts"));
		const realF = path.join(root, "q?x/f.cjs");
		const key = `${realF}?mtime=${rankOf(mod.url)}`;
		const required = call(e, "req", key);
		const imported = await call(e, "imp", key);
		assert(isRecord(imported));
		const lazy = await call(mod, "lazy");
		assert(isRecord(lazy));
		const own = lazy.default;
		assert(isRecord(own) && isRecord(required) && isRecord(imported.default));
		expect(
			{ required: markerOf(required), imported: markerOf(imported.default) },
			"e.ts's reaches of the key give f.cjs, not q at the key's first-? cut",
		).toEqual({ required: "f.cjs", imported: "f.cjs" });
		// Each evaluation of f.cjs makes its own `obj`: a reach that holds the load's `obj` holds the load's record.
		expect(required.obj, "e.ts's require() of the key gives the load's record").toBe(own.obj);
		expect(imported.default, "e.ts's import() of the key gives the load's record").toBe(own);
		expect(evaluations("plain-referrer.f"), "one evaluation of f.cjs").toEqual([realF]);
	});

	it("shows a user onResolve hook the importer's real path on Bun's own resolve call for an import from it, as its twin under a ?-free directory shows its own", async () => {
		const outcomes: Record<string, unknown> = {};
		for (const dirName of ["q?x", "qx"]) {
			const root = await writeTree(
				{
					"package.json": PACKAGE_JSON,
					"up.ts": 'export const u = "up-real";',
					"deep/up.ts": 'export const u = "up-link";',
					[`${dirName}/f.ts`]: 'import { u } from "../up.ts";\nexport const value = u;',
					"ext/index.ts": ['export { value } from "../deep/lnk/f.ts";', ENTRY_DEFAULT_EXPORT].join("\n"),
				},
				{ "deep/lnk": dirName },
			);
			const child = Bun.spawn([process.execPath, HOOK_CHILD, root, COMPAT_PATH], {
				cwd: PACKAGE_DIR,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			const line = out.split("\n").find(entry => entry.startsWith("OK "));
			if (!line) throw new Error(`child exited ${code} with no outcome:\n${out}\n${err.slice(0, 2000)}`);
			const { calls, value } = JSON.parse(line.slice("OK ".length)) as { calls: string[][]; value: unknown };
			// Bun's own call for f.ts's import names f.ts as importer; the loader's own Bun.resolveSync calls name a
			// directory, which this case does not check.
			const own = calls.filter(([specifier, importer]) => specifier === "../up.ts" && importer?.endsWith(".ts"));
			expect(value, `${dirName}: ../up.ts resolves from f.ts's real path`).toBe("up-real");
			expect(own, `${dirName}: Bun's own resolve call shows f.ts's real path`).toEqual([
				["../up.ts", path.join(root, dirName, "f.ts")],
			]);
			outcomes[dirName] = own.map(([specifier, importer]) => [specifier, path.relative(root, importer)]);
		}
		expect(outcomes["q?x"]).toEqual([["../up.ts", "q?x/f.ts"]]);
		expect(outcomes.qx).toEqual([["../up.ts", "qx/f.ts"]]);
	});
});

describe("a specifier that a source writes with a load query", () => {
	it("requires ./a.cjs?mtime=<a rank no load made> from a graph CommonJS file as native Bun does, apart from the load's record", async () => {
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			"a.cjs": [logEvaluation("unmade-rank.a", "__filename"), "module.exports = { obj: {} };"].join("\n"),
			"c.cjs": 'module.exports = { a: require("./a.cjs"), req: specifier => require(specifier) };',
			"index.ts": ['import c from "./c.cjs";', "export { c };", ENTRY_DEFAULT_EXPORT].join("\n"),
		});
		const a = path.join(dir, "a.cjs");
		const twin = await nativeTwin(
			dir,
			[
				'const c = require("./c.cjs");',
				'const other = c.req("./a.cjs?mtime=1");',
				`const log = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]["unmade-rank.a"];`,
				'console.log("OK " + JSON.stringify({ log, apart: other !== c.a }));',
			].join("\n"),
		);
		expect(twin).toEqual({ log: [a, `${a}?mtime=1`], apart: true });
		const mod = await load(path.join(dir, "index.ts"));
		const c = record(mod, "c");
		const other = call(c, "req", "./a.cjs?mtime=1");
		expect<unknown>(
			{ log: evaluations("unmade-rank.a"), apart: other !== c.a },
			"native Bun's record of the written key",
		).toEqual(twin);
		expect(hostRequire.cache[`${a}?mtime=1`]?.exports).toBe(other);
	});

	it("requires ./a.cjs?v=1?mtime=<rank> from a graph CommonJS file as native Bun does, apart from the load's record", async () => {
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			"a.cjs": "module.exports = { obj: {} };",
			"c.cjs": 'module.exports = { a: require("./a.cjs"), req: specifier => require(specifier) };',
			"index.ts": [
				'import c from "./c.cjs";',
				"export const url = import.meta.url;",
				"export { c };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const mod = await load(path.join(dir, "index.ts"));
		const rank = rankOf(mod.url);
		const c = record(mod, "c");
		const required = call(c, "req", `./a.cjs?v=1?mtime=${rank}`);
		expect(required, "a.cjs under the written key, apart from the load's record").not.toBe(c.a);
		expect(hostRequire.cache[`${path.join(dir, "a.cjs")}?v=1?mtime=${rank}`]?.exports).toBe(required);
	});

	/**
	 * A load whose entry imports a.mjs, which logs its URL as `id`, and whose graph file e.ts imports a specifier at
	 * run time; with the load's rank and the two written queries that end in it.
	 */
	async function importingLoad(id: string) {
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			"a.mjs": [logEvaluation(id, "import.meta.url"), "export const obj = {};"].join("\n"),
			"e.ts": "export const imp = specifier => import(specifier);",
			"index.ts": [
				'import * as e from "./e.ts";',
				'import { obj } from "./a.mjs";',
				"export const url = import.meta.url;",
				"export { e, obj };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const mod = await load(path.join(dir, "index.ts"));
		const rank = rankOf(mod.url);
		return { dir, mod, rank, queries: [`v=1?mtime=${rank}`, `v=1?omp-context=${rank}`] };
	}

	it("imports ./a.mjs?v=1?mtime=<rank> and ./a.mjs?v=1?omp-context=<rank> from a graph file as native Bun does, apart from the load's record", async () => {
		const { mod, rank, queries } = await importingLoad("graph.a.mjs");
		for (const query of queries) {
			const fromGraph = await call(record(mod, "e"), "imp", `./a.mjs?${query}`);
			assert(isRecord(fromGraph));
			expect(fromGraph.obj, `./a.mjs?${query} from a graph file`).not.toBe(mod.obj);
		}
		expect(evaluations("graph.a.mjs").map(logged => new URL(logged).search)).toEqual([
			`?mtime=${rank}`,
			...queries.map(query => `?${query}`),
		]);
	});

	it("imports <dir>/a.mjs?v=1?mtime=<rank> and <dir>/a.mjs?v=1?omp-context=<rank> from host code while the load lives as native Bun does, apart from the load's record, and gets the record of each that a graph file's import gets", async () => {
		const { dir, mod, rank, queries } = await importingLoad("host.a.mjs");
		const fromHost: unknown[] = [];
		for (const query of queries) {
			const imported: unknown = await import(`${path.join(dir, "a.mjs")}?${query}`);
			assert(isRecord(imported));
			expect(imported.obj, `a.mjs?${query} from host code`).not.toBe(mod.obj);
			fromHost.push(imported);
		}
		expect(evaluations("host.a.mjs").map(logged => new URL(logged).search)).toEqual([
			`?mtime=${rank}`,
			...queries.map(query => `?${query}`),
		]);
		for (const [index, query] of queries.entries()) {
			const fromGraph = await call(record(mod, "e"), "imp", `./a.mjs?${query}`);
			expect(fromHost[index], `a.mjs?${query} from host code, the same record`).toBe(fromGraph);
		}
	});

	it("imports ./a.mjs?v=1?mtime=7 and ?omp-context=7 and requires ./a.cjs?v=1?mtime=7 from host code before the load starts, as native Bun does", async () => {
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			"a.cjs": [logEvaluation("before.a.cjs", "__filename"), "module.exports = { obj: {} };"].join("\n"),
			"a.mjs": [logEvaluation("before.a.mjs", "import.meta.url"), "export const obj = {};"].join("\n"),
			"index.ts": ['import { obj } from "./a.mjs";', "export { obj };", ENTRY_DEFAULT_EXPORT].join("\n"),
		});
		const queries = ["v=1?mtime=7", "v=1?omp-context=7"];
		const cjsKey = `${path.join(dir, "a.cjs")}?v=1?mtime=7`;
		const twin = await nativeTwin(
			dir,
			[
				"const imported = [];",
				`for (const query of ${JSON.stringify(queries)}) imported.push((await import(process.cwd() + "/a.mjs?" + query)).obj);`,
				`const required = require(${JSON.stringify(cjsKey)});`,
				`const log = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})];`,
				"const mjs = log['before.a.mjs'].map(logged => new URL(logged).search);",
				"const outcome = { mjs, cjs: log['before.a.cjs'], twoRecords: imported[0] !== imported[1], required: typeof required.obj };",
				'console.log("OK " + JSON.stringify(outcome));',
			].join("\n"),
		);
		expect(twin).toEqual({
			mjs: queries.map(query => `?${query}`),
			cjs: [cjsKey],
			twoRecords: true,
			required: "object",
		});
		const imported: unknown[] = [];
		for (const query of queries) {
			const namespace: unknown = await import(`${path.join(dir, "a.mjs")}?${query}`);
			assert(isRecord(namespace));
			imported.push(namespace.obj);
		}
		const required = hostRequire(cjsKey) as Record<string, unknown>;
		expect<unknown>(
			{
				mjs: evaluations("before.a.mjs").map(logged => new URL(logged).search),
				cjs: evaluations("before.a.cjs"),
				twoRecords: imported[0] !== imported[1],
				required: typeof required.obj,
			},
			"host code before the load",
		).toEqual(twin);
		await load(path.join(dir, "index.ts"));
		expect(evaluations("before.a.mjs"), "the load's own record of a.mjs is a third").toHaveLength(3);
	});
});

describe("host code's reach of a load's key for a CommonJS file that no request has loaded yet", () => {
	const ORDERS = [
		{ name: "a require, then an import,", first: "require" },
		{ name: "an import, then a require,", first: "import" },
	] as const;
	for (const order of ORDERS) {
		it(`gives ${order.name} of the key and the entry's later import the file's one record as native Bun gives them for its plain path: module.exports to the require, and to each import a namespace whose default is that object`, async () => {
			const id = `unloaded-key.${order.first}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": [
					logEvaluation(id, "__filename"),
					'module.exports = { marker: "b" };',
					"module.exports.self = module.exports;",
				].join("\n"),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			// `self` is the `module.exports` that the file's evaluation made.
			const twin = await nativeTwin(
				dir,
				[
					'const entry = await import("./index.ts");',
					`const target = ${JSON.stringify(plain)};`,
					"let required;",
					"let hostImported;",
					order.first === "require"
						? "required = require(target);\nhostImported = await import(target);"
						: "hostImported = await import(target);\nrequired = require(target);",
					"const entryImported = await entry.lazy();",
					`const log = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})][${JSON.stringify(id)}];`,
					"const outcome = {",
					"	requireGivesModuleExports: required.self === required,",
					"	hostImportDefaultIsRequired: hostImported.default === required,",
					"	entryImportDefaultIsRequired: entryImported.default === required,",
					"	evaluations: log.length,",
					"};",
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toEqual({
				requireGivesModuleExports: true,
				hostImportDefaultIsRequired: true,
				entryImportDefaultIsRequired: true,
				evaluations: 1,
			});
			const mod = await load(path.join(dir, "index.ts"));
			const key = `${plain}?mtime=${rankOf(mod.url)}`;
			let required: unknown;
			let hostImported: unknown;
			if (order.first === "require") {
				required = hostRequire(key);
				hostImported = await import(key);
			} else {
				hostImported = await import(key);
				required = hostRequire(key);
			}
			const entryImported = await call(mod, "lazy");
			assert(isRecord(required) && isRecord(hostImported) && isRecord(entryImported));
			expect<unknown>(
				{
					requireGivesModuleExports: required.self === required,
					hostImportDefaultIsRequired: hostImported.default === required,
					entryImportDefaultIsRequired: entryImported.default === required,
					evaluations: evaluations(id).length,
				},
				`host code's reaches of the load's key, ${order.first} first, and the entry's import`,
			).toEqual(twin);
		});
	}
});

const EXPORTS_LOG = "omp.test.key-split.exports";

/** `body` as a CommonJS file that logs, under `id`, the `module.exports` that it leaves. */
function exportsLoggingBody(id: string, body: readonly string[]): string {
	const log = `globalThis[Symbol.for(${JSON.stringify(EXPORTS_LOG)})]`;
	return [
		`((${log} ??= {})[${JSON.stringify(id)}] ??= []);`,
		...body,
		`${log}[${JSON.stringify(id)}].push(module.exports);`,
	].join("\n");
}

/** The `module.exports` values that the files logging under `id` left, in order. */
function exportsLogOf(id: string): unknown[] {
	const log: unknown = Reflect.get(globalThis, Symbol.for(EXPORTS_LOG));
	const entries = isRecord(log) ? log[id] : undefined;
	return Array.isArray(entries) ? entries : [];
}

/** The text with which a native child reads the log of `id`. */
function nativeExportsLog(id: string): string {
	return `() => globalThis[Symbol.for(${JSON.stringify(EXPORTS_LOG)})]?.[${JSON.stringify(id)}] ?? []`;
}

const REACH_ORDERS = ["require", "import"] as const;

/**
 * Reaches `target` in `order` (an import then a require, or a require then an import), then adds a property to the
 * value the require gave and imports again. It gives whether the require got the `module.exports` that the body
 * left, the evaluations, each namespace's keys, whether its `default` is that value, and each named export's value,
 * read twice, as JSON carries it; and the `require.cache` entry of `target` after each reach: whether its `exports`
 * is the require's value, whether it is loaded, and whether it stays one record. The native child and the load side
 * run this same text.
 */
const NAMESPACE_REACHES = `async (order, target, requireOf, importOf, exportsLog, cacheOf) => {
	const shown = value => (typeof value === "function" ? "function" : value === undefined ? "undefined" : value);
	const describeNamespace = (namespace, value) => {
		const keys = Object.keys(namespace).sort();
		const named = keys.filter(key => key !== "default");
		return {
			keys,
			defaultIsModuleExports: namespace.default === value,
			values: Object.fromEntries(named.map(key => [key, shown(namespace[key])])),
			again: Object.fromEntries(named.map(key => [key, shown(namespace[key])])),
		};
	};
	let imported;
	let required;
	let afterFirst;
	if (order === "import") {
		imported = await importOf(target);
		afterFirst = cacheOf(target);
		required = requireOf(target);
	} else {
		required = requireOf(target);
		afterFirst = cacheOf(target);
		imported = await importOf(target);
	}
	const afterSecond = cacheOf(target);
	const record = entry =>
		entry === undefined ? null : { exportsIsRequired: entry.exports === required, loaded: entry.loaded };
	const logged = exportsLog();
	const outcome = {
		requireIsModuleExports: logged.length > 0 && required === logged[logged.length - 1],
		evaluations: logged.length,
		namespace: describeNamespace(imported, required),
		cache: { afterFirst: record(afterFirst), afterSecond: record(afterSecond), same: afterFirst === afterSecond },
	};
	if ((typeof required === "object" && required !== null) || typeof required === "function") {
		required.later = 3;
		outcome.afterAddition = describeNamespace(await importOf(target), required);
		outcome.cache.sameAfterAddition = cacheOf(target) === afterSecond;
	}
	return outcome;
}`;
const namespaceReaches = new Function(`return ${NAMESPACE_REACHES};`)() as (
	order: "import" | "require",
	target: string,
	requireOf: (specifier: string) => unknown,
	importOf: (specifier: string) => Promise<unknown>,
	exportsLog: () => unknown[],
	cacheOf: (specifier: string) => NodeJS.Module | undefined,
) => Promise<Record<string, unknown>>;

/** The name of the getter that is not enumerable which the loader keeps as a named export (R1's sixth difference). */
const KEPT_GETTER = "kept";

/** CommonJS bodies whose module.exports takes each shape that a CommonJS namespace derives apart. */
const NAMESPACE_CASES = [
	{
		name: "exports marked __esModule with a default of their own, in a package with no type, where Bun honours the marker",
		packageJson: JSON.stringify({ name: "key-split" }),
		markerHonoured: true,
		body: [
			'Object.defineProperty(exports, "__esModule", { value: true });',
			'exports.default = "own default";',
			"exports.named = 1;",
		],
	},
	{
		name: "exports marked __esModule with a default of their own, in a package whose type is module, where Bun ignores the marker",
		markerHonoured: false,
		body: [
			'Object.defineProperty(exports, "__esModule", { value: true });',
			'exports.default = "own default";',
			"exports.named = 1;",
		],
	},
	{
		name: "an enumerable getter",
		body: [
			"let reads = 0;",
			'Object.defineProperty(module.exports, "counted", { enumerable: true, get() { reads += 1; return reads; } });',
			"module.exports.plain = 1;",
		],
	},
	{
		name: "properties that are not enumerable, a data property and a getter",
		body: [
			'Object.defineProperty(module.exports, "hidden", { value: 1, enumerable: false });',
			`Object.defineProperty(module.exports, ${JSON.stringify(KEPT_GETTER)}, { enumerable: false, get() { return 4; } });`,
			"module.exports.shown = 2;",
		],
	},
	{ name: "a plain object", body: ["module.exports = { first: 1 };"] },
	{ name: "a function", body: ["module.exports = function made() { return 1; };", "module.exports.prop = 1;"] },
	{ name: "a primitive", body: ["module.exports = 42;"] },
] as const;

/** `namespace` without the getter that is not enumerable, which native leaves out and the loader keeps. */
function withoutKeptGetter(namespace: unknown): unknown {
	assert(
		isRecord(namespace) && Array.isArray(namespace.keys) && isRecord(namespace.values) && isRecord(namespace.again),
	);
	const { [KEPT_GETTER]: _value, ...values } = namespace.values;
	const { [KEPT_GETTER]: _again, ...again } = namespace.again;
	return { ...namespace, keys: namespace.keys.filter(key => key !== KEPT_GETTER), values, again };
}

describe("host code's import and require of a load's key for a CommonJS file, in either order", () => {
	for (const testCase of NAMESPACE_CASES) {
		it(`gives one record whose module.exports the require gets and whose namespace every import gets, the same in both orders and as native Bun gives for the plain path, apart from a kept getter that is not enumerable, for ${testCase.name}`, async () => {
			const ids = { import: `${testCase.name}.import`, require: `${testCase.name}.require` };
			const dir = await writeTree({
				"package.json": "packageJson" in testCase ? testCase.packageJson : PACKAGE_JSON,
				"a.cjs": exportsLoggingBody(ids.import, testCase.body),
				"b.cjs": exportsLoggingBody(ids.require, testCase.body),
				"index.ts": [
					'export const lazyA = () => import("./a.cjs");',
					'export const lazyB = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const targets = { import: path.join(dir, "a.cjs"), require: path.join(dir, "b.cjs") };
			const twin = await nativeTwin(
				dir,
				[
					`const reaches = ${NAMESPACE_REACHES};`,
					`const importFirst = await reaches("import", ${JSON.stringify(targets.import)}, require, specifier => import(specifier), ${nativeExportsLog(ids.import)}, target => require.cache[target]);`,
					`const requireFirst = await reaches("require", ${JSON.stringify(targets.require)}, require, specifier => import(specifier), ${nativeExportsLog(ids.require)}, target => require.cache[target]);`,
					'console.log("OK " + JSON.stringify({ importFirst, requireFirst }));',
				].join("\n"),
			);
			if ("markerHonoured" in testCase) {
				assert(isRecord(twin) && isRecord(twin.importFirst) && isRecord(twin.importFirst.namespace));
				expect(
					twin.importFirst.namespace.defaultIsModuleExports,
					"native Bun's default is module.exports only where it ignores the marker",
				).toBe(!testCase.markerHonoured);
			}
			const loaded = await loadLegacyPiModule(path.join(dir, "index.ts"));
			assert(isRecord(loaded) && typeof loaded.url === "string");
			const query = new URL(loaded.url).search;
			const reach = (order: "import" | "require") =>
				namespaceReaches(
					order,
					`${targets[order]}${query}`,
					hostRequire,
					specifier => import(specifier),
					() => exportsLogOf(ids[order]),
					target => hostRequire.cache[target],
				);
			const outcome = { importFirst: await reach("import"), requireFirst: await reach("require") };
			expect(outcome.requireFirst, "a require first gives what an import first gives").toEqual(outcome.importFirst);
			const kept = testCase.body.some(line => line.includes(JSON.stringify(KEPT_GETTER)));
			if (kept) {
				const namespace = outcome.importFirst.namespace;
				assert(isRecord(namespace) && isRecord(namespace.values));
				expect(namespace.values[KEPT_GETTER], "the loader keeps the getter as a named export with its value").toBe(
					4,
				);
			}
			const setAside = (order: Record<string, unknown>) =>
				kept
					? {
							...order,
							namespace: withoutKeptGetter(order.namespace),
							...(order.afterAddition ? { afterAddition: withoutKeptGetter(order.afterAddition) } : {}),
						}
					: order;
			expect<unknown>(
				{ importFirst: setAside(outcome.importFirst), requireFirst: setAside(outcome.requireFirst) },
				"each order's record, module.exports and namespace as native",
			).toEqual(twin);
		});
	}
});

const READS_LOG = "omp.test.key-split.reads";

/**
 * Reaches `target` in `order`, adding a property to the value the require gives right after the require, and gives the
 * reads of the file's counting getter after each reach, and the names and values of the namespace the import got. The
 * native child and the load side run this same text.
 */
const READ_MOMENT_REACHES = `async (order, target, requireOf, importOf, reads) => {
	const facts = {};
	let imported;
	if (order === "require") {
		const required = requireOf(target);
		facts.readsAfterRequire = reads();
		required.added = 1;
		imported = await importOf(target);
		facts.readsAfterImport = reads();
	} else {
		imported = await importOf(target);
		facts.readsAfterImport = reads();
		requireOf(target).added = 1;
		facts.readsAfterRequire = reads();
	}
	facts.keys = Object.keys(imported).sort();
	facts.counted = imported.counted;
	facts.added = imported.added ?? null;
	facts.readsAtEnd = reads();
	return facts;
}`;
const readMomentReaches = new Function(`return ${READ_MOMENT_REACHES};`)() as (
	order: "import" | "require",
	target: string,
	requireOf: (specifier: string) => unknown,
	importOf: (specifier: string) => Promise<unknown>,
	reads: () => number,
) => Promise<Record<string, unknown>>;

describe("the namespace that an import of a load's key for a CommonJS file gets, after a require of it or before", () => {
	for (const order of REACH_ORDERS) {
		it(`holds a property added after the first reach and reads a counting getter when, and as often as, native Bun does for the plain path, ${order} first`, async () => {
			const id = `read-moment.${order}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": [
					"let reads = 0;",
					`(globalThis[Symbol.for(${JSON.stringify(READS_LOG)})] ??= {})[${JSON.stringify(id)}] = () => reads;`,
					'Object.defineProperty(module.exports, "counted", { enumerable: true, get() { reads += 1; return reads; } });',
				].join("\n"),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			const readsOf = `() => globalThis[Symbol.for(${JSON.stringify(READS_LOG)})][${JSON.stringify(id)}]()`;
			const twin = await nativeTwin(
				dir,
				[
					`const reaches = ${READ_MOMENT_REACHES};`,
					`const outcome = await reaches(${JSON.stringify(order)}, ${JSON.stringify(plain)}, require, specifier => import(specifier), ${readsOf});`,
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toEqual(
				order === "require"
					? {
							readsAfterRequire: 0,
							readsAfterImport: 1,
							keys: ["added", "counted", "default"],
							counted: 1,
							added: 1,
							readsAtEnd: 1,
						}
					: {
							readsAfterImport: 1,
							readsAfterRequire: 1,
							keys: ["counted", "default"],
							counted: 1,
							added: null,
							readsAtEnd: 1,
						},
			);
			const mod = await load(path.join(dir, "index.ts"));
			const key = `${plain}?mtime=${rankOf(mod.url)}`;
			const reads = (): number => {
				const log: unknown = Reflect.get(globalThis, Symbol.for(READS_LOG));
				const read = isRecord(log) ? log[id] : undefined;
				assert(typeof read === "function");
				return read();
			};
			const outcome = await readMomentReaches(order, key, hostRequire, specifier => import(specifier), reads);
			expect<unknown>(outcome, `host code's reaches of the load's key, ${order} first`).toEqual(twin);
		});
	}
});

const MODULES_LOG = "omp.test.key-split.modules";

/**
 * Requires `target`, replaces its record's `module.exports` with another object through `replace`, then imports it,
 * and gives the names and values of the import's namespace, and whether its `default` and a later require are the
 * replacement. The native child and the load side run this same text.
 */
const REPLACED_EXPORTS_REACHES = `async (target, requireOf, importOf, replace) => {
	const required = requireOf(target);
	const other = { replaced: 2 };
	replace(other);
	const imported = await importOf(target);
	return {
		keys: Object.keys(imported).sort(),
		defaultIsReplacement: imported.default === other,
		defaultIsFirstValue: imported.default === required,
		replaced: imported.replaced ?? null,
		first: imported.first ?? null,
		laterRequireIsReplacement: requireOf(target) === other,
	};
}`;
const replacedExportsReaches = new Function(`return ${REPLACED_EXPORTS_REACHES};`)() as (
	target: string,
	requireOf: (specifier: string) => unknown,
	importOf: (specifier: string) => Promise<unknown>,
	replace: (other: object) => void,
) => Promise<Record<string, unknown>>;

describe("the namespace that an import of a load's key for a CommonJS file gets after its record's module.exports was replaced", () => {
	const WAYS = [
		{ name: "through require.cache", way: "cache" },
		{ name: "through the module object that the body ran with", way: "module" },
	] as const;
	for (const { name, way } of WAYS) {
		it(`is derived from the replacement, as native Bun derives it for the plain path, when the replacement is made ${name} after the require`, async () => {
			const id = `replaced-exports.${way}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": [
					`(globalThis[Symbol.for(${JSON.stringify(MODULES_LOG)})] ??= {})[${JSON.stringify(id)}] = module;`,
					"module.exports = { first: 1 };",
				].join("\n"),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			const nativeReplace =
				way === "cache"
					? `other => { require.cache[${JSON.stringify(plain)}].exports = other; }`
					: `other => { globalThis[Symbol.for(${JSON.stringify(MODULES_LOG)})][${JSON.stringify(id)}].exports = other; }`;
			const twin = await nativeTwin(
				dir,
				[
					`const reaches = ${REPLACED_EXPORTS_REACHES};`,
					`const outcome = await reaches(${JSON.stringify(plain)}, require, specifier => import(specifier), ${nativeReplace});`,
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toMatchObject({ defaultIsReplacement: true, laterRequireIsReplacement: true });
			const mod = await load(path.join(dir, "index.ts"));
			const key = `${plain}?mtime=${rankOf(mod.url)}`;
			const replace = (other: object): void => {
				const log: unknown = Reflect.get(globalThis, Symbol.for(MODULES_LOG));
				const record: unknown = way === "cache" ? hostRequire.cache[key] : isRecord(log) ? log[id] : undefined;
				assert(isRecord(record));
				record.exports = other;
			};
			const outcome = await replacedExportsReaches(key, hostRequire, specifier => import(specifier), replace);
			expect<unknown>(outcome, `host code's require, replacement ${name} and import of the load's key`).toEqual(
				twin,
			);
		});
	}
});

/**
 * Reaches `target` (a.cjs, which requires b.cjs, which requires a.cjs back) in `order`, and gives what b.cjs's require
 * of a.cjs got while a.cjs's body ran: the object a.cjs's require gives in the end, and the name a.cjs set before it
 * required b.cjs. It also gives whether `outer`, a.cjs's key in the graph that b.cjs's require reaches, holds the
 * module that a.cjs's body ran with (`modules.body`) after the reaches and when b.cjs's require of a.cjs returned
 * (`modules.seen`). The native child and the load side run this same text.
 */
const CYCLE_REACHES = `async (order, target, outer, requireOf, importOf, cacheOf, modules) => {
	modules.cacheOfOuter = () => cacheOf(outer);
	let required;
	if (order === "require") {
		required = requireOf(target);
		await importOf(target);
	} else {
		await importOf(target);
		required = requireOf(target);
	}
	return {
		bSawModuleExports: required.b.sawA === required,
		bSawEarly: required.b.sawEarly ?? null,
		late: required.late,
		outerHoldsBodyModule: cacheOf(outer) === modules.body,
		outerHeldBodyModuleForInnerRequire: modules.seen === modules.body,
		targetRecordExportsIsRequired: cacheOf(target)?.exports === required,
	};
}`;
const cycleReaches = new Function(`return ${CYCLE_REACHES};`)() as (
	order: "import" | "require",
	target: string,
	outer: string,
	requireOf: (specifier: string) => unknown,
	importOf: (specifier: string) => Promise<unknown>,
	cacheOf: (key: string) => unknown,
	modules: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

describe("a cycle between two graph CommonJS files whose first reach is host code's", () => {
	const ROUTES = [
		{ name: "through the load's key", id: "load-key" },
		{ name: "through a second load's key, whose cycle goes back to the first load's key", id: "second-key" },
	] as const;
	for (const route of ROUTES) {
		for (const order of REACH_ORDERS) {
			it(`gives the inner file's require the outer file's module.exports as its body has filled it so far, and keeps the module that the outer body ran with under its key, ${order} first, ${route.name}, as native Bun does for the plain path`, async () => {
				const id = `cycle.${route.id}.${order}`;
				const modulesOf = `globalThis[Symbol.for(${JSON.stringify(MODULES_LOG)})][${JSON.stringify(id)}]`;
				const dir = await writeTree({
					"package.json": PACKAGE_JSON,
					"a.cjs": [
						logEvaluation(`${id}.a`, "__filename"),
						`${modulesOf}.body = module;`,
						'exports.early = "a";',
						'exports.b = require("./b.cjs");',
						'exports.late = "a";',
					].join("\n"),
					"b.cjs": [
						logEvaluation(`${id}.b`, "__filename"),
						'const a = require("./a.cjs");',
						`${modulesOf}.seen = ${modulesOf}.cacheOfOuter();`,
						"exports.sawA = a;",
						"exports.sawEarly = a.early;",
					].join("\n"),
					"index.ts": [
						'export const lazy = () => import("./a.cjs");',
						"export const url = import.meta.url;",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
					"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
				});
				const plain = path.join(dir, "a.cjs");
				const modulesIn = `((globalThis[Symbol.for(${JSON.stringify(MODULES_LOG)})] ??= {})[${JSON.stringify(id)}] = {})`;
				const twin = await nativeTwin(
					dir,
					[
						`const reaches = ${CYCLE_REACHES};`,
						`const outcome = await reaches(${JSON.stringify(order)}, ${JSON.stringify(plain)}, ${JSON.stringify(plain)}, require, specifier => import(specifier), key => require.cache[key], ${modulesIn});`,
						`const log = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})];`,
						`outcome.evaluations = [log[${JSON.stringify(`${id}.a`)}].length, log[${JSON.stringify(`${id}.b`)}].length];`,
						'console.log("OK " + JSON.stringify(outcome));',
					].join("\n"),
				);
				expect(twin).toEqual({
					bSawModuleExports: true,
					bSawEarly: "a",
					late: "a",
					outerHoldsBodyModule: true,
					outerHeldBodyModuleForInnerRequire: true,
					targetRecordExportsIsRequired: true,
					evaluations: [1, 1],
				});
				const first = await load(path.join(dir, "index.ts"));
				const outer = `${plain}?mtime=${rankOf(first.url)}`;
				const target =
					route.id === "load-key"
						? outer
						: `${plain}?mtime=${rankOf((await load(path.join(dir, "other.ts"))).url)}`;
				const modules: Record<string, unknown> = {};
				const log: unknown = Reflect.get(globalThis, Symbol.for(MODULES_LOG)) ?? {};
				assert(isRecord(log));
				log[id] = modules;
				Reflect.set(globalThis, Symbol.for(MODULES_LOG), log);
				const outcome = await cycleReaches(
					order,
					target,
					outer,
					hostRequire,
					specifier => import(specifier),
					key => hostRequire.cache[key],
					modules,
				);
				expect<unknown>(
					{ ...outcome, evaluations: [evaluations(`${id}.a`).length, evaluations(`${id}.b`).length] },
					`host code's reaches of a.cjs's key, ${order} first, ${route.name}`,
				).toEqual(twin);
			});
		}
	}
});

describe("host code's require and import of a graph CommonJS file's plain path before any request loaded it, which the plain table's record binds to the load's key", () => {
	for (const order of REACH_ORDERS) {
		it(`gives one record, its module.exports to the require and to each import a namespace whose default is that object, ${order} first, as native Bun gives for the plain path`, async () => {
			const id = `plain-path.${order}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": exportsLoggingBody(id, ['module.exports = { marker: "b" };']),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			const twin = await nativeTwin(
				dir,
				[
					`const reaches = ${NAMESPACE_REACHES};`,
					`const target = ${JSON.stringify(plain)};`,
					`const outcome = await reaches(${JSON.stringify(order)}, target, require, specifier => import(specifier), ${nativeExportsLog(id)}, () => require.cache[target]);`,
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toMatchObject({ requireIsModuleExports: true, evaluations: 1 });
			const mod = await load(path.join(dir, "index.ts"));
			const key = `${plain}?mtime=${rankOf(mod.url)}`;
			// The plain path binds the record of the load's key: that is the record the require gets.
			const outcome = await namespaceReaches(
				order,
				plain,
				hostRequire,
				specifier => import(specifier),
				() => exportsLogOf(id),
				() => hostRequire.cache[key],
			);
			expect<unknown>(outcome, `host code's reaches of the plain path, ${order} first`).toEqual(twin);
		});
	}
});

describe("host code's require and import of a second load's key for a CommonJS file that only the first load's graph holds", () => {
	const CASES = [
		{ name: "with no record at its plain path", id: "second-key.unrecorded", plainFirst: false },
		{
			name: "with a CommonJS record that host code made at its plain path",
			id: "second-key.recorded",
			plainFirst: true,
		},
	] as const;
	for (const testCase of CASES) {
		for (const order of REACH_ORDERS) {
			it(`gives one record, its module.exports to the require and to each import a namespace whose default is that object, ${order} first, as native Bun gives a key of the file, ${testCase.name}`, async () => {
				const id = `${testCase.id}.${order}`;
				const dir = await writeTree({
					"package.json": PACKAGE_JSON,
					"b.cjs": exportsLoggingBody(id, ['module.exports = { marker: "b" };']),
					"index.ts": [
						'export const lazy = () => import("./b.cjs");',
						"export const url = import.meta.url;",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
					"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
				});
				const plain = path.join(dir, "b.cjs");
				const twin = await nativeTwin(
					dir,
					[
						`const reaches = ${NAMESPACE_REACHES};`,
						testCase.plainFirst ? `require(${JSON.stringify(plain)});` : "",
						`const target = ${JSON.stringify(`${plain}?mtime=8`)};`,
						`const outcome = await reaches(${JSON.stringify(order)}, target, require, specifier => import(specifier), ${nativeExportsLog(id)}, () => require.cache[target]);`,
						'console.log("OK " + JSON.stringify(outcome));',
					].join("\n"),
				);
				// Natively the key is a record of its own, after the plain path's where host code made one.
				assert(isRecord(twin));
				const { evaluations: nativeEvaluations, ...nativeRecord } = twin;
				expect(nativeEvaluations).toBe(testCase.plainFirst ? 2 : 1);
				expect(nativeRecord).toMatchObject({ requireIsModuleExports: true });
				if (testCase.plainFirst) hostRequire(plain);
				const first = await load(path.join(dir, "index.ts"));
				const second = await load(path.join(dir, "other.ts"));
				const key = `${plain}?mtime=${rankOf(second.url)}`;
				const { evaluations, ...loadedRecord } = await namespaceReaches(
					order,
					key,
					hostRequire,
					specifier => import(specifier),
					() => exportsLogOf(id),
					() => hostRequire.cache[key],
				);
				expect(loadedRecord, `host code's reaches of the second load's key, ${order} first`).toEqual(nativeRecord);
				// The second load holds no record of the file: its key gives the module.exports of the record that the
				// plain path gives host code, host code's own where it made one, else the first load's.
				expect(evaluations, "one evaluation of b.cjs").toBe(1);
				if (!testCase.plainFirst) {
					const fromFirst = await call(first, "lazy");
					assert(isRecord(fromFirst));
					expect(fromFirst.default, "the first load's record").toBe(exportsLogOf(id)[0]);
				}
			});
		}
	}
});

/**
 * Imports `target`, puts undefined under its `require.cache` key, reaches the file again through `again` in `mode`,
 * then requires `target`, and gives whether that require got the file's namespace or the first import's default.
 * The native child and the load side run this same text.
 */
const UNDEFINED_ENTRY_REACHES = `async (target, again, mode, requireOf, importOf, setUndefined) => {
	const first = await importOf(target);
	setUndefined();
	if (mode === "import") await importOf(again);
	else requireOf(again);
	const required = requireOf(target);
	return {
		requireIsNamespace: Object.prototype.toString.call(required) === "[object Module]",
		requireIsFirstDefault: required === first.default,
		marker: required.marker ?? null,
	};
}`;
const undefinedEntryReaches = new Function(`return ${UNDEFINED_ENTRY_REACHES};`)() as (
	target: string,
	again: string,
	mode: "import" | "require",
	requireOf: (specifier: string) => unknown,
	importOf: (specifier: string) => Promise<unknown>,
	setUndefined: () => void,
) => Promise<Record<string, unknown>>;

describe("host code's require of a load's key for a CommonJS file that an import evaluated, after host code put undefined under the key and reached the file through a second load's key", () => {
	for (const mode of REACH_ORDERS) {
		it(`gets the namespace that native Bun's require gets for the plain path after the same steps, with a ${mode} of the second load's key`, async () => {
			const id = `undefined-entry.${mode}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"a.cjs": [logEvaluation(id, "__filename"), 'module.exports = { marker: "a" };'].join("\n"),
				"index.ts": [
					'export const lazy = () => import("./a.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
				"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
			});
			const plain = path.join(dir, "a.cjs");
			const twin = await nativeTwin(
				dir,
				[
					`const reaches = ${UNDEFINED_ENTRY_REACHES};`,
					`const target = ${JSON.stringify(plain)};`,
					`const outcome = await reaches(target, target, ${JSON.stringify(mode)}, require, specifier => import(specifier), () => { require.cache[target] = undefined; });`,
					`outcome.evaluations = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})][${JSON.stringify(id)}].length;`,
					'console.log("OK " + JSON.stringify(outcome));',
				].join("\n"),
			);
			expect(twin).toEqual({ requireIsNamespace: true, requireIsFirstDefault: false, marker: "a", evaluations: 1 });
			const first = await load(path.join(dir, "index.ts"));
			const second = await load(path.join(dir, "other.ts"));
			const key = `${plain}?mtime=${rankOf(first.url)}`;
			const outcome = await undefinedEntryReaches(
				key,
				`${plain}?mtime=${rankOf(second.url)}`,
				mode,
				hostRequire,
				specifier => import(specifier),
				() => {
					Reflect.set(hostRequire.cache, key, undefined);
				},
			);
			expect<unknown>(
				{ ...outcome, evaluations: evaluations(id).length },
				`host code's import of the first load's key, undefined under it, a ${mode} of the second load's key, and a require of the first`,
			).toEqual(twin);
		});
	}
});

/** What `value` is: a module namespace, or the type of any other value. */
function kindOf(value: unknown): string {
	return Object.prototype.toString.call(value) === "[object Module]" ? "namespace" : typeof value;
}

describe("host code's require of the plain path of a .cjs file before a load whose graph imports it as an ES module", () => {
	const CASES = [
		{ name: "a file that Bun parses as empty", id: "empty", body: (_id: string) => "\n", logs: false },
		{
			name: "a file with a statement and no CommonJS syntax",
			id: "statement",
			body: (id: string) => `${logEvaluation(id, "1")}\n`,
			logs: true,
		},
	] as const;
	for (const testCase of CASES) {
		it(`leaves host code the record it required, and binds a later require of the plain path to the load's one ES record once the load reaches the key, for ${testCase.name}`, async () => {
			const id = `plain-again.${testCase.id}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": testCase.body(id),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			const first = hostRequire(plain);
			const mod = await load(path.join(dir, "index.ts"));
			const fromKey = await call(mod, "lazy");
			const plainRecord = hostRequire.cache[plain];
			const again = hostRequire(plain);
			expect({
				firstGets: kindOf(first),
				plainRecordAfterLoad: plainRecord === undefined ? "none" : kindOf(plainRecord.exports),
				againGets: kindOf(again),
				againIsTheLoadsRecord: again === fromKey,
				hostKeepsFirst: again !== first && kindOf(first) === "object",
				// Host code's native evaluation before the load, and the load's one.
				evaluations: evaluations(id).length,
			}).toEqual({
				firstGets: "object",
				plainRecordAfterLoad: "none",
				againGets: "namespace",
				againIsTheLoadsRecord: true,
				hostKeepsFirst: true,
				evaluations: testCase.logs ? 2 : 0,
			});
		});

		it(`gives an import of a second load's key for the file, after host code's require of the plain path, a re-export of the first load's ES record with its names and no evaluation of its own, for ${testCase.name}`, async () => {
			const id = `plain-then-second-key.${testCase.id}`;
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": testCase.body(id),
				"index.ts": [
					'export const lazy = () => import("./b.cjs");',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
				"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
			});
			const plain = path.join(dir, "b.cjs");
			hostRequire(plain);
			const first = await load(path.join(dir, "index.ts"));
			const second = await load(path.join(dir, "other.ts"));
			const imported: unknown = await import(`${plain}?mtime=${rankOf(second.url)}`);
			assert(isRecord(imported));
			const fromFirst = await call(first, "lazy");
			assert(isRecord(fromFirst));
			expect({
				importNames: Object.keys(imported),
				firstLoadsNames: Object.keys(fromFirst),
				// Host code's native evaluation before the loads, and the first load's one.
				evaluations: evaluations(id).length,
			}).toEqual({ importNames: [], firstLoadsNames: [], evaluations: testCase.logs ? 2 : 0 });
		});
	}
});

/**
 * Reaches `target` in `order`, a require then an import or an import then a require, and gives what the require got,
 * the names the import's namespace holds, whether its default is the require's value, the kind of the record that
 * `recordOf` gives after both, and the evaluations. The native child and the load side run this same text.
 */
const MIXED_KIND_REACHES = `async (order, target, requireOf, importOf, recordOf, evaluations) => {
	let required;
	let imported;
	if (order === "require") {
		required = requireOf(target);
		imported = await importOf(target);
	} else {
		imported = await importOf(target);
		required = requireOf(target);
	}
	const kind = value => (Object.prototype.toString.call(value) === "[object Module]" ? "namespace" : typeof value);
	const record = recordOf();
	return {
		requireGets: kind(required),
		importNames: Object.keys(imported).sort(),
		defaultIsRequired: "default" in imported ? imported.default === required : null,
		record: record === undefined ? "none" : kind(record.exports) === "namespace" ? "ES" : "CommonJS",
		evaluations: evaluations(),
	};
}`;
/**
 * Reaches the file in `order` through `requireOf` and `importOf`, and gives what the require got, the names the import's
 * namespace holds, whether its default is the require's value, whether the require and the import got one object, the
 * kind of the record that `recordOf` gives after both, and the evaluations. A child runs it.
 */
const LOAD_RECORD_REACHES = `async (order, requireOf, importOf, recordOf, evaluations) => {
	let required;
	let imported;
	if (order === "require") {
		required = requireOf();
		imported = await importOf();
	} else {
		imported = await importOf();
		required = requireOf();
	}
	const kind = value => (Object.prototype.toString.call(value) === "[object Module]" ? "namespace" : typeof value);
	const record = recordOf();
	return {
		requireGets: kind(required),
		importNames: Object.keys(imported).sort(),
		defaultIsRequired: "default" in imported ? imported.default === required : null,
		sameRecord: required === imported,
		record: record === undefined ? "none" : kind(record.exports) === "namespace" ? "ES" : "CommonJS",
		evaluations: evaluations(),
	};
}`;

/** A Bun.plugin registration of host code's own, which holds no file it matches. */
const USER_PLUGIN =
	'Bun.plugin({ name: "user", setup(build) { build.onResolve({ filter: /^never-matched$/ }, () => undefined); } });';

/** A .cjs file with no ES syntax and no CommonJS syntax, which Bun parses as empty or which holds a statement. */
const MIXED_KIND_BODIES = [
	{ name: "a file that Bun parses as empty", id: "empty", body: (_id: string) => "\n" },
	{
		name: "a file with a statement and no CommonJS syntax",
		id: "statement",
		body: (id: string) => `${logEvaluation(id, "1")}\n`,
	},
] as const;

const OWNED_ES_ROUTES = [
	{ name: "the extension's lexical require", id: "owned", require: 'mod.req("./b.cjs")' },
	{ name: "the extension's createRequire", id: "owned-create", require: 'mod.created("./b.cjs")' },
	{ name: "the extension's import.meta.require", id: "owned-meta", require: 'mod.meta("./b.cjs")' },
	{ name: "a graph CommonJS file's module.require", id: "owned-module", require: 'mod.commonJs("./b.cjs")' },
] as const;

function esGraphFiles(file: string, text: string): Record<string, string> {
	return {
		[file]: text,
		"host.cjs": "module.exports = module;\n",
		"graph-require.cjs": "exports.req = specifier => module.require(specifier);\n",
		"index.ts": [
			'import { createRequire } from "node:module";',
			'import { req as commonJs } from "./graph-require.cjs";',
			`export const lazy = () => import("./${file}");`,
			"export const req = (specifier: string) => require(specifier);",
			"export const created = createRequire(import.meta.url);",
			"export const meta = (specifier: string) => import.meta.require(specifier);",
			"export { commonJs };",
			"export const url = import.meta.url;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
	};
}

describe("a require and an import of a .cjs file that a load's graph imports, which Bun's require makes CommonJS and an import makes an ES module", () => {
	const PACKAGES = [
		{ name: "a package whose type is module", json: PACKAGE_JSON },
		{ name: "a package with no type", json: JSON.stringify({ name: "key-split" }) },
	] as const;
	// Each route's require, the import beside it, and the key whose record both reach.
	const ROUTES = [
		{
			name: "through the load's key from host code's createRequire",
			id: "key",
			require: "hostRequire(key)",
			import: "import(key)",
			record: "key",
		},
		{
			name: "through the plain path from host code",
			id: "plain",
			require: "hostRequire(plain)",
			import: "import(plain)",
			record: "key",
		},
		{
			...OWNED_ES_ROUTES[0],
			name: "through a computed require of the extension's own code and the load's own import",
			import: "mod.lazy()",
			record: "key",
		},
		{
			name: "through host code's module.require of the load's key",
			id: "module",
			require: 'hostRequire("./host.cjs").require(key)',
			import: "import(key)",
			record: "key",
		},
		{
			name: "through a second load's key, whose graph does not hold the file",
			id: "second-key",
			require: "hostRequire(secondKey)",
			import: "import(secondKey)",
			record: "secondKey",
		},
	] as const;
	// Any registration that user code holds makes Bun compile such a file as CommonJS, also for a key whose load answers
	// null; the load's walk still holds it as an ES module.
	const PLUGINS = [
		{ name: "", setup: "" },
		{ name: ", with a plugin of host code's own registered", setup: USER_PLUGIN },
	] as const;
	for (const plugin of PLUGINS) {
		for (const pkg of PACKAGES) {
			for (const body of MIXED_KIND_BODIES) {
				for (const route of ROUTES) {
					for (const order of REACH_ORDERS) {
						// A child for each row: `bun test --isolate` alone binds an import after a require to the require's
						// record, and a user plugin stays for the whole process.
						it(`gives the load's one ES record, its namespace to the require, ${order} first, ${route.name}, for ${body.name} in ${pkg.name}${plugin.name}`, async () => {
							const id = `mixed-kind.${plugin.setup ? "plugin" : "none"}.${pkg.name}.${body.id}.${route.id}.${order}`;
							const dir = await writeTree({
								"package.json": pkg.json,
								...esGraphFiles("b.cjs", body.body(id)),
							});
							const outcome = await nativeTwin(
								dir,
								[
									plugin.setup,
									'const { createRequire } = await import("node:module");',
									`const hostRequire = createRequire(${JSON.stringify(path.join(dir, "host.cjs"))});`,
									`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
									`const mod = await loadLegacyPiModule(${JSON.stringify(path.join(dir, "index.ts"))});`,
									`const plain = ${JSON.stringify(path.join(dir, "b.cjs"))};`,
									"const key = plain + new URL(mod.url).search;",
									route.id === "second-key"
										? `const secondKey = plain + new URL((await loadLegacyPiModule(${JSON.stringify(path.join(dir, "other.ts"))})).url).search;`
										: "",
									`const reaches = ${LOAD_RECORD_REACHES};`,
									`const outcome = await reaches(${JSON.stringify(order)}, () => ${route.require}, () => ${route.import}, () => hostRequire.cache[${route.record}], () => globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}]?.length ?? 0);`,
									"const sourceRecord = hostRequire.cache[key];",
									'outcome.sourceRecord = sourceRecord === undefined ? "none" : Object.prototype.toString.call(sourceRecord.exports) === "[object Module]" ? "ES" : "CommonJS";',
									'console.log("OK " + JSON.stringify(outcome));',
								].join("\n"),
							);
							expect<unknown>(outcome, `the reaches ${route.name}, ${order} first`).toEqual({
								requireGets: "namespace",
								importNames: [],
								defaultIsRequired: null,
								sameRecord: true,
								record: "ES",
								sourceRecord: "ES",
								evaluations: body.id === "statement" ? 1 : 0,
							});
						});
					}
				}
			}
		}
	}
});

describe("an ES graph file edited after entry settlement and before its first lazy reach", () => {
	const PACKAGES = [
		{ id: "module", json: PACKAGE_JSON },
		{ id: "none", json: JSON.stringify({ name: "key-split" }) },
	] as const;
	const EDITS = [
		{ id: "statement", text: (id: string) => logEvaluation(id, '"edited"'), names: [], runs: 1 },
		{ id: "empty", text: (_id: string) => "", names: [], runs: 0 },
		{
			id: "module",
			text: (id: string) => `${logEvaluation(id, '"edited"')}\nexport const value = "edited";`,
			names: ["value"],
			runs: 1,
		},
	] as const;
	const ROUTES = [
		{ id: "host", require: "hostRequire(key)", import: "import(key)" },
		{ id: "graph-import", require: "hostRequire(key)", import: "mod.lazy()" },
		{ id: "owned", require: 'mod.req("./b.cjs")', import: "mod.lazy()" },
	] as const;
	const PLUGINS = [
		{ id: "none", setup: "" },
		{ id: "user", setup: USER_PLUGIN },
	] as const;
	for (const plugin of PLUGINS) {
		for (const pkg of PACKAGES) {
			for (const edit of EDITS) {
				for (const route of ROUTES) {
					for (const order of REACH_ORDERS) {
						const id = `lazy-edit.${plugin.id}.${pkg.id}.${edit.id}.${route.id}.${order}`;
						it(`[${id}] keeps the walk's ES record and runs the edited text, ${order} first`, async () => {
							const dir = await writeTree({
								"package.json": pkg.json,
								...esGraphFiles("b.cjs", `${logEvaluation(id, '"walk"')}\nexport const value = "walk";`),
							});
							const outcome = await nativeTwin(
								dir,
								[
									plugin.setup,
									loadSetup(path.join(dir, "index.ts"), path.join(dir, "b.cjs")),
									"const before = hostRequire.cache[key] === undefined;",
									`await Bun.write(plain, ${JSON.stringify(edit.text(id))});`,
									`const reaches = ${LOAD_RECORD_REACHES};`,
									"try {",
									`const outcome = await reaches(${JSON.stringify(order)}, () => ${route.require}, () => ${route.import}, () => hostRequire.cache[key], () => globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}]?.length ?? 0);`,
									"const imported = await mod.lazy();",
									`const values = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}] ?? [];`,
									'console.log("OK " + JSON.stringify({ ...outcome, before, values, evaluations: values.length, exportedValue: imported.value ?? null, graphRecord: imported === hostRequire.cache[key]?.exports }));',
									'} catch (error) { console.log("OK " + JSON.stringify({ error: { name: error.name, message: error.message } })); }',
								].join("\n"),
							);
							expect<unknown>(outcome, id).toEqual({
								requireGets: "namespace",
								importNames: edit.names,
								defaultIsRequired: null,
								sameRecord: true,
								record: "ES",
								evaluations: edit.runs,
								before: true,
								values: edit.runs ? ["edited"] : [],
								exportedValue: edit.id === "module" ? "edited" : null,
								graphRecord: true,
							});
						});
					}
				}
			}
		}
	}
	for (const edit of ["strict", "exports"] as const) {
		for (const order of REACH_ORDERS) {
			const id = `lazy-edit.kind-open.${edit}.${order}`;
			it(`[${id}] keeps the inherited ES record when an edit adds CommonJS syntax, ${order} first`, async () => {
				const source =
					edit === "strict"
						? `"use strict";\n${logEvaluation(id, '"edited"')}`
						: `${logEvaluation(id, '"edited"')}\nmodule.exports = { value: "edited" };`;
				const dir = await writeTree({
					"package.json": JSON.stringify({ name: "key-split" }),
					"b.js": logEvaluation(id, '"walk"'),
					"node_modules/pkg/package.json": JSON.stringify({
						name: "pkg",
						exports: { ".": { import: "./index.js" } },
					}),
					"node_modules/pkg/index.js": 'export const lazy = () => import("../../b.js");',
					"index.mjs": ['export { lazy } from "pkg";', "export const url = import.meta.url;"].join("\n"),
					"native/b.js": `${source}\nexport {};\n`,
				});
				const reaches = [
					"const capture = async run => { try { return { value: await run() }; } catch (error) { return { error }; } };",
					"let required, imported;",
					order === "require"
						? "required = await capture(() => hostRequire(key)); imported = await capture(() => import(key));"
						: "imported = await capture(() => import(key)); required = await capture(() => hostRequire(key));",
					"const facts = result => result.error ? { error: { name: result.error.name, message: result.error.message } } : { kind: Object.prototype.toString.call(result.value), names: Object.keys(result.value).sort() };",
					`const values = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}] ?? [];`,
					'console.log("OK " + JSON.stringify({ required: facts(required), imported: facts(imported), sameRecord: required.error ? required.error === imported.error : required.value === imported.value, cacheKind: Object.prototype.toString.call(hostRequire.cache[key]?.exports), values }));',
				].join("\n");
				const native = await nativeTwin(
					dir,
					[
						'const { createRequire } = await import("node:module");',
						`const key = ${JSON.stringify(path.join(dir, "native/b.js"))};`,
						"const hostRequire = createRequire(key);",
						reaches,
					].join("\n"),
				);
				const result =
					edit === "strict"
						? { kind: "[object Module]", names: [] }
						: { error: { name: "ReferenceError", message: "module is not defined" } };
				expect<unknown>(native, `${id}: native served ES text`).toEqual({
					required: result,
					imported: result,
					sameRecord: true,
					cacheKind: edit === "strict" ? "[object Module]" : "[object Undefined]",
					values: ["edited"],
				});
				const outcome = await nativeTwin(
					dir,
					[
						loadSetup(path.join(dir, "index.mjs"), path.join(dir, "b.js")),
						`await Bun.write(plain, ${JSON.stringify(source)});`,
						reaches,
					].join("\n"),
				);
				expect<unknown>(outcome, id).toEqual(native);
			});
		}
	}
	// Bun's import and require decide these extensions' kinds by different rules.
	const IMPORT_RULE_FILES = [
		{ file: "b.mjs", type: undefined, edit: "strict" },
		{ file: "b.mts", type: "commonjs", edit: "statement" },
		{ file: "b.jsx", type: "commonjs", edit: "statement" },
		{ file: "b.tsx", type: "commonjs", edit: "statement" },
	] as const;
	for (const { file, type, edit } of IMPORT_RULE_FILES) {
		for (const order of REACH_ORDERS) {
			const id = `lazy-edit.import-rule.${file}.${order}`;
			it(`[${id}] keeps the walk's ES record of ${file} in a package whose type is ${type ?? "unset"} after a ${edit} edit, ${order} first`, async () => {
				const dir = await writeTree({
					"package.json": JSON.stringify(type ? { name: "key-split", type } : { name: "key-split" }),
					...esGraphFiles(file, `${logEvaluation(id, '"walk"')}\nexport const value = "walk";`),
				});
				const edited = `${edit === "strict" ? '"use strict";\n' : ""}${logEvaluation(id, '"edited"')}`;
				const outcome = await nativeTwin(
					dir,
					[
						loadSetup(path.join(dir, "index.ts"), path.join(dir, file)),
						`await Bun.write(plain, ${JSON.stringify(edited)});`,
						`const reaches = ${LOAD_RECORD_REACHES};`,
						"try {",
						`const outcome = await reaches(${JSON.stringify(order)}, () => hostRequire(key), () => import(key), () => hostRequire.cache[key], () => globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}]?.length ?? 0);`,
						'console.log("OK " + JSON.stringify(outcome));',
						'} catch (error) { console.log("OK " + JSON.stringify({ error: { name: error.name, message: error.message } })); }',
					].join("\n"),
				);
				expect<unknown>(outcome, id).toEqual({
					requireGets: "namespace",
					importNames: [],
					defaultIsRequired: null,
					sameRecord: true,
					record: "ES",
					evaluations: 1,
				});
			});
		}
	}
});

describe("an ES graph file edited while its load is pending", () => {
	it("[lazy-edit.pending.owned] gives an in-flight owned require and the later import the walk's one ES record", async () => {
		const id = "lazy-edit.pending.owned";
		const edited = logEvaluation(id, '"edited"');
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			"b.cjs": `${logEvaluation(id, '"walk"')}\nexport const value = "walk";`,
			"index.ts": [
				// A static import would evaluate b.cjs before the entry edits it.
				'export const lazy = () => import("./b.cjs");',
				"export const url = import.meta.url;",
				`await Bun.write(import.meta.dir + "/b.cjs", ${JSON.stringify(edited)});`,
				'const target = "./b.cjs";',
				"let required, error;",
				"try { required = require(target); } catch (cause) { error = { name: cause.name, message: cause.message }; }",
				"export { required, error };",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const outcome = await nativeTwin(
			dir,
			[
				loadSetup(path.join(dir, "index.ts"), path.join(dir, "b.cjs")),
				"const imported = await import(key);",
				"const graphImported = await mod.lazy();",
				`const values = globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}] ?? [];`,
				'console.log("OK " + JSON.stringify({ error: mod.error ?? null, requireGets: Object.prototype.toString.call(mod.required), sameRecord: mod.required === imported, graphRecord: graphImported === imported, cacheRecord: hostRequire.cache[key]?.exports === imported, value: imported.value, names: Object.keys(imported), values }));',
			].join("\n"),
		);
		expect<unknown>(outcome, id).toEqual({
			error: null,
			requireGets: "[object Module]",
			sameRecord: true,
			graphRecord: true,
			cacheRecord: true,
			value: "walk",
			names: ["value"],
			values: ["walk"],
		});
	});
});

describe("a .cjs file that a load's graph imports, whose load a user onLoad hook of host code's own decides", () => {
	const PACKAGES = [
		{ name: "a package whose type is module", json: PACKAGE_JSON },
		{ name: "a package with no type", json: JSON.stringify({ name: "key-split" }) },
	] as const;
	const ROUTES = [
		{ name: "through the load's key", id: "key", require: "hostRequire(key)" },
		{ name: "through the plain path from host code", id: "plain", require: "hostRequire(plain)" },
		...OWNED_ES_ROUTES.map(route => ({ ...route, name: `through ${route.name}` })),
	] as const;
	for (const pkg of PACKAGES) {
		for (const route of ROUTES) {
			if (route.id !== "key" && route.id !== "plain" && route.id !== "owned" && pkg !== PACKAGES[0]) continue;
			for (const order of REACH_ORDERS) {
				// The hook's answer is served as Bun serves it: the loader adds no line to a user hook's contents, where a line
				// would make this CommonJS text an ES module whose `module` is not defined.
				it(`gives what native Bun gives the hook's answer for the plain path, ${order} first, ${route.name}, in ${pkg.name}`, async () => {
					const id = `user-load.${pkg.name}.${route.id}.${order}`;
					const dir = await writeTree({
						"package.json": pkg.json,
						...esGraphFiles("b.cjs", "globalThis.ompOwnText = true;\n"),
					});
					const plain = path.join(dir, "b.cjs");
					const hook = `Bun.plugin({ name: "user-load", setup(build) { build.onLoad({ filter: /[\\\\/]b\\.cjs$/ }, () => ({ contents: ${JSON.stringify(`${logEvaluation(id, "1")}\nmodule.exports = { hooked: true };\n`)}, loader: "js" })); } });`;
					const reach = (requireOf: string, target: string, record: string) =>
						[
							`const reaches = ${LOAD_RECORD_REACHES};`,
							`const outcome = await reaches(${JSON.stringify(order)}, () => ${requireOf}, () => import(${target}), () => hostRequire.cache[${record}], () => globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}]?.length ?? 0);`,
							'console.log("OK " + JSON.stringify({ ...outcome, ownText: globalThis.ompOwnText === true }));',
						].join("\n");
					const host = [
						hook,
						'const { createRequire } = await import("node:module");',
						`const plain = ${JSON.stringify(plain)};`,
						"const hostRequire = createRequire(plain);",
					].join("\n");
					const native = await nativeTwin(dir, [host, reach("hostRequire(plain)", "plain", "plain")].join("\n"));
					expect(native, "setup: native Bun runs the hook's contents, not the file's").toMatchObject({
						ownText: false,
					});
					const loader = await nativeTwin(
						dir,
						[
							host,
							`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
							`const mod = await loadLegacyPiModule(${JSON.stringify(path.join(dir, "index.ts"))});`,
							"const key = plain + new URL(mod.url).search;",
							reach(route.require, "key", "key"),
						].join("\n"),
					);
					expect<unknown>(loader, `host code's reaches ${route.name}, ${order} first`).toEqual(native);
				});
			}
		}
	}
});

/**
 * The text, for a child, of `(error, file) => facts`: the error's message, own positions and `sourceURL`, and each stack
 * frame that runs code of `file`, with the frame's own file.
 */
const REPORT_ERROR = `(error, file) => {
	const frames = String(error.stack).split("\\n").flatMap(text => {
		const at = text.trim().replace(/^at /, "");
		const open = at.endsWith(")") ? at.lastIndexOf(" (") : -1;
		const where = /^(.*):(\\d+):(\\d+)$/.exec(open === -1 ? at : at.slice(open + 2, -1));
		if (where === null || where[1].split("?")[0] !== file) return [];
		return [{ name: open === -1 ? null : at.slice(0, open), file: where[1], line: Number(where[2]), column: Number(where[3]) }];
	});
	const { message, line, column, originalLine, originalColumn, sourceURL } = error;
	return { message, line, column, originalLine, originalColumn, sourceURL, frames };
}`;

interface ThrowFacts {
	message: string;
	line: number;
	column: number;
	originalLine: number;
	originalColumn: number;
	sourceURL: string;
	frames: { name: string | null; file: string; line: number; column: number }[];
}

/** The compared fields of {@link ThrowFacts}: everything but the files, which only the load key may change. */
function throwPositions({ message, line, column, originalLine, originalColumn, frames }: ThrowFacts) {
	return {
		message,
		line,
		column,
		originalLine,
		originalColumn,
		frames: frames.map(({ name, line, column }) => ({ name, line, column })),
	};
}

/** Whether the `sourceURL` and every frame of `facts` name `plain` with a default load's key. */
function namesLoadKey(facts: ThrowFacts, plain: string): boolean[] {
	return [facts.sourceURL, ...facts.frames.map(frame => frame.file)].map(file => file.startsWith(`${plain}?mtime=`));
}

/** The child setup that makes a load of `entry` and names `key`, the load's key of `plain`, with `hostRequire` beside it. */
function loadSetup(entry: string, plain: string): string {
	return [
		'const { createRequire } = await import("node:module");',
		`const plain = ${JSON.stringify(plain)};`,
		"const hostRequire = createRequire(plain);",
		`const { loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
		`const mod = await loadLegacyPiModule(${JSON.stringify(entry)});`,
		"const key = plain + new URL(mod.url).search;",
	].join("\n");
}

const RUNS_STATEMENT = "globalThis.ompRuns = (globalThis.ompRuns ?? 0) + 1;";
const LAST_LINE_FUNCTION = 'globalThis.ompLast = () => { throw new Error("last line"); };';
// Maps the generated second line to the tenth line of another source, so that originalLine shows whether Bun read it.
const INLINE_SOURCE_MAP = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(
	JSON.stringify({ version: 3, sources: ["original.js"], names: [], mappings: "AAAA;AASA" }),
).toString("base64")}`;

describe("a .cjs, .cts, .jsx or .tsx file with no module syntax that a load's graph imports, which the loader runs as the load's ES module with one line after its last", () => {
	const PACKAGES = [
		{ name: "a package whose type is module", id: "module", json: PACKAGE_JSON },
		{ name: "a package with no type", id: "none", json: JSON.stringify({ name: "key-split" }) },
	] as const;
	const ROUTES = [
		{ name: "a require of the load's key", id: "key", reach: "hostRequire(key)" },
		{ name: "a require of the plain path from host code", id: "plain", reach: "hostRequire(plain)" },
		{ name: "an import of the load's key", id: "import", reach: "await import(key)" },
	] as const;
	type Shape = {
		name: string;
		file: string;
		text: string;
		/** The line of the throw, on the last line of the file's code. */
		line: number;
		routes: readonly (typeof ROUTES)[number][];
		packages: readonly (typeof PACKAGES)[number][];
	};
	const SHAPES: readonly Shape[] = [
		{
			name: "a .cjs file",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 2,
			routes: ROUTES,
			packages: PACKAGES,
		},
		{
			name: "a .cjs file that ends with no newline",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file whose last line ends in a // comment",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION} // the end`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file whose last line ends in a /* */ comment with no newline",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION} /* the end */`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file whose last line is an inline source map",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n${INLINE_SOURCE_MAP}`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file with CRLF line ends",
			file: "b.cjs",
			text: `${RUNS_STATEMENT}\r\n${LAST_LINE_FUNCTION}\r\n`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file that starts with a byte order mark",
			file: "b.cjs",
			text: `\uFEFF${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 2,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cjs file with a hashbang line",
			file: "b.cjs",
			text: `#!/usr/bin/env node\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		{
			name: "a .cts file with a type annotation",
			file: "b.cts",
			text: `const ompStep: number = 1;\nglobalThis.ompRuns = (globalThis.ompRuns ?? 0) + ompStep;\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: PACKAGES,
		},
		// A "use strict" .jsx or .tsx file is an ES module for an import and CommonJS for a require only in a package
		// whose type is module.
		{
			name: 'a .jsx file with a "use strict" directive',
			file: "b.jsx",
			text: `"use strict";\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: [PACKAGES[0]],
		},
		{
			name: 'a .tsx file with a "use strict" directive',
			file: "b.tsx",
			text: `"use strict";\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: [PACKAGES[0]],
		},
		{
			name: "a .jsx file with a live require reference",
			file: "b.jsx",
			text: `globalThis.ompAmbient = require;\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: [PACKAGES[0]],
		},
		{
			name: "a .tsx file with a live __dirname reference",
			file: "b.tsx",
			text: `globalThis.ompAmbient = __dirname;\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: [PACKAGES[0]],
		},
		{
			name: "a .jsx file with a live __filename reference",
			file: "b.jsx",
			text: `globalThis.ompAmbient = __filename;\n${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`,
			line: 3,
			routes: [ROUTES[0]],
			packages: [PACKAGES[0]],
		},
	];
	const tree = (pkg: (typeof PACKAGES)[number], file: string, text: string) =>
		writeTree({
			"package.json": pkg.json,
			[file]: text,
			"index.ts": [
				`export const lazy = () => import("./${file}");`,
				"export const url = import.meta.url;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
	for (const shape of SHAPES) {
		for (const pkg of shape.packages) {
			const routes = shape.routes.some(route => route.id === "import") ? shape.routes : [...shape.routes, ROUTES[2]];
			const pluginImport =
				shape.file !== "b.cjs" || shape.text.endsWith("// the end") || shape.text.endsWith(INLINE_SOURCE_MAP);
			for (const route of routes) {
				const plugins = route.id === "import" && pluginImport && pkg.id === "module" ? ["", USER_PLUGIN] : [""];
				for (const plugin of plugins) {
					it(`gives ${route.name} the load's ES record, and a throw on the last line native's positions, frames and function text, for ${shape.name} in ${pkg.name}${plugin ? ", with a user plugin" : ""}`, async () => {
						const dir = await tree(pkg, shape.file, shape.text);
						const plain = path.join(dir, shape.file);
						const report = [
							`const report = ${REPORT_ERROR};`,
							"let error;",
							"try { globalThis.ompLast(); } catch (thrown) { error = thrown; }",
						].join("\n");
						// Native Bun's import runs the file as the ES module that the load's walk holds.
						const native = (await nativeTwin(
							dir,
							[
								`await import(${JSON.stringify(plain)});`,
								report,
								`console.log("OK " + JSON.stringify({ thrown: report(error, ${JSON.stringify(plain)}), text: String(globalThis.ompLast) }));`,
							].join("\n"),
						)) as { thrown: ThrowFacts; text: string };
						expect(native.thrown.line, "setup: native Bun's throw is on the file's last line").toBe(shape.line);
						const loader = (await nativeTwin(
							dir,
							[
								loadSetup(path.join(dir, "index.ts"), plain),
								plugin,
								`const reached = ${route.reach};`,
								"const imported = await import(key);",
								'const kind = value => (Object.prototype.toString.call(value) === "[object Module]" ? "namespace" : typeof value);',
								"const record = hostRequire.cache[key];",
								report,
								'console.log("OK " + JSON.stringify({ reach: { gets: kind(reached), sameRecord: reached === imported, record: record === undefined ? "none" : kind(record.exports) === "namespace" ? "ES" : "CommonJS", runs: globalThis.ompRuns }, thrown: report(error, plain), text: String(globalThis.ompLast) }));',
							].join("\n"),
						)) as { reach: unknown; thrown: ThrowFacts; text: string };
						expect(loader.reach, `${route.name} gets the load's one ES record and the file runs once`).toEqual({
							gets: "namespace",
							sameRecord: true,
							record: "ES",
							runs: 1,
						});
						expect(
							{ positions: throwPositions(loader.thrown), text: loader.text },
							"the throw's positions and frames, and the function's text",
						).toEqual({ positions: throwPositions(native.thrown), text: native.text });
						expect(namesLoadKey(loader.thrown, plain), "the sourceURL and each frame name the load key").toEqual(
							namesLoadKey(loader.thrown, plain).map(() => true),
						);
					});
				}
			}
		}
	}
	for (const pkg of PACKAGES) {
		for (const route of ROUTES.slice(0, 2)) {
			it(`gives a throw on the last line of a .cjs file native's positions and frames at ${route.name}, and a later import of the key the same error with one evaluation, in ${pkg.name}`, async () => {
				const dir = await tree(pkg, "b.cjs", `${RUNS_STATEMENT}\nthrow new Error("last line");\n`);
				const plain = path.join(dir, "b.cjs");
				const native = (await nativeTwin(
					dir,
					[
						`const report = ${REPORT_ERROR};`,
						"let error;",
						`try { await import(${JSON.stringify(plain)}); } catch (thrown) { error = thrown; }`,
						`console.log("OK " + JSON.stringify(report(error, ${JSON.stringify(plain)})));`,
					].join("\n"),
				)) as ThrowFacts;
				expect(native.line, "setup: native Bun's throw is on the file's last line").toBe(2);
				const loader = (await nativeTwin(
					dir,
					[
						loadSetup(path.join(dir, "index.ts"), plain),
						`const report = ${REPORT_ERROR};`,
						"let first;",
						`try { ${route.reach}; } catch (thrown) { first = thrown; }`,
						"let again;",
						"try { await import(key); } catch (thrown) { again = thrown; }",
						'console.log("OK " + JSON.stringify({ thrown: report(first, plain), rethrowsSame: first !== undefined && first === again, runs: globalThis.ompRuns }));',
					].join("\n"),
				)) as { thrown: ThrowFacts; rethrowsSame: boolean; runs: number };
				expect(
					{ positions: throwPositions(loader.thrown), rethrowsSame: loader.rethrowsSame, runs: loader.runs },
					"the throw's positions and frames, then the import's rethrow of that error",
				).toEqual({ positions: throwPositions(native), rethrowsSame: true, runs: 1 });
				expect(namesLoadKey(loader.thrown, plain), "the sourceURL and each frame name the load key").toEqual(
					namesLoadKey(loader.thrown, plain).map(() => true),
				);
			});
		}
	}
	for (const pkg of PACKAGES) {
		it(`gives a require of the load's key native's syntax error for a .cjs file edited after the load to end inside an unclosed block, in ${pkg.name}`, async () => {
			// Each side edits its own tree: the native child's edit must not reach the load's walk.
			const nativeDir = await tree(pkg, "b.cjs", `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`);
			const dir = await tree(pkg, "b.cjs", `${RUNS_STATEMENT}\n${LAST_LINE_FUNCTION}\n`);
			const nativePlain = path.join(nativeDir, "b.cjs");
			const plain = path.join(dir, "b.cjs");
			const edit = (file: string) =>
				`require("node:fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(`${RUNS_STATEMENT}\nglobalThis.ompLast = () => {`)});`;
			const parseError = [
				"const parseError = error => ({",
				"	name: error?.name,",
				"	message: error?.message,",
				"	line: error?.position?.line ?? error?.line,",
				"	column: error?.position?.column ?? error?.column,",
				"	lineText: error?.position?.lineText,",
				"});",
				"let error;",
			].join("\n");
			const native = await nativeTwin(
				nativeDir,
				[
					edit(nativePlain),
					parseError,
					`try { await import(${JSON.stringify(nativePlain)}); } catch (thrown) { error = thrown; }`,
					'console.log("OK " + JSON.stringify(parseError(error)));',
				].join("\n"),
			);
			const loader = await nativeTwin(
				dir,
				[
					loadSetup(path.join(dir, "index.ts"), plain),
					edit(plain),
					parseError,
					"try { hostRequire(key); } catch (thrown) { error = thrown; }",
					'console.log("OK " + JSON.stringify(parseError(error)));',
				].join("\n"),
			);
			expect(native, "setup: native Bun refuses the edited file").toMatchObject({ name: expect.any(String) });
			expect(loader, "the syntax error's name, message and position").toEqual(native);
		});
	}
});

describe("owned require adapters and the lifetime of an import-edge ES graph record", () => {
	for (const route of OWNED_ES_ROUTES.slice(1)) {
		it(`returns the load's ES record through ${route.name}`, async () => {
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				...esGraphFiles("b.cjs", RUNS_STATEMENT),
			});
			const plain = path.join(dir, "b.cjs");
			const outcome = await nativeTwin(
				dir,
				[
					loadSetup(path.join(dir, "index.ts"), plain),
					`const reached = ${route.require};`,
					"const imported = await import(key);",
					'console.log("OK " + JSON.stringify({ same: reached === imported, kind: Object.prototype.toString.call(reached), runs: globalThis.ompRuns }));',
				].join("\n"),
			);
			expect(outcome).toEqual({ same: true, kind: "[object Module]", runs: 1 });
		});
	}

	it("keeps a reload:false context's ES record under its omp-context key while a default load gets its own record", async () => {
		const dir = await writeTree({ "package.json": PACKAGE_JSON, ...esGraphFiles("b.cjs", RUNS_STATEMENT) });
		const plain = path.join(dir, "b.cjs");
		const outcome = await nativeTwin(
			dir,
			[
				loadSetup(path.join(dir, "index.ts"), plain),
				`const entry = ${JSON.stringify(path.join(dir, "index.ts"))};`,
				"const memo = await loadLegacyPiModule(entry, { reload: false });",
				"const memoAgain = await loadLegacyPiModule(entry, { reload: false });",
				"const memoKey = plain + new URL(memo.url).search;",
				"const first = hostRequire(memoKey);",
				"const imported = await memo.lazy();",
				"const separate = await mod.lazy();",
				'console.log("OK " + JSON.stringify({ memoEntry: memo === memoAgain, query: new URL(memo.url).search.startsWith("?omp-context="), same: first === imported, differentLoad: first !== separate, kind: Object.prototype.toString.call(first), runs: globalThis.ompRuns }));',
			].join("\n"),
		);
		expect(outcome).toEqual({
			memoEntry: true,
			query: true,
			same: true,
			differentLoad: true,
			kind: "[object Module]",
			runs: 2,
		});
	});

	it("keeps a package-dependency target's keyed ES record distinct from its native plain-path record", async () => {
		const file = "node_modules/es-dependency/b.cjs";
		const dir = await writeTree({
			"package.json": PACKAGE_JSON,
			[file]: RUNS_STATEMENT,
			"node_modules/es-dependency/package.json": JSON.stringify({ name: "es-dependency", main: "./b.cjs" }),
			"index.ts": [
				'export const lazy = () => import("es-dependency");',
				"export const url = import.meta.url;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const plain = path.join(dir, file);
		const outcome = await nativeTwin(
			dir,
			[
				loadSetup(path.join(dir, "index.ts"), plain),
				"const keyed = hostRequire(key);",
				"const imported = await mod.lazy();",
				"const native = hostRequire(plain);",
				'console.log("OK " + JSON.stringify({ same: keyed === imported, separate: keyed !== native, keyedKind: Object.prototype.toString.call(keyed), nativeKind: Object.prototype.toString.call(native), runs: globalThis.ompRuns }));',
			].join("\n"),
		);
		expect(outcome).toEqual({
			same: true,
			separate: true,
			keyedKind: "[object Module]",
			nativeKind: "[object Object]",
			runs: 2,
		});
	});

	it("creates a new keyed ES record after require.cache deletion and binds the next import to it", async () => {
		const dir = await writeTree({ "package.json": PACKAGE_JSON, ...esGraphFiles("b.cjs", RUNS_STATEMENT) });
		const plain = path.join(dir, "b.cjs");
		const reach = (target: string) =>
			[
				`const first = hostRequire(${target});`,
				`delete hostRequire.cache[${target}];`,
				`const again = hostRequire(${target});`,
				`const imported = await import(${target});`,
				'console.log("OK " + JSON.stringify({ same: first === again, imported: again === imported, kind: Object.prototype.toString.call(again), runs: globalThis.ompRuns }));',
			].join("\n");
		const native = await nativeTwin(
			dir,
			[
				'const { createRequire } = await import("node:module");',
				`const plain = ${JSON.stringify(plain)};`,
				"const hostRequire = createRequire(plain);",
				"await import(plain);",
				reach("plain"),
			].join("\n"),
		);
		const loader = await nativeTwin(dir, [loadSetup(path.join(dir, "index.ts"), plain), reach("key")].join("\n"));
		expect(native).toEqual({ same: false, imported: false, kind: "[object Object]", runs: 3 });
		expect(loader).toEqual({ same: false, imported: true, kind: "[object Module]", runs: 2 });
	});
});

describe("a settled load whose ES target is deleted before its first reach", () => {
	for (const by of ["require", "import"] as const) {
		it(`gives a ${by} of the key Bun's error for the deleted native target`, async () => {
			const files = { "package.json": PACKAGE_JSON, ...esGraphFiles("b.cjs", RUNS_STATEMENT) };
			const nativeDir = await writeTree(files);
			const dir = await writeTree(files);
			const script = (root: string, loader: boolean) => {
				const plain = path.join(root, "b.cjs");
				return [
					loader
						? loadSetup(path.join(root, "index.ts"), plain)
						: [
								'const { createRequire } = await import("node:module");',
								`const plain = ${JSON.stringify(plain)};`,
								"const hostRequire = createRequire(plain);",
							].join("\n"),
					'require("node:fs").unlinkSync(plain);',
					"let error;",
					by === "require"
						? `try { hostRequire(${loader ? "key" : "plain"}); } catch (thrown) { error = thrown; }`
						: `try { await import(${loader ? "key" : "plain"}); } catch (thrown) { error = thrown; }`,
					'const normalize = text => typeof text === "string" ? text.split(plain).join("<target>").replace(/\\?(?:mtime|omp-context)=\\d+/g, "") : text;',
					'console.log("OK " + JSON.stringify({ name: error?.name, message: normalize(error?.message), code: error?.code, syscall: error?.syscall, path: normalize(error?.path) }));',
				].join("\n");
			};
			const native = await nativeTwin(nativeDir, script(nativeDir, false));
			const loader = await nativeTwin(dir, script(dir, true));
			expect(typeof (native as { name?: unknown }).name).toBe("string");
			expect(loader).toEqual(native);
		});
	}
});

describe("a require and an import of a .cjs file that no load's graph reaches, which Bun's require makes CommonJS and an import makes an ES module", () => {
	// With host code's own plugin, Bun's import makes such a file CommonJS too, so the line that the loader adds to a
	// load's file would change this host file in both orders.
	const PLUGINS = [
		{ name: "", id: "none", setup: "" },
		{ name: ", with a plugin of host code's own registered", id: "plugin", setup: USER_PLUGIN },
	] as const;
	for (const plugin of PLUGINS) {
		for (const order of REACH_ORDERS) {
			// Both sides run in children: `bun test --isolate` alone binds an import after a require to the require's record.
			it(`give what native Bun gives, with the loader's shim installed and a load made, ${order} first${plugin.name}`, async () => {
				const id = `unowned-mixed-kind.${plugin.id}.${order}`;
				const dir = await writeTree({
					"package.json": PACKAGE_JSON,
					"c.cjs": `${logEvaluation(id, "1")}\n`,
					"index.ts": ENTRY_DEFAULT_EXPORT,
				});
				const plain = path.join(dir, "c.cjs");
				const reach = (setup: string) =>
					[
						plugin.setup,
						setup,
						`const reaches = ${MIXED_KIND_REACHES};`,
						`const target = ${JSON.stringify(plain)};`,
						`const outcome = await reaches(${JSON.stringify(order)}, target, require, specifier => import(specifier), () => require.cache[target], () => globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(id)}]?.length ?? 0);`,
						'console.log("OK " + JSON.stringify(outcome));',
					].join("\n");
				const twin = await nativeTwin(dir, reach(""));
				const withLoader = await nativeTwin(
					dir,
					reach(
						[
							`const { installLegacyPiSpecifierShim, loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
							"installLegacyPiSpecifierShim();",
							`await loadLegacyPiModule(${JSON.stringify(path.join(dir, "index.ts"))});`,
						].join("\n"),
					),
				);
				expect<unknown>(withLoader, `host code's reaches of the plain path, ${order} first`).toEqual(twin);
			});
		}
	}
});

/**
 * Requires `plain` and imports `key` in `order`, and gives what the require got, the names the import's namespace
 * holds, whether its default is the require's value, and the evaluations.
 */
async function plainRequireKeyImportReaches(
	order: "require" | "import",
	plain: string,
	key: string,
	evaluationsOf: () => number,
): Promise<Record<string, unknown>> {
	let required: unknown;
	let imported: unknown;
	if (order === "require") {
		required = hostRequire(plain);
		imported = await import(key);
	} else {
		imported = await import(key);
		required = hostRequire(plain);
	}
	assert(isRecord(imported));
	return {
		requireGets: kindOf(required),
		importNames: Object.keys(imported).sort(),
		defaultIsRequired: "default" in imported ? imported.default === required : null,
		evaluations: evaluationsOf(),
	};
}

describe("host code's require of the plain path and import of a key of a .cjs file that a load's graph requires, which an import makes an ES module", () => {
	const PACKAGES = [
		{ name: "a package whose type is module", json: PACKAGE_JSON },
		{ name: "a package with no type", json: JSON.stringify({ name: "key-split" }) },
	] as const;
	const ROUTES = [
		{ name: "the load's key", id: "key" },
		{ name: "a second load's key", id: "second-key" },
	] as const;
	const tree = (pkg: (typeof PACKAGES)[number], body: string) =>
		writeTree({
			"package.json": pkg.json,
			"a.cjs": 'exports.load = () => require("./b.cjs");',
			"b.cjs": body,
			"index.ts": [
				'export const lazy = () => import("./a.cjs");',
				"export const url = import.meta.url;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
			"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
		});
	for (const pkg of PACKAGES) {
		for (const body of MIXED_KIND_BODIES) {
			for (const route of ROUTES) {
				for (const order of REACH_ORDERS) {
					it(`gives the load's one CommonJS record to a require of the plain path and an import of ${route.name}, ${order} first, for ${body.name} in ${pkg.name}`, async () => {
						const id = `required-file.${pkg.name}.${body.id}.${route.id}.${order}`;
						const dir = await tree(pkg, body.body(id));
						const plain = path.join(dir, "b.cjs");
						const first = await load(path.join(dir, "index.ts"));
						const keyLoad = route.id === "key" ? first : await load(path.join(dir, "other.ts"));
						const outcome = await plainRequireKeyImportReaches(
							order,
							plain,
							`${plain}?mtime=${rankOf(keyLoad.url)}`,
							() => evaluations(id).length,
						);
						const statement = body.id === "statement";
						// The loader's names: a CommonJS file that Bun parses as empty has no default.
						expect<unknown>(
							outcome,
							`host code's require of the plain path and import of ${route.name}, ${order} first`,
						).toEqual({
							requireGets: "object",
							importNames: statement ? ["default"] : [],
							defaultIsRequired: statement ? true : null,
							evaluations: statement ? 1 : 0,
						});
					});
				}
			}
		}
		it(`gives an import of a second load's key, after host code's require of the plain path before the loads, the namespace that an import of the first load's key gets, for a file that Bun parses as empty in ${pkg.name}`, async () => {
			const dir = await tree(pkg, "\n");
			const plain = path.join(dir, "b.cjs");
			hostRequire(plain);
			const first = await load(path.join(dir, "index.ts"));
			const second = await load(path.join(dir, "other.ts"));
			const fromSecond: unknown = await import(`${plain}?mtime=${rankOf(second.url)}`);
			const fromFirst: unknown = await import(`${plain}?mtime=${rankOf(first.url)}`);
			assert(isRecord(fromSecond) && isRecord(fromFirst));
			expect({ secondKeyNames: Object.keys(fromSecond), firstKeyNames: Object.keys(fromFirst) }).toEqual({
				secondKeyNames: [],
				firstKeyNames: [],
			});
		});
	}
});

/**
 * The script that, after `setup`, gives the names of the namespace that host code's import of `file` gets, and those of
 * its import of `emptyFile` with whether that namespace's default is what a later require of the file gets. No load
 * holds either file.
 */
function hostReachScript(setup: string, file: string, emptyFile: string): string {
	return [
		setup,
		'const { createRequire } = await import("node:module");',
		"const hostRequire = createRequire(import.meta.url);",
		`const imported = await import(${JSON.stringify(file)});`,
		`const importedEmpty = await import(${JSON.stringify(emptyFile)});`,
		`const emptyDefaultIsRequired = "default" in importedEmpty ? importedEmpty.default === hostRequire(${JSON.stringify(emptyFile)}) : null;`,
		'console.log("OK " + JSON.stringify({ importNames: Object.keys(imported).sort(), emptyImportNames: Object.keys(importedEmpty).sort(), emptyDefaultIsRequired }));',
	].join("\n");
}

describe("host code's own import of a .cjs file that no load holds, which an import makes an ES module", () => {
	const CASES = [
		{ name: "with no plugin of its own", user: "" },
		{ name: "with a plugin of its own registered, the control", user: USER_PLUGIN },
	] as const;
	for (const testCase of CASES) {
		it(`gets the names that native Bun gives it with the loader's shim installed and a load made as without them, ${testCase.name}`, async () => {
			const dir = await writeTree({
				"package.json": PACKAGE_JSON,
				"a.cjs": "globalThis.hostKind = 1;\n",
				"e.cjs": "\n",
				"index.ts": ENTRY_DEFAULT_EXPORT,
			});
			const file = path.join(dir, "a.cjs");
			const emptyFile = path.join(dir, "e.cjs");
			const twin = await nativeTwin(dir, hostReachScript(testCase.user, file, emptyFile));
			expect(twin).toEqual(
				testCase.user
					? { importNames: ["default"], emptyImportNames: ["default"], emptyDefaultIsRequired: true }
					: { importNames: [], emptyImportNames: [], emptyDefaultIsRequired: null },
			);
			const withLoader = await nativeTwin(
				dir,
				hostReachScript(
					[
						`const { installLegacyPiSpecifierShim, loadLegacyPiModule } = await import(${JSON.stringify(COMPAT_PATH)});`,
						"installLegacyPiSpecifierShim();",
						`await loadLegacyPiModule(${JSON.stringify(path.join(dir, "index.ts"))});`,
						testCase.user,
					].join("\n"),
					file,
					emptyFile,
				),
			);
			expect<unknown>(withLoader, "host code's reaches with the loader's shim installed and a load made").toEqual(
				twin,
			);
		});
	}
});

/** First stack frame whose location matches `target`: function name, 1-based line and 1-based column. */
function firstFileFrame(stack: string, target: string): { fn: string | null; line: number; column: number } | null {
	for (const raw of stack.split("\n")) {
		const at = /^\s+at (.*)$/.exec(raw);
		if (!at) continue;
		const named = /^(.*?) \((.*)\)$/.exec(at[1]);
		const fn = named ? named[1] : null;
		const location = named ? named[2] : at[1];
		const pos = /^(.*):(\d+):(\d+)$/.exec(location);
		if (!pos || pos[1] !== target) continue;
		return { fn, line: Number(pos[2]), column: Number(pos[3]) };
	}
	return null;
}

const MISSING_IMPORT_CJS = [
	"const failure = reach => reach.then(() => null, error => {",
	"	const fields = { class: error?.constructor?.name };",
	'	for (const key of ["code", "message", "specifier", "referrer", "requireStack", "importKind"]) {',
	"		if (error?.[key] !== undefined) fields[key] = error[key];",
	"	}",
	"	return fields;",
	"});",
	'exports.missingImport = () => failure(import("./missing.mjs"));',
].join("\n");

const THROW_BODY_CJS = [
	"exports.marker = 1;",
	"function run() {",
	'	throw new Error("body-boom");',
	"}",
	"run();",
].join("\n");

function normalizeImporter(value: unknown, importer: string): unknown {
	return JSON.parse(JSON.stringify(value).replaceAll(importer, "<importer>"));
}

describe("non-attributed CommonJS routes compile through Bun's native CommonJS compiler", () => {
	it("a failed import() in a graph CommonJS file that the bridge ran, and a body that throws under the bridge, give the diagnostics and the stack frame that native Bun gives under its require, naming the file by its key in the load where native names its plain path", async () => {
		const root = await writeTree({
			"package.json": PACKAGE_JSON,
			"c.cjs": MISSING_IMPORT_CJS,
			"throw.cjs": THROW_BODY_CJS,
			"index.ts": [
				'export const lazy = () => [import("./c.cjs"), import("./throw.cjs")];',
				"export const url = import.meta.url;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n"),
		});
		const cPlain = path.join(root, "c.cjs");
		const throwPlain = path.join(root, "throw.cjs");
		const twinRaw = await nativeTwin(
			root,
			[
				'const { createRequire } = await import("node:module");',
				"const req = createRequire(import.meta.url);",
				`const c = req(${JSON.stringify(cPlain)});`,
				"const missing = await c.missingImport();",
				'let stack = "";',
				`try { req(${JSON.stringify(throwPlain)}); } catch (error) { stack = String(error?.stack ?? ""); }`,
				'console.log("OK " + JSON.stringify({ missing, stack }));',
			].join("\n"),
		);
		assert(isRecord(twinRaw) && typeof twinRaw.stack === "string");
		const twin = {
			missing: normalizeImporter(twinRaw.missing, cPlain),
			frame: firstFileFrame(twinRaw.stack, throwPlain),
		};
		expect(twin, "native require diagnostics and stack frame").toMatchObject({
			missing: { referrer: "<importer>" },
			frame: { fn: "run", line: 3 },
		});

		const mod = await load(path.join(root, "index.ts"));
		assert(typeof mod.url === "string");
		const query = new URL(mod.url).search;
		const cKey = `${cPlain}${query}`;
		const throwKey = `${throwPlain}${query}`;
		const bridge: unknown = Reflect.get(globalThis, "__ompLegacyPiRequireGraphModule");
		assert(typeof bridge === "function");
		const c: unknown = bridge(cKey);
		assert(isRecord(c) && typeof c.missingImport === "function");
		const missing = normalizeImporter(await c.missingImport(), cKey);
		let frame: { fn: string | null; line: number; column: number } | null = null;
		try {
			bridge(throwKey);
		} catch (error) {
			frame = firstFileFrame(String(error instanceof Error ? error.stack : ""), throwKey);
		}
		expect({ missing, frame }, "bridge diagnostics and stack frame").toEqual(twin);
	});

	it("a graph CommonJS file that an import or a require reaches under the key of a load that does not hold it gives, for a failed import() and a thrown body, the diagnostics and the stack frame that native Bun gives, naming the file by the key of the load that holds it where native names its plain path", async () => {
		for (const reach of ["import", "require"] as const) {
			const root = await writeTree({
				"package.json": PACKAGE_JSON,
				"b.cjs": MISSING_IMPORT_CJS,
				"throw.cjs": THROW_BODY_CJS,
				"index.ts": [
					'export const lazy = () => [import("./b.cjs"), import("./throw.cjs")];',
					"export const url = import.meta.url;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
				"other.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
			});
			const bPlain = path.join(root, "b.cjs");
			const throwPlain = path.join(root, "throw.cjs");
			const twinRaw = await nativeTwin(
				root,
				[
					'const { createRequire } = await import("node:module");',
					"const req = createRequire(import.meta.url);",
					reach === "import"
						? `const b = (await import(${JSON.stringify(bPlain)})).default;`
						: `const b = req(${JSON.stringify(bPlain)});`,
					"const missing = await b.missingImport();",
					'let stack = "";',
					reach === "import"
						? `try { await import(${JSON.stringify(throwPlain)}); } catch (error) { stack = String(error?.stack ?? ""); }`
						: `try { req(${JSON.stringify(throwPlain)}); } catch (error) { stack = String(error?.stack ?? ""); }`,
					'console.log("OK " + JSON.stringify({ missing, stack }));',
				].join("\n"),
			);
			assert(isRecord(twinRaw) && typeof twinRaw.stack === "string");
			const twin = {
				missing: normalizeImporter(twinRaw.missing, bPlain),
				frame: firstFileFrame(twinRaw.stack, throwPlain),
			};
			expect(twin, `native ${reach} diagnostics and stack frame`).toMatchObject({
				missing: { referrer: "<importer>" },
				frame: { fn: "run", line: 3 },
			});

			const l1 = await load(path.join(root, "index.ts"));
			const l2 = await load(path.join(root, "other.ts"));
			assert(typeof l1.url === "string" && typeof l2.url === "string");
			const q1 = new URL(l1.url).search;
			const q2 = new URL(l2.url).search;
			const bKey1 = `${bPlain}${q1}`;
			const throwKey1 = `${throwPlain}${q1}`;
			const bKey2 = `${bPlain}${q2}`;
			const throwKey2 = `${throwPlain}${q2}`;
			let missing: unknown;
			let frame: { fn: string | null; line: number; column: number } | null = null;
			if (reach === "import") {
				const ns: unknown = await import(bKey2);
				assert(isRecord(ns) && isRecord(ns.default) && typeof ns.default.missingImport === "function");
				missing = normalizeImporter(await ns.default.missingImport(), bKey1);
				try {
					await import(throwKey2);
				} catch (error) {
					frame = firstFileFrame(String(error instanceof Error ? error.stack : ""), throwKey1);
				}
			} else {
				const b: unknown = hostRequire(bKey2);
				assert(isRecord(b) && typeof b.missingImport === "function");
				missing = normalizeImporter(await b.missingImport(), bKey1);
				try {
					hostRequire(throwKey2);
				} catch (error) {
					frame = firstFileFrame(String(error instanceof Error ? error.stack : ""), throwKey1);
				}
			}
			expect({ missing, frame }, `foreign-key ${reach} diagnostics and stack frame`).toEqual(twin);
		}
	});
});
