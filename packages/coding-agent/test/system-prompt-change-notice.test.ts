import { systemPromptHash } from "@oh-my-pi/pi-agent-core";
import { expect, it } from "bun:test";
import { type CustomMessage, SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type SystemPromptChangeDetails,
	systemPromptChangeNotice,
	withoutToolInventory,
} from "@oh-my-pi/pi-coding-agent/session/prompt-change-notice";

function prompt(rules: string): string[] {
	return [
		[
			"# Internal URLs",
			"- skill://<name>: instructions",
			"",
			"# Tool Inventory",
			"read, recall, retain",
			"",
			"⁂ Tool Policy",
			"# General",
			rules,
		].join("\n"),
	];
}

const headPrompt = prompt("Batch independent reads.");
const head = { systemPrompt: headPrompt, promptHash: systemPromptHash(headPrompt) };

function earlierNotice(told: readonly string[]): CustomMessage<SystemPromptChangeDetails> {
	return {
		role: "custom",
		customType: SYSTEM_PROMPT_CHANGE_MESSAGE_TYPE,
		content: told.join("\n\n"),
		details: { headHash: head.promptHash, promptHash: systemPromptHash(told) },
		attribution: "agent",
		display: false,
		timestamp: 1,
	};
}

it("takes an earlier release's notice of the same prompt as told, and tells a prompt that differs from it", () => {
	const told = prompt("Read each file once.");
	const messages = [earlierNotice(told)];

	expect(systemPromptChangeNotice(head, told, messages, null, undefined, withoutToolInventory)).toBeUndefined();

	const notice = systemPromptChangeNotice(
		head,
		prompt("Read each file twice."),
		messages,
		null,
		undefined,
		withoutToolInventory,
	);
	expect(notice?.content).toContain("Read each file twice.");
	expect(notice?.content).toContain("# Tool Inventory\nread, recall, retain");
});
