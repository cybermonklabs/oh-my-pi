import * as brands from "node:util/types";
import {
	isBunTestRuntime,
	type NestedWalk,
	runNested,
	stringifyDeepJson,
	structuredCloneDeep,
} from "@oh-my-pi/pi-utils";
import {
	assertSessionCanDispatch,
	SessionObserverBeforePublication,
	sessionDispatchSite,
} from "@oh-my-pi/pi-utils/session-publication";
import type { SessionEntry, SessionEntryDraft } from "./session-entries";

type Scalar = string | number | boolean | bigint | symbol | null | undefined;
type DetachedValue<T> = T extends Scalar | ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | Date | ArrayBufferView
	? T
	: T extends (...args: never[]) => unknown
		? T
		: T extends object
			? { -readonly [K in keyof T]: DetachedValue<T[K]> }
			: T;

function isPlainContainer(value: object): boolean {
	if (Array.isArray(value)) return true;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

const transcriptMessageKeys = new WeakMap<object, object>();

/** The same rendering key for a message and its detached session copies. */
export function transcriptMessageKey(message: object): object {
	let key = transcriptMessageKeys.get(message);
	if (!key) transcriptMessageKeys.set(message, (key = {}));
	return key;
}

export function shareTranscriptMessageKey(copy: object, source: object): void {
	transcriptMessageKeys.set(copy, transcriptMessageKey(source));
}

const detachedGetters = new WeakMap<() => unknown, object>();
const ownedGetters = new WeakSet<() => unknown>();
const capturedJournalProjections = new WeakMap<object, unknown>();
const capturedProjectionPrototype = Object.freeze({
	toJSON(this: object) {
		return snapshotEntryValue(capturedJournalProjections.get(this));
	},
});

/** Compare a captured serializer result by its JSON value without changing its write representation. */
export function entryValueForComparison(value: unknown): unknown {
	if (value && typeof value === "object" && capturedJournalProjections.has(value)) {
		return capturedJournalProjections.get(value);
	}
	return value;
}

const datePrototype = Date.prototype;
const urlPrototype = URL.prototype;
const bufferPrototype = Buffer.prototype;
const dateSerializer = datePrototype.toJSON;
const urlSerializer = urlPrototype.toJSON;
const bufferSerializer = bufferPrototype.toJSON;
const dateToISOString = datePrototype.toISOString;
const dateToString = datePrototype.toString;
const dateValueOf = datePrototype.valueOf;
const dateToPrimitive = datePrototype[Symbol.toPrimitive];
const urlHref = Object.getOwnPropertyDescriptor(urlPrototype, "href")!.get!;
const paramsToString = URLSearchParams.prototype.toString;
const paramsSerializer: unknown = Reflect.get(URLSearchParams.prototype, "toJSON");
const numberValueOf = Number.prototype.valueOf;
const stringToString = String.prototype.toString;
const stringValueOf = String.prototype.valueOf;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const typedArrayOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")!.get!;
const typedArrayBytes = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const setBytes = Uint8Array.prototype.set;
const viewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")!.get!;

const clonedStock = new Map<object, (value: unknown) => boolean>([
	[ArrayBuffer.prototype, brands.isArrayBuffer],
	[DataView.prototype, brands.isDataView],
	[Int8Array.prototype, brands.isInt8Array],
	[Uint8Array.prototype, brands.isUint8Array],
	[Uint8ClampedArray.prototype, brands.isUint8ClampedArray],
	[Int16Array.prototype, brands.isInt16Array],
	[Uint16Array.prototype, brands.isUint16Array],
	[Int32Array.prototype, brands.isInt32Array],
	[Uint32Array.prototype, brands.isUint32Array],
	[Float32Array.prototype, brands.isFloat32Array],
	[Float64Array.prototype, brands.isFloat64Array],
	[BigInt64Array.prototype, brands.isBigInt64Array],
	[BigUint64Array.prototype, brands.isBigUint64Array],
]);
if (typeof Float16Array !== "undefined") clonedStock.set(Float16Array.prototype, brands.isFloat16Array);
const viewConstructors = new Map(
	[...clonedStock.keys()].map(prototype => [prototype, Reflect.get(prototype, "constructor") as Function]),
);

function sameMethod(source: object, key: PropertyKey, expected: unknown): boolean {
	for (let holder: object | null = source; holder; holder = Object.getPrototypeOf(holder)) {
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (descriptor) return "value" in descriptor && descriptor.value === expected;
	}
	return expected === undefined;
}

function copyBufferBytes(value: ArrayBufferLike): ArrayBufferLike {
	const bytes = new Uint8Array(value);
	const shared = Object.getPrototypeOf(value) === SharedArrayBuffer.prototype && brands.isSharedArrayBuffer(value);
	const copy = shared ? new SharedArrayBuffer(bytes.length) : new ArrayBuffer(bytes.length);
	setBytes.call(new Uint8Array(copy), bytes);
	return copy;
}

function copyStock(value: object, prototype: object | null, serializer: unknown): object | undefined {
	if (
		prototype === datePrototype &&
		brands.isDate(value) &&
		serializer === dateSerializer &&
		sameMethod(value, "toISOString", dateToISOString) &&
		sameMethod(value, Symbol.toPrimitive, dateToPrimitive) &&
		sameMethod(value, "valueOf", dateValueOf) &&
		sameMethod(value, "toString", dateToString)
	) {
		return new Date(dateValueOf.call(value));
	}
	if (
		prototype === urlPrototype &&
		serializer === urlSerializer &&
		!Object.hasOwn(value, "href") &&
		Object.getOwnPropertyDescriptor(urlPrototype, "href")?.get === urlHref
	) {
		const href: unknown = urlHref.call(value);
		if (typeof href === "string") return new URL(href);
	}
	if (
		prototype === bufferPrototype &&
		Buffer.isBuffer(value) &&
		brands.isUint8Array(value) &&
		serializer === bufferSerializer &&
		!("_arr" in value) &&
		!Object.hasOwn(value, "length")
	) {
		return Buffer.from(
			new Uint8Array(typedArrayBuffer.call(value), typedArrayOffset.call(value), typedArrayBytes.call(value)),
		);
	}
	if (
		prototype === URLSearchParams.prototype &&
		serializer === paramsSerializer &&
		sameMethod(value, "toString", paramsToString)
	) {
		return new URLSearchParams(paramsToString.call(value));
	}
	if (typeof serializer === "function") return undefined;
	if (prototype === Map.prototype && brands.isMap(value)) return new Map();
	if (prototype === Set.prototype && brands.isSet(value)) return new Set();
	if (prototype === RegExp.prototype && brands.isRegExp(value)) return structuredCloneDeep(value);
	if (prototype === SharedArrayBuffer.prototype && brands.isSharedArrayBuffer(value)) {
		return copyBufferBytes(value);
	}
	if (prototype === Boolean.prototype && brands.isBooleanObject(value)) return structuredCloneDeep(value);
	if (
		prototype === Number.prototype &&
		brands.isNumberObject(value) &&
		sameMethod(value, Symbol.toPrimitive, undefined) &&
		sameMethod(value, "valueOf", numberValueOf)
	) {
		return structuredCloneDeep(value);
	}
	if (
		prototype === String.prototype &&
		brands.isStringObject(value) &&
		sameMethod(value, Symbol.toPrimitive, undefined) &&
		sameMethod(value, "toString", stringToString) &&
		sameMethod(value, "valueOf", stringValueOf)
	) {
		return structuredCloneDeep(value);
	}
	if (prototype && clonedStock.get(prototype)?.(value)) {
		if (!ArrayBuffer.isView(value)) return structuredCloneDeep(value);
		const dataView = prototype === DataView.prototype;
		const view = dataView ? DataView.prototype : typedArrayPrototype;
		const backing: ArrayBufferLike = (dataView ? viewBuffer : typedArrayBuffer).call(value);
		const copiedBacking = copyBufferBytes(backing);
		const offset = Object.getOwnPropertyDescriptor(view, "byteOffset")!.get!.call(value);
		const length = Object.getOwnPropertyDescriptor(view, dataView ? "byteLength" : "length")!.get!.call(value);
		return Reflect.construct(viewConstructors.get(prototype)!, [copiedBacking, offset, length]);
	}
	return undefined;
}

interface PayloadPath {
	readonly key: PropertyKey;
	readonly parent?: PayloadPath;
}

function payloadError(path: PayloadPath | undefined, cause: unknown): never {
	if (SessionObserverBeforePublication.is(cause)) throw cause;
	const names: string[] = [];
	for (let part = path; part; part = part.parent) names.push(String(part.key));
	let detail = "";
	try {
		detail = `: ${String(cause)}`;
	} catch {
		// Coercing a thrown value must not replace the payload's original cause.
	}
	throw new TypeError(`Cannot prepare session entry payload at ${names.reverse().join(".") || "<root>"}${detail}`, {
		cause,
	});
}

function reflectPayload<T>(path: PayloadPath | undefined, reflect: () => T): T {
	try {
		return reflect();
	} catch (error) {
		payloadError(path, error);
	}
}

function readPayload(source: object, key: PropertyKey, path: PayloadPath | undefined): unknown {
	assertSessionCanDispatch(sessionDispatchSite("session payload accessor"));
	try {
		return Reflect.get(source, key);
	} catch (error) {
		payloadError(path, error);
	}
}

function readSerializer(source: object, path: PayloadPath | undefined): unknown {
	for (let holder: object | null = source; holder; holder = Object.getPrototypeOf(holder)) {
		if (!brands.isProxy(holder)) {
			const descriptor = Object.getOwnPropertyDescriptor(holder, "toJSON");
			if (!descriptor) continue;
			if ("value" in descriptor) return descriptor.value;
		}
		return readPayload(source, "toJSON", { key: "toJSON", parent: path });
	}
	return undefined;
}

function snapshotStoredForm(
	source: object,
	serializer: unknown,
	path: PayloadPath | undefined,
	detachBuiltIns: boolean,
): unknown {
	if (typeof source === "function" && typeof serializer !== "function") return undefined;
	assertSessionCanDispatch(sessionDispatchSite("session payload serializer"));
	const key = String(path?.key ?? "");
	try {
		// A holder supplies the journal's key while the wrapper preserves JSON's single call to toJSON.
		const value =
			typeof serializer === "function" ? { toJSON: () => Reflect.apply(serializer, source, [key]) } : source;
		const holder = Object.create(null) as Record<string, unknown>;
		holder[key] = value;
		const snapshot = JSON.parse(stringifyDeepJson(holder, { bigintAsString: true, probeDepth: true })!) as Record<
			string,
			unknown
		>;
		if (!Object.hasOwn(snapshot, key)) return undefined;
		const projected = snapshot[key];
		if (!detachBuiltIns) return projected;
		// The base persistence walk sees the source before JSON calls toJSON.
		// Keep that boundary for images or large content produced by the serializer.
		const owned = Object.freeze(Object.create(capturedProjectionPrototype)) as object;
		capturedJournalProjections.set(owned, projected);
		return owned;
	} catch (error) {
		payloadError(path, error);
	}
}

/** Expose logical entry data for a manager-owned accessor. */
export function defineOwnedEntryAccessor<T>(
	target: object,
	key: PropertyKey,
	read: () => T,
	write: (value: T) => void,
): void {
	ownedGetters.add(read);
	Object.defineProperty(target, key, { enumerable: true, configurable: true, get: read, set: write });
}

export function entryDataDescriptor(holder: object, key: PropertyKey): PropertyDescriptor | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(entryRepresentation(holder), key);
	const read = descriptor?.get;
	if (!read || !descriptor) return descriptor;
	const detached = detachedGetters.get(read);
	if (detached === undefined && !ownedGetters.has(read)) return descriptor;
	return {
		value: detached ?? read(),
		enumerable: descriptor.enumerable,
		configurable: descriptor.configurable,
		writable: true,
	};
}

