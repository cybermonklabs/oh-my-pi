/**
 * The healer settles each tool call of a completed reply's terminal message against at most one of the calls the
 * inner stream's events carried, and each streamed call against at most one entry, so a tool call reaches the agent
 * loop once and in the terminal message's order.
 *
 * No position settles a call. A stream this healer already healed sends events whose `contentIndex` counts only the
 * blocks it projected, and emits a call the terminal message alone carried after the calls that streamed, while its
 * `done` message carries the blocks no event streamed (redacted thinking, a fallback marker, a server-tool pair)
 * back at their old positions; and a terminal message may name a call no event carried before a call that was
 * streamed. So an entry first takes the streamed call that is the same call (name, arguments, and the id when both
 * carry one), and only the calls left over settle in order, where settling one more pair outranks every tie-break.
 *
 * Wrapping twice is the real path: a pi-native gateway relays an unofficial endpoint's reply through its own healer,
 * and the client heals the relayed frames again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	ToolCall,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";

function msg(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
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
}

const callA: ToolCall = { type: "toolCall", id: "toolu_call_a", name: "read_a", arguments: { path: "a" } };
const callB: ToolCall = { type: "toolCall", id: "toolu_call_b", name: "read_b", arguments: { path: "b" } };
const callC: ToolCall = { type: "toolCall", id: "toolu_call_c", name: "read_c", arguments: { path: "c" } };

const redacted: AssistantMessage["content"][number] = { type: "redactedThinking", data: "REDACTED_DATA" };

/** The same reply from an OpenAI-compatible endpoint, which sends a call without an id and no signed thinking. */
function openaiMsg(content: AssistantMessage["content"]): AssistantMessage {
	return { ...msg(content), api: "openai-completions", provider: "openai", model: "gpt-5" };
}

const read = (name: string, id: string): ToolCall => ({ type: "toolCall", id, name, arguments: { path: name } });
const handoff: AssistantMessage["content"][number] = {
	type: "fallback",
	from: { model: "gpt-5" },
	to: { model: "gpt-5-mini" },
};
const serverUse = {
	type: "anthropicServerTool",
	block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
} as unknown as AssistantMessage["content"][number];
const serverResult = {
	type: "anthropicServerTool",
	block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
} as unknown as AssistantMessage["content"][number];

/**
 * The events a provider emits for `content`: no event for a block it pushes to the output without one (redacted
 * thinking, a server-tool block), a start and an end for each tool call at its index in the output.
 */
function providerEvents(
	content: AssistantMessage["content"],
	make: (content: AssistantMessage["content"]) => AssistantMessage = msg,
): AssistantMessageEvent[] {
	const final = make(content);
	const events: AssistantMessageEvent[] = [{ type: "start", partial: make([]) }];
	for (const [contentIndex, block] of content.entries()) {
		if (block.type !== "toolCall") continue;
		const partial = make(content.slice(0, contentIndex + 1));
		events.push({ type: "toolcall_start", contentIndex, partial });
		events.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
	}
	events.push({ type: "done", reason: "toolUse", message: final });
	return events;
}

async function drain(
	out: AssistantMessageEventStream,
): Promise<{ events: AssistantMessageEvent[]; result: AssistantMessage }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of out) events.push(event);
	return { events, result: await out.result() };
}

/** `providerEvents(content)` through `wraps` healers, as each hop of a relay applies one. */
async function healed(
	content: AssistantMessage["content"],
	wraps: 1 | 2,
	make: (content: AssistantMessage["content"]) => AssistantMessage = msg,
) {
	const inner = new AssistantMessageEventStream();
	let out = wrapLeakedThinkingStream(inner);
	if (wraps === 2) out = wrapLeakedThinkingStream(out);
	for (const event of providerEvents(content, make)) inner.push(event);
	return drain(out);
}

function callIds(message: AssistantMessage): string[] {
	return message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []));
}

function endIds(events: AssistantMessageEvent[]): string[] {
	return events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.id] : []));
}

