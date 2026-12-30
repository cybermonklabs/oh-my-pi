// The provider boundary on the routes that do not start at `stream` or `streamSimple`: the one-shot retry, native
// compaction over pi-native, a registered API, the legacy compat Anthropic stream and the three remote-compaction
// converters. Each must build its request from the provider-only message shape (`toProviderContext`).
//
// Over pi-native and to a registered API the whole message travels, so a local value shows in what is sent. The compat
// stream and the compaction converters build their request field by field, so a local value never shows on their wire;
// there each replayed turn carries every local field as a getter that records its read, and a request built from the
// provider-only shape reads none of them. The type row at the end is read by `check:types`.
import { describe, expect, it } from "bun:test";
import { type CompactionPreparation, compact, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import { requestAnthropicNativeCompaction } from "@oh-my-pi/pi-agent-core/compaction/anthropic";
import { buildOpenAiNativeHistory } from "@oh-my-pi/pi-agent-core/compaction/openai";
import { instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core/telemetry";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	Model,
	Tool,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { getLeftOutTurns, setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { anthropicMessagesApi } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import * as snapcompact from "@oh-my-pi/snapcompact";

// ---- Fixtures ----

/** The allowlist per role, copied from the contract (not computed from the source list it checks). */
const CONTRACT_FIELDS = {
	user: ["role", "content", "timestamp", "attribution", "synthetic", "historyRewriteAt", "providerPayload"],
	developer: [
		"role",
		"content",
		"timestamp",
		"promptChange",
		"additionalTools",
		"attribution",
		"synthetic",
		"providerPayload",
	],
	assistant: [
		"role",
		"content",
		"api",
		"provider",
		"model",
		"usage",
		"stopReason",
		"timestamp",
		"responseId",
		"upstreamModel",
		"requestControls",
		"providerPayload",
		"responsesReasoningEpoch",
	],
	toolResult: [
		"role",
		"toolCallId",
		"toolName",
		"content",
		"isError",
		"timestamp",
		"attribution",
		"prunedAt",
		"providerMetadata",
	],
} as const;
type Role = keyof typeof CONTRACT_FIELDS;

/** Every field the contract names as local: no provider gets any of them. */
const LOCAL_FIELDS = [
	"turnId",
	"heldByModelCallGuard",
	"completedAt",
	"tag",
	"liveSteered",
	"parentIrc",
	"steering",
	"errorDisplayMessage",
	"errorMessage",
	"promptCacheModelKey",
	"requestCapture",
	"contextSnapshot",
	"retryRecovery",
	"continued",
	"serviceTier",
	"stopDetails",
	"upstreamProvider",
	"disabledFeatures",
	"inputTransformations",
	"fallbackCreditHandle",
	"duration",
	"ttft",
	"useless",
	"userInitiated",
	"runId",
	"outsideRuns",
	"servingRouteKey",
] as const;

const CREDENTIAL_ID = 987654321;
const DETAILS_VALUE = "DETAILS_VALUE_ui";
const LEFT_OUT_TURN_TEXT = "LEFT_OUT_TURN_TEXT";
const GATEWAY_URL = "http://provider-boundary-routes.test";

function localValue(field: string): string {
	return `LOCAL_VALUE_${field}`;
}

/** Every local field with a value no request may carry, and one key no list names. */
function localFields(): Record<string, unknown> {
	const fields: Record<string, unknown> = { unknownLocalKey: localValue("unknownKey") };
	for (const field of LOCAL_FIELDS) fields[field] = localValue(field);
	return fields;
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const anthropicModel = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
if (!anthropicModel) throw new Error("Missing bundled model anthropic/claude-sonnet-4-5");
/** An in-process model: its provider runs in this process. */
const inProcessModel: Model<"anthropic-messages"> = { ...anthropicModel, transport: undefined };
/** The same model sent through an auth gateway over the pi-native transport. */
const piNativeModel: Model<"anthropic-messages"> = {
	...anthropicModel,
	baseUrl: GATEWAY_URL,
	transport: "pi-native" as const,
};

function assistantTurn(model: Model<Api>, text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp,
	};
}

function user(text: string, timestamp: number): UserMessage {
	return { role: "user", content: text, timestamp };
}

/** A failed turn a session rebuild left out, held on a symbol key of the message after which it came. */
function leftOutTurn(): AssistantMessage {
	return {
		...assistantTurn(piNativeModel, LEFT_OUT_TURN_TEXT, 1),
		stopReason: "error",
		turnId: localValue("leftOutTurnId"),
	};
}

/** `message` with every local field, `extra`, and a left-out turn on its symbol key. */
function withLocalFields<M extends Message>(message: M, extra: Record<string, unknown> = {}): M {
	const local: M = Object.assign({ ...message }, localFields(), extra);
	setLeftOutTurns(local, [leftOutTurn()]);
	return local;
}

function toolResult(): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call_boundary_1",
		toolName: "lookup_note",
		content: [{ type: "text", text: "Result text visible" }],
		isError: false,
		timestamp: 3,
	};
}

const LOOKUP_TOOL: Tool = {
	name: "lookup_note",
	description: "Look up a note by key",
	parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
};

/** The texts every wire context carries: a request without one of them did not send the conversation. */
const VISIBLE_TEXTS = [
	"System prompt visible",
	"First question visible",
	"Earlier answer visible",
	"Result text visible",
	"Next question visible",
] as const;

/** A replayed conversation with a system prompt, a tool call and its result. Every message has every local field,
 * non-synthetic tool details and a symbol-carried left-out turn; with `credential`, the assistant turn also has the
 * credential id (which an in-process provider keeps and a pi-native POST never carries). */
function wireContext(credential: boolean): Context {
	return {
		systemPrompt: ["System prompt visible"],
		messages: [
			withLocalFields(user("First question visible", 1)),
			withLocalFields(
				{
					...assistantTurn(piNativeModel, "Earlier answer visible"),
					content: [
						{ type: "text", text: "Earlier answer visible" },
						{ type: "toolCall", id: "call_boundary_1", name: "lookup_note", arguments: { key: "alpha" } },
					],
					stopReason: "toolUse",
				},
				credential ? { credentialId: CREDENTIAL_ID } : {},
			),
			withLocalFields(toolResult(), { details: { ui: DETAILS_VALUE } }),
			withLocalFields(user("Next question visible", 4)),
		],
		tools: [LOOKUP_TOOL],
	};
}

/** The local values in `text`, by name; the credential id counts as one (a pi-native POST never carries it). */
function localLeaks(text: string): string[] {
	const leaks = new Set(text.match(/(?:LOCAL_VALUE|DETAILS_VALUE)_\w+/g) ?? []);
	if (text.includes(String(CREDENTIAL_ID))) leaks.add("credentialId");
	if (text.includes(LEFT_OUT_TURN_TEXT)) leaks.add(LEFT_OUT_TURN_TEXT);
	return [...leaks].sort();
}

/** Keys of the sent messages that their role's allowlist does not name, as `index:role.key`. */
function disallowedKeys(messages: readonly Record<string, unknown>[]): string[] {
	return messages.flatMap((message, index) => {
		const role = String(message.role);
		const allowed = new Set<string>(role in CONTRACT_FIELDS ? CONTRACT_FIELDS[role as Role] : []);
		return Object.keys(message)
			.filter(key => !allowed.has(key))
			.map(key => `${index}:${role}.${key}`);
	});
}

/** A fake auth gateway: it records each pi-native POST body and answers the `index`th one (from 1) with `reply`. */
function fakeGateway(reply: (index: number) => Response | AssistantMessage) {
	const bodies: string[] = [];
	const fetch: FetchImpl = async (target, init) => {
		expect(String(target)).toBe(`${GATEWAY_URL}/v1/pi/stream`);
		if (typeof init?.body !== "string") throw new Error("expected a JSON POST body");
		bodies.push(init.body);
		const answer = reply(bodies.length);
		if (answer instanceof Response) return answer;
		const frame = JSON.stringify({ type: "done", reason: answer.stopReason, message: answer });
		return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	return { bodies, fetch };
}

/** The `count` bodies the gateway got: each has every visible text, then no local value and no key outside the list. */
function expectProviderOnlyPosts(bodies: readonly string[], count: number): void {
	expect(bodies).toHaveLength(count);
	expect(bodies.map(body => VISIBLE_TEXTS.filter(text => !body.includes(text)))).toEqual(bodies.map(() => []));
	const keys = bodies.map(body => {
		const posted = JSON.parse(body) as { context: { messages: Record<string, unknown>[] } };
		return disallowedKeys(posted.context.messages);
	});
	expect({ leaks: bodies.map(localLeaks), keys }).toEqual({
		leaks: bodies.map(() => []),
		keys: bodies.map(() => []),
	});
}

/** The texts of the replayed turns the field-by-field routes send. */
const TURN_TEXTS = ["First question visible", "Earlier answer visible", "Next question visible"] as const;

/** A copy of `turn` with every local field as a getter that records the field's name in `reads` when read. Only a
 * copy of the whole message (a spread, `JSON.stringify`, a clone) or a read by name reads one; the projection reads
 * only the allowlisted fields. */
function withLocalFieldGetters(turn: AssistantMessage, reads: Set<string>): AssistantMessage {
	const local: AssistantMessage = { ...turn };
	for (const field of LOCAL_FIELDS) {
		Object.defineProperty(local, field, {
			enumerable: true,
			configurable: true,
			get: () => {
				reads.add(field);
				return localValue(field);
			},
		});
	}
	return local;
}

/** A request built field by field: it has every `visible` text, then no local value, and no local field was read. */
function expectBuiltWithoutLocalReads(body: string, reads: ReadonlySet<string>, visible: readonly string[]): void {
	expect(visible.filter(text => !body.includes(text))).toEqual([]);
	expect({ leaks: localLeaks(body), reads: [...reads].sort() }).toEqual({ leaks: [], reads: [] });
}

function sseResponse(events: readonly Record<string, unknown>[]): Response {
	const frames = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
	return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
}

function anthropicReply(text: string): Response {
	return sseResponse([
		{
			type: "message_start",
			message: {
				id: "msg_boundary",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 7 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	]);
}

function openAiModel(overrides: Partial<ModelSpec<"openai-responses">>): Model<"openai-responses"> {
	return buildModel({
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	});
}

function codexModel(): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.6-terra",
		name: "GPT-5.6 Terra",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.example/backend-api",
		reasoning: true,
		preferWebsockets: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 372000,
		maxTokens: 128000,
		useResponsesLite: false,
		remoteCompaction: { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true },
	});
}

/** A ChatGPT access token whose claims name an account, as the Codex backend reads them. */
const CODEX_ACCESS_TOKEN = `header.${Buffer.from(
	JSON.stringify({
		"https://api.openai.com/auth": { chatgpt_account_id: "acct-boundary", chatgpt_data_residency: "us" },
	}),
).toString("base64url")}.signature`;

/** A compaction of a conversation of three turns, the assistant's for `model`; `streamingV2` allows the V2 stream. */
function compactionPreparation(model: Model<Api>, streamingV2: boolean): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [user("First question visible", 1), assistantTurn(model, "Earlier answer visible")],
		turnPrefixMessages: [],
		recentMessages: [user("Next question visible", 3)],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: streamingV2 },
	};
}

