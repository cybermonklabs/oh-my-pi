/**
 * Child half of `legacy-pi-metadata.test.ts`.
 *
 * The test writes a runner that imports this module and nothing else. This module imports
 * Node builtins only, so the native child loads no production code. A child first compares
 * the environment-name set it was spawned with against {@link METADATA_ENV_NAMES}. Only then
 * does the production-loader child import `loadLegacyPiModule` from
 * {@link ChildSpec.loaderPath}: a loader module may write names into `process.env` at run
 * time, and such a name is not part of the spawn environment. The child then acquires each
 * fixture entry with one entry API, reads the subject's metadata and wrapper arguments, runs
 * the fixture's metadata operations on the actual metadata and prints one JSON record after
 * {@link RECORD_MARKER}. The child decides nothing: the test compares the native record
 * with the loader record.
 */
import { createRequire } from "node:module";
import * as util from "node:util";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** The complete environment-name set of every metadata child, and nothing else. */
export const METADATA_ENV_NAMES = [
	"HOME",
	"TMPDIR",
	"XDG_CACHE_HOME",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"NO_COLOR",
	"TZ",
	"LANG",
	"LC_ALL",
	"OMP_METADATA_FIXTURE_VALUE",
] as const;
export type MetadataEnvName = (typeof METADATA_ENV_NAMES)[number];
/** The only environment value that a record holds: a fixture-owned, non-secret value. */
export const FIXTURE_VALUE_NAME = "OMP_METADATA_FIXTURE_VALUE";

/** The eleven metadata names that the key and value rows read besides every discovered key. */
export const METADATA_NAMES = [
	"url",
	"path",
	"file",
	"filename",
	"dir",
	"dirname",
	"env",
	"main",
	"resolve",
	"resolveSync",
	"require",
] as const;

export const MEASURED_GROUPS = ["MOP1", "MOP2", "MOP3", "MOP4", "MOP5", "MOP6", "MOP7"] as const;
export type MeasuredGroup = (typeof MEASURED_GROUPS)[number];
export const REMAINING_GROUPS = ["MREM1", "MREM2", "MREM3", "MREM4", "MREM5", "MREM6", "MREM7"] as const;
export type RemainingGroup = (typeof REMAINING_GROUPS)[number];
export const METADATA_GROUPS = [...MEASURED_GROUPS, ...REMAINING_GROUPS] as const;
export type MetadataGroup = MeasuredGroup | RemainingGroup;

/** MREM4 mutates one existing name per fixture, or a new fixture key, in one way. */
export const MUTATED_NAMES = ["url", "require", "ompFixtureKey"] as const;
export const MUTATIONS = ["assign", "define", "delete"] as const;
/** MREM5 applies one integrity operation per fixture after a fixture that only reads the state. */
export const INTEGRITY_OPERATIONS = ["preventExtensions", "seal", "freeze"] as const;

/** Each variant of a group runs on a fixture of its own, so no mutation reaches another row. */
export const GROUP_VARIANTS: Readonly<Record<MetadataGroup, readonly string[]>> = {
	MOP1: ["call"],
	MOP2: ["call"],
	MOP3: ["call"],
	MOP4: ["call"],
	MOP5: ["call"],
	MOP6: ["call"],
	MOP7: ["call"],
	MREM1: ["call"],
	MREM2: ["call"],
	MREM3: ["call"],
	MREM4: MUTATED_NAMES.flatMap(name => MUTATIONS.map(action => `${action}:${name}`)),
	MREM5: ["state", ...INTEGRITY_OPERATIONS],
	MREM6: ["call"],
	MREM7: ["call"],
};

/** The label of each operation in a record. The child names what it ran with these. */
export const OPERATION = {
	MOP1: "node:util.types.isProxy(meta)",
	MOP2: "Bun.inspect(meta)",
	MOP3: "node:util.inspect(meta)",
	MOP4: "node:util.inspect(meta, { showProxy: true })",
	MOP5: "Object.prototype.toString.call(meta)",
	MOP6: "JSON.stringify(meta)",
	MOP7: "structuredClone(meta)",
	prototype: "Object.getPrototypeOf(meta)",
	chain: "prototype chain",
	ownKeys: "Reflect.ownKeys(meta)",
	keys: "Object.keys(meta)",
	forIn: "for (const key in meta)",
	discovery: "key discovery",
	isExtensible: "Object.isExtensible(meta)",
	isFrozen: "Object.isFrozen(meta)",
	isSealed: "Object.isSealed(meta)",
	integrityBefore: "integrity before",
	integrityAfter: "integrity after",
	assignNew: "assign a new key",
	defineNew: "define a new key",
	assignUrl: "assign url",
	deleteUrl: "delete url",
	integrityFinal: "integrity after the later operations",
	console: "console.log(meta)",
	format: "node:util.format('%o', meta)",
	bunDepth: "Bun.inspect(meta, { depth: 0 })",
	utilDepth: "node:util.inspect(meta, { depth: 0 })",
} as const;