describe("the healer settles each terminal tool call to one streamed call", () => {
	it("control: one healer, redacted thinking before two calls", async () => {
		const { events, result } = await healed([redacted, callA, callB], 1);
		expect({ calls: callIds(result), ends: endIds(events) }).toEqual({
			calls: ["toolu_call_a", "toolu_call_b"],
			ends: ["toolu_call_a", "toolu_call_b"],
		});
		expect(result.content.map(block => block.type)).toEqual(["redactedThinking", "toolCall", "toolCall"]);
	});

	it("control: two healers, two calls and no eventless block", async () => {
		const { events, result } = await healed([callA, callB], 2);
		expect({ calls: callIds(result), ends: endIds(events) }).toEqual({
			calls: ["toolu_call_a", "toolu_call_b"],
			ends: ["toolu_call_a", "toolu_call_b"],
		});
	});

	it("two healers keep each call once when redacted thinking precedes them", async () => {
		const { events, result } = await healed([redacted, callA, callB], 2);
		expect({ calls: callIds(result), ends: endIds(events) }).toEqual({
			calls: ["toolu_call_a", "toolu_call_b"],
			ends: ["toolu_call_a", "toolu_call_b"],
		});
	});

	it("two healers keep each call once when a server-tool pair precedes them", async () => {
		const { events, result } = await healed([serverUse, serverResult, callA, callB, callC], 2);
		expect({ calls: callIds(result), ends: endIds(events) }).toEqual({
			calls: ["toolu_call_a", "toolu_call_b", "toolu_call_c"],
			ends: ["toolu_call_a", "toolu_call_b", "toolu_call_c"],
		});
	});

	it.each([
		["distinct ids", "call_first"],
		["one shared id", "call_second"],
	])("keeps a terminal-only call before a streamed call with %s", async (_label, id) => {
		const terminalOnly: ToolCall = { type: "toolCall", id, name: "first_tool", arguments: { key: "first" } };
		const streamed: ToolCall = {
			type: "toolCall",
			id: "call_second",
			name: "second_tool",
			arguments: { key: "second" },
		};
		const final = msg([terminalOnly, streamed]);
		const inner = new AssistantMessageEventStream();
		const out = wrapLeakedThinkingStream(inner);
		inner.push({ type: "start", partial: msg([]) });
		inner.push({ type: "toolcall_start", contentIndex: 1, partial: final });
		inner.push({ type: "toolcall_end", contentIndex: 1, toolCall: streamed, partial: final });
		inner.push({ type: "done", reason: "toolUse", message: final });
		const { events, result } = await drain(out);
		expect(result.stopReason).toBe("toolUse");
		expect({
			content: result.content,
			ended: events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.name] : [])),
		}).toEqual({ content: [terminalOnly, streamed], ended: ["second_tool", "first_tool"] });
	});

	it.each([
		["keeps its index", 1],
		["moves after a terminal-only call", 0],
	])("keeps distinct calls when the streamed call %s", async (_label, streamedIndex) => {
		const first: ToolCall = { type: "toolCall", id: "call_first", name: "first_tool", arguments: { key: "first" } };
		const second: ToolCall = {
			type: "toolCall",
			id: "call_second",
			name: "second_tool",
			arguments: { key: "second" },
		};
		const final = msg([first, second]);
		const partial = streamedIndex === 0 ? msg([second]) : final;
		const inner = new AssistantMessageEventStream();
		const out = wrapLeakedThinkingStream(inner);
		inner.push({ type: "start", partial: msg([]) });
		inner.push({ type: "toolcall_start", contentIndex: streamedIndex, partial });
		inner.push({ type: "toolcall_end", contentIndex: streamedIndex, toolCall: second, partial });
		inner.push({ type: "done", reason: "toolUse", message: final });
		const { events, result } = await drain(out);
		expect({
			content: result.content,
			ended: events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.name] : [])),
		}).toEqual({ content: final.content, ended: ["second_tool", "first_tool"] });
	});
});

describe("a pi-native gateway relays a reply its own healer healed", () => {
	const bundled = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Missing bundled model");
	const model: Model<"anthropic-messages"> = {
		...bundled,
		baseUrl: "http://leaked-thinking-settlement.test",
		transport: "pi-native",
	};
	const context: Context = { messages: [{ role: "user", content: "Read a and b.", timestamp: 1 }] };

	/** The frames the gateway writes: its own stream healed the provider's events, the endpoint not being official. */
	async function gatewayFrames(content: AssistantMessage["content"]): Promise<string> {
		const inner = new AssistantMessageEventStream();
		const serverSide = wrapLeakedThinkingStream(inner);
		for (const event of providerEvents(content)) inner.push(event);
		const { events } = await drain(serverSide);
		return `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	}

	for (const [label, content] of [
		["control: no eventless block", [callA, callB]],
		["redacted thinking before two calls", [redacted, callA, callB]],
	] as const) {
		it(`${label}: the client's reply holds each call once`, async () => {
			const body = await gatewayFrames([...content]);
			const posted: string[] = [];
			const fetch: FetchImpl = async (_url, init) => {
				if (typeof init?.body !== "string") throw new Error("Expected JSON POST body");
				posted.push(init.body);
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			};
			const { events, result } = await drain(streamSimple(model, context, { apiKey: "fake", fetch }));
			expect(posted).toHaveLength(1);
			expect(result.stopReason).toBe("toolUse");
			expect({ calls: callIds(result), ends: endIds(events) }).toEqual({
				calls: ["toolu_call_a", "toolu_call_b"],
				ends: ["toolu_call_a", "toolu_call_b"],
			});
		});
	}
});

