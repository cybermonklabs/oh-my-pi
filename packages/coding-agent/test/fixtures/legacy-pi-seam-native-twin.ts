/**
 * The native twin of the loader's source-text and resolution rows. A fresh child of this test's
 * Bun executable runs this file, which imports one fixture file with no preload and no Bun plugin,
 * so the import takes the unhooked native path, and awaits the file's exported `observe()`. The
 * loader's side awaits the same `observe()` of its own load, and {@link observeEntry} shapes both
 * outcomes, so a row compares them field by field once {@link withoutLoadKeys} has removed the
 * load's keys.
 *
 * The child gets a frozen environment dictionary, never the test process's, and checks the names
 * it got before the import. A missing or malformed receipt, another Bun, other environment names or
 * an unexpected exit fails the row's setup, never its comparison. The file imports only builtins,
 * so the child loads nothing else.
 *
 * The fixture texts that these rows share are made here too: logged CommonJS and ES modules,
 * position probes and the observing entry.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";

/** The facts of a thrown value that a row compares with its native twin. */
export interface ErrorFacts {
	class: string;
	name: string;
	code: string | number | null;
	message: string;
}

export type Observed = { ok: true; value: unknown } | { ok: false; error: ErrorFacts };

interface TwinReceipt {
	setup: string[];
	bun: { version: string; revision: string; execPath: string };
	outcome: Observed | null;
}

const RECEIPT = "SEAM_TWIN ";
const CHILD_TIMEOUT_MS = 60_000;
/** A record's load key: `?mtime=<rank>` and `?omp-context=<rank>`, and the older untagged `?omp-untagged` forms. */
const LOAD_KEY = /[?&](?:mtime|omp-context)=\d+|\?omp-untagged(?:-commonjs)?(?![\w-])/g;
const LOAD_RANK = /[?&](?:mtime|omp-context)=(\d+)/;

function describeError(error: unknown): ErrorFacts {
	const read = (key: string): unknown =>
		typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
	const code = read("code");
	const constructor = read("constructor");
	return {
		class: typeof constructor === "function" ? constructor.name : typeof error,
		name: String(read("name") ?? typeof error),
		code: typeof code === "string" || typeof code === "number" ? code : null,
		message: String(read("message") ?? error),
	};
}

/** Loads an entry and awaits its exported `observe()`; a throw from either is the outcome. */
export async function observeEntry(load: () => Promise<unknown>): Promise<Observed> {
	try {
		const namespace = await load();
		const observe =
			typeof namespace === "object" && namespace !== null ? Reflect.get(namespace, "observe") : undefined;
		return { ok: true, value: typeof observe === "function" ? await Reflect.apply(observe, namespace, []) : null };
	} catch (error) {
		return { ok: false, error: describeError(error) };
	}
}

/** `value` with every load key removed: apart from its keys, a load's record must match its native twin. */
export function withoutLoadKeys<T>(value: T): T {
	return JSON.parse(JSON.stringify(value).replace(LOAD_KEY, ""));
}

/** The rank of the load key in a module URL or stack frame, or null for a record outside every load. */
export function loadRank(text: unknown): number | null {
	const match = typeof text === "string" ? LOAD_RANK.exec(text) : null;
	return match ? Number(match[1]) : null;
}

/** A logged evaluation: the file, and the URL or stack frame that names its record's key. */
export interface Recorded {
	file: string;
	frame: string;
}

