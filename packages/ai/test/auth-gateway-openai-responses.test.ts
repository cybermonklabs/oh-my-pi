import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, MOCK_API, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
	convertOpenAICodexResponsesTools,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
<<<<<<< HEAD
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
||||||| 571236a1085b
=======
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
>>>>>>> 899836acd5f0
import { encodeResponse, encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { ResponseInput } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import type { AssistantMessage, AssistantMessageEvent, Context, ModelSpec, ToolCall } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import capturedCodex0154Tools from "./fixtures/codex-0154-additional-tools.json" with { type: "json" };
import { createCodexModel } from "./helpers";
import { assistant, eventsFor, readSse, type SseFrame, startMockGateway, streamOf, usage } from "./helpers/tai7";

/** The placeholder a client presents to the test gateways as its key: their `bearerTokens` accept it. */
const GATEWAY_PLACEHOLDER = "test-token";

const responsesModel = (id: string, spec: Partial<ModelSpec<"openai-responses">> = {}) =>
	buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...spec,
	});
const replayInput = (context: Context, model = responsesModel("gpt-5.6-sol")) =>
	buildResponsesInput({ model, context, strictResponsesPairing: true, supportsImageDetailOriginal: true });
const responsesAssistant = (content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}) =>
	assistant(content, {
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		timestamp: 1_700_000_000_000,
		...overrides,
	});
const astra = () => createCodexModel("gpt-6-astra", { applyPatchToolType: "freeform" });

interface ResponsesItem {
	type: string;
	[key: string]: unknown;
}
const encodeFrames = (message: AssistantMessage, events: AssistantMessageEvent[] = eventsFor(message)) =>
	readSse(encodeStream(streamOf(events), "gpt-5-requested"));
const framesOf = (frames: SseFrame[], event: string) =>
	frames.filter(frame => frame.event === event).map(frame => frame.data);
/** Items of `type` from output_item.added/done frames, in order. */
function itemsOf(frames: SseFrame[], type: string): ResponsesItem[] {
	const items = frames
		.filter(frame => frame.event === "response.output_item.added" || frame.event === "response.output_item.done")
		.map(frame => frame.data.item as ResponsesItem);
	return items.filter(item => item.type === type);
}

