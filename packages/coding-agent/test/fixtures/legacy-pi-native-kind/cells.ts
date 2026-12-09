/**
 * The frozen physical native cells of the native-kind preflight, generated again from the
 * same literal inputs that produced them.
 *
 * The preflight wrote four batches: `initial` (2,020 cells), `supplement2` (183 cells, which
 * include the 99 cells of an earlier freeze that never ran), `supplement3` (138 cells) and
 * `supplement4` (91 cells). Of their 2,432 executions, 2,388 are physical native cells: exact
 * source bytes on disk, loaded by Bun. This module builds those 2,388 cells only, with each
 * cell's id, files and bytes, mode, operation and configuration. The 24 scratch-hook and
 * wrapper cells and the 20 synchronous-transform experiments are mechanism evidence, not
 * physical cells, so the generator does not build them.
 *
 * The bytes are the frozen bytes. Where a frozen generator serialized JSON with Python's
 * default separators, {@link pythonJson} reproduces them. Nothing here starts Bun or reads
 * the loader.
 */

export type Hint = "none" | "typeless" | "module" | "commonjs";
export type Mode = "E" | "R" | "entry";
export type Batch = "initial" | "supplement2" | "supplement3" | "supplement4";
export type Operation = "module" | "route" | "tla-state";
export type Route =
	| "module-main"
	| "conditional"
	| "imports"
	| "absolute"
	| "file"
	| "symlink"
	| "dual-import-first"
	| "dual-require-first";
export type ManifestVariant =
	| "jsonc-comment"
	| "jsonc-trailing"
	| "malformed"
	| "array"
	| "bom"
	| "unnamed"
	| "unknown-type"
	| "unreadable"
	| "directory"
	| "repaired";
export type Mutation = "delete" | "invalid" | "unreadable" | "add-default" | "remove-default";
export type OracleOrder = "import-first" | "require-first";

type ConfigJson = null | boolean | string | { [key: string]: ConfigJson };

/** The frozen configuration of a cell. Only NODE_ENV, BUN_ENV, BUN_BE_BUN and tsconfig vary. */
export interface CellConfig {
	NODE_ENV: string | null;
	BUN_ENV: string | null;
	BUN_OPTIONS: null;
	BUN_RUNTIME_TRANSPILER_CACHE_PATH: "<cell-cache>";
	tsconfig: { [key: string]: ConfigJson } | null;
	bunfig: null;
	process_browser: "native; recorded by driver";
	define_flags: [];
	/** Present, and null, when the cell ran with BUN_BE_BUN removed from its environment. */
	BUN_BE_BUN?: null;
}

export interface NativeCell {
	batch: Batch;
	id: string;
	family: string;
	name: string;
	extension: string;
	hint: Hint;
	mode: Mode;
	operation: Operation;
	/** The subject path, relative to the fixture root. */
	subject: string;
	subjectBytes: string;
	subjectSha256: string;
	/** Every fixture file, relative path to exact text. */
	files: Record<string, string>;
	config: CellConfig;
	/** `native` for the W1 and W2 physical cells; absent elsewhere. */
	hook?: "native";
	route?: Route;
	/**
	 * How the observer reached the subject of a route: `import` for every initial
	 * `imports`/`absolute`/`file`/`symlink` route (whose R label did not change the
	 * acquisition), the cell mode for their `-same-mode` replacements.
	 */
	routeAcquisition?: "import" | "require";
	manifestVariant?: ManifestVariant;
	workspaceScan?: true;
	jsoncCompare?: true;
	oracleOrder?: OracleOrder;
	invokeNonmember?: boolean;
	nonmemberTargetSha256?: string;
	mutation?: Mutation;
}