function copyValue(value: unknown, detachBuiltIns: boolean, target?: object): unknown {
	const copies = new Map<object, object>();
	let preparationReads = 0;
	function* copy(value: unknown, target?: object, path?: PayloadPath): NestedWalk {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
		const source = entryRepresentation(value);
		const proxy = brands.isProxy(source);
		if (proxy) assertSessionCanDispatch(sessionDispatchSite("session payload accessor"));
		if (capturedJournalProjections.has(source)) {
			return detachBuiltIns ? source : yield copy(capturedJournalProjections.get(source));
		}
		const known = copies.get(source);
		if (known) return known;
		const array = reflectPayload(path, () => Array.isArray(source));
		const prototype = reflectPayload(path, () => Reflect.getPrototypeOf(source));
		const subclass = array && prototype !== Array.prototype;
		if (!target) {
			const serializer = readSerializer(source, path);
			try {
				target = copyStock(source, prototype, serializer);
			} catch (error) {
				// A built-in prototype can be attached to a value that lacks its native brand.
				if (!(error instanceof TypeError)) payloadError(path, error);
			}
			if (!target) {
				if (typeof serializer === "function" || typeof source === "function" || brands.isBoxedPrimitive(source)) {
					preparationReads++;
					return snapshotStoredForm(source, serializer, path, detachBuiltIns);
				}
				if (array) {
					const items: unknown[] = [];
					const lengthPath = { key: "length", parent: path };
					const length = proxy ? readPayload(source, "length", lengthPath) : (source as unknown[]).length;
					items.length = length as number;
					target = items;
				} else {
					target = Object.create(prototype === null ? null : Object.prototype);
				}
			}
		}
		copies.set(source, target!);
		if (target instanceof Map) {
			for (const [key, value] of Map.prototype.entries.call(source as Map<unknown, unknown>))
				target.set(yield copy(key), yield copy(value));
		} else if (target instanceof Set) {
			for (const value of Set.prototype.values.call(source as Set<unknown>)) target.add(yield copy(value));
		} else if (target instanceof RegExp) {
			const cursor = { key: "lastIndex", parent: path };
			target.lastIndex = (yield copy((source as RegExp).lastIndex, undefined, cursor)) as number;
		}

		const readsBeforeFields = preparationReads;
		const keys = reflectPayload(path, () => Reflect.ownKeys(source));
		const length = Array.isArray(target) ? target.length : 0;
		const isIndex = (key: PropertyKey): key is string =>
			array && typeof key === "string" && String(Number(key) >>> 0) === key && Number(key) < length;
		function* copyField(key: PropertyKey): NestedWalk<void> {
			const child = { key, parent: path };
			const descriptor = reflectPayload(child, () => entryDataDescriptor(source, key));
			const arrayIndex = isIndex(key);
			const inheritedIndex = subclass && arrayIndex && !descriptor;
			if (!inheritedIndex && (!descriptor || (!descriptor.enumerable && !arrayIndex))) return;
			if (Object.getOwnPropertyDescriptor(target!, key)?.configurable === false) return;
			let raw: unknown;
			if (descriptor && "value" in descriptor && !proxy) raw = descriptor.value;
			else {
				preparationReads++;
				raw = readPayload(source, key, child);
			}
			if (inheritedIndex && raw === undefined) return;
			const copied: unknown = yield copy(raw, undefined, child);
			writeField(target!, key, copied, descriptor?.enumerable ?? true, detachBuiltIns);
		}
		if (subclass) {
			for (let index = 0; index < length; index++) yield copyField(String(index));
		}
		for (const key of keys) {
			if (!subclass || !isIndex(key)) yield copyField(key);
		}
		if (preparationReads !== readsBeforeFields) {
			// A getter can remove a key already read or add one a rebuilt journal object still needs.
			const initial = new Set(keys);
			for (const key of reflectPayload(path, () => Reflect.ownKeys(source))) {
				if (!initial.has(key)) yield copyField(key);
			}
			for (const key of keys) {
				if (!reflectPayload({ key, parent: path }, () => Object.hasOwn(source, key)))
					Reflect.deleteProperty(target!, key);
			}
		}
		return target;
	}
	return runNested(copy(value, target));
}

