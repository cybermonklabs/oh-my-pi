import { blobExtensionForImageMimeType, normalizeBlobExtension } from "../utils/image-format";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
	BLOB_HASH_RE,
	BLOB_PREFIX,
	isBlobRef,
	parseBlobRef as parseCanonicalBlobRef,
} from "@oh-my-pi/pi-ai/utils/blob-ref";
<<<<<<< HEAD
import { isEexist, isEnoent, logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { BlobFiles } from "@oh-my-pi/pi-tui/native/blobs";
||||||| 571236a1085b
import { isEexist, isEnoent, logger, Snowflake } from "@oh-my-pi/pi-utils";
=======
import { getBlobsDir, isEexist, isEnoent, isEnotdir, logger, Snowflake } from "@oh-my-pi/pi-utils";
>>>>>>> 0937feb22ad2
import type { LazyFrameData } from "@oh-my-pi/snapcompact";

export { BLOB_HASH_RE, BLOB_PREFIX, isBlobRef };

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

function blobPutResult(dir: string, hash: string, extension?: string): BlobPutResult {
	const blobPath = path.join(dir, hash);
	const ext = normalizeBlobExtension(extension);
	return {
		hash,
		path: blobPath,
		displayPath: ext ? `${blobPath}.${ext}` : blobPath,
		get ref() {
			return `${BLOB_PREFIX}${hash}`;
		},
	};
}

/** Locate a cached attachment for display without decoding its content. */
export function cachedBlobDisplayPath(
	data: string,
	mimeType: string | undefined,
	dir = getBlobsDir(),
): string | undefined {
	const hash = parseCanonicalBlobRef(data);
	if (!hash) return undefined;
	const { displayPath } = blobPutResult(dir, hash, blobExtensionForImageMimeType(mimeType));
	return fs.statSync(displayPath, { throwIfNoEntry: false })?.isFile() ? displayPath : undefined;
}

/** Prefer the typed file for opening an attachment; the canonical file also works. */
export function cachedImageAttachment(data: string, mimeType?: string): string | undefined {
	return cachedBlobDisplayPath(data, mimeType) ?? (mimeType ? cachedBlobDisplayPath(data, undefined) : undefined);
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
		const stored = await fsp.stat(file);
		return stored.isFile() && stored.size === size;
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

async function writeFileAtomic(target: string, data: Buffer | string, size: number): Promise<void> {
	const tempPath = blobStagingPath(target);
	try {
		if (typeof data === "string") await fsp.copyFile(data, tempPath);
		else await Bun.write(tempPath, data);
		await fsp.rename(tempPath, target);
	} catch (err) {
		try {
			await fsp.unlink(tempPath);
		} catch {
			// Never staged, or already renamed away.
		}
		if (await hasCompleteFile(target, size)) return;
		throw err;
	}
}

async function ensureDisplayPath(blobPath: string, displayPath: string, data: Buffer | number): Promise<boolean> {
	if (displayPath === blobPath) return false;
	const size = typeof data === "number" ? data : data.length;
	if (await hasCompleteFile(displayPath, size)) return false;
	try {
		await fsp.link(blobPath, displayPath);
		return true;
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
	await writeFileAtomic(displayPath, typeof data === "number" ? blobPath : data, size);
	return true;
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
	/** Write one blob to the caller's staging path without buffering it whole. Return the byte count. */
	readToFile?(hash: string, destination: string): Promise<number>;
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
	/** Whether a successful full reference backfill marked this tier complete. */
	referencesComplete?(): Promise<boolean>;
	/** Mark references complete only after every stored transcript's references have been backfilled. */
	markReferencesComplete?(): Promise<void>;
	/**
	 * Add references without claiming the session: a backfill must cover sessions another process holds too.
	 * Every hash is referenced, including one the tier lacks. Existing blob rows take the ordinary reference-write locks.
	 */
	backfillReferences?(sessionPath: string, hashes: readonly string[]): Promise<void>;
	/** Of `hashes`, those named by any reference. */
	referenced?(hashes: readonly string[]): Promise<Set<string>>;
	/**
	 * Hashes referenced by stored sessions, excluding dangling paths and parted blobs' own references.
	 * Marked GC follows these roots' part lists so missing part-reference rows cannot hide needed parts.
	 */
	referenceRoots?(): Promise<Set<string>>;
	/**
	 * `omp gc`'s sweep: delete the blobs created before `beforeMs` that no
	 * session's references name and `referenced` (the hashes GC read from
	 * transcripts or complete references, with the parts each parted one lists) lacks, and the
	 * parts of a deleted parted blob that `referenced` lacks. Without `apply`,
	 * only counts.
	 */
	sweep(referenced: ReadonlySet<string>, beforeMs: number, apply: boolean): Promise<SessionBlobSweep>;
	/**
	 * The parts each parted blob of `hashes` lists in its own row, one level, as the tier reads it back; a blob
	 * the tier lacks or holds whole is not in the answer. gc keeps them with each blob a transcript names,
	 * whatever references name them.
	 */
	blobParts?(hashes: readonly string[]): Promise<Map<string, string[]>>;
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
		const result = blobPutResult(this.dir, hash, options?.extension);
		const { path: blobPath, displayPath } = result;

		// Content-addressed: a same-length file already holds these bytes. A
		// shorter one is a torn write and is rewritten.
		let stored: fs.Stats | undefined;
		try {
			stored = await fsp.stat(blobPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (!stored || stored.size !== data.length || !(await touchReusedBlob(blobPath, stored.mtimeMs))) {
			await writeFileAtomic(blobPath, data, data.length);
		}
		await ensureDisplayPath(blobPath, displayPath, data);
		return result;
	}

	/** Verify and move a caller-owned staging file on the blob store's filesystem. */
	async putFile(source: string, options: { hash: string; extension?: string }): Promise<BlobPutResult> {
		const { hash, extension } = options;
		if (!BLOB_HASH_RE.test(hash)) throw new Error("Invalid session blob hash");
		const digest = new Bun.SHA256();
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		let size = 0;
		const file = await fsp.open(source, "r");
		try {
			for (;;) {
				const { bytesRead } = await file.read(buffer);
				if (bytesRead === 0) break;
				digest.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
				size += bytesRead;
			}
		} finally {
			await file.close();
		}
		if (digest.digest("hex") !== hash) throw new Error(`Session blob does not hash to ${hash}`);
		const result = blobPutResult(this.dir, hash, extension);
		await fsp.rename(source, result.path);
		await ensureDisplayPath(result.path, result.displayPath, size);
		return result;
	}

	/** Retry a typed sidecar from the verified canonical file without reading its bytes. */
	async restoreDisplayPath(hash: string, extension: string): Promise<boolean> {
		if (!BLOB_HASH_RE.test(hash)) return false;
		const { path: blobPath, displayPath } = blobPutResult(this.dir, hash, extension);
		const size = await this.size(hash);
		return size !== null && (await ensureDisplayPath(blobPath, displayPath, size));
	}

	/**
	 * Synchronous variant of {@link put}. Use on persistence hot paths where the caller
	 * cannot afford the microtask hops of the async version (e.g. OOM-safe session writes).
	 * Returns once the bytes are in the kernel page cache.
	 */
	putSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		const hash = blobHash(data, options?.hash);
		const result = blobPutResult(this.dir, hash, options?.extension);
		const { path: blobPath, displayPath } = result;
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

	/** Detached consumers lose the retained digest when these bytes become inline image data. */
	async get(hash: string, verifyHash = false): Promise<Buffer | null> {
		const blobPath = path.join(this.dir, hash);
		try {
			const file = Bun.file(blobPath);
			const ab = await file.arrayBuffer();
			const buffer = Buffer.from(ab);
			if (verifyHash && blobHash(buffer, undefined) !== hash) {
				throw new Error(`Session blob does not hash to ${hash}`);
			}
			return buffer;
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

/** A file whose whole content became an image, with the size and mtime it had when read. */
interface SourceFile {
	readonly path: string;
	readonly size: number;
	readonly mtimeMs: number;
}

/** Noted source files by the sha256 of their bytes (see {@link noteBlobSourceFile}). */
const sourceFiles = new Map<string, SourceFile>();
/** Source files are noted only once a terminal may read them ({@link terminalBlobFiles}). */
let notingSources = false;

/**
 * Remember that `bytes` are the whole of `file` as read, with `stat` taken before the read: a
 * terminal may load the image from it while it keeps that size and mtime.
 */
export function noteBlobSourceFile(
	bytes: Uint8Array,
	file: string,
	stat: { readonly size: number; readonly mtimeMs: number },
): void {
	if (!notingSources || stat.size !== bytes.byteLength) return;
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	sourceFiles.set(hash, { path: file, size: stat.size, mtimeMs: stat.mtimeMs });
}

/** `file`'s stats when it is a regular file; undefined when absent or not one. */
async function regularFile(file: string): Promise<fs.Stats | undefined> {
	try {
		const stat = await fsp.stat(file);
		return stat.isFile() ? stat : undefined;
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
}

/**
 * Image files for pi-tui terminals that read them from disk (kitty `t=f`), backed by `store`:
 * the stored blob, else a noted source file ({@link noteBlobSourceFile}) whose size and mtime
 * still match, else the bytes written to the store now. Paths are canonical.
 */
export function terminalBlobFiles(store: BlobStore): BlobFiles {
	notingSources = true;
	return {
		async file(id, bytes, mime) {
			if (!BLOB_HASH_RE.test(id)) return null;
			const blobPath = path.join(store.dir, id);
			if ((await regularFile(blobPath))?.size === bytes.byteLength) return fsp.realpath(blobPath);
			const source = sourceFiles.get(id);
			if (source) {
				const current = await regularFile(source.path);
				if (current?.size === source.size && current.mtimeMs === source.mtimeMs) return fsp.realpath(source.path);
				sourceFiles.delete(id);
			}
			const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const stored = await store.put(data, { hash: id, extension: blobExtensionForImageMimeType(mime) });
			return fsp.realpath(stored.path);
		},
	};
}

/**
 * Extract the SHA-256 hash from a blob reference string.
 *
 * Returns null when the string is not a blob ref, or when the suffix is not a
 * canonical 64-char lowercase hex hash. Rejecting non-hash suffixes here is the
 * single choke point that keeps every resolution path confined to the blob dir:
 * `get`/`getSync` feed this value into `path.join(this.dir, hash)`, so an
 * unvalidated `../` suffix would otherwise escape the store and read arbitrary files.
 * The prefix and hash grammar come from `@oh-my-pi/pi-ai/utils/blob-ref`.
 */
export function parseBlobRef(data: string): string | null {
	if (!isBlobRef(data)) return null;
	const hash = parseCanonicalBlobRef(data);
	if (!hash) {
		logger.warn("Rejected malformed blob reference", { suffix: data.slice(BLOB_PREFIX.length) });
		return null;
	}
	return hash;
}

const AUDIO_EXTENSION_BY_MIME: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/wave": "wav",
	"audio/x-wav": "wav",
	"audio/mp4": "m4a",
	"audio/m4a": "m4a",
	"audio/x-m4a": "m4a",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
	"audio/pcm": "pcm",
};

/** Resolve a safe display-file extension from an audio MIME type. */
export function blobExtensionForAudioMimeType(mimeType: string | undefined): string | undefined {
	if (!mimeType) return undefined;
	const lower = mimeType.toLowerCase().split(";")[0]?.trim();
	if (!lower) return undefined;
	return AUDIO_EXTENSION_BY_MIME[lower];
}

/** Identify provider transport image data URLs so persistence can externalize and restore them losslessly. */
export function isImageDataUrl(data: string): boolean {
	return data.startsWith("data:image/") && data.includes(";base64,");
}

/** Identify provider transport audio data URLs so persistence can externalize and restore them losslessly. */
export function isAudioDataUrl(data: string): boolean {
	return data.startsWith("data:audio/") && data.includes(";base64,");
}

/**
 * Externalize a provider image data URL to the blob store, returning a blob reference.
 * The full data URL string is preserved so transport-native history can be reconstructed on resume.
 * With `mirror`, the blob also goes to the store's tier (see {@link BlobStore.mirror}).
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
 * With `mirror`, the blob also goes to the store's tier (see {@link BlobStore.mirror}).
 */
export function externalizeImageDataSync(
	blobStore: BlobStore,
	base64Data: string,
	mimeType?: string,
	options?: { mirror?: boolean },
): string {
	if (isBlobRef(base64Data)) return base64Data;
<<<<<<< HEAD
	return blobStore.putSync(Buffer.from(base64Data, "base64"), {
		extension: blobExtensionForImageMimeType(mimeType) ?? blobExtensionForAudioMimeType(mimeType),
	}).ref;
||||||| 571236a1085b
	return blobStore.putSync(Buffer.from(base64Data, "base64"), {
		extension: blobExtensionForImageMimeType(mimeType),
	}).ref;
=======
	const data = Buffer.from(base64Data, "base64");
	const { hash, ref } = blobStore.putSync(data, { extension: blobExtensionForImageMimeType(mimeType) });
	if (options?.mirror) blobStore.mirror(hash, data, mimeType);
	return ref;
>>>>>>> 0937feb22ad2
}

/**
 * Resolve an externalized provider image data URL back to its original string.
 * If the data is not a blob reference, returns it unchanged.
 * If the blob is missing, logs a warning and returns the reference as-is.
 */
export async function resolveImageDataUrl(blobStore: BlobStore, data: string, verifyHash = false): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash, verifyHash);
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
 */
export async function resolveImageData(blobStore: BlobStore, data: string, verifyHash = false): Promise<string> {
	const hash = parseBlobRef(data);
	if (!hash) return data;

	const buffer = await blobStore.get(hash, verifyHash);
	if (!buffer) {
		logger.warn("Blob not found for image reference", { hash });
		return data;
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
