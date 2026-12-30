/**
 * The compaction entry each compaction summary message was made from, and the journal that holds it, so the reader of
 * that compaction's snapcompact archive finds the entry itself: two compactions can hold the same summary text and the
 * same timestamp, and a copy of a journal (a fork) holds its entries under the same ids. Kept beside the message, not
 * on it, so it never persists and never changes how the message compares (an extension `context` hook's unchanged
 * copy keeps its place in the cached prefix). It is kept by the message and by its blocks array, so any spread copy of
 * a summary with blocks keeps it. The copies this package makes carry it on through {@link copyCompactionSummaryEntry}
 * (a carrier of left-out turns, a Retry's copy, the mark of a dropped cut-off reply, the copy that puts secrets back,
 * the reader's view), which a summary with no blocks needs. Any other copy reads as a summary whose compaction is
 * unknown. The link also names the archive the summary's blocks were built from ({@link compactionArchiveKey}), so a
 * reader can tell that a patch has added, removed or replaced it since.
 */
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { compactionKeptStart, countResponsesHistoryTokens } from "@oh-my-pi/pi-agent-core/compaction";
import {
	type CompactionSummaryMessage,
	createCompactionSummaryMessage,
	getMessageFromEntry,
} from "@oh-my-pi/pi-agent-core/compaction/messages";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isBlobRef, parseBlobRef } from "./blob-store";
import type { CompactionEntry, SessionEntry } from "./session-entries";

/**
 * One journal as session managers hold it, compared by identity: kept through a move, a rename and a reload of that
 * journal, and new for any other journal, even a copy under the same header id. A copy a manager goes on in (a fork,
 * a branch, a move off a file another process writes, a subagent transcript following its parent's copy) names the
 * journal it was copied from, whose entries it holds under the same ids.
 */
export interface Journal {
	readonly journalId?: string;
	readonly copiedFrom?: Journal;
}

/** Whether `journal` was copied, at any remove, from `ancestor`. */
export function journalCopiedFrom(journal: Journal, ancestor: Journal): boolean {
	for (let from = journal.copiedFrom; from; from = from.copiedFrom) {
		if (from === ancestor) return true;
	}
	return false;
}

/** Which compaction entry, in which journal, a summary message was made from. */
export interface CompactionSummaryLink {
	readonly journal: Journal;
	readonly entryId: string;
	/** The archive the summary's blocks were built from ({@link compactionArchiveKey}): `null` for none, unset when
	 *  unknown. */
	readonly archive?: object | null;
}

const links = new WeakMap<object, CompactionSummaryLink>();

/** Records that `message` (and its blocks) was made from the compaction `link` names. */
export function setCompactionSummaryEntry(message: CompactionSummaryMessage, link: CompactionSummaryLink): void {
	links.set(message, link);
	if (message.blocks) links.set(message.blocks, link);
}

/** The compaction `message` was made from ({@link setCompactionSummaryEntry}), if known. */
export function compactionSummaryEntry(message: CompactionSummaryMessage): CompactionSummaryLink | undefined {
	return links.get(message) ?? (message.blocks === undefined ? undefined : links.get(message.blocks));
}

/** Gives `copy` the compaction `message` was made from, when it is a summary whose compaction is known. */
export function copyCompactionSummaryEntry(copy: AgentMessage, message: AgentMessage): void {
	if (copy.role !== "compactionSummary" || message.role !== "compactionSummary") return;
	const link = compactionSummaryEntry(message);
	if (link !== undefined) setCompactionSummaryEntry(copy, link);
}

/**
 * How many times a write may have changed an archive inside objects entries already hold ({@link noteArchiveWrite}). A
 * key read at another count is checked against its digest again.
 */
let archiveWrites = 0;

/**
 * Resolves a frame's image `data` as a request reads it (`SessionManager.resolveFrameData`): `undefined` when it is a
 * blob reference to a blob this session's store lacks, which a request reads as a notice in place of the image.
 */
export type FrameDataResolver = (data: string) => unknown;

