import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	createCompactionSummaryMessage,
	defaultConvertToLlm,
	generateHandoff,
	generateHandoffFromContext,
	HandoffLengthError,
	MAX_HANDOFF_TOKENS,
	MAX_SUMMARY_TOKENS,
} from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const openai = getBundledModel("openai", "gpt-5.4");
const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
	createAssistantMessage([{ type: "text", text }], stopReason);
const errorReply = (errorMessage: string): AssistantMessage => ({
	...createAssistantMessage([], "error"),
	errorStatus: 400,
	errorMessage,
});

const probeSchema = type({ note: type("string").optional() });
const probeTool: AgentTool<typeof probeSchema> = {
	name: "handoff_probe",
	label: "Handoff Probe",
	description: "Confirms handoff requests keep live tools available.",
	parameters: probeSchema,
	intent: "omit",
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

const handoffContext = () => ({
	systemPrompt: ["Live system prompt"],
	tools: [probeTool],
	messages: [{ role: "user" as const, content: "prepare handoff", timestamp: 1 }],
});
const routing = { apiKey: "test-key", sessionId: "sess-1:side:42", promptCacheKey: "sess-1" };

interface WireRequest {
	system?: unknown;
	tools?: { name: string }[];
	tool_choice?: unknown;
	messages?: unknown[];
}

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
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function recordingFetch(answer: (turn: number, body: WireRequest) => Response) {
	const requests: Request[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push(request);
		return answer(requests.length, (await request.clone().json()) as WireRequest);
	};
	return { requests, fetch };
}

const textBlock = { block: { type: "text", text: "" }, deltas: [{ type: "text_delta", text: "## Goal\nGo on" }] };
const toolBlock = {
	block: { type: "tool_use", id: "toolu_1", name: "handoff_probe", input: {} },
	deltas: [{ type: "input_json_delta", partial_json: "{}" }],
};
const autoOnlyError = () =>
	Response.json(
		{
			type: "error",
			error: { type: "invalid_request_error", message: "Only a tool_choice of 'auto' is supported for this model" },
		},
		{ status: 400 },
	);

const UMANS = "https://api.code.umans.ai";

async function umansHandoffWire(
	tools: AgentTool<typeof probeSchema>[],
	rewrite: (tools: { name: string }[]) => unknown[] = tools => tools,
) {
	const { requests, fetch } = recordingFetch(() => sseBlocksReply([textBlock]));
	await generateHandoffFromContext(
		{ ...handoffContext(), tools },
		{ ...model, provider: "umans", baseUrl: UMANS },
		{
			streamOptions: {
				apiKey: "test",
				fetch,
				headers: { "X-Umans-Websearch-Provider": "native" },
				onPayload: payload => {
					const body = payload as WireRequest;
					return { ...body, tools: rewrite(body.tools ?? []) };
				},
			},
		},
	);
	expect(requests).toHaveLength(1);
	const body = (await requests[0]!.json()) as WireRequest;
	return { tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("handoff summary injection", () => {
	// Regression: without handoff-specific framing the successor misreads the
	// document's first-person "Next Steps" as fresh user instructions, or tries
	// to write the handoff again.
	const document = "## Goal\nContinue the resize fix.\n\n## Next Steps\n1. Run the focused test";

	function convertedText(method: string): string {
		const message = createCompactionSummaryMessage(document, 1000, new Date().toISOString(), { method });
		const [converted] = defaultConvertToLlm([message]);
		const block = Array.isArray(converted?.content) ? converted.content[0] : undefined;
		if (block?.type !== "text") throw new Error("Expected a leading text block");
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
	test("generates handoff with the live cache prefix and tool use disabled", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage([
				{ type: "text", text: "## Goal\nContinue" },
				{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
				{ type: "text", text: "## Next Steps\n1. Run the focused test" },
			]),
		);
		const systemPrompt = ["Live system prompt"];
		const tools: AgentTool[] = [];
		const messages: AgentMessage[] = [{ role: "user", content: "start work", timestamp: 1 }, reply("started")];

		const document = await generateHandoff(messages, model, "test-key", {
			systemPrompt,
			tools,
			customInstructions: "preserve failing test name",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});

		expect(document).toBe("## Goal\nContinue\n## Next Steps\n1. Run the focused test");
		expect(spy).toHaveBeenCalledTimes(1);
		const [calledModel, context, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(context.systemPrompt).toBe(systemPrompt);
		expect(context.tools).toBe(tools);
		expect(context.messages[0]).toMatchObject({ role: "user", content: "start work" });
		expect(options).toMatchObject({
			apiKey: "test-key",
			reasoning: Effort.High,
			toolChoice: "none",
			initiatorOverride: "agent",
			metadata: { session: "handoff-test" },
		});
		const prompt = context.messages.at(-1)!;
		expect(prompt).toMatchObject({ role: "user", attribution: "agent" });
		expect((prompt.content as { text: string }[])[0]!.text).toContain("preserve failing test name");
	});

	test("generateHandoffFromContext forwards the context and cache routing, overriding reasoning and toolChoice", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("## Goal\nGo"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			// Caller-provided reasoning/toolChoice must be overridden by the handoff contract.
			streamOptions: { ...routing, reasoning: Effort.Low, toolChoice: "auto" },
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nGo");
		const [calledModel, calledContext, options] = spy.mock.calls[0]!;
		expect(calledModel).toBe(model);
		expect(calledContext).toBe(context);
		expect(options).toMatchObject({ ...routing, toolChoice: "none", reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext retries auto-only tool_choice rejection with live tools", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				errorReply("400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice"),
			)
			.mockResolvedValueOnce(reply("## Goal\nRecovered on retry"));
		const context = handoffContext();

		const document = await generateHandoffFromContext(context, model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

		expect(document).toBe("## Goal\nRecovered on retry");
		expect(spy.mock.calls.map(([, ctx, options]) => [ctx, options?.toolChoice])).toEqual([
			[context, "none"],
			[context, "auto"],
		]);
		expect(spy.mock.calls[1]![2]).toMatchObject({ ...routing, reasoning: Effort.Medium });
	});

	test("generateHandoffFromContext never retries with callable tools on the live session", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(
				errorReply("400 Bad Request: Only a tool_choice of 'auto' is supported for this model; param=tool_choice"),
			);
		await expect(
			generateHandoffFromContext(handoffContext(), model, { streamOptions: routing, liveSession: true }),
		).rejects.toThrow("tool_choice");
		expect(spy.mock.calls.map(([, , options]) => options?.toolChoice)).toEqual(["none"]);
	});

	test("generateHandoffFromContext resends a transient failure on a fork but never on the live session", async () => {
		const overloaded = () => ({ ...errorReply("529 overloaded_error: Overloaded"), errorStatus: 529 });
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(overloaded())
			.mockResolvedValue(reply("## Goal\nGo"));
		const run = (liveSession: boolean) =>
			generateHandoffFromContext(handoffContext(), model, { streamOptions: routing, liveSession });
		expect(await run(false)).toBe("## Goal\nGo");
		expect(spy).toHaveBeenCalledTimes(2);

		spy.mockClear();
		spy.mockResolvedValueOnce(overloaded());
		await expect(run(true)).rejects.toThrow("Overloaded");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext surfaces unrelated provider 400 without retrying", async () => {
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(errorReply("400 Bad Request: unsupported max_tokens; param=max_tokens"));

		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: routing,
			thinkingLevel: ThinkingLevel.Medium,
		});

		await expect(promise).rejects.toThrow("unsupported max_tokens");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	// A stand-in whose document needs `documentTokens` of output: a smaller cap ends it at the length limit.
	const documentNeeding = (documentTokens: number) =>
		vi.fn(async (_model: unknown, _context: unknown, options: { maxTokens?: number; reasoning?: Effort }) =>
			options.maxTokens !== undefined && options.maxTokens < documentTokens
				? reply("## Goal\nContinue the long session by", "length")
				: reply("## Goal\nContinue the long session"),
		);

	test("generateHandoffFromContext gives a 20,000-token document room to finish", async () => {
		const completeImpl = documentNeeding(20_000);
		const text = await generateHandoffFromContext(handoffContext(), openai, {
			streamOptions: { apiKey: "test-key" },
			completeImpl,
		});
		expect(text).toBe("## Goal\nContinue the long session");
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});

	test("generateHandoffFromContext bounds the document by the model's output limit and MAX_HANDOFF_TOKENS", async () => {
		const completeImpl = documentNeeding(1);
		const send = (target: typeof model) =>
			generateHandoffFromContext(handoffContext(), target, {
				// A caller's own cap does not replace the handoff bound.
				streamOptions: { apiKey: "test-key", maxTokens: 1_000_000 },
				completeImpl,
			});
		await send({ ...openai, maxTokens: 128_000, contextWindow: 1_000_000 });
		await send({ ...openai, maxTokens: 24_000, contextWindow: 1_000_000 });
		await send({ ...openai, maxTokens: null as never, contextWindow: 1_000_000 });
		expect(completeImpl.mock.calls.map(call => call[2].maxTokens)).toEqual([
			MAX_HANDOFF_TOKENS,
			24_000,
			MAX_HANDOFF_TOKENS,
		]);
		expect(MAX_HANDOFF_TOKENS).toBe(64_000);
		expect(MAX_HANDOFF_TOKENS).toBeGreaterThan(MAX_SUMMARY_TOKENS);
	});

	test("generateHandoffFromContext never asks for more output than the window has left", async () => {
		const completeImpl = documentNeeding(1);
		// A small local model: a 32k window, 8k of it prompt, that declares a 32k output limit.
		const small = { ...openai, maxTokens: 32_768, contextWindow: 32_768 };
		const context = {
			...handoffContext(),
			messages: [{ role: "user" as const, content: "word ".repeat(8_000), timestamp: 1 }],
		};
		await generateHandoffFromContext(context, small, { streamOptions: { apiKey: "test-key" }, completeImpl });
		const sent = completeImpl.mock.calls[0]![2].maxTokens!;
		expect(sent).toBeLessThan(32_768 - 8_000);
		expect(sent).toBeGreaterThan(MAX_SUMMARY_TOKENS);
	});

	test("generateHandoffFromContext asks for no more than the caller's room", async () => {
		const completeImpl = documentNeeding(1);
		const send = (maxTokens: number | undefined) =>
			generateHandoffFromContext(
				handoffContext(),
				{ ...openai, maxTokens: 128_000, contextWindow: 1_000_000 },
				{
					streamOptions: { apiKey: "test-key" },
					completeImpl,
					maxTokens,
				},
			);
		await send(20_000);
		await send(500_000);
		await send(undefined);
		expect(completeImpl.mock.calls.map(call => call[2].maxTokens)).toEqual([
			20_000,
			MAX_HANDOFF_TOKENS,
			MAX_HANDOFF_TOKENS,
		]);
	});

	test("generateHandoffFromContext keeps a conversation-shaped request's reasoning", async () => {
		const completeImpl = vi.fn(
			async (_model: unknown, _context: unknown, _options: { maxTokens?: number; reasoning?: Effort }) =>
				reply("## Goal\nContinue"),
		);
		await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key", reasoning: Effort.Low },
			completeImpl,
			thinkingLevel: ThinkingLevel.Medium,
			conversationShaped: true,
		});
		const options = completeImpl.mock.calls[0]![2];
		expect(options.reasoning).toBe(Effort.Low);
		expect(options.maxTokens).toBe(Math.min(model.maxTokens!, MAX_HANDOFF_TOKENS));
	});

	test("generateHandoffFromContext rejects output cut off at the length limit without retrying, naming the limit", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { maxTokens?: number }) =>
			reply("## Next Steps\nContinue by", "length"),
		);
		const promise = generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test-key" },
			completeImpl,
		});
		await expect(promise).rejects.toThrow(
			"Handoff generation failed: model output ended incomplete (stopReason: length)",
		);
		const error = await promise.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HandoffLengthError);
		expect((error as HandoffLengthError).maxTokens).toBe(completeImpl.mock.calls[0]![2].maxTokens!);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});
});