export function descriptorOperation(key: string): string {
	return `descriptor ${key}`;
}

export function valueOperation(key: string): string {
	return `meta.${key}`;
}

export function mutationOperations(variant: string): [string, string, string] {
	const [action, name] = variant.split(":");
	return [`before ${name}`, `${action} ${name}`, `after ${name}`];
}

export function integrityOperation(operation: string): string {
	return `Object.${operation}(meta)`;
}

/** The package that each fixture reaches by a bare specifier. */
export const PACKAGE_DEPENDENCY = "omp-metadata-dependency";
export const RECORD_MARKER = "<<omp-metadata-record>>";
export const CONSOLE_BEGIN = "<<omp-metadata-console-begin>>";
export const CONSOLE_END = "<<omp-metadata-console-end>>";

export type ChildSide = "native" | "loader";
export type ModuleKind = "cjs" | "es";
export type EntryMode = "import" | "require";
export type KeyFamily = "mtime" | "omp-context";
/** Where a fixture's metadata comes from: the consumed expression, or the sixth wrapper argument. */
export type MetaAccess = "import.meta" | "arguments[5]" | "none";
/**
 * How the subject is first evaluated: by the entry's own reach while the load runs, by a
 * reach the entry exports and the child calls after the load (lazy), or by that reach twice
 * after a first evaluation that throws (retry).
 */
export type Evaluation = "eager" | "lazy" | "retry";

export type FixtureSpec = {
	id: string;
	row: string;
	variant: string;
	source: string;
	kind: ModuleKind;
	metaAccess: MetaAccess;
	entryMode: EntryMode;
	keyFamily: KeyFamily;
	entryPath: string;
	subjectPath: string;
	otherPath: string;
	otherDir: string;
	otherUrl: string;
	consoleToken: string;
	evaluation: Evaluation;
};

/** `loaderPath` is the loader module the loader child imports after its environment check; null for the native child. */
export type ChildSpec = {
	side: ChildSide;
	cell: string;
	executable: string;
	loaderPath: string | null;
	fixtures: FixtureSpec[];
};
export type LoadLegacyPiModule = (entry: string, options?: { reload?: boolean }) => Promise<unknown>;

export type ErrorFacts = {
	thrownType: string;
	name: string;
	constructorName: string;
	message: string;
	hasCode: boolean;
	code: Json;
};
export type Outcome = { ok: true; value: Json } | { ok: false; error: ErrorFacts };
export type OperationRecord = { operation: string; result: Json };

type ChildSetup = { ok: true } | { ok: false; reason: string; unexpected: string[]; missing: string[] };

type FixtureRecord = {
	id: string;
	row: string;
	variant: string;
	source: string;
	kind: ModuleKind;
	entryMode: EntryMode;
	keyFamily: KeyFamily;
	metaSource: MetaAccess;
	evaluation: Evaluation;
	acquisition: { api: string; reach: EntryMode };
	sourceHash: string;
	entryHash: string;
	load: Outcome;
	reaches: Outcome[];
	recordKeys: string[];
	entryKeys: string[];
	kindEvidence: Json;
	wrapper: Json;
	formFacts: Json;
	metadata: { present: boolean; type: string };
	operations: OperationRecord[];
};

type Context = { fixture: FixtureSpec; meta: object; subject: object; decoy: object };

/** The entry API a side uses: native `import()`, or the loader's public entry in either key form. */
export function acquisitionApi(side: ChildSide, keyFamily: KeyFamily): string {
	if (side === "native") return "import(entry)";
	return keyFamily === "omp-context" ? "loadLegacyPiModule(entry, { reload: false })" : "loadLegacyPiModule(entry)";
}

const MAX_CHAIN = 16;
const CALL_SPECIFIERS = ["./dep.cjs", PACKAGE_DEPENDENCY, "./missing.cjs"] as const;
const KIND_FIELDS = ["thisType", "thisIsExports", "argumentsType", "moduleType", "exportsType"] as const;
/** Subject exports that carry evidence and support values, not form observations. */
const INTERNAL_EXPORTS: Readonly<Record<string, true>> = {
	ompKind: true,
	ompSelf: true,
	ompWrapper: true,
	dep: true,
	pkg: true,
};
const FOREIGN_RECEIVER: object = Object.freeze(Object.create(null));
const hostRequire = createRequire(import.meta.url);
// A native runtime boundary: the fixture entry, and the loader child's loader module, are chosen at run time.
const nativeImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;