/** The tool calls a healed reply holds, and the calls its `toolcall_end` events named, by tool name. */
function names(healedReply: { events: AssistantMessageEvent[]; result: AssistantMessage }) {
	return {
		calls: healedReply.result.content.flatMap(block => (block.type === "toolCall" ? [block.name] : [])),
		ends: healedReply.events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.name] : [])),
	};
}

/**
 * Healing a reply that was healed already leaves the same calls in the same order with one completion event each.
 * The two healings disagree about where a call sits: the first one's events carry the positions it projected,
 * while the terminal message it rebuilt carries the blocks no event streamed back at their original positions, so
 * every call after one of them is one place further on. The ids do not settle that disagreement on their own — a
 * provider may repeat one id across a reply, and an OpenAI-compatible endpoint sends calls with no id, which
 * `openai-completions` writes as `""`. A call settled twice is a tool the agent loop runs twice; a call settled
 * against the wrong entry is a tool run out of the order the model asked for.
 */
describe("an eventless block before the calls: a healed reply heals again to the same calls", () => {
	// Each case is the reply a provider sends; the healed reply must hold exactly these calls, in this order, with
	// one completion event each, after one healing and after two.
	it.each([
		{
			label: "control: redacted thinking before two calls with distinct ids",
			content: [redacted, read("read_a", "id_a"), read("read_b", "id_b")],
			openai: false,
		},
		{
			label: "redacted thinking before two calls that share one id",
			content: [redacted, read("read_a", "id_x"), read("read_b", "id_x")],
			openai: false,
		},
		{
			label: "redacted thinking before two calls with no ids",
			content: [redacted, read("read_a", ""), read("read_b", "")],
			openai: false,
		},
		{
			label: "control: two calls with no ids and no eventless block",
			content: [read("read_a", ""), read("read_b", "")],
			openai: false,
		},
		{
			label: "redacted thinking before three calls, the middle one with no id",
			content: [redacted, read("read_a", "id_a"), read("read_b", ""), read("read_c", "id_c")],
			openai: false,
		},
		{
			label: "control: a handoff marker before two calls with distinct ids",
			content: [handoff, read("read_a", "c1"), read("read_b", "c2")],
			openai: true,
		},
		{
			label: "a handoff marker before two calls with no ids",
			content: [handoff, read("read_a", ""), read("read_b", "")],
			openai: true,
		},
		{
			label: "control: the same calls with no ids and no handoff marker",
			content: [read("read_a", ""), read("read_b", "")],
			openai: true,
		},
		{ label: "a handoff marker before one call with no id", content: [handoff, read("read_a", "")], openai: true },
	])("$label", async ({ content, openai }) => {
		const reply: AssistantMessage["content"] = [...content];
		const make = openai ? openaiMsg : msg;
		const called = reply.flatMap(block => (block.type === "toolCall" ? [block.name] : []));
		const expected = { calls: called, ends: called };
		expect(names(await healed(reply, 1, make))).toEqual(expected);
		const twice = await healed(reply, 2, make);
		expect(names(twice)).toEqual(expected);
		expect(twice.result.content.map(block => block.type)).toEqual(reply.map(block => block.type));
	});

	/**
	 * A relay that mints its own call ids: the events carry the endpoint's id and the terminal message the relay's,
	 * at the same position. Keeping both would run the tool twice, so the call settles and the rename is reported.
	 */
	it("keeps one call when the terminal message renames the streamed one", async () => {
		const { events, result } = await relayed("relay_1");
		expect(names({ events, result })).toEqual({ calls: ["read_a"], ends: ["read_a"] });
		expect(callIds(result)).toEqual(["endpoint_1"]);
	});

	it("names the renamed call, the streamed id and the terminal id", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			await relayed("relay_1");
			expect(warn).toHaveBeenCalledWith(
				"leaked thinking healer: the terminal message renames a streamed tool call",
				{
					name: "read_a",
					streamedId: "endpoint_1",
					terminalId: "relay_1",
				},
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("control: the same relay keeping the streamed id reports nothing", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const { events, result } = await relayed("endpoint_1");
			expect(names({ events, result })).toEqual({ calls: ["read_a"], ends: ["read_a"] });
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

/** One healer, one streamed call at position 0, and a terminal message that carries `terminalId` for it. */
async function relayed(terminalId: string) {
	const streamed = read("read_a", "endpoint_1");
	const partial = msg([streamed]);
	const inner = new AssistantMessageEventStream();
	const out = wrapLeakedThinkingStream(inner);
	inner.push({ type: "start", partial: msg([]) });
	inner.push({ type: "toolcall_start", contentIndex: 0, partial });
	inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: streamed, partial });
	inner.push({ type: "done", reason: "toolUse", message: msg([read("read_a", terminalId)]) });
	return drain(out);
}

const RENAMES = "leaked thinking healer: the terminal message renames a streamed tool call";
const MISSING = "leaked thinking healer: streamed call missing from the terminal message";
const FORWARDED = "leaked thinking healer: forwarding a tool call the events did not carry";
const PLACED = "leaked thinking healer: a streamed tool call settles by order against an entry with other arguments";

/** The record of a `read` call streamed with `{ key: streamedKey }` settling an entry with `{ key: terminalKey }`. */
function placement(id: string, streamedKey: string, terminalKey: string) {
	return {
		name: "read",
		streamedId: id,
		terminalId: id,
		streamedArguments: { key: streamedKey },
		terminalArguments: { key: terminalKey },
	};
}

/** A call of tool `name` whose arguments are `{ key }`. */
const keyed = (name: string, id: string, key = name): ToolCall => ({ type: "toolCall", id, name, arguments: { key } });

/** `events` through `wraps` healers. */
async function healEvents(events: AssistantMessageEvent[], wraps: 1 | 2) {
	const inner = new AssistantMessageEventStream();
	let out = wrapLeakedThinkingStream(inner);
	if (wraps === 2) out = wrapLeakedThinkingStream(out);
	for (const event of events) inner.push(event);
	return drain(out);
}

/** A healed reply's calls as `name(arguments)#id` in content order, and the tools its `toolcall_end` events named. */
function shape(healedReply: { events: AssistantMessageEvent[]; result: AssistantMessage }) {
	return {
		calls: healedReply.result.content.flatMap(block =>
			block.type === "toolCall" ? [`${block.name}(${JSON.stringify(block.arguments)})#${block.id}`] : [],
		),
		ends: healedReply.events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.name] : [])),
	};
}

