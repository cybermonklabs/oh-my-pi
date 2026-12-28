// Every builtin api gets its context through the provider boundary: `stream` and `streamSimple` project the caller's
// context with `toProviderContext`, so neither the provider's entry nor its request body can carry a local field.
// Each api below is driven against a fake transport that records the raw request body (decoded where the wire
// compresses or frames it), with a conversation whose every message holds every local field with a distinct value.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { gunzipSync } from "node:zlib";
import { stream, streamSimple } from "@oh-my-pi/pi-ai";
import { registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import * as factoryDroid from "@oh-my-pi/pi-ai/providers/factory-droid";
import {
	type GitLabDuoWorkflowWebSocketFactory,
	type GitLabDuoWorkflowWebSocketLike,
} from "@oh-my-pi/pi-ai/providers/gitlab-duo-workflow";
import * as duoWorkflow from "@oh-my-pi/pi-ai/providers/gitlab-duo-workflow";
import * as registerBuiltins from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	KnownApi,
	Message,
	Model,
	OptionsForApi,
	ProviderContext,
	SimpleStreamOptions,
	Tool,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { decodeRequestBodyBytes } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	ConversationTurnStructureSchema,
	GetBlobArgsSchema,
	InteractionUpdateSchema,
	KvServerMessageSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import {
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as natives from "@oh-my-pi/pi-natives";
import * as piUtils from "@oh-my-pi/pi-utils";
import { withOfficialVendorEndpoints } from "./helpers";
import { bedrockHappyPathFrames, bedrockTestModel } from "./helpers/bedrock-stream";
import {
	anthropicChunks,
	completionsChunks,
	geminiChunks,
	kimiK3,
	responsesChunks,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";

withOfficialVendorEndpoints();

afterEach(() => {
	vi.restoreAllMocks();
});

// ---- The conversation ----

/** The allowlist per role, copied from the contract. */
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

/** Every field the contract names as local. */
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

/** A credential row id: an in-process provider gets it, no request body names it. */
const CREDENTIAL_ID = 987654321;
const DETAILS_VALUE = "DETAILS_VALUE_ui";
const LEFT_OUT_TURN_TEXT = "LEFT_OUT_TURN_TEXT";

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Each local field with a value no request may carry (`LOCAL_VALUE_<field>`), and one key no list names. */
function localFields(): Record<string, unknown> {
	const fields: Record<string, unknown> = { unknownLocalKey: "LOCAL_VALUE_unknownKey" };
	for (const field of LOCAL_FIELDS) fields[field] = `LOCAL_VALUE_${field}`;
	return fields;
}

/** `message` with every local field, `extra`, and a failed turn on its left-out-turns symbol key. */
function withLocalFields<M extends Message>(message: M, extra: Record<string, unknown> = {}): M {
	const local: M = Object.assign({ ...message }, localFields(), extra);
	const leftOut: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: LEFT_OUT_TURN_TEXT }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: ZERO_USAGE,
		stopReason: "error",
		timestamp: 1,
		turnId: "LOCAL_VALUE_leftOutTurnId",
	};
	setLeftOutTurns(local, [leftOut]);
	return local;
}

const LOOKUP_TOOL: Tool = {
	name: "lookup_note",
	description: "Look up a note by key",
	parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
};

/** The texts every request must carry: a body without one of them did not send the conversation. */
const VISIBLE_TEXTS = [
	"System prompt visible",
	"First question visible",
	"Earlier answer visible",
	"Result text visible",
	"Next question visible",
] as const;

/** A replayed conversation with `model`'s earlier tool call and its result; with `local`, every message also holds
 * every local field, the assistant a credential id and the tool result non-synthetic details. */
function wireContext(model: Model<Api>, local = true): Context {
	const first: UserMessage = { role: "user", content: "First question visible", timestamp: 1 };
	const earlier: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "text", text: "Earlier answer visible" },
			{ type: "toolCall", id: "call_boundary_1", name: "lookup_note", arguments: { key: "alpha" } },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: 2,
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_boundary_1",
		toolName: "lookup_note",
		content: [{ type: "text", text: "Result text visible" }],
		isError: false,
		timestamp: 3,
	};
	const next: UserMessage = { role: "user", content: "Next question visible", timestamp: 4 };
	return {
		systemPrompt: ["System prompt visible"],
		messages: local
			? [
					withLocalFields(first),
					withLocalFields(earlier, { credentialId: CREDENTIAL_ID }),
					withLocalFields(result, { details: { ui: DETAILS_VALUE } }),
					withLocalFields(next),
				]
			: [first, earlier, result, next],
		tools: [LOOKUP_TOOL],
	};
}