function writeField(
	target: object,
	key: PropertyKey,
	value: unknown,
	enumerable: boolean,
	detachBuiltIns: boolean,
): void {
	if (
		detachBuiltIns &&
		value !== null &&
		(typeof value === "function" || (typeof value === "object" && !isPlainContainer(value))) &&
		!capturedJournalProjections.has(value)
	) {
		const get = () => snapshotEntryValue(value);
		detachedGetters.set(get, value);
		Object.defineProperty(target, key, { get, configurable: true, enumerable });
	} else {
		Object.defineProperty(target, key, { value, configurable: true, enumerable, writable: true });
	}
}

/** Materialize a detached draft for mutation, structured cloning, or serialization. */
export function snapshotEntryValue<T>(value: T): DetachedValue<T> {
	return copyValue(value, false) as DetachedValue<T>;
}

export function snapshotEntryDraft(entry: readonly SessionEntry[]): SessionEntryDraft[];
export function snapshotEntryDraft(entry: SessionEntry): SessionEntryDraft;
export function snapshotEntryDraft(
	entry: SessionEntry | readonly SessionEntry[],
): SessionEntryDraft | SessionEntryDraft[] {
	return copyValue(entry, false) as SessionEntryDraft | SessionEntryDraft[];
}

/**
 * Prepare plain data without allocating a walker for each property. Unusual
 * descriptors and prototypes take the general walk before any field is kept.
 */
