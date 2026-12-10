/**
 * The prompts a branch stores for a resumed process to send again
 * ({@link SYSTEM_PROMPT_CUSTOM_TYPE} records), read by one rule for the
 * session's lookup of a stored prompt (`session-tools.ts`) and for the mark a
 * record keeps as it goes cold (`convertToColdEntry` in `cold-entries.ts`),
 * which imports nothing of the session's tools; and the models the session
 * stores them for ({@link isPromptRestoringModel}), which `sdk.ts` reads too.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { isAppendOnlyModel } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isRecord, isStringList } from "@oh-my-pi/pi-utils";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "./append-only-system-prompt";
import { coldStoredPromptDigestMark } from "./cold-message";
import type { SessionEntry } from "./session-entries";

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
	/** The `xd://` devices the blocks list (`PromptListing.xdevNames`). */
	xdevNames: string[];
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
 * without the devices and skills it lists cannot tell the `xd://` and skill notices what the model holds, and an
 * append-only model's record (`modelKey`) stores none. A record whose {@link StoredSystemPrompt.settingsRead} or
 * {@link StoredSystemPrompt.operatorFrameDigest} is missing or malformed is read without it.
 */
export function storedPromptOfData(data: unknown): StoredSystemPrompt | undefined {
	if (!isRecord(data) || data.modelKey !== undefined) return undefined;
	const { digest, blocks, toolNames, xdevNames, skills, operatorDigest, operatorFrameDigest, settingsRead } = data;
	if (typeof digest !== "string" || typeof operatorDigest !== "string" || !isListedSkills(skills)) return undefined;
	if (!isStringList(blocks) || !isStringList(toolNames) || !isStringList(xdevNames)) return undefined;
	const stored: StoredSystemPrompt = { digest, blocks, toolNames, xdevNames, skills, operatorDigest };
	if (typeof operatorFrameDigest === "string") stored.operatorFrameDigest = operatorFrameDigest;
	if (isHeldSettingRecords(settingsRead)) stored.settingsRead = settingsRead;
	return stored;
}

/**
 * The digest of the prompt `entry` stores ({@link storedPromptOfEntry}), or `undefined` when it stores none: from its
 * mark while cold (`COLD_STORED_PROMPT_DIGEST` in `cold-message.ts`), so no record is read.
 */
export function storedPromptDigestOf(entry: SessionEntry): string | undefined {
	const mark = coldStoredPromptDigestMark(entry);
	if (mark !== undefined) return mark ?? undefined;
	return storedPromptOfEntry(entry)?.digest;
}