describe("tool-free handoff requests", () => {
	const toolCallReply = () =>
		createAssistantMessage(
			[
				{ type: "text", text: "## Goal\nGo on" },
				{ type: "toolCall", id: "call_1", name: probeTool.name, arguments: {} },
			],
			"toolUse",
		);

	test("asks an Anthropic Messages model with no tool choice on the wire, and other models with none", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("## Goal\nGo"));
		await generateHandoffFromContext(handoffContext(), model, { streamOptions: routing });
		await generateHandoffFromContext(handoffContext(), openai, { streamOptions: routing });
		expect(spy.mock.calls.map(([, , options]) => [options?.toolChoice, options?.toolFreeTurn])).toEqual([
			["none", true],
			["none", false],
		]);
	});

	test.each(["toolUse", "stop"] as const)(
		"asks once more with a hard none after a %s reply ending on a tool call",
		async stopReason => {
			const toolCall: ToolCall = { type: "toolCall", id: "call_1", name: probeTool.name, arguments: {} };
			const spy = vi
				.spyOn(ai, "completeSimple")
				.mockResolvedValueOnce({ ...reply("Let me check first."), content: [toolCall], stopReason })
				.mockResolvedValueOnce(reply("## Goal\nFinish the probe"));
			const context = handoffContext();
			expect(await generateHandoffFromContext(context, model, { streamOptions: routing })).toBe(
				"## Goal\nFinish the probe",
			);
			expect(spy.mock.calls.map(([, ctx, options]) => [ctx, options?.toolChoice, options?.toolFreeTurn])).toEqual([
				[context, "none", true],
				[context, "none", false],
			]);
		},
	);

	test("keeps hard none while the provider runs an attached search tool", async () => {
		expect(await umansHandoffWire([{ ...probeTool, name: "web_search" }])).toEqual({
			tools: ["web_search"],
			toolChoice: { type: "none" },
		});
	});

	test("omits tool_choice when only client tools are attached", async () => {
		expect(await umansHandoffWire([probeTool])).toEqual({ tools: ["handoff_probe"], toolChoice: undefined });
	});

	test("keeps none when the payload hook adds a provider-run tool", async () => {
		expect(
			await umansHandoffWire([probeTool], tools => [
				...tools,
				{ name: "web_search", description: "Search", input_schema: { type: "object" } },
			]),
		).toEqual({ tools: ["handoff_probe", "web_search"], toolChoice: { type: "none" } });
	});

	test("omits tool_choice when the payload hook removes the provider-run tool", async () => {
		expect(
			await umansHandoffWire([probeTool, { ...probeTool, name: "web_search" }], tools =>
				tools.filter(tool => tool.name !== "web_search"),
			),
		).toEqual({ tools: ["handoff_probe"], toolChoice: undefined });
	});

	test("sends headers, tools and choice from one header resolution", async () => {
		let resolutions = 0;
		const umans = {
			...buildModel({
				id: "umans-kimi-k2.7",
				name: "Umans Kimi K2.7",
				api: "anthropic-messages",
				provider: "umans",
				baseUrl: UMANS,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			}),
			resolveHeaders: async () => ({ "X-Umans-Websearch-Provider": resolutions++ === 0 ? "off" : "native" }),
		};
		const { requests, fetch } = recordingFetch(() => sseBlocksReply([textBlock]));
		await generateHandoffFromContext({ ...handoffContext(), tools: [{ ...probeTool, name: "web_search" }] }, umans, {
			streamOptions: { apiKey: "test", fetch },
		});
		expect(requests).toHaveLength(1);
		const sent = requests[0]!;
		const body = (await sent.json()) as WireRequest;
		const gatewaySearch = sent.headers.get("x-umans-websearch-provider") === "native";
		expect({ tools: body.tools?.map(tool => tool.name), toolChoice: body.tool_choice }).toEqual(
			gatewaySearch
				? { tools: ["web_search"], toolChoice: { type: "none" } }
				: { tools: ["_web_search"], toolChoice: undefined },
		);
	});

	test.each(["tool_use", "end_turn"])(
		"keeps the whole wire prefix for a hard-none request after a %s tool call",
		async stopReason => {
			const executed = vi.spyOn(probeTool, "execute");
			const { requests, fetch } = recordingFetch(turn =>
				turn === 1 ? sseBlocksReply([toolBlock], stopReason) : sseBlocksReply([textBlock]),
			);
			const document = await generateHandoffFromContext(handoffContext(), model, {
				streamOptions: { apiKey: "test", fetch },
			});
			const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
			expect(bodies.map(body => body.tool_choice)).toEqual([undefined, { type: "none" }]);
			expect(bodies[1]?.tools).toEqual(bodies[0]?.tools);
			expect(bodies[1]?.system).toEqual(bodies[0]?.system);
			expect(bodies[1]?.messages).toEqual(bodies[0]?.messages);
			expect(executed).not.toHaveBeenCalled();
			expect(document).toBe("## Goal\nGo on");
		},
	);

	test("keeps the auto retry's text without another none retry", async () => {
		const { requests, fetch } = recordingFetch(turn =>
			turn === 2 ? sseBlocksReply([textBlock, toolBlock], "tool_use") : autoOnlyError(),
		);
		const context = { ...handoffContext(), tools: [probeTool, { ...probeTool, name: "web_search" }] };
		const document = await generateHandoffFromContext(
			context,
			{ ...model, provider: "umans", baseUrl: UMANS },
			{ streamOptions: { apiKey: "test", fetch, headers: { "X-Umans-Websearch-Provider": "native" } } },
		);
		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([{ type: "none" }, { type: "auto" }]);
		expect(document).toBe("## Goal\nGo on");
	});

	test("keeps the first reply's text when hard none is refused as auto-only", async () => {
		const { requests, fetch } = recordingFetch((_turn, body) =>
			(body.tool_choice as { type?: string } | undefined)?.type === "none"
				? autoOnlyError()
				: sseBlocksReply([textBlock, toolBlock], "tool_use"),
		);
		const document = await generateHandoffFromContext(handoffContext(), model, {
			streamOptions: { apiKey: "test", fetch },
		});
		const bodies = (await Promise.all(requests.map(request => request.json()))) as WireRequest[];
		expect(bodies.map(body => body.tool_choice)).toEqual([undefined, { type: "none" }]);
		expect(document).toBe("## Goal\nGo on");
	});

	test("does not ask a model other than Anthropic Messages again after a tool call", async () => {
		const completeImpl = vi.fn(async () => toolCallReply());
		expect(await generateHandoffFromContext(handoffContext(), openai, { streamOptions: routing, completeImpl })).toBe(
			"## Goal\nGo on",
		);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});

	test("asks again at most once even when the hard-none reply still ends on a tool call", async () => {
		const completeImpl = vi.fn(async () => toolCallReply());
		expect(await generateHandoffFromContext(handoffContext(), model, { streamOptions: routing, completeImpl })).toBe(
			"## Goal\nGo on",
		);
		expect(completeImpl).toHaveBeenCalledTimes(2);
	});

	test("sends the live session's request once, with no tool choice, even when its reply ends on a tool call", async () => {
		const completeImpl = vi.fn(async (_model: unknown, _context: unknown, _options: { toolFreeTurn?: boolean }) =>
			toolCallReply(),
		);
		expect(
			await generateHandoffFromContext(handoffContext(), model, {
				streamOptions: routing,
				completeImpl,
				liveSession: true,
			}),
		).toBe("## Goal\nGo on");
		expect(completeImpl.mock.calls.map(([, , options]) => options.toolFreeTurn)).toEqual([true]);
	});
});