/** The session's `convertToLlm` as compaction calls it: each assistant turn comes back with every local field as a
 * recording getter, as a session's turns carry them. `calls` counts the calls, so a run that never used it fails. */
function convertWithLocalFields(
	reads: Set<string>,
	calls: { count: number },
): (messages: readonly object[]) => Message[] {
	return messages => {
		calls.count++;
		return messages.map(message => {
			const llm = message as Message;
			return llm.role === "assistant" ? withLocalFieldGetters(llm, reads) : llm;
		});
	};
}

/** A fetch that records each request's URL and body and answers each with `reply()`. */
function recordingFetch(reply: () => Response) {
	const urls: string[] = [];
	const bodies: string[] = [];
	const fetch: FetchImpl = async (target, init) => {
		urls.push(String(target));
		bodies.push(String(init?.body));
		return reply();
	};
	return { urls, bodies, fetch };
}

// ---- Type row: read by check:types, never run. The directive marks an escape the types must reject. ----

export function compactionHistoryTypeRow(
	turn: AssistantMessage & { turnId: string },
	model: Model<"openai-responses">,
): unknown {
	// L3: V1 remote compaction's history builder takes only projected messages, not a turn with a turn id.
	// @ts-expect-error L3 buildOpenAiNativeHistory takes messages with a turnId
	return buildOpenAiNativeHistory([turn], model);
}

