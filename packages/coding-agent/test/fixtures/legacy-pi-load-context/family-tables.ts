/**
 * Frozen member tables of five families of `test/extensibility/legacy-pi-load-context.test.ts`: generated
 * loader bindings, CommonJS literal assets, erased TypeScript provenance, repeated manifest keys and
 * `reload: false` entry retry. The tables hold names, the cases each family must cover, and fixture text. They
 * import nothing, so every row name can be listed without running a row. The test writes each fixture, runs it
 * beside its native twin, and checks each table against its cases in the family's inventory test.
 */

/** A row's evaluation log, read through the global binding `globalThis`. */
export function logOf(logKey: string): string {
	return `globalThis[Symbol.for(${JSON.stringify(logKey)})]`;
}

/**
 * The same log, read through the global object that a sloppy function's `this` gives, for a module that
 * binds the name `globalThis` itself.
 */
function globalObjectLogOf(logKey: string): string {
	return `Function("return this")()[Symbol.for(${JSON.stringify(logKey)})]`;
}

/** The statement by which a fixture logs the facts that its row compares with native's. */
function report(log: string, facts: string): string {
	return `${log}.events.push({ file: "facts", phase: "complete", facts: ${facts} });\n`;
}

const KEY_EXPORT = "export const key = import.meta.url;\n";
const B_SOURCE = 'module.exports = { marker: "b.cjs" };\n';
const DEP_SOURCE = 'module.exports = { marker: "dep.cjs" };\n';
const NOTES_SOURCE = "notes v1\n";

/** `b.cjs`, which logs each evaluation with its stack, whose top frame names the key it runs under. */
function loggedB(log: string): string {
	return `${log}.events.push({ file: "B", phase: "complete", key: new Error().stack });\n${B_SOURCE}`;
}

/** An ES entry that imports `sub/c.cjs` as `c` and logs `facts`. */
function cjsEntry(log: string, facts: string): string {
	return `import c from "./sub/c.cjs";\n${KEY_EXPORT}${report(log, facts)}`;
}

/** Proxies that log each read of an import's options and of their `with` object into `reads`. */
const LOGGED_OPTIONS = [
	"const reads = [];",
	"const logged = (name, value) =>",
	"\tnew Proxy(value, {",
	"\t\tget(target, key, receiver) {",
	'\t\t\treads.push(name + ".get:" + String(key));',
	"\t\t\treturn Reflect.get(target, key, receiver);",
	"\t\t},",
	"\t\townKeys(target) {",
	'\t\t\treads.push(name + ".keys");',
	"\t\t\treturn Reflect.ownKeys(target);",
	"\t\t},",
	"\t\tgetOwnPropertyDescriptor(target, key) {",
	'\t\t\treads.push(name + ".descriptor:" + String(key));',
	"\t\t\treturn Reflect.getOwnPropertyDescriptor(target, key);",
	"\t\t},",
	"\t});",
	"",
].join("\n");
const LOGGED_TEXT_OPTIONS = 'logged("options", { with: logged("attributes", { type: "text" }) })';

// ---------------------------------------------------------------------------------------------------------
// Generated loader bindings
// ---------------------------------------------------------------------------------------------------------

/** The classes of generated text that a load writes into an extension's source, each by its producer. */
export const HYGIENE_CLASSES = [
	"ES require holder",
	"ES require forwarder",
	"Graph helper access",
	"Runtime-options helper",
	"Builtin adapter locals",
	"CommonJS helper environment",
	"Metadata and computed-import temporaries",
] as const;
export type HygieneClass = (typeof HYGIENE_CLASSES)[number];

/** The short name of each class in row names. */
export const HYGIENE_CLASS_KEYS: Readonly<Record<HygieneClass, string>> = {
	"ES require holder": "holder",
	"ES require forwarder": "forwarder",
	"Graph helper access": "helper",
	"Runtime-options helper": "options",
	"Builtin adapter locals": "adapter",
	"CommonJS helper environment": "environment",
	"Metadata and computed-import temporaries": "metadata",
};

/** The case every class has: a user declaration that a generated binding or intrinsic read would capture. */
export const COLLIDING_DECLARATION = "colliding declaration";

/** The cases that each class's rows must cover. */
export const HYGIENE_PLAN: Readonly<Record<HygieneClass, readonly string[]>> = {
	"ES require holder": [
		COLLIDING_DECLARATION,
		"lexical declaration",
		"import declaration",
		"var declaration",
		"function declaration",
		"escaped spelling",
		"nested free use",
		"graph require owns its context",
	],
	"ES require forwarder": [
		COLLIDING_DECLARATION,
		"original declaration",
		"shadowing",
		"no lexical require where native adds none",
	],
	"Graph helper access": [
		COLLIDING_DECLARATION,
		"createRequire branch",
		"module branch",
		"getBuiltinModule branch",
		"computed-import branch",
		"module binding named globalThis",
		"parameter binding named globalThis",
		"nested free name",
		"escaped free name",
		"owner unchanged",
		"native outside target unchanged",
	],
	"Runtime-options helper": [
		COLLIDING_DECLARATION,
		"local globalThis",
		"nested globalThis",
		"getters read once in native order",
	],
	"Builtin adapter locals": [
		COLLIDING_DECLARATION,
		"adapter outside user scope",
		"builtin identity and export layout unchanged",
	],
	"CommonJS helper environment": [
		COLLIDING_DECLARATION,
		"native parameter spellings",
		"this",
		"strict directive",
		"five or six arguments",
		"sixth argument",
		"native declaration errors",
		"source URL",
		"cycles",
	],
	"Metadata and computed-import temporaries": [
		COLLIDING_DECLARATION,
		"hasImportMeta forms",
		"helper-like declared names",
		"helper-like free names",
	],
};

export interface HygieneCase {
	/** `collision`: a user binding that generated text must not capture; `guard`: native behaviour hygiene keeps. */
	readonly kind: "collision" | "guard";
	/** The class's cases that this row covers ({@link HYGIENE_PLAN}). */
	readonly covers: readonly string[];
	readonly title: string;
	/** A process-wide global that the fixture assigns as sloppy code may, which the row restores. */
	readonly overwrites?: string;
	/** `b.cjs` logs its evaluations, and the row checks that the module's own reach gets the load's record. */
	readonly ownsB?: boolean;
	/** The fixture's files beside its manifest; the entry is `e.mjs`. */
	files(logKey: string): Readonly<Record<string, string>>;
}

