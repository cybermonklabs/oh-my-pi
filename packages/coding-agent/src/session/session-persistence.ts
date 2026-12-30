import type { CursorHistoryPayload } from "@oh-my-pi/pi-ai";
import { isAnthropicServerToolHistoryBlock } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { isImageBlock } from "@oh-my-pi/pi-ai/types";
import {
	ContainerPath,
	countNewlines,
	DEEP_JSON_LEVELS,
	isRecord,
	type NestedWalk,
	nestsDeeperThan,
	runNested,
	stringifyDeepJson,
	stringifyJsonIteratively,
} from "@oh-my-pi/pi-utils";
import { PRESERVE_KEY as SNAPCOMPACT_PRESERVE_KEY } from "@oh-my-pi/snapcompact";
import {
	type BlobStore,
	externalizeImageDataSync,
	externalizeImageDataUrlSync,
	isAudioDataUrl,
	isBlobRef,
	isImageDataUrl,
} from "./blob-store";
import type { FileEntry } from "./session-entries";
import { SHAKE_DELTA_TYPE } from "./compaction/types";

export const MAX_PERSIST_CHARS = 500_000;
export const TRUNCATION_NOTICE = "\n\n[Session persistence truncated large content]";
/** Minimum base64 length to externalize to blob store (skip tiny inline images) */
const BLOB_EXTERNALIZE_THRESHOLD = 1024;
const TEXT_CONTENT_KEY = "content";
/** Parent key under which snapcompact persists its base64 PNG frame archive
 *  (`preserveData.snapcompact.frames[]`). Frame objects are image payloads, so
 *  their base64 must externalize to the blob store rather than fall through to
 *  generic string truncation, which appends {@link TRUNCATION_NOTICE} and
 *  corrupts the base64 the provider decodes on resume. */
const SNAPCOMPACT_FRAMES_KEY = "frames";
/** Key of a provider image's URL (OpenAI `input_image`, computer-use screenshot); a data URL there is one blob. */
const IMAGE_URL_KEY = "image_url";
/** Key of a provider audio item's URL (OpenAI `input_audio`, a video's soundtrack); a data URL there is one blob. */
const AUDIO_URL_KEY = "audio_url";

/** First unavailable UTF-16 offset when generic text is clipped, preserving surrogate pairs. */
export function persistedPrefixLength(value: string): number {
	if (value.length <= MAX_PERSIST_CHARS) return value.length;
	const limit = MAX_PERSIST_CHARS - TRUNCATION_NOTICE.length;
	const last = value.charCodeAt(limit - 1);
	return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/** Exact on-disk form of a generic unsigned text field, including surrogate-safe clipping. */
export function persistedText(value: string): string {
	if (value.length <= MAX_PERSIST_CHARS) return value;
	return `${value.slice(0, persistedPrefixLength(value))}${TRUNCATION_NOTICE}`;
}

/** Detect strings damaged by an older persistence pass so loaders can migrate them safely. */
export function isPersistenceTruncatedString(value: unknown): value is string {
	return typeof value === "string" && value.endsWith(TRUNCATION_NOTICE);
}

function isAudioBlock(value: unknown): value is { type: "audio"; data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		(value as { type?: string }).type === "audio" &&
		"data" in value &&
		typeof (value as { data?: string }).data === "string"
	);
}

function isImageMimeType(value: unknown): value is string {
	return typeof value === "string" && value.toLowerCase().startsWith("image/");
}

function isAudioMimeType(value: unknown): value is string {
	return typeof value === "string" && value.toLowerCase().startsWith("audio/");
}

export function isImageDataPayload(value: unknown): value is { data: string; mimeType?: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"data" in value &&
		typeof (value as { data?: string }).data === "string" &&
		(isImageBlock(value) ||
			isAudioBlock(value) ||
			("mimeType" in value &&
				(isImageMimeType((value as { mimeType?: unknown }).mimeType) ||
					isAudioMimeType((value as { mimeType?: unknown }).mimeType))))
	);
}

/**
 * True when an image or audio payload sits in a persistence position whose base64 is
 * externalized to the blob store instead of truncated as a generic string: a
 * `content` image/audio block, a `VideoContent.preview` block, an `images[]`/`audios[]`
 * entry, or a snapcompact frame under `frames[]`.
 */
function isExternalizableImagePosition(
	value: unknown,
	key: string | undefined,
): value is { data: string; mimeType?: string } {
	if (!isImageDataPayload(value)) return false;
	return (
		(key === TEXT_CONTENT_KEY && (isImageBlock(value) || isAudioBlock(value))) ||
		(key === "preview" && isImageBlock(value)) ||
		key === "images" ||
		key === "audios" ||
		key === SNAPCOMPACT_FRAMES_KEY
	);
}

/**
 * Where a node of a session entry holds an image or audio ({@link imageSiteOf}):
 * `data` or `result`, the field of an object node that holds its base64; or
 * `image_url` or `audio_url`, a string node that is itself its URL, of which a
 * data URL is stored whole.
 */
export type ImageSite = "data" | "result" | typeof IMAGE_URL_KEY | typeof AUDIO_URL_KEY;

/**
 * Where `value`, a node under `key` of its holder (an array element under its
 * array's key, at any depth), holds an image or audio: the `data` of a payload at
 * an image position ({@link isExternalizableImagePosition}), the `result` of a
 * generated image (`type: "image_generation_call"`), or `value` itself, a string
 * under `image_url` or `audio_url`. The one rule by which persistence writes it
 * to the blob store and its blob reference in its place, a load resolves that
 * reference ({@link resolvedImageSiteOf}), and store masking keeps it.
 */
