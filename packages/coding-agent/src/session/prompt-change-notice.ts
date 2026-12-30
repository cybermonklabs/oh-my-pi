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
 */
import { type AgentMessage, systemPromptHash } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import systemPromptChangeTemplate from "../prompts/system/system-prompt-change.md" with { type: "text" };
import type { SessionStoreMask } from "../secrets/session-store-mask";
import { type CustomMessage, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "./messages";

/**
 * What a notice told: the hash of the prompt it holds, and of the head prompt it was told over. `skills` are the
 * skills the told prompt lists: the skill notice diffs against them, so a skill this notice told is not told again.
 * Absent where the render did not say which skills it lists.
 */
export interface SystemPromptChangeDetails {
	headHash: string;
	promptHash: string;
	skills?: Array<{ name: string; description: string }>;
}

/** A system prompt and its hash. */
export interface HashedPrompt {
	readonly systemPrompt: readonly string[];
	readonly promptHash: string;
}

function noticeDetails(message: AgentMessage): SystemPromptChangeDetails | undefined {
	if (message.role !== "custom" || message.customType !== SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE) return undefined;
	const details = message.details;
	if (!isRecord(details) || typeof details.headHash !== "string" || typeof details.promptHash !== "string") {
		return undefined;
	}
	return { headHash: details.headHash, promptHash: details.promptHash };
}

/** The hash of the prompt the newest notice told over the head prompt `headHash`, if one was. */
function toldPromptHash(headHash: string, messages: readonly AgentMessage[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const details = noticeDetails(messages[index]!);
		if (details?.headHash === headHash) return details.promptHash;
	}
	return undefined;
}

/** Whether `messages` hold a notice told over the head prompt `headHash`. */
export function hasSystemPromptChangeNotice(headHash: string, messages: readonly AgentMessage[]): boolean {
	return messages.some(message => noticeDetails(message)?.headHash === headHash);
}

/**
 * The notice that tells the model `rendered`, sent while `head` leads its requests, or undefined when the model
 * already works from it. `messages` is the conversation the request continues; `mask` is the session store's.
 * `skills` are the skills `rendered` lists, or undefined where that is not known.
 */
export function systemPromptChangeNotice(
	head: HashedPrompt,
	rendered: readonly string[],
	messages: readonly AgentMessage[],
	mask: SessionStoreMask | null,
	skills: ReadonlyArray<{ name: string; description: string }> | undefined,
): CustomMessage<SystemPromptChangeDetails> | undefined {
	// Both prompts as the session store writes them; `maskText` throws where it cannot vouch for a block.
	const headBlocks = mask ? head.systemPrompt.map(block => mask.maskText(block)) : head.systemPrompt;
	const renderedBlocks = mask ? rendered.map(block => mask.maskText(block)) : rendered;
	const promptHash = systemPromptHash(renderedBlocks);
	const told = toldPromptHash(head.promptHash, messages);
	if ((told ?? systemPromptHash(headBlocks)) === promptHash) return undefined;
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