function takePlainPayload(entry: object): boolean {
	if (
		Object.hasOwn(Object.prototype, "toJSON") ||
		Object.hasOwn(Array.prototype, "toJSON") ||
		Object.getPrototypeOf(Array.prototype) !== Object.prototype
	)
		return false;
	const copies = new Map<object, object>();
	const fields: [PropertyKey, object][] = [];
	function visit(source: object, depth: number): object | undefined {
		const root = source === entry;
		const known = copies.get(source);
		if (known) return known;
		if (!depth || brands.isProxy(source) || brands.isBoxedPrimitive(source)) return undefined;
		const prototype: unknown = Object.getPrototypeOf(source);
		const array = Array.isArray(source);
		if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
			return undefined;
		}
		const target: Record<PropertyKey, unknown> = root
			? (entry as Record<PropertyKey, unknown>)
			: array
				? ([] as unknown as Record<PropertyKey, unknown>)
				: Object.create(prototype === null ? null : Object.prototype);
		if (array && !root) target.length = source.length;
		copies.set(source, target);
		for (const key of Reflect.ownKeys(source)) {
			if (array && key === "length") continue;
			const descriptor = Object.getOwnPropertyDescriptor(source, key)!;
			if (
				key === "toJSON" ||
				!Object.hasOwn(descriptor, "value") ||
				!descriptor.enumerable ||
				(root && (!descriptor.configurable || !descriptor.writable))
			) {
				return undefined;
			}
			let value: unknown = descriptor.value;
			if (typeof value === "function") return undefined;
			if (value !== null && typeof value === "object") {
				const owned = visit(value, depth - 1);
				if (!owned) return undefined;
				if (root) fields.push([key, owned]);
				value = owned;
			}
			if (root) continue;
			if (key in target) {
				Object.defineProperty(target, key, { value, configurable: true, enumerable: true, writable: true });
			} else {
				target[key] = value;
			}
		}
		return target;
	}
	if (!visit(entry, 64)) return false;
	for (const [key, value] of fields) (entry as Record<PropertyKey, unknown>)[key] = value;
	return true;
}