function imageSiteOf(value: unknown, key: string | undefined): ImageSite | undefined {
	if (typeof value === "string") return key === IMAGE_URL_KEY || key === AUDIO_URL_KEY ? key : undefined;
	if (typeof value !== "object" || value === null) return undefined;
	if (isExternalizableImagePosition(value, key)) return "data";
	const generated =
		"type" in value &&
		value.type === "image_generation_call" &&
		"result" in value &&
		typeof value.result === "string";
	return generated ? "result" : undefined;
}

/**
 * The {@link imageSiteOf} site of `value` whose blob reference a load resolves:
 * every site but a snapcompact frame's, which stays a reference until context
 * rebuilding draws the frame (`lazyImageDataSync`).
 */
export function resolvedImageSiteOf(value: unknown, key: string | undefined): ImageSite | undefined {
	const site = imageSiteOf(value, key);
	return site === "data" && key === SNAPCOMPACT_FRAMES_KEY ? undefined : site;
}

/**
 * The image `value` holds at `site`, its {@link imageSiteOf} site: `value`
 * itself, a string under `image_url` or `audio_url`, or else its field `site`.
 */
export function imageAt(value: unknown, site: ImageSite): unknown {
	return typeof value === "string" ? value : (value as Record<string, unknown>)[site];
}

/**
 * The {@link imageSiteOf} site of `value` whose image a persisted line
 * externalizes: a data URL, or base64 that is no blob reference yet and at
 * least {@link BLOB_EXTERNALIZE_THRESHOLD} long (a smaller image stays inline).
 */
function externalizedImageSite(value: unknown, key: string | undefined): ImageSite | undefined {
	const site = imageSiteOf(value, key);
	if (site === undefined) return undefined;
	const image = imageAt(value, site);
	if (typeof image !== "string") return undefined;
	if (site === IMAGE_URL_KEY) return isImageDataUrl(image) ? site : undefined;
	if (site === AUDIO_URL_KEY) return isAudioDataUrl(image) ? site : undefined;
	return isBlobRef(image) || image.length < BLOB_EXTERNALIZE_THRESHOLD ? undefined : site;
}

/**
 * The node a persisted line holds for `value` when it externalizes the image
 * `value` holds ({@link externalizedImageSite}), with the image replaced by its
 * blob reference; undefined for any other value.
 */
function externalizeImageNode(value: unknown, blobStore: BlobStore, key: string | undefined): unknown {
	const site = externalizedImageSite(value, key);
	if (site === undefined) return undefined;
	if (typeof value === "string") return externalizeImageDataUrlSync(blobStore, value, { mirror: true });
	if (site === "result") {
		const generated = value as { result: string };
		return {
			...generated,
			result: externalizeImagePayloadSync(blobStore, generated, generated.result, undefined, true),
		};
	}
	const payload = value as { data: string; mimeType?: string };
	// A snapcompact frame never goes to the tier: its archive's text draws it again.
	const mirror = key !== SNAPCOMPACT_FRAMES_KEY;
	return { ...payload, data: externalizeImagePayloadSync(blobStore, payload, payload.data, payload.mimeType, mirror) };
}

/** True for a non-empty string — marks signature/encrypted fields whose block must persist verbatim. */
function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

interface ExternalizedImage {
	readonly data: string;
	readonly mimeType: string | undefined;
	readonly ref: string;
}

/**
 * Blob refs already minted for live image payload objects, per blob store.
 * The persisted copy of an entry is structurally shared while the in-memory
 * entry keeps its base64, so without this every full rewrite would decode,
 * hash, and stat every image in the session again. A hit requires the
 * payload's current data and mime type, so a payload mutated in place is
 * externalized afresh; keying by store keeps a ref minted into one blob dir
 * from being reused for another.
 */
const externalizedImageRefs = new WeakMap<BlobStore, WeakMap<object, ExternalizedImage>>();

/**
 * Externalize one image payload, once per live payload object. `mirror`
 * also hands it to the blob store's tier, which keeps it until it lands, so
 * this once-per-object cache never drops a write; a snapcompact frame never
 * goes there, since its archive's text draws it again.
 */
function externalizeImagePayloadSync(
	blobStore: BlobStore,
	payload: object,
	data: string,
	mimeType: string | undefined,
	mirror: boolean,
): string {
	let refs = externalizedImageRefs.get(blobStore);
	const cached = refs?.get(payload);
	if (cached && cached.data === data && cached.mimeType === mimeType) return cached.ref;
	const ref = externalizeImageDataSync(blobStore, data, mimeType, { mirror });
	if (!refs) {
		refs = new WeakMap();
		externalizedImageRefs.set(blobStore, refs);
	}
	refs.set(payload, { data, mimeType, ref });
	return ref;
}

interface ExternalizedCursorHistory {
	/** The records array the persisted copy was built from; a payload given new records is externalized afresh. */
	readonly records: readonly string[];
	readonly persisted: CursorHistoryPayload;
}

/** Persisted copies of live Cursor history payloads, per blob store; see {@link externalizedImageRefs}. */
const externalizedCursorHistories = new WeakMap<BlobStore, WeakMap<CursorHistoryPayload, ExternalizedCursorHistory>>();

/**
 * Move a Cursor turn's large server records into the blob store, keeping their refs in the line.
 *
 * Every assistant message of a turn carries all the records written since the turn's user message, so the same
 * records (tool results, signed reasoning) repeat across messages and the inline copies grow the session file by
 * megabytes per turn. Content-addressed blobs store each record once; the loader restores the strings.
 */
