import { blobExtensionForImageMimeType, normalizeBlobExtension } from "@oh-my-pi/pi-tui/prompt/image-format";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent, isEnotdir, logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { LazyFrameData } from "@oh-my-pi/snapcompact";

export const BLOB_PREFIX = "blob:sha256:";

/** Canonical blob hash shape: exactly 64 lowercase hex chars (a SHA-256 digest). */
export const BLOB_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * A blob reference in text: {@link BLOB_PREFIX} and the 64 hex digits after it, wherever it stands and in any
 * letter case. A load resolves only the lowercase spelling ({@link parseBlobRef}); reading the others too keeps
 * every blob some reader kept before this rule was shared, since `omp gc --blobs` read them. The match takes only
 * the prefix and reads the digits ahead, so the scan goes on right after the prefix: a reference whose last digit
 * is the `b` that starts the next one does not hide that next one. That is the only way two references overlap,
 * since a prefix starts with `b` and then `l`, which is no hex digit.
 */
const BLOB_REF_IN_TEXT = new RegExp(`${BLOB_PREFIX}(?=([0-9a-f]{64}))`, "gi");

/** What each JSON string escape of one character after the backslash stands for. */
const JSON_SHORT_ESCAPES: Record<string, string> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

const HEX_DIGITS_4 = /^[0-9a-fA-F]{4}$/;
const HEX_DIGITS_UP_TO_3 = /^[0-9a-fA-F]{0,3}$/;

/**
 * JSON text with its string escapes decoded (`\u0062` reads as `b`, `\\` as one backslash), as `JSON.parse`
 * decodes the strings a load reads, in text that arrives in pieces. Outside a string JSON has no backslash, so
 * the escapes are decoded wherever they stand. An escape a piece cuts waits for the next one; at the end of the
 * text it is never decoded, and a reference cannot end in it, since it starts with a backslash. A backslash that
 * starts no escape JSON allows is kept as it stands.
 */
class JsonEscapeDecoder {
	/** The escape the text so far ends inside: a backslash, and `u` with up to three hex digits after it. */
	#cut: string;

	/** A decoder that goes on after text that ended inside the escape `cut` (none by default). */
	constructor(cut = "") {
		this.#cut = cut;
	}

	/** The escape the text so far ends inside, which the next piece completes. */
	get cut(): string {
		return this.#cut;
	}

	/** The decoded text of `piece`, after the text before it. */
	decode(piece: string): string {
		const text = this.#cut + piece;
		this.#cut = "";
		let at = text.indexOf("\\");
		if (at < 0) return text;
		let decoded = "";
		let from = 0;
		for (; at >= 0; at = text.indexOf("\\", from)) {
			decoded += text.slice(from, at);
			const kind = text[at + 1];
			if (kind === undefined) {
				this.#cut = text.slice(at);
				return decoded;
			}
			if (kind === "u") {
				const digits = text.slice(at + 2, at + 6);
				if (HEX_DIGITS_4.test(digits)) {
					decoded += String.fromCharCode(Number.parseInt(digits, 16));
					from = at + 6;
					continue;
				}
				if (at + 6 > text.length && HEX_DIGITS_UP_TO_3.test(digits)) {
					this.#cut = text.slice(at);
					return decoded;
				}
			}
			decoded += JSON_SHORT_ESCAPES[kind] ?? `\\${kind}`;
			from = at + 2;
		}
		return decoded + text.slice(from);
	}
}

/** The hash, in lowercase, of every reference {@link BLOB_REF_IN_TEXT} finds in `text` as it stands. */
function addRefsAsWritten(text: string, into: Set<string>): void {
	for (const match of text.matchAll(BLOB_REF_IN_TEXT)) into.add(match[1]!.toLowerCase());
}

/**
 * Add to `into` the hash, in lowercase, of every blob reference `text` names ({@link BLOB_REF_IN_TEXT}),
 * overlapping ones included: each the text holds as it stands, and each it holds once its JSON string escapes are
 * decoded ({@link JsonEscapeDecoder}), as a load reads it (`\u0062lob:sha256:…` names a blob). Every reader that
 * decides which blobs a transcript names takes this rule: the reference rows a SQL store writes, `omp gc --blobs`
 * (its reading sweep, its marked sweep's read of the transcripts written after the mark, and `--backfill-refs`), the
 * references a session's open repairs, and `omp session pack`; the backfill and the open read a transcript with
 * {@link TranscriptBlobRefs}. A load resolves a subset of these: an image value that is exactly a lowercase reference.
 */
