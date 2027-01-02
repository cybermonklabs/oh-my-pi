/**
 * The bodies of an indexed store's full writes ({@link FullBodies}): from a
 * string, or, for a backend that takes a streamed write, from lines read once
 * into a private spool file or compressed blocks in memory where account ids
 * are unavailable. A failed spool streams repeatable lines directly. An
 * atomic rewrite snapshots an array of lines before its first await.
 */
import * as fs from "node:fs";
import { countNewlines, logger, toError } from "@oh-my-pi/pi-utils";
import { digestStream } from "../utils/file-hash";
import {
	openPrivateTempFile,
	openPrivateTempFileAsync,
	type PrivateTempFile,
	privateTempDir,
} from "../utils/owner-private-dir";
import { BLOCK_ZSTD_LEVEL } from "./block-zstd-level";
import type { SessionStorageBackend } from "./indexed-session-storage";
import type { JournalOutcome, JournalWriteBase } from "./journal-revision";
import {
	LINE_STREAM_CHUNK,
	SessionLeaseLostError,
	SessionPublishRefusedError,
	SessionWriteConflictError,
	sessionHeaderIdInPrefix,
	writeLinesToDescriptor,
	writeLinesToDescriptorSync,
} from "./session-storage";
import { parseTitleSlotFromContent, type SessionTitleUpdate, titleUpdateFromSlot } from "./session-title-slot";

/**
 * The kind of private temporary directory the spool files live in
 * ({@link privateTempDir}): the one a spool opens its file in and the one its
 * warning names.
 */
const SPOOL_DIR_KIND = "spool";

/** One full write: its size and title slot, its backend publish, and the read-back after a failed publish. */
export interface FullBody {
	byteLength: number;
	title: SessionTitleUpdate | undefined;
	/**
	 * Check the commit guard before publishing, and again at the normal end of a streamed write. `base` is the
	 * write's base for a backend that compares tags (`JournalWriteBase`), passed on as it is. Resolves the backend
	 * write's answer when it ran and committed (a backend that takes receipts answers its request's
	 * {@link JournalOutcome}; another `true`), `false` when the commit guard cancelled it (nothing written): a pin is
	 * kept across a cancelled publish.
	 */
	publish(
		mtimeMs: number,
		expectedSize: number | null | undefined,
		mayPublish?: () => boolean,
		base?: JournalWriteBase,
	): Promise<JournalOutcome | true | false>;
	/** Whether the backend holds exactly this body. */
	isStored(): Promise<boolean>;
	/**
	 * A SHA-256 hasher fed exactly the body's bytes, a new copy each call, which a storage that pins the revision a
	 * write leaves keeps as the bytes it left there; none once the body is released.
	 */
	stored(): Bun.CryptoHasher | undefined;
	/** Free what the body holds, once its publish (and any read-back) has settled. */
	release?: () => void;
}

/**
 * A full-write body read from its lines once, when the write is queued, and
 * kept until its publish (and any read-back) has settled: so the publish
 * stores the bytes the lines held then, whatever changes in the entries
 * after, and the lines a caller hands over are not held a second time while
 * the publish waits in the path queue. A private file ({@link BodySpool}) or
 * compressed blocks in memory ({@link BodySnapshot}).
 */
interface KeptBody {
	readonly byteLength: number;
	readonly title: SessionTitleUpdate | undefined;
	/** A SHA-256 hasher fed the body's bytes as it was kept; never fed again. */
	readonly hashed: Bun.CryptoHasher;
	/** The body in chunks of at most {@link LINE_STREAM_CHUNK} bytes, each a buffer of its own. */
	chunks(): AsyncGenerator<Uint8Array>;
	/** Free what the body holds; a later read throws {@link RELEASED_BODY_MESSAGE}. */
	close(): void;
}

/** What a read of a {@link KeptBody} after its {@link KeptBody.close} throws, spooled or kept in memory. */
const RELEASED_BODY_MESSAGE = "A session rewrite's body was read after it was released";

/**
 * A {@link KeptBody} written to a temporary file, unlinked once open, and read
 * back through its descriptor until the body is released.
 */
class BodySpool implements KeptBody {
	readonly #file: PrivateTempFile;

	constructor(
		file: PrivateTempFile,
		readonly byteLength: number,
		readonly title: SessionTitleUpdate | undefined,
		readonly hashed: Bun.CryptoHasher,
	) {
		this.#file = file;
	}

