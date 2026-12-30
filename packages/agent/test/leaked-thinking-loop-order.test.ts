/**
 * What the agent loop runs for a reply whose terminal message names a call no event carried before a call that
 * streamed, relayed by a pi-native gateway with and without the gateway's own healer. The gateway's healer emits
 * the terminal-only call after the streamed one, so the client's healer sees them out of order; the loop must still
 * run each call once, in the order the model asked for. When the terminal message also changed the streamed call's
 * arguments and no id tells its entry, the healer places it by its event index, and logs the placement at warn.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type FetchImpl,
	type Message,
	type Model,
	streamSimple,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { withNativeDialectEnv } from "./helpers";

const bundled = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("Missing bundled model");
const model: Model<"anthropic-messages"> = {
	...bundled,
	baseUrl: "http://leaked-thinking-loop-order.test",
	transport: "pi-native",
};

function reply(content: AssistantMessage["content"], stopReason: "toolUse" | "stop"): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason,
		timestamp: 1,
	};
}

/**
 * The endpoint's reply: `alpha` only in the terminal message, `beta` streamed at event index `streamedIndex` with the
 * arguments `{ key: streamedKey }`, which the terminal message gives as `{ key: "beta" }`.
 */
function upstream(ids: [string, string], streamedIndex: 0 | 1, streamedKey = "beta"): AssistantMessageEvent[] {
	const alpha: ToolCall = { type: "toolCall", id: ids[0], name: "lookup_note", arguments: { key: "alpha" } };
	const beta: ToolCall = { type: "toolCall", id: ids[1], name: "lookup_note", arguments: { key: "beta" } };
	const streamed: ToolCall = { ...beta, arguments: { key: streamedKey } };
	const final = reply([alpha, beta], "toolUse");
	const partial = reply(streamedIndex === 0 ? [streamed] : [alpha, streamed], "toolUse");
	return [
		{ type: "start", partial: reply([], "toolUse") },
		{ type: "toolcall_start", contentIndex: streamedIndex, partial },
		{ type: "toolcall_end", contentIndex: streamedIndex, toolCall: streamed, partial },
		{ type: "done", reason: "toolUse", message: final },
	];
}

/** The SSE body the gateway writes for `events`, healed by the gateway's own healer when `gatewayHeals`. */
async function frames(events: AssistantMessageEvent[], gatewayHeals: boolean): Promise<string> {
	let sent: AssistantMessageEvent[] = events;
	if (gatewayHeals) {
		const inner = new AssistantMessageEventStream();
		const healed = wrapLeakedThinkingStream(inner);
		for (const event of events) inner.push(event);
		sent = [];
		for await (const event of healed) sent.push(event);
	}
	return `${sent.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

/** The keys the agent loop's `lookup_note` tool ran with, in order, for a first turn that streams `first`. */
async function runLoop(first: AssistantMessageEvent[], gatewayHeals: boolean): Promise<string[]> {
	const posted: string[] = [];
	const fetch: FetchImpl = async (_target, init) => {
		if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
		posted.push(init.body);
		const events: AssistantMessageEvent[] =
			posted.length === 1
				? first
				: [
						{ type: "start", partial: reply([], "stop") },
						{
							type: "done",
							reason: "stop",
							message: reply([{ type: "text", text: "done after tools" }], "stop"),
						},
					];
		return new Response(await frames(events, gatewayHeals), { headers: { "content-type": "text/event-stream" } });
	};
	const schema = type({ key: "string" });
	const executed: string[] = [];
	const tool: AgentTool<typeof schema, undefined> = {
		name: "lookup_note",
		label: "Lookup",
		description: "Look up a note by key",
		parameters: schema,
		async execute(_id, params) {
			executed.push(params.key);
			return { content: [{ type: "text", text: `note ${params.key}` }] };
		},
	};
	const context: AgentContext = { systemPrompt: ["Test"], messages: [], tools: [tool] };
	const config: AgentLoopConfig = { model, convertToLlm: (messages: AgentMessage[]) => messages as Message[] };
	const user: AgentMessage = { role: "user", content: "Look up alpha, then beta.", timestamp: 0 };
	await withNativeDialectEnv(async () => {
		const stream = agentLoop([user], context, config, undefined, (requested, sent, options) =>
			streamSimple(requested, sent, { ...options, apiKey: "test-key", fetch }),
		);
		for await (const _event of stream) {
			// Drain the loop; the tool records what it ran.
		}
		return stream.result();
	});
	return executed;
}

const idCases: Array<[label: string, ids: [string, string]]> = [
	["distinct ids", ["toolu_alpha", "toolu_beta"]],
	["one shared id", ["toolu_beta", "toolu_beta"]],
	["empty ids", ["", ""]],
];

describe("the agent loop runs a healed reply's calls once, in the terminal message's order", () => {
	for (const [label, ids] of idCases) {
		it(`control: the client heals the reply once, ${label}`, async () => {
			expect(await runLoop(upstream(ids, 1), false)).toEqual(["alpha", "beta"]);
		});

		it(`the gateway heals the reply and the client heals it again, ${label}`, async () => {
			expect(await runLoop(upstream(ids, 1), true)).toEqual(["alpha", "beta"]);
		});

		it(`the streamed call's event index counts only streamed blocks, ${label}`, async () => {
			expect(await runLoop(upstream(ids, 0), false)).toEqual(["alpha", "beta"]);
		});
	}
});