export function addBlobRefHashes(text: string, into: Set<string>): void {
	addRefsAsWritten(text, into);
	// Only a `\u` escape can decode to a character of a reference; each other escape decodes to one that is not.
	if (text.includes("\\u")) addRefsAsWritten(new JsonEscapeDecoder().decode(text), into);
}

/** The hashes of the blob references `text` names, as {@link addBlobRefHashes} finds them. */
export function blobRefHashes(text: string): Set<string> {
	const hashes = new Set<string>();
	addBlobRefHashes(text, hashes);
	return hashes;
}

/**
 * Characters at the end of a text seen so far that a reference ending in a later piece can start in: one fewer
 * than a reference spans ({@link BLOB_PREFIX} and 64 hex digits). One that ends in the text so far is found in it.
 */
const BLOB_REF_OPEN_CHARS = BLOB_PREFIX.length + 64 - 1;

/** The references {@link addRefsAsWritten} finds in a text that arrives in pieces, one a piece edge cuts too. */
class RefsAsWrittenScanner {
	/** The last {@link BLOB_REF_OPEN_CHARS} characters of the text so far. */
	#tail: string;

	constructor(
		readonly into: Set<string>,
		tail = "",
	) {
		this.#tail = tail;
	}

	/** The last characters of the text so far, where a reference that ends in a later piece can start. */
	get tail(): string {
		return this.#tail;
	}

	add(piece: string): void {
		// A reference that starts in the tail and ends in `piece` ends within its first BLOB_REF_OPEN_CHARS characters.
		addRefsAsWritten(this.#tail + piece.slice(0, BLOB_REF_OPEN_CHARS), this.into);
		addRefsAsWritten(piece, this.into);
		this.#tail = (piece.length >= BLOB_REF_OPEN_CHARS ? piece : this.#tail + piece).slice(-BLOB_REF_OPEN_CHARS);
	}
}

/**
 * Where a {@link BlobRefScanner} stopped: the end of the text so far as it stands and decoded, and the escape it
 * ends inside, which is all a reference that ends in a later piece needs from it.
 */
export interface BlobRefCarry {
	readonly asWritten: string;
	readonly decoded: string;
	readonly cut: string;
}

/**
 * The blob references a text that arrives in pieces names, the ones {@link addBlobRefHashes} finds in the
 * whole text: also one that straddles two or more pieces, found where the end of the text so far meets the
 * next piece, in the text as it stands and in its decoded text, where a piece edge can cut an escape too.
 */
export class BlobRefScanner {
	/** The hashes found so far. */
	readonly hashes: Set<string>;
	readonly #asWritten: RefsAsWrittenScanner;
	readonly #decoded: RefsAsWrittenScanner;
	readonly #decoder: JsonEscapeDecoder;

	/**
	 * A scanner that adds the hashes it finds to `into`. With `carry` ({@link BlobRefCarry}, another scanner's
	 * {@link carry}), it goes on where that one stopped, and finds only the references that end in what it adds.
	 */
	constructor(into: Set<string> = new Set(), carry?: BlobRefCarry) {
		this.hashes = into;
		this.#asWritten = new RefsAsWrittenScanner(into, carry?.asWritten);
		this.#decoded = new RefsAsWrittenScanner(into, carry?.decoded);
		this.#decoder = new JsonEscapeDecoder(carry?.cut);
	}

	add(piece: string): void {
		this.#asWritten.add(piece);
		this.#decoded.add(this.#decoder.decode(piece));
	}

	/** Where this scanner stopped, for a scanner that goes on with the text that follows. */
	carry(): BlobRefCarry {
		return { asWritten: this.#asWritten.tail, decoded: this.#decoded.tail, cut: this.#decoder.cut };
	}
}

/**
 * The blob references a transcript names, read from its bytes or its text as they arrive: what
 * {@link addBlobRefHashes} finds in their whole text ({@link BlobRefScanner} over their UTF-8 decoding, so a piece
 * edge may cut a character, an escape or a reference). `omp gc --backfill-refs` and a session's open both decide
 * which blobs a transcript names with it, from the bytes a read of the transcript without a view gives (its stored
 * bytes with the title slot a store keeps beside them laid over their head), so the open repairs the references the
 * backfill writes. It holds no line and no record: only a scanner's carry and an unfinished UTF-8 sequence.
 */
export class TranscriptBlobRefs {
	readonly #text: BlobRefScanner;
	/** Made by the first bytes read: a reader of text alone needs none. */
	#utf8: TextDecoder | undefined;