	async *chunks(): AsyncGenerator<Uint8Array> {
		// The descriptor is taken before the first read, so a released body refuses even when it is
		// empty, and again after each chunk, since the body can be released while a consumer holds one.
		for (let position = 0, fd = this.#fd(); position < this.byteLength; fd = this.#fd()) {
			const buffer = Buffer.allocUnsafe(Math.min(LINE_STREAM_CHUNK, this.byteLength - position));
			const read = await readAt(fd, buffer, position);
			if (read === 0) throw new Error(`Session body spool ended at byte ${position} of ${this.byteLength}`);
			position += read;
			yield read === buffer.byteLength ? buffer : buffer.subarray(0, read);
		}
	}

	close(): void {
		this.#file.close();
	}

	/**
	 * The descriptor, until {@link close}: after it the number can belong to
	 * another file. Refused in the body's words, as a released snapshot is;
	 * the file's own refusal stays behind it.
	 */
	#fd(): number {
		if (this.#file.closed) throw new Error(RELEASED_BODY_MESSAGE);
		return this.#file.fd;
	}
}

function readAt(fd: number, buffer: Uint8Array, position: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	fs.read(fd, buffer, 0, buffer.byteLength, position, (err, bytesRead) => {
		if (err) reject(err);
		else resolve(bytesRead);
	});
	return promise;
}

/**
 * A {@link KeptBody} kept in memory where no private spool file can be made
 * (a platform without account ids, Windows): the UTF-8 bytes of its lines,
 * zstd-compressed in blocks of at most {@link LINE_STREAM_CHUNK} bytes, each
 * ending on a character boundary, so no string or buffer as long as the body
 * is held.
 */
class BodySnapshot implements KeptBody {
	#blocks: readonly Uint8Array[] | undefined;

	constructor(
		blocks: readonly Uint8Array[],
		readonly byteLength: number,
		readonly title: SessionTitleUpdate | undefined,
		readonly hashed: Bun.CryptoHasher,
	) {
		this.#blocks = blocks;
	}

	/** Decompress off the event loop even when the backend consumes chunks without waiting on I/O. */
	async *chunks(): AsyncGenerator<Uint8Array> {
		for (const block of this.#heldBlocks()) yield await Bun.zstdDecompress(block);
	}

	close(): void {
		this.#blocks = undefined;
	}

	/** The blocks, until {@link close}: a read after it would publish an empty body. */
	#heldBlocks(): readonly Uint8Array[] {
		if (!this.#blocks) throw new Error(RELEASED_BODY_MESSAGE);
		return this.#blocks;
	}
}

/**
 * Snapshot `lines` into a {@link BodySnapshot}, iterating them once, counting
 * and hashing their bytes and reading the title slot from their {@link LinesHead}, as the
 * spool does ({@link spoolLinesSync}), compressing each block synchronously.
 */
function snapshotLinesSync(lines: Iterable<string>): BodySnapshot {
	const head = new LinesHead();
	const hashed = new Bun.CryptoHasher("sha256");
	const blocks: Uint8Array[] = [];
	let bytes = 0;
	for (const chunk of encodeLines(head.note(lines), true)) {
		hashed.update(chunk);
		blocks.push(Bun.zstdCompressSync(chunk, { level: BLOCK_ZSTD_LEVEL }));
		bytes += chunk.byteLength;
	}
	return new BodySnapshot(blocks, bytes, head.title(), hashed);
}

/** {@link snapshotLinesSync} with each block compressed off the event loop before the encoder reuses its buffer. */
async function snapshotLines(lines: Iterable<string>): Promise<BodySnapshot> {
	const head = new LinesHead();
	const hashed = new Bun.CryptoHasher("sha256");
	const blocks: Uint8Array[] = [];
	let bytes = 0;
	for (const chunk of encodeLines(head.note(lines), true)) {
		hashed.update(chunk);
		blocks.push(await Bun.zstdCompress(chunk, { level: BLOCK_ZSTD_LEVEL }));
		bytes += chunk.byteLength;
	}
	return new BodySnapshot(blocks, bytes, head.title(), hashed);
}

/** `lines` as they are, feeding each to `hashed` as it passes (a string is hashed as its UTF-8 bytes). */
function* hashedLines(lines: Iterable<string>, hashed: Bun.CryptoHasher): Generator<string> {
	for (const line of lines) {
		hashed.update(line);
		yield line;
	}
}

/**
 * The head of a full write's lines, which its title slot and the header's
 * session id are read from: the lines through the second newline (the title
 * slot is read to the first, the session id at most to the second), at most
 * those that make up the first {@link LINE_STREAM_CHUNK} UTF-16 units, and
 * always the whole first line. The spool ({@link spoolLines}), the snapshot
 * ({@link snapshotLines}) and a write streamed from the lines
 * ({@link measureLines}) all read it here, so they read the same title.
 */
class LinesHead {
	#text = "";
	#newlines = 0;

