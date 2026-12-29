/**
 * The prompts a branch stores for a resumed process to send again
 * ({@link SYSTEM_PROMPT_CUSTOM_TYPE} records), read by one rule for the
 * session's lookup of a stored prompt (`session-tools.ts`) and for the mark a
 * record keeps as it goes cold (`convertToColdEntry` in `cold-entries.ts`),
 * which loads no code of the session's tools; the models the session
 * stores them for ({@link isPromptRestoringModel}); the digests whose
 * blocks the journal holds for its readers ({@link journaledPromptDigests});
 * and the blocks a copy of one branch takes along ({@link journalOnlyCopiesForPath}).
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isRecord, isStringList } from "@oh-my-pi/pi-utils";
import { SYSTEM_PROMPT_CUSTOM_TYPE, SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE } from "./append-only-system-prompt";
import { coldJournaledPrompt, coldStoredPromptSummaryMark, type JournaledPromptMark } from "./cold-message";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import type { CommittedPromptRequestSwitches } from "./session-tools";

/**
 * Whether the session stores the prompt a reply under `model` was sent with, and sends a stored prompt again after a
 * resume (`SessionTools`): a model that binds its signed thinking to the prompt prefix, unless it is an append-only
 * Responses model, whose requests read their leading items from the branch. Any other model rebuilds its prompt
 * freely, so nothing reads a stored one for it.
 */
export function isPromptRestoringModel(model: Model | undefined): boolean {
	return model?.thinking?.prefixBinding === true && !isAppendOnlyModel(model);
}

/** Data of a {@link SYSTEM_PROMPT_CUSTOM_TYPE} entry: a prompt a resumed process may send again. */
export interface StoredSystemPrompt {
	/** Digest of {@link blocks}, as a `system-prompt-digest` record records it. */
	digest: string;
	/** Base prompt blocks, before a per-turn hook override. */
	blocks: string[];
	/** The top-level tools the blocks list (`PromptListing.toolNames` in `session-tools.ts`). */
	toolNames: string[];
	/** The mounted commands the blocks list; a record written before them names them `xdevNames`. */
	toolCommandNames: string[];
	/** The skills the blocks list, each with the description they give (`PromptListing.skills`). */
	skills: Array<{ name: string; description: string }>;
	/** `SessionToolsOptions.operatorPromptDigest` of the process that stored them. */
	operatorDigest: string;
	/**
	 * `SessionToolsOptions.operatorFrameDigest` of the process that stored them: a resumed process under the same one
	 * sends them again though the appended text changed. Absent from records written before it was added.
	 */
	operatorFrameDigest?: string;
	/**
	 * Each setting the build of the blocks read, with the value it read (`heldSettingRecord` in `session-tools.ts`: a
	 * credential by id only, an unset setting without a value): the values a resumed process that sends the blocks
	 * again names as the ones they were built with. Absent from records written before it was added.
	 */
	settingsRead?: HeldSettingRecord[];
	/** Exact request switches, or undefined when an older record does not establish both original decisions. */
	requestSwitches?: CommittedPromptRequestSwitches;
}

/**
 * What the session's lookup of a stored prompt reads of a {@link SYSTEM_PROMPT_CUSTOM_TYPE} record without its
 * blocks: the digest it finds the record under, and the request switches the prompt was sent with
 * ({@link StoredSystemPrompt.requestSwitches}), which decide whether the same bytes are stored again and whether a
 * resumed process may send them. A cold record keeps it in memory (`COLD_STORED_PROMPT_SUMMARY` in
 * `cold-message.ts`).
 */
export interface StoredPromptSummary {
	readonly digest: string;
	readonly requestSwitches: CommittedPromptRequestSwitches | undefined;
}

/**
 * A setting a `system-prompt-held-settings` entry names, or a settings notice gives (`SettingsNoticeDetails.values` in
 * `session-tools.ts`), with its value.
 */
export interface HeldSettingRecord {
	/** The setting's id. */
	id: string;
	/** The value; absent when the setting is unset, and for a credential, whose value is never recorded. */
	value?: unknown;
}

/** Whether `value` is a skill listed by name with its description, as a {@link StoredSystemPrompt} stores each. */
export function isListedSkill(value: unknown): value is StoredSystemPrompt["skills"][number] {
	return isRecord(value) && typeof value.name === "string" && typeof value.description === "string";
}

/** Whether `value` lists skills by name, each with a description, as a {@link StoredSystemPrompt} stores them. */
function isListedSkills(value: unknown): value is StoredSystemPrompt["skills"] {
	return Array.isArray(value) && value.every(isListedSkill);
}