const HINTS: Readonly<Record<Hint, { name: string; type?: string } | null>> = {
	none: null,
	typeless: { name: "fixture" },
	module: { name: "fixture", type: "module" },
	commonjs: { name: "fixture", type: "commonjs" },
};
const HINT_NAMES: readonly Hint[] = ["none", "typeless", "module", "commonjs"];
const EXTS = ["js", "jsx", "ts", "tsx", "mjs", "mts", "cjs", "cts"] as const;
const AMBIENT_NAMES = ["require", "exports", "module", "__filename", "__dirname"] as const;
const BASE_CONFIG: CellConfig = {
	NODE_ENV: null,
	BUN_ENV: null,
	BUN_OPTIONS: null,
	BUN_RUNTIME_TRANSPILER_CACHE_PATH: "<cell-cache>",
	tsconfig: null,
	bunfig: null,
	process_browser: "native; recorded by driver",
	define_flags: [],
};
const OBSERVE_BODY = 'globalThis.__nkRows.push({event:"body",argumentsType:typeof arguments});\n';
const OBSERVE_DONE = 'globalThis.__nkRows.push({event:"complete"});\n';
const STRICT = '"use strict";\n';
const RUNTIME: Readonly<Record<string, string>> = {
	"node_modules/nk-jsx/package.json":
		'{"name":"nk-jsx","exports":{"./jsx-runtime":"./jsx-runtime.js","./jsx-dev-runtime":"./jsx-runtime.js"}}\n',
	"node_modules/nk-jsx/jsx-runtime.js":
		'export const Fragment="fragment"; export function jsx(type,props){return {type,props}}; export const jsxs=jsx; export const jsxDEV=jsx;\n',
};
const TYPES_WITH_VALUE = "export type T=number; export const module=0;\n";
const DUAL_PACKAGE = {
	name: "dual",
	module: "./esm.js",
	main: "./main.cjs",
	exports: { ".": { import: "./esm.js", require: "./main.cjs" } },
};

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Python's `json.dumps` with its default `", "` and `": "` separators, for the ASCII values used here. */
function pythonJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	return `{${Object.entries(value)
		.map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`)
		.join(", ")}}`;
}

/** `json.dumps(value, sort_keys=True, separators=(",", ":"))`. */
function sortedCompactJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(sortedCompactJson).join(",")}]`;
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${sortedCompactJson(item)}`).join(",")}}`;
}

type AddOptions = {
	ext?: string;
	hint?: Hint;
	modes?: readonly Mode[];
	prefix?: string;
	files?: Readonly<Record<string, string>>;
	config?: Partial<CellConfig>;
	observe?: boolean;
	operation?: Operation;
	subjectOverride?: string;
	extra?: Partial<NativeCell>;
};

/** The frozen `add`: one cell per mode, with the add-time `e.mjs`/`e.cjs` entries. */
function add(cells: NativeCell[], batch: Batch, family: string, name: string, body: string, options: AddOptions = {}) {
	const ext = options.ext ?? "js";
	const hint = options.hint ?? "typeless";
	const modes = options.modes ?? ["E", "R"];
	const observe = options.observe ?? true;
	const text = `${options.prefix ?? ""}${observe ? OBSERVE_BODY : ""}${body}\n${observe ? OBSERVE_DONE : ""}`;
	for (const mode of modes) {
		const id = `${family}/${name}/${ext}/${hint}/${mode}`;
		if (cells.some(cell => cell.id === id)) throw new Error(`duplicate cell id ${id}`);
		const files: Record<string, string> = { [`subject.${ext}`]: text };
		const manifest = HINTS[hint];
		if (manifest !== null) files["package.json"] = `${JSON.stringify(manifest)}\n`;
		Object.assign(files, options.files ?? {});
		const target = JSON.stringify(`./subject.${ext}`);
		files["e.mjs"] = `import * as value from ${target}; export {value}; export const again=()=>import(${target});\n`;
		files["e.cjs"] = `const value=require(${target}); module.exports={value,again:()=>require(${target})};\n`;
		const config: CellConfig = { ...BASE_CONFIG, ...options.config };
		if (config.tsconfig !== null) files["tsconfig.json"] = `${sortedCompactJson(config.tsconfig)}\n`;
		const subject = options.subjectOverride ?? `subject.${ext}`;
		cells.push({
			batch,
			id,
			family,
			name,
			extension: ext,
			hint,
			mode,
			operation: options.operation ?? "module",
			subject,
			subjectBytes: "",
			subjectSha256: "",
			files,
			config,
			...options.extra,
		});
	}
}

/** The frozen final pass of the initial batch: compact entries, route files and the meta-strict move. */
function finishInitial(cells: NativeCell[]): void {
	for (const cell of cells) {
		const target = cell.subject;
		cell.files["e.mjs"] =
			`import * as value from "./${target}";export {value};export const again=()=>import("./${target}");\n`;
		cell.files["e.cjs"] =
			`const value=require("./${target}");module.exports={value,again:()=>require("./${target}")};\n`;
		if (cell.route) {
			cell.files["route.mjs"] = 'import * as value from "dual";export {value};\n';
			if (cell.route === "module-main") {
				// The frozen `p.pop("exports")`: the same manifest without its exports map.
				const manifest = { name: DUAL_PACKAGE.name, module: DUAL_PACKAGE.module, main: DUAL_PACKAGE.main };
				cell.files["node_modules/dual/package.json"] = `${pythonJson(manifest)}\n`;
			}
			if (cell.route === "imports") {
				cell.files["package.json"] = '{"name":"route","imports":{"#target":"./subject.js"}}\n';
				cell.files["route.mjs"] = 'import * as value from "#target";export {value};\n';
			}
		}
		if (cell.family === "NK-ES" && cell.name === "meta-strict") {
			cell.files[target] = STRICT + (cell.files[target] ?? "").replace('"use strict"; ', "");
		}
	}
}

