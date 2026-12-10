/**
 * Child half of `test/extensibility/legacy-pi-require-shape.test.ts`.
 *
 * The test writes a runner that imports this module and nothing else. This module imports
 * Node builtins and the value helpers of `legacy-pi-metadata-child.ts`, which imports Node
 * builtins only, so the native child loads no production code and registers no Bun plugin.
 * A child first compares the environment-name set it was spawned with against
 * {@link CHILD_ENV_NAMES}. Only then does the production-loader child import
 * `loadLegacyPiModule` from {@link ChildSpec.loaderPath}. Each child acquires the same
 * extension entry file, by native `import()` or by the loader, takes the `require` that the
 * CommonJS subject received as its wrapper argument, runs the same operations on it, with the
 * same callee names, and prints one JSON receipt after {@link RECORD_MARKER}. The child
 * decides nothing: the test compares the native receipt with the loader receipt.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as util from "node:util";
import {
	describeError,
	describeValue,
	type ErrorFacts,
	type Json,
	type JsonObject,
	type Outcome,
	outcome,
} from "../../extensibility/legacy-pi-metadata-child";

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

export const RECORD_MARKER = "<<omp-require-shape-record>>";
/** The global list that each fixture file appends its own name to when it evaluates, outside every module's state. */
export const LOG_KEY = "omp.test.require-shape.log";
/** The global count of evaluations of the native-fallback dependency, outside its module state. */
export const COUNTER_KEY = "omp.test.require-shape.outside-evaluations";
/** The fixture-owned evidence output: a directory that receives every receipt, compared value and control. */
export const EVIDENCE_ENV = "OMP_TEST_REQUIRE_SHAPE_EVIDENCE_OUT";
export const EVIDENCE_FILE = "require-shape.jsonl";

/** The fixture files of a cell, relative to its root. Only {@link FILES.written} never exists on disk. */
export const FILES = {
	packageJson: "package.json",
	subject: "subject.cjs",
	known: "known.cjs",
	outside: "outside.cjs",
	hostEs: "host-es.mjs",
	importEntry: "entry.mjs",
	requireEntry: "entry.cjs",
	written: "written.cjs",
} as const;
/** The subject requires the known target with this literal, so every load discovers it. */
export const KNOWN_SPECIFIER = "./known.cjs";
const MISSING_SPECIFIER = "./missing.cjs";
/** A package name that no fixture holds, for `require.resolve.paths`. */
const PATHS_PROBE = "omp-require-shape-package";
/**
 * The native-fallback dependency's specifier, computed when this module runs. No graph file
 * holds a literal reach of it, so no load discovers it and every reach of it stays native.
 */
const OUTSIDE_SPECIFIER = `./${FILES.outside}`;

/**
 * `none` observes the actual `require`. The other plants are negative controls applied to
 * the actual `require` of either side: a Proxy over it, an own `cache` property defined on it
 * before any observation, or a snapshot copy of its `cache` used in place of the live view.
 */
export const PLANTS = ["none", "proxy", "own-cache", "copied-cache"] as const;
export type Plant = (typeof PLANTS)[number];
export type ChildSide = "native" | "loader";
export type LoadMode = "default" | "reload-false";
export type EntryMode = "import" | "require";

