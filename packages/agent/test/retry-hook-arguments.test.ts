/**
 * A `beforeToolCall` revision is written into the tool call's `arguments`, so history, persistence and provider replay
 * see the call that ran. A retry runs the call again from the same reply (`AgentSession.retry` strips the failed result
 * and continues; after a restart the reply is read back from storage). These rows check that the retry gives the hook
 * the arguments the model sent, so a hook whose change is not idempotent applies it once.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop, agentLoopContinue } from "@oh-my-pi/pi-agent-core/agent-loop";
import { streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	BeforeToolCallResult,
} from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Context, Message, TSchema, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

const schema = type({ value: "string" });
/**
 * A plain JSON Schema, as an extension's tool declares: its validation hands back the arguments object it got, so the
 * hook gets the call's own `arguments`.
 */
const plainSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };

/** How the conversation reaches the retry. */
type Restart = "none" | "structured-clone" | "json";

interface Attempts {
	/** The value the hook saw, per call of the hook. */
	hookCalls: string[];
	/** The value the tool ran with, per run. */
	executed: string[];
	agent: Agent;
}

function echoTool(
	executed: string[],
	failFirstRun: boolean,
	parameters: TSchema,
): AgentTool<TSchema, { value: string }> {
	let runs = 0;
	return {
		name: "echo",
		label: "Echo",
		description: "Echo tool",
		parameters,
		async execute(_id, params) {
			const value = params && typeof params === "object" && "value" in params ? String(params.value) : "";
			executed.push(value);
			runs++;
			if (failFirstRun && runs === 1) throw new Error("transient failure");
			return { content: [{ type: "text", text: `echoed: ${value}` }], details: { value } };
		},
	};
}

/**
 * One reply calls `echo` with "v". Then the retry `AgentSession.retry` makes: strip the result and what followed, and
 * continue from the reply, in this process (the same objects) or after a restart (the conversation read back).
 * `emitted` receives the assistant messages of the first attempt's `message_end` and `turn_end` events.
 */
async function attemptAndRetry(
	hook: (args: Record<string, unknown>, call: number) => BeforeToolCallResult | undefined | "throw",
	restart: Restart,
	failFirstRun = true,
	parameters: TSchema = schema,
	emitted?: AgentMessage[],
): Promise<Attempts> {
	const hookCalls: string[] = [];
	const executed: string[] = [];
	const tool = echoTool(executed, failFirstRun, parameters);
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { value: "v" } }] },
			{ content: ["first attempt over"] },
			{ content: ["retry over"] },
		],
	});
	const install = (target: Agent) => {
		target.beforeToolCall = async ({ args }) => {
			hookCalls.push(String(args.value));
			const decision = hook(args, hookCalls.length);
			if (decision === "throw") throw new Error("hook failed once");
			return decision;
		};
	};
	let agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: [] },
		streamFn: mock.stream,
	});
	install(agent);
	const unsubscribe = agent.subscribe(event => {
		if ((event.type === "message_end" || event.type === "turn_end") && event.message.role === "assistant") {
			emitted?.push(event.message);
		}
	});
	await agent.prompt("run echo");
	unsubscribe();
	const messages = agent.state.messages;
	const anchor = messages.findIndex(m => m.role === "assistant");
	if (anchor < 0) throw new Error("no assistant reply");
	const kept = messages.slice(0, anchor + 1);
	if (restart === "none") {
		agent.replaceMessages(kept);
	} else {
		const readBack: AgentMessage[] = restart === "json" ? JSON.parse(JSON.stringify(kept)) : structuredClone(kept);
		agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: readBack },
			streamFn: mock.stream,
		});
		install(agent);
	}
	await agent.continue();
	return { hookCalls, executed, agent };
}

function lastResult(agent: Agent): ToolResultMessage | undefined {
	return agent.state.messages.filter(m => m.role === "toolResult").at(-1) as ToolResultMessage | undefined;
}

function retriedCall(agent: Agent): ToolCall | undefined {
	const reply = agent.state.messages.find((m): m is AssistantMessage => m.role === "assistant");
	return reply?.content.find((block): block is ToolCall => block.type === "toolCall");
}

