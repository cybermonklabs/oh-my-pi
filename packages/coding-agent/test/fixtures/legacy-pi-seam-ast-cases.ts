/**
 * The sources of `legacy-pi-ast-behavior.test.ts`, run through the public loader. Each keeps the
 * lines whose Babel binding semantics it covers, in their order. Static imports, re-exports,
 * import-equals, namespaces and `declare` forms stay at top level, as does a `const` bound to a
 * reach that resolves. Every other statement that calls something sits in an exported function, so
 * the file evaluates without running a call that can throw, and each call is observed on its own.
 *
 * `discovers` is whether a line of the case holds a reach to `tracked-dep` that Babel leaves
 * unshadowed: such a reach is a graph edge, so the load's walk reads `tracked-dep/index.js`.
 */
import { loggedCommonJs, probed } from "./legacy-pi-seam-native-twin";

export interface AstCase {
	file: string;
	name: string;
	discovers: boolean;
	source: string;
}

export const AST_CASES: readonly AstCase[] = [
	{
		file: "c01.ts",
		name: "import, re-export, dynamic import, and TS import-equals sources",
		discovers: true,
		source: probed(
			'import value from "tracked-dep";',
			'export { default as named } from "tracked-dep";',
			'export * from "tracked-dep";',
			'export const lazy = () => import("tracked-dep");',
			'import tracked = require("tracked-dep");',
			"export { tracked, value as imported };",
		),
	},
	{
		file: "c02.ts",
		name: "comments, strings, templates, regexes, and member calls are excluded",
		discovers: false,
		source: probed(
			"const text = 'require(\"tracked-dep\")';",
			'const template = `import("tracked-dep")`;',
			'const pattern = /require\\("tracked-dep"\\)/;',
			'// require("tracked-dep");',
			'/* import("tracked-dep"); */',
			'export const member = () => loader.require("tracked-dep");',
			'export const resolved = () => require.resolve("tracked-dep");',
			'export const comma = () => (0, require)("tracked-dep");',
			"export { pattern, template, text };",
		),
	},
	{
		file: "c03.ts",
		name: "global require is rewritten without disturbing adjacent excluded calls",
		discovers: true,
		source: probed(
			'const loaded = require("tracked-dep");',
			'export const member = () => loader.require("tracked-dep");',
			"export { loaded };",
		),
	},
	{
		file: "c04.ts",
		name: "import declarations shadow require across the program",
		discovers: false,
		source: probed('import require from "node:module";', 'export const call = () => require("tracked-dep");'),
	},
	{
		// Bun lowers the namespace's import-equals to a `const` that reads itself, so evaluating the
		// file throws there, natively too.
		file: "c05.ts",
		name: "TS import-equals declarations shadow require only in their namespace",
		discovers: true,
		source: probed(
			'namespace Nested { import require = require("node:module"); require("tracked-dep"); }',
			'export const call = () => require("tracked-dep");',
		),
	},
	{
		file: "c06.ts",
		name: "erased ambient TS function, class, and namespace declarations do not shadow require",
		discovers: true,
		source: probed(
			'declare function require(id: string): unknown; export const call1 = () => require("tracked-dep");',
			'declare class require {} export const call2 = () => require("tracked-dep");',
			'declare namespace require {} export const call3 = () => require("tracked-dep");',
		),
	},
	{
		// Babel binds the ambient `var`, so the call is no graph edge, but the declaration is erased:
		// at run time the call reaches the module's own `require`.
		file: "c07.ts",
		name: "ambient TS var declarations retain Babel value bindings",
		discovers: false,
		source: probed('declare var require: unknown; export const call = () => require("tracked-dep");'),
	},
	{
		file: "c08.ts",
		name: "ambient TS const declarations retain Babel value bindings",
		discovers: false,
		source: probed('declare const require: unknown; export const call = () => require("tracked-dep");'),
	},
	{
		file: "c09.ts",
		name: "non-ambient TS enum and namespace names do not create Babel value bindings",
		discovers: true,
		source: probed(
			'export function enumOuter() { { enum require { A } require("tracked-dep"); } require("tracked-dep"); }',
			'namespace Outer { namespace require {} require("tracked-dep"); }',
			'export const call = () => require("tracked-dep");',
		),
	},
	{
		// Bun does not parse a namespace inside a function, so this line of the case is its own file:
		// it fails to load natively too, and the rest of the case runs.
		file: "c09-function-namespace.ts",
		name: "non-ambient TS enum and namespace names do not create Babel value bindings",
		discovers: true,
		source: probed('export function namespaceOuter() { namespace require {} require("tracked-dep"); }'),
	},
	{
		// Calling `named` recurses without end, so only its text is observed.
		file: "c10.ts",
		name: "function declaration and expression names shadow require before textual declaration",
		discovers: true,
		source: probed(
			'export function declarationScope() { require("tracked-dep"); function require() {} }',
			'const named = function require() { require("tracked-dep"); }; export const namedText = Function.prototype.toString.call(named);',
			'export const call = () => require("tracked-dep");',
		),
	},
	{
		file: "c11.ts",
		name: "default, rest, and destructured parameters shadow require",
		discovers: false,
		source: probed(
			'export function defaulted(require = () => {}) { require("tracked-dep"); }',
			'export function rested(...require) { require("tracked-dep"); }',
			'export function destructured({ loader: require = () => {} }, [other, ...tail]) { require("tracked-dep"); }',
		),
	},
	{
		file: "c12.ts",
		name: "var, let, const, class, and block function declarations shadow irrespective of order",
		discovers: true,
		source: probed(
			'export function varScope() { require("tracked-dep"); var require; }',
			'export function letScope() { { require("tracked-dep"); let require; } }',
			'export function constScope() { { require("tracked-dep"); const require = () => {}; } }',
			'export function classScope() { { require("tracked-dep"); class require {} } }',
			'export function declarationScope() { { require("tracked-dep"); function require() {} } }',
			'export const call = () => require("tracked-dep");',
		),
	},
	{
		file: "c13.ts",
		name: "for, switch, class, and static-block scopes do not leak",
		discovers: true,
		source: probed(
			'export const loop = () => { for (let require = () => false; false; ) { require("tracked-dep"); } };',
			'export const switchShadow = () => { switch (0) { case 0: require("tracked-dep"); break; case 1: const require = () => {}; } };',
			'export const switchDiscriminant = () => { switch (require("tracked-dep")) { case 0: let require; require("tracked-dep"); } };',
			'const Holder = class require { method() { require("tracked-dep"); } }; export const holder = () => new Holder().method();',
			'export const heritage = () => class require extends require("tracked-dep") {};',
			'export const staticHolder = () => { class StaticHolder { static { require("tracked-dep"); let require; } } };',
			'export const call = () => require("tracked-dep");',
		),
	},
	{
		file: "c14.ts",
		name: "catch, nested function, and nested block bindings stay lexical",
		discovers: true,
		source: probed(
			'export const caught = () => { try {} catch (require) { require("tracked-dep"); } };',
			'export function outer(require) { function inner() { require("tracked-dep"); } }',
			'export const block = () => { { const require = () => {}; { require("tracked-dep"); } } };',
			'export const call = () => require("tracked-dep");',
		),
	},
];