export const HYGIENE_CASES: Readonly<Record<HygieneClass, Readonly<Record<string, HygieneCase>>>> = {
	"ES require holder": {
		lexical: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "lexical declaration"],
			title: "a top-level let of the require holder's name keeps native's binding and the module's own require",
			files: key => ({
				"e.mjs": `let __ompLegacyPiRequire = "mine";\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire, b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		import: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "import declaration"],
			title: "an import binding of the require holder's name keeps native's binding and the module's own require",
			files: key => ({
				"e.mjs": `import { mine as __ompLegacyPiRequire } from "./m.mjs";\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire, b: b.marker }")}`,
				"m.mjs": 'export const mine = "mine";\n',
				"b.cjs": B_SOURCE,
			}),
		},
		var: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "var declaration"],
			title: "a top-level var of the require holder's name keeps native's binding and the module's own require",
			files: key => ({
				"e.mjs": `var __ompLegacyPiRequire = "mine";\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire, b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		function: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "function declaration"],
			title: "a top-level function of the require holder's name keeps native's binding and the module's own require",
			files: key => ({
				"e.mjs": `function __ompLegacyPiRequire() {\n\treturn "mine";\n}\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire(), b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		escaped: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "escaped spelling"],
			title: "an escaped spelling of the require holder's name keeps native's binding and the module's own require",
			files: key => ({
				"e.mjs": `let \\u005f_ompLegacyPiRequire = "mine";\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire, b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"nested-declaration": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "lexical declaration"],
			title: "a nested let of the require holder's name leaves the module's own require in that function native's",
			files: key => ({
				"e.mjs": `function read() {\n\tlet __ompLegacyPiRequire = 0;\n\treturn import.meta.require("./b.cjs").marker;\n}\n${KEY_EXPORT}${report(logOf(key), "{ b: read() }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"nested-free": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "nested free use"],
			title: "a nested free use of the require holder's name sees no binding, as native",
			files: key => ({
				"e.mjs": `const kind = (() => typeof __ompLegacyPiRequire)();\nconst b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ kind, b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		owner: {
			kind: "guard",
			covers: ["graph require owns its context"],
			title: "the module's own require keeps native's value and gets the load's record",
			ownsB: true,
			files: key => ({
				"e.mjs": `const b = import.meta.require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ b: b.marker }")}`,
				"b.cjs": loggedB(logOf(key)),
			}),
		},
	},
	"ES require forwarder": {
		"shadowed-holder": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "shadowing"],
			title: "a top-level var of the require holder's name keeps the module's lexical require native's",
			files: key => ({
				"e.mjs": `var __ompLegacyPiRequire = "mine";\nconst b = require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ own: __ompLegacyPiRequire, b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		declared: {
			kind: "guard",
			covers: ["original declaration"],
			title: "a module that declares its own require keeps that declaration, as native",
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst b = require("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ b: b.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		parameter: {
			kind: "guard",
			covers: ["shadowing"],
			title: "a parameter named require keeps the value its caller passes, as native",
			files: key => ({
				"e.mjs": `const read = (require) => require("./b.cjs").marker;\n${KEY_EXPORT}${report(logOf(key), "{ b: read(import.meta.require) }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		typeof: {
			kind: "guard",
			covers: ["no lexical require where native adds none"],
			title: "a typeof-only reach of require sees native's binding",
			files: key => ({
				"e.mjs": `const kind = typeof require;\n${KEY_EXPORT}${report(logOf(key), "{ kind }")}`,
			}),
		},
	},
	"Graph helper access": {
		"create-require-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "createRequire branch", "parameter binding named globalThis"],
			title: "a parameter named globalThis keeps a createRequire call in its function native's",
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nconst read = (globalThis) => createRequire(import.meta.url)("./b.cjs").marker;\n${KEY_EXPORT}${report(logOf(key), "{ b: read({}) }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"module-value-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "module branch", "parameter binding named globalThis"],
			title: "a parameter named globalThis keeps a node:module value passed in its function native's",
			files: key => ({
				"e.mjs": `import nodeModule from "node:module";\nconst use = (m) => m.createRequire(import.meta.url)("./b.cjs").marker;\nconst read = (globalThis) => use(nodeModule);\n${KEY_EXPORT}${report(logOf(key), "{ b: read({}) }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"builtin-getter-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "getBuiltinModule branch", "parameter binding named globalThis"],
			title: "a parameter named globalThis keeps a getBuiltinModule call in its function native's",
			files: key => ({
				"e.mjs": `const read = (globalThis) => process.getBuiltinModule("node:module").createRequire(import.meta.url)("./b.cjs").marker;\n${KEY_EXPORT}${report(logOf(key), "{ b: read({}) }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"computed-import-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "computed-import branch", "parameter binding named globalThis"],
			title: "a parameter named globalThis keeps a computed import in its function native's",
			files: key => ({
				"e.mjs": `const read = (globalThis, name) => import(name);\nconst b = await read({}, ["./b", "cjs"].join("."));\n${KEY_EXPORT}${report(logOf(key), "{ b: b.default.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"module-binding": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "module binding named globalThis"],
			title: "a top-level const named globalThis loads with native's binding",
			files: key => ({
				"e.mjs": `const globalThis = { marker: "mine" };\n${KEY_EXPORT}${report(globalObjectLogOf(key), "{ own: globalThis.marker }")}`,
			}),
		},
		"import-binding": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "module binding named globalThis"],
			title: "an import binding named globalThis loads with native's binding",
			files: key => ({
				"e.mjs": `import { box as globalThis } from "./m.mjs";\n${KEY_EXPORT}${report(globalObjectLogOf(key), "{ own: globalThis.marker }")}`,
				"m.mjs": 'export const box = { marker: "m.mjs" };\n',
			}),
		},
		"escaped-binding": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "module binding named globalThis", "escaped free name"],
			title: "an escaped spelling of a top-level const named globalThis loads with native's binding",
			files: key => ({
				"e.mjs": `const glob\\u0061lThis = { marker: "mine" };\n${KEY_EXPORT}${report(globalObjectLogOf(key), "{ own: globalThis.marker }")}`,
			}),
		},
		"nested-var": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "nested free name"],
			title: "a nested var named globalThis keeps a createRequire call in its function native's",
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nfunction read() {\n\tvar globalThis = {};\n\treturn createRequire(import.meta.url)("./b.cjs").marker;\n}\n${KEY_EXPORT}${report(logOf(key), "{ b: read() }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		"nested-escaped-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "nested free name", "escaped free name"],
			title: "an escaped parameter named globalThis keeps a createRequire call in its function native's",
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nconst read = (glob\\u0061lThis) => createRequire(import.meta.url)("./b.cjs").marker;\n${KEY_EXPORT}${report(logOf(key), "{ b: read({}) }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
		owner: {
			kind: "guard",
			covers: ["owner unchanged"],
			title: "a createRequire call of the module's own location keeps native's value and gets the load's record",
			ownsB: true,
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nconst b = createRequire(import.meta.url)("./b.cjs");\n${KEY_EXPORT}${report(logOf(key), "{ b: b.marker }")}`,
				"b.cjs": loggedB(logOf(key)),
			}),
		},
		"native-outside": {
			kind: "guard",
			covers: ["native outside target unchanged"],
			title: "a builtin that a bound createRequire returns is native's builtin",
			files: key => ({
				"e.mjs": `import { createRequire } from "node:module";\nconst path = createRequire(import.meta.url)("node:path");\n${KEY_EXPORT}${report(logOf(key), '{ samePath: path === process.getBuiltinModule("node:path") }')}`,
			}),
		},
	},
	"Runtime-options helper": {
		parameter: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "local globalThis"],
			title: "a parameter named globalThis keeps an import with run-time options in its function native's",
			files: key => ({
				"e.mjs": `const read = (globalThis, options) => import("./notes.txt", options);\nconst notes = await read({}, { with: { type: "text" } });\n${KEY_EXPORT}${report(logOf(key), "{ text: notes.default }")}`,
				"notes.txt": NOTES_SOURCE,
			}),
		},
		nested: {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "nested globalThis"],
			title: "a nested const named globalThis keeps an import with run-time options in its function native's",
			files: key => ({
				"e.mjs": `function read(options) {\n\tconst globalThis = {};\n\treturn import("./notes.txt", options);\n}\nconst notes = await read({ with: { type: "text" } });\n${KEY_EXPORT}${report(logOf(key), "{ text: notes.default }")}`,
				"notes.txt": NOTES_SOURCE,
			}),
		},
		"parameter-reads": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "local globalThis", "getters read once in native order"],
			title: "a logging parameter named globalThis sees no read, and the options are read as native reads them",
			files: key => ({
				"e.mjs": [
					LOGGED_OPTIONS,
					'const parameter = new Proxy({}, { get(target, name) { reads.push("parameter.get:" + String(name)); return undefined; } });',
					'const read = (globalThis, options) => import("./notes.txt", options);',
					"let text;",
					"try {",
					`\ttext = (await read(parameter, ${LOGGED_TEXT_OPTIONS})).default;`,
					"} catch (error) {",
					'\ttext = "throws " + (error?.constructor?.name ?? typeof error);',
					"}",
					`${KEY_EXPORT}${report(logOf(key), "{ reads, text }")}`,
				].join("\n"),
				"notes.txt": NOTES_SOURCE,
			}),
		},
		reads: {
			kind: "guard",
			covers: ["getters read once in native order"],
			title: "an import with run-time options reads each option once, in native's order",
			files: key => ({
				"e.mjs": [
					LOGGED_OPTIONS,
					'const read = (options) => import("./notes.txt", options);',
					`const text = (await read(${LOGGED_TEXT_OPTIONS})).default;`,
					`${KEY_EXPORT}${report(logOf(key), "{ reads, text }")}`,
				].join("\n"),
				"notes.txt": NOTES_SOURCE,
			}),
		},
	},
	"Builtin adapter locals": {
		"sloppy-global": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "adapter outside user scope"],
			title: "a sloppy CommonJS assignment of the node:module binder's global name leaves a later node:module import native's",
			overwrites: "__ompLegacyPiBindNodeModule",
			files: key => ({
				"e.mjs": `import "./a.cjs";\nconst m = await import("node:module");\n${KEY_EXPORT}${report(logOf(key), "{ createRequire: typeof m.createRequire }")}`,
				"a.cjs": '__ompLegacyPiBindNodeModule = undefined;\nmodule.exports = { marker: "a.cjs" };\n',
			}),
		},
		"user-locals": {
			kind: "guard",
			covers: ["adapter outside user scope"],
			title: "user locals named like the adapter's locals keep their values beside a node:module import",
			files: key => ({
				"e.mjs": `import * as m from "node:module";\nconst nativeModule = "mine";\nconst bound = "mine";\n${KEY_EXPORT}${report(logOf(key), "{ own: [nativeModule, bound], createRequire: typeof m.createRequire, module: typeof m.Module }")}`,
			}),
		},
		layout: {
			kind: "guard",
			covers: ["builtin identity and export layout unchanged"],
			title: "a node:module namespace has native's export names and builtin identities",
			files: key => ({
				"e.mjs": `import * as m from "node:module";\n${KEY_EXPORT}${report(logOf(key), '{ names: Object.keys(m).sort(), sameBuiltins: m.builtinModules === process.getBuiltinModule("node:module").builtinModules }')}`,
			}),
		},
	},
	"CommonJS helper environment": {
		"parameter-globalthis": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION],
			title: "a CommonJS parameter named globalThis keeps a createRequire call in its function native's",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					'function load(globalThis) {\n\treturn require("node:module").createRequire(__filename)("./dep.cjs").marker;\n}\nmodule.exports = { dep: load({}) };\n',
				"sub/dep.cjs": DEP_SOURCE,
			}),
		},
		"hoisted-var": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION],
			title: "a hoisted CommonJS var named globalThis keeps a createRequire call in the body native's",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					'module.exports = { dep: require("node:module").createRequire(__filename)("./dep.cjs").marker };\nvar globalThis = { marker: "mine" };\n',
				"sub/dep.cjs": DEP_SOURCE,
			}),
		},
		parameters: {
			kind: "guard",
			covers: ["native parameter spellings", "this", "five or six arguments"],
			title: "a CommonJS body sees native's wrapper parameters, receiver and argument count",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					"module.exports = {\n\tnames: [typeof exports, typeof require, typeof module, typeof __filename, typeof __dirname],\n\tcount: arguments.length,\n\tthisIsExports: this === module.exports,\n};\n",
			}),
		},
		strict: {
			kind: "guard",
			covers: ["strict directive"],
			title: "a CommonJS body with a strict directive runs strict, as native",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					'"use strict";\nmodule.exports = { strict: (function () {\n\treturn this === undefined;\n})() };\n',
			}),
		},
		"six-arguments": {
			kind: "guard",
			covers: ["five or six arguments", "sixth argument"],
			title: "a CommonJS body that reads import.meta gets native's six arguments, the sixth its import.meta",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					"module.exports = { count: arguments.length, sixth: arguments[5] === import.meta, url: typeof import.meta.url };\n",
			}),
		},
		"declaration-error": {
			kind: "guard",
			covers: ["native declaration errors"],
			title: "a CommonJS let that redeclares a wrapper parameter fails as native",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs": 'let exports = {};\nmodule.exports = { marker: "c.cjs" };\n',
			}),
		},
		"source-url": {
			kind: "guard",
			covers: ["source URL"],
			title: "a CommonJS stack names the file, as native",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs": 'module.exports = { namesFile: String(new Error("probe").stack).includes(__filename) };\n',
			}),
		},
		cycle: {
			kind: "guard",
			covers: ["cycles"],
			title: "a CommonJS cycle gives native's partial exports",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "{ early: c.early, seen: c.seen, late: c.late }"),
				"sub/c.cjs":
					'exports.early = "c";\nconst d = require("./d.cjs");\nexports.seen = d.seen;\nexports.late = "c";\n',
				"sub/d.cjs": 'const c = require("./c.cjs");\nexports.seen = Object.keys(c);\n',
			}),
		},
	},
	"Metadata and computed-import temporaries": {
		"cjs-computed-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "helper-like declared names"],
			title: "a CommonJS parameter named globalThis keeps a computed import in its function native's",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "{ dep: await c() }"),
				"sub/c.cjs":
					'function read(globalThis, name) {\n\treturn import(name);\n}\nmodule.exports = async () => (await read({}, ["./dep", "cjs"].join("."))).default.marker;\n',
				"sub/dep.cjs": DEP_SOURCE,
			}),
		},
		"free-helper-name": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "helper-like free names"],
			title: "a sloppy CommonJS assignment of the computed-import helper's global name leaves the file's computed import native's",
			overwrites: "__ompLegacyPiImportComputed",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "{ dep: await c() }"),
				"sub/c.cjs":
					'__ompLegacyPiImportComputed = undefined;\nmodule.exports = async () => (await import(["./dep", "cjs"].join("."))).default.marker;\n',
				"sub/dep.cjs": DEP_SOURCE,
			}),
		},
		"nested-module-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "helper-like declared names"],
			title: "nested parameters named module and require give import.meta.main native's value",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					"function main(module, require) {\n\treturn import.meta.main;\n}\nconst fake = {};\nmodule.exports = { nested: main(fake, { main: fake }), top: import.meta.main };\n",
			}),
		},
		"nested-meta-parameter": {
			kind: "collision",
			covers: [COLLIDING_DECLARATION, "helper-like declared names"],
			title: "a nested parameter named like the import.meta parameter gives import.meta native's value",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					"function url($Bun_import_meta) {\n\treturn typeof import.meta.url;\n}\nmodule.exports = { nested: url(0), top: typeof import.meta.url };\n",
			}),
		},
		"meta-forms": {
			kind: "guard",
			covers: ["hasImportMeta forms"],
			title: "a CommonJS body's import.meta forms give native's values",
			files: key => ({
				"e.mjs": cjsEntry(logOf(key), "c"),
				"sub/c.cjs":
					"module.exports = { url: typeof import.meta.url, main: import.meta.main, notMain: !import.meta.main, count: arguments.length };\n",
			}),
		},
		"temporary-names": {
			kind: "guard",
			covers: ["helper-like declared names"],
			title: "module bindings named like the computed-import temporaries reach the import as native",
			files: key => ({
				"e.mjs": `const specifier = "./b.cjs";\nconst options = undefined;\nconst read = () => import(specifier, options);\nconst b = await read();\n${KEY_EXPORT}${report(logOf(key), "{ b: b.default.marker }")}`,
				"b.cjs": B_SOURCE,
			}),
		},
	},
};

