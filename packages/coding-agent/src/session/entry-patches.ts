/**
 * `entry_patch` records: how a session file remembers fields set in place on
 * entries it already holds.
 *
 * Some passes change an entry after its line is written: a retry saga marks
 * the attempts it recovered (`retryRecovery`) and rewords the failure that ends
 * it (`errorMessage`), compaction stamps its dead-end `warning` and corrects
 * `tokensAfter`, and snapcompact stores its archive without reasoning
 * (`preserveData`). Files of other builds also hold the failed turn a
 * continuation marked (`continued`) and the placeholders of an elide pass
 * (`content`), which this build records as a `shake-delta-v1`.
 * `SessionManager.patchEntries` sets those fields on the live
 * entries and appends one record listing them ({@link toEntryPatchData}), so
 * the write's size follows the patched fields, not the transcript. Readers
 * apply them through `@oh-my-pi/pi-utils/entry-patches`; this module adds
 * logging, message-cache invalidation, typed session fields and store masking.
 *
 * Whole-file readers replay records after migration and tool-result prunes.
 * Transcript viewers keep an EntryPatchReplay across windows, updating
 * previously shown entries and holding a record read before its target.
 * RPC subagent reads apply records within each window and retain the raw
 * records for clients holding earlier windows; get_entries/get_tree clients
 * hide records without applying their values again over the server's live
 * entries. Memory extraction scans records before reading messages, through
 * one file descriptor or verified matching storage bodies.
 *
 * Activity and parked-agent readers update the rows, tool counts and output
 * attribution derived from patched assistant content. The session picker
 * applies records found in its bounded prefix, tail and fallback line scan;
 * records outside those reads remain unseen. Collab guests apply live records
 * to their replicas, while snapshots already hold patched fields. GC strip
 * reaches patched content too, preserving the latest replay turn and leaving
 * malformed records intact. Binaries older than the record show original fields.
 *
 * A later full rewrite writes every patched field inline and writes each
 * record with no patches ({@link withoutEntryPatches}), so a field that a
 * later rewrite-only change replaced (images a later pass dropped from an
 * elided result) does not come back when the file is loaded.
 *
 * With session-store masking on, each patch reaches the store masked as its
 * fields are in the stored line of the entry it patches
 * ({@link maskEntryPatchRecord}), so the entry a load patches is the one a
 * full write stores.
 */
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantRetryRecovery, ContextSnapshot, Message } from "@oh-my-pi/pi-ai";
import { cloneJsonTree, isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	applyEntryPatchTo as applyPatchTo,
	applyEntryPatches as applyPatchRecords,
	type EntryFieldsPatch as StoredEntryFieldsPatch,
	type EntryPatch as StoredEntryPatch,
	type EntryPatchContent,
	type EntryPatchHooks,
	type EntryPatchRecord,
	type EntryPatchSkip,
	type EntryPatchTargets as StoredEntryPatchTargets,
	isEntryPatchData,
	isEntryPatchRecord,
	type MessageFieldsPatch as StoredMessageFieldsPatch,
	patchFitsMessageRole,
	setPatchedFields as setStoredPatchFields,
} from "@oh-my-pi/pi-utils/entry-patches";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import type { CustomEntry, CustomMessageEntry, FileEntry, SessionEntry } from "./session-entries";
import {
	type MaskedForm,
	maskEntryFields,
	maskMessageFields,
	maskSessionEntry,
	maskStoredData,
} from "./session-entry-mask";