function seal(cells: NativeCell[]): NativeCell[] {
	for (const cell of cells) {
		const bytes = cell.files[cell.subject];
		if (bytes === undefined) throw new Error(`cell ${cell.id} has no subject file ${cell.subject}`);
		cell.subjectBytes = bytes;
		cell.subjectSha256 = sha256(bytes);
	}
	return cells;
}

function initialCells(): NativeCell[] {
	const cells: NativeCell[] = [];
	const batch: Batch = "initial";
	const all: readonly Mode[] = ["E", "R", "entry"];
	const extBodies: Record<string, string> = {
		neutral: "",
		cjs: "module.exports={value:42};",
		import: 'import "node:fs";',
		export: "export const value=42;",
	};
	for (const ext of EXTS) {
		for (const hint of HINT_NAMES) {
			for (const [name, body] of Object.entries(extBodies))
				add(cells, batch, "NK-EXT", name, body, { ext, hint, modes: all });
		}
	}
	for (const ext of ["ts", "mts", "cts", "tsx"]) {
		for (const hint of HINT_NAMES) {
			add(cells, batch, "NK-EXT", "typed-cjs", "const v:number=42; module.exports={v};", { ext, hint, modes: all });
		}
	}
	for (const ext of ["jsx", "tsx"]) {
		for (const hint of HINT_NAMES) {
			for (const jsx of ["react", "react-jsx"]) {
				add(
					cells,
					batch,
					"NK-EXT",
					`jsx-cjs-${jsx}`,
					'const React={createElement:(type,props)=>({type,props})}; module.exports={value:<div id="42"/>};',
					{
						ext,
						hint,
						modes: all,
						files: RUNTIME,
						config: { tsconfig: { compilerOptions: { jsx, jsxImportSource: "nk-jsx" } } },
					},
				);
			}
		}
	}
	for (const n of AMBIENT_NAMES) {
		const roles: Record<string, string> = {
			read: `void ${n};`,
			typeof: `typeof ${n};`,
			shorthand: `void ({${n}});`,
			assign: `function f(){${n}=0;}`,
			compound: `function f(){${n}+=1;}`,
			logical: `function f(){${n}||=1;}`,
			key: `void ({${n}:0});`,
			member: `const o={}; void o.${n};`,
			label: `${n}:{break ${n};}`,
			string: `void "${n}";`,
			comment: `/* ${n} */`,
			regex: `void /${n}/;`,
		};
		for (const [role, body] of Object.entries(roles))
			add(cells, batch, "NK-MARK", `${n}-${role}`, body, { modes: all });
		const writes: Record<string, string> = {
			post: `${n}++;`,
			pre: `++${n};`,
			"for-in": `for(${n} in {}){}`,
			"for-of": `for(${n} of []){}`,
			object: `({${n}}={${n}:0});`,
			array: `[${n}]=[0];`,
			rest: `({...${n}}={});`,
			default: `({x:${n}=0}={});`,
		};
		for (const [role, statement] of Object.entries(writes)) {
			add(cells, batch, "NK-WRITE", `${n}-${role}`, `function f(){${statement}}`);
			add(cells, batch, "NK-WRITE", `${n}-${role}-invoke`, `function f(){${statement}} f();`);
		}
		const scopes: Record<string, string> = {
			var: `var ${n}; void ${n};`,
			let: `let ${n}=0; void ${n};`,
			const: `const ${n}=0; void ${n};`,
			function: `function ${n}(){}; void ${n};`,
			class: `class ${n}{}; void ${n};`,
			destructure: `const {${n}}={${n}:0}; void ${n};`,
			param: `function f(${n}){void ${n};}`,
			catch: `try{throw 0}catch(${n}){void ${n};}`,
			block: `{let ${n};void ${n};}`,
			"nested-var": `function f(){void ${n};var ${n};}`,
			"nested-function": `function f(){void ${n};function ${n}(){}}`,
			"arg-body": `function f(x=${n}){var ${n};}`,
			"arg-body-invoke": `function f(x=${n}){var ${n};globalThis.__nkExtra=typeof x;} f();`,
		};
		for (const [role, body] of Object.entries(scopes)) add(cells, batch, "NK-SCOPE", `${n}-${role}`, body);
		add(cells, batch, "NK-SCOPE", `${n}-var-es`, `export const value=1; var ${n}; void ${n};`);
	}
	for (const ext of ["js", "mjs", "mts", "jsx"]) {
		for (const hint of HINT_NAMES) {
			for (const scope of ["module", "nested"]) {
				for (const imp of [false, true]) {
					const body =
						(scope === "nested" ? 'function f(){"use strict";}' : "") + (imp ? 'import "node:fs";' : "");
					add(cells, batch, "NK-STRICT", `${scope}${imp ? "-import" : "-alone"}`, body, {
						ext,
						hint,
						prefix: scope === "module" ? STRICT : "",
					});
				}
			}
		}
	}
	// W1 and W2: only the `native` variant is a physical cell; the other variants are scratch experiments.
	for (const [ext, hint] of [
		["mjs", "typeless"],
		["mts", "typeless"],
		["js", "module"],
	] as const) {
		add(cells, batch, "NK-STRICT", "W1-native", "", {
			ext,
			hint,
			modes: ["E", "entry"],
			prefix: STRICT,
			extra: { hook: "native" },
		});
	}
	add(cells, batch, "NK-STRICT", "W2-native", "undeclaredNativePreflightValue=1;", {
		ext: "cjs",
		hint: "typeless",
		prefix: STRICT,
		extra: { hook: "native" },
	});
	const thises: Record<string, string> = {
		top: "globalThis.__nkExtra=this;",
		arrow: "globalThis.__nkExtra=(()=>this)();",
		nested: "function f(){return this;} globalThis.__nkExtra=f();",
		field: "class X{x=this};globalThis.__nkExtra=new X().x;",
		"static-field": "class X{static x=this};globalThis.__nkExtra=X.x;",
		"static-block": "class X{static{globalThis.__nkExtra=this}}",
		accessor: "const x={get v(){return this}};globalThis.__nkExtra=x.v;",
		"class-accessor": "class X{get v(){return this}};globalThis.__nkExtra=new X().v;",
	};
	for (const [name, body] of Object.entries(thises)) {
		for (const es of [false, true]) {
			add(cells, batch, "NK-THIS", name + (es ? "-es" : ""), body + (es ? "export const value=1;" : ""), {
				modes: all,
			});
		}
	}
	const withReturn: Record<string, string> = { with: "with({x:1}){globalThis.__nkExtra=x;}", return: "return;" };
	const mixes: Record<string, string> = {
		alone: "",
		import: 'import "node:fs";',
		export: "export const value=1;",
		tla: "await 0;",
	};
	for (const ext of ["js", "cjs", "mjs", "ts"]) {
		for (const [name, body] of Object.entries(withReturn)) {
			for (const [mix, after] of Object.entries(mixes)) {
				add(cells, batch, "NK-WITH-RETURN", `${name}-${mix}`, after + body, { ext, modes: all });
			}
		}
	}
	const es: Record<string, string> = {
		"static-import": 'import "node:fs";',
		export: "export const value=1;",
		meta: "globalThis.__nkExtra=import.meta.url;",
		"meta-filename": "globalThis.__nkExtra=import.meta.url; typeof __filename;",
		"meta-require": "globalThis.__nkExtra=import.meta.url; typeof require;",
		"meta-strict": '"use strict"; import.meta.url;',
		dynamic: 'void import("node:fs");',
		tla: "await Promise.resolve();",
		"tla-module": "await Promise.resolve();typeof module;",
		"tla-require": "await Promise.resolve();typeof require;",
		"for-await": "for await(const x of []){}",
		"for-await-module": "for await(const x of []){} typeof module;",
		"await-using": "await using x=null;",
		"await-using-module": "await using x=null;typeof module;",
		"await-call": "await(0);",
		"await-plus": "await + 0;",
		"import-module": 'import "node:fs";typeof module;',
		"import-require": 'import "node:fs";typeof require;',
		"import-filename": 'import "node:fs";typeof __filename;',
		"export-module": "export const value=1;module.exports={value:2};",
		"export-named-cjs": "export const value=1;exports.x=2;",
		"export-named-this": "export const value=1;exports.x=2;globalThis.__nkExtra=this;",
		"export-computed-cjs": "export const value=1;exports[globalThis.__nkDynamicName] = 2;",
		"export-escape-cjs": "export const value=1;Object.assign(exports,{x:2});",
	};
	for (const [ext, hint] of [
		["js", "typeless"],
		["js", "commonjs"],
		["cjs", "module"],
		["mjs", "commonjs"],
	] as const) {
		for (const [name, body] of Object.entries(es)) add(cells, batch, "NK-ES", name, body, { ext, hint, modes: all });
	}
	for (const [ext, hint] of [
		["js", "typeless"],
		["cjs", "module"],
		["ts", "commonjs"],
	] as const) {
		add(cells, batch, "NK-ES", "pending-settled", "await globalThis.__nkGate;export const value=42;", {
			ext,
			hint,
			modes: ["entry"],
			operation: "tla-state",
		});
	}
	add(cells, batch, "NK-ORACLE", "observation-only", "", { modes: all });
	add(cells, batch, "NK-ORACLE", "empty", "", { modes: all, observe: false });
	const dead: Record<string, string> = {
		"live-nested": "function f(){return require;}",
		"if-false": "if(false){void require;}",
		conditional: "false ? module : 0;",
		logical: "false && exports;",
		"after-return": "function f(){return;void require;}",
		"after-throw": "function f(){throw 0;void require;}",
		"node-env": 'if(process.env.NODE_ENV === "production"){void require;}',
		"bun-env": 'if(process.env.BUN_ENV === "production"){void module;}',
		browser: "if(process.browser){void exports;}",
	};
	for (const [name, body] of Object.entries(dead)) {
		for (const env of ["unset", "development", "production", "test"]) {
			const value = env === "unset" ? null : env;
			add(cells, batch, "NK-DEAD", `${name}-${env}`, body, { config: { NODE_ENV: value, BUN_ENV: value } });
		}
	}
	const ts: Record<string, string> = {
		declare: "declare var module:any; void module;",
		"import-type": 'import type {module} from "./types"; void module;',
		"type-only": "type T=typeof module;",
		enum: "enum module {A};void module;",
		namespace: "namespace module {export const a=1};void module;",
		as: "void (module as any);",
		satisfies: "void (module satisfies any);",
		"non-null": "void module!;",
		"export-type": "export type T=number;",
		"export-equals": "const value=42;export = value;",
		"elided-import": 'import {T} from "./types";type X=T;typeof require;',
		"erased-import-value": 'import {T} from "./types";typeof require;',
		"type-import-meta": 'import type {T} from "./types";import.meta.url;',
	};
	for (const ext of ["ts", "tsx"]) {
		for (const hint of ["typeless", "module", "commonjs"] as const) {
			for (const [name, body] of Object.entries(ts)) {
				add(cells, batch, "NK-SCOPE", name, body, { ext, hint, files: { "types.ts": TYPES_WITH_VALUE } });
			}
		}
	}
	const configured = [
		"import-type",
		"type-only",
		"export-type",
		"elided-import",
		"erased-import-value",
		"type-import-meta",
	];
	for (const ext of ["ts", "tsx"]) {
		for (const verbatim of [false, true]) {
			for (const name of configured) {
				add(cells, batch, "NK-TS-CONFIG", `${name}-${verbatim ? "True" : "False"}`, ts[name] ?? "", {
					ext,
					files: { "types.ts": TYPES_WITH_VALUE },
					config: { tsconfig: { compilerOptions: { verbatimModuleSyntax: verbatim } } },
				});
			}
		}
	}
	const shebangs: Record<string, string> = {
		lf: "#!/usr/bin/env bun\n",
		crlf: "#!/usr/bin/env bun\r\n",
		bom: "\ufeff",
		"bom-shebang": "\ufeff#!/usr/bin/env bun\n",
	};
	for (const ext of ["js", "ts", "cjs"]) {
		for (const [name, prefix] of Object.entries(shebangs)) {
			for (const marker of [false, true]) {
				add(
					cells,
					batch,
					"NK-SHEBANG",
					name + (marker ? "-marker" : "-neutral"),
					marker ? "typeof __filename;" : "",
					{
						ext,
						modes: all,
						prefix,
					},
				);
			}
		}
	}
	const wrapper = `(function(exports,require,module,__filename,__dirname){${OBSERVE_BODY}module.exports={value:42};${OBSERVE_DONE}})`;
	for (const shebang of [false, true]) {
		for (const bytecode of [false, true]) {
			for (const cjs of [false, true]) {
				const prefix = `${shebang ? "#!/usr/bin/env bun\n" : ""}// @bun${cjs ? " @bun-cjs" : ""}${bytecode ? " @bytecode" : ""}\n`;
				const name = `${cjs ? "cjs" : "esm"}-shebang${shebang ? "True" : "False"}-bytecode${bytecode ? "True" : "False"}`;
				add(cells, batch, "NK-PRAGMA", name, cjs ? wrapper : "export const value=42;", {
					modes: all,
					prefix,
					observe: !cjs,
				});
			}
		}
	}
	for (const parent of ["module", "commonjs"] as const) {
		for (const inner of ["named", "unnamed", "unknown-type"]) {
			const manifest = {
				...(inner === "named" ? { name: "inner" } : {}),
				type: inner === "unknown-type" ? "unrecognized" : parent,
			};
			add(cells, batch, "NK-HINT-PATH", `${parent}-${inner}`, "", {
				hint: parent,
				files: {
					"nested/package.json": `${pythonJson(manifest)}\n`,
					"nested/subject.js": OBSERVE_BODY + OBSERVE_DONE,
				},
				subjectOverride: "nested/subject.js",
			});
		}
	}
	const routes: readonly Route[] = [
		"module-main",
		"conditional",
		"imports",
		"absolute",
		"file",
		"symlink",
		"dual-import-first",
		"dual-require-first",
	];
	for (const route of routes) {
		for (const mode of ["E", "R"] as const) {
			add(cells, batch, "NK-HINT-PATH", route, "", {
				modes: [mode],
				operation: "route",
				files: {
					"node_modules/dual/package.json": `${pythonJson(DUAL_PACKAGE)}\n`,
					"node_modules/dual/subject.js": OBSERVE_BODY + OBSERVE_DONE,
					"node_modules/dual/esm.js": 'import * as value from "./subject.js";export {value};\n',
					"node_modules/dual/main.cjs": 'module.exports=require("./subject.js");\n',
				},
				extra: {
					route,
					routeAcquisition:
						route === "imports" || route === "absolute" || route === "file" || route === "symlink"
							? "import"
							: mode === "R"
								? "require"
								: "import",
				},
			});
		}
	}
	for (const ext of ["ts", "jsx", "tsx"]) {
		let a = `exports.name="a";exports.loading=module.loaded;globalThis.__nkRows.push({event:"a-before",loaded:module.loaded});const b=require("./b.${ext}");exports.partial=b.partial;exports.bLoaded=b.ownLoaded;globalThis.__nkRows.push({event:"a-after",loaded:module.loaded});`;
		const b = `const a=require("./subject.${ext}");module.exports={partial:a.name,loaded:a.loading,ownLoaded:module.loaded};globalThis.__nkRows.push({event:"b",loaded:module.loaded});`;
		a =
			(ext === "ts"
				? "const typed:number=42;"
				: "const React={createElement:(type,props)=>({type,props})};const x=<div/>;") + a;
		add(cells, batch, "NK-CYCLE", "new-cjs", a, {
			ext,
			modes: all,
			files: { [`b.${ext}`]: `${b}\n` },
			config: { tsconfig: { compilerOptions: { jsx: "react" } } },
		});
	}
	const manifestCases: readonly (readonly [ManifestVariant, string | null])[] = [
		["jsonc-comment", '{/*comment*/"type":"module"}\n'],
		["jsonc-trailing", '{"type":"module",}\n'],
		["malformed", "{"],
		["array", "[]"],
		["bom", '\ufeff{"type":"module"}\n'],
		["unnamed", '{"type":"module"}\n'],
		["unknown-type", '{"type":"unrecognized"}\n'],
		["unreadable", '{"type":"module"}\n'],
		["directory", null],
		["repaired", "{"],
	];
	for (const parent of ["module", "commonjs"] as const) {
		for (const [variant, content] of manifestCases) {
			const files: Record<string, string> = { "nested/subject.js": OBSERVE_BODY + OBSERVE_DONE };
			if (content !== null) files["nested/package.json"] = content;
			add(cells, batch, "RF-MANIFEST", `${parent}-${variant}`, "", {
				hint: parent,
				files,
				subjectOverride: "nested/subject.js",
				extra: { manifestVariant: variant },
			});
		}
	}
	add(cells, batch, "RF-WORKSPACE", "nul-ancestor", 'import value from "dep";export {value};', {
		ext: "mjs",
		files: {
			"pkgA/package.json": '{"name":"pkgA","workspaces":["a\\u0000b"]}\n',
			"pkgA/subject.mjs": `${OBSERVE_BODY}import value from "dep";export {value};\n${OBSERVE_DONE}`,
			"node_modules/dep/package.json": '{"name":"dep","main":"index.cjs"}\n',
			"node_modules/dep/index.cjs": 'globalThis.__nkRows.push({event:"dep"});module.exports={value:42};\n',
		},
		subjectOverride: "pkgA/subject.mjs",
		extra: { workspaceScan: true },
	});
	finishInitial(cells);
	return seal(cells);
}

