/**
 * `refuseToolCall`: the host's answer for a tool it switched off while the request that emitted the call still
 * declares it. The refusal is asked when the call is prepared and again right before it runs, so it comes before
 * argument validation and `beforeToolCall`, reaches a tool the request's snapshot still holds, and is never stale.
 * A call refused at preparation never runs; only the host's answer says its tool is back. The host learns what a
 * request declares as it goes out: the agent reports the tool names it sent, those it merges in for Cursor included.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core/agent";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentTurnEndContext,
} from "@oh-my-pi/pi-agent-core/types";
import type { Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createUserMessage } from "./helpers";

const REFUSAL = "`echo` is disabled; do not call it.";

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

/** A tool over `{ value: string }` that records each value it runs with. */
function recordingTool(name: string, executed: string[]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({ value: "string" }),
		async execute(_id, params) {
			const { value } = params as { value: string };
			executed.push(`${name}:${value}`);
			return { content: [{ type: "text", text: `ran ${name}` }] };
		},
	};
}

function call(name: string, args: Record<string, unknown>, id: string) {
	return { type: "toolCall" as const, name, arguments: args, id };
}

/** Runs one prompt over `tools`; gives each tool result by call id and the first turn's end context. */
async function run(
	tools: AgentTool[],
	responses: MockResponseSource,
	config: Partial<AgentLoopConfig>,
): Promise<{ results: Map<string, ToolResultMessage>; turnEnd: AgentTurnEndContext | undefined }> {
	const mock = createMockModel({ responses });
	const context: AgentContext = { systemPrompt: [""], messages: [], tools };
	let turnEnd: AgentTurnEndContext | undefined;
	const stream = agentLoop(
		[createUserMessage("go")],
		context,
		{
			model: mock.model,
			convertToLlm: identityConverter,
			onTurnEnd: async (_messages, _signal, end) => {
				turnEnd ??= end;
			},
			...config,
		},
		undefined,
		mock.stream,
	);
	for await (const _event of stream) {
		// drain
	}
	const results = new Map<string, ToolResultMessage>();
	for (const message of await stream.result()) {
		if (message.role === "toolResult") results.set(message.toolCallId, message);
	}
	return { results, turnEnd };
}

function textOf(result: ToolResultMessage | undefined): string {
	return (result?.content ?? []).map(block => (block.type === "text" ? block.text : "")).join("");
}

const DONE = { content: ["done"] };