describe("openai-responses parseRequest", () => {
	it("parses an input array with mixed message + reasoning + function_call + function_call_output", () => {
		const reasoningItem = {
			type: "reasoning",
			id: "rs_abc",
			summary: [{ type: "summary_text", text: "Arithmetic." }],
		};
		const parsed = parseRequest({
			model: "gpt-5.3-codex-spark",
			instructions: "You are X",
			input: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "what's 2+2?" }] },
				{
					type: "message",
					role: "assistant",
					id: "msg_commentary",
					phase: "commentary",
					content: [
						{ type: "output_text", text: "Let me " },
						{ type: "output_text", text: "think." },
					],
				},
				reasoningItem,
				{ type: "function_call", id: "fc_item_999", call_id: "call_42", name: "math", arguments: '{"a":2,"b":2}' },
				{ type: "function_call_output", call_id: "call_42", output: "4" },
			],
			tools: [{ type: "function", name: "math", parameters: { type: "object" }, strict: true }],
			tool_choice: { type: "function", name: "math" },
			max_output_tokens: 1024,
			temperature: 0.1,
			top_p: 0.9,
			reasoning: { effort: "high", summary: "detailed" },
			store: true,
			previous_response_id: "resp_prev",
			stream: true,
		});

		expect(parsed).toMatchObject({ modelId: "gpt-5.3-codex-spark", stream: true });
		expect(parsed.context.systemPrompt).toEqual(["You are X"]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: "what's 2+2?" },
			{
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.3-codex-spark",
				content: [
					{
						type: "text",
						text: "Let me think.",
						textSignature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
					},
					{
						type: "thinking",
						thinking: "Arithmetic.",
						thinkingSignature: JSON.stringify(reasoningItem),
						itemId: "rs_abc",
					},
					// call_id and item id are distinct.
					{
						type: "toolCall",
						id: "call_42",
						name: "math",
						arguments: { a: 2, b: 2 },
						thoughtSignature: "fc_item_999",
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "call_42",
				toolName: "math",
				content: [{ type: "text", text: "4" }],
				isError: false,
			},
		]);
		expect(parsed.context.tools).toMatchObject([{ name: "math", strict: true }]);
		expect(parsed.options).toMatchObject({
			maxOutputTokens: 1024,
			temperature: 0.1,
			topP: 0.9,
			toolChoice: { name: "math" },
			reasoning: Effort.High,
		});
		// Only summary "none" hides thinking; `store`/`previous_response_id` are not plumbed through.
		expect(parsed.options.hideThinkingSummary).toBeUndefined();
		expect(parsed.options.extra).toBeUndefined();
	});

	it.each(["off", "none"])("forwards effort %s as Codex none", async effort => {
		const { context, options } = parseRequest({ model: "gpt-6-astra", input: "hi", reasoning: { effort } });
		const body = await buildTransformedCodexRequestBody(astra(), context, {
			forceReasoningOff: options.forceReasoningOff,
		});
		expect(body.reasoning?.effort).toBe("none");
	});

	it("requests a summary without overriding the provider's default effort", async () => {
		const { context, options } = parseRequest({ model: "gpt-6-astra", input: "hi", reasoning: { summary: "auto" } });
		const body = await buildTransformedCodexRequestBody(astra(), context, {
			reasoningSummary: options.reasoningSummary,
		});
		expect(body.reasoning).toEqual({ summary: "auto" });
	});

	it("requests a summary without forcing an effort on OpenAI Responses hosts", () => {
		const { context, options } = parseRequest({ model: "gpt-5.2", input: "hi", reasoning: { summary: "detailed" } });
		const { params } = buildParams(
			responsesModel("gpt-5.2"),
			context,
			{ reasoningSummary: options.reasoningSummary },
			undefined,
		);
		expect(params.reasoning).toEqual({ summary: "detailed" });
	});

	it("treats documented null controls as omitted and rejects null in non-nullable fields", () => {
		const parsed = parseRequest({
			model: "m",
			input: "hi",
			temperature: null,
			top_p: null,
			max_output_tokens: null,
			stream: null,
			store: null,
			parallel_tool_calls: null,
			previous_response_id: null,
			service_tier: null,
			reasoning: { effort: "low", summary: null },
		});
		expect(parsed.stream).toBe(false);
		for (const key of [
			"temperature",
			"topP",
			"maxOutputTokens",
			"parallelToolCalls",
			"previousResponseId",
			"serviceTier",
			"hideThinkingSummary",
		]) {
			expect(parsed.options).not.toHaveProperty(key);
		}
		expect(parsed.options.reasoning).toBe(Effort.Low);
		expect(parseRequest({ model: "m", input: "hi", reasoning: null }).options).not.toHaveProperty("reasoning");
		expect(() => parseRequest({ model: "m", input: "hi", prompt_cache_key: null })).toThrow(/prompt_cache_key/);
		expect(() => parseRequest({ model: "m", input: "hi", temperature: "0.5" })).toThrow(/temperature/);
	});

	it("coerces a message item with content:null to an empty content array (Codex #10956)", () => {
		const parsed = parseRequest({ model: "m", input: [{ type: "message", role: "user", content: null }] });
		const empty = parsed.context.messages[0];
		if (empty?.role !== "user") throw new Error("expected user");
		expect(empty.content).toEqual([]);
		// The native replay clone carries `[]` too, never the null.
		expect((empty.providerPayload as { items: Array<{ content?: unknown }> }).items[0]?.content).toEqual([]);
	});

	it("accepts a bare string input, string message content, and system input items", () => {
		expect(parseRequest({ model: "m", input: "hi" }).context.messages).toMatchObject([
			{ role: "user", content: "hi" },
		]);
		const parsed = parseRequest({
			model: "m",
			instructions: "top-level instructions",
			input: [
				{ role: "system", content: "system from easy input" },
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "hi there" },
				{ type: "message", role: "system", content: [{ type: "input_text", text: "structured system" }] },
			],
		});
		expect(parsed.context.systemPrompt).toEqual([
			"top-level instructions",
			"system from easy input",
			"structured system",
		]);
		expect(parsed.context.messages).toMatchObject([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "hi there" }] },
		]);
	});

	it("creates a synthetic assistant when reasoning comes before any assistant message", () => {
		const reasoningItem = { type: "reasoning", id: "rs_x", content: [{ type: "reasoning_text", text: "hmm" }] };
		expect(parseRequest({ model: "m", input: [reasoningItem] }).context.messages).toMatchObject([
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm", thinkingSignature: JSON.stringify(reasoningItem), itemId: "rs_x" },
				],
			},
		]);
	});

	it.each([
		{ name: "a missing model", body: { model: undefined, input: "hi" }, error: /model/ },
		{
			name: "a function output image with an empty source",
			body: {
				input: [
					{
						type: "function_call_output",
						call_id: "c",
						output: [{ type: "input_image", image_url: "", file_id: null }],
					},
				],
			},
			error: /at least one of `image_url` or `file_id`/,
		},
		{
			name: "file blocks in tool outputs",
			body: {
				input: [
					{
						type: "function_call_output",
						call_id: "c",
						output: [{ type: "input_file", filename: "report.pdf", file_data: "opaque" }],
					},
				],
			},
			error: /input_file/,
		},
		{
			name: "raw prompt_cache_options",
			body: { input: "hi", prompt_cache_options: { mode: "explicit", ttl: "30m" } },
			error: "prompt_cache_options and prompt_cache_breakpoint are unsupported",
		},
		{
			name: "a raw prompt_cache_breakpoint",
			body: {
				input: [
					{
						role: "user",
						content: [{ type: "input_text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } }],
					},
				],
			},
			error: "prompt_cache_options and prompt_cache_breakpoint are unsupported",
		},
		{
			name: "malformed known computer items instead of accepting them as opaque hosted items",
			body: { input: [{ type: "computer_call", id: "item_only" }] },
			error: /computer_call|call_id|valid bridged Responses input item/,
		},
	])("rejects $name", ({ body, error }) => {
		expect(() => parseRequest({ model: "gpt-5.6-sol", ...body })).toThrow(error);
	});

	it("preserves canonical multimodal order and nullable fallback sources", () => {
		const imageData = Buffer.from("tool image").toString("base64");
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{ type: "function_call", id: "fc_read", call_id: "call_read", name: "read", arguments: "{}" },
				{
					type: "function_call_output",
					call_id: "call_read",
					output: [
						{
							type: "input_image",
							image_url: `data:image/png;base64,${imageData}`,
							file_id: null,
							detail: "original",
						},
						{ type: "input_text", text: "Read image file [image/png]" },
						{ type: "input_image", image_url: "", file_id: "file_image_123", detail: null },
					],
				},
			],
		});
		expect(parsed.context.messages[1]).toMatchObject({
			role: "toolResult",
			content: [
				{ type: "image", data: imageData, mimeType: "image/png", detail: "original" },
				{ type: "text", text: "Read image file [image/png]" },
				{
					type: "image",
					data: "",
					mimeType: "application/octet-stream",
					providerFile: { provider: "openai", id: "file_image_123" },
				},
			],
		});
	});

	it("concatenates legacy function output text while retaining inline images", () => {
		const imageData = Buffer.from("legacy image").toString("base64");
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{
					type: "function_call_output",
					call_id: "call_legacy",
					output: [
						{ type: "output_text", text: "foo" },
						{ type: "text", text: "bar" },
						{ type: "refusal", refusal: "no" },
						{ type: "input_image", image_url: `data:image/png;base64,${imageData}` },
					],
				},
			],
		});
		expect(parsed.context.messages[0]).toMatchObject({
			role: "toolResult",
			content: [
				{ type: "text", text: "foobar[refusal: no]" },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
		});
	});

	it("round-trips Pi image-read image forms as native function output blocks", () => {
		const imageData = Buffer.from("read tool image").toString("base64");
		const imageUrl = "https://blob.example.invalid/read-image.png";
		const fileId = "file_read_image_123";
		const image = { type: "image" as const, data: imageData, mimeType: "image/png" };
		const context: Context = {
			messages: [
				responsesAssistant([{ type: "toolCall", id: "call_read", name: "read", arguments: {} }], {
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "call_read",
					toolName: "read",
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ ...image, detail: "original" },
						{ ...image, detail: "high", url: imageUrl },
						{ ...image, detail: "low", providerFile: { provider: "openai", id: fileId } },
					],
					isError: false,
					timestamp: 2,
				},
			],
		};
		const outputOf = (input: ResponseInput) => input.find(item => item.type === "function_call_output");

		const wireInput = replayInput(context);
		expect(outputOf(wireInput)).toMatchObject({
			output: [
				{ type: "input_text", text: "Read image file [image/png]" },
				{ type: "input_image", detail: "original", image_url: `data:image/png;base64,${imageData}` },
				{ type: "input_image", detail: "high", image_url: imageUrl },
				{ type: "input_image", detail: "low", file_id: fileId },
			],
		});
		expect(wireInput.some(item => "role" in item && item.role === "user")).toBe(false);

		const parsed = parseRequest({ model: "gpt-5.6-sol", input: wireInput });
		const opaque = { type: "image" as const, data: "", mimeType: "application/octet-stream" };
		expect(parsed.context.messages.find(message => message.role === "toolResult")?.content).toEqual([
			{ type: "text", text: "Read image file [image/png]" },
			{ ...image, detail: "original" },
			{ ...opaque, detail: "high", url: imageUrl },
			{ ...opaque, detail: "low", providerFile: { provider: "openai", id: fileId } },
		]);
		expect(outputOf(replayInput(parsed.context))).toEqual(outputOf(wireInput));
	});

	it("round-trips array-valued custom tool outputs without demoting them", () => {
		const imageUrl = `data:image/png;base64,${Buffer.from("custom tool image").toString("base64")}`;
		const parsed = parseRequest({
			model: "gpt-5.6-sol",
			input: [
				{ type: "custom_tool_call", call_id: "call_patch", name: "apply_patch", input: "*** Begin Patch" },
				{
					type: "custom_tool_call_output",
					call_id: "call_patch",
					output: [
						{ type: "input_text", text: "Rendered patch preview" },
						{ type: "input_image", image_url: imageUrl, detail: "high" },
					],
				},
			],
		});
		expect(parsed.context.messages[1]).toMatchObject({ role: "toolResult", toolName: "apply_patch" });

		const replay = replayInput(parsed.context, responsesModel("gpt-5.6-sol", { applyPatchToolType: "freeform" }));
		expect(replay.find(item => item.type === "custom_tool_call_output")).toMatchObject({
			output: [
				{ type: "input_text", text: "Rendered patch preview" },
				{ type: "input_image", detail: "high", image_url: imageUrl },
			],
		});
		expect(replay.some(item => item.type === "function_call_output")).toBe(false);
	});

	it("parses GA computer tools, calls, screenshot refs, forced choice, and include losslessly", () => {
		const imageUrl = "https://example.invalid/capture/%E2%98%83.png?sig=a%2Fb+c&raw=✓";
		const safetyChecks = [{ id: "safe_1", code: "confirm_domain", message: "Open example.invalid?" }];
		const click = { type: "click", button: "left", x: 17, y: 29, keys: ["SHIFT"] };
		const batch = [
			{ type: "keypress", keys: ["CTRL", "L"] },
			{ type: "type", text: imageUrl },
		];
		const include = ["computer_call_output.output.image_url", "reasoning.encrypted_content"];
		const pairs = [
			{
				wire: { action: click },
				actions: [click],
				checks: safetyChecks,
				screenshot: { type: "computer_screenshot", file_id: "file_电脑_01/%2F" },
				failed: true,
			},
			{
				wire: { actions: batch },
				actions: batch,
				checks: [],
				screenshot: { type: "computer_screenshot", image_url: imageUrl },
			},
			// An explicitly empty batch falls back to the singular action.
			{
				wire: { actions: [], action: click },
				actions: [click],
				checks: [],
				screenshot: { type: "computer_screenshot", image_url: imageUrl },
			},
		];
		const parsed = parseRequest({
			model: "gpt-5.4",
			tools: [{ type: "computer" }],
			tool_choice: { type: "computer" },
			include,
			input: pairs.flatMap(({ wire, checks, screenshot, failed }, n) => [
				{
					type: "computer_call",
					id: `item_${n}`,
					call_id: `call_${n}`,
					...wire,
					pending_safety_checks: checks,
					status: "completed",
				},
				{
					type: "computer_call_output",
					call_id: `call_${n}`,
					output: screenshot,
					acknowledged_safety_checks: checks,
					...(failed && { status: "failed" }),
				},
			]),
		});

		expect(parsed.context.tools).toEqual([
			{ name: "computer", description: "", parameters: {}, native: { type: "computer" } },
		]);
		expect(parsed.options).toMatchObject({ toolChoice: { type: "computer" }, include });
		expect(parsed.context.messages).toMatchObject(
			pairs.flatMap(({ actions, checks, screenshot, failed = false }, n) => [
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: `call_${n}`,
							name: "computer",
							arguments: { actions },
							providerMetadata: {
								type: "computer",
								providerItemId: `item_${n}`,
								actions,
								pendingSafetyChecks: checks,
							},
						},
					],
				},
				{
					role: "toolResult",
					content: [],
					isError: failed,
					providerMetadata: { type: "computer", screenshot, acknowledgedSafetyChecks: checks },
				},
			]),
		);
	});

	it.each([
		{ role: "user" as const, carrier: "user", text: "inspect these" },
		{ role: "system" as const, carrier: "developer", text: "Inspect this policy image" },
	])("preserves $role input image and file refs as replayable native payload", ({ role, carrier, text }) => {
		const nativeItem = {
			type: "message" as const,
			role,
			content: [
				{ type: "input_text" as const, text },
				{ type: "input_image" as const, file_id: "file_image_电脑/%2F", detail: "original" as const },
				{
					type: "input_image" as const,
					image_url: "https://example.invalid/image?sig=a%2Fb+✓",
					detail: "auto" as const,
				},
				{ type: "input_file" as const, file_url: "https://example.invalid/context/%E9%9B%AA.pdf?sig=a%2Fb+✓" },
			],
		};
		const parsed = parseRequest({ model: "gpt-5.4", input: [nativeItem] });
		expect(parsed.context.systemPrompt).toBeUndefined();
		// The text carrier holds no `[image:` / `[file:` placeholders.
		expect(parsed.context.messages).toMatchObject([
			{
				role: carrier,
				content: text,
				providerPayload: { type: "openaiResponsesHistory", items: [nativeItem], dt: true },
			},
		]);
		const replay = buildResponsesInput({
			model: responsesModel("gpt-5.4"),
			context: parsed.context,
			strictResponsesPairing: false,
			supportsImageDetailOriginal: true,
			nativeHistory: { replay: true, filterReasoning: false },
		});
		expect(replay).toEqual([nativeItem]);
	});

	it("replays Codex 0.154 additional_tools in original input order without top-level tools", () => {
		const additionalToolsItem = capturedCodex0154Tools.additional_tools[0]!;
		const parsed = parseRequest({
			model: capturedCodex0154Tools.model,
			input: [additionalToolsItem, { type: "message", role: "user", content: "create add.sh" }],
			tool_choice: capturedCodex0154Tools.tool_choice,
			parallel_tool_calls: capturedCodex0154Tools.parallel_tool_calls,
		});
		expect(convertOpenAICodexResponsesTools(parsed.context.tools ?? [], astra())).toEqual([]);
		const replayed = convertCodexResponsesMessages(astra(), parsed.context);
		expect(replayed.filter(item => item.type === "additional_tools")).toHaveLength(1);
		// JSON import widens literals (`role: string`); compare values, not the wire union.
		expect(replayed[0] as unknown).toEqual(additionalToolsItem);
	});

	it.each(["none", "required"] as const)(
		"keeps tool_choice %s when tools arrive only as additional_tools",
		async toolChoice => {
			const parsed = parseRequest({
				model: capturedCodex0154Tools.model,
				input: [
					capturedCodex0154Tools.additional_tools[0]!,
					{ type: "message", role: "user", content: "create add.sh" },
				],
				tool_choice: toolChoice,
			});
			expect(parsed.context.tools).toBeUndefined();
			expect(parsed.options.toolChoice).toBe(toolChoice);
			const body = await buildTransformedCodexRequestBody(astra(), parsed.context, { toolChoice });
			expect(body.tool_choice).toBe(toolChoice);
			expect(body.input?.some(item => item.type === "additional_tools")).toBe(true);
		},
	);

	it("keeps repeated additional_tools declarations in input order", () => {
		const declare = (name: string) => ({
			type: "additional_tools" as const,
			role: "developer" as const,
			tools: [{ type: "namespace" as const, name, description: "", tools: [] }],
		});
		const parsed = parseRequest({
			model: "gpt-6-astra",
			input: [declare("functions"), { type: "message", role: "user", content: "hi" }, declare("clock")],
		});
		expect(convertCodexResponsesMessages(astra(), parsed.context)).toMatchObject([
			declare("functions"),
			{ role: "user" },
			declare("clock"),
		]);
	});

	it("round-trips captured namespaced exec calls through streamed output and history", async () => {
		const roundtrip = capturedCodex0154Tools.roundtrip.input;
		const parsed = parseRequest({ model: capturedCodex0154Tools.model, input: roundtrip });
		const message = parsed.context.messages.find(m => m.role === "assistant");
		if (message?.role !== "assistant") throw new Error("expected assistant tool call");
		const wireCall = { type: "custom_tool_call", name: "exec", namespace: "functions", call_id: "call_wire_probe" };

		expect(encodeResponse(message, capturedCodex0154Tools.model).output).toEqual([
			{ ...wireCall, id: "ctc_wire_probe", input: roundtrip[0]!.input, status: "completed" },
		]);
		const frames = await encodeFrames(message, eventsFor(message, { argumentDeltas: false }));
		expect(itemsOf(frames, "custom_tool_call")).toMatchObject([wireCall, wireCall]);
		expect(convertCodexResponsesMessages(astra(), parsed.context)).toMatchObject([
			{ ...wireCall, input: roundtrip[0]!.input },
			{
				type: "custom_tool_call_output",
				call_id: "call_wire_probe",
				output: roundtrip[1]!.output!.map(block => block.text).join("\n"),
			},
		]);
	});

	it("round-trips namespaced function_call history", () => {
		const call = {
			type: "function_call",
			id: "fc_wait",
			call_id: "call_wait",
			name: "wait",
			namespace: "functions",
			arguments: '{"cell_id":"cell_1"}',
		};
		const parsed = parseRequest({
			model: "gpt-6-astra",
			input: [call, { type: "function_call_output", call_id: "call_wait", output: "done" }],
		});
		const message = parsed.context.messages.find(m => m.role === "assistant");
		if (message?.role !== "assistant") throw new Error("expected assistant function call");
		expect(encodeResponse(message, "gpt-6-astra").output).toEqual([{ ...call, status: "completed" }]);
		expect(
			convertCodexResponsesMessages(createCodexModel("gpt-6-astra"), parsed.context).find(
				item => item.type === "function_call",
			),
		).toMatchObject({ call_id: "call_wait", name: "wait", namespace: "functions" });
	});
});