/** supplement2, including the 91 physical cells of the earlier unexecuted freeze it contains. */
function supplement2Cells(initial: readonly NativeCell[]): NativeCell[] {
	const cells: NativeCell[] = [];
	const batch: Batch = "supplement2";
	const all: readonly Mode[] = ["E", "R", "entry"];
	const copy = (cell: NativeCell, id: string, extra: Partial<NativeCell>): NativeCell => ({
		...cell,
		batch,
		id,
		files: { ...cell.files },
		config: { ...cell.config },
		...extra,
	});
	for (const cell of initial) {
		if (
			cell.family === "NK-HINT-PATH" &&
			(cell.route === "absolute" || cell.route === "file" || cell.route === "symlink" || cell.route === "imports")
		) {
			cells.push(copy(cell, `${cell.id}-same-mode`, { routeAcquisition: cell.mode === "R" ? "require" : "import" }));
		}
	}
	const excluded: Record<string, string> = {
		"dynamic-uncalled-es": 'export const ok=1;export const later=()=>import("#blocked");',
		"dynamic-uncalled-cjs": 'module.exports={ok:1,later:()=>import("#blocked")};',
		"static-import": 'import "#blocked";export const ok=1;',
		"export-from": 'export * from "#blocked";',
		"dynamic-called": 'await import("#blocked");',
		"require-called": 'require("#blocked");',
	};
	for (const [name, body] of Object.entries(excluded)) {
		for (const ext of ["js", "cjs"]) {
			add(cells, batch, "RF-EXCLUDED", name, body, {
				ext,
				modes: all,
				files: {
					"package.json": '{"name":"fixture","imports":{"#*":"./fallback.js","#blocked":null}}\n',
					"fallback.js": 'globalThis.__nkRows.push({event:"forbidden-fallback"});export const value=42;\n',
				},
			});
		}
	}
	for (const cell of initial) {
		if (cell.family === "RF-MANIFEST") cells.push(copy(cell, `${cell.id}-jsonc`, { jsoncCompare: true }));
	}
	add(cells, batch, "NK-ES-ADDITIONAL", "bare-await", "await 1;", { modes: all });
	for (const order of ["import-first", "require-first"] as const) {
		for (const body of ["observation", "empty"]) {
			add(cells, batch, "NK-ORACLE-ADDITIONAL", `${order}-${body}`, "", {
				modes: ["entry"],
				observe: body === "observation",
				extra: { oracleOrder: order },
			});
		}
	}
	for (const [ext, hint] of [
		["mjs", "typeless"],
		["mts", "typeless"],
		["js", "module"],
		["mjs", "module"],
		["mts", "module"],
	] as const) {
		add(cells, batch, "NK-W1-ASSIGN", "strict-undeclared", "undeclaredNativeW1Value=1;", {
			ext,
			hint,
			modes: ["E", "entry"],
			prefix: STRICT,
		});
		add(cells, batch, "NK-W1-ASSIGN", "strict-undeclared-clean-env", "undeclaredNativeW1Value=1;", {
			ext,
			hint,
			modes: ["E", "entry"],
			prefix: STRICT,
			config: { BUN_BE_BUN: null },
		});
	}
	for (const ext of EXTS) {
		for (const hint of ["typeless", "commonjs"] as const) {
			add(cells, batch, "NK-CLEAN-ENV", "neutral", "", {
				ext,
				hint,
				modes: ["entry"],
				config: { BUN_BE_BUN: null },
			});
			add(cells, batch, "NK-CLEAN-ENV", "strict", "", {
				ext,
				hint,
				modes: ["entry"],
				prefix: STRICT,
				config: { BUN_BE_BUN: null },
			});
		}
	}
	const target = initial.find(cell => cell.id === "NK-SHEBANG/bom-shebang-neutral/cjs/typeless/E")?.subjectBytes;
	if (target === undefined) throw new Error("the RF-NONMEMBER target cell is missing");
	for (const invoke of [false, true]) {
		add(
			cells,
			batch,
			"RF-NONMEMBER",
			`bom-target-${invoke ? "True" : "False"}`,
			'export const read=()=>require("probe-only");',
			{
				ext: "mjs",
				modes: ["E", "entry"],
				files: {
					"node_modules/probe-only/package.json": '{"name":"probe-only","main":"target.cjs"}\n',
					"node_modules/probe-only/target.cjs": target,
				},
				extra: { invokeNonmember: invoke, nonmemberTargetSha256: sha256(target) },
			},
		);
	}
	const deopt: Record<string, string> = {
		method: "exports.x=function(){return this};export const value=1;",
		"var-merge": "var exports;exports.x=1;export const value=1;",
		"assign-function": "exports.x=function(){};module.exports={x:exports.x};export const value=1;",
		"no-export-method": "exports.x=function(){return this};exports.x();",
	};
	for (const ext of ["js", "cjs"]) {
		for (const [name, body] of Object.entries(deopt))
			add(cells, batch, "NK-DEOPT-ADDITIONAL", name, body, { ext, modes: all });
	}
	return seal(cells);
}

