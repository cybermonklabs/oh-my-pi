/**
 * Transparent observer of loader-owned configuration reads and `Bun.TOML.parse` calls in one realm.
 *
 * The startup-route test builds an instrumented copy of the tree in which this module is the first import of the
 * CLI entry and of every worker entry module a startup route loads directly. It wraps the `node:fs` read functions,
 * `Bun.file` and `Bun.TOML.parse`, calls the originals with the same arguments and returns what they return, and
 * appends one JSON line per configuration read or TOML parse to a record file of its own realm (the line shapes are
 * in records.ts). A configuration read is a read of `bunfig.toml`, of a `tsconfig*.json` or `jsconfig*.json`, of a
 * `--config=` or `--tsconfig-override` target of the realm's startup flags, or of a file that a configuration file
 * it saw read names in `extends`.
 *
 * Bun copies a builtin's exports into the builtin's ESM namespace once per realm, when the module loader first
 * fetches it for an ES module of the realm; `import * as fs from "node:fs"` bindings then hold whatever the module
 * object held at that moment. This file is CommonJS, which Bun evaluates as soon as the loader fetches it, and the
 * entry module imports it first, so it usually wraps the module object before any ES module of the realm fetches
 * `node:fs`; but the loader fetches the entry's imports concurrently, so a realm can lose that race (a pinned Bun
 * 1.4.5 witness lost it in a few of every 60 runs). The `armed` record says, for each realm, whether its `node:fs`
 * and `node:fs/promises` namespaces hold the wrappers; a realm that is not armed is an incomplete observation.
 *
 * It writes through `appendFileSync`, which it does not wrap, posts nothing on any port, and reads the working
 * directory only when the realm's main thread exits. In a tree without the copy marker it wraps nothing and records
 * nothing.
 */
const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const url = require("node:url");
const { COPY_MARKER, OBSERVATION_DIRECTORY } = require("./names.ts");

const copyRoot = path.resolve(__dirname, "..", "..", "..", "..", "..");
/** Where every observed realm of this copy writes its record file. */
const observationDirectory = path.join(copyRoot, OBSERVATION_DIRECTORY);
const active = fs.existsSync(path.join(copyRoot, COPY_MARKER));
const appendFileSync = fs.appendFileSync;
const recordFile = path.join(
	observationDirectory,
	`${process.pid}-${Bun.isMainThread ? "main" : "thread"}-${crypto.randomUUID()}.jsonl`,
);

function write(record) {
	if (!active) return;
	try {
		appendFileSync(recordFile, `${JSON.stringify(record)}\n`);
	} catch {
		// A record that cannot be written must not change what the realm does.
	}
}

/** Append a barrier of fixture code to this realm's record file, in order with its reads and parses. */
function mark(label, data) {
	write({ type: "mark", label, data: data ?? null });
}

function evaluatedInRealm(suffix) {
	return Object.keys(require.cache).some(key => key.replaceAll("\\", "/").endsWith(suffix));
}

/** A frame with a location and no function: the top-level code of a module being evaluated. */
const MODULE_CODE_FRAME = /^at [^()\s][^()]*:\d+:\d+$/;

function callSite() {
	const limit = Error.stackTraceLimit;
	const prepare = Error.prepareStackTrace;
	let stack;
	try {
		Error.stackTraceLimit = 64;
		Error.prepareStackTrace = undefined;
		stack = new Error().stack ?? "";
	} finally {
		Error.stackTraceLimit = limit;
		Error.prepareStackTrace = prepare;
	}
	const frames = stack
		.split("\n")
		.slice(1)
		.map(frame => frame.trim())
		.filter(frame => frame.length > 0 && !frame.includes(__filename));
	return { moduleEvaluation: frames.some(frame => MODULE_CODE_FRAME.test(frame)), caller: frames[0] ?? "unknown" };
}

const CONFIG_BASENAME = /^(?:\.?bunfig\.toml|(?:ts|js)config(?:\..+)?\.json)$/;

/** Files this realm's startup flags name as configuration, and `extends` targets of configuration it read. */
const watched = new Set();