/**
 * How a membership fixture shows that a producer wrote generated text into one of its functions. `swap`: the
 * printed probe differs from its printed control once the control's `swap` spelling reads as `trigger`; the
 * control differs from the probe only by that spelling, which no producer reacts to. `generated`: the module's
 * lexical `require` is a function written in source, not Bun's native one.
 */
export type MembershipSignal =
	| {
			readonly kind: "swap";
			readonly probe: string;
			readonly control: string;
			readonly trigger: string;
			readonly swap: string;
	  }
	| { readonly kind: "generated"; readonly probe: string };

export interface HygieneMembership {
	/** The fixture's files beside its manifest; the entry is `e.mjs`, which exports every probe and control. */
	readonly files: Readonly<Record<string, string>>;
	readonly signals: readonly MembershipSignal[];
}

const CJS_PROBES =
	'import c from "./sub/c.cjs";\nexport const probe = c.probe;\nexport const control = c.control;\nexport const metaProbe = c.metaProbe;\nexport const metaControl = c.metaControl;\n';

export const HYGIENE_MEMBERSHIP: Readonly<Record<HygieneClass, HygieneMembership>> = {
	"ES require holder": {
		files: {
			"e.mjs":
				'export const probe = () => import.meta.require("./b.cjs");\nexport const control = () => import.meta.requirx("./b.cjs");\n',
			"b.cjs": B_SOURCE,
		},
		signals: [
			{
				kind: "swap",
				probe: "probe",
				control: "control",
				trigger: "import.meta.require(",
				swap: "import.meta.requirx(",
			},
		],
	},
	"ES require forwarder": {
		files: { "e.mjs": "export const probe = require;\n" },
		signals: [{ kind: "generated", probe: "probe" }],
	},
	"Graph helper access": {
		files: {
			"e.mjs":
				'import { createRequire } from "node:module";\nexport const probe = () => createRequire(import.meta.url);\nexport const control = () => createRequirx(import.meta.url);\n',
		},
		signals: [
			{ kind: "swap", probe: "probe", control: "control", trigger: "createRequire(", swap: "createRequirx(" },
		],
	},
	"Runtime-options helper": {
		files: {
			"e.mjs":
				'export const probe = (options) => import("./notes.txt", options);\nexport const control = (options) => imporx("./notes.txt", options);\n',
			"notes.txt": NOTES_SOURCE,
		},
		signals: [{ kind: "swap", probe: "probe", control: "control", trigger: "import(", swap: "imporx(" }],
	},
	"Builtin adapter locals": {
		files: {
			"e.mjs":
				'export const probe = () => import("node:module");\nexport const control = () => imporx("node:module");\n',
		},
		signals: [{ kind: "swap", probe: "probe", control: "control", trigger: "import(", swap: "imporx(" }],
	},
	"CommonJS helper environment": {
		files: {
			"e.mjs": 'import c from "./sub/c.cjs";\nexport const probe = c.probe;\nexport const control = c.control;\n',
			"sub/c.cjs": 'exports.probe = () => require("./dep.cjs");\nexports.control = () => requirx("./dep.cjs");\n',
			"sub/dep.cjs": DEP_SOURCE,
		},
		signals: [{ kind: "swap", probe: "probe", control: "control", trigger: "require(", swap: "requirx(" }],
	},
	"Metadata and computed-import temporaries": {
		files: {
			"e.mjs": CJS_PROBES,
			"sub/c.cjs":
				"exports.probe = (name) => import(name);\nexports.control = (name) => imporx(name);\nexports.metaProbe = () => import.meta.main;\nexports.metaControl = () => import.meta.maix;\n",
		},
		signals: [
			{ kind: "swap", probe: "probe", control: "control", trigger: "import(", swap: "imporx(" },
			{ kind: "swap", probe: "metaProbe", control: "metaControl", trigger: ".main", swap: ".maix" },
		],
	},
};