/** The `key` argument of each call a healed reply holds, and of each call its `toolcall_end` events named. */
function keys(healedReply: { events: AssistantMessageEvent[]; result: AssistantMessage }) {
	return {
		calls: healedReply.result.content.flatMap(block => (block.type === "toolCall" ? [block.arguments.key] : [])),
		ends: healedReply.events.flatMap(event => (event.type === "toolcall_end" ? [event.toolCall.arguments.key] : [])),
	};
}

/** One line the logger was asked to print. */
type LogLine = { level: string; message: string; context: unknown };

const spies: Array<{ mockRestore(): void }> = [];
/** Every log line from here to the end of the row, by level; the logger prints none of them. */
function captureLogs(): LogLine[] {
	const seen: LogLine[] = [];
	for (const level of ["warn", "debug", "info", "error"] as const) {
		spies.push(
			vi.spyOn(logger, level).mockImplementation(((message: string, context?: unknown) => {
				seen.push({ level, message, context });
			}) as never),
		);
	}
	return seen;
}
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

/** The lines logged with `message`, as `[level, context]`. */
function logged(logs: readonly LogLine[], message: string): Array<[string, unknown]> {
	return logs.filter(entry => entry.message === message).map(entry => [entry.level, entry.context]);
}

/**
 * One streamed call, each event's `partial` holding only that call at its event index (an index that may count only
 * the streamed blocks), and a terminal message holding `terminal`.
 */