/** A freshly constructed entry shell may still contain caller-owned fields. */
export function takeEntryPayload(entry: SessionEntry | SessionEntryDraft): SessionEntryDraft {
	if (takePlainPayload(entry)) return entry as SessionEntryDraft;
	return copyValue(entry, true, entry) as SessionEntryDraft;
}

export const guardsSessionEntries = Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1" && isBunTestRuntime();
const views = guardsSessionEntries ? new WeakMap<object, object>() : undefined;
const backings = guardsSessionEntries ? new WeakMap<object, object>() : undefined;
let guardedAdmissions = 0;

export function guardedEntryAdmissions(): number {
	return guardedAdmissions;
}

function rejectWrite(): never {
	throw new TypeError("Cannot change a stored session entry outside SessionManager");
}

function guardedValue(value: unknown): unknown {
	if (!views || typeof value !== "object" || value === null || !isPlainContainer(value)) return value;
	if (backings?.has(value)) return value;
	const known = views.get(value);
	if (known) return known;
	// A cold store's frozen objects need a separate proxy target so descriptors can expose guarded children.
	const target = Object.isFrozen(value) ? (Array.isArray(value) ? value.slice() : { ...value }) : value;
	const view = new Proxy(target, {
		get(target, key) {
			return guardedValue(Reflect.get(target, key, target));
		},
		getOwnPropertyDescriptor(target, key) {
			const descriptor = Object.getOwnPropertyDescriptor(target, key);
			if (descriptor?.configurable && "value" in descriptor) descriptor.value = guardedValue(descriptor.value);
			return descriptor;
		},
		set: rejectWrite,
		deleteProperty: rejectWrite,
		defineProperty: rejectWrite,
		setPrototypeOf: rejectWrite,
		preventExtensions: rejectWrite,
	});
	views.set(value, view);
	backings?.set(view, value);
	return view;
}