// ---------------------------------------------------------------------------------------------------------
// CommonJS literal assets
// ---------------------------------------------------------------------------------------------------------

/** The cases that the CommonJS literal asset rows must cover. */
export const ASSET_PLAN = [
	"relative target",
	"#imports target",
	"absolute target",
	"file-URL target",
	"bare target",
	"JSON without attributes",
	"typed assets",
	"runtime options",
	"outside-native identity",
	"edited assets",
	"missing targets",
	"keyed errors",
	"decoys at the loader's base",
	"getter and evaluation order",
	"lazy rebuild",
	"literal module-field selection",
	"computed native selection",
	"exports-map exclusion",
] as const;

/** Every kind of exports-map exclusion that a literal import of a package subpath must keep, and its sensor. */
export const EXCLUSION_KINDS = ["null-exact", "null-pattern", "null-condition", "unlisted"] as const;

export type AssetKind = "reach" | "identity" | "edit" | "missing" | "decoy" | "order" | "lazy" | "root" | "exclusion";

export interface AssetMember {
	readonly kind: AssetKind;
	readonly covers: readonly string[];
	readonly title: string;
	/** What the literal `import()` of `sub/c.cjs` names; `decoy` is the row's own file name of a decoy member. */
	specifier(root: string, decoy: string): string;
	/** Source text of the import's options, if any. */
	readonly options?: string;
	/** The import is computed from the same specifier, for a native-selection control. */
	readonly computed?: boolean;
	/** The entry's own import of the same file, for identity and edit members. */
	esSpecifier?(root: string): string;
	/** The asset that an edit member edits, relative to the root, and its text after the edit. */
	readonly edit?: { readonly file: string; readonly text: string; readonly value: unknown };
	/** The value native gives, which a setup check requires. */
	readonly nativeValue?: unknown;
	/** The value the loader keeps where it differs from native by a retained rule. */
	readonly retainedValue?: unknown;
	/** The exclusion kind of an exclusion member, or `control` for its wildcard sensor. */
	readonly exclusion?: (typeof EXCLUSION_KINDS)[number] | "control";
	/** What an order member's options do: log every step and read (`steps`), or throw from a getter (`sentinel`). */
	readonly order?: "steps" | "sentinel";
}

export const DATA_VALUE = { value: "data v1" };
export const DATA_EDITED = { value: "data v2" };
export const NOTES_EDITED = "notes v2\n";
export const PACKAGE_DATA_VALUE = { value: "assetpkg data v1" };
export const PACKAGE_NOTES = "assetpkg notes v1\n";
const MAIN_VALUE = { value: "main.json" };
const MODULE_VALUE = { value: "module.mjs" };
const EXTENSION_MAIN_VALUE = { value: "extroot main.json" };
const DIRECTORY_MAIN_VALUE = { value: "dirroot lib/index.json" };
const INDEX_VALUE = { value: "indexroot index.json" };

/** The places a literal import names a non-source file by, and how it reads the file; every pair is a member. */
export const ASSET_TARGET_NAMES = ["relative", "imports", "absolute", "file-url", "bare"] as const;
export const ASSET_READING_NAMES = ["json-plain", "json-typed", "text-typed", "runtime-text"] as const;
type AssetTarget = (typeof ASSET_TARGET_NAMES)[number];
type AssetFile = "data.json" | "notes.txt" | "missing.json";
const ASSET_TARGETS: Readonly<
	Record<AssetTarget, { readonly covers: string; specifier(root: string, file: AssetFile): string }>
> = {
	relative: { covers: "relative target", specifier: (_, file) => `./${file}` },
	imports: { covers: "#imports target", specifier: (_, file) => `#${file.slice(0, file.indexOf("."))}` },
	absolute: { covers: "absolute target", specifier: (root, file) => `${root}/sub/${file}` },
	"file-url": { covers: "file-URL target", specifier: (root, file) => new URL(`file://${root}/sub/${file}`).href },
	bare: { covers: "bare target", specifier: (_, file) => `assetpkg/${file}` },
};
const ASSET_READINGS: Readonly<
	Record<
		(typeof ASSET_READING_NAMES)[number],
		{ readonly covers: string; readonly file: AssetFile; readonly options?: string }
	>
> = {
	"json-plain": { covers: "JSON without attributes", file: "data.json" },
	"json-typed": { covers: "typed assets", file: "data.json", options: '{ with: { type: "json" } }' },
	"text-typed": { covers: "typed assets", file: "notes.txt", options: '{ with: { type: "text" } }' },
	"runtime-text": { covers: "runtime options", file: "notes.txt", options: `JSON.parse('{"with":{"type":"text"}}')` },
};

function reachMembers(): Record<string, AssetMember> {
	const members: Record<string, AssetMember> = {};
	for (const target of ASSET_TARGET_NAMES)
		for (const reading of ASSET_READING_NAMES) {
			const place = ASSET_TARGETS[target];
			const read = ASSET_READINGS[reading];
			members[`${target}.${reading}`] = {
				kind: "reach",
				covers: [place.covers, read.covers],
				title: `a literal import of a ${target} non-source target as ${reading} from a nested CommonJS file gives native's value`,
				specifier: root => place.specifier(root, read.file),
				...(read.options === undefined ? {} : { options: read.options }),
			};
		}
	return members;
}

function missingMember(target: AssetTarget, options?: string): AssetMember {
	const place = ASSET_TARGETS[target];
	const bare = target === "bare";
	return {
		kind: "missing",
		covers: [place.covers, "missing targets", "keyed errors"],
		title: `a literal import of a missing ${target} target from a nested CommonJS file gives native's error, which names the file as native names it`,
		specifier: root => (bare ? "nopkg/data.json" : place.specifier(root, "missing.json")),
		...(options === undefined ? {} : { options }),
	};
}