/** Whether `value` names a setting with its value, as a {@link HeldSettingRecord} does. */
function isHeldSettingRecord(value: unknown): value is HeldSettingRecord {
	return isRecord(value) && typeof value.id === "string";
}

/** Whether `value` lists settings with their values, as {@link HeldSettingRecord}s. */
export function isHeldSettingRecords(value: unknown): value is HeldSettingRecord[] {
	return Array.isArray(value) && value.every(isHeldSettingRecord);
}

/**
 * The prompt a branch entry stores, or `undefined` when it is no such record or a malformed one
 * ({@link storedPromptOfData}).
 */
export function storedPromptOfEntry(entry: SessionEntry): StoredSystemPrompt | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_CUSTOM_TYPE) return undefined;
	return storedPromptOfData(entry.data);
}

/**
 * The prompt the `data` of a {@link SYSTEM_PROMPT_CUSTOM_TYPE} record stores, or `undefined` for a malformed one: one
 * without the mounted commands and skills it lists cannot tell the mount and skill notices what the model holds, an
 * append-only model's record (`modelKey`, `AppendOnlySystemPrompt.record`) stores none, and neither does a
 * journal-only record (`journalOnly`, {@link journaledPromptDigests}), which keeps the blocks for readers of the
 * journal. A record whose {@link StoredSystemPrompt.settingsRead} or {@link StoredSystemPrompt.operatorFrameDigest} is
 * missing or malformed is read without it. A record written before the mounted commands were named so is read by its
 * `xdevNames`, and one of those that names no request switches gets them from the settings its build read where those
 * prove both.
 */
export function storedPromptOfData(data: unknown): StoredSystemPrompt | undefined {
	if (!isRecord(data) || data.modelKey !== undefined || data.journalOnly === true) return undefined;
	const { digest, blocks, toolNames, skills, operatorDigest, operatorFrameDigest, settingsRead, requestSwitches } =
		data;
	// The historical key is read only; new records and runtime state use command metadata.
	const toolCommandNames = data.toolCommandNames ?? data.xdevNames;
	if (typeof digest !== "string" || typeof operatorDigest !== "string" || !isListedSkills(skills)) return undefined;
	if (!isStringList(blocks) || !isStringList(toolNames) || !isStringList(toolCommandNames)) return undefined;
	const stored: StoredSystemPrompt = { digest, blocks, toolNames, toolCommandNames, skills, operatorDigest };
	if (typeof operatorFrameDigest === "string") stored.operatorFrameDigest = operatorFrameDigest;
	if (isHeldSettingRecords(settingsRead)) stored.settingsRead = settingsRead;
	if (
		isRecord(requestSwitches) &&
		typeof requestSwitches.pruneToolDescriptions === "boolean" &&
		typeof requestSwitches.intentTracing === "boolean"
	) {
		stored.requestSwitches = {
			pruneToolDescriptions: requestSwitches.pruneToolDescriptions,
			intentTracing: requestSwitches.intentTracing,
		};
	}
	if (
		requestSwitches === undefined &&
		stored.requestSwitches === undefined &&
		data.toolCommandNames === undefined &&
		isStringList(data.xdevNames) &&
		stored.settingsRead
	) {
		// The published pre-tool-command SDK chose these switches directly from these settings. Only explicit
		// on/off proves pruning without the original render's model; auto and missing intent remain unknown.
		const inline = stored.settingsRead.filter(record => record.id === "inlineToolDescriptors");
		const intent = stored.settingsRead.filter(record => record.id === "tools.intentTracing");
		if (
			inline.length === 1 &&
			intent.length === 1 &&
			typeof intent[0].value === "boolean" &&
			(inline[0].value === "on" || inline[0].value === "off")
		) {
			stored.requestSwitches = {
				pruneToolDescriptions: inline[0].value === "on",
				intentTracing: intent[0].value,
			};
		}
	}
	return stored;
}

/**
 * {@link StoredPromptSummary} of the prompt `entry` stores ({@link storedPromptOfEntry}), or null when it stores none:
 * the mark a {@link SYSTEM_PROMPT_CUSTOM_TYPE} record takes as it goes cold, while its data is in memory.
 */
export function summarizeStoredPrompt(entry: SessionEntry): StoredPromptSummary | null {
	const stored = storedPromptOfEntry(entry);
	return stored ? { digest: stored.digest, requestSwitches: stored.requestSwitches } : null;
}

/**
 * {@link StoredPromptSummary} of the prompt `entry` stores ({@link storedPromptOfEntry}), or `undefined` when it
 * stores none: from its mark while cold (`COLD_STORED_PROMPT_SUMMARY` in `cold-message.ts`), so no record is read.
 */