describe("refuseToolCall", () => {
	it("refuses a tool switched off while its reply streams, though the request's tool snapshot holds it", async () => {
		const executed: string[] = [];
		const hooked: string[] = [];
		let off = false;
		const { results } = await run(
			[recordingTool("echo", executed), recordingTool("other", executed)],
			[
				// The request went out with `echo` enabled; the host switches it off before the reply's calls run.
				() => {
					off = true;
					return { content: [call("echo", { value: "a" }, "c-echo"), call("other", { value: "b" }, "c-other")] };
				},
				DONE,
			],
			{
				refuseToolCall: name => (off && name === "echo" ? REFUSAL : undefined),
				beforeToolCall: async ({ toolCall }) => {
					hooked.push(toolCall.name);
					return undefined;
				},
			},
		);
		expect(executed).toEqual(["other:b"]);
		expect(hooked).toEqual(["other"]);
		expect(results.get("c-echo")?.isError).toBe(true);
		expect(textOf(results.get("c-echo"))).toBe(REFUSAL);
		expect(results.get("c-other")?.isError).toBe(false);
	});

	it("refuses at dispatch a tool switched off after its call was prepared", async () => {
		const executed: string[] = [];
		let off = false;
		const { results } = await run(
			[recordingTool("echo", executed), recordingTool("other", executed)],
			[{ content: [call("echo", { value: "a" }, "c-echo"), call("other", { value: "b" }, "c-other")] }, DONE],
			{
				refuseToolCall: name => (off && name === "echo" ? REFUSAL : undefined),
				// Preparation has passed `echo` and is on the last call: the switch lands before either runs.
				beforeToolCall: async ({ toolCall }) => {
					if (toolCall.name === "other") off = true;
					return undefined;
				},
			},
		);
		expect(executed).toEqual(["other:b"]);
		expect(textOf(results.get("c-echo"))).toBe(REFUSAL);
		expect(results.get("c-other")?.isError).toBe(false);
	});

	it("gives the refusal, not a blocking hook's reason or a validation error", async () => {
		const executed: string[] = [];
		const hooked: string[] = [];
		const { results } = await run(
			[recordingTool("echo", executed)],
			[{ content: [call("echo", { value: "a" }, "c-valid"), call("echo", { value: 42 }, "c-invalid")] }, DONE],
			{
				refuseToolCall: name => (name === "echo" ? REFUSAL : undefined),
				beforeToolCall: async ({ toolCall }) => {
					hooked.push(toolCall.id);
					return { block: true, reason: "blocked by policy" };
				},
			},
		);
		expect(executed).toEqual([]);
		expect(hooked).toEqual([]);
		expect(textOf(results.get("c-valid"))).toBe(REFUSAL);
		expect(textOf(results.get("c-invalid"))).toBe(REFUSAL);
	});

	it("does not run a call refused at preparation when its tool is back, and gives the host's answer", async () => {
		const executed: string[] = [];
		const asked: string[] = [];
		let off = true;
		const BACK = "`echo` is back; call it again.";
		const { results } = await run(
			[recordingTool("echo", executed), recordingTool("other", executed)],
			[{ content: [call("echo", { value: "a" }, "c-echo"), call("other", { value: "b" }, "c-other")] }, DONE],
			{
				refuseToolCall: (name, refusedAtPreparation) => {
					if (name !== "echo") return undefined;
					asked.push(refusedAtPreparation ? "again" : "fresh");
					if (off) return REFUSAL;
					return refusedAtPreparation ? BACK : undefined;
				},
				// `echo` was refused at preparation; it is switched on again before it would run.
				beforeToolCall: async ({ toolCall }) => {
					if (toolCall.name === "other") off = false;
					return undefined;
				},
			},
		);
		expect(executed).toEqual(["other:b"]);
		// Asked fresh at preparation, then again at dispatch as a call refused at preparation.
		expect(asked.at(-1)).toBe("again");
		expect(asked.filter(answer => answer === "again")).toHaveLength(1);
		expect(results.get("c-echo")?.isError).toBe(true);
		expect(textOf(results.get("c-echo"))).toBe(BACK);
	});

	it("says a tool is back only on the host's word; without an answer the refused call only did not run", async () => {
		const executed: string[] = [];
		const { results } = await run(
			[recordingTool("echo", executed)],
			[{ content: [call("echo", { value: "a" }, "c-echo")] }, DONE],
			// Refused at preparation; at dispatch the host no longer answers for it (its declaration folded away).
			{
				refuseToolCall: (name, refusedAtPreparation) =>
					name === "echo" && !refusedAtPreparation ? REFUSAL : undefined,
			},
		);
		expect(executed).toEqual([]);
		expect(results.get("c-echo")?.isError).toBe(true);
		expect(textOf(results.get("c-echo"))).toBe(
			"Tool echo was switched off when this call arrived; the call did not run.",
		);
	});

	it("counts a refused call outside the request's snapshot as refused, not as an unknown tool", async () => {
		const executed: string[] = [];
		const { results, turnEnd } = await run(
			[recordingTool("other", executed)],
			[{ content: [call("gone", { value: "a" }, "c-gone"), call("nope", { value: "b" }, "c-nope")] }, DONE],
			{ refuseToolCall: name => (name === "gone" ? "`gone` is disabled." : undefined) },
		);
		expect(textOf(results.get("c-gone"))).toBe("`gone` is disabled.");
		expect(textOf(results.get("c-nope"))).toContain("Tool nope not found");
		expect(turnEnd?.unresolvedToolCallIds).toEqual(["c-nope"]);
	});
});

describe("the tools a request declares", () => {
	it("reaches the dispatch hook as the names the request sent, the tools merged in for Cursor included", async () => {
		const executed: string[] = [];
		const cursorModel = buildModel({
			id: "cursor-test",
			name: "Cursor Test",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8_192,
			maxTokens: 2_048,
		});
		const reported: Array<readonly string[] | undefined> = [];
		let sent: string[] | undefined;
		const mock = createMockModel({
			handler: context => {
				sent = context.tools?.map(tool => tool.name);
				return DONE;
			},
		});
		const agent = new Agent({
			initialState: { model: cursorModel, systemPrompt: ["system"], tools: [recordingTool("echo", executed)] },
			streamFn: mock.stream,
			// A tool command Cursor's request declares beside the top-level tools.
			getCursorTools: () => [recordingTool("command", executed)],
		});
		agent.setOnModelCallDispatch(names => void reported.push(names));
		await agent.prompt("go");
		// Precondition: the request sent both.
		expect(sent).toEqual(["echo", "command"]);
		expect(reported).toEqual([["echo", "command"]]);
	});
});