export const ASSET_MEMBERS: Readonly<Record<string, AssetMember>> = {
	...reachMembers(),
	"identity.relative-json": {
		kind: "identity",
		covers: ["relative target", "JSON without attributes", "outside-native identity"],
		title: "two literal imports of a relative JSON file from a nested CommonJS file and the entry's import of it share native's one module",
		specifier: () => "./data.json",
		esSpecifier: () => "./sub/data.json",
	},
	"identity.absolute-json": {
		kind: "identity",
		covers: ["absolute target", "JSON without attributes", "outside-native identity"],
		title: "two literal imports of an absolute JSON path from a nested CommonJS file and the entry's import of it share native's one module",
		specifier: root => `${root}/sub/data.json`,
		esSpecifier: root => `${root}/sub/data.json`,
	},
	"identity.absolute-text": {
		kind: "identity",
		covers: ["absolute target", "typed assets", "outside-native identity"],
		title: "two literal text imports of an absolute path from a nested CommonJS file and the entry's text import of it share native's one module",
		specifier: root => `${root}/sub/notes.txt`,
		options: '{ with: { type: "text" } }',
		esSpecifier: root => `${root}/sub/notes.txt`,
	},
	"edit.relative-json": {
		kind: "edit",
		covers: ["relative target", "JSON without attributes", "edited assets"],
		title: "a literal import of a relative JSON file from a nested CommonJS file reads what the entry's import of it reads in each load across an edit",
		specifier: () => "./data.json",
		esSpecifier: () => "./sub/data.json",
		edit: { file: "sub/data.json", text: `${JSON.stringify(DATA_EDITED)}\n`, value: DATA_EDITED },
	},
	"edit.relative-text": {
		kind: "edit",
		covers: ["relative target", "typed assets", "edited assets"],
		title: "a literal text import of a relative file from a nested CommonJS file reads what the entry's text import of it reads in each load across an edit",
		specifier: () => "./notes.txt",
		options: '{ with: { type: "text" } }',
		esSpecifier: () => "./sub/notes.txt",
		edit: { file: "sub/notes.txt", text: NOTES_EDITED, value: NOTES_EDITED },
	},
	"edit.absolute-json-typed": {
		kind: "edit",
		covers: ["absolute target", "typed assets", "edited assets"],
		title: "a literal json import of an absolute path from a nested CommonJS file reads what the entry's json import of it reads in each load across an edit",
		specifier: root => `${root}/sub/data.json`,
		options: '{ with: { type: "json" } }',
		esSpecifier: root => `${root}/sub/data.json`,
		edit: { file: "sub/data.json", text: `${JSON.stringify(DATA_EDITED)}\n`, value: DATA_EDITED },
	},
	"missing.relative": missingMember("relative"),
	"missing.relative-typed": missingMember("relative", '{ with: { type: "json" } }'),
	"missing.relative-invalid-options": {
		kind: "missing",
		covers: ["relative target", "missing targets"],
		title: "a literal import with invalid options of a missing relative file from a nested CommonJS file gives native's TypeError",
		specifier: () => "./missing.json",
		options: "{ with: 5 }",
	},
	"missing.imports": missingMember("imports"),
	"missing.absolute": missingMember("absolute"),
	"missing.file-url": missingMember("file-url"),
	"missing.bare": missingMember("bare"),
	"decoy.json": {
		kind: "decoy",
		covers: ["relative target", "JSON without attributes", "decoys at the loader's base"],
		title: "a literal import of a relative JSON file from a nested CommonJS file loads the file beside it, not a same-named file beside the loader",
		specifier: (_, decoy) => `./${decoy}.json`,
	},
	"decoy.text": {
		kind: "decoy",
		covers: ["relative target", "typed assets", "decoys at the loader's base"],
		title: "a literal text import of a relative file from a nested CommonJS file loads the file beside it, not a same-named file beside the loader",
		specifier: (_, decoy) => `./${decoy}.txt`,
		options: '{ with: { type: "text" } }',
	},
	"decoy.runtime-text": {
		kind: "decoy",
		covers: ["relative target", "runtime options", "decoys at the loader's base"],
		title: "a literal import with run-time text options of a relative file from a nested CommonJS file loads the file beside it, not a same-named file beside the loader",
		specifier: (_, decoy) => `./${decoy}.txt`,
		options: `JSON.parse('{"with":{"type":"text"}}')`,
	},
	"order.runtime": {
		kind: "order",
		covers: ["relative target", "runtime options", "getter and evaluation order"],
		title: "a literal import with logged run-time options from a nested CommonJS file evaluates and reads them in native's order and gives native's value",
		specifier: () => "./notes.txt",
		order: "steps",
	},
	"order.sentinel": {
		kind: "order",
		covers: ["relative target", "runtime options", "getter and evaluation order"],
		title: "a literal import whose options getter throws from a nested CommonJS file rejects with that value, as native",
		specifier: () => "./notes.txt",
		order: "sentinel",
	},
	"lazy.relative-json": {
		kind: "lazy",
		covers: ["relative target", "JSON without attributes", "lazy rebuild"],
		title: "a literal import of a relative JSON file from a nested CommonJS file first reached after the load settles gives native's value",
		specifier: () => "./data.json",
	},
	"lazy.runtime-text": {
		kind: "lazy",
		covers: ["relative target", "runtime options", "lazy rebuild"],
		title: "a literal import with run-time text options of a relative file from a nested CommonJS file first reached after the load settles gives native's value",
		specifier: () => "./notes.txt",
		options: `JSON.parse('{"with":{"type":"text"}}')`,
	},
	"root.json-literal": {
		kind: "root",
		covers: ["bare target", "literal module-field selection"],
		title: "a literal import of a package root whose module and main are JSON files from a nested CommonJS file gives native's main",
		specifier: () => "jsonroot",
		nativeValue: MAIN_VALUE,
	},
	"root.json-computed": {
		kind: "root",
		covers: ["bare target", "computed native selection"],
		title: "a computed import of a package root whose module and main are JSON files from a nested CommonJS file gives native's main",
		specifier: () => "jsonroot",
		computed: true,
		nativeValue: MAIN_VALUE,
	},
	"root.mixed-literal": {
		kind: "root",
		covers: ["bare target", "literal module-field selection"],
		title: "a literal import of a package root whose module is a source file and whose main is JSON from a nested CommonJS file keeps the loader's module selection",
		specifier: () => "mixedroot",
		nativeValue: MAIN_VALUE,
		retainedValue: MODULE_VALUE,
	},
	"root.mixed-computed": {
		kind: "root",
		covers: ["bare target", "computed native selection"],
		title: "a computed import of a package root whose module is a source file and whose main is JSON from a nested CommonJS file gives native's main",
		specifier: () => "mixedroot",
		computed: true,
		nativeValue: MAIN_VALUE,
	},
	"root.extension-computed": {
		kind: "root",
		covers: ["bare target", "computed native selection"],
		title: "a computed import of a package root whose module is a source file and whose main names a JSON file without its extension from a nested CommonJS file gives native's main",
		specifier: () => "extroot",
		computed: true,
		nativeValue: EXTENSION_MAIN_VALUE,
	},
	"root.directory-computed": {
		kind: "root",
		covers: ["bare target", "computed native selection"],
		title: "a computed import of a package root whose module is a source file and whose main is a directory with a JSON index from a nested CommonJS file gives native's main",
		specifier: () => "dirroot",
		computed: true,
		nativeValue: DIRECTORY_MAIN_VALUE,
	},
	"root.index-computed": {
		kind: "root",
		covers: ["bare target", "computed native selection"],
		title: "a computed import of a package root whose module is a source file, with no main and a JSON index, from a nested CommonJS file gives native's index",
		specifier: () => "indexroot",
		computed: true,
		nativeValue: INDEX_VALUE,
	},
	"root.mjs-main-computed": {
		kind: "missing",
		covers: ["bare target", "computed native selection", "missing targets", "keyed errors"],
		title: "a computed import of a package root with no module whose main only a .mjs file completes from a nested CommonJS file gives native's error, which names the file as native names it",
		specifier: () => "mjsroot",
		computed: true,
	},
	"exclusion.null-exact": {
		kind: "exclusion",
		covers: ["bare target", "exports-map exclusion"],
		title: "a literal import of a package subpath that the exports map sets to null from a nested CommonJS file gives native's refusal",
		specifier: () => "assetpkg/hidden.json",
		exclusion: "null-exact",
	},
	"exclusion.null-pattern": {
		kind: "exclusion",
		covers: ["bare target", "exports-map exclusion"],
		title: "a literal import of a package subpath that a null exports pattern excludes below a broader pattern from a nested CommonJS file gives native's refusal",
		specifier: () => "patternpkg/private/secret.json",
		exclusion: "null-pattern",
	},
	"exclusion.null-condition": {
		kind: "exclusion",
		covers: ["bare target", "exports-map exclusion"],
		title: "a literal import of a package subpath whose import and require conditions are null ahead of a default from a nested CommonJS file gives native's refusal",
		specifier: () => "assetpkg/cond.json",
		exclusion: "null-condition",
	},
	"exclusion.unlisted": {
		kind: "exclusion",
		covers: ["bare target", "exports-map exclusion"],
		title: "a literal import of a package subpath that the exports map does not list from a nested CommonJS file gives native's refusal",
		specifier: () => "assetpkg/unlisted.json",
		exclusion: "unlisted",
	},
	"exclusion.pattern-control": {
		kind: "exclusion",
		covers: ["bare target", "exports-map exclusion"],
		title: "a literal import of a package subpath that a broader exports pattern exports from a nested CommonJS file gives native's value",
		specifier: () => "patternpkg/data.json",
		exclusion: "control",
		nativeValue: PACKAGE_DATA_VALUE,
	},
};

