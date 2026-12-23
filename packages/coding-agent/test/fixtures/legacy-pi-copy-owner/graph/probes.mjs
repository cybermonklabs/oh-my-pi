// Each probe reaches c.cjs or b.mjs through one kind of call that the loader binds to the load
// that holds this file, each kind through one global bridge of the loader or the load's own table:
// - esRequire and metaRequire: the module's own require (the load's table.require);
// - factory: a createRequire factory (__ompLegacyPiBindCreateRequire);
// - staticModule, dynamicModule and builtinModule: node:module acquired by a static import, a
//   literal import() and process.getBuiltinModule (__ompLegacyPiBindNodeModule);
// - computedGraph: a computed import() of a graph file (__ompLegacyPiImportComputed);
// - withOptions: an import() whose options only run time reads (__ompLegacyPiImportWithOptions).
// unrelatedBuiltin, computedNative and cacheKeys reach what no load owns: another builtin, a
// computed builtin target and the require cache.
import { createRequire } from "node:module";
import * as nodeModule from "node:module";
import * as b from "./b.mjs";
import c from "./c.cjs";

const factory = createRequire(import.meta.url);
const optionReads = [];
const options = {
	get with() {
		optionReads.push("with");
		return {
			get type() {
				optionReads.push("type");
				return "text";
			},
		};
	},
};

export const probes = {
	esRequire: () => require("./c.cjs"),
	metaRequire: () => import.meta.require("./c.cjs"),
	factory: () => factory("./c.cjs"),
	staticModule: () => nodeModule.createRequire(import.meta.url)("./c.cjs"),
	dynamicModule: () => import("node:module").then(loaded => loaded.createRequire(import.meta.url)("./c.cjs")),
	builtinModule: () => process.getBuiltinModule("node:module").createRequire(import.meta.url)("./c.cjs"),
	unrelatedBuiltin: () => process.getBuiltinModule("node:path"),
	computedGraph: () => import(["./b", "mjs"].join(".")),
	computedNative: () => import(["node", "path"].join(":")),
	withOptions: () => {
		optionReads.length = 0;
		return import("./data.txt", options).then(loaded => ({ text: loaded.default, reads: [...optionReads] }));
	},
	cacheKeys: () => Object.keys(require.cache),
};

export { b, c };
