/**
 * The characters of every string cell and every property name an object's shape keeps, and the bytes of every
 * byte store, read from the heap itself.
 *
 * The engine's debugging heap snapshot (`generateHeapSnapshotForDebugging` from `bun:jsc`) lists every live
 * cell with its address and class, and each cell is read through `/proc/self/mem`. The type byte of a cell's
 * header says whether it is a string, an object's shape (a `Structure`), an `ArrayBuffer` or
 * `SharedArrayBuffer`, or a view (a typed array of any kind, a `DataView`, a `Buffer`, a subclass of any of
 * these); a property table's cell shares its type with other cells, so the snapshot's class names it. A
 * prototype object carries a store's class name but not its type, so it is never read.
 *
 * A store is read whole, from its first byte to its current length, however a program holds it: through its
 * own cell, or through any view of it, whether or not a buffer object was ever made for it (a `Buffer` the
 * runtime made has none until one is asked for), as a view keeps its whole store alive and not only the part it
 * shows. A typed array's mode, a field of its own, says whether it holds its elements itself (a small one, or a
 * large one no buffer object was made for) or keeps a store object, so a view with named properties, whose
 * object storage has no slot for a store, is read through its own elements. Nothing here depends on how a store
 * was made or which view wrote it: one made natively, during a module load, small and then resized or grown, or
 * written through a view of another kind is read like any other.
 *
 * A string is read through its characters, whichever width they are. A substring shares the characters of the
 * string it was cut from and keeps all of them alive, with or without a cell for that string, so it is read as
 * that whole string. A rope (strings joined and not yet flattened) keeps the strings it joins, each a cell of its
 * own and read as one, and is read across each of its joins: {@link JOIN_CHARS} characters each side, more than
 * any mark a finder looks for, so a mark that only the joined string holds whole is found. A substring that is
 * still a rope is a range of the string it was cut from, which is a cell of its own.
 *
 * A property name is an atom string, which no string cell need hold once the string it was made from is gone: an
 * object's shape names the property it added, and a property table (a dictionary's, or one a shape built) keeps
 * every key it holds. Each is read through its characters like a string's.
 *
 * The offsets of the fields read, and the values a mode or a flag takes, are measured when this module loads,
 * from cells it makes itself and finds by their own addresses, so no other value in the heap can move them. A
 * measurement that fails, or a cell whose fields do not read, is reported, never read as empty; a cell whose
 * fields do not read and that a second snapshot no longer lists died before the reading reached it, and is
 * counted apart. A property table's cell is read whole in one read and must carry the shape every live table
 * carries: a shape drops its table each time the collector runs, and the freed cell, or the whole block it was
 * in, can be taken by another cell, so a cell the snapshot listed that holds no live table when read is read
 * again after a second snapshot. One that snapshot lists as a table died if its shape is cleared, as the
 * collector clears each cell it frees, and is counted apart; one with any other shape is reported. The module
 * keeps a shape's name and a property table's key of its own and joins a rope of its own for each reading, and
 * a reading that did not read each of them reports it: the paths that read those forms cannot go blind without
 * saying so.
 *
 * What this cannot read: characters no string cell, shape or property table holds (a function's or a module's
 * source text, which the engine's source provider keeps and the snapshot does not show; the names compiled code
 * or a scope keeps; a native string a native object keeps), and bytes a native object holds outside any store
 * cell (a `Blob`'s, a request or response body not yet read, a stream's queue).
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
/** Characters read on each side of a rope's join: a mark across the join is read whole. */
const JOIN_CHARS = 64;
/** The strings one walk to a join's characters may visit; a deeper rope is reported unread. */
const JOIN_STEPS = 10_000;
/** A property table larger than this is a misread field: it is reported unread. */
const MAX_TABLE_INDEX = 1 << 24;
/** The fields of the debugging snapshot's nodes: id, size, class, flags, label, cell address, wrapped address. */
const NODE_FIELDS = 7;
const NODE_CLASS = 2;
const NODE_CELL = 5;
/** The snapshot's class of a property table's cell, whose type byte other cells share. */
const PROPERTY_TABLE_CLASS = "PropertyTable";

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
const joinBytes = Buffer.alloc(4 * JOIN_CHARS);
/** A property table's cell, read whole in one read so its fields are of one table. */
const tableCell = Buffer.alloc(64);

function addressOf(value: object): number | undefined {
	const match = /0x[0-9a-f]+/.exec(describe(value));
	return match ? Number.parseInt(match[0], 16) : undefined;
}

