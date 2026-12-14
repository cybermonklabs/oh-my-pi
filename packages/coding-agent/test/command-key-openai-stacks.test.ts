/**
 * `apiKeyMaxAgeSeconds` on the OpenAI family (Chat Completions, Responses over HTTP, its resume polls
 * and OpenRouter metadata read, Responses over WebSocket, Azure Responses): a later physical send of
 * one call carries the key resolved at the stack's final send step, below every wrapper that can send
 * the same request again, and a failure to prepare that key ends the call instead of feeding a
 * provider-layer fallback.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type ApiKeyResolver, stream, streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as copilotHeaders from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	ModelSpec,
	OpenAICompat,
	ProviderSessionState,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import * as requestCompression from "@oh-my-pi/pi-ai/utils/request-compression";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { COPILOT_CAPI_IDENTITY_HEADERS, COPILOT_CHAT_INTEGRATION_ID } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import * as piUtils from "@oh-my-pi/pi-utils";
import { endpoint } from "../../ai/test/fixtures/openai-responses-server";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	sentCredential,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const echoTool: Tool = {
	name: "echo",
	description: "Echo input",
	parameters: {
		type: "object",
		additionalProperties: false,
		properties: { text: { type: "string" } },
		required: ["text"],
	},
};

function sse(events: Record<string, unknown>[]): Response {
	return new Response(
		events.map(event => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function responses(text = "ok"): Response {
	return sse([
		{ type: "response.created", response: { id: "response-stack", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: "message-stack", type: "message", role: "assistant", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				id: "message-stack",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "response-stack",
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	]);
}

/** A Responses stream that completes with no output: OpenRouter's normalized hidden failure. */
function emptyResponses(): Response {
	return sse([
		{ type: "response.created", response: { id: "response-empty", status: "in_progress", output: [] } },
		{
			type: "response.completed",
			response: {
				id: "response-empty",
				status: "completed",
				output: [],
				usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
			},
		},
	]);
}