	/** A reader that adds the hashes it finds to `hashes`. */
	constructor(readonly hashes: Set<string> = new Set()) {
		this.#text = new BlobRefScanner(hashes);
	}

	/** Read the transcript's next bytes. */
	add(bytes: Uint8Array): void {
		const text = (this.#utf8 ??= new TextDecoder()).decode(bytes, { stream: true });
		if (text !== "") this.#text.add(text);
	}

	/** Read the transcript's next text, after the bytes read before it. */
	addText(text: string): void {
		this.#flush();
		this.#text.add(text);
	}

	/** The transcript ended: a UTF-8 sequence its last bytes left open reads as replaced. The hashes found. */
	end(): Set<string> {
		this.#flush();
		return this.hashes;
	}

	#flush(): void {
		const rest = this.#utf8?.decode() ?? "";
		if (rest !== "") this.#text.add(rest);
	}
}

/**
 * A reused blob older than this gets its mtime refreshed (metadata only, never
 * its bytes) so `omp gc`'s write-grace window still covers a blob whose new
 * reference has not reached a session file yet. Younger blobs are left alone.
 */
const BLOB_REUSE_TOUCH_MS = 60_000;

/**
 * Staging file an atomic blob or sidecar write renames into place:
 * `.<hash>[.<ext>].<snowflake>.tmp`. Only a killed or crashed writer leaves one
 * behind, so `omp gc` removes the ones older than its write grace.
 */
export const BLOB_STAGING_RE = /^\.[a-f0-9]{64}(?:\.[A-Za-z0-9][A-Za-z0-9._-]{0,31})?\.[0-9a-f]{16}\.tmp$/;

/** Staging path beside `target` matching {@link BLOB_STAGING_RE}. */
export function blobStagingPath(target: string): string {
	return path.join(path.dirname(target), `.${path.basename(target)}.${Snowflake.next()}.tmp`);
}

export interface BlobPutOptions {
	/** Optional file extension for a sidecar hardlink/copy that OS openers can type-detect. */
	extension?: string;
	/**
	 * SHA-256 hex digest of `data` the caller already computed; skips re-hashing.
	 * Must be exactly that digest — a mismatch would file the bytes under the wrong
	 * address. Ignored (the data is hashed) unless it matches {@link BLOB_HASH_RE}.
	 */
	hash?: string;
}

function blobHash(data: Buffer, precomputed: string | undefined): string {
	if (precomputed !== undefined && BLOB_HASH_RE.test(precomputed)) return precomputed;
	return new Bun.SHA256().update(data).digest("hex");
}

export interface BlobPutResult {
	hash: string;
	/** Canonical content-addressed path, always `<dir>/<sha256-hex>`. */
	path: string;
	/** Path with the requested extension when supplied, otherwise the canonical path. */
	displayPath: string;
	get ref(): string;
}

/**
 * Content-addressed blob store for externalizing large binary data (images) from session JSONL files.
 *
 * Files are stored canonically at `<dir>/<sha256-hex>`. Callers may also request
 * a typed sidecar path (`<dir>/<sha256-hex>.<ext>`) for `file://` links and OS
 * image viewers; blob refs and reads still address the extensionless hash path.
 * The SHA-256 hash is computed over the raw binary data (not base64).
 * Content-addressing makes writes idempotent and provides automatic deduplication
 * across sessions. New blobs and copied sidecars are staged to a temp file and
 * renamed into place, so a hash-named file is never observed partially written.
 */

/** Whether `file` already holds `size` bytes; a shorter file is a torn write. */
async function hasCompleteFile(file: string, size: number): Promise<boolean> {
	try {
		return (await fsp.stat(file)).size === size;
	} catch {
		return false;
	}
}

/**
 * Refresh a long-lived reused blob's mtime for gc's write grace. Returns false
 * when the blob was collected before the touch, so the caller writes it again.
 */
function touchReusedBlobSync(blobPath: string, mtimeMs: number): boolean {
	const now = new Date();
	if (now.getTime() - mtimeMs < BLOB_REUSE_TOUCH_MS) return true;
	try {
		fs.utimesSync(blobPath, now, now);
	} catch (err) {
		if (isEnoent(err)) return false;
		logger.debug("Failed to refresh reused blob mtime", { blobPath, error: String(err) });
	}
	return true;
}

async function touchReusedBlob(blobPath: string, mtimeMs: number): Promise<boolean> {
	const now = new Date();
	if (now.getTime() - mtimeMs < BLOB_REUSE_TOUCH_MS) return true;
	try {
		await fsp.utimes(blobPath, now, now);
	} catch (err) {
		if (isEnoent(err)) return false;
		logger.debug("Failed to refresh reused blob mtime", { blobPath, error: String(err) });
	}
	return true;
}

/**
 * Publish `data` at `target` via temp file + rename. When the rename fails
 * because a racing writer already published the same content (Windows refuses
 * to replace a file a reader holds open), the existing complete file wins.
 */
function writeFileAtomicSync(target: string, data: Buffer): void {
	const tempPath = blobStagingPath(target);
	try {
		fs.writeFileSync(tempPath, data);
		fs.renameSync(tempPath, target);
	} catch (err) {
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Never staged, or already renamed away.
		}
		if (fs.statSync(target, { throwIfNoEntry: false })?.size === data.length) return;
		throw err;
	}
}

async function writeFileAtomic(target: string, data: Buffer): Promise<void> {
	const tempPath = blobStagingPath(target);
	try {
		await Bun.write(tempPath, data);
		await fsp.rename(tempPath, target);
	} catch (err) {
		try {
			await fsp.unlink(tempPath);
		} catch {
			// Never staged, or already renamed away.
		}
		if (await hasCompleteFile(target, data.length)) return;
		throw err;
	}
}

async function ensureDisplayPath(blobPath: string, displayPath: string, data: Buffer): Promise<void> {
	if (displayPath === blobPath) return;
	if (await hasCompleteFile(displayPath, data.length)) return;
	try {
		await fsp.link(blobPath, displayPath);
		return;
	} catch (err) {
		// EEXIST here is a torn sidecar or a racing writer: replace it.
		if (!isEexist(err)) {
			logger.debug("Blob display hardlink failed; falling back to copy", {
				blobPath,
				displayPath,
				error: String(err),
			});
		}
	}
	await writeFileAtomic(displayPath, data);
}

function ensureDisplayPathSync(blobPath: string, displayPath: string, data: Buffer): void {
	if (displayPath === blobPath) return;
	if (fs.statSync(displayPath, { throwIfNoEntry: false })?.size === data.length) return;
	try {
		fs.linkSync(blobPath, displayPath);
		return;
	} catch (err) {
		if (!isEexist(err)) {
			logger.debug("Blob display hardlink failed; falling back to copy", {
				blobPath,
				displayPath,
				error: String(err),
			});
		}
	}
	writeFileAtomicSync(displayPath, data);
}

/**
 * A second store behind the local blob store, for the blobs a session
 * references and cannot draw again: the SQL session storage's blob table. A
 * session resumed on a machine whose blob store lacks them reads them back
 * from it.
 */
export interface SessionBlobTier {
	/**
	 * Queue `data` (its SHA-256 `hash`) for the tier. It lands before any
	 * transcript write that names it, so no transcript the tier's storage
	 * holds names a blob the tier lacks; bytes that do not hash to `hash` are
	 * never stored.
	 */
	store(hash: string, data: Buffer, mimeType: string | undefined): void;
	/** Of `hashes`, the ones the tier holds, each with its size in bytes. */
	sizes(hashes: readonly string[]): Promise<Map<string, number>>;
	/**
	 * Read the tier's bytes of `hashes` in batches bounded by bytes, handing each
	 * blob to `visit` before the next batch is read.
	 */
	read(hashes: readonly string[], visit: (hash: string, data: Buffer) => Promise<void>): Promise<void>;
	/**
	 * Rewrite each of `hashes`' rows whose bytes do not hash to its key, from
	 * `local`'s bytes when they do; answers how many it rewrote.
	 */
	repair(hashes: readonly string[], local: (hash: string) => Promise<Buffer | null>): Promise<number>;
	/**
	 * Record that the session at `sessionPath` names `hashes`, once the queued
	 * ones among them land, so a delete of another session keeps their rows.
	 * A session written before the tier has no such rows of its own.
	 */
	reference(sessionPath: string, hashes: readonly string[]): Promise<void>;
	/**
	 * `omp gc`'s sweep: delete the blobs created before `beforeMs` that no
	 * session's references name and `referenced` (the hashes named in any
	 * transcript gc read) lacks. Without `apply`, only counts.
	 */
	sweep(referenced: ReadonlySet<string>, beforeMs: number, apply: boolean): Promise<SessionBlobSweep>;
	/**
	 * Whether the tier's references are complete: a full backfill (`omp gc --backfill-refs --apply`) wrote the
	 * references of every stored session's blobs and then this mark. Optional: a tier without it is never marked.
	 */
	referencesComplete?(): Promise<boolean>;
	/**
	 * The mark {@link referencesComplete} reads, with the time (milliseconds since the epoch, the backfilling
	 * machine's clock) its backfill started, before it read the first transcript, and where the store's own record of
	 * the session writes stood then ({@link writePosition}): the references vouch for every transcript not recorded
	 * written since and every blob the tier held then. `gc` reads the transcripts recorded written since and keeps
	 * the blobs the tier took since the time. Undefined without the mark.
	 */
	referencesMark?(): Promise<{ at: number; position: number } | undefined>;
	/**
	 * Write the mark {@link referencesMark} reads, in place of any earlier one; only once every stored session's
	 * references are written by a backfill that started at `at`, when the write record stood at `position`.
	 */
	markReferencesComplete?(at: number, position: number): Promise<void>;
	/**
	 * Remove the mark {@link referencesMark} reads. A backfill that could not read the write position tells its
	 * reader that every sweep reads every transcript; a mark an earlier backfill left would make that untrue, so
	 * the refused backfill takes it away. The full scan is the safe direction: it reads what the record cannot
	 * place.
	 */
	clearReferencesMark?(): Promise<void>;
	/**
	 * Where the store's own record of the session writes stands now: a value no writer sets, which every write of
	 * every build moves on (SQL: the database's clock in a column it sets, or PostgreSQL's transaction ids), at or
	 * before the start of every write still open. Undefined when the store keeps no such record; `refused` when it
	 * keeps one but cannot say where the open writes started (a MySQL login without the PROCESS privilege).
	 */
	writePosition?(): Promise<number | { refused: string } | undefined>;
	/**
	 * Wait, within a bound, for every session write open now to end, so that a deleting sweep listing after this
	 * sees each write that started before it. `oldest` is the earliest start among those writes as a
	 * {@link writePosition} (undefined when none was open), or `refused` says why the store cannot wait for them:
	 * it cannot see them, or one was still open at the bound.
	 */
	settleWrites?(): Promise<{ oldest: number | undefined } | { refused: string }>;
	/** The session paths the record says were written at or after `position`, or why it cannot tell. */
	writtenSince?(position: number): Promise<{ paths: Set<string> } | { refused: string }>;
	/**
	 * The backfill's {@link reference}: record that `sessionPath` names those of `hashes` the tier holds, under
	 * no session's claim, so a session another process holds gets them too (a reference only keeps a blob).
	 */
	backfillReferences?(sessionPath: string, hashes: readonly string[]): Promise<void>;
	/** Of `hashes`, the ones a session's reference names. */
	referenced?(hashes: readonly string[]): Promise<Set<string>>;
	/** Of `hashes`, the ones the tier holds in a row created before `beforeMs`. */
	heldBefore?(hashes: readonly string[], beforeMs: number): Promise<Set<string>>;
}

/** What {@link SessionBlobTier.sweep} found and deleted. */
export interface SessionBlobSweep {
	candidates: number;
	deleted: number;
	bytes: number;
}

export class BlobStore {
	constructor(
		readonly dir: string,
		/** The tier behind this store, if it has one. */
		readonly tier?: SessionBlobTier,
	) {}