function externalizeCursorHistoryRecords(entry: FileEntry, blobStore: BlobStore): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
	const message = entry.message;
	const payload = message.providerPayload;
	if (payload?.type !== "cursorHistory" || !Array.isArray(payload.records)) return entry;
	let memo = externalizedCursorHistories.get(blobStore);
	const cached = memo?.get(payload);
	let persisted = cached?.records === payload.records ? cached.persisted : undefined;
	if (!persisted) {
		let changed = false;
		const records = payload.records.map(record => {
			if (record.length < BLOB_EXTERNALIZE_THRESHOLD || isBlobRef(record)) return record;
			changed = true;
			return blobStore.putSync(Buffer.from(record, "utf8")).ref;
		});
		persisted = changed ? { ...payload, records } : payload;
		if (!memo) {
			memo = new WeakMap();
			externalizedCursorHistories.set(blobStore, memo);
		}
		memo.set(payload, { records: payload.records, persisted });
	}
	if (persisted === payload) return entry;
	return { ...entry, message: { ...message, providerPayload: persisted } };
}

/**
 * Drop every blob ref remembered for `blobStore`, so the next persist checks
 * each blob on disk again. Call when a session write failed: a ref whose line
 * never reached a session file is unreferenced, so `omp gc` may collect its blob.
 */
export function forgetExternalizedBlobs(blobStore: BlobStore): void {
	externalizedImageRefs.delete(blobStore);
	externalizedCursorHistories.delete(blobStore);
}

/** True for the snapcompact archive slot, `preserveData[PRESERVE_KEY]`. */
function isSnapcompactArchiveSlot(
	key: string | undefined,
	childKey: string,
	value: unknown,
): value is Record<string, unknown> {
	return key === "preserveData" && childKey === SNAPCOMPACT_PRESERVE_KEY && isRecord(value);
}

/**
 * One walk of a value for persistence, a rebuild ({@link truncateNode}) or an
 * image externalization ({@link externalizedImagesNode}): its blob store, the
 * containers it is inside (a cycle fails), and the deepest level it reached,
 * which says whether the value nests past {@link DEEP_JSON_LEVELS}.
 */
interface PersistenceWalk {
	readonly blobStore: BlobStore;
	readonly path: ContainerPath;
	deepest: number;
}

/** A rebuild also counts changes made by the persistence projection. */
interface RebuildWalk extends PersistenceWalk {
	changes: number;
}

/** What a rebuild learned of a value's shape: whether it nests past {@link DEEP_JSON_LEVELS}. */
interface PersistedShape {
	deep: boolean;
}

/**
 * What {@link persistenceScan} found of a value: nothing a persisted line
 * changes (`clean`), something it changes (`dirty`), or a level past
 * {@link PERSISTENCE_SCAN_DEPTH} that it did not scan (`deep`).
 */
type PersistenceScan = "clean" | "dirty" | "deep";

/**
 * Levels {@link persistenceScan} scans before it answers `deep` instead: far
 * deeper than an entry a session writes, far shallower than the call stack
 * allows, a worker thread's included.
 */
const PERSISTENCE_SCAN_DEPTH = 1_000;

/** Fields a scan read, in traversal order, and each container's number of fields read. */
interface ScanTrail {
	readonly values: unknown[];
	size: number;
	readonly counts: number[];
	nodes: number;
}

/** Reentrant persistence calls from getters must hold separate trails. */
const freeScanTrails: ScanTrail[] = [];
const POOLED_SCAN_TRAIL_SLOTS = 1 << 16;

function releaseScanTrail(trail: ScanTrail): void {
	if (trail.values.length > POOLED_SCAN_TRAIL_SLOTS) return;
	trail.values.fill(undefined, 0, trail.size);
	trail.size = 0;
	trail.nodes = 0;
	freeScanTrails.push(trail);
}

/** A rebuild consumes scanned fields instead of invoking their getters again. */
interface ScanReads {
	readonly values: readonly unknown[];
	readonly counts: readonly number[];
	value: number;
	node: number;
}

function scannedFieldCount(reads: ScanReads | undefined): number {
	return reads ? (reads.counts[reads.node++] ?? 0) : 0;
}

/** A session line holds a bigint (an extension hook can put one in an entry) as its decimal string. */
const BIGINT_AS_STRING = { bigintAsString: true } as const;