/** A stored Responses run that streams only reasoning, then loses its socket: the provider resumes it by polling. */
function droppedReasoningStream(responseId: string): Response {
	let delivered = false;
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (delivered) {
					controller.error(new Error("The socket connection was closed unexpectedly"));
					return;
				}
				delivered = true;
				const frames = [
					{ type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { id: "reason-stack", type: "reasoning", summary: [] },
					},
					{
						type: "response.reasoning_summary_text.delta",
						output_index: 0,
						item_id: "reason-stack",
						summary_index: 0,
						delta: "partial plan",
					},
				];
				controller.enqueue(
					new TextEncoder().encode(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")),
				);
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

/** A Responses stream that delivers its first event, then fails with `message`. */
function failingResponsesStream(message: string): Response {
	let delivered = false;
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (delivered) {
					controller.error(new Error(message));
					return;
				}
				delivered = true;
				const created = { type: "response.created", response: { id: "response-cut", status: "in_progress" } };
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(created)}\n\n`));
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function completedPoll(responseId: string): Response {
	return Response.json({
		id: responseId,
		status: "completed",
		output: [
			{
				type: "message",
				id: "message-stack",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			},
		],
		usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
	});
}

/** One physical send the raw fetch below the transport saw. */
interface Sent {
	method: string;
	url: string;
	headers: Array<[string, string]>;
	credential: string;
	body: string | undefined;
}

function headerEntries(init: RequestInit | undefined): Array<[string, string]> {
	const headers = init?.headers;
	if (headers instanceof Headers) return [...headers.entries()];
	if (Array.isArray(headers)) return headers.map(([name, value]): [string, string] => [name, value]);
	return Object.entries(headers ?? {}).map(([name, value]): [string, string] => [name, String(value)]);
}

function headerValue(sent: Sent, name: string): string | undefined {
	return sent.headers.find(([candidate]) => candidate.toLowerCase() === name.toLowerCase())?.[1];
}

/** The raw fetch a test passes as `options.fetch`: records each physical send, then answers it. */
function observer(
	sent: Sent[],
	answer: (index: number, request: Sent) => Response | Promise<Response>,
	credentialHeader?: string,
): FetchImpl {
	return async (input, init) => {
		const request: Sent = {
			method: init?.method ?? (input instanceof Request ? input.method : "GET"),
			url: input instanceof Request ? input.url : String(input),
			headers: headerEntries(init),
			credential: credentialHeader
				? (sentHeaders(input, init).get(credentialHeader) ?? "")
				: sentCredential(input, init),
			body: typeof init?.body === "string" ? init.body : undefined,
		};
		sent.push(request);
		return answer(sent.length, request);
	};
}

/** The note's C4 seam, directly above the stack's final send step and below its resend wrappers. */
interface Seam {
	wrap(base: FetchImpl): FetchImpl;
	/** The body of each request that reached the seam: what the stack tried to send. */
	readonly bodies: unknown[];
	/** Forget what the seam saw and send the next selected request twice again. */
	rearm(): void;
}

/**
 * A {@link Seam} whose first request (that `selects` accepts) goes out twice, `between` running after
 * the first, and the caller gets the second outcome. Every other request passes once.
 */
function sendFirstTwice(between: () => void, selects: (init: RequestInit | undefined) => boolean = () => true): Seam {
	let used = false;
	const bodies: unknown[] = [];
	return {
		bodies,
		rearm() {
			used = false;
			bodies.length = 0;
		},
		wrap: base => async (input, init) => {
			bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
			if (used || !selects(init)) return base(input, init);
			used = true;
			const first = await base(input, init);
			await first.body?.cancel();
			between();
			return base(input, init);
		},
	};
}

function atCompression(seam: Seam): void {
	const original = requestCompression.wrapFetchForRequestCompression;
	vi.spyOn(requestCompression, "wrapFetchForRequestCompression").mockImplementation((base, model) =>
		original(seam.wrap(base), model),
	);
}

function atCopilotFallback(seam: Seam): void {
	const original = copilotHeaders.wrapFetchForCopilotFallback;
	vi.spyOn(copilotHeaders, "wrapFetchForCopilotFallback").mockImplementation((base, ...rest) =>
		original(seam.wrap(base ?? fetch), ...rest),
	);
}

function atFetchWithRetry(seam: Seam): void {
	const original = piUtils.fetchWithRetry;
	vi.spyOn(piUtils, "fetchWithRetry").mockImplementation((url, options = {}) =>
		original(url, { ...options, fetch: seam.wrap(options.fetch ?? fetch) }),
	);
}

function strictFlags(body: unknown): Array<boolean | undefined> {
	const tools = (body as { tools?: Array<{ strict?: boolean; function?: { strict?: boolean } }> } | undefined)?.tools;
	return (tools ?? []).map(tool => tool.function?.strict ?? tool.strict);
}

function carriesCredentialFailure(message: AssistantMessage): boolean {
	return ((message.errorId ?? 0) & AIError.Flag.CredentialPreparation) !== 0;
}

function strictModel<TApi extends "openai-completions" | "openai-responses">(api: TApi): Model<TApi> {
	return buildModel({
		...(getBundledModel("openai", "gpt-4o-mini") as unknown as ModelSpec<TApi>),
		api,
		compat: { toolStrictMode: "all_strict" } satisfies OpenAICompat,
	} as ModelSpec<TApi>) as Model<TApi>;
}

const OPENROUTER_RESPONSES_MODEL: Model<"openai-responses"> = buildModel({
	id: "anthropic/claude-sonnet-4",
	name: "Claude Sonnet 4 via OpenRouter Responses",
	api: "openai-responses",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 131_072,
} as ModelSpec<"openai-responses">);

/**
 * A rereadable key resolver: the call is admitted with the first key, and each later resolution
 * (1-based `resolution` > 1) fails with `failure()` while `failing(resolution)` holds, else returns a
 * second key.
 */
function resolverFailingOn(failing: (resolution: number) => boolean, failure: () => Error): ApiKeyResolver {
	let resolutions = 0;
	return () => {
		resolutions++;
		if (resolutions > 1 && failing(resolutions)) throw failure();
		return { apiKey: ["stack", "key", String(Math.min(resolutions, 2))].join("-"), rereadable: true };
	};
}

describe("apiKeyMaxAgeSeconds at the OpenAI family's final send step", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-openai-stacks-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		copilotHeaders.clearCopilotIntegrationCache();
		requestCompression.resetRequestCompressionForTesting();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		copilotHeaders.clearCopilotIntegrationCache();
		requestCompression.resetRequestCompressionForTesting();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(
		api: Api,
		options: {
			provider?: string;
			baseUrl?: string;
			limited?: boolean;
			authHeader?: boolean;
			headers?: Record<string, string>;
		} = {},
	): Promise<Model<Api>> {
		const provider = options.provider ?? "stack-provider";
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api,
						baseUrl: options.baseUrl ?? "https://provider.example/v1",
						apiKey: `!${source.command}`,
						...(options.limited === false ? {} : { apiKeyMaxAgeSeconds: 2 }),
						authHeader: options.authHeader,
						headers: options.headers,
						models: [{ id: "stack-model", name: "Stack model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(provider, "stack-model");
		if (!model) throw new Error(`Expected configured stack model: ${JSON.stringify(registry.getError())}`);
		return model;
	}

	function expire(value = source.token(2)): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(value);
	}

	/** The no-setting control: the key resolver and header resolution of `model`, counted. */
	function counted(model: Model<Api>) {
		const resolver = vi.fn(registry.resolver(model));
		const resolveHeaders = vi.fn(model.resolveHeaders!);
		return { model: { ...model, resolveHeaders }, resolver, resolveHeaders };
	}

	describe("C4/C5/C6: one request sent twice, 3 s apart, below the stack's resend wrappers", () => {
		test("4.1 Completions: the copy below compression carries the new bearer, and only the bearer changes", async () => {
			const model = await configured("openai-completions", { headers: { "X-Literal": source.token(1) } });
			atCompression(sendFirstTwice(() => expire()));
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				headers: { "X-Caller": source.token(1) },
				fetch: observer(sent, () => okChatCompletionStream()),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => request.credential)).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			const [first, second] = sent;
			expect(second.headers.map(([name]) => name)).toEqual(first.headers.map(([name]) => name));
			expect(
				second.headers.filter(([name, value]) => headerValue(first, name) !== value).map(([name]) => name),
			).toEqual(["Authorization"]);
			expect([headerValue(second, "x-literal"), headerValue(second, "x-caller")]).toEqual([
				source.token(1),
				source.token(1),
			]);
		});

		test("4.1 Completions, GitHub Copilot envelope: the copy is sent to the new key's endpoint with its token", async () => {
			const envelope = (n: number) =>
				JSON.stringify({ token: source.token(n), apiEndpoint: `https://copilot-${n}.example` });
			source.emit(envelope(1));
			const model = await configured("openai-completions", {
				provider: "github-copilot",
				baseUrl: "https://api.githubcopilot.com",
			});
			atCompression(sendFirstTwice(() => expire(envelope(2))));
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: observer(sent, () => okChatCompletionStream()),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => [request.url, request.credential])).toEqual([
				["https://copilot-1.example/chat/completions", source.token(1)],
				["https://copilot-2.example/chat/completions", source.token(2)],
			]);
			expect(source.runs()).toBe(2);
		});

		test("4.2 Responses POST: the copy below compression carries the new bearer", async () => {
			const model = await configured("openai-responses");
			atCompression(sendFirstTwice(() => expire()));
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				preferWebsockets: false,
				fetch: observer(sent, () => responses()),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => request.credential)).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
		});

		test("4.2 Responses resume poll: the copy of a poll below the Copilot wrapper carries the new bearer", async () => {
			const configuredModel = (await configured("openai-responses")) as Model<"openai-responses">;
			const model = { ...configuredModel, compat: { ...configuredModel.compat, storeResponses: true } };
			atCopilotFallback(
				sendFirstTwice(
					() => expire(),
					init => (init?.method ?? "GET") === "GET",
				),
			);
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				preferWebsockets: false,
				storeResponses: true,
				providerRetryWait: async () => {},
				fetch: observer(sent, index =>
					index === 1
						? droppedReasoningStream("response-poll")
						: index === 2
							? Response.json({ id: "response-poll", status: "in_progress" })
							: completedPoll("response-poll"),
				),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => [request.method, request.credential])).toEqual([
				["POST", source.token(1)],
				["GET", source.token(1)],
				["GET", source.token(2)],
			]);
			expect(source.runs()).toBe(2);
		});

		test("4.3 Azure Responses: the copy below fetchWithRetry carries the new api-key, and only api-key changes", async () => {
			const model = await configured("azure-openai-responses", { headers: { "X-Literal": source.token(1) } });
			atFetchWithRetry(sendFirstTwice(() => expire()));
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				headers: { "X-Caller": source.token(1) },
				fetch: observer(sent, () => responses(), "api-key"),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => request.credential)).toEqual([source.token(1), source.token(2)]);
			expect(source.runs()).toBe(2);
			const [first, second] = sent;
			expect(second.headers.map(([name]) => name)).toEqual(first.headers.map(([name]) => name));
			expect(
				second.headers.filter(([name, value]) => headerValue(first, name) !== value).map(([name]) => name),
			).toEqual(["api-key"]);
			expect([headerValue(second, "x-literal"), headerValue(second, "x-caller")]).toEqual([
				source.token(1),
				source.token(1),
			]);
		});

		test("4.2 Responses WebSocket: a later attempt of the call resolves its handshake key and reuses the connection only while the prepared headers match", async () => {
			const wire = endpoint();
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				// The catalog grants Responses WebSockets per provider: `openai` has them.
				const model = await configured("openai-responses", {
					provider: "openai",
					baseUrl: `http://127.0.0.1:${wire.server.port}/v1`,
				});
				await withAuth(registry.resolver(model), async (apiKey, rereadApiKey) => {
					const sendCredential = {
						source: piUtils.createSendCredentialSource({ admitted: apiKey, reread: rereadApiKey })!,
						derive: (key: string) => ({ apiKey: key, patch: {} }),
					};
					// One call's attempts share its credential, as the thinking-loop retry re-enters the provider.
					const options = {
						apiKey,
						sendCredential,
						preferWebsockets: true,
						sessionId: "stack-websocket",
						providerSessionState,
					};
					for (const aged of [false, false, true]) {
						if (aged) expire();
						const result = await stream(model, context, options).result();
						expect(result.stopReason).toBe("stop");
					}
				});

				expect(wire.upgrades.map(upgrade => upgrade.headers.get("authorization"))).toEqual(
					[1, 2].map(n => `Bearer ${source.token(n)}`),
				);
				expect(wire.requests.map(request => request.connection)).toEqual([1, 1, 2]);
				expect(wire.httpRequests).toHaveLength(0);
				expect(source.runs()).toBe(2);
			} finally {
				for (const state of providerSessionState.values()) state.close();
				await wire.server.stop(true);
			}
		});

		for (const [row, api, at, answer, credentialHeader] of [
			["4.1 Completions", "openai-completions", atCompression, okChatCompletionStream, undefined],
			["4.2 Responses POST", "openai-responses", atCompression, responses, undefined],
			["4.3 Azure Responses", "azure-openai-responses", atFetchWithRetry, responses, "api-key"],
		] as const) {
			test(`C6 ${row} without the setting: both copies carry the first key with one resolution`, async () => {
				const counts = counted(await configured(api, { limited: false, authHeader: true }));
				at(sendFirstTwice(() => expire()));
				const sent: Sent[] = [];
				const result = await streamSimple(counts.model, context, {
					apiKey: counts.resolver,
					preferWebsockets: false,
					fetch: observer(sent, () => answer(), credentialHeader),
				}).result();

				expect(result.stopReason).toBe("stop");
				expect(sent.map(request => request.credential)).toEqual([source.token(1), source.token(1)]);
				expect(source.runs()).toBe(1);
				expect(counts.resolver).toHaveBeenCalledTimes(1);
				expect(counts.resolveHeaders).toHaveBeenCalledTimes(1);
			});
		}

		test("C6 4.2 Responses resume poll without the setting: every poll carries the first key with one resolution", async () => {
			const counts = counted(await configured("openai-responses", { limited: false, authHeader: true }));
			const model = {
				...counts.model,
				compat: { ...(counts.model as Model<"openai-responses">).compat, storeResponses: true },
			} as Model<"openai-responses">;
			atCopilotFallback(
				sendFirstTwice(
					() => expire(),
					init => (init?.method ?? "GET") === "GET",
				),
			);
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey: counts.resolver,
				preferWebsockets: false,
				storeResponses: true,
				providerRetryWait: async () => {},
				fetch: observer(sent, index =>
					index === 1
						? droppedReasoningStream("response-poll")
						: index === 2
							? Response.json({ id: "response-poll", status: "in_progress" })
							: completedPoll("response-poll"),
				),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(sent.map(request => request.credential)).toEqual([1, 1, 1].map(n => source.token(n)));
			expect(source.runs()).toBe(1);
			expect(counts.resolver).toHaveBeenCalledTimes(1);
			expect(counts.resolveHeaders).toHaveBeenCalledTimes(1);
		});

		test("C6 4.2 Responses WebSocket without the setting: every attempt reuses the first handshake's key", async () => {
			const wire = endpoint();
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const counts = counted(
					await configured("openai-responses", {
						provider: "openai",
						baseUrl: `http://127.0.0.1:${wire.server.port}/v1`,
						limited: false,
						authHeader: true,
					}),
				);
				await withAuth(counts.resolver, async (apiKey, rereadApiKey) => {
					expect(rereadApiKey).toBeUndefined();
					const options = { apiKey, preferWebsockets: true, sessionId: "stack-websocket", providerSessionState };
					for (const aged of [false, false, true]) {
						if (aged) expire();
						const result = await stream(counts.model, context, options).result();
						expect(result.stopReason).toBe("stop");
					}
				});

				expect(wire.upgrades.map(upgrade => upgrade.headers.get("authorization"))).toEqual([
					`Bearer ${source.token(1)}`,
				]);
				expect(wire.requests.map(request => request.connection)).toEqual([1, 1, 1]);
				expect(source.runs()).toBe(1);
				expect(counts.resolver).toHaveBeenCalledTimes(1);
				expect(counts.resolveHeaders).toHaveBeenCalledTimes(3);
			} finally {
				for (const state of providerSessionState.values()) state.close();
				await wire.server.stop(true);
			}
		});
	});

	describe("C2/C3: wrapper fallbacks send again below their own fields", () => {
		const cliIntegrationId = COPILOT_CAPI_IDENTITY_HEADERS["Copilot-Integration-Id"];

		/** A Copilot chat request whose first answer, after 3 s, is a client-identity denial. */
		async function identityFallback(model: Model<Api>, apiKey: ApiKeyResolver) {
			const sent: Sent[] = [];
			const result = await streamSimple(model, context, {
				apiKey,
				fetch: observer(sent, index => {
					if (index > 1) return okChatCompletionStream();
					expire();
					return Response.json({ error: { message: "integration not allowed" } }, { status: 403 });
				}),
			}).result();
			expect(result.stopReason).toBe("stop");
			return sent.map(request => [request.credential, headerValue(request, "Copilot-Integration-Id")]);
		}

		/** A compressed Copilot Responses request whose first answer, after 3 s, rejects the encoding. */
		async function compressionFallback(model: Model<Api>, apiKey: ApiKeyResolver) {
			const large: Context = { messages: [{ role: "user", content: "x".repeat(4096), timestamp: 0 }] };
			const sent: Sent[] = [];
			const result = await streamSimple(model, large, {
				apiKey,
				preferWebsockets: false,
				fetch: observer(sent, index => {
					if (index > 1) return responses();
					expire();
					return Response.json({ error: { message: "invalid_request_body" } }, { status: 400 });
				}),
			}).result();
			expect(result.stopReason).toBe("stop");
			return sent.map(request => [request.credential, headerValue(request, "Content-Encoding")]);
		}

		const copilot = { provider: "github-copilot", baseUrl: "https://api.individual.githubcopilot.com" };

		test("C2 GitHub Copilot identity fallback after 3 s sends the new key with the fallback's own Copilot-Integration-Id", async () => {
			const model = await configured("openai-completions", copilot);
			expect(await identityFallback(model, registry.resolver(model))).toEqual([
				[source.token(1), COPILOT_CHAT_INTEGRATION_ID],
				[source.token(2), cliIntegrationId],
			]);
			expect(source.runs()).toBe(2);
		});

		test("C6 C2 without the setting: the identity fallback keeps the first key with one resolution", async () => {
			const counts = counted(
				await configured("openai-completions", { ...copilot, limited: false, authHeader: true }),
			);
			expect(await identityFallback(counts.model, counts.resolver)).toEqual([
				[source.token(1), COPILOT_CHAT_INTEGRATION_ID],
				[source.token(1), cliIntegrationId],
			]);
			expect(source.runs()).toBe(1);
			expect(counts.resolver).toHaveBeenCalledTimes(1);
			expect(counts.resolveHeaders).toHaveBeenCalledTimes(1);
		});

		test("C3 compression rejection after 3 s resends uncompressed with the new key", async () => {
			const model = await configured("openai-responses", copilot);
			expect(await compressionFallback(model, registry.resolver(model))).toEqual([
				[source.token(1), "zstd"],
				[source.token(2), undefined],
			]);
			expect(source.runs()).toBe(2);
		});

		test("C6 C3 without the setting: the uncompressed resend keeps the first key with one resolution", async () => {
			const counts = counted(await configured("openai-responses", { ...copilot, limited: false, authHeader: true }));
			expect(await compressionFallback(counts.model, counts.resolver)).toEqual([
				[source.token(1), "zstd"],
				[source.token(1), undefined],
			]);
			expect(source.runs()).toBe(1);
			expect(counts.resolver).toHaveBeenCalledTimes(1);
			expect(counts.resolveHeaders).toHaveBeenCalledTimes(1);
		});
	});

	describe("C9: a credential preparation failure at a later send ends the call at each named catch", () => {
		for (const api of ["openai-completions", "openai-responses"] as const) {
			const row = api === "openai-completions" ? "Completions" : "Responses";
			const answer = () => (api === "openai-completions" ? okChatCompletionStream() : responses());
			test(`${row} request fallbacks: a marked failure that names a strict-tools rejection is not resent without strict tools; an unmarked rejection still is`, async () => {
				const model = strictModel(api);
				const tooled: Context = { ...context, tools: [echoTool] };
				const seam = sendFirstTwice(() => {});
				atCompression(seam);
				const markedSent: Sent[] = [];
				const failed = await streamSimple(model, tooled, {
					apiKey: resolverFailingOn(
						() => true,
						() =>
							Object.assign(new Error("422 wrong_api_format: invalid schema for function 'echo'"), {
								status: 422,
							}),
					),
					preferWebsockets: false,
					fetch: observer(markedSent, answer),
				}).result();

				expect(failed.stopReason).toBe("error");
				expect(carriesCredentialFailure(failed)).toBe(true);
				expect(markedSent).toHaveLength(1);
				expect(seam.bodies.length).toBeGreaterThan(0);
				expect(seam.bodies.map(strictFlags)).toEqual(seam.bodies.map(() => [true]));

				seam.rearm();
				const unmarkedSent: Sent[] = [];
				const recovered = await streamSimple(model, tooled, {
					apiKey: resolverFailingOn(
						() => false,
						() => new Error("unused"),
					),
					preferWebsockets: false,
					fetch: observer(unmarkedSent, index =>
						index === 2
							? Response.json(
									{
										error: {
											message: "Invalid schema for function 'echo'",
											type: "invalid_request_error",
											code: "wrong_api_format",
										},
									},
									{ status: 422 },
								)
							: answer(),
					),
				}).result();

				expect(recovered.stopReason).toBe("stop");
				expect(seam.bodies.map(strictFlags)).toEqual([[true], expect.not.arrayContaining([true])]);
				expect(unmarkedSent).toHaveLength(3);
			});
		}

		test("Completions send: a marked failure that names a refused connection keeps its own text instead of naming the provider host; an unmarked refusal still names it", async () => {
			const model = strictModel("openai-completions");
			const refused = () =>
				Object.assign(new Error("key vault: connect ECONNREFUSED 127.0.0.1:8200"), { code: "ECONNREFUSED" });
			atCompression(sendFirstTwice(() => {}));
			const failed = await streamSimple(model, context, {
				apiKey: resolverFailingOn(() => true, refused),
				fetch: observer([], () => okChatCompletionStream()),
			}).result();

			expect(carriesCredentialFailure(failed)).toBe(true);
			expect(failed.errorMessage).toContain("key vault: connect ECONNREFUSED 127.0.0.1:8200");

			const rejected = await streamSimple(model, context, {
				apiKey: resolverFailingOn(() => false, refused),
				maxHttpAttempts: 1,
				fetch: async () => {
					throw refused();
				},
			}).result();

			expect(carriesCredentialFailure(rejected)).toBe(false);
			expect(rejected.errorMessage).toContain("api.openai.com");
		});

		test("Responses transient retry: a marked metadata-read failure that names a truncation is not reopened; an unmarked truncated stream still is", async () => {
			const markedSent: Sent[] = [];
			const failed = await streamSimple(OPENROUTER_RESPONSES_MODEL, context, {
				apiKey: resolverFailingOn(
					resolution => resolution === 2,
					() => new Error("key command output truncated"),
				),
				preferWebsockets: false,
				providerRetryWait: async () => {},
				fetch: observer(markedSent, index => (index === 1 ? emptyResponses() : responses())),
			}).result();

			expect(failed.stopReason).toBe("error");
			expect(carriesCredentialFailure(failed)).toBe(true);
			expect(markedSent.map(request => request.method)).toEqual(["POST"]);

			const unmarkedSent: Sent[] = [];
			const recovered = await streamSimple(OPENROUTER_RESPONSES_MODEL, context, {
				apiKey: resolverFailingOn(
					() => false,
					() => new Error("unused"),
				),
				preferWebsockets: false,
				providerRetryWait: async () => {},
				fetch: observer(unmarkedSent, index =>
					index === 1 ? failingResponsesStream("stream truncated mid-frame") : responses(),
				),
			}).result();

			expect(recovered.stopReason).toBe("stop");
			expect(unmarkedSent.map(request => request.method)).toEqual(["POST", "POST"]);
		});

		test("OpenRouter generation metadata: a marked read failure fails the call; an unmarked one is swallowed and the empty stop is replayed", async () => {
			const markedSent: Sent[] = [];
			const failed = await streamSimple(OPENROUTER_RESPONSES_MODEL, context, {
				apiKey: resolverFailingOn(
					resolution => resolution === 2,
					() => new Error("key command exited with status 1"),
				),
				preferWebsockets: false,
				providerRetryWait: async () => {},
				fetch: observer(markedSent, index => (index === 1 ? emptyResponses() : responses())),
			}).result();

			expect(failed.stopReason).toBe("error");
			expect(carriesCredentialFailure(failed)).toBe(true);
			expect(failed.errorMessage).toContain("key command exited with status 1");
			expect(markedSent.map(request => request.method)).toEqual(["POST"]);

			const unmarkedSent: Sent[] = [];
			const recovered = await streamSimple(OPENROUTER_RESPONSES_MODEL, context, {
				apiKey: resolverFailingOn(
					() => false,
					() => new Error("unused"),
				),
				preferWebsockets: false,
				providerRetryWait: async () => {},
				fetch: observer(unmarkedSent, (index, request) => {
					if (request.method === "GET") throw new TypeError("fetch failed");
					return index === 1 ? emptyResponses() : responses();
				}),
			}).result();

			expect(recovered.stopReason).toBe("stop");
			expect(unmarkedSent.map(request => request.method)).toEqual(["POST", "GET", "POST"]);
		});

		test("Responses resume poll: a marked poll-preparation failure fails the call instead of polling again; an unmarked poll failure still polls again", async () => {
			const bundled = getBundledModel("openai", "gpt-4o-mini") as Model<"openai-responses">;
			const model = { ...bundled, compat: { ...bundled.compat, storeResponses: true } };
			const markedSent: Sent[] = [];
			const failed = await streamSimple(model, context, {
				apiKey: resolverFailingOn(
					resolution => resolution === 2,
					() => new Error("key command timed out"),
				),
				preferWebsockets: false,
				storeResponses: true,
				providerRetryWait: async () => {},
				fetch: observer(markedSent, index =>
					index === 1 ? droppedReasoningStream("response-poll") : completedPoll("response-poll"),
				),
			}).result();

			expect(failed.stopReason).toBe("error");
			expect(carriesCredentialFailure(failed)).toBe(true);
			expect(markedSent.map(request => request.method)).toEqual(["POST"]);

			const unmarkedSent: Sent[] = [];
			const recovered = await streamSimple(model, context, {
				apiKey: resolverFailingOn(
					() => false,
					() => new Error("unused"),
				),
				preferWebsockets: false,
				storeResponses: true,
				providerRetryWait: async () => {},
				fetch: observer(unmarkedSent, index => {
					if (index === 1) return droppedReasoningStream("response-poll");
					if (index === 2) throw new TypeError("fetch failed");
					return completedPoll("response-poll");
				}),
			}).result();

			expect(recovered.stopReason).toBe("stop");
			expect(unmarkedSent.map(request => request.method)).toEqual(["POST", "GET", "GET"]);
		});

		test("Responses WebSocket connect: a marked handshake-preparation failure fails the call without an SSE fallback; an unmarked upgrade rejection still falls back", async () => {
			const wire = endpoint();
			const rejecting = endpoint(undefined, { rejectUpgrade: () => new Response("no websocket", { status: 404 }) });
			try {
				const model = { ...strictModel("openai-responses"), baseUrl: `http://127.0.0.1:${wire.server.port}/v1` };
				const resolver = resolverFailingOn(
					resolution => resolution === 2,
					() => new Error("key command timed out"),
				);
				const failed = await withAuth(resolver, async (apiKey, rereadApiKey) => {
					// One call's attempts share its credential, as the thinking-loop retry re-enters the provider.
					const options = {
						apiKey,
						preferWebsockets: true,
						sendCredential: {
							source: piUtils.createSendCredentialSource({ admitted: apiKey, reread: rereadApiKey })!,
							derive: (key: string) => ({ apiKey: key, patch: {} }),
						},
					};
					expect((await stream(model, context, options).result()).stopReason).toBe("stop");
					return stream(model, context, options).result();
				});

				expect(failed.stopReason).toBe("error");
				expect(carriesCredentialFailure(failed)).toBe(true);
				expect(wire.upgrades).toHaveLength(1);
				expect(wire.httpRequests).toHaveLength(0);

				const fallback = await streamSimple(
					{ ...model, baseUrl: `http://127.0.0.1:${rejecting.server.port}/v1` },
					context,
					{
						apiKey: resolverFailingOn(
							() => false,
							() => new Error("unused"),
						),
						preferWebsockets: true,
					},
				).result();

				expect(fallback.stopReason).toBe("stop");
				expect(rejecting.upgrades).toHaveLength(1);
				expect(rejecting.httpRequests).toHaveLength(1);
			} finally {
				await wire.server.stop(true);
				await rejecting.server.stop(true);
			}
		});
	});
});
