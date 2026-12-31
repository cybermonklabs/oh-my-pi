/**
 * The route of a run: chosen once by the agent's route hook before the run emits anything, fixed until the run ends,
 * and handed on only at a turn boundary, in a new run.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentPauseGate, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentRouteStop,
	AgentState,
	AgentTool,
} from "@oh-my-pi/pi-agent-core/types";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createHarmonyMitigationModel, createUserMessage } from "./helpers";

const valueSchema = type({ value: "string" });

function echoTool(executed: string[]): AgentTool<typeof valueSchema> {
	return {
		name: "echo",
		label: "Echo",
		description: "Echo a value",
		parameters: valueSchema,
		async execute(_toolCallId, { value }) {
			executed.push(value);
			return { content: [{ type: "text", text: `ok:${value}` }], details: undefined };
		},
	};
}

const echoCall = (id: string, value: string): MockResponse => ({
	content: [{ type: "toolCall", id, name: "echo", arguments: { value } }],
});

function start(responses: MockResponse[], state: Partial<AgentState> = {}, options: AgentOptions = {}) {
	const mock = createMockModel({ responses });
	const executed: string[] = [];
	const events: AgentEvent[] = [];
	const routes: string[] = [];
	const agent = new Agent({
		streamFn: (model, context, options) => {
			routes.push(model.id);
			return mock.stream(model, context, options);
		},
		...options,
		initialState: { model: mock.model, tools: [echoTool(executed)], ...state },
	});
	agent.subscribe(event => events.push(event));
	return { agent, mock, executed, events, routes };
}

const texts = (messages: readonly AgentMessage[]): string[] =>
	messages.flatMap(message => {
		if (!("content" in message)) return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
	});

const COOLING: AgentRouteStop = {
	code: "model_cooldown",
	reason: "every model is cooling",
	retryable: true,
	route: "mock/other",
	retryAtMs: 1_000,
};

describe("the route hook", () => {
	it("is asked after the pause its run starts in", async () => {
		const { agent, mock, routes } = start([{ content: ["done"] }]);
		const parked = Promise.withResolvers<void>();
		const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
		using _spy = spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
			parked.resolve();
			return wait(signal);
		});
		const other: Model = { ...mock.model, id: "other" };
		let route: Model = mock.model;
		agent.setRouteHook({ choose: () => ({ model: route }) });

		agentPauseGate.pause();
		const run = agent.prompt("go");
		await parked.promise;
		route = other;
		agentPauseGate.resume();
		await run;

		expect(routes).toEqual(["other"]);
	});

	it("is asked once per run, and the route it installs serves every request of the run", async () => {
		const { agent, mock, routes } = start([echoCall("1", "a"), { content: ["done"] }, { content: ["again"] }]);
		const other: Model = { ...mock.model, id: "other" };
		const asked: string[] = [];
		agent.setRouteHook({
			choose: () => {
				asked.push(agent.state.model!.id);
				return { model: other };
			},
		});

		await agent.prompt("start");
		expect(asked).toEqual([mock.model.id]);
		expect(routes).toEqual(["other", "other"]);
		expect(agent.state.model?.id).toBe("other");

		await agent.prompt("next");
		expect(asked).toEqual([mock.model.id, "other"]);
	});

	it("keeps the run on its route when the agent's model is set during the run; the next run asks from the new model", async () => {
		const { agent, mock, executed, routes } = start([echoCall("1", "a"), { content: ["done"] }, { content: ["ok"] }]);
		const other: Model = { ...mock.model, id: "other" };
		agent.setRouteHook({ choose: () => ({ model: agent.state.model! }) });
		agent.addBeforeModelCallHook(() => {
			if (executed.length === 1) agent.setModel(other);
		});

		await agent.prompt("start");
		expect(routes).toEqual([mock.model.id, mock.model.id]);
		await agent.prompt("next");
		expect(routes.at(-1)).toBe("other");
	});

	it("without a hook, a model set during a run reaches its next request", async () => {
		const { agent, mock, executed, routes } = start([echoCall("1", "a"), { content: ["done"] }]);
		agent.addBeforeModelCallHook(() => {
			if (executed.length === 1) agent.setModel({ ...mock.model, id: "other" });
		});
		await agent.prompt("start");
		expect(routes).toEqual([mock.model.id, "other"]);
	});

	it("goes on from the history the host rebuilt for the route, with the run's own input after it", async () => {
		const { agent, mock } = start([{ content: ["done"] }], {
			messages: [createUserMessage("long history"), createAssistantMessage([{ type: "text", text: "old answer" }])],
		});
		agent.setRouteHook({
			choose: async () => {
				agent.replaceMessages([createUserMessage("summary")]);
				return { model: { ...mock.model, id: "other" } };
			},
		});

		await agent.prompt("new input");

		expect(texts(mock.calls[0]!.context.messages as AgentMessage[])).toEqual(["summary", "new input"]);
		expect(texts(agent.state.messages)).toEqual(["summary", "new input", "done"]);
	});

	it("sends the installed route's prompt cache key on every request of the run", async () => {
		const { agent, mock } = start([echoCall("1", "a"), { content: ["done"] }], {}, { promptCacheKey: "route-a" });
		agent.setRouteHook({
			choose: async () => {
				agent.promptCacheKey = "route-b";
				return { model: { ...mock.model, id: "other" } };
			},
		});
		await agent.prompt("start");
		expect(mock.calls.map(call => call.options?.promptCacheKey)).toEqual(["route-b", "route-b"]);
	});

	it("waits as long as the hook says and asks again", async () => {
		const { agent, routes, mock } = start([{ content: ["done"] }]);
		let asks = 0;
		agent.setRouteHook({ choose: () => (++asks < 3 ? { wait: 1 } : { model: agent.state.model! }) });
		await agent.prompt("start");
		expect(asks).toBe(3);
		expect(routes).toEqual([mock.model.id]);
	});

	it("an abort ends the wait and the run, with no request", async () => {
		const { agent, mock } = start([{ content: ["never"] }]);
		const waiting = Promise.withResolvers<void>();
		agent.setRouteHook({
			choose: () => {
				waiting.resolve();
				return { wait: 60 * 60 * 1000 };
			},
		});
		const run = agent.prompt("start");
		await waiting.promise;
		agent.abort();
		await run;
		expect(mock.calls).toHaveLength(0);
	});

	it("a blocked run records its input and what was queued for it, sends nothing, and ends on an error turn whose end carries the stop", async () => {
		const { agent, mock, events } = start([{ content: ["never"] }]);
		agent.setRouteHook({
			choose: () => {
				agent.steer(createUserMessage("queued steer"));
				agent.followUp(createUserMessage("queued follow-up"));
				return { blocked: COOLING };
			},
		});
		const committed: AgentMessage[] = [];
		agent.onInputMessagesEmitted = input => void committed.push(...input);

		await agent.prompt("start");

		expect(mock.calls).toHaveLength(0);
		expect(texts(agent.state.messages)).toEqual(["start", "queued steer", "queued follow-up", ""]);
		expect(texts(committed)).toEqual(["start", "queued steer", "queued follow-up"]);
		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: COOLING.reason,
			errorFromAgentLoop: true,
		});
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(events.flatMap(event => (event.type === "agent_end" ? [event.stop] : []))).toEqual([COOLING]);
	});

	it("a blocked run runs a resumed tail's tool calls first, so their results pair with them", async () => {
		const tail = createAssistantMessage(
			[{ type: "toolCall", id: "1", name: "echo", arguments: { value: "a" } }],
			"toolUse",
		);
		const { agent, executed, mock } = start([{ content: ["never"] }], {
			messages: [createUserMessage("start"), tail],
		});
		agent.setRouteHook({ choose: () => ({ blocked: COOLING }) });
		await agent.continue();
		expect(executed).toEqual(["a"]);
		expect(mock.calls).toHaveLength(0);
		expect(agent.state.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	it("a refit of the run's own route during the run reaches its next request", async () => {
		const { agent, mock, executed } = start([echoCall("1", "a"), { content: ["done"] }]);
		agent.setRouteHook({ choose: () => ({ model: agent.state.model! }) });
		const windows: Array<number | null> = [];
		agent.addBeforeModelCallHook(() => {
			if (executed.length === 1) agent.setModel({ ...mock.model, contextWindow: 1234 });
		});
		const streamFn = agent.streamFn;
		agent.streamFn = (model, context, options) => {
			windows.push(model.contextWindow);
			return streamFn(model, context, options);
		};
		await agent.prompt("start");
		expect(windows).toEqual([mock.model.contextWindow, 1234]);
	});
});

describe("leaving a route at a turn boundary", () => {
	async function run(
		config: Partial<AgentLoopConfig>,
		mock = createMockModel({ responses: [] }),
		tools: AgentTool[] = [],
	) {
		const events: AgentEvent[] = [];
		let asked = 0;
		const stream = agentLoop(
			[createUserMessage("start")],
			{ systemPrompt: [""], messages: [], tools },
			{
				model: mock.model,
				convertToLlm: messages => messages as Message[],
				leavesRoute: () => {
					asked++;
					return true;
				},
				...config,
			},
			undefined,
			mock.stream,
		);
		for await (const event of stream) events.push(event);
		return { events, asked, messages: await stream.result() };
	}

	it("the request after a completed tool turn opens a new turn; leaving there records its input and leaves no turn open", async () => {
		const executed: string[] = [];
		const mock = createMockModel({ responses: [echoCall("1", "a"), { content: ["never"] }] });
		const steer = createUserMessage("queued steer");
		const queue = [[], [steer]];
		const committed: AgentMessage[] = [];
		const { events, asked, messages } = await run(
			{
				getSteeringMessages: async () => queue.shift() ?? [],
				onInputMessagesEmitted: input => void committed.push(...input),
			},
			mock,
			[echoTool(executed)],
		);

		expect(asked).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(executed).toEqual(["a"]);
		expect(events.filter(event => event.type === "turn_end")).toHaveLength(
			events.filter(event => event.type === "turn_start").length,
		);
		expect(messages.at(-1)).toBe(steer);
		expect(texts(committed)).toEqual(["start", "queued steer"]);
	});

	it("a Harmony re-sample inside the open turn is no boundary", async () => {
		const mock = createMockModel({
			provider: "openai-codex",
			responses: [{ content: ["Some prose. analysis to=functions.edit code"] }, { content: ["recovered"] }],
		});
		expect((await run({ model: createHarmonyMitigationModel() }, mock)).asked).toBe(0);
		expect(mock.calls).toHaveLength(2);
	});

	it("a re-sample of a paused reply is no boundary, also once the tool calls it carried ran", async () => {
		const executed: string[] = [];
		const paused = { stopReason: "stop", stopDetails: { type: "pause_turn" } } as const;
		const mock = createMockModel({
			responses: [{ content: ["progress"], ...paused }, { ...echoCall("1", "a"), ...paused }, { content: ["done"] }],
		});
		const { asked, messages } = await run({}, mock, [echoTool(executed)]);
		expect(asked).toBe(0);
		expect(executed).toEqual(["a"]);
		expect(messages.at(-1)?.role).toBe("assistant");
	});

	it("nothing is prepared for the request the run does not send", async () => {
		const mock = createMockModel({ responses: [echoCall("1", "a"), { content: ["never"] }] });
		const prepared: string[] = [];
		const { asked } = await run(
			{
				syncContextBeforeModelCall: () => void prepared.push("context"),
				beforeModelCall: () => void prepared.push("gate"),
			},
			mock,
			[echoTool([])],
		);
		expect(asked).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(prepared).toEqual(["context", "gate"]);
	});
});