function sparseEvents(
	terminal: AssistantMessage["content"],
	streamed: Array<[contentIndex: number, call: ToolCall]>,
	make: (content: AssistantMessage["content"]) => AssistantMessage = openaiMsg,
): AssistantMessageEvent[] {
	const events: AssistantMessageEvent[] = [{ type: "start", partial: make([]) }];
	for (const [contentIndex, toolCall] of streamed) {
		const partial = make([]);
		partial.content[contentIndex] = toolCall;
		events.push({ type: "toolcall_start", contentIndex, partial });
		events.push({ type: "toolcall_end", contentIndex, toolCall, partial });
	}
	events.push({ type: "done", reason: "toolUse", message: make(terminal) });
	return events;
}

/** A terminal-only `first_tool` call before a `second_tool` call streamed at event index `streamedIndex`. */
function terminalOnlyFirst(
	firstId: string,
	secondId: string,
	streamedIndex: 0 | 1,
	make: (content: AssistantMessage["content"]) => AssistantMessage,
): AssistantMessageEvent[] {
	const first = keyed("first_tool", firstId, "first");
	const second = keyed("second_tool", secondId, "second");
	const final = make([first, second]);
	const partial = streamedIndex === 0 ? make([second]) : final;
	return [
		{ type: "start", partial: make([]) },
		{ type: "toolcall_start", contentIndex: streamedIndex, partial },
		{ type: "toolcall_end", contentIndex: streamedIndex, toolCall: second, partial },
		{ type: "done", reason: "toolUse", message: final },
	];
}

const idCases = [
	{ label: "distinct ids", firstId: "call_first", secondId: "call_second", make: msg },
	{ label: "one shared id", firstId: "call_second", secondId: "call_second", make: msg },
	{ label: "empty ids (openai-completions)", firstId: "", secondId: "", make: openaiMsg },
] as const;

const firstThenSecond = (firstId: string, secondId: string) => [
	`first_tool({"key":"first"})#${firstId}`,
	`second_tool({"key":"second"})#${secondId}`,
];

const idPairs = [
	["distinct", "id_a", "id_b"],
	["shared", "id_both", "id_both"],
	["empty", "", ""],
] as const;

/**
 * A stream this healer healed emits a call only its terminal message carried after the calls that streamed, so the
 * second healer sees the calls out of the terminal message's order. Each entry takes the streamed call that is the
 * same call, wherever it sits, and the healed content keeps the terminal message's order.
 */