/** What one part of a compaction entry's archive slot held when its key was last read: the slot (held weakly), the
 *  write count then, the part's digest, and the key of that digest, held weakly too ({@link archiveKeyHolders}). */
interface PartKey {
	readonly slot: WeakRef<object>;
	readonly writes: number;
	readonly digest: string;
	readonly key: WeakRef<object>;
	/** The blob references the digest counted as references a request cannot read: the key holds only while each of
	 *  them still reads as one, whichever writer puts the blob in the store. */
	readonly unreadable: readonly string[];
	readonly sources?: readonly unknown[];
}

/** The key of the archive in each compaction entry's slot ({@link compactionArchiveKey}). */
const archiveKeys = new WeakMap<CompactionEntry, PartKey>();
/** The key of the no-reasoning variant stored in each compaction entry's slot ({@link storedVariantKey}). */
const variantKeys = new WeakMap<CompactionEntry, PartKey>();
/**
 * Each entry's key, held by the slot object it was read from while the entry is held too: a key lives while its entry
 * holds that slot, or while something derived with the key is held (a summary built with it, a cached decision), so the
 * views keyed on it are collected once the compaction's body goes to the cold store and nothing derived is left.
 */
const archiveKeyHolders = new WeakMap<object, WeakMap<CompactionEntry, object>>();
const variantKeyHolders = new WeakMap<object, WeakMap<CompactionEntry, object>>();

/**
 * Notes that a write may have changed an archive inside objects entries already hold: a patch that sets `preserveData`
 * (a patch that passes an entry's own object back keeps it), an in-place update of an entry's body, a rewrite after
 * in-place updates. Entries can share one `preserveData` object, so every key is checked against its digest again.
 */
export function noteArchiveWrite(): void {
	archiveWrites++;
}

/** How many such writes have been noted ({@link noteArchiveWrite}): what a reader compares to see that an answer it
 *  derived from an archive was derived from the archive as a request reads it now. */
export function archiveWriteCount(): number {
	return archiveWrites;
}

/** `entry`'s snapcompact archive slot (`preserveData[PRESERVE_KEY]`), when it has one. */
function archiveSlot(entry: CompactionEntry): Record<string, unknown> | undefined {
	const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY];
	return isRecord(slot) ? slot : undefined;
}

/**
 * A key, compared by identity, for the snapcompact archive `entry` holds now, or `undefined` when it holds none: what a
 * reader derives from an archive (its views, whether it replays reasoning, a summary's blocks) holds while the key
 * does. The key is `entry`'s own, also when another entry holds the same `preserveData` object, since what a reader
 * derives holds the entry's own summary. It follows the archive as a request reads it ({@link archiveDigest}), the
 * no-reasoning variant stored beside it aside: the session's own variant store, another writer's, and a body read back
 * from the cold store (frames as references to blobs `resolve` finds) keep it while it lives; a patch that removes or
 * replaces the archive, or puts an image in place of a reference that does not resolve, gives another key or none.
 * The slot object read last, at the same write count ({@link noteArchiveWrite}), keeps its key without a digest.
 * Nothing of the archive is held: the record holds the slot and the key weakly.
 */
export function compactionArchiveKey(entry: CompactionEntry, resolve: FrameDataResolver): object | undefined {
	const slot = archiveSlot(entry);
	if (!slot) return undefined;
	const sources = [entry.summary, compactionFileDetails(entry)];
	return partKey(
		archiveKeys,
		archiveKeyHolders,
		entry,
		slot,
		resolve,
		unreadable => archiveDigest(slot, resolve, unreadable, "withoutThinking"),
		sources,
	);
}

/**
 * A key, compared by identity, for the value of the no-reasoning variant stored beside `entry`'s archive
 * (`withoutThinking`), or `undefined` when none is stored: another value, a malformed one or the same object written
 * again with other content gives another key. Nothing of the variant is held.
 */
