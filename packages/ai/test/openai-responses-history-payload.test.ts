import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	type AzureOpenAIResponsesOptions,
	streamAzureOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import {
	buildTransformedCodexRequestBody,
	convertCodexResponsesMessages,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { stream } from "@oh-my-pi/pi-ai";
import {
	buildParams,
	type OpenAIResponsesOptions,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import {
	type BuildResponsesInputOptions,
	buildResponsesInput,
	convertResponsesAssistantMessage,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { OpenAIStringLimits } from "@oh-my-pi/pi-ai/utils/openai-string-limits";
import { SYNTHETIC_REASONING_REPLAY_PLACEHOLDER } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import type {
	AssistantMessage,
	Context,
	Model,
	ModelSpec,
	ProviderSessionState,
	TextContent,
	ThinkingContent,
	TJsonSchema,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import {
	createOpenAIResponsesHistoryPayload as historyPayload,
	sanitizeOpenAIResponsesHistoryItemsForReplay,
	syncOpenAIResponsesHistoryTexts,
} from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createCodexModel } from "./helpers";
import { assistantMessage as responsesAssistant, responsesModel } from "./helpers/tai4";
import { inspectPayload, modelFixture } from "./helpers/uai9";

beforeEach(() => {
	vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Item = Record<string, unknown>;
type ResponsesModel = Model<"openai-responses">;
type CaptureOptions = Omit<OpenAIResponsesOptions, "apiKey" | "signal" | "providerSessionState" | "onPayload">;
type SessionState = Map<string, ProviderSessionState>;
type Spec = ModelSpec<"openai-responses">;
type InputOverrides = Partial<BuildResponsesInputOptions<"openai-responses">>;
type NativeTurnOptions = Partial<Pick<AssistantMessage, "content" | "stopReason" | "providerPayload">> & {
	incremental?: boolean;
	provider?: "openai" | "openai-codex" | "github-copilot";
	model?: string;
};
interface Payload {
	input?: Item[];
	instructions?: string;
	reasoning?: { effort?: string };
}

const EMPTY_PATCH = "*** Begin Patch\n*** End Patch\n";
const APPLY_PATCH_OUTPUT = "patch applied";
const PNG_URL = "data:image/png;base64,ZmFrZQ==";
const REBUILT = "generic assistant that should be rebuilt";
const SUMMARY = "summary that should be preserved";
const DEFAULT_MODEL = { openai: "gpt-5-mini", "openai-codex": "gpt-5.5", "github-copilot": "gpt-5.2" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const zeroUsage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };

const bundled = (provider: GeneratedProvider, id: string): ResponsesModel =>
	getBundledModel<"openai-responses">(provider, id);
const gpt5Mini = bundled("openai", "gpt-5-mini");
const copilot = bundled("github-copilot", "gpt-5.2");
const xai = bundled("xai-oauth", "grok-4.7");

function customModel(id: string, provider: string, baseUrl: string, extra: Partial<Spec> = {}): ResponsesModel {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost,
		contextWindow: 128_000,
		maxTokens: 16_000,
		...extra,
	} satisfies Spec);
}

const xaiOAuthModel = customModel("grok-build", "xai-oauth", "https://api.x.ai/v1", { input: ["text", "image"] });
// A self-hosted Responses server that returns reasoning as plaintext `reasoning_text` (no opaque
// `encrypted_content`) and caches the prompt it rendered, prior-turn thinking included.
const plaintextReasoningModel = customModel("local-reasoner", "self-hosted", "http://127.0.0.1:8000/v1");
const applyPatchTool: Tool = {
	name: "edit",
	customWireName: "apply_patch",
	description: "Apply a hashline patch",
	parameters: type({ input: "string" }),
	customFormat: { syntax: "lark", definition: 'start: "*** Begin Patch" LF\nLF: /\\n/' },
};

function asConnectionBound(model: ResponsesModel): ResponsesModel {
	return { ...model, compat: { ...model.compat, connectionBoundNativeHistory: true } };
}

function turnOf(model: Pick<AssistantMessage, "api" | "provider"> & { id: string }) {
	return { api: model.api, provider: model.provider, model: model.id };
}

function user(content: string, providerPayload?: UserMessage["providerPayload"]): UserMessage {
	return providerPayload
		? { role: "user", content, providerPayload, timestamp: 0 }
		: { role: "user", content, timestamp: 0 };
}

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		...turnOf(gpt5Mini),
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: 0,
		...extra,
	};
}

function nativeTurn(items: Item[], options: NativeTurnOptions = {}): AssistantMessage {
	const { incremental = false, provider = "openai", model = DEFAULT_MODEL[provider], ...rest } = options;
	return assistant([textBlock("ignored")], {
		api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
		provider,
		model,
		providerPayload: historyPayload(provider, items, incremental),
		...rest,
	});
}

function toolResult(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 0 };
}

function textBlock(text: string): TextContent {
	return { type: "text", text };
}

function thinkingBlock(thinking: string, thinkingSignature?: string): ThinkingContent {
	return thinkingSignature ? { type: "thinking", thinking, thinkingSignature } : { type: "thinking", thinking };
}

function encryptedThinking(id: string, encrypted: string): ThinkingContent {
	return thinkingBlock("", JSON.stringify({ type: "reasoning", id, encrypted_content: encrypted }));
}

const nativeUser = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const nativeAssistant = (text: string) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});
const wireUser = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const wireAssistant = (text: string) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text, annotations: [] }],
	status: "completed",
});
const screenshotOutput = (callId: string) => ({
	type: "computer_call_output",
	call_id: callId,
	output: { type: "computer_screenshot" as const, image_url: "data:image/png;base64,AAEC" },
});
const snapshotHistoryItems = [nativeUser("Canonical user"), nativeAssistant("Canonical assistant")];
const preservedHistoryItems = [nativeUser("Preserved user"), { type: "compaction", encrypted_content: "enc_123" }];

function capture(model: ResponsesModel, context: Context, state?: SessionState, options?: CaptureOptions) {
	const { promise, resolve } = Promise.withResolvers<Payload>();
	streamOpenAIResponses(model, context, {
		apiKey: "test-key",
		signal: AbortSignal.abort(),
		providerSessionState: state,
		...options,
		onPayload: payload => resolve(payload as Payload),
	});
	return promise;
}

function responsesInput(model: ResponsesModel, context: Context, overrides: InputOverrides = {}) {
	return buildResponsesInput({
		model,
		context,
		strictResponsesPairing: true,
		supportsImageDetailOriginal: true,
		nativeHistory: { replay: true, filterReasoning: false },
		repairOrphanOutputs: true,
		...overrides,
	});
}

function warm(state: SessionState): void {
	const value = state.values().next().value;
	if (!value) throw new Error("Expected OpenAI Responses provider session state");
	Object.assign(value, { nativeHistoryReplayWarmed: true });
}

