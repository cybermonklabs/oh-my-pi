import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

/**
 * Runs a prompt whose first reply calls `refit`, a tool that refits the agent's model with `refitted(model)` while the
 * run is in flight, and returns the refit's answer and the model each request went to.
 */
async function refitDuringRun(refitted: (model: Model) => Model): Promise<{
	refit: boolean | undefined;
	initial: Model;
	sent: Model[];
	agent: Agent;
}> {
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "call-1", name: "refit", arguments: {} }] },
			{ content: ["done"] },
		],
	});
	const sent: Model[] = [];
	const agentRef = {} as { current: Agent };
	let refit: boolean | undefined;
	const tool: AgentTool = {
		name: "refit",
		label: "Refit",
		description: "Refits the agent's model",
		parameters: type({}),
		async execute() {
			refit = agentRef.current.refitModel(refitted(mock.model));
			return { content: [{ type: "text", text: "refitted" }] };
		},
	};
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: [] },
		streamFn: (model, context, options) => {
			sent.push(model);
			return mock.stream(model, context, options);
		},
	});
	agentRef.current = agent;
	await agent.prompt("go");
	return { refit, initial: mock.model, sent, agent };
}

describe("Agent.refitModel during a run", () => {
	it("goes on with newer metadata of the same route in the run's next request", async () => {
		const { refit, initial, sent, agent } = await refitDuringRun(model => ({ ...model, contextWindow: 123_456 }));
		expect(refit).toBe(true);
		expect(sent).toHaveLength(2);
		expect(sent[0]).toBe(initial);
		expect(sent[1]?.contextWindow).toBe(123_456);
		expect(agent.state.model?.contextWindow).toBe(123_456);
	});

	it("refuses a model on another API: the agent and the run keep the route their history was built for", async () => {
		const { refit, initial, sent, agent } = await refitDuringRun(
			model => ({ ...model, api: "openai-completions", contextWindow: 123_456 }) as Model,
		);
		expect(refit).toBe(false);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBe(initial);
		expect(agent.state.model).toBe(initial);
	});
});
