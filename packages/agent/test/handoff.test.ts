import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	createCompactionSummaryMessage,
	defaultConvertToLlm,
	generateHandoff,
	generateHandoffFromContext,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

function createAssistantError(errorStatus: number, errorMessage: string): AssistantMessage {
	return {
		...createAssistantMessage([]),
		stopReason: "error",
		errorStatus,
		errorMessage,
	};
}

const handoffToolSchema = type({ note: type("string").optional() });

function createHandoffTool(): AgentTool<typeof handoffToolSchema> {
	return {
		name: "handoff_probe",
		label: "Handoff Probe",
		description: "Confirms handoff requests keep live tools available.",
		parameters: handoffToolSchema,
		intent: "omit",
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

function getTestModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("Expected built-in anthropic model to exist");
	}
	return model;
}

/** A model off Anthropic Messages, whose cache `tool_choice` does not key. */
function getOpenAIModel(): Model {
	const model = getBundledModel("openai", "gpt-5.4");
	if (!model) {
		throw new Error("Expected built-in openai model to exist");
	}
	return model;
}

/** A `/v1/messages` request body, as far as these tests read it. */
interface WireRequest {
	system?: unknown;
	tools?: { name: string }[];
	tool_choice?: unknown;
}

/** A streamed Anthropic reply of `blocks`, in order. */
function sseBlocksReply(
	blocks: { block: Record<string, unknown>; deltas: unknown[] }[],
	stopReason = "end_turn",
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		...blocks.flatMap(({ block, deltas }, index) => [
			{ type: "content_block_start", index, content_block: block },
			...deltas.map(delta => ({ type: "content_block_delta", index, delta })),
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A fetch for the real adapter that records each request and answers it with `reply` of its 1-based number and body. */
function recordingFetch(reply: (turn: number, body: WireRequest) => Response) {
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push(request);
		return reply(requests.length, (await request.clone().json()) as WireRequest);
	};
	return { requests, fetch };
}

afterEach(() => {
	vi.restoreAllMocks();
});
describe("handoff summary injection", () => {
	// Regression: without handoff-specific framing the successor misreads the
	// document's first-person "Next Steps" as fresh user instructions, or tries
	// to write the handoff again.
	const document = "## Goal\nContinue the resize fix.\n\n## Next Steps\n1. Run the focused test";

	function convertedText(method: string | undefined): string {
		const message = createCompactionSummaryMessage(document, 1000, new Date().toISOString(), { method });
		const [converted] = defaultConvertToLlm([message]);
		if (!converted || !Array.isArray(converted.content)) throw new Error("Expected converted content blocks");
		const block = converted.content[0];
		if (block?.type !== "text") throw new Error("Expected leading text block");
		return block.text;
	}

	test("handoff-method summary is framed as the successor's own prior handoff", () => {
		const text = convertedText("handoff");
		expect(text).toContain("<handoff>");
		expect(text).toContain("prior instance");
		expect(text).toContain("NEVER write another handoff document");
		expect(text).toContain(document);
		expect(text).not.toContain("<summary>");
	});

	test("non-handoff methods keep the generic compaction framing", () => {
		const text = convertedText("remote");
		expect(text).toContain("<summary>");
		expect(text).toContain(document);
		expect(text).not.toContain("<handoff>");
	});
});

describe("handoff helpers", () => {
	test("generates handoff with the live cache prefix and drops the reply's tool calls", async () => {
		const strayToolCall: ToolCall = { type: "toolCall", id: "call_1", name: "read", arguments: {} };
		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(
				createAssistantMessage([
					{ type: "text", text: "## Goal\nContinue" },
					strayToolCall,
					{ type: "text", text: "## Next Steps\n1. Run the focused test" },
				]),
			);
		const model = getTestModel();
		const systemPrompt = ["Live system prompt"];
		const tools: AgentTool[] = [];
		const messages: AgentMessage[] = [
			{ role: "user", content: "start work", timestamp: 1 },
			createAssistantMessage([{ type: "text", text: "started" }]),
		];

		const document = await generateHandoff(messages, model, "test-key", {
			systemPrompt,
			tools,
			customInstructions: "preserve failing test name",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});

		expect(document).toBe("## Goal\nContinue\n## Next Steps\n1. Run the focused test");
		expect(completeSimpleSpy).toHaveBeenCalledTimes(1);
		const call = completeSimpleSpy.mock.calls[0];
		if (!call) throw new Error("Expected completeSimple call");
		const [calledModel, context, options] = call;
		expect(calledModel).toBe(model);
		expect(context.systemPrompt).toBe(systemPrompt);
		expect(context.tools).toBe(tools);
		expect(context.messages[0]).toMatchObject({ role: "user", content: "start work" });
		expect(options).toMatchObject({
			apiKey: "test-key",
			reasoning: Effort.High,
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});
		// No live Anthropic turn sends a `tool_choice`: the handoff asks for `none` as a tool-free turn, which the
		// adapter sends with no `tool_choice` while nothing the provider runs is declared.
		expect(options).toMatchObject({ toolChoice: "none", toolFreeTurn: true });

		const lastMessage = context.messages[context.messages.length - 1];
		if (!lastMessage) throw new Error("Expected trailing handoff prompt message");
		if (lastMessage.role !== "user") {
			throw new Error("Expected trailing handoff prompt to be a user message");
		}
		expect(lastMessage.attribution).toBe("agent");
		if (!Array.isArray(lastMessage.content)) {
			throw new Error("Expected handoff prompt content blocks");
		}
		const promptBlock = lastMessage.content[0];
		if (promptBlock?.type !== "text") {
			throw new Error("Expected text handoff prompt block");
		}
		expect(promptBlock.text).toContain("preserve failing test name");
	});

	test("generateHandoffFromContext forwards cache routing and the live turn's thinking settings, and forces no-tools", async () => {
		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(createAssistantMessage([{ type: "text", text: "## Goal\nGo" }]));
		const model = getOpenAIModel();
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [],
			messages: [{ role: "user" as const, content: "start work", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, model, {
			streamOptions: {
				apiKey: "test-key",
				sessionId: "sess-1:side:42",
				promptCacheKey: "sess-1",
				// The live turn's thinking settings, which the provider's cache keys on.
				reasoning: Effort.Low,
				thinkingBudgets: { low: 2048 },
				// A caller-provided toolChoice is overridden by the handoff contract below.
				toolChoice: "auto",
			},
		});

		expect(document).toBe("## Goal\nGo");
		const call = completeSimpleSpy.mock.calls[0];
		if (!call) throw new Error("Expected completeSimple call");
		const [calledModel, calledContext, options] = call;
		expect(calledModel).toBe(model);
		// Context is forwarded verbatim — the host already built the cache-matching prefix.
		expect(calledContext).toBe(context);
		expect(options).toMatchObject({
			apiKey: "test-key",
			sessionId: "sess-1:side:42",
			promptCacheKey: "sess-1",
			toolChoice: "none",
			reasoning: Effort.Low,
			thinkingBudgets: { low: 2048 },
		});
	});

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantError(
					400,
					"400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice",
				),
			)
			.mockResolvedValueOnce(createAssistantMessage([{ type: "text", text: "## Goal\nRecovered on retry" }]));
		const model = getOpenAIModel();
		const tools = [createHandoffTool()];
		const context = {
			systemPrompt: ["Live system prompt"],
			tools,
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, model, {
			streamOptions: {
				apiKey: "test-key",
				sessionId: "sess-auto-only:side:42",
				promptCacheKey: "sess-auto-only",
				reasoning: Effort.Medium,
			},
		});

		expect(document).toBe("## Goal\nRecovered on retry");
		expect(completeSimpleSpy).toHaveBeenCalledTimes(2);
		const firstCall = completeSimpleSpy.mock.calls[0];
		const secondCall = completeSimpleSpy.mock.calls[1];
		if (!firstCall) throw new Error("Expected initial completeSimple call");
		if (!secondCall) throw new Error("Expected retry completeSimple call");
		const [firstModel, firstContext, firstOptions] = firstCall;
		const [secondModel, secondContext, secondOptions] = secondCall;
		expect(firstModel).toBe(model);
		expect(secondModel).toBe(model);
		expect(firstContext).toBe(context);
		expect(secondContext).toBe(context);
		expect(firstContext.tools).toBe(tools);
		expect(secondContext.tools).toBe(tools);
		expect(firstOptions).toMatchObject({
			apiKey: "test-key",
			sessionId: "sess-auto-only:side:42",
			promptCacheKey: "sess-auto-only",
			toolChoice: "none",
			reasoning: Effort.Medium,
		});
		expect(secondOptions).toMatchObject({
			apiKey: "test-key",
			sessionId: "sess-auto-only:side:42",
			promptCacheKey: "sess-auto-only",
			toolChoice: "auto",
			reasoning: Effort.Medium,
		});
	});

	test("generateHandoffFromContext asks again with tool use off when an Anthropic reply stops to call a tool", async () => {
		const toolCall: ToolCall = { type: "toolCall", id: "call_1", name: "handoff_probe", arguments: {} };
		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce({
				...createAssistantMessage([{ type: "text", text: "Let me check the probe first." }, toolCall]),
				stopReason: "toolUse",
			})
			.mockResolvedValueOnce(createAssistantMessage([{ type: "text", text: "## Goal\nFinish the probe" }]));
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [createHandoffTool()],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, getTestModel(), {
			streamOptions: { apiKey: "test-key", reasoning: Effort.Medium },
		});

		expect(document).toBe("## Goal\nFinish the probe");
		expect(completeSimpleSpy.mock.calls.map(([, , options]) => [options?.toolChoice, options?.toolFreeTurn])).toEqual(
			[
				["none", true],
				["none", false],
			],
		);
	});

	/**
	 * The tools and `tool_choice` of the handoff request on the real Anthropic adapter for a Umans model with the
	 * gateway's web search on, for `tools` and a payload hook `rewrite` that changes the tools of that request.
	 */
	async function umansHandoffWire(
		tools: AgentTool<typeof handoffToolSchema>[],
		rewrite: (wireTools: { name: string }[]) => unknown[] = wireTools => wireTools,
	) {
		const umans = { ...getTestModel(), provider: "umans", baseUrl: "https://api.code.umans.ai" };
		const requests: Request[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			const events = [
				{
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [],
						model: "claude",
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Goal\nGo" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 3 },
				},
				{ type: "message_stop" },
			];
			const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const context = {
			systemPrompt: ["Live system prompt"],
			tools,
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};
		await generateHandoffFromContext(context, umans, {
			streamOptions: {
				apiKey: "test",
				fetch,
				headers: { "X-Umans-Websearch-Provider": "native" },
				onPayload: payload => {
					const body = payload as { tools?: { name: string }[] };
					return { ...body, tools: rewrite(body.tools ?? []) };
				},
			},
		});
		expect(requests).toHaveLength(1);
		const body = (await requests[0]!.json()) as { tools?: { name: string }[]; tool_choice?: unknown };
		return { tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice };
	}

	test("generateHandoffFromContext keeps tool_choice none on Anthropic while the provider runs an attached tool", async () => {
		// With its web search header the Umans gateway runs `web_search` itself: only `none` keeps that search from
		// running, since its call never reaches a client that could drop it.
		expect(await umansHandoffWire([{ ...createHandoffTool(), name: "web_search" }])).toEqual({
			tools: ["web_search"],
			toolChoice: { type: "none" },
		});
	});

	test("generateHandoffFromContext omits tool_choice on Anthropic when no attached tool is provider-run", async () => {
		expect(await umansHandoffWire([createHandoffTool()])).toEqual({
			tools: ["handoff_probe"],
			toolChoice: undefined,
		});
	});

	test("generateHandoffFromContext keeps tool_choice none when its payload hook adds a provider-run tool", async () => {
		// The decision follows the request as sent: a hook that adds the gateway's `web_search` to a request that
		// declared only the client's tool must leave it with `none`, or the gateway would run the search.
		const added = { name: "web_search", description: "Searches the web.", input_schema: { type: "object" } };
		expect(await umansHandoffWire([createHandoffTool()], tools => [...tools, added])).toEqual({
			tools: ["handoff_probe", "web_search"],
			toolChoice: { type: "none" },
		});
	});

	test("generateHandoffFromContext sends no tool_choice when its payload hook removes the provider-run tool", async () => {
		expect(
			await umansHandoffWire([createHandoffTool(), { ...createHandoffTool(), name: "web_search" }], tools =>
				tools.filter(tool => tool.name !== "web_search"),
			),
		).toEqual({ tools: ["handoff_probe"], toolChoice: undefined });
	});

	test("generateHandoffFromContext sends its headers, tools and tool_choice from one header resolution", async () => {
		// The Umans model's configured headers turn the gateway's web search off the first time they are read and on
		// every time after. The request must send what it decided on: the gateway's own `web_search` with `none`, or
		// the client's renamed tool with no `tool_choice`, never the gateway's search with no `tool_choice`.
		let resolutions = 0;
		const umans = {
			...buildModel({
				id: "umans-kimi-k2.7",
				name: "Umans Kimi K2.7",
				api: "anthropic-messages",
				provider: "umans",
				baseUrl: "https://api.code.umans.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8_192,
			}),
			resolveHeaders: async () => ({ "X-Umans-Websearch-Provider": resolutions++ === 0 ? "off" : "native" }),
		};
		const requests: Request[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			const events = [
				{
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [],
						model: "claude",
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Goal\nGo" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 3 },
				},
				{ type: "message_stop" },
			];
			const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [{ ...createHandoffTool(), name: "web_search" }],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		await generateHandoffFromContext(context, umans, { streamOptions: { apiKey: "test", fetch } });

		expect(requests).toHaveLength(1);
		const sent = requests[0]!;
		const body = (await sent.json()) as { tools?: { name: string }[]; tool_choice?: unknown };
		const gatewaySearch = sent.headers.get("x-umans-websearch-provider") === "native";
		expect({ gatewaySearch, tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual(
			gatewaySearch
				? { gatewaySearch, tools: ["web_search"], toolChoice: { type: "none" } }
				: { gatewaySearch, tools: ["_web_search"], toolChoice: undefined },
		);
	});

	test("generateHandoffFromContext asks a reply that stopped for a tool call again with the same tools and tool_choice none", async () => {
		// `none` forbids every call. The tools stay as they were: taking them off would change the cached prefix from
		// its first block, and a request whose history holds tool calls and results but declares no tools can be refused.
		const requests: Request[] = [];
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			const turn = requests.length;
			const events =
				turn === 1
					? [
							{
								type: "message_start",
								message: {
									id: "msg_1",
									type: "message",
									role: "assistant",
									content: [],
									model: "claude",
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 10, output_tokens: 0 },
								},
							},
							{
								type: "content_block_start",
								index: 0,
								content_block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
							},
							{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
							{ type: "content_block_stop", index: 0 },
							{
								type: "message_delta",
								delta: { stop_reason: "tool_use", stop_sequence: null },
								usage: { output_tokens: 3 },
							},
							{ type: "message_stop" },
						]
					: [
							{
								type: "message_start",
								message: {
									id: "msg_2",
									type: "message",
									role: "assistant",
									content: [],
									model: "claude",
									stop_reason: null,
									stop_sequence: null,
									usage: { input_tokens: 10, output_tokens: 0 },
								},
							},
							{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
							{
								type: "content_block_delta",
								index: 0,
								delta: { type: "text_delta", text: "## Goal\nGo on without tools" },
							},
							{ type: "content_block_stop", index: 0 },
							{
								type: "message_delta",
								delta: { stop_reason: "end_turn", stop_sequence: null },
								usage: { output_tokens: 3 },
							},
							{ type: "message_stop" },
						];
			const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [createHandoffTool()],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, getTestModel(), {
			streamOptions: { apiKey: "test", fetch },
		});

		expect(requests).toHaveLength(2);
		const [first, retry] = (await Promise.all(requests.map(request => request.json()))) as Array<{
			tools?: { name: string }[];
			tool_choice?: unknown;
		}>;
		expect(first?.tool_choice).toBeUndefined();
		expect({ tools: retry?.tools, toolChoice: retry?.tool_choice }).toEqual({
			tools: first?.tools,
			toolChoice: { type: "none" },
		});
		expect(document).toBe("## Goal\nGo on without tools");
	});

	test("generateHandoffFromContext asks a reply that ends its turn on a tool call again with tool_choice none", async () => {
		// Claude can end its turn (`end_turn`) on a tool call, which the adapter reads as a plain stop: that reply holds
		// no document either, and `/handoff` would fail on its empty text. The retry keeps the tools and system prompt
		// of the first request, and the call runs nowhere.
		const tool = createHandoffTool();
		const executed = vi.spyOn(tool, "execute");
		const { requests, fetch } = recordingFetch(turn =>
			turn === 1
				? sseBlocksReply([
						{
							block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
							deltas: [{ type: "input_json_delta", partial_json: "{}" }],
						},
					])
				: sseBlocksReply([
						{
							block: { type: "text", text: "" },
							deltas: [{ type: "text_delta", text: "## Goal\nGo on without tools" }],
						},
					]),
		);
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [tool],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, getTestModel(), {
			streamOptions: { apiKey: "test", fetch },
		});

		const [first, ...later] = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(first?.tool_choice).toBeUndefined();
		expect(later.map(body => body.tool_choice)).toEqual([{ type: "none" }]);
		expect(later.map(body => JSON.stringify([body.tools, body.system]))).toEqual([
			JSON.stringify([first?.tools, first?.system]),
		]);
		expect(executed).not.toHaveBeenCalled();
		expect(document).toBe("## Goal\nGo on without tools");
	});

	test("generateHandoffFromContext keeps the auto reply's text on Anthropic after an auto-only tool_choice rejection", async () => {
		// The Umans gateway runs its own `web_search`, so the handoff keeps `none`, which this endpoint refuses. The
		// `auto` retry's text is the document even when that reply also calls a tool: a further `none` request would be
		// refused the same way.
		const umans = { ...getTestModel(), provider: "umans", baseUrl: "https://api.code.umans.ai" };
		const { requests, fetch } = recordingFetch(turn =>
			turn === 2
				? sseBlocksReply(
						[
							{ block: { type: "text", text: "" }, deltas: [{ type: "text_delta", text: "## Goal\nGo on" }] },
							{
								block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
								deltas: [{ type: "input_json_delta", partial_json: "{}" }],
							},
						],
						"tool_use",
					)
				: Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: "Only a tool_choice of 'auto' is supported for this model",
							},
						},
						{ status: 400 },
					),
		);
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [createHandoffTool(), { ...createHandoffTool(), name: "web_search" }],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, umans, {
			streamOptions: { apiKey: "test", fetch, headers: { "X-Umans-Websearch-Provider": "native" } },
		});

		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([{ type: "none" }, { type: "auto" }]);
		expect(document).toBe("## Goal\nGo on");
	});

	test("generateHandoffFromContext keeps the first reply's text on Anthropic when the none retry gets an auto-only tool_choice rejection", async () => {
		// With only the client's `handoff_probe`, the first request goes out with no `tool_choice` (which Anthropic
		// reads as `auto`). If that reply stops for a tool call and the endpoint refuses the `none` retry with the
		// auto-only 400, the handoff returns the first reply's text instead of throwing.
		const { requests, fetch } = recordingFetch((_turn, body) =>
			(body.tool_choice as { type?: string } | undefined)?.type === "none"
				? Response.json(
						{
							type: "error",
							error: {
								type: "invalid_request_error",
								message: "Only a tool_choice of 'auto' is supported for this model",
							},
						},
						{ status: 400 },
					)
				: sseBlocksReply(
						[
							{ block: { type: "text", text: "" }, deltas: [{ type: "text_delta", text: "## Goal\nGo on" }] },
							{
								block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
								deltas: [{ type: "input_json_delta", partial_json: "{}" }],
							},
						],
						"tool_use",
					),
		);
		const context = {
			systemPrompt: ["Live system prompt"],
			tools: [createHandoffTool()],
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const document = await generateHandoffFromContext(context, getTestModel(), {
			streamOptions: { apiKey: "test", fetch },
		});

		expect(document).toBe("## Goal\nGo on");
		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([undefined, { type: "none" }]);
	});

	test("generateHandoffFromContext surfaces unrelated provider 400 without retrying", async () => {
		const completeSimpleSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(createAssistantError(400, "400 Bad Request: unsupported max_tokens; param=max_tokens"));
		const model = getOpenAIModel();
		const tools = [createHandoffTool()];
		const context = {
			systemPrompt: ["Live system prompt"],
			tools,
			messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
		};

		const error = await generateHandoffFromContext(context, model, {
			streamOptions: {
				apiKey: "test-key",
				sessionId: "sess-unrelated-400:side:42",
				promptCacheKey: "sess-unrelated-400",
				reasoning: Effort.Medium,
			},
		}).catch((caught: unknown) => caught);

		if (!(error instanceof Error)) throw new Error("Expected handoff generation to reject");
		expect(error.message).toContain("unsupported max_tokens");
		expect(completeSimpleSpy).toHaveBeenCalledTimes(1);
		const call = completeSimpleSpy.mock.calls[0];
		if (!call) throw new Error("Expected completeSimple call");
		const [, calledContext, options] = call;
		expect(calledContext).toBe(context);
		expect(calledContext.tools).toBe(tools);
		expect(options).toMatchObject({
			apiKey: "test-key",
			sessionId: "sess-unrelated-400:side:42",
			promptCacheKey: "sess-unrelated-400",
			toolChoice: "none",
			reasoning: Effort.Medium,
		});
	});

	test("generateHandoffFromContext rejects output cut off at the length limit without retrying", async () => {
		const completeImpl = vi.fn(async () => ({
			...createAssistantMessage([{ type: "text", text: "## Next Steps\nContinue by" }]),
			stopReason: "length" as const,
		}));
		const error = await generateHandoffFromContext(
			{
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "prepare handoff", timestamp: 1 }],
			},
			getTestModel(),
			{ streamOptions: { apiKey: "test-key" }, completeImpl },
		).catch((caught: unknown) => caught);

		expect((error as Error).message).toBe(
			"Handoff generation failed: model output ended incomplete (stopReason: length)",
		);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});
});