/** The label of each observation in a receipt. The child names what it ran with these. */
export const ITEM = {
	ownKeys: "Reflect.ownKeys(require)",
	descriptors: "the own property descriptors of require",
	name: "require.name",
	length: "require.length",
	toString: "Function.prototype.toString.call(require)",
	isProxy: "node:util.types.isProxy(require)",
	ownCache: 'Object.hasOwn(require, "cache") before any assignment',
	wrapper: "require === arguments[1] and module.require === arguments[1] in the subject",
	kind: "the subject's module kind evidence",
	callBare: "require(known)",
	callMethod: "holder.ompRequire(known)",
	callCall: "require.call(receiver, known)",
	callApply: "Reflect.apply(require, receiver, [known])",
	construct: "new require()",
	knownEvaluations: "evaluations of the known graph target",
	knownKeys: "require.cache keys of the known graph target",
	extensions: "require.extensions",
	main: "require.main",
	resolveFunction: "require.resolve as a function",
	resolveKnown: "require.resolve(known)",
	resolveOutside: "require.resolve(outside)",
	resolveMissing: "require.resolve(missing)",
	resolvePaths: "require.resolve.paths(package)",
	firstOutside: "require(outside), its first reach",
	outsideKeys: "require.cache keys of the native-fallback dependency",
	listing: "the fixture keys of Object.keys(require.cache)",
	esHidden: "the host ES module's key through require.cache",
	cjsRead: "CommonJS records read through require.cache",
	write: "a key written through require.cache",
	deleteRecord: "delete require.cache[require.resolve(outside)]",
	reevaluate: "require(outside) after the delete",
	assignCache: "require.cache = override",
	afterAssign: "require after the assignment",
	deleteCache: "delete require.cache",
	afterDelete: "require after deleting the assigned cache",
	prototype: "Object.getPrototypeOf(require)",
	cacheAccessor: "the cache accessor that the prototype chain of require holds",
	cacheIdentity: "the identity of require.cache after the assigned cache is deleted",
} as const;
type ItemName = (typeof ITEM)[keyof typeof ITEM];
/** The observations of the prototype and its `cache` getter: recorded on both sides, never required to match. */
export const PERMITTED_ITEMS: readonly ItemName[] = [ITEM.prototype, ITEM.cacheAccessor, ITEM.cacheIdentity];

/** `loaderPath` is the loader module the loader child imports after its environment check; null for the native child. */
export type ChildSpec = {
	side: ChildSide;
	cell: string;
	plant: Plant;
	mode: LoadMode;
	entryMode: EntryMode;
	executable: string;
	loaderPath: string | null;
	root: string;
	entryPath: string;
	files: string[];
};
type LoadLegacyPiModule = (entry: string, options?: { reload?: boolean }) => Promise<unknown>;
/** Each key of a fixture file in the host's `require.cache`, relative to the fixture root. */
type KeyGroups = { entry: string[]; subject: string[]; known: string[]; outside: string[]; hostEs: string[] };

type ChildSetup = { ok: true } | { ok: false; reason: string; unexpected: string[]; missing: string[] };

type ChildRecord = {
	side: ChildSide;
	cell: string;
	plant: Plant;
	mode: LoadMode;
	entryMode: EntryMode;
	setup: ChildSetup;
	bun: { version: string; revision: string; sameExecutable: boolean };
	acquisition: string;
	fixtureHashes: Record<string, string>;
	load: Outcome | null;
	reached: boolean;
	observationError: ErrorFacts | null;
	hostEsLoad: Outcome | null;
	keys: KeyGroups | null;
	hostKeys: string[] | null;
	fixtureLog: Json;
	observations: JsonObject;
	permitted: JsonObject;
};

/** The host side of a child: native `require`, cache and prototype, from this module, which no load owns. */
type Host = {
	require: NodeJS.Require;
	cache: NodeJS.Dict<NodeJS.Module>;
	prototype: unknown;
	cacheDescriptor: PropertyDescriptor | undefined;
};
type Context = {
	spec: ChildSpec;
	subject: object;
	ompRequire: NodeJS.Require;
	host: Host;
	observations: JsonObject;
	permitted: JsonObject;
};

const MAX_CHAIN = 16;
const FOREIGN_RECEIVER: object = Object.freeze({ ompForeignReceiver: true });
// A native runtime boundary: the fixture entry, and the loader child's loader module, are chosen at run time.
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;

/** The entry API a side uses: native `import()`, or the loader's public entry in either load mode. */
export function acquisitionApi(side: ChildSide, mode: LoadMode): string {
	if (side === "native") return "import(entry)";
	return mode === "reload-false" ? "loadLegacyPiModule(entry, { reload: false })" : "loadLegacyPiModule(entry)";
}

