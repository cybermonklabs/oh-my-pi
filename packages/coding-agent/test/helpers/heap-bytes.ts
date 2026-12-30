/**
 * The bytes of every string and every byte store a JS program can hold, read from the heap itself.
 *
 * The engine's debugging heap snapshot (`generateHeapSnapshotForDebugging` from `bun:jsc`) lists every live
 * cell with its address, and each cell is read through `/proc/self/mem`. The type byte of a cell's header says
 * whether it is a string, an `ArrayBuffer` or `SharedArrayBuffer`, or a view (a typed array of any kind, a
 * `DataView`, a `Buffer`, a subclass of any of these); a prototype object carries a store's class name but not
 * its type, so it is never read. A store is read whole, from its first byte to its current length, however a
 * program holds it: through its own cell, or through any view of it, whether or not a buffer object was ever made
 * for it (a `Buffer` the runtime made has none until one is asked for), as a view keeps its whole store alive
 * and not only the part it shows. A view that has no store object yet holds its bytes itself, and is read
 * through them. Nothing here depends on how a store was made or which view wrote it: one made natively, during
 * a module load, small and then resized or grown, or written through a view of another kind is read like any
 * other.
 *
 * A string is read through its characters, whichever width they are. A substring shares the characters of the
 * string it was cut from and keeps all of them alive, with or without a cell for that string, so it is read as
 * that whole string. A rope is read through the strings it joins, each a cell of its own.
 *
 * The offsets of the fields read are measured when this module loads, from cells it makes itself and finds by
 * their own addresses, so no other value in the heap can move them. A measurement that fails, or a cell of a
 * string's or a store's type whose fields do not read, is reported, never read as empty.
 *
 * What this cannot read: bytes a native object holds outside any string or store cell (a `Blob`'s, a request
 * or response body not yet read, a stream's queue, a native string a native object keeps), and a cell the
 * collector frees between the snapshot and its read.
 */
import * as jsc from "bun:jsc";
import * as fs from "node:fs";

// Bun's type declarations for `bun:jsc` leave these two out, though the module exports both.
const { describe, generateHeapSnapshotForDebugging } = jsc as unknown as {
	describe(value: unknown): string;
	generateHeapSnapshotForDebugging(): unknown;
};

/** Bytes per element of each view kind, by its constructor's name. */
const VIEW_ELEMENT_BYTES: Record<string, number> = {
	Int8Array: 1,
	Uint8Array: 1,
	Uint8ClampedArray: 1,
	Int16Array: 2,
	Uint16Array: 2,
	Float16Array: 2,
	Int32Array: 4,
	Uint32Array: 4,
	Float32Array: 4,
	Float64Array: 8,
	BigInt64Array: 8,
	BigUint64Array: 8,
	DataView: 1,
};
/** A store or string longer than this is a misread field: it is reported unread. */
const MAX_BYTES = 1 << 30;
const CHUNK_BYTES = 1 << 20;
/** Bytes read again at the start of the next chunk, so a mark across two chunks is read whole. */
const OVERLAP_BYTES = 128;
/** The fields of the debugging snapshot's nodes: id, size, class, flags, label, cell address, wrapped address. */
const NODE_FIELDS = 7;
const NODE_CLASS = 2;
const NODE_CELL = 5;

const mem = (() => {
	try {
		return fs.openSync("/proc/self/mem", "r");
	} catch {
		return undefined;
	}
})();
const header = Buffer.alloc(16);
const scratch = Buffer.alloc(64);
const chunk = Buffer.alloc(CHUNK_BYTES + OVERLAP_BYTES);

function addressOf(value: object): number | undefined {
	const match = /0x[0-9a-f]+/.exec(describe(value));
	return match ? Number.parseInt(match[0], 16) : undefined;
}

function readAt(target: Buffer, length: number, at: number): boolean {
	if (mem === undefined || !(at > 0)) return false;
	try {
		return fs.readSync(mem, target, 0, length, at) === length;
	} catch {
		return false;
	}
}