describe("a terminal-only call before a streamed call keeps its place, healed once or twice", () => {
	for (const { label, firstId, secondId, make } of idCases) {
		it(`control: one healer, ${label}`, async () => {
			const once = shape(await healEvents(terminalOnlyFirst(firstId, secondId, 1, make), 1));
			expect(once).toEqual({ calls: firstThenSecond(firstId, secondId), ends: ["second_tool", "first_tool"] });
		});

		it(`two healers, ${label}: the same calls in the same order, and no rename`, async () => {
			const logs = captureLogs();
			const once = shape(await healEvents(terminalOnlyFirst(firstId, secondId, 1, make), 1));
			const twice = shape(await healEvents(terminalOnlyFirst(firstId, secondId, 1, make), 2));
			expect({ calls: twice.calls, renames: logged(logs, RENAMES) }).toEqual({ calls: once.calls, renames: [] });
		});

		it(`one healer, ${label}, the streamed call's event index counting only streamed blocks: each call once`, async () => {
			const healedReply = shape(await healEvents(terminalOnlyFirst(firstId, secondId, 0, make), 1));
			expect(healedReply).toEqual({
				calls: firstThenSecond(firstId, secondId),
				ends: ["second_tool", "first_tool"],
			});
		});
	}

	it("control: two healers, both calls streamed and sharing one id", async () => {
		const first = keyed("first_tool", "call_x", "first");
		const second = keyed("second_tool", "call_x", "second");
		const twice = shape(await healEvents(providerEvents([first, second]), 2));
		expect(twice.calls).toEqual(firstThenSecond("call_x", "call_x"));
	});

	it.each(idPairs)("one healer, two calls of one tool, %s ids", async (_label, idA, idB) => {
		const a = keyed("read", idA, "alpha");
		const b = keyed("read", idB, "beta");
		expect(keys(await healEvents(sparseEvents([a, b], [[1, b]]), 1))).toEqual({
			calls: ["alpha", "beta"],
			ends: ["beta", "alpha"],
		});
	});

	it.each(idPairs)("two healers, two calls of one tool, %s ids: no rename", async (_label, idA, idB) => {
		const logs = captureLogs();
		const a = keyed("read", idA, "alpha");
		const b = keyed("read", idB, "beta");
		const twice = keys(await healEvents(sparseEvents([a, b], [[1, b]]), 2));
		expect({ ...twice, renames: logged(logs, RENAMES) }).toEqual({
			calls: ["alpha", "beta"],
			ends: ["beta", "alpha"],
			renames: [],
		});
	});

	it.each(idPairs)(
		"control: two healers, two calls of one tool, %s ids, the later call terminal-only",
		async (_label, idA, idB) => {
			const a = keyed("read", idA, "alpha");
			const b = keyed("read", idB, "beta");
			expect(keys(await healEvents(sparseEvents([a, b], [[0, a]]), 2))).toEqual({
				calls: ["alpha", "beta"],
				ends: ["alpha", "beta"],
			});
		},
	);

	it.each(idPairs)(
		"one healer, redacted thinking first, the streamed call's index counting only streamed blocks, %s ids",
		async (_label, idA, idB) => {
			const a = keyed("read", idA, "alpha");
			const b = keyed("read", idB, "beta");
			expect(keys(await healEvents(sparseEvents([redacted, a, b], [[1, b]]), 1))).toEqual({
				calls: ["alpha", "beta"],
				ends: ["beta", "alpha"],
			});
		},
	);

	for (const ids of [
		["", ""],
		["id_x", "id_x"],
	] as const) {
		for (const wraps of [1, 2] as const) {
			it(`control: interleaved calls of one tool, ids ${JSON.stringify(ids)}, ${wraps} healer(s)`, async () => {
				const a = keyed("read", ids[0], "a");
				const b = keyed("read", ids[1], "b");
				const final = openaiMsg([redacted, a, b]);
				const events: AssistantMessageEvent[] = [
					{ type: "start", partial: openaiMsg([]) },
					{ type: "toolcall_start", contentIndex: 1, partial: final },
					{ type: "toolcall_start", contentIndex: 2, partial: final },
					{ type: "toolcall_delta", contentIndex: 1, delta: '{"key":"a"}', partial: final },
					{ type: "toolcall_delta", contentIndex: 2, delta: '{"key":"b"}', partial: final },
					{ type: "toolcall_end", contentIndex: 2, toolCall: b, partial: final },
					{ type: "toolcall_end", contentIndex: 1, toolCall: a, partial: final },
					{ type: "done", reason: "toolUse", message: final },
				];
				expect(shape(await healEvents(events, wraps)).calls).toEqual([
					`read({"key":"a"})#${ids[0]}`,
					`read({"key":"b"})#${ids[1]}`,
				]);
			});
		}
	}
});

/** `n` streamed calls with ids `call_0`…; the relay's terminal message names the same calls `call_1`…. */
function shiftedIdEvents(n: number, oneTool: boolean): AssistantMessageEvent[] {
	const make = (k: number, id: number) => keyed(oneTool ? "read" : `tool_${k}`, `call_${id}`, `key_${k}`);
	const streamed = Array.from({ length: n }, (_, k) => make(k, k));
	const terminal = Array.from({ length: n }, (_, k) => make(k, k + 1));
	return [...providerEvents(streamed).slice(0, -1), { type: "done", reason: "toolUse", message: msg(terminal) }];
}

/**
 * Calls a relay renamed are left over after the identity step and settle in order. Settling one more call outranks
 * every count of agreeing ids: with one tool, pairing each call with the next one's id agrees on every id but leaves
 * one call over, which the agent loop would run twice.
 */