/** The function that a mutation row assigns to `require`; each call returns a recognisable text. */
function ompAssignedRequire(id: unknown): string {
	return `assigned:${String(id)}`;
}

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function read(target: unknown, key: PropertyKey): unknown {
	return isObjectLike(target) ? Reflect.get(target, key) : undefined;
}

function safeString(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "<unprintable>";
	}
}

export function describeError(error: unknown): ErrorFacts {
	if (!isObjectLike(error)) {
		return {
			thrownType: typeof error,
			name: "",
			constructorName: "",
			message: safeString(error),
			hasCode: false,
			code: null,
		};
	}
	const field = (key: string): unknown => {
		try {
			return Reflect.get(error, key);
		} catch {
			return undefined;
		}
	};
	let hasCode = false;
	try {
		hasCode = Reflect.has(error, "code");
	} catch {
		hasCode = false;
	}
	const ctor = field("constructor");
	return {
		thrownType: typeof error,
		name: safeString(field("name")),
		constructorName: typeof ctor === "function" ? ctor.name : "",
		message: safeString(field("message")),
		hasCode,
		code: hasCode ? describeValue(field("code"), 0) : null,
	};
}

/** The returned value of `run`, or the name, code and message of what it threw. */
export function outcome(run: () => Json): Outcome {
	try {
		return { ok: true, value: run() };
	} catch (error) {
		return { ok: false, error: describeError(error) };
	}
}

function operation(name: string, run: () => Json): OperationRecord {
	return { operation: name, result: outcome(run) };
}

function keyLabel(key: string | symbol): Json {
	return typeof key === "string" ? key : { symbol: key.description ?? null, registered: Symbol.keyFor(key) ?? null };
}

function keyName(key: string | symbol): string {
	return typeof key === "string" ? key : `[${key.description ?? ""}]`;
}

function tagOf(value: object): Json {
	return outcome(() => Object.prototype.toString.call(value));
}

function intrinsicName(value: unknown): string | null {
	if (value === null) return "null";
	if (value === Object.prototype) return "Object.prototype";
	if (value === Function.prototype) return "Function.prototype";
	if (value === Array.prototype) return "Array.prototype";
	if (value === Error.prototype) return "Error.prototype";
	return null;
}

/**
 * A process environment shows only whether it is `process.env` and the fixture-owned value:
 * no other name or value of an environment enters a record.
 */
function isEnvironment(value: object): boolean {
	if (value === process.env) return true;
	try {
		return Object.hasOwn(value, FIXTURE_VALUE_NAME);
	} catch {
		return false;
	}
}

function describeEnvironment(value: unknown): Json {
	return {
		type: typeof value,
		environment: true,
		isProcessEnv: value === process.env,
		fixtureValue: describeValue(read(value, FIXTURE_VALUE_NAME), 0),
	};
}

/** A value's category; strings, numbers and booleans also carry their value. Getters never run here. */
export function describeValue(value: unknown, depth: number): Json {
	switch (typeof value) {
		case "undefined":
			return { type: "undefined" };
		case "string":
			return { type: "string", value };
		case "number":
			return { type: "number", value: Number.isFinite(value) ? value : String(value) };
		case "boolean":
			return { type: "boolean", value };
		case "bigint":
			return { type: "bigint", value: value.toString() };
		case "symbol":
			return { type: "symbol", value: keyLabel(value) };
		case "function":
			return {
				type: "function",
				name: outcome(() => value.name),
				length: outcome(() => value.length),
				tag: tagOf(value),
			};
	}
	if (value === null) return { type: "null" };
	if (typeof value !== "object") return { type: typeof value };
	const object = value;
	if (isEnvironment(object)) return describeEnvironment(object);
	const facts: JsonObject = {
		type: "object",
		tag: tagOf(object),
		isArray: outcome(() => Array.isArray(object)),
		prototype: outcome(() => intrinsicName(Object.getPrototypeOf(object)) ?? "other"),
	};
	if (depth > 0) facts.entries = outcome(() => ownEntries(object, depth - 1));
	return facts;
}

function ownEntries(value: object, depth: number): Json {
	return Reflect.ownKeys(value).map(key => {
		const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
		let property: Json = null;
		if (descriptor && "value" in descriptor) {
			property = {
				kind: "data",
				enumerable: descriptor.enumerable ?? null,
				value: describeValue(descriptor.value, depth),
			};
		} else if (descriptor) {
			property = {
				kind: "accessor",
				enumerable: descriptor.enumerable ?? null,
				get: typeof descriptor.get,
				set: typeof descriptor.set,
			};
		}
		return { key: keyLabel(key), property };
	});
}

function ownConstructorName(value: object): Json {
	const descriptor = Reflect.getOwnPropertyDescriptor(value, "constructor");
	return descriptor && "value" in descriptor && typeof descriptor.value === "function" ? descriptor.value.name : null;
}