function word(at: number, bytes: 4 | 8 = 8): number | undefined {
	if (!readAt(scratch, bytes, at)) return undefined;
	if (bytes === 4) return scratch.readUInt32LE(0);
	const value = scratch.readBigUInt64LE(0);
	return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
}

function isPointer(value: number | undefined): value is number {
	return value !== undefined && value > 0x10000 && value < 2 ** 48;
}

function isCellPointer(value: number | undefined): value is number {
	return isPointer(value) && value % 8 === 0;
}

function holds(at: number, expected: Buffer): boolean {
	const seen = Buffer.alloc(expected.length);
	return readAt(seen, expected.length, at) && seen.equals(expected);
}

function typeOf(cell: number): number | undefined {
	return readAt(scratch, 8, cell) ? scratch[5] : undefined;
}

function calibrationBytes(tag: string, length: number): Buffer {
	const out = Buffer.alloc(length);
	for (let at = 0; at < length; at++) out[at] = (tag.charCodeAt(at % tag.length) + at * 7) & 0xff;
	return out;
}

/** The first field of `cell` from `from` to `to` that `matches`. */
function fieldOf(cell: number, from: number, to: number, matches: (value: number | undefined) => boolean): number {
	for (let at = from; at < to; at += 8) if (matches(word(cell + at))) return at;
	return -1;
}

/** Where the fields of each kind of cell are, measured on cells of this module's own. */
export interface Layout {
	/** The type byte of each kind of store's cell: 0 for a buffer, else a view's bytes per element. */
	storeTypes: Map<number, number>;
	/** The type byte of a `DataView`'s cell, which holds its store object in a field of its own. */
	dataViewType: number;
	stringType: number;
	/** A view's first byte and its length in elements: 0 for one that follows its store's length. */
	viewData: number;
	viewLength: number;
	/** The field of a typed array that holds what it keeps beside its elements, and in that its store object. */
	viewButterfly: number;
	butterflyStore: number;
	/** The field of a `DataView` that holds its store object. */
	dataViewStore: number;
	/** The field of a buffer's cell that holds its store object. */
	bufferStore: number;
	/** A store object's first byte, its length, and what a shared one shares. */
	storeData: number;
	storeBytes: number;
	storeShared: number;
	/** The current length of what a shared store shares: a growable one's grows there alone. */
	sharedBytes: number;
	stringImpl: number;
	implLength: number;
	implData: number;
	implFlags: number;
	implEightBit: number;
	/** The bits of the flags that say who owns a string's characters, and their value for a substring's. */
	implOwnership: number;
	implSubstring: number;
	/** The field of a substring's impl that points at the impl whose characters it shares. */
	implBase: number;
	/** The cells of this module's own buffers, which no reading reads. */
	ownCells: Set<number>;
}

type StoreLayout = Pick<
	Layout,
	| "viewData"
	| "viewLength"
	| "viewButterfly"
	| "butterflyStore"
	| "dataViewStore"
	| "bufferStore"
	| "storeData"
	| "storeBytes"
	| "storeShared"
	| "sharedBytes"
>;

