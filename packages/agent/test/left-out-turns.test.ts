import { expect, it } from "bun:test";
import { AppendOnlyContextManager } from "@oh-my-pi/pi-agent-core/append-only-context";
import { defaultConvertToLlm, getMessageFromEntry, type CustomMessageEntry } from "@oh-my-pi/pi-agent-core/compaction";
import { latestToolDeclaration } from "@oh-my-pi/pi-agent-core/sent-tool-definitions";
import type { DeveloperMessage, Message } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	copyLeftOutTurns,
	copyReplyLeftOut,
	getLeftOutTurns,
	isReplyLeftOut,
	markPerCallContextMessage,
	markReplyLeftOut,
	messageAfterLeftOutTurns,
	setLeftOutTurns,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage, createUserMessage } from "./helpers";

const model = getBundledModel<"anthropic-messages">("anthropic", "claude-opus-5-5");
const entry: CustomMessageEntry = {
	type: "custom_message",
	id: "notice",
	parentId: null,
	timestamp: new Date(0).toISOString(),
	customType: "notice",
	content: "Workspace notice.",
	display: false,
	startedTurn: true,
};

it("core custom-message projection keeps turn-start evidence and omitted-turn provenance for its provider consumers", () => {
	const message = getMessageFromEntry(entry);
	if (message?.role !== "custom") throw new Error("Expected custom context message");
	expect(message).toHaveProperty("startedTurn", true);
	const failure = {
		...createAssistantMessage([], "error"),
		requestControls: {
			messageIndex: 2,
			tools: { declared: ["read"], deferred: [], active: ["read"] },
		},
	};
	setLeftOutTurns(message, [failure]);
	markReplyLeftOut(message);
	const messages = defaultConvertToLlm([createUserMessage("task"), message, createUserMessage("next task")]);
	expect(latestToolDeclaration(messages)?.declared).toEqual(["read"]);
	expect(getLeftOutTurns(messages[1])).toEqual([failure]);
	expect(convertAnthropicMessages(messages, model, false).map(message => message.role)).toEqual([
		"user",
		"system",
		"assistant",
		"user",
	]);
});

it("a projected carrier finds the next durable message past per-call and excluded rows", () => {
	const source = createUserMessage("task");
	const failure = createAssistantMessage([], "aborted");
	setLeftOutTurns(source, [failure]);
	markReplyLeftOut(source);
	const projected = createUserMessage("projected task");
	copyLeftOutTurns(projected, source);
	copyReplyLeftOut(projected, source);
	const transient = createUserMessage("per-call");
	markPerCallContextMessage(transient);
	const excluded = { ...entry, excludeFromContext: true };
	const excludedMessage = getMessageFromEntry(excluded);
	expect(excludedMessage).toBeUndefined();
	const retry = createAssistantMessage([{ type: "text", text: "retry answer" }]);
	const hiddenRow = { ...createUserMessage("not context"), excludeFromContext: true };
	expect(messageAfterLeftOutTurns([projected, transient, hiddenRow, retry], 0)).toBe(retry);
	expect(messageAfterLeftOutTurns([projected, transient, hiddenRow], 0)).toBeUndefined();
	expect(getLeftOutTurns(projected)).toEqual([failure]);
	expect(isReplyLeftOut(projected)).toBe(true);
	// Symbols do not leak into persisted JSON or the provider body.
	expect(JSON.stringify(projected)).not.toContain("leftOut");
});

it("append-only history detects omitted-reply provenance even when a reprojected message has identical text", () => {
	const manager = new AppendOnlyContextManager();
	const context = { systemPrompt: ["system"], messages: [], tools: [] };
	const notice: DeveloperMessage = {
		role: "developer",
		content: [{ type: "text", text: "Workspace notice." }],
		timestamp: 0,
	};
	const before: Message[] = [createUserMessage("task"), notice, createUserMessage("next task")];
	manager.syncMessages(before);
	expect(
		convertAnthropicMessages(manager.build(context, { intentTracing: false }).messages, model, false).map(
			message => message.role,
		),
	).toEqual(["user", "user", "user"]);
	const marked = { ...notice };
	markReplyLeftOut(marked);
	manager.syncMessages([before[0]!, marked, before[2]!]);
	const rebuilt = manager.build(context, { intentTracing: false }).messages;
	expect(convertAnthropicMessages(rebuilt, model, false).map(message => message.role)).toEqual([
		"user",
		"system",
		"assistant",
		"user",
	]);
});