	/** `lines` as they are, noting the head as they pass. */
	*note(lines: Iterable<string>): Generator<string> {
		for (const line of lines) {
			if (this.#newlines < 2 && this.#text.length < LINE_STREAM_CHUNK) {
				this.#text += line;
				this.#newlines += countNewlines(line);
			}
			yield line;
		}
	}

	/** The title slot at the head of the lines {@link note} passed. */
	title(): SessionTitleUpdate | undefined {
		return titleUpdateFromSlot(parseTitleSlotFromContent(this.#text));
	}

	/** The session id in the header at the head of the lines {@link note} passed. */
	sessionId(): string | undefined {
		return sessionHeaderIdInPrefix(this.#text);
	}
}

/** Lines and UTF-16 units read before a spool failure; a fallback must read at least that prefix again. */
class LinesRead {
	lines = 0;
	length = 0;

	*note(lines: Iterable<string>): Generator<string> {
		for (const line of lines) {
			this.lines++;
			this.length += line.length;
			yield line;
		}
	}
}

/** Holds one-shot sources before spooling and distinguishes a source failure from an I/O failure. */
class SpoolSource {
	readonly lines: Iterable<string>;
	readonly pulled = new LinesRead();
	failed = false;

	constructor(lines: Iterable<string>) {
		const iterator: unknown = lines[Symbol.iterator]();
		const once = iterator === lines || lines[Symbol.iterator]() === iterator;
		this.lines = once ? Array.from(lines) : lines;
	}

	*read(): Generator<string> {
		try {
			yield* this.pulled.note(this.lines);
		} catch (err) {
			this.failed = true;
			throw err;
		}
	}
}

/**
 * Spool `lines` to a new file of account `uid` under `os.tmpdir()/omp-spool-<uid>/`
 * ({@link openPrivateTempFile}), iterating them once, counting their bytes and
 * reading the title slot from their {@link LinesHead}. Throws when the file
 * cannot be made, opened or written, or its directory is refused; a file it
 * opened is closed.
 */
function spoolLinesSync(lines: Iterable<string>, uid: number): BodySpool {
	const file = openPrivateTempFile(SPOOL_DIR_KIND, uid, "Session spool directory");
	try {
		const head = new LinesHead();
		const hashed = new Bun.CryptoHasher("sha256");
		const bytes = writeLinesToDescriptorSync(file.fd, hashedLines(head.note(lines), hashed));
		return new BodySpool(file, bytes, head.title(), hashed);
	} catch (err) {
		file.close();
		throw err;
	}
}

/** {@link spoolLinesSync} with asynchronous opens and writes so a large rewrite leaves the event loop free. */
async function spoolLines(lines: Iterable<string>, uid: number): Promise<BodySpool> {
	const file = await openPrivateTempFileAsync(SPOOL_DIR_KIND, uid, "Session spool directory");
	try {
		const head = new LinesHead();
		const hashed = new Bun.CryptoHasher("sha256");
		const bytes = await writeLinesToDescriptor(file.fd, hashedLines(head.note(lines), hashed));
		return new BodySpool(file, bytes, head.title(), hashed);
	} catch (err) {
		file.close();
		throw err;
	}
}

/** A backend without streamed writes takes one string, with no extra spool or snapshot copy. */
function joinLines(lines: Iterable<string>): string {
	if (Array.isArray(lines)) return lines.join("");
	let text = "";
	for (const line of lines) text += line;
	return text;
}

/** A full-write body's UTF-8 byte length and SHA-256 (hex), and the title slot and session id read from its head. */
interface MeasuredLines {
	bytes: number;
	hash: string;
	/** The SHA-256 hasher `hash` was read from, fed the same bytes; never fed again. */
	hashed: Bun.CryptoHasher;
	title: SessionTitleUpdate | undefined;
	sessionId: string | undefined;
}

/**
 * The UTF-8 bytes of `lines` in chunks of at most {@link LINE_STREAM_CHUNK}
 * bytes, iterating them once and never holding their concatenation: a chunk
 * holds as many lines as fit, and a longer line is cut across chunks, never
 * inside a character. Each chunk is a buffer of its own, or, with `reuse`,
 * a view of one buffer that the next chunk overwrites.
 */
export function* encodeLines(lines: Iterable<string>, reuse = false): Generator<Uint8Array> {
	const encoder = new TextEncoder();
	let buffer = Buffer.allocUnsafe(LINE_STREAM_CHUNK);
	let used = 0;
	for (const line of lines) {
		for (let read = 0; read < line.length;) {
			const encoded = encoder.encodeInto(read === 0 ? line : line.slice(read), buffer.subarray(used));
			read += encoded.read;
			used += encoded.written;
			// The rest of the line does not fit: the buffer is full, to within a character.
			if (read < line.length) {
				yield buffer.subarray(0, used);
				if (!reuse) buffer = Buffer.allocUnsafe(LINE_STREAM_CHUNK);
				used = 0;
			}
		}
	}
	if (used > 0) yield buffer.subarray(0, used);
}

/**
 * Measure `lines` for a full write streamed from them ({@link streamLines}):
 * the size and SHA-256 of their UTF-8 bytes, and the title slot and the
 * header's session id read from their {@link LinesHead}, as the spool reads
 * the title. Iterates them once.
 */
function measureLines(lines: Iterable<string>): MeasuredLines {
	const head = new LinesHead();
	const hashed = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	for (const chunk of encodeLines(head.note(lines), true)) {
		hashed.update(chunk);
		bytes += chunk.byteLength;
	}
	return { bytes, hash: hashed.copy().digest("hex"), hashed, title: head.title(), sessionId: head.sessionId() };
}

/** Measure off the event loop, yielding between chunks before the encoder reuses its buffer. */
async function measureLinesAsync(lines: Iterable<string>): Promise<MeasuredLines> {
	const head = new LinesHead();
	const hasher = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	for (const chunk of encodeLines(head.note(lines), true)) {
		if (bytes > 0) await Bun.sleep(0);
		hasher.update(chunk);
		bytes += chunk.byteLength;
	}
	return {
		bytes,
		hash: hasher.copy().digest("hex"),
		hashed: hasher,
		title: head.title(),
		sessionId: head.sessionId(),
	};
}

/**
 * The UTF-8 bytes of `lines` ({@link encodeLines}) for a backend's streamed
 * write, read from the lines again. The stream fails at its end, so the
 * backend replaces nothing, when they are not the bytes `measured` holds:
 * the lines changed after {@link measureLines} read them.
 */
async function* streamLines(lines: Iterable<string>, measured: MeasuredLines): AsyncGenerator<Uint8Array> {
	const hasher = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	for (const chunk of encodeLines(lines)) {
		if (bytes > 0) await Bun.sleep(0);
		hasher.update(chunk);
		bytes += chunk.byteLength;
		yield chunk;
	}
	if (bytes !== measured.bytes || hasher.digest("hex") !== measured.hash) {
		throw new Error(`The lines of a session rewrite changed after they were measured (${measured.bytes} bytes)`);
	}
}

type WriteFullStream = NonNullable<SessionStorageBackend["writeFullStream"]>;

/**
<<<<<<< HEAD
 * The backend must consume the stream through its end before committing, including the final guard check. The
 * backend write's outcome (or true) when it committed, false when the guard refused it, before it began or at the
 * stream's end.
 */
async function publishStream(
	write: (chunks: AsyncIterable<Uint8Array>) => Promise<JournalOutcome | void>,
	chunks: AsyncIterable<Uint8Array>,
	mayPublish: (() => boolean) | undefined,
): Promise<JournalOutcome | true | false> {
	if (!mayPublish) return (await write(chunks)) ?? true;
=======
 * The backend must consume the stream through its end before committing, including the final guard check. True
 * when the backend write committed, false when the guard refused it: before it began, at the stream's end, or at the
 * backend's admission of the swap, where `write` hands the guard on (see {@link SessionPublishRefusedError}).
 */
async function publishStream(
	write: (chunks: AsyncIterable<Uint8Array>, mayPublish: (() => boolean) | undefined) => Promise<void>,
	chunks: AsyncIterable<Uint8Array>,
	mayPublish: (() => boolean) | undefined,
): Promise<boolean> {
	if (!mayPublish) {
		await write(chunks, undefined);
		return true;
	}
>>>>>>> a4f6785f90c4e8aacdc1ae79bb49de95f599fa5f
	if (!mayPublish()) return false;
	let refused = false;
	async function* guarded(guard: () => boolean): AsyncGenerator<Uint8Array> {
		yield* chunks;
		if (guard()) return;
		refused = true;
		throw new Error("A session rewrite's commit guard failed while the store read its body");
	}
	try {
<<<<<<< HEAD
		return (await write(guarded(mayPublish))) ?? true;
=======
		await write(guarded(mayPublish), mayPublish);
		return true;
>>>>>>> a4f6785f90c4e8aacdc1ae79bb49de95f599fa5f
	} catch (err) {
		if (!refused && !(err instanceof SessionPublishRefusedError)) throw err;
		return false;
	}
}

/**
 * The bodies of the full writes of one store over `backend`, which a failed
 * publish compares with what `storedChunks` reads back.
 */
export class FullBodies {
	readonly #backend: SessionStorageBackend;
	readonly #storedChunks: (path: string, maxBytes: number) => AsyncIterable<Uint8Array>;
	/** Set once this store warned that a full rewrite could not use the spool. */
	#spoolFailureLogged = false;

	constructor(
		backend: SessionStorageBackend,
		storedChunks: (path: string, maxBytes: number) => AsyncIterable<Uint8Array>,
	) {
		this.#backend = backend;
		this.#storedChunks = storedChunks;
	}

	text(path: string, content: string): FullBody {
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
		let held: string | undefined = content;
		return {
			byteLength: Buffer.byteLength(content, "utf-8"),
			title,
			publish: async (mtimeMs, expectedSize, mayPublish, base) => {
				if (held === undefined) throw new Error(RELEASED_BODY_MESSAGE);
				if (mayPublish?.() === false) return false;
<<<<<<< HEAD
				return (await this.#backend.writeFull(path, held, mtimeMs, title, expectedSize, base)) ?? true;
=======
				try {
					await this.#backend.writeFull(path, held, mtimeMs, title, expectedSize, base, mayPublish);
				} catch (err) {
					if (err instanceof SessionPublishRefusedError) return false;
					throw err;
				}
				return true;
>>>>>>> a4f6785f90c4e8aacdc1ae79bb49de95f599fa5f
			},
			isStored: async () => held !== undefined && (await this.#backend.readFull(path))?.text === held,
			stored: () => (held === undefined ? undefined : new Bun.CryptoHasher("sha256").update(held)),
			release: () => {
				held = undefined;
			},
		};
	}

	/**
	 * Prepare a rewrite now. Non-streaming backends take the joined lines without a spool. Streamed
	 * backends spool asynchronously, or keep compressed blocks where account ids are unavailable.
	 * An array is copied before the first await, so its caller cannot change the pending body.
	 */
	lines(path: string, lines: Iterable<string>): FullBody | Promise<FullBody> {
		const writeFullStream = this.#backend.writeFullStream;
		if (!writeFullStream) return this.text(path, joinLines(lines));
		return this.#keptLines(path, lines, writeFullStream);
	}

	async #keptLines(path: string, lines: Iterable<string>, writeFullStream: WriteFullStream): Promise<FullBody> {
		const handed: Iterable<string> = Array.isArray(lines) ? lines.slice() : lines;
		const uid = process.getuid?.();
		if (uid === undefined) return this.#keptBody(path, await snapshotLines(handed), writeFullStream);
		const source = new SpoolSource(handed);
		try {
			return this.#keptBody(path, await spoolLines(source.read(), uid), writeFullStream);
		} catch (err) {
			const spoolError = this.#spoolFailed(source, uid, err);
			const read = new LinesRead();
			const measured = await measureLinesAsync(read.note(source.lines));
			return this.#streamedBody(path, source, read, measured, spoolError, writeFullStream);
		}
	}

	/** Synchronous preparation for a writer that cannot yield. */
	linesSync(path: string, lines: Iterable<string>): FullBody {
		const writeFullStream = this.#backend.writeFullStream;
		if (!writeFullStream) return this.text(path, joinLines(lines));
		const uid = process.getuid?.();
		if (uid === undefined) return this.#keptBody(path, snapshotLinesSync(lines), writeFullStream);
		const source = new SpoolSource(lines);
		try {
			return this.#keptBody(path, spoolLinesSync(source.read(), uid), writeFullStream);
		} catch (err) {
			const spoolError = this.#spoolFailed(source, uid, err);
			const read = new LinesRead();
			const measured = measureLines(read.note(source.lines));
			return this.#streamedBody(path, source, read, measured, spoolError, writeFullStream);
		}
	}

	/** The body `kept` holds, streamed and compared as exact stored bytes after a failed acknowledgement. */
	#keptBody(path: string, kept: KeptBody, writeFullStream: WriteFullStream): FullBody {
		let released = false;
		return {
			byteLength: kept.byteLength,
			title: kept.title,
			// `kept` is read again from its start for a backend that reads the body once before the stream.
			publish: (mtimeMs, expectedSize, mayPublish, base) =>
				publishStream(
					(chunks, guard) =>
						writeFullStream.call(
							this.#backend,
							path,
							chunks,
							kept.byteLength,
							mtimeMs,
							kept.title,
							expectedSize,
							() => kept.chunks(),
							base,
							guard,
						),
					kept.chunks(),
					mayPublish,
				),
			isStored: async () => {
				const stored = await digestStream(this.#storedChunks(path, kept.byteLength));
				if (stored.bytes !== kept.byteLength) return false;
				return stored.hash === (await digestStream(kept.chunks())).hash;
			},
			stored: () => (released ? undefined : kept.hashed.copy()),
			release: () => {
				released = true;
				kept.close();
			},
		};
	}

	/** Only an I/O failure is a spool failure: errors from the source propagate unchanged, without retrying it. */
	#spoolFailed(source: SpoolSource, uid: number, err: unknown): string {
		if (source.failed) throw err;
		const spoolError = toError(err).message;
		if (!this.#spoolFailureLogged) {
			this.#spoolFailureLogged = true;
			logger.warn("Session rewrites stream straight to the store: their spool file cannot be used", {
				dir: privateTempDir(SPOOL_DIR_KIND, uid),
				error: spoolError,
			});
		}
		return spoolError;
	}

	/**
	 * A fallback must include every line the failed spool consumed. A disguised one-shot source
	 * otherwise supplies just the unread suffix, which must never replace the full stored body.
	 * Repeatable lines are measured and their stream is held to those exact bytes.
	 */
	#streamedBody(
		path: string,
		source: SpoolSource,
		read: LinesRead,
		measured: MeasuredLines,
		spoolError: string,
		writeFullStream: WriteFullStream,
	): FullBody {
		const { lines, pulled } = source;
		if (read.lines < pulled.lines || read.length < pulled.length) {
			const error = new Error(
				`The lines of a session rewrite could not be read again after its spool failed: the spool read ${pulled.lines} lines, the second read ${read.lines}`,
			);
			logger.error("Session rewrite not stored: its spool cannot be used, and its lines cannot be read again", {
				session: measured.sessionId,
				path,
				error: error.message,
				spoolError,
			});
			throw error;
		}
		return {
			byteLength: measured.bytes,
			title: measured.title,
			publish: async (mtimeMs, expectedSize, mayPublish, base) => {
				try {
					return await publishStream(
						(chunks, guard) =>
							writeFullStream.call(
								this.#backend,
								path,
								chunks,
								measured.bytes,
								mtimeMs,
								measured.title,
								expectedSize,
								// The lines read again, as the stream reads them, held to what they measured.
								() => streamLines(lines, measured),
								base,
								guard,
							),
						streamLines(lines, measured),
						mayPublish,
					);
				} catch (err) {
					if (!(err instanceof SessionWriteConflictError) && !(err instanceof SessionLeaseLostError)) {
						logger.error("Session rewrite not stored: its spool cannot be used, and streaming it failed", {
							session: measured.sessionId,
							path,
							error: toError(err).message,
							spoolError,
						});
					}
					throw err;
				}
			},
			isStored: async () => {
				const stored = await digestStream(this.#storedChunks(path, measured.bytes));
				return stored.bytes === measured.bytes && stored.hash === measured.hash;
			},
			stored: () => measured.hashed.copy(),
		};
	}
}