function measureStores(): StoreLayout | string {
	// A buffer: the field that points at its store object, and in that its first byte and its length.
	const bufferBytes = calibrationBytes("buffer calibration", 70_001);
	const buffer = new ArrayBuffer(70_001);
	new Uint8Array(buffer).set(bufferBytes);
	const bufferCell = addressOf(buffer);
	if (bufferCell === undefined) return "a buffer has no address";
	let bufferStore = -1;
	let storeData = -1;
	let storeBytes = -1;
	for (let at = 8; at < 96 && bufferStore < 0; at += 8) {
		const store = word(bufferCell + at);
		if (!isCellPointer(store)) continue;
		const data = fieldOf(store, 0, 160, value => isPointer(value) && holds(value, bufferBytes.subarray(0, 32)));
		const bytes = fieldOf(store, 0, 160, value => value === 70_001);
		if (data >= 0 && bytes >= 0) [bufferStore, storeData, storeBytes] = [at, data, bytes];
	}
	if (bufferStore < 0) return "a buffer's store was not found";
	const store = word(bufferCell + bufferStore) ?? 0;
	// A growable shared buffer keeps its current length in what it shares, which a fixed buffer has none of.
	const growable = new SharedArrayBuffer(16, { maxByteLength: 200_000 });
	growable.grow(70_013);
	const growableStore = word((addressOf(growable) ?? 0) + bufferStore);
	if (!isCellPointer(growableStore)) return "a shared buffer's store was not found";
	let storeShared = -1;
	let sharedBytes = -1;
	for (let at = 0; at < 160 && storeShared < 0; at += 8) {
		const shared = word(growableStore + at);
		if (!isCellPointer(shared) || word(store + at) !== 0) continue;
		const bytes = fieldOf(shared, 0, 128, value => value === 70_013);
		if (bytes >= 0) [storeShared, sharedBytes] = [at, bytes];
	}
	if (storeShared < 0) return "a growable shared buffer's length was not found";
	// A view: its first byte and its length in elements, and where it keeps its store object.
	const viewBytes = calibrationBytes("view calibration", 4_099 * 8);
	const view = new Float64Array(new ArrayBuffer(4_099 * 8));
	new Uint8Array(view.buffer).set(viewBytes);
	const viewCell = addressOf(view);
	const viewStore = word((addressOf(view.buffer) ?? 0) + bufferStore);
	if (viewCell === undefined || !isCellPointer(viewStore)) return "a view has no address";
	const viewData = fieldOf(viewCell, 8, 96, value => isPointer(value) && holds(value, viewBytes.subarray(0, 32)));
	const viewLength = fieldOf(viewCell, 8, 96, value => value === 4_099);
	if (viewData < 0 || viewLength < 0) return "a view's data or length field was not found";
	let viewButterfly = -1;
	let butterflyStore = 0;
	for (let at = 8; at < 64 && viewButterfly < 0; at += 8) {
		const butterfly = word(viewCell + at);
		if (!isCellPointer(butterfly)) continue;
		for (const offset of [-8, -16, 0, 8]) {
			if (word(butterfly + offset) !== viewStore) continue;
			[viewButterfly, butterflyStore] = [at, offset];
			break;
		}
	}
	if (viewButterfly < 0) return "a typed array's store was not found";
	const dataView = new DataView(new ArrayBuffer(4_111));
	const dataViewCell = addressOf(dataView);
	const dataViewTarget = word((addressOf(dataView.buffer) ?? 0) + bufferStore);
	if (dataViewCell === undefined || !isCellPointer(dataViewTarget)) return "a DataView has no address";
	const dataViewStore = fieldOf(dataViewCell, 8, 128, value => value === dataViewTarget);
	if (dataViewStore < 0) return "a DataView's store was not found";
	return {
		viewData,
		viewLength,
		viewButterfly,
		butterflyStore,
		dataViewStore,
		bufferStore,
		storeData,
		storeBytes,
		storeShared,
		sharedBytes,
	};
}

type StringLayout = Pick<
	Layout,
	| "stringType"
	| "stringImpl"
	| "implLength"
	| "implData"
	| "implFlags"
	| "implEightBit"
	| "implOwnership"
	| "implSubstring"
	| "implBase"
>;

