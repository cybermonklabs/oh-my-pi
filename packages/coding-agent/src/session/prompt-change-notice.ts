/**
 * The notice of a system prompt change the committed head does not show.
 *
 * A session keeps sending the system prompt its transcript was sent with while that prompt is held: its cache is
 * warm, or its model reads the input append-only and takes a new head only at a compaction. When the prompt the live
 * instructions render differs from the one the model works from, the next request carries one hidden message holding
 * the whole rendered prompt. The message stays in the transcript, so later requests and a resumed session replay it,
 * and each change is told once: the model works from the newest notice told over its current head, else that head.
 *
 * Prompts are compared as the session store keeps them. Where the store masks secrets, a resumed head holds the
 * masked text while a fresh render holds the live value: that difference is no change, and nothing is told for it.
 * Where the caller leaves the tool list out of the comparison ({@link withoutToolInventory}), a change of the tool
 * list alone is not told either.
 *
 * A turn's `before_agent_start` override changes the prompt on top of the head. A model that reads its input
 * append-only keeps the prompt its requests over the head sent, and is told the sections the override adds, changes
 * or removes ({@link systemPromptSectionNotice}). Such a notice tells no whole prompt, so the notices above skip it.
 * Where the head also holds a change of its base prompt, the same section notice tells the base's changed sections
 * and records the base it told, which the notices above then count as told.
 */