/** The physical layout every CommonJS literal asset fixture shares, beside its manifest, `sub/c.cjs` and entry. */
export const ASSET_LAYOUT: Readonly<Record<string, string>> = {
	"sub/data.json": `${JSON.stringify(DATA_VALUE)}\n`,
	"sub/notes.txt": NOTES_SOURCE,
	"node_modules/assetpkg/package.json": JSON.stringify({
		name: "assetpkg",
		version: "1.0.0",
		exports: {
			"./data.json": "./data.json",
			"./notes.txt": "./notes.txt",
			"./hidden.json": null,
			"./cond.json": { import: null, require: null, default: "./cond.json" },
		},
	}),
	"node_modules/assetpkg/data.json": `${JSON.stringify(PACKAGE_DATA_VALUE)}\n`,
	"node_modules/assetpkg/notes.txt": PACKAGE_NOTES,
	"node_modules/assetpkg/hidden.json": '{"value":"hidden"}\n',
	"node_modules/assetpkg/cond.json": '{"value":"cond"}\n',
	"node_modules/assetpkg/unlisted.json": '{"value":"unlisted"}\n',
	"node_modules/patternpkg/package.json": JSON.stringify({
		name: "patternpkg",
		version: "1.0.0",
		exports: { "./*": "./*", "./private/*": null },
	}),
	"node_modules/patternpkg/data.json": `${JSON.stringify(PACKAGE_DATA_VALUE)}\n`,
	"node_modules/patternpkg/private/secret.json": '{"value":"secret"}\n',
	"node_modules/jsonroot/package.json": JSON.stringify({
		name: "jsonroot",
		version: "1.0.0",
		main: "./main.json",
		module: "./module.json",
	}),
	"node_modules/jsonroot/main.json": `${JSON.stringify(MAIN_VALUE)}\n`,
	"node_modules/jsonroot/module.json": '{"value":"module.json"}\n',
	"node_modules/mixedroot/package.json": JSON.stringify({
		name: "mixedroot",
		version: "1.0.0",
		main: "./main.json",
		module: "./module.mjs",
	}),
	"node_modules/mixedroot/main.json": `${JSON.stringify(MAIN_VALUE)}\n`,
	"node_modules/mixedroot/module.mjs": `export default ${JSON.stringify(MODULE_VALUE)};\n`,
	"node_modules/extroot/package.json": JSON.stringify({
		name: "extroot",
		version: "1.0.0",
		main: "./main",
		module: "./module.mjs",
	}),
	"node_modules/extroot/main.json": `${JSON.stringify(EXTENSION_MAIN_VALUE)}\n`,
	"node_modules/extroot/module.mjs": `export default ${JSON.stringify(MODULE_VALUE)};\n`,
	"node_modules/dirroot/package.json": JSON.stringify({
		name: "dirroot",
		version: "1.0.0",
		main: "./lib",
		module: "./module.mjs",
	}),
	"node_modules/dirroot/lib/index.json": `${JSON.stringify(DIRECTORY_MAIN_VALUE)}\n`,
	"node_modules/dirroot/module.mjs": `export default ${JSON.stringify(MODULE_VALUE)};\n`,
	"node_modules/indexroot/package.json": JSON.stringify({ name: "indexroot", version: "1.0.0", module: "./module.mjs" }),
	"node_modules/indexroot/index.json": `${JSON.stringify(INDEX_VALUE)}\n`,
	"node_modules/indexroot/module.mjs": `export default ${JSON.stringify(MODULE_VALUE)};\n`,
	"node_modules/mjsroot/package.json": JSON.stringify({ name: "mjsroot", version: "1.0.0", main: "./lib" }),
	"node_modules/mjsroot/lib.mjs": 'export default { value: "mjsroot lib.mjs" };\n',
};

/** The fixture manifest's import map, which the `#imports` targets name. */
export const ASSET_IMPORTS: Readonly<Record<string, string>> = {
	"#data": "./sub/data.json",
	"#notes": "./sub/notes.txt",
	"#missing": "./sub/missing.json",
};

/** The value a decoy row's file beside `sub/c.cjs` holds, and the one beside the loader holds. */
export const DECOY_VALUES = {
	json: { beside: { value: "beside the CommonJS file" }, loader: { value: "beside the loader" } },
	text: { beside: "beside the CommonJS file\n", loader: "beside the loader\n" },
} as const;

/** The outcome facts that `sub/c.cjs` returns for an error, which name the importing file by a root-free suffix. */
const ERROR_FACTS = [
	'outcome: "throws " + (error?.constructor?.name ?? typeof error)',
	"code: error?.code ?? null",
	'namesImporter: String(error?.message).includes("/sub/c.cjs")',
	"message: String(error?.message)",
	"stack: String(error?.stack)",
].join(", ");

/**
 * `sub/c.cjs` of a CommonJS literal asset member: `reach` runs the literal `import()` and returns its outcome,
 * and `namespace` returns its namespace, for an identity member.
 */
export function literalAssetModule(member: AssetMember, root: string, decoy: string): string {
	const specifier = member.specifier(root, decoy);
	const source = member.computed ? `${JSON.stringify(specifier.split("/"))}.join("/")` : JSON.stringify(specifier);
	const options = member.options === undefined ? "" : `, ${member.options}`;
	if (member.order === "sentinel") {
		return [
			"exports.reach = async () => {",
			"\tconst steps = [];",
			'\tconst sentinel = { token: "getter sentinel" };',
			'\tconst options = { get with() { steps.push("options.get:with"); throw sentinel; } };',
			"\ttry {",
			`\t\tawait import(${source}, options);`,
			'\t\treturn { outcome: "loaded", steps };',
			"\t} catch (rejection) {",
			'\t\treturn { outcome: "rejected", sameThrown: rejection === sentinel, steps };',
			"\t}",
			"};",
			"",
		].join("\n");
	}
	if (member.order === "steps") {
		return [
			"exports.reach = async () => {",
			LOGGED_OPTIONS.replaceAll("reads", "steps")
				.split("\n")
				.map(line => (line ? `\t${line}` : line))
				.join("\n"),
			`\tconst options = () => { steps.push("options"); return ${LOGGED_TEXT_OPTIONS}; };`,
			'\tsteps.push("before");',
			`\tconst pending = import(${source}, options());`,
			'\tsteps.push("called");',
			"\ttry {",
			"\t\tconst loaded = await pending;",
			'\t\tsteps.push("settled");',
			'\t\treturn { outcome: "loaded", value: loaded.default, steps };',
			"\t} catch (error) {",
			'\t\tsteps.push("rejected");',
			'\t\treturn { outcome: "throws " + (error?.constructor?.name ?? typeof error), code: error?.code ?? null, steps };',
			"\t}",
			"};",
			"",
		].join("\n");
	}
	return [
		"exports.reach = async () => {",
		"\ttry {",
		`\t\tconst loaded = await import(${source}${options});`,
		'\t\treturn { outcome: "loaded", value: loaded.default };',
		"\t} catch (error) {",
		`\t\treturn { ${ERROR_FACTS} };`,
		"\t}",
		"};",
		`exports.namespace = () => import(${source}${options});`,
		"",
	].join("\n");
}

