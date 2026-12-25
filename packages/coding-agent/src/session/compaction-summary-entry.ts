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
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isBlobRef, parseBlobRef } from "./blob-store";
import type { CompactionEntry } from "./session-entries";

/**
 * One journal as session managers hold it, compared by identity: kept through a move, a rename and a reload of that
 * journal, and new for any other journal, even a copy under the same header id. A copy a manager goes on in (a fork,
 * a branch, a move off a file another process writes, a subagent transcript following its parent's copy) names the
 * journal it was copied from, whose entries it holds under the same ids.
 */
export interface Journal {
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

/** What one part of a compaction entry's archive slot held when its key was last read: the slot (held weakly), the
 *  write count then, the part's digest, the key of that digest, and the frame references that read as unreadable
 *  then, which a blob written since can make readable without touching the slot. */
interface PartKey {
	readonly slot: WeakRef<object>;
	readonly writes: number;
	readonly digest: string;
	readonly key: object;
	readonly unresolved: readonly string[];
}

/** The key of the archive in each compaction entry's slot ({@link compactionArchiveKey}). */
const archiveKeys = new WeakMap<CompactionEntry, PartKey>();
/** The key of the no-reasoning variant stored in each compaction entry's slot ({@link storedVariantKey}). */
const variantKeys = new WeakMap<CompactionEntry, PartKey>();

/**
 * Notes that a write may have changed an archive inside objects entries already hold: a patch that sets `preserveData`
 * (a patch that passes an entry's own object back keeps it), an in-place update of an entry's body, a rewrite after
 * in-place updates. Entries can share one `preserveData` object, so every key is checked against its digest again.
 */
export function noteArchiveWrite(): void {
	archiveWrites++;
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
 * derives holds the entry's own summary. It follows the archive's content ({@link archiveDigest}), the no-reasoning
 * variant stored beside it aside: the session's own variant store, another writer's, and a body read back from the
 * cold store (frames as blob references) keep it; a patch that removes or replaces the archive gives another key or
 * none. The slot object read last, at the same write count ({@link noteArchiveWrite}), keeps its key without a digest.
 * Nothing of the archive is held: the slot is held weakly, and the record goes once the slot is gone.
 */
export function compactionArchiveKey(entry: CompactionEntry, resolves?: FrameResolves): object | undefined {
	const slot = archiveSlot(entry);
	if (!slot) {
		archiveKeys.delete(entry);
		variantKeys.delete(entry);
		return undefined;
	}
	return partKey(archiveKeys, entry, slot, resolves, unresolved =>
		archiveDigest(slot, "withoutThinking", resolves, unresolved),
	);
}

/**
 * A key, compared by identity, for the value of the no-reasoning variant stored beside `entry`'s archive
 * (`withoutThinking`), or `undefined` when none is stored: another value, a malformed one or the same object written
 * again with other content gives another key. Nothing of the variant is held.
 */
export function storedVariantKey(entry: CompactionEntry, resolves?: FrameResolves): object | undefined {
	const slot = archiveSlot(entry);
	if (slot?.withoutThinking === undefined) return undefined;
	return partKey(variantKeys, entry, slot, resolves, unresolved =>
		archiveDigest(slot.withoutThinking, undefined, resolves, unresolved),
	);
}

/**
 * The key `keys` holds for the part of `slot`, `entry`'s, that `digest` reads: the last one while the digest is the
 * same. The slot object read last, at the same write count, keeps its key without a digest, unless the digest counted a
 * frame reference as unreadable and `resolves` reads it now: a blob written since changes what the digest reads while
 * the slot and the write count stay as they were.
 */
function partKey(
	keys: WeakMap<CompactionEntry, PartKey>,
	entry: CompactionEntry,
	slot: object,
	resolves: FrameResolves | undefined,
	digest: (unresolved: string[]) => string,
): object {
	const last = keys.get(entry);
	if (
		last?.writes === archiveWrites &&
		last.slot.deref() === slot &&
		last.unresolved.every(data => resolves?.(data) === false)
	) {
		return last.key;
	}
	const unresolved: string[] = [];
	const read = digest(unresolved);
	const key = last?.digest === read ? last.key : {};
	keys.set(entry, { slot: new WeakRef(slot), writes: archiveWrites, digest: read, key, unresolved });
	return key;
}

/** Whether a frame's image, inline or a blob reference, can be read: a reference to a blob the store lacks cannot. */
export type FrameResolves = (data: string) => boolean;

/**
 * A SHA-256 digest of `value`, JSON data, with its top-level field `skip` left out: fields in sorted order, each name
 * and value tagged and length-prefixed, a field holding `undefined` read as absent (as JSON writes it), text read as
 * its UTF-16 code units (so a lone surrogate and U+FFFD differ). A frame's image (`data` of an element of a `frames`
 * list) counts as the hash of its bytes, which its blob reference names (`BlobStore.putSync`), so a frame inline and
 * the reference a cold record writes in its place digest alike; a reference `resolves` cannot read counts as itself,
 * so the image written in its place gives another digest, and is collected in `unresolved` ({@link PartKey}).
 */
function archiveDigest(value: unknown, skip?: string, resolves?: FrameResolves, unresolved?: string[]): string {
	const hasher = new Bun.CryptoHasher("sha256");
	const write = (text: string) => hasher.update(`${text.length}:`).update(Buffer.from(text, "utf16le"));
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
				if (within === "frame" && field === "data" && typeof child === "string") {
					if (isBlobRef(child) && resolves?.(child) === false) {
						unresolved?.push(child);
						hasher.update("u");
						write(child);
					} else {
						hasher.update("i");
						write(parseBlobRef(child) ?? new Bun.SHA256().update(Buffer.from(child, "base64")).digest("hex"));
					}
				} else {
					add(child, field === "frames" ? "frames" : "value", false);
				}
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
 * view reads after that reader stores it, a copy. Another writer's variant is not, and is read in place of the view.
 */
export function isStoredVariant(view: snapcompact.ArchiveView, stored: unknown): boolean {
	return (
		isRecord(stored) &&
		stored.summary === view.summary &&
		isRecord(stored.archive) &&
		sameArchive(view.archive as unknown as Record<string, unknown>, stored.archive)
	);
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