function supplement3Cells(): NativeCell[] {
	const cells: NativeCell[] = [];
	const batch: Batch = "supplement3";
	const all: readonly Mode[] = ["E", "R", "entry"];
	for (const mutation of ["delete", "invalid", "unreadable", "add-default", "remove-default"] as const) {
		for (const ext of ["mjs", "cjs"]) {
			const body =
				ext === "mjs"
					? 'export const later=()=>import("./lazy.js");'
					: 'module.exports={later:()=>import("./lazy.js")};';
			const initial = `globalThis.__nkRows.push({event:"lazy"});export const named=1;${mutation !== "add-default" ? "export default 42;" : ""}\n`;
			add(cells, batch, "RF-DEFAULT", mutation, body, {
				ext,
				modes: all,
				files: { "lazy.js": initial },
				extra: { mutation },
			});
		}
	}
	const recoverable: Record<string, string> = {
		"duplicate-lexical": "let x;let x;",
		"const-no-initializer": "const x;",
		"duplicate-constructor": "class C{constructor(){} constructor(){}}",
		"new-target": "void new.target;",
		"super-outside": "super.x;",
		"undeclared-export": "export {missing};",
		"nested-import": 'if(true){import "node:fs";}',
		"duplicate-default": "export default 1;export default 2;",
		"top-return": "return;",
	};
	for (const ext of ["js", "ts", "cjs"]) {
		for (const [name, body] of Object.entries(recoverable))
			add(cells, batch, "RF-PARSER", name, body, { ext, modes: all });
	}
	const prep: Record<string, string> = {
		static: 'import "./invalid.js";export const ok=1;',
		uncalled: 'export const later=()=>import("./invalid.js");',
		called: 'await import("./invalid.js");',
		require: 'require("./invalid.js");',
	};
	for (const [form, body] of Object.entries(prep)) {
		add(cells, batch, "RF-PREP", form, body, {
			ext: "mjs",
			modes: all,
			files: { "invalid.js": "export const broken=;\n" },
		});
	}
	const relative: Record<string, string> = {
		"dynamic-uncalled": 'export const later=()=>import("./missing.js");',
		"dynamic-called": 'await import("./missing.js");',
		static: 'import "./missing.js";',
		reexport: 'export * from "./missing.js";',
		require: 'require("./missing.js");',
	};
	for (const [form, body] of Object.entries(relative))
		add(cells, batch, "RF-REL", form, body, { ext: "mjs", modes: all });
	return seal(cells);
}