function measureStrings(): StringLayout | string {
	// A string is found through an object that holds it: no string has an address of its own to ask for.
	const strings = [
		{ text: Buffer.from(`narrow calibration ${"n".repeat(5_003)}`, "latin1").toString("latin1"), eight: true },
		{ text: Buffer.from(`second narrow ${"m".repeat(70_011)}`, "latin1").toString("latin1"), eight: true },
		{ text: Buffer.from(`wide calibration ${"w".repeat(4_001)}\u4e2d`, "utf16le").toString("utf16le"), eight: false },
		{ text: Buffer.from(`second wide ${"v".repeat(3_007)}\u4e2e`, "utf16le").toString("utf16le"), eight: false },
	];
	const impls: Array<{ impl: number; length: number; eight: boolean; head: Buffer }> = [];
	let stringType = -1;
	let stringImpl = -1;
	let holderSlot = -1;
	for (const { text, eight } of strings) {
		const holder = { text };
		const holderCell = addressOf(holder);
		if (holderCell === undefined) return "a string's holder has no address";
		const head = Buffer.from(text.slice(0, 16), eight ? "latin1" : "utf16le");
		let found = false;
		for (let at = 8; at < 64 && !found; at += 8) {
			const cell = word(holderCell + at);
			if (!isCellPointer(cell)) continue;
			for (let field = 8; field < 32 && !found; field += 8) {
				const impl = word(cell + field);
				if (!isCellPointer(impl) || fieldOf(impl, 0, 32, value => isPointer(value) && holds(value, head)) < 0) {
					continue;
				}
				const type = typeOf(cell);
				if (type === undefined || (stringType >= 0 && type !== stringType)) return "strings disagree on their type";
				if (stringImpl >= 0 && field !== stringImpl) return "strings disagree on their impl field";
				if (holderSlot >= 0 && at !== holderSlot) return "holders disagree on their first slot";
				[stringType, stringImpl, holderSlot] = [type, field, at];
				impls.push({ impl, length: text.length, eight, head });
				found = true;
			}
		}
		if (!found) return "a string's characters were not found";
	}
	let implLength = -1;
	for (let at = 0; at < 32 && implLength < 0; at += 4) {
		if (impls.every(({ impl, length }) => word(impl + at, 4) === length)) implLength = at;
	}
	const implData = findImplData(impls);
	if (implLength < 0 || implData < 0) return "a string's length or characters field was not found";
	let implFlags = -1;
	let implEightBit = -1;
	for (let at = 0; at < 32 && implFlags < 0; at += 4) {
		// The length and the characters' pointer are fields of their own: a bit of a length can split the
		// samples as the width does, by chance.
		if (at === implLength || (at >= implData && at < implData + 8)) continue;
		const values = impls.map(({ impl }) => word(impl + at, 4));
		if (values.some(value => value === undefined)) continue;
		for (let bit = 0; bit < 32; bit++) {
			const mask = 1 << bit;
			if (impls.every(({ eight }, index) => ((values[index]! & mask) !== 0) === eight)) {
				[implFlags, implEightBit] = [at, mask];
				break;
			}
		}
	}
	if (implFlags < 0) return "a string's width flag was not found";
	// A substring shares the characters of the string it was cut from, and keeps all of them: its own impl
	// points at that string's, which may have no cell left. Cut one and have the engine resolve it.
	const whole = Buffer.from(`substring calibration ${"s".repeat(9_011)}`, "latin1").toString("latin1");
	const cut = { text: whole.slice(2_003, 2_403) };
	/s{3}/.test(cut.text);
	const wholeCell = word((addressOf({ text: whole }) ?? 0) + holderSlot);
	const cutCell = word((addressOf(cut) ?? 0) + holderSlot);
	const wholeImpl = isCellPointer(wholeCell) ? word(wholeCell + stringImpl) : undefined;
	const cutImpl = isCellPointer(cutCell) ? word(cutCell + stringImpl) : undefined;
	if (!isCellPointer(wholeImpl) || !isCellPointer(cutImpl)) return "a substring did not resolve";
	const implOwnership = 3;
	const implSubstring = (word(cutImpl + implFlags, 4) ?? 0) & implOwnership;
	if (implSubstring === ((word(wholeImpl + implFlags, 4) ?? 0) & implOwnership)) {
		return "a substring's ownership bits were not told apart";
	}
	const implBase = fieldOf(cutImpl, 16, 64, value => value === wholeImpl);
	if (implBase < 0) return "a substring's base was not found";
	return {
		stringType,
		stringImpl,
		implLength,
		implData,
		implFlags,
		implEightBit,
		implOwnership,
		implSubstring,
		implBase,
	};
}