const PLACED = "leaked thinking healer: a streamed tool call settles by order against an entry with other arguments";

/** The context of each placement the healer logs from here to the end of the row. */
function capturePlacements(): unknown[] {
	const placed: unknown[] = [];
	vi.spyOn(logger, "warn").mockImplementation(((message: string, context?: unknown) => {
		if (message === PLACED) placed.push(context);
	}) as never);
	return placed;
}
afterEach(() => {
	vi.restoreAllMocks();
});

/** The placement record of the streamed `beta-draft` call settling the entry with `{ key: terminalKey }`. */
function placement(id: string, terminalKey: string) {
	return {
		name: "lookup_note",
		streamedId: id,
		terminalId: id,
		streamedArguments: { key: "beta-draft" },
		terminalArguments: { key: terminalKey },
	};
}

/**
 * The terminal message changed the streamed call's arguments (`beta-draft` to `beta`), and the call keeps its
 * streamed ones, since its tool may already have run. With no id to tell its entry, the healer places it by its event
 * index: an index that counts every block is its own entry's, and the loop runs alpha; an index that counts only the
 * streamed blocks is alpha's, which the healer cannot tell from a reply whose call no event carried comes second, so
 * the loop runs the streamed call for alpha's entry, and the healer logs that placement with alpha's arguments.
 */
describe("an ended call whose arguments the terminal message changed, after a call no event carried", () => {
	it("empty ids, the streamed call at its entry's event index: the loop runs alpha, then the streamed call", async () => {
		const placed = capturePlacements();
		const executed = await runLoop(upstream(["", ""], 1, "beta-draft"), false);
		expect({ executed, placed }).toEqual({ executed: ["alpha", "beta-draft"], placed: [placement("", "beta")] });
	});

	it("empty ids, the event index counting only streamed blocks: the healer logs alpha's arguments", async () => {
		const placed = capturePlacements();
		const executed = await runLoop(upstream(["", ""], 0, "beta-draft"), false);
		expect({ executed, placed }).toEqual({ executed: ["beta-draft", "beta"], placed: [placement("", "alpha")] });
	});

	it("control: distinct ids, the event index counting only streamed blocks: alpha runs, nothing logged", async () => {
		const placed = capturePlacements();
		const executed = await runLoop(upstream(["toolu_alpha", "toolu_beta"], 0, "beta-draft"), false);
		expect({ executed, placed }).toEqual({ executed: ["alpha", "beta-draft"], placed: [] });
	});
});