function supplement4Cells(): NativeCell[] {
	const cells: NativeCell[] = [];
	const batch: Batch = "supplement4";
	const all: readonly Mode[] = ["E", "R", "entry"];
	for (const n of AMBIENT_NAMES) {
		const roles: Record<string, string> = {
			read: `globalThis.__nkExtra=${n};`,
			typeof: `globalThis.__nkExtra=typeof ${n};`,
			shorthand: `globalThis.__nkExtra={${n}};`,
		};
		for (const [role, body] of Object.entries(roles))
			add(cells, batch, "NK-MARK-CONSUMED", `${n}-${role}`, body, { modes: all });
		for (const es of [false, true]) {
			add(
				cells,
				batch,
				"NK-SCOPE-CONSUMED",
				n + (es ? "-var-es" : "-var"),
				`var ${n};globalThis.__nkExtra=${n};${es ? "export const value=1;" : ""}`,
				{ modes: all },
			);
		}
	}
	const consumed: Record<string, string> = {
		declare: "declare var module:any;globalThis.__nkExtra=module;",
		enum: "enum module {A};globalThis.__nkExtra=module;",
		namespace: "namespace module {export const a=1};globalThis.__nkExtra=module;",
		"import-type": 'import type {module} from "./types";globalThis.__nkExtra=module;',
	};
	for (const ext of ["ts", "tsx"]) {
		for (const [kind, body] of Object.entries(consumed)) {
			add(cells, batch, "NK-TS-CONSUMED", kind, body, { ext, files: { "types.ts": "export const module=0;\n" } });
		}
	}
	return seal(cells);
}

