import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type {
	MessageCreateParams,
	MessageParam,
	Usage as AnthropicWireUsage,
} from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { toProviderContext } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, Message, ProviderSessionState, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withEnv } from "./helpers";

const messagesModelId = "claude-opus-5-6";
const otherMessagesModelId = "claude-sonnet-4-5";
const responsesModelId = "gpt-5";
const prefix = "repeatable fixture input ".repeat(1100).trimEnd();
const returnText = "Return to the first model.";
const replyText = "OK";
const cacheControl = { type: "ephemeral", ttl: "1h" } as const;
const writtenTokens = 4050;

// The marker itself counts toward Anthropic's 20-position lookback.
const returns = [
	{ name: "keeps both adjacent markers", turns: 0, marks: [1, 2] },
	{ name: "keeps both markers when the earlier one is 19 positions away", turns: 9, marks: [19, 20] },
	{ name: "restores position zero and retains the tail after ten Responses turns", turns: 10, marks: [0, 22] },
];

describe("Anthropic cache breakpoints on return", () => {
	for (const { name, turns, marks } of returns) {
		it(name, async () => {
			let frozenPayload: MessageCreateParams | undefined;
			const fixture = startFixture("write", {
				onPayload: (payload, model) => {
					if (turns !== 10 || model?.api !== "anthropic-messages") return payload;
					const copy = structuredClone(payload as MessageCreateParams);
					const first = copy.messages[0];
					if (typeof first?.content === "string") first.content = [{ type: "text", text: first.content }];
					for (const message of copy.messages) {
						if (Array.isArray(message.content)) {
							for (const block of message.content) Object.freeze(block);
							Object.freeze(message.content);
						}
						Object.freeze(message);
					}
					Object.freeze(copy.messages);
					frozenPayload = Object.freeze(copy);
					return frozenPayload;
				},
			});
			const { body: initial, reply } = await fixture.seed();
			const history: Message[] = [user(prefix), reply];
			await fixture.detour(history, turns);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);

			expect(fixture.requests).toEqual([
				{ path: "/v1/messages", model: messagesModelId },
				...Array.from({ length: turns }, () => ({ path: "/v1/responses", model: responsesModelId })),
				{ path: "/v1/messages", model: messagesModelId },
			]);
			expect(body.messages.map(textOf)).toEqual([
				prefix,
				replyText,
				...Array.from({ length: turns }, (_, i) => [`Other turn ${i + 1}`, replyText]).flat(),
				returnText,
			]);
			expect(body.tools).toEqual(initial.tools);
			expect(body.system).toEqual(initial.system);
			expect(body.messages.at(-1)).toEqual({
				role: "user",
				content: [{ type: "text", text: returnText, cache_control: cacheControl }],
			});
			expectBreakpoints(body, marks);
			if (turns === 10) {
				if (!frozenPayload) throw new Error("Expected the hook's frozen Messages payload");
				expectBreakpoints(frozenPayload, [21, 22]);
				expect(body.messages[0]).toEqual(initial.messages[0]);
			}
		});
	}

	it("treats each parallel call and result run as one lookback position", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const history: Message[] = [user(prefix), reply, user("Look up both values.")];
		const ids = ["toolu_alpha", "toolu_beta"];
		history.push({
			...savedReply(""),
			content: ids.map(id => ({ type: "toolCall", id, name: "lookup", arguments: {} })),
			stopReason: "toolUse",
		});
		for (const id of ids) {
			history.push({
				role: "toolResult",
				toolCallId: id,
				toolName: "lookup",
				content: [{ type: "text", text: `Value for ${id}` }],
				isError: false,
				timestamp: 1,
			});
		}
		history.push(savedReply("Both lookups finished."));
		// The tool turn takes four positions. Seven text turns put the older tail marker at distance 19.
		await fixture.detour(history, 7);
		const { body } = await fixture.sendMessages([...history, user(returnText)]);
		expect(body.messages[3]?.content).toMatchObject(ids.map(id => ({ type: "tool_use", id })));
		expect(body.messages[4]?.content).toMatchObject(ids.map(id => ({ type: "tool_result", tool_use_id: id })));
		expectBreakpoints(body, [19, 20]);
	});

	it("leaves the tail markers when the earlier text was edited", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const edited = `${prefix} with an edit.`;
		const { body } = await fixture.sendMessages(continuedHistory(user(edited), reply));
		expect(textOf(body.messages[0])).toBe(edited);
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the old text survives at a shifted index", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages([
			user("A new opening question."),
			savedReply("A new opening answer."),
			...continuedHistory(user(prefix), reply),
		]);
		expect(textOf(body.messages[2])).toBe(prefix);
		expectBreakpoints(body, [23, 24]);
	});

	it("leaves the tail markers after a rejected first request", async () => {
		const fixture = startFixture("rejected");
		const { body: rejected, reply } = await fixture.sendMessages([user(prefix)]);
		expectBreakpoints(rejected, [0]);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("Fixture request rejected");
		// Give the rejected request the same later history as a successful write to test acceptance of the write.
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), savedReply(replyText)));
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the first response only reports a cache read", async () => {
		const fixture = startFixture("read-only");
		const { reply } = await fixture.seed(0);
		expect(reply.usage.cacheRead).toBe(4096);
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the response has no message_stop", async () => {
		const fixture = startFixture("incomplete");
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [21, 22]);
	});

	it("uses the earlier write after a complete token-limit response", async () => {
		const fixture = startFixture("length");
		const { reply } = await fixture.seed();
		expect(reply.stopReason).toBe("length");
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [0, 22]);
	});

	it("keeps a short marker from getting ahead of a longer-lived message marker", async () => {
		const fixture = startFixture("write", {
			cacheRetention: "short",
			onPayload: payload => {
				const body = payload as MessageCreateParams;
				for (const tool of body.tools ?? []) delete tool.cache_control;
				if (Array.isArray(body.system)) body.system.at(-1)!.cache_control = cacheControl;
				const earlier = body.messages.at(-2)?.content;
				const block = Array.isArray(earlier) ? earlier.at(-1) : undefined;
				if (block?.type === "text") block.cache_control = cacheControl;
				return body;
			},
		});
		const { body: first, reply } = await fixture.sendMessages([user(prefix)]);
		expect(first.messages[0]?.content).toEqual([
			{ type: "text", text: prefix, cache_control: { type: "ephemeral" } },
		]);
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expect(body.messages[0]?.content).toBe(prefix);
		expect(body.messages[21]?.content).toMatchObject([{ cache_control: cacheControl }]);
		expect(body.messages[22]?.content).toEqual([
			{ type: "text", text: returnText, cache_control: { type: "ephemeral" } },
		]);
	});

	it("leaves the tail markers when the outgoing gateway credential changes", async () => {
		const fixture = startFixture("write", { provider: "anthropic" });
		await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: first" }, async () => {
			const { reply } = await fixture.seed();
			await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: second" }, async () => {
				const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
				expect(fixture.gatewayKeys).toEqual(["first", "second"]);
				expectBreakpoints(body, [21, 22]);
			});
		});
	});

	it("keeps the earlier write after a different Messages model writes to its cache", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const other = await fixture.sendMessages([user(prefix), reply, user("Ask the other model.")], "model");
		expect(other.reply.usage.cacheWrite).toBe(writtenTokens);
		const history = continuedHistory(user(prefix), reply);
		history.splice(2, 2, user("Ask the other model."), other.reply);
		const { body } = await fixture.sendMessages(history);
		expect(fixture.requests.map(request => request.model)).toEqual([
			messagesModelId,
			otherMessagesModelId,
			messagesModelId,
		]);
		expectBreakpoints(body, [0, 22]);
	});

	it.each([
		{ scope: "session", path: "/v1/messages", model: messagesModelId },
		{ scope: "model", path: "/v1/messages", model: otherMessagesModelId },
		{ scope: "route", path: "/mirror/v1/messages", model: messagesModelId },
	] as const)("leaves the tail markers on a different $scope", async ({ scope, path, model }) => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply), scope);
		expect(fixture.requests).toEqual([
			{ path: "/v1/messages", model: messagesModelId },
			{ path, model },
		]);
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers after the one-hour cache write expires", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const afterExpiry = Date.now() + 61 * 60_000;
		const clock = spyOn(Date, "now").mockReturnValue(afterExpiry);
		try {
			const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
			expectBreakpoints(body, [21, 22]);
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		{ name: "refreshes an exact read through the saved breakpoint", cacheRead: writtenTokens + 512, marks: [0, 22] },
		{ name: "does not refresh a read of just the head", cacheRead: 512, marks: [21, 22] },
		{ name: "requires the entire original cached extent", cacheRead: writtenTokens, marks: [21, 22] },
		{
			name: "does not refresh a different prefix with the same token count",
			cacheRead: writtenTokens + 512,
			edit: true,
			marks: [21, 22],
		},
		{
			name: "does not refresh from summed reads in multiple iterations",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: {
				iterations: [
					{ type: "compaction", cache_read_input_tokens: 2281 },
					{ type: "message", cache_read_input_tokens: 2281 },
				],
			},
			marks: [21, 22],
		},
		{
			name: "does not refresh from server-tool cache totals",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: {
				cache_read_input_tokens: writtenTokens + 512,
				server_tool_use: { web_search_requests: 1 },
			},
			marks: [21, 22],
		},
		{
			name: "does not refresh when an omitted server tool ran without usage counters",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: { cache_read_input_tokens: writtenTokens + 512 },
			repeatOmittedTool: true,
			marks: [21, 22],
		},
		{
			name: "does not refresh a boundary whose written extent came from multiple iterations",
			cacheRead: writtenTokens + 512,
			seedUsageDelta: {
				iterations: [
					{ type: "compaction", cache_read_input_tokens: 256, cache_creation_input_tokens: 2025 },
					{ type: "message", cache_read_input_tokens: 256, cache_creation_input_tokens: 2025 },
				],
			},
			marks: [21, 22],
		},
	])("$name", async ({ cacheRead, edit, marks, repeatUsageDelta, seedUsageDelta, repeatOmittedTool }) => {
		const fixture = startFixture("write", {
			seedCacheRead: 512,
			repeatCacheRead: repeatUsageDelta ? 512 : cacheRead,
			seedUsageDelta,
			repeatUsageDelta,
			repeatOmittedTool,
		});
		const startedAt = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(startedAt);
		try {
			const { body: initial, reply } = await fixture.seed();
			expect(reply.usage.cacheRead).toBe(512);
			clock.mockReturnValue(startedAt + 55 * 60_000);
			const { body: repeated, reply: read } = await fixture.sendMessages([
				user(edit ? `${prefix} (edited)` : prefix),
			]);
			expect(read.usage.cacheRead).toBe(cacheRead);
			expect(read.usage.cacheWrite).toBe(0);
			if (repeatOmittedTool) {
				expect(JSON.parse(JSON.stringify(read.content))).toEqual([{ type: "text", text: replyText }]);
				expect(read.inputTransformations).toBeUndefined();
			}
			if (edit) expect(textOf(repeated.messages[0]!)).not.toBe(prefix);
			else expect(repeated).toEqual(initial);
			expectBreakpoints(repeated, [0]);

			clock.mockReturnValue(startedAt + 65 * 60_000);
			const history = [user(prefix), reply];
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(13);
			expectBreakpoints(body, [...marks]);
			if (marks[0] === 0) expect(body.messages[0]).toEqual(initial.messages[0]);
		} finally {
			clock.mockRestore();
		}
	});
});

