import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { complete, completeSimple, stream, streamSimple } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, AssistantMessage, Context, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	geminiChunks,
	kimiK3,
	responsesChunks,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";

/**
 * A held call's reply carries `heldByModelCallGuard`, omp's own record that no request went out for it. No request to a
 * provider carries it: each request row checks the body names the earlier reply (its text, or the guard's reason), so
 * the row can see the reply, and does not name the field. The gateway carries it only on its pi-native stream, omp's own
 * wire, so the client's reply stays held; its compatible routes answer a held call as an ordinary upstream failure.
 */
const FIELD = "heldByModelCallGuard";
const EARLIER_TEXT = "EARLIER_REPLY_MARKER";
// The stubbed fetch reads no key; each provider needs one to send.
const placeholderKey = "test-key";

const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A conversation whose earlier reply (from `model`) carries the field. */
function contextFor(model: Model<Api>): Context {
	const earlier = {
		role: "assistant",
		content: [{ type: "text", text: EARLIER_TEXT }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 1,
		[FIELD]: true,
	} as AssistantMessage;
	return {
		messages: [
			{ role: "user", content: "first", timestamp: 0 },
			earlier,
			{ role: "user", content: "second", timestamp: 2 },
		],
	};
}

const completionsModel = {
	...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
	api: "openai-completions",
} satisfies Model<"openai-completions">;

const piNativeModel = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://llm-gateway.internal:4000",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
	transport: "pi-native",
} as ModelSpec<"anthropic-messages">);

/** The pi-native gateway's answer: one finished reply. */
function piNativeAnswer(captured: CapturedRequest[]): FetchImpl {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		captured.push({
			url: String(url),
			headers: {},
			body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
		});
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: piNativeModel.api,
			provider: piNativeModel.provider,
			model: piNativeModel.id,
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: 3,
		};
		return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	}) as FetchImpl;
}

const REQUEST_SERIALIZERS: Array<{
	name: string;
	model: () => Model<Api>;
	apiKey: string;
	fetch: (captured: CapturedRequest[]) => FetchImpl;
}> = [
	{
		name: "Anthropic Messages",
		model: () => getBundledModel("anthropic", "claude-sonnet-4-5") as Model<Api>,
		apiKey: placeholderKey,
		fetch: captured => captureFetch(captured, anthropicChunks("ok")) as unknown as FetchImpl,
	},
	{
		name: "OpenAI Chat Completions",
		model: () => completionsModel,
		apiKey: placeholderKey,
		fetch: captured => captureFetch(captured, completionsChunks("ok", completionsModel.id)) as unknown as FetchImpl,
	},
	{
		name: "OpenAI Responses",
		model: () => getBundledModel("openai", "gpt-5-mini") as Model<Api>,
		apiKey: placeholderKey,
		fetch: captured => captureFetch(captured, responsesChunks("ok")) as unknown as FetchImpl,
	},
	{
		name: "Google Generative AI",
		model: () => getBundledModel("google", "gemini-2.5-flash") as Model<Api>,
		apiKey: placeholderKey,
		fetch: captured => captureFetch(captured, geminiChunks("ok")) as unknown as FetchImpl,
	},
	{
		name: "Factory Droid (its Chat Completions wire)",
		model: () => kimiK3(),
		apiKey: WORKOS_TOKEN,
		fetch: captured => captureFetch(captured, completionsChunks("ok", "kimi-k3")) as unknown as FetchImpl,
	},
	{
		name: "pi-native client (the request to the gateway)",
		model: () => piNativeModel,
		apiKey: placeholderKey,
		fetch: captured => piNativeAnswer(captured),
	},
];

describe("a reply that carries the held field, sent back in a later request", () => {
	it.each(REQUEST_SERIALIZERS)("leaves the field out of the $name request", async ({ model, apiKey, fetch }) => {
		const captured: CapturedRequest[] = [];
		const requested = model();

		await streamSimple(requested, contextFor(requested), { apiKey, fetch: fetch(captured) }).result();

		expect(captured.length).toBeGreaterThan(0);
		const body = JSON.stringify(captured.map(request => request.body));
		expect({ namesEarlierReply: body.includes(EARLIER_TEXT), namesField: body.includes(FIELD) }).toEqual({
			namesEarlierReply: true,
			namesField: false,
		});
	});
});