import { type AgentMessage, systemPromptHash } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import systemPromptChangeTemplate from "../prompts/system/system-prompt-change.md" with { type: "text" };
import systemPromptSectionChangeTemplate from "../prompts/system/system-prompt-section-change.md" with { type: "text" };
import type { SessionStoreMask } from "../secrets/session-store-mask";
import { type CustomMessage, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "./messages";
import {
	diffPromptSections,
	isPromptSectionKind,
	type PromptSection,
	type PromptSectionChange,
	promptSectionKey,
	promptSections,
} from "./prompt-sections";

/**
 * What a notice told: the hash of the prompt it tells, and of the head prompt it was told over. `skills` are the
 * skills the told prompt lists: the skill notice diffs against them, so a skill this notice told is not told again.
 * Absent where the render did not say which skills it lists.
 */
export interface SystemPromptChangeDetails {
	headHash: string;
	/**
	 * The hash of the told prompt's blocks in store form. A whole-prompt notice records it as
	 * {@link systemPromptChangeNotice} compared them: without the tool list where it left that out
	 * ({@link withoutToolInventory}); one from an earlier release recorded the hash of its whole prompt. A section
	 * notice records the hash of the turn's whole prompt.
	 */
	promptHash: string;
	skills?: Array<{ name: string; description: string }>;
	/** The sections a section notice told ({@link systemPromptSectionNotice}); absent on a whole-prompt notice. */
	changes?: PromptSectionChange[];
	/**
	 * On a section notice that also told a held change of the base prompt: the hash of that base prompt, which the
	 * model works from since, as after a whole-prompt notice of it.
	 */
	basePromptHash?: string;
}

/** A system prompt and its hash. */
export interface HashedPrompt {
	readonly systemPrompt: readonly string[];
	readonly promptHash: string;
}

/** What a whole-prompt notice told; undefined for any other message, a section notice included. */
function noticeDetails(message: AgentMessage): SystemPromptChangeDetails | undefined {
	if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return undefined;
	const details = message.details;
	if (!isRecord(details) || typeof details.headHash !== "string" || typeof details.promptHash !== "string") {
		return undefined;
	}
	if (Array.isArray(details.changes)) return undefined;
	return { headHash: details.headHash, promptHash: details.promptHash };
}

function isSectionChange(value: unknown): value is PromptSectionChange {
	return (
		isRecord(value) &&
		isPromptSectionKind(value.kind) &&
		typeof value.name === "string" &&
		typeof value.ordinal === "number" &&
		(value.change === "removed" ||
			((value.change === "added" || value.change === "changed") && typeof value.text === "string"))
	);
}

/** The sections a section notice told over the head prompt `headHash`; undefined for any other message. */
function toldSectionChanges(message: AgentMessage, headHash: string): PromptSectionChange[] | undefined {
	if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return undefined;
	const details = message.details;
	if (!isRecord(details) || details.headHash !== headHash || !Array.isArray(details.changes)) return undefined;
	return details.changes.filter(isSectionChange);
}

/** Whether `messages` hold a section notice told over the head prompt `headHash`. */
export function hasSystemPromptSectionNotice(headHash: string, messages: readonly AgentMessage[]): boolean {
	return messages.some(message => toldSectionChanges(message, headHash) !== undefined);
}

/**
 * The hash of the base prompt the newest notice told over the head prompt `headHash`, if one did: the prompt a
 * whole-prompt notice holds, or the base a section notice told with its sections.
 */
function toldPromptHash(headHash: string, messages: readonly AgentMessage[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		const details = noticeDetails(message);
		if (details?.headHash === headHash) return details.promptHash;
		if (message.role !== "custom" || toldSectionChanges(message, headHash) === undefined) continue;
		const base = isRecord(message.details) ? message.details.basePromptHash : undefined;
		if (typeof base === "string") return base;
	}
	return undefined;
}

/** Whether `messages` hold a whole-prompt notice told over the head prompt `headHash`. */
export function hasSystemPromptChangeNotice(headHash: string, messages: readonly AgentMessage[]): boolean {
	return messages.some(message => noticeDetails(message)?.headHash === headHash);
}

/**
 * `blocks` without the list of the template's `# Tool Inventory` section: its heading and the paragraph under it, with
 * the blank line after them where one follows. Blocks without that section are returned as they are.
 */
export function withoutToolInventory(blocks: readonly string[]): readonly string[] {
	const section = promptSections(blocks, { withSpans: true, includeFrame: true }).find(
		({ kind, name }) => kind === "heading" && name === "Tool Inventory",
	);
	if (!section) return blocks;
	const block = blocks[section.blockIndex]!;
	const paragraph = section.text.indexOf("\n\n");
	const listEnd = paragraph < 0 ? section.end : section.start + paragraph;
	const end = block.startsWith("\n\n", listEnd) ? listEnd + 2 : listEnd;
	const cut = block.slice(0, section.start) + block.slice(end);
	return blocks.map((text, index) => (index === section.blockIndex ? cut : text));
}

/**
 * The notice that tells the model `rendered`, sent while `head` leads its requests, or undefined when the model
 * already works from it. `messages` is the conversation the request continues; `mask` is the session store's.
 * `skills` are the skills `rendered` lists, or undefined where that is not known. `compared` gives the part of a
 * prompt's blocks, in store form, that is compared: whether a notice is due, and the hash it records, come from
 * `compared` of `head` and of `rendered`, while the notice holds the whole of `rendered`. A notice told over `head`
 * whose recorded hash is that of the whole of `rendered` also counts as told: a notice from an earlier release
 * recorded that hash.
 */
export function systemPromptChangeNotice(
	head: HashedPrompt,
	rendered: readonly string[],
	messages: readonly AgentMessage[],
	mask: SessionStoreMask | null,
	skills: ReadonlyArray<{ name: string; description: string }> | undefined,
	compared: (blocks: readonly string[]) => readonly string[] = blocks => blocks,
): CustomMessage<SystemPromptChangeDetails> | undefined {
	// Both prompts as the session store writes them; `maskText` throws where it cannot vouch for a block.
	const headStored = mask ? head.systemPrompt.map(block => mask.maskText(block)) : head.systemPrompt;
	const renderedStored = mask ? rendered.map(block => mask.maskText(block)) : rendered;
	const headBlocks = compared(headStored);
	const renderedBlocks = compared(renderedStored);
	const promptHash = systemPromptHash(renderedBlocks);
	const told = toldPromptHash(head.promptHash, messages);
	if (told !== undefined && (told === promptHash || told === systemPromptHash(renderedStored))) return undefined;
	if (told === undefined && systemPromptHash(headBlocks) === promptHash) return undefined;
	// A head that leads with the rendered blocks only appended blocks to them (a promoted memory recall).
	if (
		told === undefined &&
		renderedBlocks.length < headBlocks.length &&
		renderedBlocks.every((block, index) => block === headBlocks[index])
	) {
		return undefined;
	}
	const text = rendered.filter(block => block.trim().length > 0).join("\n\n");
	return {
		role: "custom",
		customType: SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE,
		content: prompt.render(systemPromptChangeTemplate, { prompt: text }),
		details: {
			headHash: head.promptHash,
			promptHash,
			...(skills ? { skills: skills.map(({ name, description }) => ({ name, description })) } : {}),
		},
		attribution: "agent",
		display: false,
		timestamp: Date.now(),
	};
}

/** The sections of `blocks` in store form (`masked`), by key ({@link promptSectionKey}). */
function storedSections(blocks: readonly string[], masked: (text: string) => string): Map<string, PromptSection> {
	return new Map(
		promptSections(blocks.map(masked), { includeFrame: true }).map(section => [promptSectionKey(section), section]),
	);
}

/** The sections of `blocks` as the prompt holds them, by the key of their store form (`masked`). */
function liveSections(blocks: readonly string[], masked: (text: string) => string): Map<string, PromptSection> {
	return new Map(
		promptSections(blocks, { includeFrame: true }).map(section => [
			promptSectionKey({ ...section, name: masked(section.name) }),
			section,
		]),
	);
}

/**
 * The notice of the sections that `turnPrompt`, a turn's system prompt, adds to, changes in or removes from the one the
 * model works from while `kept` leads its requests over `head`: `kept`, then each notice in `messages` told over
 * `head` in order. `live` is the base prompt the live instructions render, where the head holds a change of it: the
 * turn's prompt is compared as built on it, so the notice also tells the sections it changes from the head's, except
 * those the turn's prompt changed itself, and records the base it told. Undefined when no section changed; null where
 * a whole-prompt notice told over `head` holds a prompt other than `live` and the head's, whose sections are not
 * known. `mask` is the session store's.
 */
export function systemPromptSectionNotice(
	head: HashedPrompt,
	kept: readonly string[],
	turnPrompt: readonly string[],
	messages: readonly AgentMessage[],
	mask: SessionStoreMask | null,
	live?: readonly string[],
): CustomMessage<SystemPromptChangeDetails> | null | undefined {
	// Compared as the session store writes them; `maskText` throws where it cannot vouch for a block.
	const masked = (text: string) => (mask ? mask.maskText(text) : text);
	const headSections = storedSections(head.systemPrompt, masked);
	const headPromptHash = systemPromptHash(head.systemPrompt.map(masked));
	const liveBase = live && storedSections(live, masked);
	const basePromptHash = live && systemPromptHash(live.map(masked));
	let told: Map<string, PromptSection> | undefined = storedSections(kept, masked);
	for (const message of messages) {
		const whole = noticeDetails(message);
		if (whole) {
			// A whole-prompt notice replaces the prompt in full.
			if (whole.headHash !== head.promptHash) continue;
			if (whole.promptHash === basePromptHash && liveBase) told = new Map(liveBase);
			else if (whole.promptHash === headPromptHash) told = new Map(headSections);
			else told = undefined;
			continue;
		}
		for (const section of toldSectionChanges(message, head.promptHash) ?? []) {
			const name = masked(section.name);
			const key = promptSectionKey({ ...section, name });
			if (section.change === "removed") told?.delete(key);
			else if (section.text !== undefined) told?.set(key, { ...section, name, text: masked(section.text) });
		}
	}
	if (!told) return null;
	const target = storedSections(turnPrompt, masked);
	// The sections the target takes from the live base: those it changes from the head's, where the turn's prompt
	// holds the head's text.
	const fromLive = new Set<string>();
	if (liveBase) {
		for (const change of diffPromptSections(headSections.values(), [...liveBase.values()])) {
			const key = promptSectionKey(change);
			if (target.get(key)?.text !== headSections.get(key)?.text) continue;
			const section = liveBase.get(key);
			if (section) target.set(key, section);
			else target.delete(key);
			fromLive.add(key);
		}
	}
	const changes = diffPromptSections(told.values(), [...target.values()]);
	if (changes.length === 0) return undefined;
	// Compare in store form, but send the live text of a genuinely changed section.
	if (mask) {
		const turnByKey = liveSections(turnPrompt, masked);
		const liveByKey = live && liveSections(live, masked);
		for (const change of changes) {
			const key = promptSectionKey(change);
			const section = (fromLive.has(key) ? liveByKey : turnByKey)?.get(key);
			if (section && change.text === masked(section.text)) Object.assign(change, section);
		}
	}
	return {
		role: "custom",
		customType: SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE,
		content: prompt.render(systemPromptSectionChangeTemplate, {
			changes: changes.map(change => ({
				name: change.name || "Unheaded text",
				occurrence: change.ordinal > 1 ? change.ordinal : undefined,
				removed: change.change === "removed",
				text: change.text,
			})),
		}),
		details: {
			headHash: head.promptHash,
			promptHash: systemPromptHash(turnPrompt.map(masked)),
			changes,
			...(basePromptHash ? { basePromptHash } : {}),
		},
		attribution: "agent",
		display: false,
		timestamp: Date.now(),
	};
}