export function storedPromptSummaryOf(entry: SessionEntry): StoredPromptSummary | undefined {
	const mark = coldStoredPromptSummaryMark(entry);
	if (mark !== undefined) return mark ?? undefined;
	return summarizeStoredPrompt(entry) ?? undefined;
}

function hasPromptBlocks(data: unknown): data is { digest: string; blocks: string[] } {
	return isRecord(data) && typeof data.digest === "string" && isStringList(data.blocks);
}

/**
 * {@link JournaledPromptMark} of a {@link SYSTEM_PROMPT_CUSTOM_TYPE} record's `data`: the digest of the blocks it
 * stores, whether or not a replay reads them, and whether it is journal-only.
 */
export function summarizeJournaledPrompt(data: unknown): JournaledPromptMark {
	return {
		digest: hasPromptBlocks(data) ? data.digest : undefined,
		journalOnly: isRecord(data) && data.journalOnly === true,
	};
}

/**
 * The digest of the blocks `entry` stores, whether or not a replay reads them: from its mark while cold
 * (`COLD_JOURNALED_PROMPT` in `cold-message.ts`), so no record is read.
 */
export function journaledPromptDigestOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_CUSTOM_TYPE) return undefined;
	const mark = coldJournaledPrompt(entry);
	if (mark !== undefined) return mark.digest;
	const data = entry.data;
	return hasPromptBlocks(data) ? data.digest : undefined;
}

/** The digests of one entry list, as far as it was read. */
interface JournaledDigestScan {
	/** {@link SessionManager.editRevision} at the scan: an entry edited in place since is read again. */
	readonly editRevision: number;
	scanned: number;
	readonly digests: Set<string>;
}

const journaledDigestScans = new WeakMap<readonly SessionEntry[], JournaledDigestScan>();

/**
 * The digest of each prompt whose blocks a {@link SYSTEM_PROMPT_CUSTOM_TYPE} record of the session file stores, on any
 * branch ({@link journaledPromptDigestOf}). `SessionTools.recordPromptDigest` writes a journal-only record of a
 * reply's base prompt only where none does, so the journal holds each prompt's blocks once, and a reader recovers
 * every reply's prompt from the digest record on its path. Every reply asks, so a later call reads only the entries
 * added since.
 */
export function journaledPromptDigests(
	session: Pick<SessionManager, "getEntriesView" | "editRevision">,
): ReadonlySet<string> {
	const entries = session.getEntriesView();
	const { editRevision } = session;
	let scan = journaledDigestScans.get(entries);
	if (!scan || scan.editRevision !== editRevision) {
		scan = { editRevision, scanned: 0, digests: new Set() };
		journaledDigestScans.set(entries, scan);
	}
	for (; scan.scanned < entries.length; scan.scanned++) {
		const digest = journaledPromptDigestOf(entries[scan.scanned]!);
		if (digest !== undefined) scan.digests.add(digest);
	}
	return scan.digests;
}

/** The `data` of a journal-only {@link SYSTEM_PROMPT_CUSTOM_TYPE} record, which no replay reads. */
export interface JournalOnlyPrompt {
	digest: string;
	blocks: string[];
	journalOnly: true;
}

/**
 * The journal-only records a copy of `path` alone into another session file needs, so that each reply it holds keeps
 * the prompt its newest {@link SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE} record names: one for each digest a record of `path`
 * names whose blocks no record of `path` stores, holding the blocks of the first record of `entries` that stores them.
 * The journal writes a prompt's blocks once per file, so they can lie on a branch the copy leaves. The copy is
 * journal-only whatever record it comes from: a replay record would have the copy replay a prompt its branch never
 * stored. Only the bodies of the records copied from are read, a cold one's from the store.
 */
export function journalOnlyCopiesForPath(
	path: readonly SessionEntry[],
	entries: readonly SessionEntry[],
): JournalOnlyPrompt[] {
	const missing = new Set<string>();
	const held = new Set<string>();
	for (const entry of path) {
		const digest = journaledPromptDigestOf(entry);
		if (digest !== undefined) held.add(digest);
		else if (
			entry.type === "custom" &&
			entry.customType === SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE &&
			typeof entry.data === "string"
		) {
			missing.add(entry.data);
		}
	}
	for (const digest of held) missing.delete(digest);
	const copies: JournalOnlyPrompt[] = [];
	for (const entry of entries) {
		if (missing.size === 0) break;
		const digest = journaledPromptDigestOf(entry);
		if (digest === undefined || !missing.has(digest) || entry.type !== "custom" || !hasPromptBlocks(entry.data)) {
			continue;
		}
		missing.delete(digest);
		copies.push({ digest, blocks: [...entry.data.blocks], journalOnly: true });
	}
	return copies;
}
