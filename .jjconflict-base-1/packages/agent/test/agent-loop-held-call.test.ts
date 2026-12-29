/**
 * A model call a guard held sent nothing, so its reply is no provider refusal, whatever the guard's reason carries.
 * The loop publishes and returns its own copy of each reply (`message_end`, the run's result, the context): the copy
 * stays the held call's reply. The control is a provider's failure with the same text, which is the refusal.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { createUserMessage } from "./helpers";

const MOCK_API_SOURCE = "test/agent-loop-held-call";
const REASON = "held after an earlier failure (code=cyber_policy)";

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

const removals: Array<() => void> = [];
beforeEach(() => registerMockApi(MOCK_API_SOURCE));
afterEach(() => {
	for (const remove of removals.splice(0)) remove();
	unregisterCustomApis(MOCK_API_SOURCE);
});

describe("the agent loop's copy of a held call's reply", () => {
	it.each([
		["a call the guard holds", true],
		["a provider's failure with the same text (control)", false],
	])("for %s", async (_name, held) => {
		const mock = createMockModel({
			id: "gpt-5.5",
			handler: held ? { content: ["hi"] } : { stopReason: "error", errorMessage: REASON },
		});
		if (held) removals.push(addModelCallGuard({ refuse: model => (model.id === "gpt-5.5" ? REASON : undefined) }));
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("hello")], context, config, undefined, streamSimple);
		for await (const event of stream) events.push(event);
		const messages = await stream.result();

		const reply = messages.findLast((m): m is AssistantMessage => m.role === "assistant");
		const ended = events.findLast(
			(e): e is Extract<AgentEvent, { type: "message_end" }> =>
				e.type === "message_end" && e.message.role === "assistant",
		)?.message as AssistantMessage | undefined;
		expect(mock.calls).toHaveLength(held ? 0 : 1);
		for (const message of [reply, ended]) {
			expect(message?.errorMessage).toBe(REASON);
			expect({ held: AIError.isHeldModelCall(message), refusal: AIError.isCyberPolicyRefusal(message) }).toEqual({
				held,
				refusal: !held,
			});
		}
	});
});