function findImplData(impls: ReadonlyArray<{ impl: number; head: Buffer }>): number {
	for (let at = 0; at < 32; at += 8) {
		if (impls.every(({ impl, head }) => holds(word(impl + at) ?? 0, head))) return at;
	}
	return -1;
}

function measure(): Layout | string {
	if (mem === undefined) return "/proc/self/mem does not open";
	const ownCells = new Set<number>();
	for (const own of [header, scratch, chunk]) {
		const cell = addressOf(own);
		if (cell === undefined) return "a buffer of this module's own has no address";
		ownCells.add(cell);
	}
	const stores = measureStores();
	if (typeof stores === "string") return stores;
	const strings = measureStrings();
	if (typeof strings === "string") return strings;
	// The type byte of each kind of store, from one cell of each.
	const storeTypes = new Map<number, number>();
	const kinds: Array<[object, number]> = [
		[new ArrayBuffer(8), 0],
		[new SharedArrayBuffer(8), 0],
	];
	let dataView: DataView | undefined;
	for (const [name, element] of Object.entries(VIEW_ELEMENT_BYTES)) {
		const make = (globalThis as Record<string, unknown>)[name];
		if (typeof make !== "function") continue;
		if (name === "DataView") {
			dataView = new DataView(new ArrayBuffer(8));
			kinds.push([dataView, element]);
		} else {
			kinds.push([new (make as new (length: number) => object)(8), element]);
		}
	}
	for (const [made, element] of kinds) {
		const cell = addressOf(made);
		const type = cell === undefined ? undefined : typeOf(cell);
		if (type === undefined) return `the type of a ${made.constructor.name} was not read`;
		const known = storeTypes.get(type);
		if (known !== undefined && known !== element) return `two kinds of store share type ${type}`;
		storeTypes.set(type, element);
	}
	const dataViewCell = dataView === undefined ? undefined : addressOf(dataView);
	const dataViewType = dataViewCell === undefined ? undefined : typeOf(dataViewCell);
	if (dataViewType === undefined) return "a DataView's type was not read";
	if (storeTypes.has(strings.stringType)) return "a string shares its type with a store";
	return { ...stores, ...strings, storeTypes, dataViewType, ownCells };
}

/** The measured layout, or why it could not be measured: then every reading reports itself unread. */
export const layout: Layout | string = measure();

/** How a run's characters are laid out: one byte each, two (UTF-16), or either, for a store of bytes. */
export type Encoding = "latin1" | "utf16" | "either";

/** What a reading looks for in a run of bytes: each mark it finds there, by name. */
export type Finder = (bytes: Buffer, length: number, encoding: Encoding) => Iterable<string>;

export interface HeapHit {
	/** `string`, or the class the snapshot names the first cell of the store it read by. */
	kind: string;
	/** Characters of a string, bytes of a store. */
	length: number;
	found: string[];
}

export interface HeapReading {
	strings: HeapHit[];
	stores: HeapHit[];
	/** Cells of a string's or a store's type whose fields did not read, each by what it is. */
	unread: string[];
	/** Strings and stores read, each counted once. */
	stringsRead: number;
	storesRead: number;
}

function readRun(data: number, bytes: number, encoding: Encoding, find: Finder): Set<string> | undefined {
	const found = new Set<string>();
	try {
		for (let at = 0; at < bytes; at += CHUNK_BYTES) {
			const length = Math.min(CHUNK_BYTES + OVERLAP_BYTES, bytes - at);
			if (!readAt(chunk, length, data + at)) return undefined;
			for (const mark of find(chunk, length, encoding)) found.add(mark);
		}
		return found;
	} finally {
		chunk.fill(0);
	}
}

/** A store's first byte and current length, read from its store object. */
function storeRange(at: Layout, store: number): { data: number; bytes: number } | undefined {
	const data = word(store + at.storeData);
	const shared = word(store + at.storeShared);
	const bytes = shared ? word(shared + at.sharedBytes) : word(store + at.storeBytes);
	if (data === undefined || bytes === undefined || shared === undefined) return undefined;
	return { data, bytes };
}

