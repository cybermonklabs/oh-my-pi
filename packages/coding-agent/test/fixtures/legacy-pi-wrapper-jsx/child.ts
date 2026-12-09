/**
 * Child half of `test/extensibility/legacy-pi-wrapper-jsx.test.ts`.
 *
 * The test writes a runner that imports this module and nothing else. This module imports
 * Node builtins only, so the native child loads no production code. A child first records
 * its startup working directory and `process.execArgv` and compares the environment-name set
 * it was spawned with against {@link CHILD_ENV_NAMES}. Only then does the production-loader
 * child import `loadLegacyPiModule` from {@link ChildSpec.loaderPath}: a loader module may
 * write names into `process.env` at run time, and such a name is not part of the spawn
 * environment. The child then applies each case's steps (a configuration edit or a
 * `process.chdir` after startup), acquires each subject and prints one JSON record after
 * {@link RECORD_MARKER}. The child decides nothing: the test compares the native record
 * with the loader record.
 */
import { createRequire } from "node:module";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** The complete environment-name set of every child, and nothing else. */
export const CHILD_ENV_NAMES = [
	"HOME",
	"TMPDIR",
	"XDG_CACHE_HOME",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"NO_COLOR",
	"TZ",
	"LANG",
	"LC_ALL",
] as const;
export type ChildEnvName = (typeof CHILD_ENV_NAMES)[number];

export const RECORD_MARKER = "<<omp-wrapper-jsx-record>>";
/** The global list that subjects push their observations into, each tagged with its case id. */
export const SINK_KEY = "omp.test.wrapper-jsx.sink";
/** A function or class whose source text holds this word was declared by a subject. */
export const DECLARED_MARKER = "ompDeclared";

export type ChildSide = "native" | "loader";
/** A change after startup: a configuration file written, or the working directory changed. */
export type Step = { kind: "write"; path: string; content: string } | { kind: "chdir"; path: string };
/**
 * How a subject is reached: the native child's `require` of the CommonJS file, or an
 * extension entry (native `import()`, or the loader) whose `subject` export holds the
 * eager reach and whose `lazy` export makes the reach after the load.
 */
export type Acquisition =
	| { label: string; kind: "require"; path: string }
	| { label: string; kind: "entry"; path: string; reach: "subject" | "lazy" };
/** `tokens`: words whose presence in an error message is recorded, never the message itself. */
export type CaseSpec = { id: string; tokens: string[]; steps: Step[]; acquisitions: Acquisition[] };
/** `loaderPath` is the loader module the loader child imports after its environment check; null for the native child. */
export type ChildSpec = {
	side: ChildSide;
	cell: string;
	executable: string;
	loaderPath: string | null;
	cases: CaseSpec[];
};
export type LoadLegacyPiModule = (entry: string, options?: { reload?: boolean }) => Promise<unknown>;
type LoaderHooks = { load: LoadLegacyPiModule; cacheAvailable: () => boolean };

export type ErrorFacts = {
	/** A parse rejection: Bun's parser or the engine refused the source, directly or as the cause. */
	syntax: boolean;
	thrownType: string;
	name: string;
	constructorName: string;
	code: Json;
	mentions: string[];
	/** For failure text only; no comparison reads it. */
	message: string;
};
export type Outcome = { ok: true; value: Json } | { ok: false; error: ErrorFacts };
export type AcquisitionRecord = { label: string; outcome: Outcome };
export type CaseRecord = { id: string; steps: Outcome[]; acquisitions: AcquisitionRecord[]; sink: Json[] };

type ChildSetup = { ok: true } | { ok: false; reason: string; unexpected: string[]; missing: string[] };
type DescribeContext = { returned: unknown; seen: Set<object> };

const MAX_DEPTH = 8;
const MAX_CAUSES = 4;
const hostRequire = createRequire(import.meta.url);
// A native runtime boundary: the entry, and the loader child's loader module, are chosen at run time.
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** A property read that never throws: a throwing getter reads as `undefined`. */
function field(target: unknown, key: PropertyKey): unknown {
	if (!isObjectLike(target)) return undefined;
	try {
		return Reflect.get(target, key);
	} catch {
		return undefined;
	}
}

function safeString(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "<unprintable>";
	}
}

function sourceText(fn: object): string {
	try {
		return Function.prototype.toString.call(fn);
	} catch {
		return "";
	}
}

function tagOf(value: object): string {
	try {
		return Object.prototype.toString.call(value);
	} catch {
		return "<untagged>";
	}
}

function errorName(error: unknown): string {
	return isObjectLike(error) ? safeString(field(error, "name")) : "";
}

