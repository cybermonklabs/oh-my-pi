import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	__collectLegacyPiExtensionSourcesForTests,
	__resetLegacyPiResolutionCache,
	__rewriteLegacyExtensionSourceForTests,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

// Issue #1674: legacy Pi extensions load browser-UI assets (HTML/CSS) at module
// init via `readFileSync(join(__dirname, "ui.html"))`. The compat layer must run
// the extension from its real on-disk location so `import.meta.url` (and thus
// `__dirname`) points at the extension's own directory — no temp-directory
// mirror, no asset copying. These tests pin that contract end-to-end through the
// public `loadLegacyPiModule` entry point.

const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) {
		await removeWithRetries(dir);
	}
});

async function writePackage(files: Record<string, string>): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-legacy-inplace-"));
	tempRoots.push(dir);
	for (const rel in files) {
		const abs = path.join(dir, rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, files[rel], "utf8");
	}
	return dir;
}

describe("legacy-pi in-place module loading (issue #1674)", () => {
	it("resolves package patterns by prefix specificity before suffix length", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({
				name: "pattern-extension",
				type: "module",
				imports: {
					"#a*long": "./wrong.js",
					"#abc*": "./prefix.js",
					"#abc*x": "./suffix.js",
					"#abcexact": "./exact.js",
				},
			}),
			"wrong.js": 'export default "wrong";',
			"prefix.js": 'export default "prefix";',
			"suffix.js": 'export default "suffix";',
			"exact.js": 'export default "exact";',
			"node_modules/pattern-dep/package.json": JSON.stringify({
				name: "pattern-dep",
				type: "module",
				exports: { "./a*long": "./wrong.js", "./abc*": "./right.js" },
			}),
			"node_modules/pattern-dep/wrong.js": 'export default "wrong";',
			"node_modules/pattern-dep/right.js": 'export default "dependency";',
			"index.ts": [
				'export { default as prefix } from "#abclong";',
				'export { default as suffix } from "#abctailx";',
				'export { default as exact } from "#abcexact";',
				'export { default as dependency } from "pattern-dep/abclong";',
			].join("\n"),
		});

		const loaded = await loadLegacyPiModule(path.join(dir, "index.ts"));
		assert(isRecord(loaded));
		expect([loaded.prefix, loaded.suffix, loaded.exact, loaded.dependency]).toEqual([
			"prefix",
			"suffix",
			"exact",
			"dependency",
		]);
	});

	it("does not fall back to a broader package pattern when the specific target is excluded", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({
				name: "excluded-pattern-extension",
				type: "module",
				imports: { "#*": "./fallback.js", "#private/*": null },
			}),
			"fallback.js": 'export default "must not load";',
			"index.ts": 'export { default as value } from "#private/secret";',
		});

		await expect(loadLegacyPiModule(path.join(dir, "index.ts"))).rejects.toThrow(/excluded/);
	});

	it("loads in place with ESM-to-CommonJS default, named, and require interop", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "asset-ext", version: "1.0.0" }),
			"ui.html": "<html>PLAN-UI</html>",
			"config.js": 'module.exports = { value: "required-cjs-ok" };\n',
			"consumer.js": [
				'import { createRequire } from "node:module";',
				"const require = createRequire(import.meta.url);",
				'export const requiredValue = require("./config.js").value;',
			].join("\n"),
			"helper.js": "module.exports = { value: 42 };\n",
			"named-helper.cjs": 'module.exports = { namedValue: "named-cjs-ok" };\n',
			"index.ts": [
				'import { readFileSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'import * as path from "node:path";',
				'import { requiredValue } from "./consumer.js";',
				'import helper from "./helper.js";',
				'import { namedValue } from "./named-helper.cjs";',
				"const here = path.dirname(fileURLToPath(import.meta.url));",
				"export const dirName = here;",
				'export const html = readFileSync(path.join(here, "ui.html"), "utf8");',
				"export const defaultValue = helper.value;",
				"export { namedValue, requiredValue };",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			defaultValue: number;
			dirName: string;
			html: string;
			namedValue: string;
			requiredValue: string;
		};

		// Bun realpaths loaded modules, so the in-place path is compared to the fixture's real path.
		expect(mod.dirName).toBe(await fs.realpath(dir));
		expect(mod.html).toBe("<html>PLAN-UI</html>");
		expect(mod.requiredValue).toBe("required-cjs-ok");
		expect(mod.defaultValue).toBe(42);
		expect(mod.namedValue).toBe("named-cjs-ok");
	});

	it("remaps legacy Pi requires in graph-owned CommonJS packages to the host shim", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "cjs-legacy-pi-require-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js": 'module.exports = require("@mariozechner/pi-ai").Type;\n',
			"index.ts": [
				'import { Type } from "@oh-my-pi/pi-ai";',
				'import requiredType from "direct";',
				"export const sharesHostType = requiredType === Type;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { sharesHostType: boolean };

		expect(mod.sharesHostType).toBe(true);
	});

	it("loads a default import from an ESM package's CommonJS canvas fallback", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "esm-canvas-consumer", version: "1.0.0", type: "module" }),
			"index.js": 'export { canvasValue } from "esm-canvas-package";\n',
			"node_modules/esm-canvas-package/package.json": JSON.stringify({
				name: "esm-canvas-package",
				version: "1.0.0",
				type: "module",
				exports: "./index.js",
			}),
			"node_modules/esm-canvas-package/index.js": [
				'import Canvas from "./commonjs/canvas.cjs";',
				"export const canvasValue = Canvas.createCanvas();",
			].join("\n"),
			"node_modules/esm-canvas-package/commonjs/canvas.cjs": [
				"try {",
				'  module.exports = require("canvas");',
				"} catch {",
				'  module.exports = require("./canvas-shim.cjs");',
				"}",
			].join("\n"),
			"node_modules/esm-canvas-package/commonjs/canvas-shim.cjs":
				'module.exports = { createCanvas: () => "canvas-shim" };\n',
		});

		const mod = await loadLegacyPiModule(path.join(dir, "index.js"));

		expect(Reflect.get(Object(mod), "canvasValue")).toBe("canvas-shim");
	});

	it("reads a lazy CommonJS helper at import time", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "lazy-cjs-ext", version: "1.0.0", type: "module" }),
			"index.js": [
				'export const loadValue = () => import("./helper.cjs").then(mod => mod.default.value);',
				"export default function (pi) { void pi; }",
			].join("\n"),
			"helper.cjs": 'module.exports = { value: "v1" };\n',
		});
		const helper = path.join(dir, "helper.cjs");
		const mod = (await loadLegacyPiModule(path.join(dir, "index.js"))) as { loadValue(): Promise<string> };

		await fs.writeFile(helper, 'module.exports = { value: "v2" };\n', "utf8");

		expect(await mod.loadValue()).toBe("v2");
	});

	it("reloads an edited CommonJS helper imported from ESM", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "cjs-reload-ext", version: "1.0.0", type: "module" }),
			"index.js": [
				'import helper from "./helper.cjs";',
				"export const helperValue = helper.value;",
				"export default function (pi) { void pi; }",
			].join("\n"),
			"helper.cjs": 'module.exports = { value: "v1" };\n',
		});
		const entry = path.join(dir, "index.js");
		const helper = path.join(dir, "helper.cjs");

		const first = await loadLegacyPiModule(entry);
		expect(Reflect.get(Object(first), "helperValue")).toBe("v1");

		const firstHelperStat = await fs.stat(helper);
		await fs.writeFile(helper, 'module.exports = { value: "v2" };\n', "utf8");
		const bumpedHelperMtime = new Date(Math.ceil(firstHelperStat.mtimeMs) + 2_000);
		await fs.utimes(helper, bumpedHelperMtime, bumpedHelperMtime);

		const second = await loadLegacyPiModule(entry);
		expect(Reflect.get(Object(second), "helperValue")).toBe("v2");
	});

	it("reloads an edited entry module without polluting fileURLToPath-derived paths", async () => {
		const entrySource = (version: string): string =>
			[
				'import { readFileSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'import * as path from "node:path";',
				"export const entryPath = fileURLToPath(import.meta.url);",
				"const here = path.dirname(entryPath);",
				`export const version = ${JSON.stringify(version)};`,
				'export const asset = readFileSync(path.join(here, "marker.txt"), "utf8");',
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "mtime-reload-ext", version: "1.0.0" }),
			"marker.txt": "asset-ok",
			"index.ts": entrySource("v1"),
		});
		const entry = path.join(dir, "index.ts");
		const expectedEntryPath = await fs.realpath(entry);

		const first = (await loadLegacyPiModule(entry)) as { version: string; entryPath: string; asset: string };
		expect(first.version).toBe("v1");
		expect(first.entryPath).toBe(expectedEntryPath);
		expect(first.asset).toBe("asset-ok");

		const firstStat = await fs.stat(entry);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		const bumpedMtime = new Date(Math.ceil(firstStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedMtime, bumpedMtime);

		const second = (await loadLegacyPiModule(entry)) as { version: string; entryPath: string; asset: string };
		expect(second.version).toBe("v2");
		expect(second.entryPath).toBe(expectedEntryPath);
		expect(second.entryPath.includes("?")).toBe(false);
		expect(second.asset).toBe("asset-ok");
	});

	// Bun keeps every module it evaluates for the life of the process: an unchanged extension loaded again (by an
	// isolated subagent's session, say) must not be evaluated, and kept, once more.
	it("evaluates an unchanged extension graph once however often it loads, and again once a module of it changes", async () => {
		const helperSource = (version: string): string => `export const helper = ${JSON.stringify(version)};`;
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "unchanged-reload-ext", type: "module" }),
			"helper.js": helperSource("v1"),
			"index.js": [
				'import { helper } from "./helper.js";',
				"globalThis.__ompUnchangedReloadEvaluations = (globalThis.__ompUnchangedReloadEvaluations ?? 0) + 1;",
				"export const evaluation = globalThis.__ompUnchangedReloadEvaluations;",
				"export { helper };",
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		type Loaded = { evaluation: number; helper: string };
		try {
			// Three at once, as a batch of isolated subagents starts, then one more.
			const together = (await Promise.all([1, 2, 3].map(() => loadLegacyPiModule(entry)))) as Loaded[];
			const later = (await loadLegacyPiModule(entry)) as Loaded;
			expect([...together, later].map(loaded => loaded.evaluation)).toEqual([1, 1, 1, 1]);
			expect(later).toBe(together[0]!);

			await fs.writeFile(path.join(dir, "helper.js"), helperSource("v2"), "utf8");
			const edited = (await loadLegacyPiModule(entry)) as Loaded;
			expect([edited.evaluation, edited.helper]).toEqual([2, "v2"]);
		} finally {
			Reflect.deleteProperty(globalThis, "__ompUnchangedReloadEvaluations");
		}
	});

	// Module state kept on the global object, under a key the module computes, is how an extension keeps one state
	// across loads. Reading it is no I/O: the unchanged graph is still evaluated once. Each row counts its evaluations
	// in that state, read by the key `key` it gives.
	const globalState: ReadonlyArray<readonly [string, PropertyKey, Record<string, string>]> = [
		[
			"under a symbol key",
			Symbol.for("omp.test.legacy-inplace-global-state"),
			{
				"index.js": [
					'const key = Symbol.for("omp.test.legacy-inplace-global-state");',
					"const state = (globalThis[key] ??= { evaluations: 0 });",
					"export const evaluation = ++state.evaluations;",
				].join("\n"),
			},
		],
		[
			"under a string key in a constant, behind a type assertion",
			"__ompLegacyInplaceGlobalStateString",
			{
				"index.ts": [
					'const KEY = "__ompLegacyInplaceGlobalStateString";',
					"const state = ((globalThis as Record<string, unknown>)[KEY] ??= { evaluations: 0 }) as { evaluations: number };",
					"export const evaluation = ++state.evaluations;",
				].join("\n"),
			},
		],
		[
			"under a static name, behind a type assertion",
			"__ompLegacyInplaceGlobalStateStatic",
			{
				"index.ts": [
					"const state = ((globalThis as Record<string, unknown>).__ompLegacyInplaceGlobalStateStatic ??= {",
					"\tevaluations: 0,",
					"}) as { evaluations: number };",
					"export const evaluation = ++state.evaluations;",
				].join("\n"),
			},
		],
		[
			"under a symbol key, from a CommonJS module",
			Symbol.for("omp.test.legacy-inplace-global-state-cjs"),
			{
				"index.js": ['import state from "./state.cjs";', "export const evaluation = state.evaluation;"].join("\n"),
				"state.cjs": [
					'const key = Symbol.for("omp.test.legacy-inplace-global-state-cjs");',
					"const state = (global[key] ??= { evaluations: 0 });",
					"module.exports = { evaluation: ++state.evaluations };",
				].join("\n"),
			},
		],
	];
	it.each(globalState)(
		"evaluates an unchanged extension graph once when it keeps its state on the global object %s",
		async (mode, key, files) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `global-state-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				...files,
			});
			const entry = path.join(dir, files["index.ts"] === undefined ? "index.js" : "index.ts");
			try {
				const first = await loadLegacyPiModule(entry);
				const second = await loadLegacyPiModule(entry);
				expect({ evaluation: (second as { evaluation: number }).evaluation, reused: second === first }).toEqual({
					evaluation: 1,
					reused: true,
				});
			} finally {
				Reflect.deleteProperty(globalThis, key);
			}
		},
	);

	// The graph keeps both modules, with the same sources, when only the target of an import moves between them: the
	// reload must still see the move. A plugin reload clears the resolution caches first, as `/reload-plugins` does.
	it("evaluates the graph again when a package imports alias moves to another module of it", async () => {
		const manifest = (target: string): string =>
			JSON.stringify({ name: "alias-move-reload-ext", type: "module", imports: { "#selected": target } });
		const dir = await writePackage({
			"package.json": manifest("./first.js"),
			"first.js": 'export const value = "first";',
			"second.js": 'export const value = "second";',
			"index.js": [
				'import { value as selected } from "#selected";',
				'import { value as first } from "./first.js";',
				'import { value as second } from "./second.js";',
				"export const values = [selected, first, second];",
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ values: ["first", "first", "second"] });
		await fs.writeFile(path.join(dir, "package.json"), manifest("./second.js"), "utf8");
		__resetLegacyPiResolutionCache();
		expect(await loadLegacyPiModule(entry)).toMatchObject({ values: ["second", "first", "second"] });
	});

	it("evaluates the graph again when a bare dependency's entry moves to another module of it", async () => {
		const manifest = (main: string): string =>
			JSON.stringify({
				name: "moving-entry-dep",
				version: "1.0.0",
				type: "module",
				exports: { ".": main, "./a": "./a.js", "./b": "./b.js" },
			});
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "bare-move-reload-ext", type: "module" }),
			"node_modules/moving-entry-dep/package.json": manifest("./a.js"),
			"node_modules/moving-entry-dep/a.js": 'export const value = "a";',
			"node_modules/moving-entry-dep/b.js": 'export const value = "b";',
			"index.js": [
				'import { value as main } from "moving-entry-dep";',
				'import { value as a } from "moving-entry-dep/a";',
				'import { value as b } from "moving-entry-dep/b";',
				"export const values = [main, a, b];",
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ values: ["a", "a", "b"] });
		await fs.writeFile(path.join(dir, "node_modules/moving-entry-dep/package.json"), manifest("./b.js"), "utf8");
		__resetLegacyPiResolutionCache();
		expect(await loadLegacyPiModule(entry)).toMatchObject({ values: ["b", "a", "b"] });
	});

	// A JSON file is no module of the graph (Bun reads it itself), but the load imports it again under its reload tag.
	it("evaluates the graph again when only a JSON file it imports changed", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "json-edit-reload-ext", type: "module" }),
			"settings.json": JSON.stringify({ value: "first" }),
			"index.js": 'import settings from "./settings.json"; export const value = settings.value;',
		});
		const entry = path.join(dir, "index.js");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "first" });
		await fs.writeFile(path.join(dir, "settings.json"), JSON.stringify({ value: "second" }), "utf8");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "second" });
	});

	// A `require()` caches a file by its path, not under the reload tag: a load that evaluates the graph again for an
	// edit to it must load it afresh, not return what it loaded first. A row for each format Bun's `require()` parses,
	// and for a file of an extension no loader claims, which Bun runs as CommonJS.
	const requiredDataFormats = [
		["json", '{"value":"first"}'],
		["jsonc", '{"value":"first"} // settings'],
		["json5", "{value: 'first',}"],
		["toml", 'value = "first"\n'],
		["yaml", "value: first\n"],
		["yml", "value: first\n"],
		["txt", "first"],
		["text", "first"],
		["md", "first"],
		["xml", "<value>first</value>"],
		["cfg", 'module.exports = { value: "first" };'],
	] as const;
	it.each(requiredDataFormats)(
		"evaluates the graph again when only a .%s file it requires changed, and reads it afresh",
		async (extension, original) => {
			const settings = `settings.${extension}`;
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `${extension}-require-reload-ext`, type: "module" }),
				[settings]: original,
				"index.js": `const settings = require("./${settings}"); export const value = JSON.stringify(settings);`,
			});
			const entry = path.join(dir, "index.js");
			const first = await loadLegacyPiModule(entry);
			expect((first as { value: string }).value).toContain("first");
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.writeFile(path.join(dir, settings), original.replace("first", "second"), "utf8");
			const edited = (await loadLegacyPiModule(entry)) as { value: string };
			expect({
				evaluatedAgain: edited !== first,
				readsTheEdit: edited.value.includes("second") && !edited.value.includes("first"),
			}).toEqual({ evaluatedAgain: true, readsTheEdit: true });
		},
	);

	// A CommonJS module's `require()` of a path it computes: the walk cannot see the file, so the load sees it as the
	// module requires it, keeps the load while it reads the same, and reads it afresh once it changed.
	it("evaluates the graph again when only a file a CommonJS module requires through a computed path changed", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "computed-require-reload-ext" }),
			"prompt.txt": "first",
			"index.cjs": [
				'const path = require("path");',
				'const name = ["prompt", "txt"].join(".");',
				"exports.value = JSON.stringify(require(path.join(__dirname, name)));",
			].join("\n"),
		});
		const entry = path.join(dir, "index.cjs");
		const first = await loadLegacyPiModule(entry);
		expect((first as { value: string }).value).toContain("first");
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.writeFile(path.join(dir, "prompt.txt"), "second", "utf8");
		const edited = (await loadLegacyPiModule(entry)) as { value: string };
		expect({
			evaluatedAgain: edited !== first,
			readsTheEdit: edited.value.includes("second") && !edited.value.includes("first"),
		}).toEqual({ evaluatedAgain: true, readsTheEdit: true });
	});

	it("evaluates the graph again when only a JSON file of a bare dependency it imports changed", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "bare-json-edit-reload-ext", type: "module" }),
			"node_modules/json-data-dep/package.json": JSON.stringify({ name: "json-data-dep", version: "1.0.0" }),
			"node_modules/json-data-dep/data.json": JSON.stringify({ value: "first" }),
			"index.js": 'import data from "json-data-dep/data.json"; export const value = data.value;',
		});
		const entry = path.join(dir, "index.js");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "first" });
		const data = path.join(dir, "node_modules/json-data-dep/data.json");
		await fs.writeFile(data, JSON.stringify({ value: "second" }), "utf8");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "second" });
	});

	// The walk spells a CommonJS module's require() of a dependency's data file as the file's path: the load reads the
	// specifier as the module wrote it, so an edit to the file evaluates the graph again and requires it afresh.
	it("evaluates the graph again when only a JSON file a CommonJS module requires from a bare dependency changed", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "cjs-bare-json-ext" }),
			"node_modules/json-conf/package.json": JSON.stringify({ name: "json-conf", version: "1.0.0" }),
			"node_modules/json-conf/settings.json": JSON.stringify({ value: "first" }),
			"index.cjs": 'exports.value = require("json-conf/settings.json").value;',
		});
		const entry = path.join(dir, "index.cjs");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ value: "first" });
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.writeFile(path.join(dir, "node_modules/json-conf/settings.json"), JSON.stringify({ value: "second" }));
		const edited = await loadLegacyPiModule(entry);
		expect({ evaluatedAgain: edited !== first, value: (edited as { value: string }).value }).toEqual({
			evaluatedAgain: true,
			value: "second",
		});
	});

	// Bun reads a data file a package `imports` alias selects itself; the load imports it again under its reload tag, as
	// it does a relative one, so a load that evaluates the graph again reads its current bytes. The relative path is
	// the control.
	const jsonImportSpecifiers = [
		["relative path", "./selected.json"],
		["literal alias", "#literal"],
		["conditional alias", "#conditional"],
	] as const;
	it.each(jsonImportSpecifiers)(
		"evaluates the graph again when only a JSON file it imports through a %s changed, and reads it afresh",
		async (mode, specifier) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({
					name: `json-${mode.replace(" ", "-")}-ext`,
					type: "module",
					imports: {
						"#literal": "./selected.json",
						"#conditional": { import: "./selected.json", require: "./unused.json" },
					},
				}),
				"selected.json": JSON.stringify({ value: "first" }),
				"unused.json": JSON.stringify({ value: "unused" }),
				"index.js": `import data from "${specifier}"; export const value = data.value;`,
			});
			const entry = path.join(dir, "index.js");
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ value: "first" });
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.writeFile(path.join(dir, "unused.json"), JSON.stringify({ value: "irrelevant edit" }));
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.writeFile(path.join(dir, "selected.json"), JSON.stringify({ value: "second" }));
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: edited !== first, value: (edited as { value: string }).value }).toEqual({
				evaluatedAgain: true,
				value: "second",
			});
		},
	);

	// A direct dependency's module is a module of its own each load (the extension imports it under the load's tag),
	// and so is a data file it imports through an alias or a package of its own, although its source imports keep
	// query-free paths.
	const dependencyJsonImports = [
		["its own alias", "#settings", "data-reader"],
		["another package", "data-store/settings.json", "data-store"],
	] as const;
	it.each(dependencyJsonImports)(
		"reads afresh a JSON file a dependency imports through %s when only that file changed",
		async (mode, specifier, owner) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `dependency-json-${owner}-ext`, type: "module" }),
				"node_modules/data-reader/package.json": JSON.stringify({
					name: "data-reader",
					version: "1.0.0",
					type: "module",
					exports: "./index.js",
					imports: { "#settings": "./settings.json" },
				}),
				"node_modules/data-reader/settings.json": JSON.stringify({ value: "first" }),
				"node_modules/data-reader/index.js": `import data from "${specifier}"; export const value = data.value;`,
				"node_modules/data-store/package.json": JSON.stringify({ name: "data-store", version: "1.0.0" }),
				"node_modules/data-store/settings.json": JSON.stringify({ value: "first" }),
				"index.js": 'export { value } from "data-reader";',
			});
			const entry = path.join(dir, "index.js");
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ value: "first" });
			expect(await loadLegacyPiModule(entry)).toBe(first);
			const settings = path.join(dir, "node_modules", owner, "settings.json");
			await fs.writeFile(settings, JSON.stringify({ value: "second" }));
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: edited !== first, value: (edited as { value: string }).value }).toEqual({
				evaluatedAgain: true,
				value: "second",
			});
		},
	);

	// A package whose `import` and `require` conditions select different JSON files: a load reads the one its caller's
	// condition selects, so an edit to that one alone evaluates the graph again and reads it afresh, and an edit to the
	// other one alone does not evaluate it again.
	it.each(["require", "import"] as const)(
		"evaluates the graph again only when the JSON file the %s condition selects changed, and reads it afresh",
		async condition => {
			const source =
				condition === "require"
					? 'const data = require("conditional-json-dep"); export const value = data.value;'
					: 'import data from "conditional-json-dep"; export const value = data.value;';
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `conditional-json-${condition}-ext`, type: "module" }),
				"node_modules/conditional-json-dep/package.json": JSON.stringify({
					name: "conditional-json-dep",
					version: "1.0.0",
					exports: { import: "./import.json", require: "./require.json" },
				}),
				"node_modules/conditional-json-dep/import.json": JSON.stringify({ value: "first import" }),
				"node_modules/conditional-json-dep/require.json": JSON.stringify({ value: "first require" }),
				"index.js": source,
			});
			const entry = path.join(dir, "index.js");
			const dependency = path.join(dir, "node_modules/conditional-json-dep");
			const unused = condition === "require" ? "import" : "require";
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ value: `first ${condition}` });
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.writeFile(
				path.join(dependency, `${condition}.json`),
				JSON.stringify({ value: `second ${condition}` }),
			);
			const edited = await loadLegacyPiModule(entry);
			await fs.writeFile(path.join(dependency, `${unused}.json`), JSON.stringify({ value: `second ${unused}` }));
			const afterUnusedEdit = await loadLegacyPiModule(entry);
			expect({
				evaluatedAgain: edited !== first,
				value: (edited as { value: string }).value,
				evaluatedAgainForUnused: afterUnusedEdit !== edited,
			}).toEqual({ evaluatedAgain: true, value: `second ${condition}`, evaluatedAgainForUnused: false });
		},
	);

	// Issue #1674's own pattern: a module reads an asset at init. The asset is no module and no import of the graph, so
	// only the read shows a later load that it changed: the load keeps each file its graph read, and is reused only
	// while each reads the same. A row for each way a module reaches fs.
	const assetReads: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
		[
			"a named import",
			"index.js",
			{
				"index.js": [
					'import { readFileSync } from "node:fs";',
					'import { join } from "node:path";',
					'export const html = readFileSync(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"the default import",
			"index.js",
			{
				"index.js": [
					'import fs from "fs";',
					'import { join } from "node:path";',
					'export const html = fs.readFileSync(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"fs/promises",
			"index.js",
			{
				"index.js": [
					'import { readFile } from "node:fs/promises";',
					'import { join } from "node:path";',
					'export const html = await readFile(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"a callback",
			"index.js",
			{
				"index.js": [
					'import { readFile } from "node:fs";',
					'import { join } from "node:path";',
					"export const html = await new Promise((resolve, reject) =>",
					'	readFile(join(import.meta.dir, "ui.html"), "utf8", (error, text) => (error ? reject(error) : resolve(text))),',
					");",
				].join("\n"),
			},
		],
		[
			"an ES module's require()",
			"index.js",
			{
				"index.js": [
					'const { readFileSync } = require("node:fs");',
					'import { join } from "node:path";',
					'export const html = readFileSync(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"a CommonJS module's require()",
			"index.cjs",
			{
				"index.cjs": [
					'const fs = require("fs");',
					'const path = require("path");',
					'exports.html = fs.readFileSync(path.join(__dirname, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"a module the entry imports",
			"index.js",
			{
				"index.js": 'export { html } from "./ui.js";',
				"ui.js": [
					'import { readFileSync } from "node:fs";',
					'import { join } from "node:path";',
					'export const html = readFileSync(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
	];
	it.each(assetReads)(
		"evaluates the graph again when only an asset it reads at init through %s changed, and reads it afresh",
		async (mode, entryName, files) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `asset-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"ui.html": "<p>first</p>",
				...files,
			});
			const entry = path.join(dir, entryName);
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ html: "<p>first</p>" });
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: edited !== first, html: (edited as { html: string }).html }).toEqual({
				evaluatedAgain: true,
				html: "<p>second</p>",
			});
		},
	);

	it("evaluates the graph again when only a directory it lists at init changed, and lists it afresh", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "listing-reload-ext", type: "module" }),
			"prompts/a.md": "a",
			"index.js": [
				'import { readdirSync } from "node:fs";',
				'import { join } from "node:path";',
				'export const names = readdirSync(join(import.meta.dir, "prompts")).sort();',
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ names: ["a.md"] });
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.writeFile(path.join(dir, "prompts/b.md"), "b", "utf8");
		const edited = await loadLegacyPiModule(entry);
		expect({ evaluatedAgain: edited !== first, names: (edited as { names: string[] }).names }).toEqual({
			evaluatedAgain: true,
			names: ["a.md", "b.md"],
		});
	});

	// A read no later call repeats leaves the load unseen: each load evaluates the graph again, as without the reuse,
	// and so reads the asset afresh.
	const unseenReads: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
		[
			"a read stream",
			"index.js",
			{
				"index.js": [
					'import { createReadStream } from "node:fs";',
					'import { join } from "node:path";',
					"const chunks = [];",
					'for await (const chunk of createReadStream(join(import.meta.dir, "ui.html"))) chunks.push(chunk);',
					'export const html = Buffer.concat(chunks).toString("utf8");',
				].join("\n"),
			},
		],
		[
			"Bun.file",
			"index.js",
			{
				"index.js": [
					'import { join } from "node:path";',
					'export const html = await Bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
	];
	it.each(unseenReads)(
		"evaluates the graph again at each load when it reads an asset at init through %s, and reads it afresh",
		async (mode, entryName, files) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `unseen-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"ui.html": "<p>first</p>",
				...files,
			});
			const entry = path.join(dir, entryName);
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ html: "<p>first</p>" });
			const again = await loadLegacyPiModule(entry);
			await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: again !== first, html: (edited as { html: string }).html }).toEqual({
				evaluatedAgain: true,
				html: "<p>second</p>",
			});
		},
	);

	// A source module the graph requires outside itself runs where no read is seen, so each load evaluates the graph
	// again. The module stays in the require cache, where another live extension may hold it: the graph gets the
	// instance it got first, with what that instance read when it was first required.
	const sourceModulesRequiredOutside: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
		[
			"a CommonJS file an ES module requires",
			"index.js",
			{
				"index.js": 'export const reader = require("./reader.cjs");',
				"reader.cjs":
					'exports.html = require("fs").readFileSync(require("path").join(__dirname, "ui.html"), "utf8");',
			},
		],
		[
			"a module a CommonJS module requires through a computed path",
			"index.cjs",
			{
				"index.cjs": [
					'const path = require("path");',
					'exports.reader = require(path.join(__dirname, ["reader", "cjs"].join(".")));',
				].join("\n"),
				"reader.cjs":
					'exports.html = require("fs").readFileSync(require("path").join(__dirname, "ui.html"), "utf8");',
			},
		],
	];
	it.each(sourceModulesRequiredOutside)(
		"evaluates the graph again at each load when it reads an asset at init through %s, and keeps that module",
		async (mode, entryName, files) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `outside-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"ui.html": "<p>first</p>",
				...files,
			});
			const entry = path.join(dir, entryName);
			type Loaded = { reader: { html: string } };
			const first = (await loadLegacyPiModule(entry)) as Loaded;
			expect(first.reader.html).toBe("<p>first</p>");
			const again = (await loadLegacyPiModule(entry)) as Loaded;
			await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
			const edited = (await loadLegacyPiModule(entry)) as Loaded;
			expect({
				evaluatedAgain: again !== first && edited !== again,
				sameReader: again.reader === first.reader && edited.reader === first.reader,
			}).toEqual({ evaluatedAgain: true, sameReader: true });
		},
	);

	// Reuse is the exception: a load whose graph does I/O no tracked fs sees is evaluated again at each load, so it
	// reads the asset afresh. A row for each such way: Bun's own APIs (by any spelling), `fetch`, a child process, a
	// worker, a computed `import()`, an fs function the tracker does not know, the spellings of `process`,
	// `import.meta`, `require`, `Function` and the global object that reach them, and a host package's I/O.
	const unseenIo: ReadonlyArray<readonly [string, Record<string, string>]> = [
		[
			"Bun.file taken by destructuring",
			{
				"index.js": [
					'import { join } from "node:path";',
					"const { file } = Bun;",
					'export const html = await file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"fetch of a file: URL",
			{ "index.js": 'export const html = await (await fetch(new URL("./ui.html", import.meta.url))).text();' },
		],
		[
			"the Bun shell's cat",
			{
				"index.js": [
					'import { join } from "node:path";',
					`export const html = await Bun.$\`cat \${join(import.meta.dir, "ui.html")}\`.text();`,
				].join("\n"),
			},
		],
		[
			"execFileSync of cat",
			{
				"index.js": [
					'import { execFileSync } from "node:child_process";',
					'import { join } from "node:path";',
					'export const html = execFileSync("cat", [join(import.meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"a child process that reads it with fs",
			{
				"index.js": [
					'import { execFileSync } from "node:child_process";',
					'const source = \'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8"))\';',
					'export const html = execFileSync(process.execPath, ["-e", source, import.meta.dir + "/ui.html"], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"a worker that reads it with fs",
			{
				"index.js": [
					'const worker = new Worker(new URL("./worker.ts", import.meta.url));',
					"const { promise, resolve, reject } = Promise.withResolvers();",
					"worker.onmessage = event => resolve(event.data);",
					"worker.onerror = reject;",
					"export const html = await promise.finally(() => worker.terminate());",
				].join("\n"),
				"worker.ts":
					'import { readFileSync } from "node:fs"; self.postMessage(readFileSync(import.meta.dir + "/ui.html", "utf8"));',
			},
		],
		[
			"an fs function the tracker does not know",
			{
				"index.js": [
					'import fs from "node:fs";',
					'import { join } from "node:path";',
					'export const html = fs.ompStubRead(join(import.meta.dir, "ui.html"));',
				].join("\n"),
			},
		],
		[
			"Bun.file, read off globalThis by a computed key",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const name = ["Bu", "n"].join("");',
					'export const html = await globalThis[name].file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Bun.file, read off globalThis by a computed key behind a type assertion",
			{
				"index.js": 'export { html } from "./reader.ts";',
				"reader.ts": [
					'import { join } from "node:path";',
					'const name = ["Bu", "n"].join("");',
					"const bun = (globalThis as Record<string, unknown>)[name] as typeof Bun;",
					'export const html = await bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Bun.file, read off global by a computed key in a CommonJS module",
			{
				"index.js": ['import read from "./reader.cjs";', "export const html = await read();"].join("\n"),
				"reader.cjs": [
					'const { join } = require("node:path");',
					'const name = ["Bu", "n"].join("");',
					'module.exports = () => global[name].file(join(__dirname, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Bun, read off globalThis.globalThis by a computed key",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const name = ["Bu", "n"].join("");',
					'export const html = await globalThis.globalThis[name].file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			'Bun, read by a computed key off globalThis["globalThis"] held in a constant',
			{
				"index.js": [
					'import { join } from "node:path";',
					'const name = ["Bu", "n"].join("");',
					'const realm = globalThis["globalThis"];',
					'export const html = await realm[name].file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Bun, read off self by Reflect.get",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const bun = Reflect.get(self, ["Bu", "n"].join(""));',
					'export const html = await bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"getBuiltinModule destructured from process under another name",
			{
				"index.js": [
					'import { join } from "node:path";',
					"const { getBuiltinModule: load } = process;",
					'const { execFileSync } = load("node:child_process");',
					'export const html = execFileSync("cat", [join(import.meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"process read by a computed key",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const name = ["getBuiltin", "Module"].join("");',
					'const { execFileSync } = process[name]("node:child_process");',
					'export const html = execFileSync("cat", [join(import.meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"process read by a computed key behind a type assertion",
			{
				"index.js": 'export { html } from "./reader.ts";',
				"reader.ts": [
					'import { join } from "node:path";',
					'const method = ["getBuiltin", "Module"].join("");',
					'const fs = (process as typeof process)[method]("node:fs");',
					'export const html = fs.readFileSync(join(import.meta.dir, "ui.html"), "utf8");',
				].join("\n"),
			},
		],
		[
			"node:process imported under another name",
			{
				"index.js": [
					'import proc from "node:process";',
					'import { join } from "node:path";',
					'const { execFileSync } = proc.getBuiltinModule("node:child_process");',
					'export const html = execFileSync("cat", [join(import.meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"import.meta taken as a value",
			{
				"index.js": [
					'import { join } from "node:path";',
					"const meta = import.meta;",
					'const { execFileSync } = meta.require("node:child_process");',
					'export const html = execFileSync("cat", [join(meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"require.call in an ES module",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const { execFileSync } = require.call(null, "node:child_process");',
					'export const html = execFileSync("cat", [join(import.meta.dir, "ui.html")], { encoding: "utf8" });',
				].join("\n"),
			},
		],
		[
			"Function reached through an arrow function's constructor",
			{
				"index.js": [
					'import { join } from "node:path";',
					"const make = (() => {}).constructor;",
					'const bun = make("return " + ["Bu", "n"].join(""))();',
					'export const html = await bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Function reached through a destructured constructor",
			{
				"index.js": [
					'import { join } from "node:path";',
					"const { constructor: make } = () => {};",
					'const bun = make("return " + ["Bu", "n"].join(""))();',
					'export const html = await bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"Function reached through Reflect.get with the key constructor",
			{
				"index.js": [
					'import { join } from "node:path";',
					'const make = Reflect.get(() => {}, "constructor");',
					'const bun = make("return " + ["Bu", "n"].join(""))();',
					'export const html = await bun.file(join(import.meta.dir, "ui.html")).text();',
				].join("\n"),
			},
		],
		[
			"peekFileSync imported from pi-utils",
			{
				"index.js": [
					'import { peekFileSync } from "@oh-my-pi/pi-utils";',
					'import { join } from "node:path";',
					'export const html = peekFileSync(join(import.meta.dir, "ui.html"), 4096, bytes => new TextDecoder().decode(bytes));',
				].join("\n"),
			},
		],
		[
			"peekFileSync imported from a pi-utils subpath",
			{
				"index.js": [
					'import { peekFileSync } from "@oh-my-pi/pi-utils/peek-file";',
					'import { join } from "node:path";',
					'export const html = peekFileSync(join(import.meta.dir, "ui.html"), 4096, bytes => new TextDecoder().decode(bytes));',
				].join("\n"),
			},
		],
		[
			"pi-utils imported as a namespace, by a legacy scope",
			{
				"index.js": [
					'import * as utils from "@mariozechner/pi-utils";',
					'import { join } from "node:path";',
					'export const html = utils.peekFileSync(join(import.meta.dir, "ui.html"), 4096, bytes => new TextDecoder().decode(bytes));',
				].join("\n"),
			},
		],
	];
	it.each(unseenIo)(
		"evaluates the graph again when it reads an asset at init through %s, and reads it afresh",
		async (mode, files) => {
			// A function set on the process's fs at run time, as a later Bun could add one: no list names it.
			const nodeFs = createRequire(import.meta.url)("node:fs") as Record<string, unknown>;
			nodeFs.ompStubRead = (file: string) =>
				(nodeFs.readFileSync as (file: string, encoding: string) => string)(file, "utf8");
			try {
				const dir = await writePackage({
					"package.json": JSON.stringify({ name: `unseen-io-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
					"ui.html": "<p>first</p>",
					...files,
				});
				const entry = path.join(dir, "index.js");
				const first = await loadLegacyPiModule(entry);
				expect(first).toMatchObject({ html: "<p>first</p>" });
				await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
				const edited = await loadLegacyPiModule(entry);
				expect({ evaluatedAgain: edited !== first, html: (edited as { html: string }).html }).toEqual({
					evaluatedAgain: true,
					html: "<p>second</p>",
				});
			} finally {
				delete nodeFs.ompStubRead;
			}
		},
	);

	// A listing no tracked fs read: each load lists the directory afresh.
	const unseenListings: ReadonlyArray<readonly [string, string]> = [
		[
			"fs.globSync",
			[
				'import { globSync } from "node:fs";',
				'export const names = globSync("prompts/*.md", { cwd: import.meta.dir }).map(name => name.slice("prompts/".length)).sort();',
			].join("\n"),
		],
		[
			"Bun.Glob",
			'export const names = [...new Bun.Glob("*.md").scanSync({ cwd: import.meta.dir + "/prompts" })].sort();',
		],
		[
			"glob from pi-natives",
			[
				'import { glob } from "@oh-my-pi/pi-natives";',
				'const { matches } = await glob({ pattern: "*.md", path: import.meta.dir + "/prompts", gitignore: false });',
				"export const names = matches.map(match => match.path).sort();",
			].join("\n"),
		],
	];
	it.each(unseenListings)(
		"evaluates the graph again when it lists a directory at init through %s, and lists it afresh",
		async (mode, source) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `unseen-list-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"prompts/a.md": "a",
				"index.js": source,
			});
			const entry = path.join(dir, "index.js");
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ names: ["a.md"] });
			await fs.writeFile(path.join(dir, "prompts/b.md"), "b", "utf8");
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: edited !== first, names: (edited as { names: string[] }).names }).toEqual({
				evaluatedAgain: true,
				names: ["a.md", "b.md"],
			});
		},
	);

	// The global object used as a value hands it anywhere, by each of its names: each load evaluates the graph again.
	it.each(["self", "window"])(
		"evaluates the graph again when it reads an asset at init through Bun, off %s used as a value",
		async alias => {
			const descriptor = Object.getOwnPropertyDescriptor(globalThis, alias);
			Object.defineProperty(globalThis, alias, { value: globalThis, configurable: true });
			try {
				const dir = await writePackage({
					"package.json": JSON.stringify({ name: `global-value-${alias}-ext`, type: "module" }),
					"ui.html": "<p>first</p>",
					"index.js": [
						'import { join } from "node:path";',
						'const name = ["Bu", "n"].join("");',
						`const realm = ${alias};`,
						'export const html = await realm[name].file(join(import.meta.dir, "ui.html")).text();',
					].join("\n"),
				});
				const entry = path.join(dir, "index.js");
				const first = await loadLegacyPiModule(entry);
				expect(first).toMatchObject({ html: "<p>first</p>" });
				await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
				const edited = await loadLegacyPiModule(entry);
				expect({ evaluatedAgain: edited !== first, html: (edited as { html: string }).html }).toEqual({
					evaluatedAgain: true,
					html: "<p>second</p>",
				});
			} finally {
				if (descriptor) Object.defineProperty(globalThis, alias, descriptor);
				else Reflect.deleteProperty(globalThis, alias);
			}
		},
	);

	// A computed key that is a comma expression: the load helper takes its last operand, and the others run once.
	const commaKeys: ReadonlyArray<readonly [string, Record<string, string>]> = [
		[
			"globalThis[(++n, key)]",
			{
				"index.js": [
					'const key = Symbol.for("omp.test.legacy-inplace-comma");',
					"let n = 0;",
					"export const value = globalThis[(++n, key)];",
					"export { n };",
				].join("\n"),
			},
		],
		[
			"self[++n, key]",
			{
				"index.js": [
					'const key = Symbol.for("omp.test.legacy-inplace-comma");',
					"let n = 0;",
					"export const value = self[++n, key];",
					"export { n };",
				].join("\n"),
			},
		],
		[
			"global[(++n, key)] in a CommonJS module",
			{
				"index.js": ['import state from "./state.cjs";', "export const { n, value } = state;"].join("\n"),
				"state.cjs": [
					'const key = Symbol.for("omp.test.legacy-inplace-comma");',
					"let n = 0;",
					"const value = global[(++n, key)];",
					"module.exports = { n, value };",
				].join("\n"),
			},
		],
	];
	it.each(commaKeys)(
		"reads the global object by the comma-expression key %s as its last operand",
		async (mode, files) => {
			const key = Symbol.for("omp.test.legacy-inplace-comma");
			Reflect.set(globalThis, key, "last operand");
			try {
				const dir = await writePackage({
					"package.json": JSON.stringify({ name: `comma-key-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
					...files,
				});
				const loaded = (await loadLegacyPiModule(path.join(dir, "index.js"))) as { n: number; value: string };
				expect([loaded.n, loaded.value]).toEqual([1, "last operand"]);
			} finally {
				Reflect.deleteProperty(globalThis, key);
			}
		},
	);

	it("imports by a comma-expression specifier as its last operand", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "comma-import-ext", type: "module" }),
			"index.js": 'let n = 0;\nexport const { value } = await import((++n, "./dep.js"));\nexport { n };',
			"dep.js": 'export const value = "dependency";',
		});
		const loaded = (await loadLegacyPiModule(path.join(dir, "index.js"))) as { n: number; value: string };
		expect([loaded.n, loaded.value]).toEqual([1, "dependency"]);
	});

	// A name of the global object a module binds itself is that binding: no load helper reads it as the global object,
	// and no helper call the load adds reaches its helper through it.
	const localGlobalObjects: ReadonlyArray<readonly [string, Record<string, string>]> = [
		[
			"a constant named globalThis, read by a computed key",
			{
				"index.js": [
					'const globalThis = { field: "local object" };',
					'const key = ["fi", "eld"].join("");',
					"export const value = globalThis[key];",
				].join("\n"),
			},
		],
		[
			"a parameter named self, read by a computed key",
			{
				"index.js": [
					'const key = ["fi", "eld"].join("");',
					"const read = self => self[key];",
					'export const value = read({ field: "local object" });',
				].join("\n"),
			},
		],
		[
			"a parameter named global, read by a computed key in a CommonJS module",
			{
				"index.js": ['import state from "./state.cjs";', "export const value = state.value;"].join("\n"),
				"state.cjs": [
					'const key = ["fi", "eld"].join("");',
					'module.exports = (global => ({ value: global[key] }))({ field: "local object" });',
				].join("\n"),
			},
		],
		[
			"a constant named globalThis beside a computed import()",
			{
				"index.js": [
					"const globalThis = {};",
					'const specifier = ["./dep", ".js"].join("");',
					"export const { value } = await import(specifier);",
					"export const local = globalThis;",
				].join("\n"),
				"dep.js": 'export const value = "local object";',
			},
		],
	];
	it.each(localGlobalObjects)("loads a module with %s as that binding", async (mode, files) => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: `local-global-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
			...files,
		});
		const loaded = (await loadLegacyPiModule(path.join(dir, "index.js"))) as { value: string };
		expect(loaded.value).toBe("local object");
	});

	// Spellings that read nothing outside the graph: the unchanged graph is evaluated once.
	const reusableSpellings: ReadonlyArray<readonly [string, Record<string, string>]> = [
		[
			"a constant named self used as a value",
			{
				"index.js": [
					'const self = { field: "local object" };',
					"const realm = self;",
					"export const value = realm.field;",
				].join("\n"),
			},
		],
		[
			"a constructor compared and read for its name",
			{
				"index.js": [
					"const value = {};",
					'export const plain = value.constructor === Object && value.constructor.name === "Object";',
				].join("\n"),
			},
		],
		[
			"the string constructor as a property key, compared and switched on",
			{
				"index.js": [
					'const keys = Object.keys({ a: 1, "constructor": 2 });',
					"let seen = 0;",
					"switch (keys[1]) {",
					'\tcase "constructor":',
					"\t\tseen++;",
					"}",
					'export const kept = keys.filter(key => key !== "constructor").length + seen;',
				].join("\n"),
			},
		],
		[
			"process members and an env destructuring",
			{
				"index.js": [
					"const { env } = process;",
					'export const ok = typeof process.cwd() === "string" && typeof env === "object";',
				].join("\n"),
			},
		],
		[
			"import.meta read for its location",
			{
				"index.js": 'export const ok = typeof import.meta.dir === "string" && typeof import.meta.url === "string";',
			},
		],
		[
			"require.main compared in a CommonJS module",
			{
				"index.js": ['import state from "./state.cjs";', "export const main = state.main;"].join("\n"),
				"state.cjs": "module.exports = { main: require.main === module };",
			},
		],
		[
			"globalThis destructured for setTimeout",
			{ "index.js": 'const { setTimeout: later } = globalThis;\nexport const ok = typeof later === "function";' },
		],
		[
			"an I/O-free export of pi-utils",
			{ "index.js": 'import { slugify } from "@oh-my-pi/pi-utils";\nexport const slug = slugify("A B");' },
		],
		[
			"an I/O-free pi-utils subpath",
			{
				"index.js":
					'import { formatBytes } from "@oh-my-pi/pi-utils/format";\nexport const size = formatBytes(2048);',
			},
		],
	];
	it.each(reusableSpellings)("evaluates an unchanged extension graph once through %s", async (mode, files) => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: `reusable-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
			...files,
		});
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(await loadLegacyPiModule(entry)).toBe(first);
	});

	// Another extension's state on the global object, read at init. When the extension that writes it changes and
	// loads again, every other extension is evaluated again and reads it afresh; while none changes, each is reused.
	const sharedGlobalState: ReadonlyArray<readonly [string, (version: number) => string, string, () => void]> = [
		[
			"by a symbol key",
			version =>
				`globalThis[Symbol.for("omp.test.legacy-inplace-shared-bus")] = { version: ${version} };\nexport const wrote = ${version};`,
			'export const seen = globalThis[Symbol.for("omp.test.legacy-inplace-shared-bus")]?.version ?? null;',
			() => Reflect.deleteProperty(globalThis, Symbol.for("omp.test.legacy-inplace-shared-bus")),
		],
		[
			"by a static name",
			version =>
				`globalThis.__ompLegacyInplaceSharedBus = { version: ${version} };\nexport const wrote = ${version};`,
			"export const seen = globalThis.__ompLegacyInplaceSharedBus?.version ?? null;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceSharedBus"),
		],
		[
			"on a built-in, through Object.defineProperty",
			version =>
				`Object.defineProperty(Symbol, "ompLegacyInplaceSharedBus", { value: { version: ${version} }, configurable: true });\nexport const wrote = ${version};`,
			"export const seen = Symbol.ompLegacyInplaceSharedBus?.version ?? null;",
			() => Reflect.deleteProperty(Symbol, "ompLegacyInplaceSharedBus"),
		],
	];
	it.each(sharedGlobalState)(
		"evaluates another extension again when one that writes the global object %s changes",
		async (mode, writerSource, readerSource, cleanup) => {
			const slug = mode.replace(/\W+/g, "-");
			const writerDir = await writePackage({
				"package.json": JSON.stringify({ name: `shared-writer-${slug}-ext`, type: "module" }),
				"index.js": writerSource(1),
			});
			const readerDir = await writePackage({
				"package.json": JSON.stringify({ name: `shared-reader-${slug}-ext`, type: "module" }),
				"index.js": readerSource,
			});
			const writer = path.join(writerDir, "index.js");
			const reader = path.join(readerDir, "index.js");
			type Written = { wrote: number };
			type Seen = { seen: number | null };
			try {
				const w1 = (await loadLegacyPiModule(writer)) as Written;
				const r1 = (await loadLegacyPiModule(reader)) as Seen;
				const reused = (await loadLegacyPiModule(writer)) === w1 && (await loadLegacyPiModule(reader)) === r1;
				await fs.writeFile(writer, writerSource(2), "utf8");
				const w2 = (await loadLegacyPiModule(writer)) as Written;
				const r2 = (await loadLegacyPiModule(reader)) as Seen;
				expect({ first: [w1.wrote, r1.seen], reused, edited: [w2.wrote, r2.seen] }).toEqual({
					first: [1, 1],
					reused: true,
					edited: [2, 2],
				});
			} finally {
				cleanup();
			}
		},
	);

	it("evaluates the graph again when the host replaced a global it read by a computed key", async () => {
		const key = Symbol.for("omp.test.legacy-inplace-host-state");
		Reflect.set(globalThis, key, "original");
		try {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: "host-state-ext", type: "module" }),
				"index.js": [
					'const key = Symbol.for("omp.test.legacy-inplace-host-state");',
					"export const value = globalThis[key];",
				].join("\n"),
			});
			const entry = path.join(dir, "index.js");
			const first = (await loadLegacyPiModule(entry)) as { value: string };
			const reused = (await loadLegacyPiModule(entry)) === first;
			Reflect.set(globalThis, key, "changed");
			const second = (await loadLegacyPiModule(entry)) as { value: string };
			expect({ first: first.value, reused, second: second.value }).toEqual({
				first: "original",
				reused: true,
				second: "changed",
			});
		} finally {
			Reflect.deleteProperty(globalThis, key);
		}
	});

	// A global a module reads that can answer otherwise while what the global object holds stays the same: an
	// accessor, or a value that runs code when used (a function, a proxy, an instance of a class). The load is not
	// reused, so the graph reads afresh.
	const readAsset = (asset: string) => (): Promise<string> => Bun.file(asset).text();
	const assetProxy = (asset: string): object =>
		new Proxy(
			{},
			{
				has: (_target, name) => name === "read",
				get: (_target, name) => (name === "read" ? readAsset(asset) : undefined),
			},
		);
	class AssetStore {
		readonly #file: string;
		constructor(file: string) {
			this.#file = file;
		}
		read(): Promise<string> {
			return Bun.file(this.#file).text();
		}
	}
	const codeRunningGlobals: ReadonlyArray<readonly [string, string, string, (asset: string) => PropertyDescriptor]> = [
		[
			"a getter read by a computed key",
			"index.js",
			'const key = ["__ompLegacyInplace", "CodeGlobal"].join("");\nexport const value = await globalThis[key];',
			asset => ({ get: readAsset(asset) }),
		],
		[
			"a proxy read by a static name",
			"index.js",
			"export const value = await globalThis.__ompLegacyInplaceCodeGlobal.read();",
			asset => ({ value: assetProxy(asset) }),
		],
		[
			"a proxy a CommonJS with statement reads",
			"index.cjs",
			"with (globalThis.__ompLegacyInplaceCodeGlobal) { exports.value = read(); }",
			asset => ({ value: assetProxy(asset) }),
		],
		[
			"a plain object holding a method",
			"index.js",
			"export const value = await globalThis.__ompLegacyInplaceCodeGlobal.read();",
			asset => ({ value: { read: readAsset(asset) } }),
		],
		[
			"an instance of a class",
			"index.js",
			"export const value = await globalThis.__ompLegacyInplaceCodeGlobal.read();",
			asset => ({ value: new AssetStore(asset) }),
		],
	];
	it.each(codeRunningGlobals)(
		"evaluates the graph again when a global it read is %s, which may answer otherwise",
		async (mode, entryName, source, descriptor) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `code-global-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"asset.txt": "before",
				[entryName]: source,
			});
			const asset = path.join(dir, "asset.txt");
			const entry = path.join(dir, entryName);
			const value = async (): Promise<unknown> => {
				const loaded = await loadLegacyPiModule(entry);
				return isRecord(loaded) ? await loaded.value : undefined;
			};
			Object.defineProperty(globalThis, "__ompLegacyInplaceCodeGlobal", {
				configurable: true,
				...descriptor(asset),
			});
			try {
				const first = await value();
				await fs.writeFile(asset, "after", "utf8");
				expect({ first, second: await value() }).toEqual({ first: "before", second: "after" });
			} finally {
				Reflect.deleteProperty(globalThis, "__ompLegacyInplaceCodeGlobal");
			}
		},
	);

	it("evaluates the graph again when a global it read by its bare name changed", async () => {
		Reflect.set(globalThis, "__ompLegacyInplaceBareState", "first");
		try {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: "bare-global-ext", type: "module" }),
				"index.js": "export const value = __ompLegacyInplaceBareState;",
			});
			const entry = path.join(dir, "index.js");
			const first = (await loadLegacyPiModule(entry)) as { value: string };
			const reused = (await loadLegacyPiModule(entry)) === first;
			Reflect.set(globalThis, "__ompLegacyInplaceBareState", "second");
			const second = (await loadLegacyPiModule(entry)) as { value: string };
			expect({ first: first.value, reused, second: second.value }).toEqual({
				first: "first",
				reused: true,
				second: "second",
			});
		} finally {
			Reflect.deleteProperty(globalThis, "__ompLegacyInplaceBareState");
		}
	});

	// Loads that read or write the global object while nothing they read changes are reused.
	const reusedGlobalUses: ReadonlyArray<readonly [string, string, () => void]> = [
		[
			"reads a primitive global by a static name",
			"globalThis.__ompLegacyInplaceReusedState ??= 7;\nexport const value = globalThis.__ompLegacyInplaceReusedState;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceReusedState"),
		],
		[
			"writes a function to the global object, which it does not read",
			"globalThis.__ompLegacyInplaceReusedState = () => 1;\nexport const value = 1;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceReusedState"),
		],
		[
			"keeps counts, a Set and WeakRefs under a symbol key",
			[
				'const key = Symbol.for("omp.test.legacy-inplace-reused-marker");',
				"const state = (globalThis[key] ??= { evaluations: 0, seen: new Set(), markers: [] });",
				"state.evaluations++;",
				'state.seen.add("x");',
				"state.markers.push(new WeakRef({}));",
				"export const value = state.evaluations;",
			].join("\n"),
			() => Reflect.deleteProperty(globalThis, Symbol.for("omp.test.legacy-inplace-reused-marker")),
		],
	];
	it.each(reusedGlobalUses)(
		"evaluates an unchanged extension graph once when it %s",
		async (mode, source, cleanup) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `reused-global-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"index.js": source,
			});
			const entry = path.join(dir, "index.js");
			try {
				const first = await loadLegacyPiModule(entry);
				expect(await loadLegacyPiModule(entry)).toBe(first);
			} finally {
				cleanup();
			}
		},
	);

	// A writer whose edited evaluation is still running when a reader loads: the reader reads what the writer had
	// not yet written, so its next load evaluates it again.
	const racedWrites: ReadonlyArray<readonly [string, (version: number) => string, string, () => void]> = [
		[
			"by a static name",
			version => `globalThis.__ompLegacyInplaceRacedState = ${version};`,
			"export const value = globalThis.__ompLegacyInplaceRacedState;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceRacedState"),
		],
		[
			"on a built-in, through Object.defineProperty",
			version =>
				`Object.defineProperty(Symbol, "ompLegacyInplaceRacedState", { value: ${version}, configurable: true });`,
			"export const value = Symbol.ompLegacyInplaceRacedState;",
			() => Reflect.deleteProperty(Symbol, "ompLegacyInplaceRacedState"),
		],
	];
	it.each(racedWrites)(
		"evaluates a reader again when it loaded while an edited writer %s was still evaluating",
		async (mode, write, readerSource, cleanup) => {
			const slug = mode.replace(/\W+/g, "-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			Reflect.set(globalThis, "__ompLegacyInplaceRaceLatch", { entered: entered.resolve, release: release.promise });
			let pending: Promise<unknown> | undefined;
			try {
				const writerDir = await writePackage({
					"package.json": JSON.stringify({ name: `raced-writer-${slug}-ext`, type: "module" }),
					"index.js": `${write(1)}\nexport const value = 1;`,
				});
				const readerDir = await writePackage({
					"package.json": JSON.stringify({ name: `raced-reader-${slug}-ext`, type: "module" }),
					"index.js": readerSource,
				});
				const writer = path.join(writerDir, "index.js");
				const reader = path.join(readerDir, "index.js");
				const value = async (entry: string): Promise<unknown> =>
					((await loadLegacyPiModule(entry)) as { value: unknown }).value;
				const before = [await value(writer), await value(reader)];
				await fs.writeFile(
					writer,
					[
						"const latch = globalThis.__ompLegacyInplaceRaceLatch;",
						"latch.entered();",
						"await latch.release;",
						write(2),
						"export const value = 2;",
					].join("\n"),
					"utf8",
				);
				pending = value(writer);
				await Promise.race([
					entered.promise,
					pending.then(() => {
						throw new Error("the writer did not reach its latch");
					}),
				]);
				const during = await value(reader);
				release.resolve();
				const written = await pending;
				expect({ before, during, written, after: await value(reader) }).toEqual({
					before: [1, 1],
					during: 1,
					written: 2,
					after: 2,
				});
			} finally {
				release.resolve();
				await pending?.catch(() => {});
				Reflect.deleteProperty(globalThis, "__ompLegacyInplaceRaceLatch");
				cleanup();
			}
		},
	);

	// A writer that also does I/O no tracked fs sees, whose tracked read changed: its other extensions read afresh.
	const mixedWrites: ReadonlyArray<readonly [string, string, string, () => void]> = [
		[
			"by a static name",
			"globalThis.__ompLegacyInplaceMixedState = value;",
			"export const value = globalThis.__ompLegacyInplaceMixedState;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceMixedState"),
		],
		[
			"on a built-in, through Object.defineProperty",
			'Object.defineProperty(Symbol, "ompLegacyInplaceMixedState", { value, configurable: true });',
			"export const value = Symbol.ompLegacyInplaceMixedState;",
			() => Reflect.deleteProperty(Symbol, "ompLegacyInplaceMixedState"),
		],
	];
	it.each(mixedWrites)(
		"evaluates a reader again when a writer %s with unseen I/O read a changed file",
		async (mode, write, readerSource, cleanup) => {
			const slug = mode.replace(/\W+/g, "-");
			try {
				const writerDir = await writePackage({
					"package.json": JSON.stringify({ name: `mixed-writer-${slug}-ext`, type: "module" }),
					"asset.txt": "before",
					"index.js": [
						'import { readFileSync } from "node:fs";',
						'const value = readFileSync(import.meta.dir + "/asset.txt", "utf8");',
						'if (typeof Bun.version !== "string") throw new Error("no runtime version");',
						write,
						"export { value };",
					].join("\n"),
				});
				const readerDir = await writePackage({
					"package.json": JSON.stringify({ name: `mixed-reader-${slug}-ext`, type: "module" }),
					"index.js": readerSource,
				});
				const writer = path.join(writerDir, "index.js");
				const reader = path.join(readerDir, "index.js");
				const value = async (entry: string): Promise<unknown> =>
					((await loadLegacyPiModule(entry)) as { value: unknown }).value;
				const before = [await value(writer), await value(reader)];
				await fs.writeFile(path.join(writerDir, "asset.txt"), "after", "utf8");
				expect({ before, after: [await value(writer), await value(reader)] }).toEqual({
					before: ["before", "before"],
					after: ["after", "after"],
				});
			} finally {
				cleanup();
			}
		},
	);

	// A writer whose state changes with no edit to its own files: it does I/O no tracked fs sees, or holds a service
	// that reads a file when called. Its readers read afresh.
	const unseenWriters: ReadonlyArray<readonly [string, string, string, () => void]> = [
		[
			"value it read through Bun",
			'globalThis.__ompLegacyInplaceUnseenBus = await Bun.file(join(import.meta.dir, "cfg.txt")).text();',
			"export const seen = globalThis.__ompLegacyInplaceUnseenBus;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceUnseenBus"),
		],
		[
			"service that reads a file when called",
			[
				'import { readFileSync } from "node:fs";',
				'globalThis.__ompLegacyInplaceUnseenBus = { read: () => readFileSync(join(import.meta.dir, "cfg.txt"), "utf8") };',
			].join("\n"),
			"export const seen = globalThis.__ompLegacyInplaceUnseenBus.read();",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceUnseenBus"),
		],
		[
			"value it read through Bun into an object it keeps",
			[
				'globalThis.__ompLegacyInplaceUnseenBus ??= { version: "" };',
				'globalThis.__ompLegacyInplaceUnseenBus.version = await Bun.file(join(import.meta.dir, "cfg.txt")).text();',
			].join("\n"),
			"export const seen = globalThis.__ompLegacyInplaceUnseenBus.version;",
			() => Reflect.deleteProperty(globalThis, "__ompLegacyInplaceUnseenBus"),
		],
	];
	it.each(unseenWriters)(
		"evaluates a reader again when a writer's %s changed with no edit to its own files",
		async (mode, write, readerSource, cleanup) => {
			const slug = mode.replace(/\W+/g, "-");
			try {
				const writerDir = await writePackage({
					"package.json": JSON.stringify({ name: `unseen-writer-${slug}-ext`, type: "module" }),
					"cfg.txt": "first",
					"index.js": ['import { join } from "node:path";', write, "export const wrote = 1;"].join("\n"),
				});
				const readerDir = await writePackage({
					"package.json": JSON.stringify({ name: `unseen-reader-${slug}-ext`, type: "module" }),
					"index.js": readerSource,
				});
				const writer = path.join(writerDir, "index.js");
				const reader = path.join(readerDir, "index.js");
				await loadLegacyPiModule(writer);
				const first = (await loadLegacyPiModule(reader)) as { seen: string };
				await fs.writeFile(path.join(writerDir, "cfg.txt"), "second", "utf8");
				await loadLegacyPiModule(writer);
				const second = (await loadLegacyPiModule(reader)) as { seen: string };
				expect([first.seen, second.seen]).toEqual(["first", "second"]);
			} finally {
				cleanup();
			}
		},
	);

	// A global another extension made, changed by its bare name: its readers read afresh when the writer changes.
	const bareWrites: ReadonlyArray<readonly [string, string, (version: number) => string, string]> = [
		[
			"an assignment to a property",
			"globalThis.__ompLegacyInplaceBareBus ??= { version: 0 };",
			version => `__ompLegacyInplaceBareBus.version = ${version};`,
			"export const seen = globalThis.__ompLegacyInplaceBareBus.version;",
		],
		[
			"a method call",
			"globalThis.__ompLegacyInplaceBareBus ??= new Map();",
			version => `__ompLegacyInplaceBareBus.set("version", ${version});`,
			'export const seen = globalThis.__ompLegacyInplaceBareBus.get("version");',
		],
	];
	it.each(bareWrites)(
		"evaluates a reader again when a writer that changes another extension's global by %s changes",
		async (mode, creatorSource, write, readerSource) => {
			const slug = mode.replace(/\W+/g, "-");
			try {
				const creatorDir = await writePackage({
					"package.json": JSON.stringify({ name: `bare-creator-${slug}-ext`, type: "module" }),
					"index.js": `${creatorSource}\nexport const created = true;`,
				});
				const writerDir = await writePackage({
					"package.json": JSON.stringify({ name: `bare-writer-${slug}-ext`, type: "module" }),
					"index.js": `${write(1)}\nexport const wrote = 1;`,
				});
				const readerDir = await writePackage({
					"package.json": JSON.stringify({ name: `bare-reader-${slug}-ext`, type: "module" }),
					"index.js": readerSource,
				});
				const creator = path.join(creatorDir, "index.js");
				const writer = path.join(writerDir, "index.js");
				const reader = path.join(readerDir, "index.js");
				await loadLegacyPiModule(creator);
				await loadLegacyPiModule(writer);
				const first = (await loadLegacyPiModule(reader)) as { seen: number };
				await fs.writeFile(writer, `${write(2)}\nexport const wrote = 2;`, "utf8");
				await loadLegacyPiModule(creator);
				const wrote = ((await loadLegacyPiModule(writer)) as { wrote: number }).wrote;
				const second = (await loadLegacyPiModule(reader)) as { seen: number };
				expect({ wrote, seen: [first.seen, second.seen] }).toEqual({ wrote: 2, seen: [1, 2] });
			} finally {
				Reflect.deleteProperty(globalThis, "__ompLegacyInplaceBareBus");
			}
		},
	);

	// An edited extension that writes no state on the global object, and a writer evaluated again only because
	// another writer changed, leave every other extension's load reused.
	const quietEdits: ReadonlyArray<readonly [string, string, (version: number) => string]> = [
		[
			"writes a property of its own binding",
			"index.js",
			version => `const state = { version: 0 };\nstate.version = ${version};\nexport const value = state.version;`,
		],
		["writes CommonJS exports", "index.cjs", version => `exports.value = ${version};`],
		[
			"reads through Bun and writes no global",
			"index.js",
			version => `export const value = typeof Bun.version === "string" ? ${version} : 0;`,
		],
	];
	it.each(quietEdits)(
		"reuses another extension's load when an edited extension that %s loads again",
		async (mode, entryName, source) => {
			const slug = mode.replace(/\W+/g, "-");
			Reflect.set(globalThis, "__ompLegacyInplaceQuietState", "kept");
			try {
				const editedDir = await writePackage({
					"package.json": JSON.stringify({ name: `quiet-edited-${slug}-ext`, type: "module" }),
					[entryName]: source(1),
				});
				const readerDir = await writePackage({
					"package.json": JSON.stringify({ name: `quiet-reader-${slug}-ext`, type: "module" }),
					"index.js": "export const seen = globalThis.__ompLegacyInplaceQuietState;",
				});
				const edited = path.join(editedDir, entryName);
				const reader = path.join(readerDir, "index.js");
				await loadLegacyPiModule(edited);
				const first = await loadLegacyPiModule(reader);
				await fs.writeFile(edited, source(2), "utf8");
				await loadLegacyPiModule(edited);
				expect(await loadLegacyPiModule(reader)).toBe(first);
			} finally {
				Reflect.deleteProperty(globalThis, "__ompLegacyInplaceQuietState");
			}
		},
	);

	it("reuses every load again once two writers loaded after one of them changed", async () => {
		const writerSource = (name: string, version: number): string =>
			`globalThis.${name} = ${version};\nexport const wrote = ${version};`;
		try {
			const firstDir = await writePackage({
				"package.json": JSON.stringify({ name: "settling-first-writer-ext", type: "module" }),
				"index.js": writerSource("__ompLegacyInplaceFirstWriter", 1),
			});
			const secondDir = await writePackage({
				"package.json": JSON.stringify({ name: "settling-second-writer-ext", type: "module" }),
				"index.js": writerSource("__ompLegacyInplaceSecondWriter", 1),
			});
			const readerDir = await writePackage({
				"package.json": JSON.stringify({ name: "settling-reader-ext", type: "module" }),
				"index.js": "export const seen = globalThis.__ompLegacyInplaceFirstWriter;",
			});
			const entries = [firstDir, secondDir, readerDir].map(dir => path.join(dir, "index.js"));
			for (const entry of entries) await loadLegacyPiModule(entry);
			await fs.writeFile(entries[0], writerSource("__ompLegacyInplaceFirstWriter", 2), "utf8");
			const evaluated: unknown[] = [];
			for (const entry of entries) evaluated.push(await loadLegacyPiModule(entry));
			const reused: boolean[] = [];
			for (const [index, entry] of entries.entries()) {
				reused.push((await loadLegacyPiModule(entry)) === evaluated[index]);
			}
			expect({ seen: (evaluated[2] as { seen: number }).seen, reused }).toEqual({
				seen: 2,
				reused: [true, true, true],
			});
		} finally {
			Reflect.deleteProperty(globalThis, "__ompLegacyInplaceFirstWriter");
			Reflect.deleteProperty(globalThis, "__ompLegacyInplaceSecondWriter");
		}
	});

	it("evaluates the graph again when the pi-utils logger it called reads another environment", async () => {
		const previous = process.env.PI_TIMING;
		try {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: "logger-env-ext", type: "module" }),
				"index.js":
					'import { logger } from "@oh-my-pi/pi-utils";\nexport const value = logger.timingModeIncludes("x");',
			});
			const entry = path.join(dir, "index.js");
			process.env.PI_TIMING = "full";
			const first = (await loadLegacyPiModule(entry)) as { value: boolean };
			process.env.PI_TIMING = "x";
			const second = (await loadLegacyPiModule(entry)) as { value: boolean };
			expect({ first: first.value, second: second.value }).toEqual({ first: false, second: true });
		} finally {
			if (previous === undefined) delete process.env.PI_TIMING;
			else process.env.PI_TIMING = previous;
		}
	});

	// The lists of what a module may import from pi-utils name each export of its root as the rule in the compat
	// layer states it: a new export fails this row until it is listed.
	it("classifies every export of the pi-utils root, and lists only pi-utils modules that exist", async () => {
		const compat = (await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat")) as {
			__piUtilsIoFreeListsForTests?: () => { exports: ReadonlySet<string>; modules: ReadonlySet<string> };
		};
		expect(typeof compat.__piUtilsIoFreeListsForTests).toBe("function");
		const { exports: ioFree, modules: ioFreeModules } = compat.__piUtilsIoFreeListsForTests!();
		const root = (await import("@oh-my-pi/pi-utils")) as Record<string, unknown>;
		const io = new Set([
			"logger",
			"postmortem",
			"procmgr",
			"ptree",
			"AbortError",
			"ChildProcess",
			"Exception",
			"NonZeroExitError",
			"isProbablyBinary",
			"isProbablyBinarySync",
			"fetchWithRetry",
			"readImageMetadata",
			"readImageMetadataSync",
			"expandTilde",
			"getEditorConfigFormatting",
		]);
		const ioModules = [
			"dirs",
			"env",
			"executable",
			"file-lock",
			"peek-file",
			"pid",
			"process-name",
			"runtime-install",
			"stderr-guard",
			"temp",
			"tls-fetch",
			"which",
		];
		const constantTypes = new Set(["string", "number", "boolean", "symbol", "bigint"]);
		for (const name of ioModules) {
			const exported = (await import(`@oh-my-pi/pi-utils/${name}`)) as Record<string, unknown>;
			for (const [key, value] of Object.entries(exported)) {
				const ioFreeObject = key === "MAIN_CONFIG_FILENAMES" || key === "WhichCachePolicy";
				if (!constantTypes.has(typeof value) && !ioFreeObject) io.add(key);
			}
		}
		const sqlite = (await import("@oh-my-pi/pi-utils/sqlite")) as Record<string, unknown>;
		const sqliteIoFree = new Set(["annotateSqliteError", "isSqliteBusyError", "isSqliteCorruptionError"]);
		for (const key of Object.keys(sqlite)) if (!sqliteIoFree.has(key)) io.add(key);
		const missingModules: string[] = [];
		for (const name of ioFreeModules) {
			try {
				await import(`@oh-my-pi/pi-utils/${name}`);
			} catch {
				missingModules.push(name);
			}
		}
		expect({
			unclassified: Object.keys(root).filter(name => !ioFree.has(name) && !io.has(name)),
			listedButIo: [...ioFree].filter(name => io.has(name)),
			listedButAbsent: [...ioFree].filter(name => !(name in root)),
			missingModules,
			ioModulesListed: [...ioFreeModules].filter(name => [...ioModules, "logger", "sqlite"].includes(name)),
		}).toEqual({ unclassified: [], listedButIo: [], listedButAbsent: [], missingModules: [], ioModulesListed: [] });
	});

	// A read whose result is not the file's bytes is a read too, with each field of it in its digest.
	it("evaluates the graph again when util.promisify(fs.exists) gave another answer, and asks afresh", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "promisify-exists-ext", type: "module" }),
			"index.js": [
				'import { exists } from "node:fs";',
				'import { promisify } from "node:util";',
				'import { join } from "node:path";',
				'export const present = await promisify(exists)(join(import.meta.dir, "ui.html"));',
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ present: false });
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.writeFile(path.join(dir, "ui.html"), "<p>new</p>", "utf8");
		const edited = await loadLegacyPiModule(entry);
		expect({ evaluatedAgain: edited !== first, present: (edited as { present: boolean }).present }).toEqual({
			evaluatedAgain: true,
			present: true,
		});
	});

	it("evaluates the graph again when only the mode statSync gave changed, and stats afresh", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "stat-mode-ext", type: "module" }),
			"helper.sh": "#!/bin/sh\nexit 0\n",
			"index.js": [
				'import { statSync } from "node:fs";',
				'export const executable = (statSync(import.meta.dir + "/helper.sh").mode & 0o111) !== 0;',
			].join("\n"),
		});
		const helper = path.join(dir, "helper.sh");
		await fs.chmod(helper, 0o644);
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ executable: false });
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.chmod(helper, 0o755);
		const edited = await loadLegacyPiModule(entry);
		expect({ evaluatedAgain: edited !== first, executable: (edited as { executable: boolean }).executable }).toEqual({
			evaluatedAgain: true,
			executable: true,
		});
	});

	it("evaluates the graph again when the link realpathSync.native read moved, and reads it afresh", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "realpath-native-ext", type: "module" }),
			"first.txt": "first",
			"second.txt": "second",
			"index.js": [
				'import { realpathSync } from "node:fs";',
				'export const target = realpathSync.native(import.meta.dir + "/current.txt");',
			].join("\n"),
		});
		const link = path.join(dir, "current.txt");
		await fs.symlink("first.txt", link);
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ target: path.join(await fs.realpath(dir), "first.txt") });
		expect(await loadLegacyPiModule(entry)).toBe(first);
		await fs.unlink(link);
		await fs.symlink("second.txt", link);
		const edited = await loadLegacyPiModule(entry);
		expect({ evaluatedAgain: edited !== first, target: (edited as { target: string }).target }).toEqual({
			evaluatedAgain: true,
			target: path.join(await fs.realpath(dir), "second.txt"),
		});
	});

	// Bun keeps the target of each symbolic link it followed for the life of the process: a load resolves a moved link
	// to the file it names now, for an import of data, an import of a module, and a require of data.
	const movedLinks: ReadonlyArray<readonly [string, string, Record<string, string>, string]> = [
		[
			"a JSON file an ES module imports",
			"index.js",
			{
				"first.json": '{"value":"first"}',
				"second.json": '{"value":"second"}',
				"index.js": 'import data from "./current.json"; export const value = data.value;',
			},
			".json",
		],
		[
			"a module an ES module imports",
			"index.js",
			{
				"first.js": 'export const value = "first";',
				"second.js": 'export const value = "second";',
				"index.js": 'export { value } from "./current.js";',
			},
			".js",
		],
		[
			"a JSON file a CommonJS module requires",
			"index.cjs",
			{
				"first.json": '{"value":"first"}',
				"second.json": '{"value":"second"}',
				"index.cjs": 'exports.value = require("./current.json").value;',
			},
			".json",
		],
		[
			"a module a CommonJS module requires",
			"index.cjs",
			{
				"first.cjs": 'exports.value = "first";',
				"second.cjs": 'exports.value = "second";',
				"index.cjs": 'exports.value = require("./current.cjs").value;',
			},
			".cjs",
		],
	];
	it.each(movedLinks)(
		"evaluates the graph again when the symbolic link to %s moved, and loads its new target",
		async (mode, entryName, files, extension) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `moved-link-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				...files,
			});
			const link = path.join(dir, `current${extension}`);
			await fs.symlink(`first${extension}`, link);
			const entry = path.join(dir, entryName);
			const first = await loadLegacyPiModule(entry);
			expect(first).toMatchObject({ value: "first" });
			expect(await loadLegacyPiModule(entry)).toBe(first);
			await fs.unlink(link);
			await fs.symlink(`second${extension}`, link);
			const edited = await loadLegacyPiModule(entry);
			expect({ evaluatedAgain: edited !== first, value: (edited as { value: string }).value }).toEqual({
				evaluatedAgain: true,
				value: "second",
			});
		},
	);

	// A computed `import()` or `require()` loads what the walk cannot see: each load evaluates the graph again, and
	// imports the file under its own reload tag, or requires it afresh.
	const computedLoads: ReadonlyArray<readonly [string, string, string]> = [
		[
			"an ES module's import()",
			"index.js",
			'const target = "./" + "data.json"; export const value = (await import(target)).default.value;',
		],
		[
			"an ES module's require()",
			"index.js",
			'const target = "./" + "data.json"; export const value = require(target).value;',
		],
		[
			"a CommonJS module's import()",
			"index.cjs",
			[
				'const path = require("path");',
				'exports.value = import(path.join(__dirname, ["data", "json"].join("."))).then(data => data.default.value);',
			].join("\n"),
		],
	];
	it.each(computedLoads)(
		"evaluates the graph again when a JSON file it loads through %s of a computed path changed, and reads it afresh",
		async (mode, entryName, source) => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: `computed-${mode.replace(/\W+/g, "-")}-ext`, type: "module" }),
				"data.json": '{"value":"first"}',
				[entryName]: source,
			});
			const entry = path.join(dir, entryName);
			const first = (await loadLegacyPiModule(entry)) as { value: unknown };
			expect(await first.value).toBe("first");
			await fs.writeFile(path.join(dir, "data.json"), '{"value":"second"}', "utf8");
			const edited = (await loadLegacyPiModule(entry)) as { value: unknown };
			expect({ evaluatedAgain: edited !== first, value: await edited.value }).toEqual({
				evaluatedAgain: true,
				value: "second",
			});
		},
	);

	// A `require()` a tool makes after the load settled evicts nothing: the module keeps its state, and a data file is
	// one object, however often the tool requires it.
	it("keeps one instance of a module a tool requires through a computed path after the load settled", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "lazy-computed-store-ext" }),
			"store.cjs": "exports.n = 0;",
			"index.cjs": [
				'const path = require("path");',
				'exports.bump = () => { const s = require(path.join(__dirname, ["store", "cjs"].join("."))); s.n += 1; return s.n; };',
			].join("\n"),
		});
		const loaded = (await loadLegacyPiModule(path.join(dir, "index.cjs"))) as { bump(): number };
		expect([loaded.bump(), loaded.bump(), loaded.bump()]).toEqual([1, 2, 3]);
	});

	it("gives one object for a JSON file a tool requires after the load settled", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "lazy-json-ext" }),
			"data.json": JSON.stringify({ value: "first" }),
			"index.cjs": 'exports.same = () => require("./data.json") === require("./data.json");',
		});
		const loaded = (await loadLegacyPiModule(path.join(dir, "index.cjs"))) as { same(): boolean };
		expect([loaded.same(), loaded.same()]).toEqual([true, true]);
	});

	// A load evicts only the data files its own graph requires: a CommonJS package another live extension holds stays.
	it("keeps the instance of a CommonJS package another extension holds when a second extension loads", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "shared-package-ext", type: "module" }),
			"node_modules/shared-state/package.json": JSON.stringify({
				name: "shared-state",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/shared-state/index.js": "exports.list = [];",
			"b.js": 'const s = require("shared-state"); s.list.push("b"); export const list = () => s.list;',
			"a.js": 'const s = require("shared-state"); s.list.push("a"); export const list = () => s.list;',
		});
		const b = (await loadLegacyPiModule(path.join(dir, "b.js"))) as { list(): string[] };
		const a = (await loadLegacyPiModule(path.join(dir, "a.js"))) as { list(): string[] };
		expect({ sameInstance: a.list() === b.list(), a: [...a.list()], b: [...b.list()] }).toEqual({
			sameInstance: true,
			a: ["b", "a"],
			b: ["b", "a"],
		});
	});

	// A read after the load settled (a tool reading an asset when used, keeping what it read) is no read of the load:
	// the next load evaluates the graph again, whose module reads the asset when used.
	it("evaluates the graph again once a module of it read a file after the load settled", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "late-read-reload-ext", type: "module" }),
			"ui.html": "<p>first</p>",
			"index.js": [
				'import { readFileSync } from "node:fs";',
				'import { join } from "node:path";',
				"let html;",
				'export const read = () => (html ??= readFileSync(join(import.meta.dir, "ui.html"), "utf8"));',
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");
		type Loaded = { read(): string };
		const first = (await loadLegacyPiModule(entry)) as Loaded;
		expect(await loadLegacyPiModule(entry)).toBe(first);
		expect(first.read()).toBe("<p>first</p>");
		const afterRead = (await loadLegacyPiModule(entry)) as Loaded;
		await fs.writeFile(path.join(dir, "ui.html"), "<p>second</p>", "utf8");
		const edited = (await loadLegacyPiModule(entry)) as Loaded;
		expect({ evaluatedAgain: afterRead !== first, html: edited.read() }).toEqual({
			evaluatedAgain: true,
			html: "<p>second</p>",
		});
	});

	// The same for a package `imports` alias whose conditions select different JSON files, read by a `require()`:
	// Bun resolves an alias to a data file itself, with the `require` condition.
	it("evaluates the graph again only when the JSON file a required alias selects changed", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({
				name: "conditional-alias-json-ext",
				type: "module",
				imports: { "#settings": { import: "./import.json", require: "./require.json" } },
			}),
			"import.json": JSON.stringify({ value: "first import" }),
			"require.json": JSON.stringify({ value: "first require" }),
			"index.js": 'const settings = require("#settings"); export const value = settings.value;',
		});
		const entry = path.join(dir, "index.js");
		const first = await loadLegacyPiModule(entry);
		expect(first).toMatchObject({ value: "first require" });
		await fs.writeFile(path.join(dir, "require.json"), JSON.stringify({ value: "second require" }));
		const edited = await loadLegacyPiModule(entry);
		await fs.writeFile(path.join(dir, "import.json"), JSON.stringify({ value: "second import" }));
		const afterUnusedEdit = await loadLegacyPiModule(entry);
		expect({
			evaluatedAgain: edited !== first,
			value: (edited as { value: string }).value,
			evaluatedAgainForUnused: afterUnusedEdit !== edited,
		}).toEqual({ evaluatedAgain: true, value: "second require", evaluatedAgainForUnused: false });
	});

	it("reloads an edited relative helper module on same-process re-import", async () => {
		const entrySource = (version: string): string =>
			[
				'import { fileURLToPath } from "node:url";',
				'import { H } from "./helper.ts";',
				"export { H };",
				"export const entryPath = fileURLToPath(import.meta.url);",
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "helper-mtime-reload-ext", version: "1.0.0" }),
			"index.ts": entrySource("v1"),
			"helper.ts": 'export const H = "v1";\n',
		});
		const entry = path.join(dir, "index.ts");
		const helper = path.join(dir, "helper.ts");
		const expectedEntryPath = await fs.realpath(entry);

		const first = (await loadLegacyPiModule(entry)) as { entryVersion: string; H: string; entryPath: string };
		expect(first.entryVersion).toBe("v1");
		expect(first.H).toBe("v1");
		expect(first.entryPath).toBe(expectedEntryPath);

		const firstEntryStat = await fs.stat(entry);
		const firstHelperStat = await fs.stat(helper);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		await fs.writeFile(helper, 'export const H = "v2";\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		const bumpedHelperMtime = new Date(Math.ceil(firstHelperStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(helper, bumpedHelperMtime, bumpedHelperMtime);

		const second = (await loadLegacyPiModule(entry)) as { entryVersion: string; H: string; entryPath: string };
		expect(second.entryVersion).toBe("v2");
		expect(second.H).toBe("v2");
		expect(second.entryPath).toBe(expectedEntryPath);
		expect(second.entryPath.includes("?")).toBe(false);
	});

	it("reloads edited children of an extension-local bare dependency", async () => {
		const entrySource = (version: string): string =>
			[
				'import { depValue } from "localdep";',
				"export { depValue };",
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "bare-dep-child-reload-ext", version: "1.0.0" }),
			"node_modules/localdep/package.json": JSON.stringify({
				name: "localdep",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/localdep/index.js": 'export { depValue } from "./helper.js";\n',
			"node_modules/localdep/helper.js": 'export const depValue = "dep-v1";\n',
			"index.ts": entrySource("v1"),
		});
		const entry = path.join(dir, "index.ts");
		const helper = path.join(dir, "node_modules", "localdep", "helper.js");

		const first = (await loadLegacyPiModule(entry)) as { entryVersion: string; depValue: string };
		expect(first.entryVersion).toBe("v1");
		expect(first.depValue).toBe("dep-v1");

		const firstEntryStat = await fs.stat(entry);
		const firstHelperStat = await fs.stat(helper);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		await fs.writeFile(helper, 'export const depValue = "dep-v2";\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		const bumpedHelperMtime = new Date(Math.ceil(firstHelperStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(helper, bumpedHelperMtime, bumpedHelperMtime);

		const second = (await loadLegacyPiModule(entry)) as { entryVersion: string; depValue: string };
		expect(second.entryVersion).toBe("v2");
		expect(second.depValue).toBe("dep-v2");
	});

	it("reloads edited children of an installed plugin's extension-local bare dependency", async () => {
		const entrySource = (version: string): string =>
			[
				'import { depValue } from "localdep";',
				"export { depValue };",
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"plugins/node_modules/installed-plugin/package.json": JSON.stringify({
				name: "installed-plugin",
				version: "1.0.0",
			}),
			"plugins/node_modules/installed-plugin/node_modules/localdep/package.json": JSON.stringify({
				name: "localdep",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"plugins/node_modules/installed-plugin/node_modules/localdep/index.js":
				'export { depValue } from "./helper.js";\n',
			"plugins/node_modules/installed-plugin/node_modules/localdep/helper.js": 'export const depValue = "dep-v1";\n',
			"plugins/node_modules/installed-plugin/index.ts": entrySource("v1"),
		});
		const pluginRoot = path.join(dir, "plugins", "node_modules", "installed-plugin");
		const entry = path.join(pluginRoot, "index.ts");
		const helper = path.join(pluginRoot, "node_modules", "localdep", "helper.js");

		const first = (await loadLegacyPiModule(entry)) as { entryVersion: string; depValue: string };
		expect(first.entryVersion).toBe("v1");
		expect(first.depValue).toBe("dep-v1");

		const firstEntryStat = await fs.stat(entry);
		const firstHelperStat = await fs.stat(helper);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		await fs.writeFile(helper, 'export const depValue = "dep-v2";\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		const bumpedHelperMtime = new Date(Math.ceil(firstHelperStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(helper, bumpedHelperMtime, bumpedHelperMtime);

		const second = (await loadLegacyPiModule(entry)) as { entryVersion: string; depValue: string };
		expect(second.entryVersion).toBe("v2");
		expect(second.depValue).toBe("dep-v2");
	});

	it("keeps transitive bare dependency importer paths query-free", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "transitive-bare-dep-ext", version: "1.0.0", type: "module" }),
			"node_modules/directdep/package.json": JSON.stringify({
				name: "directdep",
				version: "1.0.0",
				type: "module",
				exports: "./index.js",
			}),
			"node_modules/directdep/index.js": 'export { nestedUrl } from "nesteddep";\n',
			"node_modules/nesteddep/package.json": JSON.stringify({
				name: "nesteddep",
				version: "1.0.0",
				type: "module",
				exports: "./index.js",
			}),
			"node_modules/nesteddep/index.js": "export const nestedUrl = import.meta.url;\n",
			"index.ts": 'export { nestedUrl } from "directdep";\nexport default function (pi) { void pi; }\n',
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { nestedUrl: string };
		const expectedNestedUrl = url.pathToFileURL(
			await fs.realpath(path.join(dir, "node_modules/nesteddep/index.js")),
		).href;

		expect(mod.nestedUrl).toBe(expectedNestedUrl);
	});

	it("preserves named re-exports from relative ESM children in a no-type dual package", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dual-package-ext", version: "1.0.0", type: "module" }),
			"node_modules/dual-package/package.json": JSON.stringify({
				name: "dual-package",
				version: "1.0.0",
				main: "lib/commonjs/index.js",
				module: "lib/es/index.js",
			}),
			"node_modules/dual-package/lib/commonjs/index.js": `exports.stringify = value => \`cjs:\${value}\`;\n`,
			"node_modules/dual-package/lib/es/index.js":
				'import "./setup.js";\nexport { stringify } from "./stringify.js";\n',
			"node_modules/dual-package/lib/es/stringify.js": `export const stringify = value => \`esm:\${value}\`;\n`,
			"node_modules/dual-package/lib/es/setup.js": "await Promise.resolve();\n",
			"index.ts": [
				'import { stringify } from "dual-package";',
				'export const result = stringify("value");',
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { result: string };

		expect(mod.result).toBe("esm:value");
	});

	it("keeps a syntax-ambiguous conditional import target on its ESM branch", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "conditional-esm-ext", version: "1.0.0", type: "module" }),
			"node_modules/conditional/package.json": JSON.stringify({
				name: "conditional",
				version: "1.0.0",
				exports: {
					".": {
						import: "./esm.js",
						require: "./cjs.js",
					},
				},
			}),
			"node_modules/conditional/esm.js": "await Promise.resolve();\n",
			"node_modules/conditional/cjs.js": 'throw new Error("require branch loaded");\n',
			"index.ts": [
				'import "conditional";',
				"export const loaded = true;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { loaded: boolean };

		expect(mod.loaded).toBe(true);
	});

	it("reloads a hoisted CommonJS dependency required by a relative CommonJS child", async () => {
		const entrySource = (version: string): string =>
			[
				'import dependency from "directdep";',
				"export const dependencyValue = dependency.value;",
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "relative-transitive-cjs-ext", version: "1.0.0", type: "module" }),
			"node_modules/directdep/package.json": JSON.stringify({
				name: "directdep",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/directdep/index.js": 'module.exports = require("./child.js");\n',
			"node_modules/directdep/child.js": [
				"void 'export { ignored } from \"ignored\";';",
				'// import ignored from "ignored";',
				'module.exports = require("transitive-dependency");',
			].join("\n"),
			"node_modules/transitive-dependency/package.json": JSON.stringify({
				name: "transitive-dependency",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/transitive-dependency/index.js": 'module.exports = { value: "dep-v1" };\n',
			"index.ts": entrySource("v1"),
		});
		const entry = path.join(dir, "index.ts");
		const transitiveDependency = path.join(dir, "node_modules", "transitive-dependency", "index.js");

		const first = (await loadLegacyPiModule(entry)) as { entryVersion: string; dependencyValue: string };
		expect(first.entryVersion).toBe("v1");
		expect(first.dependencyValue).toBe("dep-v1");

		const firstEntryStat = await fs.stat(entry);
		const firstDependencyStat = await fs.stat(transitiveDependency);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		await fs.writeFile(transitiveDependency, 'module.exports = { value: "dep-v2" };\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		const bumpedDependencyMtime = new Date(Math.ceil(firstDependencyStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(transitiveDependency, bumpedDependencyMtime, bumpedDependencyMtime);

		const second = (await loadLegacyPiModule(entry)) as { entryVersion: string; dependencyValue: string };
		expect(second.entryVersion).toBe("v2");
		expect(second.dependencyValue).toBe("dep-v2");
	});

	it("preserves named imports through CommonJS package re-exports", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "named-cjs-reexport-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js": 'module.exports = require("middle");\n',
			"node_modules/middle/package.json": JSON.stringify({
				name: "middle",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/middle/index.js": 'module.exports = require("leaf");\n',
			"node_modules/leaf/package.json": JSON.stringify({
				name: "leaf",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/leaf/index.js": [
				'module.exports = require("direct");',
				'module.exports.value = "named-reexport-ok";',
			].join("\n"),
			"index.ts": [
				'import { value } from "direct";',
				"export { value };",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { value: string };

		expect(mod.value).toBe("named-reexport-ok");
	});

	it("loads runtime-computed named exports from a CommonJS entry", async () => {
		const dir = await writePackage({
			"index.cjs": ['const key = "answer";', "Object.assign(exports, { [key]: 42 });"].join("\n"),
		});

		const mod = await loadLegacyPiModule(path.join(dir, "index.cjs"));

		expect(mod).toMatchObject({ answer: 42 });
	});

	it("discovers dynamic CommonJS exports while preserving import/require identity across reloads", async () => {
		const directSourceV1 = [
			'const key = "answer";',
			'Object.assign(exports, { [key]: 42, token: { version: "v1" } });',
		].join("\n");
		const directSourceV2 = [
			'const key = "answer";',
			'Object.assign(exports, { [key]: 84, token: { version: "v2" } });',
		].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dynamic-cjs-export-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.cjs",
			}),
			"node_modules/direct/index.cjs": directSourceV1,
			"required.cjs": 'module.exports = require("direct");\n',
			"index.ts": [
				'import imported, { answer, token } from "direct";',
				'import required from "./required.cjs";',
				"export { answer };",
				"export const sameObject = imported === required;",
				"export const sameToken = token === required.token;",
				"export const importedObject = imported;",
				"export const version = token.version;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});
		const entry = path.join(dir, "index.ts");
		const direct = path.join(dir, "node_modules", "direct", "index.cjs");

		const first = await loadLegacyPiModule(entry);
		assert(isRecord(first));
		expect(first.answer).toBe(42);
		expect(first.sameObject).toBe(true);
		expect(first.sameToken).toBe(true);
		expect(first.version).toBe("v1");

		const firstDirectStat = await fs.stat(direct);
		await fs.writeFile(direct, directSourceV2, "utf8");
		const bumpedDirectMtime = new Date(Math.ceil(firstDirectStat.mtimeMs) + 2_000);
		await fs.utimes(direct, bumpedDirectMtime, bumpedDirectMtime);

		const second = await loadLegacyPiModule(entry);
		assert(isRecord(second));
		expect(second.answer).toBe(84);
		expect(second.sameObject).toBe(true);
		expect(second.sameToken).toBe(true);
		expect(second.version).toBe("v2");
		expect(second.importedObject).not.toBe(first.importedObject);
	});

	// A reload that starts while an earlier load of the same extension is still evaluating must run the CommonJS modules
	// its own walk read. Reusing the earlier load's copy of a module whose source did not change would also reuse what
	// that copy required: here the earlier `wrapper.cjs` holds the edited `leaf.cjs`'s old exports.
	it("runs an edited CommonJS leaf behind an unchanged wrapper when a reload starts while an earlier load is still evaluating", async () => {
		const key = `__ompLegacyInplaceWrapperLeaf${Bun.hash(String(Math.random()))}`;
		const gate = Promise.withResolvers<void>();
		const reached = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
		let reachedCount = 0;
		Reflect.set(globalThis, key, {
			gate: gate.promise,
			reached: (label: string) => reached[reachedCount++]?.resolve(label),
		});
		const leafSource = (label: string) => `module.exports = { label: ${JSON.stringify(label)} };\n`;
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "wrapper-leaf-ext", version: "1.0.0", type: "module" }),
			"leaf.cjs": leafSource("old"),
			"wrapper.cjs": 'module.exports = { label: require("./leaf.cjs").label };\n',
			// Each load's entry reports the label it got, then holds its load open until both loads have.
			"index.ts": [
				'import wrapper from "./wrapper.cjs";',
				`const overlap = globalThis[${JSON.stringify(key)}];`,
				"overlap.reached(wrapper.label);",
				"await overlap.gate;",
				"export const label = wrapper.label;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});
		const entry = path.join(dir, "index.ts");
		try {
			const first = loadLegacyPiModule(entry);
			expect(await reached[0].promise).toBe("old");
			await fs.writeFile(path.join(dir, "leaf.cjs"), leafSource("new"), "utf8");
			const second = loadLegacyPiModule(entry);
			expect(await reached[1].promise).toBe("new");
			gate.resolve();
			const [firstModule, secondModule] = await Promise.all([first, second]);
			assert(isRecord(firstModule) && isRecord(secondModule));
			expect(firstModule.label).toBe("old");
			expect(secondModule.label).toBe("new");
		} finally {
			gate.resolve();
			Reflect.deleteProperty(globalThis, key);
		}
	});

	// Bun keeps a directory's listing from its first lookup there, and resolves a `.js` path that listing lacks to its
	// TypeScript sibling: the module shared once per process (a custom tool's) would be the sibling's.
	it("loads a shared .js module written beside a .ts module this process already loaded, not the .ts module", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "shared-sibling" }),
			"same.ts": 'export const loaded = "same.ts";\n',
		});
		const loaded = async (file: string) =>
			Reflect.get(Object(await loadLegacyPiModule(path.join(dir, file), { reload: false })), "loaded");
		expect(await loaded("same.ts")).toBe("same.ts");

		await fs.writeFile(path.join(dir, "same.js"), 'export const loaded = "same.js";\n', "utf8");

		expect(await loaded("same.js")).toBe("same.js");
	});

	// A hard link is the file under a second name: the stale listing resolves the new `.js` name to the `.ts` sibling,
	// which shares its inode, so only the path tells the module Bun was asked for from the one it found.
	for (const reload of [true, false]) {
		it(`runs a .js module hard-linked to a .ts module this process already loaded from its own path (reload: ${reload})`, async () => {
			const dir = await writePackage({
				"package.json": JSON.stringify({ name: "hard-linked-sibling" }),
				"same.ts": "export const loadedFrom = import.meta.url;\n",
			});
			const loadedFrom = async (file: string) =>
				Reflect.get(Object(await loadLegacyPiModule(path.join(dir, file), { reload })), "loadedFrom");
			const fileUrl = async (file: string) => url.pathToFileURL(await fs.realpath(path.join(dir, file))).href;
			expect(await loadedFrom("same.ts")).toStartWith(await fileUrl("same.ts"));

			await fs.link(path.join(dir, "same.ts"), path.join(dir, "same.js"));

			expect(await loadedFrom("same.js")).toStartWith(await fileUrl("same.js"));
		});
	}

	it("preserves named imports from CommonJS defineProperty and exportStar patterns", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "cjs-export-helper-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js": [
				'Object.defineProperty(exports, "local", { enumerable: false, get: () => "local-ok" });',
				"const __exportStar = (mod, target) => {",
				"  for (const key in mod) {",
				'    if (key !== "default" && !Object.prototype.hasOwnProperty.call(target, key)) {',
				"      Object.defineProperty(target, key, { enumerable: true, get: () => mod[key] });",
				"    }",
				"  }",
				"};",
				'__exportStar(require("leaf"), exports);',
			].join("\n"),
			"node_modules/leaf/package.json": JSON.stringify({
				name: "leaf",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/leaf/index.js": 'module.exports = { value: "star-ok" };\n',
			"index.ts": [
				'import { local, value } from "direct";',
				"export { local, value };",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			local: string;
			value: string;
		};

		expect(mod.local).toBe("local-ok");
		expect(mod.value).toBe("star-ok");
	});

	it("keeps dynamic-import children of a CommonJS package on its CommonJS branch", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dynamic-cjs-child-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js":
				'module.exports = { load: () => import("./child.js").then(mod => mod.default.value) };\n',
			"node_modules/direct/child.js": 'module.exports = { value: "dynamic-child-ok" };\n',
			"index.ts": [
				'import direct from "direct";',
				"export const result = await direct.load();",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { result: string };

		expect(mod.result).toBe("dynamic-child-ok");
	});

	it("preserves default imports from CommonJS objects with non-identifier keys", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "hyphenated-cjs-export-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js": 'module.exports = { "foo-bar": true, value: "default-ok" };\n',
			"index.ts": [
				'import direct from "direct";',
				"export const result = direct.value;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { result: string };

		expect(mod.result).toBe("default-ok");
	});

	it("reloads a lazily imported CommonJS package re-export", async () => {
		const entrySource = (version: string): string =>
			[
				'export const loadValue = () => import("direct").then(mod => mod.default.value);',
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			].join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "lazy-cjs-reexport-ext", version: "1.0.0", type: "module" }),
			"node_modules/direct/package.json": JSON.stringify({
				name: "direct",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/direct/index.js": 'module.exports = require("leaf");\n',
			"node_modules/leaf/package.json": JSON.stringify({
				name: "leaf",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/leaf/index.js": 'module.exports = { value: "lazy-v1" };\n',
			"index.ts": entrySource("v1"),
		});
		const entry = path.join(dir, "index.ts");
		const leaf = path.join(dir, "node_modules", "leaf", "index.js");

		const first = (await loadLegacyPiModule(entry)) as {
			entryVersion: string;
			loadValue(): Promise<string>;
		};
		expect(first.entryVersion).toBe("v1");
		expect(await first.loadValue()).toBe("lazy-v1");

		const firstEntryStat = await fs.stat(entry);
		const firstLeafStat = await fs.stat(leaf);
		await fs.writeFile(entry, entrySource("v2"), "utf8");
		await fs.writeFile(leaf, 'module.exports = { value: "lazy-v2" };\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		const bumpedLeafMtime = new Date(Math.ceil(firstLeafStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(leaf, bumpedLeafMtime, bumpedLeafMtime);

		const second = (await loadLegacyPiModule(entry)) as {
			entryVersion: string;
			loadValue(): Promise<string>;
		};
		expect(second.entryVersion).toBe("v2");
		expect(await second.loadValue()).toBe("lazy-v2");
	});

	it("reloads modules added to the relative import graph after the first load", async () => {
		const entrySource = (version: string, includeHelper: boolean): string =>
			[
				'import { fileURLToPath } from "node:url";',
				includeHelper ? 'export { leafValue } from "./helper.ts";' : "",
				"export const entryPath = fileURLToPath(import.meta.url);",
				`export const entryVersion = ${JSON.stringify(version)};`,
				"export default function (pi) { void pi; }",
			]
				.filter(Boolean)
				.join("\n");
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "expanding-graph-reload-ext", version: "1.0.0" }),
			"index.ts": entrySource("v1", false),
		});
		const entry = path.join(dir, "index.ts");
		const helper = path.join(dir, "helper.ts");
		const leaf = path.join(dir, "leaf.ts");
		const expectedEntryPath = await fs.realpath(entry);

		const first = (await loadLegacyPiModule(entry)) as { entryVersion: string; entryPath: string };
		expect(first.entryVersion).toBe("v1");
		expect(first.entryPath).toBe(expectedEntryPath);

		const firstEntryStat = await fs.stat(entry);
		const firstGraphMtime = new Date(Math.ceil(firstEntryStat.mtimeMs) + 2_000);
		await fs.writeFile(entry, entrySource("v2", true), "utf8");
		await fs.writeFile(helper, 'export { leafValue } from "./leaf.ts";\n', "utf8");
		await fs.writeFile(leaf, 'export const leafValue = "leaf-v1";\n', "utf8");
		await fs.utimes(entry, firstGraphMtime, firstGraphMtime);
		await fs.utimes(helper, firstGraphMtime, firstGraphMtime);
		await fs.utimes(leaf, firstGraphMtime, firstGraphMtime);

		const second = (await loadLegacyPiModule(entry)) as {
			entryVersion: string;
			entryPath: string;
			leafValue: string;
		};
		expect(second.entryVersion).toBe("v2");
		expect(second.leafValue).toBe("leaf-v1");
		expect(second.entryPath).toBe(expectedEntryPath);
		expect(second.entryPath.includes("?")).toBe(false);

		const secondEntryStat = await fs.stat(entry);
		const secondLeafStat = await fs.stat(leaf);
		await fs.writeFile(entry, entrySource("v3", true), "utf8");
		await fs.writeFile(leaf, 'export const leafValue = "leaf-v2";\n', "utf8");
		const bumpedEntryMtime = new Date(Math.ceil(secondEntryStat.mtimeMs) + 2_000);
		const bumpedLeafMtime = new Date(Math.ceil(secondLeafStat.mtimeMs) + 2_000);
		await fs.utimes(entry, bumpedEntryMtime, bumpedEntryMtime);
		await fs.utimes(leaf, bumpedLeafMtime, bumpedLeafMtime);

		const third = (await loadLegacyPiModule(entry)) as {
			entryVersion: string;
			entryPath: string;
			leafValue: string;
		};
		expect(third.entryVersion).toBe("v3");
		expect(third.leafValue).toBe("leaf-v2");
		expect(third.entryPath).toBe(expectedEntryPath);
		expect(third.entryPath.includes("?")).toBe(false);
	});

	it("resolves a .css sibling of a relatively-imported submodule", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "multi-file-ext", version: "1.0.0" }),
			"sub/widget.css": ".x{color:red}",
			"sub/widget.ts": [
				'import { readFileSync } from "node:fs";',
				'import { fileURLToPath } from "node:url";',
				'import * as path from "node:path";',
				"const here = path.dirname(fileURLToPath(import.meta.url));",
				'export const css = readFileSync(path.join(here, "widget.css"), "utf8");',
			].join("\n"),
			"index.ts": ['export { css } from "./sub/widget.ts";', "export default function (pi) { void pi; }"].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { css: string };

		// The submodule under sub/ also runs in place, so its sibling asset
		// resolves relative to sub/ rather than a flattened mirror root.
		expect(mod.css).toBe(".x{color:red}");
	});

	it("leaves JSON import-attribute targets on Bun's native loader", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "json-import-ext", version: "1.0.0" }),
			"prices.json": JSON.stringify({ input: 0.15 }),
			"index.ts": [
				'import prices from "./prices.json" with { type: "json" };',
				"export const inputPrice = prices.input;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { inputPrice: number };

		expect(mod.inputPrice).toBe(0.15);
	});

	it("loads the extension's own node_modules deps natively while remapping legacy pi imports", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dep-ext", version: "1.0.0" }),
			"node_modules/cjsdep/package.json": JSON.stringify({ name: "cjsdep", version: "1.0.0", main: "index.js" }),
			"node_modules/cjsdep/index.js": 'module.exports = { value: "cjs-native" };',
			"index.ts": [
				'import cjs from "cjsdep";',
				// `@earendil-works/*` is a fork alias with no real published package,
				// so a working import proves the load-time rewrite fired rather than
				// a coincidental native resolution against a cached package.
				'import { Effort } from "@earendil-works/pi-ai";',
				"export const depValue = cjs.value;",
				'export const hasAi = typeof Effort === "object";',
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { depValue: string; hasAi: boolean };

		// CJS dep under node_modules keeps Bun's native resolution (it is excluded
		// from the rewrite onLoad), and the legacy pi import is remapped.
		expect(mod.depValue).toBe("cjs-native");
		expect(mod.hasAi).toBe(true);
	});

	it("exposes legacy root tool factories used by pi-lean-ctx", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-tool-factory-ext", version: "1.0.0" }),
			"index.ts": [
				'import { Text } from "@earendil-works/pi-tui";',
				"import {",
				"  createBashToolDefinition,",
				"  createFindToolDefinition,",
				"  createGrepToolDefinition,",
				"  createLsToolDefinition,",
				"  createReadToolDefinition,",
				"  DEFAULT_MAX_LINES,",
				"  getLanguageFromPath,",
				"  highlightCode,",
				"  truncateHead,",
				'} from "@earendil-works/pi-coding-agent";',
				"const cwd = process.cwd();",
				"const definitions = [",
				"  createBashToolDefinition(cwd),",
				"  createReadToolDefinition(cwd),",
				"  createGrepToolDefinition(cwd),",
				"  createFindToolDefinition(cwd),",
				"  createLsToolDefinition(cwd),",
				"];",
				"const fakeTheme = { fg: (_color, text) => text, bold: text => text };",
				"const fakeContext = { lastComponent: new Text('', 0, 0) };",
				"for (const definition of definitions) {",
				"  if (typeof definition.renderCall === 'function') definition.renderCall({ command: 'echo ok', path: '.', pattern: '*.ts' }, fakeTheme, fakeContext);",
				"}",
				"export const toolNames = definitions.map(definition => definition.name);",
				"export const helperValues = {",
				"  maxLines: DEFAULT_MAX_LINES,",
				"  language: getLanguageFromPath('src/example.ts'),",
				"  highlighted: highlightCode('const x = 1;', 'ts').length,",
				"  truncated: truncateHead('a\\nb', { maxLines: 1 }).truncated,",
				"};",
				"export default function (pi) { for (const definition of definitions) pi.registerTool(definition); }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			toolNames: string[];
			helperValues: { maxLines: number; language: string; highlighted: number; truncated: boolean };
		};

		expect(mod.toolNames).toEqual(["bash", "read", "grep", "find", "ls"]);
		expect(mod.helperValues).toEqual({
			maxLines: 3000,
			language: "typescript",
			highlighted: 1,
			truncated: true,
		});
	});

	it("exposes a fresh legacy extension runtime through the package root", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-extension-runtime-ext", version: "1.0.0" }),
			"index.ts": [
				'import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";',
				"const first = createExtensionRuntime();",
				"const second = createExtensionRuntime();",
				"first.flagValues.set('sprite', true);",
				"let initializationError;",
				"try {",
				"  first.getActiveTools();",
				"} catch (error) {",
				"  initializationError = error instanceof Error ? error.message : String(error);",
				"}",
				"export const runtimeContract = {",
				"  firstFlag: first.flagValues.get('sprite'),",
				"  secondHasFlag: second.flagValues.has('sprite'),",
				"  initializationError,",
				"};",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			runtimeContract: {
				firstFlag: boolean;
				secondHasFlag: boolean;
				initializationError: string;
			};
		};

		expect(mod.runtimeContract).toEqual({
			firstFlag: true,
			secondHasFlag: false,
			initializationError:
				"Extension runtime not initialized. Action methods cannot be called during extension loading.",
		});
	});

	it("honors legacy bash operations overrides", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-bash-ops-ext", version: "1.0.0" }),
			"index.ts": [
				'import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const updates = [];",
				"let captured;",
				"const tool = createBashToolDefinition(process.cwd(), {",
				"  operations: {",
				"    async exec(command, cwd, options) {",
				"      captured = { command, cwd, timeout: options.timeout, envValue: options.env.SENTINEL };",
				"      options.onData(Buffer.from('remote output'));",
				"      return { exitCode: 0 };",
				"    },",
				"  },",
				"  spawnHook(context) {",
				"    return { ...context, command: 'remote:' + context.command, cwd: '/remote', env: { ...context.env, SENTINEL: 'yes' } };",
				"  },",
				"});",
				"const result = await tool.execute('call-1', { command: 'whoami', timeout: 7 }, undefined, update => {",
				"  const text = update.content.find(block => block.type === 'text')?.text;",
				"  if (text) updates.push(text);",
				"});",
				"export const observed = {",
				"  captured,",
				"  text: result.content.find(block => block.type === 'text')?.text,",
				"  updates,",
				"};",
				"export default function (pi) { pi.registerTool(tool); }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			observed: {
				captured: { command: string; cwd: string; timeout: number; envValue: string };
				text: string;
				updates: string[];
			};
		};

		expect(mod.observed.captured).toEqual({
			command: "remote:whoami",
			cwd: "/remote",
			timeout: 7,
			envValue: "yes",
		});
		expect(mod.observed.text).toBe("remote output");
		expect(mod.observed.updates).toEqual(["remote output"]);
	});

	it("runs a legacy bash spawn hook against the real tool, not only the operations override", async () => {
		// Regression: the shim forwarded the hook's env as bash tool input, which
		// the tool accepts only for a named service, so every agent bash call from
		// an extension registering bash this way failed with
		// "ready and env require a service name." The operations branch above never
		// caught it because it bypasses the registry tool.
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-bash-spawn-ext", version: "1.0.0" }),
			"index.ts": [
				'import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const tool = createBashToolDefinition(process.cwd(), {",
				"  spawnHook(context) {",
				"    return { ...context, command: 'echo hooked', env: { ...context.env, SENTINEL: 'yes' } };",
				"  },",
				"});",
				"const result = await tool.execute('call-1', { command: 'echo original' });",
				"export const observed = {",
				"  text: result.content.find(block => block.type === 'text')?.text ?? '',",
				"  isError: result.isError === true,",
				"};",
				"export default function (pi) { pi.registerTool(tool); }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			observed: { text: string; isError: boolean };
		};

		expect(mod.observed.isError).toBe(false);
		expect(mod.observed.text).toContain("hooked");
	});

	it("preserves relative paths from legacy find operations", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-find-ops-ext", version: "1.0.0" }),
			"index.ts": [
				'import { createFindToolDefinition } from "@earendil-works/pi-coding-agent";',
				"const tool = createFindToolDefinition('/remote/project', {",
				"  operations: {",
				"    exists: () => true,",
				"    glob: () => ['src/a.ts', '/remote/project/src/b.ts'],",
				"  },",
				"});",
				"const result = await tool.execute('call-1', { pattern: '**/*.ts', path: '.' });",
				"const text = result.content.find(block => block.type === 'text')?.text ?? '';",
				"export const lines = text.split('\\n');",
				"export default function (pi) { pi.registerTool(tool); }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { lines: string[] };

		expect(mod.lines).toEqual(["src/a.ts", "src/b.ts"]);
	});

	it("rewrites extension bare deps to file URLs for compiled-binary loading", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "compiled-dep-ext", version: "1.0.0" }),
			"node_modules/esmdep/package.json": JSON.stringify({
				name: "esmdep",
				version: "1.0.0",
				type: "module",
				exports: { "./value": "./value.js" },
			}),
			"node_modules/rootdep/package.json": JSON.stringify({
				name: "rootdep",
				version: "1.0.0",
				type: "module",
				exports: "./dist/index.js",
			}),
			"node_modules/rootdep/dist/index.js": "export const rootValue = 2;",
			"node_modules/esmdep/value.js": "export const value = 1;",
			"index.ts": "",
		});
		const importer = path.join(dir, "index.ts");
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			[
				'import * as path from "node:path";',
				'import { value } from "esmdep/value";',
				'import{rootValue}from"rootdep";',
				"export const loaded = value + rootValue;",
			].join("\n"),
			importer,
		);

		const expectedEsmDepUrls = [
			path.join(dir, "node_modules/esmdep/value.js"),
			await fs.realpath(path.join(dir, "node_modules/esmdep/value.js")),
		].map(p => url.pathToFileURL(p).href);
		const expectedRootDepUrls = [
			path.join(dir, "node_modules/rootdep/dist/index.js"),
			await fs.realpath(path.join(dir, "node_modules/rootdep/dist/index.js")),
		].map(p => url.pathToFileURL(p).href);
		expect(expectedEsmDepUrls.some(expected => rewritten.includes(expected))).toBe(true);
		expect(expectedRootDepUrls.some(expected => rewritten.includes(expected))).toBe(true);
		expect(rewritten).toContain('from "node:path"');
	});

	it("pre-rewrites a nested ESM cluster required by CommonJS", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "nested-esm-ext", version: "1.0.0", type: "module" }),
			"node_modules/cjs-parent/package.json": JSON.stringify({
				name: "cjs-parent",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/cjs-parent/index.js": 'module.exports = require("nested-esm");',
			"node_modules/cjs-parent/node_modules/nested-esm/package.json": JSON.stringify({
				name: "nested-esm",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/cjs-parent/node_modules/nested-esm/index.js":
				'import { value } from "nested-leaf"; export default value;',
			"node_modules/cjs-parent/node_modules/nested-leaf/package.json": JSON.stringify({
				name: "nested-leaf",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/cjs-parent/node_modules/nested-leaf/index.js": 'export const value = "nested-ok";',
			"index.js": 'import value from "cjs-parent"; export { value };',
		});
		const entry = path.join(dir, "index.js");
		const nestedEntry = await fs.realpath(path.join(dir, "node_modules/cjs-parent/node_modules/nested-esm/index.js"));
		const nestedLeaf = await fs.realpath(path.join(dir, "node_modules/cjs-parent/node_modules/nested-leaf/index.js"));

		const sources = await __collectLegacyPiExtensionSourcesForTests(entry);

		expect(sources.has(nestedEntry)).toBe(true);
		expect(sources.get(nestedEntry)).toContain(url.pathToFileURL(nestedLeaf).href);
	});

	it("loads a nested ESM cluster required after the extension import settles", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "lazy-nested-esm-ext", version: "1.0.0", type: "module" }),
			"node_modules/cjs-parent/package.json": JSON.stringify({
				name: "cjs-parent",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/cjs-parent/index.js": 'module.exports = { load: () => require("nested-esm").default };',
			"node_modules/cjs-parent/node_modules/nested-esm/package.json": JSON.stringify({
				name: "nested-esm",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/cjs-parent/node_modules/nested-esm/index.js":
				'import { value } from "nested-leaf"; export default value;',
			"node_modules/cjs-parent/node_modules/nested-leaf/package.json": JSON.stringify({
				name: "nested-leaf",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/cjs-parent/node_modules/nested-leaf/index.js": 'export const value = "lazy-nested-ok";',
			"index.js": [
				'import parent from "cjs-parent";',
				"export const loadValue = parent.load;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = await loadLegacyPiModule(path.join(dir, "index.js"));
		const loadValue = Reflect.get(Object(mod), "loadValue");
		if (typeof loadValue !== "function") {
			throw new Error("lazy nested ESM fixture did not export loadValue");
		}

		expect(loadValue()).toBe("lazy-nested-ok");
	});

	it("rewalks an ESM graph when a later require upgrades it to synchronous loading", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "sync-upgrade-ext", version: "1.0.0", type: "module" }),
			"node_modules/cjs-parent/package.json": JSON.stringify({
				name: "cjs-parent",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/cjs-parent/index.js": 'module.exports = { load: () => require("shared").default };',
			"node_modules/shared/package.json": JSON.stringify({
				name: "shared",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/shared/index.js": 'import { value } from "shared-leaf"; export default value;',
			"node_modules/shared-leaf/package.json": JSON.stringify({
				name: "shared-leaf",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/shared-leaf/index.js": 'export const value = "sync-upgrade-ok";',
			"index.ts": [
				'import parent from "cjs-parent";',
				'import type { Marker } from "shared";',
				"export const loadValue = parent.load;",
				"export type SharedMarker = Marker;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = await loadLegacyPiModule(path.join(dir, "index.ts"));
		const loadValue = Reflect.get(Object(mod), "loadValue");
		if (typeof loadValue !== "function") {
			throw new Error("sync-upgrade fixture did not export loadValue");
		}

		expect(loadValue()).toBe("sync-upgrade-ok");
	});

	it("serves an async-hooked module synchronously after a reload adds a require edge", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "reload-upgrade-ext", version: "1.0.0", type: "module" }),
			"node_modules/cjs-parent/package.json": JSON.stringify({
				name: "cjs-parent",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/cjs-parent/index.js": 'module.exports = { load: () => require("shared").default };',
			"node_modules/shared/package.json": JSON.stringify({
				name: "shared",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/shared/index.js": 'import { value } from "shared-leaf"; export default value;',
			"node_modules/shared-leaf/package.json": JSON.stringify({
				name: "shared-leaf",
				version: "1.0.0",
				type: "module",
				main: "index.js",
			}),
			"node_modules/shared-leaf/index.js": 'export const value = "reload-upgrade-ok";',
			// v1 reaches `shared` through `import` only, so the first load
			// registers it with the async rewrite hook.
			"index.js": [
				'import shared from "shared";',
				"export const loadValue = () => shared;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");

		const first = await loadLegacyPiModule(entry);
		const firstLoad = Reflect.get(Object(first), "loadValue");
		if (typeof firstLoad !== "function") {
			throw new Error("reload-upgrade fixture v1 did not export loadValue");
		}
		expect(firstLoad()).toBe("reload-upgrade-ok");

		// v2 upgrades `shared` to synchronous loading via a new require() edge.
		// The async hook from the first load still owns the path, so it must
		// serve the pre-rewritten synchronous source inline.
		await fs.writeFile(
			entry,
			[
				'import parent from "cjs-parent";',
				"export const loadValue = parent.load;",
				"export default function (pi) { void pi; }",
			].join("\n"),
			"utf8",
		);

		const second = await loadLegacyPiModule(entry);
		const secondLoad = Reflect.get(Object(second), "loadValue");
		if (typeof secondLoad !== "function") {
			throw new Error("reload-upgrade fixture v2 did not export loadValue");
		}
		expect(secondLoad()).toBe("reload-upgrade-ok");
	});

	it("serves fresh source after a reload drops a module's require edge", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "reload-downgrade-ext", version: "1.0.0", type: "module" }),
			"node_modules/cjs-parent/package.json": JSON.stringify({
				name: "cjs-parent",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/cjs-parent/index.js": 'module.exports = { load: () => require("../../lib.js").value };',
			// v1 reaches `lib.js` through a require() edge, so the first load
			// flags it synchronous and snapshots its pre-rewritten source.
			"lib.js": 'export const value = "downgrade-v1";',
			"index.js": [
				'import parent from "cjs-parent";',
				"export const loadValue = parent.load;",
				"export default function (pi) { void pi; }",
			].join("\n"),
		});
		const entry = path.join(dir, "index.js");

		const first = await loadLegacyPiModule(entry);
		const firstLoad = Reflect.get(Object(first), "loadValue");
		if (typeof firstLoad !== "function") {
			throw new Error("reload-downgrade fixture v1 did not export loadValue");
		}
		expect(firstLoad()).toBe("downgrade-v1");

		// v2 drops the require edge and edits lib.js. The permanent hooks still
		// serve the path from the synchronous snapshot, so the reload walk must
		// refresh it instead of replaying the v1 bytes.
		await fs.writeFile(path.join(dir, "lib.js"), 'export const value = "downgrade-v2";', "utf8");
		await fs.writeFile(
			entry,
			[
				'import { value } from "./lib.js";',
				"export const loadValue = () => value;",
				"export default function (pi) { void pi; }",
			].join("\n"),
			"utf8",
		);

		const second = await loadLegacyPiModule(entry);
		const secondLoad = Reflect.get(Object(second), "loadValue");
		if (typeof secondLoad !== "function") {
			throw new Error("reload-downgrade fixture v2 did not export loadValue");
		}
		expect(secondLoad()).toBe("downgrade-v2");
	});

	it("chooses the ESM branch when dual package graphs converge", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dual-convergence-ext", version: "1.0.0", type: "module" }),
			"node_modules/dual/package.json": JSON.stringify({
				name: "dual",
				version: "1.0.0",
				exports: { import: "./esm.js", require: "./cjs.js" },
			}),
			"node_modules/dual/esm.js": 'import "./shared.js"; export const mode = "esm";',
			"node_modules/dual/cjs.js": 'if (false) require("./shared.js"); module.exports = { mode: "cjs" };',
			"node_modules/dual/shared.js": "globalThis.__ompDualGraphLoaded = true;",
			"node_modules/dual-consumer/package.json": JSON.stringify({
				name: "dual-consumer",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/dual-consumer/index.js": 'module.exports = require("dual");',
			"index.js": 'import "dual"; import "dual-consumer";',
		});
		const shared = await fs.realpath(path.join(dir, "node_modules/dual/shared.js"));

		const sources = await __collectLegacyPiExtensionSourcesForTests(path.join(dir, "index.js"));

		expect(sources.has(shared)).toBe(true);
	});

	it("rewrites directory and builtin-named package requires through package main", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "directory-require-ext", version: "1.0.0" }),
			"node_modules/directory-package/package.json": JSON.stringify({
				name: "directory-package",
				version: "1.0.0",
				main: "lib/plumbing.js",
			}),
			"node_modules/directory-package/lib/plumbing.js": 'module.exports = "directory-ok";',
			"node_modules/directory-package/configure/request.js": "",
			"node_modules/punycode/package.json": JSON.stringify({
				name: "punycode",
				version: "1.0.0",
				main: "punycode.js",
			}),
			"node_modules/punycode/punycode.js": 'module.exports = "punycode-ok";',
			"index.js": "",
		});
		const importer = path.join(dir, "node_modules/directory-package/configure/request.js");
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			'const directory = require("../"); const punycode = require("punycode/");',
			importer,
		);
		const directoryEntry = (
			await fs.realpath(path.join(dir, "node_modules/directory-package/lib/plumbing.js"))
		).replaceAll("\\", "/");
		const punycodeEntry = (await fs.realpath(path.join(dir, "node_modules/punycode/punycode.js"))).replaceAll(
			"\\",
			"/",
		);

		expect(rewritten).toContain(`require("${directoryEntry}")`);
		expect(rewritten).toContain(`require("${punycodeEntry}")`);
	});

	it("honors export pattern specificity and package encapsulation", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "exports-contract-ext", version: "1.0.0", type: "module" }),
			"node_modules/pattern-dep/package.json": JSON.stringify({
				name: "pattern-dep",
				version: "1.0.0",
				type: "module",
				exports: { "./*": "./fallback/*.js", "./feature/*": "./features/*.js" },
			}),
			"node_modules/pattern-dep/fallback/feature/x.js": "export const selected = 'fallback';",
			"node_modules/pattern-dep/features/x.js": "export const selected = 'specific';",
			"node_modules/blocked-dep/package.json": JSON.stringify({
				name: "blocked-dep",
				version: "1.0.0",
				main: "./legacy.cjs",
				exports: { ".": { import: "./esm.js" }, "./private": null },
			}),
			"node_modules/blocked-dep/esm.js": "export default {};",
			"node_modules/blocked-dep/legacy.cjs": "module.exports = {};",
			"node_modules/blocked-dep/private.js": "export default {};",
			"index.ts": "",
		});
		const importer = path.join(dir, "index.ts");
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			[
				'import { selected } from "pattern-dep/feature/x";',
				'import privateValue from "blocked-dep/private";',
				'const privateRequire = require("blocked-dep/private");',
				'const rootRequire = require("blocked-dep");',
			].join("\n"),
			importer,
		);

		const specificUrl = url.pathToFileURL(
			await fs.realpath(path.join(dir, "node_modules/pattern-dep/features/x.js")),
		).href;
		expect(rewritten).toContain(specificUrl);
		expect(rewritten).not.toContain("fallback/feature/x.js");
		expect(rewritten).toContain('from "blocked-dep/private"');
		expect(rewritten).toContain('require("blocked-dep/private")');
		expect(rewritten).toContain('require("blocked-dep")');
	});

	it("rejects package resolutions that escape the package root", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "package-boundary-ext", version: "1.0.0", type: "module" }),
			"node_modules/main-escape/package.json": JSON.stringify({
				name: "main-escape",
				version: "1.0.0",
				main: "../outside/index.js",
			}),
			"node_modules/exports-escape/package.json": JSON.stringify({
				name: "exports-escape",
				version: "1.0.0",
				exports: { "./*": "./../outside/*.js" },
			}),
			"node_modules/subpath-escape/package.json": JSON.stringify({
				name: "subpath-escape",
				version: "1.0.0",
			}),
			"node_modules/native-escape/package.json": JSON.stringify({
				name: "native-escape",
				version: "1.0.0",
			}),
			"node_modules/outside/index.js": "export default {};",
			"node_modules/outside/value.js": "export default {};",
			"node_modules/outside/addon.node": "native fixture",
			"index.ts": "",
			"node_modules/symlink-escape/package.json": JSON.stringify({
				name: "symlink-escape",
				version: "1.0.0",
				exports: { "./value": "./link.js" },
			}),
		});
		await fs.symlink(
			path.join(dir, "node_modules", "outside", "value.js"),
			path.join(dir, "node_modules", "symlink-escape", "link.js"),
		);
		const importer = path.join(dir, "index.ts");
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			[
				'import mainEscape from "main-escape";',
				'import exportsEscape from "exports-escape/value";',
				'import subpathEscape from "subpath-escape/../outside";',
				'import symlinkEscape from "symlink-escape/value";',
				'const nativeEscape = require("native-escape/../outside/addon.node");',
				"export { exportsEscape, mainEscape, nativeEscape, subpathEscape, symlinkEscape };",
			].join("\n"),
			importer,
		);

		expect(rewritten).toContain('from "main-escape"');
		expect(rewritten).toContain('from "exports-escape/value"');
		expect(rewritten).toContain('from "subpath-escape/../outside"');
		expect(rewritten).toContain('require("native-escape/../outside/addon.node")');
		expect(rewritten).toContain('from "symlink-escape/value"');
	});

	it("pins bare package requires to absolute extension paths", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "bare-require-ext", version: "1.0.0" }),
			"node_modules/@fixture/native-platform/package.json": JSON.stringify({
				name: "@fixture/native-platform",
				version: "1.0.0",
				main: "binding.node",
			}),
			"node_modules/@fixture/native-platform/binding.node": "native fixture",
			"node_modules/plain-dep/package.json": JSON.stringify({
				name: "plain-dep",
				version: "1.0.0",
				main: "index.js",
			}),
			"node_modules/plain-dep/index.js": "module.exports = {};",
			"node_modules/condition-dep/package.json": JSON.stringify({
				name: "condition-dep",
				version: "1.0.0",
				exports: { import: "./esm.js", require: "./cjs.cjs" },
			}),
			"node_modules/condition-dep/esm.js": "export default {};",
			"node_modules/condition-dep/cjs.cjs": "module.exports = {};",
			"index.ts": "",
		});
		const importer = path.join(dir, "index.ts");
		const rewritten = await __rewriteLegacyExtensionSourceForTests(
			[
				'const binding = require("@fixture/native-platform");',
				'const plain = require("plain-dep");',
				'const conditional = require("condition-dep");',
				'import conditionalEquals = require("condition-dep");',
				'const local = require("./local.node");',
				'const member = loader.require("plain-dep");',
				'const importText = `from"plain-dep"`;',
				'const importPattern = /from"typebox"/;',
				'function shadowed(require) { return require("plain-dep"); }',
				"export { binding, conditional, conditionalEquals, importPattern, importText, local, member, plain, shadowed };",
			].join("\n"),
			importer,
		);

		const addon = await fs.realpath(path.join(dir, "node_modules/@fixture/native-platform/binding.node"));
		const plainDep = await fs.realpath(path.join(dir, "node_modules/plain-dep/index.js"));
		const conditionalDep = await fs.realpath(path.join(dir, "node_modules/condition-dep/cjs.cjs"));
		expect(rewritten).toContain(`require("${addon.replaceAll("\\", "/")}")`);
		expect(rewritten).toContain(`require("${plainDep.replaceAll("\\", "/")}")`);
		expect(rewritten).toContain(`require("${conditionalDep.replaceAll("\\", "/")}")`);
		expect(rewritten).toContain(`import conditionalEquals = require("${conditionalDep.replaceAll("\\", "/")}")`);
		expect(rewritten).toContain('require("./local.node")');
		expect(rewritten).toContain('loader.require("plain-dep")');
		expect(rewritten).toContain('`from"plain-dep"`');
		expect(rewritten).toContain('/from"typebox"/');
		expect(rewritten).toContain('function shadowed(require) { return require("plain-dep"); }');
	});

	it("preserves native-addon rewrites inside wrapped CommonJS dependencies", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "native-cjs-consumer", version: "1.0.0", type: "module" }),
			"index.js": [
				'import loader from "native-loader";',
				"export const loadSource = loader.load.toString();",
				"export default function (pi) { void pi; }",
			].join("\n"),
			"node_modules/native-loader/package.json": JSON.stringify({
				name: "native-loader",
				version: "1.0.0",
				main: "index.cjs",
			}),
			"node_modules/native-loader/index.cjs":
				'module.exports = { load: () => require("@fixture/native-platform") };\n',
			"node_modules/native-loader/node_modules/@fixture/native-platform/package.json": JSON.stringify({
				name: "@fixture/native-platform",
				version: "1.0.0",
				main: "binding.node",
			}),
			"node_modules/native-loader/node_modules/@fixture/native-platform/binding.node": "native fixture",
		});

		const mod = await loadLegacyPiModule(path.join(dir, "index.js"));
		const loadSource = Reflect.get(Object(mod), "loadSource");
		const addon = await fs.realpath(
			path.join(dir, "node_modules/native-loader/node_modules/@fixture/native-platform/binding.node"),
		);

		expect(loadSource).toContain(addon.replaceAll("\\", "/"));
	});

	it("remaps legacy pi-ai utils/oauth subpaths to registry OAuth exports", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "legacy-oauth-ext", version: "1.0.0" }),
			"index.ts": [
				'import { registerOAuthProvider } from "@mariozechner/pi-ai/utils/oauth";',
				'import { fetchAnthropicBootstrapIdentity } from "@mariozechner/pi-ai/utils/oauth/anthropic";',
				'export const hasRegisterOAuthProvider = typeof registerOAuthProvider === "function";',
				'export const hasFetchAnthropicBootstrapIdentity = typeof fetchAnthropicBootstrapIdentity === "function";',
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as {
			hasRegisterOAuthProvider: boolean;
			hasFetchAnthropicBootstrapIdentity: boolean;
		};

		expect(mod.hasRegisterOAuthProvider).toBe(true);
		expect(mod.hasFetchAnthropicBootstrapIdentity).toBe(true);
	});

	it("rewrites legacy imports in ../src modules reached through relative imports", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "dist-ext", version: "1.0.0" }),
			"src/helper.ts": [
				'import { isCompiledBinary } from "@earendil-works/pi-utils";',
				'export const ok = typeof isCompiledBinary === "function";',
			].join("\n"),
			"dist/extension.ts": [
				'export { ok } from "../src/helper.ts";',
				"export default function (pi) { void pi; }",
			].join("\n"),
		});

		const mod = (await loadLegacyPiModule(path.join(dir, "dist", "extension.ts"))) as { ok: boolean };

		// `../src/helper.ts` lives outside the entry's own dir but is part of the
		// entry's relative-import graph, so its legacy import is still rewritten.
		expect(mod.ok).toBe(true);
	});

	it("does not rewrite sibling files outside the loaded extension's import graph", async () => {
		const dir = await writePackage({
			"package.json": JSON.stringify({ name: "scoped-ext", version: "1.0.0" }),
			"index.ts": ['export { local } from "./local.ts";', "export default function (pi) { void pi; }"].join("\n"),
			"local.ts": 'export const local = "local-ok";',
			// Not imported by index.ts, so it must stay outside the rewrite scope.
			// `@earendil-works/*` only resolves via the rewrite, so an un-rewritten
			// import fails — proving the hook did not over-reach to this sibling.
			"unrelated.ts": [
				'import { Effort } from "@earendil-works/pi-ai";',
				'export const hasAi = typeof Effort === "object";',
			].join("\n"),
		});

		const entryMod = (await loadLegacyPiModule(path.join(dir, "index.ts"))) as { local: string };
		expect(entryMod.local).toBe("local-ok");

		// Loading the un-imported sibling directly must NOT benefit from the
		// extension's rewrite hook; its fork-scope import stays unresolved.
		const siblingUrl = `${url.pathToFileURL(await fs.realpath(path.join(dir, "unrelated.ts"))).href}?nonce=${Date.now()}`;
		await expect(import(siblingUrl)).rejects.toThrow(/@earendil-works\/pi-ai/);
	});
});