function expectBreakpoints(body: MessageCreateParams, positions: number[]): void {
	const tools = body.tools?.flatMap(tool => (tool.cache_control ? [tool.cache_control] : []));
	const system = Array.isArray(body.system)
		? body.system.flatMap(block => (block.cache_control ? [block.cache_control] : []))
		: [];
	expect(tools).toEqual([cacheControl]);
	expect(system).toEqual([cacheControl]);

	const actual: number[] = [];
	let position = -1;
	let previousType: string | undefined;
	for (const message of body.messages) {
		const blocks = typeof message.content === "string" ? [{ type: "text" }] : message.content;
		for (const block of blocks) {
			if (block.type !== previousType || (block.type !== "tool_use" && block.type !== "tool_result")) position++;
			if ("cache_control" in block && block.cache_control) {
				actual.push(position);
				expect(block.cache_control).toEqual(cacheControl);
			}
			previousType = block.type;
		}
	}
	expect(actual).toEqual(positions);
	expect(actual.length + (tools?.length ?? 0) + system.length).toBeLessThanOrEqual(4);
}

function textOf(message: MessageParam): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

function user(content: string): Message {
	return { role: "user", content, timestamp: 1 };
}

function savedReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "loopback-messages",
		model: messagesModelId,
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function continuedHistory(first: Message, reply: AssistantMessage): Message[] {
	const history = [first, reply];
	for (let turn = 1; turn <= 10; turn++) {
		history.push(user(`Other turn ${turn}`), savedReply(`Stored reply ${turn}`));
	}
	history.push(user(returnText));
	return history;
}

