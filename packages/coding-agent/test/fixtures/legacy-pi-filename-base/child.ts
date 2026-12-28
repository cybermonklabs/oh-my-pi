/**
 * Child of `legacy-pi-filename-base.test.ts`, and the fixtures that it runs. As a script it imports `<dir>/entry.mjs`
 * natively or through the loader and prints one `OK <json>` line: the entry's `result` and how many times each
 * dependency file ran. The test runs it with the working directory `<dir>/cwd`.
 *
 *   bun child.ts <native|loader> <dir> <legacy-pi-compat.ts>
 */
import * as path from "node:path";

/** The files of a fixture by relative path, and its symbolic links by relative path with their targets. */
export interface Fixture {
	files: Record<string, string>;
	links: Record<string, string>;
}

const RUNS = 'globalThis[Symbol.for("omp-filename-base-runs")]';
/** Every fixture body reaches its dependency by a computed name, which the loader leaves as written. */
const DEPENDENCY = 'const dependency = ["./dep", "cjs"].join(".");';
const PACKAGE_JSON = JSON.stringify({ name: "filename-base", type: "commonjs" });

/** A dependency file that names its place as `from` and counts its runs. */
function dependency(from: string): string {
	return `(${RUNS} ??= {})[${JSON.stringify(from)}] = (${RUNS}[${JSON.stringify(from)}] ?? 0) + 1;\nmodule.exports = { from: ${JSON.stringify(from)} };\n`;
}

/** An entry's imports of the named dependencies, and `own`, which maps each `from` to the object the entry imported. */
function importDependencies(places: Record<string, string>): string {
	const names = Object.keys(places).map((_, index) => `d${index}`);
	return [
		...Object.values(places).map((file, index) => `import ${names[index]} from ${JSON.stringify(file)};`),
		`const own = { ${Object.keys(places)
			.map((from, index) => `${JSON.stringify(from)}: ${names[index]}`)
			.join(", ")} };`,
		"const view = value => ({ from: value.from, same: value === own[value.from] });",
	].join("\n");
}

/**
 * A graph CommonJS file `c.cjs` that requires `./dep.cjs` after each assignment to `module.filename`
 * (`"filename"`), or through `createRequire` of each base (`"createRequire"`). Each reach gives the dependency's
 * `from` and whether it is the object that the entry imported, or the error's code, first message line, `referrer`
 * and `requireStack`. `link.cjs` is a link to `sub/x.cjs`.
 */
export function baseFixture(reach: "filename" | "createRequire", values: readonly string[]): Fixture {
	const places = {
		dir: "./dep.cjs",
		sub: "./sub/dep.cjs",
		cwd: "./cwd/dep.cjs",
		"cwd-sub": "./cwd/sub/dep.cjs",
		space: "./a b/dep.cjs",
	};
	const call =
		reach === "filename"
			? "value => { module.filename = value; return outcome(() => require(dependency)); }"
			: 'value => outcome(() => require("node:module").createRequire(value)(dependency))';
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"dep.cjs": dependency("dir"),
			"sub/dep.cjs": dependency("sub"),
			"sub/x.cjs": "module.exports = {};\n",
			"cwd/dep.cjs": dependency("cwd"),
			"cwd/sub/dep.cjs": dependency("cwd-sub"),
			"a b/dep.cjs": dependency("space"),
			"c.cjs": [
				DEPENDENCY,
				"const outcome = reach => {",
				"	try {",
				"		return { value: reach() };",
				"	} catch (error) {",
				'		const message = String(error.message).split("\\n")[0];',
				"		return { error: { code: error.code, message, referrer: error.referrer, requireStack: error.requireStack } };",
				"	}",
				"};",
				`exports.reach = values => values.map(${call});`,
				"// Never called: the walk adds each literal target to the load's graph.",
				'exports.discover = () => [require("./dep.cjs"), require("./sub/dep.cjs"), require("./cwd/dep.cjs"), require("./cwd/sub/dep.cjs"), require("./a b/dep.cjs")];',
				"",
			].join("\n"),
			"entry.mjs": [
				importDependencies(places),
				'import c from "./c.cjs";',
				`export const result = c.reach(${JSON.stringify(values)}).map(outcome => ("error" in outcome ? outcome.error : view(outcome.value)));`,
				"",
			].join("\n"),
		},
		links: { "link.cjs": "sub/x.cjs" },
	};
}

/**
 * A graph CommonJS file `h.cjs`, whose own text exports `{}`, that the entry requires while a user
 * `Module._extensions[".cjs"]` handler is installed: for `h.cjs` the handler compiles, with `module._compile`, text
 * that sets `module.filename` to `filename` and exports the dependency that it then requires; any other file gets
 * Bun's `.js` handler.
 */