// ---- Rows ----

describe("routes that send the whole message carry no local field", () => {
	it("a 503 retry through the one-shot helper sends neither pi-native attempt a local field", async () => {
		const { bodies, fetch } = fakeGateway(index =>
			index === 1
				? Response.json({ error: "temporarily unavailable", type: "server_error" }, { status: 503 })
				: assistantTurn(piNativeModel, "Gateway reply", 9),
		);
		const local = wireContext(true);
		// The control: every message the caller holds has every local field.
		expect(local.messages.every(message => LOCAL_FIELDS.every(field => field in message))).toBe(true);
		const reply = await instrumentedCompleteSimple(
			piNativeModel,
			local,
			{ apiKey: "test-key", fetch },
			{ telemetry: undefined, oneshotKind: "handoff", retry: { maxAttempts: 2, baseDelayMs: 0 } },
		);
		expect(reply.stopReason).toBe("stop");
		expectProviderOnlyPosts(bodies, 2);
	});

	it("Anthropic native compaction over pi-native sends no local field", async () => {
		const compactionReply: AssistantMessage = {
			...assistantTurn(piNativeModel, "Compaction reply", 9),
			stopDetails: { type: "compaction" },
			providerPayload: {
				type: "anthropicCompaction",
				provider: "anthropic",
				content: "signed summary",
				signature: "fixture signature",
			},
		};
		const { bodies, fetch } = fakeGateway(() => compactionReply);
		const result = await requestAnthropicNativeCompaction(
			piNativeModel,
			"test-key",
			{ context: wireContext(true), instructions: "Compact", maxTokens: 1000, disableReasoning: true },
			undefined,
			{ fetch, telemetry: undefined },
		);
		expect(result.content).toBe("signed summary");
		expectProviderOnlyPosts(bodies, 1);
	});

	it("a registered API gets from streamSimple no local field and no left-out turn", async () => {
		const api = "provider-boundary-routes-custom";
		const received: string[] = [];
		const keys: string[][] = [];
		registerCustomApi(
			api,
			(_model, context) => {
				const leftOut = context.messages.map(message => getLeftOutTurns(message) ?? null);
				received.push(JSON.stringify({ context, leftOut }));
				keys.push(disallowedKeys(context.messages as unknown as Record<string, unknown>[]));
				const events = new AssistantMessageEventStream();
				events.end(assistantTurn(inProcessModel, "Custom reply", 9));
				return events;
			},
			api,
		);
		try {
			const customModel: Model<Api> = { ...inProcessModel, api, transport: undefined };
			await streamSimple(customModel, wireContext(false), { apiKey: "test-key" }).result();
			expect(received).toHaveLength(1);
			const body = received[0]!;
			expect(VISIBLE_TEXTS.filter(text => !body.includes(text))).toEqual([]);
			expect({ leaks: localLeaks(body), keys }).toEqual({ leaks: [], keys: [[]] });
		} finally {
			unregisterCustomApis(api);
		}
	});
});