/**
 * `tracked-dep` under `dir`, a logged CommonJS package. It exports the `value` that a named
 * re-export and a star export read.
 */
export function trackedDependency(log: string, dir = "node_modules/tracked-dep"): Record<string, string> {
	return {
		[`${dir}/package.json`]: JSON.stringify({ name: "tracked-dep", version: "1.0.0", main: "index.js" }),
		[`${dir}/index.js`]: loggedCommonJs(log, '{ marker: "tracked", value: { marker: "tracked-value" } }'),
	};
}

/**
 * The own-base case. The `"./anchor"` line is a foreign base: R1 resolves it from its own base,
 * which is neither a file URL nor an absolute path, so the call gives native's refusal.
 */
export const OWN_BASE_CASE = probed(
	'import { createRequire as makeNodeRequire } from "node:module";',
	'import * as nodeModule from "node:module";',
	'export const direct = () => makeNodeRequire(import.meta.url)("tracked-dep");',
	'export const viaModule = () => nodeModule.createRequire("./anchor")("tracked-dep");',
	'export const relative = () => makeNodeRequire(import.meta.url)("./sibling");',
	"const createRequire = () => makeRequire;",
	'export const shadowed = () => createRequire(import.meta.url)("tracked-dep");',
	'export const unrelated = () => other.createRequire(import.meta.url)("tracked-dep");',
	'export const otherFactory = () => makeRequire(import.meta.url)("tracked-dep");',
);

/**
 * Two valid foreign bases beside the file's own: `lib/anchor.js` resolves `tracked-dep` to the
 * copy the file imports, a graph file of the load, and `elsewhere/anchor.js` to a copy under
 * `elsewhere/`, which only that call reaches.
 */
export const FOREIGN_BASE_CASE = probed(
	'import { marker } from "tracked-dep";',
	'import * as nodeModule from "node:module";',
	'export const known = () => nodeModule.createRequire(new URL("./lib/anchor.js", import.meta.url))("tracked-dep");',
	'export const outside = () => nodeModule.createRequire(new URL("./elsewhere/anchor.js", import.meta.url))("tracked-dep");',
	"export { marker };",
);

export const MIXED_CASE = probed(
	'import value from "tracked-dep";',
	'export { value as named } from "tracked-dep";',
	'const required = require("tracked-dep");',
	"export { required, value };",
);

export const FRESH_CASE_BEFORE = probed('import value from "tracked-dep";', "export { value };");

/** The edited text adds a reach the first text lacks: `./other.cjs`, a graph file only of a fresh analysis. */
export const FRESH_CASE_AFTER = probed(
	'const value = require("tracked-dep");',
	'const other = require("./other.cjs");',
	"export { other, value };",
);