function toolCallsOf(message: AgentMessage): ToolCall[] {
	const isAssistant = (m: AgentMessage): m is AssistantMessage => m.role === "assistant";
	if (!isAssistant(message)) return [];
	return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

const revise = (args: Record<string, unknown>) => ({ args: { value: `${String(args.value)}+` } });

describe("a retried tool call gives beforeToolCall the arguments the model sent", () => {
	it("B1 in-process retry with a revising hook: the hook sees the model's arguments, the call runs revised once", async () => {
		const probe = await attemptAndRetry(revise, "none");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
		expect(lastResult(probe.agent)?.isError).not.toBe(true);
		// History shows the call that ran; the model's arguments stay beside it.
		expect(retriedCall(probe.agent)).toMatchObject({ arguments: { value: "v+" }, originalArguments: { value: "v" } });
	});

	it("B1r retry after a restart (structuredClone of the conversation) with the same hook", async () => {
		const probe = await attemptAndRetry(revise, "structured-clone");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
	});

	it("B1j retry after a restart (JSON round trip, as a session file stores it) with the same hook", async () => {
		const probe = await attemptAndRetry(revise, "json");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
	});

	it("B1n retry where the hook revises only the first time: the call runs with the model's arguments", async () => {
		const probe = await attemptAndRetry((args, call) => (call === 1 ? revise(args) : undefined), "none");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v"]);
		expect(retriedCall(probe.agent)?.arguments).toEqual({ value: "v" });
	});

	it("B1m in-process retry with a hook that revises its arguments in place: the hook sees the model's arguments", async () => {
		const probe = await attemptAndRetry(args => {
			args.value = `${String(args.value)}+`;
			return undefined;
		}, "none");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
	});

	it("B1p plain JSON Schema tool, a hook that changes its arguments and returns them: revised once", async () => {
		const probe = await attemptAndRetry(
			args => {
				args.value = `${String(args.value)}+`;
				return { args };
			},
			"none",
			true,
			plainSchema,
		);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
		expect(retriedCall(probe.agent)).toMatchObject({ arguments: { value: "v+" }, originalArguments: { value: "v" } });
	});

	it("B1q plain JSON Schema tool, after a restart, a hook that changes its arguments in place: revised once", async () => {
		const probe = await attemptAndRetry(
			args => {
				args.value = `${String(args.value)}+`;
				return undefined;
			},
			"json",
			true,
			plainSchema,
		);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
	});

	it("B1s in-process retry, plain JSON Schema tool, a hook that changes its arguments in place: earlier replies keep the model's arguments", async () => {
		const emitted: AgentMessage[] = [];
		const probe = await attemptAndRetry(
			args => {
				args.value = `${String(args.value)}+`;
				return undefined;
			},
			"none",
			true,
			plainSchema,
			emitted,
		);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v+", "v+"]);
		const saved = emitted.flatMap(toolCallsOf).map(call => call.originalArguments);
		expect(saved.length).toBeGreaterThan(1);
		for (const original of saved) expect(original).toEqual({ value: "v" });
	});

	it("B2 in-process retry after the hook threw once: the retry asks the hook again and runs the call", async () => {
		const probe = await attemptAndRetry((_args, call) => (call === 1 ? "throw" : undefined), "none", false);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v"]);
		expect(lastResult(probe.agent)?.isError).not.toBe(true);
	});

	it("B3 in-process retry after the hook blocked once: the retry asks the hook again and runs the call", async () => {
		const probe = await attemptAndRetry(
			(_args, call) => (call === 1 ? { block: true, reason: "blocked once" } : undefined),
			"none",
			false,
		);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v"]);
		expect(lastResult(probe.agent)?.isError).not.toBe(true);
	});

	it("B4 in-process retry with a pass-through hook: the hook runs on each attempt", async () => {
		const probe = await attemptAndRetry(() => undefined, "none");
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v", "v"]);
		expect(retriedCall(probe.agent)).not.toHaveProperty("originalArguments");
	});

	it("B4p plain JSON Schema tool with a pass-through hook: the call keeps no copy of its arguments", async () => {
		const probe = await attemptAndRetry(() => undefined, "none", true, plainSchema);
		expect(probe.hookCalls).toEqual(["v", "v"]);
		expect(probe.executed).toEqual(["v", "v"]);
		expect(retriedCall(probe.agent)).not.toHaveProperty("originalArguments");
	});

	it("B5 at the loop API: continuing from the very reply object the loop streamed prepares its calls again", async () => {
		const hookCalls: string[] = [];
		const executed: string[] = [];
		const tool = echoTool(executed, true, schema);
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { value: "v" } }] },
				{ content: ["first attempt over"] },
				{ content: ["retry over"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
			beforeToolCall: async ({ args }) => {
				const value = String(args.value);
				hookCalls.push(value);
				return { args: { value: `${value}+` } };
			},
		};
		const user = { role: "user" as const, content: "run echo", timestamp: Date.now() };
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const first = agentLoop([user], context, config, undefined, mock.stream);
		for await (const _ of first) {
			// drain
		}
		const produced = await first.result();
		const reply = produced.find(m => m.role === "assistant");
		if (!reply) throw new Error("no reply");
		const again = agentLoopContinue(
			{ systemPrompt: [""], messages: [user, reply], tools: [tool] },
			config,
			undefined,
			mock.stream,
		);
		for await (const _ of again) {
			// drain
		}
		expect(hookCalls).toEqual(["v", "v"]);
		expect(executed).toEqual(["v+", "v+"]);
	});
});

describe("a revised call's original arguments stay off the wire", () => {
	it("streamProxy sends the revised call without the model's arguments, and the caller's context keeps them", async () => {
		const { model } = createMockModel({ responses: [] });
		const call: ToolCall = { type: "toolCall", id: "call-1", name: "echo", arguments: { value: "v+" } };
		const reply: AssistantMessage = {
			role: "assistant",
			content: [{ ...call, originalArguments: { value: "v" } }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		};
		const context: Context = { messages: [{ role: "user", content: "run echo", timestamp: 0 }, reply] };
		const bodies: string[] = [];
		const stream = streamProxy(model, context, {
			proxyUrl: "http://localhost:0",
			authToken: "test",
			fetch: async (_url, init) => {
				bodies.push(String(init?.body));
				return new Response("", { status: 500 });
			},
		});
		for await (const _ of stream) {
			// drain
		}
		const sent: { context: Context } = JSON.parse(bodies[0] ?? "{}");
		const sentReply = sent.context.messages[1];
		const sentCall = sentReply?.role === "assistant" ? sentReply.content[0] : undefined;
		expect(sentCall).toEqual(call);
		expect(sentCall).not.toHaveProperty("originalArguments");
		expect(reply.content[0]).toMatchObject({ originalArguments: { value: "v" } });
	});
});
