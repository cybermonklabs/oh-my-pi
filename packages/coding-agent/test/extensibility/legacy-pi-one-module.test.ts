/**
 * One legacy extension load evaluates each source file of the extension once,
 * however its graph reaches the file: by a relative import, a package-name or
 * package `#imports` import, a dynamic `import()`, an `export … from`, or a
 * `require()`. `loadLegacyPiModule` imports the entry under a per-load
 * `?mtime=<tag>` and rewrites the graph's specifiers. Bun keys a module record
 * by its specifier's path and query, so a file that one reach imports with the
 * load's tag and another reach without it is evaluated twice, and its importers
 * hold two copies of its state.
 *
 * Each fixture's file under test appends its `import.meta.url` (a CommonJS file,
 * its `__filename`) to an append-only array on `globalThis`, keyed by the
 * fixture, and exports an object it allocates; each importer or requirer exports
 * the object as it got it. A counter inside the file would not do: every copy of
 * it starts at zero. A load's evaluations are the entries the array gained while
 * that load ran.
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
	for (const dir of tempRoots) {
		await removeWithRetries(dir);
	}
});

async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-legacy-one-module-"));
	tempRoots.push(dir);
	for (const rel in files) {
		const abs = path.join(dir, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, files[rel], "utf8");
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

function rootPackageJson(name: string): string {
	return JSON.stringify({ name, version: "1.0.0", type: "module" });
}

function packageJson(name: string, exports: Record<string, string>, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ name, version: "1.0.0", type: "module", exports, ...extra });
}

const EVALUATION_LOG = "omp.test.one-module";

/** The statement with which a file under test appends `key` to its fixture's evaluation log. */
function recordEvaluation(fixtureId: string, key = "import.meta.url"): string {
	return `((globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})] ??= {})[${JSON.stringify(fixtureId)}] ??= []).push(${key});`;
}

/** An ESM file under test: it logs each evaluation and exports an object it allocates. */
function esmFileUnderTest(fixtureId: string, version = "v1"): string {
	return [
		recordEvaluation(fixtureId),
		"export const obj = { evaluatedAs: import.meta.url };",
		`export const version = ${JSON.stringify(version)};`,
	].join("\n");
}

function evaluations(fixtureId: string): string[] {
	const log: unknown = Reflect.get(globalThis, Symbol.for(EVALUATION_LOG));
	const entries = isRecord(log) ? log[fixtureId] : undefined;
	return Array.isArray(entries) && entries.every(entry => typeof entry === "string") ? [...entries] : [];
}

/** Run `load`; return its result and the evaluations of `fixtureId` that the log gained meanwhile. */
async function counting<T>(fixtureId: string, load: () => Promise<T>): Promise<{ result: T; added: string[] }> {
	const before = evaluations(fixtureId).length;
	const result = await load();
	return { result, added: evaluations(fixtureId).slice(before) };
}

async function loadRecord(entry: string): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry);
	assert(isRecord(loaded));
	return loaded;
}

/** The `?mtime=` tag of a module URL: the load that evaluated it, or null for an untagged record. */
function loadTag(moduleUrl: string): string | null {
	return new URL(moduleUrl).searchParams.get("mtime");
}

interface Reaches {
	/** The file under test, as the messages name it. */
	readonly file: string;
	/** The reach that imports the file with the load's tag. */
	readonly tagged: string;
	/** The other reach, which must get the same module record. */
	readonly other: string;
}

function expectOneModule(added: readonly string[], fromTagged: unknown, fromOther: unknown, reaches: Reaches): void {
	const log = JSON.stringify(added);
	expect(
		added,
		`expected one evaluation of ${reaches.file} in the load; a second one means ${reaches.other} made a module record apart from ${reaches.tagged}'s. Evaluations in this load: ${log}`,
	).toHaveLength(1);
	expect(
		fromOther,
		`${reaches.other} got another ${reaches.file} object than ${reaches.tagged}. Evaluations in this load: ${log}`,
	).toBe(fromTagged);
}

const ENTRY_DEFAULT_EXPORT = "export default function (pi) { void pi; }";