export function extensionFixture(filename: string): Fixture {
	const text = `module.filename = ${JSON.stringify(filename)};\n${DEPENDENCY}\nmodule.exports = { dependency: require(dependency) };\n`;
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"dep.cjs": dependency("dir"),
			"sub/dep.cjs": dependency("sub"),
			"cwd/.keep": "",
			"h.cjs": "module.exports = {};\n",
			"entry.mjs": [
				'import Module from "node:module";',
				importDependencies({ dir: "./dep.cjs", sub: "./sub/dep.cjs" }),
				'const js = Module._extensions[".js"];',
				'Module._extensions[".cjs"] = function (module, filename) {',
				`	return /[\\\\/]h\\.cjs(?:\\?|$)/.test(filename) ? module._compile(${JSON.stringify(text)}, filename) : js.call(this, module, filename);`,
				"};",
				'const h = require("./h.cjs");',
				'delete Module._extensions[".cjs"];',
				"export const result = view(h.dependency);",
				"",
			].join("\n"),
		},
		links: {},
	};
}

/**
 * A six-argument graph CommonJS file `m6.cjs` that sets `module.filename` to `filename`, then exports the dependency
 * that `import.meta.require` and `require` each give.
 */
export function metaFixture(filename: string): Fixture {
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"dep.cjs": dependency("dir"),
			"sub/dep.cjs": dependency("sub"),
			"cwd/.keep": "",
			"m6.cjs": [
				`module.filename = ${JSON.stringify(filename)};`,
				DEPENDENCY,
				"module.exports = { viaMeta: import.meta.require(dependency), viaRequire: require(dependency) };",
				"",
			].join("\n"),
			"entry.mjs": [
				importDependencies({ dir: "./dep.cjs", sub: "./sub/dep.cjs" }),
				'import m6 from "./m6.cjs";',
				"export const result = { viaMeta: view(m6.viaMeta), viaRequire: view(m6.viaRequire) };",
				"",
			].join("\n"),
		},
		links: {},
	};
}

/**
 * Two six-argument graph CommonJS files reached in a `Bun.ModuleGraph`'s context: `gi.cjs` by the entry's `import()`
 * and `go.cjs` by its `require`. Each exports what its `require` gives for `./dep.cjs`, what its
 * `import.meta.require` gives for `./sub/dep.cjs`, and its `require`, which the entry calls for `./cwd/dep.cjs` after
 * `graph.dispose()`. For each, the entry gives whether each is the object that it imported, or the error's code.
 */
export function graphFixture(): Fixture {
	const body = [
		"module.exports = {",
		'	viaRequire: require(["./dep", "cjs"].join(".")),',
		'	viaMeta: import.meta.require(["./sub/dep", "cjs"].join(".")),',
		"	keep: require,",
		"};",
		"// Never called: the walk adds each literal target to the load's graph.",
		'module.exports.discover = () => [require("./dep.cjs"), require("./sub/dep.cjs"), require("./cwd/dep.cjs")];',
		"",
	].join("\n");
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"dep.cjs": dependency("dir"),
			"sub/dep.cjs": dependency("sub"),
			"cwd/dep.cjs": dependency("cwd"),
			"gi.cjs": body,
			"go.cjs": body,
			"entry.mjs": [
				importDependencies({ dir: "./dep.cjs", sub: "./sub/dep.cjs", cwd: "./cwd/dep.cjs" }),
				"const graph = new Bun.ModuleGraph();",
				'const gi = (await graph.run(() => import("./gi.cjs"))).default;',
				'const go = graph.run(() => require("./go.cjs"));',
				"graph.dispose();",
				"const row = body => {",
				"	let keep;",
				"	try {",
				'		keep = body.keep(["./cwd/dep", "cjs"].join(".")) === own.cwd;',
				"	} catch (error) {",
				"		keep = error.code;",
				"	}",
				"	return { viaRequire: body.viaRequire === own.dir, viaMeta: body.viaMeta === own.sub, keep };",
				"};",
				"export const result = { gi: row(gi), go: row(go) };",
				"",
			].join("\n"),
		},
		links: {},
	};
}

/**
 * A `bun build --compile` executable that embeds its entry `entry.ts`, `row.ts` and `dep.cjs`, and that the test runs
 * with the working directory `<dir>/cwd`, which holds other files. For a base and a specifier, `row.ts` gives the file
 * that a `createRequire` of the base resolves, or the error's code, and the directory of the importer that
 * `importerPathOf` reads from the base, or null. The entry gives that for each row below, then for one row through
 * the `row.ts` on disk, which it imports, and through a Worker whose entry `worker.ts` is on disk, and prints it all
 * as one `OK <json>` line. The last row below leaves the root of the executable's own files and names `<dir>/dep.cjs`
 * on disk.
 */
