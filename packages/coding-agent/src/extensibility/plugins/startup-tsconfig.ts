/**
 * The JSX and TypeScript transform settings that Bun fixed for this process
 * when it started, for the legacy extension loader's own transform of a
 * CommonJS body ({@link startupTranspiler}).
 *
 * Bun reads its configuration once, at startup, from the working directory of
 * that moment and from the flags before the script, which stay in
 * `process.execArgv`: a later `process.chdir` or configuration edit changes
 * nothing. This module takes the same snapshot when it is first imported. The
 * dev launcher's preload, the CLI entry and the loader import it first, before
 * any of them changes the working directory. It imports nothing that reads
 * the working directory.
 *
 * What Bun 1.4.5 reads for a script run:
 * - Flags: `--tsconfig-override`, `--jsx-runtime`, `--jsx-factory`,
 *   `--jsx-fragment` and `--jsx-import-source`, each as `--flag value` or
 *   `--flag=value`, the last one winning. Relative paths resolve against the
 *   startup directory. `--config` takes an optional value, so only
 *   `--config=<path>` names a configuration file: `--config <path>` leaves the
 *   path to be the script, and `-c=<path>` gives the flag no value.
 * - `bunfig.toml`: the `--config=` file, else the startup directory's own.
 *   Its top-level `jsx`, `jsxFactory`, `jsxFragment` and `jsxImportSource`.
 *   The user's `.bunfig.toml` is read only by package-manager commands.
 * - `tsconfig.json`, else `jsconfig.json`, of the startup directory only, with
 *   no search of parent directories; `--tsconfig-override` replaces it (a
 *   directory names its `tsconfig.json`), and an override that does not load
 *   gives no configuration at all. A present `tsconfig.json` that does not
 *   parse gives none either. Each string `extends` names a file relative to
 *   its config, with no `.json` added and no package lookup, unless the config
 *   itself is under `node_modules`; a base that does not read or parse ends
 *   the chain with the fields loaded so far, and a chain of more than 64 files
 *   gives no configuration. A duplicate key keeps its first value.
 * - The flags' JSX fields replace those of `bunfig.toml`, and each JSX field
 *   that the config file sets replaces both.
 * - A compiled binary loads no `tsconfig.json`, not even an override, and no
 *   `bunfig.toml` but one that `--config=` names.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** A Bun transform loader for source that does not run as it is: JSX, TypeScript, or both. */
export type StartupLoader = "jsx" | "ts" | "tsx";

/**
 * The startup settings, each present only where configuration sets it, under
 * the `compilerOptions` names that Bun's own tsconfig reader takes.
 */
export interface StartupCompilerOptions {
	/** A JSX mode Bun recognises, lower-cased: `classic`, `automatic`, `react`, `react-jsx` or `react-jsxdev`. */
	readonly jsx?: string;
	readonly jsxFactory?: string;
	readonly jsxFragmentFactory?: string;
	readonly jsxImportSource?: string;
	readonly useDefineForClassFields?: boolean;
	readonly experimentalDecorators?: boolean;
	readonly emitDecoratorMetadata?: boolean;
}

type MutableOptions = { -readonly [Key in keyof StartupCompilerOptions]: StartupCompilerOptions[Key] };
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
type JsonObject = Map<string, JsonValue>;

const STARTUP_CWD = process.cwd();
const STARTUP_ARGV: readonly string[] = [...process.execArgv];

/**
 * Whether this process is a compiled binary, as `isCompiledBinary` in
 * `@oh-my-pi/pi-utils/env` tells it. That module reads the project directory
 * when it is imported, which here runs before the dev launcher restores it.
 */
const COMPILED =
	Boolean(process.env.PI_COMPILED || Bun.env.PI_COMPILED) ||
	import.meta.url.includes("$bunfs") ||
	import.meta.url.includes("~BUN") ||
	import.meta.url.includes("%7EBUN");

/** The `jsx` values that Bun's tsconfig reader takes, after lower-casing; it ignores any other. */
const TSCONFIG_JSX_MODES: ReadonlySet<string> = new Set(["classic", "automatic", "react", "react-jsx", "react-jsxdev"]);
/** The `bunfig.toml` `jsx` values, as the tsconfig modes they select. */
const BUNFIG_JSX_MODES: Readonly<Record<string, string>> = {
	react: "react",
	"react-jsx": "react-jsx",
	"react-jsxDEV": "react-jsxdev",
};
/** The `--jsx-runtime` values, as the tsconfig modes they select. */
const CLI_JSX_RUNTIMES: Readonly<Record<string, string>> = {
	automatic: "automatic",
	classic: "classic",
	fallback: "classic",
};
/** The startup flags that take a value, as the next argument or after `=`. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--tsconfig-override",
	"--jsx-runtime",
	"--jsx-factory",
	"--jsx-fragment",
	"--jsx-import-source",
]);
const BOOLEAN_OPTIONS = ["useDefineForClassFields", "experimentalDecorators", "emitDecoratorMetadata"] as const;
const MAX_CONFIG_CHAIN = 64;
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** The JSON literal names and their values. */
const JSON_LITERALS = [
	["true", true],
	["false", false],
	["null", null],
] as const;
const IDENTIFIER = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;