/** The address of `value`'s shape, which `describe` names after the value's own. */
function shapeOf(value: object): number | undefined {
	const match = /Structure (0x[0-9a-f]+)/.exec(describe(value));
	return match ? Number.parseInt(match[1]!, 16) : undefined;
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

/** The 48 bits at `at`: a pointer the engine packs beside other bits, or keeps unaligned. */
function pointer48(at: number): number | undefined {
	return readAt(scratch, 6, at) ? scratch.readUIntLE(0, 6) : undefined;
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

/** One flat string of `text`'s characters, one byte each, sharing nothing with any other string. */
function flatText(text: string): string {
	return Buffer.from(text, "latin1").toString("latin1");
}

/** The first field of `cell` from `from` to `to` that `matches`. */
function fieldOf(cell: number, from: number, to: number, matches: (value: number | undefined) => boolean): number {
	for (let at = from; at < to; at += 8) if (matches(word(cell + at))) return at;
	return -1;
}

/** The first offset from `from` to `to`, in steps of `step`, where every one of `checks` holds. */
function offsetWhere(from: number, to: number, step: number, checks: ReadonlyArray<(at: number) => boolean>): number {
	for (let at = from; at < to; at += step) if (checks.every(check => check(at))) return at;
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
	/** The byte of a typed array that says where its elements are, and its values: held by the view, or in a store. */
	viewMode: number;
	ownElementModes: Set<number>;
	storeModes: Set<number>;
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
	/** The slot of an object of one property that holds it, by which a string's cell is found. */
	holderSlot: number;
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
	/**
	 * The bits a rope's cell sets in the low bits of the field a flat string holds its impl in: that it is a
	 * rope, and that it is a substring of another string (whose cell is then its second fiber, and its offset
	 * its third). The rest of that field is its first fiber's cell.
	 */
	ropeFlag: number;
	ropeSubstring: number;
	ropeFlagBits: number;
	ropeLength: number;
	ropeFiber1: number;
	ropeFiber2: number;
	/** The type byte of an object's shape, and its field that holds the name of the property it added. */
	structureType: number;
	structureName: number;
	/** A property table's index size, its index and entries, its key count and its deleted entries. */
	tableIndexSize: number;
	tableVector: number;
	tableKeyCount: number;
	tableDeletedCount: number;
	/** The shape every live property table's cell carries in its first 4 bytes. */
	tableStructure: number;
	/** Bytes of an index slot and of an entry, by the low bits of the table's index pointer. */
	tableForms: Map<number, { indexBytes: number; entryBytes: number }>;
	/** The cells of this module's own buffers, which no reading reads. */
	ownCells: Set<number>;
	/** This module's own shape name and property table key, which every reading must read. */
	ownName: number;
	ownTableKey: number;
}

/** What this module keeps alive for its own readings: an object of one property and a dictionary. */
const ownValues: unknown[] = [];
/**
 * The strings each reading joins into a rope of its own, which it must read: a rope this module made once could
 * be flattened before a reading by anything that reads its characters (a V8-format heap snapshot does).
 */
const ropeWitnessParts: string[] = [];
/** Holds the rope a reading joins of {@link ropeWitnessParts} while that reading runs. */
const readingRope = { text: "" };

type StoreLayout = Pick<
	Layout,
	| "viewData"
	| "viewLength"
	| "viewMode"
	| "ownElementModes"
	| "storeModes"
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
	const modes = measureViewModes([viewButterfly, viewData, viewLength]);
	if (typeof modes === "string") return modes;
	const dataView = new DataView(new ArrayBuffer(4_111));
	const dataViewCell = addressOf(dataView);
	const dataViewTarget = word((addressOf(dataView.buffer) ?? 0) + bufferStore);
	if (dataViewCell === undefined || !isCellPointer(dataViewTarget)) return "a DataView has no address";
	const dataViewStore = fieldOf(dataViewCell, 8, 128, value => value === dataViewTarget);
	if (dataViewStore < 0) return "a DataView's store was not found";
	return {
		viewData,
		viewLength,
		...modes,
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

/**
 * The byte of a typed array's cell that says where its elements are, from typed arrays of each kind: held by the
 * view (small ones, and ones past the size the engine keeps among cells, each with and without a named
 * property), or in a store object (over a buffer, a resizable one, a growable shared one, with and without a
 * length of its own). It is the byte equal within each kind whose values for the two sets share none, outside
 * the fields `known` (the butterfly, the elements' pointer and the length), whose bytes can agree within a kind
 * whose views were made together.
 */
function measureViewModes(
	known: readonly number[],
): Pick<Layout, "viewMode" | "ownElementModes" | "storeModes"> | string {
	const named = <T extends object>(view: T): T => Object.assign(view, { calibration: true });
	const apart: unknown[] = [];
	const later = <T>(make: () => T): T => {
		apart.push(new ArrayBuffer(70_000), { apart: true });
		return make();
	};
	const ownKinds: object[][] = [
		[new Uint8Array(16), later(() => new Float64Array(2)), later(() => named(new Int32Array(100)))],
		[new Uint8Array(4_099), later(() => named(new Uint16Array(3_001)))],
	];
	const storeKinds: object[][] = [
		[
			new Uint8Array(new ArrayBuffer(16)),
			later(() => named(new Float32Array(new ArrayBuffer(64)))),
			later(() => new Uint8Array(new SharedArrayBuffer(16))),
		],
		[new Uint8Array(new ArrayBuffer(16, { maxByteLength: 64 }), 0, 8)],
		[new Uint8Array(new ArrayBuffer(16, { maxByteLength: 64 }))],
		[new Uint8Array(new SharedArrayBuffer(16, { maxByteLength: 64 }), 0, 8)],
		[new Uint8Array(new SharedArrayBuffer(16, { maxByteLength: 64 }))],
	];
	const cells = (kinds: object[][]): number[][] => kinds.map(kind => kind.map(view => addressOf(view) ?? 0));
	const ownCells = cells(ownKinds);
	const storeCells = cells(storeKinds);
	const valuesAt = (kinds: number[][], at: number): Array<number | undefined> =>
		kinds.map(kind => {
			const bytes = kind.map(cell => (readAt(scratch, 1, cell + at) ? scratch[0] : undefined));
			return bytes.every(value => value !== undefined && value === bytes[0]) ? bytes[0] : undefined;
		});
	for (let at = 8; at < 96; at++) {
		if (known.some(field => at >= field && at < field + 8)) continue;
		const own = valuesAt(ownCells, at);
		const stores = valuesAt(storeCells, at);
		if (own.includes(undefined) || stores.includes(undefined)) continue;
		const ownElementModes = new Set(own as number[]);
		const storeModes = new Set(stores as number[]);
		if ([...storeModes].some(mode => ownElementModes.has(mode))) continue;
		return { viewMode: at, ownElementModes, storeModes };
	}
	return "a typed array's mode was not found";
}

type StringLayout = Pick<
	Layout,
	| "stringType"
	| "holderSlot"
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
		{ text: flatText(`narrow calibration ${"n".repeat(5_003)}`), eight: true },
		{ text: flatText(`second narrow ${"m".repeat(70_011)}`), eight: true },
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
	const whole = flatText(`substring calibration ${"s".repeat(9_011)}`);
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
		holderSlot,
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

/** The cell of the string an object of one property holds there. */
function stringCellOf(strings: StringLayout, text: string): number | undefined {
	const cell = word((addressOf({ text }) ?? 0) + strings.holderSlot);
	return isCellPointer(cell) ? cell : undefined;
}

/** The impl of a flat string, by its cell. */
function implOf(strings: StringLayout, text: string): number | undefined {
	const cell = stringCellOf(strings, text);
	const impl = cell === undefined ? undefined : word(cell + strings.stringImpl);
	return isCellPointer(impl) ? impl : undefined;
}

type RopeLayout = Pick<
	Layout,
	"ropeFlag" | "ropeSubstring" | "ropeFlagBits" | "ropeLength" | "ropeFiber1" | "ropeFiber2"
>;

/**
 * A rope's fields, from ropes of two and three narrow strings, of a narrow and a wide one, and a substring not
 * yet resolved: the flag bits beside the first fiber, the length, and the second and third fibers, each a
 * pointer of 48 bits packed beside the other fields. The three strings of the rope of three stay this module's
 * own, joined again for each reading.
 */
function measureRopes(strings: StringLayout): RopeLayout | string {
	const first = flatText(`rope calibration first ${"f".repeat(301)}`);
	const second = flatText(`rope calibration second ${"g".repeat(293)}`);
	const third = flatText(`rope calibration third ${"h".repeat(97)}`);
	const wide = Buffer.from(`rope calibration wide ${"i".repeat(89)}\u4e2f`, "utf16le").toString("utf16le");
	const base = flatText(`rope calibration base ${"b".repeat(5_003)}`);
	const pair = first.concat(second);
	const triple = first.concat(second, third);
	const mixed = first.concat(wide);
	const cut = base.substring(101, 2_101);
	const [firstCell, secondCell, thirdCell, baseCell, pairCell, tripleCell, mixedCell, cutCell] = [
		first,
		second,
		third,
		base,
		pair,
		triple,
		mixed,
		cut,
	].map(text => stringCellOf(strings, text));
	ropeWitnessParts.push(first, second, third);
	if ([firstCell, secondCell, thirdCell, baseCell, pairCell, tripleCell, mixedCell, cutCell].includes(undefined)) {
		return "a rope's cell was not found";
	}
	const fiber = (cell: number | undefined): number => word((cell ?? 0) + strings.stringImpl) ?? 0;
	const narrowFlags = fiber(pairCell) - firstCell!;
	const wideFlags = fiber(mixedCell) - firstCell!;
	const cutFlags = fiber(cutCell) % 16;
	if (narrowFlags < 0 || narrowFlags >= 16 || wideFlags < 0 || wideFlags >= 16) {
		return "a rope's first fiber was not found";
	}
	const ropeFlag = narrowFlags & wideFlags;
	const ropeFlagBits = narrowFlags | wideFlags | cutFlags;
	const ropeSubstring = cutFlags & ~(narrowFlags | wideFlags);
	const singleBit = (bits: number): boolean => bits > 0 && (bits & (bits - 1)) === 0;
	if (!singleBit(ropeFlag) || !singleBit(ropeSubstring)) return "a rope's flags were not told apart";
	if (((fiber(firstCell) % 16) & ropeFlag) !== 0 || fiber(tripleCell) - (fiber(tripleCell) % 16) !== firstCell) {
		return "a rope's first fiber was not found";
	}
	const ropeLength = offsetWhere(strings.stringImpl + 8, 64, 4, [
		at => word(pairCell! + at, 4) === pair.length,
		at => word(tripleCell! + at, 4) === triple.length,
		at => word(mixedCell! + at, 4) === mixed.length,
		at => word(cutCell! + at, 4) === cut.length,
	]);
	const ropeFiber1 = offsetWhere(strings.stringImpl + 8, 64, 2, [
		at => pointer48(pairCell! + at) === secondCell,
		at => pointer48(tripleCell! + at) === secondCell,
		at => pointer48(cutCell! + at) === baseCell,
	]);
	const ropeFiber2 = offsetWhere(strings.stringImpl + 8, 64, 2, [
		at => pointer48(tripleCell! + at) === thirdCell,
		at => pointer48(pairCell! + at) === 0,
		at => pointer48(cutCell! + at) === 101,
	]);
	if (ropeLength < 0 || ropeFiber1 < 0 || ropeFiber2 < 0) return "a rope's length or fibers were not found";
	return { ropeFlag, ropeSubstring, ropeFlagBits, ropeLength, ropeFiber1, ropeFiber2 };
}

type NameLayout = Pick<
	Layout,
	| "structureType"
	| "structureName"
	| "tableIndexSize"
	| "tableVector"
	| "tableKeyCount"
	| "tableDeletedCount"
	| "tableStructure"
	| "tableForms"
	| "ownName"
	| "ownTableKey"
>;

/**
 * Where an object's shape names the property it added, from two objects each given one property, and a property
 * table's fields and both forms of its entries, from two objects a first property was deleted from, read before
 * the collector runs: one of 70 keys and one of 300, past what an index of one byte can hold. The first object
 * and a dictionary made by deleting many keys stay this module's own.
 */
function measureNames(strings: StringLayout): NameLayout | string {
	// Two objects, each given one property: one made empty, one made with a property of its own. A field of the
	// shape can hold the name of the one property an object was made empty and given: the field the two agree on
	// is the name of the property each added.
	const nameText = flatText(`property name calibration ${"p".repeat(3_001)}`);
	const otherText = flatText(`second property name calibration ${"q".repeat(2_003)}`);
	const named: Record<string, number> = {};
	named[nameText] = 1;
	const other: Record<string, number> = { calibration: 0 };
	other[otherText] = 1;
	const ownName = implOf(strings, nameText);
	const otherName = implOf(strings, otherText);
	const shape = shapeOf(named);
	const otherShape = shapeOf(other);
	const structureType = shape === undefined ? undefined : typeOf(shape);
	if (ownName === undefined || otherName === undefined || shape === undefined || otherShape === undefined) {
		return "an object's shape was not found";
	}
	if (structureType === undefined || typeOf(otherShape) !== structureType) return "two shapes disagree on their type";
	const structureName = offsetWhere(8, 192, 8, [
		at => pointer48(shape + at) === ownName,
		at => pointer48(otherShape + at) === otherName,
	]);
	if (structureName < 0) return "a shape's property name was not found";
	ownValues.push(named);
	const tableForms = new Map<number, { indexBytes: number; entryBytes: number }>();
	let fields:
		| Pick<NameLayout, "tableIndexSize" | "tableVector" | "tableKeyCount" | "tableDeletedCount" | "tableStructure">
		| undefined;
	// Each table is read at once: a shape that is no dictionary keeps its table only until the collector runs,
	// which can run between the object's making and the read, so a table not found is made again, up to 5 times.
	for (const keys of [70, 300]) {
		let measured: MeasuredTable | string = "a dictionary's keys were not found";
		for (let attempt = 0; attempt < 5 && typeof measured === "string"; attempt++) {
			const texts = Array.from({ length: keys }, (_, index) =>
				flatText(`table calibration ${attempt} ${keys} ${index} ${"t".repeat(29)}`),
			);
			const table: Record<string, number> = { calibration: 0 };
			for (const [index, text] of texts.entries()) table[text] = index;
			delete table.calibration;
			const impls = texts.map(text => implOf(strings, text));
			const tableShape = shapeOf(table);
			measured =
				impls.includes(undefined) || tableShape === undefined
					? "a dictionary's keys were not found"
					: measureTable(tableShape, impls as number[]);
		}
		if (typeof measured === "string") return measured;
		const { form, tag, ...found } = measured;
		if (fields && Object.entries(found).some(([key, value]) => fields![key as keyof typeof fields] !== value)) {
			return "two property tables disagree on their fields";
		}
		fields = found;
		tableForms.set(tag, form);
	}
	if (!fields) return "no property table was measured";
	// A shape that is no dictionary drops its table when the collector runs, and keeps its keys in the shapes it came
	// from; a dictionary made by deleting many keys keeps its table. Its first key is the witness that the reading
	// read a table's keys.
	const witness: Record<string, number> = {};
	const witnessText = flatText(`property table witness ${"w".repeat(1_003)}`);
	witness[witnessText] = 1;
	const tail = Array.from({ length: 70 }, (_, index) => `witness tail ${index}`);
	for (const key of tail) witness[key] = 1;
	for (const key of tail) delete witness[key];
	const ownTableKey = implOf(strings, witnessText);
	if (ownTableKey === undefined) return "a dictionary's keys were not found";
	ownValues.push(witness);
	return { structureType, structureName, ...fields, tableForms, ownName, ownTableKey };
}

/** A property table's fields, and the form of its entries under the tag the low bits of its index pointer hold. */
type MeasuredTable = Pick<
	Layout,
	"tableIndexSize" | "tableVector" | "tableKeyCount" | "tableDeletedCount" | "tableStructure"
> & {
	form: { indexBytes: number; entryBytes: number };
	tag: number;
};

/**
 * The property table of the dictionary whose shape is `shape` and whose keys are `impls` in the order they were
 * added, after one first key that was deleted: the shape's field that points at it, its index size (a power of
 * two over the entries), its key and deleted counts, the shape its cell carries, and the index pointer, whose
 * low bits (below the 8 bytes any allocation is aligned to) name the form of its entries. The entries follow the
 * index, one per key in that order.
 */
function measureTable(shape: number, impls: readonly number[]): MeasuredTable | string {
	for (let slot = 8; slot < 192; slot += 8) {
		const table = word(shape + slot);
		if (!isCellPointer(table)) continue;
		const u32 = (at: number): number | undefined => word(table + at, 4);
		const tableKeyCount = offsetWhere(8, 64, 4, [at => u32(at) === impls.length]);
		const tableDeletedCount = offsetWhere(8, 64, 4, [at => at !== tableKeyCount && u32(at) === 1]);
		const tableIndexSize = offsetWhere(8, 64, 4, [
			at => {
				const size = u32(at) ?? 0;
				return size > impls.length && (size & (size - 1)) === 0 && u32(at + 4) === size - 1;
			},
		]);
		const tableStructure = u32(0);
		if (tableKeyCount < 0 || tableDeletedCount < 0 || tableIndexSize < 0 || !tableStructure) continue;
		const indexSize = u32(tableIndexSize)!;
		for (let tableVector = 8; tableVector < 64; tableVector += 8) {
			const vector = word(table + tableVector);
			if (!isPointer(vector)) continue;
			const tag = vector % 8;
			const base = vector - tag;
			// The index's slots and the entries are as wide as they are in either form: read what the wider takes,
			// else what the narrower takes, as the narrower may end its allocation sooner.
			const span = [indexSize * 4 + (impls.length + 1) * 16, indexSize + (impls.length + 1) * 8].find(
				bytes => bytes <= chunk.length && readAt(chunk, bytes, base),
			);
			if (span === undefined) continue;
			const positions = impls.slice(0, 2).map(impl => {
				for (let at = 0; at + 6 <= span; at += 8) if (chunk.readUIntLE(at, 6) === impl) return at;
				return -1;
			});
			const entryBytes = positions[1]! - positions[0]!;
			const start = positions[0]! - entryBytes;
			const indexBytes = start / indexSize;
			const fits =
				positions[0]! >= 0 &&
				entryBytes > 0 &&
				Number.isInteger(indexBytes) &&
				impls.every((impl, index) => chunk.readUIntLE(start + (index + 1) * entryBytes, 6) === impl) &&
				!isPointer(chunk.readUIntLE(start, 6));
			chunk.fill(0);
			if (fits) {
				return {
					tableIndexSize,
					tableVector,
					tableKeyCount,
					tableDeletedCount,
					tableStructure,
					form: { indexBytes, entryBytes },
					tag,
				};
			}
		}
	}
	return "a dictionary's property table was not found";
}

function measure(): Layout | string {
	if (mem === undefined) return "/proc/self/mem does not open";
	const ownCells = new Set<number>();
	for (const own of [header, scratch, chunk, joinBytes, tableCell]) {
		const cell = addressOf(own);
		if (cell === undefined) return "a buffer of this module's own has no address";
		ownCells.add(cell);
	}
	const stores = measureStores();
	if (typeof stores === "string") return stores;
	const strings = measureStrings();
	if (typeof strings === "string") return strings;
	const ropes = measureRopes(strings);
	if (typeof ropes === "string") return ropes;
	const names = measureNames(strings);
	if (typeof names === "string") return names;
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
	if (storeTypes.has(strings.stringType) || storeTypes.has(names.structureType)) {
		return "a string or a shape shares its type with a store";
	}
	if (names.structureType === strings.stringType) return "a string shares its type with a shape";
	return { ...stores, ...strings, ...ropes, ...names, storeTypes, dataViewType, ownCells };
}

/** The measured layout, or why it could not be measured: then every reading reports itself unread. */
export const layout: Layout | string = measure();

/** How a run's characters are laid out: one byte each, two (UTF-16), or either, for a store of bytes. */
export type Encoding = "latin1" | "utf16" | "either";

/** What a reading looks for in a run of bytes: each mark it finds there, by name. */
export type Finder = (bytes: Buffer, length: number, encoding: Encoding) => Iterable<string>;

export interface HeapHit {
	/**
	 * `string`, `rope` (marks read across a rope's joins), `property name`, or the class the snapshot names the
	 * first cell of the store it read by.
	 */
	kind: string;
	/** Characters of a string, a rope or a name, bytes of a store. */
	length: number;
	found: string[];
}

export interface HeapReading {
	strings: HeapHit[];
	stores: HeapHit[];
	/** Cells whose fields did not read, each by what it is, and this module's own values a reading did not read. */
	unread: string[];
	/** Strings (ropes and property names among them) and stores read, each counted once. */
	stringsRead: number;
	storesRead: number;
	/**
	 * Cells the snapshot listed whose fields did not read and that a second snapshot no longer listed, and
	 * property tables the second snapshot listed whose shape the collector cleared when it freed them: they died
	 * before the reading reached them.
	 */
	died: number;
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

/** An impl's characters, whole: a substring's are those of the whole string it was cut from. */
function implRun(at: Layout, impl: number): { data: number; length: number; wide: boolean } | undefined {
	let whole = impl;
	const own = word(impl + at.implFlags, 4);
	if (own !== undefined && (own & at.implOwnership) === at.implSubstring) whole = word(impl + at.implBase) ?? 0;
	const length = word(whole + at.implLength, 4);
	const data = word(whole + at.implData);
	const flags = word(whole + at.implFlags, 4);
	if (length === undefined || flags === undefined || length > MAX_BYTES) return undefined;
	if (length > 0 && !isPointer(data)) return undefined;
	return { data: data ?? 0, length, wide: (flags & at.implEightBit) === 0 };
}

/** A string's cell as a walk of a rope meets it: a flat string, a rope of fibers, or a range of another string. */
type StringCell =
	| { form: "flat"; impl: number; length: number }
	| { form: "rope"; length: number; fibers: number[] }
	| { form: "substring"; length: number; base: number; offset: number };

function stringCell(at: Layout, cell: number): StringCell | undefined {
	const fiber = word(cell + at.stringImpl);
	if (fiber === undefined) return undefined;
	const flags = (fiber % 16) & at.ropeFlagBits;
	if ((flags & at.ropeFlag) === 0) {
		const length = isCellPointer(fiber) ? word(fiber + at.implLength, 4) : undefined;
		return length === undefined ? undefined : { form: "flat", impl: fiber, length };
	}
	const length = word(cell + at.ropeLength, 4);
	const second = pointer48(cell + at.ropeFiber1);
	const third = pointer48(cell + at.ropeFiber2);
	if (length === undefined || second === undefined || third === undefined || length > MAX_BYTES) return undefined;
	if ((flags & at.ropeSubstring) !== 0) return { form: "substring", length, base: second, offset: third };
	const fibers = [fiber - flags, second, third].filter(cell => cell !== 0);
	return fibers.every(isCellPointer) ? { form: "rope", length, fibers } : undefined;
}

/**
 * The characters of `cell` from `from`, `count` of them, as code units: a rope's from its fibers, a substring's
 * from the string it was cut from. Undefined when a string on the way did not read, or the walk passed
 * {@link JOIN_STEPS} strings.
 */
function charsOf(at: Layout, cell: number, from: number, count: number): number[] | undefined {
	const codes: number[] = [];
	const stack = [{ cell, from, count }];
	let steps = 0;
	while (stack.length > 0) {
		const part = stack.pop()!;
		if (part.count === 0) continue;
		if (++steps > JOIN_STEPS) return undefined;
		const string = stringCell(at, part.cell);
		if (!string || part.from + part.count > string.length) return undefined;
		if (string.form === "substring") {
			stack.push({ cell: string.base, from: string.offset + part.from, count: part.count });
		} else if (string.form === "rope") {
			const parts: typeof stack = [];
			let start = 0;
			for (const fiber of string.fibers) {
				const length = stringCell(at, fiber)?.length;
				if (length === undefined) return undefined;
				const low = Math.max(part.from, start);
				const high = Math.min(part.from + part.count, start + length);
				if (low < high) parts.push({ cell: fiber, from: low - start, count: high - low });
				start += length;
			}
			stack.push(...parts.reverse());
		} else {
			const data = word(string.impl + at.implData);
			const flags = word(string.impl + at.implFlags, 4);
			if (!isPointer(data) || flags === undefined) return undefined;
			const width = (flags & at.implEightBit) === 0 ? 2 : 1;
			if (!readAt(joinBytes, part.count * width, data + part.from * width)) return undefined;
			for (let index = 0; index < part.count; index++) {
				codes.push(width === 1 ? joinBytes[index]! : joinBytes.readUInt16LE(index * 2));
			}
			joinBytes.fill(0);
		}
	}
	return codes;
}

/** The marks `find` finds across each join of the rope `cell`, or undefined when a join did not read. */
function ropeMarks(
	at: Layout,
	cell: number,
	fibers: readonly number[],
	length: number,
	find: Finder,
): Set<string> | undefined {
	const found = new Set<string>();
	let join = 0;
	for (const fiber of fibers.slice(0, -1)) {
		const fiberLength = stringCell(at, fiber)?.length;
		if (fiberLength === undefined) return undefined;
		join += fiberLength;
		const from = Math.max(0, join - JOIN_CHARS);
		const codes = charsOf(at, cell, from, Math.min(length, join + JOIN_CHARS) - from);
		if (!codes) return undefined;
		const narrow = codes.every(code => code <= 0xff);
		const bytes = narrow ? Buffer.from(codes) : Buffer.from(Uint16Array.from(codes).buffer);
		for (const mark of find(bytes, bytes.length, narrow ? "latin1" : "utf16")) found.add(mark);
		bytes.fill(0);
		codes.fill(0);
	}
	return found;
}

/** The cells a debugging snapshot lists, each with the class it names, in the order it lists them. */
function* snapshotCells(): Iterable<[cell: number, className: string]> {
	const snapshot = generateHeapSnapshotForDebugging() as unknown as {
		nodes: Array<number | string>;
		nodeClassNames: string[];
	};
	for (let offset = 0; offset < snapshot.nodes.length; offset += NODE_FIELDS) {
		const cell = Number.parseInt(String(snapshot.nodes[offset + NODE_CELL]), 16);
		if (cell > 0) yield [cell, snapshot.nodeClassNames[snapshot.nodes[offset + NODE_CLASS] as number] ?? "?"];
	}
}

/**
 * Reads every string cell, every property name a shape or a property table keeps and every byte store of the
 * heap for `find`. A store read through several cells (its buffer's and its views') is read once, as is a string
 * several cells or names share.
 *
 * A cell the snapshot listed can die before the reading reaches it: the reading itself, and a finder, allocate,
 * and the collector can run and free cells that were live when the snapshot was taken, whose fields then hold
 * what the collector wrote there (a cleared shape, a reason at the field after it, a link to the next free cell).
 * A cell whose fields do not read is read again after a second snapshot: one that snapshot no longer lists died,
 * holds nothing a program can reach, and is counted in `died`; one it lists is reported unread if its fields
 * still do not read. A property table dies each time the collector runs unless a dictionary or a pinned shape
 * keeps it, and a later table can take its cell, so the second snapshot can list a table's cell again: one
 * whose shape the collector cleared when it freed it is counted in `died` too. A table's cell with any other
 * shape is reported unread: counted, a live table whose shape read wrong would read as released.
 */
export function readHeapBytes(find: Finder): HeapReading {
	const reading: HeapReading = { strings: [], stores: [], unread: [], stringsRead: 0, storesRead: 0, died: 0 };
	if (typeof layout === "string") {
		reading.unread.push(`no layout: ${layout}`);
		return reading;
	}
	const at = layout;
	const seen = new Set<string>();
	/** Reads a run's bytes once, as `seen` keys them; false when they did not read. */
	const read = (
		unread: string[],
		hits: HeapHit[],
		kind: string,
		data: number,
		bytes: number,
		length: number,
		encoding: Encoding,
	): boolean => {
		const key = `${data}:${bytes}`;
		if (seen.has(key)) return true;
		const found = bytes === 0 ? new Set<string>() : readRun(data, bytes, encoding, find);
		if (!found) {
			unread.push(`${kind} of ${bytes} bytes`);
			return false;
		}
		seen.add(key);
		if (encoding === "either") reading.storesRead++;
		else reading.stringsRead++;
		if (found.size > 0) hits.push({ kind, length, found: [...found].sort() });
		return true;
	};
	/** Reads an impl's characters; false when its fields or its characters did not read. */
	const readImpl = (unread: string[], impl: number, kind: string): boolean => {
		const run = isCellPointer(impl) ? implRun(at, impl) : undefined;
		if (!run) {
			unread.push(`${kind} fields`);
			return false;
		}
		if (run.length === 0) return true;
		const bytes = run.wide ? run.length * 2 : run.length;
		return read(unread, reading.strings, kind, run.data, bytes, run.length, run.wide ? "utf16" : "latin1");
	};
	const own = { rope: false, name: false, tableKey: false };
	// This reading's own rope, joined now and held until it ends.
	readingRope.text = ropeWitnessParts[0]!.concat(...ropeWitnessParts.slice(1));
	const ropeCell = stringCellOf(at, readingRope.text);
	/**
	 * Reads one cell the snapshot names `className`, and returns what of it did not read, or undefined when the cell
	 * holds no live property table where the snapshot listed one.
	 */
	const readCell = (cell: number, className: string): string[] | undefined => {
		const unread: string[] = [];
		if (at.ownCells.has(cell)) return unread;
		// The snapshot's class, not the header's type byte: a freed table's cell holds no table's header.
		if (className === PROPERTY_TABLE_CLASS) {
			const keys = tableKeys(at, cell);
			if (keys === undefined) return undefined;
			if (typeof keys === "string") unread.push(keys);
			else {
				for (const key of keys) {
					if (readImpl(unread, key, "property name") && key === at.ownTableKey) own.tableKey = true;
				}
			}
			return unread;
		}
		if (!readAt(header, 16, cell)) {
			unread.push(`${className} header`);
			return unread;
		}
		const type = header[5]!;
		if (type === at.stringType) {
			const string = stringCell(at, cell);
			if (!string) unread.push("string fields");
			// A substring not yet resolved is a range of the string it was cut from, a cell of its own.
			else if (string.form === "flat") readImpl(unread, string.impl, "string");
			else if (string.form === "rope") {
				const key = `rope ${cell}`;
				if (seen.has(key)) return unread;
				const found = ropeMarks(at, cell, string.fibers, string.length, find);
				if (!found) unread.push(`rope of ${string.length} characters`);
				else {
					if (cell === ropeCell) own.rope = true;
					seen.add(key);
					reading.stringsRead++;
					if (found.size > 0)
						reading.strings.push({ kind: "rope", length: string.length, found: [...found].sort() });
				}
			}
			return unread;
		}
		if (type === at.structureType) {
			const name = pointer48(cell + at.structureName);
			if (name === undefined) unread.push("Structure fields");
			else if (name !== 0 && readImpl(unread, name, "property name") && name === at.ownName) own.name = true;
			return unread;
		}
		const element = at.storeTypes.get(type);
		if (element === undefined) return unread;
		const kind = className;
		let store: number | undefined;
		if (element === 0) store = word(cell + at.bufferStore);
		else if (type === at.dataViewType) store = word(cell + at.dataViewStore);
		else {
			const mode = readAt(scratch, 1, cell + at.viewMode) ? scratch[0]! : -1;
			if (at.storeModes.has(mode)) {
				const butterfly = word(cell + at.viewButterfly);
				store = isCellPointer(butterfly) ? word(butterfly + at.butterflyStore) : undefined;
			} else if (!at.ownElementModes.has(mode)) {
				unread.push(`${kind} mode ${mode}`);
				return unread;
			} else {
				// A typed array that holds its elements itself: no store object, and its own length.
				const data = word(cell + at.viewData);
				const length = word(cell + at.viewLength);
				if (data === undefined || length === undefined || length * element > MAX_BYTES)
					unread.push(`${kind} fields`);
				else if (length > 0 && !isPointer(data)) unread.push(`${kind} data`);
				else if (length > 0) read(unread, reading.stores, kind, data, length * element, length * element, "either");
				return unread;
			}
		}
		if (!isCellPointer(store)) {
			unread.push(`${kind} fields`);
			return unread;
		}
		const range = storeRange(at, store);
		if (!range || range.bytes > MAX_BYTES || (range.bytes > 0 && !isPointer(range.data))) {
			unread.push(`${kind} store fields`);
		} else if (range.data !== 0) {
			read(unread, reading.stores, kind, range.data, range.bytes, range.bytes, "either");
		}
		return unread;
	};
	const again = new Set<number>();
	for (const [cell, className] of snapshotCells()) {
		const unread = readCell(cell, className);
		if (unread === undefined || unread.length > 0) again.add(cell);
	}
	if (again.size > 0) {
		const listed = new Map<number, string>();
		for (const [cell, className] of snapshotCells()) if (again.has(cell)) listed.set(cell, className);
		for (const cell of again) {
			const className = listed.get(cell);
			const unread = className === undefined ? undefined : readCell(cell, className);
			if (unread === undefined) reading.died++;
			else reading.unread.push(...unread);
		}
	}
	readingRope.text = "";
	if (!own.rope) reading.unread.push("this module's own rope");
	if (!own.name) reading.unread.push("this module's own shape name");
	if (!own.tableKey) reading.unread.push("this module's own property table key");
	return reading;
}

/**
 * The key of each entry a property table holds, deleted ones left out, or what of the table did not read: its
 * fields, or its entries, with the fields it read, or a shape no table carries. Undefined when the cell holds a
 * freed table: the collector clears the first 4 bytes of each cell it frees (JSC's `HeapCell::zap`, by which the
 * engine itself tells a dead cell), also while the entries were read, or a later table took the cell then (a new
 * index pointer). A shape drops its table each time the collector runs, and a cell freed with the rest of its
 * block holds another kind of cell once the block is used again, so a cell the first snapshot listed can hold
 * any shape: the reading reads it again after a second snapshot, which lists it as a table only while a table
 * holds it. No live table carries another shape, and one that reads so is reported, never counted as died:
 * counted, a live table's keys would read as released.
 */
function tableKeys(at: Layout, cell: number): number[] | string | undefined {
	const bytes = Math.max(at.tableIndexSize + 4, at.tableKeyCount + 4, at.tableDeletedCount + 4, at.tableVector + 8);
	if (!readAt(tableCell, bytes, cell)) return "PropertyTable fields";
	const shape = tableCell.readUInt32LE(0);
	if (shape === 0) return undefined;
	if (shape !== at.tableStructure) return `PropertyTable shape ${shape.toString(16)}`;
	const indexSize = tableCell.readUInt32LE(at.tableIndexSize);
	const keyCount = tableCell.readUInt32LE(at.tableKeyCount);
	const deleted = tableCell.readUInt32LE(at.tableDeletedCount);
	const vector = tableCell.readUIntLE(at.tableVector, 6);
	const vectorHigh = tableCell.readUInt16LE(at.tableVector + 6);
	const used = keyCount + deleted;
	if (used === 0) return [];
	const tag = vector % 8;
	const form = at.tableForms.get(tag);
	const fields = `index ${indexSize}, keys ${keyCount}, deleted ${deleted}, tag ${tag}`;
	if (
		!form ||
		vectorHigh !== 0 ||
		!isPointer(vector) ||
		indexSize > MAX_TABLE_INDEX ||
		(indexSize & (indexSize - 1)) !== 0 ||
		used > indexSize
	) {
		return `PropertyTable fields (${fields})`;
	}
	const start = vector - tag + indexSize * form.indexBytes;
	const keys: number[] = [];
	try {
		for (let first = 0; first < used; first += Math.floor(CHUNK_BYTES / form.entryBytes)) {
			const count = Math.min(used - first, Math.floor(CHUNK_BYTES / form.entryBytes));
			if (!readAt(chunk, count * form.entryBytes, start + first * form.entryBytes)) {
				return `PropertyTable entries (${fields})`;
			}
			for (let index = 0; index < count; index++) {
				const key = chunk.readUIntLE(index * form.entryBytes, 6);
				// A deleted entry's key is a small marker, not a pointer.
				if (isPointer(key)) keys.push(key);
			}
		}
	} finally {
		chunk.fill(0);
	}
	// A table freed while its entries were read has lost its shape, or a later table holds the cell.
	if (!readAt(tableCell, bytes, cell)) return `PropertyTable fields (${fields})`;
	const after = tableCell.readUInt32LE(0);
	if (after === 0 || (after === at.tableStructure && tableCell.readUIntLE(at.tableVector, 6) !== vector)) {
		return undefined;
	}
	if (after !== at.tableStructure) return `PropertyTable shape ${after.toString(16)} (${fields})`;
	return keys;
}
