/**
 * The provider boundary end to end: a real agent loop with intent tracing on runs a tool the model called through the
 * pi-native client, against a fake auth gateway. The loop records the call's derived `intent` on the turn and gives the
 * turn its `turnId`; the next POST replays the turn, and neither field reaches it. The gateway streams each tool call
 * before `done`, puts the whole reply in its `done` frame, or starts the call and completes its arguments only in
 * `done`; the tool runs with the completed arguments each way.
 */
import { expect, it } from "bun:test";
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
import { withNativeDialectEnv } from "./helpers";

const DERIVED = "LOCAL_LOOP_DERIVED_INTENT";
const bundled = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("Missing bundled model");
const model: Model<"anthropic-messages"> = { ...bundled, baseUrl: "http://boundary-loop.test", transport: "pi-native" };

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
 * The frames a gateway relays for one reply: when `streamed`, a start and each tool call streamed to its end before
 * done; otherwise the done frame alone, which carries the whole reply.
 */
function events(message: AssistantMessage, streamed: boolean): AssistantMessageEvent[] {
	const done: AssistantMessageEvent = {
		type: "done",
		reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
		message,
	};
	if (!streamed) return [done];
	const sent: AssistantMessageEvent[] = [{ type: "start", partial: { ...message, content: [] } }];
	for (const [contentIndex, block] of message.content.entries()) {
		if (block.type !== "toolCall") continue;
		const partial = { ...message, content: message.content.slice(0, contentIndex + 1) };
		sent.push({ type: "toolcall_start", contentIndex, partial });
		sent.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
	}
	sent.push(done);
	return sent;
}

const gatewayShapes: [label: string, shape: "streamed" | "done-only" | "start-then-done"][] = [
	["streams each tool call before done (control)", "streamed"],
	["sends the reply in its done frame only (control)", "done-only"],
	["starts a call and supplies its completed arguments only in done", "start-then-done"],
];

it.each(gatewayShapes)(
	"a real agent loop's traced intent and turn id reach no pi-native POST when the gateway %s",
	async (_label, shape) => {
		const call: ToolCall = {
			type: "toolCall",
			id: "call_boundary_loop",
			name: "lookup_note",
			arguments: { key: "alpha" },
		};
		const posted: string[] = [];
		const fetch: FetchImpl = async (_target, init) => {
			if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
			posted.push(init.body);
			const message =
				posted.length === 1 ? reply([call], "toolUse") : reply([{ type: "text", text: "done after tool" }], "stop");
			const frames = events(message, shape !== "done-only");
			if (shape === "start-then-done" && posted.length === 1) {
				const pending: ToolCall = { ...call, arguments: {} };
				const partial = reply([pending], "toolUse");
				frames.splice(1, frames.length - 2, { type: "toolcall_start", contentIndex: 0, partial });
			}
			const body = frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		};
		const schema = type({ key: "string" });
		const executed: unknown[] = [];
		const tool: AgentTool<typeof schema, undefined> = {
			name: "lookup_note",
			label: "Lookup",
			description: "Look up a note by key",
			parameters: schema,
			// omp derives this text itself; the model never wrote it.
			intent: args => `${DERIVED} ${args.key}`,
			async execute(_id, params) {
				executed.push(params);
				return { content: [{ type: "text", text: "note text" }] };
			},
		};
		const context: AgentContext = { systemPrompt: ["Test"], messages: [], tools: [tool] };
		const config: AgentLoopConfig = {
			model,
			convertToLlm: (messages: AgentMessage[]) => messages as Message[],
			intentTracing: true,
		};
		const user: AgentMessage = { role: "user", content: "Look up alpha.", timestamp: 0 };

		const messages = await withNativeDialectEnv(async () => {
			const stream = agentLoop([user], context, config, undefined, (requested, sent, options) =>
				streamSimple(requested, sent, { ...options, apiKey: "test-key", fetch }),
			);
			for await (const _event of stream) {
				// drain
			}
			return stream.result();
		});

		// The control: the tool ran, the loop recorded the derived intent and a turn id on the turn it replays.
		const turns = messages.filter(message => message.role === "assistant") as AssistantMessage[];
		const recorded = turns[0]?.content.find(block => block.type === "toolCall");
		expect({
			executed,
			intent: recorded?.type === "toolCall" ? recorded.intent : undefined,
			blocks: turns.map(turn => turn.content.map(block => block.type)),
		}).toEqual({ executed: [{ key: "alpha" }], intent: `${DERIVED} alpha`, blocks: [["toolCall"], ["text"]] });
		const turnId = turns[0]?.turnId;
		expect(turnId).toMatch(/^[0-9a-f-]{36}$/);
		expect(posted).toHaveLength(2);
		expect(posted[1]).toContain("call_boundary_loop");
		// The row: neither the block-level record nor the message-level one is in the replaying POST.
		expect({
			derivedIntent: posted[1]!.includes(DERIVED),
			intentKey: posted[1]!.includes('"intent"'),
			turnId: posted[1]!.includes(String(turnId)),
			turnIdKey: posted[1]!.includes('"turnId"'),
		}).toEqual({ derivedIntent: false, intentKey: false, turnId: false, turnIdKey: false });
	},
);