describe("one legacy extension load evaluates each source file once", () => {
	describe("a file two imports reach", () => {
		it("evaluates once a file that a relative import and a package-name import reach", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("relative-and-package-name"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I1"),
				// pkg-b is reached by package name only.
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"index.ts": [
					'import { obj } from "./node_modules/pkg-a/a.ts";',
					'import { objFromA } from "pkg-b/b";',
					"export const direct = obj;",
					"export const viaB = objFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I1", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaB, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s relative import "./node_modules/pkg-a/a.ts"',
				other: 'pkg-b\'s package-name import "pkg-a/a"',
			});
		});

		it("evaluates once a file that the entry and a dependency both import by package name", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("package-name-twice"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I2"),
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"index.ts": [
					'import { obj } from "pkg-a/a";',
					'import { objFromA } from "pkg-b/b";',
					"export const direct = obj;",
					"export const viaB = objFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I2", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaB, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s package-name import "pkg-a/a"',
				other: 'pkg-b\'s package-name import "pkg-a/a"',
			});
		});

		it("evaluates once a file that a package-name import and a sibling's package #imports alias reach", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("package-name-and-imports-alias"),
				"node_modules/pkg-a/package.json": packageJson(
					"pkg-a",
					{ "./a": "./a.ts", "./b": "./b.ts" },
					{ imports: { "#internal/a": "./a.ts" } },
				),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I3"),
				"node_modules/pkg-a/b.ts": ['import { obj } from "#internal/a";', "export const objFromA = obj;"].join(
					"\n",
				),
				"index.ts": [
					'import { obj } from "pkg-a/a";',
					'import { objFromA } from "pkg-a/b";',
					"export const direct = obj;",
					"export const viaB = objFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I3", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaB, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s package-name import "pkg-a/a"',
				other: 'pkg-a/b.ts\'s package #imports alias "#internal/a"',
			});
		});

		it("evaluates once a file that a dependency reached only through another package imports relatively", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("relative-from-transitive-dependency"),
				"node_modules/pkg-d/package.json": packageJson("pkg-d", { "./a": "./a.ts", "./d": "./d.ts" }),
				"node_modules/pkg-d/a.ts": esmFileUnderTest("I4"),
				// pkg-d/d is reached only through pkg-c, by package name.
				"node_modules/pkg-d/d.ts": ['import { obj } from "./a.ts";', "export const objFromA = obj;"].join("\n"),
				"node_modules/pkg-c/package.json": packageJson("pkg-c", { "./c": "./c.ts" }),
				"node_modules/pkg-c/c.ts": [
					'import { objFromA } from "pkg-d/d";',
					"export const objFromD = objFromA;",
				].join("\n"),
				"index.ts": [
					'import { obj } from "pkg-d/a";',
					'import { objFromD } from "pkg-c/c";',
					"export const direct = obj;",
					"export const viaD = objFromD;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I4", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaD, {
				file: "pkg-d/a.ts",
				tagged: 'the entry\'s package-name import "pkg-d/a"',
				other: 'pkg-d/d.ts\'s relative import "./a.ts" (pkg-d/d reached through pkg-c)',
			});
		});

		it("evaluates once a file that the entry imports and a two-package chain imports at its end", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("two-package-chain"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I5"),
				"node_modules/pkg-p1/package.json": packageJson("pkg-p1", { "./p1": "./p1.ts" }),
				"node_modules/pkg-p1/p1.ts": [
					'import { objFromA } from "pkg-p2/p2";',
					"export const objFromP2 = objFromA;",
				].join("\n"),
				"node_modules/pkg-p2/package.json": packageJson("pkg-p2", { "./p2": "./p2.ts" }),
				"node_modules/pkg-p2/p2.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"index.ts": [
					'import { obj } from "pkg-a/a";',
					'import { objFromP2 } from "pkg-p1/p1";',
					"export const direct = obj;",
					"export const viaChain = objFromP2;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I5", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaChain, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s package-name import "pkg-a/a"',
				other: 'pkg-p2\'s package-name import "pkg-a/a" (entry → pkg-p1 → pkg-p2)',
			});
		});

		it("evaluates once a file that a lazy import() run after the load and a dependency's import reach", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("lazy-dynamic-import"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I6"),
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"index.ts": [
					'import { objFromA } from "pkg-b/b";',
					"export const viaB = objFromA;",
					'export const loadDirect = async () => (await import("pkg-a/a")).obj;',
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			// The load's evaluations include the ones the lazy import() adds after the load returns.
			const { result, added } = await counting("I6", async () => {
				const mod = await loadRecord(path.join(dir, "index.ts"));
				const loadDirect = mod.loadDirect;
				assert(typeof loadDirect === "function");
				return { viaB: mod.viaB, direct: await loadDirect() };
			});

			expectOneModule(added, result.direct, result.viaB, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s lazy import("pkg-a/a")',
				other: 'pkg-b\'s package-name import "pkg-a/a"',
			});
		});

		it("evaluates once a file that the entry imports and a dependency re-exports with export…from", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("re-export"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I7"),
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": 'export { obj as objFromA } from "pkg-a/a";',
				"index.ts": [
					'import { obj } from "pkg-a/a";',
					'import { objFromA } from "pkg-b/b";',
					"export const direct = obj;",
					"export const viaB = objFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I7", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaB, {
				file: "pkg-a/a.ts",
				tagged: 'the entry\'s package-name import "pkg-a/a"',
				other: 'pkg-b\'s re-export (export … from "pkg-a/a")',
			});
		});

		it("evaluates a shared file once per load, under that load's tag, when two entries load together", async () => {
			const entrySource = [
				'import { obj } from "pkg-a/a";',
				'import { objFromA } from "pkg-s/s";',
				"export const entryUrl = import.meta.url;",
				"export const direct = obj;",
				"export const viaS = objFromA;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n");
			const dir = await writePackage({
				"package.json": rootPackageJson("two-entries-together"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("I8"),
				"node_modules/pkg-s/package.json": packageJson("pkg-s", { "./s": "./s.ts" }),
				"node_modules/pkg-s/s.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"first.ts": entrySource,
				"second.ts": entrySource,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I8", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			const log = JSON.stringify(added);
			const tags = loads.map(mod => loadTag(String(mod.entryUrl)));
			for (const [index, mod] of loads.entries()) {
				const name = entryNames[index];
				expect(
					tags[index],
					`${name}'s import.meta.url carries its load's ?mtime= tag: ${String(mod.entryUrl)}`,
				).not.toBeNull();
				expect(
					added.filter(url => loadTag(url) === tags[index]),
					`expected one evaluation of pkg-a/a.ts under the tag of ${name}'s load. Evaluations in the two loads: ${log}`,
				).toHaveLength(1);
			}
			expect(
				added.filter(url => !tags.includes(loadTag(url))),
				`pkg-s's package-name import "pkg-a/a" made a module record of pkg-a/a.ts under no load's tag. Evaluations in the two loads: ${log}`,
			).toEqual([]);
			for (const [index, mod] of loads.entries()) {
				const name = entryNames[index];
				expect(
					mod.viaS,
					`in ${name}'s load, pkg-s's package-name import "pkg-a/a" got another pkg-a/a.ts object than ${name}'s package-name import "pkg-a/a". Evaluations in the two loads: ${log}`,
				).toBe(mod.direct);
			}
		});

		it("loads the JSON, createRequire and node: imports of a dependency file that relatively imports a file the entry imports", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("third-party-file-imports"),
				"node_modules/pkg-d/package.json": packageJson("pkg-d", { "./a": "./a.ts", "./d": "./d.ts" }),
				"node_modules/pkg-d/a.ts": "export const obj = {};",
				"node_modules/pkg-d/data.json": JSON.stringify({ value: "json-ok" }),
				"node_modules/pkg-d/helper.cjs": 'module.exports = { value: "commonjs-ok" };',
				// The file under test: reached only through pkg-c, by package name.
				"node_modules/pkg-d/d.ts": [
					'import { createRequire } from "node:module";',
					'import * as path from "node:path";',
					'import data from "./data.json" with { type: "json" };',
					'import { obj } from "./a.ts";',
					recordEvaluation("I9"),
					"const requireHere = createRequire(import.meta.url);",
					"export const objFromA = obj;",
					"export const jsonValue = data.value;",
					'export const commonJsValue = requireHere("./helper.cjs").value;',
					'export const builtinValue = path.posix.join("node", "path");',
				].join("\n"),
				"node_modules/pkg-c/package.json": packageJson("pkg-c", { "./c": "./c.ts" }),
				"node_modules/pkg-c/c.ts": 'export { objFromA, jsonValue, commonJsValue, builtinValue } from "pkg-d/d";',
				"index.ts": [
					'import { obj } from "pkg-d/a";',
					'export { jsonValue, commonJsValue, builtinValue } from "pkg-c/c";',
					"export const direct = obj;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I9", () => loadRecord(path.join(dir, "index.ts")));

			expect(
				added,
				`expected one evaluation of pkg-d/d.ts, which only pkg-c imports. Evaluations in this load: ${JSON.stringify(added)}`,
			).toHaveLength(1);
			expect(mod.jsonValue, "pkg-d/d.ts reads its relative JSON import").toBe("json-ok");
			expect(mod.commonJsValue, "pkg-d/d.ts reads a CommonJS file through createRequire(import.meta.url)").toBe(
				"commonjs-ok",
			);
			expect(mod.builtinValue, "pkg-d/d.ts reads node:path").toBe("node/path");
		});

		it('evaluates once a directory index that one file imports as ".." and another as "../index.ts"', async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("parent-directory-index"),
				"index.ts": esmFileUnderTest("I15"),
				"sub/other.ts": ['import { obj } from "../index.ts";', "export const objFromIndex = obj;"].join("\n"),
				"sub/entry.ts": [
					'import { obj } from "..";',
					'import { objFromIndex } from "./other.ts";',
					"export const direct = obj;",
					"export const viaOther = objFromIndex;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I15", () => loadRecord(path.join(dir, "sub", "entry.ts")));

			expectOneModule(added, mod.direct, mod.viaOther, {
				file: "index.ts",
				tagged: 'sub/other.ts\'s relative import "../index.ts"',
				other: 'the entry\'s relative import ".."',
			});
		});
	});

	describe("a file a require() and an import reach", () => {
		it("evaluates once an ESM file that the entry imports and a CommonJS file require()s", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-commonjs-require"),
				"b.ts": esmFileUnderTest("I10"),
				"helper.cjs": ['const b = require("./b.ts");', "module.exports = { objFromB: b.obj };"].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import helper from "./helper.cjs";',
					"export const direct = obj;",
					"export const viaRequire = helper.objFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I10", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'helper.cjs\'s require("./b.ts")',
			});
		});

		it("evaluates once a file that the entry imports by package name and an ESM dependency requires through createRequire", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-create-require"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./b": "./b.ts" }),
				"node_modules/pkg-a/b.ts": esmFileUnderTest("I11"),
				"node_modules/pkg-c/package.json": packageJson("pkg-c", { "./c": "./c.ts" }),
				"node_modules/pkg-c/c.ts": [
					'import { createRequire } from "node:module";',
					'export const objFromB = createRequire(import.meta.url)("pkg-a/b").obj;',
				].join("\n"),
				"index.ts": [
					'import { obj } from "pkg-a/b";',
					'import { objFromB } from "pkg-c/c";',
					"export const direct = obj;",
					"export const viaRequire = objFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I11", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "pkg-a/b.ts",
				tagged: 'the entry\'s package-name import "pkg-a/b"',
				other: 'pkg-c/c.ts\'s createRequire(import.meta.url)("pkg-a/b")',
			});
		});

		it("evaluates once a CommonJS file that the entry imports and another CommonJS file require()s", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("commonjs-import-and-require"),
				// A CommonJS file has no import.meta: it logs its __filename.
				"c.cjs": [recordEvaluation("I12", "__filename"), "module.exports = { obj: {} };"].join("\n"),
				"helper.cjs": ['const c = require("./c.cjs");', "module.exports = { objFromC: c.obj };"].join("\n"),
				"index.ts": [
					'import c from "./c.cjs";',
					'import helper from "./helper.cjs";',
					"export const direct = c.obj;",
					"export const viaRequire = helper.objFromC;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I12", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "c.cjs",
				tagged: 'the entry\'s relative import "./c.cjs"',
				other: 'helper.cjs\'s require("./c.cjs")',
			});
		});

		it("evaluates once an ESM file that the entry imports and another ESM file require()s through a package #imports alias", async () => {
			const dir = await writePackage({
				"package.json": JSON.stringify({
					name: "import-and-imports-alias-require",
					version: "1.0.0",
					type: "module",
					imports: { "#b": "./b.ts" },
				}),
				"b.ts": esmFileUnderTest("I13"),
				"c.ts": ['const b = require("#b");', "export const objFromB = b.obj;"].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { objFromB } from "./c.ts";',
					"export const direct = obj;",
					"export const viaRequire = objFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I13", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'c.ts\'s require("#b")',
			});
		});

		it("evaluates once a CommonJS package that the entry imports and a CommonJS package the entry requires require()s", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-native-commonjs-require"),
				// The entry imports pkg-c by package name, so the graph owns it.
				"node_modules/pkg-c/package.json": JSON.stringify({ name: "pkg-c", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-c/index.cjs": [
					recordEvaluation("I14", "__filename"),
					"module.exports = { obj: {} };",
				].join("\n"),
				// An ESM file's require() of a CommonJS package that the entry does not
				// import, whose require("pkg-c") reaches pkg-c. Bun alone would load
				// pkg-l natively, and that require("pkg-c") would carry no load's tag.
				"node_modules/pkg-l/package.json": JSON.stringify({ name: "pkg-l", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-l/index.cjs": [
					'const c = require("pkg-c");',
					"module.exports = { objFromC: c.obj };",
				].join("\n"),
				"index.ts": [
					'import { createRequire } from "node:module";',
					'import c from "pkg-c";',
					'const l = createRequire(import.meta.url)("pkg-l");',
					"export const direct = c.obj;",
					"export const viaRequire = l.objFromC;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I14", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-l\'s require("pkg-c") (pkg-l required through createRequire)',
			});
		});

		it("evaluates once an ESM file that the entry imports and another ESM file requires through createRequire and a package #imports alias", async () => {
			const dir = await writePackage({
				"package.json": JSON.stringify({
					name: "import-and-create-require-imports-alias",
					version: "1.0.0",
					type: "module",
					imports: { "#b": "./b.ts" },
				}),
				"b.ts": esmFileUnderTest("I16"),
				"c.ts": [
					'import { createRequire } from "node:module";',
					'export const objFromB = createRequire(import.meta.url)("#b").obj;',
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { objFromB } from "./c.ts";',
					"export const direct = obj;",
					"export const viaRequire = objFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I16", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'c.ts\'s createRequire(import.meta.url)("#b")',
			});
		});

		it("evaluates a CommonJS package once per load when two loads import it and a CommonJS package they require requires it", async () => {
			const entrySource = [
				'import { createRequire } from "node:module";',
				'import c from "pkg-c";',
				'const l = createRequire(import.meta.url)("pkg-l");',
				"export const direct = c.obj;",
				"export const viaRequire = l.objFromC;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n");
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-commonjs-package-require"),
				"node_modules/pkg-c/package.json": JSON.stringify({ name: "pkg-c", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-c/index.cjs": [
					recordEvaluation("I17", "__filename"),
					"module.exports = { obj: {} };",
				].join("\n"),
				"node_modules/pkg-l/package.json": JSON.stringify({ name: "pkg-l", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-l/index.cjs": [
					'const c = require("pkg-c");',
					"module.exports = { objFromC: c.obj };",
				].join("\n"),
				"first.ts": entrySource,
				"second.ts": entrySource,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I17", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of pkg-c/index.cjs in each of the two loads: ${log}`).toHaveLength(2);
			for (const [index, mod] of loads.entries()) {
				expect(
					mod.viaRequire,
					`in ${entryNames[index]}'s load, pkg-l's require("pkg-c") got another pkg-c/index.cjs object than the entry's package-name import "pkg-c". Evaluations in the two loads: ${log}`,
				).toBe(mod.direct);
			}
			expect(
				loads[1]?.direct,
				`the two loads shared one pkg-c/index.cjs object instead of one each. Evaluations in the two loads: ${log}`,
			).not.toBe(loads[0]?.direct);
		});

		it("evaluates a CommonJS file once per load when two loads import it and require it through the entry's own createRequire", async () => {
			const entrySource = [
				'import { createRequire } from "node:module";',
				'import c from "./c.cjs";',
				"const require = createRequire(import.meta.url);",
				"export const direct = c.obj;",
				'export const viaRequire = require("./c.cjs").obj;',
				ENTRY_DEFAULT_EXPORT,
			].join("\n");
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-own-create-require"),
				"c.cjs": [recordEvaluation("I18", "__filename"), "module.exports = { obj: {} };"].join("\n"),
				"first.ts": entrySource,
				"second.ts": entrySource,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I18", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of c.cjs in each of the two loads: ${log}`).toHaveLength(2);
			for (const [index, mod] of loads.entries()) {
				expect(
					mod.viaRequire,
					`in ${entryNames[index]}'s load, the entry's require("./c.cjs") through its createRequire(import.meta.url) got another c.cjs object than its relative import "./c.cjs". Evaluations in the two loads: ${log}`,
				).toBe(mod.direct);
			}
			expect(
				loads[1]?.direct,
				`the two loads shared one c.cjs object instead of one each. Evaluations in the two loads: ${log}`,
			).not.toBe(loads[0]?.direct);
		});
	});

	describe("a reload in the same process", () => {
		it("re-evaluates an edited file that a relative import and a package-name import reach", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-relative-and-package-name"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("L1"),
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": ['import { obj } from "pkg-a/a";', "export const objFromA = obj;"].join("\n"),
				"index.ts": [
					'import { obj, version } from "./node_modules/pkg-a/a.ts";',
					'import { objFromA } from "pkg-b/b";',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const viaB = objFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			const first = await loadRecord(entry);
			expect(first.directVersion).toBe("v1");

			await editFile(path.join(dir, "node_modules", "pkg-a", "a.ts"), esmFileUnderTest("L1", "v2"));
			const { result: second, added } = await counting("L1", () => loadRecord(entry));

			const log = JSON.stringify(added);
			expect(
				second.directVersion,
				`the second load's relative import reads the edited pkg-a/a.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(added, `expected one evaluation of the edited pkg-a/a.ts in the second load: ${log}`).toHaveLength(1);
		});

		it("gives the entry and a dependency that both import an edited file by package name the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-package-name-twice"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest("L2"),
				"node_modules/pkg-b/package.json": packageJson("pkg-b", { "./b": "./b.ts" }),
				"node_modules/pkg-b/b.ts": [
					'import { obj, version } from "pkg-a/a";',
					"export const objFromA = obj;",
					"export const versionFromA = version;",
				].join("\n"),
				"index.ts": [
					'import { obj, version } from "pkg-a/a";',
					'import { objFromA, versionFromA } from "pkg-b/b";',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const viaB = objFromA;",
					"export const viaBVersion = versionFromA;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-a", "a.ts"), esmFileUnderTest("L2", "v2"));
			const { result: second, added } = await counting("L2", () => loadRecord(entry));

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of the edited pkg-a/a.ts in the second load: ${log}`).toHaveLength(1);
			expect(
				second.directVersion,
				`the entry's package-name import "pkg-a/a" reads the edited pkg-a/a.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaBVersion,
				`pkg-b's package-name import "pkg-a/a" kept the first load's pkg-a/a.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaB,
				`in the second load, pkg-b's package-name import "pkg-a/a" got another pkg-a/a.ts object than the entry's package-name import "pkg-a/a". Evaluations in the second load: ${log}`,
			).toBe(second.direct);
		});

		it("gives the import and the require() of an edited ESM file the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-commonjs-require"),
				"b.ts": esmFileUnderTest("L3"),
				"helper.cjs": [
					'const b = require("./b.ts");',
					"module.exports = { objFromB: b.obj, versionFromB: b.version };",
				].join("\n"),
				"index.ts": [
					'import { obj, version } from "./b.ts";',
					'import helper from "./helper.cjs";',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const viaRequire = helper.objFromB;",
					"export const viaRequireVersion = helper.versionFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "b.ts"), esmFileUnderTest("L3", "v2"));
			const { result: second, added } = await counting("L3", () => loadRecord(entry));

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of the edited b.ts in the second load: ${log}`).toHaveLength(1);
			expect(
				second.directVersion,
				`the entry's relative import "./b.ts" reads the edited b.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequireVersion,
				`helper.cjs's require("./b.ts") kept the first load's b.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequire,
				`in the second load, helper.cjs's require("./b.ts") got another b.ts object than the entry's relative import "./b.ts". Evaluations in the second load: ${log}`,
			).toBe(second.direct);
		});

		it("gives the import and the createRequire #imports require() of an edited ESM file the same edited module", async () => {
			const dir = await writePackage({
				"package.json": JSON.stringify({
					name: "reload-import-and-create-require-imports-alias",
					version: "1.0.0",
					type: "module",
					imports: { "#b": "./b.ts" },
				}),
				"b.ts": esmFileUnderTest("L4"),
				"c.ts": [
					'import { createRequire } from "node:module";',
					'const b = createRequire(import.meta.url)("#b");',
					"export const objFromB = b.obj;",
					"export const versionFromB = b.version;",
				].join("\n"),
				"index.ts": [
					'import { obj, version } from "./b.ts";',
					'import { objFromB, versionFromB } from "./c.ts";',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const viaRequire = objFromB;",
					"export const viaRequireVersion = versionFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "b.ts"), esmFileUnderTest("L4", "v2"));
			const { result: second, added } = await counting("L4", () => loadRecord(entry));

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of the edited b.ts in the second load: ${log}`).toHaveLength(1);
			expect(
				second.directVersion,
				`the entry's relative import "./b.ts" reads the edited b.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequireVersion,
				`c.ts's createRequire(import.meta.url)("#b") kept the first load's b.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequire,
				`in the second load, c.ts's createRequire(import.meta.url)("#b") got another b.ts object than the entry's relative import "./b.ts". Evaluations in the second load: ${log}`,
			).toBe(second.direct);
		});

		it("gives the import and a required CommonJS package's require() of an edited CommonJS package the same edited module", async () => {
			const packageC = (version: string): string =>
				[
					recordEvaluation("L5", "__filename"),
					`module.exports = { obj: {}, version: ${JSON.stringify(version)} };`,
				].join("\n");
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-commonjs-package-require"),
				"node_modules/pkg-c/package.json": JSON.stringify({ name: "pkg-c", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-c/index.cjs": packageC("v1"),
				"node_modules/pkg-l/package.json": JSON.stringify({ name: "pkg-l", version: "1.0.0", main: "index.cjs" }),
				"node_modules/pkg-l/index.cjs": [
					'const c = require("pkg-c");',
					"module.exports = { objFromC: c.obj, versionFromC: c.version };",
				].join("\n"),
				"index.ts": [
					'import { createRequire } from "node:module";',
					'import c from "pkg-c";',
					'const l = createRequire(import.meta.url)("pkg-l");',
					"export const direct = c.obj;",
					"export const directVersion = c.version;",
					"export const viaRequire = l.objFromC;",
					"export const viaRequireVersion = l.versionFromC;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-c", "index.cjs"), packageC("v2"));
			const { result: second, added } = await counting("L5", () => loadRecord(entry));

			const log = JSON.stringify(added);
			expect(added, `expected one evaluation of the edited pkg-c/index.cjs in the second load: ${log}`).toHaveLength(
				1,
			);
			expect(
				second.directVersion,
				`the entry's package-name import "pkg-c" reads the edited pkg-c/index.cjs. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequireVersion,
				`pkg-l's require("pkg-c") kept the first load's pkg-c/index.cjs. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(
				second.viaRequire,
				`in the second load, pkg-l's require("pkg-c") got another pkg-c/index.cjs object than the entry's package-name import "pkg-c". Evaluations in the second load: ${log}`,
			).toBe(second.direct);
		});
	});
});