export function standaloneFixture(importerPathModule: string): Fixture {
	const rows = [
		["/$bunfs/root/x.cjs", "./dep.cjs"],
		["/$bunfs/root/x.cjs", "./dep"],
		["/$bunfs/root/x.cjs", "./dep.js"],
		["/$bunfs/root/x.cjs", "./dep.json"],
		["/$bunfs/root/x.cjs", "./sub\\..\\dep.cjs"],
		["/$bunfs/root/x.cjs", "./only.cjs"],
		["/$bunfs/x.cjs", "./dep.cjs"],
		["<dir>/x.cjs", "/$bunfs/root/dep.js"],
		["/$bunfs/root/x.cjs", "../..<dir>/dep.cjs"],
	];
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"dep.cjs": "module.exports = {};\n",
			"cwd/dep.cjs": "module.exports = {};\n",
			"cwd/dep.json": "{}\n",
			"cwd/only.cjs": "module.exports = {};\n",
			"row.ts": [
				'import { createRequire } from "node:module";',
				'import * as path from "node:path";',
				`import { importerPathOf } from ${JSON.stringify(importerPathModule)};`,
				"export function rowOf(base: string, specifier: string) {",
				"	const importer = importerPathOf(base, specifier);",
				"	let native: unknown;",
				"	try {",
				"		native = createRequire(base).resolve(specifier);",
				"	} catch (error) {",
				"		native = (error as NodeJS.ErrnoException).code;",
				"	}",
				"	return { native, importerDir: importer === null ? null : path.dirname(importer) };",
				"}",
				"",
			].join("\n"),
			"worker.ts": [
				'import { rowOf } from "./row.ts";',
				'postMessage(rowOf("/$bunfs/root/x.cjs", "./dep.cjs"));',
				"",
			].join("\n"),
			"entry.ts": [
				'import * as path from "node:path";',
				'import { rowOf } from "./row.ts";',
				"const result: Record<string, unknown> = {};",
				`for (const [base, specifier] of ${JSON.stringify(rows)}) result[base + " " + specifier] = rowOf(base, specifier);`,
				"// Computed paths, so that the build embeds neither file.",
				'const onDisk = (name: string) => path.join("<dir>", name);',
				'result["row.ts on disk"] = (await import(onDisk("row.ts"))).rowOf("/$bunfs/root/x.cjs", "./dep.cjs");',
				'const worker = new Worker(onDisk("worker.ts"));',
				"const { promise, resolve } = Promise.withResolvers();",
				"worker.onmessage = event => resolve(event.data);",
				"worker.onerror = event => resolve(event.message);",
				'result["worker.ts on disk"] = await promise;',
				"worker.terminate();",
				'console.log("OK " + JSON.stringify(result));',
				"",
			].join("\n"),
		},
		links: {},
	};
}

/**
 * A CommonJS body that requires a missing file by a computed name and exports the error's code, message, `referrer`
 * and `requireStack`.
 */
const MISSING_BODY = [
	"try {",
	'	require(["./missing", "cjs"].join("."));',
	"} catch (error) {",
	"	module.exports = { code: error.code, message: error.message, referrer: error.referrer, requireStack: error.requireStack };",
	"}",
	"",
].join("\n");

/**
 * Two graph CommonJS files that keep the `module.filename` Bun gave them and run {@link MISSING_BODY}: `mi.cjs`, which
 * the entry imports, and `mr.cjs`, which it requires.
 */
export function missingFixture(): Fixture {
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"cwd/.keep": "",
			"mi.cjs": MISSING_BODY,
			"mr.cjs": MISSING_BODY,
			"entry.mjs": [
				'import mi from "./mi.cjs";',
				'const mr = require("./mr.cjs");',
				"export const result = { mi, mr };",
				"",
			].join("\n"),
		},
		links: {},
	};
}

/**
 * A graph CommonJS file `mh.cjs`, whose own text exports `{}`, that the entry requires while a user
 * `Module._extensions[".cjs"]` handler is installed: for `mh.cjs` the handler compiles {@link MISSING_BODY} with
 * `module._compile` and the filename that Bun passes, and any other file gets Bun's `.js` handler.
 */
export function extensionMissingFixture(): Fixture {
	return {
		files: {
			"package.json": PACKAGE_JSON,
			"cwd/.keep": "",
			"mh.cjs": "module.exports = {};\n",
			"entry.mjs": [
				'import Module from "node:module";',
				'const js = Module._extensions[".js"];',
				'Module._extensions[".cjs"] = function (module, filename) {',
				`	return /[\\\\/]mh\\.cjs(?:\\?|$)/.test(filename) ? module._compile(${JSON.stringify(MISSING_BODY)}, filename) : js.call(this, module, filename);`,
				"};",
				'const mh = require("./mh.cjs");',
				'delete Module._extensions[".cjs"];',
				"export const result = { mh };",
				"",
			].join("\n"),
		},
		links: {},
	};
}

if (import.meta.main) {
	const [mode, dir, compatPath] = process.argv.slice(2);
	let namespace: { result: unknown };
	if (mode === "loader") {
		// The loader's path is an argument, and the native twin never evaluates it.
		const { installLegacyPiSpecifierShim, loadLegacyPiModule } = await import(compatPath);
		installLegacyPiSpecifierShim();
		namespace = (await loadLegacyPiModule(path.join(dir, "entry.mjs"))) as typeof namespace;
	} else {
		namespace = await import(path.join(dir, "entry.mjs"));
	}
	const runs: unknown = Reflect.get(globalThis, Symbol.for("omp-filename-base-runs")) ?? {};
	console.log(`OK ${JSON.stringify({ result: namespace.result, runs })}`);
}