export function storedVariantKey(entry: CompactionEntry, resolve: FrameDataResolver): object | undefined {
	const slot = archiveSlot(entry);
	if (slot?.withoutThinking === undefined) return undefined;
	return partKey(variantKeys, variantKeyHolders, entry, slot, resolve, unreadable =>
		archiveDigest(slot.withoutThinking, resolve, unreadable),
	);
}

/** The key `keys` holds for the part of `slot`, `entry`'s, that `digest` reads: the last one while the digest is the
 *  same and the key lives. `holders` keeps it alive through `slot`. */
function partKey(
	keys: WeakMap<CompactionEntry, PartKey>,
	holders: WeakMap<object, WeakMap<CompactionEntry, object>>,
	entry: CompactionEntry,
	slot: object,
	resolve: FrameDataResolver,
	digest: (unreadable: string[]) => string,
	sources?: readonly unknown[],
): object {
	const last = keys.get(entry);
	const known = last?.key.deref();
	if (
		known &&
		last?.writes === archiveWrites &&
		last.slot.deref() === slot &&
		Bun.deepEquals(last.sources, sources) &&
		last.unreadable.every(reference => resolve(reference) === undefined)
	) {
		return known;
	}
	const unreadable: string[] = [];
	const read = digest(unreadable);
	const key = known && last?.digest === read && Bun.deepEquals(last.sources, sources) ? known : {};
	keys.set(entry, {
		slot: new WeakRef(slot),
		writes: archiveWrites,
		digest: read,
		key: new WeakRef(key),
		unreadable,
		sources,
	});
	let held = holders.get(slot);
	if (!held) {
		held = new WeakMap();
		holders.set(slot, held);
	}
	held.set(entry, key);
	return key;
}

/**
 * A SHA-256 digest of `value`, JSON data, with its top-level field `skip` left out: fields in sorted order, each name
 * and value tagged and length-prefixed, strings as their UTF-16 code units (so no two strings digest alike), a field
 * holding `undefined` read as absent (as JSON writes it). A frame's image (`data` of an element of a `frames` list)
 * counts as the hash of its bytes, which its blob reference names (`BlobStore.putSync`), so an image inline and a
 * reference a cold record writes in its place digest alike; but only canonical base64 counts as its bytes (a request
 * carries the string as it is), and a reference `resolve` does not find counts as itself, since a request reads it as
 * a notice.
 */
function archiveDigest(value: unknown, resolve: FrameDataResolver, unreadable: string[], skip?: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	const write = (text: string) => hasher.update(`${text.length}:`).update(Buffer.from(text, "utf16le"));
	const image = (data: string): void => {
		const hash = isBlobRef(data) ? parseBlobRef(data) : undefined;
		if (hash === undefined) {
			const bytes = Buffer.from(data, "base64");
			if (bytes.toString("base64") === data) {
				hasher.update("i");
				write(new Bun.SHA256().update(bytes).digest("hex"));
			} else {
				hasher.update("s");
				write(data);
			}
		} else if (hash !== null && resolve(data) !== undefined) {
			hasher.update("i");
			write(hash);
		} else {
			hasher.update("u");
			write(data);
			unreadable.push(data);
		}
	};
	const add = (node: unknown, within: "value" | "frames" | "frame", top: boolean): void => {
		if (typeof node === "string") {
			hasher.update("s");
			write(node);
		} else if (Array.isArray(node)) {
			hasher.update(`a${node.length};`);
			for (const item of node) add(item, within === "frames" ? "frame" : "value", false);
		} else if (isRecord(node)) {
			const fields = Object.keys(node)
				.filter(field => node[field] !== undefined && !(top && field === skip))
				.sort();
			hasher.update(`o${fields.length};`);
			for (const field of fields) {
				write(field);
				const child = node[field];
				if (within === "frame" && field === "data" && typeof child === "string") image(child);
				else add(child, field === "frames" ? "frames" : "value", false);
			}
		} else {
			hasher.update(`${typeof node}:${String(node)};`);
		}
	};
	add(value, "value", true);
	return hasher.digest("hex");
}