function isContainer(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

/**
 * The snapcompact archive under `preserveData[PRESERVE_KEY]`: its frames
 * externalize to the blob store, and every other field persists verbatim. The
 * next compaction re-renders the archive from `text`, so a cut would drop the
 * newest history uncounted and render {@link TRUNCATION_NOTICE} into the frames.
 */
function* persistSnapcompactArchive(
	archive: Record<string, unknown>,
	walk: RebuildWalk,
	depth: number,
	reads?: ScanReads,
): NestedWalk<Record<string, unknown>> {
	walk.path.enter(archive);
	const scanned = scannedFieldCount(reads);
	const source = scanned > 0 ? reads!.values[reads!.value++] : archive.frames;
	const frames = isContainer(source)
		? yield truncateNode(source, SNAPCOMPACT_FRAMES_KEY, walk, depth + 1, "other", scanned > 0 ? reads : undefined)
		: persistedLeaf(source, SNAPCOMPACT_FRAMES_KEY, walk);
	let persisted: Record<string, unknown> = { ...archive, frames };
	const view = scanned > 1 ? reads!.values[reads!.value++] : archive.withoutThinking;
	const viewArchive = scanned > 1 ? reads!.values[reads!.value++] : isRecord(view) ? view.archive : undefined;
	if (isRecord(view) && isRecord(viewArchive)) {
		const next = yield persistSnapcompactArchive(viewArchive, walk, depth + 1, scanned > 1 ? reads : undefined);
		persisted = { ...persisted, withoutThinking: { ...view, archive: next } };
	}
	walk.path.leave(archive);
	return persisted;
}

function snapcompactArchiveScan(archive: Record<string, unknown>, depth: number, trail: ScanTrail): PersistenceScan {
	const node = trail.nodes++;
	trail.counts[node] = 0;
	if (depth >= PERSISTENCE_SCAN_DEPTH) return "deep";
	const source = archive.frames;
	trail.values[trail.size++] = source;
	trail.counts[node] = 1;
	const frames = persistenceScan(source, SNAPCOMPACT_FRAMES_KEY, depth + 1, trail, "other");
	if (frames !== "clean") return frames;
	const view = archive.withoutThinking;
	const viewArchive = isRecord(view) ? view.archive : undefined;
	trail.values[trail.size++] = view;
	trail.values[trail.size++] = viewArchive;
	trail.counts[node] = 3;
	return isRecord(viewArchive) ? snapcompactArchiveScan(viewArchive, depth + 1, trail) : "clean";
}

type PersistenceScope =
	| "entry"
	| "preserveData"
	| "openaiRemoteCompaction"
	| "replacementHistory"
	| "openaiItem"
	| "other";

/** Only provider compaction slots preserve encrypted compaction items verbatim. */
function childPersistenceScope(obj: object, key: string, scope: PersistenceScope): PersistenceScope {
	if (scope === "entry" && key === "preserveData" && "type" in obj && obj.type === "compaction") {
		return "preserveData";
	}
	if (scope === "preserveData" && key === "openaiRemoteCompaction") return "openaiRemoteCompaction";
	if (scope === "openaiRemoteCompaction") {
		if (key === "compactionItem") return "openaiItem";
		if (key === "replacementHistory") return "replacementHistory";
	}
	return "other";
}

/**
 * Truncate large strings in an object for session persistence.
 * - Truncates oversized string fields (key-agnostic), except signed/encrypted
 *   blocks and signature keys, which persist verbatim
 * - Externalizes oversized image payloads to blob refs
 * - Updates lineCount when content is truncated
 * - Returns original object if the initial scan finds no changes
 *
 * A scan first checks the common entry using a reusable trail. A dirty or deep
 * entry is rebuilt on an explicit stack. The rebuild takes scanned fields from
 * the trail and reads each remaining field once, so getters do not run again
 * during the rebuild or when its plain copy is serialized. With `shape`, a
 * rebuild past {@link DEEP_JSON_LEVELS} levels sets `shape.deep`.
 *
 * Runs in one synchronous tick so an OOM/SIGKILL landing right after a persist
 * call returns cannot lose the entry. Image externalization happens via the
 * synchronous blob-store path (`fs.writeFileSync`), so blob bytes are in the
 * kernel page cache before the JSONL line referencing them is written.
 */
function truncateForPersistence(value: unknown, blobStore: BlobStore, shape?: PersistedShape): unknown {
	if (!isContainer(value)) return truncateLeaf(value, undefined, blobStore);
	const trail = freeScanTrails.pop() ?? { values: [], size: 0, counts: [], nodes: 0 };
	try {
		let reads: ScanReads | undefined;
		if (!Array.isArray(value)) {
			if (persistenceScan(value, undefined, 0, trail, "entry") === "clean") return value;
			reads = { values: trail.values, counts: trail.counts, value: 0, node: 0 };
		}
		const walk: RebuildWalk = { blobStore, path: new ContainerPath(), deepest: 0, changes: 0 };
		const persisted = runNested(truncateNode(value, undefined, walk, 0, "entry", reads));
		if (shape && walk.deepest > DEEP_JSON_LEVELS) shape.deep = true;
		return persisted;
	} finally {
		releaseScanTrail(trail);
	}
}

/** {@link truncateNode} of `value`, no object, under `key` of its holder. */
function truncateLeaf(value: unknown, key: string | undefined, blobStore: BlobStore): unknown {
	if (typeof value !== "string") return value;
	const image = externalizeImageNode(value, blobStore, key);
	if (image !== undefined) return image;
	if (value.length <= MAX_PERSIST_CHARS) return value;
	// Defensive: signature keys normally sit on blocks the guard in truncateNode returns
	// verbatim, but if one is reached here (unknown carrier shape), preserve it —
	// truncation produces an invalid signature the API rejects, and clearing
	// drops reasoning context the provider needs on replay.
	if (key === "thinkingSignature" || key === "thoughtSignature" || key === "textSignature") {
		return value;
	}
	return persistedText(value);
}

/** Count a leaf rewrite so class instances with no changes keep their serialization behavior. */
function persistedLeaf(value: unknown, key: string | undefined, walk: RebuildWalk): unknown {
	const next = truncateLeaf(value, key, walk.blobStore);
	if (next !== value) walk.changes++;
	return next;
}

/** Plain containers serialize like copies of their fields; a class instance may have its own `toJSON`. */
function isPlainContainer(obj: object): boolean {
	const prototype = Object.getPrototypeOf(obj);
	return prototype === Object.prototype || prototype === Array.prototype || prototype === null;
}

/**
 * Rebuild a node from scanned values followed by unread fields. Plain containers
 * always become copies so serialization cannot call their getters a second time.
 */
function* truncateNode(
	obj: object,
	key: string | undefined,
	walk: RebuildWalk,
	depth: number,
	scope: PersistenceScope,
	reads?: ScanReads,
): NestedWalk {
	const scanned = scannedFieldCount(reads);
	if (depth > walk.deepest) walk.deepest = depth;
	// A scanned node already passed these checks; a getter must not change that answer on a second read.
	if (scanned === 0) {
		const image = externalizeImageNode(obj, walk.blobStore, key);
		if (image !== undefined) {
			walk.changes++;
			return image;
		}
		if (isAtomicPersistenceNode(obj, key, scope)) return obj;
	}

	const changes = walk.changes;
	walk.path.enter(obj);
	if (Array.isArray(obj)) {
		const itemScope = scope === "replacementHistory" ? "openaiItem" : "other";
		const result: unknown[] = [];
		for (let i = 0; i < scanned; i++) {
			const item = reads!.values[reads!.value++];
			const next = isContainer(item)
				? yield truncateNode(item, key, walk, depth + 1, itemScope, reads)
				: persistedLeaf(item, key, walk);
			if (i < obj.length) result.push(next);
		}
		for (let i = scanned; i < obj.length; i++) {
			const item: unknown = obj[i];
			const next = isContainer(item)
				? yield truncateNode(item, key, walk, depth + 1, itemScope)
				: persistedLeaf(item, key, walk);
			result.push(next);
		}
		walk.path.leave(obj);
		return walk.changes === changes && !isPlainContainer(obj) ? obj : result;
	}

	const holder = obj as Record<string, unknown>;
	const entries: Array<readonly [string, unknown]> = [];
	let scannedKeys: string[] | undefined;
	for (let i = 0; i < scanned; i++) {
		const childKey = reads!.values[reads!.value++] as string;
		const value = reads!.values[reads!.value++];
		(scannedKeys ??= []).push(childKey);
		let next: unknown;
		if (!isContainer(value)) next = persistedLeaf(value, childKey, walk);
		else if (isSnapcompactArchiveSlot(key, childKey, value))
			next = yield persistSnapcompactArchive(value, walk, depth + 1, reads);
		else
			next = yield truncateNode(
				value,
				childKey,
				walk,
				depth + 1,
				childPersistenceScope(obj, childKey, scope),
				reads,
			);
		if (childKey === "jsonlEvents") walk.changes++;
		else if (Object.hasOwn(holder, childKey)) entries.push([childKey, next]);
	}
	let matched = 0;
	let scannedSet: Set<string> | undefined;
	for (const childKey in holder) {
		if (!Object.hasOwn(holder, childKey)) continue;
		if (scannedKeys !== undefined && matched < scannedKeys.length) {
			if (scannedKeys[matched] === childKey) {
				matched++;
				continue;
			}
			scannedSet ??= new Set(scannedKeys);
			if (scannedSet.has(childKey)) continue;
		}
		// A scan stops at a holder of transient subprocess events before reading any field.
		if (childKey === "jsonlEvents") {
			walk.changes++;
			continue;
		}
		const value = holder[childKey];
		let next: unknown;
		if (!isContainer(value)) next = persistedLeaf(value, childKey, walk);
		else if (isSnapcompactArchiveSlot(key, childKey, value))
			next = yield persistSnapcompactArchive(value, walk, depth + 1);
		else next = yield truncateNode(value, childKey, walk, depth + 1, childPersistenceScope(obj, childKey, scope));
		entries.push([childKey, next]);
	}
	walk.path.leave(obj);
	if (walk.changes === changes) return isPlainContainer(obj) ? Object.fromEntries(entries) : obj;

	const contentEntry = entries.find(([childKey]) => childKey === "content");
	const lineCountEntry = entries.find(([childKey]) => childKey === "lineCount");
	if (contentEntry && typeof contentEntry[1] === "string" && lineCountEntry && typeof lineCountEntry[1] === "number") {
		const lineCount = countNewlines(contentEntry[1]) + 1;
		const updatedEntries = entries.map(([childKey, value]) =>
			childKey === "lineCount" ? ([childKey, lineCount] as const) : ([childKey, value] as const),
		);
		return Object.fromEntries(updatedEntries);
	}
	return Object.fromEntries(entries);
}

/**
 * The JSON text {@link entryRecordText} writes for `entry`, an entry parsed from a session file, whose
 * images are blob references already: by `stringifyJsonIteratively` past {@link DEEP_JSON_LEVELS} levels,
 * as {@link persistedEntryText} writes its line, where `JSON.stringify` would take seconds or run out of
 * stack, else by `JSON.stringify`.
 */
export function loadedEntryRecordText(entry: FileEntry): string {
	return persistedJson(entry, { deep: nestsDeeperThan(entry, DEEP_JSON_LEVELS) });
}

/**
 * Whether this node can possibly change under `truncateForPersistence`:
 * `dirty` when it carries `jsonlEvents`, an oversized or image-position
 * string, or (for objects) a child that can. Mirrors the change conditions of
 * the rebuild pass exactly — a false negative silently keeps oversized
 * content, so when in doubt this must not answer `clean`. It recurses, so a
 * node past {@link PERSISTENCE_SCAN_DEPTH} levels it answers `deep` for
 * unscanned: the rebuild keeps its own stack and fails on a cycle, where this
 * scan stops too. The first child that is not clean decides the answer.
 */
function persistenceScan(
	obj: unknown,
	key: string | undefined,
	depth: number,
	trail: ScanTrail,
	scope: PersistenceScope,
): PersistenceScan {
	if (obj === null || obj === undefined) return "clean";
	if (typeof obj === "string") {
		if (
			obj.length > MAX_PERSIST_CHARS &&
			key !== "thinkingSignature" &&
			key !== "thoughtSignature" &&
			key !== "textSignature"
		)
			return "dirty";
		return externalizedImageSite(obj, key) !== undefined ? "dirty" : "clean";
	}
	if (typeof obj !== "object") return "clean";
	const node = trail.nodes++;
	trail.counts[node] = 0;
	if (depth >= PERSISTENCE_SCAN_DEPTH) return "deep";
	const values = trail.values;
	let read = 0;
	if (Array.isArray(obj)) {
		const itemScope = scope === "replacementHistory" ? "openaiItem" : "other";
		for (const item of obj) {
			values[trail.size++] = item;
			read++;
			const found = persistenceScan(item, key, depth + 1, trail, itemScope);
			if (found !== "clean") {
				trail.counts[node] = read;
				return found;
			}
		}
		trail.counts[node] = read;
		return "clean";
	}
	if ("jsonlEvents" in obj || externalizedImageSite(obj, key) !== undefined) return "dirty";
	if (isAtomicPersistenceNode(obj, key, scope)) return "clean";
	for (const childKey in obj) {
		if (!Object.hasOwn(obj, childKey)) continue;
		const value = (obj as Record<string, unknown>)[childKey];
		const at = trail.size;
		values[at] = childKey;
		values[at + 1] = value;
		trail.size = at + 2;
		read++;
		const found = isSnapcompactArchiveSlot(key, childKey, value)
			? snapcompactArchiveScan(value, depth + 1, trail)
			: persistenceScan(value, childKey, depth + 1, trail, childPersistenceScope(obj, childKey, scope));
		if (found !== "clean") {
			trail.counts[node] = read;
			return found;
		}
	}
	trail.counts[node] = read;
	return "clean";
}

/**
 * True for signed or provider-opaque nodes kept verbatim. The scan and rebuild
 * share this predicate so neither reads fields the other would keep untouched.
 */
function isAtomicPersistenceNode(obj: object, key: string | undefined, scope: PersistenceScope): boolean {
	// NOTE: image_generation_call results and externalizable image payloads
	// are NOT atomic — truncateForPersistence rewrites them via the blob
	// store. They are checked explicitly in the predicate and must never be
	// classified here.
	if (key === "anthropicCompaction" && "content" in obj && typeof obj.content === "string") return true;
	if (typeof obj === "object" && "type" in obj) {
		const typed = obj as Record<string, unknown>;
		// Anthropic validates native web-search and tool-search history
		// byte-for-byte on replay. Keep the complete typed block atomic,
		// including opaque content. Only a block that passes
		// isAnthropicServerToolHistoryBlock is atomic. An interrupted,
		// corrupt, or forward-version block that FAILS validation falls
		// through into the generic recursion, so oversized strings and
		// jsonlEvents inside it are still truncated/stripped instead of
		// bypassing size controls.
		if (typed.type === "anthropicServerTool" && "block" in typed) {
			const block = typed.block;
			if (
				typeof block === "object" &&
				block !== null &&
				"type" in block &&
				typeof (block as { type?: unknown }).type === "string"
			) {
				const asBlock = block as Record<string, unknown>;
				const validationView = {
					type: asBlock.type as string,
					...("name" in asBlock ? { name: asBlock.name } : {}),
					...("id" in asBlock ? { id: asBlock.id } : {}),
					...("tool_use_id" in asBlock ? { tool_use_id: asBlock.tool_use_id } : {}),
					...("content" in asBlock ? { content: asBlock.content } : {}),
				};
				if (isAnthropicServerToolHistoryBlock(validationView)) return true;
			}
			return false;
		}
		if (typed.type === "anthropicCompaction" || typed.type === "cursorHistory") return true;
		const signed =
			(typed.type === "thinking" && "thinkingSignature" in typed && isNonEmptyString(typed.thinkingSignature)) ||
			(typed.type === "text" && "textSignature" in typed && isNonEmptyString(typed.textSignature)) ||
			(typed.type === "toolCall" && "thoughtSignature" in typed && isNonEmptyString(typed.thoughtSignature));
		const redacted = typed.type === "redactedThinking" && "data" in typed && isNonEmptyString(typed.data);
		const encrypted =
			(typed.type === "reasoning" ||
				(scope === "openaiItem" && (typed.type === "compaction" || typed.type === "compaction_summary"))) &&
			"encrypted_content" in typed &&
			isNonEmptyString(typed.encrypted_content);
		if (signed || redacted || encrypted) return true;
	}
	return false;
}

/**
 * Read the duplication-relevant fields of an OpenAI Responses reasoning item.
 * Returns `undefined` for anything that is not a `type: "reasoning"` object, so
 * non-reasoning payload entries and corrupt signatures are never matched.
 */
function readReasoningItem(item: unknown): { encrypted_content?: string; id?: string } | undefined {
	if (item === null || typeof item !== "object") return undefined;
	if (!("type" in item) || item.type !== "reasoning") return undefined;
	const reasoning: { encrypted_content?: string; id?: string } = {};
	if ("encrypted_content" in item && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
		reasoning.encrypted_content = item.encrypted_content;
	}
	if ("id" in item && typeof item.id === "string" && item.id.length > 0) reasoning.id = item.id;
	return reasoning;
}

/**
 * True when a `thinkingSignature` (a JSON-encoded reasoning item) is already
 * carried by a reasoning item in the message's provider payload — matched on
 * `encrypted_content` (the load-bearing blob) when present, else on item `id`.
 * A signature the payload does not cover is never reported as recoverable, so it
 * is always kept.
 */
function signatureCoveredByPayload(
	signature: string,
	encrypted: ReadonlySet<string>,
	ids: ReadonlySet<string>,
): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(signature);
	} catch {
		return false;
	}
	const reasoning = readReasoningItem(parsed);
	if (!reasoning) return false;
	if (reasoning.encrypted_content) return encrypted.has(reasoning.encrypted_content);
	if (reasoning.id) return ids.has(reasoning.id);
	return false;
}