/**
 * The ES entry of a CommonJS literal asset member. It logs its facts under `reaches`: eagerly for most kinds;
 * an edit member's `reach` and a lazy member's `later` are called by the row, or natively by `drive.mjs`.
 */
export function literalAssetEntry(member: AssetMember, root: string, logKey: string): string {
	const log = logOf(logKey);
	const push = (facts: string) => `${log}.events.push({ file: "reaches", phase: "complete", facts: ${facts} });`;
	const esImport = member.esSpecifier
		? `import(${JSON.stringify(member.esSpecifier(root))}${member.options === undefined ? "" : `, ${member.options}`})`
		: "";
	switch (member.kind) {
		case "identity":
			return [
				'import c from "./sub/c.cjs";',
				"const first = await c.namespace();",
				"const second = await c.namespace();",
				`const es = await ${esImport};`,
				push("{ sameCjs: first === second, sameEs: first === es, value: first.default }"),
				KEY_EXPORT,
			].join("\n");
		case "edit":
			return [
				'import c from "./sub/c.cjs";',
				"const esReach = async () => {",
				"\ttry {",
				`\t\tconst loaded = await ${esImport};`,
				'\t\treturn { outcome: "loaded", value: loaded.default };',
				"\t} catch (error) {",
				'\t\treturn { outcome: "throws " + (error?.constructor?.name ?? typeof error) };',
				"\t}",
				"};",
				"export const reach = async () => {",
				"\tconst facts = { cjs: await c.reach(), es: await esReach() };",
				`\t${push("facts")}`,
				"\treturn facts;",
				"};",
				KEY_EXPORT,
			].join("\n");
		case "lazy":
			return [
				"export const later = async () => {",
				'\tconst c = (await import("./sub/c.cjs")).default;',
				`\t${push("await c.reach()")}`,
				"};",
				KEY_EXPORT,
			].join("\n");
		default:
			return ['import c from "./sub/c.cjs";', push("await c.reach()"), KEY_EXPORT].join("\n");
	}
}

/** The native driver of an edit or lazy member: it imports the entry and calls what the row calls in a load. */
export function literalAssetDriver(member: AssetMember): string {
	return member.kind === "edit"
		? 'import { reach } from "./e.mjs";\nawait reach();\n'
		: 'import { later } from "./e.mjs";\nawait later();\n';
}

// ---------------------------------------------------------------------------------------------------------
// Erased TypeScript provenance
// ---------------------------------------------------------------------------------------------------------

/** The five TypeScript forms that wrap a value and erase to it. */
export const ERASED_FORMS = ["as", "satisfies", "non-null", "angle", "instantiation"] as const;
export type ErasedForm = (typeof ERASED_FORMS)[number];

/** Each form around `expression`, with `type` where the form spells one. */
export function erasedWrap(form: ErasedForm, expression: string, type: string): string {
	switch (form) {
		case "as":
			return `(${expression} as ${type})`;
		case "satisfies":
			return `(${expression} satisfies ${type})`;
		case "non-null":
			return `${expression}!`;
		case "angle":
			return `(<${type}>${expression})`;
		case "instantiation":
			return `(${expression}<object>)`;
	}
}

/** The cases that the erased provenance rows must cover. */
export const ERASED_PLAN = [
	"as",
	"satisfies",
	"non-null",
	"angle",
	"instantiation",
	"direct",
	"nested",
	"around process",
	"around getters",
	"around factories",
	"once-assigned aliases",
	"two load contexts with different known targets",
	"foreign native target control",
	"unrelated builtin control",
	"shadowing unchanged",
	"reassignment unchanged",
] as const;

export interface ErasedPosition {
	readonly covers: readonly string[];
	readonly title: string;
	/**
	 * The acquisition of `cap.ts` in the owned-acquisition rows' shape: it defines `factory`, a
	 * `createRequire`, and exports `unrelated`, a `node:path` acquired through the same wrapped source.
	 */
	acquisition(form: ErasedForm): string;
}

const PROCESS_TYPE = "NodeJS.Process";
const GETTER_TYPE = "typeof process.getBuiltinModule";

export const ERASED_POSITIONS: Readonly<Record<string, ErasedPosition>> = {
	process: {
		covers: ["direct", "around process"],
		title: "around process",
		acquisition: form => {
			const p = erasedWrap(form, "process", PROCESS_TYPE);
			return `const factory=${p}.getBuiltinModule("node:module").createRequire;export const unrelated=${p}.getBuiltinModule("node:path");`;
		},
	},
	"global-process": {
		covers: ["direct", "around process"],
		title: "around the globalThis of globalThis.process",
		acquisition: form => {
			const g = erasedWrap(form, "globalThis", "typeof globalThis");
			return `const factory=${g}.process.getBuiltinModule("node:module").createRequire;export const unrelated=${g}.process.getBuiltinModule("node:path");`;
		},
	},
	getter: {
		covers: ["direct", "around getters"],
		title: "around the getBuiltinModule getter",
		acquisition: form => {
			const get = erasedWrap(form, "process.getBuiltinModule", GETTER_TYPE);
			return `const factory=${get}("node:module").createRequire;export const unrelated=${get}("node:path");`;
		},
	},
	factory: {
		covers: ["direct", "around factories"],
		title: "around the require that acquires node:module",
		acquisition: form => {
			const r = erasedWrap(form, "require", "NodeJS.Require");
			return `const factory=${r}("node:module").createRequire;export const unrelated=${r}("node:path");`;
		},
	},
	alias: {
		covers: ["direct", "around process", "once-assigned aliases"],
		title: "around process in a once-assigned alias",
		acquisition: form =>
			`const p=${erasedWrap(form, "process", PROCESS_TYPE)};const factory=p.getBuiltinModule("node:module").createRequire;export const unrelated=p.getBuiltinModule("node:path");`,
	},
	"getter-alias": {
		covers: ["direct", "around getters", "once-assigned aliases"],
		title: "around the getter in a once-assigned alias",
		acquisition: form =>
			`const get=${erasedWrap(form, "process.getBuiltinModule", GETTER_TYPE)};const factory=get("node:module").createRequire;export const unrelated=get("node:path");`,
	},
	destructure: {
		covers: ["direct", "around process", "once-assigned aliases"],
		title: "around process in a destructured getter",
		acquisition: form =>
			`const {getBuiltinModule:get}=${erasedWrap(form, "process", PROCESS_TYPE)};const factory=get("node:module").createRequire;export const unrelated=get("node:path");`,
	},
	nested: {
		covers: ["nested", "around process"],
		title: "twice around process",
		acquisition: form => {
			const p = erasedWrap(form, erasedWrap(form, "process", PROCESS_TYPE), PROCESS_TYPE);
			return `const factory=${p}.getBuiltinModule("node:module").createRequire;export const unrelated=${p}.getBuiltinModule("node:path");`;
		},
	},
};

/** The controls whose acquisition the analysis must keep unknown, wrapper or not. */
export const ERASED_CONTROLS: Readonly<
	Record<
		string,
		{
			readonly covers: readonly string[];
			readonly title: string;
			acquisition(form: ErasedForm, opaque: string): string;
		}
	>
> = {
	shadow: {
		covers: ["shadowing unchanged"],
		title: "a wrapped parameter named process stays native",
		acquisition: form =>
			`function shadow(process: ${PROCESS_TYPE}){return ${erasedWrap(form, "process", PROCESS_TYPE)}.getBuiltinModule("node:module").createRequire(import.meta.url);}const r=shadow(process);`,
	},
	reassigned: {
		covers: ["reassignment unchanged"],
		title: "a wrapped process alias that a second write replaces stays native",
		acquisition: (form, opaque) =>
			`const opaque=${opaque};let p=${erasedWrap(form, "process", PROCESS_TYPE)};p={getBuiltinModule:(name:string)=>opaque(name)};const r=p.getBuiltinModule("node:module").createRequire(import.meta.url);`,
	},
};