/** Install a fresh or shared entry at the manager's read boundary. Hot production entries are ordinary objects. */
export function guardEntry<T extends SessionEntry>(entry: T): T {
	if (backings && !backings.has(entry) && !views?.has(entry)) guardedAdmissions++;
	return guardedValue(entry) as T;
}

export function guardEntryArray<T extends readonly SessionEntry[]>(entries: T): T {
	return guardedValue(entries) as T;
}

/** Cold storage changes only the representation of a value, keeping the entry handle stable. */
export function entryRepresentation<T extends object>(entry: T): T {
	return (backings?.get(entry) ?? entry) as T;
}

interface EntryFieldWrite {
	readonly target: object;
	readonly key: PropertyKey;
	readonly descriptor: PropertyDescriptor | undefined;
}

/** Prepare a replacement before any stored field changes. */
export function bindEntryField(
	target: object,
	key: PropertyKey,
	descriptor: PropertyDescriptor | undefined,
): EntryFieldWrite {
	const backing = entryRepresentation(target);
	const before = Object.getOwnPropertyDescriptor(backing, key);
	if (before?.configurable === false || (!before && descriptor && !Object.isExtensible(backing))) {
		throw new TypeError(`Cannot edit session entry field ${String(key)}`);
	}
	return { target: backing, key, descriptor };
}

export function prepareEntryField(key: PropertyKey, value: unknown, remove = false): PropertyDescriptor | undefined {
	if (remove) return undefined;
	const field = { [key]: value };
	copyValue(field, true, field);
	return Object.getOwnPropertyDescriptor(field, key);
}

/** Publish a validated batch with no caller code between any of its writes. */
export function applyEntryFields(writes: readonly EntryFieldWrite[]): void {
	for (const { target, key, descriptor } of writes) {
		if (descriptor) Object.defineProperty(target, key, descriptor);
		else Reflect.deleteProperty(target, key);
	}
}