function isSyntaxRejection(error: unknown, depth: number): boolean {
	if (depth > MAX_CAUSES) return false;
	const name = errorName(error);
	if (name === "SyntaxError" || name === "BuildMessage") return true;
	if (name === "AggregateError") {
		const errors = field(error, "errors");
		return Array.isArray(errors) && errors.length > 0 && errors.every(item => isSyntaxRejection(item, depth + 1));
	}
	const cause = field(error, "cause");
	return isObjectLike(cause) && cause !== error && isSyntaxRejection(cause, depth + 1);
}

function describeError(error: unknown, tokens: readonly string[]): ErrorFacts {
	const message = isObjectLike(error) ? safeString(field(error, "message")) : safeString(error);
	const ctor = field(error, "constructor");
	let hasCode = false;
	try {
		hasCode = isObjectLike(error) && Reflect.has(error, "code");
	} catch {
		hasCode = false;
	}
	const code = hasCode ? field(error, "code") : null;
	return {
		syntax: isSyntaxRejection(error, 0),
		thrownType: typeof error,
		name: errorName(error),
		constructorName: typeof ctor === "function" ? ctor.name : "",
		code: code === null || typeof code === "string" || typeof code === "number" ? code : safeString(code),
		mentions: tokens.filter(token => message.includes(token)),
		message: message.slice(0, 500),
	};
}

function entriesOf(object: object, context: DescribeContext, depth: number): JsonObject {
	const entries: JsonObject = {};
	let keys: string[];
	try {
		keys = Object.keys(object).sort();
	} catch (error) {
		return { "<keys>": { type: "thrown", name: errorName(error) } };
	}
	for (const key of keys) {
		let value: unknown;
		try {
			value = Reflect.get(object, key);
		} catch (error) {
			entries[key] = { type: "thrown", name: errorName(error) };
			continue;
		}
		entries[key] = describeValue(value, context, depth + 1);
	}
	return entries;
}

/**
 * A value's category and content. A nested occurrence of the acquired value reads as
 * `returned`, and an object whose `exports` is the acquired value as `module`, so a binding
 * that holds a wrapper argument is recognisable on both sides. A function shows only
 * whether a subject declared it (its source text holds {@link DECLARED_MARKER}) and
 * whether it is a class: a native function and the loader's function differ in their text.
 */
function describeValue(value: unknown, context: DescribeContext, depth: number): Json {
	if (value === null) return { type: "null" };
	switch (typeof value) {
		case "undefined":
			return { type: "undefined" };
		case "boolean":
		case "string":
			return { type: typeof value, value };
		case "number":
			return { type: "number", value: Number.isFinite(value) ? value : String(value) };
		case "bigint":
			return { type: "bigint", value: value.toString() };
		case "symbol":
			return { type: "symbol", description: value.description ?? null };
	}
	const object = value as object;
	if (depth > 0 && object === context.returned) return { type: typeof object, role: "returned" };
	if (typeof object === "function") {
		const text = sourceText(object);
		return { type: "function", declared: text.includes(DECLARED_MARKER), isClass: text.startsWith("class") };
	}
	if (depth >= MAX_DEPTH || context.seen.has(object)) return { type: "object", role: "elided" };
	context.seen.add(object);
	try {
		if (Array.isArray(object)) {
			return { type: "array", items: object.map(item => describeValue(item, context, depth + 1)) };
		}
		const tag = tagOf(object);
		if (tag === "[object Module]")
			return { type: "object", role: "namespace", entries: entriesOf(object, context, depth) };
		if (depth > 0 && context.returned !== undefined && field(object, "exports") === context.returned) {
			return { type: "object", role: "module" };
		}
		return { type: "object", role: "plain", tag, entries: entriesOf(object, context, depth) };
	} finally {
		context.seen.delete(object);
	}
}

function sink(): unknown[] {
	const key = Symbol.for(SINK_KEY);
	const existing: unknown = Reflect.get(globalThis, key);
	if (Array.isArray(existing)) return existing;
	const created: unknown[] = [];
	Reflect.set(globalThis, key, created);
	return created;
}

async function applyStep(step: Step): Promise<void> {
	if (step.kind === "chdir") {
		process.chdir(step.path);
		return;
	}
	await Bun.write(step.path, step.content);
}

async function acquire(acquisition: Acquisition, hooks: LoaderHooks | null): Promise<unknown> {
	if (acquisition.kind === "require") return hostRequire(acquisition.path);
	const entry = hooks ? await hooks.load(acquisition.path) : await nativeImport(acquisition.path);
	if (acquisition.reach === "subject") return field(entry, "subject");
	const lazy = field(entry, "lazy");
	if (typeof lazy !== "function") throw new TypeError("the entry exports no lazy reach");
	return await Reflect.apply(lazy, undefined, []);
}