export { ENTRY_PATCH_CUSTOM_TYPE, entryAcceptsPatch, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";

/** Top-level entry fields a patch may set. */
export interface EntryFieldsPatch extends StoredEntryFieldsPatch {
	readonly preserveData?: Record<string, unknown>;
	/** `content` of a `custom_message` entry an elide pass shortened. */
	readonly content?: CustomMessageEntry["content"];
}

/** Fields of a `message` entry's message a patch may set. */
export interface MessageFieldsPatch extends StoredMessageFieldsPatch {
	/** Assistant `retryRecovery`: how a retry saga settled the attempt. */
	readonly retryRecovery?: AssistantRetryRecovery;
	/** Assistant `contextSnapshot`: the usage anchor's record of tokens a history rewrite removed. */
	readonly contextSnapshot?: ContextSnapshot;
	/** `content` of a user, developer, assistant or tool-result message an elide pass shortened. */
	readonly content?: Message["content"];
}

/** Fields to set on one entry. */
export interface EntryPatch {
	/** Id of the entry to change. */
	readonly entryId: string;
	readonly entry?: EntryFieldsPatch;
	readonly message?: MessageFieldsPatch;
}

/** `data` of an `entry_patch` custom entry. */
export interface EntryPatchData {
	readonly patches: readonly EntryPatch[];
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };

function toEntryFields({ warning, tokensAfter, preserveData, content }: EntryFieldsPatch): EntryFieldsPatch {
	const fields: Writable<EntryFieldsPatch> = {};
	if (warning !== undefined) fields.warning = warning;
	if (tokensAfter !== undefined) fields.tokensAfter = tokensAfter;
	if (preserveData !== undefined) fields.preserveData = cloneJsonTree(preserveData);
	if (content !== undefined) fields.content = cloneJsonTree(content);
	return fields;
}

function toMessageFields({
	retryRecovery,
	errorMessage,
	continued,
	contextSnapshot,
	elidedOutputTokens,
	prunedAt,
	content,
}: MessageFieldsPatch): MessageFieldsPatch {
	const fields: Writable<MessageFieldsPatch> = {};
	if (retryRecovery !== undefined) fields.retryRecovery = cloneJsonTree(retryRecovery);
	if (errorMessage !== undefined) fields.errorMessage = errorMessage;
	if (continued !== undefined) fields.continued = continued;
	if (contextSnapshot !== undefined) fields.contextSnapshot = cloneJsonTree(contextSnapshot);
	if (elidedOutputTokens !== undefined) fields.elidedOutputTokens = elidedOutputTokens;
	if (prunedAt !== undefined) fields.prunedAt = prunedAt;
	if (content !== undefined) fields.content = cloneJsonTree(content);
	return fields;
}

/**
 * The `data` to persist for one set of patches. Copies each field explicitly,
 * so a field a caller adds to a patch object does not silently become part of
 * the on-disk record, and copies each object value ({@link cloneJsonTree}), so
 * the record shares no object with the entries the caller patches.
 */
export function toEntryPatchData(patches: readonly EntryPatch[]): EntryPatchData {
	return {
		patches: patches.map(({ entryId, entry, message }) => {
			const patch: Writable<EntryPatch> = { entryId };
			if (entry) patch.entry = toEntryFields(entry);
			if (message) patch.message = toMessageFields(message);
			return patch;
		}),
	};
}

/** A session's entries by id, including cold entries whose fields load on demand. */
export type EntryPatchTargets = StoredEntryPatchTargets<SessionEntry>;

function warnSkipped(skip: EntryPatchSkip): void {
	switch (skip.reason) {
		case "malformed":
			logger.warn("Skipping malformed entry patch record", { id: skip.recordId });
			return;
		case "missing-target":
			logger.warn("Entry patch record targets no matching entry", { id: skip.recordId, target: skip.entryId });
			return;
		case "misfit":
			logger.warn("Skipping entry patch that does not fit its target", { id: skip.recordId, target: skip.entryId });
			return;
	}
}

export const SESSION_ENTRY_PATCH_HOOKS: EntryPatchHooks<FileEntry> = {
	onSkip: warnSkipped,
	onMessageContentSet: entry => {
		if (entry.type === "message") invalidateMessageCache(entry.message);
	},
};

/** A window may omit an earlier target; malformed records and misfits still warn. */
export const WINDOW_ENTRY_PATCH_HOOKS: EntryPatchHooks<FileEntry> = {
	onSkip: skip => {
		if (skip.reason !== "missing-target") warnSkipped(skip);
	},
	onMessageContentSet: SESSION_ENTRY_PATCH_HOOKS.onMessageContentSet,
};

export function setPatchedFields(entry: SessionEntry, patch: EntryPatch): void {
	setStoredPatchFields<FileEntry>(entry, patch, SESSION_ENTRY_PATCH_HOOKS);
}

/** Apply one validated session patch with the same warnings and cache updates as full replay. */
export function applyEntryPatchTo(
	record: EntryPatchRecord,
	patch: StoredEntryPatch,
	target: SessionEntry | undefined,
): boolean {
	return applyPatchTo(record, patch, target, SESSION_ENTRY_PATCH_HOOKS);
}

/**
 * Set, in place, every field an `entry_patch` record in `entries` names, so
 * freshly loaded entries read as the live session's entries did. `targets`
 * finds the entry a patch names; by default it is one of `entries`. Records
 * apply in file order, so the newest value of a field wins, and applying them
 * again changes nothing. A record may precede its target. A malformed record,
 * or a patch whose target is missing, lacks a field it names, or holds
 * `content` of another shape, is skipped with a warning. Returns whether any
 * field was set.
 */
export function applyEntryPatches(entries: readonly FileEntry[], targets?: EntryPatchTargets): boolean {
	return applyPatchRecords(entries, { ...SESSION_ENTRY_PATCH_HOOKS, targets });
}

/**
 * {@link applyEntryPatches} on `entries`, the complete lines of a byte range of
 * a transcript that a reader shows as it reads. A patch whose target is not
 * among them is skipped with no warning: its target lies before the range,
 * where the reader returned it earlier.
 */
export function applyEntryPatchesInWindow(entries: readonly FileEntry[]): void {
	applyPatchRecords(entries, WINDOW_ENTRY_PATCH_HOOKS);
}

/** Content an accepted patch sets on an assistant turn, for readers that store derived rows. */
export function assistantTurnContent(patch: StoredEntryPatch): EntryPatchContent | undefined {
	const content = patch.message?.content;
	return content !== undefined && patchFitsMessageRole(patch, "assistant") ? content : undefined;
}

/** `data` of an `entry_patch` record that sets no field. */
export const NO_PATCHES: EntryPatchData = { patches: [] };

/**
 * `entry` as a full rewrite writes it: an `entry_patch` record loses its
 * patches, because the rewrite writes every patched field inline. Replaying
 * the old values would undo a change made after the record that only a full
 * rewrite persists.
 */
export function withoutEntryPatches(entry: FileEntry): FileEntry {
	return isEntryPatchRecord(entry) ? { ...entry, data: NO_PATCHES } : entry;
}

/** Whether `data`, an `entry_patch` record's, is the form a full rewrite writes ({@link withoutEntryPatches}). */
export function holdsNoPatches(data: unknown): boolean {
	return isRecord(data) && Object.keys(data).length === 1 && Array.isArray(data.patches) && data.patches.length === 0;
}

/**
 * `value` with each own field's value replaced by what `maskField` gives for
 * it, in key order; `value` itself when every field keeps its value.
 */
function maskFields<T extends object>(value: T, maskField: (key: string, field: unknown) => unknown): T {
	const fields = Object.entries(value);
	let changed = false;
	for (const field of fields) {
		const masked = maskField(field[0], field[1]);
		if (Object.is(masked, field[1])) continue;
		field[1] = masked;
		changed = true;
	}
	// `fromEntries` defines each key as its own field, a parsed `__proto__` included.
	return changed ? (Object.fromEntries(fields) as T) : value;
}

/**
 * `record`, an `entry_patch` record read in `form`, as the store holds it
 * under `mask`; the live record keeps its values. Its own fields are masked as
 * every entry's are ({@link maskSessionEntry}). Each patch is masked as its
 * fields are in the stored line of the entry it names, found in `targets`:
 * that entry's `type` and its message's `role`, which a cold entry keeps in
 * memory, choose the rules, so a signed block whose text masking changes loses
 * its signature as it does there, a field that entry keeps stays as written,
 * and `entryId` is kept. A patch naming an entry `targets` lacks (one an
 * atomic batch rolled back) has no such rules: masked as free data, it is left
 * out of the stored record when masking changes it, so no masked text is
 * stored beside its signature. Any other field of the data is masked as free
 * data, and data of another shape as any `custom` entry's is.
 */
export function maskEntryPatchRecord(
	record: CustomEntry,
	targets: EntryPatchTargets,
	mask: SessionStoreMask | null,
	form: MaskedForm,
): CustomEntry {
	if (mask === null || mask.empty) return record;
	const data = record.data;
	if (!isEntryPatchData(data)) return maskSessionEntry(record, mask, form);
	let patches: StoredEntryPatch[] | undefined;
	for (let index = 0; index < data.patches.length; index++) {
		const patch = data.patches[index]!;
		const target = targets.get(patch.entryId);
		let masked: StoredEntryPatch | undefined;
		if (target) {
			masked = maskFields(patch, (key, value) => {
				// Kept, as the entry's own `id` is.
				if (key === "entryId") return value;
				if (key === "entry") return maskEntryFields(value, target.type, mask, form);
				if (key === "message" && target.type === "message") {
					return maskMessageFields(value, target.message.role, mask, form);
				}
				return maskStoredData(value, mask, form);
			});
		} else if (maskStoredData(patch, mask, form) === patch) {
			masked = patch;
		}
		if (patches === undefined) {
			if (masked === patch) continue;
			patches = data.patches.slice(0, index);
		}
		if (masked !== undefined) patches.push(masked);
	}
	const maskedData = maskFields(data, (key, value) =>
		key === "patches" ? (patches ?? value) : maskStoredData(value, mask, form),
	);
	// The record's own fields; its data is masked above.
	const fields = { ...record, data: NO_PATCHES };
	const maskedFields = maskSessionEntry(fields, mask, form);
	if (maskedFields === fields && maskedData === data) return record;
	return { ...maskedFields, data: maskedData };
}