let generated: readonly NativeCell[] | undefined;

/** Every frozen physical native cell, in batch order. */
export function physicalNativeCells(): readonly NativeCell[] {
	if (!generated) {
		const initial = initialCells();
		generated = [...initial, ...supplement2Cells(initial), ...supplement3Cells(), ...supplement4Cells()];
	}
	return generated;
}

/**
 * One digest over each cell's id, subject, subject hash, every file hash, mode, operation and
 * configuration. The port check computed it from the frozen manifests; the permanent inventory
 * computes it from this generator.
 */
export function inventoryDigest(cells: readonly NativeCell[]): string {
	const lines = cells.map(cell => {
		const files = Object.keys(cell.files)
			.sort()
			.map(name => `${name}=${sha256(cell.files[name] ?? "")}`)
			.join(",");
		const config = sortedCompactJson(cell.config);
		return [cell.id, cell.subject, cell.subjectSha256, files, cell.mode, cell.operation, config].join("\t");
	});
	return sha256(lines.sort().join("\n"));
}

/**
 * The child process a cell shares on each side. Entry cells, and the two unreadable-file
 * variants that change the child's user, get a child of their own. The E and R cells of one
 * family share a child when their frozen configuration is the same: their fixture roots are
 * distinct directories, so no two cells share a module.
 */
export function childGroupKey(cell: NativeCell): string {
	if (cell.mode === "entry" || cell.manifestVariant === "unreadable" || cell.mutation === "unreadable") {
		return `own:${cell.id}`;
	}
	const config = cell.config;
	const bunBeBun = "BUN_BE_BUN" in config ? "BUN_BE_BUN unset" : "BUN_BE_BUN=1";
	const tsconfig = cell.files["tsconfig.json"] ?? "no tsconfig";
	return [cell.family, config.NODE_ENV ?? "-", config.BUN_ENV ?? "-", bunBeBun, tsconfig].join("|");
}