function describePrototype(prototype: unknown): Json {
	if (!isObjectLike(prototype)) return null;
	return {
		intrinsic: intrinsicName(prototype),
		tag: tagOf(prototype),
		ownKeys: outcome(() => Reflect.ownKeys(prototype).map(keyLabel)),
		constructorName: outcome(() => ownConstructorName(prototype)),
	};
}

/** Every prototype level up to an intrinsic or null, with its own keys and tag. */
function describeChain(value: object): Json {
	const levels: Json[] = [];
	let level: unknown = Object.getPrototypeOf(value);
	for (let depth = 1; depth <= MAX_CHAIN; depth++) {
		const intrinsic = intrinsicName(level);
		if (intrinsic !== null || !isObjectLike(level)) {
			levels.push(intrinsic ?? "not an object");
			break;
		}
		levels.push(describePrototype(level));
		level = Object.getPrototypeOf(level);
	}
	return levels;
}

/**
 * The keys a key or value row iterates: own keys, `for...in` keys, the own keys of each
 * prototype level below `Object.prototype`, then the eleven metadata names. Nothing found
 * is removed.
 */
function discoverKeys(meta: object): { keys: (string | symbol)[]; record: Json } {
	const keys: (string | symbol)[] = [];
	const seen = new Set<string | symbol>();
	const add = (key: string | symbol): void => {
		if (seen.has(key)) return;
		seen.add(key);
		keys.push(key);
	};
	const own = outcome(() => {
		const list = Reflect.ownKeys(meta);
		for (const key of list) add(key);
		return list.map(keyLabel);
	});
	const forIn = outcome(() => {
		const list: string[] = [];
		for (const key in meta) list.push(key);
		for (const key of list) add(key);
		return list;
	});
	const chain = outcome(() => {
		const levels: Json[] = [];
		let level: unknown = Object.getPrototypeOf(meta);
		for (let depth = 1; depth <= MAX_CHAIN && isObjectLike(level) && intrinsicName(level) === null; depth++) {
			const list = Reflect.ownKeys(level);
			for (const key of list) add(key);
			levels.push(list.map(keyLabel));
			level = Object.getPrototypeOf(level);
		}
		return levels;
	});
	for (const name of METADATA_NAMES) add(name);
	return { keys, record: { ok: true, value: { own, forIn, chain } } };
}

/** Descriptor flags and value category; an accessor's getter runs on the metadata and on a foreign receiver. */
function describeDescriptor(descriptor: PropertyDescriptor | undefined, receiver: object): Json {
	if (!descriptor) return null;
	if ("get" in descriptor || "set" in descriptor) {
		const getter: unknown = descriptor.get;
		return {
			kind: "accessor",
			configurable: descriptor.configurable ?? null,
			enumerable: descriptor.enumerable ?? null,
			get: typeof descriptor.get,
			set: typeof descriptor.set,
			getterName: typeof getter === "function" ? outcome(() => getter.name) : null,
			read:
				typeof getter === "function" ? outcome(() => describeValue(Reflect.apply(getter, receiver, []), 0)) : null,
			foreignRead:
				typeof getter === "function"
					? outcome(() => describeValue(Reflect.apply(getter, FOREIGN_RECEIVER, []), 0))
					: null,
		};
	}
	return {
		kind: "data",
		configurable: descriptor.configurable ?? null,
		enumerable: descriptor.enumerable ?? null,
		writable: descriptor.writable ?? null,
		value: describeValue(descriptor.value, 0),
	};
}

function describeInherited(meta: object, key: string | symbol): Json {
	let level: unknown = Object.getPrototypeOf(meta);
	for (let depth = 1; depth <= MAX_CHAIN && isObjectLike(level); depth++) {
		const descriptor = Reflect.getOwnPropertyDescriptor(level, key);
		if (descriptor)
			return { depth, intrinsic: intrinsicName(level), descriptor: describeDescriptor(descriptor, meta) };
		level = Object.getPrototypeOf(level);
	}
	return null;
}

function describeProperty(meta: object, key: string | symbol): Json {
	return {
		in: outcome(() => Reflect.has(meta, key)),
		own: outcome(() => describeDescriptor(Reflect.getOwnPropertyDescriptor(meta, key), meta)),
		inherited: outcome(() => describeInherited(meta, key)),
	};
}

/** A call's returned value, and whether a returned object is the record the subject reached statically. */
function describeReturned(value: unknown, subject: object): Json {
	if (value instanceof Promise) {
		void value.catch(() => undefined);
		return { type: "object", tag: "[object Promise]" };
	}
	const facts = describeValue(value, 1);
	if (!isObjectLike(value) || typeof facts !== "object" || facts === null || Array.isArray(facts)) return facts;
	return {
		...facts,
		isStaticDependency: value === read(subject, "dep"),
		isStaticPackage: value === read(subject, "pkg"),
	};
}