describe("openai-responses encodeResponse", () => {
	it("encodes reasoning + message + function_call output items", () => {
		const reasoningItem = { type: "reasoning", id: "rs_signed", summary: [{ type: "summary_text", text: "aloud" }] };
		const message = responsesAssistant(
			[
				{
					type: "thinking",
					thinking: "aloud",
					thinkingSignature: JSON.stringify(reasoningItem),
					itemId: "rs_signed",
				},
				{ type: "text", text: "Hello " },
				{ type: "text", text: "world" },
				{
					type: "toolCall",
					id: "call_t1",
					name: "math",
					arguments: { a: 1, b: 2 },
					thoughtSignature: "fc_item_t1",
				},
			],
			{
				usage: usage({ input: 10, output: 20, cacheRead: 4, cacheWrite: 6, reasoningTokens: 5 }),
				stopReason: "toolUse",
			},
		);
		const body = encodeResponse(message, "gpt-5-requested");
		expect(body).toMatchObject({
			id: expect.stringMatching(/^resp_/),
			object: "response",
			status: "completed",
			incomplete_details: null,
			model: "gpt-5-requested",
			created_at: 1_700_000_000,
			usage: {
				input_tokens: 20,
				input_tokens_details: { cached_tokens: 4 },
				output_tokens: 20,
				output_tokens_details: { reasoning_tokens: 5 },
				total_tokens: 40,
			},
		});
		expect(body.output).toMatchObject([
			reasoningItem,
			// Consecutive text collapses into one message item.
			{
				type: "message",
				role: "assistant",
				content: [
					{ type: "output_text", text: "Hello ", annotations: [] },
					{ type: "output_text", text: "world", annotations: [] },
				],
			},
			// The wire id comes from thoughtSignature, distinct from call_id.
			{
				type: "function_call",
				id: "fc_item_t1",
				call_id: "call_t1",
				name: "math",
				arguments: '{"a":1,"b":2}',
				status: "completed",
			},
		]);
		expect((body.output as ResponsesItem[])[0]).toEqual(reasoningItem);
	});

	it("encodes assistant message phase from text signatures", () => {
		const phased = (text: string, id: string, phase: string) => ({
			type: "text" as const,
			text,
			textSignature: JSON.stringify({ v: 1, id, phase }),
		});
		const body = encodeResponse(
			responsesAssistant([
				phased("Update", "msg_commentary", "commentary"),
				phased("Final", "msg_final", "final_answer"),
			]),
			"gpt-5-requested",
		);
		const message = (id: string, phase: string, text: string) => ({
			type: "message",
			id,
			role: "assistant",
			status: "completed",
			phase,
			content: [{ type: "output_text", text, annotations: [] }],
		});
		expect(body.output).toMatchObject([
			message("msg_commentary", "commentary", "Update"),
			message("msg_final", "final_answer", "Final"),
		]);
	});

	it("builds a GA computer_call output item from typed metadata", () => {
		const actions = [
			{ type: "move" as const, x: 400, y: 250, keys: null },
			{ type: "click" as const, button: "left" as const, x: 400, y: 250 },
		];
		const pendingSafetyChecks = [{ id: "safe_click", code: null, message: "Confirm click" }];
		const message = responsesAssistant(
			[
				{
					type: "toolCall",
					id: "call_computer_9",
					name: "computer",
					arguments: { actions },
					providerMetadata: { type: "computer", providerItemId: "item_computer_9", actions, pendingSafetyChecks },
				},
			],
			{ stopReason: "toolUse" },
		);
		expect(encodeResponse(message, "gpt-5.4").output).toEqual([
			{
				type: "computer_call",
				id: "item_computer_9",
				call_id: "call_computer_9",
				actions,
				pending_safety_checks: pendingSafetyChecks,
				status: "completed",
			},
		]);
	});

	it("marks length-limited responses incomplete", () => {
		const body = encodeResponse(
			responsesAssistant([{ type: "text", text: "partial" }], { stopReason: "length" }),
			"m",
		);
		expect(body).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
	});
});

