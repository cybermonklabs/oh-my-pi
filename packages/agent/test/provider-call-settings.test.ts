import { expect, it } from "bun:test";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { defaultConvertToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentLoopConfig } from "@oh-my-pi/pi-agent-core/types";
import type { Model, ServiceTier, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage, createUserMessage } from "./helpers";
import { clearDialectPerTest, okTool } from "./helpers/uagent2";

clearDialectPerTest();

it("captures model, reasoning, disableReasoning, budgets and tier before context hooks switch them", async () => {
	const first = getBundledModel("anthropic", "claude-sonnet-4-5");
	const next = getBundledModel("openai", "gpt-5.4");
	let liveModel: Model = first;
	let reasoning: Effort = Effort.High;
	let disableReasoning = false;
	let tier: ServiceTier = "priority";
	let transforms = 0;
	const requests: Array<{ model: Model; options: SimpleStreamOptions }> = [];
	const config: AgentLoopConfig = {
		model: first,
		getModel: () => liveModel,
		getReasoning: () => reasoning,
		getDisableReasoning: () => disableReasoning,
		getServiceTier: () => tier,
		thinkingBudgets: { high: 4096 },
		convertToLlm: defaultConvertToLlm,
		transformContext: async messages => {
			if (transforms++ === 0) {
				liveModel = next;
				reasoning = Effort.Low;
				disableReasoning = true;
				config.thinkingBudgets = { low: 1024 };
				tier = "flex";
			}
			return messages;
		},
	};
	const run = agentLoop(
		[createUserMessage("work")],
		{
			systemPrompt: ["system"],
			messages: [],
			tools: [okTool("probe")],
		},
		config,
		undefined,
		(model, _context, options) => {
			requests.push({ model, options: { ...options } });
			const stream = new AssistantMessageEventStream();
			const firstCall = requests.length === 1;
			const message = firstCall
				? createAssistantMessage(
						[{ type: "toolCall", id: "call-1", name: "probe", arguments: { arg: "work" } }],
						"toolUse",
					)
				: createAssistantMessage([{ type: "text", text: "finished" }]);
			stream.push({ type: "done", reason: firstCall ? "toolUse" : "stop", message });
			return stream;
		},
	);
	for await (const _event of run) {
		/* Drain the loop so it dispatches the tool and makes the next request. */
	}
	await run.result();
	expect(
		requests.map(({ model, options }) => ({
			model,
			reasoning: options.reasoning,
			disableReasoning: options.disableReasoning,
			thinkingBudgets: options.thinkingBudgets,
			serviceTier: options.serviceTier,
		})),
	).toEqual([
		{
			model: first,
			reasoning: Effort.High,
			disableReasoning: false,
			thinkingBudgets: { high: 4096 },
			serviceTier: "priority",
		},
		{
			model: next,
			reasoning: Effort.Low,
			disableReasoning: true,
			thinkingBudgets: { low: 1024 },
			serviceTier: "flex",
		},
	]);
});