function callRecord(context: Context, label: string, fn: unknown, receiver: unknown, args: unknown[]): Json {
	return {
		call: label,
		returned: outcome(() =>
			typeof fn === "function" ? describeReturned(Reflect.apply(fn, receiver, args), context.subject) : null,
		),
	};
}

/** Each specifier from the metadata's own base and from the other physical base, as a method, detached and on a foreign receiver. */
function callMatrix(context: Context, fn: unknown): Json[] {
	const calls: Json[] = [];
	for (const specifier of CALL_SPECIFIERS) {
		calls.push(callRecord(context, `meta receiver, ${specifier}`, fn, context.meta, [specifier]));
		calls.push(callRecord(context, `detached, ${specifier}`, fn, undefined, [specifier]));
		calls.push(callRecord(context, `foreign receiver, ${specifier}`, fn, context.decoy, [specifier]));
		calls.push(
			callRecord(context, `meta receiver, ${specifier}, file URL base`, fn, context.meta, [
				specifier,
				context.fixture.otherUrl,
			]),
		);
		calls.push(
			callRecord(context, `meta receiver, ${specifier}, path base`, fn, context.meta, [
				specifier,
				context.fixture.otherPath,
			]),
		);
	}
	return calls;
}

function describeMembers(context: Context, fn: object): Json {
	return Reflect.ownKeys(fn).map(member => {
		const descriptor = Reflect.getOwnPropertyDescriptor(fn, member);
		const entry: JsonObject = { key: keyLabel(member), descriptor: describeDescriptor(descriptor, fn) };
		const value: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
		if (typeof value === "function") {
			entry.returned = outcome(() => describeReturned(Reflect.apply(value, fn, ["./dep.cjs"]), context.subject));
		}
		return entry;
	});
}

function describeMetaValue(context: Context, key: string | symbol, full: boolean): Json {
	const value: unknown = Reflect.get(context.meta, key);
	if (key === "env") return describeEnvironment(value);
	if (typeof value !== "function") return describeValue(value, 1);
	return {
		type: "function",
		name: outcome(() => value.name),
		length: outcome(() => value.length),
		stableIdentity: outcome(() => Reflect.get(context.meta, key) === value),
		isAssignedFixture: value === ompAssignedRequire,
		ownKeys: outcome(() => Reflect.ownKeys(value).map(keyLabel)),
		members: full ? outcome(() => describeMembers(context, value)) : null,
		calls: full
			? callMatrix(context, value)
			: [callRecord(context, "meta receiver, ./dep.cjs", value, context.meta, ["./dep.cjs"])],
	};
}

function propertySnapshot(context: Context, name: string): Json {
	const { meta } = context;
	return {
		has: outcome(() => Reflect.has(meta, name)),
		own: outcome(() => describeDescriptor(Reflect.getOwnPropertyDescriptor(meta, name), meta)),
		read: outcome(() => describeMetaValue(context, name, false)),
		ownKeys: outcome(() => Reflect.ownKeys(meta).map(keyLabel)),
		keys: outcome(() => Object.keys(meta)),
	};
}

/** One strict-mode assignment, definition or deletion; a refusal throws its native TypeError. */
function mutate(meta: object, action: string, name: string): Json {
	const target = meta as Record<string, unknown>;
	const value = name === "require" ? ompAssignedRequire : `omp-${action}-value`;
	if (action === "assign") {
		const assigned = (target[name] = value);
		return describeValue(assigned, 0);
	}
	if (action === "define") {
		return (
			Object.defineProperty(meta, name, { value, writable: true, enumerable: true, configurable: true }) === meta
		);
	}
	if (action === "delete") return delete target[name];
	throw new Error(`unknown mutation ${action}`);
}

function integritySnapshot(meta: object): Json {
	return {
		isExtensible: outcome(() => Object.isExtensible(meta)),
		isFrozen: outcome(() => Object.isFrozen(meta)),
		isSealed: outcome(() => Object.isSealed(meta)),
		prototype: outcome(() => describeChain(meta)),
		ownKeys: outcome(() => Reflect.ownKeys(meta).map(keyLabel)),
		url: outcome(() => describeValue(Reflect.get(meta, "url"), 0)),
		fixtureKey: outcome(() => describeValue(Reflect.get(meta, "ompFixtureKey"), 0)),
	};
}