/**
 * Whether `stored`, the no-reasoning variant an archive slot holds (`withoutThinking`), is `view`: as a reader's own
 * view reads after that reader stores it, a copy, for the same entry (`forEntry`). Another writer's variant is not,
 * one that differs only in the entry it names included, and is read in place of the view.
 */
export function isStoredVariant(view: snapcompact.ArchiveView, stored: unknown): boolean {
	return (
		isRecord(stored) &&
		stored.summary === view.summary &&
		stored.renderedSummary === view.renderedSummary &&
		stored.forEntry === view.forEntry &&
		isRecord(stored.archive) &&
		sameArchive(view.archive as unknown as Record<string, unknown>, stored.archive)
	);
}

/**
 * Whether two `preserveData` values of a compaction are the same by value, the no-reasoning variant stored beside its
 * snapcompact archive (`withoutThinking`) aside, as {@link sameArchive} leaves it out: a patch that only stores that
 * variant changes nothing a context build reads.
 */
export function samePreserveDataBesideVariant(a: unknown, b: unknown): boolean {
	return Bun.deepEquals(withoutStoredVariant(a), withoutStoredVariant(b));
}

/** `preserveData` with its snapcompact slot's `withoutThinking` left out. */
function withoutStoredVariant(preserveData: unknown): unknown {
	if (!isRecord(preserveData)) return preserveData;
	const slot = preserveData[snapcompact.PRESERVE_KEY];
	if (!isRecord(slot) || !Object.hasOwn(slot, "withoutThinking")) return preserveData;
	const { withoutThinking: _variant, ...archive } = slot;
	return { ...preserveData, [snapcompact.PRESERVE_KEY]: archive };
}

/** Whether two archive slots hold the same archive, a no-reasoning variant stored beside it aside. */
function sameArchive(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	const fields = (slot: Record<string, unknown>) => Object.keys(slot).filter(field => field !== "withoutThinking");
	const keys = fields(a);
	return (
		keys.length === fields(b).length &&
		keys.every(key =>
			key === "frames" ? sameFrames(a.frames, b.frames) : Object.hasOwn(b, key) && a[key] === b[key],
		)
	);
}

/** Whether two frame lists hold the same frames: each a record of primitive fields. */
function sameFrames(a: unknown, b: unknown): boolean {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return a === b;
	return a.every((frame: unknown, index) => {
		const other: unknown = b[index];
		if (!isRecord(frame) || !isRecord(other)) return frame === other;
		const keys = Object.keys(frame);
		return (
			keys.length === Object.keys(other).length &&
			keys.every(key => Object.hasOwn(other, key) && frame[key] === other[key])
		);
	});
}

/** File-operation fields used by the archive renderer and its stored variant. */
export function compactionFileDetails(entry: CompactionEntry): snapcompact.CompactionDetails | undefined {
	if (!isRecord(entry.details)) return undefined;
	const { readFiles, modifiedFiles } = entry.details;
	return {
		readFiles: Array.isArray(readFiles) ? readFiles.filter((file): file is string => typeof file === "string") : [],
		modifiedFiles: Array.isArray(modifiedFiles)
			? modifiedFiles.filter((file): file is string => typeof file === "string")
			: [],
	};
}

/**
 * Drop a stale variant and count the accepted summary or native replacement together with its kept tail.
 * The estimate uses journal entries because another writer's fixed prompt is unavailable on a take-in.
 */