/**
 * Reads every string and every byte store of the heap for `find`. A store read through several cells (its
 * buffer's and its views') is read once, as is a string several cells share.
 */
export function readHeapBytes(find: Finder): HeapReading {
	const reading: HeapReading = { strings: [], stores: [], unread: [], stringsRead: 0, storesRead: 0 };
	if (typeof layout === "string") {
		reading.unread.push(`no layout: ${layout}`);
		return reading;
	}
	const at = layout;
	const snapshot = generateHeapSnapshotForDebugging() as unknown as {
		nodes: Array<number | string>;
		nodeClassNames: string[];
	};
	const seen = new Set<string>();
	const read = (hits: HeapHit[], kind: string, data: number, bytes: number, length: number, encoding: Encoding) => {
		const key = `${data}:${bytes}`;
		if (seen.has(key)) return;
		seen.add(key);
		if (encoding === "either") reading.storesRead++;
		else reading.stringsRead++;
		if (bytes === 0) return;
		const found = readRun(data, bytes, encoding, find);
		if (!found) reading.unread.push(`${kind} of ${bytes} bytes`);
		else if (found.size > 0) hits.push({ kind, length, found: [...found].sort() });
	};
	for (let offset = 0; offset < snapshot.nodes.length; offset += NODE_FIELDS) {
		const cell = Number.parseInt(String(snapshot.nodes[offset + NODE_CELL]), 16);
		if (!(cell > 0) || at.ownCells.has(cell) || !readAt(header, 16, cell)) continue;
		const type = header[5]!;
		if (type === at.stringType) {
			const fiber = header.readBigUInt64LE(8);
			// A rope keeps its strings behind a pointer tagged in its low bit: each is a cell of its own.
			if ((fiber & 1n) !== 0n) continue;
			let impl = Number(fiber);
			const own = word(impl + at.implFlags, 4);
			if (own !== undefined && (own & at.implOwnership) === at.implSubstring) impl = word(impl + at.implBase) ?? 0;
			const length = word(impl + at.implLength, 4);
			const data = word(impl + at.implData);
			const flags = word(impl + at.implFlags, 4);
			if (length === 0) continue;
			if (length === undefined || flags === undefined || length > MAX_BYTES || !isPointer(data)) {
				reading.unread.push("string fields");
				continue;
			}
			const wide = (flags & at.implEightBit) === 0;
			read(reading.strings, "string", data, wide ? length * 2 : length, length, wide ? "utf16" : "latin1");
			continue;
		}
		const element = at.storeTypes.get(type);
		if (element === undefined) continue;
		const kind = snapshot.nodeClassNames[snapshot.nodes[offset + NODE_CLASS] as number] ?? "?";
		let store: number | undefined;
		if (element === 0) store = word(cell + at.bufferStore);
		else if (type === at.dataViewType) store = word(cell + at.dataViewStore);
		else {
			const butterfly = word(cell + at.viewButterfly);
			store = butterfly ? word(butterfly + at.butterflyStore) : 0;
		}
		if (store === undefined) {
			reading.unread.push(`${kind} fields`);
			continue;
		}
		if (store !== 0) {
			const range = storeRange(at, store);
			if (!range || range.bytes > MAX_BYTES || (range.bytes > 0 && !isPointer(range.data))) {
				reading.unread.push(`${kind} store fields`);
				continue;
			}
			if (range.data !== 0) read(reading.stores, kind, range.data, range.bytes, range.bytes, "either");
			continue;
		}
		// A typed array with no store object yet holds its elements itself; a view that follows its store's
		// length has a store object, so a length of 0 here is an empty view.
		const data = word(cell + at.viewData);
		const length = word(cell + at.viewLength);
		if (data === undefined || length === undefined || length * element > MAX_BYTES) {
			reading.unread.push(`${kind} fields`);
			continue;
		}
		if (length > 0 && !isPointer(data)) {
			reading.unread.push(`${kind} data`);
			continue;
		}
		if (length > 0) read(reading.stores, kind, data, length * element, length * element, "either");
	}
	return reading;
}
