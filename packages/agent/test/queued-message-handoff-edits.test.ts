/**
 * The route hook is told the run's input that no history holds yet: the prompt that opens a run, and the queued
 * follow-up a continuation takes. A host counts it before it chooses the run's route.
 */
import { expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

it("passes a queued follow-up the next run takes to the route hook as that run's pending input", async () => {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	const pending: Array<readonly AgentMessage[]> = [];
	// Whether a message the hook was told was already in the agent's history when the hook was asked.
	const inHistory: boolean[] = [];
	agent.setRouteHook({
		choose: (_signal, input) => {
			pending.push(input);
			for (const message of input) inHistory.push(agent.state.messages.includes(message));
			return { model: agent.state.model! };
		},
	});
	const prompt = createUserMessage("first prompt");
	await agent.prompt(prompt);
	const input = createUserMessage("queued follow-up");
	agent.followUp(input);
	await agent.continue();
	expect(mock.calls).toHaveLength(2);
	expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("queued follow-up");
	// Each run chose its route with its own input counted, before that input reached the history.
	expect(pending).toEqual([[prompt], [input]]);
	expect(inHistory).toEqual([false, false]);
});