/**
 * JSON with comments and trailing commas, keeping the first value of a
 * duplicate key as Bun's tsconfig reader does (`Bun.JSONC.parse` keeps the
 * last). Null for malformed text.
 */
export function parseFirstWinsJsonc(text: string): JsonValue | null {
	let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	const fail = (): never => {
		throw new SyntaxError(`Unexpected input at ${at}`);
	};
	const skip = (): void => {
		for (;;) {
			const code = text.charCodeAt(at);
			if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
				at++;
			} else if (text.startsWith("//", at)) {
				const end = text.indexOf("\n", at);
				at = end === -1 ? text.length : end + 1;
			} else if (text.startsWith("/*", at)) {
				const end = text.indexOf("*/", at + 2);
				if (end === -1) fail();
				at = end + 2;
			} else {
				return;
			}
		}
	};
	const parseString = (): string => {
		let end = at + 1;
		while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
		if (end >= text.length) fail();
		const value: unknown = JSON.parse(text.slice(at, end + 1));
		at = end + 1;
		return typeof value === "string" ? value : fail();
	};
	const parseValue = (): JsonValue => {
		skip();
		const char = text[at];
		if (char === "{") {
			at++;
			const object: JsonObject = new Map();
			skip();
			while (text[at] !== "}") {
				if (text[at] !== '"') fail();
				const key = parseString();
				skip();
				if (text[at] !== ":") fail();
				at++;
				const value = parseValue();
				if (!object.has(key)) object.set(key, value);
				skip();
				if (text[at] === ",") {
					at++;
					skip();
				} else if (text[at] !== "}") {
					fail();
				}
			}
			at++;
			return object;
		}
		if (char === "[") {
			at++;
			const array: JsonValue[] = [];
			skip();
			while (text[at] !== "]") {
				array.push(parseValue());
				skip();
				if (text[at] === ",") {
					at++;
					skip();
				} else if (text[at] !== "]") {
					fail();
				}
			}
			at++;
			return array;
		}
		if (char === '"') return parseString();
		for (const [word, value] of JSON_LITERALS) {
			if (text.startsWith(word, at)) {
				at += word.length;
				return value;
			}
		}
		JSON_NUMBER.lastIndex = at;
		const number = JSON_NUMBER.exec(text);
		if (!number) return fail();
		at += number[0].length;
		return Number(number[0]);
	};
	try {
		const value = parseValue();
		skip();
		return at === text.length ? value : null;
	} catch {
		return null;
	}
}

function readJsoncObject(file: string): JsonObject | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const value = parseFirstWinsJsonc(text);
	return value instanceof Map ? value : null;
}

/**
 * The options one config file sets itself. A factory counts only as a dotted
 * chain of identifiers; Bun warns about any other and keeps the one it had.
 */
function ownCompilerOptions(config: JsonObject): MutableOptions {
	const options: MutableOptions = {};
	const compilerOptions = config.get("compilerOptions");
	if (!(compilerOptions instanceof Map)) return options;
	const jsx = compilerOptions.get("jsx");
	const mode = typeof jsx === "string" ? jsx.toLowerCase() : undefined;
	if (mode !== undefined && TSCONFIG_JSX_MODES.has(mode)) options.jsx = mode;
	for (const name of ["jsxFactory", "jsxFragmentFactory"] as const) {
		const value = compilerOptions.get(name);
		const parts = typeof value === "string" ? value.split(".").filter(part => part.length > 0) : [];
		if (typeof value === "string" && parts.length > 0 && parts.every(part => IDENTIFIER.test(part))) {
			options[name] = value;
		}
	}
	const importSource = compilerOptions.get("jsxImportSource");
	if (typeof importSource === "string") options.jsxImportSource = importSource;
	for (const name of BOOLEAN_OPTIONS) {
		const value = compilerOptions.get(name);
		if (typeof value === "boolean") options[name] = value;
	}
	return options;
}

/**
 * The options of `file` merged over its `extends` chain as Bun merges them:
 * a child's JSX fields and `useDefineForClassFields` over its base's,
 * `emitDecoratorMetadata` set where any file sets it, and
 * `experimentalDecorators` from the last base read alone. Undefined when
 * `file` itself does not load, or when the chain is longer than Bun follows.
 */
function readTsconfigChain(file: string): MutableOptions | undefined {
	const chain: MutableOptions[] = [];
	let current: string | undefined = file;
	while (current !== undefined) {
		const config = readJsoncObject(current);
		if (!config) break;
		if (chain.length === MAX_CONFIG_CHAIN) return undefined;
		chain.push(ownCompilerOptions(config));
		const base = config.get("extends");
		current =
			typeof base === "string" && base.length > 0 && !current.split(path.sep).includes("node_modules")
				? path.resolve(path.dirname(current), base)
				: undefined;
	}
	const root = chain.at(-1);
	if (!root) return undefined;
	const merged: MutableOptions = Object.assign({}, ...chain.toReversed());
	if (chain.some(options => options.emitDecoratorMetadata === true)) merged.emitDecoratorMetadata = true;
	if (root.experimentalDecorators === undefined) delete merged.experimentalDecorators;
	else merged.experimentalDecorators = root.experimentalDecorators;
	return merged;
}

function isFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** The config file Bun loads at startup: the override, else the startup directory's own. */
function startupTsconfigFile(override: string | undefined): string | undefined {
	if (COMPILED) return undefined;
	if (override !== undefined) {
		const target = path.resolve(STARTUP_CWD, override);
		try {
			return fs.statSync(target).isDirectory() ? path.join(target, "tsconfig.json") : target;
		} catch {
			return target;
		}
	}
	const tsconfig = path.join(STARTUP_CWD, "tsconfig.json");
	if (isFile(tsconfig)) return tsconfig;
	const jsconfig = path.join(STARTUP_CWD, "jsconfig.json");
	return isFile(jsconfig) ? jsconfig : undefined;
}

/** The JSX settings of a `bunfig.toml`; none when it does not read or parse. */
function readBunfig(file: string): MutableOptions {
	const options: MutableOptions = {};
	let config: unknown;
	try {
		config = Bun.TOML.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return options;
	}
	if (typeof config !== "object" || config === null) return options;
	const table = config as Record<string, unknown>;
	const jsx = Object.hasOwn(table, "jsx") ? table.jsx : undefined;
	if (typeof jsx === "string" && Object.hasOwn(BUNFIG_JSX_MODES, jsx)) options.jsx = BUNFIG_JSX_MODES[jsx];
	for (const [key, name] of [
		["jsxFactory", "jsxFactory"],
		["jsxFragment", "jsxFragmentFactory"],
		["jsxImportSource", "jsxImportSource"],
	] as const) {
		const value = Object.hasOwn(table, key) ? table[key] : undefined;
		if (typeof value === "string" && value.length > 0) options[name] = value;
	}
	return options;
}

interface StartupFlags {
	readonly tsconfigOverride: string | undefined;
	/** The `--config=` value; empty when the flag gives none, which loads the startup directory's file. */
	readonly config: string | undefined;
	readonly jsx: MutableOptions;
}

/** The startup flags that select configuration, from Bun's own arguments; the last of each wins. */
function readStartupFlags(argv: readonly string[]): StartupFlags {
	let tsconfigOverride: string | undefined;
	let config: string | undefined;
	const jsx: MutableOptions = {};
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
		const name = equals === -1 ? argument : argument.slice(0, equals);
		if (name === "--config") {
			if (equals !== -1) config = argument.slice(equals + 1);
			continue;
		}
		if (!VALUE_FLAGS.has(name)) continue;
		const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
		if (value === undefined) break;
		switch (name) {
			case "--tsconfig-override":
				tsconfigOverride = value;
				break;
			case "--jsx-runtime":
				if (Object.hasOwn(CLI_JSX_RUNTIMES, value)) jsx.jsx = CLI_JSX_RUNTIMES[value];
				break;
			case "--jsx-factory":
				jsx.jsxFactory = value;
				break;
			case "--jsx-fragment":
				jsx.jsxFragmentFactory = value;
				break;
			case "--jsx-import-source":
				jsx.jsxImportSource = value;
				break;
		}
	}
	return { tsconfigOverride, config, jsx };
}

function readStartupCompilerOptions(): StartupCompilerOptions {
	const flags = readStartupFlags(STARTUP_ARGV);
	const bunfig =
		flags.config === undefined
			? COMPILED
				? undefined
				: path.join(STARTUP_CWD, "bunfig.toml")
			: path.resolve(STARTUP_CWD, flags.config || "bunfig.toml");
	const tsconfig = startupTsconfigFile(flags.tsconfigOverride);
	return Object.freeze({
		...(bunfig === undefined ? {} : readBunfig(bunfig)),
		...flags.jsx,
		...(tsconfig === undefined ? {} : readTsconfigChain(tsconfig)),
	});
}

/** The transform settings of this process's startup, read when this module is first imported. */
export const STARTUP_COMPILER_OPTIONS: StartupCompilerOptions = readStartupCompilerOptions();

const STARTUP_TSCONFIG =
	Object.keys(STARTUP_COMPILER_OPTIONS).length > 0
		? JSON.stringify({ compilerOptions: STARTUP_COMPILER_OPTIONS })
		: undefined;
const startupTranspilers = new Map<StartupLoader, Bun.Transpiler>();

/**
 * The transpiler for `loader` with the startup settings
 * ({@link STARTUP_COMPILER_OPTIONS}), which Bun's own tsconfig reader parses as
 * it parsed them for the process. It emits the automatic JSX runtime's import
 * and drops imports a module uses only as types.
 */
export function startupTranspiler(loader: StartupLoader): Bun.Transpiler {
	let transpiler = startupTranspilers.get(loader);
	if (!transpiler) {
		transpiler = new Bun.Transpiler({
			loader,
			autoImportJSX: true,
			trimUnusedImports: true,
			...(STARTUP_TSCONFIG === undefined ? {} : { tsconfig: STARTUP_TSCONFIG }),
		});
		startupTranspilers.set(loader, transpiler);
	}
	return transpiler;
}