	/** Hand `data`, stored here under `hash`, to the tier; no-op without a tier. */
	mirror(hash: string, data: Buffer, mimeType: string | undefined): void {
		this.tier?.store(hash, data, mimeType);
	}

	/**
	 * Write binary data to the blob store.
	 * @returns SHA-256 hex hash of the data
	 */
	async put(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		const hash = blobHash(data, options?.hash);
		const blobPath = path.join(this.dir, hash);
		const extension = normalizeBlobExtension(options?.extension);
		const displayPath = extension ? `${blobPath}.${extension}` : blobPath;
		const result = {
			hash,
			path: blobPath,
			displayPath,
			get ref() {
				return `${BLOB_PREFIX}${hash}`;
			},
		};

		// Content-addressed: a same-length file already holds these bytes. A
		// shorter one is a torn write and is rewritten.
		let stored: fs.Stats | undefined;
		try {
			stored = await fsp.stat(blobPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (!stored || stored.size !== data.length || !(await touchReusedBlob(blobPath, stored.mtimeMs))) {
			await writeFileAtomic(blobPath, data);
		}
		await ensureDisplayPath(blobPath, displayPath, data);
		return result;
	}

	/**
	 * Synchronous variant of {@link put}. Use on persistence hot paths where the caller
	 * cannot afford the microtask hops of the async version (e.g. OOM-safe session writes).
	 * Returns once the bytes are in the kernel page cache.
	 */
	putSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		const hash = blobHash(data, options?.hash);
		const blobPath = path.join(this.dir, hash);
		const extension = normalizeBlobExtension(options?.extension);
		const displayPath = extension ? `${blobPath}.${extension}` : blobPath;
		const result = {
			hash,
			path: blobPath,
			displayPath,
			get ref() {
				return `${BLOB_PREFIX}${hash}`;
			},
		};
		const stored = fs.statSync(blobPath, { throwIfNoEntry: false });
		if (!stored || stored.size !== data.length || !touchReusedBlobSync(blobPath, stored.mtimeMs)) {
			try {
				writeFileAtomicSync(blobPath, data);
			} catch (err) {
				if (!isEnoent(err)) throw err;
				fs.mkdirSync(this.dir, { recursive: true });
				writeFileAtomicSync(blobPath, data);
			}
		}
		ensureDisplayPathSync(blobPath, displayPath, data);
		return result;
	}

	/** Read blob by hash, returns Buffer or null if not found. */
	async get(hash: string): Promise<Buffer | null> {
		const blobPath = path.join(this.dir, hash);
		try {
			const file = Bun.file(blobPath);
			const ab = await file.arrayBuffer();
			return Buffer.from(ab);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Synchronous variant of {@link get}. */
	getSync(hash: string): Buffer | null {
		const blobPath = path.join(this.dir, hash);
		try {
			return fs.readFileSync(blobPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/** Stored byte length without reading the blob; null when it is absent. */
	sizeSync(hash: string): number | null {
		try {
			return fs.statSync(path.join(this.dir, hash)).size;
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	}

	/**
	 * Stored byte length without reading the blob; null when it is absent
	 * (ENOENT or ENOTDIR). Any other error, such as a store it may not read,
	 * is thrown.
	 */
	async size(hash: string): Promise<number | null> {
		try {
			return (await fsp.stat(path.join(this.dir, hash))).size;
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) return null;
			throw err;
		}
	}

	/** Where the blob `hash` is stored, whether or not it exists. */
	blobPath(hash: string): string {
		return path.join(this.dir, hash);
	}

	/** Check if a blob exists. */
	async has(hash: string): Promise<boolean> {
		try {
			await fsp.access(path.join(this.dir, hash));
			return true;
		} catch {
			return false;
		}
	}
}

/** Check if a data string is a blob reference. */
export function isBlobRef(data: string): boolean {
	return data.startsWith(BLOB_PREFIX);
}

/**
 * Extract the SHA-256 hash from a blob reference string.
 *
 * Returns null when the string is not a blob ref, or when the suffix is not a
 * canonical 64-char lowercase hex hash. Rejecting non-hash suffixes here is the
 * single choke point that keeps every resolution path confined to the blob dir:
 * `get`/`getSync` feed this value into `path.join(this.dir, hash)`, so an
 * unvalidated `../` suffix would otherwise escape the store and read arbitrary files.
 */
export function parseBlobRef(data: string): string | null {
	if (!data.startsWith(BLOB_PREFIX)) return null;
	const hash = data.slice(BLOB_PREFIX.length);
	if (!BLOB_HASH_RE.test(hash)) {
		logger.warn("Rejected malformed blob reference", { suffix: hash });
		return null;
	}
	return hash;
}

/** Identify provider transport image data URLs so persistence can externalize and restore them losslessly. */
export function isImageDataUrl(data: string): boolean {
	return data.startsWith("data:image/") && data.includes(";base64,");
}

/**
 * Externalize a provider image data URL to the blob store, returning a blob reference.
 * The full data URL string is preserved so transport-native history can be reconstructed on resume.
 */
export async function externalizeImageDataUrl(blobStore: BlobStore, dataUrl: string): Promise<string> {
	if (isBlobRef(dataUrl)) return dataUrl;
	const { ref } = await blobStore.put(Buffer.from(dataUrl, "utf8"));
	return ref;
}

/**
 * Synchronous variant of {@link externalizeImageDataUrl}. With `mirror`, the
 * blob also goes to the store's tier (see {@link BlobStore.mirror}).
 */
export function externalizeImageDataUrlSync(
	blobStore: BlobStore,
	dataUrl: string,
	options?: { mirror?: boolean },
): string {
	if (isBlobRef(dataUrl)) return dataUrl;
	const data = Buffer.from(dataUrl, "utf8");
	const { hash, ref } = blobStore.putSync(data);
	if (options?.mirror) blobStore.mirror(hash, data, dataUrl.slice("data:".length, dataUrl.indexOf(";")));
	return ref;
}

/**
 * Externalize an image's base64 data to the blob store, returning a blob reference.
 * If the data is already a blob reference, returns it unchanged.
 */
export async function externalizeImageData(
	blobStore: BlobStore,
	base64Data: string,
	mimeType?: string,
): Promise<string> {
	if (isBlobRef(base64Data)) return base64Data;
	const buffer = Buffer.from(base64Data, "base64");
	const { ref } = await blobStore.put(buffer, {
		extension: blobExtensionForImageMimeType(mimeType),
	});
	return ref;
}

/**
 * Synchronous variant of {@link externalizeImageData}. With `mirror`, the
 * blob also goes to the store's tier (see {@link BlobStore.mirror}).
 */
export function externalizeImageDataSync(
	blobStore: BlobStore,
	base64Data: string,
	mimeType?: string,
	options?: { mirror?: boolean },
): string {
	if (isBlobRef(base64Data)) return base64Data;
	const data = Buffer.from(base64Data, "base64");
	const { hash, ref } = blobStore.putSync(data, { extension: blobExtensionForImageMimeType(mimeType) });
	if (options?.mirror) blobStore.mirror(hash, data, mimeType);
	return ref;
}

/**
 * Resolve an externalized provider image data URL back to its original string.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns the reference as-is.
 */
export async function resolveImageDataUrl(blobStore: BlobStore, data: string): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash);
	if (!buffer) {
		logger.warn("Blob not found for persisted image data URL", { hash });
		return data;
	}
	return buffer.toString("utf8");
}

/** Synchronous variant of {@link resolveImageDataUrl}. */
export function resolveImageDataUrlSync(blobStore: BlobStore, data: string): string {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = blobStore.getSync(hash);
	if (!buffer) {
		logger.warn("Blob not found for persisted image data URL", { hash });
		return data;
	}
	return buffer.toString("utf8");
}

/**
 * Resolve a blob reference back to base64 data.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns a placeholder.
 */
export async function resolveImageData(blobStore: BlobStore, data: string): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash);
	if (!buffer) {
		logger.warn("Blob not found for image reference", { hash });
		return data; // Return the ref as-is; downstream will see invalid base64 but won't crash
	}
	return buffer.toString("base64");
}

/** Synchronous variant of {@link resolveImageData}. */
export function resolveImageDataSync(blobStore: BlobStore, data: string): string {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = blobStore.getSync(hash);
	if (!buffer) {
		logger.warn("Blob not found for image reference", { hash });
		return data;
	}
	return buffer.toString("base64");
}

/**
 * Price a persisted frame payload without reading it, then read it only if the
 * snapcompact frame budget keeps it. Missing blobs are dropped instead of sent
 * to a provider as storage references.
 */
export function lazyImageDataSync(blobStore: BlobStore, data: string): LazyFrameData | undefined {
	const hash = parseBlobRef(data);
	if (!hash) return isBlobRef(data) ? undefined : { bytes: data.length, read: () => data };
	const size = blobStore.sizeSync(hash);
	if (size === null) {
		logger.warn("Blob not found for image reference", { hash });
		return undefined;
	}
	return { bytes: Math.ceil(size / 3) * 4, read: () => resolveImageDataSync(blobStore, data) };
}
