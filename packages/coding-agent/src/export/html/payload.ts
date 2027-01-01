/**
 * Streaming encoder for the `#session-data` payload of HTML exports.
 *
 * The viewer reads base64(UTF-8 JSON). Building that as one `JSON.stringify`
 * string, a `Buffer`, and a base64 string holds several payload-sized copies
 * at once and fails with `RangeError: Out of memory` once the base64 passes
 * JSC's 2^31-1 character string limit (#17741). {@link writeBase64Json}
 * produces the same bytes in bounded chunks instead.
 */

import { stringifyDeepJson } from "@oh-my-pi/pi-utils";

/** Write target for encoded chunks; Bun's `FileSink` in production. */
export interface ChunkSink {
	write(chunk: string): unknown;
}

/** Bytes encoded per flush; a multiple of 3 so intermediate chunks carry no `=` padding. */
const CHUNK_BYTES = 3 << 20;

/**
 * Container depth serialized piecewise. Four levels reach each transcript
 * entry: root → `subSessions` → sub-session → `entries` → entry.
 */
const STREAM_DEPTH = 4;

/** A share writes an entry again at every attempt to fit it, so a deep one skips the slow `JSON.stringify` try. */
const PIECE_JSON = { probeDepth: true } as const;

/**
 * One transcript entry array whose elements are serialized one at a time, and
 * how to prepare an element before it is serialized. A caller registers the
 * arrays by identity, so a payload field that happens to be called `entries`
 * is never mistaken for a transcript.
 */
export interface PayloadPreparation {
	/** Entry arrays, matched by identity. */
	arrays: ReadonlySet<readonly unknown[]>;
	/** What to serialize in place of `entry`; its result is released once its pieces are written. */
	prepare(entry: unknown): Promise<unknown>;
}

/**
 * Write `value` to `sink` as base64 of its UTF-8 JSON, byte-identical to
 * `Buffer.from(JSON.stringify(value)).toBase64()`, without materializing either
 * string. Only a single entry-sized JSON piece and one chunk are resident.
 *
 * With `preparation`, each element of a registered array is prepared, written
 * and released before the next one is prepared, so a preparation that
 * materializes stored images never holds the whole transcript at once.
 *
 * Yields to the event loop after every chunk: the per-entry JSON and base64
 * strings are garbage the moment they are written, and a synchronous loop
 * starves JSC's GC timer until that garbage doubles the live heap. The yield
 * also keeps an interactive `/export` responsive.
 *
 * `chunkBytes` (≥ 6) bounds each write; tests shrink it to exercise boundaries.
 * Throws whatever `JSON.stringify` throws (e.g. on `bigint` or cycles).
 */
export async function writeBase64Json(
	value: unknown,
	sink: ChunkSink,
	chunkBytes = CHUNK_BYTES,
	preparation?: PayloadPreparation,
): Promise<void> {
	const encoder = new TextEncoder();
	const buffer = new Uint8Array(chunkBytes);
	let length = 0;
	const flush = async (final: boolean) => {
		// Keep the 1–2 trailing bytes of an unfinished 3-byte group for the next chunk.
		const count = final ? length : length - (length % 3);
		if (count === 0) return;
		sink.write(buffer.subarray(0, count).toBase64());
		buffer.copyWithin(0, count, length);
		length -= count;
		await Bun.sleep(0);
	};
	for await (const piece of jsonTextPieces(value, preparation)) {
		let rest = piece;
		while (rest.length > 0) {
			// encodeInto stops before a code point that does not fit; flushing frees room for it.
			const { read, written } = encoder.encodeInto(rest, buffer.subarray(length));
			length += written;
			rest = rest.slice(read);
			if (rest.length > 0) await flush(false);
		}
	}
	await flush(true);
}

/**
 * The JSON text of `value` in pieces whose concatenation equals
 * `JSON.stringify(value)`, with each element of a `preparation` array
 * prepared only once the pieces before it are taken. Shared by the HTML
 * payload's encoder and the share's compressor.
 */
export async function* jsonTextPieces(value: unknown, preparation?: PayloadPreparation): AsyncGenerator<string> {
	const pieces = jsonPieces(value, STREAM_DEPTH, preparation);
	let step = pieces.next();
	while (!step.done) {
		if (step.value instanceof Promise) {
			step = pieces.next(await step.value);
		} else {
			yield step.value;
			step = pieces.next();
		}
	}
}

/** Values `JSON.stringify` drops from objects and writes as `null` in arrays. */
function omittedByJson(value: unknown): boolean {
	return value === undefined || typeof value === "function" || typeof value === "symbol";
}

/** Whether `JSON.stringify` writes what the value's `toJSON` gives, which can be nothing. */
function writesItself(value: unknown): boolean {
	return typeof value === "object" && value !== null && "toJSON" in value;
}

/** Object literal or `Object.create(null)` record: `for…in` sees exactly its own enumerable keys. */
function isPlainObject(value: object): value is Record<string, unknown> {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Yield the JSON text of `value` in pieces whose concatenation equals
 * `JSON.stringify(value)`, descending `depth` levels into arrays and plain
 * objects. Anything deeper, or with custom serialization, is stringified whole,
 * by {@link stringifyDeepJson}: an entry nests as deep as `JSON.parse` reads a
 * transcript line (400,000 levels), where `JSON.stringify` stops at 40,000.
 * An element of a `preparation` array is yielded as the promise of what to
 * write for it, which `next` hands back: as an async generator, each level
 * would cost every piece a turn of the microtask queue.
 */
function* jsonPieces(
	value: unknown,
	depth: number,
	preparation: PayloadPreparation | undefined,
): Generator<string | Promise<unknown>, void, unknown> {
	if (depth > 0 && typeof value === "object" && value !== null && !writesItself(value)) {
		if (Array.isArray(value)) {
			const prepared = preparation?.arrays.has(value) ? preparation : undefined;
			yield "[";
			for (let i = 0; i < value.length; i++) {
				if (i > 0) yield ",";
				const item: unknown = prepared ? yield prepared.prepare(value[i]) : value[i];
				if (omittedByJson(item)) yield "null";
				else if (writesItself(item)) yield stringifyDeepJson(item, PIECE_JSON) ?? "null";
				else yield* jsonPieces(item, depth - 1, preparation);
			}
			yield "]";
			return;
		}
		if (isPlainObject(value)) {
			yield "{";
			let separator = "";
			for (const key in value) {
				const item = value[key];
				const own = writesItself(item);
				const text = own ? stringifyDeepJson(item, PIECE_JSON) : undefined;
				if (own ? text === undefined : omittedByJson(item)) continue;
				yield `${separator}${JSON.stringify(key)}:`;
				separator = ",";
				if (text === undefined) yield* jsonPieces(item, depth - 1, preparation);
				else yield text;
			}
			yield "}";
			return;
		}
	}
	yield stringifyDeepJson(value, PIECE_JSON) as string;
}