describe("openai-responses encodeStream", () => {
	it("streams reasoning, text, and function-call flows between response.created and response.completed", async () => {
		const frames = await encodeFrames(
			responsesAssistant(
				[
					{ type: "thinking", thinking: "step 1", thinkingSignature: "rs_s1", itemId: "rs_s1" },
					{ type: "text", text: "Hi!" },
					{ type: "toolCall", id: "call_x", name: "math", arguments: { a: 1 }, thoughtSignature: "fc_x" },
				],
				{ usage: usage({ input: 1, output: 2 }), stopReason: "toolUse" },
			),
		);
		const names = frames.map(frame => frame.event);
		expect(frames.at(-1)?.raw).toBe("[DONE]");
		const order = [
			"response.created",
			"response.reasoning_summary_text.delta",
			"response.reasoning_summary_text.done",
			"response.output_text.delta",
			"response.output_text.done",
			"response.function_call_arguments.delta",
			"response.function_call_arguments.done",
			"response.completed",
		].map(name => names.indexOf(name));
		expect(order[0]).toBe(0);
		expect(order).toEqual(order.toSorted((a, b) => a - b));

		const first = (event: string) => framesOf(frames, event)[0];
		expect(first("response.reasoning_summary_text.delta")).toMatchObject({
			item_id: "rs_s1",
			output_index: 0,
			delta: "step 1",
		});
		expect(first("response.output_text.delta")).toMatchObject({
			item_id: expect.stringMatching(/^msg_/),
			output_index: 1,
			delta: "Hi!",
			logprobs: [],
		});
		expect(first("response.output_text.done")).toMatchObject({ text: "Hi!", logprobs: [] });
		expect(itemsOf(frames, "message").at(-1)).toMatchObject({
			status: "completed",
			content: [{ type: "output_text", text: "Hi!", annotations: [] }],
		});
		// Argument deltas stream under a minted fc_* wire id, neither the call id nor the signature.
		expect(first("response.function_call_arguments.delta")).toMatchObject({
			item_id: expect.stringMatching(/^fc_/),
			output_index: 2,
			delta: '{"a":1}',
		});
		expect(first("response.function_call_arguments.delta").item_id).not.toBe("fc_x");
		expect(first("response.function_call_arguments.done")).toMatchObject({
			item_id: "fc_x",
			arguments: '{"a":1}',
			name: "math",
		});
		expect(first("response.completed")).toMatchObject({
			response: {
				status: "completed",
				model: "gpt-5-requested",
				output: [
					{ type: "reasoning" },
					{ type: "message" },
					{ type: "function_call", id: "fc_x", call_id: "call_x", name: "math", arguments: '{"a":1}' },
				],
			},
		});
	});

	it("streams a GA computer_call with provider item id, actions, and safety checks", async () => {
		const actions = [{ type: "scroll" as const, x: 120, y: 240, scroll_x: 0, scroll_y: 650, keys: [] }];
		const pendingSafetyChecks = [{ id: "safe_scroll", code: "scroll_page", message: null }];
		const message = responsesAssistant(
			[
				{
					type: "toolCall",
					id: "call_stream_computer",
					name: "computer",
					arguments: actions[0],
					providerMetadata: {
						type: "computer",
						providerItemId: "item_stream_computer",
						actions,
						pendingSafetyChecks,
					},
				},
			],
			{ stopReason: "toolUse" },
		);
		const frames = await encodeFrames(message, eventsFor(message, { argumentDeltas: false }));
		const item = {
			type: "computer_call",
			id: "item_stream_computer",
			call_id: "call_stream_computer",
			actions,
			pending_safety_checks: pendingSafetyChecks,
		};
		expect(itemsOf(frames, "computer_call")).toEqual([
			{ ...item, status: "in_progress" },
			{ ...item, status: "completed" },
		]);
		expect(frames.map(frame => frame.event)).not.toContain("response.function_call_arguments.delta");
		expect(framesOf(frames, "response.completed")[0]).toMatchObject({
			response: { output: [{ ...item, status: "completed" }] },
		});
	});

	it("keeps interleaved reasoning, text, and computer items open by content index", async () => {
		const computerCall: ToolCall = {
			type: "toolCall",
			id: "call_interleaved",
			name: "computer",
			arguments: {},
			providerMetadata: {
				type: "computer",
				providerItemId: "item_interleaved",
				actions: [{ type: "screenshot" }],
				pendingSafetyChecks: [],
			},
		};
		const partial = responsesAssistant(
			[
				{ type: "thinking", thinking: "think", itemId: "rs_interleaved" },
				computerCall,
				{ type: "text", text: "answer" },
			],
			{ stopReason: "toolUse" },
		);
		const frames = await encodeFrames(partial, [
			{ type: "start", partial },
			{ type: "thinking_start", contentIndex: 0, partial },
			{ type: "toolcall_start", contentIndex: 1, partial },
			{ type: "text_start", contentIndex: 2, partial },
			{ type: "thinking_delta", contentIndex: 0, delta: "think", partial },
			{ type: "text_delta", contentIndex: 2, delta: "answer", partial },
			{ type: "toolcall_end", contentIndex: 1, toolCall: computerCall, partial },
			{ type: "thinking_end", contentIndex: 0, content: "think", partial },
			{ type: "text_end", contentIndex: 2, content: "answer", partial },
			{ type: "done", reason: "toolUse", message: partial },
		]);
		expect(framesOf(frames, "response.reasoning_summary_text.delta")).toMatchObject([{ delta: "think" }]);
		expect(framesOf(frames, "response.output_text.delta")).toMatchObject([{ delta: "answer" }]);
		expect(itemsOf(frames, "computer_call").map(item => item.status)).toContain("completed");
	});

	it("streams assistant message phase from text signatures", async () => {
		const textSignature = JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" });
		const frames = await encodeFrames(responsesAssistant([{ type: "text", text: "Working", textSignature }]));
		const phased = { id: "msg_commentary", phase: "commentary" };
		expect(itemsOf(frames, "message")).toMatchObject([phased, phased]);
		expect(framesOf(frames, "response.completed")[0]).toMatchObject({ response: { output: [phased] } });
	});

	it("routes late tool-call deltas by contentIndex after later parallel starts", async () => {
		const callA: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: { input: "first" } };
		const callB: ToolCall = { type: "toolCall", id: "call_b", name: "read", arguments: { path: "second" } };
		const partial = responsesAssistant([callA, callB], { stopReason: "toolUse" });
		const frames = await encodeFrames(partial, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_start", contentIndex: 1, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"input":"first"}', partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: callA, partial },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"second"}', partial },
			{ type: "toolcall_end", contentIndex: 1, toolCall: callB, partial },
			{ type: "done", reason: "toolUse", message: partial },
		]);
		const args = [
			{ output_index: 0, arguments: '{"input":"first"}' },
			{ output_index: 1, arguments: '{"path":"second"}' },
		];
		expect(framesOf(frames, "response.function_call_arguments.delta")).toMatchObject(
			args.map(({ output_index, arguments: delta }) => ({ output_index, delta })),
		);
		expect(framesOf(frames, "response.function_call_arguments.done")).toMatchObject(args);
		const done = framesOf(frames, "response.output_item.done").map(data => data.item);
		expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: done } }]);
		expect(done).toMatchObject([
			{ call_id: "call_a", name: "edit", arguments: '{"input":"first"}' },
			{ call_id: "call_b", name: "read", arguments: '{"path":"second"}' },
		]);
	});

	it("streams a signed tool call's argument deltas without repeating its signature", async () => {
		// Gemini thought signatures run to tens of KB; one per delta multiplied a streamed call's size.
		const signature = `sig_${"A".repeat(20_000)}`;
		const call: ToolCall = {
			type: "toolCall",
			id: "call_s",
			name: "edit",
			arguments: {},
			thoughtSignature: signature,
		};
		const message = responsesAssistant([call], { stopReason: "toolUse" });
		const frames = await encodeFrames(message, [
			{ type: "start", partial: message },
			{ type: "toolcall_start", contentIndex: 0, partial: message },
			...['{"path":', '"a.ts",', '"text":"x"}'].map(delta => ({
				type: "toolcall_delta" as const,
				contentIndex: 0,
				delta,
				partial: message,
			})),
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message },
			{ type: "done", reason: "toolUse", message },
		]);
		const [added] = framesOf(frames, "response.output_item.added").map(data => data.item as ResponsesItem);
		expect(added.id).toEqual(expect.stringMatching(/^fc_/));
		expect(framesOf(frames, "response.function_call_arguments.delta").map(data => data.item_id)).toEqual([
			added.id,
			added.id,
			added.id,
		]);
		// The finished item still carries the signature, so a client's replay restores it.
		const [done] = framesOf(frames, "response.output_item.done").map(data => data.item as ResponsesItem);
		expect(done.id).toBe(signature);
		const replayed = parseRequest({ model: "m", input: [done] });
		const replayedCall = replayed.context.messages
			.flatMap(entry => (entry.role === "assistant" ? entry.content : []))
			.find(block => block.type === "toolCall");
		expect(replayedCall?.thoughtSignature).toBe(signature);
	});

	it("carries a tool-call signature that arrives at toolcall_end into the item ID", async () => {
		const early: ToolCall = { type: "toolCall", id: "call_a", name: "edit", arguments: {} };
		const late: ToolCall = { ...early, thoughtSignature: "sig_late" };
		const partial = responsesAssistant([early], { stopReason: "toolUse" });
		const final = responsesAssistant([late], { stopReason: "toolUse" });
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: late, partial },
			{ type: "done", reason: "toolUse", message: final },
		]);
		expect(framesOf(frames, "response.output_item.done")).toMatchObject([{ item: { id: "sig_late" } }]);
		expect(framesOf(frames, "response.completed")).toMatchObject([{ response: { output: [{ id: "sig_late" }] } }]);
	});

	it("keeps a streamed tool call's item ID when the final message adds parts ahead of it", async () => {
		const call: ToolCall = { type: "toolCall", id: "call_d", name: "math", arguments: { a: 1 } };
		const partial = responsesAssistant([call], { stopReason: "toolUse" });
		const final = responsesAssistant([{ type: "thinking", thinking: "late" }, call], { stopReason: "toolUse" });
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"a":1}', partial },
			{ type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
			{ type: "done", reason: "toolUse", message: final },
		]);
		const [done] = framesOf(frames, "response.output_item.done").map(data => data.item as ResponsesItem);
		expect(framesOf(frames, "response.completed")).toMatchObject([
			{ response: { output: [{ type: "reasoning" }, { type: "function_call", call_id: "call_d", id: done.id }] } },
		]);
	});

	it("does not reuse a streamed item ID for a final item of another type", async () => {
		const text = { type: "text" as const, text: "hi", textSignature: JSON.stringify({ v: 1, id: "msg_1" }) };
		const partial = responsesAssistant([text]);
		const final = responsesAssistant([{ type: "thinking", thinking: "t" }, text]);
		const frames = await encodeFrames(final, [
			{ type: "start", partial },
			{ type: "text_start", contentIndex: 0, partial },
			{ type: "text_end", contentIndex: 0, content: "hi", partial },
			{ type: "done", reason: "stop", message: final },
		]);
		expect(framesOf(frames, "response.completed")).toMatchObject([
			{
				response: {
					output: [
						{ type: "reasoning", id: expect.stringMatching(/^rs_/) },
						{ type: "message", id: "msg_1" },
					],
				},
			},
		]);
	});

	it("emits response.incomplete for length-limited streams", async () => {
		const frames = await encodeFrames(
			responsesAssistant([{ type: "text", text: "partial" }], { stopReason: "length" }),
		);
		expect(frames.map(frame => frame.event)).not.toContain("response.completed");
		expect(framesOf(frames, "response.incomplete")).toMatchObject([
			{ response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
		]);
	});
});