/**
 * Drop `thinkingSignature` from assistant thinking blocks whose reasoning item is
 * already carried, verbatim, in the message's OpenAI Responses `providerPayload`.
 *
 * Responses/Codex turns mint each reasoning item once and store it twice:
 * `providerPayload.items` (the authoritative native-history copy that replay and
 * remote compaction read) and `content[].thinkingSignature`, which is literally
 * `JSON.stringify(reasoningItem)` — including the large `encrypted_content` blob.
 * Replay only ever reads the payload; the signature is a no-payload fallback that
 * same-provider turns never reach and cross-model turns strip as untrustworthy.
 * Persisting both stores the encrypted reasoning twice for zero token or replay
 * benefit, so the on-disk copy drops the duplicate signature whenever its
 * reasoning item is recoverable from the payload. The in-memory entry is left
 * untouched; only the serialized line is slimmed.
 */
function stripReplayedReasoningSignatures(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
	const message = entry.message;
	const payload = message.providerPayload;
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return entry;
	const hasSignedThinking = message.content.some(
		block =>
			block.type === "thinking" && typeof block.thinkingSignature === "string" && block.thinkingSignature.length > 0,
	);
	if (!hasSignedThinking) return entry;

	const encrypted = new Set<string>();
	const ids = new Set<string>();
	for (const rawItem of payload.items) {
		const reasoning = readReasoningItem(rawItem);
		if (!reasoning) continue;
		if (reasoning.encrypted_content) encrypted.add(reasoning.encrypted_content);
		if (reasoning.id) ids.add(reasoning.id);
	}
	if (encrypted.size === 0 && ids.size === 0) return entry;

	let changed = false;
	const content = message.content.map(block => {
		if (
			block.type !== "thinking" ||
			typeof block.thinkingSignature !== "string" ||
			block.thinkingSignature.length === 0
		) {
			return block;
		}
		if (!signatureCoveredByPayload(block.thinkingSignature, encrypted, ids)) return block;
		changed = true;
		return { ...block, thinkingSignature: undefined };
	});
	if (!changed) return entry;
	return { ...entry, message: { ...message, content } };
}