function integrityRow(context: Context): OperationRecord[] {
	const { meta, fixture } = context;
	if (fixture.variant === "state") {
		return [
			operation(OPERATION.isExtensible, () => Object.isExtensible(meta)),
			operation(OPERATION.isFrozen, () => Object.isFrozen(meta)),
			operation(OPERATION.isSealed, () => Object.isSealed(meta)),
		];
	}
	const target = meta as Record<string, unknown>;
	const apply = (value: object): object =>
		fixture.variant === "preventExtensions"
			? Object.preventExtensions(value)
			: fixture.variant === "seal"
				? Object.seal(value)
				: Object.freeze(value);
	return [
		operation(OPERATION.integrityBefore, () => integritySnapshot(meta)),
		operation(integrityOperation(fixture.variant), () => apply(meta) === meta),
		operation(OPERATION.integrityAfter, () => integritySnapshot(meta)),
		operation(OPERATION.assignNew, () => {
			target.ompFixtureKey = "omp-after-value";
			return true;
		}),
		operation(
			OPERATION.defineNew,
			() =>
				Object.defineProperty(meta, "ompFixtureDefined", { value: "omp-after-value", configurable: true }) === meta,
		),
		operation(OPERATION.assignUrl, () => {
			target.url = "omp-after-url";
			return true;
		}),
		operation(OPERATION.deleteUrl, () => delete target.url),
		operation(OPERATION.integrityFinal, () => integritySnapshot(meta)),
	];
}

function mutationRow(context: Context): OperationRecord[] {
	const [before, act, after] = mutationOperations(context.fixture.variant);
	const [action, name] = context.fixture.variant.split(":");
	return [
		operation(before, () => propertySnapshot(context, name)),
		operation(act, () => mutate(context.meta, action, name)),
		operation(after, () => propertySnapshot(context, name)),
	];
}

/** `console.log` writes to the child's stdout between two markers; the test reads the text between them. */
function consoleOperation(context: Context): OperationRecord {
	const token = context.fixture.consoleToken;
	console.log(`${CONSOLE_BEGIN}${token}`);
	try {
		return {
			operation: OPERATION.console,
			result: {
				call: outcome(() => {
					console.log(context.meta);
					return null;
				}),
				token,
				output: null,
			},
		};
	} finally {
		console.log(`${CONSOLE_END}${token}`);
	}
}

/** The seven measured operations, each exactly as Verification v23 names it. */
export function measuredOperations(group: MeasuredGroup, meta: object): OperationRecord[] {
	switch (group) {
		case "MOP1":
			return [operation(OPERATION.MOP1, () => util.types.isProxy(meta))];
		case "MOP2":
			return [operation(OPERATION.MOP2, () => Bun.inspect(meta))];
		case "MOP3":
			return [operation(OPERATION.MOP3, () => util.inspect(meta))];
		case "MOP4":
			return [operation(OPERATION.MOP4, () => util.inspect(meta, { showProxy: true }))];
		case "MOP5":
			return [operation(OPERATION.MOP5, () => Object.prototype.toString.call(meta))];
		case "MOP6":
			return [
				operation(OPERATION.MOP6, () => {
					const json: unknown = JSON.stringify(meta);
					return { type: typeof json, value: typeof json === "string" ? json : null };
				}),
			];
		case "MOP7":
			return [operation(OPERATION.MOP7, () => describeValue(structuredClone(meta), 2))];
	}
}

function isMeasuredGroup(row: string): row is MeasuredGroup {
	return (MEASURED_GROUPS as readonly string[]).includes(row);
}

function runOperations(context: Context): OperationRecord[] {
	const { fixture, meta } = context;
	if (isMeasuredGroup(fixture.row)) return measuredOperations(fixture.row, meta);
	switch (fixture.row) {
		case "MREM1":
			return [
				operation(OPERATION.prototype, () => describePrototype(Object.getPrototypeOf(meta))),
				operation(OPERATION.chain, () => describeChain(meta)),
			];
		case "MREM2":
			return [
				operation(OPERATION.ownKeys, () => Reflect.ownKeys(meta).map(keyLabel)),
				operation(OPERATION.keys, () => Object.keys(meta)),
				operation(OPERATION.forIn, () => {
					const keys: string[] = [];
					for (const key in meta) keys.push(key);
					return keys;
				}),
			];
		case "MREM3": {
			const discovered = discoverKeys(meta);
			return [
				{ operation: OPERATION.discovery, result: discovered.record },
				...discovered.keys.map(key =>
					operation(descriptorOperation(keyName(key)), () => describeProperty(meta, key)),
				),
			];
		}
		case "MREM4":
			return mutationRow(context);
		case "MREM5":
			return integrityRow(context);
		case "MREM6": {
			const discovered = discoverKeys(meta);
			return [
				{ operation: OPERATION.discovery, result: discovered.record },
				...discovered.keys.map(key => ({
					operation: valueOperation(keyName(key)),
					result: {
						present: outcome(() => Reflect.has(meta, key)),
						read: outcome(() => describeMetaValue(context, key, true)),
					},
				})),
			];
		}
		case "MREM7":
			return [
				consoleOperation(context),
				operation(OPERATION.format, () => util.format("%o", meta)),
				operation(OPERATION.bunDepth, () => Bun.inspect(meta, { depth: 0 })),
				operation(OPERATION.utilDepth, () => util.inspect(meta, { depth: 0 })),
			];
		default:
			return [{ operation: `unknown row ${fixture.row}`, result: null }];
	}
}