// Every api, built-in or registered, gets its context from pi-ai's `stream` or `streamSimple` (`complete` and
// `completeSimple` call them): a registered api sees each earlier reply without the field, so no request it builds can
// carry it. The caller's own reply keeps the field: the session still reads it.
describe("the context an api receives from pi-ai's entry points", () => {
	const API = "test-held-reply-entry" as Api;
	const SOURCE = "test/held-reply-entry";
	const model = buildModel({
		id: "held-entry-model",
		name: "held-entry-model",
		api: API,
		provider: "held-entry",
		baseUrl: "https://held-entry.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	});
	let received: Context[] = [];

	beforeAll(() => {
		registerCustomApi(
			API,
			(_model, context) => {
				received.push(context);
				const events = new AssistantMessageEventStream();
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: API,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason: "stop",
					timestamp: 3,
				};
				queueMicrotask(() => events.push({ type: "done", reason: "stop", message }));
				return events;
			},
			SOURCE,
		);
	});

	afterAll(() => unregisterCustomApis(SOURCE));

	it.each([
		{ entry: "stream", call: (context: Context) => stream(model, context).result() },
		{ entry: "streamSimple", call: (context: Context) => streamSimple(model, context).result() },
		{ entry: "complete", call: (context: Context) => complete(model, context) },
		{ entry: "completeSimple", call: (context: Context) => completeSimple(model, context) },
	])("leaves the field out of the context $entry hands an api", async ({ call }) => {
		received = [];
		const context = contextFor(model);
		const earlier = context.messages[1] as AssistantMessage;

		await call(context);

		expect(received).toHaveLength(1);
		const sent = received[0].messages[1] as AssistantMessage;
		expect({ text: sent.content, field: FIELD in sent }).toEqual({ text: earlier.content, field: false });
		expect(earlier.heldByModelCallGuard).toBe(true);
	});
});

// A call the gateway's guard holds sends nothing upstream. On the pi-native wire (omp's own protocol: the client is
// omp) the reply goes out with its held field, so the client's reply is still held and no refusal, even when the guard's
// reason names the refusal code. The compatible routes answer a held call as an ordinary upstream failure, and no
// response body names the field outside the native stream.
describe("the gateway's response to a call a guard held", () => {
	const REASON = "held after an earlier failure (code=cyber_policy)";
	const MOCK_API_SOURCE = "test/held-reply-serializers";
	const TOKEN = "test-token";
	let dir: string;
	let storage: AuthStorage;

	beforeAll(async () => {
		registerMockApi(MOCK_API_SOURCE);
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "held-reply-gateway-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
	});

	afterAll(async () => {
		storage.close();
		unregisterCustomApis(MOCK_API_SOURCE);
		await fs.rm(dir, { recursive: true, force: true });
	});

	/** A gateway over one mock model; with `held`, a guard holds it, else it fails with `REASON` itself. */
	async function withGateway<T>(held: boolean, run: (url: string, mock: MockModel) => Promise<T>): Promise<T> {
		const mock = createMockModel({
			provider: "openrouter",
			id: "held-at-gateway",
			handler: held ? { content: ["hi"] } : { stopReason: "error", errorMessage: REASON },
		});
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [TOKEN],
			storage,
			resolveModel: () => mock,
			version: "test",
		});
		const removeGuard = addModelCallGuard({
			refuse: model => (held && model.id === mock.id ? REASON : undefined),
		});
		try {
			return await run(handle.url, mock);
		} finally {
			removeGuard();
			await handle.close();
		}
	}

	it.each([
		{ name: "a call the gateway held is held on the client, not a refusal", held: true },
		{ name: "a provider's own failure with the same text is the refusal (control)", held: false },
	])("pi-native round trip: $name", async ({ held }) => {
		const reply = await withGateway(held, async (url, mock) => {
			const client = { ...piNativeModel, baseUrl: url } as Model<Api>;
			const result = await streamSimple(
				client,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{
					apiKey: TOKEN,
				},
			).result();
			expect(mock.calls).toHaveLength(held ? 0 : 1);
			return result;
		});

		expect(reply.errorMessage).toBe(REASON);
		expect({ held: AIError.isHeldModelCall(reply), refusal: AIError.isCyberPolicyRefusal(reply) }).toEqual({
			held,
			refusal: !held,
		});
	});

	it.each([
		{ route: "/v1/pi/stream", stream: true, namesField: true },
		{ route: "/v1/pi/stream", stream: false, namesField: false },
	])("$route (stream: $stream) names the held field: $namesField", async ({ route, stream, namesField }) => {
		const body = await withGateway(true, async (url, mock) => {
			const response = await fetch(`${url}${route}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					modelId: mock.id,
					context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					stream,
				}),
			});
			expect(mock.calls).toHaveLength(0);
			return response.text();
		});

		expect({ namesReply: body.includes(REASON), namesField: body.includes(FIELD) }).toEqual({
			namesReply: true,
			namesField,
		});
	});

	it("answers a held call on a compatible route as an ordinary upstream failure", async () => {
		const { status, body } = await withGateway(true, async (url, mock) => {
			const response = await fetch(`${url}/v1/chat/completions`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: JSON.stringify({ model: mock.id, messages: [{ role: "user", content: "hi" }], stream: false }),
			});
			expect(mock.calls).toHaveLength(0);
			return { status: response.status, body: await response.text() };
		});

		expect({ status, namesField: body.includes(FIELD), upstream: body.includes("upstream_error") }).toEqual({
			status: 502,
			namesField: false,
			upstream: true,
		});
	});
});
