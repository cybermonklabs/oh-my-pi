import { expect, it, spyOn } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { FetchImpl, Message, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { withEnv } from "./helpers";
import { type AnthropicEvent, anthropicSonnet, textEvents, toolUseBlock } from "./helpers/tai10-anthropic";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

const fable = testModel({
	id: "claude-fable-5-1",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
});
const prefixText = "A repeatable prefix. ".repeat(1100);
const prefix = userMessage(prefixText);
const tool = { name: "lookup", description: "Look up a value.", parameters: { type: "object" } };

function markers(body: MessageCreateParams): number[] {
	return body.messages.flatMap(({ content }, index) =>
		Array.isArray(content) && content.some(block => "cache_control" in block && block.cache_control != null)
			? [index]
			: [],
	);
}

function afterSwitch(history: Message[], turns = 10): Message[] {
	return [
		...history,
		...Array.from({ length: turns }, (_, index) => [
			userMessage(`Question ${index}.`),
			assistantTurn({
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				content: [{ type: "text", text: `Answer ${index}.` }],
			}),
		]).flat(),
		userMessage("Continue this conversation."),
	];
}

interface Reply {
	opening?: unknown;
	terminal?: unknown;
	write?: unknown;
	usage?: Record<string, unknown>;
	edit?: (events: AnthropicEvent[]) => AnthropicEvent[];
}

function wireReply({ opening, terminal, write = 4050, usage, edit }: Reply = {}): Response {
	const events = textEvents("Ready.");
	const start = events[0];
	const end = events[4];
	start.message = {
		...(start.message as object),
		...(opening !== undefined && { input_transformations: opening }),
		usage: { input_tokens: 12, output_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: 0 },
	};
	if (terminal !== undefined) end.input_transformations = terminal;
	end.usage = { ...(end.usage as object), ...usage };
	return new Response(
		(edit?.(events) ?? events)
			.map(event => `event: ${event.type}\ndata: ${event.rawData ?? JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

type ReplyHandler = (body: MessageCreateParams, index: number) => Response | Promise<Response>;

function loopback(reply: ReplyHandler = (_, index) => wireReply({ write: index === 0 ? 4050 : 0 })) {
	const requests: MessageCreateParams[] = [];
	const fixtureKeys: (string | null)[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
				return new Response("Unexpected test request", { status: 400 });
			}
			const body = (await request.json()) as MessageCreateParams;
			requests.push(body);
			fixtureKeys.push(request.headers.get("x-fixture-key"));
			return reply(body, requests.length - 1);
		},
	});
	const state = new Map<string, ProviderSessionState>();
	const fetchLoopback: FetchImpl = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin !== server.url.origin) throw new Error(`Unexpected test origin ${url.origin}`);
		return fetch(input, { ...init, redirect: "error" });
	};
	return {
		requests,
		fixtureKeys,
		state,
		stop: () => server.stop(true),
		send: (
			messages: Message[],
			options: Partial<AnthropicOptions> = {},
			model: Model<"anthropic-messages"> = anthropicSonnet,
		) =>
			streamAnthropic(
				{ ...model, baseUrl: server.url.origin },
				{ messages, systemPrompt: ["Answer briefly."], tools: [tool] },
				{
					apiKey: "sk-ant-api-test",
					cacheRetention: "long",
					sessionId: "local-cache-test",
					providerSessionState: state,
					statefulResponses: false,
					maxHttpAttempts: 1,
					...options,
					fetch: fetchLoopback,
				},
			).result(),
	};
}

it.each([
	{ label: "keeps both rolling markers when the older one still reaches the write", turns: 9, expected: [19, 20] },
	{ label: "restores the write after ten turns on another model", turns: 10, expected: [0, 22] },
	{ label: "keeps the periodic marker ahead of a saved write when the budget is full", turns: 14, expected: [28, 30] },
])("$label", async ({ turns, expected }) => {
	const test = loopback((body, index) =>
		index === 0
			? wireReply()
			: wireReply({ write: 0, usage: { cache_read_input_tokens: markers(body).includes(0) ? 4050 : 0 } }),
	);
	try {
		const first = await test.send([prefix]);
		const returned = await test.send(afterSwitch([prefix, first], turns));
		expect(first.stopReason).toBe("stop");
		expect(first.usage.cacheWrite).toBe(4050);
		expect(returned.stopReason).toBe("stop");
		expect(returned.usage.cacheRead).toBe(turns === 10 ? 4050 : 0);
		expect(test.requests).toHaveLength(2);
		expect(markers(test.requests[0])).toEqual([0]);
		expect(markers(test.requests[1])).toEqual([...expected]);
		expect(test.requests[1].messages[0]).toEqual(
			turns === 10 ? test.requests[0].messages[0] : { role: "user", content: prefixText },
		);
	} finally {
		await test.stop();
	}
});

it.each([
	{ label: "adds a saved marker when one slot is free", freeSlot: true, expected: [0, 21, 22] },
	{ label: "keeps a caller-owned marker when all slots are in use", freeSlot: false, expected: [21, 22] },
])("$label", async ({ freeSlot, expected }) => {
	const test = loopback();
	const onPayload: AnthropicOptions["onPayload"] = value => {
		const body = value as MessageCreateParams;
		if (freeSlot && Array.isArray(body.system)) {
			for (const block of body.system) delete block.cache_control;
		}
		if (!freeSlot && body.messages.length === 23) {
			const content = body.messages[21].content;
			if (!Array.isArray(content) || content[0].type !== "text") throw new Error("Expected a text marker");
			content[0] = { ...content[0], cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } };
		}
	};
	try {
		const first = await test.send([prefix], { onPayload });
		const returned = await test.send(afterSwitch([prefix, first]), { onPayload });
		expect(returned.stopReason).toBe("stop");
		expect(test.requests.map(markers)).toEqual([[0], [...expected]]);
		if (!freeSlot) {
			expect(test.requests[1].messages[21].content).toMatchObject([{ cache_control: { scope: "global" } }]);
		}
	} finally {
		await test.stop();
	}
});

it("counts runs of tool calls and results as one position each", async () => {
	const test = loopback();
	try {
		const first = await test.send([prefix]);
		const returned = await test.send(afterSwitch([prefix, first], 8), {
			onPayload(value) {
				const body = value as MessageCreateParams;
				const ids = ["tool-a", "tool-b", "tool-c", "tool-d"];
				body.messages[3].content = ids.map(id => ({ type: "tool_use", id, name: tool.name, input: {} }));
				body.messages[4].content = ids.map(tool_use_id => ({
					type: "tool_result",
					tool_use_id,
					content: "Found.",
				}));
			},
		});
		expect(returned.stopReason).toBe("stop");
		expect(test.requests.map(markers)).toEqual([[0], [17, 18]]);
	} finally {
		await test.stop();
	}
});

function boundPrefix(count: number): Message[] {
	return [
		prefix,
		assistantTurn({
			api: "anthropic-messages",
			provider: "anthropic",
			model: fable.id,
			content: [
				...Array.from({ length: count }, (_, index) =>
					index % 2 === 0
						? {
								type: "thinking" as const,
								thinking: `Reason ${index}`,
								thinkingSignature: `test-signature-${index}`,
							}
						: { type: "redactedThinking" as const, data: `test-redaction-${index}` },
				),
				{ type: "text", text: "Previous response." },
			],
		}),
		userMessage("Build on that response."),
	];
}

const drop = (index: number) => ({
	type: "thinking_dropped",
	path: `messages.1.content.${index}`,
	reason: "prefix_binding_mismatch",
});
const drops = [drop(0), drop(1), drop(2), drop(3)];

const reports: Array<{ label: string; count?: number; reply: Reply; restore?: true }> = [
	{
		label: "one terminal drop after an empty opening report",
		count: 1,
		reply: { opening: [], terminal: [drop(0)] },
		restore: true,
	},
	{
		label: "four terminal drops after an empty opening report",
		reply: { opening: [], terminal: drops },
		restore: true,
	},
	{
		label: "seven terminal drops after an empty opening report",
		count: 7,
		reply: { opening: [], terminal: [...drops, drop(4), drop(5), drop(6)] },
		restore: true,
	},
	{ label: "a complete opening report with no terminal report", reply: { opening: drops }, restore: true },
	{
		label: "complete reports in different orders",
		reply: { opening: drops, terminal: drops.toReversed() },
		restore: true,
	},
	{ label: "duplicate entries", reply: { terminal: [...drops, drop(0)] } },
	{
		label: "duplicate coordinates spelled with leading zeros",
		reply: { terminal: [...drops, { ...drop(0), path: "messages.01.content.00" }] },
	},
	{
		label: "a single coordinate with leading zeros on the wire",
		count: 1,
		reply: { terminal: [{ ...drop(0), path: "messages.01.content.00" }] },
		restore: true,
	},
	{
		label: "conflicting wire paths for the same coordinate",
		count: 1,
		reply: { opening: [drop(0)], terminal: [{ ...drop(0), path: "messages.01.content.00" }] },
	},
	{ label: "split reports", reply: { opening: drops.slice(0, 2), terminal: drops.slice(2) } },
	{ label: "an empty terminal report after drops", reply: { opening: drops, terminal: [] } },
	{ label: "a null opening report followed by a valid terminal report", reply: { opening: null, terminal: drops } },
	{ label: "a malformed entry filtered from display", reply: { terminal: [...drops, null] } },
	{ label: "a mixed unknown transformation", reply: { terminal: [...drops, { ...drop(1), type: "unknown" }] } },
	{ label: "a report about a text block", reply: { terminal: [drop(4)] } },
	{ label: "an out-of-range coordinate", reply: { terminal: [drop(95)] } },
	{
		label: "an empty intermediate report before a valid terminal report",
		reply: {
			terminal: drops,
			edit: events =>
				events.toSpliced(4, 0, { type: "message_delta", delta: {}, usage: {}, input_transformations: [] }),
		},
	},
	{ label: "sampling iterations", reply: { terminal: drops, usage: { iterations: [{ type: "message" }] } } },
	{
		label: "an empty intermediate report for an unchanged write",
		reply: {
			edit: events =>
				events.toSpliced(4, 0, { type: "message_delta", delta: {}, usage: {}, input_transformations: [] }),
		},
		restore: true,
	},
	{ label: "server tool usage", reply: { terminal: drops, usage: { server_tool_use: { web_search_requests: 1 } } } },
	{ label: "missing cache creation usage", reply: { terminal: drops, write: null } },
	{ label: "a string write count in the opening usage", reply: { terminal: drops, write: "4050" } },
	{
		label: "a boolean write count in the terminal usage",
		reply: { terminal: drops, usage: { cache_creation_input_tokens: true } },
	},
	{
		label: "a fractional final write count",
		reply: { terminal: drops, usage: { cache_creation_input_tokens: 40.5 } },
	},
	{ label: "a read without a write", reply: { terminal: drops, write: 0, usage: { cache_read_input_tokens: 4050 } } },
	{ label: "an unterminated output block", reply: { terminal: drops, edit: events => events.toSpliced(3, 1) } },
	{
		label: "an incomplete output block",
		reply: { terminal: drops, edit: events => events.with(3, { ...events[3], incomplete: true }) },
	},
	{
		label: "a replayed output delta",
		reply: { terminal: drops, edit: events => events.with(2, { ...events[2], replayed: true }) },
	},
	{ label: "a missing message stop", reply: { terminal: drops, edit: events => events.slice(0, -1) } },
	{
		label: "an unknown stop reason",
		reply: {
			terminal: drops,
			edit: events => events.with(4, { ...events[4], delta: { stop_reason: "unrecognized" } }),
		},
	},
];

it.each(reports)("uses only confirmed thinking drops: $label", async ({ count = 4, reply, restore }) => {
	const test = loopback((_, index) => wireReply(index === 0 ? reply : { write: 0 }));
	try {
		const history = boundPrefix(count);
		const first = await test.send(history, { thinkingEnabled: true }, fable);
		const returned = await test.send(afterSwitch([...history, first]), { thinkingEnabled: true }, fable);
		expect(first.stopReason).toBe("stop");
		expect(returned.stopReason).toBe("stop");
		expect(test.requests).toHaveLength(2);
		const [seed, replay] = test.requests;
		expect(seed.thinking).toMatchObject({ block_binding: { prefix_mismatch_behavior: "drop_block" } });
		expect(markers(seed)).toEqual([1, 2]);
		expect(markers(replay)).toEqual(restore ? [2, 24] : [23, 24]);
		const original = seed.messages[1].content;
		const later = replay.messages[1].content;
		if (!Array.isArray(original) || !Array.isArray(later)) throw new Error("Expected replayed thinking blocks");
		expect(original).toHaveLength(count + 1);
		expect(later.slice(0, count)).toEqual(original.slice(0, count));
	} finally {
		await test.stop();
	}
});

it.each([
	{
		label: "a primitive JSON frame",
		expected: [21, 22],
		edit: (events: AnthropicEvent[]) => events.toSpliced(4, 0, { type: "content_block_delta", rawData: "1" }),
	},
	{
		label: "null tool arguments",
		expected: [22, 23],
		edit: (events: AnthropicEvent[]) => events.toSpliced(1, 3, ...toolUseBlock(0, "tool-test", "lookup", "null")),
	},
])("preserves the response and skips its cache write for $label", async ({ edit, expected }) => {
	const test = loopback((_, index) => wireReply(index === 0 ? { edit } : { write: 0 }));
	try {
		const first = await test.send([prefix]);
		expect(first.stopReason).toBe("stop");
		expect(first.usage.cacheWrite).toBe(4050);
		const returned = await test.send(afterSwitch([prefix, first]));
		expect(returned.stopReason).toBe("stop");
		expect(markers(test.requests[1])).toEqual([...expected]);
	} finally {
		await test.stop();
	}
});

it("leaves an invalid payload-hook transformation to the endpoint", async () => {
	const test = loopback(() =>
		Response.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Loopback rejected the transformed content.",
				},
			},
			{ status: 400 },
		),
	);
	try {
		const response = await test.send([prefix], {
			onPayload(payload) {
				const body = payload as MessageCreateParams;
				return { ...body, messages: [{ role: "user", content: { unexpected: "block" } }] };
			},
		});
		expect(test.requests).toHaveLength(1);
		expect(response.errorMessage).toContain("Loopback rejected the transformed content.");
	} finally {
		await test.stop();
	}
});

it("does not restore across sessions, models, accounts, endpoints, or changed wire input", async () => {
	const test = loopback();
	const other = loopback(() => wireReply({ write: 0 }));
	try {
		const first = await test.send([prefix]);
		const history = afterSwitch([prefix, first]);
		await test.send(history, { sessionId: "different-session" });
		await test.send(history, {}, { ...anthropicSonnet, id: "claude-sonnet-4-6" });
		await test.send(history, { apiKey: "sk-ant-api-other-test" });
		await other.send(history, { providerSessionState: test.state });
		await test.send([userMessage("A changed prefix."), ...history.slice(1)]);
		await test.send(history, {
			onPayload: body => ({ ...(body as MessageCreateParams), system: "A different system prompt." }),
		});
		await test.send(history, { cacheRetention: "none" });
		await test.send(history);
		expect(other.requests.map(markers)).toEqual([[21, 22]]);
		expect(test.requests.map(markers)).toEqual([[0], [21, 22], [21, 22], [21, 22], [21, 22], [21, 22], [], [0, 22]]);
	} finally {
		await other.stop();
		await test.stop();
	}
});

it("scopes saved writes to the credentials in the outgoing headers", async () => {
	const test = loopback();
	try {
		await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: first" }, async () => {
			const first = await test.send([prefix]);
			const history = afterSwitch([prefix, first]);
			await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: second" }, async () => {
				expect((await test.send(history)).stopReason).toBe("stop");
			});
			expect((await test.send(history)).stopReason).toBe("stop");
		});
		expect(test.fixtureKeys).toEqual(["first", "second", "first"]);
		expect(test.requests.map(markers)).toEqual([[0], [21, 22], [0, 22]]);
	} finally {
		await test.stop();
	}
});

it("expires a short write at five minutes and releases a session's long write", async () => {
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const test = loopback((_, index) => wireReply({ write: index === 0 || index === 2 ? 4050 : 0 }));
	try {
		const short = await test.send([prefix], { cacheRetention: "short" });
		now += 5 * 60_000;
		await test.send(afterSwitch([prefix, short]), { cacheRetention: "short" });
		const long = await test.send([prefix]);
		now += 5 * 60_000;
		await test.send(afterSwitch([prefix, long]));
		for (const session of test.state.values()) session.releaseSession?.("local-cache-test");
		await test.send(afterSwitch([prefix, long]));
		expect(test.requests.map(markers)).toEqual([[0], [21, 22], [0], [0, 22], [21, 22]]);
	} finally {
		clock.mockRestore();
		await test.stop();
	}
});

it("uses the catalog lookback instead of a fixed twenty positions", async () => {
	const model = { ...anthropicSonnet, provider: "return-cache-lookback-fixture" };
	setRuntimeProviderRule(model.provider, { "prompt-cache-lookback": 22 });
	const test = loopback();
	try {
		const first = await test.send([prefix], {}, model);
		await test.send(afterSwitch([prefix, first]), {}, model);
		await test.send(afterSwitch([prefix, first], 11), {}, model);
		expect(test.requests.map(markers)).toEqual([[0], [21, 22], [0, 24]]);
	} finally {
		await test.stop();
		setRuntimeProviderRule(model.provider, undefined);
	}
});

it("keeps the previous confirmed write when a later write has an ambiguous automatic marker", async () => {
	const test = loopback((_, index) => wireReply({ write: index < 2 ? 4050 : 0 }));
	try {
		const first = await test.send([prefix]);
		const next = [prefix, first, userMessage("A second possible cache boundary.")];
		const second = await test.send(next, {
			onPayload: value => ({ ...(value as MessageCreateParams), cache_control: { type: "ephemeral" } }),
		});
		const returned = await test.send(afterSwitch([...next, second]));
		expect(returned.stopReason).toBe("stop");
		expect(markers(test.requests[2])).toEqual([0, 24]);
	} finally {
		await test.stop();
	}
});

it("keeps the newer write when an older request completes last", async () => {
	const arrived = Promise.withResolvers<void>();
	const finishOlder = Promise.withResolvers<void>();
	const test = loopback(async (_, index) => {
		if (index === 0) {
			arrived.resolve();
			await finishOlder.promise;
		}
		return wireReply({ write: index < 2 ? 4050 : 0 });
	});
	try {
		const older = test.send([prefix]);
		await Promise.race([
			arrived.promise,
			older.then(() => {
				throw new Error("Older request did not reach loopback");
			}),
		]);
		const history = [
			prefix,
			assistantTurn({
				api: "anthropic-messages",
				provider: "anthropic",
				model: anthropicSonnet.id,
				content: [{ type: "text", text: "Earlier reply." }],
			}),
			userMessage("A second cache boundary."),
		];
		const newer = await test.send(history);
		finishOlder.resolve();
		expect((await older).stopReason).toBe("stop");
		const returned = await test.send(afterSwitch([...history, newer]));
		expect(returned.stopReason).toBe("stop");
		expect(test.requests.map(markers)).toEqual([[0], [1, 2], [2, 24]]);
	} finally {
		finishOlder.resolve();
		await test.stop();
	}
});