describe("routes that build their request field by field read no local field", () => {
	it("the legacy compat Anthropic stream builds its request without reading a local field", async () => {
		const reads = new Set<string>();
		const { urls, bodies, fetch } = recordingFetch(() => anthropicReply("Compat reply"));
		const turn = withLocalFieldGetters(assistantTurn(inProcessModel, "Earlier answer visible"), reads);
		// The control: the turn has every local field, and checking for them read none.
		expect({ fields: LOCAL_FIELDS.every(field => field in turn), reads: reads.size }).toEqual({
			fields: true,
			reads: 0,
		});
		const context: Context = {
			messages: [user("First question visible", 1), turn, user("Next question visible", 3)],
		};
		await anthropicMessagesApi().stream(inProcessModel, context, { apiKey: "test-key", fetch }).result();
		expect(urls).toHaveLength(1);
		expectBuiltWithoutLocalReads(bodies[0]!, reads, TURN_TEXTS);
	});

	it("V1 remote compaction builds its native history without reading a local field", async () => {
		const model = openAiModel({ remoteCompaction: { enabled: true, v2StreamingEnabled: false } });
		const reads = new Set<string>();
		const calls = { count: 0 };
		const { urls, bodies, fetch } = recordingFetch(() =>
			Response.json({ output: [{ type: "compaction", encrypted_content: "enc-boundary-v1" }] }),
		);
		await compact(compactionPreparation(model, false), model, "test-key", undefined, undefined, {
			fetch,
			convertToLlm: convertWithLocalFields(reads, calls),
		});
		expect({ compact: urls.map(url => url.endsWith("/responses/compact")), converted: calls.count > 0 }).toEqual({
			compact: [true],
			converted: true,
		});
		expectBuiltWithoutLocalReads(bodies[0]!, reads, TURN_TEXTS);
	});

	it("V2 Responses remote compaction builds its input without reading a local field", async () => {
		const endpoint = "https://compact.example/v1/responses";
		const model = openAiModel({
			remoteCompaction: { enabled: true, v2StreamingEnabled: true, v2Endpoint: endpoint },
		});
		const reads = new Set<string>();
		const calls = { count: 0 };
		const { urls, bodies, fetch } = recordingFetch(() =>
			sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc-boundary-v2" },
				},
				{
					type: "response.completed",
					response: { usage: { input_tokens: 55, output_tokens: 3, total_tokens: 58 } },
				},
			]),
		);
		await compact(compactionPreparation(model, true), model, "test-key", undefined, undefined, {
			fetch,
			convertToLlm: convertWithLocalFields(reads, calls),
		});
		expect({ urls, converted: calls.count > 0 }).toEqual({ urls: [endpoint], converted: true });
		expectBuiltWithoutLocalReads(bodies[0]!, reads, [...TURN_TEXTS, "compaction_trigger"]);
	});

	it("V2 Codex remote compaction builds its body without reading a local field", async () => {
		const model = codexModel();
		const reads = new Set<string>();
		const calls = { count: 0 };
		const { urls, bodies, fetch } = recordingFetch(() =>
			sseResponse([
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc-boundary-codex" },
				},
				{
					type: "response.done",
					response: { id: "response-boundary", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
				},
			]),
		);
		await compact(compactionPreparation(model, true), model, CODEX_ACCESS_TOKEN, undefined, undefined, {
			fetch,
			convertToLlm: convertWithLocalFields(reads, calls),
			remoteSystemPrompt: ["Compact the conversation"],
			sessionId: "provider-boundary-routes",
		});
		expect({ responses: urls.map(url => url.includes("/responses")), converted: calls.count > 0 }).toEqual({
			responses: [true],
			converted: true,
		});
		expectBuiltWithoutLocalReads(bodies[0]!, reads, [...TURN_TEXTS, "compaction_trigger"]);
	});
});
