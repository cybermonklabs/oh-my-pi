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
	 * `omp gc`'s sweep: delete the blobs that no session's references name
	 * and `referenced` (the hashes named in any transcript gc read) lacks,
	 * once they have stayed so for `graceMs`: a sweep records such a blob, and
	 * a later sweep on the same machine deletes it when `graceMs` has passed
	 * since by every clock it reads, the machine's boot clock included, and no
	 * write has claimed it since. A blob whose age the clocks do not establish
	 * stays, and is counted. Without `apply`, only counts.
	 */
	sweep(referenced: ReadonlySet<string>, graceMs: number, apply: boolean): Promise<SessionBlobSweep>;
	/**
	 * Whether the tier's references are complete: a full backfill (`omp gc --blobs --backfill-refs`) wrote
	 * the references of every stored session's blobs and then this mark, so `gc` takes the blobs stored
	 * sessions name from the references instead of reading every transcript. Optional: a tier without it is
	 * never marked.
	 */
	referencesComplete?(): Promise<boolean>;
	/** Write the mark {@link referencesComplete} reads; only once every stored session's references are written. */
	markReferencesComplete?(): Promise<void>;
	/**
	 * The backfill's {@link reference}: record that `sessionPath` names those of `hashes` the tier holds, under
	 * no session's claim, so a session another process holds gets them too (a reference only keeps a blob).
	 */
	backfillReferences?(sessionPath: string, hashes: readonly string[]): Promise<void>;
	/** Of `hashes`, the ones a session's reference names. */
	referenced?(hashes: readonly string[]): Promise<Set<string>>;
}

/**
 * What {@link SessionBlobTier.sweep} found and deleted, and what it kept that it would have judged. Each row the
 * sweep judged (a candidate, or a part of one that it found unused and past the grace) is in one count of
 * `deleted`, `marked`, `claimed`, `unaged` and `gone`; a part that goes with its parent is in the parent's
 * `deleted`. A part a transcript names, that another blob or session references, or that is inside the grace and
 * unchanged since the sweep chose it is not judged, stays, and is in none.
 */
export interface SessionBlobSweep {
	candidates: number;
	/** Candidates deleted, each with its parts. */
	deleted: number;
	bytes: number;
	/**
	 * Rows kept for a later sweep to delete, candidates and parts alike (a part kept while its parent went
	 * included): this sweep recorded them unused, or an earlier one did and the write grace has not passed since
	 * by every clock. Set only when there are some.
	 */
	marked?: number;
	/**
	 * Rows kept because the clocks the sweep read disagreed on their age (a clock moved, or two readings came
	 * from different clocks): old by one reading and new by another. Set only when there are some.
	 */
	unaged?: number;
	/**
	 * Rows kept because a write took them after the sweep chose them, candidates and parts alike: a claim changed
	 * the row's claim generation, another collector deleted it and a write landed it again, a write began to
	 * reference it, or a write stamped it since an earlier sweep recorded it. Set only when there are some.
	 */
	claimed?: number;
	/** Candidates whose rows another collector deleted before this sweep locked them. Set only when there are some. */
	gone?: number;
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

/**
 * `text` with its JSON string escapes decoded, read left to right as `JSON.parse` reads a string's
 * contents: `\uXXXX` and the short escapes become their characters, `\\` one backslash, and an escape
 * JSON does not have stays as it is. Decoding a whole line decodes every string in it the way a reader
 * of the line does, since valid JSON has no backslash outside its strings, so a blob reference a reader
 * finds by parsing the line is found in the decoded text, however it is spelled (`\u0062lob:sha256:…`
 * names the same blob as `blob:sha256:…`). For text that arrives in pieces, `carry` is what the
 * previous piece left: an escape its end cut, which this piece completes; answers the decoded text
 * and the escape this piece's end cut, if any, for the next call.
 */
export function decodeJsonEscapes(text: string, carry = ""): { text: string; carry: string } {
	const input = carry + text;
	let out = "";
	let copied = 0;
	let at = input.indexOf("\\");
	while (at >= 0) {
		out += input.slice(copied, at);
		const kind = input[at + 1];
		if (kind === undefined) return { text: out, carry: input.slice(at) };
		if (kind === "u") {
			const digits = input.slice(at + 2, at + 6);
			if (/^[0-9a-fA-F]{4}$/.test(digits)) {
				out += String.fromCharCode(Number.parseInt(digits, 16));
				copied = at + 6;
			} else if (digits.length < 4 && /^[0-9a-fA-F]*$/.test(digits)) {
				return { text: out, carry: input.slice(at) };
			} else {
				out += "\\u";
				copied = at + 2;
			}
		} else {
			out += JSON_SHORT_ESCAPES[kind] ?? `\\${kind}`;
			copied = at + 2;
		}
		at = input.indexOf("\\", copied);
	}
	return { text: out + input.slice(copied), carry: "" };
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