/**
 * The frames a gateway writes for a reply its own healer healed, as it does for an endpoint that is not official:
 * they count only the blocks that healer projected, while the done message carries the blocks no event streamed
 * back at their old positions. The client heals them a second time.
 */
async function healedFrames(message: AssistantMessage): Promise<string> {
	const inner = new AssistantMessageEventStream();
	const healed = wrapLeakedThinkingStream(inner);
	for (const event of events(message, true)) inner.push(event);
	const frames: AssistantMessageEvent[] = [];
	for await (const event of healed) frames.push(event);
	return `${frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

it.each([
	["no eventless block (control)", false],
	["redacted thinking before them", true],
])(
	"a real agent loop runs each of two calls once when the gateway's healed reply has %s",
	async (_label, withRedacted) => {
		const callA: ToolCall = {
			type: "toolCall",
			id: "toolu_loop_a",
			name: "lookup_note",
			arguments: { key: "alpha" },
		};
		const callB: ToolCall = { type: "toolCall", id: "toolu_loop_b", name: "lookup_note", arguments: { key: "beta" } };
		const first: AssistantMessage["content"] = withRedacted
			? [{ type: "redactedThinking", data: "REDACTED_DATA" }, callA, callB]
			: [callA, callB];
		const posted: string[] = [];
		const fetch: FetchImpl = async (_target, init) => {
			if (typeof init?.body !== "string") throw new Error("Expected a JSON POST body");
			posted.push(init.body);
			const message =
				posted.length === 1 ? reply(first, "toolUse") : reply([{ type: "text", text: "done after tools" }], "stop");
			return new Response(await healedFrames(message), { headers: { "content-type": "text/event-stream" } });
		};
		const schema = type({ key: "string" });
		const executed: unknown[] = [];
		const tool: AgentTool<typeof schema, undefined> = {
			name: "lookup_note",
			label: "Lookup",
			description: "Look up a note by key",
			parameters: schema,
			async execute(_id, params) {
				executed.push(params);
				return { content: [{ type: "text", text: `note ${params.key}` }] };
			},
		};
		const context: AgentContext = { systemPrompt: ["Test"], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model, convertToLlm: (messages: AgentMessage[]) => messages as Message[] };
		const user: AgentMessage = { role: "user", content: "Look up alpha and beta.", timestamp: 0 };

		const messages = await withNativeDialectEnv(async () => {
			const stream = agentLoop([user], context, config, undefined, (requested, sent, options) =>
				streamSimple(requested, sent, { ...options, apiKey: "test-key", fetch }),
			);
			for await (const _event of stream) {
				// drain
			}
			return stream.result();
		});

		const turns = messages.filter(message => message.role === "assistant") as AssistantMessage[];
		const firstTurnCalls = turns[0]?.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []));
		expect({ executed, firstTurnCalls }).toEqual({
			executed: [{ key: "alpha" }, { key: "beta" }],
			firstTurnCalls: ["toolu_loop_a", "toolu_loop_b"],
		});
	},
);