/**
 * Spilled MCP text already includes the rendered structured payload in its
 * artifact. Keep the live object for eval, but omit the duplicate from the
 * serialized top-level tool result. Never mutate the in-memory message.
 */
function stripSpilledMcpStructuredContent(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return entry;
	const details = entry.message.details;
	if (
		!isRecord(details) ||
		typeof details.serverName !== "string" ||
		typeof details.mcpToolName !== "string" ||
		!Object.hasOwn(details, "structuredContent") ||
		!isRecord(details.meta) ||
		!isRecord(details.meta.truncation) ||
		typeof details.meta.truncation.artifactId !== "string" ||
		details.meta.truncation.artifactId.length === 0
	) {
		return entry;
	}
	const persistedDetails = { ...details };
	delete persistedDetails.structuredContent;
	return { ...entry, message: { ...entry.message, details: persistedDetails } };
}

/** Bash widgets can include text from tapped pipes and redirected files, not just tool output. */
function stripWaitBashWidgets(entry: FileEntry): FileEntry {
	if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "wait") {
		return entry;
	}
	const details = entry.message.details;
	if (!isRecord(details) || !Array.isArray(details.jobs)) return entry;
	const jobs: readonly unknown[] = details.jobs;
	let persistedJobs: unknown[] | undefined;
	for (let i = 0; i < jobs.length; i++) {
		const job = jobs[i];
		if (!isRecord(job) || job.type !== "bash" || !Object.hasOwn(job, "widget")) continue;
		const { widget: _widget, ...persistedJob } = job;
		(persistedJobs ??= jobs.slice())[i] = persistedJob;
	}
	if (!persistedJobs) return entry;
	return { ...entry, message: { ...entry.message, details: { ...details, jobs: persistedJobs } } };
}

