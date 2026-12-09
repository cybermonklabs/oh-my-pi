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
 * the object as it got it. The shared.js of {@link splitKindFiles} logs which
 * evaluator ran it instead and exports nothing, and pkg-v/index.js of
 * {@link editedPackageFileV1} and its edit log their version. A counter inside
 * the file would not do: every copy of it starts at zero. A load's evaluations
 * are the entries the array gained while that load ran.
 */
import type { BunFile } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, ptree, removeWithRetries } from "@oh-my-pi/pi-utils";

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

/** The package.json of a CommonJS package whose main is index.cjs. */
function commonJsPackageJson(name: string): string {
	return JSON.stringify({ name, version: "1.0.0", main: "index.cjs" });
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
	return Array.isArray(entries) && entries.every(item => typeof item === "string") ? [...entries] : [];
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

/** Decode a code record's load rank separately from the family of its key. Plain records have neither. */
function codeKey(moduleUrl: string): { rank: string | null; family: "mtime" | "omp-context" | "other" | null } {
	const query = new URL(moduleUrl).searchParams;
	const taggedRank = query.get("mtime");
	if (taggedRank !== null) return { rank: taggedRank, family: "mtime" };
	const contextRank = query.get("omp-context");
	if (contextRank !== null) return { rank: contextRank, family: "omp-context" };
	return { rank: null, family: query.size ? "other" : null };
}

/**
 * The URL of a logged evaluation, for {@link codeKey}: an ES module logs its
 * `import.meta.url`; a CommonJS file logs its `__filename`, a path that carries
 * no record key, given here as its file URL.
 */
function evaluatedUrl(logged: string): string {
	return path.isAbsolute(logged) ? url.pathToFileURL(logged).href : logged;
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

/** A CommonJS file under test: it logs each evaluation by its `__filename` and exports an object it allocates. */
function commonJsFileUnderTest(fixtureId: string, version = "v1"): string {
	return [
		recordEvaluation(fixtureId, "__filename"),
		`module.exports = { obj: {}, version: ${JSON.stringify(version)} };`,
	].join("\n");
}

/** CommonJS package pkg-c, whose index.cjs is the file under test. */
function commonJsPackageC(fixtureId: string): Record<string, string> {
	return {
		"node_modules/pkg-c/package.json": commonJsPackageJson("pkg-c"),
		"node_modules/pkg-c/index.cjs": commonJsFileUnderTest(fixtureId),
	};
}

/**
 * ESM package pkg-h, which only ESM package pkg-p imports, by package name,
 * requires pkg-c through its own stored createRequire(import.meta.url); pkg-p
 * re-exports what it got. The entry imports pkg-c and pkg-p by package name.
 */
function dependencyStoredCreateRequireFiles(fixtureId: string): Record<string, string> {
	return {
		...commonJsPackageC(fixtureId),
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { viaC, versionFromC } from "pkg-h";',
		"node_modules/pkg-h/package.json": packageJson("pkg-h", { ".": "./index.ts" }),
		"node_modules/pkg-h/index.ts": [
			'import { createRequire } from "node:module";',
			"const require = createRequire(import.meta.url);",
			'export const viaC = require("pkg-c").obj;',
			'export const versionFromC = require("pkg-c").version;',
		].join("\n"),
	};
}

const DEPENDENCY_STORED_CREATE_REQUIRE_ENTRY = [
	'import c from "pkg-c";',
	'import { viaC, versionFromC } from "pkg-p";',
	"export const direct = c.obj;",
	"export const directVersion = c.version;",
	"export const viaRequire = viaC;",
	"export const viaRequireVersion = versionFromC;",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/** CommonJS package pkg-l, which requires pkg-c and exports what it got. */
const PACKAGE_L_REQUIRING_C: Record<string, string> = {
	"node_modules/pkg-l/package.json": commonJsPackageJson("pkg-l"),
	"node_modules/pkg-l/index.cjs": [
		'const c = require("pkg-c");',
		"module.exports = { objFromC: c.obj, versionFromC: c.version };",
	].join("\n"),
};

/** An entry that imports pkg-c and requires pkg-l through its own stored createRequire(import.meta.url). */
const ENTRY_STORED_CREATE_REQUIRE_OF_L = [
	'import { createRequire } from "node:module";',
	'import c from "pkg-c";',
	"const require = createRequire(import.meta.url);",
	'const l = require("pkg-l");',
	"export const direct = c.obj;",
	"export const directVersion = c.version;",
	"export const viaRequire = l.objFromC;",
	"export const viaRequireVersion = l.versionFromC;",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/** pkg-l requires pkg-m, and pkg-m requires pkg-c: sibling packages, as a hoisted install lays them out. */
const HOISTED_INTERMEDIARY_PACKAGES: Record<string, string> = {
	"node_modules/pkg-l/package.json": commonJsPackageJson("pkg-l"),
	"node_modules/pkg-l/index.cjs": [
		'const m = require("pkg-m");',
		"module.exports = { objFromC: m.objFromC, versionFromC: m.versionFromC };",
	].join("\n"),
	"node_modules/pkg-m/package.json": commonJsPackageJson("pkg-m"),
	"node_modules/pkg-m/index.cjs": [
		'const c = require("pkg-c");',
		"module.exports = { objFromC: c.obj, versionFromC: c.version };",
	].join("\n"),
};

/** An entry that imports pkg-c and requires pkg-l through createRequire(import.meta.url)("pkg-l"). */
const ENTRY_CREATE_REQUIRE_OF_L = [
	'import { createRequire } from "node:module";',
	'import c from "pkg-c";',
	'const l = createRequire(import.meta.url)("pkg-l");',
	"export const direct = c.obj;",
	"export const directVersion = c.version;",
	"export const viaRequire = l.objFromC;",
	"export const viaRequireVersion = l.versionFromC;",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/** lib/helper.ts exports its own createRequire(import.meta.url) as `require`; lib/b.ts is the ESM file under test. */
function exportedRequireFiles(fixtureId: string): Record<string, string> {
	return {
		"lib/b.ts": esmFileUnderTest(fixtureId),
		"lib/helper.ts": [
			'import { createRequire } from "node:module";',
			"export const require = createRequire(import.meta.url);",
		].join("\n"),
	};
}

/** An entry that imports lib/b.ts, and requires it through lib/helper.ts's exported `require`, from lib/. */
const ENTRY_EXPORTED_REQUIRE_OF_B = [
	'import { obj, version } from "./lib/b.ts";',
	'import { require as helperRequire } from "./lib/helper.ts";',
	'const b = helperRequire("./b.ts");',
	"export const direct = obj;",
	"export const directVersion = version;",
	"export const viaRequire = b.obj;",
	"export const viaRequireVersion = b.version;",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/**
 * Two loads run together, each entry exporting `direct` and `viaRequire`: one
 * evaluation of the file in each load, one object through both reaches within
 * a load, and another object in each load.
 */
function expectOneModulePerLoad(
	added: readonly string[],
	loads: readonly Record<string, unknown>[],
	entryNames: readonly string[],
	reaches: Reaches,
): void {
	const log = JSON.stringify(added);
	expect(added, `expected one evaluation of ${reaches.file} in each of the two loads: ${log}`).toHaveLength(2);
	for (const [index, mod] of loads.entries()) {
		expect(
			mod.viaRequire,
			`in ${entryNames[index]}'s load, ${reaches.other} got another ${reaches.file} object than ${reaches.tagged}. Evaluations in the two loads: ${log}`,
		).toBe(mod.direct);
	}
	expect(
		loads[1]?.direct,
		`the two loads shared one ${reaches.file} object instead of one each. Evaluations in the two loads: ${log}`,
	).not.toBe(loads[0]?.direct);
}

/**
 * The load after an edit of the file to "v2", its entry exporting `direct`,
 * `directVersion`, `viaRequire` and `viaRequireVersion`: one evaluation of the
 * edited file, the edited export through both reaches, and one object.
 */
function expectOneEditedModule(added: readonly string[], second: Record<string, unknown>, reaches: Reaches): void {
	const log = JSON.stringify(added);
	expect(added, `expected one evaluation of the edited ${reaches.file} in the second load: ${log}`).toHaveLength(1);
	expect(
		second.directVersion,
		`${reaches.tagged} reads the edited ${reaches.file}. Evaluations in the second load: ${log}`,
	).toBe("v2");
	expect(
		second.viaRequireVersion,
		`${reaches.other} kept the first load's ${reaches.file}. Evaluations in the second load: ${log}`,
	).toBe("v2");
	expect(
		second.viaRequire,
		`in the second load, ${reaches.other} got another ${reaches.file} object than ${reaches.tagged}. Evaluations in the second load: ${log}`,
	).toBe(second.direct);
}

/** A kind of `require` function that a load owns in a graph file, as a fixture's kind file gets it. */
interface OwnedRequireKind {
	/** The kind, as the messages name it. */
	readonly label: string;
	/** The kind file, relative to the fixture root: it exports `reached`, b.ts as each call form of {@link OWNED_REQUIRE_FORMS} returns it. */
	readonly file: string;
	/** The specifier by which the entry imports the kind file. */
	readonly specifier: string;
	/** The kind file and the files it needs, by path from the fixture root. */
	readonly files: Record<string, string>;
}

/** A kind whose kind file sits beside the entry. */
function rootKind(label: string, file: string, source: readonly string[]): OwnedRequireKind {
	return { label, file, specifier: `./${file}`, files: { [file]: source.join("\n") } };
}

/**
 * A kind whose kind file, `node_modules/<kindPackage>/index.ts`, no tag rule
 * reaches: the entry imports pkg-d, which re-exports `reached` from it, and a
 * package-name import of a package file carries no tag.
 */
function untaggedPackageKind(label: string, kindPackage: string, source: readonly string[]): OwnedRequireKind {
	return {
		label,
		file: `node_modules/${kindPackage}/index.ts`,
		specifier: "pkg-d",
		files: {
			"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
			"node_modules/pkg-d/index.ts": `export { reached } from "${kindPackage}";`,
			[`node_modules/${kindPackage}/package.json`]: packageJson(kindPackage, { ".": "./index.ts" }),
			[`node_modules/${kindPackage}/index.ts`]: source.join("\n"),
		},
	};
}

/** The call forms of a kind file's reaches of b.ts, by the key `reached` holds each under. */
const OWNED_REQUIRE_FORMS: Record<string, string> = {
	comma: "(0, fn)(<b.ts>)",
	computed: "fn(name), name computed",
	property: "holder.fn(name), the function kept in an object property",
	returned: "give()(name), the function another function returns",
};

/**
 * The statements that reach b.ts through `fn` in each call form of
 * {@link OWNED_REQUIRE_FORMS}, into `reached`. `target` is b.ts's specifier
 * from the function's base; no form names it as a literal the analysis reads.
 */
function ownedReaches(fn: string, target: string): string[] {
	return [
		`const name = [${JSON.stringify(target.slice(0, -".ts".length))}, "ts"].join(".");`,
		`const holder = { fn: ${fn} };`,
		`const give = () => ${fn};`,
		`const reached = { comma: (0, ${fn})(${JSON.stringify(target)}), computed: ${fn}(name), property: holder.fn(name), returned: give()(name) };`,
	];
}

/** Each kind of `require` function a load owns, by name. */
const OWNED_REQUIRE_KINDS = {
	esmRequire: rootKind("Bun's require in an ESM file", "k.ts", [
		...ownedReaches("require", "./b.ts"),
		"export { reached };",
	]),
	importMetaRequire: rootKind("import.meta.require", "k.ts", [
		...ownedReaches("import.meta.require", "./b.ts"),
		"export { reached };",
	]),
	commonJsRequire: rootKind("the CommonJS wrapper's require", "k.cjs", [
		...ownedReaches("require", "./b.ts"),
		"module.exports = { reached };",
	]),
	otherBaseCreateRequire: rootKind("a stored createRequire of another directory", "k.ts", [
		'import { createRequire } from "node:module";',
		'import * as path from "node:path";',
		'const fromOther = createRequire(path.join(import.meta.dirname, "other", "anchor.js"));',
		...ownedReaches("fromOther", "../b.ts"),
		"export { reached };",
	]),
	ownBaseCreateRequire: rootKind("a stored createRequire(import.meta.url) under another name", "k.ts", [
		'import { createRequire } from "node:module";',
		"const load = createRequire(import.meta.url);",
		...ownedReaches("load", "./b.ts"),
		"export { reached };",
	]),
	commonJsModuleCreateRequire: rootKind("the createRequire of a node:module that a CommonJS file requires", "k.cjs", [
		'const moduleName = ["mod", "ule"].join("");',
		"const load = require(moduleName).createRequire(__filename);",
		...ownedReaches("load", "./b.ts"),
		"module.exports = { reached };",
	]),
	reexportedCreateRequire: {
		label: "a createRequire that an untagged package re-exports from node:module",
		file: "node_modules/pkg-d/index.ts",
		specifier: "pkg-d",
		files: {
			"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
			"node_modules/pkg-d/index.ts": [
				'import { createRequire } from "pkg-r";',
				"const load = createRequire(import.meta.url);",
				...ownedReaches("load", "../../b.ts"),
				"export { reached };",
			].join("\n"),
			"node_modules/pkg-r/package.json": packageJson("pkg-r", { ".": "./index.ts" }),
			"node_modules/pkg-r/index.ts": 'export { createRequire } from "node:module";',
		},
	},
	dynamicImportCreateRequire: untaggedPackageKind(
		'a createRequire from an untagged package\'s stored import("node:module")',
		"pkg-e",
		[
			'const pending = import("node:module");',
			"const { createRequire } = await pending;",
			"const load = createRequire(import.meta.url);",
			...ownedReaches("load", "../../b.ts"),
			"export { reached };",
		],
	),
	arrowArgumentsRequire: {
		label: "the CommonJS wrapper's require that an untagged package takes from arguments in an arrow function",
		file: "node_modules/pkg-x/index.cjs",
		specifier: "pkg-x",
		files: {
			"node_modules/pkg-x/package.json": commonJsPackageJson("pkg-x"),
			"node_modules/pkg-x/index.cjs": 'module.exports = require("pkg-y");',
			"node_modules/pkg-y/package.json": commonJsPackageJson("pkg-y"),
			"node_modules/pkg-y/index.cjs": [
				"const grab = () => arguments[1];",
				"const load = grab();",
				...ownedReaches("load", "../../b.ts"),
				"module.exports = { reached };",
			].join("\n"),
		},
	},
	moduleSelfReferenceCreateRequire: untaggedPackageKind(
		'the createRequire of require("node:module")[<computed "Module">] in an untagged package',
		"pkg-m",
		[
			'const moduleKey = ["Mod", "ule"].join("");',
			'const load = require("node:module")[moduleKey].createRequire(import.meta.url);',
			...ownedReaches("load", "../../b.ts"),
			"export { reached };",
		],
	),
} satisfies Record<string, OwnedRequireKind>;

/** A fixture whose entries import b.ts, the ESM file under test, and the kind file that reaches it at run time. */
function ownedRequireFiles(
	kind: OwnedRequireKind,
	fixtureId: string,
	entries: readonly string[],
): Record<string, string> {
	const entrySource = [
		'import { obj, version } from "./b.ts";',
		kind.file.endsWith(".cjs")
			? `import kindFile from "${kind.specifier}";`
			: `import * as kindFile from "${kind.specifier}";`,
		"export const direct = obj;",
		"export const directVersion = version;",
		"export const reached = kindFile.reached;",
		ENTRY_DEFAULT_EXPORT,
	].join("\n");
	const files: Record<string, string> = {
		"package.json": rootPackageJson(`owned-require-${fixtureId}`),
		"b.ts": esmFileUnderTest(fixtureId),
		...kind.files,
	};
	for (const entry of entries) files[entry] = entrySource;
	return files;
}

/** The reaches of a file under test that an entry's `reached` holds, by key, each described as the messages name it. */
type ReachDescriptions = Record<string, string>;

/** Each call form of a kind file's reaches of b.ts, described. */
function ownedReachDescriptions(kind: OwnedRequireKind): ReachDescriptions {
	const described: ReachDescriptions = {};
	for (const [form, call] of Object.entries(OWNED_REQUIRE_FORMS)) {
		described[form] = `${kind.file}'s ${call} through ${kind.label}`;
	}
	return described;
}

/** What a load's `reached` holds under `key`: the module of the file under test, as that reach got it. */
function reachedThrough(mod: Record<string, unknown>, key: string): Record<string, unknown> {
	const reached = mod.reached;
	assert(isRecord(reached), "the entry exports no reached record");
	const reachedModule = reached[key];
	assert(isRecord(reachedModule), `the reach ${key} got no module`);
	return reachedModule;
}

/** One load: one evaluation of `file`, and the entry's `direct` object through every reach. */
function expectReachesOneModule(
	added: readonly string[],
	mod: Record<string, unknown>,
	file: string,
	reaches: ReachDescriptions,
): void {
	const log = JSON.stringify(added);
	expect(
		added,
		`expected one evaluation of ${file} in the load; a second one means a reach made a module record apart from the entry's import. Evaluations in this load: ${log}`,
	).toHaveLength(1);
	for (const [key, described] of Object.entries(reaches)) {
		expect(
			reachedThrough(mod, key).obj,
			`${described} got another ${file} object than the entry's import. Evaluations in this load: ${log}`,
		).toBe(mod.direct);
	}
}

/** Two loads together: one evaluation of `file` in each, its object through every reach within a load, another object in each load. */
function expectReachesPerLoad(
	added: readonly string[],
	loads: readonly Record<string, unknown>[],
	entryNames: readonly string[],
	file: string,
	reaches: ReachDescriptions,
): void {
	const log = JSON.stringify(added);
	expect(added, `expected one evaluation of ${file} in each of the two loads: ${log}`).toHaveLength(2);
	for (const [index, mod] of loads.entries()) {
		for (const [key, described] of Object.entries(reaches)) {
			expect(
				reachedThrough(mod, key).obj,
				`in ${entryNames[index]}'s load, ${described} got another ${file} object than the entry's import. Evaluations in the two loads: ${log}`,
			).toBe(mod.direct);
		}
	}
	expect(
		loads[1]?.direct,
		`the two loads shared one ${file} object instead of one each. Evaluations in the two loads: ${log}`,
	).not.toBe(loads[0]?.direct);
}

/** The load after an edit of `file` to "v2": one evaluation, the edited export and one object through every reach. */
function expectReachesEdited(
	added: readonly string[],
	second: Record<string, unknown>,
	file: string,
	reaches: ReachDescriptions,
): void {
	const log = JSON.stringify(added);
	expect(added, `expected one evaluation of the edited ${file} in the second load: ${log}`).toHaveLength(1);
	expect(second.directVersion, `the entry's import reads the edited ${file}. Evaluations: ${log}`).toBe("v2");
	for (const [key, described] of Object.entries(reaches)) {
		const reachedModule = reachedThrough(second, key);
		expect(
			reachedModule.version,
			`${described} kept the first load's ${file}. Evaluations in the second load: ${log}`,
		).toBe("v2");
		expect(
			reachedModule.obj,
			`in the second load, ${described} got another ${file} object than the entry's import. Evaluations in the second load: ${log}`,
		).toBe(second.direct);
	}
}

/** Rows of the run-time guarantee: per kind of owned `require`, one load, two loads together, and a reload. */
const OWNED_REQUIRE_ROWS = [
	{ kind: "esmRequire", oneLoad: "I30", twoLoads: "I31", reload: "L10" },
	{ kind: "importMetaRequire", oneLoad: "I32", twoLoads: "I40", reload: "L11" },
	{ kind: "commonJsRequire", oneLoad: "I33", twoLoads: "I41", reload: "L12" },
	{ kind: "otherBaseCreateRequire", oneLoad: "I34", twoLoads: "I42", reload: "L13" },
	{ kind: "ownBaseCreateRequire", oneLoad: "I38", twoLoads: "I43", reload: "L14" },
	{ kind: "commonJsModuleCreateRequire", oneLoad: "I39", twoLoads: "I44", reload: "L15" },
	{ kind: "reexportedCreateRequire", oneLoad: "I49", twoLoads: "I50", reload: "L19" },
	{ kind: "dynamicImportCreateRequire", oneLoad: "I51", twoLoads: "I52", reload: "L20" },
	{ kind: "arrowArgumentsRequire", oneLoad: "I53", twoLoads: "I54", reload: "L21" },
	{ kind: "moduleSelfReferenceCreateRequire", oneLoad: "I55", twoLoads: "I56", reload: "L22" },
] as const;

/**
 * pkg-e, which only pkg-d imports by package name, requires the entry's b.ts
 * through `(0, require)` with a computed specifier; pkg-d re-exports what it
 * got. No tag rule reaches pkg-e: pkg-d is a package file, so its package-name
 * import carries no tag, and no edge leads from pkg-e to b.ts.
 */
function helperOwnershipFiles(fixtureId: string): Record<string, string> {
	return {
		"b.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
		"node_modules/pkg-d/index.ts": 'export { viaE, versionFromE } from "pkg-e";',
		"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
		"node_modules/pkg-e/index.ts": [
			'const name = ["../../b", "ts"].join(".");',
			"const b = (0, require)(name);",
			"export const viaE = b.obj;",
			"export const versionFromE = b.version;",
		].join("\n"),
	};
}

const HELPER_OWNERSHIP_ENTRY = [
	'import { obj, version } from "./b.ts";',
	'import { viaE, versionFromE } from "pkg-d";',
	"export const direct = obj;",
	"export const directVersion = version;",
	"export const viaRequire = viaE;",
	"export const viaRequireVersion = versionFromE;",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

const HELPER_OWNERSHIP_REACHES: Reaches = {
	file: "b.ts",
	tagged: 'the entry\'s relative import "./b.ts"',
	other: "pkg-e's (0, require)(name) with a computed name (pkg-e imported only by pkg-d)",
};

/**
 * The shape of {@link helperOwnershipFiles}, with optional chains: pkg-e, which
 * only pkg-d imports by package name, requires the entry's b.ts through
 * `import.meta?.require` and `require?.()` with a computed specifier; pkg-d
 * re-exports what it got. No tag rule reaches pkg-e.
 */
function optionalChainHelperFiles(fixtureId: string): Record<string, string> {
	return {
		"b.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
		"node_modules/pkg-d/index.ts": 'export { reached } from "pkg-e";',
		"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
		"node_modules/pkg-e/index.ts": [
			'const name = ["../../b", "ts"].join(".");',
			"export const reached = { importMeta: import.meta?.require(name), require: require?.(name) };",
		].join("\n"),
	};
}

const OPTIONAL_CHAIN_HELPER_ENTRY = [
	'import { obj } from "./b.ts";',
	'import { reached } from "pkg-d";',
	"export const direct = obj;",
	"export { reached };",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

const OPTIONAL_CHAIN_HELPER_REACHES: ReachDescriptions = {
	importMeta: "pkg-e's import.meta?.require(name) with a computed name (pkg-e imported only by pkg-d)",
	require: "pkg-e's require?.(name) with a computed name (pkg-e imported only by pkg-d)",
};

/** The host module that the bundled-mode row's build registry supplies. */
const BUNDLED_HOST_MODULE_KEY = "@oh-my-pi/pi-utils/virtual-fixture";

/**
 * A script for a bundled-mode process (`PI_BUNDLED`, as the npm bundle and the
 * compiled binary run): it registers a build registry of one host module,
 * {@link BUNDLED_HOST_MODULE_KEY}, whose loader appends the key to the
 * fixture's evaluation log, loads `entry`, and prints whether the entry's
 * `viaRequire` is the loader's object and the log, or what the load threw.
 */
function bundledModeLoadScript(fixtureId: string, entry: string): string {
	const compatUrl = import.meta.resolve("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat");
	return [
		`import { installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatUrl)};`,
		"const hostModule = { obj: {} };",
		"Bun.plugin({",
		'	name: "bundled-host-module-fixture",',
		"	setup(build) {",
		'		build.module("omp-legacy-pi-modules", () => ({',
		'			loader: "object",',
		"			exports: {",
		"				BUNDLED_PI_MODULE_LOADERS: {",
		`					${JSON.stringify(BUNDLED_HOST_MODULE_KEY)}: async () => {`,
		`						${recordEvaluation(fixtureId, JSON.stringify(BUNDLED_HOST_MODULE_KEY))}`,
		"						return hostModule;",
		"					},",
		"				},",
		"			},",
		"		}));",
		"	},",
		"});",
		"installLegacyPiSpecifierShim();",
		"let outcome;",
		"try {",
		`	const extension = await loadLegacyPiModule(${JSON.stringify(entry)});`,
		"	outcome = {",
		"		sameObject: extension.viaRequire === hostModule,",
		`		evaluations: globalThis[Symbol.for(${JSON.stringify(EVALUATION_LOG)})]?.[${JSON.stringify(fixtureId)}] ?? [],`,
		"	};",
		"} catch (error) {",
		"	outcome = { threw: String(error) };",
		"}",
		"console.log(JSON.stringify(outcome));",
	].join("\n");
}

/** A graph file with a top-level await that holds until the test releases it, logging its evaluation first. */
function pendingTopLevelAwaitFile(fixtureId: string): string {
	return [
		recordEvaluation(fixtureId),
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.started.${fixtureId}`)})]();`,
		"const held = Promise.withResolvers();",
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.release.${fixtureId}`)})] = held.resolve;`,
		"await held.promise;",
		"export const obj = {};",
	].join("\n");
}

/** A module that imports tla.ts lazily and requires it through Bun's require with a computed specifier. */
const PENDING_TOP_LEVEL_AWAIT_CALLER = [
	'const target = ["./tla", "ts"].join(".");',
	'export function importTarget() { return import("./tla.ts"); }',
	"export function requireTarget() { return (0, require)(target); }",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/** Whether a call returned or threw, and what it threw, its quoted target path written `<target>`. */
function callOutcome(call: () => unknown): string {
	try {
		call();
		return "returned";
	} catch (error) {
		return `threw ${String(error).replace(/"[^"]*"/, '"<target>"')}`;
	}
}

/**
 * Import tla.ts through `caller`, call `requireTarget` while its top-level
 * await is pending, then release the await: the pending call's outcome, and
 * the evaluations of `fixtureId` meanwhile.
 */
async function requireWhileAwaitPending(
	caller: Record<string, unknown>,
	fixtureId: string,
): Promise<{ pending: string; added: string[] }> {
	const { importTarget, requireTarget } = caller;
	assert(typeof importTarget === "function" && typeof requireTarget === "function");
	const { result: pending, added } = await counting(fixtureId, async () => {
		const started = Promise.withResolvers<void>();
		Reflect.set(globalThis, Symbol.for(`${EVALUATION_LOG}.started.${fixtureId}`), started.resolve);
		const imported: Promise<unknown> = importTarget();
		await started.promise;
		const outcome = callOutcome(() => requireTarget());
		const release = Reflect.get(globalThis, Symbol.for(`${EVALUATION_LOG}.release.${fixtureId}`));
		assert(typeof release === "function");
		release();
		await imported;
		return outcome;
	});
	return { pending, added };
}

/** A CommonJS package under test of the native-fallback row: it logs its `__filename` and exports it with an object. */
function outsidePackage(fixtureId: string): string {
	return [recordEvaluation(fixtureId, "__filename"), "module.exports = { obj: {}, filename: __filename };"].join("\n");
}

/** Kind files that each require outside-pkg, which no literal names, through one kind of owned `require`. */
const OUTSIDE_GRAPH_KIND_FILES: Record<string, string> = {
	"esm.ts": ['const name = ["outside", "pkg"].join("-");', "export const outside = require(name);"].join("\n"),
	"meta.ts": ['const name = ["outside", "pkg"].join("-");', "export const outside = import.meta.require(name);"].join(
		"\n",
	),
	"own.ts": [
		'import { createRequire } from "node:module";',
		'const name = ["outside", "pkg"].join("-");',
		"export const outside = createRequire(import.meta.url)(name);",
	].join("\n"),
	"other.ts": [
		'import { createRequire } from "node:module";',
		'import * as path from "node:path";',
		'const name = ["outside", "pkg"].join("-");',
		'export const outside = createRequire(path.join(import.meta.dirname, "other", "anchor.js"))(name);',
	].join("\n"),
	"wrapper.cjs": ['const name = ["outside", "pkg"].join("-");', "module.exports = { outside: require(name) };"].join(
		"\n",
	),
	"module.cjs": [
		'const name = ["outside", "pkg"].join("-");',
		'const moduleName = ["mod", "ule"].join("");',
		"module.exports = { outside: require(moduleName).createRequire(__filename)(name) };",
	].join("\n"),
};

/** The two calls of a foreign-base row: a createRequire of another base called at once, and one stored first. */
const FOREIGN_BASE_FORMS = ["immediate", "stored"] as const;

/**
 * Kind files immediate.ts and stored.ts in `kindDir` (relative to the fixture
 * root), which require `specifier` through `createRequire(<base>)` called at
 * once and stored, and an entry `index.ts` that exports what each got under
 * `reached`. `base` is the source of the base expression and `imports` the
 * import lines it needs.
 */
function foreignBaseFiles(
	kindDir: string,
	imports: readonly string[],
	base: string,
	specifier: string,
): Record<string, string> {
	const header = ['import { createRequire } from "node:module";', ...imports];
	const kindPath = (form: string): string => (kindDir ? `${kindDir}/${form}.ts` : `${form}.ts`);
	return {
		[kindPath("immediate")]: [
			...header,
			`export const reached = createRequire(${base})(${JSON.stringify(specifier)});`,
		].join("\n"),
		[kindPath("stored")]: [
			...header,
			`const fromBase = createRequire(${base});`,
			`export const reached = fromBase(${JSON.stringify(specifier)});`,
		].join("\n"),
		"index.ts": [
			...FOREIGN_BASE_FORMS.map(form => `import { reached as ${form} } from "./${kindPath(form)}";`),
			`export const reached = { ${FOREIGN_BASE_FORMS.join(", ")} };`,
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * Each foreign-base call's `reached`: the path native require from `base`
 * resolves `specifier` to, and the object it returns.
 */
function expectNativeFromBase(
	mod: Record<string, unknown>,
	base: NodeJS.Require,
	specifier: string,
	described: (form: string) => string,
): void {
	const reached = mod.reached;
	assert(isRecord(reached), "the entry exports no reached record");
	for (const form of FOREIGN_BASE_FORMS) {
		const got: unknown = reached[form];
		assert(isRecord(got), `${described(form)} got no ${specifier}`);
		expect(got.filename, `${described(form)} resolved ${specifier} from another directory than its base`).toBe(
			base.resolve(specifier),
		);
		expect(got, `${described(form)} got another ${specifier} object than native require from its base`).toBe(
			base(specifier),
		);
	}
}

/** The two load-owned reaches of the deep chain's target. */
type DeepChainTarget = "pkg-c" | "pkg-e";

/**
 * The entry imports pkg-p, pkg-p imports pkg-q and pkg-q imports `target`
 * (pkg-c, a CommonJS file under test, or pkg-e, an ESM one), each by package
 * name, so that no tag rule of the importers reaches pkg-q or the target. The
 * entry also exports requireTarget, which requires the target through Bun's
 * require with a computed name.
 */
function deepChainFiles(fixtureId: string, target: DeepChainTarget): Record<string, string> {
	const targetFiles: Record<string, string> =
		target === "pkg-c"
			? commonJsPackageC(fixtureId)
			: {
					"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
					"node_modules/pkg-e/index.ts": esmFileUnderTest(fixtureId),
				};
	return {
		"package.json": rootPackageJson(`deep-chain-${target}`),
		...targetFiles,
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromTarget, versionFromTarget } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			target === "pkg-c" ? 'import target from "pkg-c";' : 'import * as target from "pkg-e";',
			"export const objFromTarget = target.obj;",
			"export const versionFromTarget = target.version;",
		].join("\n"),
		"index.ts": [
			'import { objFromTarget, versionFromTarget } from "pkg-p";',
			`const name = ["pkg", ${JSON.stringify(target.slice("pkg-".length))}].join("-");`,
			"export const direct = objFromTarget;",
			"export const directVersion = versionFromTarget;",
			"export function requireTarget() { return require(name); }",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/** The file under test of a deep chain, by its target. */
const DEEP_CHAIN_FILES: Record<DeepChainTarget, string> = {
	"pkg-c": "node_modules/pkg-c/index.cjs",
	"pkg-e": "node_modules/pkg-e/index.ts",
};

function deepChainReaches(target: DeepChainTarget): Reaches {
	return {
		file: DEEP_CHAIN_FILES[target],
		tagged: `pkg-q's package-name import "${target}" (entry → pkg-p → pkg-q)`,
		other: "the entry's requireTarget(), Bun's require of a computed name, called after the load returned",
	};
}

/** Call the entry's requireTarget after its load returned: the module of the file under test, as the call got it. */
function requireTargetAfterLoad(mod: Record<string, unknown>): Record<string, unknown> {
	const requireTarget = mod.requireTarget;
	assert(typeof requireTarget === "function", "the entry exports no requireTarget");
	const required: unknown = requireTarget();
	assert(isRecord(required), "requireTarget got no module");
	return required;
}

/** Load `entry` and call its requireTarget once the load returned: the entry's exports, with the call's object and version as `viaRequire` and `viaRequireVersion`. */
async function loadAndRequireTarget(entry: string): Promise<Record<string, unknown>> {
	const mod = await loadRecord(entry);
	const required = requireTargetAfterLoad(mod);
	return { ...mod, viaRequire: required.obj, viaRequireVersion: required.version };
}

/**
 * The deep chain to ESM pkg-e ({@link deepChainFiles}), whose entry captures
 * the require Bun provides as `localRequire` outside a direct eval, and
 * requires pkg-e only inside the eval string, which the analysis does not
 * read: no other use of a require function in the graph leaves the analysis.
 */
function evalDeepChainFiles(fixtureId: string): Record<string, string> {
	return {
		...deepChainFiles(fixtureId, "pkg-e"),
		"index.ts": [
			'import { objFromTarget, versionFromTarget } from "pkg-p";',
			"const localRequire = require;",
			"export const direct = objFromTarget;",
			"export const directVersion = versionFromTarget;",
			`export function requireTarget() { return eval('localRequire("pkg-e")'); }`,
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * h.cjs, the CommonJS file under test, which no file imports: k.cjs, which the
 * entry imports, requires it at its top level and again in requireTarget, which
 * the entry exports and calls after its load returns.
 */
function requireOnlyFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("require-only-commonjs"),
		"h.cjs": commonJsFileUnderTest(fixtureId),
		"k.cjs": [
			'const h = require("./h.cjs");',
			'module.exports = { direct: h.obj, directVersion: h.version, requireTarget: () => require("./h.cjs") };',
		].join("\n"),
		"index.ts": [
			'import k from "./k.cjs";',
			"export const direct = k.direct;",
			"export const directVersion = k.directVersion;",
			"export const requireTarget = k.requireTarget;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

const REQUIRE_ONLY_REACHES: Reaches = {
	file: "h.cjs",
	tagged: 'k.cjs\'s top-level require("./h.cjs")',
	other: 'k.cjs\'s require("./h.cjs") in requireTarget, called after the load returned',
};

/**
 * pkg-c, the CommonJS file under test, which only untagged files reach:
 * pkg-q imports it and pkg-d, a CommonJS package whose loadC requires it, and
 * the entry imports pkg-p, which re-exports pkg-q's objFromC and loadC. pkg-q
 * and pkg-d are package files that a package file imports by package name, so
 * no tag rule reaches them, and no require of theirs leaves the analysis.
 */
function untaggedRequirerFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("untagged-commonjs-requirer"),
		...commonJsPackageC(fixtureId),
		"node_modules/pkg-d/package.json": commonJsPackageJson("pkg-d"),
		"node_modules/pkg-d/index.cjs": 'module.exports = { loadC: () => require("pkg-c") };',
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromC, loadC } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			'import c from "pkg-c";',
			'import d from "pkg-d";',
			"export const objFromC = c.obj;",
			"export const loadC = d.loadC;",
		].join("\n"),
		"index.ts": [
			'import { objFromC, loadC } from "pkg-p";',
			"export const direct = objFromC;",
			"export const requireTarget = loadC;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * The deep chain of untagged package files of {@link untaggedRequirerFiles},
 * where pkg-c's index.cjs, the CommonJS file under test, requires its sibling
 * d.cjs, which logs under `<fixtureId>.d`, and exports what it got: pkg-q
 * imports d.cjs and pkg-r, a CommonJS package whose loadC and loadD require
 * pkg-c and d.cjs, and exports importC, an import("pkg-c") that no file calls
 * during the load; the entry imports pkg-p, which re-exports them. No tag rule
 * reaches pkg-q, pkg-r, pkg-c or d.cjs, and no require of theirs leaves the
 * analysis.
 */
function untaggedChainFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("untagged-commonjs-chain"),
		"node_modules/pkg-c/package.json": commonJsPackageJson("pkg-c"),
		"node_modules/pkg-c/index.cjs": [
			recordEvaluation(fixtureId, "__filename"),
			'module.exports = { obj: {}, d: require("./d.cjs") };',
		].join("\n"),
		"node_modules/pkg-c/d.cjs": [
			recordEvaluation(`${fixtureId}.d`, "__filename"),
			"module.exports = { obj: {} };",
		].join("\n"),
		"node_modules/pkg-r/package.json": commonJsPackageJson("pkg-r"),
		"node_modules/pkg-r/index.cjs":
			'module.exports = { loadC: () => require("pkg-c"), loadD: () => require("pkg-c/d.cjs") };',
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromD, loadC, loadD, importC } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			'import d from "pkg-c/d.cjs";',
			'import r from "pkg-r";',
			"export const objFromD = d.obj;",
			"export const loadC = r.loadC;",
			"export const loadD = r.loadD;",
			'export function importC() { return import("pkg-c"); }',
		].join("\n"),
		"index.ts": [
			'import { objFromD, loadC, loadD, importC } from "pkg-p";',
			"export const directD = objFromD;",
			"export { loadC, loadD, importC };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * An entry of `lines` that then holds at a top-level await until the test
 * releases it, so that its load stays in flight with what it imported
 * evaluated ({@link holdLoad}). While it holds, it publishes `published`, the
 * members of an object literal.
 */
function heldEntry(fixtureId: string, lines: readonly string[], published: string): string {
	return [
		...lines,
		"const held = Promise.withResolvers();",
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.release.${fixtureId}`)})] = held.resolve;`,
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.held.${fixtureId}`)})] = { ${published} };`,
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.started.${fixtureId}`)})]();`,
		"await held.promise;",
		ENTRY_DEFAULT_EXPORT,
	].join("\n");
}

/**
 * A {@link heldEntry} that imports pkg-c by package name, so that its load
 * tags pkg-c. It publishes pkg-c's object and requireTarget, its own require
 * of pkg-c; with `reachesD`, for {@link untaggedChainFiles}, also dFromC, the
 * d.cjs object that pkg-c exports, and requireD, its own require of
 * pkg-c/d.cjs, so that its load tags d.cjs too.
 */
function heldEntryImportingC(fixtureId: string, reachesD = false): string {
	const published = reachesD ? "direct, requireTarget, dFromC, requireD" : "direct, requireTarget";
	return heldEntry(
		fixtureId,
		[
			'import c from "pkg-c";',
			"export const direct = c.obj;",
			'export function requireTarget() { return require("pkg-c"); }',
			...(reachesD
				? ["export const dFromC = c.d.obj;", 'export function requireD() { return require("pkg-c/d.cjs"); }']
				: []),
		],
		published,
	);
}

/**
 * A {@link heldEntry} that imports the ES module that `specifier` names, so
 * that its load tags it, and publishes its object, as `direct`, and
 * requireTarget, its own require of `specifier`.
 */
function heldEntryImporting(fixtureId: string, specifier: string): string {
	const quoted = JSON.stringify(specifier);
	return heldEntry(
		fixtureId,
		[
			`import { obj } from ${quoted};`,
			"export const direct = obj;",
			`export function requireTarget() { return require(${quoted}); }`,
		],
		"direct, requireTarget",
	);
}

/** A load that holds at its entry's top-level await ({@link heldEntry}). */
interface HeldLoad {
	/** What the entry published while its await was pending. */
	readonly pending: Record<string, unknown>;
	/** Lets the await settle. */
	readonly release: () => void;
	/** The load's exports, once released. */
	readonly settled: Promise<Record<string, unknown>>;
}

/**
 * Start the load of `entry`, a {@link heldEntry} file, or a {@link heldTargetFile}
 * or a file that imports one, through `load`, a tagged load unless the row
 * passes another (a `reload: false` load, or host code's native import), and
 * return once it holds at its await.
 */
async function holdLoad(
	fixtureId: string,
	entry: string,
	load: (file: string) => Promise<Record<string, unknown>> = loadRecord,
): Promise<HeldLoad> {
	const started = Promise.withResolvers<void>();
	Reflect.set(globalThis, Symbol.for(`${EVALUATION_LOG}.started.${fixtureId}`), started.resolve);
	const settled = load(entry);
	await Promise.race([started.promise, settled]);
	const release = Reflect.get(globalThis, Symbol.for(`${EVALUATION_LOG}.release.${fixtureId}`));
	assert(typeof release === "function", `${path.basename(entry)}'s load did not hold at its top-level await`);
	const pending: unknown = Reflect.get(globalThis, Symbol.for(`${EVALUATION_LOG}.held.${fixtureId}`));
	assert(isRecord(pending), `${path.basename(entry)} published no reaches while its await was pending`);
	return { pending, release: () => release(), settled };
}

/** Call the function that `mod` exports as `name`: the module it returns. */
function callReach(mod: Record<string, unknown>, name: string): Record<string, unknown> {
	const reach = mod[name];
	assert(typeof reach === "function", `the entry exports no ${name}`);
	const got: unknown = reach();
	assert(isRecord(got), `${name}() got no module`);
	return got;
}

/** Call the entry's importC ({@link untaggedChainFiles}): pkg-c's module.exports, as its import got it. */
async function importedC(mod: Record<string, unknown>): Promise<Record<string, unknown>> {
	const importC = mod.importC;
	assert(typeof importC === "function", "the entry exports no importC");
	const namespace: unknown = await importC();
	assert(isRecord(namespace) && isRecord(namespace.default), "importC() got no pkg-c module");
	return namespace.default;
}

/** The `.obj` of a d.cjs object that pkg-c exports ({@link untaggedChainFiles}). */
function dObjectOf(c: Record<string, unknown>): unknown {
	assert(isRecord(c.d), "pkg-c exports no d.cjs object");
	return c.d.obj;
}

/**
 * Host code's reach of `file`: a native require of its absolute path through a
 * createRequire of this test file, a require function that no load owns.
 */
function hostRequire(file: string): Record<string, unknown> {
	const got: unknown = createRequire(import.meta.url)(file);
	assert(isRecord(got), `host code's require of ${path.basename(file)} got no module`);
	return got;
}

/** What each check of the overlap rows checks, as its message names it. */
const OVERLAP_PROMISES = {
	oneRecord: "R1, every reach of a file in one load gets one record",
	ownedRecord: "R1, a load-owned require uses its own load's record",
	taggedOnce: "a tagged load evaluates a file at most once",
	unownedTagger: "R1, an unowned require gets the record of the one in-flight load that tags the file",
	noThirdRecord: "R1, an unowned require makes no third record",
	packageDependency: "R1, the package-dependency exception gives an unowned require the plain-path record",
} as const;

/**
 * A CommonJS file under test of {@link untaggedPlacesFiles}, which index.ts's
 * untagged chain reaches by one kind of untagged reach that the loader's
 * rewrite writes. It logs under `<fixtureId>.<key>` and exports an object it
 * allocates.
 */
interface UntaggedPlace {
	/** The key of its log, and the name under which each reach of it gives its object. */
	readonly key: string;
	/** The file, by path from the fixture root. */
	readonly file: string;
	/** The reach of index.ts's untagged chain, as the messages name it. */
	readonly reach: string;
}

const UNTAGGED_PLACES: readonly UntaggedPlace[] = [
	{ key: "relative", file: "node_modules/pkg-q/rel.cjs", reach: 'pkg-q\'s relative import "./rel.cjs"' },
	{ key: "directory", file: "node_modules/pkg-s/lib/index.js", reach: 'pkg-s/lib/dot.ts\'s directory import "."' },
	{ key: "packageImports", file: "node_modules/pkg-q/hash.cjs", reach: 'pkg-q\'s package #imports import "#hash"' },
	{ key: "packageName", file: "node_modules/pkg-c/index.cjs", reach: 'pkg-q\'s package-name import "pkg-c"' },
	{ key: "reexport", file: "node_modules/pkg-x/index.cjs", reach: 'pkg-q\'s export { obj as reexport } from "pkg-x"' },
	{
		key: "dynamicImport",
		file: "node_modules/pkg-z/index.cjs",
		reach: 'pkg-q\'s import("pkg-z"), called after the load returned',
	},
	{
		key: "commonJsImport",
		file: "node_modules/pkg-v/index.cjs",
		reach: 'pkg-w\'s import("pkg-v"), in a CommonJS file, called after the load returned',
	},
	{
		key: "createRequireCall",
		file: "node_modules/pkg-y/index.cjs",
		reach: 'pkg-q\'s createRequire(import.meta.url)("pkg-y")',
	},
];

/**
 * One CommonJS file under test for each {@link UNTAGGED_PLACES} entry, which
 * only untagged files of index.ts's load reach: the entry imports pkg-p, which
 * re-exports pkg-q, and pkg-q reaches each file in its own way. pkg-q also
 * exports `loaders`, pkg-q/loaders.cjs, whose function for each file requires
 * it. pkg-p is a package file that a package file imports by package name, so
 * no tag rule reaches pkg-q or what it reaches, and no require of theirs
 * leaves the analysis. second.ts imports every file relatively, so that its
 * load tags them, publishes each one's object as `direct` and requireAll, its
 * own require of each, and holds ({@link heldEntry}).
 */
function untaggedPlacesFiles(fixtureId: string): Record<string, string> {
	const fromPackageQ = (file: string): string => {
		const relative = path.posix.relative("node_modules/pkg-q", file);
		return relative.startsWith(".") ? relative : `./${relative}`;
	};
	const files: Record<string, string> = {
		"package.json": rootPackageJson("untagged-commonjs-places"),
		"node_modules/pkg-c/package.json": commonJsPackageJson("pkg-c"),
		"node_modules/pkg-x/package.json": commonJsPackageJson("pkg-x"),
		"node_modules/pkg-z/package.json": commonJsPackageJson("pkg-z"),
		"node_modules/pkg-v/package.json": commonJsPackageJson("pkg-v"),
		"node_modules/pkg-y/package.json": commonJsPackageJson("pkg-y"),
		"node_modules/pkg-s/package.json": JSON.stringify({ name: "pkg-s", version: "1.0.0" }),
		"node_modules/pkg-s/lib/dot.ts": [
			'import directory from ".";',
			"export const objFromDirectory = directory.obj;",
		].join("\n"),
		"node_modules/pkg-w/package.json": commonJsPackageJson("pkg-w"),
		"node_modules/pkg-w/index.cjs": 'module.exports = { importV: () => import("pkg-v") };',
		"node_modules/pkg-q/package.json": packageJson(
			"pkg-q",
			{ ".": "./index.ts" },
			{ imports: { "#hash": "./hash.cjs" } },
		),
		"node_modules/pkg-q/loaders.cjs": [
			"module.exports = {",
			...UNTAGGED_PLACES.map(place => `\t${place.key}: () => require(${JSON.stringify(fromPackageQ(place.file))}),`),
			"};",
		].join("\n"),
		"node_modules/pkg-q/index.ts": [
			'import { createRequire } from "node:module";',
			'import rel from "./rel.cjs";',
			'import hashed from "#hash";',
			'import c from "pkg-c";',
			'import { objFromDirectory } from "pkg-s/lib/dot.ts";',
			'import w from "pkg-w";',
			'import loaders from "./loaders.cjs";',
			'export { obj as reexport } from "pkg-x";',
			"export const relative = rel.obj;",
			"export const directory = objFromDirectory;",
			"export const packageImports = hashed.obj;",
			"export const packageName = c.obj;",
			'export const createRequireCall = createRequire(import.meta.url)("pkg-y").obj;',
			'export function dynamicImport() { return import("pkg-z"); }',
			"export function commonJsImport() { return w.importV(); }",
			"export { loaders };",
		].join("\n"),
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export * from "pkg-q";',
		"index.ts": ['export * from "pkg-p";', ENTRY_DEFAULT_EXPORT].join("\n"),
		"second.ts": heldEntry(
			fixtureId,
			[
				...UNTAGGED_PLACES.map(place => `import ${place.key} from ${JSON.stringify(`./${place.file}`)};`),
				`export const direct = { ${UNTAGGED_PLACES.map(place => `${place.key}: ${place.key}.obj`).join(", ")} };`,
				`export function requireAll() { return { ${UNTAGGED_PLACES.map(place => `${place.key}: require(${JSON.stringify(`./${place.file}`)}).obj`).join(", ")} }; }`,
			],
			"direct, requireAll",
		),
	};
	for (const place of UNTAGGED_PLACES) {
		files[place.file] = [
			recordEvaluation(`${fixtureId}.${place.key}`, "__filename"),
			"module.exports = { obj: {} };",
		].join("\n");
	}
	return files;
}

/** How many evaluations of each {@link UNTAGGED_PLACES} file the logs of `fixtureId` hold, by key. */
function placeEvaluations(fixtureId: string): Record<string, number> {
	return Object.fromEntries(
		UNTAGGED_PLACES.map(place => [place.key, evaluations(`${fixtureId}.${place.key}`).length]),
	);
}

/** The evaluations of each {@link UNTAGGED_PLACES} file since `mark`, a {@link placeEvaluations} result. */
function placeEvaluationsSince(fixtureId: string, mark: Record<string, number>): Record<string, number> {
	const now = placeEvaluations(fixtureId);
	return Object.fromEntries(UNTAGGED_PLACES.map(place => [place.key, (now[place.key] ?? 0) - (mark[place.key] ?? 0)]));
}

/**
 * The object of each {@link UNTAGGED_PLACES} file as index.ts's untagged reach
 * of it got it ({@link untaggedPlacesFiles}), calling the reaches that the
 * entry exports as functions.
 */
async function untaggedPlaceReaches(mod: Record<string, unknown>): Promise<Record<string, unknown>> {
	const reached: Record<string, unknown> = {};
	for (const place of UNTAGGED_PLACES) {
		const reach = mod[place.key];
		if (typeof reach !== "function") {
			reached[place.key] = reach;
			continue;
		}
		const namespace: unknown = await reach();
		assert(isRecord(namespace) && isRecord(namespace.default), `${place.reach} got no module`);
		reached[place.key] = namespace.default.obj;
	}
	return reached;
}

/** The object of each {@link UNTAGGED_PLACES} file as pkg-q/loaders.cjs's require of it gets it. */
function ownedPlaceReaches(mod: Record<string, unknown>): Record<string, unknown> {
	const loaders = mod.loaders;
	assert(isRecord(loaders), "the entry exports no loaders");
	return Object.fromEntries(UNTAGGED_PLACES.map(place => [place.key, callReach(loaders, place.key).obj]));
}

/** Host code's require of each {@link UNTAGGED_PLACES} file by its absolute path under `dir` ({@link hostRequire}). */
function hostPlaceReaches(dir: string): Record<string, unknown> {
	return Object.fromEntries(UNTAGGED_PLACES.map(place => [place.key, hostRequire(path.join(dir, place.file)).obj]));
}

/**
 * tool.cjs, a CommonJS file under test that a `reload: false` load imports as
 * its entry: it exports requireTarget, which requires tool.cjs again through
 * helper.cjs, a CommonJS file that tool.cjs requires. second.ts imports
 * tool.cjs, so that its load tags it, and holds ({@link heldEntry}).
 */
function untaggedCommonJsEntryFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("untagged-commonjs-entry"),
		"tool.cjs": [
			recordEvaluation(fixtureId, "__filename"),
			'const helper = require("./helper.cjs");',
			"module.exports = { obj: {}, requireTarget: () => helper.requireTool() };",
		].join("\n"),
		"helper.cjs": 'module.exports = { requireTool: () => require("./tool.cjs") };',
		"second.ts": heldEntry(
			fixtureId,
			[
				'import tool from "./tool.cjs";',
				"export const direct = tool.obj;",
				'export function requireTarget() { return require("./tool.cjs"); }',
			],
			"direct, requireTarget",
		),
	};
}

/**
 * index.ts, an ES module that a `reload: false` load imports untagged, imports
 * pkg-c by package name and exports requireTarget, which requires pkg-c with a
 * computed name through `requireCall`, Bun's `require` or `import.meta.require`
 * of the module: the rewrite pins no specifier for that call. second.ts
 * imports pkg-c, so that its load tags it, and holds ({@link heldEntryImportingC}).
 */
function untaggedModuleRequireFiles(
	fixtureId: string,
	requireCall: "require" | "import.meta.require",
): Record<string, string> {
	return {
		"package.json": rootPackageJson("untagged-module-require"),
		...commonJsPackageC(fixtureId),
		"index.ts": [
			'import c from "pkg-c";',
			'const name = ["pkg", "c"].join("-");',
			"export const direct = c.obj;",
			`export function requireTarget() { return ${requireCall}(name); }`,
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": heldEntryImportingC(fixtureId),
	};
}

/** Load `entry` with `reload: false`, so that every file of its graph is untagged. */
async function loadUntaggedRecord(entry: string): Promise<Record<string, unknown>> {
	const loaded = await loadLegacyPiModule(entry, { reload: false });
	assert(isRecord(loaded));
	return loaded;
}

/**
 * The shape of {@link untaggedRequirerFiles} with pkg-e, an ESM file under
 * test, in place of pkg-c: pkg-q imports pkg-e and pkg-d, a CommonJS package
 * whose loadE requires it, and the entry imports pkg-p, which re-exports
 * pkg-q's objFromE and loadE, so no tag rule reaches pkg-q, pkg-d or pkg-e.
 * second.ts imports pkg-e by package name, so that its load tags it, and
 * publishes pkg-e's object and requireTarget, its own require of pkg-e, while
 * it holds ({@link heldEntry}).
 */
function untaggedEsmRequirerFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("untagged-esm-requirer"),
		"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
		"node_modules/pkg-e/index.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-d/package.json": commonJsPackageJson("pkg-d"),
		"node_modules/pkg-d/index.cjs": 'module.exports = { loadE: () => require("pkg-e") };',
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromE, loadE } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			'import { obj } from "pkg-e";',
			'import d from "pkg-d";',
			"export const objFromE = obj;",
			"export const loadE = d.loadE;",
		].join("\n"),
		"index.ts": [
			'import { objFromE, loadE } from "pkg-p";',
			"export const direct = objFromE;",
			"export const requireTarget = loadE;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": heldEntryImporting(fixtureId, "pkg-e"),
	};
}

/**
 * An overlap row in which one load reaches a file untagged before second.ts's
 * load, which tags the file, starts and holds at its top-level await, in the
 * order of the row of fixture I72 ({@link expectUntaggedReachBeforeTaggingLoad}).
 */
interface UntaggedReachFirstRow {
	readonly fixtureId: string;
	/** The fixture root; its second.ts is a {@link heldEntry} that tags the file and publishes `direct` and `requireTarget`. */
	readonly dir: string;
	/** The file under test, by path from `dir`. */
	readonly file: string;
	/** Run the first load: it reaches the file untagged and exports `requireTarget`, its owned require of the file. */
	readonly loadFirst: () => Promise<Record<string, unknown>>;
	/** The first load's export that holds the file's object as its untagged reach got it. */
	readonly untaggedExport: string;
	/** The first load, as the messages name it. */
	readonly firstLoad: string;
	/** The first load's untagged reach of the file, as the messages name it. */
	readonly untaggedReach: string;
	/** The first load's owned require of the file, as the messages name it. */
	readonly ownedRequire: string;
	/** second.ts's require of the file, as the messages name it. */
	readonly taggedRequire: string;
	/** Host code gets an independent owner-free package plain record. Defaults to false. */
	readonly hostUsesPlainPath?: boolean;
}

/**
 * Run an {@link UntaggedReachFirstRow} and check each step before, while and
 * after second.ts's load is in flight: the first load and its owned require;
 * second.ts's load; while it holds, both loads' owned requires and host code's
 * require of the file by its absolute path; once it settled, all three again.
 * Each step's evaluations of the file and the objects it got are checked.
 */
async function expectUntaggedReachBeforeTaggingLoad(row: UntaggedReachFirstRow): Promise<void> {
	const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord, packageDependency } = OVERLAP_PROMISES;
	const { fixtureId, file, firstLoad, untaggedReach, ownedRequire, taggedRequire } = row;
	const target = path.join(row.dir, file);
	const start = evaluations(fixtureId).length;

	// The first load holds its untagged record before second.ts's load starts.
	const { result: first, added: firstAdded } = await counting(fixtureId, row.loadFirst);
	const untagged = first[row.untaggedExport];
	const { result: requiredBefore, added: addedBefore } = await counting(fixtureId, async () =>
		requireTargetAfterLoad(first),
	);
	expect(
		firstAdded,
		`${oneRecord}: ${firstLoad} must evaluate ${file} once, for ${untaggedReach}: ${JSON.stringify(firstAdded)}`,
	).toHaveLength(1);
	expect(
		requiredBefore.obj,
		`${ownedRecord}: before second.ts's load started, ${ownedRequire} got another ${file} object than ${untaggedReach}`,
	).toBe(untagged);
	expect(
		addedBefore,
		`${ownedRecord}: before second.ts's load started, ${ownedRequire} evaluated ${file} again`,
	).toEqual([]);

	// second.ts's load tags the file and holds at its top-level await.
	const { result: held, added: addedBySecond } = await counting(fixtureId, () =>
		holdLoad(fixtureId, path.join(row.dir, "second.ts")),
	);
	let requiredDuring: Record<string, unknown>;
	let secondRequiredDuring: Record<string, unknown>;
	let addedByOwnedDuring: string[];
	let hostDuring: Record<string, unknown>;
	let addedByHostDuring: string[];
	let second: Record<string, unknown>;
	try {
		const beforeOwned = evaluations(fixtureId).length;
		requiredDuring = requireTargetAfterLoad(first);
		secondRequiredDuring = requireTargetAfterLoad(held.pending);
		addedByOwnedDuring = evaluations(fixtureId).slice(beforeOwned);
		// Host code reaches the file by its absolute path while second.ts's load waits.
		const beforeHost = evaluations(fixtureId).length;
		hostDuring = hostRequire(target);
		addedByHostDuring = evaluations(fixtureId).slice(beforeHost);
	} finally {
		held.release();
		second = await held.settled;
	}
	const beforeOwnedAfter = evaluations(fixtureId).length;
	const requiredAfter = requireTargetAfterLoad(first);
	const secondRequiredAfter = requireTargetAfterLoad(second);
	const addedByOwnedAfter = evaluations(fixtureId).slice(beforeOwnedAfter);
	const beforeHostAfter = evaluations(fixtureId).length;
	const hostAfter = hostRequire(target);
	const addedByHostAfter = evaluations(fixtureId).slice(beforeHostAfter);

	const secondLog = JSON.stringify(addedBySecond);
	// What host code got, and every evaluation of the file, for the messages of its checks.
	const named = { "second.ts's object": held.pending.direct, [`${firstLoad}'s untagged record`]: untagged };
	const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of ${file}: ${JSON.stringify(evaluations(fixtureId).slice(start))}`;
	expect(
		addedBySecond,
		`${taggedOnce}: second.ts's load, which tags ${file}, must evaluate it once, for its own record: ${secondLog}`,
	).toHaveLength(1);
	expect(
		secondRequiredDuring.obj,
		`${ownedRecord}: second.ts's pending ${taggedRequire} got another ${file} object than its tagged import`,
	).toBe(held.pending.direct);
	expect(
		requiredDuring.obj,
		`${ownedRecord}: while second.ts's load, which tags ${file}, was in flight, ${ownedRequire} got another ${file} object than ${untaggedReach}. Evaluations in second.ts's load: ${secondLog}`,
	).toBe(untagged);
	expect(
		addedByOwnedDuring,
		`${ownedRecord}: the owned require calls while second.ts's load was in flight evaluated ${file} again`,
	).toEqual([]);
	if (row.hostUsesPlainPath) {
		expect(
			addedByHostDuring,
			`${packageDependency}: the first host reach evaluates its plain record once; ${observed}`,
		).toHaveLength(1);
		expect(
			hostDuring.obj,
			`${packageDependency}: the plain record is not the first context's record; ${observed}`,
		).not.toBe(untagged);
		expect(
			hostDuring.obj,
			`${packageDependency}: the plain record is not the tagged context's record; ${observed}`,
		).not.toBe(held.pending.direct);
		expect(untagged, `${oneRecord}: the two contexts keep separate records; ${observed}`).not.toBe(
			held.pending.direct,
		);
	} else {
		expect(
			addedByHostDuring,
			`${noThirdRecord}: host code's require of ${file} while second.ts's load was in flight evaluated it; ${observed}`,
		).toEqual([]);
		expect(
			hostDuring.obj,
			`${unownedTagger}: host code's require of ${file} while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; ${observed}`,
		).toBe(held.pending.direct);
	}
	expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
		held.pending.direct,
	);
	expect(
		secondRequiredAfter.obj,
		`${ownedRecord}: second.ts's settled ${taggedRequire} got another ${file} object than its import`,
	).toBe(held.pending.direct);
	expect(
		requiredAfter.obj,
		`${ownedRecord}: after second.ts's load settled, ${ownedRequire} got another ${file} object than ${untaggedReach}`,
	).toBe(untagged);
	expect(
		addedByOwnedAfter,
		`${ownedRecord}: the owned require calls after second.ts's load settled evaluated ${file} again`,
	).toEqual([]);
	expect(
		addedByHostAfter,
		`${noThirdRecord}: host code's require of ${file} after second.ts's load settled evaluated it; ${observed}`,
	).toEqual([]);
	expect(
		row.hostUsesPlainPath
			? hostAfter.obj === hostDuring.obj
			: hostAfter.obj === untagged || hostAfter.obj === held.pending.direct,
		row.hostUsesPlainPath
			? `${packageDependency}: after second.ts's load settled, host code's require of ${file} must keep the same plain-path record; ${observed}`
			: `${noThirdRecord}: host code's require of ${file} after second.ts's load settled got the ${file} object of neither load; ${observed}`,
	).toBe(true);
	if (row.hostUsesPlainPath) {
		expect(
			evaluations(fixtureId).slice(start),
			`Only the two contextual evaluations and the one plain evaluation occur; ${observed}`,
		).toEqual([...firstAdded, ...addedBySecond, ...addedByHostDuring]);
	} else {
		expect(
			evaluations(fixtureId).slice(start),
			`${noThirdRecord}: the two loads must evaluate ${file} once each, and no other reach may evaluate it; ${observed}`,
		).toHaveLength(2);
	}
}

/**
 * Which of the `named` objects `got` is, for a message that records what a
 * reach got: its name, or that it is a new object, which none of them is.
 */
function observedObject(got: unknown, named: Readonly<Record<string, unknown>>): string {
	for (const [name, object] of Object.entries(named)) {
		if (got === object) return name;
	}
	return "a new object, which no named record holds";
}

/**
 * pkg-e/index.ts, a package-dependency ES module under test that only
 * second.ts imports: second.ts imports it by package name, so that its load
 * tags it while no path of relative and `#imports` specifiers reaches it, and
 * holds ({@link heldEntry}). A chain of two or more package-name imports
 * would leave the file untagged in that load, so the chain is that one
 * import. second.ts publishes pkg-e's object and requireTarget, its own
 * require of pkg-e. No load imports pkg-e untagged.
 */
function heldPackageDependencyFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("held-package-dependency"),
		"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
		"node_modules/pkg-e/index.ts": esmFileUnderTest(fixtureId),
		"second.ts": heldEntryImporting(fixtureId, "pkg-e"),
	};
}

/** An entry that imports lib/e.ts by a relative path and exports requireTarget, its Bun require of lib/e.ts by a computed name. */
const ENTRY_OWN_ESM_TARGET = [
	'import { obj } from "./lib/e.ts";',
	'const name = ["./lib/e", "ts"].join(".");',
	"export const direct = obj;",
	"export function requireTarget() { return require(name); }",
	ENTRY_DEFAULT_EXPORT,
].join("\n");

/**
 * lib/e.ts, an ES module under test that is the extension's own: index.ts and
 * later.ts import it by a relative path ({@link ENTRY_OWN_ESM_TARGET}), and
 * so does second.ts, so that its load tags it; second.ts publishes its object
 * and requireTarget, its own require of it, and holds ({@link heldEntry}).
 */
function ownEsmTargetFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("own-esm-target"),
		"lib/e.ts": esmFileUnderTest(fixtureId),
		"index.ts": ENTRY_OWN_ESM_TARGET,
		"later.ts": ENTRY_OWN_ESM_TARGET,
		"second.ts": heldEntryImporting(fixtureId, "./lib/e.ts"),
	};
}

/**
 * An overlap row in which second.ts's load, which tags the file and holds at
 * its top-level await, is the only load that imports the file, and host code
 * requires the file's plain path ({@link expectPlainPathRequireOfHeldLoadFile}).
 */
interface HeldLoadOnlyRow {
	readonly fixtureId: string;
	/** The fixture root; its second.ts is a {@link heldEntry} that tags the file and publishes `direct` and `requireTarget`. */
	readonly dir: string;
	/** The file under test, by path from `dir`. */
	readonly file: string;
	/** second.ts's require of the file, as the messages name it. */
	readonly taggedRequire: string;
	/** Host code must make and keep a separate plain-path record. Defaults to false. */
	readonly hostUsesPlainPath?: boolean;
}

/**
 * Run a {@link HeldLoadOnlyRow} and check each step: second.ts's load; while
 * it holds, its own require of the file and host code's require of the file's
 * plain path; once it settled, both again. By default, host code must get
 * second.ts's object without evaluating the file; with hostUsesPlainPath, its
 * first call must evaluate the plain path once and every later call must reuse it.
 * Each message of a check of host code's reach records which object it got and the
 * evaluations of the file. Returns second.ts's object of the file and the
 * length of the file's evaluation log before the row, for later steps.
 */
async function expectPlainPathRequireOfHeldLoadFile(
	row: HeldLoadOnlyRow,
): Promise<{ readonly secondObject: unknown; readonly start: number }> {
	const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord, packageDependency } = OVERLAP_PROMISES;
	const { fixtureId, file, taggedRequire } = row;
	const target = path.join(row.dir, file);
	const start = evaluations(fixtureId).length;

	// second.ts's load tags the file and holds at its top-level await.
	const { result: held, added: addedBySecond } = await counting(fixtureId, () =>
		holdLoad(fixtureId, path.join(row.dir, "second.ts")),
	);
	let secondRequiredDuring: Record<string, unknown>;
	let addedBySecondRequireDuring: string[];
	let hostDuring: Record<string, unknown>;
	let addedByHostDuring: string[];
	let second: Record<string, unknown>;
	try {
		const beforeSecondRequire = evaluations(fixtureId).length;
		secondRequiredDuring = requireTargetAfterLoad(held.pending);
		addedBySecondRequireDuring = evaluations(fixtureId).slice(beforeSecondRequire);
		// Host code reaches the file by its plain path while second.ts's load waits.
		const beforeHost = evaluations(fixtureId).length;
		hostDuring = hostRequire(target);
		addedByHostDuring = evaluations(fixtureId).slice(beforeHost);
	} finally {
		held.release();
		second = await held.settled;
	}
	const beforeSecondRequireAfter = evaluations(fixtureId).length;
	const secondRequiredAfter = requireTargetAfterLoad(second);
	const addedBySecondRequireAfter = evaluations(fixtureId).slice(beforeSecondRequireAfter);
	const beforeHostAfter = evaluations(fixtureId).length;
	const hostAfter = hostRequire(target);
	const addedByHostAfter = evaluations(fixtureId).slice(beforeHostAfter);

	const all = evaluations(fixtureId).slice(start);
	const named = { "second.ts's object": held.pending.direct };
	const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of ${file}: ${JSON.stringify(all)}`;
	expect(
		addedBySecond,
		`${taggedOnce}: second.ts's load, which tags ${file}, must evaluate it once, for its own record: ${JSON.stringify(addedBySecond)}`,
	).toHaveLength(1);
	expect(
		secondRequiredDuring.obj,
		`${ownedRecord}: second.ts's pending ${taggedRequire} got another ${file} object than its tagged import`,
	).toBe(held.pending.direct);
	expect(
		addedBySecondRequireDuring,
		`${ownedRecord}: second.ts's pending ${taggedRequire} evaluated ${file} again`,
	).toEqual([]);
	expect(
		addedByHostDuring,
		row.hostUsesPlainPath
			? `${packageDependency}: host code's first require of ${file} must evaluate its missing plain-path record once; ${observed}`
			: `${noThirdRecord}: host code's require of ${file} by its plain path while second.ts's load was in flight evaluated it; ${observed}`,
	).toHaveLength(row.hostUsesPlainPath ? 1 : 0);
	expect(
		hostDuring.obj === held.pending.direct,
		row.hostUsesPlainPath
			? `${packageDependency}: while second.ts's load held, host code's require of ${file} must get a separate plain-path record, not second.ts's tagged record; ${observed}`
			: `${unownedTagger}: host code's require of ${file} by its plain path while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; ${observed}`,
	).toBe(!row.hostUsesPlainPath);
	expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
		held.pending.direct,
	);
	expect(
		secondRequiredAfter.obj,
		`${ownedRecord}: second.ts's settled ${taggedRequire} got another ${file} object than its import`,
	).toBe(held.pending.direct);
	expect(
		addedBySecondRequireAfter,
		`${ownedRecord}: second.ts's settled ${taggedRequire} evaluated ${file} again`,
	).toEqual([]);
	expect(
		addedByHostAfter,
		`${noThirdRecord}: host code's require of ${file} by its plain path after second.ts's load settled evaluated it; ${observed}`,
	).toEqual([]);
	expect(
		hostAfter.obj,
		row.hostUsesPlainPath
			? `${packageDependency}: after second.ts's load settled, host code's require of ${file} must keep the plain-path record its first call made; ${observed}`
			: `${noThirdRecord}: host code's require of ${file} by its plain path after second.ts's load settled got another object than second.ts's, the only record of the file; ${observed}`,
	).toBe(row.hostUsesPlainPath ? hostDuring.obj : held.pending.direct);
	expect(
		all,
		row.hostUsesPlainPath
			? `${packageDependency}: second.ts's load and host code's first plain-path require must evaluate ${file} once each, with no other evaluation; ${observed}`
			: `${noThirdRecord}: second.ts's load must evaluate ${file} once, and no other reach may evaluate it; ${observed}`,
	).toHaveLength(row.hostUsesPlainPath ? 2 : 1);
	return { secondObject: held.pending.direct, start };
}

/** A file of {@link classificationFiles} that logs its evaluation under `<fixtureId>.<key>`, and the class it must have. */
interface ClassifiedFile {
	readonly key: string;
	/** The file, by path from the fixture root. */
	readonly file: string;
	readonly expected: "own" | "package-dependency";
}

const CLASSIFIED_FILES: readonly ClassifiedFile[] = [
	{ key: "own", file: "own.ts", expected: "own" },
	{ key: "x", file: "node_modules/pkg-x/index.ts", expected: "own" },
	{ key: "xRelative", file: "node_modules/pkg-x/rel.ts", expected: "own" },
	{ key: "xImports", file: "node_modules/pkg-x/hash.ts", expected: "own" },
	{ key: "y", file: "node_modules/pkg-y/index.ts", expected: "package-dependency" },
	{ key: "yRelative", file: "node_modules/pkg-y/rel.ts", expected: "package-dependency" },
];

/**
 * pkg-x/index.ts, an ES module that index.ts reaches by the package name
 * "pkg-x" and through own.ts, an own file, by the relative path
 * "./node_modules/pkg-x/index.ts"; and the files below it: pkg-x/rel.ts by a
 * relative import, pkg-x/hash.ts by the package `#imports` import "#x-hash",
 * pkg-y/index.ts by the package name "pkg-y", and pkg-y/rel.ts by pkg-y's
 * relative import. index.ts imports "pkg-x" before "./own.ts" when
 * `packageImportFirst`, else after it: between the two orders, the walk of
 * the graph meets pkg-x/index.ts first by one path in one and by the other
 * path in the other. Each file logs its `import.meta.url` ({@link CLASSIFIED_FILES}).
 */
function classificationFiles(fixtureId: string, packageImportFirst: boolean): Record<string, string> {
	const logged = (key: string, lines: readonly string[]): string =>
		[recordEvaluation(`${fixtureId}.${key}`), ...lines, "export const obj = {};"].join("\n");
	const entryImports = ['import "pkg-x";', 'import "./own.ts";'];
	return {
		"package.json": rootPackageJson("classification-order"),
		"own.ts": logged("own", ['import "./node_modules/pkg-x/index.ts";']),
		"node_modules/pkg-x/package.json": packageJson(
			"pkg-x",
			{ ".": "./index.ts" },
			{ imports: { "#x-hash": "./hash.ts" } },
		),
		"node_modules/pkg-x/index.ts": logged("x", ['import "./rel.ts";', 'import "#x-hash";', 'import "pkg-y";']),
		"node_modules/pkg-x/rel.ts": logged("xRelative", []),
		"node_modules/pkg-x/hash.ts": logged("xImports", []),
		"node_modules/pkg-y/package.json": packageJson("pkg-y", { ".": "./index.ts" }),
		"node_modules/pkg-y/index.ts": logged("y", ['import "./rel.ts";']),
		"node_modules/pkg-y/rel.ts": logged("yRelative", []),
		"index.ts": [...(packageImportFirst ? entryImports : entryImports.toReversed()), ENTRY_DEFAULT_EXPORT].join("\n"),
	};
}

/** Call the entry's importTarget after its load returned: the module of the file under test, as its `import()` got it. */
async function importTargetAfterLoad(mod: Record<string, unknown>): Promise<Record<string, unknown>> {
	const importTarget = mod.importTarget;
	assert(typeof importTarget === "function", "the entry exports no importTarget");
	const imported: unknown = await importTarget();
	assert(isRecord(imported), "importTarget got no module");
	return imported;
}

/**
 * pkg-f/index.ts, an ES module under test that index.ts reaches only by
 * package name: index.ts imports pkg-p, pkg-p re-exports pkg-q, and pkg-q
 * imports pkg-f, so that index.ts's walk counts the file as a package
 * dependency, and no tag rule of the importers reaches pkg-q or pkg-f. pkg-q
 * also exports importTarget, its `import("pkg-f")`, and requireTarget, its Bun
 * `require("pkg-f")`; both name the file by a literal, so no require of the
 * graph leaves the analysis, and the entry re-exports both. second.ts imports
 * the file by the relative path "./node_modules/pkg-f/index.ts", so that its
 * walk counts the file as the extension's own and its load tags it.
 */
function laterOwnPackageDependencyFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("later-own-package-dependency"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromF, importTarget, requireTarget } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			'import { obj } from "pkg-f";',
			"export const objFromF = obj;",
			'export function importTarget() { return import("pkg-f"); }',
			'export function requireTarget() { return require("pkg-f"); }',
		].join("\n"),
		"index.ts": [
			'import { objFromF, importTarget, requireTarget } from "pkg-p";',
			"export const direct = objFromF;",
			"export { importTarget, requireTarget };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": [
			'import { obj } from "./node_modules/pkg-f/index.ts";',
			"export const direct = obj;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * {@link laterOwnPackageDependencyFiles} with second.ts as a {@link heldEntry}:
 * it imports pkg-f/index.ts by the relative path
 * "./node_modules/pkg-f/index.ts", so that its walk counts the file as the
 * extension's own and its load tags it, publishes the file's object and
 * requireTarget, its own require of the file, and holds.
 */
function heldLaterOwnPackageDependencyFiles(fixtureId: string): Record<string, string> {
	return {
		...laterOwnPackageDependencyFiles(fixtureId),
		"second.ts": heldEntryImporting(fixtureId, "./node_modules/pkg-f/index.ts"),
	};
}

/**
 * Two ES modules under test: pkg-g/index.ts, which logs under `fixtureId`,
 * and pkg-h/index.ts, which logs under `<fixtureId>.h`. index.ts imports
 * pkg-g by package name, so that its walk counts the file as a package
 * dependency and its load tags it. index.ts reaches pkg-h only by package
 * names: it imports pkg-p, pkg-p re-exports pkg-q, and pkg-q imports pkg-h,
 * so that its walk counts pkg-h as a package dependency and no tag rule
 * reaches pkg-q or pkg-h: its load reaches pkg-h by its plain path. index.ts
 * exports importG and requireG, its own import() and require of pkg-g, and
 * pkg-q's importH and requireH, its import() and Bun require of pkg-h; every
 * specifier is a literal. second.ts imports both files by relative paths, so
 * that its walk counts both as the extension's own and its load tags both;
 * it publishes both objects and requireTarget and requireH, its own requires
 * of pkg-g and pkg-h, and holds ({@link heldEntry}).
 */
function plainPathBeforeOwnFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("plain-path-before-own"),
		"node_modules/pkg-g/package.json": packageJson("pkg-g", { ".": "./index.ts" }),
		"node_modules/pkg-g/index.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-h/package.json": packageJson("pkg-h", { ".": "./index.ts" }),
		"node_modules/pkg-h/index.ts": esmFileUnderTest(`${fixtureId}.h`),
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": 'export { objFromH, importH, requireH } from "pkg-q";',
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			'import { obj } from "pkg-h";',
			"export const objFromH = obj;",
			'export function importH() { return import("pkg-h"); }',
			'export function requireH() { return require("pkg-h"); }',
		].join("\n"),
		"index.ts": [
			'import { obj } from "pkg-g";',
			'import { objFromH, importH, requireH } from "pkg-p";',
			"export const direct = obj;",
			"export const directH = objFromH;",
			'export function importG() { return import("pkg-g"); }',
			'export function requireG() { return require("pkg-g"); }',
			"export { importH, requireH };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": heldEntry(
			fixtureId,
			[
				'import { obj } from "./node_modules/pkg-g/index.ts";',
				'import { obj as objH } from "./node_modules/pkg-h/index.ts";',
				"export const direct = obj;",
				"export const directH = objH;",
				'export function requireTarget() { return require("./node_modules/pkg-g/index.ts"); }',
				'export function requireH() { return require("./node_modules/pkg-h/index.ts"); }',
			],
			"direct, directH, requireTarget, requireH",
		),
	};
}

/** Call the function that `mod` exports as `name`, an `import()`, and await it: the module it got. */
async function callImport(mod: Record<string, unknown>, name: string): Promise<Record<string, unknown>> {
	const reach = mod[name];
	assert(typeof reach === "function", `the entry exports no ${name}`);
	const got: unknown = await reach();
	assert(isRecord(got), `${name}() got no module`);
	return got;
}

/**
 * Host code's `import()` of `file` by its absolute path, from this test file:
 * a reach from code that no load owns, as {@link hostRequire} is.
 */
async function hostImport(file: string): Promise<Record<string, unknown>> {
	// A fixture path chosen at run time, and the loading boundary under test.
	const got: unknown = await import(file);
	assert(isRecord(got), `host code's import() of ${path.basename(file)} got no module`);
	return got;
}

/**
 * pkg-f/index.ts, an ES module under test that index.ts reaches only by
 * package name, and only in functions that it calls after its load returned:
 * index.ts imports pkg-p, pkg-p re-exports pkg-q, and pkg-q exports
 * importTarget, its `import("pkg-f")`, and requireTarget, its Bun
 * `require("pkg-f")`, which the entry re-exports. Both name the file by a
 * literal, so that index.ts's walk holds the file and counts it as a package
 * dependency, no tag rule reaches pkg-q or pkg-f, and index.ts's load does
 * not evaluate the file. second.ts imports the file by the relative path
 * "./node_modules/pkg-f/index.ts", so that its walk counts the file as the
 * extension's own and its load tags it, publishes the file's object and
 * requireTarget, its own require of the file, and holds ({@link heldEntry}).
 * With `importsD`, pkg-f/index.ts imports pkg-d/index.ts, an ES module that
 * logs under `<fixtureId>.d`, by package name and exports its object as dObj;
 * pkg-q imports pkg-d too, so that index.ts's load evaluates pkg-d by its
 * plain path, and index.ts exports that object as directD; second.ts
 * publishes the pkg-d object of its pkg-f as directD.
 */
function lateReachPackageDependencyFiles(fixtureId: string, importsD: boolean): Record<string, string> {
	const fromQ = importsD ? "objFromD, importTarget, requireTarget" : "importTarget, requireTarget";
	return {
		"package.json": rootPackageJson("late-reach-package-dependency"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": importsD
			? [
					'import { obj as d } from "pkg-d";',
					recordEvaluation(fixtureId),
					"export const obj = { evaluatedAs: import.meta.url };",
					"export const dObj = d;",
				].join("\n")
			: esmFileUnderTest(fixtureId),
		...(importsD
			? {
					"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
					"node_modules/pkg-d/index.ts": esmFileUnderTest(`${fixtureId}.d`),
				}
			: {}),
		"node_modules/pkg-p/package.json": packageJson("pkg-p", { ".": "./index.ts" }),
		"node_modules/pkg-p/index.ts": `export { ${fromQ} } from "pkg-q";`,
		"node_modules/pkg-q/package.json": packageJson("pkg-q", { ".": "./index.ts" }),
		"node_modules/pkg-q/index.ts": [
			...(importsD ? ['import { obj as d } from "pkg-d";', "export const objFromD = d;"] : []),
			'export function importTarget() { return import("pkg-f"); }',
			'export function requireTarget() { return require("pkg-f"); }',
		].join("\n"),
		"index.ts": [
			`import { ${fromQ} } from "pkg-p";`,
			...(importsD ? ["export const directD = objFromD;"] : []),
			"export { importTarget, requireTarget };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": heldEntry(
			fixtureId,
			[
				`import { ${importsD ? "obj, dObj" : "obj"} } from "./node_modules/pkg-f/index.ts";`,
				"export const direct = obj;",
				...(importsD ? ["export const directD = dObj;"] : []),
				'export function requireTarget() { return require("./node_modules/pkg-f/index.ts"); }',
			],
			importsD ? "direct, directD, requireTarget" : "direct, requireTarget",
		),
	};
}

/** index.ts's reaches of pkg-f/index.ts in a row of {@link lateReachPackageDependencyFiles}, by pkg-q's import() and require. */
interface LateReaches {
	/** The first ones, while second.ts's load, which tags the file, holds. */
	readonly importedDuring: Record<string, unknown>;
	readonly requiredDuring: Record<string, unknown>;
	/** The ones after second.ts's load settled. */
	readonly importedAfter: Record<string, unknown>;
	readonly requiredAfter: Record<string, unknown>;
}

/**
 * The checks of index.ts's load in a row of
 * {@link lateReachPackageDependencyFiles}, whose walk counts pkg-f/index.ts
 * as a package dependency: every reach of the file gets one record, the
 * load's own, never `tagged`, second.ts's object of it, and the load and its
 * reaches evaluate the file once at most (`evaluated`).
 */
function expectLateReachOwnRecord(
	reaches: LateReaches,
	evaluated: readonly string[],
	tagged: unknown,
	observed: string,
): void {
	const { oneRecord, ownedRecord } = OVERLAP_PROMISES;
	const { importedDuring, requiredDuring, importedAfter, requiredAfter } = reaches;
	expect(
		importedDuring.obj,
		`${oneRecord}: index.ts's load first reached pkg-f/index.ts while second.ts's load, which tags it, held, and pkg-q's import("pkg-f") got second.ts's object instead of its own load's record; ${observed}`,
	).not.toBe(tagged);
	expect(
		requiredDuring.obj,
		`${ownedRecord}: pkg-q's require("pkg-f") in index.ts's load got second.ts's object instead of its own load's record; ${observed}`,
	).not.toBe(tagged);
	expect(
		requiredDuring.obj,
		`${oneRecord}: pkg-q's require("pkg-f") in index.ts's load got another pkg-f/index.ts object than its import("pkg-f"); ${observed}`,
	).toBe(importedDuring.obj);
	expect(
		importedAfter.obj === importedDuring.obj && requiredAfter.obj === importedDuring.obj,
		`${oneRecord}: after second.ts's load settled, pkg-q's import("pkg-f") or require("pkg-f") in index.ts's load got another pkg-f/index.ts object than its first import(); ${observed}`,
	).toBe(true);
	expect(
		evaluated.length,
		`${oneRecord}: index.ts's load and its reaches of pkg-f/index.ts evaluated the file more than once; ${observed}`,
	).toBeLessThanOrEqual(1);
}

/**
 * pkg-m/index.ts, an ES module that imports pkg-f/index.ts, the ES module
 * under test, by package name, and that two `reload: false` loads reach as a
 * package dependency in separate records. index.ts reaches pkg-f only by package name, so that its
 * walk counts the file as a package dependency: by a static import when
 * `directFirst`, else by importF, its `import("pkg-f")`; and it reaches pkg-m
 * by importM, its `import("pkg-m")`. It calls neither during its load.
 * second.ts imports pkg-f by the relative path "./node_modules/pkg-f/index.ts",
 * so that its walk counts the file as the extension's own, and pkg-m by
 * package name; it exports pkg-f's object as each import got it, as direct
 * and viaM.
 */
function sharedPackageDependencyFiles(fixtureId: string, directFirst: boolean): Record<string, string> {
	return {
		"package.json": rootPackageJson("shared-package-dependency"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": esmFileUnderTest(fixtureId),
		"node_modules/pkg-m/package.json": packageJson("pkg-m", { ".": "./index.ts" }),
		"node_modules/pkg-m/index.ts": [
			'import { obj } from "pkg-f";',
			"export const objFromF = obj;",
			"export const moduleObj = {};",
		].join("\n"),
		"index.ts": [
			...(directFirst
				? ['import { obj } from "pkg-f";', "export const direct = obj;"]
				: ['export function importF() { return import("pkg-f"); }']),
			'export function importM() { return import("pkg-m"); }',
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": [
			'import { obj } from "./node_modules/pkg-f/index.ts";',
			'import { objFromF, moduleObj } from "pkg-m";',
			"export const direct = obj;",
			"export const viaM = objFromF;",
			"export const mObj = moduleObj;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * The files of {@link sharedPackageDependencyFiles}, with index.ts's static
 * import of pkg-f, and held.ts, an entry that imports pkg-f/index.ts by the
 * relative path "./node_modules/pkg-f/index.ts", so that its walk counts the
 * file as the extension's own and its load tags it. held.ts publishes pkg-f's
 * object, as `direct`, and requireTarget, its own require of the file, and
 * holds ({@link heldEntry}).
 */
function heldSharedPackageDependencyFiles(fixtureId: string): Record<string, string> {
	return {
		...sharedPackageDependencyFiles(fixtureId, true),
		"held.ts": heldEntryImporting(fixtureId, "./node_modules/pkg-f/index.ts"),
	};
}

/** The first three steps of a row of {@link sharedPackageDependencyFiles}, with the evaluations of pkg-f/index.ts that each made. */
interface SharedModuleSteps {
	/** index.ts's load, which tags pkg-f/index.ts. */
	readonly first: Record<string, unknown>;
	readonly byFirst: readonly string[];
	/** Host code's import() of pkg-m, which takes pkg-f's plain path. */
	readonly byHostShared: readonly string[];
	/** second.ts's reload: false load, whose walk first counts pkg-f as the extension's own. */
	readonly second: Record<string, unknown>;
	readonly bySecond: readonly string[];
}

/**
 * The checks of the first three steps of a row of
 * {@link sharedPackageDependencyFiles}: index.ts's load evaluates pkg-f once;
 * host code's import() of pkg-m adds its plain evaluation; second.ts's load
 * evaluates its own record once, gets an object that is not index.ts's load's,
 * and gets that one object through pkg-m too.
 */
function expectSharedModuleSteps(steps: SharedModuleSteps, observed: string): void {
	const { oneRecord, taggedOnce, noThirdRecord } = OVERLAP_PROMISES;
	const { first, byFirst, byHostShared, second, bySecond } = steps;
	expect(
		byFirst,
		`${taggedOnce}: index.ts's load, which tags pkg-f/index.ts, must evaluate it once, for its own record; ${observed}`,
	).toHaveLength(1);
	expect(
		byHostShared.length,
		`${noThirdRecord}: host code's import() of pkg-m may evaluate pkg-f/index.ts once at most, for its plain-path record; ${observed}`,
	).toBeLessThanOrEqual(1);
	expect(
		second.direct,
		`${oneRecord}: second.ts's reload: false load got index.ts's load's pkg-f/index.ts object; ${observed}`,
	).not.toBe(first.direct);
	expect(
		bySecond,
		`${oneRecord}: second.ts's context evaluates pkg-f/index.ts once, independently of the plain record; ${observed}`,
	).toHaveLength(1);
	expect(
		second.viaM,
		`${oneRecord}: second.ts's contextual pkg-m import got another F object than its direct relative import; ${observed}`,
	).toBe(second.direct);
}

/**
 * c.cjs, a CommonJS file under test that host code requires natively before
 * any load's graph holds it, so that no hook serves that require. second.ts
 * imports it by a relative path, so that its walk counts it as the
 * extension's own and its load tags it; it publishes its object and
 * requireTarget, its own require of it, and holds ({@link heldEntry}).
 */
function nativeFirstCommonJsFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("native-first-commonjs"),
		"c.cjs": commonJsFileUnderTest(fixtureId),
		"second.ts": heldEntry(
			fixtureId,
			[
				'import c from "./c.cjs";',
				"export const direct = c.obj;",
				'export function requireTarget() { return require("./c.cjs"); }',
			],
			"direct, requireTarget",
		),
	};
}

/** How pkg-m of {@link heldSharedModuleFiles} reaches pkg-f/index.ts. */
type SharedModuleKind = "import" | "createRequire" | "commonJs";

/**
 * pkg-f/index.ts, an ES module under test, and pkg-m, a package that reaches
 * it by package name. second.ts, which a `reload: false` load imports,
 * imports pkg-f/index.ts by the relative path "./node_modules/pkg-f/index.ts",
 * so that its walk counts the file as the extension's own, and exports
 * importShared, which gives pkg-m's module. index.ts imports pkg-f and pkg-m
 * by package name, so that its walk counts both as package dependencies and
 * its load tags both; it publishes pkg-f's object as its own import and as
 * pkg-m got it, and holds ({@link heldEntry}). By `kind`:
 * - "import": pkg-m is an ES module that imports pkg-f, exports its object as
 *   objFromF, and exports requireF, its Bun `require("pkg-f")`; second.ts
 *   reaches pkg-m only by an `import()` in importShared.
 * - "createRequire": as "import", but requireF is its
 *   `createRequire(import.meta.url)("pkg-f")`, and second.ts imports pkg-m
 *   statically.
 * - "commonJs": pkg-m is a CommonJS package that requires pkg-f at its top
 *   level, exports its object as objFromF, and exports requireF, its
 *   `require("pkg-f")`; second.ts reaches pkg-m only by an `import()` in
 *   importShared.
 */
function heldSharedModuleFiles(fixtureId: string, kind: SharedModuleKind): Record<string, string> {
	const sharedModule: Record<string, string> =
		kind === "commonJs"
			? {
					"node_modules/pkg-m/package.json": commonJsPackageJson("pkg-m"),
					"node_modules/pkg-m/index.cjs": [
						'const f = require("pkg-f");',
						'module.exports = { objFromF: f.obj, requireF: () => require("pkg-f") };',
					].join("\n"),
				}
			: {
					"node_modules/pkg-m/package.json": packageJson("pkg-m", { ".": "./index.ts" }),
					"node_modules/pkg-m/index.ts": [
						...(kind === "createRequire" ? ['import { createRequire } from "node:module";'] : []),
						'import { obj } from "pkg-f";',
						"export const objFromF = obj;",
						kind === "createRequire"
							? 'export function requireF() { return createRequire(import.meta.url)("pkg-f"); }'
							: 'export function requireF() { return require("pkg-f"); }',
					].join("\n"),
				};
	return {
		"package.json": rootPackageJson("held-shared-module"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": esmFileUnderTest(fixtureId),
		...sharedModule,
		"index.ts": heldEntry(
			fixtureId,
			[
				'import { obj } from "pkg-f";',
				'import { objFromF } from "pkg-m";',
				"export const direct = obj;",
				"export const viaShared = objFromF;",
			],
			"direct, viaShared",
		),
		"second.ts": [
			'import { obj } from "./node_modules/pkg-f/index.ts";',
			...(kind === "createRequire"
				? ['import * as shared from "pkg-m";', "export function importShared() { return shared; }"]
				: ['export function importShared() { return import("pkg-m"); }']),
			"export const direct = obj;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * pkg-f/index.ts, an ES module that host code imports natively before any
 * load's graph holds it, imports g.ts, the ES module under test, by the
 * relative path "./g.ts", exports its object as objFromG, and exports
 * requireG, its Bun `require("./g.ts")`. index.ts, which a `reload: false`
 * load imports, imports pkg-f by package name, so that its walk counts
 * pkg-f/index.ts as a package dependency, and g.ts by the relative path
 * "./node_modules/pkg-f/g.ts", so that its walk counts g.ts as the
 * extension's own; it exports g.ts's object as its own import got it and as
 * pkg-f's import got it, and requireG. second.ts imports g.ts by a relative
 * path, so that its load tags it, publishes its object, and holds
 * ({@link heldEntry}).
 */
function nativeSharedRecordFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("native-shared-record"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": [
			'import { obj } from "./g.ts";',
			"export const objFromG = obj;",
			'export function requireG() { return require("./g.ts"); }',
		].join("\n"),
		"node_modules/pkg-f/g.ts": esmFileUnderTest(fixtureId),
		"index.ts": [
			'import { objFromG, requireG } from "pkg-f";',
			'import { obj } from "./node_modules/pkg-f/g.ts";',
			"export const direct = obj;",
			"export const viaF = objFromG;",
			"export { requireG };",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"second.ts": heldEntry(
			fixtureId,
			['import { obj } from "./node_modules/pkg-f/g.ts";', "export const direct = obj;"],
			"direct",
		),
	};
}

/**
 * node_modules/dual/shared.js, a script under test with no import or export
 * declaration, no global require() call and no exports member, which a walk
 * classes by the edge that reaches it. dual has no "type", and its "module"
 * entry, esm.js, imports shared.js by the relative path "./shared.js".
 * esm-user.ts imports "dual", so that its walk reaches esm.js on the
 * package's ESM branch and classes shared.js as an ES module. cjs-user.ts
 * imports "dual/shared.js", which is not that entry, and helper.cjs, which
 * requires "dual/shared.js", so that its walk classes shared.js as CommonJS.
 * Both walks count the file as a package dependency, and a tagged load of
 * either entry tags it. shared.js exports nothing: it logs "commonjs
 * context" when the loader's CommonJS evaluator runs it, and "es record"
 * when Bun's module loader does. esm-user.ts exports the module of shared.js
 * as esm.js's import got it, as `imported`; cjs-user.ts exports it as its
 * import got it, as `imported`, and as helper.cjs's require got it, as
 * `required`. With `heldCommonJsUser`, cjs-user.ts publishes both and holds
 * ({@link heldEntry}). With `esmUserRequires`, esm-user.ts exports
 * requireShared, its Bun `require("dual/shared.js")`, which leaves its
 * walk's class of shared.js as esm.js's import set it.
 *
 * Bun runs only the first registered load hook whose filter matches a path,
 * the hooks stay for the process, and each filter matches exact real paths.
 * Each row writes its own fixture with {@link writePackage}, which makes a
 * new directory, so no hook of an earlier row matches its files, and the
 * row's first walk registers the first hook for its shared.js.
 */
function splitKindFiles(
	fixtureId: string,
	options: { readonly heldCommonJsUser?: boolean; readonly esmUserRequires?: boolean } = {},
): Record<string, string> {
	const commonJsUserLines = [
		'import * as shared from "dual/shared.js";',
		'import helper from "./helper.cjs";',
		"export const imported = shared;",
		"export const required = helper.shared;",
	];
	return {
		"package.json": rootPackageJson("split-kind"),
		"node_modules/dual/package.json": JSON.stringify({ name: "dual", version: "1.0.0", module: "./esm.js" }),
		"node_modules/dual/esm.js": ['import * as shared from "./shared.js";', "export { shared };"].join("\n"),
		"node_modules/dual/shared.js": recordEvaluation(
			fixtureId,
			'typeof arguments === "object" ? "commonjs context" : "es record"',
		),
		"helper.cjs": 'exports.shared = require("dual/shared.js");',
		"esm-user.ts": [
			'import { shared } from "dual";',
			"export const imported = shared;",
			...(options.esmUserRequires ? ['export function requireShared() { return require("dual/shared.js"); }'] : []),
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"cjs-user.ts": options.heldCommonJsUser
			? heldEntry(fixtureId, commonJsUserLines, "imported, required")
			: [...commonJsUserLines, ENTRY_DEFAULT_EXPORT].join("\n"),
	};
}

/**
 * The record of shared.js ({@link splitKindFiles}) behind a module that a
 * reach got: the `module.exports` of a CommonJS context, which the namespace
 * of its object module holds as its default; else the module itself, the
 * namespace of an ES record, which a `require` of that record gives too.
 */
function sharedRecord(got: unknown): unknown {
	return isRecord(got) && "default" in got ? got.default : got;
}

/** The kind of record behind a module that a reach got: a CommonJS object module holds the context's module.exports as its default ({@link sharedRecord}). */
function recordKind(got: Record<string, unknown>): string {
	return "default" in got ? "a CommonJS context's record" : "an ES record";
}

/**
 * node_modules/pkg-k/index.js, an extension's entry under test whose own
 * facts make it CommonJS: its package has "type": "commonjs". It has no
 * import or export declaration, no global require() call and no exports
 * member, and logs "commonjs context" or "es record" as shared.js does
 * ({@link splitKindFiles}). A walk classes its own entry as an ES module
 * unless the entry's extension is .cjs or .cts, so the walk of the file's own
 * load classes it as an ES module; a walk that reaches it as any other file
 * classes it by its package's "type". user.ts, another extension's entry,
 * imports it by the package name "pkg-k" and imports helper.cjs, which
 * requires "pkg-k", so that user.ts's walk classes the file as CommonJS and
 * its load tags it. Both walks count the file as a package dependency.
 * user.ts exports the module of the file as its import got it, as
 * `imported`, and as helper.cjs's require got it, as `required`.
 */
function commonJsTypeEntryFiles(fixtureId: string): Record<string, string> {
	return {
		"package.json": rootPackageJson("commonjs-type-entry"),
		"node_modules/pkg-k/package.json": JSON.stringify({
			name: "pkg-k",
			version: "1.0.0",
			type: "commonjs",
			main: "index.js",
		}),
		"node_modules/pkg-k/index.js": recordEvaluation(
			fixtureId,
			'typeof arguments === "object" ? "commonjs context" : "es record"',
		),
		"helper.cjs": 'exports.k = require("pkg-k");',
		"user.ts": [
			'import * as k from "pkg-k";',
			'import helper from "./helper.cjs";',
			"export const imported = k;",
			"export const required = helper.k;",
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * Load the two extensions of {@link commonJsTypeEntryFiles}, each tagged:
 * pkg-k/index.js as its own entry first when `entryLoadFirst`, so that its
 * walk registers the first hook for the file, else user.ts first. Each load
 * must load and evaluate the file once, user.ts's load must get one record of
 * it through its import and helper.cjs's require, and neither load may get
 * the other's record.
 */
async function expectCommonJsTypeEntryLoads(fixtureId: string, entryLoadFirst: boolean): Promise<void> {
	const { oneRecord, taggedOnce } = OVERLAP_PROMISES;
	const dir = await fs.realpath(await writePackage(commonJsTypeEntryFiles(fixtureId)));
	const entry = path.join(dir, "node_modules/pkg-k/index.js");
	const user = path.join(dir, "user.ts");
	const start = evaluations(fixtureId).length;
	const load = (file: string) =>
		counting(fixtureId, () =>
			loadRecord(file).then(
				mod => ({ mod, error: undefined }),
				(error: unknown) => ({ mod: undefined, error }),
			),
		);

	// The first load's walk registers the first hook for pkg-k/index.js: an ES module hook from the entry's own walk, a CommonJS hook from user.ts's.
	const first = await load(entryLoadFirst ? entry : user);
	const second = await load(entryLoadFirst ? user : entry);
	const [byEntry, byUser] = entryLoadFirst ? [first, second] : [second, first];
	expect(
		byEntry.result.error === undefined ? "loaded" : String(byEntry.result.error),
		`${oneRecord}: pkg-k/index.js's own tagged load, whose walk classes its entry as an ES module, must load, so that its reach of the file gets a record; evaluations of pkg-k/index.js: ${JSON.stringify(evaluations(fixtureId).slice(start))}`,
	).toBe("loaded");
	expect(
		byUser.result.error === undefined ? "loaded" : String(byUser.result.error),
		`${oneRecord}: user.ts's tagged load, whose walk classes pkg-k/index.js as CommonJS, must load, so that its reaches of the file get a record; evaluations of pkg-k/index.js: ${JSON.stringify(evaluations(fixtureId).slice(start))}`,
	).toBe("loaded");
	const entryModule = byEntry.result.mod;
	const userModule = byUser.result.mod;
	assert(entryModule && userModule, `${oneRecord}: a load returned no module`);

	const all = evaluations(fixtureId).slice(start);
	const entryRecord = sharedRecord(entryModule);
	const importRecord = sharedRecord(userModule.imported);
	const requireRecord = sharedRecord(userModule.required);
	const observed = `user.ts's import of pkg-k/index.js got ${observedObject(importRecord, { "the entry's own load's record": entryRecord })} and helper.cjs's require ${observedObject(requireRecord, { "the record of user.ts's import": importRecord, "the entry's own load's record": entryRecord })}; evaluations of pkg-k/index.js by its own load: ${JSON.stringify(byEntry.added)}, by user.ts's load: ${JSON.stringify(byUser.added)}`;
	expect(
		byEntry.added,
		`${taggedOnce}: pkg-k/index.js's own load, which tags its entry, must evaluate it once; ${observed}`,
	).toHaveLength(1);
	expect(
		byUser.added,
		`${taggedOnce}: user.ts's load, which tags pkg-k/index.js, must evaluate it once, for its own record; ${observed}`,
	).toHaveLength(1);
	expect(
		requireRecord,
		`${oneRecord}: in user.ts's load, helper.cjs's require of pkg-k/index.js got another record than the load's tagged import of it; ${observed}`,
	).toBe(importRecord);
	expect(
		importRecord,
		`${oneRecord}: user.ts's load got the record of pkg-k/index.js's own load instead of its own; ${observed}`,
	).not.toBe(entryRecord);
	expect(
		all,
		`${taggedOnce}: the two tagged loads must evaluate pkg-k/index.js once each, and no other reach may evaluate it; ${observed}`,
	).toHaveLength(2);
}

/**
 * The files of {@link splitKindFiles}, and three more extensions' entries, for
 * a file of a package with no "type" that two `reload: false` walks give two
 * kinds while neither load writes its plain path. esm-own-user.ts imports
 * "dual", so that its walk reaches esm.js on the package's ESM branch, whose
 * import of "./shared.js" classes shared.js as an ES module, and imports
 * shared.js by the relative path "./node_modules/dual/shared.js", so that its
 * walk counts the file as the extension's own. That relative import alone
 * would class the file as CommonJS, as it is not the package's "module"
 * entry, but a walk that meets both kinds keeps the ES module kind of a file
 * on a package's ESM branch. cjs-reach-user.ts imports "dual/shared.js" and
 * helper.cjs, as cjs-user.ts does, so that its walk classes shared.js as
 * CommonJS and counts it as a package dependency. Each of the two exports the
 * module of shared.js as its static import got it, as `imported`, and
 * importShared and requireShared, its `import()` and its own `require` of the
 * file, which reach it again each time they are called; esm-own-user.ts
 * exports the module as dual's esm.js got it too, as `viaDual`, and
 * cjs-reach-user.ts as helper.cjs's require got it, as `required`. tagger.ts
 * reaches no file of dual: it exports its own `import.meta.url`, which carries
 * the `?mtime=` tag of a tagged load of it.
 */
function splitKindOwnFiles(fixtureId: string): Record<string, string> {
	return {
		...splitKindFiles(fixtureId),
		"esm-own-user.ts": [
			'import { shared as fromDual } from "dual";',
			'import * as shared from "./node_modules/dual/shared.js";',
			"export const imported = shared;",
			"export const viaDual = fromDual;",
			'export function importShared() { return import("./node_modules/dual/shared.js"); }',
			'export function requireShared() { return require("./node_modules/dual/shared.js"); }',
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"cjs-reach-user.ts": [
			'import * as shared from "dual/shared.js";',
			'import helper from "./helper.cjs";',
			"export const imported = shared;",
			"export const required = helper.shared;",
			'export function importShared() { return import("dual/shared.js"); }',
			'export function requireShared() { return require("dual/shared.js"); }',
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
		"tagger.ts": ["export const url = import.meta.url;", ENTRY_DEFAULT_EXPORT].join("\n"),
	};
}

/**
 * The files of {@link splitKindOwnFiles}, and held.ts, an entry that imports
 * esm-own-user.ts by a relative path, so that its walk reaches shared.js
 * through esm-own-user.ts's reaches, classes it as an ES module and counts it
 * as the extension's own, as esm-own-user.ts's walk does, and its load tags
 * esm-own-user.ts and every file that it reaches. held.ts publishes the
 * module of shared.js as esm-own-user.ts's static import got it in that load,
 * as `imported`, and as dual's esm.js got it, as `viaDual`, and
 * esm-own-user.ts's importShared and requireShared, and holds
 * ({@link heldEntry}).
 */
function heldSplitKindOwnFiles(fixtureId: string): Record<string, string> {
	return {
		...splitKindOwnFiles(fixtureId),
		"held.ts": heldEntry(
			fixtureId,
			[
				'import * as user from "./esm-own-user.ts";',
				"export const imported = user.imported;",
				"export const viaDual = user.viaDual;",
				"export const importShared = user.importShared;",
				"export const requireShared = user.requireShared;",
			],
			"imported, viaDual, importShared, requireShared",
		),
	};
}

/** The CommonJS `module.exports` of the shared.js of {@link primitiveSplitKindOwnFiles}, a primitive. */
const PRIMITIVE_MODULE_EXPORTS = "shared.js primitive";

/**
 * The files of {@link splitKindOwnFiles}, with a shared.js whose CommonJS
 * `module.exports` is {@link PRIMITIVE_MODULE_EXPORTS}, a string: in a
 * CommonJS context, whose wrapper passes `module` as its third argument, the
 * file assigns it to `arguments[2].exports`; as an ES record, where no
 * `arguments` is defined, it assigns nothing and exports nothing. The
 * assignment is neither an `exports` nor a `module.exports` reference, so a
 * walk still classes the file by the edge that reaches it, as it classes the
 * shared.js of {@link splitKindFiles}, and the file logs each evaluation as
 * that one does.
 */
function primitiveSplitKindOwnFiles(fixtureId: string): Record<string, string> {
	return {
		...splitKindOwnFiles(fixtureId),
		"node_modules/dual/shared.js": [
			recordEvaluation(fixtureId, 'typeof arguments === "object" ? "commonjs context" : "es record"'),
			`if (typeof arguments === "object") arguments[2].exports = ${JSON.stringify(PRIMITIVE_MODULE_EXPORTS)};`,
		].join("\n"),
	};
}

/**
 * The files of {@link heldSplitKindOwnFiles}, and esm-package-user.ts, an
 * extension's entry that imports shared.js by the package path
 * "dual/shared.js" and exports its module as that import got it, as
 * `imported`, and importShared and requireShared, its `import()` and its own
 * `require` of "dual/shared.js". It also exports importDual, an `import("dual")`
 * that no row calls: its walk reaches dual's esm.js through it, on the
 * package's ESM branch, whose import of "./shared.js" carries the ES module
 * kind. The import of "dual/shared.js" alone would class shared.js as
 * CommonJS, as it is not the package's "module" entry, but a walk that meets
 * both kinds keeps the ES module kind of a file on a package's ESM branch, as
 * esm-own-user.ts's walk does. Every edge of the walk to shared.js names a
 * package, so the walk counts the file as a package dependency, and a
 * `reload: false` load's rewrite writes the file's plain path in its import;
 * while the file's kind is open and its plain path keeps host code's
 * CommonJS record (keptCommonJsPlainPaths), it writes the file's marked key.
 * The load reaches no file of dual but shared.js, as no row calls importDual.
 */
function heldSplitKindPackagePathFiles(fixtureId: string): Record<string, string> {
	return {
		...heldSplitKindOwnFiles(fixtureId),
		"esm-package-user.ts": [
			'import * as shared from "dual/shared.js";',
			"export const imported = shared;",
			'export function importDual() { return import("dual"); }',
			'export function importShared() { return import("dual/shared.js"); }',
			'export function requireShared() { return require("dual/shared.js"); }',
			ENTRY_DEFAULT_EXPORT,
		].join("\n"),
	};
}

/**
 * The first version of pkg-v/index.js ({@link editedPackageFiles}), CommonJS
 * by its own `module.exports` in a package with no "type": it logs each
 * evaluation as "v1" and exports an object it allocates and its version.
 */
function editedPackageFileV1(fixtureId: string): string {
	return [recordEvaluation(fixtureId, '"v1"'), 'module.exports = { obj: {}, version: "v1" };'].join("\n");
}

/**
 * The second version of pkg-v/index.js ({@link editedPackageFiles}), an ES
 * module by its own import of the package pkg-dep and its exports: it logs
 * each evaluation as "v2" and exports an object it allocates and its version.
 */
function editedPackageFileV2(fixtureId: string): string {
	return [
		'import { depValue } from "pkg-dep";',
		recordEvaluation(fixtureId, '"v2"'),
		"export const obj = { depValue };",
		'export const version = "v2";',
	].join("\n");
}

/**
 * pkg-v/index.js, the file under test, in a package with no "type", whose
 * kind its own text decides: CommonJS in its first version
 * ({@link editedPackageFileV1}), an ES module after an edit
 * ({@link editedPackageFileV2}); pkg-dep, the package that the second
 * version imports, is an ES module. cjs-user.ts and pkg-user.ts reach the
 * file by the package name "pkg-v", so that their walks count it as a
 * package dependency; own-user.ts reaches it by the relative path
 * "./node_modules/pkg-v/index.js", so that its walk counts it as the
 * extension's own. Each entry exports the file's object and version as its
 * static import got them, as `direct` and `directVersion`, and importTarget
 * and requireTarget, its `import()` and its own `require` of the file.
 */
function editedPackageFiles(fixtureId: string): Record<string, string> {
	const entry = (specifier: string): string =>
		[
			`import { obj, version } from ${JSON.stringify(specifier)};`,
			"export const direct = obj;",
			"export const directVersion = version;",
			`export function importTarget() { return import(${JSON.stringify(specifier)}); }`,
			`export function requireTarget() { return require(${JSON.stringify(specifier)}); }`,
			ENTRY_DEFAULT_EXPORT,
		].join("\n");
	return {
		"package.json": rootPackageJson("edited-package-file"),
		"node_modules/pkg-v/package.json": JSON.stringify({ name: "pkg-v", version: "1.0.0", main: "index.js" }),
		"node_modules/pkg-v/index.js": editedPackageFileV1(fixtureId),
		"node_modules/pkg-dep/package.json": packageJson("pkg-dep", { ".": "./index.js" }),
		"node_modules/pkg-dep/index.js": 'export const depValue = "dep";',
		"cjs-user.ts": entry("pkg-v"),
		"own-user.ts": entry("./node_modules/pkg-v/index.js"),
		"pkg-user.ts": entry("pkg-v"),
	};
}

/**
 * The edited version of the shared.js of {@link editedSplitKindFiles}, an ES
 * module by its own import of the package pkg-dep and its exports: it logs
 * each evaluation as "v2" and its `import.meta.url`, which carries the
 * `?mtime=` tag of a tagged load of it, and exports an object it allocates,
 * its version and that URL.
 */
function editedSharedFileV2(fixtureId: string): string {
	return [
		'import { depValue } from "pkg-dep";',
		recordEvaluation(fixtureId, '"v2 " + import.meta.url'),
		"export const obj = { depValue };",
		'export const version = "v2";',
		"export const url = import.meta.url;",
	].join("\n");
}

/**
 * The files of {@link heldSplitKindPackagePathFiles}, and pkg-dep, an ES
 * module package that the edited version of shared.js
 * ({@link editedSharedFileV2}) imports by its package name. shared.js's first
 * version is that of {@link splitKindFiles}, whose kind is open; the edited
 * one's own syntax makes it an ES module. The row of this fixture loads no
 * held.ts and calls no importDual.
 */
function editedSplitKindFiles(fixtureId: string): Record<string, string> {
	return {
		...heldSplitKindPackagePathFiles(fixtureId),
		"node_modules/pkg-dep/package.json": packageJson("pkg-dep", { ".": "./index.js" }),
		"node_modules/pkg-dep/index.js": 'export const depValue = "dep";',
	};
}

/**
 * A version of an ESM file under test ({@link esmFileUnderTest}) that also
 * exports its obj as its default export, with `hasDefault`.
 */
function esmFileWithDefault(fixtureId: string, version: string, hasDefault: boolean): string {
	const file = esmFileUnderTest(fixtureId, version);
	return hasDefault ? `${file}\nexport default obj;` : file;
}

/**
 * Version 1 of an ESM file under test, with its obj as its default export or
 * no default export ({@link esmFileWithDefault}), that then holds at its own
 * top-level await until the test releases it, by the barrier of a
 * {@link heldEntry}: it publishes `{ obj }` first, so that {@link holdLoad}
 * of a load or an import that evaluates it returns once it holds.
 */
function heldTargetFile(fixtureId: string, hasDefault: boolean, publishesOwnRequire = false): string {
	return [
		esmFileWithDefault(fixtureId, "v1", hasDefault),
		...(publishesOwnRequire ? ['function requireTarget() { return require(["./index", "ts"].join(".")); }'] : []),
		"const held = Promise.withResolvers();",
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.release.${fixtureId}`)})] = held.resolve;`,
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.held.${fixtureId}`)})] = { ${publishesOwnRequire ? "obj, requireTarget" : "obj"} };`,
		`globalThis[Symbol.for(${JSON.stringify(`${EVALUATION_LOG}.started.${fixtureId}`)})]();`,
		"await held.promise;",
	].join("\n");
}

/**
 * lib/e.ts, a {@link heldTargetFile} that is the extension's own: index.ts
 * imports it by a relative path, so that a load of index.ts tags it and
 * holds while lib/e.ts waits at its top-level await.
 */
function heldOwnTargetFiles(fixtureId: string, hasDefault: boolean): Record<string, string> {
	return {
		"package.json": rootPackageJson("held-own-target"),
		"lib/e.ts": heldTargetFile(fixtureId, hasDefault),
		"index.ts": ['import "./lib/e.ts";', ENTRY_DEFAULT_EXPORT].join("\n"),
	};
}

/**
 * lib/e.ts, an ESM file under test with its obj as its default export or no
 * default export ({@link esmFileWithDefault}), which index.ts, a
 * {@link heldEntry}, reaches only by the literal import() of importTarget,
 * which it publishes and which only the test calls: while index.ts holds,
 * the load's walk has queued its copy of lib/e.ts for the load's key of the
 * file, and no reach has served that key.
 */
function heldLazyOwnTargetFiles(fixtureId: string, hasDefault: boolean): Record<string, string> {
	return {
		"package.json": rootPackageJson("held-lazy-own-target"),
		"lib/e.ts": esmFileWithDefault(fixtureId, "v1", hasDefault),
		"index.ts": heldEntry(
			fixtureId,
			['export function importTarget() { return import("./lib/e.ts"); }'],
			"importTarget",
		),
	};
}

/**
 * pkg-f/index.ts, a {@link heldTargetFile}, and two entries that reach it:
 * index.ts imports it by package name, so that a `reload: false` load of
 * index.ts counts it as a package dependency, evaluates its plain path and
 * holds while it waits at its top-level await; second.ts, a
 * {@link heldEntry}, reaches it only by a relative import() that it never
 * calls, so that its walk counts the file as the extension's own, and
 * publishes requireTarget, its Bun require of the file by a computed name,
 * before it holds at its own await, which does not wait for the file.
 */
function heldPackageTargetFiles(fixtureId: string, hasDefault: boolean): Record<string, string> {
	return {
		"package.json": rootPackageJson("held-package-target"),
		"node_modules/pkg-f/package.json": packageJson("pkg-f", { ".": "./index.ts" }),
		"node_modules/pkg-f/index.ts": heldTargetFile(fixtureId, hasDefault, true),
		"index.ts": ['import "pkg-f";', ENTRY_DEFAULT_EXPORT].join("\n"),
		"second.ts": heldEntry(
			`${fixtureId}-second`,
			[
				'export function importTarget() { return import("./node_modules/pkg-f/index.ts"); }',
				'const name = ["./node_modules/pkg-f/index", "ts"].join(".");',
				"export function requireTarget() { return require(name); }",
			],
			"requireTarget",
		),
	};
}

/**
 * The outcome of host code's require of the plain path of a
 * {@link heldTargetFile} that host code's native import holds at its
 * top-level await, after an edit gives the file the default export that it
 * had not or takes away the one it had ({@link callOutcome}): the control of
 * a row whose require meets a record that waits, run in a directory that no
 * load includes.
 */
async function nativePendingRequireOutcome(fixtureId: string, hasDefault: boolean): Promise<string> {
	const dir = await fs.realpath(await writePackage(heldOwnTargetFiles(fixtureId, hasDefault)));
	const target = path.join(dir, "lib/e.ts");
	const held = await holdLoad(fixtureId, target, hostImport);
	try {
		await editFile(target, esmFileWithDefault(fixtureId, "v2", !hasDefault));
		return callOutcome(() => hostRequire(target));
	} finally {
		held.release();
		await held.settled;
	}
}

/** What a reach of a file under test got: its module, or what it threw ({@link reachOutcome}). */
interface ReachOutcome {
	readonly mod: Record<string, unknown> | undefined;
	readonly error: unknown;
}

/** Run `reach`, a require or an import() of a file under test, and return what it got or threw, for a row's check to record. */
async function reachOutcome(
	reach: () => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<ReachOutcome> {
	try {
		return { mod: await reach(), error: undefined };
	} catch (error) {
		return { mod: undefined, error };
	}
}

/**
 * What a reach of an {@link esmFileWithDefault} file got, as a row's check
 * compares it: whether it linked, which of the `named` objects its obj and
 * its default export are, and its version.
 */
function reachedExports(outcome: ReachOutcome, named: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const { mod, error } = outcome;
	return {
		outcome: error === undefined ? "linked" : `threw ${String(error)}`,
		obj: mod ? observedObject(mod.obj, named) : "none",
		version: mod?.version,
		default: mod && "default" in mod ? observedObject(mod.default, named) : "no default export",
	};
}

/** What {@link reachedExports} gives for a reach of the record of version 1 whose obj is `recordObject`, with that obj as its default export or none. */
function recordExports(recordObject: string, hasDefault: boolean): Record<string, unknown> {
	return {
		outcome: "linked",
		obj: recordObject,
		version: "v1",
		default: hasDefault ? recordObject : "no default export",
	};
}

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
			const keys = loads.map(mod => codeKey(String(mod.entryUrl)));
			for (const [index, mod] of loads.entries()) {
				const name = entryNames[index];
				expect(
					keys[index]?.rank,
					`${name}'s entry URL carries a numeric load rank: ${String(mod.entryUrl)}`,
				).toMatch(/^\d+$/);
				expect(keys[index]?.family, `${name}'s default entry uses the tagged key family`).toBe("mtime");
				expect(
					added.filter(url => codeKey(url).rank === keys[index]?.rank),
					`expected one evaluation of pkg-a/a.ts under the tag of ${name}'s load. Evaluations in the two loads: ${log}`,
				).toHaveLength(1);
			}
			expect(
				added.filter(url => !keys.some(key => codeKey(url).rank === key.rank)),
				`pkg-s's package-name import "pkg-a/a" made a module record of pkg-a/a.ts under no load's tag. Evaluations in the two loads: ${log}`,
			).toEqual([]);
			for (const moduleUrl of added) {
				expect(codeKey(moduleUrl).family, "Both reaches of the tagged target keep its tagged key family").toBe(
					"mtime",
				);
			}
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
				"package.json": rootPackageJson("package-dependency-file-imports"),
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
				"node_modules/pkg-c/package.json": commonJsPackageJson("pkg-c"),
				"node_modules/pkg-c/index.cjs": [
					recordEvaluation("I14", "__filename"),
					"module.exports = { obj: {} };",
				].join("\n"),
				// An ESM file's require() of a CommonJS package that the entry does not
				// import, whose require("pkg-c") reaches pkg-c. Bun alone would load
				// pkg-l natively, and that require("pkg-c") would carry no load's tag.
				"node_modules/pkg-l/package.json": commonJsPackageJson("pkg-l"),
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
				"node_modules/pkg-c/package.json": commonJsPackageJson("pkg-c"),
				"node_modules/pkg-c/index.cjs": [
					recordEvaluation("I17", "__filename"),
					"module.exports = { obj: {} };",
				].join("\n"),
				"node_modules/pkg-l/package.json": commonJsPackageJson("pkg-l"),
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

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-l\'s require("pkg-c")',
			});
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

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "c.cjs",
				tagged: 'its relative import "./c.cjs"',
				other: 'the entry\'s require("./c.cjs") through its createRequire(import.meta.url)',
			});
		});

		it("evaluates once a CommonJS package that the entry imports and a dependency's ESM dependency requires through its stored createRequire", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-dependency-stored-create-require"),
				...dependencyStoredCreateRequireFiles("I19"),
				"index.ts": DEPENDENCY_STORED_CREATE_REQUIRE_ENTRY,
			});

			const { result: mod, added } = await counting("I19", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-h\'s require("pkg-c") through its stored createRequire(import.meta.url) (pkg-h imported by pkg-p)',
			});
		});

		it("evaluates a CommonJS package once per load when two loads import it and a dependency's ESM dependency requires it through its stored createRequire", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-dependency-stored-create-require"),
				...dependencyStoredCreateRequireFiles("I20"),
				"first.ts": DEPENDENCY_STORED_CREATE_REQUIRE_ENTRY,
				"second.ts": DEPENDENCY_STORED_CREATE_REQUIRE_ENTRY,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I20", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-h\'s require("pkg-c") through its stored createRequire(import.meta.url) (pkg-h imported by pkg-p)',
			});
		});

		it("evaluates a CommonJS package once per load when two loads import it and require, through the entry's stored createRequire, a CommonJS package that requires it", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-stored-create-require-package"),
				...commonJsPackageC("I21"),
				...PACKAGE_L_REQUIRING_C,
				"first.ts": ENTRY_STORED_CREATE_REQUIRE_OF_L,
				"second.ts": ENTRY_STORED_CREATE_REQUIRE_OF_L,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I21", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: "pkg-l's require(\"pkg-c\") (pkg-l required through the entry's stored createRequire(import.meta.url))",
			});
		});

		it("evaluates a CommonJS package once per load when two loads import it and a required package reaches it through a hoisted sibling package", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-hoisted-intermediary"),
				...commonJsPackageC("I22"),
				...HOISTED_INTERMEDIARY_PACKAGES,
				"first.ts": ENTRY_CREATE_REQUIRE_OF_L,
				"second.ts": ENTRY_CREATE_REQUIRE_OF_L,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I22", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-m\'s require("pkg-c") (entry → createRequire(import.meta.url)("pkg-l") → pkg-l → hoisted pkg-m)',
			});
		});

		it("evaluates a CommonJS file once per load when two loads import it and a graph file requires it through a createRequire of another directory", async () => {
			const entrySource = [
				'import c from "./other/c.cjs";',
				'import { viaReq } from "./lib/use.ts";',
				"export const direct = c.obj;",
				"export const viaRequire = viaReq;",
				ENTRY_DEFAULT_EXPORT,
			].join("\n");
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-other-base-create-require"),
				"other/c.cjs": commonJsFileUnderTest("I24"),
				// The base is a file of another directory, so the analysis reads no target for req().
				"lib/use.ts": [
					'import { createRequire } from "node:module";',
					'import * as path from "node:path";',
					'const req = createRequire(path.join(import.meta.dirname, "..", "other", "anchor.js"));',
					'export const viaReq = req("./c.cjs").obj;',
				].join("\n"),
				"first.ts": entrySource,
				"second.ts": entrySource,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I24", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "other/c.cjs",
				tagged: 'the entry\'s relative import "./other/c.cjs"',
				other: 'lib/use.ts\'s req("./c.cjs") through createRequire(<other/anchor.js>)',
			});
		});

		it("evaluates once an ESM file that the entry imports and requires through another graph file's exported require", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-exported-require"),
				...exportedRequireFiles("I25"),
				"index.ts": ENTRY_EXPORTED_REQUIRE_OF_B,
			});

			const { result: mod, added } = await counting("I25", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "lib/b.ts",
				tagged: 'the entry\'s relative import "./lib/b.ts"',
				other: "the entry's helperRequire(\"./b.ts\") through lib/helper.ts's exported require",
			});
		});

		it("evaluates an ESM file once per load when two loads import it and require it through another graph file's exported require", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("two-loads-import-and-exported-require"),
				...exportedRequireFiles("I26"),
				"first.ts": ENTRY_EXPORTED_REQUIRE_OF_B,
				"second.ts": ENTRY_EXPORTED_REQUIRE_OF_B,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: loads, added } = await counting("I26", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);

			expectOneModulePerLoad(added, loads, entryNames, {
				file: "lib/b.ts",
				tagged: 'the entry\'s relative import "./lib/b.ts"',
				other: "the entry's helperRequire(\"./b.ts\") through lib/helper.ts's exported require",
			});
		});

		it("evaluates once an ESM file that the entry imports and other files reach with require.call and require.apply", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-require-call-apply"),
				"b.ts": esmFileUnderTest("I27"),
				"via-call.ts": [
					'import { createRequire } from "node:module";',
					"const require = createRequire(import.meta.url);",
					'export const viaCall = require.call(null, "./b.ts").obj;',
				].join("\n"),
				// Bun's require of an ES module.
				"via-apply.ts": 'export const viaApply = require.apply(null, ["./b.ts"]).obj;',
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { viaCall } from "./via-call.ts";',
					'import { viaApply } from "./via-apply.ts";',
					"export const direct = obj;",
					"export { viaCall, viaApply };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I27", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaCall, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'via-call.ts\'s require.call(null, "./b.ts") through its stored createRequire(import.meta.url)',
			});
			expectOneModule(added, mod.direct, mod.viaApply, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: "via-apply.ts's require.apply(null, [\"./b.ts\"]) through Bun's require of an ES module",
			});
		});

		it("evaluates once an ESM file that the entry imports and another ESM file reaches with import.meta.require", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-import-meta-require"),
				"b.ts": esmFileUnderTest("I28"),
				"c.ts": 'export const objFromB = import.meta.require("./b.ts").obj;',
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { objFromB } from "./c.ts";',
					"export const direct = obj;",
					"export const viaRequire = objFromB;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I28", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'c.ts\'s import.meta.require("./b.ts")',
			});
		});

		it("evaluates once an ESM file that the entry imports and requires through a graph file's re-exported require", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-and-reexported-require"),
				...exportedRequireFiles("I29"),
				"lib/index.ts": 'export { require } from "./helper.ts";',
				"index.ts": [
					'import { obj } from "./lib/b.ts";',
					'import { require as helperRequire } from "./lib/index.ts";',
					'const b = helperRequire("./b.ts");',
					"export const direct = obj;",
					"export const viaRequire = b.obj;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I29", () => loadRecord(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "lib/b.ts",
				tagged: 'the entry\'s relative import "./lib/b.ts"',
				other: "the entry's helperRequire(\"./b.ts\") through lib/index.ts's re-export of lib/helper.ts's require",
			});
		});
	});

	describe("a reload in the same process", () => {
		/**
		 * L1's fixture under `fixtureId`: the entry reaches pkg-a/a.ts by a relative
		 * import and through pkg-b/b's package-name import. Load the entry, edit
		 * pkg-a/a.ts to v2, and load it again; the second load's evaluations are `added`.
		 */
		async function reloadRelativeAndPackageName(fixtureId: string) {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-relative-and-package-name"),
				"node_modules/pkg-a/package.json": packageJson("pkg-a", { "./a": "./a.ts" }),
				"node_modules/pkg-a/a.ts": esmFileUnderTest(fixtureId),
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
			await editFile(path.join(dir, "node_modules", "pkg-a", "a.ts"), esmFileUnderTest(fixtureId, "v2"));
			const { result: second, added } = await counting(fixtureId, () => loadRecord(entry));
			return { first, second, added };
		}

		/**
		 * Each way L1's two loads depart from one pkg-a/a.ts object per load: the
		 * first load reads v1 and the reload the edited v2 with one evaluation; in
		 * each load the relative import (`direct`) and pkg-b/b's package-name import
		 * (`viaB`) share one object; the reload's object is not the first load's.
		 */
		function reloadedRouteDifferences(
			first: Record<string, unknown>,
			second: Record<string, unknown>,
			added: readonly string[],
		): string[] {
			const found: string[] = [];
			const log = JSON.stringify(added);
			if (first.directVersion !== "v1") {
				found.push(`first-load version: the relative import read ${String(first.directVersion)}, not v1`);
			}
			if (second.directVersion !== "v2") {
				found.push(`post-edit version: the relative import read ${String(second.directVersion)}, not v2: ${log}`);
			}
			if (added.length !== 1) {
				found.push(`post-edit evaluations: expected one evaluation of the edited pkg-a/a.ts: ${log}`);
			}
			if (first.viaB !== first.direct) {
				found.push("first-load identity: viaB, the package-name route, is not the relative import's object");
			}
			if (second.viaB !== second.direct) {
				const stale = second.viaB === first.direct ? " but the first load's stale one" : "";
				found.push(
					`post-edit identity: viaB, the package-name route, is not the relative import's object${stale}. Evaluations: ${log}`,
				);
			}
			if (second.direct === first.direct) {
				found.push("reload allocation: the edited reload kept the first load's object");
			}
			return found;
		}

		it("re-evaluates an edited file that a relative import and a package-name import reach", async () => {
			const { first, second, added } = await reloadRelativeAndPackageName("L1");
			expect(first.directVersion).toBe("v1");

			const log = JSON.stringify(added);
			expect(
				second.directVersion,
				`the second load's relative import reads the edited pkg-a/a.ts. Evaluations in the second load: ${log}`,
			).toBe("v2");
			expect(added, `expected one evaluation of the edited pkg-a/a.ts in the second load: ${log}`).toHaveLength(1);
			expect(
				reloadedRouteDifferences(first, second, added),
				"each load's relative and package-name routes share one pkg-a/a.ts object, a new one after the edit",
			).toEqual([]);
		});

		it("rejects a stale package-name route after reload in the L1 identity check (L1-control)", async () => {
			const { first, second, added } = await reloadRelativeAndPackageName("L1-control");
			expect(reloadedRouteDifferences(first, second, added), "The real reload passes the L1 check").toEqual([]);
			expect(
				reloadedRouteDifferences(first, { ...second, viaB: first.direct }, added),
				"A stale post-edit route keeps v2 and one evaluation, and fails only post-edit identity",
			).toEqual([expect.stringContaining("post-edit identity: viaB")]);
			expect(
				reloadedRouteDifferences({ ...first, viaB: {} }, second, added),
				"A split first-load route fails only first-load identity",
			).toEqual([expect.stringContaining("first-load identity: viaB")]);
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

			expectOneEditedModule(added, second, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'helper.cjs\'s require("./b.ts")',
			});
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

			expectOneEditedModule(added, second, {
				file: "b.ts",
				tagged: 'the entry\'s relative import "./b.ts"',
				other: 'c.ts\'s createRequire(import.meta.url)("#b")',
			});
		});

		it("gives the import and a required CommonJS package's require() of an edited CommonJS package the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-commonjs-package-require"),
				...commonJsPackageC("L5"),
				...PACKAGE_L_REQUIRING_C,
				"index.ts": ENTRY_CREATE_REQUIRE_OF_L,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-c", "index.cjs"), commonJsFileUnderTest("L5", "v2"));
			const { result: second, added } = await counting("L5", () => loadRecord(entry));

			expectOneEditedModule(added, second, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-l\'s require("pkg-c")',
			});
		});

		it("gives the import and a dependency's ESM dependency's stored-createRequire require() of an edited CommonJS package the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-dependency-stored-create-require"),
				...dependencyStoredCreateRequireFiles("L6"),
				"index.ts": DEPENDENCY_STORED_CREATE_REQUIRE_ENTRY,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-c", "index.cjs"), commonJsFileUnderTest("L6", "v2"));
			const { result: second, added } = await counting("L6", () => loadRecord(entry));

			expectOneEditedModule(added, second, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-h\'s require("pkg-c") through its stored createRequire(import.meta.url) (pkg-h imported by pkg-p)',
			});
		});

		it("gives the import and a stored-createRequire-required CommonJS package's require() of an edited CommonJS package the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-stored-create-require-package"),
				...commonJsPackageC("L7"),
				...PACKAGE_L_REQUIRING_C,
				"index.ts": ENTRY_STORED_CREATE_REQUIRE_OF_L,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-c", "index.cjs"), commonJsFileUnderTest("L7", "v2"));
			const { result: second, added } = await counting("L7", () => loadRecord(entry));

			expectOneEditedModule(added, second, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: "pkg-l's require(\"pkg-c\") (pkg-l required through the entry's stored createRequire(import.meta.url))",
			});
		});

		it("gives the import and a hoisted sibling package's require() of an edited CommonJS package the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-hoisted-intermediary"),
				...commonJsPackageC("L8"),
				...HOISTED_INTERMEDIARY_PACKAGES,
				"index.ts": ENTRY_CREATE_REQUIRE_OF_L,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "node_modules", "pkg-c", "index.cjs"), commonJsFileUnderTest("L8", "v2"));
			const { result: second, added } = await counting("L8", () => loadRecord(entry));

			expectOneEditedModule(added, second, {
				file: "pkg-c/index.cjs",
				tagged: 'the entry\'s package-name import "pkg-c"',
				other: 'pkg-m\'s require("pkg-c") (entry → createRequire(import.meta.url)("pkg-l") → pkg-l → hoisted pkg-m)',
			});
		});

		it("gives the import and another graph file's exported require of an edited ESM file the same edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-import-and-exported-require"),
				...exportedRequireFiles("L9"),
				"index.ts": ENTRY_EXPORTED_REQUIRE_OF_B,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "lib", "b.ts"), esmFileUnderTest("L9", "v2"));
			const { result: second, added } = await counting("L9", () => loadRecord(entry));

			expectOneEditedModule(added, second, {
				file: "lib/b.ts",
				tagged: 'the entry\'s relative import "./lib/b.ts"',
				other: "the entry's helperRequire(\"./b.ts\") through lib/helper.ts's exported require",
			});
		});

		it("gives an edited file's export…from, export * from and import() reaches the import's edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-reexports-and-dynamic-import"),
				"b.ts": esmFileUnderTest("L17"),
				"reexport.ts": 'export { obj, version } from "./b.ts";',
				"star.ts": 'export * from "./b.ts";',
				"index.ts": [
					'import { obj, version } from "./b.ts";',
					'import * as fromReexport from "./reexport.ts";',
					'import * as fromStar from "./star.ts";',
					'const fromDynamic = await import("./b.ts");',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const reached = { reexport: fromReexport, star: fromStar, dynamic: fromDynamic };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "b.ts"), esmFileUnderTest("L17", "v2"));
			const { result: second, added } = await counting("L17", () => loadRecord(entry));

			expectReachesEdited(added, second, "b.ts", {
				reexport: 'reexport.ts\'s export { obj, version } from "./b.ts"',
				star: 'star.ts\'s export * from "./b.ts"',
				dynamic: 'the entry\'s import("./b.ts")',
			});
		});

		it("gives an edited file's direct, .call and .apply require() reaches through each visible require the import's edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-visible-require-calls"),
				"b.ts": esmFileUnderTest("L18"),
				"esm.ts": [
					'export const viaDirect = require("./b.ts");',
					'export const viaCall = require.call(null, "./b.ts");',
					'export const viaApply = require.apply(null, ["./b.ts"]);',
					'export const viaMeta = import.meta.require("./b.ts");',
				].join("\n"),
				"wrapper.cjs": [
					'module.exports = { viaDirect: require("./b.ts"), viaCall: require.call(null, "./b.ts"), viaApply: require.apply(null, ["./b.ts"]) };',
				].join("\n"),
				"create.ts": [
					'import { createRequire as makeRequire } from "node:module";',
					"const load = makeRequire(import.meta.url);",
					'export const viaStored = load("./b.ts");',
					'export const viaImmediate = makeRequire(import.meta.url)("./b.ts");',
				].join("\n"),
				"index.ts": [
					'import { obj, version } from "./b.ts";',
					'import * as esm from "./esm.ts";',
					'import wrapper from "./wrapper.cjs";',
					'import * as create from "./create.ts";',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export const reached = {",
					"\tesmDirect: esm.viaDirect,",
					"\tesmCall: esm.viaCall,",
					"\tesmApply: esm.viaApply,",
					"\tmeta: esm.viaMeta,",
					"\twrapperDirect: wrapper.viaDirect,",
					"\twrapperCall: wrapper.viaCall,",
					"\twrapperApply: wrapper.viaApply,",
					"\tstored: create.viaStored,",
					"\timmediate: create.viaImmediate,",
					"};",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "b.ts"), esmFileUnderTest("L18", "v2"));
			const { result: second, added } = await counting("L18", () => loadRecord(entry));

			expectReachesEdited(added, second, "b.ts", {
				esmDirect: 'esm.ts\'s require("./b.ts")',
				esmCall: 'esm.ts\'s require.call(null, "./b.ts")',
				esmApply: 'esm.ts\'s require.apply(null, ["./b.ts"])',
				meta: 'esm.ts\'s import.meta.require("./b.ts")',
				wrapperDirect: 'wrapper.cjs\'s require("./b.ts")',
				wrapperCall: 'wrapper.cjs\'s require.call(null, "./b.ts")',
				wrapperApply: 'wrapper.cjs\'s require.apply(null, ["./b.ts"])',
				stored: 'create.ts\'s load("./b.ts"), load a stored makeRequire(import.meta.url)',
				immediate: 'create.ts\'s makeRequire(import.meta.url)("./b.ts")',
			});
		});
	});

	describe("a function named createRequire that is not node:module's", () => {
		it("leaves a call through a parameter named createRequire as written", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("shadowed-create-require"),
				"index.ts": [
					'import { createRequire } from "node:module";',
					recordEvaluation("I23"),
					"export function use(createRequire) {",
					"\tconst req = createRequire(import.meta.url);",
					'\treturn req("value");',
					"}",
					'export const value = use(() => () => "ok");',
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I23", () => loadRecord(path.join(dir, "index.ts")));

			expect(added, `expected one evaluation of the entry: ${JSON.stringify(added)}`).toHaveLength(1);
			expect(
				mod.value,
				"use()'s req(\"value\") did not return what its createRequire parameter gave: the load took the parameter for node:module's createRequire",
			).toBe("ok");
		});
	});

	describe("each require function a load owns, in every call form", () => {
		for (const row of OWNED_REQUIRE_ROWS) {
			const kind = OWNED_REQUIRE_KINDS[row.kind];

			it(`evaluates once an ESM file that the entry imports and ${kind.label} reaches in every call form`, async () => {
				const dir = await writePackage(ownedRequireFiles(kind, row.oneLoad, ["index.ts"]));

				const { result: mod, added } = await counting(row.oneLoad, () => loadRecord(path.join(dir, "index.ts")));

				expectReachesOneModule(added, mod, "b.ts", ownedReachDescriptions(kind));
			});

			it(`evaluates an ESM file once per load when two loads import it and ${kind.label} reaches it in every call form`, async () => {
				const entryNames = ["first.ts", "second.ts"] as const;
				const dir = await writePackage(ownedRequireFiles(kind, row.twoLoads, entryNames));

				const { result: loads, added } = await counting(row.twoLoads, () =>
					Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
				);

				expectReachesPerLoad(added, loads, entryNames, "b.ts", ownedReachDescriptions(kind));
			});

			it(`gives the import and every call form of ${kind.label} an edited ESM file's edited module`, async () => {
				const dir = await writePackage(ownedRequireFiles(kind, row.reload, ["index.ts"]));
				const entry = path.join(dir, "index.ts");

				await loadRecord(entry);
				await editFile(path.join(dir, "b.ts"), esmFileUnderTest(row.reload, "v2"));
				const { result: second, added } = await counting(row.reload, () => loadRecord(entry));

				expectReachesEdited(added, second, "b.ts", ownedReachDescriptions(kind));
			});
		}

		it("evaluates once an ESM file that the entry imports and generated code reaches through an owned require", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("generated-code-owned-require"),
				"b.ts": esmFileUnderTest("I45"),
				"gen.ts": [
					'const name = ["./b", "ts"].join(".");',
					'export const viaEval = eval("require(name)");',
					'export const viaFunction = new Function("r", "n", "return r(n)")(require, name);',
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import * as gen from "./gen.ts";',
					"export const direct = obj;",
					"export const reached = { eval: gen.viaEval, function: gen.viaFunction };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I45", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				eval: 'gen.ts\'s direct eval("require(name)")',
				function: 'gen.ts\'s new Function("r", "n", "return r(n)")(require, name)',
			});
		});

		it("evaluates once an ESM file that the entry imports and each createRequire a graph package re-exports from node:module reaches", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reexported-node-module-forms"),
				"b.ts": esmFileUnderTest("I57"),
				// pkg-r and pkg-s: only pkg-d imports them, by package name, so no tag rule reaches them.
				"node_modules/pkg-r/package.json": packageJson("pkg-r", { ".": "./index.ts" }),
				"node_modules/pkg-r/index.ts": [
					'export { createRequire } from "node:module";',
					'export { createRequire as renamed } from "module";',
					'export * as nodeModule from "node:module";',
					'import { createRequire as imported } from "node:module";',
					"export { imported as importedThenExported };",
					'export { default as moduleObject } from "node:module";',
				].join("\n"),
				"node_modules/pkg-s/package.json": packageJson("pkg-s", { ".": "./index.ts" }),
				"node_modules/pkg-s/index.ts": 'export * from "node:module";',
				"node_modules/pkg-d/package.json": packageJson("pkg-d", { ".": "./index.ts" }),
				"node_modules/pkg-d/index.ts": [
					'import { createRequire, renamed, nodeModule, importedThenExported, moduleObject } from "pkg-r";',
					'import { createRequire as fromStar } from "pkg-s";',
					'const name = ["../../b", "ts"].join(".");',
					"export const reached = {",
					"\tnamed: createRequire(import.meta.url)(name),",
					"\trenamed: renamed(import.meta.url)(name),",
					"\tnamespace: nodeModule.createRequire(import.meta.url)(name),",
					"\timportedThenExported: importedThenExported(import.meta.url)(name),",
					"\tdefaultObject: moduleObject.createRequire(import.meta.url)(name),",
					"\tstar: fromStar(import.meta.url)(name),",
					"};",
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { reached } from "pkg-d";',
					"export const direct = obj;",
					"export { reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I57", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				named: "pkg-d's require through pkg-r's export { createRequire } from \"node:module\"",
				renamed: "pkg-d's require through pkg-r's export { createRequire as renamed } from \"module\"",
				namespace: "pkg-d's require through pkg-r's export * as nodeModule from \"node:module\"",
				importedThenExported: "pkg-d's require through pkg-r's imported-then-exported createRequire",
				defaultObject: "pkg-d's require through pkg-r's export { default as moduleObject } from \"node:module\"",
				star: "pkg-d's require through pkg-s's export * from \"node:module\"",
			});
		});

		it("evaluates once an ESM file that the entry imports and the node:module of each owned require reaches", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("owned-require-node-module-forms"),
				"b.ts": esmFileUnderTest("I58"),
				"k.ts": [
					'const name = ["./b", "ts"].join(".");',
					'const moduleKey = ["Mod", "ule"].join("");',
					'const defaultKey = ["def", "ault"].join("");',
					"export const reached = {",
					'\tesmRequire: require("node:module").createRequire(import.meta.url)(name),',
					'\tmetaRequire: import.meta.require("module").createRequire(import.meta.url)(name),',
					'\tmoduleSelf: require("node:module")[moduleKey].createRequire(import.meta.url)(name),',
					'\tstaticModule: require("module").Module.createRequire(import.meta.url)(name),',
					'\tnamespaceDefault: (await import("node:module"))[defaultKey].createRequire(import.meta.url)(name),',
					"};",
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { reached } from "./k.ts";',
					"export const direct = obj;",
					"export { reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I58", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				esmRequire: 'k.ts\'s require("node:module").createRequire(import.meta.url)(name)',
				metaRequire: 'k.ts\'s import.meta.require("module").createRequire(import.meta.url)(name)',
				moduleSelf: 'k.ts\'s require("node:module")[<computed "Module">].createRequire(import.meta.url)(name)',
				staticModule: 'k.ts\'s require("module").Module.createRequire(import.meta.url)(name)',
				namespaceDefault:
					'k.ts\'s (await import("node:module"))[<computed "default">].createRequire(import.meta.url)(name)',
			});
		});

		it("evaluates once an ESM file that the entry imports and nested owned requires reach", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("nested-owned-require-edits"),
				"b.ts": esmFileUnderTest("I63"),
				// Each reach nests one bound createRequire or node:module in another
				// edit of the tagged rewrite; the first statement starts at the
				// module's first character, where the rewrite also inserts.
				"k.ts": [
					'createRequire(import.meta.url)("./b.ts");',
					'import { createRequire } from "node:module";',
					'const name = ["./b", "ts"].join(".");',
					"function give(factory) { return factory(import.meta.url)(name); }",
					"export const reached = {",
					'\tawaitedImport: (await import("node:module")).createRequire(import.meta.url)(name),',
					'\tnestedCallee: createRequire(import.meta.url)("node:module").createRequire(import.meta.url)(name),',
					'\tpassedValue: give(import.meta.require("module").createRequire),',
					'\tpassedNested: give(createRequire(import.meta.url)("node:module").createRequire),',
					"};",
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { reached } from "./k.ts";',
					"export const direct = obj;",
					"export { reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I63", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				awaitedImport: 'k.ts\'s (await import("node:module")).createRequire(import.meta.url)(name)',
				nestedCallee: 'k.ts\'s createRequire(import.meta.url)("node:module").createRequire(import.meta.url)(name)',
				passedValue: 'k.ts\'s import.meta.require("module").createRequire, passed to give and called there,',
				passedNested:
					'k.ts\'s createRequire(import.meta.url)("node:module").createRequire, passed to give and called there,',
			});
		});

		it("evaluates once an ESM file that the entry imports and another graph file requires through a createRequire or node:module passed to it", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("passed-create-require"),
				"b.ts": esmFileUnderTest("I48"),
				// The calls run in lib/through.ts, through functions its parameters hold.
				"lib/through.ts": [
					"export function requireThrough(factory, base, specifier) { return factory(base)(specifier); }",
					"export function requireThroughModule(mod, base, specifier) { return mod.createRequire(base)(specifier); }",
				].join("\n"),
				"factory.ts": [
					'import { createRequire } from "node:module";',
					'import * as nodeModule from "node:module";',
					'import { requireThrough, requireThroughModule } from "./lib/through.ts";',
					"export const reached = {",
					'\tcreateRequire: requireThrough(createRequire, import.meta.url, "./b.ts"),',
					'\tnodeModule: requireThroughModule(nodeModule, import.meta.url, "./b.ts"),',
					"};",
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { reached } from "./factory.ts";',
					"export const direct = obj;",
					"export { reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I48", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				createRequire: 'lib/through.ts\'s factory(base)("./b.ts"), factory the createRequire factory.ts passed it',
				nodeModule: 'lib/through.ts\'s mod.createRequire(base)("./b.ts"), mod the node:module factory.ts passed it',
			});
		});

		it("leaves each owned require's call to a package outside the graph to native require, from its own base", async () => {
			const outsidePackageJson = commonJsPackageJson("outside-pkg");
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("outside-graph-native-fallback"),
					"node_modules/outside-pkg/package.json": outsidePackageJson,
					"node_modules/outside-pkg/index.cjs": outsidePackage("I47"),
					"other/node_modules/outside-pkg/package.json": outsidePackageJson,
					"other/node_modules/outside-pkg/index.cjs": outsidePackage("I47"),
					...OUTSIDE_GRAPH_KIND_FILES,
					"index.ts": [
						'import * as esm from "./esm.ts";',
						'import * as meta from "./meta.ts";',
						'import * as own from "./own.ts";',
						'import * as other from "./other.ts";',
						'import wrapper from "./wrapper.cjs";',
						'import moduleFile from "./module.cjs";',
						"export const outside = {",
						"\tesm: esm.outside,",
						"\tmeta: meta.outside,",
						"\town: own.outside,",
						"\twrapper: wrapper.outside,",
						"\tmodule: moduleFile.outside,",
						"\tother: other.outside,",
						"};",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);

			const { result: mod, added } = await counting("I47", () => loadRecord(path.join(dir, "index.ts")));

			const outside = mod.outside;
			assert(isRecord(outside));
			const fromBase = createRequire(path.join(dir, "index.ts"));
			const fromOther = createRequire(path.join(dir, "other", "anchor.js"));
			const bases: Record<string, NodeJS.Require> = {
				esm: fromBase,
				meta: fromBase,
				own: fromBase,
				wrapper: fromBase,
				module: fromBase,
				other: fromOther,
			};
			for (const [kind, base] of Object.entries(bases)) {
				const reached: unknown = outside[kind];
				assert(isRecord(reached), `the ${kind} file got no outside-pkg`);
				expect(reached.filename, `the ${kind} file's require resolved outside-pkg from another directory`).toBe(
					base.resolve("outside-pkg"),
				);
				expect(
					reached,
					`the ${kind} file's require got another outside-pkg object than native require from its base`,
				).toBe(base("outside-pkg"));
			}
			expect(
				[...added].sort(),
				`expected one evaluation of each outside-pkg, the extension's and other/'s: ${JSON.stringify(added)}`,
			).toEqual([fromBase.resolve("outside-pkg"), fromOther.resolve("outside-pkg")].sort());
		});

		it("evaluates once an ESM file that the entry imports and an import cycle's module requires through another module's functions before that module's body runs", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("import-cycle-owned-require"),
				"t.ts": esmFileUnderTest("I59"),
				// Its functions are hoisted, so b.ts can call them before its body runs.
				"a.ts": [
					'import "./b.ts";',
					"export function viaRequire(name) { return require(name); }",
					"export function viaMeta(name) { return import.meta.require(name); }",
					"export var bodyRan = true;",
				].join("\n"),
				"b.ts": [
					'import { viaRequire, viaMeta, bodyRan } from "./a.ts";',
					'const name = ["./t", "ts"].join(".");',
					"export const beforeABody = bodyRan === undefined;",
					"export const reached = { require: viaRequire(name), importMeta: viaMeta(name) };",
				].join("\n"),
				// The entry imports a.ts first: a.ts imports b.ts, which then runs
				// before a.ts's body and before the entry's import of t.ts.
				"index.ts": [
					'import "./a.ts";',
					'import { beforeABody, reached } from "./b.ts";',
					'import { obj } from "./t.ts";',
					"export const direct = obj;",
					"export { beforeABody, reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I59", () => loadRecord(path.join(dir, "index.ts")));

			expect(
				mod.beforeABody,
				"b.ts ran after a.ts's body, so it did not call a.ts's functions before that body",
			).toBe(true);
			expectReachesOneModule(added, mod, "t.ts", {
				require: "b.ts's call of a.ts's viaRequire(name), require(name) before a.ts's body ran,",
				importMeta: "b.ts's call of a.ts's viaMeta(name), import.meta.require(name) before a.ts's body ran,",
			});
		});

		it("evaluates once an ESM file that the entry imports and a TypeScript file with an ambient require declaration requires", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("ambient-require-declaration"),
				"b.ts": esmFileUnderTest("I60"),
				"types.ts": "export interface Loader {\n\t(id: string): unknown;\n}",
				// `declare const require` and the type-only import declare no value, so
				// the rewrite still gives k.ts the load's require beside the declaration.
				"k.ts": [
					'import type { Loader } from "./types.ts";',
					"declare const require: Loader;",
					'const name = ["./b", "ts"].join(".");',
					"export const reached = { comma: (0, require)(name) };",
				].join("\n"),
				"index.ts": [
					'import { obj } from "./b.ts";',
					'import { reached } from "./k.ts";',
					"export const direct = obj;",
					"export { reached };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I60", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "b.ts", {
				comma: "k.ts's (0, require)(name), beside its declare const require and import type,",
			});
		});
	});

	describe("a discovered helper whose own require leaves the analysis", () => {
		it("evaluates once per load an ESM file that the entry imports and an untagged package's (0, require) of a computed name reaches", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("helper-ownership"),
				...helperOwnershipFiles("I37"),
				"index.ts": HELPER_OWNERSHIP_ENTRY,
				"first.ts": HELPER_OWNERSHIP_ENTRY,
				"second.ts": HELPER_OWNERSHIP_ENTRY,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: mod, added } = await counting("I37", () => loadRecord(path.join(dir, "index.ts")));
			expectOneModule(added, mod.direct, mod.viaRequire, HELPER_OWNERSHIP_REACHES);

			const { result: loads, added: addedByTwo } = await counting("I37", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);
			expectOneModulePerLoad(addedByTwo, loads, entryNames, HELPER_OWNERSHIP_REACHES);
		});

		it("evaluates once per load an ESM file that the entry imports and an untagged package's optional-chain require of a computed name reaches", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("optional-chain-helper-ownership"),
				...optionalChainHelperFiles("I61"),
				"index.ts": OPTIONAL_CHAIN_HELPER_ENTRY,
				"first.ts": OPTIONAL_CHAIN_HELPER_ENTRY,
				"second.ts": OPTIONAL_CHAIN_HELPER_ENTRY,
			});
			const entryNames = ["first.ts", "second.ts"] as const;

			const { result: mod, added } = await counting("I61", () => loadRecord(path.join(dir, "index.ts")));
			expectReachesOneModule(added, mod, "b.ts", OPTIONAL_CHAIN_HELPER_REACHES);

			const { result: loads, added: addedByTwo } = await counting("I61", () =>
				Promise.all(entryNames.map(name => loadRecord(path.join(dir, name)))),
			);
			expectReachesPerLoad(addedByTwo, loads, entryNames, "b.ts", OPTIONAL_CHAIN_HELPER_REACHES);
		});

		it("gives the import and an untagged package's (0, require) of a computed name an edited ESM file's edited module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("reload-helper-ownership"),
				...helperOwnershipFiles("L16"),
				"index.ts": HELPER_OWNERSHIP_ENTRY,
			});
			const entry = path.join(dir, "index.ts");

			await loadRecord(entry);
			await editFile(path.join(dir, "b.ts"), esmFileUnderTest("L16", "v2"));
			const { result: second, added } = await counting("L16", () => loadRecord(entry));

			expectOneEditedModule(added, second, HELPER_OWNERSHIP_REACHES);
		});
	});

	describe("a graph file with a top-level await", () => {
		it("imports it, and it evaluates past its await", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("top-level-await-import"),
				"tla.ts": [
					recordEvaluation("I35"),
					"await Promise.resolve();",
					'export const afterAwait = "evaluated past its top-level await";',
				].join("\n"),
				"index.ts": [
					'import { afterAwait } from "./tla.ts";',
					"export const value = afterAwait;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I35", () => loadRecord(path.join(dir, "index.ts")));

			expect(added, `expected one evaluation of tla.ts: ${JSON.stringify(added)}`).toHaveLength(1);
			expect(mod.value, "the import of tla.ts did not complete past its top-level await").toBe(
				"evaluated past its top-level await",
			);
		});

		it("gives an owned require of it, once its import settled, the imported module", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("top-level-await-settled-require"),
				"tla.ts": [recordEvaluation("I36"), "await Promise.resolve();", "export const obj = {};"].join("\n"),
				"index.ts": [
					'import { obj } from "./tla.ts";',
					'const target = ["./tla", "ts"].join(".");',
					"export const direct = obj;",
					"export const reached = { comma: (0, require)(target) };",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			const { result: mod, added } = await counting("I36", () => loadRecord(path.join(dir, "index.ts")));

			expectReachesOneModule(added, mod, "tla.ts", {
				comma: "the entry's (0, require)(target), after its import of tla.ts settled,",
			});
		});

		it("gives an owned require of it, while its await is pending, the outcome native require gives", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("top-level-await-pending-require"),
				"tla.ts": pendingTopLevelAwaitFile("I46"),
				"index.ts": PENDING_TOP_LEVEL_AWAIT_CALLER,
			});
			// The control: the same files in a directory that no load includes, imported natively.
			const controlDir = await writePackage({
				"package.json": rootPackageJson("top-level-await-pending-require-control"),
				"tla.ts": pendingTopLevelAwaitFile("I46-control"),
				"caller.ts": PENDING_TOP_LEVEL_AWAIT_CALLER,
			});

			const owned = await requireWhileAwaitPending(await loadRecord(path.join(dir, "index.ts")), "I46");
			const control: unknown = await import(path.join(controlDir, "caller.ts"));
			assert(isRecord(control));
			const native = await requireWhileAwaitPending(control, "I46-control");

			expect(
				owned.pending,
				"the owned require of tla.ts while its top-level await was pending had another outcome than native require",
			).toBe(native.pending);
			expect(
				owned.added,
				`expected one evaluation of tla.ts, its await settled: ${JSON.stringify(owned.added)}`,
			).toHaveLength(1);
		});
	});

	describe("a load in bundled mode", () => {
		it("gives a call through another graph file's exported require the host module the build registry supplies, loaded once", async () => {
			const dir = await writePackage({
				"package.json": rootPackageJson("bundled-exported-require-host-module"),
				"lib/helper.ts": [
					'import { createRequire } from "node:module";',
					"export const require = createRequire(import.meta.url);",
				].join("\n"),
				"index.ts": [
					'import { require as helperRequire } from "./lib/helper.ts";',
					'export const viaRequire = helperRequire("@mariozechner/pi-utils/virtual-fixture");',
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			// The bundled mode is fixed when the loader module is first evaluated,
			// so the row loads in a process of its own, as a bundled omp would.
			const result = await ptree.exec(
				[process.execPath, "-e", bundledModeLoadScript("I62", path.join(dir, "index.ts"))],
				{
					env: { ...Bun.env, PI_BUNDLED: "1", PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: path.join(dir, "agent") },
					timeout: 15_000,
					allowNonZero: true,
				},
			);

			expect(result.exitCode, result.stderr).toBe(0);
			expect(
				JSON.parse(result.stdout),
				"index.ts's call of lib/helper.ts's exported require with @mariozechner/pi-utils/virtual-fixture did not get the registry's host module, evaluated once",
			).toEqual({ sameObject: true, evaluations: [BUNDLED_HOST_MODULE_KEY] });
		});

		it("gives a call through a createRequire of another base, called at once and stored, the host module the build registry supplies, loaded once", async () => {
			const header = ['import { createRequire } from "node:module";', 'import * as path from "node:path";'];
			const base = 'createRequire(path.join(import.meta.dirname, "other", "anchor.js"))';
			const hostSpecifier = JSON.stringify("@mariozechner/pi-utils/virtual-fixture");
			const dir = await writePackage({
				"package.json": rootPackageJson("bundled-other-base-host-module"),
				"immediate.ts": [
					...header,
					`export const viaRequire = ${base}(${hostSpecifier});`,
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
				"stored.ts": [
					...header,
					`const fromOther = ${base};`,
					`export const viaRequire = fromOther(${hostSpecifier});`,
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});

			for (const form of FOREIGN_BASE_FORMS) {
				const result = await ptree.exec(
					[process.execPath, "-e", bundledModeLoadScript("I70", path.join(dir, `${form}.ts`))],
					{
						env: {
							...Bun.env,
							PI_BUNDLED: "1",
							PI_TEST_RUNTIME: "1",
							PI_CODING_AGENT_DIR: path.join(dir, `agent-${form}`),
						},
						timeout: 15_000,
						allowNonZero: true,
					},
				);

				expect(result.exitCode, result.stderr).toBe(0);
				expect(
					JSON.parse(result.stdout),
					`${form}.ts's createRequire(<other/anchor.js>) call with @mariozechner/pi-utils/virtual-fixture did not get the registry's host module, evaluated once`,
				).toEqual({ sameObject: true, evaluations: [BUNDLED_HOST_MODULE_KEY] });
			}
		});
	});

	describe("a createRequire of another base", () => {
		it("loads a dependency installed beside the package through a createRequire of the package's package.json, called at once and stored", async () => {
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("package-json-base"),
					"node_modules/pretty-dep/package.json": commonJsPackageJson("pretty-dep"),
					"node_modules/pretty-dep/index.cjs": outsidePackage("I64"),
					...foreignBaseFiles(
						"extensions",
						['import { realpathSync } from "node:fs";', 'import * as path from "node:path";'],
						'realpathSync(path.join(import.meta.dirname, "..", "package.json"))',
						"pretty-dep",
					),
				}),
			);

			const { result: mod, added } = await counting("I64", () => loadRecord(path.join(dir, "index.ts")));

			const fromPackageJson = createRequire(path.join(dir, "package.json"));
			expectNativeFromBase(
				mod,
				fromPackageJson,
				"pretty-dep",
				form => `extensions/${form}.ts's createRequire(<the package's package.json>)("pretty-dep")`,
			);
			expect(added, `expected one evaluation of pretty-dep: ${JSON.stringify(added)}`).toEqual([
				fromPackageJson.resolve("pretty-dep"),
			]);
		});

		it("leaves a package of another tree, called at once and stored, to native require from that base", async () => {
			const otherTree = await fs.realpath(
				await writePackage({
					"node_modules/outside-pkg/package.json": commonJsPackageJson("outside-pkg"),
					"node_modules/outside-pkg/index.cjs": outsidePackage("I65"),
				}),
			);
			const otherAnchor = path.join(otherTree, "anchor.js");
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("other-tree-base"),
					"node_modules/outside-pkg/package.json": commonJsPackageJson("outside-pkg"),
					"node_modules/outside-pkg/index.cjs": outsidePackage("I65"),
					...foreignBaseFiles("", [], JSON.stringify(otherAnchor), "outside-pkg"),
				}),
			);

			const { result: mod, added } = await counting("I65", () => loadRecord(path.join(dir, "index.ts")));

			const fromOther = createRequire(otherAnchor);
			expectNativeFromBase(
				mod,
				fromOther,
				"outside-pkg",
				form => `${form}.ts's createRequire(<a file of another tree>)("outside-pkg")`,
			);
			expect(
				added,
				`expected one evaluation of the other tree's outside-pkg and none of the extension's: ${JSON.stringify(added)}`,
			).toEqual([fromOther.resolve("outside-pkg")]);
		});

		it("gives require.resolve of a createRequire of the package's package.json, called at once and stored, the path its call loads", async () => {
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("package-json-base-resolve"),
					"node_modules/pretty-dep/package.json": commonJsPackageJson("pretty-dep"),
					"node_modules/pretty-dep/index.cjs": outsidePackage("I71"),
					"extensions/resolve.ts": [
						'import { realpathSync } from "node:fs";',
						'import { createRequire } from "node:module";',
						'import * as path from "node:path";',
						'const packageJson = realpathSync(path.join(import.meta.dirname, "..", "package.json"));',
						"const fromBase = createRequire(packageJson);",
						"export const resolved = {",
						'\timmediate: createRequire(packageJson).resolve("pretty-dep"),',
						'\tstored: fromBase.resolve("pretty-dep"),',
						"};",
						'export const loaded = fromBase("pretty-dep");',
					].join("\n"),
					"index.ts": ['export { resolved, loaded } from "./extensions/resolve.ts";', ENTRY_DEFAULT_EXPORT].join(
						"\n",
					),
				}),
			);

			const mod = await loadRecord(path.join(dir, "index.ts"));

			const loaded = mod.loaded;
			const resolved = mod.resolved;
			assert(isRecord(loaded) && isRecord(resolved), "the entry exports no loaded module or resolved record");
			expect(
				loaded.filename,
				"the call loaded another pretty-dep than native require from the package's package.json",
			).toBe(createRequire(path.join(dir, "package.json")).resolve("pretty-dep"));
			for (const form of FOREIGN_BASE_FORMS) {
				expect(
					resolved[form],
					`the ${form} createRequire(<the package's package.json>).resolve("pretty-dep") named another file than the call loads`,
				).toBe(loaded.filename);
			}
		});
	});

	describe("a file that only another load's graph holds", () => {
		it("leaves an owned require of a package that host code loaded natively and another extension's graph holds to native require", async () => {
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("per-load-graph-membership"),
					"node_modules/x-pkg/package.json": commonJsPackageJson("x-pkg"),
					"node_modules/x-pkg/index.cjs": [
						recordEvaluation("I66", "__filename"),
						"module.exports = { obj: {} };",
					].join("\n"),
					"a.ts": ['import x from "x-pkg";', "export const fromA = x;", ENTRY_DEFAULT_EXPORT].join("\n"),
					// b.ts names x-pkg in no literal, so its graph does not hold it.
					"b.ts": [
						'const name = ["x", "pkg"].join("-");',
						"export const viaRequire = require(name);",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);

			// Host code loads x-pkg natively before any graph holds it.
			const native: unknown = createRequire(path.join(dir, "a.ts"))("x-pkg");
			const { added: addedByA } = await counting("I66", () => loadRecord(path.join(dir, "a.ts")));
			expect(
				addedByA,
				`a.ts's graph holds x-pkg, so its load evaluates x-pkg once in its own record: ${JSON.stringify(addedByA)}`,
			).toHaveLength(1);
			const { result: b, added } = await counting("I66", () => loadRecord(path.join(dir, "b.ts")));

			expect(
				added,
				`b.ts's computed require evaluated x-pkg, which only a.ts's graph holds: ${JSON.stringify(added)}`,
			).toEqual([]);
			expect(
				b.viaRequire,
				"b.ts's computed require of x-pkg, which only a.ts's graph holds, got another object than native require",
			).toBe(native);
		});
	});

	describe("a chain of package-name imports that no tag rule reaches", () => {
		it("evaluates once a CommonJS file at the chain's end that the entry requires with a computed name after its load returned", async () => {
			const dir = await writePackage(deepChainFiles("I67", "pkg-c"));

			const { result: mod, added } = await counting("I67", () => loadAndRequireTarget(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, deepChainReaches("pkg-c"));
		});

		it("gives the chain and a computed require after the load an edited CommonJS file's edited module", async () => {
			const dir = await writePackage(deepChainFiles("L23", "pkg-c"));
			const entry = path.join(dir, "index.ts");

			await loadAndRequireTarget(entry);
			await editFile(path.join(dir, DEEP_CHAIN_FILES["pkg-c"]), commonJsFileUnderTest("L23", "v2"));
			const { result: second, added } = await counting("L23", () => loadAndRequireTarget(entry));

			expectOneEditedModule(added, second, deepChainReaches("pkg-c"));
		});

		it("gives the chain and a computed require after the load an edited ESM file's edited module", async () => {
			const dir = await writePackage(deepChainFiles("L24", "pkg-e"));
			const entry = path.join(dir, "index.ts");

			await loadAndRequireTarget(entry);
			await editFile(path.join(dir, DEEP_CHAIN_FILES["pkg-e"]), esmFileUnderTest("L24", "v2"));
			const { result: second, added } = await counting("L24", () => loadAndRequireTarget(entry));

			expectOneEditedModule(added, second, deepChainReaches("pkg-e"));
		});

		it("gives the chain and a require that a direct eval makes after the load an edited ESM file's edited module", async () => {
			const dir = await writePackage(evalDeepChainFiles("L26"));
			const entry = path.join(dir, "index.ts");

			await loadAndRequireTarget(entry);
			await editFile(path.join(dir, DEEP_CHAIN_FILES["pkg-e"]), esmFileUnderTest("L26", "v2"));
			const { result: second, added } = await counting("L26", () => loadAndRequireTarget(entry));

			expectOneEditedModule(added, second, {
				...deepChainReaches("pkg-e"),
				other: `the entry's requireTarget(), a direct eval('localRequire("pkg-e")') of the require the entry captures, called after the load returned`,
			});
		});
	});

	describe("a CommonJS file that a require() reaches after the load returned", () => {
		it("evaluates once a CommonJS file that only a tagged CommonJS file requires, at its top level and after the load", async () => {
			const dir = await writePackage(requireOnlyFiles("I68"));

			const { result: mod, added } = await counting("I68", () => loadAndRequireTarget(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, REQUIRE_ONLY_REACHES);
		});

		it("gives both requires of an edited CommonJS file that only a tagged CommonJS file requires the edited module", async () => {
			const dir = await writePackage(requireOnlyFiles("L25"));
			const entry = path.join(dir, "index.ts");

			await loadAndRequireTarget(entry);
			await editFile(path.join(dir, "h.cjs"), commonJsFileUnderTest("L25", "v2"));
			const { result: second, added } = await counting("L25", () => loadAndRequireTarget(entry));

			expectOneEditedModule(added, second, REQUIRE_ONLY_REACHES);
		});

		it("gives an untagged CommonJS file's require of a file that an untagged import reached the import's module", async () => {
			const dir = await writePackage(untaggedRequirerFiles("I69"));

			const { result: mod, added } = await counting("I69", () => loadAndRequireTarget(path.join(dir, "index.ts")));

			expectOneModule(added, mod.direct, mod.viaRequire, {
				file: "pkg-c/index.cjs",
				tagged: 'pkg-q\'s package-name import "pkg-c" (entry → pkg-p → pkg-q)',
				other: 'pkg-d\'s require("pkg-c") in loadC (pkg-d imported by pkg-q), called after the load returned',
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives an untagged CommonJS file's import and owned require one record, and an unowned require no third, before, while and after another load that tags the file is in flight", async () => {
			const dir = await fs.realpath(
				await writePackage({ ...untaggedRequirerFiles("I72"), "second.ts": heldEntryImportingC("I72") }),
			);

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I72",
				dir,
				file: "node_modules/pkg-c/index.cjs",
				loadFirst: () => loadRecord(path.join(dir, "index.ts")),
				untaggedExport: "direct",
				firstLoad: "index.ts's load",
				untaggedReach: "pkg-q's untagged import in index.ts's load",
				ownedRequire: "pkg-d's require(\"pkg-c\") in index.ts's loadC",
				taggedRequire: 'require("pkg-c")',
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives an untagged CommonJS file's import and owned require one record, and an unowned require the in-flight tagging load's record, when the load first reaches the file while another load that tags it is in flight", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(
				await writePackage({ ...untaggedRequirerFiles("I75"), "second.ts": heldEntryImportingC("I75") }),
			);
			const target = path.join(dir, "node_modules/pkg-c/index.cjs");
			const start = evaluations("I75").length;

			// second.ts's load tags pkg-c and holds at its top-level await before index.ts's load starts.
			const { result: held, added: addedBySecond } = await counting("I75", () =>
				holdLoad("I75", path.join(dir, "second.ts")),
			);
			let secondRequiredBefore: Record<string, unknown>;
			let addedBySecondRequireBefore: string[];
			let first: Record<string, unknown>;
			let addedByFirst: string[];
			let requiredDuring: Record<string, unknown>;
			let addedByLoadC: string[];
			let secondRequiredDuring: Record<string, unknown>;
			let addedBySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let addedByHostDuring: string[];
			let beforeSecondSettles: number;
			try {
				const beforeSecondRequire = evaluations("I75").length;
				secondRequiredBefore = requireTargetAfterLoad(held.pending);
				addedBySecondRequireBefore = evaluations("I75").slice(beforeSecondRequire);
				// index.ts's load first reaches pkg-c while second.ts's load waits: by its import chain, then by pkg-d's loadC.
				const counted = await counting("I75", () => loadRecord(path.join(dir, "index.ts")));
				first = counted.result;
				addedByFirst = counted.added;
				const beforeLoadC = evaluations("I75").length;
				requiredDuring = requireTargetAfterLoad(first);
				addedByLoadC = evaluations("I75").slice(beforeLoadC);
				const beforeSecondRequireDuring = evaluations("I75").length;
				secondRequiredDuring = requireTargetAfterLoad(held.pending);
				addedBySecondRequireDuring = evaluations("I75").slice(beforeSecondRequireDuring);
				// Host code reaches pkg-c by its absolute path while second.ts's load waits.
				const beforeHost = evaluations("I75").length;
				hostDuring = hostRequire(target);
				addedByHostDuring = evaluations("I75").slice(beforeHost);
			} finally {
				beforeSecondSettles = evaluations("I75").length;
				held.release();
			}
			const second = await held.settled;
			const bySecondSettlement = evaluations("I75").length - beforeSecondSettles;
			const beforeOwnedAfter = evaluations("I75").length;
			const requiredAfter = requireTargetAfterLoad(first);
			const beforeSecondOwnedAfter = evaluations("I75").length;
			const secondRequiredAfter = requireTargetAfterLoad(second);
			const addedByOwnedAfter = evaluations("I75").slice(beforeOwnedAfter);
			const byFirstOwnedAfter = beforeSecondOwnedAfter - beforeOwnedAfter;
			const bySecondOwnedAfter = addedByOwnedAfter.length - byFirstOwnedAfter;
			const beforeHostAfter = evaluations("I75").length;
			const hostAfter = hostRequire(target);
			const addedByHostAfter = evaluations("I75").slice(beforeHostAfter);

			const firstLog = JSON.stringify({ load: addedByFirst, loadC: addedByLoadC });
			expect(
				addedBySecond,
				`${taggedOnce}: second.ts's load, which tags pkg-c, must evaluate pkg-c/index.cjs once, for its own record: ${JSON.stringify(addedBySecond)}`,
			).toHaveLength(1);
			expect(
				secondRequiredBefore.obj,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("pkg-c") got another pkg-c/index.cjs object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireBefore,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("pkg-c") evaluated pkg-c again`,
			).toEqual([]);
			expect(
				requiredDuring.obj,
				`${ownedRecord}: index.ts's load first reached pkg-c while second.ts's load, which tags it, was in flight, and pkg-d's require("pkg-c") in index.ts's loadC got another pkg-c/index.cjs object than pkg-q's untagged import in index.ts's load. Evaluations by index.ts's load and by its loadC: ${firstLog}`,
			).toBe(first.direct);
			expect(
				addedByFirst,
				`${oneRecord}: index.ts's load must evaluate pkg-c/index.cjs once, in its own record, when its untagged import first reaches the file while second.ts's load is in flight: ${firstLog}`,
			).toHaveLength(1);
			expect(
				addedByLoadC,
				`${ownedRecord}: pkg-d's require("pkg-c") in index.ts's loadC evaluated pkg-c again: ${firstLog}`,
			).toEqual([]);
			expect(
				first.direct,
				`${oneRecord}: pkg-q's untagged import in index.ts's load got second.ts's in-flight pkg-c/index.cjs object instead of its own: ${firstLog}`,
			).not.toBe(held.pending.direct);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("pkg-c") got another pkg-c/index.cjs object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireDuring,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("pkg-c") evaluated pkg-c again`,
			).toEqual([]);
			expect(
				addedByHostDuring,
				`${noThirdRecord}: host code's require of pkg-c/index.cjs while second.ts's load was in flight evaluated it`,
			).toEqual([]);
			expect(
				hostDuring.obj,
				`${unownedTagger}: host code's require of pkg-c/index.cjs while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import. Evaluations by index.ts's load and by its loadC: ${firstLog}`,
			).toBe(held.pending.direct);
			expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("pkg-c") got another pkg-c/index.cjs object than its import`,
			).toBe(held.pending.direct);
			expect(
				requiredAfter.obj,
				`${ownedRecord}: after second.ts's load settled, pkg-d's require("pkg-c") in index.ts's loadC got another pkg-c/index.cjs object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.direct);
			expect(
				addedByOwnedAfter,
				`${ownedRecord}: the owned require calls after second.ts's load settled evaluated pkg-c again`,
			).toEqual([]);
			expect(
				addedByHostAfter,
				`${noThirdRecord}: host code's require of pkg-c/index.cjs after second.ts's load settled evaluated it`,
			).toEqual([]);
			expect(
				hostAfter.obj === first.direct || hostAfter.obj === held.pending.direct,
				`${noThirdRecord}: host code's require of pkg-c/index.cjs after second.ts's load settled got the pkg-c/index.cjs object of neither load`,
			).toBe(true);
			const all = evaluations("I75").slice(start);
			const counts = {
				tagger:
					addedBySecond.length +
					addedBySecondRequireBefore.length +
					addedBySecondRequireDuring.length +
					bySecondSettlement +
					bySecondOwnedAfter,
				consumer: addedByFirst.length + addedByLoadC.length + byFirstOwnedAfter,
				hostPlain: addedByHostDuring.length + addedByHostAfter.length,
			};
			expect(
				counts,
				`${oneRecord}: pkg-c/index.cjs must evaluate once in each load and never for a host plain record: ${JSON.stringify({ counts, evaluations: all })}`,
			).toEqual({ tagger: 1, consumer: 1, hostPlain: 0 });
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives a load's untagged chain one record of a CommonJS file and of the file it requires, and an unowned require the in-flight tagging load's records, when the chain first reaches the file while another load that tags both is in flight", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(
				await writePackage({ ...untaggedChainFiles("I76"), "second.ts": heldEntryImportingC("I76", true) }),
			);
			const targetC = path.join(dir, "node_modules/pkg-c/index.cjs");
			const targetD = path.join(dir, "node_modules/pkg-c/d.cjs");
			/** How many evaluations of pkg-c/index.cjs (`c`) and of d.cjs (`d`) the logs hold. */
			const logged = () => ({ c: evaluations("I76").length, d: evaluations("I76.d").length });
			const addedSince = (mark: { c: number; d: number }) => {
				const now = logged();
				return { c: now.c - mark.c, d: now.d - mark.d };
			};
			const start = logged();

			// index.ts's load holds its untagged d.cjs record, and none of pkg-c, before second.ts's load starts.
			const first = await loadRecord(path.join(dir, "index.ts"));
			const byFirst = addedSince(start);
			const beforeLoadD = logged();
			const requiredDBefore = callReach(first, "loadD");
			const byLoadDBefore = addedSince(beforeLoadD);
			expect(
				byFirst,
				`${oneRecord}: index.ts's load must evaluate d.cjs once, for its untagged import, and pkg-c/index.cjs, which only its importC reaches, not at all`,
			).toEqual({ c: 0, d: 1 });
			expect(
				requiredDBefore.obj,
				`${ownedRecord}: before second.ts's load started, pkg-r's require("pkg-c/d.cjs") in index.ts's loadD got another d.cjs object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.directD);
			expect(
				byLoadDBefore,
				`${ownedRecord}: before second.ts's load started, index.ts's loadD evaluated a file again`,
			).toEqual({ c: 0, d: 0 });

			// second.ts's load tags pkg-c and d.cjs and holds at its top-level await.
			const beforeSecond = logged();
			const held = await holdLoad("I76", path.join(dir, "second.ts"));
			const bySecond = addedSince(beforeSecond);
			let secondRequiredC: Record<string, unknown>;
			let secondRequiredD: Record<string, unknown>;
			let bySecondRequires: { c: number; d: number };
			let importedDuring: Record<string, unknown>;
			let byImport: { c: number; d: number };
			let requiredC: Record<string, unknown>;
			let requiredD: Record<string, unknown>;
			let byCalls: { c: number; d: number };
			let hostC: Record<string, unknown>;
			let hostD: Record<string, unknown>;
			let byHost: { c: number; d: number };
			try {
				const beforeSecondRequires = logged();
				secondRequiredC = callReach(held.pending, "requireTarget");
				secondRequiredD = callReach(held.pending, "requireD");
				bySecondRequires = addedSince(beforeSecondRequires);
				// index.ts's load first reaches pkg-c while second.ts's load waits: by its lazy import, then by pkg-r's loadC.
				const beforeImport = logged();
				importedDuring = await importedC(first);
				byImport = addedSince(beforeImport);
				const beforeCalls = logged();
				requiredC = callReach(first, "loadC");
				requiredD = callReach(first, "loadD");
				byCalls = addedSince(beforeCalls);
				// Host code reaches pkg-c and d.cjs by their absolute paths while second.ts's load waits.
				const beforeHost = logged();
				hostC = hostRequire(targetC);
				hostD = hostRequire(targetD);
				byHost = addedSince(beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const beforeAfter = logged();
			const importedAfter = await importedC(first);
			const requiredCAfter = callReach(first, "loadC");
			const requiredDAfter = callReach(first, "loadD");
			const secondRequiredCAfter = callReach(second, "requireTarget");
			const secondRequiredDAfter = callReach(second, "requireD");
			const byAfter = addedSince(beforeAfter);
			const beforeHostAfter = logged();
			const hostCAfter = hostRequire(targetC);
			const hostDAfter = hostRequire(targetD);
			const byHostAfter = addedSince(beforeHostAfter);

			const firstLog = JSON.stringify({ importC: byImport, loadCAndLoadD: byCalls });
			expect(
				bySecond,
				`${taggedOnce}: second.ts's load, which tags pkg-c/index.cjs and d.cjs, must evaluate each once, for its own records`,
			).toEqual({ c: 1, d: 1 });
			expect(
				secondRequiredC.obj,
				`${ownedRecord}: second.ts's pending require("pkg-c") got another pkg-c/index.cjs object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				secondRequiredD.obj,
				`${ownedRecord}: second.ts's pending require("pkg-c/d.cjs") got another d.cjs object than pkg-c's require of it in second.ts's load`,
			).toBe(held.pending.dFromC);
			expect(
				bySecondRequires,
				`${ownedRecord}: second.ts's pending requires of pkg-c and pkg-c/d.cjs evaluated a file again`,
			).toEqual({ c: 0, d: 0 });
			expect(
				dObjectOf(importedDuring),
				`${oneRecord}: index.ts's importC first reached pkg-c while second.ts's load, which tags pkg-c and d.cjs, was in flight, and the pkg-c/index.cjs it got holds another d.cjs object than pkg-q's untagged import in index.ts's load. Evaluations by index.ts's reaches: ${firstLog}`,
			).toBe(first.directD);
			expect(
				requiredC.obj,
				`${ownedRecord}: while second.ts's load was in flight, pkg-r's require("pkg-c") in index.ts's loadC got another pkg-c/index.cjs object than index.ts's importC. Evaluations by index.ts's reaches: ${firstLog}`,
			).toBe(importedDuring.obj);
			expect(
				requiredD.obj,
				`${ownedRecord}: while second.ts's load was in flight, pkg-r's require("pkg-c/d.cjs") in index.ts's loadD got another d.cjs object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.directD);
			expect(
				byImport.d + byCalls.d,
				`${oneRecord}: index.ts's reaches while second.ts's load was in flight evaluated d.cjs, which index.ts's load held, again: ${firstLog}`,
			).toBe(0);
			expect(
				byImport.c + byCalls.c,
				`${oneRecord}: index.ts's reaches while second.ts's load was in flight evaluated pkg-c/index.cjs more than once: ${firstLog}`,
			).toBeLessThanOrEqual(1);
			expect(
				byHost,
				`${noThirdRecord}: host code's requires of pkg-c/index.cjs and d.cjs while second.ts's load was in flight evaluated a file`,
			).toEqual({ c: 0, d: 0 });
			expect(
				hostC.obj,
				`${unownedTagger}: host code's require of pkg-c/index.cjs while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import. Evaluations by index.ts's reaches: ${firstLog}`,
			).toBe(held.pending.direct);
			expect(
				hostD.obj,
				`${unownedTagger}: host code's require of d.cjs while second.ts's load, the one in flight that tags it, held at its await got another object than pkg-c's require of it in second.ts's load`,
			).toBe(held.pending.dFromC);
			expect(second.direct, `${oneRecord}: second.ts's import of pkg-c changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(second.dFromC, `${oneRecord}: second.ts's d.cjs object from pkg-c changed when its await settled`).toBe(
				held.pending.dFromC,
			);
			expect(
				secondRequiredCAfter.obj,
				`${ownedRecord}: second.ts's settled require("pkg-c") got another pkg-c/index.cjs object than its import`,
			).toBe(held.pending.direct);
			expect(
				secondRequiredDAfter.obj,
				`${ownedRecord}: second.ts's settled require("pkg-c/d.cjs") got another d.cjs object than pkg-c's require of it in second.ts's load`,
			).toBe(held.pending.dFromC);
			expect(
				importedAfter,
				`${oneRecord}: after second.ts's load settled, index.ts's importC got another pkg-c/index.cjs`,
			).toBe(importedDuring);
			expect(
				requiredCAfter.obj,
				`${ownedRecord}: after second.ts's load settled, index.ts's loadC got another pkg-c/index.cjs object than its importC`,
			).toBe(importedDuring.obj);
			expect(
				requiredDAfter.obj,
				`${ownedRecord}: after second.ts's load settled, index.ts's loadD got another d.cjs object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.directD);
			expect(
				dObjectOf(importedAfter),
				`${oneRecord}: after second.ts's load settled, index.ts's pkg-c/index.cjs holds another d.cjs object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.directD);
			expect(
				byAfter,
				`${oneRecord}: the reaches of both loads after second.ts's load settled evaluated a file again`,
			).toEqual({ c: 0, d: 0 });
			expect(
				byHostAfter,
				`${noThirdRecord}: host code's requires of pkg-c/index.cjs and d.cjs after second.ts's load settled evaluated a file`,
			).toEqual({ c: 0, d: 0 });
			expect(
				hostCAfter.obj === importedDuring.obj || hostCAfter.obj === held.pending.direct,
				`${noThirdRecord}: host code's require of pkg-c/index.cjs after second.ts's load settled got the pkg-c/index.cjs object of neither load`,
			).toBe(true);
			expect(
				hostDAfter.obj === first.directD || hostDAfter.obj === held.pending.dFromC,
				`${noThirdRecord}: host code's require of d.cjs after second.ts's load settled got the d.cjs object of neither load`,
			).toBe(true);
			const all = addedSince(start);
			expect(
				all.c <= 2 && all.d <= 2,
				`${noThirdRecord}: the two loads may evaluate pkg-c/index.cjs and d.cjs once each at most, and no other reach may evaluate them: ${JSON.stringify(all)}`,
			).toBe(true);
		});
	});

	describe("a file that one load reaches untagged while another load that tags it is in flight", () => {
		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives each kind of untagged reach of a CommonJS file that the loader writes the load's one record, and an unowned require the in-flight tagging load's record, before, while and after another load that tags the files is in flight", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(untaggedPlacesFiles("I77")));
			const start = placeEvaluations("I77");

			// index.ts's load holds its untagged record of each file before second.ts's load starts.
			const first = await loadRecord(path.join(dir, "index.ts"));
			const reached = await untaggedPlaceReaches(first);
			const byFirst = placeEvaluationsSince("I77", start);
			const beforeOwned = placeEvaluations("I77");
			const ownedBefore = ownedPlaceReaches(first);
			const byOwnedBefore = placeEvaluationsSince("I77", beforeOwned);
			for (const { key, file, reach } of UNTAGGED_PLACES) {
				expect(byFirst[key], `${oneRecord}: index.ts's load must evaluate ${file} once, for ${reach}`).toBe(1);
				expect(
					ownedBefore[key],
					`${ownedRecord}: before second.ts's load started, pkg-q/loaders.cjs's require of ${file} in index.ts's load got another object than ${reach}`,
				).toBe(reached[key]);
				expect(
					byOwnedBefore[key],
					`${ownedRecord}: before second.ts's load started, pkg-q/loaders.cjs's require of ${file} evaluated it again`,
				).toBe(0);
			}

			// second.ts's load tags every file and holds at its top-level await.
			const beforeSecond = placeEvaluations("I77");
			const held = await holdLoad("I77", path.join(dir, "second.ts"));
			const bySecond = placeEvaluationsSince("I77", beforeSecond);
			const tagged = held.pending.direct;
			let secondOwnedDuring: Record<string, unknown>;
			let ownedDuring: Record<string, unknown>;
			let byOwnedDuring: Record<string, number>;
			let hostDuring: Record<string, unknown>;
			let byHostDuring: Record<string, number>;
			try {
				assert(isRecord(tagged), "second.ts published no direct objects");
				const beforeOwnedDuring = placeEvaluations("I77");
				secondOwnedDuring = callReach(held.pending, "requireAll");
				ownedDuring = ownedPlaceReaches(first);
				byOwnedDuring = placeEvaluationsSince("I77", beforeOwnedDuring);
				// Host code reaches each file by its absolute path while second.ts's load waits.
				const beforeHost = placeEvaluations("I77");
				hostDuring = hostPlaceReaches(dir);
				byHostDuring = placeEvaluationsSince("I77", beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const beforeOwnedAfter = placeEvaluations("I77");
			const secondOwnedAfter = callReach(second, "requireAll");
			const ownedAfter = ownedPlaceReaches(first);
			const byOwnedAfter = placeEvaluationsSince("I77", beforeOwnedAfter);
			const beforeHostAfter = placeEvaluations("I77");
			const hostAfter = hostPlaceReaches(dir);
			const byHostAfter = placeEvaluationsSince("I77", beforeHostAfter);
			const all = placeEvaluationsSince("I77", start);

			for (const { key, file, reach } of UNTAGGED_PLACES) {
				expect(
					bySecond[key],
					`${taggedOnce}: second.ts's load, which tags ${file}, must evaluate it once, for its own record`,
				).toBe(1);
				expect(
					secondOwnedDuring[key],
					`${ownedRecord}: second.ts's pending require of ${file} got another object than its tagged import`,
				).toBe(tagged[key]);
				expect(
					ownedDuring[key],
					`${ownedRecord}: while second.ts's load, which tags ${file}, was in flight, pkg-q/loaders.cjs's require of it in index.ts's load got another object than ${reach}`,
				).toBe(reached[key]);
				expect(
					byOwnedDuring[key],
					`${ownedRecord}: the owned requires of ${file} while second.ts's load was in flight evaluated it again`,
				).toBe(0);
				expect(
					byHostDuring[key],
					`${noThirdRecord}: host code's require of ${file} while second.ts's load was in flight evaluated it`,
				).toBe(0);
				expect(
					hostDuring[key],
					`${unownedTagger}: host code's require of ${file} while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; index.ts's load reached the file by ${reach}`,
				).toBe(tagged[key]);
			}
			expect(second.direct, `${oneRecord}: second.ts's imports changed objects when its await settled`).toBe(tagged);
			for (const { key, file, reach } of UNTAGGED_PLACES) {
				expect(
					secondOwnedAfter[key],
					`${ownedRecord}: second.ts's settled require of ${file} got another object than its import`,
				).toBe(tagged[key]);
				expect(
					ownedAfter[key],
					`${ownedRecord}: after second.ts's load settled, pkg-q/loaders.cjs's require of ${file} in index.ts's load got another object than ${reach}`,
				).toBe(reached[key]);
				expect(
					byOwnedAfter[key],
					`${ownedRecord}: the owned requires of ${file} after second.ts's load settled evaluated it again`,
				).toBe(0);
				expect(
					byHostAfter[key],
					`${noThirdRecord}: host code's require of ${file} after second.ts's load settled evaluated it`,
				).toBe(0);
				expect(
					hostAfter[key] === reached[key] || hostAfter[key] === tagged[key],
					`${noThirdRecord}: host code's require of ${file} after second.ts's load settled got the object of neither load`,
				).toBe(true);
				expect(
					all[key],
					`${noThirdRecord}: the two loads must evaluate ${file} once each, and no other reach may evaluate it`,
				).toBe(2);
			}
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives a reload: false load's CommonJS entry and its owned require one record, and an unowned require the in-flight tagging load's record, before, while and after another load that tags the entry is in flight", async () => {
			const dir = await fs.realpath(await writePackage(untaggedCommonJsEntryFiles("I78")));

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I78",
				dir,
				file: "tool.cjs",
				loadFirst: () => loadUntaggedRecord(path.join(dir, "tool.cjs")),
				untaggedExport: "obj",
				firstLoad: "tool.cjs's reload: false load",
				untaggedReach: "the load's untagged import of its entry tool.cjs",
				ownedRequire: 'helper.cjs\'s require("./tool.cjs") in the reload: false load',
				taggedRequire: 'require("./tool.cjs")',
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives an untagged ES module's Bun require of a computed name the load's record of a CommonJS file, and an unowned require the in-flight tagging load's record, before, while and after another load that tags the file is in flight", async () => {
			const dir = await fs.realpath(await writePackage(untaggedModuleRequireFiles("I79", "require")));

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I79",
				dir,
				file: "node_modules/pkg-c/index.cjs",
				loadFirst: () => loadUntaggedRecord(path.join(dir, "index.ts")),
				untaggedExport: "direct",
				firstLoad: "index.ts's reload: false load",
				untaggedReach: 'index.ts\'s untagged package-name import "pkg-c"',
				ownedRequire: "index.ts's Bun require of a computed name in requireTarget",
				taggedRequire: 'require("pkg-c")',
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives an untagged ES module's import.meta.require of a computed name the load's record of a CommonJS file, and an unowned require the in-flight tagging load's record, before, while and after another load that tags the file is in flight", async () => {
			const dir = await fs.realpath(await writePackage(untaggedModuleRequireFiles("I80", "import.meta.require")));

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I80",
				dir,
				file: "node_modules/pkg-c/index.cjs",
				loadFirst: () => loadUntaggedRecord(path.join(dir, "index.ts")),
				untaggedExport: "direct",
				firstLoad: "index.ts's reload: false load",
				untaggedReach: 'index.ts\'s untagged package-name import "pkg-c"',
				ownedRequire: "index.ts's import.meta.require of a computed name in requireTarget",
				taggedRequire: 'require("pkg-c")',
			});
		});

		// The package exception creates an owner-free plain record, separate from both contexts.
		// Source-derived H0 prediction: the first host require evaluates nothing, not the required plain evaluation.
		it("gives an untagged ES module's import and owned require one record, and an unowned require the package dependency's plain-path record, before, while and after another load that tags the file is in flight", async () => {
			const dir = await fs.realpath(await writePackage(untaggedEsmRequirerFiles("I81")));

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I81",
				dir,
				file: "node_modules/pkg-e/index.ts",
				loadFirst: () => loadRecord(path.join(dir, "index.ts")),
				untaggedExport: "direct",
				firstLoad: "index.ts's load",
				untaggedReach: "pkg-q's untagged import of pkg-e in index.ts's load",
				ownedRequire: "pkg-d's require(\"pkg-e\") in index.ts's loadE",
				taggedRequire: 'require("pkg-e")',
				hostUsesPlainPath: true,
			});
		});

		// The package exception creates an owner-free plain record while the earlier tagger holds.
		// Source-derived H0 prediction: host code shares A's package record instead.
		it("gives an untagged ES module's import and owned require one record, and an unowned require the package dependency's plain-path record, when the load first reaches the file while another load that tags it is in flight", async () => {
			const { oneRecord, ownedRecord, taggedOnce, packageDependency, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(untaggedEsmRequirerFiles("I82")));
			const target = path.join(dir, "node_modules/pkg-e/index.ts");
			const start = evaluations("I82").length;

			// second.ts's load tags pkg-e and holds at its top-level await before index.ts's load starts.
			const { result: held, added: addedBySecond } = await counting("I82", () =>
				holdLoad("I82", path.join(dir, "second.ts")),
			);
			let secondRequiredBefore: Record<string, unknown>;
			let addedBySecondRequireBefore: string[];
			let first: Record<string, unknown>;
			let addedByFirst: string[];
			let requiredDuring: Record<string, unknown>;
			let addedByLoadE: string[];
			let secondRequiredDuring: Record<string, unknown>;
			let addedBySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let addedByHostDuring: string[];
			try {
				const beforeSecondRequire = evaluations("I82").length;
				secondRequiredBefore = requireTargetAfterLoad(held.pending);
				addedBySecondRequireBefore = evaluations("I82").slice(beforeSecondRequire);
				// index.ts's load first reaches pkg-e while second.ts's load waits: by its import chain, then by pkg-d's loadE.
				const counted = await counting("I82", () => loadRecord(path.join(dir, "index.ts")));
				first = counted.result;
				addedByFirst = counted.added;
				const beforeLoadE = evaluations("I82").length;
				requiredDuring = requireTargetAfterLoad(first);
				addedByLoadE = evaluations("I82").slice(beforeLoadE);
				const beforeSecondRequireDuring = evaluations("I82").length;
				secondRequiredDuring = requireTargetAfterLoad(held.pending);
				addedBySecondRequireDuring = evaluations("I82").slice(beforeSecondRequireDuring);
				// Host code reaches pkg-e by its absolute path while second.ts's load waits.
				const beforeHost = evaluations("I82").length;
				hostDuring = hostRequire(target);
				addedByHostDuring = evaluations("I82").slice(beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const beforeOwnedAfter = evaluations("I82").length;
			const requiredAfter = requireTargetAfterLoad(first);
			const secondRequiredAfter = requireTargetAfterLoad(second);
			const addedByOwnedAfter = evaluations("I82").slice(beforeOwnedAfter);
			const beforeHostAfter = evaluations("I82").length;
			const hostAfter = hostRequire(target);
			const addedByHostAfter = evaluations("I82").slice(beforeHostAfter);

			const firstLog = JSON.stringify({ load: addedByFirst, loadE: addedByLoadE });
			// What host code got, and every evaluation of pkg-e, for the messages of its checks.
			const named = {
				"second.ts's object": held.pending.direct,
				"index.ts's contextual package record": first.direct,
			};
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of pkg-e/index.ts: ${JSON.stringify(evaluations("I82").slice(start))}`;
			expect(
				addedBySecond,
				`${taggedOnce}: second.ts's load, which tags pkg-e, must evaluate pkg-e/index.ts once, for its own record: ${JSON.stringify(addedBySecond)}`,
			).toHaveLength(1);
			expect(
				secondRequiredBefore.obj,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("pkg-e") got another pkg-e/index.ts object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireBefore,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("pkg-e") evaluated pkg-e again`,
			).toEqual([]);
			expect(
				requiredDuring.obj,
				`${ownedRecord}: index.ts's load first reached pkg-e while second.ts's load, which tags it, was in flight, and pkg-d's require("pkg-e") in index.ts's loadE got another pkg-e/index.ts object than pkg-q's untagged import in index.ts's load. Evaluations by index.ts's load and by its loadE: ${firstLog}`,
			).toBe(first.direct);
			expect(
				addedByFirst.length + addedByLoadE.length,
				`${oneRecord}: index.ts's load and its loadE evaluated pkg-e/index.ts more than once: ${firstLog}`,
			).toBeLessThanOrEqual(1);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("pkg-e") got another pkg-e/index.ts object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireDuring,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("pkg-e") evaluated pkg-e again`,
			).toEqual([]);
			expect(
				addedByHostDuring,
				`${packageDependency}: the first host require evaluates its independent plain record once; ${observed}`,
			).toHaveLength(1);
			expect(hostDuring.obj, `The plain record must not belong to index.ts's context; ${observed}`).not.toBe(
				first.direct,
			);
			expect(hostDuring.obj, `The plain record must not belong to second.ts's context; ${observed}`).not.toBe(
				held.pending.direct,
			);
			expect(first.direct, `The two contexts must keep separate records; ${observed}`).not.toBe(held.pending.direct);
			expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("pkg-e") got another pkg-e/index.ts object than its import`,
			).toBe(held.pending.direct);
			expect(
				requiredAfter.obj,
				`${ownedRecord}: after second.ts's load settled, pkg-d's require("pkg-e") in index.ts's loadE got another pkg-e/index.ts object than pkg-q's untagged import in index.ts's load`,
			).toBe(first.direct);
			expect(
				addedByOwnedAfter,
				`${ownedRecord}: the owned require calls after second.ts's load settled evaluated pkg-e again`,
			).toEqual([]);
			expect(
				addedByHostAfter,
				`${noThirdRecord}: host code's require of pkg-e/index.ts after second.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj,
				`${packageDependency}: after second.ts's load settled, host code's require of pkg-e/index.ts must keep the same plain-path record; ${observed}`,
			).toBe(hostDuring.obj);
			expect(addedByFirst, `index.ts's context evaluates pkg-e once; ${observed}`).toHaveLength(1);
			expect(addedByLoadE, `Its owned require reuses that context's record; ${observed}`).toEqual([]);
			expect(
				evaluations("I82").slice(start),
				`Only the two contextual evaluations and the one plain evaluation occur; ${observed}`,
			).toEqual([...addedBySecond, ...addedByFirst, ...addedByHostDuring]);
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives a reload: false load's untagged import and owned require of an own ES module one record, and an unowned require the in-flight tagging load's record, before, while and after another load that tags the file is in flight", async () => {
			const dir = await fs.realpath(await writePackage(ownEsmTargetFiles("I84")));

			await expectUntaggedReachBeforeTaggingLoad({
				fixtureId: "I84",
				dir,
				file: "lib/e.ts",
				loadFirst: () => loadUntaggedRecord(path.join(dir, "index.ts")),
				untaggedExport: "direct",
				firstLoad: "index.ts's reload: false load",
				untaggedReach: 'index.ts\'s untagged relative import "./lib/e.ts"',
				ownedRequire: "index.ts's Bun require of a computed name in requireTarget",
				taggedRequire: 'require("./lib/e.ts")',
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives a reload: false load's untagged import and owned require of an own ES module one record, and an unowned require the in-flight tagging load's record, when the load first reaches the file while another load that tags it is in flight", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(ownEsmTargetFiles("I85")));
			const target = path.join(dir, "lib/e.ts");
			const start = evaluations("I85").length;

			// second.ts's load tags lib/e.ts and holds at its top-level await before index.ts's load starts.
			const { result: held, added: addedBySecond } = await counting("I85", () =>
				holdLoad("I85", path.join(dir, "second.ts")),
			);
			let secondRequiredBefore: Record<string, unknown>;
			let addedBySecondRequireBefore: string[];
			let first: Record<string, unknown>;
			let addedByFirst: string[];
			let requiredDuring: Record<string, unknown>;
			let addedByRequireDuring: string[];
			let secondRequiredDuring: Record<string, unknown>;
			let addedBySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let addedByHostDuring: string[];
			try {
				const beforeSecondRequire = evaluations("I85").length;
				secondRequiredBefore = requireTargetAfterLoad(held.pending);
				addedBySecondRequireBefore = evaluations("I85").slice(beforeSecondRequire);
				// index.ts's reload: false load first reaches lib/e.ts while second.ts's load waits: by its import, then by its requireTarget.
				const counted = await counting("I85", () => loadUntaggedRecord(path.join(dir, "index.ts")));
				first = counted.result;
				addedByFirst = counted.added;
				const beforeRequire = evaluations("I85").length;
				requiredDuring = requireTargetAfterLoad(first);
				addedByRequireDuring = evaluations("I85").slice(beforeRequire);
				const beforeSecondRequireDuring = evaluations("I85").length;
				secondRequiredDuring = requireTargetAfterLoad(held.pending);
				addedBySecondRequireDuring = evaluations("I85").slice(beforeSecondRequireDuring);
				// Host code reaches lib/e.ts by its plain path while second.ts's load waits.
				const beforeHost = evaluations("I85").length;
				hostDuring = hostRequire(target);
				addedByHostDuring = evaluations("I85").slice(beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const beforeOwnedAfter = evaluations("I85").length;
			const requiredAfter = requireTargetAfterLoad(first);
			const secondRequiredAfter = requireTargetAfterLoad(second);
			const addedByOwnedAfter = evaluations("I85").slice(beforeOwnedAfter);
			const beforeHostAfter = evaluations("I85").length;
			const hostAfter = hostRequire(target);
			const addedByHostAfter = evaluations("I85").slice(beforeHostAfter);

			const all = evaluations("I85").slice(start);
			const named = { "second.ts's object": held.pending.direct, "index.ts's untagged record": first.direct };
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of lib/e.ts: ${JSON.stringify(all)}`;
			expect(
				addedBySecond,
				`${taggedOnce}: second.ts's load, which tags lib/e.ts, must evaluate it once, for its own record: ${JSON.stringify(addedBySecond)}`,
			).toHaveLength(1);
			expect(
				secondRequiredBefore.obj,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("./lib/e.ts") got another lib/e.ts object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireBefore,
				`${ownedRecord}: before index.ts's load started, second.ts's pending require("./lib/e.ts") evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				addedByFirst,
				`${oneRecord}: index.ts's reload: false load, which first reached lib/e.ts while second.ts's load held, must evaluate it once, for its own untagged record: ${JSON.stringify(addedByFirst)}`,
			).toHaveLength(1);
			expect(
				first.direct,
				`${ownedRecord}: index.ts's untagged import of lib/e.ts, which the loader wrote, got second.ts's lib/e.ts object instead of its own load's record`,
			).not.toBe(held.pending.direct);
			expect(
				requiredDuring.obj,
				`${ownedRecord}: while second.ts's load, which tags lib/e.ts, was in flight, index.ts's Bun require of a computed name got another lib/e.ts object than index.ts's untagged import`,
			).toBe(first.direct);
			expect(
				addedByRequireDuring,
				`${ownedRecord}: while second.ts's load was in flight, index.ts's Bun require of a computed name evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("./lib/e.ts") got another lib/e.ts object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireDuring,
				`${ownedRecord}: while index.ts's load ran, second.ts's pending require("./lib/e.ts") evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				addedByHostDuring,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path while second.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostDuring.obj,
				`${unownedTagger}: host code's require of lib/e.ts by its plain path while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; ${observed}`,
			).toBe(held.pending.direct);
			expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("./lib/e.ts") got another lib/e.ts object than its import`,
			).toBe(held.pending.direct);
			expect(
				requiredAfter.obj,
				`${ownedRecord}: after second.ts's load settled, index.ts's Bun require of a computed name got another lib/e.ts object than index.ts's untagged import`,
			).toBe(first.direct);
			expect(
				addedByOwnedAfter,
				`${ownedRecord}: the owned require calls after second.ts's load settled evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				addedByHostAfter,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after second.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj === first.direct || hostAfter.obj === held.pending.direct,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after second.ts's load settled got the lib/e.ts object of neither load; ${observed}`,
			).toBe(true);
			expect(
				all,
				`${noThirdRecord}: the two loads must evaluate lib/e.ts once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(2);
		});
	});

	describe("a file that only a held load that tags it imports, which host code requires by its plain path", () => {
		// R1's package-dependency exception makes the missing plain-path record once.
		// Predicted at the member head: passes; host code adds one evaluation and keeps its separate plain-path record.
		// Predicted at 2d2c3e339550: fails; second.ts's pending require makes a plain-path record, not its tagged import.
		// Predicted at d23523483a7a: passes; its untagged ES-module hook evaluates the plain path once for host code.
		it("gives host code's require of a package-dependency ES module's plain path its own record, evaluated once and kept while and after the tagging load holds at its top-level await", async () => {
			const dir = await fs.realpath(await writePackage(heldPackageDependencyFiles("I83")));

			await expectPlainPathRequireOfHeldLoadFile({
				fixtureId: "I83",
				dir,
				file: "node_modules/pkg-e/index.ts",
				taggedRequire: 'require("pkg-e")',
				hostUsesPlainPath: true,
			});
		});

		// "With one load in flight, it shares that load's evaluation, as it does at
		// H. When two loads that tag the file are in flight, it uses the evaluation
		// of the load that started first and makes no third evaluation."
		it("gives host code's require of an own ES module's plain path the record of the in-flight load that tags the file, and later loads their own records, one evaluation per load", async () => {
			const { oneRecord, ownedRecord, taggedOnce, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(ownEsmTargetFiles("I86")));
			const target = path.join(dir, "lib/e.ts");

			const { secondObject, start } = await expectPlainPathRequireOfHeldLoadFile({
				fixtureId: "I86",
				dir,
				file: "lib/e.ts",
				taggedRequire: 'require("./lib/e.ts")',
			});

			// After host code required the plain path, a later reload: false load imports lib/e.ts.
			const { result: untaggedLater, added: addedByUntaggedLater } = await counting("I86", () =>
				loadUntaggedRecord(path.join(dir, "later.ts")),
			);
			const { result: untaggedLaterRequired, added: addedByUntaggedLaterRequire } = await counting("I86", async () =>
				requireTargetAfterLoad(untaggedLater),
			);
			const { result: hostAfterUntaggedLater, added: addedByHostAfterUntaggedLater } = await counting(
				"I86",
				async () => hostRequire(target),
			);
			// Then a later tagged load imports it.
			const { result: taggedLater, added: addedByTaggedLater } = await counting("I86", () =>
				loadRecord(path.join(dir, "later.ts")),
			);
			const { result: taggedLaterRequired, added: addedByTaggedLaterRequire } = await counting("I86", async () =>
				requireTargetAfterLoad(taggedLater),
			);
			const { result: hostAfterTaggedLater, added: addedByHostAfterTaggedLater } = await counting("I86", async () =>
				hostRequire(target),
			);

			const all = evaluations("I86").slice(start);
			const named = {
				"second.ts's object": secondObject,
				"later.ts's reload: false load's object": untaggedLater.direct,
				"later.ts's tagged load's object": taggedLater.direct,
			};
			const observed = `later.ts's reload: false load got ${observedObject(untaggedLater.direct, named)}, its tagged load got ${observedObject(taggedLater.direct, named)}, host code got ${observedObject(hostAfterUntaggedLater.obj, named)} and then ${observedObject(hostAfterTaggedLater.obj, named)}; evaluations of lib/e.ts: ${JSON.stringify(all)}`;
			expect(
				addedByUntaggedLater,
				`${oneRecord}: later.ts's reload: false load, after host code required lib/e.ts's plain path, must evaluate lib/e.ts once, for its own untagged record; ${observed}`,
			).toHaveLength(1);
			expect(
				untaggedLater.direct,
				`${ownedRecord}: later.ts's reload: false load's untagged import of lib/e.ts, which the loader wrote, got second.ts's object, the record of the plain path; ${observed}`,
			).not.toBe(secondObject);
			expect(
				untaggedLaterRequired.obj,
				`${ownedRecord}: later.ts's Bun require of a computed name in its reload: false load got another lib/e.ts object than its untagged import; ${observed}`,
			).toBe(untaggedLater.direct);
			expect(
				addedByUntaggedLaterRequire,
				`${ownedRecord}: later.ts's Bun require of a computed name in its reload: false load evaluated lib/e.ts again; ${observed}`,
			).toEqual([]);
			expect(
				addedByHostAfterUntaggedLater,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after later.ts's reload: false load evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfterUntaggedLater.obj,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after later.ts's reload: false load got another object than second.ts's, the record its first require of the path got; ${observed}`,
			).toBe(secondObject);
			expect(
				addedByTaggedLater,
				`${taggedOnce}: later.ts's tagged load must evaluate lib/e.ts once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				taggedLater.direct === secondObject || taggedLater.direct === untaggedLater.direct,
				`${oneRecord}: later.ts's tagged load's import of lib/e.ts got the object of an earlier load; ${observed}`,
			).toBe(false);
			expect(
				taggedLaterRequired.obj,
				`${ownedRecord}: later.ts's Bun require of a computed name in its tagged load got another lib/e.ts object than its tagged import; ${observed}`,
			).toBe(taggedLater.direct);
			expect(
				addedByTaggedLaterRequire,
				`${ownedRecord}: later.ts's Bun require of a computed name in its tagged load evaluated lib/e.ts again; ${observed}`,
			).toEqual([]);
			expect(
				addedByHostAfterTaggedLater,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after later.ts's tagged load evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfterTaggedLater.obj,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after later.ts's tagged load got another object than second.ts's, the record its first require of the path got; ${observed}`,
			).toBe(secondObject);
			expect(
				all,
				`${noThirdRecord}: second.ts's load, later.ts's reload: false load and later.ts's tagged load must evaluate lib/e.ts once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(3);
		});
	});

	describe("a file that a package-name path and a relative path from an own file both reach", () => {
		it("classifies the file, and each file below it, the same whichever path the walk meets first", async () => {
			const expected = Object.fromEntries(CLASSIFIED_FILES.map(({ file, expected: kind }) => [file, kind]));
			for (const [fixtureId, packageImportFirst] of [
				["I87", true],
				["I87-reversed", false],
			] as const) {
				const order = packageImportFirst
					? 'imports "pkg-x" before "./own.ts"'
					: 'imports "./own.ts" before "pkg-x"';
				const dir = await fs.realpath(await writePackage(classificationFiles(fixtureId, packageImportFirst)));

				await loadUntaggedRecord(path.join(dir, "index.ts"));

				const logged = Object.fromEntries(
					CLASSIFIED_FILES.map(({ key, file }) => [file, evaluations(`${fixtureId}.${key}`)]),
				);
				expect(
					Object.fromEntries(CLASSIFIED_FILES.map(({ file }) => [file, logged[file]?.length])),
					`index.ts's reload: false load, whose entry ${order}, must evaluate each file once: ${JSON.stringify(logged)}`,
				).toEqual(Object.fromEntries(CLASSIFIED_FILES.map(({ file }) => [file, 1])));
				const rank = codeKey(String(logged["own.ts"]?.[0])).rank;
				expect(String(rank), "The load has a numeric start rank").toMatch(/^\d+$/);
				const classified: Record<string, string> = {};
				for (const { key, file } of CLASSIFIED_FILES) {
					const evaluatedUrl = String(logged[file]?.[0]);
					expect(codeKey(evaluatedUrl), `${file} keeps this load's context key, independent of ownership`).toEqual(
						{
							rank,
							family: "omp-context",
						},
					);
					const contextual = await hostImport(`${path.join(dir, file)}${new URL(evaluatedUrl).search}`);
					const plain = hostRequire(path.join(dir, file));
					classified[file] = plain.obj === contextual.obj ? "own" : "package-dependency";
					expect(
						evaluations(`${fixtureId}.${key}`).filter(item => codeKey(item).rank === rank),
						`${file} evaluates once in the context, even after host reaches`,
					).toEqual(logged[file]);
				}
				for (const { key, file, expected: kind } of CLASSIFIED_FILES) {
					expect(
						evaluations(`${fixtureId}.${key}`).filter(item => codeKey(item).family === null),
						`${file}: only a package dependency gets one independent owner-free plain evaluation`,
					).toHaveLength(kind === "package-dependency" ? 1 : 0);
				}
				expect(
					classified,
					`index.ts's reload: false load, whose entry ${order}, keeps own host reaches contextual and package host reaches independent: ${JSON.stringify(logged)}`,
				).toEqual(expected);
			}
		});
	});

	describe("a package-dependency file that a later load's walk counts as the extension's own", () => {
		// "Oh My Pi gives every reach of that file in that load one module record:
		// an import that gets the load's `?mtime=` tag, an import that does not,
		// and a `require()`." "A call through an owned function always uses its
		// own load's record for a known graph target."
		it("gives a load's import, import() and owned require of an ES module that its walk counts as a package dependency one record, before and after another load's walk counts the file as the extension's own", async () => {
			const { oneRecord, ownedRecord, taggedOnce } = OVERLAP_PROMISES;
			for (const [fixtureId, loadFirst, firstLoad] of [
				["I88", loadRecord, "index.ts's load"],
				["I88-reload-false", loadUntaggedRecord, "index.ts's reload: false load"],
			] as const) {
				const dir = await fs.realpath(await writePackage(laterOwnPackageDependencyFiles(fixtureId)));
				const start = evaluations(fixtureId).length;

				// index.ts's walk counts pkg-f/index.ts as a package dependency: its load reaches the file only by package name.
				const { result: first, added: addedByFirst } = await counting(fixtureId, () =>
					loadFirst(path.join(dir, "index.ts")),
				);
				const { result: importedBefore, added: addedByImportBefore } = await counting(fixtureId, () =>
					importTargetAfterLoad(first),
				);
				const { result: requiredBefore, added: addedByRequireBefore } = await counting(fixtureId, async () =>
					requireTargetAfterLoad(first),
				);
				// second.ts's walk counts the file as the extension's own: it imports it by a relative path, and its load tags it.
				const { result: second, added: addedBySecond } = await counting(fixtureId, () =>
					loadRecord(path.join(dir, "second.ts")),
				);
				// index.ts's load reaches the file again, by its import() and by its owned require.
				const { result: importedAfter, added: addedByImportAfter } = await counting(fixtureId, () =>
					importTargetAfterLoad(first),
				);
				const { result: requiredAfter, added: addedByRequireAfter } = await counting(fixtureId, async () =>
					requireTargetAfterLoad(first),
				);

				const all = evaluations(fixtureId).slice(start);
				const named = { [`${firstLoad}'s object`]: first.direct, "second.ts's object": second.direct };
				const observed = `after second.ts's walk, pkg-q's import("pkg-f") in ${firstLoad} got ${observedObject(importedAfter.obj, named)} and its require("pkg-f") got ${observedObject(requiredAfter.obj, named)}; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
				expect(
					addedByFirst,
					`${oneRecord}: ${firstLoad}, which reaches pkg-f/index.ts only by package name, must evaluate it once; ${observed}`,
				).toHaveLength(1);
				expect(
					importedBefore.obj,
					`${oneRecord}: before second.ts's walk, pkg-q's import("pkg-f") in ${firstLoad} got another pkg-f/index.ts object than its static import; ${observed}`,
				).toBe(first.direct);
				expect(
					addedByImportBefore,
					`${oneRecord}: before second.ts's walk, pkg-q's import("pkg-f") in ${firstLoad} evaluated pkg-f/index.ts again; ${observed}`,
				).toEqual([]);
				expect(
					requiredBefore.obj,
					`${ownedRecord}: before second.ts's walk, pkg-q's require("pkg-f") in ${firstLoad} got another pkg-f/index.ts object than its static import; ${observed}`,
				).toBe(first.direct);
				expect(
					addedByRequireBefore,
					`${ownedRecord}: before second.ts's walk, pkg-q's require("pkg-f") in ${firstLoad} evaluated pkg-f/index.ts again; ${observed}`,
				).toEqual([]);
				expect(
					addedBySecond,
					`${taggedOnce}: second.ts's load, whose walk counts pkg-f/index.ts as the extension's own and which tags it, must evaluate it once, for its own record; ${observed}`,
				).toHaveLength(1);
				expect(
					second.direct,
					`${oneRecord}: second.ts's load got ${firstLoad}'s pkg-f/index.ts object instead of its own record; ${observed}`,
				).not.toBe(first.direct);
				expect(
					importedAfter.obj,
					`${oneRecord}: after second.ts's walk counted pkg-f/index.ts as the extension's own, pkg-q's import("pkg-f") in ${firstLoad} got another pkg-f/index.ts object than its static import; ${observed}`,
				).toBe(first.direct);
				expect(
					addedByImportAfter,
					`${oneRecord}: after second.ts's walk, pkg-q's import("pkg-f") in ${firstLoad} evaluated pkg-f/index.ts again; ${observed}`,
				).toEqual([]);
				expect(
					requiredAfter.obj,
					`${ownedRecord}: after second.ts's walk counted pkg-f/index.ts as the extension's own, pkg-q's require("pkg-f") in ${firstLoad} got another pkg-f/index.ts object than its static import; ${observed}`,
				).toBe(first.direct);
				expect(
					addedByRequireAfter,
					`${ownedRecord}: after second.ts's walk, pkg-q's require("pkg-f") in ${firstLoad} evaluated pkg-f/index.ts again; ${observed}`,
				).toEqual([]);
				expect(
					all,
					`${oneRecord}: ${firstLoad} and second.ts's load must evaluate pkg-f/index.ts once each, and no other reach may evaluate it; ${observed}`,
				).toHaveLength(2);
			}
		});
	});

	describe("a file whose plain path host code required before a load counted the file as the extension's own", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record."
		it("gives host code's require of an own ES module's plain path the record of the in-flight load that tags the file, and makes no third record, when host code first required that path while no load counted the file as its own", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(ownEsmTargetFiles("I89")));
			const target = path.join(dir, "lib/e.ts");
			const start = evaluations("I89").length;

			// Host code first requires lib/e.ts's plain path while no load's graph holds the file.
			const { result: hostFirst, added: addedByHostFirst } = await counting("I89", async () => hostRequire(target));
			// second.ts's walk counts lib/e.ts as the extension's own; its load tags the file and holds at its top-level await.
			const { result: held, added: addedBySecond } = await counting("I89", () =>
				holdLoad("I89", path.join(dir, "second.ts")),
			);
			let secondRequiredDuring: Record<string, unknown>;
			let addedBySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let addedByHostDuring: string[];
			try {
				const beforeSecondRequire = evaluations("I89").length;
				secondRequiredDuring = requireTargetAfterLoad(held.pending);
				addedBySecondRequireDuring = evaluations("I89").slice(beforeSecondRequire);
				// Host code requires the plain path again while second.ts's load waits.
				const beforeHost = evaluations("I89").length;
				hostDuring = hostRequire(target);
				addedByHostDuring = evaluations("I89").slice(beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const { result: secondRequiredAfter, added: addedBySecondRequireAfter } = await counting("I89", async () =>
				requireTargetAfterLoad(second),
			);
			// Host code requires the plain path once more after second.ts's load settled.
			const { result: hostAfter, added: addedByHostAfter } = await counting("I89", async () => hostRequire(target));

			const all = evaluations("I89").slice(start);
			const named = { "host code's first record": hostFirst.obj, "second.ts's object": held.pending.direct };
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of lib/e.ts: ${JSON.stringify(all)}`;
			expect(
				addedByHostFirst,
				`${noThirdRecord}: host code's first require of lib/e.ts by its plain path, while no load's graph held the file, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				addedBySecond,
				`${taggedOnce}: second.ts's load, which tags lib/e.ts, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				held.pending.direct,
				`${oneRecord}: second.ts's tagged import of lib/e.ts got the record of the plain path that host code's first require made; ${observed}`,
			).not.toBe(hostFirst.obj);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: second.ts's pending require("./lib/e.ts") got another lib/e.ts object than its tagged import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireDuring,
				`${ownedRecord}: second.ts's pending require("./lib/e.ts") evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				addedByHostDuring,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path while second.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostDuring.obj,
				`${unownedTagger}: host code's require of lib/e.ts by its plain path while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; ${observed}`,
			).toBe(held.pending.direct);
			expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("./lib/e.ts") got another lib/e.ts object than its import`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireAfter,
				`${ownedRecord}: second.ts's settled require("./lib/e.ts") evaluated lib/e.ts again`,
			).toEqual([]);
			expect(
				addedByHostAfter,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after second.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj === hostFirst.obj || hostAfter.obj === held.pending.direct,
				`${noThirdRecord}: host code's require of lib/e.ts by its plain path after second.ts's load settled got neither host code's first record nor second.ts's; ${observed}`,
			).toBe(true);
			expect(
				all,
				`${noThirdRecord}: host code's first require and second.ts's load must evaluate lib/e.ts once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(2);
		});
	});

	describe("a package-dependency file whose plain path an earlier load reaches, which host code requires while a later load that counts the file as the extension's own is in flight", () => {
		// Each load keeps its contextual record; the package exception reserves an owner-free plain record.
		it("gives host code an independent package plain record while both contexts keep their owned records before and after settlement (I90)", async () => {
			const { oneRecord, ownedRecord, taggedOnce, packageDependency, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(heldLaterOwnPackageDependencyFiles("I90")));
			const target = path.join(dir, "node_modules/pkg-f/index.ts");
			const start = evaluations("I90").length;

			// index.ts's walk counts pkg-f/index.ts as a package dependency reached only by package name.
			const { result: first, added: addedByFirst } = await counting("I90", () =>
				loadRecord(path.join(dir, "index.ts")),
			);
			// second.ts's walk counts the file as the extension's own; its load tags the file and holds at its top-level await.
			const { result: held, added: addedBySecond } = await counting("I90", () =>
				holdLoad("I90", path.join(dir, "second.ts")),
			);
			let secondRequiredDuring: Record<string, unknown>;
			let addedBySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let addedByHostDuring: string[];
			try {
				const beforeSecondRequire = evaluations("I90").length;
				secondRequiredDuring = requireTargetAfterLoad(held.pending);
				addedBySecondRequireDuring = evaluations("I90").slice(beforeSecondRequire);
				// Host code requires the plain path while second.ts's load waits.
				const beforeHost = evaluations("I90").length;
				hostDuring = hostRequire(target);
				addedByHostDuring = evaluations("I90").slice(beforeHost);
			} finally {
				held.release();
			}
			const second = await held.settled;
			const { result: secondRequiredAfter, added: addedBySecondRequireAfter } = await counting("I90", async () =>
				requireTargetAfterLoad(second),
			);
			// Host code requires the plain path again after second.ts's load settled.
			const { result: hostAfter, added: addedByHostAfter } = await counting("I90", async () => hostRequire(target));

			const all = evaluations("I90").slice(start);
			const named = {
				"index.ts's load's record of the plain path": first.direct,
				"second.ts's object": held.pending.direct,
			};
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
			expect(
				addedByFirst,
				`${oneRecord}: index.ts's load, which reaches pkg-f/index.ts only by package name, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				addedBySecond,
				`${taggedOnce}: second.ts's load, whose walk counts pkg-f/index.ts as the extension's own and which tags it, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				held.pending.direct,
				`${oneRecord}: second.ts's load got index.ts's load's pkg-f/index.ts object instead of its own record; ${observed}`,
			).not.toBe(first.direct);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: second.ts's pending require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its tagged import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireDuring,
				`${ownedRecord}: second.ts's pending require("./node_modules/pkg-f/index.ts") evaluated pkg-f/index.ts again; ${observed}`,
			).toEqual([]);
			expect(
				addedByHostDuring,
				`${packageDependency}: the first host require evaluates the owner-free plain record once; ${observed}`,
			).toHaveLength(1);
			expect(hostDuring.obj, `The plain record is not index.ts's contextual record; ${observed}`).not.toBe(
				first.direct,
			);
			expect(hostDuring.obj, `The plain record is not second.ts's contextual record; ${observed}`).not.toBe(
				held.pending.direct,
			);
			expect(second.direct, `${oneRecord}: second.ts's import changed objects when its await settled`).toBe(
				held.pending.direct,
			);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				addedBySecondRequireAfter,
				`${ownedRecord}: second.ts's settled require("./node_modules/pkg-f/index.ts") evaluated pkg-f/index.ts again; ${observed}`,
			).toEqual([]);
			expect(
				addedByHostAfter,
				`${noThirdRecord}: host code's require of pkg-f/index.ts by its plain path after second.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj,
				`${packageDependency}: after second.ts's load settled, host code's require of pkg-f/index.ts must keep the same plain-path record; ${observed}`,
			).toBe(hostDuring.obj);
			expect(all, `Only A's evaluation, T's evaluation and the plain evaluation occur; ${observed}`).toEqual([
				...addedByFirst,
				...addedBySecond,
				...addedByHostDuring,
			]);
		});
	});

	describe("a native plain record reserved by a package walk before the first own ES walk", () => {
		// A package classification preserves the native holder; neither load adopts it.
		it("keeps the reserved native plain record and each context's separate owned G/H records across settlement (I91)", async () => {
			const { oneRecord, ownedRecord, taggedOnce, packageDependency, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(plainPathBeforeOwnFiles("I91")));
			const target = path.join(dir, "node_modules/pkg-g/index.ts");
			/** How many evaluations of pkg-g/index.ts (`g`) and of pkg-h/index.ts (`h`) the logs hold. */
			const logged = () => ({ g: evaluations("I91").length, h: evaluations("I91.h").length });
			/** The evaluations of each file that the logs gained since `mark`. */
			const addedSince = (mark: { g: number; h: number }) => ({
				g: evaluations("I91").slice(mark.g),
				h: evaluations("I91.h").slice(mark.h),
			});
			const start = logged();

			// Host code first requires pkg-g/index.ts's plain path while no load's graph holds the file.
			const hostFirst = hostRequire(target);
			const byHostFirst = addedSince(start);
			// index.ts counts both files as dependencies and reaches each under its own contextual key.
			const beforeFirst = logged();
			const first = await loadRecord(path.join(dir, "index.ts"));
			const byFirst = addedSince(beforeFirst);
			/** index.ts's load's reaches of both files after it returned: its import() and require of pkg-g, and pkg-q's import() and Bun require of pkg-h. */
			const firstReaches = async () => ({
				importG: (await callImport(first, "importG")).obj,
				requireG: callReach(first, "requireG").obj,
				importH: (await callImport(first, "importH")).obj,
				requireH: callReach(first, "requireH").obj,
			});
			/** second.ts's own requires of pkg-g (`g`) and of pkg-h (`h`). */
			const secondReaches = (mod: Record<string, unknown>) => ({
				g: callReach(mod, "requireTarget").obj,
				h: callReach(mod, "requireH").obj,
			});
			const beforeFirstReaches = logged();
			const firstBefore = await firstReaches();
			const byFirstBefore = addedSince(beforeFirstReaches);

			// second.ts first counts both files as own, but index.ts's package classification
			// reserves the existing native G plain record. Both contexts keep separate G/H records.
			const beforeSecond = logged();
			const held = await holdLoad("I91", path.join(dir, "second.ts"));
			const bySecond = addedSince(beforeSecond);
			let hostImportDuring: Record<string, unknown>;
			let byHostImportDuring: { g: string[]; h: string[] };
			let hostRequireDuring: Record<string, unknown>;
			let byHostRequireDuring: { g: string[]; h: string[] };
			let secondDuring: { g: unknown; h: unknown };
			let bySecondDuring: { g: string[]; h: string[] };
			let firstDuring: { importG: unknown; requireG: unknown; importH: unknown; requireH: unknown };
			let byFirstDuring: { g: string[]; h: string[] };
			let beforeSecondSettled: { g: number; h: number };
			try {
				// Host code imports the reserved native plain path, then requires it.
				const beforeHostImport = logged();
				hostImportDuring = await hostImport(target);
				byHostImportDuring = addedSince(beforeHostImport);
				const beforeHostRequire = logged();
				hostRequireDuring = hostRequire(target);
				byHostRequireDuring = addedSince(beforeHostRequire);
				const beforeSecondReaches = logged();
				secondDuring = secondReaches(held.pending);
				bySecondDuring = addedSince(beforeSecondReaches);
				const beforeFirstDuring = logged();
				firstDuring = await firstReaches();
				byFirstDuring = addedSince(beforeFirstDuring);
			} finally {
				beforeSecondSettled = logged();
				held.release();
			}
			const second = await held.settled;
			const bySecondSettled = addedSince(beforeSecondSettled);
			// After second.ts's load settled: host code's require, then its import(), and each load's reaches again.
			const beforeHostRequireAfter = logged();
			const hostRequireAfter = hostRequire(target);
			const byHostRequireAfter = addedSince(beforeHostRequireAfter);
			const beforeHostImportAfter = logged();
			const hostImportAfter = await hostImport(target);
			const byHostImportAfter = addedSince(beforeHostImportAfter);
			const beforeSecondAfter = logged();
			const secondAfter = secondReaches(second);
			const bySecondAfter = addedSince(beforeSecondAfter);
			const beforeFirstAfter = logged();
			const firstAfter = await firstReaches();
			const byFirstAfter = addedSince(beforeFirstAfter);

			const all = addedSince(start);
			const named = {
				"host code's reserved native record": hostFirst.obj,
				"index.ts's load's object": first.direct,
				"second.ts's object": held.pending.direct,
				"host code's package-dependency plain-path record": hostImportDuring.obj,
			};
			const observed = `host code's import() got ${observedObject(hostImportDuring.obj, named)} and its require ${observedObject(hostRequireDuring.obj, named)} while second.ts's load held, and its require ${observedObject(hostRequireAfter.obj, named)} and its import() ${observedObject(hostImportAfter.obj, named)} after it settled; evaluations of pkg-g/index.ts: ${JSON.stringify(all.g)}`;
			const namedH = {
				"index.ts's contextual record": first.directH,
				"second.ts's object": held.pending.directH,
			};
			const observedH = `pkg-q's import("pkg-h") in index.ts's load got ${observedObject(firstDuring.importH, namedH)} and its require("pkg-h") ${observedObject(firstDuring.requireH, namedH)} while second.ts's load held, and ${observedObject(firstAfter.importH, namedH)} and ${observedObject(firstAfter.requireH, namedH)} after it settled; evaluations of pkg-h/index.ts: ${JSON.stringify(all.h)}`;

			// Each context owns its records independently of the native holder.
			expect(
				byHostFirst.g,
				`${noThirdRecord}: host code's first require of pkg-g/index.ts by its plain path, while no load's graph held the file, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				byHostFirst.h,
				`${oneRecord}: host code's initial native require of pkg-g/index.ts must not evaluate pkg-h/index.ts; ${observedH}`,
			).toEqual([]);
			expect(
				byFirst.g,
				`${taggedOnce}: index.ts's load, which tags pkg-g/index.ts, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				byFirst.h,
				`${oneRecord}: index.ts's load, which reaches pkg-h/index.ts only by package names, must evaluate it once; ${observedH}`,
			).toHaveLength(1);
			expect(
				first.direct,
				`${oneRecord}: index.ts's tagged import of pkg-g/index.ts got the record of the plain path that host code's first require made; ${observed}`,
			).not.toBe(hostFirst.obj);
			expect(
				firstBefore.importG,
				`${oneRecord}: before second.ts's walk, index.ts's import("pkg-g") got another pkg-g/index.ts object than its import; ${observed}`,
			).toBe(first.direct);
			expect(
				firstBefore.requireG,
				`${ownedRecord}: before second.ts's walk, index.ts's require("pkg-g") got another pkg-g/index.ts object than its import; ${observed}`,
			).toBe(first.direct);
			expect(
				firstBefore.importH,
				`${oneRecord}: before second.ts's walk, pkg-q's import("pkg-h") in index.ts's load got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				firstBefore.requireH,
				`${ownedRecord}: before second.ts's walk, pkg-q's require("pkg-h") in index.ts's load got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				byFirstBefore,
				`${oneRecord}: before second.ts's walk, index.ts's load's reaches of both files evaluated one again; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				bySecond.g,
				`${taggedOnce}: second.ts's load, which tags pkg-g/index.ts, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				bySecond.h,
				`${taggedOnce}: second.ts's load, which tags pkg-h/index.ts, must evaluate it once, for its own record; ${observedH}`,
			).toHaveLength(1);
			expect(
				held.pending.direct === hostFirst.obj || held.pending.direct === first.direct,
				`${oneRecord}: second.ts's load got an earlier record of pkg-g/index.ts instead of its own; ${observed}`,
			).toBe(false);
			expect(
				held.pending.directH,
				`${oneRecord}: second.ts's load got index.ts's load's pkg-h/index.ts object instead of its own record; ${observedH}`,
			).not.toBe(first.directH);

			// While second.ts's load holds.
			expect(
				byHostRequireDuring,
				`${packageDependency}: check 1, host code's require after its post-delete import must reuse that plain-path record and evaluate neither file; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				hostRequireDuring.obj,
				`${packageDependency}: check 1, host code's require while second.ts holds must reuse the independent plain-path record that its post-delete import got; ${observed}`,
			).toBe(hostImportDuring.obj);
			expect(
				byHostImportDuring.g,
				`${packageDependency}: the reserved native plain record adds no new G evaluation; ${observed}`,
			).toEqual([]);
			expect(hostImportDuring.obj, `The package exception retains the original native holder; ${observed}`).toBe(
				hostFirst.obj,
			);
			expect(
				byHostImportDuring.h,
				`${oneRecord}: host code's import of G must not evaluate contextual H; ${observedH}`,
			).toEqual([]);
			for (const [name, obj] of [
				["index.ts's tagged record", first.direct],
				["second.ts's tagged record", held.pending.direct],
			] as const) {
				expect(
					hostImportDuring.obj,
					`${packageDependency}: the reserved native record must not borrow ${name}; ${observed}`,
				).not.toBe(obj);
			}
			expect(
				secondDuring.g === held.pending.direct && secondDuring.h === held.pending.directH,
				`${ownedRecord}: check 3, second.ts's pending requires of pkg-g/index.ts and pkg-h/index.ts got other objects than its tagged imports; ${observed}; ${observedH}`,
			).toBe(true);
			expect(
				bySecondDuring,
				`${ownedRecord}: check 3, second.ts's pending requires evaluated a file again; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				firstDuring.importG,
				`${oneRecord}: check 3, index.ts's import("pkg-g") while second.ts's load held got another pkg-g/index.ts object than its import; ${observed}`,
			).toBe(first.direct);
			expect(
				firstDuring.requireG,
				`${ownedRecord}: check 3, index.ts's require("pkg-g") while second.ts's load held got another pkg-g/index.ts object than its import; ${observed}`,
			).toBe(first.direct);
			expect(
				byFirstDuring.g,
				`${ownedRecord}: check 3, index.ts's reaches of pkg-g/index.ts while second.ts's load held evaluated it again; ${observed}`,
			).toEqual([]);
			expect(
				firstDuring.importH,
				`${oneRecord}: check 4, pkg-q's import("pkg-h") in index.ts's load while second.ts's load held got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				firstDuring.requireH,
				`${ownedRecord}: check 4, pkg-q's require("pkg-h") in index.ts's load while second.ts's load held got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				byFirstDuring.h,
				`${ownedRecord}: check 4, index.ts's load's reaches of pkg-h/index.ts while second.ts's load held evaluated it again; ${observedH}`,
			).toEqual([]);

			// After second.ts's load settled.
			expect(
				second.direct === held.pending.direct && second.directH === held.pending.directH,
				`${oneRecord}: check 3, second.ts's imports changed objects when its await settled; ${observed}; ${observedH}`,
			).toBe(true);
			expect(
				byHostRequireAfter,
				`${packageDependency}: check 1, host code's require after second.ts settles must reuse its post-delete plain-path record and evaluate neither file; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				hostRequireAfter.obj,
				`${packageDependency}: check 1, host code's require after second.ts settles must retain the independent plain-path record from its first post-delete import; ${observed}`,
			).toBe(hostImportDuring.obj);
			expect(
				byHostImportAfter,
				`${packageDependency}: check 2, host code's import after second.ts settles must reuse its post-delete plain-path record and evaluate neither file; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				hostImportAfter.obj,
				`${packageDependency}: check 2, host code's import after second.ts settles must retain the independent plain-path record from its first post-delete import; ${observed}`,
			).toBe(hostImportDuring.obj);
			expect(
				secondAfter.g === held.pending.direct && secondAfter.h === held.pending.directH,
				`${ownedRecord}: check 3, second.ts's settled requires of pkg-g/index.ts and pkg-h/index.ts got other objects than its imports; ${observed}; ${observedH}`,
			).toBe(true);
			expect(
				bySecondAfter,
				`${ownedRecord}: check 3, second.ts's settled requires evaluated a file again; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				firstAfter.importG === first.direct && firstAfter.requireG === first.direct,
				`${ownedRecord}: check 3, index.ts's import("pkg-g") and require("pkg-g") after second.ts's load settled got another pkg-g/index.ts object than its import; ${observed}`,
			).toBe(true);
			expect(
				firstAfter.importH,
				`${oneRecord}: check 4, pkg-q's import("pkg-h") in index.ts's load after second.ts's load settled got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				firstAfter.requireH,
				`${ownedRecord}: check 4, pkg-q's require("pkg-h") in index.ts's load after second.ts's load settled got another pkg-h/index.ts object than its import; ${observedH}`,
			).toBe(first.directH);
			expect(
				byFirstAfter,
				`${ownedRecord}: checks 3 and 4, index.ts's load's reaches of both files after second.ts's load settled evaluated one again; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				bySecondSettled,
				`${ownedRecord}: releasing second.ts's await must not evaluate either file again; ${observed}; ${observedH}`,
			).toEqual({ g: [], h: [] });
			expect(
				all.g,
				"G has one native evaluation and one evaluation per context, with no additional plain evaluation",
			).toEqual([...byHostFirst.g, ...byFirst.g, ...bySecond.g]);
			expect(all.h, "H has one evaluation per context and no host plain evaluation").toEqual([
				...byFirst.h,
				...bySecond.h,
			]);
		});
	});

	describe("a package-dependency file that a load first reaches after another load's walk counts the file as the extension's own", () => {
		// "Oh My Pi gives every reach of that file in that load one module record:
		// an import that gets the load's `?mtime=` tag, an import that does not,
		// and a `require()`." "A call through an owned function always uses its
		// own load's record for a known graph target." R1's package-dependency
		// exception keeps host code's unowned requires on the plain-path record.
		// Each context keeps its F/D records; host code materializes the independent plain closure once.
		it("gives a load's first import() and owned require of an ES module that its walk counts as a package dependency the load's own record, while and after another load that counts the file as the extension's own and tags it holds at its top-level await", async () => {
			const { oneRecord, ownedRecord, taggedOnce, packageDependency, noThirdRecord } = OVERLAP_PROMISES;
			/** Whether host code keeps an owner-free plain object distinct from both contexts, by fixture. */
			const hostGotPlainPathObject: Record<string, boolean> = {};
			const hostObservations: string[] = [];
			for (const [fixtureId, importsD] of [
				["I92", false],
				["I92-non-leaf", true],
			] as const) {
				const dir = await fs.realpath(await writePackage(lateReachPackageDependencyFiles(fixtureId, importsD)));
				const target = path.join(dir, "node_modules/pkg-f/index.ts");
				/** How many evaluations of pkg-f/index.ts (`f`) and of pkg-d/index.ts (`d`) the logs hold. */
				const logged = () => ({ f: evaluations(fixtureId).length, d: evaluations(`${fixtureId}.d`).length });
				/** The evaluations of each file that the logs gained since `mark`. */
				const addedSince = (mark: { f: number; d: number }) => ({
					f: evaluations(fixtureId).slice(mark.f),
					d: evaluations(`${fixtureId}.d`).slice(mark.d),
				});
				const start = logged();

				// index.ts's walk counts pkg-f/index.ts as a package dependency; its load does not reach the file yet.
				const first = await loadRecord(path.join(dir, "index.ts"));
				const byFirst = addedSince(start);
				// second.ts's walk counts the file as the extension's own; its load tags the file and holds at its top-level await.
				const beforeSecond = logged();
				const held = await holdLoad(fixtureId, path.join(dir, "second.ts"));
				const bySecond = addedSince(beforeSecond);
				let secondRequiredDuring: Record<string, unknown>;
				let bySecondRequireDuring: { f: string[]; d: string[] };
				let importedDuring: Record<string, unknown>;
				let requiredDuring: Record<string, unknown>;
				let byFirstDuring: { f: string[]; d: string[] };
				let hostDuring: Record<string, unknown>;
				let byHostDuring: { f: string[]; d: string[] };
				try {
					const beforeSecondRequire = logged();
					secondRequiredDuring = requireTargetAfterLoad(held.pending);
					bySecondRequireDuring = addedSince(beforeSecondRequire);
					// index.ts's load first reaches pkg-f/index.ts while second.ts's load waits: by pkg-q's import(), then by its require.
					const beforeFirstReaches = logged();
					importedDuring = await importTargetAfterLoad(first);
					requiredDuring = requireTargetAfterLoad(first);
					byFirstDuring = addedSince(beforeFirstReaches);
					// Host code requires the plain path while second.ts's load waits.
					const beforeHost = logged();
					hostDuring = hostRequire(target);
					byHostDuring = addedSince(beforeHost);
				} finally {
					held.release();
				}
				const second = await held.settled;
				const beforeOwnedAfter = logged();
				const importedAfter = await importTargetAfterLoad(first);
				const requiredAfter = requireTargetAfterLoad(first);
				const secondRequiredAfter = requireTargetAfterLoad(second);
				const byOwnedAfter = addedSince(beforeOwnedAfter);
				// Host code requires the plain path again after second.ts's load settled.
				const beforeHostAfter = logged();
				const hostAfter = hostRequire(target);
				const byHostAfter = addedSince(beforeHostAfter);

				const all = addedSince(start);
				// What index.ts's load and host code got, and every evaluation, for the messages of the checks.
				const named = {
					"second.ts's object": held.pending.direct,
					"the object of index.ts's first import()": importedDuring.obj,
				};
				const observed = [
					`${fixtureId}: index.ts's first import("pkg-f"), while second.ts's load held, got ${observedObject(importedDuring.obj, { "second.ts's object": held.pending.direct })}, and its require("pkg-f") then got ${observedObject(requiredDuring.obj, named)}`,
					`after second.ts's load settled, its import() got ${observedObject(importedAfter.obj, named)} and its require ${observedObject(requiredAfter.obj, named)}`,
					`host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled`,
					`evaluations of pkg-f/index.ts: ${JSON.stringify(all.f)}`,
					...(importsD
						? [
								`pkg-f/index.ts's import of pkg-d in index.ts's load got ${observedObject(importedDuring.dObj, { "index.ts's load's pkg-d object": first.directD, "second.ts's pkg-d object": held.pending.directD })}`,
								`evaluations of pkg-d/index.ts: ${JSON.stringify(all.d)}`,
							]
						: []),
				].join("; ");
				expect(
					byFirst.f,
					`${oneRecord}: index.ts's load, whose walk counts pkg-f/index.ts as a package dependency and which reaches it only in functions it calls later, evaluated it while it loaded; ${observed}`,
				).toEqual([]);
				expect(
					bySecond.f,
					`${taggedOnce}: second.ts's load, whose walk counts pkg-f/index.ts as the extension's own and which tags it, must evaluate it once, for its own record; ${observed}`,
				).toHaveLength(1);
				expect(
					secondRequiredDuring.obj,
					`${ownedRecord}: second.ts's pending require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its tagged import; ${observed}`,
				).toBe(held.pending.direct);
				expect(
					bySecondRequireDuring,
					`${ownedRecord}: second.ts's pending require("./node_modules/pkg-f/index.ts") evaluated a file again; ${observed}`,
				).toEqual({ f: [], d: [] });
				expect(
					requiredDuring.obj,
					`${ownedRecord}: index.ts's load first reached pkg-f/index.ts while second.ts's load, which tags it, held, and pkg-q's require("pkg-f") in index.ts's requireTarget got second.ts's object instead of its own load's record; ${observed}`,
				).not.toBe(held.pending.direct);
				expect(
					requiredDuring.obj,
					`${oneRecord}: pkg-q's require("pkg-f") in index.ts's requireTarget got another pkg-f/index.ts object than pkg-q's import("pkg-f") in index.ts's importTarget; ${observed}`,
				).toBe(importedDuring.obj);
				expect(
					byFirstDuring.f,
					`${oneRecord}: index.ts's import() and require of pkg-f/index.ts, its load's first reaches of the file, must evaluate it once, for its own record; ${observed}`,
				).toHaveLength(1);
				if (importsD) {
					expect(
						byFirst.d,
						`${oneRecord}: index.ts's load, which reaches pkg-d/index.ts by pkg-q's import, must evaluate it once; ${observed}`,
					).toHaveLength(1);
					expect(
						importedDuring.dObj,
						`${oneRecord}: pkg-f/index.ts's import of pkg-d in index.ts's load got another pkg-d/index.ts object than pkg-q's import of pkg-d in the same load; ${observed}`,
					).toBe(first.directD);
					expect(
						byFirstDuring.d,
						`${oneRecord}: index.ts's first reaches of pkg-f/index.ts evaluated pkg-d/index.ts again; ${observed}`,
					).toEqual([]);
					expect(
						bySecond.d,
						`${taggedOnce}: second.ts's load, which tags pkg-d/index.ts, must evaluate it once, for its own record; ${observed}`,
					).toHaveLength(1);
					expect(
						held.pending.directD,
						`${oneRecord}: second.ts's load got index.ts's load's pkg-d/index.ts object instead of its own record; ${observed}`,
					).not.toBe(first.directD);
					expect(byHostDuring.d, `The host plain F closure evaluates plain D once; ${observed}`).toHaveLength(1);
					expect(hostDuring.dObj, `Plain D must not adopt A's D; ${observed}`).not.toBe(first.directD);
					expect(hostDuring.dObj, `Plain D must not adopt T's D; ${observed}`).not.toBe(held.pending.directD);
					expect(all.d, `D has one evaluation per context plus its one plain evaluation; ${observed}`).toEqual([
						...byFirst.d,
						...bySecond.d,
						...byHostDuring.d,
					]);
				}
				expect(
					second.direct,
					`${oneRecord}: second.ts's import changed objects when its await settled; ${observed}`,
				).toBe(held.pending.direct);
				expect(
					secondRequiredAfter.obj,
					`${ownedRecord}: second.ts's settled require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its import; ${observed}`,
				).toBe(held.pending.direct);
				expect(
					importedAfter.obj,
					`${oneRecord}: after second.ts's load settled, pkg-q's import("pkg-f") in index.ts's load got another pkg-f/index.ts object than its first import(); ${observed}`,
				).toBe(importedDuring.obj);
				expect(
					requiredAfter.obj,
					`${ownedRecord}: after second.ts's load settled, pkg-q's require("pkg-f") in index.ts's load got another pkg-f/index.ts object than its first import(); ${observed}`,
				).toBe(importedDuring.obj);
				expect(
					byOwnedAfter,
					`${ownedRecord}: the owned reaches of pkg-f/index.ts after second.ts's load settled evaluated a file again; ${observed}`,
				).toEqual({ f: [], d: [] });
				expect(
					byHostDuring.f,
					`The first host require evaluates the independent plain F once; ${observed}`,
				).toHaveLength(1);
				if (!importsD) expect(byHostDuring.d, "The leaf fixture has no D evaluation").toEqual([]);
				expect(
					byHostAfter,
					`${noThirdRecord}: host code's require of pkg-f/index.ts by its plain path after second.ts's load settled evaluated a file; ${observed}`,
				).toEqual({ f: [], d: [] });
				expect(
					hostAfter.obj,
					`${packageDependency}: after settlement host code keeps its owner-free plain record; ${observed}`,
				).toBe(hostDuring.obj);
				expect(all.f, `F has one evaluation per context plus its one plain evaluation; ${observed}`).toEqual([
					...bySecond.f,
					...byFirstDuring.f,
					...byHostDuring.f,
				]);
				hostGotPlainPathObject[fixtureId] =
					hostDuring.obj !== held.pending.direct &&
					hostDuring.obj !== importedDuring.obj &&
					hostAfter.obj === hostDuring.obj;
				hostObservations.push(observed);
			}
			// The package-dependency observation, checked once every fixture's checks above passed.
			expect(
				hostGotPlainPathObject,
				`${packageDependency}: both fixtures keep an owner-free plain F record separate from each context; ${hostObservations.join("; ")}`,
			).toEqual({ I92: true, "I92-non-leaf": true });
		});
	});

	describe("a file that an untagged package-dependency module shared by two loads imports, which one load's walk counts as a package dependency and the other's as the extension's own", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`."
		it("keeps direct and through-package reaches identical within each reload: false context, with distinct F/M records across contexts (I93)", async () => {
			const { oneRecord } = OVERLAP_PROMISES;
			/** Whether index.ts's reach of pkg-f/index.ts through pkg-m got the object of its own reach, by fixture. */
			const oneObject: Record<string, boolean> = {};
			const observations: string[] = [];
			for (const [fixtureId, directFirst, ownReach] of [
				["I93-direct-later", false, 'import("pkg-f"), called after second.ts\'s load'],
				["I93", true, 'static import of "pkg-f", run before second.ts\'s walk'],
			] as const) {
				const dir = await fs.realpath(await writePackage(sharedPackageDependencyFiles(fixtureId, directFirst)));
				const start = evaluations(fixtureId).length;

				// index.ts's walk counts pkg-f/index.ts and pkg-m/index.ts as package dependencies.
				const { result: first, added: addedByFirst } = await counting(fixtureId, () =>
					loadUntaggedRecord(path.join(dir, "index.ts")),
				);
				// second.ts counts F as own, and materializes its own contextual M and F.
				const { result: second, added: bySecond } = await counting(fixtureId, () =>
					loadUntaggedRecord(path.join(dir, "second.ts")),
				);
				// index.ts's load reaches pkg-f/index.ts by its own reach, then through pkg-m.
				const { result: direct, added: addedByDirect } = await counting(fixtureId, async () =>
					directFirst ? first.direct : (await callImport(first, "importF")).obj,
				);
				const { result: firstM, added: addedByImportM } = await counting(fixtureId, () =>
					callImport(first, "importM"),
				);
				const throughM = firstM.objFromF;

				/** The URL of the evaluation that allocated `got`, a pkg-f/index.ts object. */
				const evaluatedAs = (got: unknown): string => (isRecord(got) ? String(got.evaluatedAs) : "no object");
				const observed = `${fixtureId}: index.ts's ${ownReach} got the pkg-f/index.ts object evaluated as ${evaluatedAs(direct)}, and its import("pkg-m") the one evaluated as ${evaluatedAs(throughM)}; second.ts's relative import got ${evaluatedAs(second.direct)} and its import of pkg-m ${evaluatedAs(second.viaM)}; evaluations of pkg-f/index.ts: ${JSON.stringify(evaluations(fixtureId).slice(start))}`;
				expect(
					addedByFirst.length + addedByDirect.length + addedByImportM.length,
					`${oneRecord}: index.ts's reload: false load and its reaches of pkg-f/index.ts evaluated the file more than once; ${observed}`,
				).toBeLessThanOrEqual(1);
				expect(
					addedByFirst.length + addedByDirect.length + addedByImportM.length,
					`A evaluates F exactly once; ${observed}`,
				).toBe(1);
				expect(bySecond, `X evaluates its own F exactly once; ${observed}`).toHaveLength(1);
				expect(second.viaM, `X's package and direct reaches agree; ${observed}`).toBe(second.direct);
				expect(direct, `A and X keep distinct F records; ${observed}`).not.toBe(second.direct);
				expect(firstM.moduleObj, `A and X keep distinct M records; ${observed}`).not.toBe(second.mObj);
				expect(
					evaluations(fixtureId)
						.slice(start)
						.filter(item => codeKey(item).family === null),
					"No host reach requests a plain F evaluation",
				).toEqual([]);
				oneObject[fixtureId] = throughM === direct;
				observations.push(observed);
			}
			// Checked once both fixtures ran, so that the message records each one's objects.
			expect(
				oneObject,
				`${oneRecord}: index.ts's reload: false load got another pkg-f/index.ts object through pkg-m, the untagged module that it shares with second.ts's reload: false load, than by its own reach of the file; ${observations.join("; ")}`,
			).toEqual({ "I93-direct-later": true, I93: true });
		});
	});

	describe("a package-dependency file whose plain path host code requires while a load that counts the file as the extension's own holds", () => {
		// "Oh My Pi gives every reach of that file in that load one module record:
		// an import that gets the load's `?mtime=` tag, an import that does not,
		// and a `require()`." "Only a call through an excluded, unowned function
		// uses the record of the one load that tags its target, or of the load
		// that started first. It makes no third record." The package-dependency
		// exception: once a load's walk counts the file as a package dependency,
		// host code's require gets an owner-free plain-path record, separate
		// from the contextual record of each load.
		it("gives a load whose walk counts an ES module as a package dependency one record of it that is not the in-flight tagging load's, and host code the tagging load's record or the plain-path record, whether that walk runs before or after host code's require", async () => {
			const { oneRecord, taggedOnce, unownedTagger } = OVERLAP_PROMISES;
			for (const [fixtureId, hostFirst] of [
				["I94", false],
				["I94-host-first", true],
			] as const) {
				const order = hostFirst
					? "host code's first require ran before index.ts's walk"
					: "index.ts's walk ran before second.ts's load";
				const dir = await fs.realpath(await writePackage(lateReachPackageDependencyFiles(fixtureId, false)));
				const target = path.join(dir, "node_modules/pkg-f/index.ts");
				const start = evaluations(fixtureId).length;
				// index.ts's walk counts pkg-f/index.ts as a package dependency; its load does not reach the file yet.
				// It runs before second.ts's load, or, host code first, after host code's first require.
				let firstLoad = hostFirst
					? undefined
					: await counting(fixtureId, () => loadRecord(path.join(dir, "index.ts")));
				// second.ts's walk counts the file as the extension's own; its load tags the file and holds at its top-level await.
				const { result: held, added: bySecond } = await counting(fixtureId, () =>
					holdLoad(fixtureId, path.join(dir, "second.ts")),
				);
				let first: Record<string, unknown>;
				let byFirst: string[];
				let hostFirstRequire: Record<string, unknown>;
				let importedDuring: Record<string, unknown>;
				let requiredDuring: Record<string, unknown>;
				let byFirstReaches: string[];
				let hostLaterRequire: Record<string, unknown>;
				try {
					// Host code requires the plain path while second.ts's load waits.
					hostFirstRequire = hostRequire(target);
					firstLoad ??= await counting(fixtureId, () => loadRecord(path.join(dir, "index.ts")));
					({ result: first, added: byFirst } = firstLoad);
					// index.ts's load first reaches pkg-f/index.ts while second.ts's load waits: by pkg-q's import(), then by its require.
					const beforeFirstReaches = evaluations(fixtureId).length;
					importedDuring = await importTargetAfterLoad(first);
					requiredDuring = requireTargetAfterLoad(first);
					byFirstReaches = evaluations(fixtureId).slice(beforeFirstReaches);
					// Host code requires the plain path again while second.ts's load waits.
					hostLaterRequire = hostRequire(target);
				} finally {
					held.release();
				}
				await held.settled;
				const beforeFirstAfter = evaluations(fixtureId).length;
				const importedAfter = await importTargetAfterLoad(first);
				const requiredAfter = requireTargetAfterLoad(first);
				const byFirstAfter = evaluations(fixtureId).slice(beforeFirstAfter);
				// Host code requires the plain path once more after second.ts's load settled.
				const hostAfter = hostRequire(target);

				const all = evaluations(fixtureId).slice(start);
				/** The evaluations of pkg-f/index.ts by its plain path: those whose URL carries no query. */
				const byPlainPath = all.filter(evaluated => codeKey(evaluated).family === null);
				const named = {
					"second.ts's object": held.pending.direct,
					"the object of index.ts's first import()": importedDuring.obj,
				};
				const observed = `${fixtureId} (${order}): host code's first require, while second.ts's load held, got ${observedObject(hostFirstRequire.obj, named)}; index.ts's first import("pkg-f") got ${observedObject(importedDuring.obj, named)} and its require("pkg-f") ${observedObject(requiredDuring.obj, named)}; host code's later require, while second.ts's load held, got ${observedObject(hostLaterRequire.obj, named)}, and after it settled ${observedObject(hostAfter.obj, named)}; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
				expect(
					byFirst,
					`${oneRecord}: index.ts's load, whose walk counts pkg-f/index.ts as a package dependency and which reaches it only in functions it calls later, evaluated it while it loaded; ${observed}`,
				).toEqual([]);
				expect(
					bySecond,
					`${taggedOnce}: second.ts's load, whose walk counts pkg-f/index.ts as the extension's own and which tags it, must evaluate it once, for its own record; ${observed}`,
				).toHaveLength(1);
				expectLateReachOwnRecord(
					{ importedDuring, requiredDuring, importedAfter, requiredAfter },
					[...byFirst, ...byFirstReaches, ...byFirstAfter],
					held.pending.direct,
					observed,
				);
				if (hostFirst) {
					expect(
						hostFirstRequire.obj,
						`${unownedTagger}: as no walk counted pkg-f/index.ts as a package dependency yet: host code's first require of its plain path while second.ts's load, the one in flight that tags it, held got another object than second.ts's import; ${observed}`,
					).toBe(held.pending.direct);
				} else {
					expect(
						hostFirstRequire.obj !== held.pending.direct && hostFirstRequire.obj !== importedDuring.obj,
						`The package exception gives the first host call an independent plain record; ${observed}`,
					).toBe(true);
				}
				expect(
					hostLaterRequire.obj !== held.pending.direct && hostLaterRequire.obj !== importedDuring.obj,
					`After package discovery host code gets the independent plain record; ${observed}`,
				).toBe(true);
				expect(hostAfter.obj, `After settlement host code keeps its independent plain record; ${observed}`).toBe(
					hostLaterRequire.obj,
				);
				if (!hostFirst)
					expect(hostLaterRequire.obj, "The first package-exception holder stays bound").toBe(
						hostFirstRequire.obj,
					);
				expect(byPlainPath, `The owner-free plain record evaluates once; ${observed}`).toHaveLength(1);
				expect(byFirstReaches, `A's first reaches evaluate F once in A; ${observed}`).toHaveLength(1);
				expect(
					all.filter(item => !bySecond.includes(item) && !byFirstReaches.includes(item)),
					`Only the plain evaluation occurs outside the two contexts; ${observed}`,
				).toEqual(byPlainPath);
			}
		});
	});

	describe("an own ES module that host code imports natively before any load's graph holds it and requires while a load that tags it holds, which a later load's walk counts as a package dependency", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." The package-dependency exception: once a load's
		// walk counts the file as a package dependency, host code's require of its
		// plain path may get the plain-path record, which adds at most one
		// evaluation.
		// R1 leaves out a native load, by code outside every extension load, of
		// an extension's file by its plain path before the loader's hook serves
		// that file: host code's first import() here. Its native evaluation and
		// holder are counted apart from both contexts and the later plain exception.
		// Predicted at 2d2c3e339550: fails at the check that host code's require
		// while second.ts's load holds gets the record of that load, the one in
		// flight that tags the file: it got host code's first record, the native
		// ES record that Bun keeps under the plain path, as no loader code
		// serves a path that Bun already holds. Every check before it passes.
		// Predicted at d23523483a7a: fails at the check that host code's require
		// while second.ts's load holds gets the record of that load, the one in
		// flight that tags the file: it got host code's first record, which the
		// loader keeps. Every check before it passes.
		it("gives host code's require of the plain path the in-flight tagging load's record and each load its own record, and makes no evaluation but one per load, after host code's native import of the file", async () => {
			const { oneRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(lateReachPackageDependencyFiles("I95", false)));
			const target = path.join(dir, "node_modules/pkg-f/index.ts");
			const start = evaluations("I95").length;

			// Host code imports pkg-f/index.ts's plain path while no load's graph holds the file: Bun loads it natively, with no hook.
			const { result: hostFirst, added: byHostFirst } = await counting("I95", () => hostImport(target));
			// second.ts's walk counts the file as the extension's own; its load tags the file and holds at its top-level await.
			const { result: held, added: bySecond } = await counting("I95", () =>
				holdLoad("I95", path.join(dir, "second.ts")),
			);
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			let first: Record<string, unknown>;
			let byFirst: string[];
			let importedDuring: Record<string, unknown>;
			let requiredDuring: Record<string, unknown>;
			let byFirstReaches: string[];
			let hostLater: Record<string, unknown>;
			let byHostLater: string[];
			try {
				// Host code requires the plain path while second.ts's load holds, before any walk counts the file as a package dependency.
				({ result: hostDuring, added: byHostDuring } = await counting("I95", async () => hostRequire(target)));
				// index.ts's walk counts the file as a package dependency; its load does not reach the file yet.
				({ result: first, added: byFirst } = await counting("I95", () => loadRecord(path.join(dir, "index.ts"))));
				// index.ts's load first reaches the file while second.ts's load holds: by pkg-q's import(), then by its require.
				const beforeFirstReaches = evaluations("I95").length;
				importedDuring = await importTargetAfterLoad(first);
				requiredDuring = requireTargetAfterLoad(first);
				byFirstReaches = evaluations("I95").slice(beforeFirstReaches);
				// Host code requires the plain path again while second.ts's load holds.
				({ result: hostLater, added: byHostLater } = await counting("I95", async () => hostRequire(target)));
			} finally {
				held.release();
			}
			const second = await held.settled;
			const beforeFirstAfter = evaluations("I95").length;
			const importedAfter = await importTargetAfterLoad(first);
			const requiredAfter = requireTargetAfterLoad(first);
			const byFirstAfter = evaluations("I95").slice(beforeFirstAfter);
			// Host code requires the plain path once more after second.ts's load settled.
			const { result: hostAfter, added: byHostAfter } = await counting("I95", async () => hostRequire(target));

			const all = evaluations("I95").slice(start);
			/** The evaluations after host code's native import(), which R1 leaves out. */
			const afterHostFirst = all.slice(byHostFirst.length);
			/** Those of pkg-f/index.ts by its plain path: their URL carries no query. */
			const byPlainPath = afterHostFirst.filter(evaluated => codeKey(evaluated).family === null);
			const earlier = { "host code's first record": hostFirst.obj, "second.ts's object": held.pending.direct };
			const named = { ...earlier, "the object of index.ts's first import()": importedDuring.obj };
			const observed = `host code's native import() of pkg-f/index.ts, while no load's graph held the file, evaluated it ${byHostFirst.length} time(s) and got ${observedObject(hostFirst.obj, { "second.ts's object": held.pending.direct, "the object of index.ts's first import()": importedDuring.obj })}; host code's require while second.ts's load held, before index.ts's walk, got ${observedObject(hostDuring.obj, earlier)}; index.ts's first import("pkg-f") got ${observedObject(importedDuring.obj, earlier)} and its require("pkg-f") ${observedObject(requiredDuring.obj, named)}; host code's later require got ${observedObject(hostLater.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
			expect(
				bySecond,
				`${taggedOnce}: second.ts's load, whose walk counts pkg-f/index.ts as the extension's own and which tags it, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				held.pending.direct,
				`${oneRecord}: second.ts's tagged import of pkg-f/index.ts got the record that host code's first import() made; ${observed}`,
			).not.toBe(hostFirst.obj);
			expect(
				byHostDuring,
				`${noThirdRecord}: host code's require of pkg-f/index.ts by its plain path while second.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostDuring.obj,
				`${unownedTagger}: as no walk counted pkg-f/index.ts as a package dependency yet: host code's require of its plain path while second.ts's load, the one in flight that tags it, held got another object than second.ts's import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				byFirst,
				`${oneRecord}: index.ts's load, whose walk counts pkg-f/index.ts as a package dependency and which reaches it only in functions it calls later, evaluated it while it loaded; ${observed}`,
			).toEqual([]);
			expectLateReachOwnRecord(
				{ importedDuring, requiredDuring, importedAfter, requiredAfter },
				[...byFirst, ...byFirstReaches, ...byFirstAfter],
				held.pending.direct,
				observed,
			);
			expect(
				second.direct,
				`${oneRecord}: second.ts's import changed objects when its await settled; ${observed}`,
			).toBe(held.pending.direct);
			expect(byHostLater, `The package exception makes one owner-free plain evaluation; ${observed}`).toHaveLength(
				1,
			);
			expect(byHostAfter, `Later host calls reuse the plain record; ${observed}`).toEqual([]);
			expect(hostLater.obj, `The plain record is not T's contextual record; ${observed}`).not.toBe(
				held.pending.direct,
			);
			expect(hostLater.obj, `The plain record is not A's contextual record; ${observed}`).not.toBe(
				importedDuring.obj,
			);
			expect(hostLater.obj, `The removed native holder is not adopted; ${observed}`).not.toBe(hostFirst.obj);
			expect(importedDuring.obj, `A does not adopt the native holder; ${observed}`).not.toBe(hostFirst.obj);
			expect(hostAfter.obj, `Host code keeps the same plain record after settlement; ${observed}`).toBe(
				hostLater.obj,
			);
			expect(byHostFirst, `The native preload evaluates once outside the contexts; ${observed}`).toHaveLength(1);
			expect(byFirstReaches, `A evaluates F once in its contextual record; ${observed}`).toHaveLength(1);
			expect(
				byPlainPath,
				`There is one new plain evaluation, separate from the native preload; ${observed}`,
			).toEqual(byHostLater);
			expect(
				afterHostFirst,
				`Only T, A and the new plain record evaluate after the native preload; ${observed}`,
			).toEqual([...bySecond, ...byFirstReaches, ...byHostLater]);
		});
	});

	describe("a file whose plain path host code imported natively before any load's graph held it, which one reload: false load reaches by package name and another's walk counts as the extension's own", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`."
		// Predicted at the member head: passes.
		// Observed at 2d2c3e339550: fails before its first check: host code's
		// final require of pkg-f/index.ts throws a TypeError because Bun refuses
		// to require a module served by an asynchronous load hook.
		// Source-derived H0 prediction: A adopts the native record and evaluates F zero times instead of once.
		it("keeps the reserved native holder apart from both reload: false contexts' direct and through-M records (I96)", async () => {
			const { oneRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(sharedPackageDependencyFiles("I96", true)));
			const target = path.join(dir, "node_modules/pkg-f/index.ts");
			const start = evaluations("I96").length;

			// Host code imports pkg-f/index.ts's plain path while no load's graph holds the file: Bun loads it natively, with no hook.
			const { result: hostFirst, added: byHostFirst } = await counting("I96", () => hostImport(target));
			// A's package classification reserves the native plain key without adopting its record.
			const { result: first, added: byFirst } = await counting("I96", () =>
				loadUntaggedRecord(path.join(dir, "index.ts")),
			);
			// X counts F as own but has separate contextual F and M records.
			const { result: second, added: bySecond } = await counting("I96", () =>
				loadUntaggedRecord(path.join(dir, "second.ts")),
			);
			// index.ts's load reaches pkg-f/index.ts through pkg-m.
			const { result: firstM, added: byImportM } = await counting("I96", () => callImport(first, "importM"));
			const throughM = firstM.objFromF;
			// Host code requires the plain path once more.
			const { result: hostAfter, added: byHostAfter } = await counting("I96", async () => hostRequire(target));

			const all = evaluations("I96").slice(start);
			const named = { "host code's first record": hostFirst.obj, "second.ts's object": second.direct };
			const observed = `index.ts's static import of "pkg-f" got ${observedObject(first.direct, named)} and its import("pkg-m") ${observedObject(throughM, named)}; second.ts's relative import got ${observedObject(second.direct, { "host code's first record": hostFirst.obj })} and its import of pkg-m ${observedObject(second.viaM, named)}; host code's later require got ${observedObject(hostAfter.obj, named)}; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
			expect(
				byHostFirst,
				`${noThirdRecord}: host code's first import() of pkg-f/index.ts by its plain path, while no load's graph held the file, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(byFirst, `${oneRecord}: index.ts's context evaluates its own F once; ${observed}`).toHaveLength(1);
			expect(bySecond, `${oneRecord}: second.ts's context evaluates its own F once; ${observed}`).toHaveLength(1);
			expect(
				second.viaM,
				`${oneRecord}: second.ts's reload: false load got another pkg-f/index.ts object through pkg-m than by its relative import; ${observed}`,
			).toBe(second.direct);
			expect(
				throughM,
				`${oneRecord}: index.ts's reload: false load got another pkg-f/index.ts object through pkg-m, the untagged module that it shares with second.ts's reload: false load, than by its own import; ${observed}`,
			).toBe(first.direct);
			expect(
				[...byImportM, ...byHostAfter],
				`${noThirdRecord}: index.ts's import("pkg-m") or host code's later require evaluated pkg-f/index.ts; ${observed}`,
			).toEqual([]);
			expect(first.direct, "A never adopts the native F holder").not.toBe(hostFirst.obj);
			expect(second.direct, "X never adopts the native F holder").not.toBe(hostFirst.obj);
			expect(second.direct, "A and X have distinct F records").not.toBe(first.direct);
			expect(firstM.moduleObj, "A and X have distinct M records").not.toBe(second.mObj);
			expect(hostAfter.obj, "The reserved plain key keeps the original native holder").toBe(hostFirst.obj);
			expect(all, "One native F evaluation and one per context; no new plain evaluation").toEqual([
				...byHostFirst,
				...byFirst,
				...bySecond,
			]);
		});
	});

	describe("a file that a shared untagged module bound by its plain path before a load's walk counted the file as the extension's own", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`."
		// The host's owner-free package closure and both contexts keep separate records.
		it("keeps each context's direct and through-M F identical without adopting the host plain closure (I97)", async () => {
			const dir = await fs.realpath(await writePackage(sharedPackageDependencyFiles("I97", true)));
			const sharedModule = path.join(dir, "node_modules/pkg-m/index.ts");
			const start = evaluations("I97").length;

			// index.ts's walk counts pkg-f/index.ts and pkg-m/index.ts as package dependencies; its load tags both, and imports pkg-f.
			const { result: first, added: byFirst } = await counting("I97", () => loadRecord(path.join(dir, "index.ts")));
			// Host code imports pkg-m's plain path: the hook serves pkg-m's untagged record under index.ts's walk, and its import of pkg-f takes pkg-f's plain path.
			const { result: hostShared, added: byHostShared } = await counting("I97", () => hostImport(sharedModule));
			// second.ts's reload: false walk first counts pkg-f/index.ts as the extension's own; its load reaches the file under the untagged marker and through pkg-m.
			const { result: second, added: bySecond } = await counting("I97", () =>
				loadUntaggedRecord(path.join(dir, "second.ts")),
			);

			const all = evaluations("I97").slice(start);
			const named = {
				"index.ts's load's object": first.direct,
				"the object of host code's import of pkg-m": hostShared.objFromF,
				"second.ts's object": second.direct,
			};
			const observed = `second.ts's relative import of pkg-f got ${observedObject(second.direct, { "index.ts's load's object": first.direct, "the object of host code's import of pkg-m": hostShared.objFromF })} and its import of pkg-m ${observedObject(second.viaM, named)}; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
			expectSharedModuleSteps({ first, byFirst, byHostShared, second, bySecond }, observed);
			expect(byHostShared, `The host plain closure evaluates F once; ${observed}`).toHaveLength(1);
			expect(second.direct, `X never adopts the host's plain F; ${observed}`).not.toBe(hostShared.objFromF);
			expect(second.mObj, `X never adopts the host's plain M; ${observed}`).not.toBe(hostShared.moduleObj);
			expect(all, `One evaluation per context and one for the owner-free plain closure; ${observed}`).toEqual([
				...byFirst,
				...byHostShared,
				...bySecond,
			]);
		});
	});

	describe("a CommonJS file that host code required natively before any load's graph held it", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record."
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: fails at the check that second.ts's pending
		// require("./c.cjs") gets the object of its tagged import: no loader code
		// binds a load's require, so Bun's require of the path that the rewrite
		// pins gets host code's first record, which Bun keeps in require.cache.
		// The checks before it pass.
		// Predicted at d23523483a7a: fails at the check that host code's require
		// while second.ts's load holds gets the record of that load, the one in
		// flight that tags the file: it got host code's first record, which Bun
		// keeps in require.cache, as the loader drops the plain-path records of
		// ES modules only. Every check before it passes.
		it("gives host code's require of the file the record of the in-flight load that tags it, and makes no third record, when host code first required it before any hook served it", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(nativeFirstCommonJsFiles("I98")));
			const target = path.join(dir, "c.cjs");
			const start = evaluations("I98").length;

			// Host code first requires c.cjs while no load's graph holds the file: Bun loads it natively, with no hook.
			const { result: hostFirst, added: byHostFirst } = await counting("I98", async () => hostRequire(target));
			// second.ts's walk counts c.cjs as the extension's own; its load tags the file and holds at its top-level await.
			const { result: held, added: bySecond } = await counting("I98", () =>
				holdLoad("I98", path.join(dir, "second.ts")),
			);
			let secondRequiredDuring: Record<string, unknown>;
			let bySecondRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			try {
				({ result: secondRequiredDuring, added: bySecondRequireDuring } = await counting("I98", async () =>
					requireTargetAfterLoad(held.pending),
				));
				// Host code requires c.cjs again while second.ts's load waits.
				({ result: hostDuring, added: byHostDuring } = await counting("I98", async () => hostRequire(target)));
			} finally {
				held.release();
			}
			const second = await held.settled;
			const { result: secondRequiredAfter, added: bySecondRequireAfter } = await counting("I98", async () =>
				requireTargetAfterLoad(second),
			);
			// Host code requires c.cjs once more after second.ts's load settled.
			const { result: hostAfter, added: byHostAfter } = await counting("I98", async () => hostRequire(target));

			const all = evaluations("I98").slice(start);
			const named = { "host code's first record": hostFirst.obj, "second.ts's object": held.pending.direct };
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while second.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of c.cjs: ${JSON.stringify(all)}`;
			expect(
				byHostFirst,
				`${noThirdRecord}: host code's first require of c.cjs, while no load's graph held the file, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				bySecond,
				`${taggedOnce}: second.ts's load, which tags c.cjs, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				held.pending.direct,
				`${oneRecord}: second.ts's tagged import of c.cjs got the record that host code's first require made; ${observed}`,
			).not.toBe(hostFirst.obj);
			expect(
				secondRequiredDuring.obj,
				`${ownedRecord}: second.ts's pending require("./c.cjs") got another c.cjs object than its tagged import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				bySecondRequireDuring,
				`${ownedRecord}: second.ts's pending require("./c.cjs") evaluated c.cjs again; ${observed}`,
			).toEqual([]);
			expect(
				byHostDuring,
				`${noThirdRecord}: host code's require of c.cjs while second.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostDuring.obj,
				`${unownedTagger}: host code's require of c.cjs while second.ts's load, the one in flight that tags it, held at its await got another object than second.ts's import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				second.direct,
				`${oneRecord}: second.ts's import changed objects when its await settled; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				secondRequiredAfter.obj,
				`${ownedRecord}: second.ts's settled require("./c.cjs") got another c.cjs object than its import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				[...bySecondRequireAfter, ...byHostAfter],
				`${noThirdRecord}: second.ts's settled require or host code's require of c.cjs after second.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj === hostFirst.obj || hostAfter.obj === held.pending.direct,
				`${noThirdRecord}: host code's require of c.cjs after second.ts's load settled got neither host code's first record nor second.ts's; ${observed}`,
			).toBe(true);
			expect(
				all,
				`${noThirdRecord}: host code's first require and second.ts's load must evaluate c.cjs once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(2);
		});
	});

	describe("a file that an untagged package shared by two loads reaches by package name, while the load that tags the file holds", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`." "A call through an owned function
		// always uses its own load's record for a known graph target."
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: fails in the loop, in the I99 fixture, at
		// the check that index.ts's load gets one pkg-f/index.ts object through
		// pkg-m and by its own import: pkg-m's package-name import of pkg-f
		// carries no tag, so it takes the plain path, whose record second.ts's
		// reload: false load made. The checks before it pass.
		// Predicted at d23523483a7a: every check in the loop passes; the first
		// check after it fails with { I99: true, "I99-create-require": true,
		// "I99-commonjs": false }: the CommonJS hook gives second.ts's untagged
		// import of pkg-m the in-flight index.ts load's record.
		it("gives a reload: false load's own reach of an ES module and its reaches through a package that another load also holds one record, never the record of that load, which tags the file and holds", async () => {
			const { oneRecord, ownedRecord, taggedOnce, noThirdRecord } = OVERLAP_PROMISES;
			/** Whether pkg-m's import of pkg-f/index.ts in second.ts's load got second.ts's object, by fixture. */
			const importThroughShared: Record<string, boolean> = {};
			/** Whether pkg-m's require of pkg-f/index.ts in second.ts's load got second.ts's object, by fixture. */
			const requireThroughShared: Record<string, boolean> = {};
			const observations: string[] = [];
			for (const [fixtureId, kind, sharedReach] of [
				["I99", "import", "an import() that second.ts calls while index.ts's load holds"],
				["I99-create-require", "createRequire", "a static import that ran before index.ts's walk"],
				["I99-commonjs", "commonJs", "an import() that second.ts calls while index.ts's load holds"],
			] as const) {
				const dir = await fs.realpath(await writePackage(heldSharedModuleFiles(fixtureId, kind)));
				const start = evaluations(fixtureId).length;

				// second.ts's reload: false walk counts pkg-f/index.ts as the extension's own and pkg-m as a package dependency; its load reaches pkg-f under the untagged marker.
				const { result: second, added: bySecond } = await counting(fixtureId, () =>
					loadUntaggedRecord(path.join(dir, "second.ts")),
				);
				// index.ts's walk prepares pkg-m after second.ts's and counts both files as package dependencies; its load tags both and holds at its top-level await.
				const { result: held, added: byFirst } = await counting(fixtureId, () =>
					holdLoad(fixtureId, path.join(dir, "index.ts")),
				);
				let sharedDuring: Record<string, unknown>;
				let requiredDuring: Record<string, unknown>;
				let byShared: string[];
				try {
					// second.ts's load reaches pkg-f through pkg-m while index.ts's load holds: pkg-m's import, then its require.
					const beforeShared = evaluations(fixtureId).length;
					sharedDuring = await callImport(second, "importShared");
					requiredDuring = callReach(sharedDuring, "requireF");
					byShared = evaluations(fixtureId).slice(beforeShared);
				} finally {
					held.release();
				}
				const first = await held.settled;
				// second.ts's load reaches pkg-f through pkg-m's require once more after index.ts's load settled.
				const beforeAfter = evaluations(fixtureId).length;
				const requiredAfter = callReach(await callImport(second, "importShared"), "requireF");
				const byAfter = evaluations(fixtureId).slice(beforeAfter);

				const all = evaluations(fixtureId).slice(start);
				const named = { "second.ts's object": second.direct, "index.ts's object": held.pending.direct };
				const observed = `${fixtureId} (second.ts reaches pkg-m by ${sharedReach}): in second.ts's load, pkg-m's import of pkg-f got ${observedObject(sharedDuring.objFromF, named)} and its require ${observedObject(requiredDuring.obj, named)} while index.ts's load held, and its require ${observedObject(requiredAfter.obj, named)} after it settled; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
				expect(
					bySecond,
					`${oneRecord}: second.ts's reload: false load must evaluate pkg-f/index.ts once; ${observed}`,
				).toHaveLength(1);
				expect(
					byFirst,
					`${taggedOnce}: index.ts's load, which tags pkg-f/index.ts, must evaluate it once, for its own record; ${observed}`,
				).toHaveLength(1);
				expect(
					held.pending.direct,
					`${oneRecord}: index.ts's load got second.ts's pkg-f/index.ts object instead of its own record; ${observed}`,
				).not.toBe(second.direct);
				expect(
					held.pending.viaShared,
					`${oneRecord}: index.ts's load got another pkg-f/index.ts object through pkg-m than by its own import; ${observed}`,
				).toBe(held.pending.direct);
				expect(
					first.direct,
					`${oneRecord}: index.ts's import changed objects when its await settled; ${observed}`,
				).toBe(held.pending.direct);
				expect(
					[...byShared, ...byAfter],
					`${noThirdRecord}: second.ts's reaches of pkg-f/index.ts through pkg-m evaluated it; ${observed}`,
				).toEqual([]);
				expect(
					all,
					`${noThirdRecord}: the two loads must evaluate pkg-f/index.ts once each, and no other reach may evaluate it; ${observed}`,
				).toHaveLength(2);
				importThroughShared[fixtureId] = sharedDuring.objFromF === second.direct;
				requireThroughShared[fixtureId] =
					requiredDuring.obj === second.direct && requiredAfter.obj === second.direct;
				observations.push(observed);
			}
			// Checked once every fixture ran, so that the messages record each one's objects.
			expect(
				importThroughShared,
				`${oneRecord}: second.ts's reload: false load got another pkg-f/index.ts object through pkg-m, the package that it shares with index.ts's load, than by its relative import; ${observations.join("; ")}`,
			).toEqual({ I99: true, "I99-create-require": true, "I99-commonjs": true });
			expect(
				requireThroughShared,
				`${ownedRecord}: pkg-m's require of pkg-f/index.ts, a require that second.ts's graph holds, got another object in second.ts's load than second.ts's relative import; ${observations.join("; ")}`,
			).toEqual({ I99: true, "I99-create-require": true, "I99-commonjs": true });
		});
	});

	describe("a native package importer whose static binding stays outside later owned contexts", () => {
		// The native holder keeps its original static binding as R1's limit.
		// Its native require remains unowned and adds no evaluation; the answer
		// follows the same-moment host require rather than a pinned context.
		// Every rewritten importer/G reach instead keeps its own context's record.
		it("keeps native importer bindings outside both contexts while each context's owned importer/G reaches agree and requireG evaluates nothing (I100)", async () => {
			const { oneRecord, taggedOnce, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(nativeSharedRecordFiles("I100")));
			const importer = path.join(dir, "node_modules/pkg-f/index.ts");
			const start = evaluations("I100").length;

			// Host code imports pkg-f/index.ts while no load's graph holds it: Bun evaluates it and g.ts natively, with no hook.
			const { result: hostImporter, added: byHost } = await counting("I100", () => hostImport(importer));
			const { result: nativeBefore, added: byNativeBefore } = await counting("I100", async () =>
				callReach(hostImporter, "requireG"),
			);
			// A owns G and has its own contextual package importer, never the preloaded native one.
			const { result: first, added: byFirst } = await counting("I100", () =>
				loadUntaggedRecord(path.join(dir, "index.ts")),
			);
			// second.ts's load tags g.ts and holds at its top-level await.
			const { result: held, added: bySecond } = await counting("I100", () =>
				holdLoad("I100", path.join(dir, "second.ts")),
			);
			let requiredDuring: Record<string, unknown>;
			let byRequireDuring: string[];
			let nativeDuring: Record<string, unknown>;
			let unownedDuring: Record<string, unknown>;
			let byNativeDuring: string[];
			try {
				({ result: nativeDuring, added: byNativeDuring } = await counting("I100", async () =>
					callReach(hostImporter, "requireG"),
				));
				unownedDuring = hostRequire(path.join(dir, "node_modules/pkg-f/g.ts"));
				// index.ts's load reaches g.ts through pkg-f's require while second.ts's load holds.
				({ result: requiredDuring, added: byRequireDuring } = await counting("I100", async () =>
					callReach(first, "requireG"),
				));
			} finally {
				held.release();
			}
			await held.settled;
			const { result: requiredAfter, added: byRequireAfter } = await counting("I100", async () =>
				callReach(first, "requireG"),
			);
			const nativeAfter = await counting("I100", async () => callReach(hostImporter, "requireG"));
			const unownedAfter = hostRequire(path.join(dir, "node_modules/pkg-f/g.ts"));

			const all = evaluations("I100").slice(start);
			/** The evaluations after host code's native import(), which R1 leaves out. */
			const afterHost = all.slice(byHost.length);
			const named = {
				"host code's first record": hostImporter.objFromG,
				"index.ts's object": first.direct,
				"second.ts's object": held.pending.direct,
			};
			const observed = `host code's native import() of pkg-f/index.ts, while no load's graph held either file, evaluated g.ts ${byHost.length} time(s), and that record's import of g.ts got ${observedObject(hostImporter.objFromG, { "index.ts's object": first.direct, "second.ts's object": held.pending.direct })}; index.ts's own import of g.ts got ${observedObject(first.direct, { "host code's first record": hostImporter.objFromG })}, pkg-f's import of g.ts in index.ts's load ${observedObject(first.viaF, named)}, and pkg-f's require of g.ts ${observedObject(requiredDuring.obj, named)} while second.ts's load held and ${observedObject(requiredAfter.obj, named)} after it settled; evaluations of g.ts: ${JSON.stringify(all)}`;
			expect(byFirst, `${oneRecord}: A evaluates G once in its contextual record; ${observed}`).toHaveLength(1);
			expect(
				bySecond,
				`${taggedOnce}: second.ts's load, which tags g.ts, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				held.pending.direct,
				`${oneRecord}: second.ts's load got index.ts's g.ts object instead of its own record; ${observed}`,
			).not.toBe(first.direct);
			expect(first.direct, `A never adopts native G; ${observed}`).not.toBe(hostImporter.objFromG);
			expect(held.pending.direct, `T never adopts native G; ${observed}`).not.toBe(hostImporter.objFromG);
			expect(first.viaF, `A's contextual importer and direct G import agree; ${observed}`).toBe(first.direct);
			expect(first.requireG, `A never adopts the native importer's capability; ${observed}`).not.toBe(
				hostImporter.requireG,
			);
			expect(requiredDuring.obj, `A's requireG keeps A.G while T holds; ${observed}`).toBe(first.direct);
			expect(requiredAfter.obj, `A's requireG keeps A.G after T settles; ${observed}`).toBe(first.direct);
			expect(nativeDuring.obj, "The native importer's require stays unowned while T holds").toBe(unownedDuring.obj);
			expect(nativeAfter.result.obj, "The native importer's require stays unowned after T settles").toBe(
				unownedAfter.obj,
			);
			expect(
				[...byNativeBefore, ...byNativeDuring, ...nativeAfter.added],
				"Native requireG adds no evaluation",
			).toEqual([]);
			expect(hostImporter.objFromG, "The native holder keeps its original static G binding").toBe(nativeBefore.obj);
			expect(byHost, "The native preload evaluates G once outside both contexts").toHaveLength(1);
			expect(
				[...byRequireDuring, ...byRequireAfter],
				`${noThirdRecord}: pkg-f/index.ts's require("./g.ts") in index.ts's load evaluated g.ts; ${observed}`,
			).toEqual([]);
			expect(afterHost, `Only A's and T's own G records evaluate after the native preload; ${observed}`).toEqual([
				...byFirst,
				...bySecond,
			]);
		});
	});

	describe("a file that an earlier load's walk classes as an ES module and a later tagged load's walk classes as CommonJS, which the later load imports and requires", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`."
		// The row's paths are its own (splitKindFiles), so esm-user.ts's walk, the
		// row's first, registers the first hook for shared.js: an ES module hook.
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: fails at the check that cjs-user.ts's load
		// evaluates shared.js once: it evaluates it twice, an "es record" and a
		// "commonjs context". Bun runs only the first hook whose filter matches
		// the path, so the load's tagged import gets an ES record from
		// esm-user.ts's hook, and helper.cjs's require gets a CommonJS
		// evaluation from the loader's evaluator. The check before it passes.
		// Predicted at d23523483a7a: fails at the check that cjs-user.ts's load
		// evaluates shared.js once: it evaluates it twice, an "es record" and a
		// "commonjs context". Bun runs only the first hook whose filter matches
		// the path, so the load's tagged import gets an ES record from
		// esm-user.ts's hook, and helper.cjs's require gets the load's CommonJS
		// context. The check before it passes.
		it("gives a tagged load whose walk classes a file as CommonJS one record of it through its import and its require, when an earlier load's walk classed the file as an ES module", async () => {
			const { oneRecord, taggedOnce } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(splitKindFiles("I101")));
			const start = evaluations("I101").length;

			// esm-user.ts's walk reaches shared.js on dual's ESM branch and classes it as an ES module; its load tags the file.
			const { result: first, added: byFirst } = await counting("I101", () =>
				loadRecord(path.join(dir, "esm-user.ts")),
			);
			// cjs-user.ts's walk classes shared.js as CommonJS; its load tags the file, imports it, and requires it through helper.cjs.
			const { result: second, added: bySecond } = await counting("I101", () =>
				loadRecord(path.join(dir, "cjs-user.ts")),
			);

			const all = evaluations("I101").slice(start);
			const firstRecord = sharedRecord(first.imported);
			const importRecord = sharedRecord(second.imported);
			const requireRecord = sharedRecord(second.required);
			const observed = `cjs-user.ts's import of shared.js got ${observedObject(importRecord, { "esm-user.ts's record": firstRecord })} and helper.cjs's require ${observedObject(requireRecord, { "the record of cjs-user.ts's import": importRecord, "esm-user.ts's record": firstRecord })}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				byFirst,
				`${taggedOnce}: esm-user.ts's load, which tags shared.js, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				bySecond,
				`${taggedOnce}: cjs-user.ts's load, which tags shared.js, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				requireRecord,
				`${oneRecord}: in cjs-user.ts's load, helper.cjs's require of shared.js got another record than the load's tagged import of it; ${observed}`,
			).toBe(importRecord);
			expect(
				importRecord,
				`${oneRecord}: cjs-user.ts's load got esm-user.ts's load's record of shared.js instead of its own; ${observed}`,
			).not.toBe(firstRecord);
			expect(
				all,
				`${taggedOnce}: the two tagged loads must evaluate shared.js once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(2);
		});
	});

	describe("a file that an earlier reload: false load's walk classes as an ES module and a later reload: false load's walk classes as CommonJS, which the later load imports and requires", () => {
		// Each context keeps the kind from its own walk: ES first, CommonJS second.
		// The host's later plain import makes an owner-free ES package record,
		// not an alias of either context. Its namespace must not become CommonJS.
		it("keeps both reload: false contexts' kinds and owned identity apart from the owner-free ES plain record (I102)", async () => {
			const { oneRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(splitKindFiles("I102")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I102").length;

			// esm-user.ts's reload: false walk classes shared.js as an ES module and counts it as a package dependency; esm.js's import reaches it by its plain path.
			const { result: first, added: byFirst } = await counting("I102", () =>
				loadUntaggedRecord(path.join(dir, "esm-user.ts")),
			);
			// cjs-user.ts's reload: false walk classes shared.js as CommonJS; its load imports it and requires it through helper.cjs.
			const { result: second, added: bySecond } = await counting("I102", () =>
				loadUntaggedRecord(path.join(dir, "cjs-user.ts")),
			);
			// Host code imports shared.js's plain path, then requires it, through functions that no load owns.
			const { result: hostImported, added: byHostImport } = await counting("I102", () => hostImport(shared));
			const { result: hostRequired, added: byHostRequire } = await counting("I102", async () => hostRequire(shared));

			const all = evaluations("I102").slice(start);
			const firstRecord = sharedRecord(first.imported);
			const importRecord = sharedRecord(second.imported);
			const requireRecord = sharedRecord(second.required);
			const named = { "esm-user.ts's record": firstRecord, "the record of cjs-user.ts's import": importRecord };
			const observed = `cjs-user.ts's import of shared.js got ${observedObject(importRecord, { "esm-user.ts's record": firstRecord })} and helper.cjs's require ${observedObject(requireRecord, named)}; host code's import() got ${observedObject(sharedRecord(hostImported), named)} and its require ${observedObject(sharedRecord(hostRequired), named)}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				byFirst,
				`${oneRecord}: esm-user.ts's reload: false load, the first to reach shared.js, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				bySecond,
				`${oneRecord}: cjs-user.ts's reload: false load, whose walk classes shared.js as CommonJS, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				requireRecord,
				`${oneRecord}: in cjs-user.ts's reload: false load, helper.cjs's require of shared.js got another record than the load's import of it; ${observed}`,
			).toBe(importRecord);
			expect(importRecord, "The two contexts keep separate kinds and records").not.toBe(firstRecord);
			expect(byHostImport, `The absent owner-free plain ES record evaluates once; ${all}`).toEqual(["es record"]);
			expect(byHostRequire, `${noThirdRecord}: the later host require reuses that plain record`).toEqual([]);
			const plainRecord = sharedRecord(hostImported);
			expect(sharedRecord(hostRequired), "Host import and require keep one plain record").toBe(plainRecord);
			expect(plainRecord, "The plain record is not the ES context's record").not.toBe(firstRecord);
			expect(plainRecord, "The plain record is not the CommonJS context's record").not.toBe(importRecord);
			expect(recordKind(hostImported), "An ES namespace is not an ordinary CommonJS record").toBe("an ES record");
			expect(all, "One evaluation per context plus the independent plain ES evaluation").toEqual([
				...byFirst,
				...bySecond,
				...byHostImport,
			]);
		});
	});

	describe("a file that a held tagged load's walk classes as CommonJS and a later reload: false load's walk classes as an ES module, which the later load imports while the held load is in flight", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record" "Only a call through an excluded, unowned function uses
		// the record of the one load that tags its target, or of the load that
		// started first."
		// The row's paths are its own (splitKindFiles), so cjs-user.ts's walk, the
		// row's first, registers the first hook for shared.js: a CommonJS hook.
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: fails at the check that esm-user.ts's load
		// got a record of shared.js that is not cjs-user.ts's: esm.js's import,
		// by the file's plain path, goes to cjs-user.ts's CommonJS hook, whose
		// evaluator caches each file by its path alone until a load ends, so it
		// gives the held load's context, and esm-user.ts's load evaluates
		// nothing. The checks before it pass.
		// Predicted at d23523483a7a: fails at the check that esm-user.ts's load
		// got a record of shared.js that is not cjs-user.ts's: esm.js's import, by
		// the file's plain path, goes to cjs-user.ts's CommonJS hook, which gives
		// a plain path the context of the in-flight load that tags the file,
		// cjs-user.ts's, and esm-user.ts's load evaluates nothing. The checks
		// before it pass.
		it("gives a reload: false load whose walk classes a file as an ES module its own record of it, not the record of a held load whose walk classed the file as CommonJS first and which tags it", async () => {
			const { oneRecord, taggedOnce } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(splitKindFiles("I103", { heldCommonJsUser: true })));
			const start = evaluations("I103").length;

			// cjs-user.ts's walk classes shared.js as CommonJS; its load tags the file, imports it, requires it through helper.cjs, and holds at its top-level await.
			const { result: held, added: byHeld } = await counting("I103", () =>
				holdLoad("I103", path.join(dir, "cjs-user.ts")),
			);
			let first: Record<string, unknown>;
			let byFirst: string[];
			try {
				// esm-user.ts's reload: false walk classes shared.js as an ES module and counts it as a package dependency; esm.js's import reaches it by its plain path while cjs-user.ts's load holds.
				({ result: first, added: byFirst } = await counting("I103", () =>
					loadUntaggedRecord(path.join(dir, "esm-user.ts")),
				));
			} finally {
				held.release();
			}
			const second = await held.settled;

			const all = evaluations("I103").slice(start);
			const heldRecord = sharedRecord(held.pending.imported);
			const requireRecord = sharedRecord(held.pending.required);
			const firstRecord = sharedRecord(first.imported);
			const observed = `in cjs-user.ts's load, helper.cjs's require of shared.js got ${observedObject(requireRecord, { "the record of cjs-user.ts's import": heldRecord })}; esm-user.ts's import got ${observedObject(firstRecord, { "cjs-user.ts's record": heldRecord })}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				byHeld,
				`${taggedOnce}: cjs-user.ts's load, which tags shared.js, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(
				requireRecord,
				`${oneRecord}: in cjs-user.ts's load, helper.cjs's require of shared.js got another record than the load's tagged import of it; ${observed}`,
			).toBe(heldRecord);
			expect(
				byFirst.length,
				`${oneRecord}: esm-user.ts's reload: false load evaluated shared.js more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				firstRecord,
				`${oneRecord}: esm-user.ts's reload: false load got the record of cjs-user.ts's load, which tags shared.js and was in flight, instead of its own; ${observed}`,
			).not.toBe(heldRecord);
			expect(
				sharedRecord(second.imported),
				`${oneRecord}: cjs-user.ts's import changed records when its await settled; ${observed}`,
			).toBe(heldRecord);
			expect(
				all.length,
				`${oneRecord}: cjs-user.ts's load and esm-user.ts's load may evaluate shared.js once each at most, and no other reach may evaluate it; ${observed}`,
			).toBeLessThanOrEqual(2);
		});
	});

	describe("a file that an earlier load's walk classes as CommonJS and a later tagged load's walk classes as an ES module", () => {
		// "In one extension load, Oh My Pi evaluates each source file of the
		// extension once, however the load reaches it" "Oh My Pi gives every
		// reach of that file in that load one module record: an import that gets
		// the load's `?mtime=` tag, an import that does not, and a `require()`."
		// The row's paths are its own (splitKindFiles), so cjs-user.ts's walk, the
		// row's first, registers the first hook for shared.js: a CommonJS hook.
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: passes: esm.js's tagged import goes to
		// cjs-user.ts's CommonJS hook, and the evaluator, which keeps every graph
		// CommonJS path for the process, reads shared.js from disk again: one
		// evaluation in each load, and esm-user.ts's own require, of the plain
		// path, gets that evaluation's record through the same hook.
		// Predicted at d23523483a7a: fails at the check that esm-user.ts's load
		// loads: it rejects with "Missing graph-owned CommonJS definition:
		// <dir>/node_modules/dual/shared.js". esm.js's tagged import goes to
		// cjs-user.ts's CommonJS hook, and esm-user.ts's walk prepared no
		// CommonJS definition of the file. The check before it passes.
		it("loads a tagged load whose walk classes a file as an ES module, and gives its import and its require of the file one record of its own, when an earlier load's walk classed the file as CommonJS", async () => {
			const { oneRecord, ownedRecord, taggedOnce } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(splitKindFiles("I104", { esmUserRequires: true })));
			const start = evaluations("I104").length;

			// cjs-user.ts's walk classes shared.js as CommonJS; its load tags the file, imports it, and requires it through helper.cjs.
			const { result: first, added: byFirst } = await counting("I104", () =>
				loadRecord(path.join(dir, "cjs-user.ts")),
			);
			// esm-user.ts's walk classes shared.js as an ES module; its load tags the file and imports it through esm.js.
			const { result: outcome, added: bySecond } = await counting("I104", () =>
				loadRecord(path.join(dir, "esm-user.ts")).then(
					mod => ({ mod, error: undefined }),
					(error: unknown) => ({ mod: undefined, error }),
				),
			);
			expect(
				byFirst,
				`${taggedOnce}: cjs-user.ts's load, which tags shared.js, must evaluate it once; evaluations of shared.js: ${JSON.stringify(evaluations("I104").slice(start))}`,
			).toHaveLength(1);
			expect(
				outcome.error === undefined ? "loaded" : String(outcome.error),
				`${oneRecord}: esm-user.ts's tagged load, whose walk classes shared.js as an ES module, must load, so that its reaches of the file get a record; evaluations of shared.js: ${JSON.stringify(evaluations("I104").slice(start))}`,
			).toBe("loaded");
			const second = outcome.mod;
			assert(second, `${oneRecord}: esm-user.ts's load returned no module`);
			// esm-user.ts's load reaches shared.js once more, by its own require.
			const { result: required, added: byRequire } = await counting("I104", async () =>
				callReach(second, "requireShared"),
			);

			const all = evaluations("I104").slice(start);
			const firstRecord = sharedRecord(first.imported);
			const importRecord = sharedRecord(second.imported);
			const requireRecord = sharedRecord(required);
			const observed = `esm-user.ts's import of shared.js got ${observedObject(importRecord, { "cjs-user.ts's record": firstRecord })} and its require ${observedObject(requireRecord, { "the record of esm-user.ts's import": importRecord, "cjs-user.ts's record": firstRecord })}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				bySecond,
				`${taggedOnce}: esm-user.ts's load, which tags shared.js, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				importRecord,
				`${oneRecord}: esm-user.ts's load got cjs-user.ts's load's record of shared.js instead of its own; ${observed}`,
			).not.toBe(firstRecord);
			expect(
				requireRecord,
				`${ownedRecord}: esm-user.ts's own require of shared.js got another record than its tagged import; ${observed}`,
			).toBe(importRecord);
			expect(
				byRequire,
				`${ownedRecord}: esm-user.ts's own require of shared.js evaluated it again; ${observed}`,
			).toEqual([]);
			expect(
				all,
				`${taggedOnce}: the two tagged loads must evaluate shared.js once each, and no other reach may evaluate it; ${observed}`,
			).toHaveLength(2);
		});
	});

	describe("an ES package context followed by a tagged CommonJS walk and host plain reaches", () => {
		// An ES namespace is not an ordinary CommonJS cache record. The later
		// CommonJS walk cannot make the host adopt either context's record.
		it("gives host import and require an independent owner-free ES plain record after a later tagged CommonJS walk (I105)", async () => {
			const { oneRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(splitKindFiles("I105")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I105").length;

			// esm-user.ts's reload: false walk classes shared.js as an ES module and counts it as a package dependency; esm.js's import reaches it by its plain path.
			const { result: first, added: byFirst } = await counting("I105", () =>
				loadUntaggedRecord(path.join(dir, "esm-user.ts")),
			);
			// cjs-user.ts's walk classes shared.js as CommonJS; its load tags the file, imports it, and requires it through helper.cjs.
			const { result: second, added: bySecond } = await counting("I105", () =>
				loadRecord(path.join(dir, "cjs-user.ts")),
			);
			// Host code imports shared.js's plain path, then requires it, while no load is in flight.
			const { result: hostImported, added: byHostImport } = await counting("I105", () => hostImport(shared));
			const { result: hostRequired, added: byHostRequire } = await counting("I105", async () => hostRequire(shared));

			const all = evaluations("I105").slice(start);
			const firstRecord = sharedRecord(first.imported);
			const importRecord = sharedRecord(hostImported);
			const requireRecord = sharedRecord(hostRequired);
			const observed = `host code's import() of shared.js got ${observedObject(importRecord, { "esm-user.ts's record": firstRecord })} and its require ${observedObject(requireRecord, { "esm-user.ts's record": firstRecord, "the record of host code's import()": importRecord })}; evaluations of shared.js by cjs-user.ts's load: ${JSON.stringify(bySecond)}, in all: ${JSON.stringify(all)}`;
			expect(
				byFirst,
				`${oneRecord}: esm-user.ts's reload: false load, the first to reach shared.js, must evaluate it once; ${observed}`,
			).toHaveLength(1);
			expect(bySecond, "The later tagged CommonJS context evaluates once").toEqual(["commonjs context"]);
			expect(sharedRecord(second.required), "Its owned require agrees with its import").toBe(
				sharedRecord(second.imported),
			);
			expect(sharedRecord(second.imported), "The contexts do not share records across kinds").not.toBe(firstRecord);
			expect(byHostImport, "The owner-free ES plain record evaluates once").toEqual(["es record"]);
			expect(byHostRequire, `${noThirdRecord}: the later host require reuses the plain ES record`).toEqual([]);
			expect(recordKind(hostImported), "The plain ES namespace is not treated as ordinary CommonJS").toBe(
				"an ES record",
			);
			expect(importRecord, "The plain ES record is not the first context's record").not.toBe(firstRecord);
			expect(importRecord, "The plain ES record is not the tagged CommonJS record").not.toBe(
				sharedRecord(second.imported),
			);
			expect(requireRecord, "Host import and require keep the same plain ES record").toBe(importRecord);
			expect(all, "Each context evaluates once, and the independent plain ES record evaluates once").toEqual([
				...byFirst,
				...bySecond,
				...byHostImport,
			]);
		});
	});

	describe("a file that a tagged load's walk classes as CommonJS by its own syntax, which an edit turns into an ES module before a reload", () => {
		// "A reload in the same process still evaluates an edited file again."
		// "After a reload, each of these calls to an edited file gets the edited
		// export."
		// The package has no "type", so every walk classes lib.js by its own
		// syntax: CommonJS before the edit, an ES module after it. The first
		// load's walk registers the first hook for lib.js, a CommonJS hook, and
		// Bun keeps it for the process.
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: fails at the check that the reload loads: it
		// rejects with a SyntaxError. The reload's tagged import of lib.js goes
		// to the first load's CommonJS hook, and the evaluator, which keeps
		// lib.js as a graph CommonJS path for the process, reads the edited ES
		// module from disk and compiles it as a CommonJS function body. The
		// checks before it pass.
		// Predicted at d23523483a7a: fails at the check that the reload loads: it
		// rejects with "Missing graph-owned CommonJS definition: <dir>/lib.js".
		// The reload's walk classes lib.js as an ES module and prepares no
		// CommonJS definition of it, and the reload's tagged import of lib.js
		// goes to the first load's CommonJS hook. The checks before it pass.
		it("reloads an extension whose file an edit turns from CommonJS into an ES module, and gives the reload's import and require of the file the edited module", async () => {
			const { oneRecord, taggedOnce } = OVERLAP_PROMISES;
			const dir = await fs.realpath(
				await writePackage({
					"package.json": JSON.stringify({ name: "kind-edit", version: "1.0.0" }),
					"lib.js": commonJsFileUnderTest("I106"),
					"helper.cjs": 'exports.lib = require("./lib.js");',
					"index.ts": [
						'import { obj, version } from "./lib.js";',
						'import helper from "./helper.cjs";',
						"export const direct = obj;",
						"export const directVersion = version;",
						"export const viaRequire = helper.lib.obj;",
						"export const viaRequireVersion = helper.lib.version;",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);
			const entry = path.join(dir, "index.ts");
			const reaches: Reaches = {
				file: "lib.js",
				tagged: 'index.ts\'s relative import "./lib.js"',
				other: 'helper.cjs\'s require("./lib.js")',
			};

			// The first load's walk classes lib.js as CommonJS by its syntax; the load tags it, imports it, and requires it through helper.cjs.
			const { result: first, added: byFirst } = await counting("I106", () => loadRecord(entry));
			expect(
				byFirst,
				`${taggedOnce}: the first load must evaluate lib.js once: ${JSON.stringify(byFirst)}`,
			).toHaveLength(1);
			expect(
				first.viaRequire,
				`${oneRecord}: in the first load, ${reaches.other} got another lib.js object than ${reaches.tagged}: ${JSON.stringify(byFirst)}`,
			).toBe(first.direct);
			// The edit gives lib.js ES module syntax; the reload's walk classes it as an ES module, and the reload tags it, imports it, and requires it through helper.cjs.
			await editFile(path.join(dir, "lib.js"), esmFileUnderTest("I106", "v2"));
			const { result: outcome, added } = await counting("I106", () =>
				loadRecord(entry).then(
					mod => ({ mod, error: undefined }),
					(error: unknown) => ({ mod: undefined, error }),
				),
			);
			expect(
				outcome.error === undefined ? "loaded" : String(outcome.error),
				`R1, a reload in the same process evaluates an edited file again: the reload must load after the edit of lib.js; evaluations of lib.js in the reload: ${JSON.stringify(added)}`,
			).toBe("loaded");
			const second = outcome.mod;
			assert(second, "the reload returned no module");
			expectOneEditedModule(added, second, reaches);
		});
	});

	describe("an extension's entry whose package's type makes it CommonJS, which another extension's walk reaches by package name and by require", () => {
		// "When one load reaches a source file of the extension in two or more of
		// these ways, Oh My Pi gives every reach of that file in that load one
		// module record: an import that gets the load's `?mtime=` tag, an import
		// that does not, and a `require()`."
		// The row's paths are its own (commonJsTypeEntryFiles). A .cjs or .cts
		// entry would not split: a walk classes it as CommonJS by its extension
		// whether or not it is the walk's entry. A .js entry whose package has
		// "type": "commonjs" is an ES module in its own walk, by the entry rule,
		// and CommonJS in user.ts's walk, by its package's "type".
		// Predicted at the member head: passes: user.ts's tagged import takes the
		// kind that user.ts's walk gives the file, as the one hook of a path
		// serves either kind, so it shares helper.cjs's require's record, the one
		// evaluation in user.ts's CommonJS context.
		// Predicted at 2d2c3e339550: fails at the check that user.ts's load
		// evaluates pkg-k/index.js once: it evaluates it twice, an "es record"
		// and a "commonjs context". The entry's own walk registers the first hook
		// for the file, an ES module hook, so user.ts's tagged import gets an ES
		// record from it, and helper.cjs's require gets a CommonJS evaluation
		// from the loader's evaluator. The checks before it pass.
		// Predicted at d23523483a7a: fails at the check that user.ts's load
		// evaluates pkg-k/index.js once: it evaluates it twice, an "es record"
		// and a "commonjs context". The entry's own walk registers the first hook
		// for the file, an ES module hook, so user.ts's tagged import gets an ES
		// record from it, and helper.cjs's require gets user.ts's CommonJS
		// context. The checks before it pass.
		it("gives the entry's own load and another load that requires it one record each, when the entry's own walk registers the first hook for it", async () => {
			await expectCommonJsTypeEntryLoads("I107", true);
		});

		// Predicted at the member head: passes: the entry's tagged import takes
		// the kind that its own walk gives the file, as the one hook of a path
		// serves either kind, and gets an ES record of its own.
		// Predicted at 2d2c3e339550: passes: user.ts's walk registers the first
		// hook for the file, a CommonJS hook, which serves the entry's tagged
		// import too, and the evaluator, which keeps every graph CommonJS path
		// for the process, evaluates the file again for it: one record in each
		// load, two evaluations in all.
		// Predicted at d23523483a7a: fails at the check that the entry's own
		// load loads, the row's first check: it rejects with "Missing
		// graph-owned CommonJS definition:
		// <dir>/node_modules/pkg-k/index.js". user.ts's walk registers the first
		// hook for the file, a CommonJS hook, so the entry's tagged import goes
		// to it, and the entry's own walk, which classes the file as an ES
		// module, prepared no CommonJS definition of it.
		it("gives the entry's own load and another load that requires it one record each, when the other load's walk registers the first hook for it", async () => {
			await expectCommonJsTypeEntryLoads("I107-reversed", false);
		});
	});

	describe("a file of a package with no type that two reload: false loads' walks class as different kinds and neither load reaches by its plain path, which host code reaches by its plain path after each walk and under a tag whose load's graph does not hold it", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." "When one load reaches a source file of the
		// extension in two or more of these ways, Oh My Pi gives every reach of
		// that file in that load one module record"
		// The row's paths are its own (splitKindOwnFiles). esm-own-user.ts's walk
		// classes shared.js as an ES module and counts it as the extension's own;
		// cjs-reach-user.ts's walk classes it as CommonJS. Neither load writes
		// the plain path: a load writes it only for an ES module that its walk
		// counts as a package dependency and that the load leaves untagged
		// (plainPathModules). esm-own-user.ts's load reaches the file under the
		// ES untagged marker, by its imports and by its own require, as its walk
		// counts the file as its own; cjs-reach-user.ts's load reaches it under
		// the CommonJS untagged marker by its imports, and in the untagged
		// CommonJS context by its requires, as its walk holds the file as
		// CommonJS. Both loads are reload: false, and tagger.ts's tagged load
		// does not tag the file, so no load that tags it is ever in flight: the
		// hook serves the plain path, and a tagged key whose load's graph does
		// not hold the file, as the kind that the walk which last prepared the
		// file gives it, and Bun keeps the first record of the plain path unless
		// the loader deletes its entry.
		// The loader writes a load's tag only on a file that the load tags,
		// which its walk holds: a tagged module's relative import carries the
		// tag whatever its target, but the walk holds the source file of every
		// relative import. A tagged key whose load's graph does not hold the
		// file comes from code that the loader does not rewrite (host code, or a
		// non-literal import() in a graph file, with the tag that a tagged
		// module's import.meta.url carries); from a module that the hook serves
		// under a tag that no load of this module instance made, as the load of
		// another instance of it whose import Bun hands this instance's hook,
		// the first whose filter matches the path, and whose relative imports
		// carry that tag; or from a tagged module that the hook serves from disk
		// after its load's import, whose source an edit gave a relative import
		// that the walk did not see. The row builds it from host code, with the
		// tag of tagger.ts's load, whose graph holds only tagger.ts.
		// shared.js exports nothing, so the ES records of two keys cannot be
		// told apart by object. The check that host code's import() under the
		// tag gets host code's one record compares the kinds of record that its
		// reaches got: one ES and one CommonJS evaluation of the file are all
		// that there may be, and that import() may evaluate nothing.
		// Predicted at the member head: passes.
		// Observed at 2d2c3e339550: fails before its first check in the fixture
		// where esm-own-user.ts's walk runs first: its requireShared call from
		// reachAgain, through callReach, throws a TypeError because Bun refuses
		// to require shared.js through its asynchronous load hook. The reversed
		// fixture never runs.
		// Predicted at d23523483a7a: fails, in the fixture where
		// esm-own-user.ts's walk runs first, at the check that helper.cjs's
		// require in cjs-reach-user.ts's load gets the record of the load's
		// static import: a reload: false load reaches every file by its plain
		// path, so the import gets esm-own-user.ts's ES record, which the ES
		// module hook that the first walk registered made, and the require gets
		// the untagged CommonJS context. The checks before it pass.
		it("gives host code one record of the file across all its reaches, evaluates it at most once in each load and never a third time, and keeps each load's own record, whichever walk runs first", async () => {
			const { oneRecord, ownedRecord, noThirdRecord } = OVERLAP_PROMISES;
			for (const [fixtureId, esmWalkFirst] of [
				["I108", true],
				["I108-reversed", false],
			] as const) {
				const dir = await fs.realpath(await writePackage(splitKindOwnFiles(fixtureId)));
				const shared = path.join(dir, "node_modules/dual/shared.js");
				const start = evaluations(fixtureId).length;
				const [first, second] = esmWalkFirst
					? ["esm-own-user.ts", "cjs-reach-user.ts"]
					: ["cjs-reach-user.ts", "esm-own-user.ts"];
				// A load's import() and own require of shared.js, which its functions make when called.
				const reachAgain = (mod: Record<string, unknown>) =>
					counting(fixtureId, async () => ({
						imported: await callImport(mod, "importShared"),
						required: callReach(mod, "requireShared"),
					}));
				// A reload: false load of `entry` and its reaches once it returned; then host code requires, and imports, the plain path, through functions that no load owns.
				const walk = async (entry: string) => {
					const { result: mod, added: byLoad } = await counting(fixtureId, () =>
						loadUntaggedRecord(path.join(dir, entry)),
					);
					const { result: reachedBefore, added: byReachesBefore } = await reachAgain(mod);
					const hostRequired = hostRequire(shared);
					const hostImported = await hostImport(shared);
					return { mod, byLoad, reachedBefore, byReachesBefore, hostRequired, hostImported };
				};
				const afterFirst = await walk(first);
				const afterSecond = await walk(second);
				// tagger.ts's tagged load, whose graph holds only tagger.ts, gives host code a load's tag.
				const tagger = await loadRecord(path.join(dir, "tagger.ts"));
				const { rank: tag, family } = codeKey(String(tagger.url));
				expect(family, "tagger.ts's default load uses the tagged key family").toBe("mtime");
				assert(tag, `tagger.ts's import.meta.url carries no load rank: ${String(tagger.url)}`);
				// Host code imports shared.js under that tag: a tagged key whose load's graph does not hold the file.
				const { result: tagged, added: byTagged } = await counting(fixtureId, () =>
					hostImport(`${shared}?mtime=${tag}`),
				);
				const [esm, commonJs] = esmWalkFirst ? [afterFirst, afterSecond] : [afterSecond, afterFirst];
				// Each load reaches the file again, after all host code's reaches.
				const { result: esmAfter, added: byEsmAfter } = await reachAgain(esm.mod);
				const { result: commonJsAfter, added: byCommonJsAfter } = await reachAgain(commonJs.mod);

				const all = evaluations(fixtureId).slice(start);
				const esmRecord = sharedRecord(esm.mod.imported);
				const commonJsRecord = sharedRecord(commonJs.mod.imported);
				const hostRecord = sharedRecord(afterFirst.hostRequired);
				const named = {
					"esm-own-user.ts's record": esmRecord,
					"cjs-reach-user.ts's record": commonJsRecord,
					"host code's first record": hostRecord,
				};
				const hostReaches = [
					[`its require of the plain path after ${first}'s walk`, afterFirst.hostRequired],
					[`its import() of the plain path after ${first}'s walk`, afterFirst.hostImported],
					[`its require of the plain path after ${second}'s walk`, afterSecond.hostRequired],
					[`its import() of the plain path after ${second}'s walk`, afterSecond.hostImported],
				] as const;
				const observed = `${first}'s walk ran first; host code's reaches got ${hostReaches.map(([reach, got]) => `${reach}: ${observedObject(sharedRecord(got), named)}, ${recordKind(got)}`).join("; ")}; its import() under tagger.ts's load's tag got ${observedObject(sharedRecord(tagged), named)}, ${recordKind(tagged)}; evaluations of shared.js: ${JSON.stringify(all)}`;
				expect(
					[...esm.byLoad, ...esm.byReachesBefore, ...byEsmAfter].length,
					`${oneRecord}: esm-own-user.ts's reload: false load, whose walk classes shared.js as an ES module, evaluated it more than once; ${observed}`,
				).toBeLessThanOrEqual(1);
				expect(
					[...commonJs.byLoad, ...commonJs.byReachesBefore, ...byCommonJsAfter].length,
					`${oneRecord}: cjs-reach-user.ts's reload: false load, whose walk classes shared.js as CommonJS, evaluated it more than once; ${observed}`,
				).toBeLessThanOrEqual(1);
				// Each load's reaches of shared.js, by the promise that each checks: its other static reach, then its import() and its own require before and after host code's reaches.
				for (const [load, record, otherStaticReach, walked, after] of [
					["esm-own-user.ts", esmRecord, [oneRecord, "dual's esm.js's import", esm.mod.viaDual], esm, esmAfter],
					[
						"cjs-reach-user.ts",
						commonJsRecord,
						[ownedRecord, "helper.cjs's require", commonJs.mod.required],
						commonJs,
						commonJsAfter,
					],
				] as const) {
					for (const [promise, reach, got] of [
						otherStaticReach,
						[oneRecord, "its import() before host code's reaches", walked.reachedBefore.imported],
						[ownedRecord, "its own require before host code's reaches", walked.reachedBefore.required],
						[oneRecord, "its import() after host code's reaches", after.imported],
						[ownedRecord, "its own require after host code's reaches", after.required],
					] as const) {
						expect(
							sharedRecord(got),
							`${promise}: in ${load}'s reload: false load, ${reach} got another shared.js object than the load's static import; ${observed}`,
						).toBe(record);
					}
				}
				for (const [reach, got] of hostReaches.slice(1)) {
					expect(
						sharedRecord(got),
						`${noThirdRecord}: host code must get one record of shared.js across all its reaches, but ${reach} got another object than ${hostReaches[0][0]}; ${observed}`,
					).toBe(hostRecord);
				}
				expect(
					byTagged,
					`${noThirdRecord}: host code's import() of shared.js under tagger.ts's load's tag, whose graph does not hold the file, evaluated it; ${observed}`,
				).toEqual([]);
				expect(
					recordKind(tagged),
					`${noThirdRecord}: host code must get one record of shared.js across all its reaches, but its import() under tagger.ts's load's tag, whose graph does not hold the file, got another kind of record than ${hostReaches[0][0]}, so another record; ${observed}`,
				).toBe(recordKind(afterFirst.hostRequired));
				expect(
					all.length,
					`${noThirdRecord}: the two reload: false loads may evaluate shared.js once each at most, and host code's reaches, of the plain path and under a tag, may not evaluate it a third time; ${observed}`,
				).toBeLessThanOrEqual(2);
			}
		});
	});

	describe("a file of a package with no type whose plain path host code reached as CommonJS before a reload: false load's walk first counted it as the extension's own as an ES module, which host code requires while a load that tags it holds", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." "When one load reaches a source file of the
		// extension in two or more of these ways, Oh My Pi gives every reach of
		// that file in that load one module record"
		// The row starts as the fixture of I108 in which cjs-reach-user.ts's walk
		// runs first (heldSplitKindOwnFiles): after cjs-reach-user.ts's reload:
		// false walk, which classes shared.js as CommonJS, host code requires and
		// imports the plain path and gets a CommonJS record of it; then
		// esm-own-user.ts's reload: false walk, which classes the file as an ES
		// module, is the first to count it as the extension's own, and host code
		// reaches the plain path again. held.ts's load, whose walk classes and
		// counts the file as esm-own-user.ts's walk does, then tags it and holds,
		// and host code requires the plain path while it holds and after it
		// settles.
		// shared.js exports nothing, so an ES record of it cannot be told by
		// object from a module that re-exports another record. The check that an
		// unowned require gets the record of the in-flight load that tags the
		// file takes the record that host code's require got while held.ts's
		// load held to be that load's when it is an ES record, the kind that
		// held.ts's walk gives the file, when no reach got it before the load
		// started, and when the require evaluated nothing.
		// Once the load settles, no reach may evaluate the file, and host code's
		// require and import() may each get one of two records and no other: its
		// first record, the untagged CommonJS one, which the loader may restore,
		// or held.ts's load's record.
		// Predicted at the member head: passes.
		// Observed at 2d2c3e339550: fails at its first check:
		// cjs-reach-user.ts's reload: false load evaluates shared.js twice
		// instead of at most once. Evaluations:
		// ["commonjs context","commonjs context"].
		// Predicted at d23523483a7a: fails before its first check: held.ts's load
		// rejects with "Missing graph-owned CommonJS definition:
		// <dir>/node_modules/dual/shared.js", so holdLoad throws.
		// cjs-reach-user.ts's walk registers the first hook for shared.js, a
		// CommonJS hook, which serves every key of the path; held.ts's walk
		// classes the file as an ES module and prepares no CommonJS definition of
		// it, and its tagged import goes to that hook.
		it("gives host code's require of the plain path the record of the in-flight load that tags the file while it holds, evaluates the file at most once in each load and never a third time, and keeps the held load's own record", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(heldSplitKindOwnFiles("I109")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I109").length;
			// A load's import() and own require of shared.js, which its functions make when called.
			const reachAgain = (mod: Record<string, unknown>) =>
				counting("I109", async () => ({
					imported: await callImport(mod, "importShared"),
					required: callReach(mod, "requireShared"),
				}));
			// A reload: false load of `entry` and its reaches once it returned; then host code requires, and imports, the plain path, through functions that no load owns.
			const walk = async (entry: string) => {
				const { result: mod, added: byLoad } = await counting("I109", () =>
					loadUntaggedRecord(path.join(dir, entry)),
				);
				const { result: reached, added: byReaches } = await reachAgain(mod);
				const hostRequired = hostRequire(shared);
				const hostImported = await hostImport(shared);
				return { mod, byLoad, reached, byReaches, hostRequired, hostImported };
			};
			// cjs-reach-user.ts's walk classes shared.js as CommonJS and counts it as a package dependency.
			const commonJs = await walk("cjs-reach-user.ts");
			// esm-own-user.ts's walk classes shared.js as an ES module and is the first to count it as the extension's own.
			const esm = await walk("esm-own-user.ts");
			// held.ts's walk classes and counts shared.js as esm-own-user.ts's walk does; its load tags the file and holds at its top-level await.
			const { result: held, added: byHeld } = await counting("I109", () =>
				holdLoad("I109", path.join(dir, "held.ts")),
			);
			let heldDuring: { imported: Record<string, unknown>; required: Record<string, unknown> };
			let byHeldDuring: string[];
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			try {
				({ result: heldDuring, added: byHeldDuring } = await reachAgain(held.pending));
				// Host code requires shared.js's plain path while held.ts's load waits.
				({ result: hostDuring, added: byHostDuring } = await counting("I109", async () => hostRequire(shared)));
			} finally {
				held.release();
			}
			const heldSettled = await held.settled;
			const settledAt = evaluations("I109").length;
			const { result: heldAfter, added: byHeldAfter } = await reachAgain(heldSettled);
			// Host code requires the plain path once more after held.ts's load settled.
			const { result: hostAfter, added: byHostAfter } = await counting("I109", async () => hostRequire(shared));
			// Host code imports the plain path once more after held.ts's load settled.
			const hostImportAfter = await hostImport(shared);
			const bySettled = evaluations("I109").slice(settledAt);

			const all = evaluations("I109").slice(start);
			const heldRecord = held.pending.imported;
			assert(isRecord(heldRecord), "held.ts published no module of shared.js");
			const hostRecord = sharedRecord(commonJs.hostRequired);
			// Every module that a reach got before held.ts's load started.
			const before: unknown[] = [commonJs, esm].flatMap(walked => [
				walked.mod.imported,
				walked.reached.imported,
				walked.reached.required,
				walked.hostRequired,
				walked.hostImported,
			]);
			const named = {
				"the untagged CommonJS record, which cjs-reach-user.ts's load and host code's first reaches got":
					hostRecord,
				"esm-own-user.ts's record": esm.mod.imported,
				"the record that host code's require got after esm-own-user.ts's walk": sharedRecord(esm.hostRequired),
				"held.ts's load's record": heldRecord,
			};
			const observed = `host code's require got ${observedObject(sharedRecord(hostDuring), named)}, ${recordKind(hostDuring)}, while held.ts's load held, and ${observedObject(sharedRecord(hostAfter), named)}, ${recordKind(hostAfter)}, after it settled; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				[...commonJs.byLoad, ...commonJs.byReaches].length,
				`${oneRecord}: cjs-reach-user.ts's reload: false load, whose walk classes shared.js as CommonJS, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...esm.byLoad, ...esm.byReaches].length,
				`${oneRecord}: esm-own-user.ts's reload: false load, whose walk classes shared.js as an ES module, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				byHeld,
				`${taggedOnce}: held.ts's load, which tags shared.js, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				before.includes(heldRecord),
				`${oneRecord}: held.ts's load, which tags shared.js, got a record of it that a reach got before the load started, not its own; ${observed}`,
			).toBe(false);
			for (const [promise, reach, got] of [
				[oneRecord, "dual's esm.js's import", held.pending.viaDual],
				[oneRecord, "esm-own-user.ts's import() while the load held", heldDuring.imported],
				[ownedRecord, "esm-own-user.ts's own require while the load held", heldDuring.required],
				[oneRecord, "esm-own-user.ts's static import once the load settled", heldSettled.imported],
				[oneRecord, "esm-own-user.ts's import() once the load settled", heldAfter.imported],
				[ownedRecord, "esm-own-user.ts's own require once the load settled", heldAfter.required],
			] as const) {
				expect(
					got,
					`${promise}: in held.ts's load, ${reach} got another shared.js object than esm-own-user.ts's static import; ${observed}`,
				).toBe(heldRecord);
			}
			expect(
				[...byHeldDuring, ...byHeldAfter],
				`${ownedRecord}: held.ts's load's import() or own require of shared.js evaluated it again; ${observed}`,
			).toEqual([]);
			expect(
				byHostDuring,
				`${noThirdRecord}: host code's require of shared.js's plain path while held.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				byHostAfter,
				`${noThirdRecord}: host code's require of shared.js's plain path after held.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				all.length,
				`${noThirdRecord}: the two reload: false loads may evaluate shared.js once each at most and held.ts's load once, and host code's reaches may not evaluate it; ${observed}`,
			).toBeLessThanOrEqual(3);
			expect(
				recordKind(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got another kind of record than that load's, so another record; ${observed}`,
			).toBe(recordKind(heldRecord));
			expect(
				before.includes(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got a record that a reach got before the load started, not that load's; ${observed}`,
			).toBe(false);
			expect(
				sharedRecord(hostAfter) === hostRecord || hostAfter === hostDuring,
				`${noThirdRecord}: host code's require of shared.js's plain path after held.ts's load settled got neither host code's first record nor the record that it got while the load held; ${observed}`,
			).toBe(true);
			// The two records that host code may hold once held.ts's load settled: its first record, which the loader may restore, and held.ts's load's record, directly or as its require got it while the load held.
			const hostRecords = {
				"host code's first record, the untagged CommonJS one": hostRecord,
				"held.ts's load's record": heldRecord,
				"held.ts's load's record, as host code's require got it while the load held": sharedRecord(hostDuring),
			};
			expect(
				bySettled,
				`${noThirdRecord}: after held.ts's load settled, a reach evaluated shared.js; ${observed}`,
			).toEqual([]);
			for (const [reach, got] of [
				["require", hostAfter],
				["import()", hostImportAfter],
			] as const) {
				expect(
					Object.values(hostRecords).includes(sharedRecord(got)),
					`${noThirdRecord}: after held.ts's load settled, host code's ${reach} of shared.js's plain path got ${observedObject(sharedRecord(got), { ...named, ...hostRecords })}, ${recordKind(got)}, not one of the two records that it may hold (${Object.keys(hostRecords).join("; ")}); ${observed}`,
				).toBe(true);
			}
		});
	});

	describe("a file that a shared untagged module bound by its plain path before a load's walk counted the file as the extension's own, which host code requires by its plain path while a later load that tags it holds", () => {
		// R1's package-dependency exception keeps host code on the plain-path record.
		// "When one load reaches a source file of the extension in two or more
		// of these ways, Oh My Pi gives every reach of that file in that load one
		// module record"
		// The row starts as I97 does (heldSharedPackageDependencyFiles):
		// index.ts's load tags pkg-f/index.ts; host code's import() of pkg-m makes
		// an owner-free plain M/F closure; second.ts's reload: false context
		// has its own M/F records and is the first to count F as own.
		// held.ts's load then tags pkg-f and holds,
		// and host code requires pkg-f's plain path while it holds and after it
		// settles. The checks that each load keeps one record and that the file
		// runs once in each tagged load and once at most for its plain path come
		// first; the package-dependency check of host code's require while
		// held.ts's load holds comes last.
		// Source-derived H0 prediction: second.ts adopts plain F and evaluates it zero times instead of once.
		it("gives host code's require of the plain path its existing record, and keeps one record in each load and one evaluation in each tagged load and for the plain path", async () => {
			const { oneRecord, ownedRecord, taggedOnce, packageDependency, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(heldSharedPackageDependencyFiles("I110")));
			const target = path.join(dir, "node_modules/pkg-f/index.ts");
			const sharedModule = path.join(dir, "node_modules/pkg-m/index.ts");
			const start = evaluations("I110").length;

			// index.ts's walk counts pkg-f/index.ts and pkg-m/index.ts as package dependencies; its load tags both, and imports pkg-f.
			const { result: first, added: byFirst } = await counting("I110", () => loadRecord(path.join(dir, "index.ts")));
			// Host code imports pkg-m's plain path: the hook serves pkg-m's untagged record under index.ts's walk, and its import of pkg-f takes pkg-f's plain path.
			const { result: hostShared, added: byHostShared } = await counting("I110", () => hostImport(sharedModule));
			// second.ts's reload: false walk first counts pkg-f/index.ts as the extension's own; its load reaches the file under the untagged marker and through pkg-m.
			const { result: second, added: bySecond } = await counting("I110", () =>
				loadUntaggedRecord(path.join(dir, "second.ts")),
			);
			// held.ts's walk counts pkg-f/index.ts as the extension's own; its load tags the file and holds at its top-level await.
			const { result: held, added: byHeld } = await counting("I110", () =>
				holdLoad("I110", path.join(dir, "held.ts")),
			);
			let heldRequiredDuring: Record<string, unknown>;
			let byHeldRequireDuring: string[];
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			try {
				({ result: heldRequiredDuring, added: byHeldRequireDuring } = await counting("I110", async () =>
					requireTargetAfterLoad(held.pending),
				));
				// Host code requires pkg-f/index.ts's plain path while held.ts's load waits.
				({ result: hostDuring, added: byHostDuring } = await counting("I110", async () => hostRequire(target)));
			} finally {
				held.release();
			}
			const heldSettled = await held.settled;
			const { result: heldRequiredAfter, added: byHeldRequireAfter } = await counting("I110", async () =>
				requireTargetAfterLoad(heldSettled),
			);
			// Host code requires pkg-f/index.ts's plain path once more after held.ts's load settled.
			const { result: hostAfter, added: byHostAfter } = await counting("I110", async () => hostRequire(target));

			const all = evaluations("I110").slice(start);
			const named = {
				"held.ts's object": held.pending.direct,
				"the plain-path object of host code's import of pkg-m": hostShared.objFromF,
				"second.ts's object": second.direct,
				"index.ts's load's object": first.direct,
			};
			const observed = `host code got ${observedObject(hostDuring.obj, named)} while held.ts's load held and ${observedObject(hostAfter.obj, named)} after it settled; evaluations of pkg-f/index.ts: ${JSON.stringify(all)}`;
			expectSharedModuleSteps({ first, byFirst, byHostShared, second, bySecond }, observed);
			expect(byHostShared, `The owner-free M closure evaluates plain F once; ${observed}`).toHaveLength(1);
			expect(second.direct, `The reload: false context never adopts plain F; ${observed}`).not.toBe(
				hostShared.objFromF,
			);
			expect(second.mObj, `The reload: false context never adopts plain M; ${observed}`).not.toBe(
				hostShared.moduleObj,
			);
			expect(
				byHeld,
				`${taggedOnce}: held.ts's load, which tags pkg-f/index.ts, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				[first.direct, hostShared.objFromF, second.direct].includes(held.pending.direct),
				`${oneRecord}: held.ts's load, which tags pkg-f/index.ts, got the object of another load or of the plain path, not its own; ${observed}`,
			).toBe(false);
			expect(
				heldRequiredDuring.obj,
				`${ownedRecord}: held.ts's pending require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its tagged import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				byHeldRequireDuring,
				`${ownedRecord}: held.ts's pending require("./node_modules/pkg-f/index.ts") evaluated pkg-f/index.ts again; ${observed}`,
			).toEqual([]);
			expect(
				byHostDuring,
				`${noThirdRecord}: host code's require of pkg-f/index.ts by its plain path while held.ts's load was in flight evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				heldSettled.direct,
				`${oneRecord}: held.ts's import changed objects when its await settled; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				heldRequiredAfter.obj,
				`${ownedRecord}: held.ts's settled require("./node_modules/pkg-f/index.ts") got another pkg-f/index.ts object than its import; ${observed}`,
			).toBe(held.pending.direct);
			expect(
				[...byHeldRequireAfter, ...byHostAfter],
				`${noThirdRecord}: held.ts's settled require or host code's require of pkg-f/index.ts after held.ts's load settled evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				hostAfter.obj,
				`${packageDependency}: after held.ts's load settled, host code's require of pkg-f/index.ts must keep the plain-path record that its import of pkg-m made; ${observed}`,
			).toBe(hostShared.objFromF);
			expect(all, `Each reached context and the owner-free plain closure evaluate once; ${observed}`).toEqual([
				...byFirst,
				...byHostShared,
				...bySecond,
				...byHeld,
			]);
			expect(
				hostDuring.obj,
				`${packageDependency}: while held.ts's load held, host code's require of pkg-f/index.ts must get the plain-path record that its import of pkg-m made, not held.ts's tagged record; ${observed}`,
			).toBe(hostShared.objFromF);
		});
	});

	describe("a file of a package with no type whose plain path host code reached as CommonJS, and while a load that tags it held, which a later reload: false load's walk counts as a package dependency", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." "When one load reaches a source file of the
		// extension in two or more of these ways, Oh My Pi gives every reach of
		// that file in that load one module record"
		// The row runs I109's sequence (heldSplitKindOwnFiles) until held.ts's
		// load settles. Then esm-user.ts's reload: false load (splitKindFiles)
		// runs: its walk reaches shared.js only through the package name "dual"
		// and dual's esm.js, so it classes the file as an ES module and counts it
		// as a package dependency. Its contextual ES record is separate from
		// the earlier ES-own context and the retained CommonJS plain holder.
		// Host code keeps its existing holders across the tagged overlap.
		// Observed at 2d2c3e339550: fails at its first check:
		// cjs-reach-user.ts's reload: false load evaluates shared.js twice
		// instead of at most once. Evaluations:
		// ["commonjs context","commonjs context"].
		// Predicted at d23523483a7a: fails before its first check, as I109 does:
		// held.ts's load rejects with "Missing graph-owned CommonJS definition:
		// <dir>/node_modules/dual/shared.js", so holdLoad throws.
		it("keeps the retained host holders while a new package context evaluates its own ES record without sharing earlier contexts (I111)", async () => {
			const { oneRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(heldSplitKindOwnFiles("I111")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I111").length;
			// A reload: false load of `entry` and its import() and own require of shared.js once it returned; then host code requires, and imports, the plain path, through functions that no load owns.
			const walk = async (entry: string) => {
				const { result: mod, added: byLoad } = await counting("I111", () =>
					loadUntaggedRecord(path.join(dir, entry)),
				);
				const { result: reached, added: byReaches } = await counting("I111", async () => ({
					imported: await callImport(mod, "importShared"),
					required: callReach(mod, "requireShared"),
				}));
				const { result: host, added: byHost } = await counting("I111", async () => ({
					hostRequired: hostRequire(shared),
					hostImported: await hostImport(shared),
				}));
				return { mod, byLoad, reached, byReaches, byHost, ...host };
			};
			// I109's sequence: cjs-reach-user.ts's walk classes shared.js as CommonJS; esm-own-user.ts's walk classes it as an ES module and is the first to count it as the extension's own.
			const commonJs = await walk("cjs-reach-user.ts");
			const esm = await walk("esm-own-user.ts");
			// held.ts's load tags shared.js and holds at its top-level await; host code requires the plain path while it holds.
			const { result: held, added: byHeld } = await counting("I111", () =>
				holdLoad("I111", path.join(dir, "held.ts")),
			);
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			try {
				({ result: hostDuring, added: byHostDuring } = await counting("I111", async () => hostRequire(shared)));
			} finally {
				held.release();
			}
			await held.settled;
			// esm-user.ts's reload: false walk counts shared.js as a package dependency, and its load leaves the file untagged.
			const { result: packageDependencyLoad, added: byPackageDependencyLoad } = await counting("I111", () =>
				loadUntaggedRecord(path.join(dir, "esm-user.ts")),
			);
			// Host code requires, then imports, the plain path again.
			const { result: hostAgain, added: byHostAgain } = await counting("I111", async () => ({
				required: hostRequire(shared),
				imported: await hostImport(shared),
			}));

			const all = evaluations("I111").slice(start);
			const heldRecord = held.pending.imported;
			assert(isRecord(heldRecord), "held.ts published no module of shared.js");
			const hostRecord = sharedRecord(commonJs.hostRequired);
			// Every module that a reach got before held.ts's load started.
			const before: unknown[] = [commonJs, esm].flatMap(walked => [
				walked.mod.imported,
				walked.reached.imported,
				walked.reached.required,
				walked.hostRequired,
				walked.hostImported,
			]);
			// The two records that host code may hold: its first record, the untagged CommonJS one, and held.ts's load's record, directly or as its require got it while the load held.
			const hostRecords = {
				"host code's first record, the untagged CommonJS one": hostRecord,
				"held.ts's load's record": heldRecord,
				"held.ts's load's record, as host code's require got it while the load held": sharedRecord(hostDuring),
			};
			const named = {
				"esm-own-user.ts's record": esm.mod.imported,
				"the record that host code's require got after esm-own-user.ts's walk": sharedRecord(esm.hostRequired),
				"esm-user.ts's record": sharedRecord(packageDependencyLoad.imported),
				...hostRecords,
			};
			// Which record a module that host code got is, and its kind.
			const described = (got: Record<string, unknown>) =>
				`${observedObject(sharedRecord(got), named)}, ${recordKind(got)}`;
			const observed = `host code's require got ${described(hostDuring)} while held.ts's load held; after esm-user.ts's load, its require got ${described(hostAgain.required)} and its import() ${described(hostAgain.imported)}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				[...commonJs.byLoad, ...commonJs.byReaches].length,
				`${oneRecord}: cjs-reach-user.ts's reload: false load, whose walk classes shared.js as CommonJS, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...esm.byLoad, ...esm.byReaches].length,
				`${oneRecord}: esm-own-user.ts's reload: false load, whose walk classes shared.js as an ES module, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				byHeld,
				`${taggedOnce}: held.ts's load, which tags shared.js, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				byPackageDependencyLoad,
				`${oneRecord}: the new package context evaluates its own ES record once; ${observed}`,
			).toHaveLength(1);
			expect(
				sharedRecord(packageDependencyLoad.imported),
				"The package context does not share the earlier ES-own record",
			).not.toBe(sharedRecord(esm.mod.imported));
			expect(
				sharedRecord(packageDependencyLoad.imported),
				"The package context does not adopt the CommonJS plain holder",
			).not.toBe(hostRecord);
			expect(sharedRecord(packageDependencyLoad.imported), "The package context does not adopt T's record").not.toBe(
				sharedRecord(heldRecord),
			);
			expect(
				[...byHostDuring, ...byHostAgain],
				`${noThirdRecord}: host code's require of shared.js's plain path while held.ts's load held, or its require or import() after esm-user.ts's load, evaluated it; ${observed}`,
			).toEqual([]);
			expect([...commonJs.byLoad, ...commonJs.byReaches], "The CommonJS context evaluates once").toHaveLength(1);
			expect([...esm.byLoad, ...esm.byReaches], "The earlier ES-own context evaluates once").toHaveLength(1);
			expect(
				[...commonJs.byHost, ...esm.byHost],
				"The earlier host holders add no native or plain evaluation",
			).toEqual([]);
			expect(
				all,
				"Every context's own evaluation is counted separately; the retained host holder evaluates nothing",
			).toEqual([
				...commonJs.byLoad,
				...commonJs.byReaches,
				...esm.byLoad,
				...esm.byReaches,
				...byHeld,
				...byPackageDependencyLoad,
			]);
			expect(
				recordKind(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got another kind of record than that load's, so another record; ${observed}`,
			).toBe(recordKind(heldRecord));
			expect(
				before.includes(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got a record that a reach got before the load started, not that load's; ${observed}`,
			).toBe(false);
			for (const [reach, got] of [
				["require", hostAgain.required],
				["import()", hostAgain.imported],
			] as const) {
				expect(
					Object.values(hostRecords).includes(sharedRecord(got)),
					`${noThirdRecord}: after esm-user.ts's load, whose walk counts shared.js as a package dependency, host code's ${reach} of shared.js's plain path got ${described(got)}, a third record, not one of the two that host code held (${Object.keys(hostRecords).join("; ")}); ${observed}`,
				).toBe(true);
			}
		});
	});

	describe("a file of a package with no type whose CommonJS module.exports is a primitive, which host code requires and imports by its plain path before a reload: false load's walk first counts it as the extension's own as an ES module", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." "When one load reaches a source file of the
		// extension in two or more of these ways, Oh My Pi gives every reach of
		// that file in that load one module record"
		// The row runs the steps of I108's fixture in which cjs-reach-user.ts's
		// walk runs first, up to the tagged import, with a shared.js whose
		// CommonJS module.exports is a string (primitiveSplitKindOwnFiles). After
		// cjs-reach-user.ts's reload: false walk, which classes shared.js as
		// CommonJS, host code requires and imports the plain path, and the hook
		// serves it as a CommonJS module whose namespace holds the string as its
		// default; then esm-own-user.ts's reload: false walk, which classes the
		// file as an ES module, is the first to count it as the extension's own,
		// and host code requires and imports the plain path again. A primitive
		// has no identity, so the checks compare the values that host code's
		// reaches got, the require.cache entry of the plain path before and after
		// esm-own-user.ts's walk, and the evaluations.
		// Predicted at the member head: passes.
		// Predicted at 2d2c3e339550: passes: cjs-reach-user.ts's walk registers
		// the first hook for shared.js, a CommonJS hook, no loader code changes
		// the plain path's entry, and esm-own-user.ts's load reaches the file by
		// its plain path, so every reach gets the one CommonJS record and host
		// code's four reaches the string: evaluations of shared.js
		// ["commonjs context"].
		// Predicted at d23523483a7a: passes: cjs-reach-user.ts's walk registers
		// the first hook for shared.js, a CommonJS hook, no loader code changes
		// the plain path's entry, and esm-own-user.ts's load reaches the file by
		// its plain path, so every reach gets the one CommonJS record and host
		// code's four reaches the string: evaluations of shared.js
		// ["commonjs context"].
		it("gives host code's require and import() of the plain path one record, its first, and evaluates the file at most once in each load and never a third time, when the file's CommonJS module.exports is a primitive", async () => {
			const { oneRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(primitiveSplitKindOwnFiles("I112")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const requireCache = createRequire(import.meta.url).cache;
			const start = evaluations("I112").length;
			// A reload: false load of `entry`, the exports of the plain path's require.cache entry once it returned, and its import() and own require of shared.js; then host code requires, and imports, the plain path.
			const walk = async (entry: string) => {
				const { result: mod, added: byLoad } = await counting("I112", () =>
					loadUntaggedRecord(path.join(dir, entry)),
				);
				const entryAfterLoad = requireCache[shared]?.exports;
				// A CommonJS require gives the string itself, which callReach refuses.
				const requireShared = mod.requireShared;
				assert(typeof requireShared === "function", `${entry} exports no requireShared`);
				const { added: byReaches } = await counting("I112", async () => {
					await callImport(mod, "importShared");
					requireShared();
				});
				const { result: host, added: byHost } = await counting("I112", async () => ({
					required: hostRequire(shared),
					imported: await hostImport(shared),
				}));
				return { byLoad, entryAfterLoad, byReaches, host, byHost, entryAfterHost: requireCache[shared]?.exports };
			};
			// cjs-reach-user.ts's walk classes shared.js as CommonJS and counts it as a package dependency.
			const commonJs = await walk("cjs-reach-user.ts");
			// esm-own-user.ts's walk classes shared.js as an ES module and is the first to count it as the extension's own.
			const esm = await walk("esm-own-user.ts");

			const all = evaluations("I112").slice(start);
			// What a module that a reach got holds of shared.js: the CommonJS module.exports, which the namespace of its object module holds as its default, or nothing, for an ES record.
			const sharedValue = (got: Record<string, unknown>) =>
				"default" in got ? JSON.stringify(got.default) : "an ES record, which has no default export";
			const hostReaches = [
				["its require of the plain path after cjs-reach-user.ts's walk", commonJs.host.required],
				["its import() of the plain path after cjs-reach-user.ts's walk", commonJs.host.imported],
				["its require of the plain path after esm-own-user.ts's walk", esm.host.required],
				["its import() of the plain path after esm-own-user.ts's walk", esm.host.imported],
			] as const;
			const entryAfterWalk =
				esm.entryAfterLoad === undefined
					? "absent"
					: esm.entryAfterLoad === commonJs.entryAfterHost
						? "the entry of host code's first reaches"
						: "another entry";
			const observed = `host code's reaches got ${hostReaches.map(([reach, got]) => `${reach}: ${sharedValue(got)}`).join("; ")}; the plain path's require.cache entry after esm-own-user.ts's walk was ${entryAfterWalk}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				[...commonJs.byLoad, ...commonJs.byReaches].length,
				`${oneRecord}: cjs-reach-user.ts's reload: false load, whose walk classes shared.js as CommonJS, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...esm.byLoad, ...esm.byReaches].length,
				`${oneRecord}: esm-own-user.ts's reload: false load, whose walk classes shared.js as an ES module, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...commonJs.byHost, ...esm.byHost],
				`${noThirdRecord}: host code's require or import() of shared.js's plain path evaluated it; ${observed}`,
			).toEqual([]);
			expect(
				all.length,
				`${noThirdRecord}: the two reload: false loads may evaluate shared.js once each at most, and host code's reaches may not evaluate it; ${observed}`,
			).toBeLessThanOrEqual(2);
			for (const [reach, got] of hostReaches) {
				expect(
					sharedValue(got),
					`${noThirdRecord}: host code must get one record of shared.js across all its reaches, but ${reach} got another value than the file's CommonJS module.exports; ${observed}`,
				).toBe(JSON.stringify(PRIMITIVE_MODULE_EXPORTS));
			}
			expect(
				commonJs.entryAfterHost,
				`${noThirdRecord}: host code's require of shared.js's plain path left no require.cache entry; ${observed}`,
			).toBeDefined();
			expect(
				esm.entryAfterLoad,
				`${noThirdRecord}: esm-own-user.ts's walk, the first to count shared.js as the extension's own, dropped the require.cache entry of host code's record of the plain path; ${observed}`,
			).toBe(commonJs.entryAfterHost);
		});
	});

	describe("a file of a package with no type whose plain path host code reached as CommonJS, and while a load that tags it held, which a later reload: false load whose walk counts it as a package dependency imports by its package path", () => {
		// "Only a call through an excluded, unowned function uses the record of the
		// one load that tags its target, or of the load that started first. It
		// makes no third record." "When one load reaches a source file of the
		// extension in two or more of these ways, Oh My Pi gives every reach of
		// that file in that load one module record" "A call through an owned
		// function always uses its own load's record for a known graph target."
		// The row runs I109's sequence (heldSplitKindPackagePathFiles) until
		// held.ts's load settles. Then esm-package-user.ts's reload: false load
		// runs: its walk classes shared.js as an ES module and counts it as a
		// package dependency, and its load leaves the file untagged. As the
		// file's kind is open and its plain path keeps host code's CommonJS
		// record (keptCommonJsPlainPaths), that walk leaves the plain path to
		// host code (reservesPlainPath): the file does not join
		// plainPathModules, and the load's rewrite writes the file's marked key
		// in its import of "dual/shared.js", as it does for a file that its walk
		// counts as its own, not the plain path. The load then reaches the file
		// by its import() and its own require, and host code requires and
		// imports the plain path again. The load may get no record of held.ts's
		// load, by object or by kind, and one record through all its reaches;
		// host code keeps its earlier holders. The new package entry has a
		// separate ES record and one evaluation of its own.
		// Observed at 2d2c3e339550: fails at its first check:
		// cjs-reach-user.ts's reload: false load evaluates shared.js twice
		// instead of at most once. Evaluations:
		// ["commonjs context","commonjs context"].
		// Predicted at d23523483a7a: fails before its first check, as I109 does:
		// held.ts's load rejects with "Missing graph-owned CommonJS definition:
		// <dir>/node_modules/dual/shared.js", so holdLoad throws.
		it("gives a reload: false load whose walk counts the file as a package dependency and that imports it by its package path one record of its own kind, never a record of a load that tags the file, and host code one of the two records that it held, after the load that tags the file settled", async () => {
			const { oneRecord, ownedRecord, taggedOnce, unownedTagger, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(heldSplitKindPackagePathFiles("I113")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I113").length;
			// A reload: false load of `entry` and its import() and own require of shared.js once it returned; then host code requires, and imports, the plain path, through functions that no load owns.
			const walk = async (entry: string) => {
				const { result: mod, added: byLoad } = await counting("I113", () =>
					loadUntaggedRecord(path.join(dir, entry)),
				);
				const { result: reached, added: byReaches } = await counting("I113", async () => ({
					imported: await callImport(mod, "importShared"),
					required: callReach(mod, "requireShared"),
				}));
				const { result: host, added: byHost } = await counting("I113", async () => ({
					hostRequired: hostRequire(shared),
					hostImported: await hostImport(shared),
				}));
				return { mod, byLoad, reached, byReaches, byHost, ...host };
			};
			// I109's sequence: cjs-reach-user.ts's walk classes shared.js as CommonJS; esm-own-user.ts's walk classes it as an ES module and is the first to count it as the extension's own.
			const commonJs = await walk("cjs-reach-user.ts");
			const esm = await walk("esm-own-user.ts");
			// held.ts's load tags shared.js and holds at its top-level await; host code requires the plain path while it holds.
			const { result: held, added: byHeld } = await counting("I113", () =>
				holdLoad("I113", path.join(dir, "held.ts")),
			);
			let hostDuring: Record<string, unknown>;
			let byHostDuring: string[];
			try {
				({ result: hostDuring, added: byHostDuring } = await counting("I113", async () => hostRequire(shared)));
			} finally {
				held.release();
			}
			await held.settled;
			// esm-package-user.ts's reload: false walk classes shared.js as an ES module and counts it as a package dependency; as the plain path keeps host code's CommonJS record, its rewrite imports the file's marked key.
			const { result: packageUser, added: byPackageUserLoad } = await counting("I113", () =>
				loadUntaggedRecord(path.join(dir, "esm-package-user.ts")),
			);
			const { result: packageUserReached, added: byPackageUserReaches } = await counting("I113", async () => ({
				imported: await callImport(packageUser, "importShared"),
				required: callReach(packageUser, "requireShared"),
			}));
			// Host code requires, then imports, the plain path again.
			const { result: hostAgain, added: byHostAgain } = await counting("I113", async () => ({
				required: hostRequire(shared),
				imported: await hostImport(shared),
			}));

			const all = evaluations("I113").slice(start);
			const heldRecord = held.pending.imported;
			assert(isRecord(heldRecord), "held.ts published no module of shared.js");
			const packageUserImported = packageUser.imported;
			assert(isRecord(packageUserImported), "esm-package-user.ts exports no module of shared.js");
			const hostRecord = sharedRecord(commonJs.hostRequired);
			// Every module that a reach got before held.ts's load started.
			const before: unknown[] = [commonJs, esm].flatMap(walked => [
				walked.mod.imported,
				walked.reached.imported,
				walked.reached.required,
				walked.hostRequired,
				walked.hostImported,
			]);
			// held.ts's load's record, directly or as host code's require got it while the load held.
			const heldRecords: unknown[] = [heldRecord, sharedRecord(hostDuring)];
			// The two records that host code may hold: its first record, the untagged CommonJS one, and held.ts's load's record.
			const hostRecords = {
				"host code's first record, the untagged CommonJS one": hostRecord,
				"held.ts's load's record": heldRecord,
				"held.ts's load's record, as host code's require got it while the load held": sharedRecord(hostDuring),
			};
			const named = {
				"esm-own-user.ts's record": esm.mod.imported,
				"the record that host code's require got after esm-own-user.ts's walk": sharedRecord(esm.hostRequired),
				...hostRecords,
			};
			// Which record a module that a reach got is, and its kind.
			const described = (got: Record<string, unknown>) =>
				`${observedObject(sharedRecord(got), named)}, ${recordKind(got)}`;
			const packageUserReaches = [
				[oneRecord, 'its static import of "dual/shared.js"', packageUserImported],
				[oneRecord, 'its import("dual/shared.js")', packageUserReached.imported],
				[ownedRecord, 'its own require("dual/shared.js")', packageUserReached.required],
			] as const;
			const observed = `esm-package-user.ts's load got ${packageUserReaches.map(([, reach, got]) => `by ${reach} ${described(got)}`).join("; ")}; host code's require got ${described(hostDuring)} while held.ts's load held, and after esm-package-user.ts's load its require got ${described(hostAgain.required)} and its import() ${described(hostAgain.imported)}; evaluations of shared.js: ${JSON.stringify(all)}`;
			expect(
				[...commonJs.byLoad, ...commonJs.byReaches].length,
				`${oneRecord}: cjs-reach-user.ts's reload: false load, whose walk classes shared.js as CommonJS, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...esm.byLoad, ...esm.byReaches].length,
				`${oneRecord}: esm-own-user.ts's reload: false load, whose walk classes shared.js as an ES module, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				byHeld,
				`${taggedOnce}: held.ts's load, which tags shared.js, must evaluate it once, for its own record; ${observed}`,
			).toHaveLength(1);
			expect(
				[...byPackageUserLoad, ...byPackageUserReaches].length,
				`${oneRecord}: esm-package-user.ts's reload: false load, whose walk counts shared.js as a package dependency, evaluated it more than once; ${observed}`,
			).toBeLessThanOrEqual(1);
			expect(
				[...byPackageUserLoad, ...byPackageUserReaches],
				"The new package context evaluates its own ES record once",
			).toHaveLength(1);
			expect(
				sharedRecord(packageUserImported),
				"The package context does not share the earlier ES-own record",
			).not.toBe(sharedRecord(esm.mod.imported));
			expect(
				sharedRecord(packageUserImported),
				"The package context does not adopt the CommonJS plain holder",
			).not.toBe(hostRecord);
			expect(
				[...byHostDuring, ...byHostAgain],
				`${noThirdRecord}: host code's require of shared.js's plain path while held.ts's load held, or its require or import() after esm-package-user.ts's load, evaluated it; ${observed}`,
			).toEqual([]);
			expect([...commonJs.byLoad, ...commonJs.byReaches], "The CommonJS context evaluates once").toHaveLength(1);
			expect([...esm.byLoad, ...esm.byReaches], "The ES-own context evaluates once").toHaveLength(1);
			expect(
				[...commonJs.byHost, ...esm.byHost],
				"The retained host holders add no native or plain evaluation",
			).toEqual([]);
			expect(
				all,
				"Each context's evaluation is counted separately; the retained host holder evaluates nothing",
			).toEqual([
				...commonJs.byLoad,
				...commonJs.byReaches,
				...esm.byLoad,
				...esm.byReaches,
				...byHeld,
				...byPackageUserLoad,
				...byPackageUserReaches,
			]);
			expect(
				recordKind(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got another kind of record than that load's, so another record; ${observed}`,
			).toBe(recordKind(heldRecord));
			expect(
				before.includes(hostDuring),
				`${unownedTagger}: host code's require of shared.js's plain path while held.ts's load, the one in flight that tags it, held at its await got a record that a reach got before the load started, not that load's; ${observed}`,
			).toBe(false);
			for (const [promise, reach, got] of packageUserReaches) {
				expect(
					heldRecords.includes(sharedRecord(got)),
					`${promise}: esm-package-user.ts's reload: false load got held.ts's load's record of shared.js by ${reach}, the record of another load, which tags the file; ${observed}`,
				).toBe(false);
				expect(
					recordKind(got),
					`${promise}: esm-package-user.ts's reload: false load, whose walk classes shared.js as an ES module, got another kind of record by ${reach}; ${observed}`,
				).toBe("an ES record");
			}
			for (const [promise, reach, got] of packageUserReaches.slice(1)) {
				expect(
					sharedRecord(got),
					`${promise}: in esm-package-user.ts's reload: false load, ${reach} got another shared.js record than its static import; ${observed}`,
				).toBe(sharedRecord(packageUserImported));
			}
			for (const [reach, got] of [
				["require", hostAgain.required],
				["import()", hostAgain.imported],
			] as const) {
				expect(
					Object.values(hostRecords).includes(sharedRecord(got)),
					`${noThirdRecord}: after esm-package-user.ts's load, host code's ${reach} of shared.js's plain path got ${described(got)}, a third record, not one of the two that host code held (${Object.keys(hostRecords).join("; ")}); ${observed}`,
				).toBe(true);
			}
		});
	});

	describe("a package file with no type that host code required as CommonJS, which an edit turns into an ES module with a package import before one load's walk counts it as the extension's own and another's as a package dependency", () => {
		// Each context keeps its own kind/version and within-context identity.
		// After the edit, the own and package entries each evaluate v2 once.
		// Removing the stale CommonJS plain key lets host code make a separate
		// owner-free v2 record; the earlier CommonJS holder still keeps v1.
		it("keeps one record per context and a separate edited host plain record after a CommonJS-to-ES edit (I114)", async () => {
			const { oneRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(editedPackageFiles("I114")));
			const target = path.join(dir, "node_modules/pkg-v/index.js");
			const start = evaluations("I114").length;
			// A reload: false load of `entry`, and its import() and own require of the file once it returned.
			const load = async (entry: string) => {
				const { result: mod, added: byLoad } = await counting("I114", () =>
					loadUntaggedRecord(path.join(dir, entry)),
				);
				const { result: reached, added: byReaches } = await counting("I114", async () => ({
					imported: await importTargetAfterLoad(mod),
					required: requireTargetAfterLoad(mod),
				}));
				return { mod, reached, added: [...byLoad, ...byReaches] };
			};
			// cjs-user.ts's walk classes the first version as CommonJS and counts it as a package dependency.
			const commonJs = await load("cjs-user.ts");
			// Host code requires the plain path: the hook serves the first version as CommonJS.
			const { result: hostBefore, added: byHostBefore } = await counting("I114", async () => hostRequire(target));
			// The edit gives the file an import of pkg-dep and exports: every later walk classes it as an ES module.
			await editFile(target, editedPackageFileV2("I114"));
			// own-user.ts's walk is the first to count the file as the extension's own.
			const own = await load("own-user.ts");
			// pkg-user.ts's walk counts it as a package dependency.
			const packageUser = await load("pkg-user.ts");
			// Host code requires, then imports, the plain path.
			const { result: host, added: byHost } = await counting("I114", async () => ({
				required: hostRequire(target),
				imported: await hostImport(target),
			}));

			const all = evaluations("I114").slice(start);
			const loads = [
				["cjs-user.ts", commonJs],
				["own-user.ts", own],
				["pkg-user.ts", packageUser],
			] as const;
			const named = {
				"cjs-user.ts's object": commonJs.mod.direct,
				"own-user.ts's object": own.mod.direct,
				"pkg-user.ts's object": packageUser.mod.direct,
			};
			// The version and the object of the file that a module of it, which a reach got, holds.
			const described = (got: Record<string, unknown>) =>
				`version ${JSON.stringify(got.version)}, ${observedObject(got.obj, named)}`;
			const observed = `${loads.map(([entry, loaded]) => `${entry}'s load got version ${JSON.stringify(loaded.mod.directVersion)} by its import, ${described(loaded.reached.imported)} by its import() and ${described(loaded.reached.required)} by its require`).join("; ")}; host code's require got ${described(hostBefore)} before the edit, and after the edit's loads its require got ${described(host.required)} and its import() ${described(host.imported)}; evaluations of pkg-v/index.js: ${JSON.stringify(all)}`;
			for (const [entry, loaded] of loads) {
				for (const version of ["v1", "v2"]) {
					expect(
						loaded.added.filter(added => added === version).length,
						`${oneRecord}: ${entry}'s reload: false load evaluated version ${version} of pkg-v/index.js more than once; ${observed}`,
					).toBeLessThanOrEqual(1);
				}
				for (const [reach, got] of [
					["import()", loaded.reached.imported],
					["own require", loaded.reached.required],
				] as const) {
					expect(
						got.obj,
						`${oneRecord}: in ${entry}'s reload: false load, its ${reach} got another pkg-v/index.js object than its static import; ${observed}`,
					).toBe(loaded.mod.direct);
				}
			}
			expect(byHostBefore, `${noThirdRecord}: the initial host reach adds no evaluation`).toEqual([]);
			expect(byHost, "After stale CommonJS removal the owner-free edited ES plain record evaluates once").toEqual([
				"v2",
			]);
			expect(commonJs.added, "The initial context evaluates v1 once").toEqual(["v1"]);
			expect(own.added, "The own context evaluates its own v2 once").toEqual(["v2"]);
			expect(packageUser.added, "The package context evaluates another v2 once").toEqual(["v2"]);
			expect(own.mod.direct, "The two edited contexts never share their record").not.toBe(packageUser.mod.direct);
			expect(hostBefore.version, "The earlier CommonJS holder retains its original version").toBe("v1");
			expect(host.required.obj, "Host import and require agree on the owner-free edited ES record").toBe(
				host.imported.obj,
			);
			expect(all, "Each context's version and the edited plain record have separate evaluations").toEqual([
				...commonJs.added,
				...own.added,
				...packageUser.added,
				...byHost,
			]);
			for (const [reach, got] of [
				["require", host.required],
				["import()", host.imported],
			] as const) {
				expect(
					got.version,
					`R1, a reload in the same process evaluates an edited file again: host code's ${reach} of pkg-v/index.js's plain path after the edit's loads got another version than the edited one; ${observed}`,
				).toBe("v2");
				expect(
					[own.mod.direct, packageUser.mod.direct].includes(got.obj),
					`The owner-free plain record is not either edited context's record; ${observed}`,
				).toBe(false);
			}
		});
	});

	describe("a file of a package with no type whose plain path host code reached as CommonJS before a reload: false load's walk first counted it as the extension's own, which an edit gives module syntax before a later reload: false load's walk counts it as a package dependency and a tagged reload reaches it", () => {
		// The old CommonJS and ES-own contexts keep their v1 records and kinds.
		// The edit gives the file module syntax, so a new canonical package
		// entry gets its own contextual v2, and a default reload gets another.
		// The stale CommonJS plain key goes, while its holder stays unchanged;
		// host code makes one independent owner-free v2 plain record.
		it("keeps old kinds and holders while a new package context, its default reload and the host plain record each get edited v2 (I115)", async () => {
			const { oneRecord, ownedRecord, noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(await writePackage(editedSplitKindFiles("I115")));
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I115").length;
			// A load of `entry`, reload: false unless `loadEntry` is loadRecord, and its import() and own require of shared.js once it returned.
			const load = async (
				entry: string,
				loadEntry: (file: string) => Promise<Record<string, unknown>> = loadUntaggedRecord,
			) => {
				const { result: mod, added: byLoad } = await counting("I115", () => loadEntry(path.join(dir, entry)));
				const { result: reached, added: byReaches } = await counting("I115", async () => ({
					imported: await callImport(mod, "importShared"),
					required: callReach(mod, "requireShared"),
				}));
				return { mod, reached, added: [...byLoad, ...byReaches] };
			};
			// Host code requires, then imports, the plain path, through functions that no load owns.
			const hostReach = () =>
				counting("I115", async () => ({ required: hostRequire(shared), imported: await hostImport(shared) }));
			// cjs-reach-user.ts's walk classes shared.js as CommonJS and counts it as a package dependency.
			const commonJs = await load("cjs-reach-user.ts");
			const { result: hostFirst, added: byHostFirst } = await hostReach();
			// esm-own-user.ts's walk classes shared.js as an ES module and is the first to count it as the extension's own; the loader keeps host code's CommonJS record of the plain path.
			const esm = await load("esm-own-user.ts");
			const { result: hostSecond, added: byHostSecond } = await hostReach();
			// The edit gives shared.js an import of pkg-dep and exports: its own syntax makes it an ES module.
			await editFile(shared, editedSharedFileV2("I115"));
			// The new package entry classes the edited file as ES and reaches its own contextual record.
			const packageUser = await load("esm-package-user.ts");
			// Host code requires, then imports, the plain path again.
			const { result: host, added: byHost } = await hostReach();
			// A tagged reload of esm-package-user.ts, under a new ?mtime= tag: its walk tags shared.js, which its entry reaches by a package name.
			const reload = await load("esm-package-user.ts", loadRecord);
			const retained = await counting("I115", async () => ({
				commonJsImported: await callImport(commonJs.mod, "importShared"),
				commonJsRequired: callReach(commonJs.mod, "requireShared"),
				esmImported: await callImport(esm.mod, "importShared"),
				esmRequired: callReach(esm.mod, "requireShared"),
			}));

			const all = evaluations("I115").slice(start);
			// The version of shared.js that an evaluation logged: the edited version logs "v2" and its URL (editedSharedFileV2), the first one its context (splitKindFiles).
			const versionOf = (entry: string) => (entry.startsWith("v2 ") ? "v2" : "v1");
			// The object behind a module of shared.js that a reach got: the edited version's own obj export, else its record (sharedRecord).
			const objectOf = (got: unknown) => (isRecord(got) && got.version === "v2" ? got.obj : sharedRecord(got));
			// The kind of record behind a module that a reach got: an ES record's namespace has no default export; a CommonJS context's module.exports comes as it is from a require, and as the default of its object module's namespace from an import (sharedRecord).
			const recordKind = (got: unknown) =>
				Object.prototype.toString.call(got) === "[object Module]" && isRecord(got) && !("default" in got)
					? "an ES record"
					: "a CommonJS context's record";
			expect(retained.added, "Owned reaches of the two old contexts after the edit evaluate nothing").toEqual([]);
			for (const got of [retained.result.commonJsImported, retained.result.commonJsRequired]) {
				expect(objectOf(got), "The old CommonJS context keeps its original record after the edit").toBe(
					objectOf(commonJs.mod.imported),
				);
				expect(recordKind(got), "The old CommonJS context keeps its original kind").toBe(
					"a CommonJS context's record",
				);
			}
			for (const got of [retained.result.esmImported, retained.result.esmRequired]) {
				expect(objectOf(got), "The old ES context keeps its original record after the edit").toBe(
					objectOf(esm.mod.imported),
				);
				expect(recordKind(got), "The old ES context keeps its original kind").toBe("an ES record");
			}
			const hostRecord = objectOf(hostFirst.required);
			// The records that host code may hold: its first record, the untagged CommonJS one, and the untagged ES record, as the loads whose walks class shared.js as an ES module got it.
			const hostRecords = {
				"host code's first record, the untagged CommonJS one": hostRecord,
				"esm-own-user.ts's reload: false load's ES record": objectOf(esm.mod.imported),
				"esm-package-user.ts's reload: false load's ES record": objectOf(packageUser.mod.imported),
			};
			const named = { ...hostRecords, "the tagged reload's record": objectOf(reload.mod.imported) };
			// Which record a module that a reach got is, its kind, and the version that it exports.
			const described = (got: unknown) =>
				`${observedObject(objectOf(got), named)}, ${recordKind(got)}, version ${JSON.stringify(isRecord(got) ? got.version : undefined)}`;
			// Each load, its static reaches of shared.js besides its static import by the promise that each checks, and the kind of record that its walk gives the file.
			const loads = [
				[
					"cjs-reach-user.ts's reload: false load",
					commonJs,
					[[ownedRecord, "helper.cjs's require", commonJs.mod.required]],
					"a CommonJS context's record",
				],
				[
					"esm-own-user.ts's reload: false load",
					esm,
					[[oneRecord, "dual's esm.js's import", esm.mod.viaDual]],
					"an ES record",
				],
				["esm-package-user.ts's reload: false load", packageUser, [], "an ES record"],
				["esm-package-user.ts's tagged reload", reload, [], "an ES record"],
			] as const;
			const observed = `${loads.map(([name, loaded]) => `${name} got ${described(loaded.mod.imported)} by its static import, ${described(loaded.reached.imported)} by its import() and ${described(loaded.reached.required)} by its own require`).join("; ")}; host code's require got ${described(hostFirst.required)} after cjs-reach-user.ts's walk and ${described(hostSecond.required)} after esm-own-user.ts's walk, and after esm-package-user.ts's reload: false load its require got ${described(host.required)} and its import() ${described(host.imported)}; evaluations of shared.js: ${JSON.stringify(all)}`;
			for (const [name, loaded] of loads) {
				for (const version of ["v1", "v2"]) {
					expect(
						loaded.added.filter(added => versionOf(added) === version).length,
						`${oneRecord}: ${name} evaluated version ${version} of shared.js more than once; ${observed}`,
					).toBeLessThanOrEqual(1);
				}
			}
			for (const [name, loaded, otherStaticReaches] of loads) {
				for (const [promise, reach, got] of [
					...otherStaticReaches,
					[oneRecord, "its import()", loaded.reached.imported],
					[ownedRecord, "its own require", loaded.reached.required],
				] as const) {
					expect(
						objectOf(got),
						`${promise}: in ${name}, ${reach} got another shared.js record than its static import; ${observed}`,
					).toBe(objectOf(loaded.mod.imported));
				}
			}
			for (const [name, loaded, otherStaticReaches, kind] of loads) {
				for (const [promise, reach, got] of [
					[oneRecord, "its static import", loaded.mod.imported],
					...otherStaticReaches,
					[oneRecord, "its import()", loaded.reached.imported],
					[ownedRecord, "its own require", loaded.reached.required],
				] as const) {
					expect(
						recordKind(got),
						`${promise}: ${name}, whose walk classes shared.js ${kind === "an ES record" ? "as an ES module" : "as CommonJS"}, got another kind of record by ${reach}; ${observed}`,
					).toBe(kind);
				}
			}
			expect([...byHostFirst, ...byHostSecond], `${noThirdRecord}: earlier plain holders add no evaluation`).toEqual(
				[],
			);
			expect(byHost, "The edited owner-free plain record evaluates once").toHaveLength(1);
			expect(commonJs.added, "The initial CommonJS context evaluates once").toHaveLength(1);
			expect(esm.added, "The earlier ES-own context evaluates once").toHaveLength(1);
			expect(packageUser.added, "The new package context evaluates edited v2 once").toHaveLength(1);
			expect(
				packageUser.added.map(versionOf),
				"The new canonical entry reads v2 instead of adopting the earlier ES record",
			).toEqual(["v2"]);
			expect(
				objectOf(packageUser.mod.imported),
				"The new package context does not adopt the old ES record",
			).not.toBe(objectOf(esm.mod.imported));
			expect(
				objectOf(packageUser.mod.imported),
				"The new package context does not adopt the native/plain holder",
			).not.toBe(hostRecord);
			expect(objectOf(packageUser.mod.imported), "The default reload is another context").not.toBe(
				objectOf(reload.mod.imported),
			);
			for (const [reach, got] of [
				["its import() of the plain path after cjs-reach-user.ts's walk", hostFirst.imported],
				["its require of the plain path after esm-own-user.ts's walk", hostSecond.required],
				["its import() of the plain path after esm-own-user.ts's walk", hostSecond.imported],
			] as const) {
				expect(
					objectOf(got),
					`${noThirdRecord}: host code must get one record of the first version of shared.js across all its reaches before the edit, but ${reach} got ${described(got)}, not its first record; ${observed}`,
				).toBe(hostRecord);
			}
			for (const got of [host.required, host.imported] as const) {
				expect(
					[...Object.values(hostRecords), objectOf(reload.mod.imported)].includes(objectOf(got)),
					`The edited owner-free plain record adopts neither an old holder nor any context; ${observed}`,
				).toBe(false);
				expect(isRecord(got) ? got.version : undefined, "The first post-edit host reach reads edited v2").toBe(
					"v2",
				);
			}
			expect(objectOf(host.required), "Both post-edit host reaches keep the same owner-free plain record").toBe(
				objectOf(host.imported),
			);
			const reloadImported = reload.mod.imported;
			assert(isRecord(reloadImported), "esm-package-user.ts's tagged reload exports no module of shared.js");
			const reloadUrl = String(reloadImported.url);
			expect(
				reload.added,
				`R1, a reload in the same process evaluates an edited file again: the tagged reload of esm-package-user.ts must evaluate shared.js once, the edited version, for the record that its static import got; ${observed}`,
			).toEqual([`v2 ${reloadUrl}`]);
			expect(
				codeKey(reloadUrl).rank,
				`The edited reload's record carries its load rank: ${reloadUrl}; ${observed}`,
			).toMatch(/^\d+$/);
			expect(codeKey(reloadUrl).family, "The edited target remains tagged").toBe("mtime");
			for (const [reach, got] of [
				["its static import", reloadImported],
				["its import()", reload.reached.imported],
				["its own require", reload.reached.required],
			] as const) {
				expect(
					got.version,
					`R1, a reload in the same process evaluates an edited file again: in the tagged reload of esm-package-user.ts, ${reach} got another version of shared.js than the edited one; ${observed}`,
				).toBe("v2");
			}
			expect(
				all.filter(item => versionOf(item) === "v1"),
				"Only the two old contexts evaluate v1; retained host holders add no evaluation",
			).toEqual([...commonJs.added, ...esm.added]);
			expect(
				all.filter(item => versionOf(item) === "v2"),
				"The new package context, owner-free plain record and tagged reload each evaluate their own v2",
			).toEqual([...packageUser.added, ...byHost, ...reload.added]);
		});
	});

	describe("an own ES module whose untagged record a reload: false load holds, which an edit gives or takes away a default export before host code first imports its plain path", () => {
		// "A `reload: false` load is evaluated once per process and shared, so it
		// does not re-read an edited file whose key already holds a record."
		// "Only a call through an excluded, unowned function uses the record of
		// the one load that tags its target, or of the load that started first.
		// It makes no third record."
		// In each fixture (ownEsmTargetFiles), index.ts's reload: false load
		// evaluates lib/e.ts once, under the untagged marker, as its walk counts
		// the file as the extension's own. An edit then gives lib/e.ts a default
		// export, in I116, or takes away the one it had, in I116-removed, and
		// host code imports the file's plain path, of which no reach has made a
		// record, while no load that tags the file is in flight. The hook serves
		// that path as a re-export of the record under the untagged marker
		// (serveOwnModulePlainPath), which must write its `export { default }`
		// line from that record's own exports, not from the file as it is on
		// disk now. Both fixtures run before the one check, which compares what
		// host code's import() got in each with that record.
		// Predicted at the member head: passes: the re-export reads the record that the untagged marker's key holds, of version 1, in require.cache (serveReexport), and writes its `export { default }` line only where that record has a default export, so host code's import() links, evaluates nothing and gets that record's own exports in both fixtures.
		// Predicted at 2d2c3e339550: passes; index.ts's load made the v1 record under the plain path, and host code's import() gets that record as it is.
		// Predicted at d23523483a7a: passes; index.ts's load made the v1 record under the plain path, and host code's import() gets that record as it is.
		it("gives host code's import() of the plain path the reload: false load's record of the file, with that record's own default export or none, and evaluates nothing, after an edit adds or removes the file's default export", async () => {
			// A version of lib/e.ts (esmFileUnderTest) that ends with this line also exports its obj as its default export.
			const defaultExport = "export default obj;";
			const recordObject = "index.ts's load's lib/e.ts object";
			/** What host code's import() of lib/e.ts's plain path got after the edit, and what it must get, by fixture. */
			const got: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [fixtureId, firstHasDefault] of [
				["I116", false],
				["I116-removed", true],
			] as const) {
				const v1 = esmFileUnderTest(fixtureId);
				const v2 = esmFileUnderTest(fixtureId, "v2");
				const dir = await fs.realpath(
					await writePackage({
						...ownEsmTargetFiles(fixtureId),
						"lib/e.ts": firstHasDefault ? `${v1}\n${defaultExport}` : v1,
					}),
				);
				const target = path.join(dir, "lib/e.ts");
				// index.ts's reload: false load evaluates lib/e.ts under the untagged marker, as the extension's own.
				const { result: first, added: byLoad } = await counting(fixtureId, () =>
					loadUntaggedRecord(path.join(dir, "index.ts")),
				);
				// The edit gives lib/e.ts the default export that it had not, or takes away the one it had.
				await editFile(target, firstHasDefault ? v2 : `${v2}\n${defaultExport}`);
				// Host code imports the plain path, of which no reach has made a record.
				const { result: reach, added: byHost } = await counting(fixtureId, () =>
					hostImport(target).then(
						mod => ({ mod, error: undefined }),
						(error: unknown) => ({ mod: undefined, error }),
					),
				);
				const { mod, error } = reach;
				const named = { [recordObject]: first.direct };
				got[fixtureId] = {
					import: error === undefined ? "linked" : `threw ${String(error)}`,
					evaluations: { load: byLoad.length, hostImport: byHost.length },
					obj: mod ? observedObject(mod.obj, named) : "none",
					version: mod?.version,
					default: mod && "default" in mod ? observedObject(mod.default, named) : "no default export",
				};
				expected[fixtureId] = {
					import: "linked",
					evaluations: { load: 1, hostImport: 0 },
					obj: recordObject,
					version: "v1",
					default: firstHasDefault ? recordObject : "no default export",
				};
			}
			expect(
				got,
				"R1, a reload: false load's record is shared and does not re-read an edited file: host code's import() of lib/e.ts's plain path after the edit must link, evaluate nothing, and get that record's own exports, its default export included where it has one",
			).toEqual(expected);
		});
	});

	describe("a file of a package with no type whose CommonJS module.exports another CommonJS file also exports, which host code requires by its plain path and then the other file before a reload: false load's walk first counts it as the extension's own as an ES module", () => {
		// "It keeps a CommonJS record of that plain path only when the file's own
		// facts do not make it an ES module and the loader's hook served the
		// record or a walk holds the file as CommonJS." "Only a call through an
		// excluded, unowned function uses the record of the one load that tags
		// its target, or of the load that started first. It makes no third
		// record."
		// The row runs the steps of I108's fixture (splitKindOwnFiles) in which
		// a reload: false walk that classes shared.js as CommonJS runs first, as
		// I112 does, with alias-user.ts as that walk's entry: it imports
		// alias.cjs, whose module.exports is shared.js's, as alias.cjs's own
		// require gets it. After that load, host code requires shared.js's plain
		// path, and then alias.cjs's, and the hook serves each as a CommonJS
		// module over the one module.exports of the untagged CommonJS context;
		// then esm-own-user.ts's reload: false walk, which classes shared.js as
		// an ES module, is the first to count it as the extension's own, and
		// host code requires and imports shared.js's plain path again. The loader
		// records every file whose module.exports its hook served by that object
		// (servedCommonJsExports), shared.js and alias.cjs for this one, so that
		// walk takes host code's record of shared.js for a CommonJS one
		// (isCommonJsPlainPathRecord) and keeps it.
		// Predicted at the member head: passes: esm-own-user.ts's walk keeps host code's CommonJS record of shared.js's plain path (keptCommonJsPlainPaths), as the object that the record holds is one that the hook served for shared.js too, so host code's later require and import() get that record and evaluate nothing.
		// Predicted at 2d2c3e339550: fails at the check that host code's reaches evaluate nothing: its first require evaluates shared.js again, as alias-user.ts's load dropped its CommonJS evaluations when it ended.
		// Predicted at d23523483a7a: passes; no loader code changes the plain path's require.cache entry, so each of host code's reaches gets its first record.
		it("keeps host code's CommonJS record of the file's plain path, and evaluates nothing for host code, after host code required another CommonJS file whose module.exports is the file's, when a later reload: false load's walk first counts the file as the extension's own", async () => {
			const { noThirdRecord } = OVERLAP_PROMISES;
			const dir = await fs.realpath(
				await writePackage({
					...splitKindOwnFiles("I117"),
					"alias.cjs": 'module.exports = require("dual/shared.js");',
					"alias-user.ts": [
						'import alias from "./alias.cjs";',
						"export const aliased = alias;",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);
			const shared = path.join(dir, "node_modules/dual/shared.js");
			const start = evaluations("I117").length;
			// alias-user.ts's reload: false walk classes shared.js as CommonJS and counts it as a package dependency; alias.cjs's require evaluates it in the untagged CommonJS context.
			const aliasUser = await loadUntaggedRecord(path.join(dir, "alias-user.ts"));
			// Host code requires shared.js's plain path, then alias.cjs's: the hook serves both over one module.exports.
			const { result: hostFirst, added: byHostFirst } = await counting("I117", async () => ({
				shared: hostRequire(shared),
				alias: hostRequire(path.join(dir, "alias.cjs")),
			}));
			// esm-own-user.ts's reload: false walk classes shared.js as an ES module and is the first to count it as the extension's own.
			const esmOwnUser = await loadUntaggedRecord(path.join(dir, "esm-own-user.ts"));
			const { result: hostAfter, added: byHostAfter } = await counting("I117", async () => ({
				required: hostRequire(shared),
				imported: await hostImport(shared),
			}));

			const hostRecord = sharedRecord(hostFirst.shared);
			const named = {
				"host code's first record": hostRecord,
				"esm-own-user.ts's record": sharedRecord(esmOwnUser.imported),
			};
			const observed = `alias-user.ts's import of alias.cjs got ${observedObject(aliasUser.aliased, named)} and host code's require of alias.cjs ${observedObject(sharedRecord(hostFirst.alias), named)}; after esm-own-user.ts's walk, host code's require of shared.js got ${observedObject(sharedRecord(hostAfter.required), named)} and its import() ${observedObject(sharedRecord(hostAfter.imported), named)}; evaluations of shared.js: ${JSON.stringify(evaluations("I117").slice(start))}`;
			for (const [reach, got] of [
				["its require of the plain path after esm-own-user.ts's walk", hostAfter.required],
				["its import() of the plain path after esm-own-user.ts's walk", hostAfter.imported],
			] as const) {
				expect(
					sharedRecord(got),
					`${noThirdRecord}: host code must get one record of shared.js across all its reaches, the CommonJS record that the loader's hook served it, but ${reach} got another object than its first require; ${observed}`,
				).toBe(hostRecord);
			}
			expect(
				[...byHostFirst, ...byHostAfter],
				`${noThirdRecord}: host code's require or import() of a plain path evaluated shared.js; ${observed}`,
			).toEqual([]);
		});
	});

	describe("a tagged load whose graph holds a barrel that re-exports a name require from another graph file, where it names no require function, and a package-dependency file that no tag rule reaches", () => {
		// A default load tags only the files that its tag rules reach. Every
		// other code file still has that load's own contextual key and record.
		// Only an escaping graph-owned require makes it tag the whole graph.
		// The fixture is that of I81 (untaggedEsmRequirerFiles), in which
		// index.ts reaches pkg-e only through pkg-p's package-name import of
		// pkg-q, with an entry that also imports lib/index.ts, a barrel that
		// re-exports the name require from lib/helper.ts, where it is a local
		// function. No file lets a require function leave the analysis, so each
		// default load leaves pkg-e untagged but uses its own context key.
		// The analysis reads the local name of an export specifier only where the
		// specifier exports a binding of the module itself, not in an
		// `export … from`, so the barrel's re-export names no require function.
		// A non-require re-export must not tag E; separate loads still evaluate E in separate contexts.
		it("gives each default load its own context-keyed package record without inventing an escaping require edge (I118)", async () => {
			const dir = await writePackage({
				...untaggedEsmRequirerFiles("I118"),
				"lib/helper.ts": "export const require = (name: string) => name;",
				"lib/index.ts": 'export { require } from "./helper.ts";',
				"index.ts": [
					'import { objFromE } from "pkg-p";',
					'import "./lib/index.ts";',
					"export const direct = objFromE;",
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			});
			const entry = path.join(dir, "index.ts");

			const { result: first, added: byFirst } = await counting("I118", () => loadRecord(entry));
			const { result: second, added: bySecond } = await counting("I118", () => loadRecord(entry));

			const log = JSON.stringify([...byFirst, ...bySecond]);
			expect(byFirst, `The first context evaluates E once; ${log}`).toHaveLength(1);
			expect(bySecond, `The second context evaluates its own E once; ${log}`).toHaveLength(1);
			const firstKey = codeKey(String(byFirst[0]));
			const secondKey = codeKey(String(bySecond[0]));
			expect(firstKey.family, "The non-require barrel creates no tag edge").toBe("omp-context");
			expect(secondKey.family, "The second load also leaves E untagged").toBe("omp-context");
			expect(firstKey.rank, "The first context has a numeric rank").toMatch(/^\d+$/);
			expect(secondKey.rank, "The second context has a numeric rank").toMatch(/^\d+$/);
			expect(secondKey.rank, "Different default loads have distinct ranks").not.toBe(firstKey.rank);
			expect(second.direct, "Different default loads have distinct E objects").not.toBe(first.direct);
		});
	});

	describe("an own ES module whose record a tagged load holds at the file's own top-level await, which an edit gives or takes away a default export before host code requires and then imports its plain path", () => {
		// "Only a call through an excluded, unowned function uses the record of
		// the one load that tags its target, or of the load that started first.
		// It makes no third record." "Each evaluation count in R1 is for one
		// version of a file."
		// In each fixture (heldOwnTargetFiles), index.ts's load tags lib/e.ts,
		// the extension's own, and evaluates it, version 1, which holds at its
		// own top-level await (heldTargetFile). An edit then gives lib/e.ts a
		// default export, in I119, or takes away the one it had, in
		// I119-removed, and host code requires the file's plain path while the
		// load's record of the file waits. The hook serves that path as a
		// re-export of the key of the load in flight that tags the file
		// (serveOwnModulePlainPath), whose record waits, so the require must
		// end as a native require of a module that waits does: the control
		// requires the same file after the same edit while host code's native
		// import of it waits, in a directory that no load includes
		// (nativePendingRequireOutcome). Once the load settled, host code
		// imports the plain path, which must link, evaluate nothing, and get
		// the load's record of version 1 with that record's own default export
		// or none. Both fixtures run before the one check.
		// Predicted at the member head: passes. The hook recorded whether
		// version 1 has a default export when it served the load's key
		// (servedDefaultExports). require.cache lists no record of that key
		// while it waits, so serveReexport writes the plain path's re-export
		// from version 1. The re-export links, and host code's require gets the
		// refusal of a module that waits, as the control does, and evaluates
		// nothing. Bun 1.4.4 keeps the plain path's re-export after that
		// refusal and does not call the hook for the path again. So host code's
		// import() once the load settled gets that re-export of the load's
		// record of version 1, with its own default export or none, and
		// evaluates nothing.
		// Predicted at 2d2c3e339550: fails at its one check: host code's
		// import() once the load settled evaluates the edited file again by
		// its plain path, a record of its own, as no loader code there
		// re-exports a load's record.
		// Predicted at d23523483a7a: fails at its one check: host code's
		// require while the load holds evaluates the edited file by its plain
		// path, a record of its own, and returns it, where the control gets
		// the refusal.
		it("gives host code's require of the plain path the outcome that native require gives a module that waits, and its import() once the load settled the load's record with that record's own default export or none, evaluating nothing, after an edit adds or removes the file's default export", async () => {
			const recordObject = "the load's lib/e.ts object";
			/** What host code's reaches of lib/e.ts's plain path got, and what they must get, by fixture. */
			const got: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [fixtureId, firstHasDefault] of [
				["I119", false],
				["I119-removed", true],
			] as const) {
				// The control: host code's require of the same file after the same edit, while its native import of it waits.
				const nativePending = await nativePendingRequireOutcome(`${fixtureId}-control`, firstHasDefault);
				const dir = await fs.realpath(await writePackage(heldOwnTargetFiles(fixtureId, firstHasDefault)));
				const target = path.join(dir, "lib/e.ts");
				// index.ts's load tags lib/e.ts and evaluates it, version 1, which holds at its top-level await.
				const { result: held, added: byLoad } = await counting(fixtureId, () =>
					holdLoad(fixtureId, path.join(dir, "index.ts")),
				);
				let pending: string;
				let byPending: string[];
				try {
					// The edit gives lib/e.ts the default export that it had not, or takes away the one it had.
					await editFile(target, esmFileWithDefault(fixtureId, "v2", !firstHasDefault));
					// Host code requires the plain path while the load's record of the file waits.
					({ result: pending, added: byPending } = await counting(fixtureId, async () =>
						callOutcome(() => hostRequire(target)),
					));
				} finally {
					held.release();
					await held.settled;
				}
				// Host code imports the plain path once the load settled.
				const { result: imported, added: byImport } = await counting(fixtureId, () =>
					reachOutcome(() => hostImport(target)),
				);
				got[fixtureId] = {
					pendingRequire: pending,
					evaluations: {
						load: byLoad.length,
						pendingRequire: byPending.length,
						importAfterSettled: byImport.length,
					},
					importAfterSettled: reachedExports(imported, { [recordObject]: held.pending.obj }),
				};
				expected[fixtureId] = {
					pendingRequire: nativePending,
					evaluations: { load: 1, pendingRequire: 0, importAfterSettled: 0 },
					importAfterSettled: recordExports(recordObject, firstHasDefault),
				};
			}
			expect(
				got,
				"R1, an unowned require uses the record of the one in-flight load that tags its target: host code's require of lib/e.ts's plain path while that record waits at its top-level await must end as native require ends for a module that waits, and its import() once the load settled must link, evaluate nothing, and get that record's own exports, its default export included where it has one",
			).toEqual(expected);
		});
	});

	describe("an own ES module that a held entry reaches only by a literal import() not yet called, which an edit gives or takes away a default export before host code requires its plain path while the entry holds", () => {
		// "Only a call through an excluded, unowned function uses the record of
		// the one load that tags its target, or of the load that started first.
		// It makes no third record."
		// In each fixture (heldLazyOwnTargetFiles), index.ts's load holds at
		// index.ts's top-level await, and its graph reaches lib/e.ts, the
		// extension's own, only by a literal import() that the test calls once
		// the load settled. The load's walk has queued its copy of lib/e.ts,
		// version 1, for the load's key of the file: lib/e.ts?mtime=<tag> in
		// the tagged fixtures, lib/e.ts?omp-context=<rank> in the reload: false
		// ones. An edit then gives lib/e.ts a default export or takes away the
		// one it had, and host code requires the file's plain path while
		// index.ts holds. No reach has served the load's key, and the file has
		// no top-level await, so the require makes the load's record of the
		// walk's copy at once: it must link to that record, with that copy's
		// own default export or none, and the load's import() once it settled
		// must get the same record and evaluate nothing. All four fixtures run
		// before the one check.
		// Predicted at the member head: passes, in both forms and both
		// directions: serveOwnModulePlainPath re-exports the load's key, of
		// which require.cache lists no record and the hook has served none, so
		// serveReexport writes the re-export from the walk's copy of version 1
		// queued for that key (pendingGraphSources), the copy that the hook
		// then serves for that key. The require links, evaluates version 1
		// once, under the load's key, and gets that copy's own default export
		// or none; the load's import() once it settled gets the same record
		// and evaluates nothing.
		// Predicted at 2d2c3e339550: fails at its one check: the hook that
		// serves the plain path is asynchronous there, and Bun refuses a
		// require of what such a hook serves.
		// Predicted at d23523483a7a: fails at its one check, in the tagged
		// fixtures: host code's require evaluates the edited file by its plain
		// path, a record apart from the load's, and the load's import() once it
		// settled evaluates the edited file again under its tag. The
		// reload: false fixtures pass: the load's key is the plain path there,
		// and the hook serves it from the walk's copy.
		it("gives host code's require of the plain path, the first reach of the file, the load's record of the walk's copy with that copy's own default export or none, in a tagged and a reload: false load, after an edit adds or removes the file's default export", async () => {
			const recordObject = "the load's lib/e.ts object";
			/** What host code's require of lib/e.ts's plain path and the load's later import() of the file got, and what they must get, by fixture. */
			const got: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [fixtureId, firstHasDefault, load] of [
				["I120", false, loadRecord],
				["I120-removed", true, loadRecord],
				["I120-reload-false", false, loadUntaggedRecord],
				["I120-reload-false-removed", true, loadUntaggedRecord],
			] as const) {
				const dir = await fs.realpath(await writePackage(heldLazyOwnTargetFiles(fixtureId, firstHasDefault)));
				const target = path.join(dir, "lib/e.ts");
				// index.ts's load holds at its top-level await, with its walk's copy of lib/e.ts queued for the load's key.
				const { result: held, added: byHold } = await counting(fixtureId, () =>
					holdLoad(fixtureId, path.join(dir, "index.ts"), load),
				);
				let required: ReachOutcome;
				let byRequire: string[];
				let settled: Record<string, unknown>;
				try {
					// The edit gives lib/e.ts the default export that it had not, or takes away the one it had.
					await editFile(target, esmFileWithDefault(fixtureId, "v2", !firstHasDefault));
					// Host code requires the plain path while index.ts holds: the first reach of the file.
					({ result: required, added: byRequire } = await counting(fixtureId, () =>
						reachOutcome(() => hostRequire(target)),
					));
				} finally {
					held.release();
					settled = await held.settled;
				}
				// The load's own import() of the file, once the load settled.
				const { result: imported, added: byImport } = await counting(fixtureId, () =>
					reachOutcome(() => callImport(settled, "importTarget")),
				);
				const named = { [recordObject]: imported.mod?.obj };
				got[fixtureId] = {
					evaluations: {
						hold: byHold.length,
						require: byRequire.length,
						importAfterSettled: byImport.length,
					},
					require: reachedExports(required, named),
					importAfterSettled: reachedExports(imported, named),
				};
				expected[fixtureId] = {
					evaluations: { hold: 0, require: 1, importAfterSettled: 0 },
					require: recordExports(recordObject, firstHasDefault),
					importAfterSettled: recordExports(recordObject, firstHasDefault),
				};
			}
			expect(
				got,
				"R1, an unowned require uses the record of the one in-flight load that tags its target, or of the load that started first, and makes no third record: host code's require of lib/e.ts's plain path while index.ts holds must link to the load's record of the walk's copy, evaluated once for that require, with that copy's own default export or none, and the load's import() once it settled must get the same record",
			).toEqual(expected);
		});
	});

	describe("a pending package ES record and a later context that discovers the edited file", () => {
		// A pending target refuses only its own context's require. The second
		// context first materializes edited v2 while the first context still holds v1.
		it("keeps the first context's native pending refusal and v1 identity while the second context requires its own edited v2/default shape once (I121)", async () => {
			const recordObject = "second.ts's load's pkg-f/index.ts object";
			/** Compare each owned reach with the record and pending state of its own context. */
			const got: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [fixtureId, firstHasDefault] of [
				["I121", false],
				["I121-removed", true],
			] as const) {
				// The control: host code's require of a file after the same edit, while its native import of the file waits.
				const nativePending = await nativePendingRequireOutcome(`${fixtureId}-control`, firstHasDefault);
				const dir = await fs.realpath(await writePackage(heldPackageTargetFiles(fixtureId, firstHasDefault)));
				const target = path.join(dir, "node_modules/pkg-f/index.ts");
				// The first context evaluates v1 and waits at that target's top-level await.
				const { result: first, added: byFirst } = await counting(fixtureId, () =>
					holdLoad(fixtureId, path.join(dir, "index.ts"), loadUntaggedRecord),
				);
				let bySecond: string[];
				let pending: string;
				let byPending: string[];
				let secondRequired: ReachOutcome;
				let bySecondRequire: string[];
				let second: Record<string, unknown>;
				try {
					// The edit gives the file the default export that it had not, or takes away the one it had.
					await editFile(target, esmFileWithDefault(fixtureId, "v2", !firstHasDefault));
					// second.ts's reload: false walk is the first to count the file as the extension's own; its load holds at second.ts's own await.
					const { result: held, added } = await counting(fixtureId, () =>
						holdLoad(`${fixtureId}-second`, path.join(dir, "second.ts"), loadUntaggedRecord),
					);
					bySecond = added;
					try {
						// Only the first context owns a pending target, so its require matches the native control.
						({ result: pending, added: byPending } = await counting(fixtureId, async () =>
							callOutcome(() => requireTargetAfterLoad(first.pending)),
						));
						({ result: secondRequired, added: bySecondRequire } = await counting(fixtureId, () =>
							reachOutcome(() => requireTargetAfterLoad(held.pending)),
						));
						const repeat = await counting(fixtureId, () =>
							reachOutcome(() => requireTargetAfterLoad(held.pending)),
						);
						expect(
							repeat.result.mod?.obj,
							"A repeated owned require keeps the second context's v2 while v1 is pending",
						).toBe(secondRequired.mod?.obj);
						expect(repeat.added, "Repeating v2's require evaluates nothing").toEqual([]);
					} finally {
						held.release();
						second = await held.settled;
					}
				} finally {
					first.release();
					await first.settled;
				}
				// second.ts's owned require of the file once both loads settled.
				const { result: required, added: byRequire } = await counting(fixtureId, () =>
					reachOutcome(() => requireTargetAfterLoad(second)),
				);
				const firstRequired = await counting(fixtureId, async () => requireTargetAfterLoad(first.pending));
				expect(firstRequired.added, "The first context's settled require evaluates nothing").toEqual([]);
				expect(
					reachedExports(
						{ mod: firstRequired.result, error: undefined },
						{ "first context's object": first.pending.obj },
					),
					"The first context keeps its own v1 and default shape",
				).toEqual(recordExports("first context's object", firstHasDefault));
				got[fixtureId] = {
					pendingRequire: pending,
					evaluations: {
						firstLoad: byFirst.length,
						secondLoad: bySecond.length,
						pendingRequire: byPending.length,
						secondRequire: bySecondRequire.length,
						requireAfterSettled: byRequire.length,
					},
					secondRequire: reachedExports(secondRequired, { [recordObject]: required.mod?.obj }),
					requireAfterSettled: reachedExports(required, { [recordObject]: secondRequired.mod?.obj }),
				};
				expected[fixtureId] = {
					pendingRequire: nativePending,
					evaluations: {
						firstLoad: 1,
						secondLoad: 0,
						pendingRequire: 0,
						secondRequire: 1,
						requireAfterSettled: 0,
					},
					secondRequire: { ...recordExports(recordObject, !firstHasDefault), version: "v2" },
					requireAfterSettled: { ...recordExports(recordObject, !firstHasDefault), version: "v2" },
				};
			}
			expect(
				got,
				"Each context owns its pending state and default shape: the first refuses until v1 settles, while the second evaluates v2 once and keeps that separate record",
			).toEqual(expected);
		});
	});

	describe("an untagged load whose factory first requires its own target while a tagged load waits", () => {
		const rows: {
			id: string;
			label: string;
			acquisition: string[];
			files: Record<string, string>;
		}[] = [
			{
				id: "I122",
				label: 'a stored import("node:module") promise',
				// A static import cannot test a factory obtained from a stored import() promise.
				acquisition: ['const pending = import("node:module");', "const { createRequire } = await pending;"],
				files: {},
			},
			{
				id: "I123",
				label: "a re-exported createRequire factory",
				acquisition: ['import { createRequire } from "pkg-r";'],
				files: {
					"node_modules/pkg-r/package.json": packageJson("pkg-r", { ".": "./index.ts" }),
					"node_modules/pkg-r/index.ts": 'export { createRequire } from "node:module";',
				},
			},
			{
				id: "I124",
				label: "node:module obtained through an ES module's owned require",
				acquisition: [
					'const moduleName = ["node:", "module"].join("");',
					"const { createRequire } = require(moduleName);",
				],
				files: {},
			},
			{
				id: "I125",
				label: "node:module obtained through a CommonJS file's owned require",
				acquisition: ['import factory from "./factory.cjs";', "const { createRequire } = factory;"],
				files: {
					"factory.cjs": [
						'const moduleName = ["node:", "module"].join("");',
						"module.exports = { createRequire: require(moduleName).createRequire };",
					].join("\n"),
				},
			},
		];

		// Predicted at a corrected candidate: all four rows pass.
		// Predicted at 4ac0c7342291: A's first factory-created require gets B's object.
		// Predicted at 2d2c3e339550: Bun refuses A's require of the asynchronously served target.
		// Predicted at d23523483a7a: all four rows pass through A's retained plain-path record.
		for (const row of rows) {
			it(`keeps the untagged load's object through ${row.label} while a tagged load waits and after it settles (${row.id})`, async () => {
				const outsideId = `${row.id}.outside`;
				const dir = await fs.realpath(
					await writePackage({
						"package.json": rootPackageJson(`untagged-factory-${row.id}`),
						"b.ts": esmFileUnderTest(row.id),
						"node_modules/outside-pkg/package.json": commonJsPackageJson("outside-pkg"),
						"node_modules/outside-pkg/index.cjs": outsidePackage(outsideId),
						...row.files,
						"index.ts": [
							'import { obj, version } from "./b.ts";',
							...row.acquisition,
							'const name = ["./b", "ts"].join(".");',
							'const outside = ["outside", "pkg"].join("-");',
							"export const direct = obj;",
							"export const directVersion = version;",
							"export function requireTarget() { return createRequire(import.meta.url)(name); }",
							"export function requireOutside() { return createRequire(import.meta.url)(outside); }",
							ENTRY_DEFAULT_EXPORT,
						].join("\n"),
						"second.ts": heldEntry(
							row.id,
							[
								'import { obj, version } from "./b.ts";',
								"export const direct = obj;",
								"export const directVersion = version;",
								'const name = ["./b", "ts"].join(".");',
								"export function requireTarget() { return require(name); }",
							],
							"direct, directVersion, requireTarget",
						),
					}),
				);
				const entry = path.join(dir, "index.ts");
				const { result: first, added: byFirst } = await counting(row.id, () => loadUntaggedRecord(entry));
				const { result: held, added: bySecond } = await counting(row.id, () =>
					holdLoad(row.id, path.join(dir, "second.ts")),
				);
				let firstDuring: Record<string, unknown>;
				let secondDuring: Record<string, unknown>;
				let outsideDuring: Record<string, unknown>;
				let byDuring: string[];
				let second: Record<string, unknown>;
				try {
					const before = evaluations(row.id).length;
					// A first creates and calls its require only after B publishes its barrier.
					firstDuring = callReach(first, "requireTarget");
					secondDuring = callReach(held.pending, "requireTarget");
					outsideDuring = callReach(first, "requireOutside");
					byDuring = evaluations(row.id).slice(before);
				} finally {
					held.release();
					second = await held.settled;
				}
				const { result: after, added: byAfter } = await counting(row.id, async () => ({
					first: callReach(first, "requireTarget"),
					second: callReach(second, "requireTarget"),
					outside: callReach(first, "requireOutside"),
				}));
				const native = createRequire(entry);
				const nativeOutside: unknown = native("outside-pkg");

				expect(byFirst, "A evaluates its known own target once").toHaveLength(1);
				expect(bySecond, "B evaluates its own tagged target once").toHaveLength(1);
				expect(held.pending.direct, "B must not reuse A's object").not.toBe(first.direct);
				expect(firstDuring.obj, "A's first factory-created require must keep A's object while B waits").toBe(
					first.direct,
				);
				expect(after.first.obj, "A's factory must keep A's object after B settles").toBe(first.direct);
				expect(secondDuring.obj, "B's owned require must keep B's object while B waits").toBe(held.pending.direct);
				expect(second.direct, "B's import must keep its object when its barrier settles").toBe(held.pending.direct);
				expect(after.second.obj, "B's owned require must keep B's object after B settles").toBe(second.direct);
				for (const mod of [first, held.pending, second]) expect(mod.directVersion).toBe("v1");
				for (const mod of [firstDuring, secondDuring, after.first, after.second]) expect(mod.version).toBe("v1");
				expect(byDuring, "Neither load's owned reaches may evaluate b.ts again while B waits").toEqual([]);
				expect(byAfter, "Neither load's owned reaches may evaluate b.ts again after B settles").toEqual([]);
				expect(evaluations(row.id), "The two loads must make only their two evaluations of b.ts").toHaveLength(2);
				expect<unknown>(outsideDuring, "A's factory must use native require outside A's graph while B waits").toBe(
					nativeOutside,
				);
				expect<unknown>(
					after.outside,
					"A's factory must keep native behavior outside A's graph after B settles",
				).toBe(nativeOutside);
				expect(outsideDuring.filename, "A's factory must resolve the outside package from its base").toBe(
					native.resolve("outside-pkg"),
				);
				expect(evaluations(outsideId), "The outside package must have one native evaluation").toEqual([
					native.resolve("outside-pkg"),
				]);
			});
		}
	});

	describe("a known own target reached by relative, literal absolute and file URL imports", () => {
		const reaches: ReachDescriptions = {
			absoluteStatic: "the literal absolute static import",
			fileUrlStatic: "the literal file URL static import",
			relativeDynamic: "the relative import()",
			absoluteDynamic: "the literal absolute import()",
			fileUrlDynamic: "the literal file URL import()",
		};

		async function writeEntry(fixtureId: string): Promise<string> {
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson(`known-target-imports-${fixtureId}`),
					"b.ts": esmFileUnderTest(fixtureId),
				}),
			);
			const target = path.join(dir, "b.ts");
			const absolute = JSON.stringify(target);
			const fileUrl = JSON.stringify(url.pathToFileURL(target).href);
			// Static imports cannot test the later import() reaches below.
			const source = [
				'import { obj, version } from "./b.ts";',
				`import * as absoluteStatic from ${absolute};`,
				`import * as fileUrlStatic from ${fileUrl};`,
				"export const direct = obj;",
				"export const directVersion = version;",
				"export async function allReaches() {",
				"\treturn {",
				"\t\tabsoluteStatic, fileUrlStatic,",
				'\t\trelativeDynamic: await import("./b.ts"),',
				`\t\tabsoluteDynamic: await import(${absolute}),`,
				`\t\tfileUrlDynamic: await import(${fileUrl}),`,
				"\t};",
				"}",
				ENTRY_DEFAULT_EXPORT,
			].join("\n");
			const entry = path.join(dir, "index.ts");
			await Bun.write(entry, source);
			return entry;
		}

		async function loadAndReach(entry: string): Promise<Record<string, unknown>> {
			const mod = await loadRecord(entry);
			return { ...mod, reached: await callImport(mod, "allReaches") };
		}

		// Predicted at a corrected candidate: I126 and L27 pass for every spelling.
		// Predicted at 4ac0c7342291: the second load's absolute and file URL reaches keep the first load's object.
		// Predicted at 2d2c3e339550 and d23523483a7a: the first load evaluates plain and tagged records.
		it("gives two successive loads separate objects with one evaluation per load through every import spelling (I126)", async () => {
			const entry = await writeEntry("I126");
			const first = await counting("I126", () => loadAndReach(entry));
			const second = await counting("I126", () => loadAndReach(entry));

			for (const { result: mod, added } of [first, second]) {
				expectReachesOneModule(added, mod, "b.ts", reaches);
				expect(mod.directVersion).toBe("v1");
				for (const key of Object.keys(reaches)) expect(reachedThrough(mod, key).version).toBe("v1");
			}
			expect(second.result.direct, "The second load must allocate its own b.ts object").not.toBe(
				first.result.direct,
			);
		});

		it("gives every import spelling the edited target's object and version with one evaluation on reload (L27)", async () => {
			const entry = await writeEntry("L27");
			const first = await counting("L27", () => loadAndReach(entry));
			await editFile(path.join(path.dirname(entry), "b.ts"), esmFileUnderTest("L27", "v2"));
			const second = await counting("L27", () => loadAndReach(entry));

			expectReachesOneModule(first.added, first.result, "b.ts", reaches);
			expect(first.result.directVersion).toBe("v1");
			for (const key of Object.keys(reaches)) expect(reachedThrough(first.result, key).version).toBe("v1");
			expectReachesEdited(second.added, second.result, "b.ts", reaches);
			expect(second.result.direct, "The edited target must allocate a new object on reload").not.toBe(
				first.result.direct,
			);
		});
	});

	describe("a package dependency whose plain path no earlier reach has loaded", () => {
		// Predicted at a corrected candidate: I127 passes with one independent plain-path evaluation.
		// Predicted at 4ac0c7342291: the first host require borrows T's tagged record and evaluates nothing.
		// Predicted at 2d2c3e339550: Bun refuses the first host require of the asynchronously served target.
		// Predicted at d23523483a7a: I127 passes with a separate plain-path record.
		it("keeps the first unowned plain-path record separate from a waiting tagged package load and from an own-file load (I127)", async () => {
			const fixtureId = "I127";
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("package-dependency-first-plain-reach"),
					"node_modules/pkg-e/package.json": packageJson("pkg-e", { ".": "./index.ts" }),
					"node_modules/pkg-e/index.ts": esmFileUnderTest(fixtureId),
					"own.ts": [
						'import { obj, version } from "./node_modules/pkg-e/index.ts";',
						'const name = ["./node_modules/pkg-e/index", "ts"].join(".");',
						"export const direct = obj;",
						"export const directVersion = version;",
						"export function requireTarget() { return require(name); }",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
					"tagged.ts": heldEntry(
						fixtureId,
						[
							'import { obj, version } from "pkg-e";',
							'const name = ["pkg", "e"].join("-");',
							"export const direct = obj;",
							"export const directVersion = version;",
							"export function requireTarget() { return require(name); }",
						],
						"direct, directVersion, requireTarget",
					),
				}),
			);
			const target = path.join(dir, "node_modules/pkg-e/index.ts");
			const { result: own, added: byOwn } = await counting(fixtureId, () => loadRecord(path.join(dir, "own.ts")));
			const { result: held, added: byTagged } = await counting(fixtureId, () =>
				holdLoad(fixtureId, path.join(dir, "tagged.ts")),
			);
			let host: Record<string, unknown>;
			let hostAgain: Record<string, unknown>;
			let ownDuring: Record<string, unknown>;
			let taggedDuring: Record<string, unknown>;
			let byHost: string[];
			let byRepeated: string[];
			let tagged: Record<string, unknown>;
			try {
				expect(
					createRequire(import.meta.url).cache[target],
					"Setup must leave F's plain path unloaded",
				).toBeUndefined();
				// Neither setup load reaches F's plain key before this first unowned require.
				({ result: host, added: byHost } = await counting(fixtureId, async () => hostRequire(target)));
				({ result: hostAgain, added: byRepeated } = await counting(fixtureId, async () => hostRequire(target)));
				ownDuring = callReach(own, "requireTarget");
				taggedDuring = callReach(held.pending, "requireTarget");
			} finally {
				held.release();
				tagged = await held.settled;
			}
			const { result: after, added: byAfter } = await counting(fixtureId, async () => ({
				host: hostRequire(target),
				own: callReach(own, "requireTarget"),
				tagged: callReach(tagged, "requireTarget"),
			}));

			expect(byOwn, "The own-file load evaluates F once").toHaveLength(1);
			expect(byTagged, "T evaluates its tagged package dependency once").toHaveLength(1);
			expect(held.pending.direct, "The two loads must retain separate F objects").not.toBe(own.direct);
			expect(byHost, "The package-dependency exception must make F's missing plain-path record once").toHaveLength(
				1,
			);
			expect(host.obj, "The first host require must not borrow the own-file load's record").not.toBe(own.direct);
			expect(host.obj, "The first host require must not borrow T's tagged record while T waits").not.toBe(
				held.pending.direct,
			);
			expect(hostAgain, "Repeated host calls while T waits must keep the first plain-path record").toBe(host);
			expect(after.host, "Host calls after T settles must keep the first plain-path record").toBe(host);
			expect(ownDuring.obj, "The own-file load must keep its object while T waits").toBe(own.direct);
			expect(after.own.obj, "The own-file load must keep its object after T settles").toBe(own.direct);
			expect(taggedDuring.obj, "T's owned require must keep T's object while T waits").toBe(held.pending.direct);
			expect(tagged.direct, "T's import must keep its object when the barrier settles").toBe(held.pending.direct);
			expect(after.tagged.obj, "T's owned require must keep T's object after it settles").toBe(tagged.direct);
			for (const mod of [own, held.pending, tagged]) expect(mod.directVersion).toBe("v1");
			for (const mod of [host, hostAgain, ownDuring, taggedDuring, after.host, after.own, after.tagged]) {
				expect(mod.version).toBe("v1");
			}
			expect(byRepeated, "A repeated host require while T waits must evaluate nothing").toEqual([]);
			expect(byAfter, "No reach after T settles may evaluate F again").toEqual([]);
			expect(
				evaluations(fixtureId),
				"F must have one record for each load and one plain-path evaluation",
			).toHaveLength(3);
		});
	});

	describe("an untagged CommonJS definition prepared before its walk publishes its graph", () => {
		// A discovers factory.cjs without evaluating it, and already holds b.ts.
		// T tags b.ts and waits. B discovers factory.cjs but not its computed
		// b.ts target. The discovery queue is LIFO: B's last literal require
		// visits factory.cjs before linkedom/commonjs/canvas.cjs.
		// ensureExtensionGraphHook prepares definitions in discovery order.
		// prepareGraphCommonJsModule's real canvas-shim.cjs text await follows
		// factory.cjs's definition write and precedes B's graph/own/plain joins.
		// Source prediction at d1d042a09fdd: A's wrapper require keeps A's b.ts,
		// but the premature definition's stored import("node:module") embeds
		// B's scope. Its factory falls back to b.ts's plain path and borrows T.
		// At 4ac0c7342291 the untagged dynamic factory is native and borrows T
		// too. Both predictions fail the factory-object assertion, not setup.
		it("keeps a lazy CommonJS module's wrapper require and dynamically acquired factory on the published owning graph while another walk is still preparing it (I128)", async () => {
			const fixtureId = "I128";
			const factoryId = `${fixtureId}.factory`;
			const preparingId = `${fixtureId}.preparing`;
			const outsideId = `${fixtureId}.outside`;
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("commonjs-definition-publication"),
					"b.ts": esmFileUnderTest(fixtureId),
					"a.cjs": [
						'const b = require("./b.ts");',
						"module.exports = {",
						"\tdirect: b.obj, directVersion: b.version,",
						'\tloadFactory: () => require("./factory.cjs"),',
						"};",
					].join("\n"),
					"factory.cjs": [
						recordEvaluation(factoryId, "__filename"),
						'const pending = import("node:module");',
						'const name = ["./b", "ts"].join(".");',
						'const outside = ["outside", "pkg"].join("-");',
						"module.exports = {",
						"\trequireTarget: () => require(name),",
						"\tfactoryTarget: async () => (await pending).createRequire(__filename)(name),",
						"\trequireOutside: () => require(outside),",
						"\tfactoryOutside: async () => (await pending).createRequire(__filename)(outside),",
						"};",
					].join("\n"),
					"preparing.cjs": [
						recordEvaluation(preparingId, "__filename"),
						// Queue canvas first so factory.cjs is visited and prepared first.
						'require("linkedom");',
						'module.exports = { loadFactory: () => require("./factory.cjs") };',
					].join("\n"),
					"node_modules/linkedom/package.json": packageJson("linkedom", { ".": "./commonjs/canvas.cjs" }),
					"node_modules/linkedom/commonjs/canvas.cjs": "module.exports = { native: true };",
					"node_modules/linkedom/commonjs/canvas-shim.cjs": "module.exports = { fallback: true };",
					"node_modules/outside-pkg/package.json": commonJsPackageJson("outside-pkg"),
					"node_modules/outside-pkg/index.cjs": outsidePackage(outsideId),
					"tagged.ts": heldEntryImporting(fixtureId, "./b.ts"),
				}),
			);
			const entry = path.join(dir, "a.cjs");
			const preparingEntry = path.join(dir, "preparing.cjs");
			const factoryPath = path.join(dir, "factory.cjs");
			const shimPath = path.join(dir, "node_modules/linkedom/commonjs/canvas-shim.cjs");
			const { result: first, added: byFirst } = await counting(fixtureId, () => loadUntaggedRecord(entry));
			const { result: held, added: byTagged } = await counting(fixtureId, () =>
				holdLoad(fixtureId, path.join(dir, "tagged.ts")),
			);
			try {
				const nativeFile = Bun.file;
				const readStarted = Promise.withResolvers<void>();
				const resumeRead = Promise.withResolvers<void>();
				let gatedReads = 0;
				let preparing: Promise<Record<string, unknown>> | undefined;
				try {
					// Return real BunFile objects; hold only this fixture's real shim text read.
					Bun.file = new Proxy(nativeFile, {
						apply(target, receiver, args) {
							const file: BunFile = Reflect.apply(target, receiver, args);
							if (args[0] !== shimPath) return file;
							const readText = file.text.bind(file);
							file.text = async () => {
								const text = await readText();
								gatedReads++;
								readStarted.resolve();
								await resumeRead.promise;
								return text;
							};
							return file;
						},
					});
					const beforePreparation = evaluations(fixtureId).length;
					preparing = loadUntaggedRecord(preparingEntry);
					await Promise.race([readStarted.promise, preparing]);
					expect(gatedReads, "B must reach the real shim text read during preparation").toBe(1);
					expect(
						evaluations(preparingId),
						"B must not import its entry before the preparation gate opens",
					).toEqual([]);
					expect(
						evaluations(fixtureId).slice(beforePreparation),
						"B's preparation must not evaluate b.ts",
					).toEqual([]);
					expect(evaluations(factoryId), "A and T must leave factory.cjs unevaluated until B is gated").toEqual(
						[],
					);
					const factory = callReach(first, "loadFactory");
					const { result: during, added: byDuring } = await counting(fixtureId, async () => ({
						wrapper: callReach(factory, "requireTarget"),
						factory: await callImport(factory, "factoryTarget"),
						tagged: callReach(held.pending, "requireTarget"),
						outsideWrapper: callReach(factory, "requireOutside"),
						outsideFactory: await callImport(factory, "factoryOutside"),
					}));
					const native = createRequire(entry);
					const outside: unknown = native("outside-pkg");

					expect(byFirst, "A must evaluate its known b.ts once").toHaveLength(1);
					expect(byTagged, "T must evaluate its tagged b.ts once").toHaveLength(1);
					expect(held.pending.direct, "T must retain a separate b.ts object").not.toBe(first.direct);
					expect(evaluations(factoryId), "A must first evaluate factory.cjs once while B is gated").toEqual([
						factoryPath,
					]);
					expect(during.wrapper.obj, "The CommonJS wrapper must use A's already-held b.ts object").toBe(
						first.direct,
					);
					expect(
						during.factory.obj,
						"The stored dynamic node:module factory must agree with A's wrapper, not B's unfinished walk",
					).toBe(first.direct);
					expect(during.factory.obj, "A's dynamic factory must not borrow held T's tagged object").not.toBe(
						held.pending.direct,
					);
					expect(during.tagged.obj, "T's owned require must retain T's object while B prepares").toBe(
						held.pending.direct,
					);
					expect(first.directVersion).toBe("v1");
					for (const mod of [during.wrapper, during.factory, during.tagged]) expect(mod.version).toBe("v1");
					expect(byDuring, "The owned reaches during B's preparation must not evaluate b.ts again").toEqual([]);
					for (const [name, mod] of [
						["wrapper", during.outsideWrapper],
						["dynamic factory", during.outsideFactory],
					] as const) {
						expect<unknown>(mod, `A's ${name} must preserve native identity outside its graph`).toBe(outside);
						expect(mod.filename, `A's ${name} must resolve outside-pkg from its own base`).toBe(
							native.resolve("outside-pkg"),
						);
					}
					expect(
						evaluations(outsideId),
						"Both owned requires must share the outside package's native record",
					).toEqual([native.resolve("outside-pkg")]);
				} finally {
					resumeRead.resolve();
					Bun.file = nativeFile;
					if (preparing) await preparing;
				}
				expect(evaluations(preparingId), "B must evaluate its entry once after the real read resumes").toEqual([
					preparingEntry,
				]);
			} finally {
				held.release();
				await held.settled;
			}
		});
	});

	describe("a target discovered only through literal absolute reaches", () => {
		// Static imports cannot test the later import() reaches called after the load returns.
		const rows = [
			{ id: "I129", reload: "L28", kind: "absoluteImport", label: "literal absolute-path imports" },
			{ id: "I130", reload: "L29", kind: "fileUrlImport", label: "literal file URL imports" },
			{ id: "I131", reload: "L30", kind: "absoluteRequire", label: "owned literal absolute-path requires" },
			{ id: "I138", reload: "L31", kind: "fileUrlRequire", label: "owned literal file URL requires" },
			{
				id: "I139",
				reload: "L32",
				kind: "fileUrlRequireCjs",
				label: "owned literal file URL requires of a CommonJS file",
			},
			{
				id: "I142",
				reload: "L33",
				kind: "esmFileUrlRequire",
				label: "Bun's owned literal file URL requires in an ES entry",
			},
		] as const;

		// No graph file gives the target a relative, #imports or package-name seed.
		// Each fixture uses only its row's literal spelling, including its later reach.
		// Absolute-path-only and file-URL-only targets are package dependencies,
		// not own files: discovery and contextual identity do not imply an own path.
		// The ES-module package-dependency exception gives an ES target its own plain record.
		// A CommonJS target follows R1's selection rule instead: the earliest-started
		// kept load's record, with no new evaluation.
		// Source prediction at d1d042a09fdd and 4ac0c7342291: b.ts is never
		// walked or tagged, so a later load keeps its plain native record and
		// an edited reload keeps v1 instead of evaluating v2.
		// The exact first failing assertion remains unobserved.
		// Predicted at a corrected candidate: I129-I131 and L28-L30 pass.
		// I138 (b.ts) and I139 (b.cjs) require their target from a CommonJS entry,
		// and I142 (b.ts) through Bun's require in an ES entry, only by a literal file URL.
		// UNEXECUTED source prediction at 152d79abf14f: discovery resolves the require
		// of an absolute path but not the require of a file URL, so it adds no edge,
		// and the owned require falls through to Bun's native require, which accepts
		// the URL. Each first load evaluates the target's plain record once, so
		// I138, I139 and I142 are expected to fail first at the second load's
		// expectReachesOneModule ("expected one evaluation of <target> in the load",
		// with no evaluation), and L31, L32 and L33 at the reload's expectReachesEdited
		// ("expected one evaluation of the edited <target> in the second load").
		// Predicted at a corrected candidate: I138, I139, I142 and L31-L33 pass.
		// Their computed controls, I140 and I141 below, are predicted to pass at both.
		// The CommonJS branch runs only after discovery assertions pass; first failures at 40630a50 stay as predicted.
		for (const row of rows) {
			describe(row.label, () => {
				const commonJsTarget = row.kind === "fileUrlRequireCjs";
				const file = commonJsTarget ? "b.cjs" : "b.ts";
				const fileUnderTest = commonJsTarget ? commonJsFileUnderTest : esmFileUnderTest;
				const requires = row.kind !== "absoluteImport" && row.kind !== "fileUrlImport";
				const commonJsEntry = requires && row.kind !== "esmFileUrlRequire";
				const fileUrl = row.kind !== "absoluteImport" && row.kind !== "absoluteRequire";
				const spelling = fileUrl ? "file URL" : "absolute-path";
				const reaches: ReachDescriptions = {
					later: requires
						? `the owned literal ${spelling} require called after the load returned`
						: "the literal import() called after the load returned",
				};

				async function writeEntry(fixtureId: string): Promise<string> {
					const dir = await fs.realpath(
						await writePackage({
							"package.json": rootPackageJson(`literal-only-discovery-${fixtureId}`),
							[file]: fileUnderTest(fixtureId),
						}),
					);
					const target = path.join(dir, file);
					const specifier = JSON.stringify(fileUrl ? url.pathToFileURL(target).href : target);
					const entry = path.join(dir, commonJsEntry ? "index.cjs" : "index.ts");
					await Bun.write(entry, entrySource(specifier));
					return entry;
				}

				/** The entry's source, which reaches the target only by `specifier`, directly and in its later reach. */
				function entrySource(specifier: string): string {
					if (commonJsEntry) {
						return [
							`const { obj, version } = require(${specifier});`,
							"module.exports = {",
							"\tdirect: obj, directVersion: version,",
							`\tallReaches: () => ({ later: require(${specifier}) }),`,
							"};",
						].join("\n");
					}
					const direct = requires
						? `const { obj, version } = require(${specifier});`
						: `import { obj, version } from ${specifier};`;
					const later = requires
						? `export function allReaches() { return { later: require(${specifier}) }; }`
						: `export async function allReaches() { return { later: await import(${specifier}) }; }`;
					return [
						direct,
						"export const direct = obj;",
						"export const directVersion = version;",
						later,
						ENTRY_DEFAULT_EXPORT,
					].join("\n");
				}

				async function loadAndReach(entry: string): Promise<Record<string, unknown>> {
					const mod = await loadRecord(entry);
					return { ...mod, reached: await callImport(mod, "allReaches") };
				}

				it(`gives two successive loads separate objects with one evaluation per load (${row.id})`, async () => {
					const entry = await writeEntry(row.id);
					const first = await counting(row.id, () => loadAndReach(entry));
					const second = await counting(row.id, () => loadAndReach(entry));

					for (const { result: mod, added } of [first, second]) {
						expectReachesOneModule(added, mod, file, reaches);
						expect(mod.directVersion).toBe("v1");
						expect(reachedThrough(mod, "later").version).toBe("v1");
					}
					expect(second.result.direct, `The second load must allocate its own ${file} object`).not.toBe(
						first.result.direct,
					);
					const plain = await counting(row.id, async () => hostRequire(path.join(path.dirname(entry), file)));
					if (commonJsTarget) {
						expect(
							plain.added,
							"R1's no-tagger selection gives host code the earliest-started load's record without a new evaluation",
						).toEqual([]);
						expect(
							plain.result.obj,
							"R1's no-tagger selection gives host code the earliest-started load's record",
						).toBe(first.result.direct);
						return;
					}
					expect(plain.added, "The package exception evaluates one owner-free plain record").toHaveLength(1);
					expect(
						codeKey(evaluatedUrl(String(plain.added[0]))),
						"An absolute/file-only dependency has a query-free owner-free record",
					).toEqual({ rank: null, family: null });
					expect(plain.result.obj, "The plain record is not the first context's target").not.toBe(
						first.result.direct,
					);
					expect(plain.result.obj, "The plain record is not the second context's target").not.toBe(
						second.result.direct,
					);
				});

				it(`gives every owned reach the edited target's object and version with one evaluation on reload (${row.reload})`, async () => {
					const entry = await writeEntry(row.reload);
					const first = await counting(row.reload, () => loadAndReach(entry));
					await editFile(path.join(path.dirname(entry), file), fileUnderTest(row.reload, "v2"));
					const second = await counting(row.reload, () => loadAndReach(entry));

					expectReachesOneModule(first.added, first.result, file, reaches);
					expect(first.result.directVersion).toBe("v1");
					expect(reachedThrough(first.result, "later").version).toBe("v1");
					expectReachesEdited(second.added, second.result, file, reaches);
					expect(second.result.direct, "The edited target must allocate a new object on reload").not.toBe(
						first.result.direct,
					);
					const plain = await counting(row.reload, async () => hostRequire(path.join(path.dirname(entry), file)));
					if (commonJsTarget) {
						expect(
							plain.added,
							"R1's no-tagger selection gives host code the earliest-started load's record without a new evaluation",
						).toEqual([]);
						expect(
							plain.result.obj,
							"R1's no-tagger selection gives host code the earliest-started load's record",
						).toBe(first.result.direct);
						expect(
							plain.result.version,
							"R1's no-tagger selection keeps the earliest-started load's pre-edit version",
						).toBe("v1");
						return;
					}
					expect(plain.added, "The edited package dependency gets one owner-free plain evaluation").toHaveLength(
						1,
					);
					expect(
						codeKey(evaluatedUrl(String(plain.added[0]))),
						"Absolute/file-only discovery preserves the package plain exception",
					).toEqual({ rank: null, family: null });
					expect(plain.result.version, "The first host reach reads the edited dependency").toBe("v2");
					expect(plain.result.obj, "The owner-free record is not either load's target").not.toBe(
						first.result.direct,
					);
					expect(plain.result.obj, "The owner-free record is not the reload's target").not.toBe(
						second.result.direct,
					);
				});
			});
		}
	});

	describe("a target reached only through a computed file URL require", () => {
		// The negative controls of I138 (b.ts) and I139 (b.cjs): index.cjs reads its
		// target's path from target.json and builds the file URL at run time, so no
		// require names the target by a literal specifier and the walk adds no edge.
		// UNEXECUTED source prediction: I140 and I141 pass at 152d79abf14f and at a
		// corrected candidate, so the literal rows above tell a discovery edge from none.
		const controls = [
			{ id: "I140", file: "b.ts", subject: "", fileUnderTest: esmFileUnderTest },
			{ id: "I141", file: "b.cjs", subject: " of a CommonJS file", fileUnderTest: commonJsFileUnderTest },
		] as const;

		async function loadAndReach(entry: string): Promise<Record<string, unknown>> {
			const mod = await loadRecord(entry);
			return { ...mod, reached: await callImport(mod, "allReaches") };
		}

		for (const { id, file, subject, fileUnderTest } of controls) {
			it(`${id} a computed file URL require${subject} adds no discovery edge and keeps the target's native record`, async () => {
				const dir = await fs.realpath(
					await writePackage({
						"package.json": rootPackageJson(`computed-file-url-require-${id}`),
						[file]: fileUnderTest(id),
						"index.cjs": [
							'const fs = require("node:fs");',
							'const path = require("node:path");',
							'const url = require("node:url");',
							'const { target } = JSON.parse(fs.readFileSync(path.join(__dirname, "target.json"), "utf8"));',
							"const fileUrl = () => url.pathToFileURL(target).href;",
							"const { obj, version } = require(fileUrl());",
							"module.exports = {",
							"\tdirect: obj, directVersion: version,",
							"\tallReaches: () => ({ later: require(fileUrl()) }),",
							"};",
						].join("\n"),
					}),
				);
				const target = path.join(dir, file);
				await Bun.write(path.join(dir, "target.json"), JSON.stringify({ target }));
				const entry = path.join(dir, "index.cjs");
				const first = await counting(id, () => loadAndReach(entry));
				const plain = await counting(id, async () => hostRequire(target));
				const second = await counting(id, () => loadAndReach(entry));
				const log = JSON.stringify([...first.added, ...plain.added, ...second.added]);

				expect(first.added, `The first load evaluates ${file} once: ${log}`).toHaveLength(1);
				expect(
					codeKey(evaluatedUrl(String(first.added[0]))),
					`No key of the load's rank reaches ${file}: the walk did not class it. Evaluations: ${log}`,
				).toEqual({ rank: null, family: null });
				expect(first.result.directVersion).toBe("v1");
				expect(
					reachedThrough(first.result, "later").obj,
					`The later computed require gets the first require's ${file} object`,
				).toBe(first.result.direct);
				expect(plain.added, `Host code's require of ${file} evaluates nothing: ${log}`).toEqual([]);
				expect(plain.result.obj, `The require got ${file}'s native plain record`).toBe(first.result.direct);
				expect(second.added, `The second load evaluates ${file} no more: ${log}`).toEqual([]);
				expect(second.result.direct, `The second load gets the native ${file} object`).toBe(first.result.direct);
				expect(
					reachedThrough(second.result, "later").obj,
					`The second load's later computed require gets the same native ${file} object`,
				).toBe(first.result.direct);
			});
		}
	});

	describe("a lazy CommonJS definition whose origin a later walk classes as an ES module", () => {
		// A's reload: false ES entry imports b.ts and helper.cjs, then holds at
		// its entry TLA so clear() cannot delete its unevaluated shared.js definition.
		// As in splitKindFiles, dual has no type: A's helper requires shared.js,
		// while B reaches it through dual's module entry. shared.js stays kind-open:
		// dynamic import() adds no module declaration, arguments[1] reads the wrapper
		// require without a global require call, and Reflect.set avoids an exports member.
		// Its computed target adds no b.ts edge to B's graph.
		// UNEXECUTED source prediction at 299dd1b0: the first expected failure is
		// "A's CommonJS wrapper must keep A's already-held b.ts object after B's ESM walk".
		// evaluateGraphCommonJs reads B's latest graph but A's surviving definition.
		// The wrapper therefore falls through to b.ts's plain path and borrows held
		// T's object, while the stored dynamic node:module factory retains A's scope.
		it("keeps a lazy CommonJS module's wrapper require and stored dynamic factory on A's graph after B classes their origin as ESM while T tags the target (I132)", async () => {
			const fixtureId = "I132";
			const ownerId = `${fixtureId}.owner`;
			const taggedId = `${fixtureId}.tagged`;
			const sharedId = `${fixtureId}.shared`;
			const outsideId = `${fixtureId}.outside`;
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("cross-kind-commonjs-ownership"),
					"b.ts": esmFileUnderTest(fixtureId),
					"helper.cjs": 'module.exports = { loadShared: () => require("dual/shared.js") };',
					"owner.ts": heldEntry(
						ownerId,
						[
							'import { obj, version } from "./b.ts";',
							'import helper from "./helper.cjs";',
							"export const direct = obj;",
							"export const directVersion = version;",
							"export const loadShared = helper.loadShared;",
						],
						"direct, directVersion, loadShared",
					),
					"tagged.ts": heldEntryImporting(taggedId, "./b.ts"),
					"node_modules/dual/package.json": JSON.stringify({
						name: "dual",
						version: "1.0.0",
						module: "./esm.js",
					}),
					"node_modules/dual/esm.js": ['import * as shared from "./shared.js";', "export { shared };"].join("\n"),
					"node_modules/dual/shared.js": [
						recordEvaluation(sharedId, 'typeof arguments === "object" ? "commonjs context" : "es record"'),
						'if (typeof arguments === "object") {',
						"\tconst wrapperRequire = arguments[1];",
						"\tconst filename = arguments[3];",
						'\tconst pending = import("node:module");',
						'\tconst name = ["../../b", "ts"].join(".");',
						'\tconst outside = ["outside", "pkg"].join("-");',
						'\tReflect.set(arguments[2], "exports", {',
						"\t\trequireTarget: () => wrapperRequire(name),",
						"\t\tfactoryTarget: async () => (await pending).createRequire(filename)(name),",
						"\t\trequireOutside: () => wrapperRequire(outside),",
						"\t\tfactoryOutside: async () => (await pending).createRequire(filename)(outside),",
						"\t});",
						"}",
					].join("\n"),
					"esm-user.ts": [
						'import { shared } from "dual";',
						"export const imported = shared;",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
					"node_modules/outside-pkg/package.json": commonJsPackageJson("outside-pkg"),
					"node_modules/outside-pkg/index.cjs": outsidePackage(outsideId),
				}),
			);
			const sharedPath = path.join(dir, "node_modules/dual/shared.js");
			const { result: owner, added: byOwner } = await counting(fixtureId, () =>
				holdLoad(ownerId, path.join(dir, "owner.ts"), loadUntaggedRecord),
			);
			try {
				const { result: tagged, added: byTagged } = await counting(fixtureId, () =>
					holdLoad(taggedId, path.join(dir, "tagged.ts")),
				);
				try {
					expect(byOwner, "A must evaluate its known own b.ts once before holding").toHaveLength(1);
					expect(byTagged, "T must evaluate its own tagged b.ts once before holding").toHaveLength(1);
					expect(tagged.pending.direct, "T must hold a different b.ts object from A").not.toBe(
						owner.pending.direct,
					);
					expect(evaluations(sharedId), "A and T must leave shared.js unevaluated").toEqual([]);
					const beforeB = evaluations(fixtureId).length;
					const { added: byB } = await counting(sharedId, () => loadUntaggedRecord(path.join(dir, "esm-user.ts")));
					expect(byB, "B's module-branch walk must evaluate shared.js as an ES record, not CommonJS").toEqual([
						"es record",
					]);
					expect(evaluations(fixtureId).slice(beforeB), "B must not evaluate b.ts").toEqual([]);

					// The first CommonJS evaluation happens only after B's load published its ES graph.
					const shared = callReach(owner.pending, "loadShared");
					expect(evaluations(sharedId), "The lazy call must first evaluate A's CommonJS definition once").toEqual([
						"es record",
						"commonjs context",
					]);
					const { result: during, added: byDuring } = await counting(fixtureId, async () => ({
						wrapper: callReach(shared, "requireTarget"),
						factory: await callImport(shared, "factoryTarget"),
						tagged: callReach(tagged.pending, "requireTarget"),
						outsideWrapper: callReach(shared, "requireOutside"),
						outsideFactory: await callImport(shared, "factoryOutside"),
					}));
					const native = createRequire(sharedPath);
					const outside: unknown = native("outside-pkg");
					const named = { "A's held object": owner.pending.direct, "T's tagged object": tagged.pending.direct };
					const observed = `wrapper got ${observedObject(during.wrapper.obj, named)}; dynamic factory got ${observedObject(during.factory.obj, named)}; b.ts evaluations: ${JSON.stringify(evaluations(fixtureId))}`;

					expect(
						during.wrapper.obj,
						`A's CommonJS wrapper must keep A's already-held b.ts object after B's ESM walk; ${observed}`,
					).toBe(owner.pending.direct);
					expect(
						during.factory.obj,
						`A's stored dynamic node:module factory must keep A's already-held b.ts object; ${observed}`,
					).toBe(owner.pending.direct);
					expect(during.factory.obj, "A's wrapper and dynamic factory must agree").toBe(during.wrapper.obj);
					for (const [name, mod] of [
						["wrapper", during.wrapper],
						["dynamic factory", during.factory],
					] as const) {
						expect(mod.obj, `A's ${name} must not borrow held T's tagged b.ts object`).not.toBe(
							tagged.pending.direct,
						);
						expect(mod.version).toBe("v1");
					}
					expect(during.tagged.obj, "T's owned require must keep T's tagged b.ts object").toBe(
						tagged.pending.direct,
					);
					expect(owner.pending.directVersion).toBe("v1");
					expect(during.tagged.version).toBe("v1");
					expect(byDuring, "Neither owned require may evaluate b.ts again").toEqual([]);
					expect(evaluations(fixtureId), "Only A and T may evaluate b.ts, once each").toHaveLength(2);
					for (const [name, mod] of [
						["wrapper", during.outsideWrapper],
						["dynamic factory", during.outsideFactory],
					] as const) {
						expect<unknown>(mod, `A's ${name} must preserve native identity outside its graph`).toBe(outside);
						expect(mod.filename, `A's ${name} must resolve outside-pkg from shared.js's base`).toBe(
							native.resolve("outside-pkg"),
						);
					}
					expect(evaluations(outsideId), "Both outside calls must share one native evaluation").toEqual([
						native.resolve("outside-pkg"),
					]);
					expect(evaluations(sharedId), "Neither owned reach may evaluate shared.js again").toEqual([
						"es record",
						"commonjs context",
					]);
				} finally {
					tagged.release();
					await tagged.settled;
				}
			} finally {
				owner.release();
				await owner.settled;
			}
		});
	});

	describe("native asset modes of source-looking files", () => {
		// Native Bun 1.4.5 supports these static and literal dynamic text forms.
		// Its attributed re-export fails natively with
		// "SyntaxError: export default cannot be used with export *", so it is not a success case.
		// UNEXECUTED source prediction: graph discovery ignores text mode and
		// the source hook serves executable JS. The static load is expected to
		// fail on the missing default export. The dynamic load is expected to
		// return no default, failing its exact-source assertion.
		// Native syntax or fixture setup errors are not intended regressions.
		const forms = {
			static: ['import raw from "./asset.js" with { type: "text" };', "export { raw };"],
			// A static import cannot exercise import()'s literal options argument.
			dynamic: [
				'const { default: raw } = await import("./asset.js", { with: { type: "text" } });',
				"export { raw };",
			],
		};
		for (const [form, lines] of Object.entries(forms)) {
			it(`returns an export-less JS asset's exact text without executing it through ${form} text mode (I133.${form})`, async () => {
				const fixtureId = `I133.${form}`;
				const source = [
					"// Preserve the indentation and final newline as asset bytes.",
					`\t${recordEvaluation(fixtureId)}`,
					'void "JS source with no exports";',
					"",
				].join("\n");
				const dir = await fs.realpath(
					await writePackage({
						"package.json": rootPackageJson(`text-only-${form}`),
						"asset.js": source,
						"index.ts": [...lines, ENTRY_DEFAULT_EXPORT].join("\n"),
					}),
				);
				const { result: mod, added } = await counting(fixtureId, () => loadRecord(path.join(dir, "index.ts")));

				expect(mod.raw, `${form} text mode must return the exact export-less JS source`).toBe(source);
				expect(added, `${form} text mode must not execute the asset's top-level side effect`).toEqual([]);
			});
		}

		// UNEXECUTED source prediction: the first mixed load gives raw the code
		// default, so expectMixed's exact-source assertion is the first expected
		// failure. The later data-only load tests an already-installed source hook;
		// the edited reload must refresh code and raw bytes without merging them.
		it("keeps one code token across relative, absolute, file URL and owned require reaches while text stays raw through a later data-only load and an edited reload (I134)", async () => {
			const fixtureId = "I134";
			const [original, edited] = ["v1", "v2"].map(version =>
				[
					'import "./dependency.js";',
					esmFileUnderTest(fixtureId, version),
					`export default ${JSON.stringify(`code-default-${version}`)};`,
					"",
				].join("\n"),
			);
			assert(typeof original === "string" && typeof edited === "string");
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("mixed-code-and-text"),
					"shared.js": original,
					"dependency.js": "export {};",
					"text-only.ts": [
						'import raw from "./shared.js" with { type: "text" };',
						"export { raw };",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);
			const target = path.join(dir, "shared.js");
			const entry = path.join(dir, "index.ts");
			await Bun.write(
				entry,
				[
					'import codeDefault, { obj, version } from "./shared.js";',
					`import { obj as absoluteObject, version as absoluteVersion } from ${JSON.stringify(target)};`,
					`import { obj as fileUrlObject, version as fileUrlVersion } from ${JSON.stringify(url.pathToFileURL(target).href)};`,
					'import raw from "./shared.js" with { type: "text" };',
					"export const direct = obj;",
					"export const directVersion = version;",
					"export { absoluteObject, absoluteVersion, fileUrlObject, fileUrlVersion, codeDefault, raw };",
					'export function requireTarget() { return require("./shared.js"); }',
					ENTRY_DEFAULT_EXPORT,
				].join("\n"),
			);

			function expectMixed(
				mod: Record<string, unknown>,
				added: readonly string[],
				source: string,
				version: string,
			): void {
				expect(mod.raw, "Text mode must return original source, including its unrewritten relative import").toBe(
					source,
				);
				expectOneModule(added, mod.direct, mod.viaRequire, {
					file: "shared.js",
					tagged: "the relative code import",
					other: "the load-owned require called after the load returned",
				});
				expect(mod.absoluteObject, "The absolute code import must share the relative import's token").toBe(
					mod.direct,
				);
				expect(mod.fileUrlObject, "The file URL code import must share the relative import's token").toBe(
					mod.direct,
				);
				for (const key of ["directVersion", "absoluteVersion", "fileUrlVersion", "viaRequireVersion"]) {
					expect(mod[key], `${key} must expose the current code version`).toBe(version);
				}
				expect(mod.codeDefault, "The ordinary import must retain its code default, not asset bytes").toBe(
					`code-default-${version}`,
				);
			}

			const first = await counting(fixtureId, () => loadAndRequireTarget(entry));
			expectMixed(first.result, first.added, original, "v1");

			const dataOnly = await counting(fixtureId, () => loadUntaggedRecord(path.join(dir, "text-only.ts")));
			expect(
				dataOnly.result.raw,
				"A later data-only extension must get raw bytes despite the existing source hook",
			).toBe(original);
			expect(dataOnly.added, "The later data-only load must not execute shared.js").toEqual([]);
			const retained = await counting(fixtureId, async () => requireTargetAfterLoad(first.result));
			expect(retained.result.obj, "A data-only load must not replace the earlier load's code token").toBe(
				first.result.direct,
			);
			expect(retained.added, "The earlier load's owned require must not execute shared.js again").toEqual([]);

			await editFile(target, edited);
			const second = await counting(fixtureId, () => loadAndRequireTarget(entry));
			expectMixed(second.result, second.added, edited, "v2");
			expect(second.result.direct, "The edited reload must allocate its own code token").not.toBe(
				first.result.direct,
			);
			expect(evaluations(fixtureId), "Only the original and edited code loads may execute shared.js").toHaveLength(
				2,
			);
		});

		// UNEXECUTED source prediction: the source hook ignores file mode and
		// returns the code default instead of a filename. The exact-filename
		// assertion is the intended first failure, not a parse or setup error.
		it("returns the resolved absolute filename for a JS file-mode import alongside its code import without another evaluation (I135)", async () => {
			const fixtureId = "I135";
			const source = [esmFileUnderTest(fixtureId), 'export default "code-default";', ""].join("\n");
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("mixed-code-and-file"),
					"asset.js": source,
					"index.ts": [
						'import codeDefault, { obj } from "./asset.js";',
						'import filename from "./asset.js" with { type: "file" };',
						"export { codeDefault, obj, filename };",
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
				}),
			);
			const { result: mod, added } = await counting(fixtureId, () => loadRecord(path.join(dir, "index.ts")));

			expect(
				mod.filename,
				"File mode must return the resolved absolute filename, not source text or a code export",
			).toBe(path.join(dir, "asset.js"));
			expect(mod.codeDefault, "The normal code import must retain the JS default export").toBe("code-default");
			expect(added, "The code import must evaluate asset.js once; file mode must add no evaluation").toHaveLength(1);
		});

		// Native text mode returns raw source; empty runtime import() attributes
		// keep normal code mode. Compare option and attribute access traces to
		// native import() rather than pinning their order.
		// UNEXECUTED source prediction: A's import() keeps its identifier options,
		// so its getter reads match native ones, but the source hook ignores text
		// mode and serves code. The intended first failure is A's exact-source
		// assertion. The code and invalid-attribute outcomes remain unobserved.
		it("dispatches runtime import() options with native getter reads: text stays raw and empty attributes keep the owner's code token while a tagged load waits (I136)", async () => {
			const fixtureId = "I136";
			const taggedId = `${fixtureId}.tagged`;
			const source = `${esmFileUnderTest(fixtureId)}\n`;
			const dir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("runtime-import-options"),
					"shared.js": source,
					"owner.ts": [
						'import { obj } from "./shared.js";',
						"export const direct = obj;",
						'export function importShared(options) { return import("./shared.js", options); }',
						ENTRY_DEFAULT_EXPORT,
					].join("\n"),
					"tagged.ts": heldEntryImporting(taggedId, "./shared.js"),
				}),
			);
			// No extension graph reaches this package, so its same bytes keep native Bun's behaviour.
			const nativeDir = await fs.realpath(
				await writePackage({
					"package.json": rootPackageJson("runtime-import-options-native"),
					"shared.js": source,
				}),
			);
			const nativeTarget = path.join(nativeDir, "shared.js");
			// Generated host code passes runtime options to Bun's import() with no load's rewrite.
			const nativeImport = new Function("specifier", "options", "return import(specifier, options);") as (
				specifier: string,
				options: object,
			) => Promise<unknown>;

			/** Fresh import() options whose `with` object and attributes log each read into `reads`. */
			function recordingOptions(attributes: Record<string, unknown>, reads: string[]): object {
				const logged = <T extends object>(name: string, target: T): T =>
					new Proxy(target, {
						get(object, key, receiver) {
							reads.push(`${name}.get:${String(key)}`);
							return Reflect.get(object, key, receiver);
						},
						has(object, key) {
							reads.push(`${name}.has:${String(key)}`);
							return Reflect.has(object, key);
						},
						ownKeys(object) {
							reads.push(`${name}.ownKeys`);
							return Reflect.ownKeys(object);
						},
						getOwnPropertyDescriptor(object, key) {
							reads.push(`${name}.descriptor:${String(key)}`);
							return Reflect.getOwnPropertyDescriptor(object, key);
						},
					});
				return logged("options", { with: logged("attributes", { ...attributes }) });
			}

			/** How an import() settled, as native parity compares it: its export names, or the class of what it threw. */
			function settlement({ mod, error }: ReachOutcome): string {
				if (mod) return `linked, exporting ${Object.keys(mod).sort().join(", ")}`;
				return `threw ${error instanceof Error ? error.constructor.name : typeof error}`;
			}

			const { result: owner, added: byOwner } = await counting(fixtureId, () =>
				loadRecord(path.join(dir, "owner.ts")),
			);
			const importShared = owner.importShared;
			assert(typeof importShared === "function", "owner.ts exports no importShared");
			const { result: nativeCode, added: byNativeCode } = await counting(fixtureId, () => hostImport(nativeTarget));

			/** A's runtime-options import() and the native counterpart's, each with fresh logged options and its own evaluations. */
			// An arrow keeps importShared's function narrowing; a hoisted function declaration would not.
			const reachBoth = async (attributes: Record<string, unknown>) => {
				const ownerReads: string[] = [];
				const nativeReads: string[] = [];
				const owned = await counting(fixtureId, () =>
					reachOutcome(async () => {
						const got: unknown = await importShared(recordingOptions(attributes, ownerReads));
						assert(isRecord(got), "owner.ts's import() got no module");
						return got;
					}),
				);
				const native = await counting(fixtureId, () =>
					reachOutcome(async () => {
						const got = await nativeImport(nativeTarget, recordingOptions(attributes, nativeReads));
						assert(isRecord(got), "host code's import() got no module");
						return got;
					}),
				);
				return { owned, native, ownerReads, nativeReads };
			};

			const held = await counting(fixtureId, () => holdLoad(taggedId, path.join(dir, "tagged.ts")));
			try {
				const named = {
					"A's code token": owner.direct,
					"T's tagged token": held.result.pending.direct,
					"the native counterpart's token": nativeCode.obj,
				};
				expect(byOwner, "A must evaluate its code import of shared.js once").toHaveLength(1);
				expect(byNativeCode, "The native counterpart's code import must evaluate it once").toHaveLength(1);
				expect(held.added, "T must evaluate its own tagged shared.js once before holding").toHaveLength(1);
				expect(held.result.pending.direct, "T must hold a code token apart from A's").not.toBe(owner.direct);

				const text = await reachBoth({ type: "text", extra: "kept" });
				expect(text.native.result.mod?.default, "Native text mode must return the counterpart's exact bytes").toBe(
					source,
				);
				expect(text.native.added, "Native text mode must not execute the counterpart").toEqual([]);
				expect(
					text.owned.result.mod?.default,
					`A's runtime text mode must return shared.js's exact raw source; it ${settlement(text.owned.result)}`,
				).toBe(source);
				expect(text.owned.added, "A's runtime text mode must not execute shared.js").toEqual([]);
				expect(text.ownerReads, "A's runtime text options must be read as native import() reads them").toEqual(
					text.nativeReads,
				);

				const code = await reachBoth({});
				expect(code.native.result.error, "Native import() must accept an empty attributes object").toBeUndefined();
				expect(
					code.owned.result.mod?.obj,
					`Empty attributes must keep A's own code token; it got ${observedObject(code.owned.result.mod?.obj, named)} and ${settlement(code.owned.result)}`,
				).toBe(owner.direct);
				expect(code.owned.added, "Empty attributes must not evaluate shared.js into a new record").toEqual([]);
				expect(code.ownerReads, "A's runtime code options must be read as native import() reads them").toEqual(
					code.nativeReads,
				);

				const invalid = await reachBoth({ type: 42, extra: "kept" });
				expect(
					settlement(invalid.owned.result),
					"A's import() with a non-string attribute value must settle as native import() does",
				).toBe(settlement(invalid.native.result));
				expect(invalid.owned.added, "A's invalid attribute value must not evaluate shared.js").toEqual([]);
				expect(invalid.ownerReads, "A's invalid options must be read as native import() reads them").toEqual(
					invalid.nativeReads,
				);
			} finally {
				held.result.release();
				await held.result.settled;
			}
		});

		// Static and literal dynamic json modes name their mode in the source; the
		// runtime form's mode is known only when import() reads its options object.
		// UNEXECUTED source prediction: graph discovery ignores the json type, or
		// for the runtime form cannot know it, so Babel parses data.js as code.
		// Each load is expected to reject before its answer assertion. That
		// rejection is the decoder bug, not a bad fixture:
		// the unhooked native counterpart first proves the bytes are valid JSON.
		const jsonForms = {
			static: ['import data from "./data.js" with { type: "json" };'],
			// A static import cannot exercise import()'s literal options argument.
			dynamic: ['const { default: data } = await import("./data.js", { with: { type: "json" } });'],
			// Discovery cannot read this mode; it must keep code candidates without parsing data.js first.
			runtime: [
				'const options = { with: { type: "json" } };',
				'const { default: data } = await import("./data.js", options);',
			],
		};
		for (const [form, lines] of Object.entries(jsonForms)) {
			it(`returns JSON from a JS-suffixed file through ${form} json mode while code discovery still tags its sibling (I137.${form})`, async () => {
				const fixtureId = `I137.${form}`;
				const data = '{ "answer": 42 }\n';
				const dataLines = [...lines, "export const answer = data.answer;"];
				const nativeDir = await fs.realpath(
					await writePackage({
						"package.json": rootPackageJson(`json-js-native-${form}`),
						"data.js": data,
						"native.ts": dataLines.join("\n"),
					}),
				);
				const dir = await fs.realpath(
					await writePackage({
						"package.json": rootPackageJson(`json-js-${form}`),
						"data.js": data,
						"b.ts": esmFileUnderTest(fixtureId),
						"index.ts": [
							'import { obj } from "./b.ts";',
							...dataLines,
							"export const direct = obj;",
							ENTRY_DEFAULT_EXPORT,
						].join("\n"),
					}),
				);
				const native = await hostImport(path.join(nativeDir, "native.ts"));
				expect(native.answer, "Native json mode must parse the JS-suffixed counterpart's bytes").toBe(42);

				const { result: mod, added } = await counting(fixtureId, () => loadRecord(path.join(dir, "index.ts")));
				expect(mod.answer, `${form} json mode must parse data.js, not compile it as code`).toBe(42);
				expect(
					added.map(moduleUrl => codeKey(moduleUrl).family),
					`Code discovery beside the json import must evaluate b.ts once under the tagged key family: ${JSON.stringify(added)}`,
				).toEqual(["mtime"]);
				expect(codeKey(String(added[0])).rank, "The tagged sibling carries a numeric load rank").toMatch(/^\d+$/);
			});
		}
	});
});
