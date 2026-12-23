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