export function reconcileCompactionDerivedFields(
	entry: CompactionEntry,
	previous?: CompactionEntry,
	resolveFrameData?: snapcompact.HistoryBlockOptions["resolveFrameData"],
	readLoadedBranch?: () => readonly SessionEntry[],
): void {
	const slot = archiveSlot(entry);
	const archive = snapcompact.getPreservedArchive(entry.preserveData);
	if (
		slot &&
		Object.hasOwn(slot, "withoutThinking") &&
		(!archive || !snapcompact.storedVariantFor(archive, entry.id, entry.summary, compactionFileDetails(entry)))
	) {
		const { withoutThinking: _invalid, ...source } = slot;
		entry.preserveData = { ...entry.preserveData, [snapcompact.PRESERVE_KEY]: source };
		noteArchiveWrite();
	}
	if (
		!previous ||
		(previous.summary === entry.summary &&
			(samePreserveDataBesideVariant(previous.preserveData, entry.preserveData) ||
				(resolveFrameData !== undefined &&
					archiveDigest(withoutStoredVariant(previous.preserveData), resolveFrameData, []) ===
						archiveDigest(withoutStoredVariant(entry.preserveData), resolveFrameData, []))))
	) {
		return;
	}
	const tokenizer = new Tokenizer();
	const archiveBlocks = archive ? snapcompact.historyBlocks(archive, { resolveFrameData }) : undefined;
	const native = entry.preserveData?.openaiRemoteCompaction;
	const replacement =
		isRecord(native) && Array.isArray(native.replacementHistory) ? native.replacementHistory : undefined;
	const summaryTokens = replacement
		? countResponsesHistoryTokens(replacement, tokenizer)
		: tokenizer.countMessage(
				createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, {
					blocks: archiveBlocks,
				}),
			);
	const branch = readLoadedBranch?.();
	const end = branch?.findIndex(candidate => candidate.id === entry.id) ?? -1;
	const begin = branch && end >= 0 ? compactionKeptStart(branch, entry, end) : end;
	const kept = branch?.slice(begin, end).flatMap(candidate => getMessageFromEntry(candidate) ?? []) ?? [];
	entry.tokensAfter = summaryTokens + tokenizer.countMessages(kept, { excludeEncryptedReasoning: true });
}

const MESSAGE_WRITES: Record<string, true> = {
	content: true,
	images: true,
	"details.images": true,
	files: true,
	prunedAt: true,
	elidedOutputTokens: true,
	contextSnapshot: true,
	retryRecovery: true,
	continued: true,
};

function isMaintenanceWrite(entryType: SessionEntry["type"], path: string): boolean {
	if (entryType === "compaction") {
		const variant = `preserveData.${snapcompact.PRESERVE_KEY}.withoutThinking`;
		return path === "warning" || path === "tokensAfter" || path === variant || path.startsWith(`${variant}.`);
	}
	if (entryType === "custom_message") return path === "content";
	if (entryType !== "message" || !path.startsWith("message.")) return false;
	const field = path.slice("message.".length);
	return (
		Object.hasOwn(MESSAGE_WRITES, field) || field.startsWith("contextSnapshot.") || field.startsWith("retryRecovery.")
	);
}

type InPlaceWriteObserver = (entryType: SessionEntry["type"], fieldPath: string) => void;
let inPlaceWriteObserver: InPlaceWriteObserver | undefined;

/** Installs the test-only census of actual in-place changes. */
export function observeInPlaceWrites(observer: InPlaceWriteObserver): () => void {
	const previous = inPlaceWriteObserver;
	inPlaceWriteObserver = observer;
	return () => {
		inPlaceWriteObserver = previous;
	};
}

export function inPlaceWriteCensusEnabled(): boolean {
	return inPlaceWriteObserver !== undefined;
}

/** The in-place writers from the compaction provenance census. */
export function noteInPlaceWrite(before: SessionEntry, after: SessionEntry): void {
	if (!inPlaceWriteObserver) return;
	const report = (path: string): void => {
		if (!isMaintenanceWrite(after.type, path))
			throw new Error(`Unclassified in-place write to ${after.type}.${path}`);
		inPlaceWriteObserver?.(after.type, path);
	};
	const compare = (oldValue: unknown, newValue: unknown, path: string): void => {
		if (Bun.deepEquals(oldValue, newValue)) return;
		if (isRecord(oldValue) || isRecord(newValue)) {
			const oldFields = isRecord(oldValue) ? oldValue : {};
			const newFields = isRecord(newValue) ? newValue : {};
			for (const key of new Set([...Object.keys(oldFields), ...Object.keys(newFields)])) {
				compare(oldFields[key], newFields[key], path ? `${path}.${key}` : key);
			}
		} else {
			report(path);
		}
	};
	compare(before, after, "");
}