/** The local values in `text`, by name. Tool details count only for an api that does not keep them. */
function localLeaks(text: string, keepsDetails: boolean): string[] {
	const leaks = new Set(text.match(/LOCAL_VALUE_\w+/g) ?? []);
	if (!keepsDetails && text.includes(DETAILS_VALUE)) leaks.add(DETAILS_VALUE);
	if (text.includes(String(CREDENTIAL_ID))) leaks.add("credentialId");
	if (text.includes(LEFT_OUT_TURN_TEXT)) leaks.add(LEFT_OUT_TURN_TEXT);
	return [...leaks].sort();
}

/** The bodies an api sent: they carry every visible text, then no local value. */
function expectProviderOnlyBodies(bodies: readonly string[], keepsDetails: boolean): void {
	expect(bodies.length).toBeGreaterThan(0);
	const wire = bodies.join("\n");
	expect(VISIBLE_TEXTS.filter(text => !wire.includes(text))).toEqual([]);
	expect(localLeaks(wire, keepsDetails)).toEqual([]);
}

/** The context a provider entry got: new messages, each with exactly the allowlisted keys the clean message has
 * (plus the credential id in process, and the details for Cursor), and no symbol key. */
function expectProviderOnlyEntry(received: unknown, caller: Context, model: Model<Api>): void {
	if (typeof received !== "object" || received === null) throw new Error(`${model.api}: the entry got no context`);
	const context = received as ProviderContext;
	const expected = wireContext(model, false).messages.map(message => {
		const role = message.role as Role;
		const kept = Object.keys(message).filter(key => (CONTRACT_FIELDS[role] as readonly string[]).includes(key));
		if (role === "assistant" && model.transport !== "pi-native") kept.push("credentialId");
		if (role === "toolResult" && model.api === "cursor-agent") kept.push("details");
		return kept.sort();
	});
	// The control: the caller's messages still hold the local fields.
	expect(caller.messages.filter(message => !("turnId" in message))).toEqual([]);
	expect(context.messages.map(message => Object.keys(message).sort())).toEqual(expected);
	expect(context.messages.map(message => Object.getOwnPropertySymbols(message))).toEqual([[], [], [], []]);
	expect(context.messages).not.toBe(caller.messages);
	expect(context.messages.filter((message, index) => message === caller.messages[index])).toEqual([]);
}

// ---- Fake transports ----