// ---------------------------------------------------------------------------------------------------------
// Repeated manifest keys
// ---------------------------------------------------------------------------------------------------------

/** The manifest fields whose repetition a load reads where Bun reads its own copy of the manifest. */
export const MANIFEST_KEYS = ["type", "main", "imports", "exports"] as const;

export interface ManifestMember {
	readonly key: (typeof MANIFEST_KEYS)[number];
	readonly title: string;
	/** The spelling that the raw manifest repeats in one object, and the value its last spelling gives. */
	readonly repeated: string;
	readonly lastValue: unknown;
	/** The path of the manifest that repeats it, relative to the root. */
	readonly manifestPath: string;
	/** Every file of the fixture, the root manifest included; the entry is `e.mjs`. */
	files(name: string, logKey: string): Readonly<Record<string, string>>;
}

/** The ES entry of a manifest member, which logs its import's outcome under `facts`. */
function manifestEntry(log: string, specifier: string): string {
	return [
		"let outcome;",
		"try {",
		`\toutcome = (await import(${JSON.stringify(specifier)})).marker;`,
		"} catch (error) {",
		'\toutcome = "throws " + (error?.constructor?.name ?? typeof error);',
		"}",
		KEY_EXPORT,
		report(log, "{ outcome }"),
	].join("\n");
}

function typeMember(first: string, second: string): ManifestMember {
	return {
		key: "type",
		title: `a root manifest that spells type as ${first} and then as ${second} gives a .js file native's module kind`,
		repeated: "type",
		lastValue: second,
		manifestPath: "package.json",
		files: (name, key) => ({
			"package.json": `{"name":${JSON.stringify(name)},"version":"1.0.0","type":${JSON.stringify(first)},"type":${JSON.stringify(second)}}`,
			"e.mjs": `import "./k.js";\n${KEY_EXPORT}`,
			"k.js": `${logOf(key)}.events.push({ file: "facts", phase: "complete", facts: { kind: typeof module === "undefined" ? "es" : "cjs" } });\n`,
		}),
	};
}

function importsMember(first: string | null, second: string | null): ManifestMember {
	const order = first === null ? "null-first" : "null-last";
	return {
		key: "imports",
		title: `a root manifest whose imports map spells one key ${order === "null-first" ? "as null and then as a file" : "as a file and then as null"} gives native's import outcome`,
		repeated: "#a",
		lastValue: second,
		manifestPath: "package.json",
		files: (name, key) => ({
			"package.json": `{"name":${JSON.stringify(name)},"version":"1.0.0","type":"module","imports":{"#a":${JSON.stringify(first)},"#a":${JSON.stringify(second)}}}`,
			"a.mjs": 'export const marker = "a.mjs";\n',
			"e.mjs": manifestEntry(logOf(key), "#a"),
		}),
	};
}

export const MANIFEST_MEMBERS: Readonly<Record<string, ManifestMember>> = {
	"type-commonjs-first": typeMember("commonjs", "module"),
	"type-module-first": typeMember("module", "commonjs"),
	main: {
		key: "main",
		title: "a dependency manifest that spells main twice gives native's package root",
		repeated: "main",
		lastValue: "./second.cjs",
		manifestPath: "node_modules/dupmain/package.json",
		files: (name, key) => ({
			"package.json": JSON.stringify({ name, version: "1.0.0", type: "module" }),
			"node_modules/dupmain/package.json":
				'{"name":"dupmain","version":"1.0.0","main":"./first.cjs","main":"./second.cjs"}',
			"node_modules/dupmain/first.cjs": 'module.exports = { marker: "first.cjs" };\n',
			"node_modules/dupmain/second.cjs": 'module.exports = { marker: "second.cjs" };\n',
			"e.mjs": manifestEntry(logOf(key), "dupmain"),
		}),
	},
	"imports-null-first": importsMember(null, "./a.mjs"),
	"imports-null-last": importsMember("./a.mjs", null),
	exports: {
		key: "exports",
		title: "a dependency manifest that spells exports twice gives native's subpath target",
		repeated: "exports",
		lastValue: { "./x": "./second.mjs" },
		manifestPath: "node_modules/dupexports/package.json",
		files: (name, key) => ({
			"package.json": JSON.stringify({ name, version: "1.0.0", type: "module" }),
			"node_modules/dupexports/package.json":
				'{"name":"dupexports","version":"1.0.0","exports":{"./x":"./first.mjs"},"exports":{"./x":"./second.mjs"}}',
			"node_modules/dupexports/first.mjs": 'export const marker = "first.mjs";\n',
			"node_modules/dupexports/second.mjs": 'export const marker = "second.mjs";\n',
			"e.mjs": manifestEntry(logOf(key), "dupexports/x"),
		}),
	},
};

// ---------------------------------------------------------------------------------------------------------
// reload: false entry retry
// ---------------------------------------------------------------------------------------------------------

/** Where a `reload: false` call of an entry fails: before its rank, while it prepares, at its import, or in its body. */
export const RETRY_STAGES = ["preflight", "preparation", "import", "body"] as const;

/** One step between a row's two calls: a file's new text, or a symbolic link that names another directory. */
export type RepairStep =
	| { readonly op: "write"; readonly file: string; readonly text: string }
	| { readonly op: "relink"; readonly link: string; readonly target: string };

export interface RetryMember {
	readonly stage: (typeof RETRY_STAGES)[number];
	readonly title: string;
	/** The entry both calls name, relative to the root. */
	readonly entry: string;
	/** The files before the first call, beside the manifest. */
	files(logKey: string): Readonly<Record<string, string>>;
	/** Directory symbolic links before the first call: link → target, relative to the root. */
	readonly links?: Readonly<Record<string, string>>;
	repair(logKey: string): readonly RepairStep[];
	/** Whether the first failure is Bun's own, so its category is native's; a preflight failure is the loader's. */
	readonly nativeFirstFailure: boolean;
}

/** A valid entry, which logs each evaluation under `E`. */
function retryEntry(logKey: string): string {
	return `${logOf(logKey)}.events.push({ file: "E", phase: "complete", key: import.meta.url });\nexport const key = import.meta.url;\n`;
}

export const RETRY_MEMBERS: Readonly<Record<string, RetryMember>> = {
	preflight: {
		stage: "preflight",
		title: "an entry whose real path holds a question mark fails, and the repeat after its link names another directory gives native's outcome",
		entry: "link/e.mjs",
		files: key => ({ "bad?dir/e.mjs": retryEntry(key), "good/e.mjs": retryEntry(key) }),
		links: { link: "bad?dir" },
		repair: () => [{ op: "relink", link: "link", target: "good" }],
		nativeFirstFailure: false,
	},
	preparation: {
		stage: "preparation",
		title: "an entry that does not parse fails, and the repeat after its repair gives native's outcome",
		entry: "e.mjs",
		files: () => ({ "e.mjs": "export const broken = ;\n" }),
		repair: key => [{ op: "write", file: "e.mjs", text: retryEntry(key) }],
		nativeFirstFailure: true,
	},
	"import-missing-entry": {
		stage: "import",
		title: "a missing entry fails, and the repeat after the file is written gives native's outcome",
		entry: "e.mjs",
		files: () => ({}),
		repair: key => [{ op: "write", file: "e.mjs", text: retryEntry(key) }],
		nativeFirstFailure: true,
	},
	"import-missing-dependency": {
		stage: "import",
		title: "an entry whose static dependency is missing fails, and the repeat after the dependency is written gives native's outcome",
		entry: "e.mjs",
		files: key => ({ "e.mjs": `import { marker } from "./dep.mjs";\n${retryEntry(key)}export { marker };\n` }),
		repair: () => [{ op: "write", file: "dep.mjs", text: 'export const marker = "dep.mjs";\n' }],
		nativeFirstFailure: true,
	},
	body: {
		stage: "body",
		title: "an entry whose body throws fails, and the repeat after its repair gives native's outcome",
		entry: "e.mjs",
		files: key => ({
			"e.mjs": `${logOf(key)}.events.push({ file: "E", phase: "complete", key: import.meta.url });\nthrow new Error("entry body");\n`,
		}),
		repair: key => [{ op: "write", file: "e.mjs", text: retryEntry(key) }],
		nativeFirstFailure: true,
	},
};