function isRecord(value: unknown): value is Item {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function records(input: readonly unknown[] | undefined): Item[] {
	return (input ?? []).filter(isRecord);
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function hasText(input: readonly unknown[] | undefined, role: "user" | "assistant", text: string): boolean {
	const partType = role === "user" ? "input_text" : "output_text";
	return records(input).some(
		item =>
			item.role === role &&
			Array.isArray(item.content) &&
			item.content.some(part => isRecord(part) && part.type === partType && part.text === text),
	);
}

function hasEncryptedReasoning(input: readonly unknown[] | undefined): boolean {
	return records(input).some(item => typeof item.encrypted_content === "string");
}

function findItem(input: readonly unknown[] | undefined, type: string, callId?: string): Item | undefined {
	return records(input).find(item => item.type === type && (callId === undefined || item.call_id === callId));
}

function listTools(input: readonly unknown[] | undefined): unknown[][] {
	return records(input)
		.filter(item => item.type === "function_call" || item.type === "function_call_output")
		.map(item => [item.type, item.call_id, item.name]);
}

/** Item kinds in order: `type:call_id` for tool items, else `type` or `role`. */
function kinds(input: readonly unknown[] | undefined): unknown[] {
	return records(input).map(item => (item.call_id ? `${item.type}:${item.call_id}` : (item.type ?? item.role)));
}

function reasoningItems(input: readonly unknown[] | undefined): Item[] {
	return records(input).filter(item => item.type === "reasoning");
}

function reasoningTexts(input: readonly unknown[] | undefined): string[] {
	return reasoningItems(input).flatMap(item =>
		Array.isArray(item.content)
			? item.content.flatMap(part => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
			: [],
	);
}

function imageDetails(input: unknown): string[] {
	return [...JSON.stringify(input).matchAll(/"detail":"(\w+)"/g)].map(match => match[1]!);
}

function orphanNote(input: readonly unknown[] | undefined, callId: string): unknown {
	return records(input).find(item => typeof item.content === "string" && item.content.includes(callId))?.content;
}

function resumedContext(provider: "openai" | "github-copilot"): Context {
	return {
		messages: [
			user(SUMMARY, historyPayload(provider, [nativeUser("Recovered user")], false)),
			nativeTurn([{ type: "reasoning", encrypted_content: "enc_123" }, ...snapshotHistoryItems], {
				provider,
				content: [textBlock(REBUILT)],
			}),
			user("follow-up user"),
		],
	};
}

function resumedEncryptedReasoningContext(model: ResponsesModel): Context {
	return {
		messages: [
			user("first question"),
			assistant([textBlock(REBUILT)], {
				...turnOf(model),
				providerPayload: historyPayload(model.provider, [
					{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_turn_1" },
					snapshotHistoryItems[1],
				]),
			}),
			user("follow-up user"),
		],
	};
}

function expectColdRebuild(input: Item[] | undefined): void {
	expect(hasEncryptedReasoning(input)).toBe(false);
	expect(hasText(input, "user", SUMMARY)).toBe(true);
	expect(hasText(input, "assistant", REBUILT)).toBe(true);
	expect(hasText(input, "assistant", "Canonical assistant")).toBe(false);
}

const plaintextReasoningItem = (id: string, text: string) => ({
	type: "reasoning",
	id,
	summary: [],
	content: [{ type: "reasoning_text", text }],
});
const readFunctionCall = (id: string, path: string) => ({
	type: "function_call",
	id: `fc_${id}`,
	call_id: `call_${id}`,
	name: "read",
	arguments: `{"path": "${path}"}`,
});
const readToolCall = (id: string, path: string) => ({
	type: "toolCall" as const,
	id: `call_${id}|fc_${id}`,
	name: "read",
	arguments: { path },
});
const readResult = (id: string, text: string) => toolResult(`call_${id}|fc_${id}`, "read", text);

function selfHostedTurn(
	content: AssistantMessage["content"],
	items: Item[],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return assistant(content, {
		...turnOf(plaintextReasoningModel),
		stopReason,
		providerPayload: historyPayload(plaintextReasoningModel.provider, items),
	});
}

/** Freeze `value` and everything it holds, as a caller that owns stored history may. */
function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** Text of a tool output item, whether it is a string or a list of content parts. */
function outputText(item: Item | undefined): string | undefined {
	const output = item?.output;
	if (typeof output === "string") return output;
	if (!Array.isArray(output)) return undefined;
	return output.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}

describe("OpenAI responses history payload", () => {
	// A model can pad a call's JSON with whitespace between tokens past OpenAI's 1,048,576-character
	// limit on a replayed `arguments` string (#22900). Both request builders must send it compacted,
	// with every value as written (`1.50` stays `1.50`), or every later request fails.
	it("replays native function call arguments with oversized whitespace compacted, values as written", () => {
		const padding = " ".repeat(1_500_000);
		const nativeCall = Object.freeze({
			...readFunctionCall("read", "notes.txt"),
			namespace: "files",
			arguments: `{"path":${padding}"notes.txt",${padding}"limit":1.50}`,
		});
		const codexModel = createCodexModel("gpt-5.5");
		for (const provider of ["openai", "openai-codex"] as const) {
			const incremental = provider === "openai";
			const context: Context = {
				messages: [
					nativeTurn([nativeCall], {
						provider,
						incremental,
						content: [readToolCall("read", "notes.txt")],
						stopReason: "toolUse",
					}),
					readResult("read", "file contents"),
				],
			};
			const input = incremental
				? buildParams(gpt5Mini, context, undefined, undefined).params.input
				: convertCodexResponsesMessages(codexModel, context);
			expect(JSON.stringify(input).length, provider).toBeLessThanOrEqual(1_048_576);
			expect(findItem(input, "function_call", "call_read"), provider).toMatchObject({
				name: "read",
				namespace: "files",
				arguments: '{"path":"notes.txt","limit":1.50}',
			});
			expect(findItem(input, "function_call_output", "call_read"), provider).toBeDefined();
		}
	});

	it.each(["user", "developer", "inputPrefix"] as const)(
		"compacts oversized stored function call arguments from Codex %s",
		async route => {
			const model = createCodexModel("gpt-5.5");
			const call = Object.freeze({
				...readFunctionCall("stored", "notes.txt"),
				arguments: `{"path":${" ".repeat(1_048_576)}"notes.txt", "limit": 1.50}`,
			});
			const items = [call, { type: "function_call_output", call_id: "call_stored", output: "file contents" }];
			const messages: Context["messages"] = [user("Continue")];
			if (route !== "inputPrefix") {
				messages.unshift({
					role: route,
					content: "Stored history",
					timestamp: 0,
					providerPayload: historyPayload(model.provider, items),
				});
			}
			const body = await buildTransformedCodexRequestBody(
				model,
				{ messages },
				undefined,
				undefined,
				route === "inputPrefix" ? items : undefined,
			);

			const args = findItem(body.input, "function_call", "call_stored")?.arguments;
			expect(String(args).length).toBeLessThanOrEqual(1_048_576);
			expect(args).toBe('{"path":"notes.txt","limit":1.50}');
			expect(findItem(body.input, "function_call_output", "call_stored")?.output).toBe("file contents");
		},
	);

	// Harmony control-token escaping lengthens replayed arguments after the replay cap check, so a
	// call stored exactly at the cap must still be sent within it, with the escaped value kept.
	describe("escaped native function call arguments", () => {
		const head = '{"text":"a <|end|> b <|end|> c",';
		const tail = '"limit":1.50}';
		const args = `${head}${" ".repeat(1_048_576 - head.length - tail.length)}${tail}`;
		const call = Object.freeze({ ...readFunctionCall("read", "notes.txt"), arguments: args });
		const result = { type: "function_call_output", call_id: "call_read", output: "file contents" };

		function expectEscapedWithinCap(input: readonly unknown[] | undefined): void {
			const sent = String(findItem(input, "function_call", "call_read")?.arguments);
			expect(sent.length).toBeLessThanOrEqual(1_048_576);
			expect(sent).toBe(String.raw`{"text":"a <\\|end\\|> b <\\|end\\|> c","limit":1.50}`);
			expect(JSON.parse(sent).text).toBe(String.raw`a <\|end\|> b <\|end\|> c`);
		}

		it.each(["assistant", "user"] as const)("sends Azure gpt-oss %s history within the cap", async route => {
			expect(args.length).toBe(1_048_576);
			const model = getBundledModel<"azure-openai-responses">("azure", "gpt-oss-120b");
			const messages: Context["messages"] =
				route === "assistant"
					? [
							assistant([readToolCall("read", "notes.txt")], {
								...turnOf(model),
								stopReason: "toolUse",
								providerPayload: historyPayload(model.provider, [call]),
							}),
							readResult("read", "file contents"),
						]
					: [user("Stored history", historyPayload(model.provider, [call, result])), user("Continue")];
			const { promise, resolve } = Promise.withResolvers<Payload>();
			const options: AzureOpenAIResponsesOptions = {
				apiKey: "test-key",
				azureBaseUrl: "https://example.openai.azure.com/openai/v1",
				azureApiVersion: "v1",
				signal: AbortSignal.abort(),
				onPayload: payload => resolve(payload as Payload),
			};
			streamAzureOpenAIResponses(model, { messages }, options);

			expectEscapedWithinCap((await promise).input);
		});

		it("sends Codex gpt-oss user history within the cap", async () => {
			const messages = [user("Stored history", historyPayload("openai-codex", [call, result])), user("Continue")];
			const body = await buildTransformedCodexRequestBody(createCodexModel("gpt-oss-120b"), { messages }, undefined);

			expectEscapedWithinCap(body.input);
		});
	});

	// OpenAI refuses the whole request when one string in it is too long (`string_above_max_length`): past
	// 1,048,576 code points for most strings, past 10,485,760 for message text, reasoning text, tool outputs, shell
	// output and patches. Each request builder fits its finished request, with the system prompt and tools it adds:
	// a string still too long once JSON whitespace is removed goes out as its head and a note that says how long it
	// was and why the rest is left out. Stored history stays as it was, and each call keeps its result. The first
	// test uses OpenAI's limits; the others set small ones (`stringLimits`). openai-string-limits.test.ts tests the
	// cutting itself.
	describe("strings over OpenAI's length limits", () => {
		const SMALL: OpenAIStringLimits = { string: 400, text: 1_000 };
		const codexModel = createCodexModel("gpt-5.5");
		const elsewhere = { api: "openai-responses", provider: "openai", model: "gpt-5" } as const;
		/** History as a resumed session reads it back from its file, frozen so a request cannot write to it. */
		const persisted = <T>(value: T): T => deepFreeze(JSON.parse(JSON.stringify(value)) as T);
		const builders = {
			openai: async (context: Context, stringLimits?: OpenAIStringLimits) =>
				(buildParams(gpt5Mini, context, { stringLimits }, undefined).params.input ?? []) as unknown[],
			"openai-codex": async (context: Context, stringLimits?: OpenAIStringLimits) =>
				((await buildTransformedCodexRequestBody(codexModel, context, { stringLimits })).input ?? []) as unknown[],
		} as const;
		/** Every string inside `value`, keys excluded. */
		const allStrings = (value: unknown): string[] => {
			if (typeof value === "string") return [value];
			return value && typeof value === "object" ? Object.values(value).flatMap(allStrings) : [];
		};
		const writeArgs = (id: string, content: string) => ({ path: `${id}.txt`, content });
		const writeCall = (id: string, content: string) => ({
			type: "function_call",
			id: `fc_${id}`,
			call_id: `call_${id}`,
			name: "write",
			arguments: JSON.stringify(writeArgs(id, content)),
		});
		const writeToolCall = (id: string, content: string) => ({
			type: "toolCall" as const,
			id: `call_${id}|fc_${id}`,
			name: "write",
			arguments: writeArgs(id, content),
		});
		const writeResult = (id: string) => toolResult(`call_${id}|fc_${id}`, "write", `wrote ${id}.txt`);

		function expectPaired(input: readonly unknown[] | undefined, type: string, callId: string, output: string): void {
			const items = records(input);
			const call = items.findIndex(item => item.type === type && item.call_id === callId);
			const result = items.findIndex(item => item.type === `${type}_output` && item.call_id === callId);
			expect(call, callId).toBeGreaterThanOrEqual(0);
			expect(result, callId).toBeGreaterThan(call);
			expect(outputText(items[result]), callId).toBe(output);
		}

		it.each(["openai", "openai-codex"] as const)(
			"sends %s strings over OpenAI's limits shortened and strings at the limits as stored, and keeps stored history",
			async provider => {
				const big = "x".repeat(1_100_000);
				const exact = "y".repeat(1_048_576 - JSON.stringify(writeArgs("exact", "")).length);
				const nativeCalls = [writeCall("native", big), writeCall("exact", exact)];
				expect(nativeCalls[1]!.arguments.length).toBe(1_048_576);
				const calls = persisted<Context>({
					messages: [
						nativeTurn(nativeCalls, {
							provider,
							incremental: true,
							content: [writeToolCall("native", big), writeToolCall("exact", exact)],
							stopReason: "toolUse",
						}),
						writeResult("native"),
						writeResult("exact"),
						assistant([writeToolCall("rebuilt", big)], { ...elsewhere, stopReason: "toolUse" }),
						writeResult("rebuilt"),
						user("Continue"),
					],
				});
				const overOutput = "z".repeat(10_485_800);
				const exactOutput = "e".repeat(10_485_760);
				const outputs = persisted<Context>({
					messages: [
						user(
							"Stored history",
							historyPayload(provider, [
								{ type: "function_call", call_id: "call_stored", name: "read", arguments: '{"path":"a.log"}' },
								{ type: "function_call_output", call_id: "call_stored", output: overOutput },
								{ type: "function_call", call_id: "call_exact", name: "read", arguments: '{"path":"b.log"}' },
								{ type: "function_call_output", call_id: "call_exact", output: exactOutput },
							]),
						),
						assistant([readToolCall("rebuilt", "c.log")], { ...elsewhere, stopReason: "toolUse" }),
						readResult("rebuilt", overOutput),
						user("Continue"),
					],
				});
				const before = JSON.stringify([calls, outputs]);

				const callInput = await builders[provider](calls);
				const outputInput = await builders[provider](outputs);

				for (const id of ["native", "rebuilt"]) {
					const sent = String(findItem(callInput, "function_call", `call_${id}`)?.arguments);
					expect([...sent].length, id).toBeLessThanOrEqual(1_048_576);
					const args = JSON.parse(sent);
					expect(args.path, id).toBe(`${id}.txt`);
					expect(args.content.startsWith("x".repeat(1_000_000)), id).toBe(true);
					expect(args.content, id).toContain("of 1100000 characters left out here");
					expectPaired(callInput, "function_call", `call_${id}`, `wrote ${id}.txt`);
				}
				expect(findItem(callInput, "function_call", "call_exact")?.arguments).toBe(nativeCalls[1]!.arguments);
				expectPaired(callInput, "function_call", "call_exact", "wrote exact.txt");
				for (const callId of ["call_stored", "call_rebuilt"]) {
					const output = String(outputText(findItem(outputInput, "function_call_output", callId)));
					expect(output.length, callId).toBeLessThanOrEqual(10_485_760);
					expect(output.startsWith("z".repeat(10_000_000)), callId).toBe(true);
					expect(output, callId).toContain("of 10485800 characters left out here");
					expectPaired(outputInput, "function_call", callId, output);
				}
				expectPaired(outputInput, "function_call", "call_exact", exactOutput);
				expect(JSON.stringify([calls, outputs])).toBe(before);
			},
		);

		it("fits the system prompt the Responses builder adds, as developer items and as instructions", () => {
			const developer = buildParams(
				gpt5Mini,
				{ systemPrompt: ["d".repeat(1_001)], messages: [user("hi")] },
				{ stringLimits: SMALL },
				undefined,
			).params;
			const proxy = buildModel({
				...gpt5Mini,
				baseUrl: "https://proxy.example.com/v1",
				compat: gpt5Mini.compatConfig,
			} as Spec);
			// The builder joins the prompts into one `instructions` string, so the joined string is what must fit.
			const joined = buildParams(
				proxy,
				{ systemPrompt: ["s".repeat(300), "t".repeat(300)], messages: [user("hi")] },
				{ stringLimits: SMALL },
				undefined,
			).params;

			const sentDeveloper = allStrings(developer.input).find(text => text.startsWith("ddd"));
			expect(String(sentDeveloper).length).toBeLessThanOrEqual(1_000);
			expect(sentDeveloper).toContain("of 1001 characters left out here");
			expect(String(joined.instructions).length).toBeLessThanOrEqual(400);
			expect(joined.instructions).toContain("of 602 characters left out here");
		});

		it("fits the Codex request: instructions, developer messages and replayed arguments", async () => {
			const big = "x".repeat(500);
			const body = await buildTransformedCodexRequestBody(
				codexModel,
				persisted<Context>({
					systemPrompt: ["s".repeat(1_002), "d".repeat(1_001)],
					messages: [
						nativeTurn([writeCall("native", big)], {
							provider: "openai-codex",
							incremental: true,
							content: [writeToolCall("native", big)],
							stopReason: "toolUse",
						}),
						writeResult("native"),
						user("Continue"),
					],
				}),
				{ stringLimits: SMALL },
			);

			// Codex moves the instructions into a leading developer message, so they get the message text limit.
			expect(body.instructions).toBeUndefined();
			const instructions = allStrings(body.input).find(text => text.startsWith("sss"));
			expect(String(instructions).length).toBeLessThanOrEqual(1_000);
			expect(instructions).toContain("of 1002 characters left out here");
			const developer = allStrings(body.input).find(text => text.startsWith("ddd"));
			expect(String(developer).length).toBeLessThanOrEqual(1_000);
			expect(developer).toContain("of 1001 characters left out here");
			const args = JSON.parse(String(findItem(body.input, "function_call", "call_native")?.arguments));
			expect(args.path).toBe("native.txt");
			expect(args.content).toContain("characters left out here");
			expectPaired(body.input, "function_call", "call_native", "wrote native.txt");
		});

		it("fits the Azure request: system prompt and replayed arguments", async () => {
			const model = getBundledModel<"azure-openai-responses">("azure", "gpt-oss-120b");
			const call = {
				...readFunctionCall("read", "notes.txt"),
				arguments: JSON.stringify({ path: "notes.txt", text: "x".repeat(500) }),
			};
			const result = { type: "function_call_output", call_id: "call_read", output: "file contents" };
			const context = persisted<Context>({
				systemPrompt: ["d".repeat(1_001)],
				messages: [user("Stored history", historyPayload(model.provider, [call, result])), user("Continue")],
			});
			const { promise, resolve } = Promise.withResolvers<Payload>();
			streamAzureOpenAIResponses(model, context, {
				apiKey: "test-key",
				azureBaseUrl: "https://example.openai.azure.com/openai/v1",
				azureApiVersion: "v1",
				signal: AbortSignal.abort(),
				stringLimits: SMALL,
				onPayload: payload => resolve(payload as Payload),
			});
			const payload = await promise;

			const prompt = allStrings(payload).find(text => text.startsWith("ddd"));
			expect(String(prompt).length).toBeLessThanOrEqual(1_000);
			expect(prompt).toContain("of 1001 characters left out here");
			const args = JSON.parse(String(findItem(payload.input, "function_call", "call_read")?.arguments));
			expect(args.path).toBe("notes.txt");
			expect(args.text).toContain("characters left out here");
			expectPaired(payload.input, "function_call", "call_read", "file contents");
		});

		// The builder adds a video tool to the `additional_tools` item that carries tools for the turn after it
		// builds that item. Fitting the finished request keeps both the video tool and a shortened tool beside it.
		it("keeps the carried video tool when a tool beside it is shortened", () => {
			const astra = responsesModel({ id: "gpt-6.3-astra" });
			const read: Tool = { name: "read", description: "Read a file", parameters: type({ value: "string" }) };
			const videoRead: Tool = {
				name: "video_read",
				description: "Inspect attached videos",
				parameters: type({}),
				native: { type: "video_read", execution: "client" },
			};
			const first = buildParams(astra, { messages: [user("one")], tools: [read] }, undefined, undefined);
			const reply = responsesAssistant(astra, [textBlock("ok")], {
				responsesToolControls: first.responsesToolControls,
			});
			const carried = (descriptionLength: number) => {
				const grep: Tool = {
					name: "grep",
					description: "g".repeat(descriptionLength),
					parameters: type({ value: "string" }),
				};
				const video: UserMessage = {
					role: "user",
					content: [
						textBlock("What happens?"),
						{ type: "video", videoId: "vid_1", sourcePath: "demo.mp4", mimeType: "video/mp4" },
					],
					timestamp: 2,
				};
				const { params } = buildParams(
					astra,
					{ messages: [user("one"), reply, video], tools: [read, videoRead, grep] },
					{ stringLimits: SMALL },
					undefined,
				);
				return [...records(params.tools), ...records(params.input).flatMap(item => records(asArray(item.tools)))];
			};

			for (const length of [400, 401]) {
				const tools = carried(length);
				expect(
					tools.map(tool => tool.type),
					`${length}`,
				).toContain("video_read");
				const description = String(tools.find(tool => tool.name === "grep")?.description);
				expect(description.length, `${length}`).toBeLessThanOrEqual(400);
				expect(description.startsWith("g".repeat(200)), `${length}`).toBe(true);
			}
		});

		// A stored video read result replays its frames and soundtrack as data URLs. OpenAI decodes each whole and
		// refuses a cut one ("must be valid base64"), so they go out as stored at OpenAI's limits, whatever their length.
		it("replays a stored video read's frames and soundtrack whole", () => {
			const astra = responsesModel({ id: "gpt-6.3-astra" });
			const frame = `data:image/png;base64,${Buffer.alloc(800_000, 1).toString("base64")}`;
			const soundtrack = `data:audio/wav;base64,${Buffer.alloc(900_000, 2).toString("base64")}`;
			expect(Math.min(frame.length, soundtrack.length)).toBeGreaterThan(1_048_576);
			const media = {
				frames: [
					{ timestamp_seconds: 0, image_url: "data:image/png;base64,AAAA" },
					{ timestamp_seconds: 1, image_url: frame },
				],
				audio: { start_seconds: 0, audio_url: soundtrack },
			};
			const video: UserMessage = {
				role: "user",
				content: [
					textBlock("Inspect this clip"),
					{ type: "video", videoId: "vid_1", sourcePath: "clip.mp4", mimeType: "video/mp4" },
				],
				timestamp: 0,
			};
			const read = assistant(
				[
					{
						type: "toolCall",
						id: "call_read|vrc_1",
						name: "video_read",
						arguments: { action: "read", video_id: "vid_1", start_seconds: 0, end_seconds: 18 },
						providerMetadata: {
							type: "video_read",
							providerItemId: "vrc_1",
							execution: "client",
							videoId: "vid_1",
							startSeconds: 0,
							endSeconds: 18,
							modalities: ["frames", "audio"],
						},
					},
				],
				{ ...turnOf(astra), stopReason: "toolUse" },
			);
			const result: ToolResultMessage = {
				...toolResult("call_read|vrc_1", "video_read", "Two frames and a soundtrack"),
				providerMetadata: { type: "video_read", execution: "client", output: media },
			};
			const context = persisted<Context>({ messages: [video, read, result, user("Continue")] });

			const input = buildParams(astra, context, undefined, undefined).params.input;

			expect(findItem(input, "video_read_call_output", "call_read")?.output).toEqual(media);
		});

		// Inline media and opaque state go out whole at their replay positions only. The same keys and shapes in a
		// non-strict tool's parameter schema, or in Codex client metadata, hold strings like any other.
		it("sends look-alikes of replayed media and opaque state within the limit outside their replay positions", async () => {
			const frame = `data:image/png;base64,${Buffer.alloc(800_000, 1).toString("base64")}`;
			const prose = `a${" ".repeat(1_048_576)}z`;
			const signatures = {
				thought_signature: prose,
				thinking_signature: prose,
				reasoning_signature: prose,
				reasoning_opaque: prose,
			};
			const video = {
				type: "video_read_call_output",
				output: {
					frames: [{ timestamp_seconds: 0, image_url: frame }],
					audio: { start_seconds: 0, audio_url: frame },
				},
			};
			const inspect: Tool = {
				name: "inspect",
				description: "Inspect stored defaults",
				strict: false,
				parameters: {
					type: "object",
					properties: {
						signatures: { type: "object", default: signatures },
						video: { type: "object", default: video },
					},
				} as TJsonSchema,
			};

			const { params } = buildParams(
				gpt5Mini,
				persisted<Context>({ messages: [user("Say OK.")], tools: [inspect] }),
				undefined,
				undefined,
			);
			const codex = await buildTransformedCodexRequestBody(
				codexModel,
				persisted<Context>({ messages: [user("Say OK.")] }),
				{ clientMetadata: signatures },
			);

			const tool = records(params.tools).find(entry => entry.name === "inspect");
			expect(JSON.stringify(tool)).toContain('"type":"video_read_call_output"');
			const longest = Math.max(...allStrings(tool).map(text => [...text].length));
			expect(longest).toBeLessThanOrEqual(1_048_576);
			for (const key of Object.keys(signatures)) {
				const sent = String(codex.client_metadata?.[key]);
				expect([...sent].length, key).toBeLessThanOrEqual(1_048_576);
				expect(sent, key).toContain("of 1048578 characters left out here");
			}
		});

		// OpenRouter hands the upstream reasoning back from a replayed reasoning item's `id`, `format` and
		// `signature`. The signature is opaque, so it replays whole at OpenAI's limits.
		it("replays an OpenRouter reasoning signature whole", async () => {
			const model = bundled("openrouter", "openai/gpt-5");
			const signature = Buffer.alloc(800_000, 3).toString("base64");
			expect(signature.length).toBeGreaterThan(1_048_576);
			const reasoning = {
				type: "reasoning",
				id: "rs_or",
				format: "openai-responses-v1",
				signature,
				summary: [{ type: "summary_text", text: "Open a.txt." }],
			};
			const call = { type: "function_call", call_id: "call_a", name: "read", arguments: '{"path":"a.txt"}' };
			const turn = assistant(
				[
					thinkingBlock("Open a.txt."),
					{ type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } },
				],
				{
					...turnOf(model),
					stopReason: "toolUse",
					providerPayload: historyPayload(model.provider, [reasoning, call]),
				},
			);
			const context = persisted<Context>({
				messages: [user("Read a.txt."), turn, toolResult("call_a", "read", "A")],
			});

			const payload = await capture(model, context, undefined, { reasoning: Effort.Medium });

			expect(reasoningItems(payload.input).map(item => item.signature)).toEqual([signature]);
		});

		// A `scoped_content` part holds parts of its own, in a user message or a tool output, and an agent message
		// holds parts as a message does. An inline image in them replays whole, like one outside them, as does an
		// encrypted content part; arguments over the limit beside them are still shortened.
		it.each(["openai", "openai-codex"] as const)(
			"replays %s inline images in scoped content and agent messages whole, beside shortened arguments",
			async provider => {
				const frame = `data:image/png;base64,${Buffer.alloc(800_000, 1).toString("base64")}`;
				const encrypted = Buffer.alloc(800_000, 2).toString("base64");
				expect(Math.min(frame.length, encrypted.length)).toBeGreaterThan(1_048_576);
				const image = { type: "input_image", detail: "low", image_url: frame };
				const scoped = { type: "scoped_content", content: [image, { type: "input_text", text: "a frame" }] };
				const stored = [scoped, { type: "encrypted_content", encrypted_content: encrypted }];
				const items = [
					{ type: "message", role: "user", content: stored },
					{ type: "agent_message", author: "helper", recipient: "main", content: [image] },
					writeCall("big", "x".repeat(1_100_000)),
					{ type: "function_call_output", call_id: "call_big", output: [scoped] },
				];
				const context = persisted<Context>({
					messages: [user("Stored history", historyPayload(provider, items)), user("Continue")],
				});

				const input = records(await builders[provider](context));

				const message = input.find(item => item.role === "user" && Array.isArray(item.content));
				expect(asArray(message?.content)).toEqual(stored);
				expect(input.find(item => item.type === "agent_message")?.content).toEqual([image]);
				expect(asArray(findItem(input, "function_call_output", "call_big")?.output)).toEqual([scoped]);
				const sent = String(findItem(input, "function_call", "call_big")?.arguments);
				expect([...sent].length).toBeLessThanOrEqual(1_048_576);
				expect(JSON.parse(sent).content).toContain("of 1100000 characters left out here");
				expectPaired(input, "function_call", "call_big", "");
			},
		);

		// The provider counts code points: stored arguments of exactly the limit in code points go out as stored, also
		// when an astral character makes them one unit longer in UTF-16.
		it.each(["openai", "openai-codex"] as const)(
			"replays %s arguments of exactly the limit in code points byte for byte",
			async provider => {
				const shell = '{ "path" : "a.txt" , "content" : "\u{1F600}" }';
				const atLimit = shell.replace("\u{1F600}", `\u{1F600}${"a".repeat(1_048_576 - [...shell].length)}`);
				expect([...atLimit].length).toBe(1_048_576);
				expect(atLimit.length).toBe(1_048_577);
				const items = [
					{ ...writeCall("at", "x"), arguments: atLimit },
					{ type: "function_call_output", call_id: "call_at", output: "done" },
				];
				const context = persisted<Context>({
					messages: [user("Stored history", historyPayload(provider, items)), user("Continue")],
				});

				const input = records(await builders[provider](context));

				expect(findItem(input, "function_call", "call_at")?.arguments).toBe(atLimit);
				expect(findItem(input, "function_call_output", "call_at")?.output).toBe("done");
			},
		);

		// A model without freeform tools gets each custom tool call as a function call whose arguments are the
		// JSON-escaped input, so input under its own limit can still make arguments over theirs.
		it("sends custom tool input over the limit shortened, also as function call arguments", () => {
			const patch = (lines: number) => `*** Begin Patch\n${"+line\n".repeat(lines)}*** End Patch\n`;
			const over = patch(70);
			const under = patch(60);
			expect(over.length).toBeGreaterThan(400);
			expect(under.length).toBeLessThan(400);
			expect(JSON.stringify({ input: under }).length).toBeGreaterThan(400);
			const items = ["over", "under"].flatMap(id => [
				{
					type: "custom_tool_call",
					call_id: `call_${id}`,
					name: "apply_patch",
					input: id === "over" ? over : under,
				},
				{ type: "custom_tool_call_output", call_id: `call_${id}`, output: APPLY_PATCH_OUTPUT },
			]);
			const replay = (model: ResponsesModel) =>
				buildParams(
					model,
					{
						messages: persisted([
							user("Stored history", historyPayload(model.provider, items)),
							user("Continue"),
						]),
						tools: [applyPatchTool],
					},
					{ stringLimits: SMALL },
					undefined,
				).params.input;

			const custom = replay(gpt5Mini);
			const sentOver = String(findItem(custom, "custom_tool_call", "call_over")?.input);
			expect(sentOver.length).toBeLessThanOrEqual(400);
			expect(sentOver.startsWith(over.slice(0, 200))).toBe(true);
			expect(sentOver).toContain(`of ${over.length} characters left out here`);
			expect(sentOver).toContain("at most 400 characters in the input of one tool call");
			expect(findItem(custom, "custom_tool_call", "call_under")?.input).toBe(under);
			for (const id of ["over", "under"]) expectPaired(custom, "custom_tool_call", `call_${id}`, APPLY_PATCH_OUTPUT);

			const converted = replay(xaiOAuthModel);
			for (const [id, input] of [
				["over", over],
				["under", under],
			] as const) {
				const sent = String(findItem(converted, "function_call", `call_${id}`)?.arguments);
				expect(sent.length, id).toBeLessThanOrEqual(400);
				const args = JSON.parse(sent);
				expect(args.input.startsWith(input.slice(0, 150)), id).toBe(true);
				expect(args.input, id).toContain("characters left out here");
				expectPaired(converted, "function_call", `call_${id}`, APPLY_PATCH_OUTPUT);
			}
		});

		// OpenRouter's Gemini models get each tool result as a JSON envelope (`{"output": …}`): the value inside it
		// is shortened, so the envelope stays valid JSON.
		it("keeps a JSON-wrapped tool result valid JSON when it is shortened", async () => {
			const gemini = modelFixture({
				id: "google/gemini-4-neon",
				api: "openrouter",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				input: ["text"],
				contextWindow: 1_048_576,
				maxTokens: 65_536,
			});
			expect(gemini.compat).toMatchObject({ wrapToolResultJson: true });
			const turn = { api: gemini.api, provider: gemini.provider, model: gemini.id };
			const context = persisted<Context>({
				messages: [
					user("Read the log."),
					assistant([readToolCall("log", "a.log")], { ...turn, stopReason: "toolUse" }),
					readResult("log", "o".repeat(1_100)),
					user("Continue"),
				],
			});

			const { payload } = await inspectPayload<Payload>(observer =>
				stream(gemini, context, { ...observer, apiKey: "test-key", stringLimits: SMALL }),
			);

			const output = String(findItem(payload.input, "function_call_output")?.output);
			expect(output.length).toBeLessThanOrEqual(1_000);
			// The envelope also carries the user turn that follows the result, so its value is longer than the log.
			const value = String(JSON.parse(output).output);
			expect(value.startsWith("o".repeat(800))).toBe(true);
			expect(value).toMatch(/… \[\d+ of \d+ characters left out here/);
		});

		// Beside an image, the result goes out as parts, and each text part carries its own envelope.
		it("keeps a JSON-wrapped text part of a tool result beside an image valid JSON when it is shortened", async () => {
			const gemini = modelFixture({
				id: "google/gemini-4-neon",
				api: "openrouter",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_048_576,
				maxTokens: 65_536,
			});
			expect(gemini.compat).toMatchObject({ wrapToolResultJson: true });
			const turn = { api: gemini.api, provider: gemini.provider, model: gemini.id };
			const result: ToolResultMessage = {
				...readResult("log", ""),
				content: [
					{ type: "text", text: "o".repeat(1_100) },
					{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
				],
			};
			const context = persisted<Context>({
				messages: [
					user("Read the log."),
					assistant([readToolCall("log", "a.log")], { ...turn, stopReason: "toolUse" }),
					result,
					user("Continue"),
				],
			});

			const { payload } = await inspectPayload<Payload>(observer =>
				stream(gemini, context, { ...observer, apiKey: "test-key", stringLimits: SMALL }),
			);

			const parts = records(asArray(findItem(payload.input, "function_call_output")?.output));
			expect(parts.map(part => part.type)).toContain("input_image");
			const texts = parts.filter(part => part.type === "input_text").map(part => String(part.text));
			expect(texts.length).toBeGreaterThan(0);
			const long = texts.find(text => text.includes("characters left out here"));
			expect(String(long).length).toBeLessThanOrEqual(1_000);
			const value = String(JSON.parse(String(long)).output);
			expect(value.startsWith("o".repeat(800))).toBe(true);
			expect(value).toContain("of 1100 characters left out here");
			for (const text of texts) expect(() => JSON.parse(text), text.slice(0, 40)).not.toThrow();
		});

		// A citation gives positions in its text. One into the part that is left out would point into the note
		// or past the end, so a shortened text goes out with only the citations inside the head it keeps.
		it("sends shortened assistant text with the citations inside its kept head only", () => {
			const text = `${"a".repeat(977)}https://example.invalid/`;
			expect(text.length).toBe(1_001);
			const inHead = {
				type: "url_citation",
				start_index: 0,
				end_index: 10,
				url: "https://example.invalid/a",
				title: "a",
			};
			const pastHead = {
				type: "url_citation",
				start_index: 977,
				end_index: 1_001,
				url: "https://example.invalid/",
				title: "b",
			};
			const fileAtEnd = { type: "file_citation", index: 1_001, file_id: "file_b", filename: "b.txt" };
			const annotations = [inHead, pastHead, fileAtEnd];
			const message = { ...nativeAssistant(text), content: [{ type: "output_text", text, annotations }] };
			const underText = "u".repeat(100);
			const underAnnotations = [{ ...pastHead, start_index: 90, end_index: 100 }];
			const under = {
				...nativeAssistant(underText),
				content: [{ type: "output_text", text: underText, annotations: underAnnotations }],
			};

			const input = buildParams(
				gpt5Mini,
				persisted<Context>({
					messages: [
						nativeTurn([message], { incremental: true }),
						user("Next"),
						nativeTurn([under], { incremental: true }),
					],
				}),
				{ stringLimits: SMALL },
				undefined,
			).params.input;

			const parts = records(input)
				.filter(item => item.role === "assistant")
				.flatMap(item => records(asArray(item.content)));
			const shortened = parts.find(part => part.text !== underText);
			expect(String(shortened?.text).length).toBeLessThanOrEqual(1_000);
			expect(String(shortened?.text)).toContain("of 1001 characters left out here");
			expect(shortened?.annotations).toEqual([inHead]);
			expect(parts.find(part => part.text === underText)?.annotations).toEqual(underAnnotations);
		});

		// Hosted and local tool items replay from stored history as they were stored, and OpenAI limits their
		// strings too: the text limit for shell output, patches and patch output, the string limit for the rest.
		const hostedToolItems = (): Item[] => [
			{ type: "shell_call", id: "sh_1", call_id: "call_sh", status: "completed", action: { commands: ["ls"] } },
			{
				type: "shell_call_output",
				call_id: "call_sh",
				output: [{ stdout: "a.txt", stderr: "", outcome: { type: "exit", exit_code: 0 } }],
			},
			{
				type: "apply_patch_call",
				id: "ap_1",
				call_id: "call_ap",
				status: "completed",
				operation: { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\n" },
			},
			{ type: "apply_patch_call_output", call_id: "call_ap", status: "completed", output: "done" },
			{
				type: "tool_search_call",
				id: "ts_1",
				call_id: "call_ts",
				execution: "client",
				status: "completed",
				arguments: { query: "notes" },
			},
			{
				type: "tool_search_output",
				call_id: "call_ts",
				execution: "client",
				status: "completed",
				tools: [{ type: "function", name: "notes", description: "Read notes.", parameters: {} }],
			},
			{
				type: "mcp_list_tools",
				id: "mcpl_1",
				server_label: "docs",
				tools: [{ name: "search", input_schema: {}, description: "Search docs." }],
			},
			{
				type: "mcp_call",
				id: "mcp_1",
				server_label: "docs",
				name: "search",
				arguments: '{"q":"notes"}',
				output: "found",
				error: { type: "mcp_protocol_error", code: 1, message: "none" },
			},
			{ type: "mcp_approval_request", id: "mcpr_1", server_label: "docs", name: "search", arguments: '{"q":"x"}' },
			{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false, reason: "not now" },
			{
				type: "code_interpreter_call",
				id: "ci_1",
				status: "completed",
				container_id: "cntr_1",
				code: "print(1)",
				outputs: [{ type: "logs", logs: "1" }],
			},
			{
				type: "web_search_call",
				id: "ws_1",
				status: "completed",
				action: {
					type: "search",
					query: "notes",
					queries: ["notes"],
					sources: [{ type: "url", url: "https://example.invalid/" }],
				},
			},
			{
				type: "web_search_call",
				id: "ws_2",
				status: "completed",
				action: { type: "find_in_page", url: "https://example.invalid/", pattern: "notes" },
			},
			{
				type: "web_search_call",
				id: "ws_3",
				status: "completed",
				action: { type: "open_page", url: "https://example.invalid/" },
			},
			{
				type: "file_search_call",
				id: "fs_1",
				status: "completed",
				queries: ["notes"],
				results: [{ file_id: "file_1", filename: "a.txt", score: 0.5, text: "notes", attributes: {} }],
			},
			{
				type: "additional_tools",
				role: "developer",
				tools: [
					{ type: "function", name: "todo", description: "Track work.", parameters: {} },
					{
						type: "namespace",
						name: "docs",
						description: "Docs tools.",
						tools: [{ type: "function", name: "search", description: "Search docs.", parameters: {} }],
					},
				],
			},
			{
				type: "message",
				role: "assistant",
				content: [
					{
						type: "output_text",
						text: "See notes.",
						annotations: [
							{
								type: "url_citation",
								start_index: 4,
								end_index: 9,
								url: "https://example.invalid/",
								title: "Notes",
							},
						],
					},
				],
			},
			{ type: "function_call", call_id: "call_file", name: "read", arguments: '{"path":"a.pdf"}' },
			{
				type: "function_call_output",
				call_id: "call_file",
				output: [{ type: "input_file", filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERg==" }],
			},
		];
		const replayHostedToolItems = (items: Item[]) =>
			buildParams(
				gpt5Mini,
				persisted<Context>({
					messages: [user("Stored history", historyPayload("openai", items)), user("Continue")],
				}),
				{ stringLimits: SMALL },
				undefined,
			).params.input;
		const valueAt = (value: unknown, path: Array<string | number>): unknown =>
			path.reduce<unknown>(
				(current, key) => (isRecord(current) || Array.isArray(current) ? Reflect.get(current, key) : undefined),
				value,
			);
		const hostedStrings: Array<{
			name: string;
			find: (item: Item) => boolean;
			path: Array<string | number>;
			limit: keyof OpenAIStringLimits;
			json?: true;
		}> = [
			...(
				[
					["shell_call.action.commands[]", "shell_call", ["action", "commands", 0], "string"],
					["shell_call_output.output[].stdout", "shell_call_output", ["output", 0, "stdout"], "text"],
					["shell_call_output.output[].stderr", "shell_call_output", ["output", 0, "stderr"], "text"],
					["apply_patch_call.operation.diff", "apply_patch_call", ["operation", "diff"], "text"],
					["apply_patch_call_output.output", "apply_patch_call_output", ["output"], "text"],
					["tool_search_output.tools[].description", "tool_search_output", ["tools", 0, "description"], "string"],
					["mcp_list_tools.tools[].description", "mcp_list_tools", ["tools", 0, "description"], "string"],
					["mcp_call.output", "mcp_call", ["output"], "string"],
					["mcp_call.error.message", "mcp_call", ["error", "message"], "string"],
					["mcp_approval_response.reason", "mcp_approval_response", ["reason"], "string"],
					["code_interpreter_call.code", "code_interpreter_call", ["code"], "string"],
					["code_interpreter_call.outputs[].logs", "code_interpreter_call", ["outputs", 0, "logs"], "string"],
					["file_search_call.queries[]", "file_search_call", ["queries", 0], "string"],
					["file_search_call.results[].text", "file_search_call", ["results", 0, "text"], "string"],
					["additional_tools.tools[].description", "additional_tools", ["tools", 0, "description"], "string"],
					[
						"additional_tools.tools[].tools[].description",
						"additional_tools",
						["tools", 1, "tools", 0, "description"],
						"string",
					],
					["url_citation.title", "message", ["content", 0, "annotations", 0, "title"], "string"],
					["url_citation.url", "message", ["content", 0, "annotations", 0, "url"], "string"],
					["function_call_output.output[].filename", "function_call_output", ["output", 0, "filename"], "string"],
				] as const
			).map(([name, type, path, limit]) => ({
				name,
				find: (item: Item) => item.type === type,
				path: [...path],
				limit,
			})),
			...(
				[
					["query", "search", ["action", "query"]],
					["queries[]", "search", ["action", "queries", 0]],
					["sources[].url", "search", ["action", "sources", 0, "url"]],
					["pattern", "find_in_page", ["action", "pattern"]],
					["url", "open_page", ["action", "url"]],
				] as const
			).map(([field, action, path]) => ({
				name: `web_search_call.action.${field}`,
				// The replay sends web search calls without their ids, so each is found by its action.
				find: (item: Item) =>
					item.type === "web_search_call" && isRecord(item.action) && item.action.type === action,
				path: [...path],
				limit: "string" as const,
			})),
			{
				name: "mcp_call.arguments",
				find: item => item.type === "mcp_call",
				path: ["arguments"],
				limit: "string",
				json: true,
			},
			{
				name: "mcp_approval_request.arguments",
				find: item => item.type === "mcp_approval_request",
				path: ["arguments"],
				limit: "string",
				json: true,
			},
		];
		it.each(hostedStrings)("sends $name over its limit shortened", ({ find, path, limit: kind, json }) => {
			const limit = SMALL[kind];
			const items = hostedToolItems();
			const holder = valueAt(items.find(find), path.slice(0, -1));
			if (!isRecord(holder) && !Array.isArray(holder)) throw new Error(`no ${path.join(".")}`);
			const over = json ? JSON.stringify({ q: "k".repeat(limit) }) : "k".repeat(limit + 1);
			Reflect.set(holder, path.at(-1)!, over);

			const input = replayHostedToolItems(items);

			const sent = String(valueAt(records(input).find(find), path));
			expect(sent.length).toBeLessThanOrEqual(limit);
			const text = json ? String(JSON.parse(sent).q) : sent;
			expect(text.startsWith("k".repeat(limit / 2))).toBe(true);
			expect(text).toContain(`characters left out here: the provider accepts at most ${limit} characters`);
			expect(kinds(input)).toEqual(kinds(replayHostedToolItems(hostedToolItems())));
		});

		it("sends every hosted and local tool item at the limits as stored", () => {
			const items = hostedToolItems();
			for (const { find, path, limit } of hostedStrings) {
				const holder = valueAt(items.find(find), path.slice(0, -1));
				if (!isRecord(holder) && !Array.isArray(holder)) throw new Error(`no ${path.join(".")}`);
				Reflect.set(holder, path.at(-1)!, "k".repeat(SMALL[limit]));
			}

			const input = replayHostedToolItems(items);

			for (const { name, find, path, limit } of hostedStrings) {
				expect(valueAt(records(input).find(find), path), name).toBe("k".repeat(SMALL[limit]));
			}
		});
	});

	it("replays frozen native computer calls without writing to stored history", async () => {
		const computer = Object.freeze({
			type: "computer_call",
			id: "cu_stored",
			call_id: "call_stored",
			action: { type: "screenshot" },
			pending_safety_checks: [],
		});
		const context: Context = {
			messages: [
				nativeTurn([computer, screenshotOutput("call_stored")], { incremental: true, provider: "openai-codex" }),
				user("Continue"),
			],
		};
		const model = { ...createCodexModel("gpt-5.5"), supportsComputerUse: true };
		const payload = await buildTransformedCodexRequestBody(model, context, undefined);
		expect(findItem(payload.input, "computer_call")).toMatchObject({ id: "cu_stored", call_id: "call_stored" });
	});

	const metadataRows = (["openai", "openai-codex"] as const).flatMap(provider =>
		[false, true].map(snapshot => ({ provider, snapshot })),
	);
	it.each(metadataRows)("strips internal metadata ($provider, snapshot=$snapshot)", async ({ provider, snapshot }) => {
		const message = Object.freeze({
			type: "message",
			role: "assistant",
			phase: "commentary",
			content: [{ type: "output_text", text: "Previous answer", annotations: [] }],
			metadata: { turn_id: "turn_1" },
			internal_chat_message_metadata_passthrough: { content_token_count: 52, create_time: 1, turn_id: "turn_1" },
		});
		const context: Context = {
			messages: [
				snapshot
					? user("Compacted history", historyPayload(provider, [message], false))
					: nativeTurn([message], { incremental: true, provider }),
				user("Continue"),
			],
		};
		const payload =
			provider === "openai-codex"
				? await buildTransformedCodexRequestBody(createCodexModel("gpt-5.5"), context, undefined)
				: await capture(gpt5Mini, context);
		const { internal_chat_message_metadata_passthrough: _internal, ...expected } = message;
		expect(findItem(payload.input, "message")).toEqual(expected);
		expect(message.internal_chat_message_metadata_passthrough.content_token_count).toBe(52);
	});

	it("clamps stored original image hints when replay support is unknown", () => {
		const image = { type: "input_image", detail: "original", image_url: PNG_URL };
		const items = [image, { type: "message", role: "user", content: [{ ...image }] }];
		const supported = sanitizeOpenAIResponsesHistoryItemsForReplay(items, { supportsImageDetailOriginal: true });
		expect(imageDetails(sanitizeOpenAIResponsesHistoryItemsForReplay(items))).toEqual(["auto", "auto"]);
		expect(imageDetails(supported)).toEqual(["original", "original"]);
	});

	it("adapts persisted native and reconstructed apply_patch replay for xai-oauth, keeping OpenAI custom replay", () => {
		const patch = { input: EMPTY_PATCH };
		const call = {
			type: "toolCall" as const,
			id: "call_new",
			name: "apply_patch",
			arguments: patch,
			customWireName: "apply_patch",
		};
		const nativeFrame = { type: "input_image", detail: "original", image_url: PNG_URL };
		const frame = { type: "image" as const, mimeType: "image/png", data: "ZmFrZQ==", detail: "original" as const };
		const replay = (model: ResponsesModel) => {
			const providerPayload = historyPayload(model.provider, [
				{ ...nativeUser("native frame"), content: [nativeFrame] },
				{ type: "custom_tool_call", call_id: "call_old", name: "apply_patch", input: EMPTY_PATCH },
				{ type: "custom_tool_call_output", call_id: "call_old", output: APPLY_PATCH_OUTPUT },
			]);
			const messages: Context["messages"] = [
				assistant([textBlock("fallback should not be replayed")], { ...turnOf(model), providerPayload }),
				{ role: "user", content: [textBlock("previous frame"), frame], timestamp: 0 },
				assistant([call], { stopReason: "toolUse" }),
				toolResult("call_new", "edit", APPLY_PATCH_OUTPUT),
			];
			return buildResponsesInput({
				model,
				context: { messages, tools: [applyPatchTool] },
				strictResponsesPairing: false,
				supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
				nativeHistory: { replay: true, filterReasoning: model.compat.filterReasoningHistory },
			});
		};
		const toolItems = (input: unknown[]) => records(input).filter(item => typeof item.call_id === "string");
		const callIds = ["call_old", "call_new"];
		const xaiInput = replay(xaiOAuthModel);
		expect(toolItems(xaiInput)).toEqual(
			callIds.flatMap(call_id => [
				{ type: "function_call", call_id, name: "edit", arguments: JSON.stringify(patch) },
				{ type: "function_call_output", call_id, output: APPLY_PATCH_OUTPUT },
			]),
		);
		expect(imageDetails(xaiInput)).toEqual(["auto", "auto"]);

		const openaiInput = replay(gpt5Mini);
		expect(toolItems(openaiInput)).toEqual(
			callIds.flatMap(call_id => [
				{ type: "custom_tool_call", call_id, name: "apply_patch", input: EMPTY_PATCH },
				{ type: "custom_tool_call_output", call_id, output: APPLY_PATCH_OUTPUT },
			]),
		);
		expect(imageDetails(openaiInput)).toEqual(["original", "original"]);
	});

	it("uses canonical instructions field for endpoints without developer-role support", async () => {
		const model = buildModel({
			...gpt5Mini,
			baseUrl: "https://proxy.example.com/v1",
			compat: gpt5Mini.compatConfig,
		} as Spec);
		const payload = await capture(model, {
			systemPrompt: ["stable instructions", "second instructions"],
			messages: [user("hi")],
		});
		expect(payload.instructions).toBe("stable instructions\n\nsecond instructions");
		expect(payload.input).toEqual([wireUser("hi")]);
	});

	it.each([
		{ shape: "current", providerPayload: historyPayload("openai", snapshotHistoryItems, false) },
		// Backward compat: old full-snapshot payloads without the incremental flag still replace history.
		{ shape: "legacy", providerPayload: { type: "openaiResponsesHistory" as const, items: snapshotHistoryItems } },
	])("replaces history with a $shape full snapshot behind the system instructions", async ({ providerPayload }) => {
		const payload = await capture(gpt5Mini, {
			systemPrompt: ["stable instructions", "second instructions"],
			messages: [
				user("generic history that should be replaced"),
				nativeTurn([], { providerPayload }),
				user("follow-up"),
			],
		});
		expect(payload.input).toEqual([
			{ role: "developer", content: "stable instructions" },
			{ role: "developer", content: "second instructions" },
			...snapshotHistoryItems,
			wireUser("follow-up"),
		]);
	});

	it.each<{ name: string; context: Context }>([
		{ name: "native snapshots", context: resumedContext("openai") },
		{
			name: "stale thinking signatures",
			context: {
				messages: [
					user(SUMMARY),
					nativeTurn([{ type: "reasoning", encrypted_content: "enc_snapshot" }], {
						incremental: true,
						content: [encryptedThinking("stale", "enc_stale"), textBlock(REBUILT)],
					}),
					user("follow-up user"),
				],
			},
		},
	])("rebuilds history instead of replaying $name on a cold connection-bound session", async ({ context }) => {
		const payload = await capture(asConnectionBound(gpt5Mini), context, new Map());
		expectColdRebuild(payload.input);
	});

	it("preserves remote replacement history on cold openai session state", async () => {
		const context: Context = {
			messages: [
				user(SUMMARY, historyPayload("openai", preservedHistoryItems, false)),
				nativeTurn([], { content: [textBlock("generic assistant that should be preserved")] }),
				user("follow-up user"),
			],
		};
		const payload = await capture(asConnectionBound(gpt5Mini), context, new Map());
		expect(payload.input).toEqual([
			...preservedHistoryItems,
			wireAssistant("generic assistant that should be preserved"),
			wireUser("follow-up user"),
		]);
	});

	it("reports the replay decision each request makes through openAIResponsesReplaysNativeHistory", async () => {
		const observed: Array<{ step: string; reported: boolean; replayed: boolean }> = [];
		for (const model of [copilot, gpt5Mini, xai, bundled("openrouter", "z-ai/glm-5.3-flash")]) {
			const context = resumedEncryptedReasoningContext(model);
			const state: SessionState = new Map();
			const observe = async (step: string, sessionState: SessionState | undefined) => {
				const reported = openAIResponsesReplaysNativeHistory(model, sessionState);
				const replayed = hasEncryptedReasoning((await capture(model, context, sessionState)).input);
				observed.push({ step: `${model.provider} ${step}`, reported, replayed });
			};
			await observe("without session state", undefined);
			await observe("first request", state);
			warm(state);
			await observe("warmed", state);
			for (const value of state.values()) value.close();
			await observe("closed", state);
		}

		for (const { step, reported, replayed } of observed)
			expect({ step, reported }).toEqual({ step, reported: replayed });
		// Only the connection-bound host starts cold; every host is cold after a close.
		expect(observed.filter(o => !o.replayed).map(o => o.step)).toEqual([
			"github-copilot first request",
			"github-copilot closed",
			"openai closed",
			"xai-oauth closed",
			"openrouter closed",
		]);
	});

	it("keeps a closed provider session state cold when a request started before the close succeeds", async () => {
		const context = resumedEncryptedReasoningContext(xai);
		const state: SessionState = new Map();
		const requested = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const events = [
			{ type: "response.created", response: { id: "resp_side" } },
			{ type: "response.output_item.done", item: { id: "msg_side", ...wireAssistant("side answer") } },
			{ type: "response.completed", response: { id: "resp_side", status: "completed" } },
		];
		const inFlight = streamOpenAIResponses(xai, context, {
			apiKey: "test-key",
			providerSessionState: state,
			fetch: async () => {
				requested.resolve();
				await released.promise;
				return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		}).result();
		await requested.promise;
		for (const value of state.values()) value.close();
		released.resolve();
		expect((await inFlight).stopReason).toBe("stop");

		expect(hasEncryptedReasoning((await capture(xai, context, state)).input)).toBe(false);
	});

	it("does not warm GitHub Copilot replay when only OpenAI replay state is warmed", async () => {
		const state: SessionState = new Map();
		await capture(gpt5Mini, resumedContext("openai"), state);
		warm(state);
		expectColdRebuild((await capture(copilot, resumedContext("github-copilot"), state)).input);
	});

	it("replays plaintext reasoning turns on a cold resumed session exactly as a warm session does", async () => {
		// A new process resumes a session whose server returned plaintext reasoning. Rebuilding those
		// turns dropped the reasoning and re-serialized tool arguments, so the first resumed request no
		// longer extended the prefix the server cached and it prefilled the whole context again.
		const context: Context = {
			messages: [
				user("Read note.txt, then reply."),
				selfHostedTurn(
					[thinkingBlock("Read the note first."), readToolCall("1", "note.txt")],
					[
						// An explicit `encrypted_content: null` carries no blob; the turn is still plaintext.
						{ ...plaintextReasoningItem("rs_1", "Read the note first."), encrypted_content: null },
						{ ...readFunctionCall("1", "note.txt"), status: "completed" },
					],
					"toolUse",
				),
				readResult("1", "hello"),
				selfHostedTurn(
					[thinkingBlock("The note says hello."), textBlock("It says hello.")],
					[
						plaintextReasoningItem("rs_2", "The note says hello."),
						{ ...wireAssistant("It says hello."), id: "msg_2" },
					],
				),
				user("Read it again."),
			],
		};

		const cold = await capture(asConnectionBound(plaintextReasoningModel), context, new Map());
		const warmPayload = await capture(plaintextReasoningModel, context);
		expect(reasoningTexts(cold.input)).toEqual(["Read the note first.", "The note says hello."]);
		expect(findItem(cold.input, "function_call", "call_1")?.arguments).toBe('{"path": "note.txt"}');
		expect(cold.input).toEqual(warmPayload.input);
	});

	it("replays only plaintext reasoning turns without server-issued state on a cold session", async () => {
		// Reasoning alone does not make a turn safe to replay across processes: an `encrypted_content`
		// blob or a surviving item id is exactly what #488's backends bind to one connection, and
		// summary-only reasoning is no evidence of a plaintext-reasoning server. Those turns stay
		// rebuilt even when an earlier turn of the same request replays natively.
		const context: Context = {
			messages: [
				user("Read a.txt and b.txt, then draw them."),
				selfHostedTurn(
					[readToolCall("a", "a.txt")],
					[plaintextReasoningItem("rs_a", "Start with a.txt."), readFunctionCall("a", "a.txt")],
					"toolUse",
				),
				readResult("a", "alpha"),
				selfHostedTurn(
					[readToolCall("b", "b.txt")],
					[
						{ ...plaintextReasoningItem("rs_b", "Now b.txt."), encrypted_content: "enc_b" },
						readFunctionCall("b", "b.txt"),
					],
					"toolUse",
				),
				readResult("b", "beta"),
				selfHostedTurn(
					[textBlock("Drawn.")],
					[
						plaintextReasoningItem("rs_c", "Draw both."),
						{ type: "image_generation_call", id: "ig_c", status: "completed", result: "aW1hZ2U=" },
						wireAssistant("Drawn."),
					],
				),
				user("Summarize."),
				selfHostedTurn(
					[textBlock("Summary.")],
					[
						{ type: "reasoning", id: "rs_d", summary: [{ type: "summary_text", text: "Summarize both." }] },
						wireAssistant("Summary."),
					],
				),
				user("Thanks."),
			],
		};

		const input = (await capture(asConnectionBound(plaintextReasoningModel), context, new Map())).input;
		expect(kinds(input)).toEqual([
			"user",
			"reasoning",
			"function_call:call_a",
			"function_call_output:call_a",
			"function_call:call_b",
			"function_call_output:call_b",
			"message",
			"user",
			"message",
			"user",
		]);
		expect(reasoningTexts(input)).toEqual(["Start with a.txt."]);
		expect(findItem(input, "function_call", "call_a")?.arguments).toBe('{"path": "a.txt"}');
		expect(hasEncryptedReasoning(input)).toBe(false);
		expect(JSON.stringify(input)).not.toContain("ig_c");
	});

	describe("summary-only reasoning on a warm session (#14288)", () => {
		// Servers that stream reasoning as summary text return reasoning items without
		// `reasoning_text`. A warm session replays them natively, so the targets that require
		// `reasoning_text` on every turn (DeepSeek family) need it filled in, as the cold rebuild does.
		const summary = (text: string) => [{ type: "summary_text", text }];
		const readA = { type: "toolCall" as const, id: "call_a", name: "read", arguments: { path: "a.txt" } };
		const readAItem = { type: "function_call", call_id: "call_a", name: "read", arguments: '{"path":"a.txt"}' };

		function readTurn(model: ResponsesModel, reasoningItem: Item): AssistantMessage {
			return assistant([thinkingBlock("Open a.txt."), readA], {
				...turnOf(model),
				stopReason: "toolUse",
				providerPayload: historyPayload(model.provider, [reasoningItem, readAItem]),
			});
		}

		function summaryOnlyReasoningContext(model: ResponsesModel): Context {
			const thinkingSignature = JSON.stringify({ type: "reasoning", id: "rs_b", summary: summary("It says A.") });
			return {
				messages: [
					user("Read a.txt."),
					readTurn(model, { type: "reasoning", id: "rs_a", summary: summary("Open a.txt.") }),
					toolResult("call_a", "read", "A"),
					// No native payload: the warm path replays the thinking signature.
					assistant([thinkingBlock("It says A.", thinkingSignature), textBlock("A.")], turnOf(model)),
					user("Thanks."),
				],
			};
		}

		it.each<{ name: string; model: ResponsesModel; expected: string[] }>([
			{
				name: "carries the cold rebuild's reasoning_text for targets that require it",
				model: bundled("commandcode", "deepseek/deepseek-v4.1-flash"),
				expected: ["Open a.txt.", "It says A."],
			},
			{
				name: "replays summary-only items verbatim for targets that do not require reasoning_text",
				model: plaintextReasoningModel,
				expected: [],
			},
		])("$name", async ({ model, expected }) => {
			const context = summaryOnlyReasoningContext(model);
			const options = { reasoning: Effort.Medium };
			const cold = await capture(asConnectionBound(model), context, new Map(), options);
			const warmPayload = await capture(model, context, undefined, options);
			expect(reasoningTexts(warmPayload.input)).toEqual(expected);
			expect(reasoningTexts(cold.input)).toEqual(expected);
		});

		it("replays encrypted summary items verbatim on OpenRouter tool-call turns", async () => {
			// OpenRouter requires reasoning on tool-call turns for every reasoning model; an
			// OpenAI-family item's opaque `encrypted_content` is its reasoning, so the summary must not
			// be injected as `reasoning_text`.
			const model = bundled("openrouter", "openai/gpt-5");
			const reasoningItem = { type: "reasoning", encrypted_content: "enc_blob", summary: summary("Open a.txt.") };
			const context: Context = {
				messages: [user("Read a.txt."), readTurn(model, reasoningItem), toolResult("call_a", "read", "A")],
			};
			const payload = await capture(model, context, undefined, { reasoning: Effort.Medium });
			expect(reasoningItems(payload.input)).toEqual([reasoningItem]);
		});

		it.each(["anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5"])(
			"does not synthesize or duplicate foreign reasoning items on OpenRouter %s",
			async id => {
				// Rebuilt via buildModel (live KDL rules.json) rather than bundled JSON snapshot.
				const model = buildModel({
					id,
					name: id,
					api: "openrouter",
					provider: "openrouter",
					baseUrl: "https://openrouter.ai/api/v1",
					reasoning: true,
					input: ["text"],
					cost,
					contextWindow: 200_000,
					maxTokens: 16_000,
				}) as unknown as ResponsesModel;
				const structuredNote = "- `src/abi.h:12`: `OvnfsCtrlHdr` is 16 bytes";
				const foreignWithSpec = assistant(
					[
						thinkingBlock(`WHOA!\n${structuredNote}`),
						{ type: "toolCall", id: "call_spec", name: "read", arguments: { path: "abi.h" } },
					],
					{ api: "openrouter", provider: "openrouter", model: "google/gemini-4-neon", stopReason: "toolUse" },
				);
				const foreignProseOnly = assistant(
					[
						thinkingBlock("Let's check the next file!"),
						{ type: "toolCall", id: "call_prose", name: "read", arguments: { path: "next.h" } },
					],
					{ api: "openrouter", provider: "openrouter", model: "google/gemini-4-neon", stopReason: "toolUse" },
				);
				const nativeOwnItem = { type: "reasoning", encrypted_content: "enc_claude_own", summary: [] };
				const context: Context = {
					messages: [
						user("Inspect abi.h"),
						foreignWithSpec,
						toolResult("call_spec", "read", "abi.h contents"),
						foreignProseOnly,
						toolResult("call_prose", "read", "next.h contents"),
						readTurn(model, nativeOwnItem),
						toolResult("call_a", "read", "A"),
					],
				};

				const payload = await capture(model, context, undefined, {
					reasoning: Effort.Medium,
				});
				// Only the same-model Claude turn's native encrypted reasoning item replays;
				// zero synthetic "reasoning unavailable" items and zero duplicate foreign reasoning items.
				expect(reasoningItems(payload.input)).toEqual([nativeOwnItem]);
				const outputs = (payload.input ?? []).filter(item => item.type === "function_call_output");
				expect(String(outputs[0]?.output ?? "")).toBe("abi.h contents");
				expect(String(outputs[1]?.output ?? "")).toBe("next.h contents");
			},
		);
	});

	describe("DeepSeek Responses reasoning_text synthesis", () => {
		// DeepSeek-family Responses targets reject a thinking-mode continuation whose assistant turns
		// lack a reasoning item carrying non-empty `reasoning_text`:
		//   400 The reasoning_text in the thinking mode must be passed back to the API.
		// Replayed turns that lost their native reasoning (minted by another model before a switch, or
		// stripped by compaction) get a synthesized item with non-empty `reasoning_text`.
		const deepseek = bundled("opencode-go", "deepseek-v4-flash");
		const deepseekTurn = (content: AssistantMessage["content"]) => assistant(content, turnOf(deepseek));
		const xhigh = { reasoning: Effort.XHigh };

		function priorTurnContext(prior: AssistantMessage, followUp = "Run the tests"): Context {
			return { messages: [user("Edit bar"), prior, user(followUp)] };
		}

		const foreignResponsesTurn = assistant(
			[
				thinkingBlock("Refactor plan for foo.", '{"type":"reasoning","id":"rs_prev"}'),
				textBlock("Refactored bar.ts."),
			],
			{ provider: "github-copilot", model: "gpt-5.6-sol" },
		);

		it.each<{ name: string; context: Context; text: string }>([
			{
				// Same api, different provider+model -> block re-encode.
				name: "a foreign assistant turn replayed after a model switch",
				context: priorTurnContext(foreignResponsesTurn, "Now update the tests"),
				text: "Refactor plan for foo.",
			},
			{
				// No native providerPayload (dropped by compaction): the surviving thinking block has no
				// native signature, so its text rides in the synthesized item instead of the placeholder.
				name: "a same-model thinking block that survives replay",
				context: priorTurnContext(
					deepseekTurn([thinkingBlock("Inspect bar.ts before editing."), textBlock("Edited bar.ts.")]),
				),
				text: "Inspect bar.ts before editing.",
			},
			{
				// Compaction dropped the reasoning entirely; only the message survives.
				name: "a turn with no surviving thinking block",
				context: priorTurnContext(deepseekTurn([textBlock("Edited bar.ts.")])),
				text: SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
			},
			{
				// After a model switch, foreign thinking is demoted to text. A placeholder in each required
				// item became a few-shot pattern: DeepSeek and Kimi echoed "reasoning unavailable".
				name: "another model's demoted thinking",
				context: {
					messages: [
						user("Edit bar"),
						assistant(
							[
								thinkingBlock("Inspect bar.ts before editing.", "sig"),
								{ type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "bar.ts" } },
							],
							{ api: "anthropic-messages", provider: "anthropic", model: "claude-opus", stopReason: "toolUse" },
						),
						toolResult("toolu_read", "read", "contents"),
					],
				},
				text: "Inspect bar.ts before editing.",
			},
		])("synthesizes one reasoning item ahead of $name", async ({ context, text }) => {
			const payload = await capture(deepseek, context, undefined, xhigh);
			expect(payload.reasoning?.effort).toBeDefined();
			expect(reasoningTexts(payload.input)).toEqual([text]);
			expect(kinds(payload.input)[1]).toBe("reasoning");
			const visible = payload.input?.filter(item => item.type === "message");
			expect(JSON.stringify(visible)).not.toContain(text);
		});

		it.each([
			{
				name: "reasoning is disabled for the turn",
				model: deepseek,
				prior: foreignResponsesTurn,
				options: { disableReasoning: true },
			},
			{
				name: "the target is not DeepSeek",
				model: gpt5Mini,
				prior: assistant([thinkingBlock("Cross-provider reasoning."), textBlock("Answer.")], {
					provider: "anthropic",
					model: "claude-sonnet-4-5",
				}),
				options: xhigh,
			},
		])("does not synthesize a reasoning item when $name", async ({ model, prior, options }) => {
			const payload = await capture(model, priorTurnContext(prior), undefined, options);
			expect(reasoningItems(payload.input)).toHaveLength(0);
		});

		it("substitutes a non-empty placeholder for an empty-text thinking block, preserving its upstream id", () => {
			// Driven through the encoder directly because transform-messages drops an empty-text
			// thinking block before the full stream path re-encodes it.
			const prior = deepseekTurn([
				{ type: "thinking", thinking: "", itemId: "rs_upstream" },
				textBlock("Edited bar.ts."),
			]);
			const items = convertResponsesAssistantMessage(
				prior,
				deepseek,
				0,
				new Set<string>(),
				true,
				undefined,
				false,
				true,
				undefined,
				undefined,
				true,
			);
			expect(reasoningItems(items)).toMatchObject([{ id: "rs_upstream" }]);
			expect(reasoningTexts(items)).toEqual([SYNTHETIC_REASONING_REPLAY_PLACEHOLDER]);
		});

		it("adds required reasoning before native history from a custom DeepSeek Responses model", async () => {
			const customDeepseek = customModel("deepseek-flash", "custom-deepseek", "https://api.deepseek.com", {
				thinking: { mode: "effort", efforts: [Effort.Low, Effort.High], defaultLevel: Effort.High },
			});
			const prior = assistant([textBlock("Done.")], {
				...turnOf(customDeepseek),
				providerPayload: historyPayload(
					customDeepseek.provider,
					[
						wireUser("Inspect and edit."),
						{ ...nativeAssistant("Inspecting."), status: "completed" },
						{ type: "function_call", call_id: "call_read", name: "read", arguments: "{}" },
						{ type: "function_call_output", call_id: "call_read", output: "contents" },
						{ ...nativeAssistant("Edited."), status: "completed" },
					],
					false,
				),
			});
			const input = (await capture(customDeepseek, priorTurnContext(prior), undefined, xhigh)).input;
			expect(reasoningTexts(input)).toEqual([
				SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
				SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
			]);
			expect(kinds(input)).toEqual([
				"user",
				"reasoning",
				"message",
				"function_call:call_read",
				"function_call_output:call_read",
				"reasoning",
				"message",
				"user",
			]);
		});
	});

	it("ignores incompatible native history snapshots across providers", async () => {
		const context: Context = {
			messages: [
				user("generic user before switch"),
				nativeTurn([{ type: "reasoning", encrypted_content: "enc_123" }, ...snapshotHistoryItems], {
					incremental: true,
					provider: "openai-codex",
					content: [textBlock(REBUILT)],
				}),
				user("follow-up user"),
			],
		};
		const payload = await capture(copilot, context);
		expect(hasEncryptedReasoning(payload.input)).toBe(false);
		expect(hasText(payload.input, "assistant", REBUILT)).toBe(true);
	});

	it.each([
		{ name: "warm", state: undefined },
		{ name: "cold provider session state", state: new Map() as SessionState },
	])("does not replay GitHub Copilot hidden-empty assistant native or fallback history ($name)", async ({ state }) => {
		const followUp = "continue after hidden empty assistant turn";
		const hidden = nativeTurn(
			[
				{ type: "reasoning", encrypted_content: "enc_hidden_empty" },
				{ ...nativeAssistant(""), status: "completed" },
			],
			{ provider: "github-copilot", content: [textBlock(""), encryptedThinking("rs_fallback", "enc_fallback")] },
		);
		const payload = await capture(copilot, { messages: [hidden, user(followUp)] }, state);
		expect(hasText(payload.input, "user", followUp)).toBe(true);
		expect(findItem(payload.input, "reasoning")).toBeUndefined();
		expect(hasText(payload.input, "assistant", "")).toBe(false);
	});

	it("preserves native-only assistant response items without visible assistant text", async () => {
		const followUp = "continue after native-only assistant turn";
		const context: Context = {
			messages: [
				nativeTurn([{ type: "web_search_call", id: "ws", status: "completed" }], { provider: "github-copilot" }),
				user(followUp),
			],
		};
		const input = (await capture(copilot, context)).input;
		const webSearchItem = findItem(input, "web_search_call");
		expect(webSearchItem).toMatchObject({ type: "web_search_call", status: "completed" });
		expect(webSearchItem?.id).toBeUndefined();
		expect(hasText(input, "assistant", "ignored")).toBe(false);
		expect(hasText(input, "user", followUp)).toBe(true);
	});

	it("builds up history incrementally from multiple assistant messages", async () => {
		const first = { ...nativeAssistant("First response"), phase: "commentary" };
		const second = { ...nativeAssistant("Second response"), phase: "final_answer" };
		const context: Context = {
			messages: [
				user("first question"),
				nativeTurn([{ ...first, status: "completed", id: "msg_1" }], { incremental: true }),
				user("second question"),
				nativeTurn([{ ...second, status: "completed", id: "msg_2" }], { incremental: true }),
				user("third question"),
			],
		};
		expect((await capture(gpt5Mini, context)).input).toEqual([
			wireUser("first question"),
			first,
			wireUser("second question"),
			second,
			wireUser("third question"),
		]);
	});

	const legacySignature = `item_${"copilot/legacy+opaque=".repeat(8)}`;
	it.each([
		{
			name: "preserves the JSON signature phase",
			signature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
			reasoning: false,
			extra: { phase: "commentary" },
		},
		{ name: "omits legacy plain-string signature ids", signature: "msg_legacy", reasoning: false, extra: {} },
		{ name: "omits long non-msg legacy signature ids", signature: legacySignature, reasoning: false, extra: {} },
		{
			name: "keeps hashed long legacy signature ids when the turn carries its reasoning item",
			signature: legacySignature,
			reasoning: true,
			extra: { id: `msg_${Bun.hash(legacySignature).toString(36)}` },
		},
	])("fallback replay $name", async ({ signature, reasoning, extra }) => {
		const content: AssistantMessage["content"] = [{ type: "text", text: "Answer", textSignature: signature }];
		if (reasoning) content.unshift(encryptedThinking("rs_keep", "enc_keep"));
		const payload = await capture(gpt5Mini, {
			messages: [user("first user"), assistant(content), user("follow-up")],
		});
		expect(payload.input).toEqual([
			wireUser("first user"),
			...(reasoning ? [{ type: "reasoning", id: "rs_keep", encrypted_content: "enc_keep" }] : []),
			{ ...wireAssistant("Answer"), ...extra },
			wireUser("follow-up"),
		]);
	});

	it.each([
		{ callSuffix: "|fc_call", resultSuffix: "" },
		{ callSuffix: "", resultSuffix: "|fc_result" },
	])("preserves real output for mixed Responses ids ($callSuffix, $resultSuffix)", ({ callSuffix, resultSuffix }) => {
		const callId = `googleai-ts1:${"opaque/signature+token=".repeat(12)}`;
		const call = { type: "toolCall" as const, id: `${callId}${callSuffix}`, name: "get_weather", arguments: {} };
		const context: Context = {
			messages: [
				user("weather?"),
				assistant([call], { stopReason: "toolUse" }),
				toolResult(`${callId}${resultSuffix}`, "get_weather", "15C"),
			],
		};
		const input = responsesInput(gpt5Mini, context, { nativeHistory: undefined, repairOrphanOutputs: false });
		expect(findItem(input, "function_call")?.call_id).toBe(callId);
		expect(input.filter(item => item.type === "function_call_output")).toEqual([
			{ type: "function_call_output", call_id: callId, output: "15C" },
		]);
	});

	it("strips output-only replay metadata while echoing opaque call_id values verbatim", async () => {
		const messageId = `item_${"copilot/message+opaque=".repeat(8)}`;
		const callId = `googleai-ts1:${"function-signature.".repeat(12)}`;
		const customCallId = `googleai-ts1:${"custom-signature.".repeat(12)}`;
		const status = "completed";
		const items: Item[] = [
			{ type: "reasoning", id: `item_${"copilot/reasoning+token=".repeat(8)}`, encrypted_content: "enc", status },
			{ ...nativeAssistant("Sanitized assistant answer"), id: messageId, status },
			{ type: "function_call", id: "item_fc/+=", call_id: callId, name: "lookup", arguments: "{}", status },
			{ type: "function_call_output", id: "fco_should_be_removed", call_id: callId, output: "72F" },
			{
				type: "custom_tool_call",
				id: "ct/+=",
				call_id: customCallId,
				name: "apply_patch",
				input: EMPTY_PATCH,
				status,
			},
			{ type: "custom_tool_call_output", call_id: customCallId, output: APPLY_PATCH_OUTPUT },
			{ type: "compaction", encrypted_content: "encrypted-compaction", status },
			{ type: "compaction_summary", summary: "compacted context", status },
			{ type: "item_reference", id: messageId },
		];
		const stored = structuredClone(items);
		const payload = await capture(gpt5Mini, { messages: [nativeTurn(items), user("follow-up user")] });
		expect(payload.input).toStrictEqual([
			{ type: "reasoning", encrypted_content: "enc" },
			nativeAssistant("Sanitized assistant answer"),
			{ type: "function_call", call_id: callId, name: "lookup", arguments: "{}" },
			{ type: "function_call_output", call_id: callId, output: "72F" },
			{ type: "custom_tool_call", call_id: customCallId, name: "apply_patch", input: EMPTY_PATCH },
			{ type: "custom_tool_call_output", call_id: customCallId, output: APPLY_PATCH_OUTPUT },
			{ type: "compaction", encrypted_content: "encrypted-compaction" },
			{ type: "compaction_summary", summary: "compacted context" },
			wireUser("follow-up user"),
		]);
		expect(items).toEqual(stored);
	});

	it("replays Codex call and message statuses, which GPT-6.2 binds later reasoning to", async () => {
		// A side request or a reconnect replays the history the chained main turns left on the server;
		// a call replayed without its status reads as an edited prefix (`prefix_mismatch`).
		const model = createCodexModel("gpt-6.2-sol");
		const status = "completed";
		const items: Item[] = [
			{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_1" },
			{ ...nativeAssistant("Reading the file."), id: "msg_1", phase: "commentary", status },
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"a"}', status },
			{ type: "custom_tool_call", id: "ctc_2", call_id: "call_2", name: "apply_patch", input: EMPTY_PATCH, status },
		];
		const context: Context = {
			messages: [
				user("start"),
				nativeTurn(items, { provider: "openai-codex", model: model.id, incremental: true }),
				toolResult("call_1", "read", "contents"),
				toolResult("call_2", "edit", APPLY_PATCH_OUTPUT),
				user("side question"),
			],
		};
		const body = await buildTransformedCodexRequestBody(model, context, undefined);
		const statuses = records(body.input).flatMap(item => (item.status ? [[item.type, item.status]] : []));
		expect(statuses).toEqual([
			["message", status],
			["function_call", status],
			["custom_tool_call", status],
		]);
	});

	it.each([
		{ name: "in the same native turn", split: false },
		{ name: "as a later tool result", split: true },
	])("preserves the reasoning ID linked to a native computer call with its screenshot $name", async ({ split }) => {
		const reasoning = { type: "reasoning", id: "rs_computer", summary: [], encrypted_content: "enc_computer" };
		const computerCall = {
			type: "computer_call",
			id: "cu_computer",
			call_id: "call_computer",
			action: { type: "screenshot" },
			pending_safety_checks: [],
			status: "completed",
		};
		const native = [{ ...reasoning, status: "completed" }, computerCall];
		const toolCallId = "call_computer|cu_computer";
		const messages: Context["messages"] = split
			? [
					nativeTurn(native, {
						incremental: true,
						model: "gpt-5.4",
						content: [
							{
								type: "toolCall",
								id: toolCallId,
								name: "computer",
								arguments: { actions: [{ type: "screenshot" }] },
								providerMetadata: {
									type: "computer",
									providerItemId: "cu_computer",
									actions: [{ type: "screenshot" }],
									pendingSafetyChecks: [],
								},
							},
						],
					}),
					{
						...toolResult(toolCallId, "computer", ""),
						content: [{ type: "image", data: "AAEC", mimeType: "image/png" }],
						providerMetadata: {
							type: "computer",
							screenshot: screenshotOutput("").output,
							acknowledgedSafetyChecks: [],
						},
					},
				]
			: [nativeTurn([...native, screenshotOutput("call_computer")], { model: "gpt-5.4" })];
		const input = (await capture(bundled("openai", "gpt-5.4"), { messages: [...messages, user("continue")] })).input;
		const output = { ...screenshotOutput("call_computer"), ...(split ? { acknowledged_safety_checks: [] } : {}) };
		expect(input).toEqual([reasoning, computerCall, output, wireUser("continue")]);
	});

	it("rebuilds failed tool calls before replaying tool results for openai-responses", async () => {
		const context: Context = {
			messages: [
				user("Start"),
				assistant([{ type: "toolCall", id: "call_failed", name: "read", arguments: { path: "README.md" } }], {
					stopReason: "error",
					errorMessage: "Tool arguments were invalid.",
				}),
				toolResult("call_failed", "read", "Tool execution was aborted.", true),
				user("Resume"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(records(input).filter(item => item.call_id === "call_failed")).toMatchObject([
			{ type: "function_call", name: "read", arguments: '{"path":"README.md"}' },
			{ type: "function_call_output", output: "Tool execution was aborted." },
		]);
	});

	it("keeps an invocation-text tool name from another API out of the Responses request", async () => {
		// Shape of a GLM-5.3 (openai-completions) turn whose gateway returned the whole tool invocation
		// as the name; OpenAI rejected the replay with `Invalid 'input[401].name': string too long`.
		const invocationName = "eval>\n<code>\n".padEnd(9654, "print('step')\n");
		const context: Context = {
			messages: [
				user("Run the script"),
				assistant(
					[
						textBlock("Running the script."),
						{ type: "toolCall", id: "chatcmpl-tool-invocation", name: invocationName, arguments: {} },
						{ type: "toolCall", id: "chatcmpl-tool-read", name: "read", arguments: { path: "README.md" } },
					],
					{ api: "openai-completions", provider: "zai", model: "glm-5.3", stopReason: "toolUse" },
				),
				toolResult("chatcmpl-tool-invocation", invocationName, "Tool not found", true),
				toolResult("chatcmpl-tool-read", "read", "file contents"),
				user("continue"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(listTools(input)).toEqual([
			["function_call", "chatcmpl-tool-read", "read"],
			["function_call_output", "chatcmpl-tool-read", undefined],
		]);
		expect(hasText(input, "assistant", "Running the script.")).toBe(true);
	});

	describe("length-cut native tool calls (#17847)", () => {
		const writeCall = (id: string, name = "write") => ({
			type: "function_call",
			call_id: `call_${id}`,
			id: `fc_${id}`,
			name,
			arguments: "{}",
		});
		const writeToolCall = (id: string) => ({
			type: "toolCall" as const,
			id: `call_${id}|fc_${id}`,
			name: "write",
			arguments: {},
		});
		const cutResult = (id: string) => toolResult(`call_${id}|fc_${id}`, "write", "Stopped at output limit", true);

		function cutContext(
			native: Item[] = [nativeAssistant("Writing files"), writeCall("A")],
			{ calls = ["A", "B"], ...turn }: NativeTurnOptions & { calls?: string[] } = {},
		): Context {
			const content = [textBlock("Writing files"), ...calls.map(writeToolCall)];
			const cut = nativeTurn(native, { incremental: true, content, stopReason: "length", ...turn });
			return { messages: [user("Write files"), cut, ...calls.map(cutResult)] };
		}

		const pairedCalls = [
			["function_call", "call_A", "write"],
			["function_call", "call_B", "write"],
			["function_call_output", "call_A", undefined],
			["function_call_output", "call_B", undefined],
		];

		it.each([
			{ name: "Responses", input: () => responsesInput(gpt5Mini, cutContext()) },
			{
				name: "Codex native",
				input: () => {
					const model = createCodexModel("gpt-5.1-codex");
					return convertCodexResponsesMessages(
						model,
						cutContext(undefined, { provider: "openai-codex", model: model.id }),
					);
				},
			},
		])("pairs both synthetic results on $name replay instead of ending on an assistant prefill", ({ input }) => {
			const items = input();
			expect(listTools(items)).toEqual(pairedCalls);
			expect(items.at(-1)?.type).toBe("function_call_output");
		});

		it("rebuilds a cut call whose id an earlier snapshot round already used", () => {
			const context = cutContext(
				[
					nativeUser("Earlier round"),
					{ type: "function_call", call_id: "call_B", name: "write", arguments: '{"path":"old"}' },
					{ type: "function_call_output", call_id: "call_B", output: "old result" },
					nativeUser("Write files"),
					nativeAssistant("Writing files"),
					{ type: "function_call", call_id: "call_A", name: "write", arguments: "{}" },
				],
				{ incremental: false },
			);
			const input = responsesInput(gpt5Mini, context);
			expect(listTools(input)).toEqual([
				["function_call", "call_B", "write"],
				["function_call_output", "call_B", undefined],
				...pairedCalls,
			]);
			expect(input.at(-1)?.type).toBe("function_call_output");
		});

		// Failure mode: a model that requires reasoning before tool calls receives the cut call's turn
		// without it and rejects the continuation.
		it("replays the required reasoning item ahead of a turn whose only call was cut", () => {
			const input = responsesInput(gpt5Mini, cutContext([nativeAssistant("Writing files")], { calls: ["B"] }), {
				requiresReasoningReplayForToolCalls: true,
			});
			expect(kinds(input)).toEqual([
				"user",
				"reasoning",
				"message",
				"function_call:call_B",
				"function_call_output:call_B",
			]);
		});

		// Failure mode: on a host that prefixes tool names (Muse Code), the rebuilt call goes out under the
		// bare name the request never declares, next to the native call under the prefixed one.
		it("rebuilds a cut call under the host's prefixed tool name", () => {
			// The host answered under the prefixed names the request declared.
			const context = cutContext([nativeAssistant("Writing files"), writeCall("A", "_write")]);
			const input = responsesInput(gpt5Mini, context, { toolNaming: { prefix: "_", maxLength: undefined } });
			expect(listTools(input)).toEqual(pairedCalls.map(([type, id, name]) => [type, id, name && "_write"]));
		});
	});

	it("drops malformed tool names from same-model native history replay", async () => {
		const malformedName = 'bash\0arg_key="command"\0arg_value="ls -la"';
		const context: Context = {
			messages: [
				user("List the repo"),
				nativeTurn(
					[
						{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_tools" },
						{ type: "function_call", id: "fc_bad", call_id: "call_bad", name: malformedName, arguments: "{}" },
						{ ...readFunctionCall("read", "README.md"), arguments: '{"path":"README.md"}' },
					],
					{
						incremental: true,
						stopReason: "toolUse",
						content: [
							{ type: "toolCall", id: "call_bad|fc_bad", name: malformedName, arguments: {} },
							readToolCall("read", "README.md"),
						],
					},
				),
				toolResult("call_bad|fc_bad", malformedName, "Tool not found", true),
				readResult("read", "file contents"),
				user("continue"),
			],
		};
		const input = (await capture(gpt5Mini, context)).input;
		expect(hasEncryptedReasoning(input)).toBe(true);
		expect(listTools(input)).toEqual([
			["function_call", "call_read", "read"],
			["function_call_output", "call_read", undefined],
		]);
	});

	it("drops a same-model snapshot's paired malformed output and still notes a genuine orphan", () => {
		const malformedName = "bad invocation text";
		const turn = nativeTurn(
			[
				{ type: "reasoning", id: "rs_keep", summary: [], encrypted_content: "enc_keep" },
				{ type: "function_call", call_id: "call_shared", name: malformedName, arguments: "{}" },
				{ type: "function_call_output", call_id: "call_shared", output: "Tool not found" },
				{ type: "function_call", call_id: "call_shared", name: "read", arguments: '{"path":"README.md"}' },
				{ type: "function_call_output", call_id: "call_shared", output: "file contents" },
				{ type: "function_call_output", call_id: "call_genuine_orphan", output: "unrelated orphan" },
			],
			{ incremental: true, stopReason: "toolUse" },
		);
		const input = responsesInput(gpt5Mini, { messages: [user("List the repo"), turn, user("continue")] });
		const wire = JSON.stringify(input);
		expect(wire).not.toContain(malformedName);
		expect(wire).not.toContain("Tool not found");
		expect(wire).not.toContain("[Orphan tool result; call_id=call_shared]");
		expect(wire).toContain("[Orphan tool result; call_id=call_genuine_orphan]: unrelated orphan");
		expect(hasEncryptedReasoning(input)).toBe(true);
		expect(listTools(input)).toEqual([
			["function_call", "call_shared", "read"],
			["function_call_output", "call_shared", undefined],
		]);
		expect(findItem(input, "function_call_output", "call_shared")?.output).toBe("file contents");
	});

	it("converts orphan function_call_output replayed from providerPayload into an assistant note (issue #1351)", async () => {
		// A previous turn's snapshot carries a `function_call_output` whose `function_call` was wiped by
		// an earlier `dt: false` splice (or rejected locally). OpenAI rejects that with
		// `400 No tool call found for function call output with call_id …`.
		const orphanCallId = "call_jR3cVxeU10g0YVtR2KSgpveO";
		const items = [
			{ type: "function_call", call_id: "call_paired", name: "read", arguments: '{"path":"README.md"}' },
			{ type: "function_call_output", call_id: "call_paired", output: "file contents" },
			{ type: "function_call_output", call_id: orphanCallId, output: "(see attached image)" },
		];
		const input = (
			await capture(gpt5Mini, { messages: [user("follow-up after aborted turn", historyPayload("openai", items))] })
		).input;
		expect(findItem(input, "function_call_output", orphanCallId)).toBeUndefined();
		expect(records(input).filter(item => item.type === "function_call_output")).toHaveLength(1);
		expect(orphanNote(input, orphanCallId)).toContain("(see attached image)");
	});

	it("honors strict pairing overrides against opposite catalog defaults", async () => {
		const orphanCallId = "call_override_orphan";
		const snapshot = [
			nativeAssistant("snapshot"),
			{ type: "function_call", call_id: orphanCallId, name: "bad invocation text", arguments: "{}" },
		];
		const context: Context = {
			messages: [
				assistant([{ type: "toolCall", id: orphanCallId, name: "read", arguments: { path: "README.md" } }], {
					stopReason: "toolUse",
					providerPayload: historyPayload("openai", snapshot, false),
				}),
				toolResult(orphanCallId, "read", "orphan result"),
				user("Continue"),
			],
		};
		const catalogStrict = { ...gpt5Mini, compat: { ...gpt5Mini.compat, strictResponsesPairing: true } };
		const strict = await capture(gpt5Mini, context, undefined, { strictResponsesPairing: true });
		const nonStrict = await capture(catalogStrict, context, undefined, { strictResponsesPairing: false });
		expect(orphanNote(strict.input, orphanCallId)).toContain("[Orphan read result;");
		expect(orphanNote(strict.input, orphanCallId)).toContain("orphan result");
		expect(orphanNote(nonStrict.input, orphanCallId)).toContain("[Orphan tool result;");
		expect(orphanNote(nonStrict.input, orphanCallId)).toContain("orphan result");
	});

	it("pairs a call missing from a native snapshot before sending its result on a non-strict host", () => {
		// DeepSeek via openai-responses pairs tool calls by turn, so an assistant `message` wedged
		// between a `function_call` and its `function_call_output` closes the round early →
		// `400 No tool output found`.
		const model = customModel("deepseek-v4-flash", "opencode-go", "https://opencode.ai/zen/go/v1");
		const invalid = "Invalid todo arguments: op must be operation to apply";
		// A tool call omitted from a native snapshot still has a block and a result.
		const snapshot = [
			{ type: "reasoning", id: "rs_1", summary: [], content: [] },
			{ type: "function_call", call_id: "call_01", name: "bash", arguments: "{}" },
		];
		const calls: AssistantMessage["content"] = [
			{ type: "toolCall", id: "call_00", name: "todo", arguments: {} },
			{ type: "toolCall", id: "call_01", name: "bash", arguments: { command: "ls" } },
		];
		const turn = assistant(calls, {
			...turnOf(model),
			stopReason: "toolUse",
			providerPayload: historyPayload(model.provider, snapshot, false),
		});
		const messages = [turn, toolResult("call_00", "todo", invalid, true), toolResult("call_01", "bash", "ls")];
		const context: Context = { messages: [...messages, user("continue")] };
		const items = responsesInput(model, context, {
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
		});
		expect(kinds(items)).toEqual([
			"reasoning",
			"function_call:call_01",
			"function_call:call_00",
			"function_call_output:call_00",
			"function_call_output:call_01",
			"user",
		]);
		expect(JSON.stringify(items)).not.toContain("[Orphan tool result; call_id=call_00]");
		expect(findItem(items, "function_call", "call_00")).toMatchObject({ name: "todo", arguments: "{}" });
		expect(findItem(items, "function_call_output", "call_00")).toMatchObject({ output: invalid });
	});
});

describe("assistant text rewrites reaching Codex native replay", () => {
	const codexModel = createCodexModel("gpt-5.6-codex");
	const codexPayload = (items: Item[]) => historyPayload(codexModel.provider, items);

	function fixtureMessage(): AssistantMessage {
		const textSignature = JSON.stringify({ v: 1, id: "msg_fixture", phase: "commentary" });
		const annotations = [{ type: "url_citation", url: "https://example.test/a" }];
		return assistant([{ type: "text", text: "original", textSignature }], {
			...turnOf(codexModel),
			providerPayload: codexPayload([
				{ type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "ENC" },
				{
					...nativeAssistant("original"),
					id: "msg_fixture",
					phase: "commentary",
					content: [{ type: "output_text", text: "original", annotations }],
				},
			]),
		});
	}

	function replayedOutputTexts(message: AssistantMessage): string[] {
		const context: Context = { systemPrompt: ["You are a helpful assistant."], messages: [user("hello"), message] };
		return records(convertCodexResponsesMessages(codexModel, context)).flatMap(item =>
			Array.isArray(item.content)
				? item.content.flatMap(part =>
						isRecord(part) && part.type === "output_text" && typeof part.text === "string" ? [part.text] : [],
					)
				: [],
		);
	}

	it("delivers the rewrite through same-model native replay once synced, keeping item ids and citations", () => {
		const message = fixtureMessage();
		const synced = syncOpenAIResponsesHistoryTexts(message.providerPayload, ["rewritten"]);
		const content = [{ ...(message.content[0] as TextContent), text: "rewritten" }];
		const texts = replayedOutputTexts({ ...message, content, providerPayload: synced });
		expect(texts).toContain("rewritten");
		expect(texts).not.toContain("original");
		const messageItem = synced?.items.find(item => item.type === "message") as {
			id: unknown;
			content: Array<{ annotations: unknown[] }>;
		};
		expect(messageItem.id).toBe("msg_fixture");
		expect(messageItem.content[0].annotations).toHaveLength(1);
	});

	it("pairs multiple text blocks across message items positionally", () => {
		const payload = codexPayload([
			{ ...nativeAssistant("one"), id: "msg_a" },
			{ type: "reasoning", id: "rs_b", summary: [] },
			{ ...nativeAssistant("two"), id: "msg_b" },
		]);
		const texts = syncOpenAIResponsesHistoryTexts(payload, ["ONE", "TWO"])
			?.items.filter(item => item.type === "message")
			.flatMap(item => (item.content as Array<{ text: string }>).map(part => part.text));
		expect(texts).toEqual(["ONE", "TWO"]);
	});

	it("leaves the payload untouched on shape mismatch instead of half-updating", () => {
		expect(syncOpenAIResponsesHistoryTexts(fixtureMessage().providerPayload, ["a", "b"])).toBeUndefined();
		const nonList = codexPayload([{ type: "message", id: "msg_x", role: "assistant", content: "suddenly a string" }]);
		expect(syncOpenAIResponsesHistoryTexts(nonList, ["a"])).toBeUndefined();
	});
});