type FixtureUsageDelta = Omit<AnthropicWireUsage, "iterations"> & {
	iterations?: Readonly<AnthropicWireUsage["iterations"]>;
};

function messagesResponse(
	model: string,
	id: number,
	cacheWrite: number,
	cacheRead: number,
	stop: "end_turn" | "max_tokens",
	complete: boolean,
	usageDelta?: FixtureUsageDelta,
	omittedTool = false,
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${id}`,
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_creation_input_tokens: cacheWrite,
					cache_read_input_tokens: cacheRead,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: replyText } },
		{ type: "content_block_stop", index: 0 },
		...(omittedTool
			? [
					{
						type: "content_block_start",
						index: 1,
						content_block: {
							type: "server_tool_use",
							id: "srvtoolu_fixture",
							name: "bash_code_execution",
							input: { command: "printf fixture" },
						},
					},
					{ type: "content_block_stop", index: 1 },
					{
						type: "content_block_start",
						index: 2,
						content_block: {
							type: "bash_code_execution_tool_result",
							tool_use_id: "srvtoolu_fixture",
							content: {
								type: "bash_code_execution_result",
								stdout: "fixture",
								stderr: "",
								return_code: 0,
								content: [],
							},
						},
					},
					{ type: "content_block_stop", index: 2 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: stop, stop_sequence: null },
			usage: { output_tokens: 1, ...usageDelta },
		},
		...(complete ? [{ type: "message_stop" }] : []),
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function responsesResponse(id: number): Response {
	const responseId = `resp_${id}`;
	const item = { id: `msg_${id}`, type: "message", role: "assistant" };
	const events = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: replyText },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text: replyText, annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				usage: {
					input_tokens: 110,
					output_tokens: 1,
					total_tokens: 111,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

let stop: (() => void) | undefined;
afterEach(() => {
	stop?.();
	stop = undefined;
});

function startFixture(
	seedResponse: "write" | "rejected" | "read-only" | "incomplete" | "length" = "write",
	fixtureOptions?: {
		provider?: string;
		seedCacheRead?: number;
		repeatCacheRead?: number;
		seedUsageDelta?: FixtureUsageDelta;
		repeatUsageDelta?: FixtureUsageDelta;
		repeatOmittedTool?: boolean;
	} & Pick<StreamOptions, "cacheRetention" | "onPayload">,
) {
	const requests: { path: string; model: string }[] = [];
	const gatewayKeys: (string | null)[] = [];
	const messageBodies: MessageCreateParams[] = [];
	const state = new Map<string, ProviderSessionState>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const raw = await request.arrayBuffer();
			const bytes = request.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(new Uint8Array(raw)) : raw;
			const body = JSON.parse(new TextDecoder().decode(bytes)) as MessageCreateParams;
			const id = requests.push({ path, model: body.model });
			if (path === "/v1/responses") return responsesResponse(id);
			if (path !== "/v1/messages" && path !== "/mirror/v1/messages") return new Response(null, { status: 404 });
			messageBodies.push(body);
			gatewayKeys.push(request.headers.get("x-fixture-key"));
			if (id === 1 && seedResponse === "rejected") {
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "Fixture request rejected" } },
					{ status: 400 },
				);
			}
			const repeatCacheRead = id === 2 ? fixtureOptions?.repeatCacheRead : undefined;
			return messagesResponse(
				body.model,
				id,
				repeatCacheRead === undefined &&
					(seedResponse === "write" || (id === 1 && (seedResponse === "incomplete" || seedResponse === "length")))
					? writtenTokens
					: 0,
				repeatCacheRead ??
					(id === 1 ? (fixtureOptions?.seedCacheRead ?? (seedResponse === "read-only" ? 4096 : 0)) : 0),
				id === 1 && seedResponse === "length" ? "max_tokens" : "end_turn",
				id !== 1 || seedResponse !== "incomplete",
				id === 1 ? fixtureOptions?.seedUsageDelta : id === 2 ? fixtureOptions?.repeatUsageDelta : undefined,
				id === 2 && fixtureOptions?.repeatOmittedTool === true,
			);
		},
	});
	stop = () => {
		for (const provider of state.values()) provider.close();
		void server.stop(true);
	};

	const limits = {
		contextWindow: 200_000,
		maxTokens: 8192,
		input: ["text"] as ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const messagesModel = (id: string, path = "") =>
		buildModel({
			...limits,
			id,
			name: id,
			api: "anthropic-messages",
			provider: fixtureOptions?.provider ?? "loopback-messages",
			baseUrl: `${server.url.origin}${path}`,
			compat: { supportsLongCacheRetention: true },
			promptCacheConfig: { long: 3600 },
		});
	const responsesModel = buildModel({
		...limits,
		id: responsesModelId,
		name: responsesModelId,
		api: "openai-responses",
		provider: "loopback-responses",
		baseUrl: `${server.url.origin}/v1`,
	});
	const options: StreamOptions = {
		apiKey: "sk-test",
		cacheRetention: fixtureOptions?.cacheRetention ?? "long",
		statefulResponses: false,
		sessionId: "return-cache-session",
		providerSessionState: state,
		onPayload: fixtureOptions?.onPayload ?? (payload => payload),
		wrapTransport: next => (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.origin !== server.url.origin) throw new Error("Expected a loopback request");
			return next(input, init);
		},
	};
	const context = (messages: Message[]): Context => ({
		messages,
		systemPrompt: ["Answer in plain text."],
		tools: [
			{ name: "lookup", description: "Look up a fixture value", parameters: { type: "object", properties: {} } },
		],
	});

	async function sendMessages(history: Message[], scope?: "session" | "model" | "route") {
		const modelId = scope === "model" ? otherMessagesModelId : messagesModelId;
		const model = messagesModel(modelId, scope === "route" ? "/mirror" : "");
		const before = messageBodies.length;
		const reply = await streamAnthropic(model, toProviderContext(context(history), model), {
			...options,
			sessionId: scope === "session" ? "other-return-cache-session" : options.sessionId,
		}).result();
		const body = messageBodies[before];
		if (!body) throw new Error(`No Messages request received: ${reply.errorMessage ?? reply.stopReason}`);
		expect(messageBodies).toHaveLength(before + 1);
		if (before === 0 && seedResponse === "length") expect(reply.stopReason).toBe("length");
		else if (before > 0 || seedResponse !== "rejected") expect(reply.stopReason).toBe("stop");
		return { body, reply };
	}

	return {
		requests,
		gatewayKeys,
		sendMessages,
		async seed(cacheWrite = writtenTokens) {
			const sent = await sendMessages([user(prefix)]);
			expect(sent.reply.usage.cacheWrite).toBe(cacheWrite);
			expect(sent.body.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: prefix, cache_control: cacheControl }] },
			]);
			expectBreakpoints(sent.body, [0]);
			return sent;
		},
		async detour(history: Message[], turns: number) {
			for (let turn = 1; turn <= turns; turn++) {
				history.push(user(`Other turn ${turn}`));
				const reply = await streamOpenAIResponses(
					responsesModel,
					toProviderContext(context(history), responsesModel),
					{
						...options,
						preferWebsockets: false,
					},
				).result();
				expect(reply.stopReason).toBe("stop");
				expect(reply.content).toMatchObject([{ type: "text", text: replyText }]);
				history.push(reply);
			}
		},
	};
}