describe("the order step settles the most calls before it counts agreeing ids", () => {
	for (const n of [4, 6, 7]) {
		it(`${n} calls of distinct tools, every id shifted by one: each call once, each rename logged`, async () => {
			const logs = captureLogs();
			const healedReply = shape(await healEvents(shiftedIdEvents(n, false), 1));
			expect({
				calls: healedReply.calls.length,
				ends: healedReply.ends,
				renames: logged(logs, RENAMES).length,
			}).toEqual({
				calls: n,
				ends: Array.from({ length: n }, (_, k) => `tool_${k}`),
				renames: n,
			});
		});
	}

	for (const n of [4, 6, 7, 12]) {
		it(`${n} calls of one tool, every id shifted by one: each call once with its arguments, each rename logged`, async () => {
			const logs = captureLogs();
			const healedReply = await healEvents(shiftedIdEvents(n, true), 1);
			expect({
				calls: keys(healedReply).calls,
				ends: keys(healedReply).ends,
				renames: logged(logs, RENAMES).length,
				missing: logged(logs, MISSING),
			}).toEqual({
				calls: Array.from({ length: n }, (_, k) => `key_${k}`),
				ends: Array.from({ length: n }, (_, k) => `key_${k}`),
				renames: n,
				missing: [],
			});
		});
	}

	/**
	 * An ended call whose arguments the terminal message changed is the same call as no entry, so it settles in order:
	 * against the entry that carries its id, not an earlier entry of the same tool with no id. That earlier entry is a
	 * call no event carried, forwarded whole. The id decides, so nothing is logged.
	 */
	it("an agreeing id decides between two entries of the same tool", async () => {
		const logs = captureLogs();
		const streamed = keyed("read", "id_b", "draft");
		const terminal = [keyed("read", "", "a"), keyed("read", "id_b", "b")];
		const healedReply = keys(await healEvents(sparseEvents(terminal, [[0, streamed]], msg), 1));
		expect({ ...healedReply, placed: logged(logs, PLACED) }).toEqual({
			calls: ["a", "draft"],
			ends: ["draft", "a"],
			placed: [],
		});
	});

	/**
	 * With no id to tell its entry (empty ids, or one id all three carry), the call settles by order against one of two
	 * entries of its tool; the other is a call no event carried, forwarded whole. An event index that counts every block
	 * of the reply is the index of the call's own entry, so the call no event carried keeps its place. An event index
	 * that counts only the streamed blocks points at the first entry instead, which the call then settles, and that
	 * entry's arguments are not in the reply. Either way the placement is logged at warn with the tool, both ids and
	 * both argument sets.
	 */
	for (const [label, id] of [
		["empty ids", ""],
		["one shared id", "id_x"],
	] as const) {
		it(`${label}, the streamed call at its entry's event index: the call no event carried stays, the placement is logged`, async () => {
			const logs = captureLogs();
			const streamed = keyed("read", id, "beta-draft");
			const terminal = [keyed("read", id, "alpha"), keyed("read", id, "beta")];
			const healedReply = keys(await healEvents(sparseEvents(terminal, [[1, streamed]], msg), 1));
			expect({ ...healedReply, placed: logged(logs, PLACED) }).toEqual({
				calls: ["alpha", "beta-draft"],
				ends: ["beta-draft", "alpha"],
				placed: [["warn", placement(id, "beta-draft", "beta")]],
			});
		});

		it(`${label}, the streamed call's event index counting only streamed blocks: the first entry's arguments are logged`, async () => {
			const logs = captureLogs();
			const streamed = keyed("read", id, "beta-draft");
			const terminal = [keyed("read", id, "alpha"), keyed("read", id, "beta")];
			const healedReply = keys(await healEvents(sparseEvents(terminal, [[0, streamed]], msg), 1));
			expect({ ...healedReply, placed: logged(logs, PLACED) }).toEqual({
				calls: ["beta-draft", "beta"],
				ends: ["beta-draft", "beta"],
				placed: [["warn", placement(id, "beta-draft", "alpha")]],
			});
		});
	}

	for (const index of [0, 1] as const) {
		it(`control: distinct ids, the streamed call at event index ${index}: each call kept, nothing logged`, async () => {
			const logs = captureLogs();
			const streamed = keyed("read", "id_beta", "beta-draft");
			const terminal = [keyed("read", "id_alpha", "alpha"), keyed("read", "id_beta", "beta")];
			const healedReply = keys(await healEvents(sparseEvents(terminal, [[index, streamed]], msg), 1));
			expect({ ...healedReply, placed: logged(logs, PLACED) }).toEqual({
				calls: ["alpha", "beta-draft"],
				ends: ["beta-draft", "alpha"],
				placed: [],
			});
		});
	}

	it("control: empty ids and one entry of the tool: the call settles it, nothing logged", async () => {
		const logs = captureLogs();
		const streamed = keyed("read", "", "beta-draft");
		const healedReply = keys(await healEvents(sparseEvents([keyed("read", "", "beta")], [[0, streamed]], msg), 1));
		expect({ ...healedReply, placed: logged(logs, PLACED) }).toEqual({
			calls: ["beta-draft"],
			ends: ["beta-draft"],
			placed: [],
		});
	});
});

