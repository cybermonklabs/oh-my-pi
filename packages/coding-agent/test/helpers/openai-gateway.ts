import { vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { GATEWAY, gatewayModelsYml, type WireMessage } from "./anthropic-gateway";
import { asGlobalFetch } from "./fetch-mock";

/** The OpenAI APIs the gateway serves claude-opus-5-5 on, each under a provider of its own. */
export type OpenAIGatewayApi = "openai-responses" | "openai-completions";

/** The provider {@link openAIGatewayModelsYml} declares each API's claude-opus-5-5 under. */
const OPENAI_GATEWAY_PROVIDERS: Record<OpenAIGatewayApi, string> = {
	"openai-responses": "gateway-responses",
	"openai-completions": "gateway-completions",
};

const PATHS: Record<OpenAIGatewayApi, string> = {
	"openai-responses": "/v1/responses",
	"openai-completions": "/v1/chat/completions",
};

export const RESPONSES_GATEWAY_BASE_URL = "http://responses-gateway.test.local:4000/v1";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * The gateway's `models.yml` for its OpenAI APIs: claude-opus-5-5, whose thinking binds the conversation's prefix on
 * every host, on each, behind a host whose compat sends strict tools, with five-minute and one-hour cache lifetimes.
 */
export function openAIGatewayModelsYml(): string {
	const providers = Object.entries(OPENAI_GATEWAY_PROVIDERS).map(
		([api, provider]) => `  ${provider}:
    baseUrl: ${GATEWAY}/v1
    api: ${api}
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      supportsStrictMode: true
${api === "openai-completions" ? "      thinkingFormat: openai\n" : ""}    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}, promptCache: {short: 300, long: 3600}}
`,
	);
	return `providers:\n${providers.join("")}`;
}

function appendOnlyModelsYml(baseUrl: string, supportsDeveloperRole: boolean): string {
	const developerRole = supportsDeveloperRole ? "        compat: {supportsDeveloperRole: true}\n" : "";
	return `${gatewayModelsYml()}  openai:
    baseUrl: ${baseUrl}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      statefulResponses: false
    models:
      - id: gpt-6.2-sol
        name: GPT-6.2 Sol
        reasoning: true
        input: [text, image]
        contextWindow: 922000
        maxTokens: 128000
        cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}
${developerRole}      - id: gpt-6.2-astra
        name: GPT-6.2 Astra
        reasoning: true
        input: [text, image]
        contextWindow: 922000
        maxTokens: 128000
        cost: {input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10}
${developerRole}      - id: gpt-6.1-sol
        reasoning: true
`;
}

export function appendOnlyGatewayModelsYml(supportsDeveloperRole = true): string {
	return appendOnlyModelsYml(RESPONSES_GATEWAY_BASE_URL, supportsDeveloperRole);
}

export function apiOpenAIModelsYml(supportsDeveloperRole = true): string {
	return appendOnlyModelsYml(OPENAI_BASE_URL, supportsDeveloperRole);
}

/** The gateway's claude-opus-5-5 in `modelRegistry`, on `api`, or on Anthropic's messages API without one. */
export function gatewayModel(modelRegistry: ModelRegistry, api?: OpenAIGatewayApi): Model<Api> {
	const provider = api ? OPENAI_GATEWAY_PROVIDERS[api] : "anthropic";
	const model = modelRegistry.find(provider, "claude-opus-5-5");
	if (!model) throw new Error(`Expected the gateway's ${provider} claude-opus-5-5`);
	return model;
}

/** A request body as far as the tests read it, on the gateway's Anthropic or OpenAI APIs. */
export interface GatewayRequest {
	/** The model the request names. */
	model?: string;
	/** The system prompt of a `/v1/messages` request. */
	system?: unknown;
	/** The system prompt a Responses request sends as its instructions. */
	instructions?: unknown;
	tools?: unknown[];
	/** The messages of a `/v1/messages` or chat completions request. */
	messages?: WireMessage[];
	/** The input items of a Responses request. */
	input?: ResponsesInputItem[];
	reasoning?: unknown;
	text?: unknown;
}

/** Responses input includes non-message items, such as tool declarations and effort updates. */
export interface ResponsesInputItem {
	type?: string;
	role?: string;
	content?: unknown;
	tools?: unknown[];
	reasoning?: unknown;
}

const RESPONSES_PARTS = ["tools", "instructions", "input", "reasoning", "text"] as const;
const utf8 = new TextEncoder();

/** The zero-based byte offset of the first mismatch, including the end of a shorter serialization. */
export function firstSerializedDifference(
	expected: string | undefined,
	actual: string | undefined,
): number | undefined {
	if (expected === actual) return undefined;
	const before = utf8.encode(expected);
	const after = utf8.encode(actual);
	let shared = 0;
	while (shared < before.length && before[shared] === after[shared]) shared++;
	return shared;
}

/**
 * Compare serialized blocks in cache order, ignoring only input appended by `later`. Like the Messages diagnostic,
 * the byte offset is cumulative across the compared blocks. Responses compares the raw blocks, including cache markers.
 */
export function firstResponsesDifference(earlier: GatewayRequest, later: GatewayRequest): string | undefined {
	let offset = 0;
	for (const part of RESPONSES_PARTS) {
		const before = earlier[part];
		const after = later[part];
		const was = before === undefined ? [] : Array.isArray(before) ? before : [before];
		const now = after === undefined ? [] : Array.isArray(after) ? after : [after];
		const length = part === "input" ? was.length : Math.max(was.length, now.length);
		for (let block = 0; block < length; block++) {
			const expected = JSON.stringify(was[block]);
			const difference = firstSerializedDifference(expected, JSON.stringify(now[block]));
			if (difference !== undefined)
				return `first difference at byte ${offset + difference} in ${part} block ${block}`;
			offset += Buffer.byteLength(expected ?? "");
		}
		if (part !== "input" && (before === undefined) !== (after === undefined)) {
			return `first difference at byte ${offset} in ${part} block 0`;
		}
	}
	return undefined;
}

export function continuesResponsesPrefix(earlier: GatewayRequest, later: GatewayRequest): boolean {
	return firstResponsesDifference(earlier, later) === undefined;
}

/** A streamed text reply, `seen <turn>`, that read 100 of its request's 110 prompt tokens from the cache. */
export function answer(api: OpenAIGatewayApi, turn: number): Response {
	return api === "openai-responses" ? responsesTextAnswer(turn, `seen ${turn}`) : completionsTextAnswer(turn);
}

function completionsTextAnswer(turn: number): Response {
	const text = `seen ${turn}`;
	return eventStream([
		{ id: `chatcmpl-${turn}`, choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
		{ id: `chatcmpl-${turn}`, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{
			id: `chatcmpl-${turn}`,
			choices: [],
			usage: {
				prompt_tokens: 110,
				completion_tokens: 3,
				total_tokens: 113,
				prompt_tokens_details: { cached_tokens: 100 },
			},
		},
		"[DONE]",
	]);
}

export function responsesTextAnswer(turn: number, text: string): Response {
	const message = { type: "message", id: `msg_${turn}`, role: "assistant" };
	return responsesAnswer(
		turn,
		{ ...message, status: "in_progress", content: [] },
		{ ...message, status: "completed", content: [{ type: "output_text", text }] },
		[
			{
				type: "response.output_text.delta",
				item_id: message.id,
				output_index: 0,
				content_index: 0,
				delta: text,
			},
		],
	);
}

export function responsesToolCallAnswer(
	turn: number,
	name: string,
	args: { i: string; [key: string]: unknown },
): Response {
	const call = { type: "function_call", id: `fc_${turn}`, call_id: `call_${turn}`, name };
	return responsesAnswer(
		turn,
		{ ...call, status: "in_progress", arguments: "" },
		{ ...call, status: "completed", arguments: JSON.stringify(args) },
	);
}

function responsesAnswer(turn: number, added: object, done: object, deltas: object[] = []): Response {
	return eventStream([
		{ type: "response.output_item.added", output_index: 0, item: added },
		...deltas,
		{ type: "response.output_item.done", output_index: 0, item: done },
		{
			type: "response.completed",
			response: {
				id: `resp_${turn}`,
				status: "completed",
				usage: {
					input_tokens: 110,
					output_tokens: 3,
					total_tokens: 113,
					input_tokens_details: { cached_tokens: 100 },
				},
			},
		},
	]);
}

function eventStream(events: readonly (object | string)[]): Response {
	const body = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * Records and answers requests to the gateway's API path or the platform Responses endpoint. `reply` can supply a
 * scripted response (including an error) for the given one-based turn; otherwise a cached text reply is sent.
 */
export function mockOpenAIGatewayFetch(
	api: OpenAIGatewayApi,
	reply?: (request: GatewayRequest, turn: number) => Response | undefined,
): { requests: GatewayRequest[]; restore(): void } {
	const requests: GatewayRequest[] = [];
	const urls = new Set([`${GATEWAY}${PATHS[api]}`]);
	if (api === "openai-responses") {
		urls.add(`${RESPONSES_GATEWAY_BASE_URL}/responses`);
		urls.add(`${OPENAI_BASE_URL}/responses`);
	}
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (!urls.has(String(input))) throw new Error(`Unexpected request to ${String(input)}`);
			const request: GatewayRequest = JSON.parse(requestBodyText(init) ?? "{}");
			requests.push(request);
			return reply?.(request, requests.length) ?? answer(api, requests.length);
		}),
	);
	return { requests, restore: () => spy.mockRestore() };
}