/** The keys among `keys` that name `file`: its plain path, or the path with a query. */
function fileKeys(keys: readonly string[], file: string): string[] {
	return keys.filter(key => key === file || key.startsWith(`${file}?`));
}

/** Whether a fixture key names one of the fixture's ES modules, by the file's own `.mjs` marker. */
export function isEsFixtureKey(key: string): boolean {
	return (key.split("?", 1)[0] ?? key).endsWith(".mjs");
}

/**
 * Appends one evidence entry as a JSON line when {@link EVIDENCE_ENV} names a directory. It
 * only writes a file; it decides nothing and disables no assertion.
 */
export async function appendEvidence(entry: JsonObject): Promise<void> {
	const dir = process.env[EVIDENCE_ENV];
	if (!dir) return;
	await fs.promises.mkdir(dir, { recursive: true });
	await fs.promises.appendFile(path.join(dir, EVIDENCE_FILE), `${JSON.stringify(entry)}\n`);
}

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function read(target: unknown, key: PropertyKey): unknown {
	return isObjectLike(target) ? Reflect.get(target, key) : undefined;
}

function keyLabel(key: string | symbol): Json {
	return typeof key === "string" ? key : { symbol: key.description ?? null };
}

/** Descriptor flags and the value's category; an accessor's functions are never called here. */
function describeOwnDescriptor(descriptor: PropertyDescriptor | undefined): Json {
	if (!descriptor) return null;
	if ("value" in descriptor) {
		return {
			kind: "data",
			configurable: descriptor.configurable ?? null,
			enumerable: descriptor.enumerable ?? null,
			writable: descriptor.writable ?? null,
			value: describeValue(descriptor.value, 0),
		};
	}
	return {
		kind: "accessor",
		configurable: descriptor.configurable ?? null,
		enumerable: descriptor.enumerable ?? null,
		get: typeof descriptor.get,
		set: typeof descriptor.set,
	};
}

function describeFunction(fn: unknown): Json {
	if (typeof fn !== "function") return describeValue(fn, 0);
	return {
		type: "function",
		name: outcome(() => describeValue(fn.name, 0)),
		length: outcome(() => describeValue(fn.length, 0)),
		toString: outcome(() => Function.prototype.toString.call(fn)),
		isProxy: util.types.isProxy(fn),
		ownKeys: outcome(() => Reflect.ownKeys(fn).map(keyLabel)),
	};
}

function describeKind(value: unknown): Json {
	const evidence: JsonObject = {};
	for (const field of ["thisIsExports", "argumentsType", "moduleType", "exportsType"]) {
		evidence[field] = describeValue(read(value, field), 0);
	}
	return evidence;
}

function fixtureLog(): Json {
	const log: unknown = Reflect.get(globalThis, Symbol.for(LOG_KEY));
	if (!Array.isArray(log)) return describeValue(log, 0);
	return log.map(entry => (typeof entry === "string" ? entry : describeValue(entry, 0)));
}

function evaluationsOf(file: string): number {
	const log: unknown = Reflect.get(globalThis, Symbol.for(LOG_KEY));
	return Array.isArray(log) ? log.filter(entry => entry === file).length : 0;
}

function outsideEvaluations(): Json {
	return describeValue(Reflect.get(globalThis, Symbol.for(COUNTER_KEY)), 0);
}

/** The keys of `cache` under the fixture root, relative to it, in the cache's own order. */
function fixtureKeys(cache: object, root: string): string[] {
	const prefix = `${root}${path.sep}`;
	return Object.keys(cache).flatMap(key => (key.startsWith(prefix) ? [key.slice(prefix.length)] : []));
}

/** The level of the prototype chain of `target` that holds `cache`, 0 for an own property. */
function findCacheAccessor(target: object): { depth: number; descriptor: PropertyDescriptor } | null {
	let level: unknown = target;
	for (let depth = 0; depth <= MAX_CHAIN && isObjectLike(level); depth++) {
		const descriptor = Reflect.getOwnPropertyDescriptor(level, "cache");
		if (descriptor) return { depth, descriptor };
		level = Object.getPrototypeOf(level);
	}
	return null;
}

