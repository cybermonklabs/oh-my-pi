/**
 * Each assistant turn the agent loop streams has its own `turnId`, minted by the loop, whatever object the provider
 * hands it: a provider may reuse one start snapshot for every request, and an id the loop wrote on it for one turn
 * must not become the next turn's.
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./helpers";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

describe("the agent loop mints one turn id per turn", () => {
	it.each([
		["a new start snapshot per request", false],
		["one start snapshot the provider reuses", true],
	])("gives two turns two ids with %s", async (_label, reuseStart) => {
		const model = createMockModel({ responses: [] });
		const cachedStart = createAssistantMessage([]);
		const ended: AssistantMessage[] = [];
		const started: (string | undefined)[] = [];
		let requests = 0;
		const agent = new Agent({
			initialState: { model, messages: [] },
			getApiKey: () => "test-key",
			streamFn() {
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "start", partial: reuseStart ? cachedStart : createAssistantMessage([]) });
				requests += 1;
				const answer = createAssistantMessage([{ type: "text", text: `Answer ${requests}` }]);
				stream.push({ type: "done", reason: "stop", message: answer });
				stream.end();
				return stream;
			},
		});
		agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") started.push(event.message.turnId);
			if (event.type === "message_end" && event.message.role === "assistant") ended.push(event.message);
		});

		await agent.prompt("First question");
		await agent.prompt("Second question");

		expect(requests).toBe(2);
		expect(ended.map(message => message.content)).toEqual([
			[{ type: "text", text: "Answer 1" }],
			[{ type: "text", text: "Answer 2" }],
		]);
		const ids = ended.map(message => message.turnId);
		expect(ids.filter(id => !UUID.test(String(id)))).toEqual([]);
		expect(new Set(ids).size).toBe(2);
		// Each turn's start and end carry the same id, and the stored turns keep them.
		expect(started).toEqual(ids);
		const stored = agent.state.messages.filter(message => message.role === "assistant") as AssistantMessage[];
		expect(stored.map(message => message.turnId)).toEqual(ids);
		// The loop stamps its own copies: the provider's start snapshot is left as the provider made it.
		expect(cachedStart.turnId).toBeUndefined();
	});
});