async function runCase(spec: CaseSpec, hooks: LoaderHooks | null): Promise<CaseRecord> {
	const steps: Outcome[] = [];
	for (const step of spec.steps) {
		try {
			await applyStep(step);
			steps.push({ ok: true, value: null });
		} catch (error) {
			steps.push({ ok: false, error: describeError(error, spec.tokens) });
		}
	}
	const acquisitions: AcquisitionRecord[] = [];
	let firstReturned: unknown;
	for (const acquisition of spec.acquisitions) {
		try {
			const returned = await acquire(acquisition, hooks);
			if (acquisitions.length === 0) firstReturned = returned;
			acquisitions.push({
				label: acquisition.label,
				outcome: { ok: true, value: describeValue(returned, { returned, seen: new Set() }, 0) },
			});
		} catch (error) {
			acquisitions.push({
				label: acquisition.label,
				outcome: { ok: false, error: describeError(error, spec.tokens) },
			});
		}
	}
	// What the subject itself recorded, read beside the value its first acquisition returned.
	const context: DescribeContext = { returned: firstReturned, seen: new Set() };
	const entries: Json[] = [];
	for (const entry of sink()) {
		if (field(entry, "cell") !== spec.id || !isObjectLike(entry)) continue;
		const described: JsonObject = {};
		for (const key of Object.keys(entry).sort()) {
			if (key !== "cell") described[key] = describeValue(field(entry, key), context, 1);
		}
		entries.push(described);
	}
	return { id: spec.id, steps, acquisitions, sink: entries };
}

/** Names only: an unexpected or missing name is failed setup, and no value is read or printed. */
function checkEnvironmentNames(): ChildSetup {
	const allowed: readonly string[] = CHILD_ENV_NAMES;
	const present = Object.keys(process.env);
	const unexpected = present.filter(name => !allowed.includes(name)).sort();
	const missing = CHILD_ENV_NAMES.filter(name => !present.includes(name)).sort();
	return unexpected.length > 0 || missing.length > 0
		? { ok: false, reason: "environment-names", unexpected, missing }
		: { ok: true };
}

function cacheAvailability(hooks: LoaderHooks | null): boolean | null {
	if (!hooks) return null;
	try {
		return hooks.cacheAvailable();
	} catch {
		return false;
	}
}

/** The loader module's entry and parse-cache seam, or why they could not be read. */
async function importLoader(loaderPath: string): Promise<LoaderHooks | string> {
	let loaded: unknown;
	try {
		loaded = await nativeImport(loaderPath);
	} catch (error) {
		const facts = describeError(error, []);
		return `${facts.name}: ${facts.message}`;
	}
	const load = field(loaded, "loadLegacyPiModule");
	const cacheAvailable = field(loaded, "__isExtensionParseCacheAvailableForTests");
	if (typeof load !== "function" || typeof cacheAvailable !== "function") {
		return "the module exports no loadLegacyPiModule or parse-cache seam";
	}
	return { load: load as LoadLegacyPiModule, cacheAvailable: cacheAvailable as () => boolean };
}

/**
 * The environment check runs before any loader module is imported, so it reads the names
 * the child was spawned with, not names a loader module writes into `process.env` later.
 */
export async function runWrapperJsxChild(spec: ChildSpec): Promise<void> {
	const startup = { cwd: process.cwd(), execArgv: [...process.execArgv] };
	let setup = checkEnvironmentNames();
	let hooks: LoaderHooks | null = null;
	const requiresDirectly = spec.cases.some(item =>
		item.acquisitions.some(acquisition => acquisition.kind === "require"),
	);
	const entryApiMismatch =
		spec.side === "native" ? spec.loaderPath !== null : spec.loaderPath === null || requiresDirectly;
	if (setup.ok && entryApiMismatch) {
		setup = { ok: false, reason: "entry-api", unexpected: [], missing: [] };
	}
	if (setup.ok && spec.side === "loader" && spec.loaderPath !== null) {
		const imported = await importLoader(spec.loaderPath);
		if (typeof imported === "string") {
			setup = { ok: false, reason: `loader-import (${imported})`, unexpected: [], missing: [] };
		} else {
			hooks = imported;
		}
	}
	sink();
	const cases: CaseRecord[] = [];
	if (setup.ok) {
		for (const item of spec.cases) cases.push(await runCase(item, hooks));
	}
	const record = {
		side: spec.side,
		cell: spec.cell,
		setup,
		bun: { version: Bun.version, revision: Bun.revision, sameExecutable: process.execPath === spec.executable },
		startup,
		finalCwd: process.cwd(),
		cacheAvailable: cacheAvailability(hooks),
		cases,
	};
	console.log(`${RECORD_MARKER}${JSON.stringify(record)}`);
}