export function prepareEntryForPersistence(entry: FileEntry, blobStore: BlobStore): FileEntry {
	return preparedEntry(entry, blobStore, undefined);
}

/**
 * The JSON text of the line a session file holds for `entry`:
 * {@link prepareEntryForPersistence}'s result as `stringifyJson` writes it. An
 * entry nested past {@link DEEP_JSON_LEVELS} levels is written by
 * `stringifyJsonIteratively`, the same bytes in milliseconds where
 * `JSON.stringify` takes seconds or runs out of stack.
 */
export function persistedEntryText(entry: FileEntry, blobStore: BlobStore): string {
	const shape: PersistedShape = { deep: false };
	return persistedJson(preparedEntry(entry, blobStore, shape), shape);
}

/**
 * The JSON text of `value` as a session line holds it: by `stringifyJsonIteratively`
 * where `shape` says it nests past {@link DEEP_JSON_LEVELS} levels, else by
 * `JSON.stringify`; a bigint as its decimal string either way.
 */
function persistedJson(value: unknown, shape: PersistedShape): string {
	return (
		(shape.deep ? stringifyJsonIteratively(value, BIGINT_AS_STRING) : stringifyDeepJson(value, BIGINT_AS_STRING)) ??
		"null"
	);
}

/** {@link prepareEntryForPersistence}, setting `shape.deep` for an entry nested past {@link DEEP_JSON_LEVELS} levels. */
function preparedEntry(entry: FileEntry, blobStore: BlobStore, shape: PersistedShape | undefined): FileEntry {
	if (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE) return entry;
	const projected = externalizeCursorHistoryRecords(
		stripWaitBashWidgets(stripSpilledMcpStructuredContent(stripReplayedReasoningSignatures(entry))),
		blobStore,
	);
	try {
		return truncateForPersistence(projected, blobStore, shape) as FileEntry;
	} catch (error) {
		// The walk probes fields such as `data` and `type` with `in` and plain
		// reads, so it also reaches non-enumerable and inherited accessors that
		// the JSONL line never holds. Tool `details` can keep a library object
		// whose getter throws (firecrawl-js `SearchData.data`). Left unhandled,
		// that latches a disk failure, and every later rewrite of the session
		// meets the same entry, so nothing persists for the rest of the process.
		// Retry once on the plain JSON of the entry: it holds the fields the
		// line would serialize, and no accessors.
		let json: string | undefined;
		try {
			json = stringifyDeepJson(projected, BIGINT_AS_STRING);
		} catch {
			throw error;
		}
		if (json === undefined) throw error;
		try {
			return truncateForPersistence(JSON.parse(json), blobStore, shape) as FileEntry;
		} catch {
			// A cause the clone does not remove (blob I/O) fails again: keep the
			// first error so the logged cause stays stable.
			throw error;
		}
	}
}