/** The bytes of a request body, whatever form the provider handed `fetch`. */
async function bodyBytes(input: string | URL | Request, init: RequestInit | undefined): Promise<Uint8Array> {
	const body = init?.body ?? (input instanceof Request ? await input.clone().arrayBuffer() : undefined);
	if (body === undefined || body === null) return new Uint8Array();
	if (typeof body === "string") return new TextEncoder().encode(body);
	if (body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	return new Uint8Array(await new Response(body).arrayBuffer());
}

interface Recorded {
	url: string;
	text: string;
}

/** A `fetch` that records each body as text (its content encoding undone, then `decode`) and answers `respond`. */
function recordingFetch(
	respond: (url: string) => Response | Promise<Response>,
	decode: (bytes: Uint8Array, url: string) => Uint8Array = bytes => bytes,
) {
	const requests: Recorded[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const bytes = decodeRequestBodyBytes(await bodyBytes(input, init), headers.get("content-encoding"));
		requests.push({ url, text: new TextDecoder().decode(decode(bytes, url)) });
		return respond(url);
	};
	return { fetch, requests };
}

/** SSE as the providers' tests frame it: a chunk with a `type` rides a named event; the rest bare data and `[DONE]`. */
function sseResponse(chunks: readonly string[]): Response {
	const frames = chunks.map(chunk => {
		const { type } = JSON.parse(chunk) as { type?: unknown };
		return typeof type === "string" ? `event: ${type}\ndata: ${chunk}` : `data: ${chunk}`;
	});
	if (!frames.some(frame => frame.startsWith("event:"))) frames.push("data: [DONE]");
	return new Response(`${frames.join("\n\n")}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** SSE of bare `data:` frames, one per event. */
function dataSseResponse(events: readonly unknown[]): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function responsesEvents(text: string): unknown[] {
	return [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "msg_1", role: "assistant", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
		{
			type: "response.completed",
			response: {
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
}

/** The bodies of the requests `send` made, failing the row (with the turn's error) when none reached the transport. */
async function bodiesOf(
	model: Model<Api>,
	requests: readonly Recorded[],
	result: Promise<AssistantMessage>,
): Promise<string[]> {
	const message = await result;
	if (requests.length === 0)
		throw new Error(`${model.api}: no request reached the transport (${message.errorMessage})`);
	return requests.map(request => request.text);
}

/** Sends through `streamSimple`, the agent's entry. */
function viaStreamSimple(respond: (url: string) => Response, options: Partial<SimpleStreamOptions> = {}) {
	return (model: Model<Api>, context: Context) => {
		const transport = recordingFetch(respond);
		const events = streamSimple(model, context, { apiKey: "test-key", ...options, fetch: transport.fetch });
		return bodiesOf(model, transport.requests, events.result());
	};
}

/** Sends through `stream`, which hands provider-specific options through unchanged. */
function viaStream(
	respond: (url: string) => Response,
	options: Record<string, unknown> = {},
	decode?: (bytes: Uint8Array, url: string) => Uint8Array,
) {
	return (model: Model<Api>, context: Context) => {
		const transport = recordingFetch(respond, decode);
		const events = stream(model, context, {
			apiKey: "test-key",
			...options,
			fetch: transport.fetch,
		} as OptionsForApi<Api>);
		return bodiesOf(model, transport.requests, events.result());
	};
}

// Cursor: RunSSE streams the server's frames; each client frame is its own BidiAppend (HTTP/1 transport). The
// history goes out as blobs the server asks for, so the fake server asks for every root prompt blob and every turn
// blob, and the blobs a turn names, before it ends the turn.

function cursorFrame(message: AgentServerMessage["message"]): Uint8Array {
	const data = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message }));
	const out = new Uint8Array(5 + data.length);
	new DataView(out.buffer).setUint32(1, data.length, false);
	out.set(data, 5);
	return out;
}

async function sendToCursor(model: Model<Api>, context: Context): Promise<string[]> {
	const bodies: string[] = [];
	const runStream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	const pending = new Map<number, "root" | "turn" | "nested">();
	let nextId = 1;
	let ended = false;
	const askBlob = (
		sse: ReadableStreamDefaultController<Uint8Array>,
		blobId: Uint8Array,
		kind: "root" | "turn" | "nested",
	) => {
		const id = nextId++;
		pending.set(id, kind);
		const getBlob = create(GetBlobArgsSchema, { blobId });
		sse.enqueue(
			cursorFrame({
				case: "kvServerMessage",
				value: create(KvServerMessageSchema, { id, message: { case: "getBlobArgs", value: getBlob } }),
			}),
		);
	};
	const endWhenAnswered = (sse: ReadableStreamDefaultController<Uint8Array>) => {
		if (ended || pending.size > 0) return;
		ended = true;
		const textDelta = create(InteractionUpdateSchema, {
			message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text: "ok" }) },
		});
		const turnEnded = create(InteractionUpdateSchema, {
			message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
		});
		sse.enqueue(cursorFrame({ case: "interactionUpdate", value: textDelta }));
		sse.enqueue(cursorFrame({ case: "interactionUpdate", value: turnEnded }));
		sse.close();
	};
	const fetch: FetchImpl = async (input, init) => {
		if (String(input).endsWith("/RunSSE")) {
			const body = new ReadableStream<Uint8Array>({ start: controller => runStream.resolve(controller) });
			return new Response(body, { headers: { "content-type": "application/connect+proto" } });
		}
		const append = fromBinary(BidiAppendRequestSchema, await bodyBytes(input, init));
		bodies.push(new TextDecoder().decode(append.dataBinary));
		const client = fromBinary(AgentClientMessageSchema, append.dataBinary);
		const sse = await runStream.promise;
		if (client.message.case === "runRequest") {
			const state = client.message.value.conversationState;
			for (const blobId of state?.rootPromptMessagesJson ?? []) askBlob(sse, blobId, "root");
			for (const blobId of state?.turns ?? []) askBlob(sse, blobId, "turn");
		} else if (client.message.case === "kvClientMessage") {
			const kv = client.message.value;
			const kind = pending.get(kv.id);
			pending.delete(kv.id);
			const blob = kv.message.case === "getBlobResult" ? kv.message.value.blobData : undefined;
			if (blob) bodies.push(new TextDecoder().decode(blob));
			if (kind === "turn" && blob) {
				const turn = fromBinary(ConversationTurnStructureSchema, blob);
				if (turn.turn.case === "agentConversationTurn") {
					askBlob(sse, turn.turn.value.userMessage, "nested");
					for (const step of turn.turn.value.steps) askBlob(sse, step, "nested");
				}
			}
		}
		endWhenAnswered(sse);
		return new Response(null, { headers: { "content-type": "application/proto" } });
	};
	const options = { apiKey: "test-token", transport: "http1", fetch };
	const result = await stream(model, context, options as OptionsForApi<Api>).result();
	if (bodies.length === 0) throw new Error(`cursor-agent: no request reached the transport (${result.errorMessage})`);
	return bodies;
}

// GitLab Duo: REST calls set up the workflow, then the goal (a ChatML transcript of the conversation) goes out on
// the workflow socket when it opens.

async function sendToGitLab(model: Model<Api>, context: Context): Promise<string[]> {
	const transport = recordingFetch(url => {
		if (url.includes("/api/graphql")) {
			const defaultModel = { name: "Claude", ref: "claude_sonnet_4_6_vertex" };
			return Response.json({
				data: { aiChatAvailableModels: { defaultModel, selectableModels: [], pinnedModel: null } },
			});
		}
		if (url.includes("/api/v4/ai/duo_workflows/direct_access"))
			return Response.json({ gitlab_rails: { token: "rails-token" } });
		if (url.includes("/api/v4/ai/duo_workflows/workflows/")) return Response.json({});
		if (url.includes("/api/v4/ai/duo_workflows/workflows")) return Response.json({ id: "workflow-1" });
		return new Response("{}", { status: 404 });
	});
	const sent: string[] = [];
	const webSocketFactory: GitLabDuoWorkflowWebSocketFactory = () => {
		const socket: GitLabDuoWorkflowWebSocketLike = {
			onopen: null,
			onmessage: null,
			onerror: null,
			onclose: null,
			send(data) {
				sent.push(data);
			},
			close() {},
		};
		queueMicrotask(() => {
			socket.onopen?.(new Event("open"));
			// A goal that went out gets its answer, so the run ends instead of idling.
			if (sent.length > 0) {
				socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ status: "INPUT_REQUIRED" }) }));
			}
		});
		return socket;
	};
	const options = {
		apiKey: "not-a-secret",
		rootNamespaceId: "gid://gitlab/Group/1",
		fetch: transport.fetch,
		webSocketFactory,
	};
	const result = await stream(model, context, options as OptionsForApi<Api>).result();
	if (sent.length === 0) throw new Error(`gitlab-duo-agent: no goal went out on the socket (${result.errorMessage})`);
	return [...transport.requests.map(request => request.text), ...sent];
}

// Apple Foundation Models: the on-device bridge gets one JSON request; the native call is replaced by a fake that
// records it and answers one text turn.

async function sendToApple(model: Model<Api>, context: Context): Promise<string[]> {
	const requests: string[] = [];
	vi.spyOn(natives, "appleFmGenerate").mockImplementation((request, onEvent) => {
		requests.push(request);
		onEvent(null, JSON.stringify({ type: "text", text: "ok" }));
		onEvent(null, JSON.stringify({ type: "done" }));
		return 1;
	});
	vi.spyOn(natives, "appleFmCancel").mockImplementation(() => {});
	const result = await stream(model, context, { apiKey: "test-key" } as OptionsForApi<Api>).result();
	if (requests.length === 0) throw new Error(`apple-foundation-models: no bridge request (${result.errorMessage})`);
	return requests;
}

/** Devin's chat body is Connect framing around a protobuf (gzipped when the frame's flag says so). */
function connectMessages(bytes: Uint8Array): Uint8Array {
	const parts: Uint8Array[] = [];
	let offset = 0;
	while (offset + 5 <= bytes.length) {
		const length = new DataView(bytes.buffer, bytes.byteOffset + offset + 1, 4).getUint32(0, false);
		const message = bytes.subarray(offset + 5, offset + 5 + length);
		parts.push(bytes[offset]! & 0x01 ? gunzipSync(message) : message);
		offset += 5 + length;
	}
	return Buffer.concat(parts);
}

function devinChatFrame(): Uint8Array {
	const payload = toBinary(
		GetChatMessageResponseSchema,
		create(GetChatMessageResponseSchema, { messageId: "msg-1", stopReason: StopReason.STOP_PATTERN }),
	);
	const out = new Uint8Array(5 + payload.length);
	new DataView(out.buffer).setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

function codexToken(): string {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } };
	return `aaa.${Buffer.from(JSON.stringify(claims), "utf8").toBase64()}.bbb`;
}

const MODEL_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// ---- One case per builtin api ----

interface WireCase {
	model: () => Model<Api>;
	/** Sends the conversation to the api's fake transport; resolves to each body (or bridge request) it read. */
	send: (model: Model<Api>, context: Context) => Promise<string[]>;
	/** The entry functions the api's request goes through: the row reads the context the one called got. */
	entries: () => readonly { mock: { calls: unknown[][] } }[];
	/** The api reads tool details whole (Cursor builds its native tool results from them). */
	keepsDetails?: boolean;
}

const completionsModel = {
	...getBundledModel<"openai-completions">("openai", "gpt-4o-mini"),
	api: "openai-completions",
} satisfies Model<"openai-completions">;

/** Every builtin api (`KnownApi`, which the registry's builtin list must cover) has a case: the type checks it. */
const CASES: { readonly [A in KnownApi]: WireCase } = {
	"openai-completions": {
		model: () => completionsModel,
		send: viaStreamSimple(() => sseResponse(completionsChunks("ok", completionsModel.id))),
		entries: () => [vi.spyOn(registerBuiltins, "streamOpenAICompletions")],
	},
	"openai-responses": {
		model: () => getBundledModel("openai", "gpt-5-mini"),
		send: viaStreamSimple(() => sseResponse(responsesChunks("ok"))),
		entries: () => [vi.spyOn(registerBuiltins, "streamOpenAIResponses")],
	},
	openrouter: {
		model: () =>
			buildModel({
				id: "anthropic/claude-haiku-latest",
				name: "Claude Haiku via OpenRouter",
				api: "openrouter",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 200_000,
				maxTokens: 131_072,
			}),
		// The Responses wire by default; the chat wire when `PI_OPENROUTER_RESPONSES=0`.
		send: viaStreamSimple(url =>
			url.includes("/responses")
				? dataSseResponse(responsesEvents("ok"))
				: sseResponse(completionsChunks("ok", "anthropic/claude-haiku-latest")),
		),
		entries: () => [
			vi.spyOn(registerBuiltins, "streamOpenAIResponses"),
			vi.spyOn(registerBuiltins, "streamOpenAICompletions"),
		],
	},
	"openai-codex-responses": {
		model: () =>
			buildModel({
				id: "gpt-5.3-codex-spark",
				name: "GPT-5.3 Codex Spark",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				preferWebsockets: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 128_000,
				maxTokens: 128_000,
			}),
		send: (model, context) => {
			vi.spyOn(piUtils, "getInstallId").mockReturnValue("00000000-0000-4000-8000-000000000001");
			return viaStreamSimple(() => dataSseResponse(responsesEvents("ok")), { apiKey: codexToken() })(model, context);
		},
		entries: () => [vi.spyOn(registerBuiltins, "streamOpenAICodexResponses")],
	},
	"azure-openai-responses": {
		model: () =>
			buildModel({
				id: "gpt-5-mini",
				name: "GPT-5 Mini",
				api: "azure-openai-responses",
				provider: "azure",
				baseUrl: "https://example.openai.azure.com/openai/v1",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 128_000,
				maxTokens: 16_384,
			}),
		send: viaStream(() => dataSseResponse(responsesEvents("ok")), {
			azureBaseUrl: "https://example.openai.azure.com/openai/v1",
			azureApiVersion: "v1",
		}),
		entries: () => [vi.spyOn(registerBuiltins, "streamAzureOpenAIResponses")],
	},
	"anthropic-messages": {
		model: () => getBundledModel("anthropic", "claude-sonnet-4-5"),
		send: viaStreamSimple(() => sseResponse(anthropicChunks("ok"))),
		entries: () => [vi.spyOn(registerBuiltins, "streamAnthropic")],
	},
	"bedrock-converse-stream": {
		model: () => bedrockTestModel(),
		// `streamSimple` maps the options and drops `bearerToken`; `stream` hands it through.
		send: viaStream(
			() =>
				new Response(new Blob(bedrockHappyPathFrames()), {
					headers: { "content-type": "application/vnd.amazon.eventstream" },
				}),
			{ bearerToken: "test-token" },
		),
		entries: () => [vi.spyOn(registerBuiltins, "streamBedrock")],
	},
	"google-generative-ai": {
		model: () => getBundledModel("google", "gemini-2.5-flash"),
		send: viaStreamSimple(() => sseResponse(geminiChunks("ok"))),
		entries: () => [vi.spyOn(registerBuiltins, "streamGoogle")],
	},
	"google-gemini-cli": {
		model: () =>
			buildModel({
				id: "gemini-2.5-flash",
				name: "gemini-2.5-flash",
				api: "google-gemini-cli",
				provider: "google-gemini-cli",
				baseUrl: "https://example.com",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 200_000,
				maxTokens: 8192,
			}),
		send: viaStreamSimple(
			() =>
				dataSseResponse([
					{
						response: {
							candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
						},
					},
				]),
			{ apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }) },
		),
		entries: () => [vi.spyOn(registerBuiltins, "streamGoogleGeminiCli")],
	},
	"google-vertex": {
		model: () =>
			buildModel({
				id: "gemini-2.5-flash",
				name: "Vertex Gemini",
				api: "google-vertex",
				provider: "google-vertex",
				baseUrl: "https://us-central1-aiplatform.googleapis.com",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 200_000,
				maxTokens: 8192,
			}),
		// An API key takes the `x-goog-api-key` route, which sends through the given `fetch`.
		send: viaStreamSimple(() => sseResponse(geminiChunks("ok"))),
		entries: () => [vi.spyOn(registerBuiltins, "streamGoogleVertex")],
	},
	"ollama-chat": {
		model: () =>
			buildModel({
				id: "deepseek-v4-flash",
				name: "DeepSeek V4 Flash",
				api: "ollama-chat",
				provider: "ollama-cloud",
				baseUrl: "https://ollama.com",
				reasoning: true,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 1_000_000,
				maxTokens: 8192,
			}),
		send: viaStreamSimple(
			() =>
				new Response(
					'{"message":{"content":"ok"},"done":true,"done_reason":"stop","prompt_eval_count":9,"eval_count":2}\n',
				),
		),
		entries: () => [vi.spyOn(registerBuiltins, "streamOllama")],
	},
	"cursor-agent": {
		model: () =>
			buildModel({
				id: "cursor-boundary-fixture",
				name: "Cursor boundary fixture",
				api: "cursor-agent",
				provider: "cursor",
				baseUrl: "http://cursor.invalid",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 200_000,
				maxTokens: 1_000,
			}),
		send: sendToCursor,
		entries: () => [vi.spyOn(registerBuiltins, "streamCursor")],
		keepsDetails: true,
	},
	"factory-droid-agent": {
		model: () => kimiK3(),
		send: viaStreamSimple(() => sseResponse(completionsChunks("ok", "kimi-k3")), { apiKey: WORKOS_TOKEN }),
		entries: () => [vi.spyOn(factoryDroid, "streamFactoryDroid")],
	},
	"gitlab-duo-agent": {
		model: () =>
			buildModel({
				id: "claude_sonnet_4_6_vertex",
				name: "Claude Sonnet 4.6 - Vertex",
				api: "gitlab-duo-agent",
				provider: "gitlab-duo-agent",
				baseUrl: "https://gitlab.example.com",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 128_000,
				maxTokens: 8192,
				supportsTools: true,
			}),
		send: sendToGitLab,
		entries: () => [vi.spyOn(duoWorkflow, "streamGitLabDuoWorkflow")],
	},
	"devin-agent": {
		model: () =>
			buildModel({
				id: "devin-boundary-fixture",
				name: "Devin boundary fixture",
				api: "devin-agent",
				provider: "devin",
				baseUrl: "https://server.codeium.com",
				requestModelId: "claude-sonnet-4-5",
				reasoning: false,
				input: ["text"],
				cost: MODEL_COST,
				contextWindow: 200_000,
				maxTokens: 64_000,
			}),
		send: viaStream(
			url =>
				url.includes("/GetUserJwt")
					? new Response(toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" })))
					: new Response(devinChatFrame()),
			{ apiKey: "token" },
			(bytes, url) => (url.includes("/GetUserJwt") ? bytes : connectMessages(bytes)),
		),
		entries: () => [vi.spyOn(registerBuiltins, "streamDevin")],
	},
	"apple-foundation-models": {
		model: () =>
			buildModel({
				id: "on-device",
				name: "On-device",
				api: "apple-foundation-models",
				provider: "apple",
				baseUrl: "",
				reasoning: false,
				input: ["text"],
				contextWindow: 8192,
				maxTokens: 1024,
				cost: MODEL_COST,
			}),
		send: sendToApple,
		entries: () => [vi.spyOn(registerBuiltins, "streamAppleFoundationModels")],
	},
};

const APIS = Object.keys(CASES) as KnownApi[];

describe("every builtin api sends a provider-only request", () => {
	it("each case names an api the registry reserves as builtin", () => {
		expect(APIS).toHaveLength(16);
		const stub = () => new AssistantMessageEventStream();
		expect(
			APIS.filter(api => !throwsReserved(() => registerCustomApi(api, stub, "provider-boundary-probe"))),
		).toEqual([]);
	});

	for (const api of APIS) {
		const wire = CASES[api];

		it(`${api}: the request body carries the conversation and none of the local values`, async () => {
			const model = wire.model();
			const context = wireContext(model);
			const bodies = await wire.send(model, context);
			expectProviderOnlyBodies(bodies, wire.keepsDetails === true);
		});

		it(`${api}: the provider entry receives new messages holding only allowlisted keys`, async () => {
			const model = wire.model();
			const context = wireContext(model);
			const spies = wire.entries();
			await wire.send(model, context);
			const called = spies.find(spy => spy.mock.calls.length > 0);
			if (!called) throw new Error(`${api}: no entry was called`);
			expectProviderOnlyEntry(called.mock.calls[0]?.[1], context, model);
		});
	}
});

/** True when `register` throws the registry's refusal of a builtin name. */
function throwsReserved(register: () => void): boolean {
	try {
		register();
		return false;
	} catch (error) {
		return error instanceof Error && error.message.includes("reserved");
	}
}

// The provider's payload hook sees the body before anything is sent; a hook that aborts there keeps the row off the
// network. These rows were the turn-id request rows; they now carry every local field.

/** The payload `model`'s provider builds for `context`, as its hook sees it. A stream that ends without one fails the
 * row, naming the api. */
async function payloadBody(model: Model<Api>, context: Context): Promise<string> {
	const controller = new AbortController();
	const payload = Promise.withResolvers<unknown>();
	const events = streamSimple(model, context, {
		apiKey: "test-key",
		signal: controller.signal,
		onPayload: body => {
			payload.resolve(body);
			controller.abort();
		},
	});
	void events.result().then(
		message => payload.reject(new Error(`${model.api}: no request body was built (${message.errorMessage})`)),
		error => payload.reject(error),
	);
	try {
		return JSON.stringify(await payload.promise);
	} finally {
		controller.abort();
	}
}

describe("the payload hook sees no local field", () => {
	const models = [
		getBundledModel("anthropic", "claude-haiku-4-5-20251001"),
		getBundledModel("openai", "gpt-4o-mini"),
		getBundledModel("groq", "openai/gpt-oss-20b"),
		getBundledModel("google", "gemini-2.5-flash"),
		getBundledModel("mistral", "devstral-medium-latest"),
		getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1"),
	];

	for (const model of models) {
		it(`the ${model.api} payload (${model.provider}) carries the conversation and none of the local values`, async () => {
			const context = wireContext(model);
			// The control: the context the converter reads holds the local values.
			expect(localLeaks(JSON.stringify(context), false)).toContain("LOCAL_VALUE_turnId");
			expectProviderOnlyBodies([await payloadBody(model, context)], false);
		});
	}
});