describe("each streamed call settles one entry, and each entry one streamed call", () => {
	it("a terminal message naming one streamed call twice keeps both entries", async () => {
		const logs = captureLogs();
		const call = keyed("read", "id_a", "a");
		const healedReply = shape(await healEvents(sparseEvents([call, { ...call }], [[0, call]], msg), 1));
		expect({ ...healedReply, forwarded: logged(logs, FORWARDED) }).toEqual({
			calls: ['read({"key":"a"})#id_a', 'read({"key":"a"})#id_a'],
			ends: ["read", "read"],
			forwarded: [["debug", { name: "read", id: "id_a" }]],
		});
	});

	it("control: the terminal message naming it once keeps one", async () => {
		const call = keyed("read", "id_a", "a");
		expect(shape(await healEvents(sparseEvents([call], [[0, call]], msg), 1)).calls).toEqual([
			'read({"key":"a"})#id_a',
		]);
	});

	it("a call whose events stopped before its end settles against its renamed entry", async () => {
		const logs = captureLogs();
		const open: ToolCall = { type: "toolCall", id: "endpoint_1", name: "read", arguments: {} };
		const partial = msg([open]);
		const healedReply = shape(
			await healEvents(
				[
					{ type: "start", partial: msg([]) },
					{ type: "toolcall_start", contentIndex: 0, partial },
					{ type: "toolcall_delta", contentIndex: 0, delta: '{"ke', partial },
					{ type: "done", reason: "toolUse", message: msg([keyed("read", "relay_1", "a")]) },
				],
				1,
			),
		);
		expect({ ...healedReply, renames: logged(logs, RENAMES), missing: logged(logs, MISSING) }).toEqual({
			calls: ['read({"key":"a"})#relay_1'],
			ends: ["read"],
			renames: [["warn", { name: "read", streamedId: "endpoint_1", terminalId: "relay_1" }]],
			missing: [],
		});
	});

	it("two ended calls whose ids and arguments both differ are two calls", async () => {
		const logs = captureLogs();
		const streamed = keyed("read", "id_a", "a");
		const terminal = keyed("read", "id_b", "b");
		const healedReply = keys(await healEvents(sparseEvents([terminal], [[0, streamed]], msg), 1));
		expect({ ...healedReply, renames: logged(logs, RENAMES), missing: logged(logs, MISSING) }).toEqual({
			calls: ["a", "b"],
			ends: ["a", "b"],
			renames: [],
			missing: [["warn", { name: "read", id: "id_a" }]],
		});
	});
});

describe("a call only one side carries", () => {
	it("control: a terminal call no event carried is forwarded and logged by name and id", async () => {
		const logs = captureLogs();
		const a = keyed("read_a", "id_a");
		const b = keyed("read_b", "id_b");
		const healedReply = shape(await healEvents(sparseEvents([a, b], [[0, a]], msg), 1));
		expect({ calls: healedReply.calls, forwarded: logged(logs, FORWARDED), missing: logged(logs, MISSING) }).toEqual({
			calls: ['read_a({"key":"read_a"})#id_a', 'read_b({"key":"read_b"})#id_b'],
			forwarded: [["debug", { name: "read_b", id: "id_b" }]],
			missing: [],
		});
	});

	it("a streamed call the terminal message leaves out stays once and is logged by name and id", async () => {
		const logs = captureLogs();
		const a = keyed("read", "id_a", "alpha");
		const orphan = keyed("read", "id_orphan", "beta");
		const healedReply = keys(
			await healEvents(
				sparseEvents(
					[a],
					[
						[0, a],
						[1, orphan],
					],
				),
				1,
			),
		);
		expect({ ...healedReply, missing: logged(logs, MISSING), forwarded: logged(logs, FORWARDED) }).toEqual({
			calls: ["alpha", "beta"],
			ends: ["alpha", "beta"],
			missing: [["warn", { name: "read", id: "id_orphan" }]],
			forwarded: [],
		});
	});

	it("a renamed call and a terminal-only call of one tool: the rename settles, the other is forwarded", async () => {
		const logs = captureLogs();
		const a = keyed("read", "id_a", "alpha");
		const renamed = keyed("read", "id_relay_a", "alpha");
		const b = keyed("read", "id_b", "beta");
		const healedReply = keys(await healEvents(sparseEvents([renamed, b], [[0, a]]), 1));
		expect({ ...healedReply, renames: logged(logs, RENAMES), forwarded: logged(logs, FORWARDED) }).toEqual({
			calls: ["alpha", "beta"],
			ends: ["alpha", "beta"],
			renames: [["warn", { name: "read", streamedId: "id_a", terminalId: "id_relay_a" }]],
			forwarded: [["debug", { name: "read", id: "id_b" }]],
		});
	});
});