/**
 * `value` with each image payload a persisted line externalizes (content image
 * blocks, `images[]`, snapcompact frames, image data URLs, generated images)
 * replaced by its blob reference, and nothing else changed. A block a persisted
 * line keeps verbatim ({@link isAtomicPersistenceNode}) keeps its images inline,
 * as the line does. Untouched subtrees are shared. The walk keeps its own
 * stack ({@link runNested}), so it reaches the images of a value of any depth
 * `JSON.parse` reads; past {@link DEEP_JSON_LEVELS} levels it sets `shape.deep`.
 */
function externalizeImagesOnly(value: unknown, blobStore: BlobStore, shape: PersistedShape): unknown {
	if (!isContainer(value)) return externalizedImagesLeaf(value, undefined, blobStore);
	const walk: PersistenceWalk = { blobStore, path: new ContainerPath(), deepest: 0 };
	const externalized = runNested(externalizedImagesNode(value, undefined, walk, 0, "entry"));
	if (walk.deepest > DEEP_JSON_LEVELS) shape.deep = true;
	return externalized;
}

/** {@link externalizeImagesOnly} of `value`, no object, under `key` of its holder. */
function externalizedImagesLeaf(value: unknown, key: string | undefined, blobStore: BlobStore): unknown {
	return externalizeImageNode(value, blobStore, key) ?? value;
}

/** {@link externalizeImagesOnly} of `value`, an object under `key` of its holder at `depth` levels. */
function* externalizedImagesNode(
	value: object,
	key: string | undefined,
	walk: PersistenceWalk,
	depth: number,
	scope: PersistenceScope,
): NestedWalk {
	// An image is replaced before its level counts toward `walk.deepest`: the walk does not go into it.
	const image = externalizeImageNode(value, walk.blobStore, key);
	if (image !== undefined) return image;
	if (depth > walk.deepest) walk.deepest = depth;
	if (isAtomicPersistenceNode(value, key, scope)) return value;
	walk.path.enter(value);
	if (Array.isArray(value)) {
		const itemScope = scope === "replacementHistory" ? "openaiItem" : "other";
		let changed: unknown[] | undefined;
		for (let index = 0; index < value.length; index++) {
			const item: unknown = value[index];
			const next = isContainer(item)
				? yield externalizedImagesNode(item, key, walk, depth + 1, itemScope)
				: externalizedImagesLeaf(item, key, walk.blobStore);
			if (next === item) continue;
			changed ??= value.slice();
			changed[index] = next;
		}
		walk.path.leave(value);
		return changed ?? value;
	}
	let changed: Record<string, unknown> | undefined;
	for (const childKey in value) {
		if (!Object.hasOwn(value, childKey)) continue;
		const child: unknown = Reflect.get(value, childKey);
		const next = isContainer(child)
			? yield externalizedImagesNode(child, childKey, walk, depth + 1, childPersistenceScope(value, childKey, scope))
			: externalizedImagesLeaf(child, childKey, walk.blobStore);
		if (next === child) continue;
		changed ??= { ...value };
		changed[childKey] = next;
	}
	walk.path.leave(value);
	return changed ?? value;
}

/**
 * The JSON text of `entry` as the manager holds it, with image payloads
 * replaced by blob references (the blob store keeps their bytes). Unlike
 * {@link prepareEntryForPersistence} nothing is truncated, stripped or masked:
 * parsing the text and resolving its blob references gives the entry back,
 * but for snapcompact frames, which resolving leaves as references where the
 * entry may have held their base64 data; their readers resolve a reference as
 * they read it (`lazyImageDataSync`). An entry nested past
 * {@link DEEP_JSON_LEVELS} levels is written by `stringifyJsonIteratively`, as
 * its session line is. Where the blob store cannot take an image (a full
 * disk), the text is the entry's JSON with its images inline, which parses
 * back to the entry as well. Throws only for a value JSON cannot write: a
 * cycle, a getter or `toJSON` that throws, or a text longer than the engine's
 * longest string (2^31 - 1 units). A value parsed from a transcript line holds
 * none of the first two, and the last needs a line about that long.
 */
export function entryRecordText(entry: FileEntry, blobStore: BlobStore): string {
	const shape: PersistedShape = { deep: false };
	let externalized: unknown;
	try {
		externalized = externalizeImagesOnly(entry, blobStore, shape);
	} catch (error) {
		// A library object in `details` can carry a getter that throws when the
		// walk probes it (see prepareEntryForPersistence); its plain JSON has none,
		// and the walk replaces the images in that. A value JSON cannot write
		// fails here: the first error is kept.
		let json: string | undefined;
		try {
			json = stringifyDeepJson(entry, BIGINT_AS_STRING);
		} catch {
			throw error;
		}
		if (json === undefined) throw error;
		try {
			externalized = externalizeImagesOnly(JSON.parse(json), blobStore, shape);
		} catch {
			// The walk fails on the clone too: an image the blob store cannot take (a full disk).
			return json;
		}
	}
	return persistedJson(externalized, shape);
}