function startupConfigTargets(argv) {
	const targets = [];
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument.startsWith("--config=")) targets.push(argument.slice("--config=".length) || "bunfig.toml");
		else if (argument.startsWith("--tsconfig-override=")) targets.push(argument.slice("--tsconfig-override=".length));
		else if (argument === "--tsconfig-override" && index + 1 < argv.length) targets.push(argv[++index]);
	}
	return targets;
}

function matchesTarget(file, target) {
	const normalized = path.normalize(file);
	const wanted = path.normalize(target);
	if (path.isAbsolute(wanted)) return normalized === wanted;
	return normalized.endsWith(wanted.replace(/^(?:\.\.?[\\/])+/, ""));
}

function isConfigPath(file) {
	if (CONFIG_BASENAME.test(path.basename(file))) return true;
	for (const target of watched) if (matchesTarget(file, target)) return true;
	return false;
}

function watchExtends(file, contents) {
	const text = typeof contents === "string" ? contents : Buffer.isBuffer(contents) ? contents.toString("utf8") : "";
	const base = /"extends"\s*:\s*"([^"]+)"/.exec(text)?.[1];
	if (base) watched.add(path.join(path.dirname(file), base));
}

function pathOf(argument) {
	if (typeof argument === "string") return argument;
	if (argument instanceof URL) return argument.protocol === "file:" ? url.fileURLToPath(argument) : undefined;
	if (Buffer.isBuffer(argument)) return argument.toString("utf8");
	return undefined;
}

function wrapPathReader(target, key, api) {
	const original = Reflect.get(target, key);
	if (typeof original !== "function") return;
	const wrapped = function (...args) {
		const file = pathOf(args[0]);
		if (file === undefined || !isConfigPath(file)) return Reflect.apply(original, this, args);
		write({ type: "read", api, path: file, ...callSite() });
		const result = Reflect.apply(original, this, args);
		if (api === "fs.readFileSync") watchExtends(file, result);
		return result;
	};
	Object.defineProperty(wrapped, "name", { value: original.name });
	Reflect.set(target, key, wrapped);
}

function wrapTomlParse() {
	const toml = Bun.TOML;
	const original = Reflect.get(toml, "parse");
	if (typeof original !== "function") return;
	const wrapped = function (...args) {
		const input = typeof args[0] === "string" ? args[0].slice(0, 80) : `<${typeof args[0]}>`;
		write({ type: "parse", api: "Bun.TOML.parse", input, ...callSite() });
		return Reflect.apply(original, this, args);
	};
	Object.defineProperty(wrapped, "name", { value: original.name });
	Reflect.set(toml, "parse", wrapped);
}

if (active) {
	write({
		type: "realm",
		pid: process.pid,
		isMainThread: Bun.isMainThread,
		main: Bun.main,
		argv: process.argv.slice(2),
		execArgv: [...process.execArgv],
		preloadBeforeObserver: evaluatedInRealm("/scripts/omp.ts"),
		readerBeforeObserver: evaluatedInRealm("/extensibility/plugins/startup-tsconfig.ts"),
	});
	for (const target of startupConfigTargets(process.execArgv)) watched.add(target);
	wrapPathReader(fs, "readFileSync", "fs.readFileSync");
	wrapPathReader(fs, "readFile", "fs.readFile");
	wrapPathReader(fs, "openSync", "fs.openSync");
	wrapPathReader(fsPromises, "readFile", "fs.promises.readFile");
	if (fs.promises !== fsPromises) wrapPathReader(fs.promises, "readFile", "fs.promises.readFile");
	wrapPathReader(Bun, "file", "Bun.file");
	wrapTomlParse();
	// Imported after the wrappers exist: a namespace this builds holds them, and one built earlier does not.
	Promise.all([import("node:fs"), import("node:fs/promises")]).then(
		([namespace, promises]) =>
			write({
				type: "armed",
				fs: namespace.readFileSync === fs.readFileSync,
				fsPromises: promises.readFile === fsPromises.readFile,
			}),
		error => write({ type: "armed", fs: false, fsPromises: false, error: String(error) }),
	);
	if (Bun.isMainThread) {
		process.on("exit", () => {
			try {
				write({ type: "exit", cwd: process.cwd() });
			} catch (error) {
				write({ type: "exit", cwdError: error instanceof Error ? error.message : String(error) });
			}
		});
	}
}

module.exports = { observationDirectory, mark };