function describeKindEvidence(value: unknown): Json {
	if (!isObjectLike(value)) return null;
	const evidence: JsonObject = {};
	for (const field of KIND_FIELDS) {
		const item: unknown = Reflect.get(value, field);
		evidence[field] = typeof item === "string" || typeof item === "boolean" ? item : describeValue(item, 0);
	}
	return evidence;
}

/** The wrapper arguments as the subject exported them through `arguments`, before any read of the metadata. */
function describeWrapper(wrapper: unknown, subject: object): Json {
	if (wrapper === null || wrapper === undefined) return null;
	if (!isObjectLike(wrapper)) return { type: typeof wrapper };
	const length: unknown = Reflect.get(wrapper, "length");
	const count = typeof length === "number" ? Math.max(length, 6) : 6;
	const argument = (index: number): unknown => Reflect.get(wrapper, index);
	const requireArgument = argument(1);
	return {
		tag: tagOf(wrapper),
		length: typeof length === "number" ? length : describeValue(length, 0),
		has5: Reflect.has(wrapper, 5),
		ownsIndex5: Object.hasOwn(wrapper, 5),
		type5: typeof argument(5),
		argumentTypes: Array.from({ length: count }, (_, index) => typeof argument(index)),
		exportsIsThis: argument(0) === read(subject, "ompSelf"),
		moduleExportsIsSubject: read(argument(2), "exports") === subject,
		filename: describeValue(argument(3), 0),
		dirname: describeValue(argument(4), 0),
		requireReachesDependency: outcome(
			() =>
				typeof requireArgument === "function" &&
				Reflect.apply(requireArgument, undefined, ["./dep.cjs"]) === read(subject, "dep"),
		),
	};
}

/** Form observations: export names, whether exported metadata is the sixth argument, and plain exported values. */
function describeFormFacts(subject: object, wrapper: unknown): Json {
	const sixth = read(wrapper, 5);
	const names = Object.keys(subject);
	const facts: JsonObject = { exportNames: names };
	for (const name of names) {
		if (Object.hasOwn(INTERNAL_EXPORTS, name)) continue;
		const value: unknown = Reflect.get(subject, name);
		if (name === "meta") {
			facts.meta = { isSixth: value === sixth, type: value === null ? "null" : typeof value };
		} else if (typeof value === "function") {
			facts[name] = outcome(() => {
				const returned: unknown = Reflect.apply(value, undefined, []);
				return { isSixth: returned === sixth, type: returned === null ? "null" : typeof returned };
			});
		} else {
			facts[name] = describeValue(value, 1);
		}
	}
	return facts;
}

function cacheKeys(file: string): string[] {
	return Object.keys(hostRequire.cache)
		.filter(key => key === file || key.startsWith(`${file}?`))
		.sort();
}

async function hashFile(file: string): Promise<string> {
	try {
		return new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex");
	} catch (error) {
		return `unreadable: ${describeError(error).name}`;
	}
}

/** The outcome of `run`, and the value it settled with. */
async function settle(run: () => Promise<unknown>): Promise<{ outcome: Outcome; value: unknown }> {
	try {
		return { outcome: { ok: true, value: null }, value: await run() };
	} catch (error) {
		return { outcome: { ok: false, error: describeError(error) }, value: undefined };
	}
}