/** What an {@link observingEntry} reports. */
export interface Observation {
	entry: string;
	files: Record<string, unknown>;
	records: Recorded[];
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The report of an {@link observingEntry} whose load succeeded; anything else fails the row's setup. */
export function observation(observed: Observed): Observation {
	if (!observed.ok) throw new Error(`setup: the load failed: ${JSON.stringify(observed.error)}`);
	const value = observed.value;
	if (
		!isObject(value) ||
		typeof value.entry !== "string" ||
		!isObject(value.files) ||
		!Array.isArray(value.records) ||
		!value.records.every(
			entry => isObject(entry) && typeof entry.file === "string" && typeof entry.frame === "string",
		)
	) {
		throw new Error(`setup: the entry observed no record of its files: ${JSON.stringify(value)}`);
	}
	return { entry: value.entry, files: value.files, records: value.records };
}

/**
 * What a load must share with its native twin, apart from keys: each file's exports and the file
 * of each logged record. A record's frame is left out: the line and column in it belong to the
 * route that compiles a CommonJS body.
 */
export function twinFacts(observed: Observed): { files: Record<string, unknown>; records: string[] } {
	const { files, records } = observation(withoutLoadKeys(observed));
	return { files, records: records.map(entry => entry.file) };
}

/** The rank of each logged record's key: a record of the load carries the rank of the load's entry. */
export function recordRanks(observed: Observed): (number | null)[] {
	return observation(observed).records.map(entry => loadRank(entry.frame));
}

/** The outcome of `file` under `root`, imported natively in a fresh child whose working directory is `root`. */
export async function nativeTwin(root: string, file: string): Promise<Observed> {
	const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-seam-twin-")));
	try {
		const env = Object.freeze({
			HOME: path.join(work, "home"),
			TMPDIR: path.join(work, "tmp"),
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
			NO_COLOR: "1",
			TZ: "UTC",
			LANG: "C.UTF-8",
			LC_ALL: "C.UTF-8",
		});
		for (const dir of [env.HOME, env.TMPDIR]) await fs.mkdir(dir);
		const target = url.pathToFileURL(path.join(root, file)).href;
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", "--no-install", import.meta.path, target, ...Object.keys(env)],
			{ cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL" },
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const lines = stdout.split("\n").filter(line => line.startsWith(RECEIPT));
		const line = lines[0];
		if (exitCode !== 0 || lines.length !== 1 || line === undefined) {
			throw new Error(
				`setup: expected one native twin receipt for ${file} and exit 0 (receipts ${lines.length}, exit ${exitCode}): ${stderr.trim().slice(-1500)}`,
			);
		}
		const receipt: TwinReceipt = JSON.parse(line.slice(RECEIPT.length));
		const bun = { version: Bun.version, revision: Bun.revision, execPath: process.execPath };
		if (receipt.setup.length > 0) throw new Error(`setup: ${receipt.setup.join("; ")}`);
		if (JSON.stringify(receipt.bun) !== JSON.stringify(bun)) {
			throw new Error(`setup: the native twin ran ${JSON.stringify(receipt.bun)}, not ${JSON.stringify(bun)}`);
		}
		if (receipt.outcome === null) throw new Error(`setup: the native twin of ${file} observed nothing`);
		return receipt.outcome;
	} finally {
		await fs.rm(work, { recursive: true, force: true });
	}
}

/**
 * The statement with which a CommonJS module logs its evaluation under the global `log`: its
 * exports, its `__filename` and the stack frame that names its record's key.
 */
export function commonJsLogStatement(log: string): string {
	return `(globalThis[Symbol.for(${JSON.stringify(log)})] ??= []).push({ exports: module.exports, file: __filename, frame: new Error().stack.split("\\n")[1] });`;
}

/** A CommonJS module that sets `module.exports` to `exports`, then logs its evaluation. */
export function loggedCommonJs(log: string, exports: string): string {
	return `module.exports = ${exports};\n${commonJsLogStatement(log)}`;
}

/** The statement with which an ES module logs its evaluation under the global `log`: its URL names its record's key. */
export function esmLogStatement(log: string): string {
	return `(globalThis[Symbol.for(${JSON.stringify(log)})] ??= []).push({ file: import.meta.url, frame: import.meta.url });`;
}

/**
 * The lines of an ES fixture, each but a line comment followed on the same line by an exported
 * position probe, `at<line>`. A probe's frame names its line and column in the text Bun runs, so
 * an edit before it on its line, or a line put before it, moves it.
 */
export function probed(...lines: string[]): string {
	return lines
		.map((line, index) =>
			line.startsWith("//") ? line : `${line} export const at${index + 1} = new Error().stack.split("\\n")[1];`,
		)
		.join("\n");
}

/**
 * The text that an entry's `observe()` uses to describe what a reach returned or threw. An object
 * that a logged CommonJS module exports, or its `value`, is named by its record's distance from
 * the newest record (0 is the newest), so one load's observation compares with its native twin's
 * whichever loads ran before it in the process. Nested objects are described two levels deep,
 * which also ends a cycle. With `errorFrames`, an error also names its first stack frame, which
 * holds the line and column of a throw in fixture code.
 */
function observerSource(log: string, errorFrames: boolean): string {
	return [
		`const records = () => globalThis[Symbol.for(${JSON.stringify(log)})] ?? [];`,
		"function describe(value, depth = 0) {",
		"\tif (value === undefined) return { undefined: true };",
		"\tif (value === null || (typeof value !== 'object' && typeof value !== 'function')) return { value };",
		"\tconst logged = records();",
		"\tconst exported = entry => (typeof entry.exports === 'object' && entry.exports !== null) || typeof entry.exports === 'function';",
		"\tconst index = logged.findIndex(entry => exported(entry) && (entry.exports === value || entry.exports.value === value));",
		"\tif (index !== -1) return { record: logged.length - 1 - index, part: logged[index].exports === value ? 'exports' : 'value' };",
		"\tif (typeof value === 'function') return { function: Function.prototype.toString.call(value) };",
		"\tif (value instanceof RegExp) return { regexp: String(value) };",
		"\tconst keys = Object.keys(value).sort();",
		"\tconst kind = Object.prototype.toString.call(value) === '[object Module]' ? 'namespace' : 'object';",
		"\tif (depth >= 2) return { [kind]: keys };",
		"\treturn { [kind]: Object.fromEntries(keys.map(key => [key, describe(value[key], depth + 1)])) };",
		"}",
		"function failure(error) {",
		"\treturn {",
		"\t\tclass: error?.constructor?.name ?? typeof error,",
		"\t\tcode: error?.code ?? null,",
		"\t\tmessage: String(error?.message ?? error),",
		`\t\t${errorFrames ? "at: String(error?.stack ?? '').split('\\n')[1] ?? null," : ""}`,
		"\t};",
		"}",
		"async function settle(run) {",
		"\ttry {",
		"\t\treturn { ok: true, value: describe(await run()) };",
		"\t} catch (error) {",
		"\t\treturn { ok: false, error: failure(error) };",
		"\t}",
		"}",
		"/** Each export of a file: a function's text and what calling it with `argument` gives, or the value's description. */",
		"async function exportsOf(namespace, argument) {",
		"\tconst out = {};",
		"\tfor (const key of Object.keys(namespace).sort()) {",
		"\t\tconst value = namespace[key];",
		"\t\tout[key] =",
		"\t\t\ttypeof value === 'function'",
		"\t\t\t\t? { text: Function.prototype.toString.call(value), call: await settle(() => value(argument)) }",
		"\t\t\t\t: describe(value);",
		"\t}",
		"\treturn out;",
		"}",
	].join("\n");
}

/**
 * An entry whose `observe()` imports each of `files` in turn with a literal `import()`, so that
 * each is a graph file of the load and a file that fails to load leaves the others, and reports
 * each file's exports, every logged record and the entry's own URL. Each exported function is
 * called with one argument, `(specifier) => ({ received: specifier })`, which a function that
 * takes a `require` parameter calls in place of `require`. A row whose errors come from module
 * resolution or loading, not from fixture code, passes `errorFrames: false`: the first frame of
 * such an error lies in the resolver, not in a file of the row.
 */
export function observingEntry(log: string, files: readonly string[], { errorFrames = true } = {}): string {
	return [
		observerSource(log, errorFrames),
		"const FILES = {",
		...files.map(file => `\t${JSON.stringify(file)}: () => import(${JSON.stringify(`./${file}`)}),`),
		"};",
		"export async function observe() {",
		"\tconst files = {};",
		"\tfor (const [name, load] of Object.entries(FILES)) {",
		"\t\tlet namespace;",
		"\t\ttry {",
		"\t\t\tnamespace = await load();",
		"\t\t} catch (error) {",
		"\t\t\tfiles[name] = { failed: failure(error) };",
		"\t\t\tcontinue;",
		"\t\t}",
		"\t\tfiles[name] = { exports: await exportsOf(namespace, specifier => ({ received: specifier })) };",
		"\t}",
		"\tconst logged = records().map(entry => ({ file: entry.file, frame: entry.frame }));",
		"\treturn { entry: import.meta.url, files, records: logged };",
		"}",
	].join("\n");
}

if (import.meta.main) {
	const [target, ...names] = process.argv.slice(2);
	const present = Object.keys(process.env).sort();
	const expected = names.toSorted();
	const setup: string[] = [];
	if (present.join("\0") !== expected.join("\0")) {
		setup.push(`environment names are ${present.join(", ")}, not ${expected.join(", ")}`);
	}
	if (target === undefined) setup.push("no fixture file to import");
	// The fixture file is chosen at run time: its unhooked native import is the observation.
	const outcome = setup.length === 0 && target !== undefined ? await observeEntry(() => import(target)) : null;
	const bun = { version: Bun.version, revision: Bun.revision, execPath: process.execPath };
	process.stdout.write(`${RECEIPT}${JSON.stringify({ setup, bun, outcome })}\n`);
}
