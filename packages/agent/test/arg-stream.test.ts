import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";
import { toLlm } from "./helpers/uagent2";

/** Streams one tool call's argument `deltas`, then completes it (or fails the stream); records the receiver's calls. */
async function streamToolArgs(deltas: string[], fail: boolean, toolChoice?: ToolChoice) {
	const seen = { opens: 0, pushes: [] as string[], ends: [] as unknown[], cancels: 0 };
	const tool: AgentTool = {
		name: "streaming-tool",
		label: "Streaming tool",
		description: "Streams its arguments",
		parameters: type({ value: "string" }),
		openArgStream: init => {
			seen.opens++;
			return {
				push(delta) {
					seen.pushes.push(delta);
					init.emit({ delta });
				},
				end(args) {
					seen.ends.push(args);
				},
				cancel() {
					seen.cancels++;
				},
			};
		},
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const mock = createMockModel({ responses: [{ content: ["finished"] }] });
	let calls = 0;
	const streamFn: typeof mock.stream = (...args) => {
		if (calls++ > 0) return mock.stream(...args);
		const toolCall = { type: "toolCall" as const, id: "call-1", name: tool.name, arguments: { value: "hello" } };
		const partial: AssistantMessage = fail
			? { ...createAssistantMessage([toolCall], "error"), errorMessage: "provider failed" }
			: createAssistantMessage([toolCall], "toolUse");
		const response = new AssistantMessageEventStream();
		response.push({ type: "start", partial });
		response.push({ type: "toolcall_start", contentIndex: 0, partial });
		for (const delta of deltas) response.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
		if (fail) {
			response.push({ type: "error", reason: "error", error: partial });
		} else {
			response.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
			response.push({ type: "done", reason: "toolUse", message: partial });
		}
		return response;
	};
	const events: AgentEvent[] = [];
	const context = { systemPrompt: [""], messages: [], tools: [tool] };
	const run = agentLoop(
		[createUserMessage("run")],
		context,
		{ model: mock.model, convertToLlm: toLlm, toolChoice },
		undefined,
		streamFn,
	);
	for await (const event of run) events.push(event);
	await run.result();
	return { ...seen, updates: events.filter(event => event.type === "tool_stream_update") };
}

describe("streamed tool arguments", () => {
	it("forwards deltas, final arguments, and projected updates", async () => {
		const deltas = ['{"value":', '"hello"', "}"];
		const seen = await streamToolArgs(deltas, false);
		expect(seen.pushes).toEqual(deltas);
		expect(seen.ends).toEqual([{ value: "hello" }]);
		expect(seen.cancels).toBe(0);
		expect(seen.updates).toEqual(
			deltas.map(delta => ({
				type: "tool_stream_update",
				toolCallId: "call-1",
				toolName: "streaming-tool",
				update: { delta },
			})),
		);
	});

	it("cancels an unfinished receiver exactly once on a stream error", async () => {
		const seen = await streamToolArgs(['{"value":"half'], true);
		expect(seen.pushes).toEqual(['{"value":"half']);
		expect(seen.ends).toEqual([]);
		expect(seen.cancels).toBe(1);
	});

	it("opens no argument stream or preview when the turn chooses no tools", async () => {
		const seen = await streamToolArgs(['{"value":"should-not-stream"}'], false, "none");
		expect(seen).toEqual({ opens: 0, pushes: [], ends: [], cancels: 0, updates: [] });
	});
});

/** A streaming tool that records, in order, each `execute` and `settle` of its calls. */
function createSettlingTool(order: string[]): AgentTool {
	return {
		name: "settling-tool",
		label: "Settling tool",
		description: "Streams its arguments and records when its calls settle",
		parameters: type({ value: "string" }),
		openArgStream(init) {
			return {
				push() {},
				end() {},
				cancel() {
					order.push(`cancel ${init.toolCallId}`);
				},
				settle() {
					order.push(`settle ${init.toolCallId}`);
				},
			};
		},
		async execute(toolCallId) {
			order.push(`execute ${toolCallId}`);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
}

/** A model whose first reply streams one whole call of `tool` with `args` and ends as `end`; later replies finish. */
function streamOneCall(
	tool: AgentTool,
	id: string,
	args: Record<string, unknown>,
	end: "toolUse" | "error" = "toolUse",
): { model: AgentLoopConfig["model"]; streamFn: StreamFn } {
	const mock = createMockModel({ responses: [{ content: ["finished"] }] });
	let calls = 0;
	const streamFn: typeof mock.stream = (model, callContext, options) => {
		if (calls++ > 0) return mock.stream(model, callContext, options);
		const response = new AssistantMessageEventStream();
		const toolCall = { type: "toolCall" as const, id, name: tool.name, arguments: args };
		const partial: AssistantMessage =
			end === "error"
				? { ...createAssistantMessage([toolCall], "error"), errorMessage: "provider failed" }
				: createAssistantMessage([toolCall], "toolUse");
		response.push({ type: "start", partial });
		response.push({ type: "toolcall_start", contentIndex: 0, partial });
		response.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial });
		response.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
		if (end === "error") response.push({ type: "error", reason: "error", error: partial });
		else response.push({ type: "done", reason: "toolUse", message: partial });
		return response;
	};
	return { model: mock.model, streamFn };
}

async function runOneCall(tool: AgentTool, streamFn: StreamFn, config: AgentLoopConfig): Promise<void> {
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
	const run = agentLoop([createUserMessage("run")], context, config, undefined, streamFn);
	for await (const _event of run) {
		// Drain the event stream.
	}
	await run.result();
}

describe("a streamed call settles at its terminal exit", () => {
	it("after its execute returns", async () => {
		const order: string[] = [];
		const tool = createSettlingTool(order);
		const { model, streamFn } = streamOneCall(tool, "call-run", { value: "ok" });
		await runOneCall(tool, streamFn, { model, convertToLlm: toLlm });

		expect(order).toEqual(["execute call-run", "settle call-run"]);
	});

	it("when a beforeToolCall hook blocks it", async () => {
		const order: string[] = [];
		const tool = createSettlingTool(order);
		const { model, streamFn } = streamOneCall(tool, "call-blocked", { value: "ok" });
		await runOneCall(tool, streamFn, {
			model,
			convertToLlm: toLlm,
			beforeToolCall: () => ({ block: true, reason: "refused" }),
		});

		expect(order).toEqual(["settle call-blocked"]);
	});

	it("when its arguments fail to parse", async () => {
		const order: string[] = [];
		const tool = createSettlingTool(order);
		const { model, streamFn } = streamOneCall(tool, "call-invalid", { __parseError: "Unexpected end of JSON input" });
		await runOneCall(tool, streamFn, { model, convertToLlm: toLlm });

		expect(order).toEqual(["settle call-invalid"]);
	});

	it("when its reply ends in an error after the call's arguments completed", async () => {
		const order: string[] = [];
		const tool = createSettlingTool(order);
		const { model, streamFn } = streamOneCall(tool, "call-errored", { value: "ok" }, "error");
		await runOneCall(tool, streamFn, { model, convertToLlm: toLlm });

		expect(order).toEqual(["settle call-errored"]);
	});
});