async function observeFixture(fixture: FixtureSpec, loader: LoadLegacyPiModule | null): Promise<FixtureRecord> {
	const side: ChildSide = loader ? "loader" : "native";
	const [sourceHash, entryHash] = await Promise.all([hashFile(fixture.subjectPath), hashFile(fixture.entryPath)]);
	const loaded = await settle(() =>
		loader
			? loader(fixture.entryPath, fixture.keyFamily === "omp-context" ? { reload: false } : {})
			: nativeImport(fixture.entryPath),
	);
	const record: FixtureRecord = {
		id: fixture.id,
		row: fixture.row,
		variant: fixture.variant,
		source: fixture.source,
		kind: fixture.kind,
		entryMode: fixture.entryMode,
		keyFamily: fixture.keyFamily,
		metaSource: fixture.metaAccess,
		evaluation: fixture.evaluation,
		acquisition: { api: acquisitionApi(side, fixture.keyFamily), reach: fixture.entryMode },
		sourceHash,
		entryHash,
		load: loaded.outcome,
		reaches: [],
		recordKeys: [],
		entryKeys: [],
		kindEvidence: null,
		wrapper: null,
		formFacts: null,
		metadata: { present: false, type: fixture.metaAccess === "none" ? "not read" : "not loaded" },
		operations: [],
	};
	// The record keys after the subject is reached, before any metadata operation runs.
	const withKeys = (): FixtureRecord => {
		record.recordKeys = cacheKeys(fixture.subjectPath);
		record.entryKeys = cacheKeys(fixture.entryPath);
		return record;
	};
	if (!loaded.outcome.ok) return withKeys();
	// A CommonJS entry's namespace holds `module.exports` as its default.
	const entryExports = fixture.entryMode === "require" ? read(loaded.value, "default") : loaded.value;
	let subject = read(entryExports, "subject");
	if (fixture.evaluation !== "eager") {
		const reach = read(entryExports, "lazy");
		let last: { outcome: Outcome; value: unknown } | undefined;
		for (let attempt = fixture.evaluation === "retry" ? 2 : 1; attempt > 0; attempt--) {
			last = await settle(async () => {
				if (typeof reach !== "function") throw new TypeError("the entry exports no lazy reach");
				const value: unknown = await Reflect.apply(reach, undefined, []);
				// A lazy `import()` of a CommonJS subject gives its namespace, whose default is `module.exports`.
				return fixture.entryMode === "import" ? read(value, "default") : value;
			});
			record.reaches.push(last.outcome);
		}
		if (!last?.outcome.ok) {
			record.metadata = { present: false, type: "not reached" };
			return withKeys();
		}
		subject = last.value;
	}
	withKeys();
	if (!isObjectLike(subject)) {
		record.metadata = { present: false, type: `subject is ${subject === null ? "null" : typeof subject}` };
		return record;
	}
	const wrapper = read(subject, "ompWrapper");
	record.kindEvidence = describeKindEvidence(read(subject, "ompKind"));
	record.wrapper = describeWrapper(wrapper, subject);
	record.formFacts = describeFormFacts(subject, wrapper);
	if (fixture.metaAccess === "none") return record;
	const meta = fixture.metaAccess === "import.meta" ? read(subject, "meta") : read(wrapper, 5);
	record.metadata = { present: isObjectLike(meta), type: meta === null ? "null" : typeof meta };
	if (!isObjectLike(meta)) return record;
	const decoy = {
		url: fixture.otherUrl,
		path: fixture.otherPath,
		file: "anchor.cjs",
		filename: fixture.otherPath,
		dir: fixture.otherDir,
		dirname: fixture.otherDir,
	};
	record.operations = runOperations({ fixture, meta, subject, decoy });
	return record;
}

/** Names only: an unexpected or missing name is failed setup, and no value is read or printed. */
function checkEnvironmentNames(): ChildSetup {
	const allowed: readonly string[] = METADATA_ENV_NAMES;
	const present = Object.keys(process.env);
	const unexpected = present.filter(name => !allowed.includes(name)).sort();
	const missing = METADATA_ENV_NAMES.filter(name => !present.includes(name)).sort();
	return unexpected.length > 0 || missing.length > 0
		? { ok: false, reason: "environment-names", unexpected, missing }
		: { ok: true };
}

/**
 * The environment check runs before any loader module is imported, so it reads the names
 * the child was spawned with, not names a loader module writes into `process.env` later.
 */
export async function runMetadataChild(spec: ChildSpec): Promise<void> {
	let setup = checkEnvironmentNames();
	let loader: LoadLegacyPiModule | null = null;
	if (setup.ok && spec.side === "native" && spec.loaderPath !== null) {
		setup = { ok: false, reason: "entry-api", unexpected: [], missing: [] };
	}
	if (setup.ok && spec.side === "loader") {
		const imported = await settle(async () => {
			if (spec.loaderPath === null) throw new Error("the loader child has no loader path");
			return nativeImport(spec.loaderPath);
		});
		const entry = read(imported.value, "loadLegacyPiModule");
		if (typeof entry === "function") {
			loader = entry as LoadLegacyPiModule;
		} else {
			const cause = imported.outcome.ok
				? "the module exports no loadLegacyPiModule"
				: `${imported.outcome.error.name}: ${imported.outcome.error.message}`;
			setup = { ok: false, reason: `loader-import (${cause})`, unexpected: [], missing: [] };
		}
	}
	const fixtures: FixtureRecord[] = [];
	if (setup.ok) {
		for (const fixture of spec.fixtures) fixtures.push(await observeFixture(fixture, loader));
	}
	const record = {
		side: spec.side,
		cell: spec.cell,
		setup,
		bun: { version: Bun.version, revision: Bun.revision, sameExecutable: process.execPath === spec.executable },
		fixtures,
	};
	console.log(`${RECORD_MARKER}${JSON.stringify(record)}`);
}
