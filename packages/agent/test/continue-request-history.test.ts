import { describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage } from "./helpers";

/** A reply the host marks as one no run's request answered: a run's view of the history leaves it out. */
function outsideReply(text: string): AgentMessage {
	// The mark is this test's own: no message type declares it.
	const reply: AgentMessage & { outside: true } = {
		...createAssistantMessage([{ type: "text", text }]),
		outside: true,
	};
	return reply;
}

/** The view a continuation's run reads the history through: every message but the marked replies. */
function withoutOutsideReplies(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter(message => !("outside" in message));
}

/** Each message's role and text. */
function turns(messages: readonly (AgentMessage | Message)[]): Array<{ role: string; text: string }> {
	return messages.map(message => ({
		role: message.role,
		text:
			"content" in message && typeof message.content === "string"
				? message.content
				: "content" in message && Array.isArray(message.content)
					? message.content.map(block => (block.type === "text" ? block.text : "")).join("")
					: "",
	}));
}

describe("a continuation's view of the history (requestHistory)", () => {
	it("leaves what the view leaves out from the run's request and keeps it in the agent's messages", async () => {
		const mock = createMockModel({ responses: [{ content: ["Answer."] }] });
		const agent = new Agent({
			initialState: {
				model: mock.model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [createUserMessage("Task."), outsideReply("Outside.")],
			},
			streamFn: mock.stream,
		});

		await agent.continue(undefined, { requestHistory: withoutOutsideReplies });

		expect({ request: turns(mock.calls[0]?.context.messages ?? []), messages: turns(agent.state.messages) }).toEqual({
			request: [{ role: "user", text: "Task." }],
			messages: [
				{ role: "user", text: "Task." },
				{ role: "assistant", text: "Outside." },
				{ role: "assistant", text: "Answer." },
			],
		});
	});

	it("reads the history a route the run's hook installs rebuilds through the same view", async () => {
		const mock = createMockModel({ responses: [{ content: ["Answer."] }] });
		const otherModel = { ...mock.model, id: "mock-other-route" };
		const agent = new Agent({
			initialState: {
				model: mock.model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [createUserMessage("Task."), outsideReply("Outside.")],
			},
			streamFn: mock.stream,
		});
		let rebuilt = false;
		agent.setRouteHook(
			async () => ({ model: otherModel }),
			async () => {
				// The host follows the switch: the history rebuilt for the route, as new copies of each message.
				agent.replaceMessages(agent.state.messages.map(message => ({ ...message })));
				rebuilt = true;
			},
		);

		await agent.continue(undefined, { requestHistory: withoutOutsideReplies });

		expect({
			rebuilt,
			model: agent.state.model?.id,
			request: turns(mock.calls[0]?.context.messages ?? []),
			messages: turns(agent.state.messages),
		}).toEqual({
			rebuilt: true,
			model: "mock-other-route",
			// The rebuilt copy of the outside reply goes out in none of the run's requests.
			request: [{ role: "user", text: "Task." }],
			messages: [
				{ role: "user", text: "Task." },
				{ role: "assistant", text: "Outside." },
				{ role: "assistant", text: "Answer." },
			],
		});
	});
});