describe("auth-gateway OpenAI Responses route", () => {
	it("rejects OpenAI image file IDs before dispatching to a non-Responses upstream", async () => {
		await using gw = await startMockGateway({ provider: "openai", id: "mock/file-id" });
		const response = await gw.post("/v1/responses", {
			model: "mock/file-id",
			input: [
				{
					type: "function_call_output",
					call_id: "c",
					output: [{ type: "input_image", file_id: "file_image_123" }],
				},
			],
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("require a Responses-compatible upstream model") },
		});
		expect(gw.mock.calls).toHaveLength(0);
	});

	it("answers null stream, store, tool-call, response-id and tier controls with a JSON response", async () => {
		await using gw = await startMockGateway({
			provider: "openai",
			id: "mock/nulls",
			responses: [{ content: ["ok"] }],
		});
		const response = await gw.post("/v1/responses", {
			model: "mock/nulls",
			input: "hi",
			stream: null,
			store: null,
			parallel_tool_calls: null,
			previous_response_id: null,
			service_tier: null,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(await response.json()).toMatchObject({ object: "response", status: "completed" });
	});

	it("preserves the native computer tool, forced choice, and include in stream options", async () => {
		await using gw = await startMockGateway({
			provider: "openai",
			id: "mock/computer",
			responses: [{ content: ["ok"] }],
		});
		const include = ["computer_call_output.output.image_url", "reasoning.encrypted_content"];
		const response = await gw.post("/v1/responses", {
			model: "mock/computer",
			input: "inspect the desktop",
			tools: [{ type: "computer" }],
			tool_choice: { type: "computer" },
			include,
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(gw.mock.calls).toHaveLength(1);
		expect(gw.mock.calls[0]!.context.tools).toEqual([
			{ name: "computer", description: "", parameters: {}, native: { type: "computer" } },
		]);
		expect(gw.mock.calls[0]!.options).toMatchObject({ toolChoice: { type: "computer" }, include });
	});
});

describe("auth-gateway OpenAI Responses signed tool-call replay", () => {
	// A Gemini tool call's thought signature is the item id a client echoes back; it can land only at
	// toolcall_end (OpenRouter's encrypted details). The gateway streams the call's deltas and `.done` under the
	// id its added item carried and gives the signature only to the finished item, so the client decodes a turn
	// whose keys agree and runs the call, and a client that echoes the finished item gets a 200 and sends the
	// signature on to the provider. With the signature as the `.done`'s item id, the turn ended at length.
	it.each([
		{
			name: "a signature that lands only at toolcall_end (openai-completions)",
			early: false,
			api: "openai-completions",
		},
		{ name: "a signature known at toolcall_start (google-generative-ai)", early: true, api: "google-generative-ai" },
	])("runs a signed call and replays its signature through the gateway: $name", async ({ early, api }) => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-signed-replay-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openai", "test-key");
		const mock = createMockModel({ provider: "openai", id: "mock/signed-replay" });
		const signature = `sig_${"A".repeat(4096)}`;
		const call: ToolCall = { type: "toolCall", id: "call_sig", name: "edit", arguments: { path: "a.ts" } };
		const signed: ToolCall = { ...call, thoughtSignature: signature };
		const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) => ({
			role: "assistant" as const,
			content,
			api,
			provider: "openai",
			model: "mock/signed-replay",
			usage: usage(),
			stopReason,
			timestamp: Date.now(),
		});
		const upstreamContexts: Context[] = [];
		registerCustomApi(MOCK_API, (_model, context) => {
			upstreamContexts.push(context);
			const turn = upstreamContexts.length;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				if (turn === 1) {
					const partial = reply([early ? signed : call], "toolUse");
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.ts"}', partial });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: signed, partial });
					stream.push({ type: "done", reason: "toolUse", message: reply([signed], "toolUse") });
				} else {
					const message = { ...reply([{ type: "text", text: "done" }], "stop"), api: MOCK_API };
					stream.push({ type: "start", partial: message });
					stream.push({ type: "text_start", contentIndex: 0, partial: message });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "done", partial: message });
					stream.push({ type: "text_end", contentIndex: 0, content: "done", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				}
			});
			return stream;
		});
		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => mock.model,
			version: "test",
		});

		try {
			const client = buildModel({
				api: "openai-responses",
				name: "Gateway",
				id: "mock/signed-replay",
				provider: "openai",
				baseUrl: `${gateway.url}/v1`,
				contextWindow: 8192,
				maxTokens: 2048,
				input: ["text"],
				reasoning: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			const tools = [
				{
					name: "edit",
					description: "Edit a file",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			];
			const user = { role: "user" as const, content: "edit a.ts", timestamp: Date.now() };

			const first = await streamOpenAIResponses(
				client,
				{ messages: [user], tools },
				{ apiKey: GATEWAY_PLACEHOLDER },
			).result();
			expect(first.stopReason).toBe("toolUse");
			expect(first.content).toEqual([expect.objectContaining({ type: "toolCall", arguments: { path: "a.ts" } })]);

			// The next turn echoes the finished item, as a client that sends `output` back as input does.
			const payload: unknown = first.providerPayload;
			const finished =
				typeof payload === "object" && payload !== null && "items" in payload && Array.isArray(payload.items)
					? payload.items
					: [];
			expect(finished).toEqual([
				expect.objectContaining({ type: "function_call", id: signature, call_id: "call_sig" }),
			]);
			const response = await fetch(`${gateway.url}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
				body: JSON.stringify({
					model: "mock/signed-replay",
					input: [
						{ role: "user", content: "edit a.ts" },
						...finished,
						{ type: "function_call_output", call_id: "call_sig", output: "edited" },
					],
				}),
			});
			expect(response.status).toBe(200);
			await response.text();
			const replayed = upstreamContexts[1]?.messages
				.flatMap(message => (message.role === "assistant" ? message.content : []))
				.find(block => block.type === "toolCall");
			expect(replayed).toMatchObject({ id: "call_sig", thoughtSignature: signature });
		} finally {
			await gateway.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
			clearCustomApis();
		}
	});

	// A client may check that every event of an item names the id its `output_item.added` carried: the OpenAI
	// Node SDK (openai 7.79.0) throws "expected item_id '<added id>', got '<other id>'" on any other, and so
	// rejects a stream whose call changes its id at the `.done`, the finished item or the response (a signed
	// call's late signature, or an unsigned call's id minted again for the response).
	// A Gemini call from openai-completions is held until it ends, since its signature can arrive there; any
	// other call streams its added item and each argument delta as they come (two deltas: added, 2 deltas,
	// `.done`, finished item and response make six ids).
	it.each([
		{
			name: "a Gemini signature that lands only at toolcall_end (openai-completions)",
			early: false,
			api: "openai-completions",
			model: "gemini-3.1-pro-preview",
			signed: true,
		},
		{
			name: "a signature known at toolcall_start (google-generative-ai)",
			early: true,
			api: "google-generative-ai",
			model: "gemini-3.1-pro-preview",
			signed: true,
		},
		{
			name: "an unsigned call (anthropic-messages)",
			early: true,
			api: "anthropic-messages",
			model: "claude-sonnet-4-5",
			signed: false,
		},
		{
			name: "an unsigned call from a non-Gemini model streams live (openai-completions)",
			early: true,
			api: "openai-completions",
			model: "gpt-5",
			signed: false,
		},
	])("keeps one id for a call across all its events: $name", async ({ early, api, model, signed: isSigned }) => {
		const signature = `sig_${"B".repeat(512)}`;
		const call: ToolCall = { type: "toolCall", id: "call_sig", name: "edit", arguments: { path: "a.ts" } };
		const signed: ToolCall = isSigned ? { ...call, thoughtSignature: signature } : call;
		const message = (content: AssistantMessage["content"]): AssistantMessage => ({
			role: "assistant",
			api,
			provider: "openai",
			model,
			content,
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 1_700_000_000_000,
		});
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const partial = message([early ? signed : call]);
			stream.push({ type: "start", partial });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '"a.ts"}', partial });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: signed, partial });
			stream.push({ type: "done", reason: "toolUse", message: message([signed]) });
		});

		const idOf = (value: unknown): unknown =>
			typeof value === "object" && value !== null && "id" in value ? value.id : undefined;
		const ids: unknown[] = [];
		for (const { data } of await readSse(encodeStream(stream, "gpt-5"))) {
			if (data.type === "response.output_item.added" || data.type === "response.output_item.done") {
				ids.push(idOf(data.item));
			} else if (
				data.type === "response.function_call_arguments.delta" ||
				data.type === "response.function_call_arguments.done"
			) {
				ids.push(data.item_id);
			} else if (data.type === "response.completed") {
				const response = data.response;
				const output =
					typeof response === "object" && response !== null && "output" in response ? response.output : [];
				ids.push(...(Array.isArray(output) ? output.map(idOf) : []));
			}
		}
		// The added item, the deltas (a held call sends its argument text in one), the `.done`, the finished item
		// and the response's output.
		expect(ids).toHaveLength(early ? 6 : 5);
		expect(ids.every(id => id === ids[0])).toBe(true);
		if (isSigned) expect(ids[0]).toBe(signature);
	});

	// A client appends each added item at its output index: the OpenAI Node SDK's `accumulateResponse`
	// (openai 7.79.0) throws "missing output at index 1" when an added item at index 1 comes before the one at
	// index 0. openai-completions keeps a tool call open while text or reasoning streams, and the gateway holds
	// that call until it ends, so the call takes its output index when its added item goes out.
	it.each([
		{ name: "a held Gemini call signed at its start, then text", model: "gemini-3.1-pro-preview", follow: "text" },
		{ name: "a held Gemini signed call, then reasoning", model: "gemini-3.1-pro-preview", follow: "thinking" },
		{ name: "control: a non-Gemini call that is not held, then text", model: "gpt-5", follow: "text" },
	] as const)("adds each item in output index order: $name", async ({ model, follow }) => {
		const api = "openai-completions";
		const signed: ToolCall = {
			type: "toolCall",
			id: "call_sig",
			name: "edit",
			arguments: { path: "a.ts" },
			thoughtSignature: "sig_order",
		};
		const after =
			follow === "text"
				? ({ type: "text", text: "done" } as const)
				: ({ type: "thinking", thinking: "check", thinkingSignature: "" } as const);
		const partial: AssistantMessage = {
			role: "assistant",
			api,
			provider: "openai",
			model,
			content: [signed, after],
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 1_700_000_000_000,
		};
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "start", partial });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial });
			stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.ts"}', partial });
			if (follow === "text") {
				stream.push({ type: "text_start", contentIndex: 1, partial });
				stream.push({ type: "text_delta", contentIndex: 1, delta: "done", partial });
				stream.push({ type: "text_end", contentIndex: 1, content: "done", partial });
			} else {
				stream.push({ type: "thinking_start", contentIndex: 1, partial });
				stream.push({ type: "thinking_delta", contentIndex: 1, delta: "check", partial });
				stream.push({ type: "thinking_end", contentIndex: 1, content: "check", partial });
			}
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: signed, partial });
			stream.push({ type: "done", reason: "toolUse", message: partial });
		});

		const idOf = (value: unknown): unknown =>
			typeof value === "object" && value !== null && "id" in value ? value.id : undefined;
		const idAt = new Map<unknown, unknown>();
		const addedIndexes: unknown[] = [];
		const later: Array<[unknown, unknown]> = [];
		let completedIds: unknown[] = [];
		for (const { data } of await readSse(encodeStream(stream, "gpt-5"))) {
			if (data.type === "response.output_item.added") {
				addedIndexes.push(data.output_index);
				idAt.set(data.output_index, idOf(data.item));
			} else if (data.type === "response.output_item.done") {
				later.push([data.output_index, idOf(data.item)]);
			} else if (
				data.type === "response.function_call_arguments.delta" ||
				data.type === "response.function_call_arguments.done"
			) {
				later.push([data.output_index, data.item_id]);
			} else if (data.type === "response.completed") {
				const response = data.response;
				const output =
					typeof response === "object" && response !== null && "output" in response ? response.output : [];
				completedIds = Array.isArray(output) ? output.map(idOf) : [];
			}
		}
		expect(addedIndexes).toEqual([0, 1]);
		// Each later event of a call names the output index its added item carried.
		for (const [index, id] of later) if (id === "sig_order") expect(idAt.get(index)).toBe(id);
		// The response lists the call at its output index: after the item that followed it, when held.
		const callIndex = model === "gpt-5" ? 0 : 1;
		expect(idAt.get(callIndex)).toBe("sig_order");
		expect(completedIds[callIndex]).toBe("sig_order");
		expect(completedIds).toHaveLength(2);
	});
});

describe("auth-gateway OpenAI Responses replay to a real openai-completions provider", () => {
	// The gateway serves the turn with the openai-completions provider itself (its transformMessages included)
	// against a local Chat Completions server, which records each request. A replayed Responses turn comes
	// labeled as the gateway's wire (`openai` / `openai-responses`), so unless the gateway adopts it as the
	// resolved model's own turn, transformMessages treats it as another model's and drops its signature, and
	// Gemini answers 400 "Function call is missing a thought_signature".
	/** A Chat Completions request body as the local server recorded it. */
	interface RecordedChatRequest {
		messages?: Array<{ role: string; tool_calls?: Array<Record<string, unknown>> }>;
	}
	async function replayThroughGateway(
		...callItems: Array<Record<string, unknown>>
	): Promise<{ status: number; requests: RecordedChatRequest[] }> {
		const requests: RecordedChatRequest[] = [];
		const upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async request => {
				requests.push((await request.json()) as RecordedChatRequest);
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({
						id: "chatcmpl-1",
						object: "chat.completion.chunk",
						created: 0,
						model: "google/gemini-2.5-pro",
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: "done" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		});
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-completions-replay-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("gemini-compat", "upstream-key");
		const model = buildModel({
			api: "openai-completions",
			name: "Gemini 2.5 Pro (compatible)",
			id: "google/gemini-2.5-pro",
			provider: "gemini-compat",
			baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
			contextWindow: 1_048_576,
			maxTokens: 8192,
			input: ["text"],
			reasoning: true,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => model,
			version: "test",
		});
		try {
			const response = await fetch(`${gateway.url}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
				body: JSON.stringify({
					model: "google/gemini-2.5-pro",
					input: [
						{ role: "user", content: "look it up" },
						...callItems,
						...callItems.map(item => ({ type: "function_call_output", call_id: item.call_id, output: "ok" })),
					],
					tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
				}),
			});
			await response.text();
			return { status: response.status, requests };
		} finally {
			await gateway.close();
			upstream.stop(true);
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
	const replayedCall = (requests: RecordedChatRequest[]) =>
		requests[0]?.messages?.find(message => message.role === "assistant")?.tool_calls?.[0];

	it("replays a signed call's Gemini signature to the provider", async () => {
		// The item id the gateway gave the call: the signature as the openai-completions provider stored it.
		const signature = JSON.stringify({ perCall: { google: { thought_signature: "sig-123" } } });
		const { status, requests } = await replayThroughGateway({
			type: "function_call",
			id: signature,
			call_id: "call_1",
			name: "lookup",
			arguments: "{}",
			status: "completed",
		});

		expect(status).toBe(200);
		expect(replayedCall(requests)).toMatchObject({ extra_content: { google: { thought_signature: "sig-123" } } });
	});

	it("control: an unsigned call replays with no signature", async () => {
		const { status, requests } = await replayThroughGateway({
			type: "function_call",
			id: "fc_unsigned",
			call_id: "call_1",
			name: "lookup",
			arguments: "{}",
			status: "completed",
		});

		expect(status).toBe(200);
		expect(replayedCall(requests)).toMatchObject({ id: "call_1", function: { name: "lookup" } });
		expect(replayedCall(requests)).not.toHaveProperty("extra_content");
	});

	it("sends no signature for a call without an envelope in a turn adopted for its signed call", async () => {
		const signature = JSON.stringify({ perCall: { google: { thought_signature: "sig-123" } } });
		const call = (callId: string, id: string) => ({
			type: "function_call",
			id,
			call_id: callId,
			name: "lookup",
			arguments: "{}",
			status: "completed",
		});
		const { requests } = await replayThroughGateway(call("call_1", signature), call("call_2", "fc_second"));

		const calls = requests[0]?.messages?.find(message => message.role === "assistant")?.tool_calls ?? [];
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({ id: "call_1", extra_content: { google: { thought_signature: "sig-123" } } });
		expect(calls[1]).toMatchObject({ id: "call_2" });
		expect(calls[1]).not.toHaveProperty("extra_content");
	});
});

describe("auth-gateway OpenAI Responses replay of a message-level Gemini signature", () => {
	it("adopts a turn whose call's item id is a message-level signature envelope", async () => {
		const recorded: Array<Record<string, unknown>> = [];
		const upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async request => {
				recorded.push((await request.json()) as Record<string, unknown>);
				return Response.json({ error: { message: "recorded", type: "invalid_request_error" } }, { status: 400 });
			},
		});
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-message-signature-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("gemini-compat", "upstream-key");
		const model = buildModel({
			api: "openai-completions",
			name: "Gemini 2.5 Pro (compatible)",
			id: "google/gemini-2.5-pro",
			provider: "gemini-compat",
			baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
			contextWindow: 1_048_576,
			maxTokens: 8192,
			input: ["text"],
			reasoning: true,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => model,
			version: "test",
		});
		try {
			const response = await fetch(`${gateway.url}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
				body: JSON.stringify({
					model: "google/gemini-2.5-pro",
					input: [
						{ role: "user", content: "look it up" },
						{
							type: "function_call",
							id: JSON.stringify({ message: { thought_signature: "msg-sig" } }),
							call_id: "call_1",
							name: "lookup",
							arguments: "{}",
							status: "completed",
						},
						{ type: "function_call_output", call_id: "call_1", output: "ok" },
					],
					tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
				}),
			});
			await response.text();
		} finally {
			await gateway.close();
			upstream.stop(true);
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
		const messages = (recorded[0]?.messages ?? []) as Array<Record<string, unknown>>;
		expect(messages.find(message => message.role === "assistant")).toMatchObject({ thought_signature: "msg-sig" });
	});
});

describe("auth-gateway OpenAI Responses replay of an unsigned turn keeps each provider's own handling", () => {
	// Only a call whose item id is a Gemini signature envelope makes the gateway adopt a replayed turn as the
	// resolved model's own. Any other item id (`fc_…`, a client's own id) leaves the turn labeled as the
	// gateway's wire, so each provider handles the turn's reasoning as another model's. Adopting such a turn would
	// send Anthropic the reasoning item's JSON as a thinking-block signature (a 400) and send native Gemini the
	// call's item id as a thought signature. A local server records each provider's request.
	async function recordReplay(
		provider: string,
		id: string,
		requested: string,
		...callIds: string[]
	): Promise<{ path: string; body: Record<string, unknown> }> {
		const recorded: Array<{ path: string; body: Record<string, unknown> }> = [];
		const upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async request => {
				recorded.push({
					path: new URL(request.url).pathname,
					body: (await request.json()) as Record<string, unknown>,
				});
				return Response.json({ error: { message: "recorded", type: "invalid_request_error" } }, { status: 400 });
			},
		});
		const bundled = getBundledModel(provider as never, id);
		if (!bundled) throw new Error(`expected bundled model ${provider}/${id}`);
		const basePath = new URL(bundled.baseUrl).pathname;
		const model = { ...bundled, baseUrl: `http://127.0.0.1:${upstream.port}${basePath === "/" ? "" : basePath}` };
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-unsigned-replay-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime(model.provider, "upstream-key");
		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => model,
			version: "test",
		});
		try {
			const response = await fetch(`${gateway.url}/v1/responses`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
				body: JSON.stringify({
					model: requested,
					input: [
						{ role: "user", content: "look it up" },
						{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "I should look it up." }] },
						...callIds.map((callId, index) => ({
							type: "function_call",
							id: callId,
							call_id: `call_${index + 1}`,
							name: "lookup",
							arguments: "{}",
							status: "completed",
						})),
						...callIds.map((_, index) => ({
							type: "function_call_output",
							call_id: `call_${index + 1}`,
							output: "ok",
						})),
					],
					tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
				}),
			});
			await response.text();
			const [first] = recorded;
			if (!first) throw new Error("the provider sent no request");
			return first;
		} finally {
			await gateway.close();
			upstream.stop(true);
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}

	it("Anthropic: the call goes with no thinking block", async () => {
		// The foreign reasoning is dropped or sent as text; either way no thinking block goes, whose signature would
		// be the reasoning item's JSON.
		const { body } = await recordReplay("anthropic", "claude-sonnet-4-5", "claude-sonnet-4-5", "fc_123");
		const messages = body.messages as Array<{ role: string; content: Array<{ type: string }> }>;
		const types = messages.find(message => message.role === "assistant")?.content.map(part => part.type) ?? [];
		expect(types).toContain("tool_use");
		expect(types).not.toContain("thinking");
		expect(types).not.toContain("redacted_thinking");
	});

	it("DeepSeek on openai-completions: the reasoning goes as think text, not as reasoning_content", async () => {
		const { body } = await recordReplay("deepseek", "deepseek-v4-pro", "deepseek-v4-pro", "fc_123");
		const messages = body.messages as Array<Record<string, unknown>>;
		expect(messages.find(message => message.role === "assistant")).toMatchObject({
			content: "<think>\nI should look it up.\n</think>",
			reasoning_content: "",
		});
	});

	it("OpenAI under another model id: the reasoning goes as an assistant message before the call", async () => {
		const { body } = await recordReplay("openai", "gpt-5", "gpt-5-alias", "fc_123");
		const input = body.input as Array<Record<string, unknown>>;
		expect(input.map(item => item.type ?? item.role)).toEqual([
			"user",
			"message",
			"function_call",
			"function_call_output",
		]);
		expect(input[1]).toMatchObject({
			role: "assistant",
			content: [{ type: "output_text", text: "<think>\nI should look it up.\n</think>" }],
		});
	});

	it("native Gemini: a call whose item id is not a signature goes with no thought signature", async () => {
		const { body } = await recordReplay("google", "gemini-2.5-pro", "gemini-2.5-pro", "abcd1234");
		const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
		expect(contents.find(content => content.role === "model")?.parts).toEqual([
			{ text: "```thinking\nI should look it up.\n```" },
			{ functionCall: { name: "lookup", args: {} } },
		]);
	});

	it("control: native Gemini gets the raw signature of a call whose item id is a signature envelope", async () => {
		const envelope = JSON.stringify({ perCall: { google: { thought_signature: "c2lnLTEyMw==" } } });
		const { body } = await recordReplay("google", "gemini-2.5-pro", "gemini-2.5-pro", envelope);
		const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
		const call = contents.find(content => content.role === "model")?.parts.find(part => "functionCall" in part);
		expect(call).toEqual({ functionCall: { name: "lookup", args: {} }, thoughtSignature: "c2lnLTEyMw==" });
	});

	it("native Gemini: in a turn adopted for its signed call, a call whose item id is not a signature goes unsigned", async () => {
		const envelope = JSON.stringify({ perCall: { google: { thought_signature: "c2lnLTEyMw==" } } });
		const { body } = await recordReplay("google", "gemini-2.5-pro", "gemini-2.5-pro", envelope, "abcd1234");
		const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
		const calls = contents.find(content => content.role === "model")?.parts.filter(part => "functionCall" in part);
		expect(calls).toEqual([
			{ functionCall: { name: "lookup", args: {} }, thoughtSignature: "c2lnLTEyMw==" },
			{ functionCall: { name: "lookup", args: {} } },
		]);
	});
});