/** The outcome of `run`, and the value it settled with. */
async function settle(run: () => Promise<unknown>): Promise<{ outcome: Outcome; value: unknown }> {
	try {
		return { outcome: { ok: true, value: null }, value: await run() };
	} catch (error) {
		return { outcome: { ok: false, error: describeError(error) }, value: undefined };
	}
}

async function hashFiles(spec: ChildSpec): Promise<Record<string, string>> {
	const hashes: Record<string, string> = {};
	for (const name of spec.files) {
		try {
			const bytes = await Bun.file(path.join(spec.root, name)).bytes();
			hashes[name] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		} catch (error) {
			hashes[name] = `unreadable: ${describeError(error).name}`;
		}
	}
	return hashes;
}

/** The planted `require` that every observation of this child reads; the actual one for `none`. */
function plantRequire(actual: NodeJS.Require, plant: Plant): NodeJS.Require {
	if (plant === "proxy") return new Proxy(actual, {});
	if (plant === "own-cache") {
		Object.defineProperty(actual, "cache", {
			value: actual.cache,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return actual;
}

/** The cache that the cache rows use: the live `require.cache`, or a snapshot copy of it for `copied-cache`. */
function cacheOf(ompRequire: NodeJS.Require, plant: Plant): NodeJS.Dict<NodeJS.Module> {
	const live = ompRequire.cache;
	return plant === "copied-cache" ? Object.assign(Object.create(null) as NodeJS.Dict<NodeJS.Module>, live) : live;
}

/** `new require()`, written with the same callee name on both sides, so a native error message compares. */
function construct(target: unknown): Outcome {
	const ompRequire = target as new () => unknown;
	return outcome(() => describeValue(new ompRequire(), 0));
}

function observeShape(context: Context): void {
	const { ompRequire, subject, observations } = context;
	observations[ITEM.ownKeys] = outcome(() => Reflect.ownKeys(ompRequire).map(keyLabel));
	observations[ITEM.descriptors] = outcome(() =>
		Reflect.ownKeys(ompRequire).map(key => ({
			key: keyLabel(key),
			descriptor: describeOwnDescriptor(Reflect.getOwnPropertyDescriptor(ompRequire, key)),
		})),
	);
	observations[ITEM.name] = outcome(() => describeValue(ompRequire.name, 0));
	observations[ITEM.length] = outcome(() => describeValue(ompRequire.length, 0));
	observations[ITEM.toString] = outcome(() => Function.prototype.toString.call(ompRequire));
	observations[ITEM.isProxy] = outcome(() => util.types.isProxy(ompRequire));
	observations[ITEM.ownCache] = outcome(() => Object.hasOwn(ompRequire, "cache"));
	observations[ITEM.wrapper] = outcome(() => ({
		requireIsArgument: describeValue(read(subject, "ompRequireIsArgument"), 0),
		moduleRequireIsArgument: describeValue(read(subject, "ompModuleRequireIsArgument"), 0),
	}));
	observations[ITEM.kind] = outcome(() => describeKind(read(subject, "ompKind")));
}

/** The prototype and its `cache` getter: the only observations that may differ from native. */
function observePrototype(context: Context): void {
	const { ompRequire, host, permitted } = context;
	permitted[ITEM.prototype] = outcome(() => {
		const prototype: unknown = Object.getPrototypeOf(ompRequire);
		const parent: unknown = isObjectLike(prototype) ? Object.getPrototypeOf(prototype) : null;
		return {
			isNativeRequirePrototype: prototype === host.prototype,
			isFunctionPrototype: prototype === Function.prototype,
			ownKeys: isObjectLike(prototype) ? Reflect.ownKeys(prototype).map(keyLabel) : null,
			parentIsNativeRequirePrototype: parent === host.prototype,
		};
	});
	permitted[ITEM.cacheAccessor] = outcome(() => {
		const found = findCacheAccessor(ompRequire);
		const value: unknown = ompRequire.cache;
		const nativeAccessor = host.cacheDescriptor;
		return {
			depth: found?.depth ?? null,
			descriptor: describeOwnDescriptor(found?.descriptor),
			getterIsNative: found?.descriptor.get !== undefined && found.descriptor.get === nativeAccessor?.get,
			setterIsNative: found?.descriptor.set !== undefined && found.descriptor.set === nativeAccessor?.set,
			readIsHostCache: value === host.cache,
			readIsProxy: util.types.isProxy(value),
			readIsStable: value === ompRequire.cache,
		};
	});
}

function observeCalls(context: Context): void {
	const { ompRequire, subject, host, observations } = context;
	const known = read(subject, "known");
	const holder = { ompRequire };
	const returned = (value: unknown): Json => ({ isStaticKnown: value === known, value: describeValue(value, 1) });
	observations[ITEM.callBare] = outcome(() => returned(ompRequire(KNOWN_SPECIFIER)));
	observations[ITEM.callMethod] = outcome(() => returned(holder.ompRequire(KNOWN_SPECIFIER)));
	observations[ITEM.callCall] = outcome(() => returned(ompRequire.call(FOREIGN_RECEIVER, KNOWN_SPECIFIER)));
	observations[ITEM.callApply] = outcome(() =>
		returned(Reflect.apply(ompRequire, FOREIGN_RECEIVER, [KNOWN_SPECIFIER])),
	);
	observations[ITEM.construct] = construct(ompRequire);
	observations[ITEM.knownEvaluations] = outcome(() => evaluationsOf(FILES.known));
	observations[ITEM.extensions] = outcome(() => {
		const value: unknown = ompRequire.extensions;
		return { isHostValue: value === host.require.extensions, value: describeValue(value, 1) };
	});
	observations[ITEM.main] = outcome(() => {
		const value: unknown = ompRequire.main;
		return { isHostValue: value === host.require.main, value: describeValue(value, 0) };
	});
	observations[ITEM.resolveFunction] = outcome(() => describeFunction(ompRequire.resolve));
	observations[ITEM.resolveKnown] = outcome(() => ompRequire.resolve(KNOWN_SPECIFIER));
	observations[ITEM.resolveOutside] = outcome(() => ompRequire.resolve(OUTSIDE_SPECIFIER));
	observations[ITEM.resolveMissing] = outcome(() => ompRequire.resolve(MISSING_SPECIFIER));
	observations[ITEM.resolvePaths] = outcome(() => {
		const paths: unknown = ompRequire.resolve.paths(PATHS_PROBE);
		return Array.isArray(paths) ? paths.map(entry => describeValue(entry, 0)) : describeValue(paths, 0);
	});
}

/**
 * The cache rows, after the host has loaded an ES module and the subject's `require` has
 * reached the native-fallback dependency: listing, reads, a write and the delete idiom.
 */
async function observeCache(context: Context, record: ChildRecord): Promise<void> {
	const { spec, ompRequire, host, observations } = context;
	const outsidePath = path.join(spec.root, FILES.outside);
	const hostEsPath = path.join(spec.root, FILES.hostEs);
	const writtenPath = path.join(spec.root, FILES.written);
	const prefix = `${spec.root}${path.sep}`;
	let first: unknown;
	observations[ITEM.firstOutside] = outcome(() => {
		first = ompRequire(OUTSIDE_SPECIFIER);
		return { value: describeValue(first, 1), evaluations: outsideEvaluations() };
	});
	record.hostEsLoad = (await settle(() => nativeImport(hostEsPath))).outcome;
	const hostKeys = fixtureKeys(host.cache, spec.root);
	const keys: KeyGroups = {
		entry: fileKeys(hostKeys, path.basename(spec.entryPath)),
		subject: fileKeys(hostKeys, FILES.subject),
		known: fileKeys(hostKeys, FILES.known),
		outside: fileKeys(hostKeys, FILES.outside),
		hostEs: fileKeys(hostKeys, FILES.hostEs),
	};
	record.hostKeys = hostKeys;
	record.keys = keys;
	observations[ITEM.knownKeys] = outcome(() => keys.known);
	observations[ITEM.outsideKeys] = outcome(() => keys.outside);
	const view = cacheOf(ompRequire, spec.plant);
	observations[ITEM.listing] = outcome(() => fixtureKeys(view, spec.root));
	observations[ITEM.esHidden] = outcome(() => ({
		listed: Object.keys(view).includes(hostEsPath),
		has: hostEsPath in view,
		read: describeValue(view[hostEsPath], 0),
	}));
	observations[ITEM.cjsRead] = outcome(() => {
		const listed = Object.keys(view).filter(key => key.startsWith(prefix) && !isEsFixtureKey(key));
		return {
			outsideIsHostRecord: view[outsidePath] !== undefined && view[outsidePath] === host.cache[outsidePath],
			outsideExportsAreFirstReach: view[outsidePath]?.exports === first,
			everyListedCommonJsKeyIsHostRecord: listed.every(key => view[key] === host.cache[key]),
		};
	});
	observations[ITEM.write] = outcome(() => {
		const written = host.cache[outsidePath];
		const assigned = outcome(() => {
			view[writtenPath] = written;
			return true;
		});
		const reached = {
			hostHasKey: writtenPath in host.cache,
			hostRecordIsWritten: written !== undefined && host.cache[writtenPath] === written,
			viewListsKey: Object.keys(view).includes(writtenPath),
		};
		const deleted = outcome(() => delete view[writtenPath]);
		return { assigned, ...reached, deleted, hostHasKeyAfterDelete: writtenPath in host.cache };
	});
	observations[ITEM.deleteRecord] = outcome(() => {
		const resolved = ompRequire.resolve(OUTSIDE_SPECIFIER);
		const deleted = outcome(() => delete view[resolved]);
		return {
			resolvedIsDependencyKey: resolved === outsidePath,
			deleted,
			hostHasAfter: resolved in host.cache,
			viewHasAfter: resolved in view,
		};
	});
	observations[ITEM.reevaluate] = outcome(() => {
		const before = outsideEvaluations();
		const again: unknown = ompRequire(OUTSIDE_SPECIFIER);
		return {
			value: describeValue(again, 1),
			freshExports: again !== first,
			evaluationsBefore: before,
			evaluationsAfter: outsideEvaluations(),
			hostRecordIsFresh: host.cache[outsidePath]?.exports === again,
			logged: evaluationsOf(FILES.outside),
		};
	});
}

/**
 * Bun's own `cache` setter, last because it mutates `require`: an assignment and then the
 * deletion of what it made, each followed by the own property, the read and the own keys.
 */
function observeOverride(context: Context, initial: unknown): void {
	const { spec, ompRequire, host, observations, permitted } = context;
	const outsidePath = path.join(spec.root, FILES.outside);
	const target = ompRequire as { cache?: unknown };
	const override = { ompOverride: true };
	const snapshot = (): Json => {
		const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(ompRequire, "cache");
		const value: unknown = ompRequire.cache;
		const hostRecord = host.cache[outsidePath];
		return {
			own: describeOwnDescriptor(descriptor),
			ownValueIsOverride: descriptor !== undefined && "value" in descriptor && descriptor.value === override,
			readIsOverride: value === override,
			readReachesHostRecord: hostRecord !== undefined && read(value, outsidePath) === hostRecord,
			ownKeys: Reflect.ownKeys(ompRequire).map(keyLabel),
		};
	};
	observations[ITEM.assignCache] = outcome(() => {
		target.cache = override;
		return true;
	});
	observations[ITEM.afterAssign] = outcome(snapshot);
	observations[ITEM.deleteCache] = outcome(() => delete target.cache);
	observations[ITEM.afterDelete] = outcome(snapshot);
	permitted[ITEM.cacheIdentity] = outcome(() => ({ restoredIsInitialRead: ompRequire.cache === initial }));
}

async function observe(spec: ChildSpec, loader: LoadLegacyPiModule | null, record: ChildRecord): Promise<void> {
	record.fixtureHashes = await hashFiles(spec);
	const loaded = await settle(() => {
		if (!loader) return nativeImport(spec.entryPath);
		return spec.mode === "reload-false" ? loader(spec.entryPath, { reload: false }) : loader(spec.entryPath);
	});
	record.load = loaded.outcome;
	if (!loaded.outcome.ok) return;
	// A CommonJS entry's namespace holds `module.exports` as its default.
	const entryExports = spec.entryMode === "require" ? read(loaded.value, "default") : loaded.value;
	const subject = read(entryExports, "subject");
	const actual = read(subject, "ompRequire");
	if (!isObjectLike(subject) || typeof actual !== "function") return;
	record.reached = true;
	const hostRequire = createRequire(path.join(spec.root, FILES.subject));
	const hostPrototype: unknown = Object.getPrototypeOf(hostRequire);
	const host: Host = {
		require: hostRequire,
		cache: hostRequire.cache,
		prototype: hostPrototype,
		cacheDescriptor: isObjectLike(hostPrototype)
			? Reflect.getOwnPropertyDescriptor(hostPrototype, "cache")
			: undefined,
	};
	const ompRequire = plantRequire(actual as NodeJS.Require, spec.plant);
	const context: Context = {
		spec,
		subject,
		ompRequire,
		host,
		observations: record.observations,
		permitted: record.permitted,
	};
	observeShape(context);
	observePrototype(context);
	const initial: unknown = ompRequire.cache;
	observeCalls(context);
	await observeCache(context, record);
	observeOverride(context, initial);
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

/** The loader module's public entry, or why it could not be read. */
async function importLoader(loaderPath: string): Promise<LoadLegacyPiModule | string> {
	const imported = await settle(() => nativeImport(loaderPath));
	const load = read(imported.value, "loadLegacyPiModule");
	if (typeof load === "function") return load as LoadLegacyPiModule;
	return imported.outcome.ok
		? "the module exports no loadLegacyPiModule"
		: `${imported.outcome.error.name}: ${imported.outcome.error.message}`;
}

/**
 * The environment check runs before any loader module is imported, so it reads the names
 * the child was spawned with, not names a loader module writes into `process.env` later.
 * Every path prints exactly one receipt.
 */
export async function runRequireShapeChild(spec: ChildSpec): Promise<void> {
	const record: ChildRecord = {
		side: spec.side,
		cell: spec.cell,
		plant: spec.plant,
		mode: spec.mode,
		entryMode: spec.entryMode,
		setup: checkEnvironmentNames(),
		bun: { version: Bun.version, revision: Bun.revision, sameExecutable: process.execPath === spec.executable },
		acquisition: acquisitionApi(spec.side, spec.mode),
		fixtureHashes: {},
		load: null,
		reached: false,
		observationError: null,
		hostEsLoad: null,
		keys: null,
		hostKeys: null,
		fixtureLog: null,
		observations: {},
		permitted: {},
	};
	const loaderPath = spec.loaderPath;
	const entryApiMismatch = spec.side === "native" ? loaderPath !== null : loaderPath === null;
	if (record.setup.ok && entryApiMismatch) {
		record.setup = { ok: false, reason: "entry-api", unexpected: [], missing: [] };
	}
	let loader: LoadLegacyPiModule | null = null;
	if (record.setup.ok && loaderPath !== null) {
		const imported = await importLoader(loaderPath);
		if (typeof imported === "string") {
			record.setup = { ok: false, reason: `loader-import (${imported})`, unexpected: [], missing: [] };
		} else {
			loader = imported;
		}
	}
	if (record.setup.ok) {
		try {
			await observe(spec, loader, record);
		} catch (error) {
			record.observationError = describeError(error);
		}
	}
	record.fixtureLog = fixtureLog();
	console.log(`${RECORD_MARKER}${JSON.stringify(record)}`);
}
