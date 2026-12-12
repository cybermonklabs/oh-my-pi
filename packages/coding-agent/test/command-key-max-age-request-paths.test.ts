/**
 * Every request path that sends a models.yml provider key, driven with an
 * age-limited `!command` key (`apiKeyMaxAgeSeconds: 2`) and fake clocks.
 *
 * Each row starts with one run of the key command at 0 s (`key-1`). Where the
 * path resolves headers, that resolution takes 3 s of monotonic time and makes
 * the command print `key-2` before it returns; the request must then carry
 * `key-2`, the output of a run that started after the headers, and the command
 * must have run exactly once more. Where the path resolves no headers, the 3 s
 * pass before the request.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as http2 from "node:http2";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { TLSSocket } from "node:tls";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, agentLoop } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";
import { type ChoiceQuestion, completeSimple, streamSimple } from "@oh-my-pi/pi-ai";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { resolvedApiKeyBearer } from "@oh-my-pi/pi-ai/auth-retry";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import * as codexAttestation from "@oh-my-pi/pi-ai/providers/openai-codex-attestation";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import type { Api, Context, FetchImpl, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as proxy from "@oh-my-pi/pi-ai/utils/proxy";
import { submitVideo } from "@oh-my-pi/pi-ai/video";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery";
import {
	AgentServerMessageSchema,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
	TurnEndedUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as configValues from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { createAutoLearnCaptureRunner } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	getProviderSemaphore,
	wrapStreamFnWithProviderConcurrency,
} from "@oh-my-pi/pi-coding-agent/task/provider-concurrency";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import { searchCodex } from "@oh-my-pi/pi-coding-agent/web/search/providers/codex";
import { resetExaSearchThrottleForTest, searchExa } from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import { GeminiProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/gemini";
import { searchOpenAIResponses } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import { searchOpenRouterGrounded } from "@oh-my-pi/pi-coding-agent/web/search/providers/openrouter";
import { searchTinyFish } from "@oh-my-pi/pi-coding-agent/web/search/providers/tinyfish";
import { searchXAI } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import { searchZai } from "@oh-my-pi/pi-coding-agent/web/search/providers/zai";
import { cfgExaSearchDelayMs } from "@oh-my-pi/pi-coding-agent/web/settings";
import { embed as embedMemories } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { callRemoteLlm } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { type KeySource, keySource, sentCredential, sentCredentialCopies, useFakeClocks } from "./helpers/command-key";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { rejectionOf } from "./helpers/rejection";

/** Server-sent events; an event with a string `type` also gets an `event:` line. */
function sse(events: readonly Record<string, unknown>[]): Response {
	const frames = events.map(event =>
		typeof event.type === "string"
			? `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
			: `data: ${JSON.stringify(event)}\n\n`,
	);
	return new Response(frames.join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** Minimal successful chat-completions SSE stream for the openai-completions provider. */
function okChatCompletionStream(): Response {
	const chunks = [
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		}),
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		}),
		"[DONE]",
	];
	return new Response(chunks.map(c => `data: ${c}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

/** A V2 compaction stream: the one compaction output item, then the completed response. */
function compactionV2Stream(): Response {
	return sse([
		{ type: "response.output_item.done", output_index: 0, item: { type: "compaction", encrypted_content: "enc" } },
		{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	]);
}

/** `/models` lists one model; every other discovery probe (`/props`, LiteLLM metadata routes) is absent. */
function discoveryResponse(url: string): Response {
	if (new URL(url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "found-model" }] });
	return new Response("not found", { status: 404 });
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const IMAGES_RESPONSE = { data: [{ b64_json: PNG }] };
const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};
const TYPESAFE_ANSWER = {
	model: "acme-judge",
	answers: { level: { type: "choice", choice: "high", probabilities: { low: 0.1, high: 0.9 }, confidence: 0.8 } },
	usage: { input_tokens: 8, output_tokens: 2 },
};
const CONTEXT: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const NOTE_TOOL: AgentTool = {
	name: "note",
	label: "note",
	description: "Remember a fact",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "noted" }] }),
};

const CHAT_MODELS = [{ id: "acme-model", name: "acme-model" }];
const COMPLETIONS = { api: "openai-completions", models: CHAT_MODELS };
/** Clock moves before the two requests of a path with no header resolution: one at 1 s, one at 3 s. */
const REQUEST_DELAYS_MS = [1_000, 2_000];

function runnerModels(id: string, api: string, kind: string): { models: Record<string, string>[] } {
	return { models: [{ id, name: id, api, kind }] };
}

function compactionPreparation(remoteStreamingV2Enabled: boolean): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled },
	};
}

async function drain(stream: AssistantMessageEventStream): Promise<void> {
	for await (const _event of stream) {
		// drain
	}
	await stream.result();
}

type Providers = Record<string, Record<string, unknown>>;
type Responder = (url: string, init: RequestInit | undefined) => Response;

interface RequestPathContext {
	readonly authStorage: AuthStorage;
	/** Credential each recorded upstream request carried, in order. */
	readonly sent: string[];
	readonly key: KeySource;
	/** A models.yml provider entry whose `apiKey` is the age-limited key command. */
	provider(fields: Record<string, unknown>): Record<string, unknown>;
	/** A registry over `providers` whose key command has already run once, at 0 s. */
	registry(providers: Providers, fetch?: FetchImpl): Promise<ModelRegistry>;
	model(registry: ModelRegistry, provider: string, id: string): Model<Api>;
	/** Move the fake monotonic clock forward; the fake wall clock stays still. */
	advance(ms: number): void;
	/** Move the monotonic clock 3 s, past the 2 s limit, and make the key command print `key-2`. */
	passLimit(): void;
	/** From here on the command prints each token as `format` renders it (a JSON credential), `key-1` at once. */
	keyFormat(format: (token: string) => string): void;
	/** The first slow step of a row (a header resolution, a hook, a retry wait) is {@link passLimit}; later ones are instant. */
	slowStep(): void;
	/** Every wait the path takes through `wait` returns at once; the first is the row's {@link slowStep}. */
	slowRetryWait(wait: "scheduler.wait" | "Bun.sleep"): void;
	/** `model` whose header resolution takes 3 s and makes the command print `key-2` before it returns. */
	slowHeaders<TApi extends Api>(model: Model<TApi>): Model<TApi>;
	/** The same 3 s header step on the registry method the path calls. */
	slowRegistryHeaders(registry: ModelRegistry, method: "resolveModelHeaders" | "getProviderHeaders"): void;
	/** The same 3 s header step on the config-header resolution configured discovery runs first. */
	slowConfigHeaders(): void;
	/**
	 * `model` whose header step resolves its headers first (a header set to the key's command among
	 * them) and then takes 3 s more, as a slower header after it would, making the command print `key-2`.
	 */
	slowAfterHeaders<TApi extends Api>(model: Model<TApi>): Model<TApi>;
	/**
	 * The same late 3 s on `registry.resolveModelHeaders`, for its resolutions inside an attempt: those after a
	 * request read its key ({@link afterKeyRead}).
	 */
	slowAfterRegistryHeaders(registry: ModelRegistry): void;
	/**
	 * Spy on `registry`'s key read (`getApiKeyWithCredentialForProvider`, which `registry.resolver` calls):
	 * the returned function says whether a request has read its key, so the attempt that follows has begun.
	 */
	afterKeyRead(registry: ModelRegistry): () => boolean;
	/** Fetch that records the credential of each request `record` accepts and answers with `respond`. */
	fetch(respond: Responder, record?: (url: string) => boolean): FetchImpl;
	/** {@link fetch} that records every copy of the key each request carried (`sentCredentialCopies`), not only the first. */
	fetchEveryCopy(respond: Responder): FetchImpl;
}

interface RequestPathRow {
	id: string;
	/** The request path the row drives: function and file. */
	path: string;
	run?: (ctx: RequestPathContext) => Promise<void>;
	/** Why a listed path has no row. */
	reason?: string;
	/** What the recorded requests must carry; defaults to `["key-2"]`. */
	expected?: string[];
	/** How many times the key command runs in all; defaults to 2. */
	runs?: number;
}

function createContext(tempDir: string, authStorage: AuthStorage): RequestPathContext {
	const clocks = useFakeClocks();
	const key = keySource(tempDir);

	const sent: string[] = [];
	const advance = (ms: number): void => {
		clocks.monotonicMs += ms;
	};
	let format = (token: string): string => token;
	const passLimit = (): void => {
		advance(3_000);
		key.emit(format("key-2"));
	};
	let slowStepTaken = false;
	const slowStep = (): void => {
		if (slowStepTaken) return;
		slowStepTaken = true;
		passLimit();
	};

	return {
		authStorage,
		sent,
		key,
		provider: fields => ({
			baseUrl: "https://acme.example.com/v1",
			apiKey: `!${key.command}`,
			apiKeyMaxAgeSeconds: 2,
			...fields,
		}),
		async registry(providers, fetch) {
			const modelsPath = path.join(tempDir, "models.json");
			await Bun.write(modelsPath, JSON.stringify({ providers }));
			const registry = new ModelRegistry(authStorage, modelsPath, {
				fetch,
				cacheDbPath: path.join(tempDir, "models.db"),
			});
			const error = registry.getError();
			if (error) throw error;
			for (const provider in providers) await registry.getApiKeyForProvider(provider);
			return registry;
		},
		model(registry, provider, id) {
			const model = registry.find(provider, id);
			if (!model) throw new Error(`Expected ${provider}/${id}`);
			return model;
		},
		advance,
		passLimit,
		keyFormat(next) {
			format = next;
			key.emit(next("key-1"));
		},
		slowStep,
		slowRetryWait(wait) {
			if (wait === "Bun.sleep") spyOn(Bun, "sleep").mockImplementation(async () => slowStep());
			else spyOn(scheduler, "wait").mockImplementation(async () => slowStep());
		},
		slowHeaders: model => ({
			...model,
			resolveHeaders: async signal => {
				slowStep();
				return model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			},
		}),
		slowAfterHeaders: model => ({
			...model,
			resolveHeaders: async signal => {
				const headers = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
				slowStep();
				return headers;
			},
		}),
		slowAfterRegistryHeaders(registry) {
			const keyRead = this.afterKeyRead(registry);
			const resolve = registry.resolveModelHeaders.bind(registry);
			spyOn(registry, "resolveModelHeaders").mockImplementation(async (model, signal) => {
				const headers = await resolve(model, signal);
				if (keyRead()) slowStep();
				return headers;
			});
		},
		afterKeyRead(registry) {
			let read = false;
			const resolve = registry.getApiKeyWithCredentialForProvider.bind(registry);
			spyOn(registry, "getApiKeyWithCredentialForProvider").mockImplementation(
				async (provider, sessionId, options) => {
					const resolved = await resolve(provider, sessionId, options);
					read = true;
					return resolved;
				},
			);
			return () => read;
		},
		slowRegistryHeaders(registry, method) {
			if (method === "resolveModelHeaders") {
				const resolve = registry.resolveModelHeaders.bind(registry);
				spyOn(registry, "resolveModelHeaders").mockImplementation(async (model, signal) => {
					slowStep();
					return resolve(model, signal);
				});
				return;
			}
			const resolve = registry.getProviderHeaders.bind(registry);
			spyOn(registry, "getProviderHeaders").mockImplementation(async provider => {
				slowStep();
				return resolve(provider);
			});
		},
		slowConfigHeaders() {
			const resolve = configValues.resolveConfigHeaders;
			spyOn(configValues, "resolveConfigHeaders").mockImplementation(async (headers, signal) => {
				slowStep();
				return resolve(headers, signal);
			});
		},
		fetch:
			(respond, record = () => true) =>
			async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (record(url)) sent.push(sentCredential(input, init));
				return respond(url, init);
			},
		fetchEveryCopy: respond => async (input, init) => {
			sent.push(...sentCredentialCopies(input, init));
			return respond(input instanceof Request ? input.url : String(input), init);
		},
	};
}

/** One request through the auth gateway's routes, the way `omp auth-gateway stdio` serves its own models. */
async function routeThroughGateway(
	ctx: RequestPathContext,
	model: Model<Api>,
	pathname: string,
	body: Record<string, unknown>,
	fetch: FetchImpl,
): Promise<void> {
	const router = createAuthGatewayRouter({ storage: ctx.authStorage, resolveModel: () => model, fetch });
	try {
		const response = await router.route(
			new Request(`http://gateway.test${pathname}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
			"test",
		);
		await response.arrayBuffer();
	} finally {
		router.close();
	}
}

/** Answers the first request 429 with `Retry-After: 3`, then every later one with `ok()`. */
function rateLimitedOnce(ok: () => Response): Responder {
	let limited = false;
	return () => {
		if (limited) return ok();
		limited = true;
		return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
	};
}

/** Answers the first request 401 after the key command starts printing `key-2`, then every later one with `ok()`. */
function unauthorizedOnce(ctx: RequestPathContext, ok: () => Response): Responder {
	let rejected = false;
	return () => {
		if (rejected) return ok();
		rejected = true;
		ctx.key.emit("key-2");
		return Response.json({ error: { message: "invalid token" } }, { status: 401 });
	};
}

/** Answers every request 401. */
function unauthorized(): Response {
	return Response.json({ error: { message: "invalid token" } }, { status: 401 });
}

/** A custom `streamSimple` (an extension's provider) that records the `apiKey` each request hands it and answers "ok". */
function recordingCustomStream(sent: string[]): NonNullable<ProviderConfigInput["streamSimple"]> {
	return (model, _context, options) => {
		sent.push(typeof options?.apiKey === "string" ? options.apiKey : "");
		const stream = new AssistantMessageEventStream();
		const message = {
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 0,
			content: [{ type: "text" as const, text: "ok" }],
			stopReason: "stop" as const,
		};
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
		return stream;
	};
}

/** One page of the Gemini models list: model `models/acme-gemini-<page>`, and a token for the next page unless `last`. */
function geminiModelsPage(page: number, last: boolean): Response {
	return Response.json({
		models: [
			{
				name: `models/acme-gemini-${page}`,
				displayName: `Acme Gemini ${page}`,
				supportedGenerationMethods: ["generateContent"],
				inputTokenLimit: 32_768,
				outputTokenLimit: 8_192,
			},
		],
		...(last ? {} : { nextPageToken: `page-${page + 1}` }),
	});
}

/** The Responses events, as WebSocket frames, of one response that answers "ok". */
function responsesTextEvents(id: string): Record<string, unknown>[] {
	const item = {
		type: "message",
		id: `msg_${id}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				output: [item],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
}

/** A WebSocket endpoint that records each handshake's credential and answers each frame on connection `n` with `reply(n)`. */
function webSocketEndpoint(ctx: RequestPathContext, reply: (connection: number) => readonly Record<string, unknown>[]) {
	let connections = 0;
	return Bun.serve<{ connection: number }>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			ctx.sent.push(sentCredential(request));
			if (server.upgrade(request, { data: { connection: ++connections } })) return undefined;
			return new Response("expected a WebSocket upgrade", { status: 400 });
		},
		websocket: {
			message(socket) {
				for (const event of reply(socket.data.connection)) socket.send(JSON.stringify(event));
			},
		},
	});
}

/** A Connect frame of one Cursor interaction update: a text delta, or the end of the turn without `text`. */
function cursorUpdateFrame(text?: string): Buffer {
	const update = create(InteractionUpdateSchema, {
		message:
			text === undefined
				? { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) }
				: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
	});
	const data = toBinary(
		AgentServerMessageSchema,
		create(AgentServerMessageSchema, { message: { case: "interactionUpdate", value: update } }),
	);
	const frame = Buffer.alloc(5 + data.length);
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

/** A Cursor model at `baseUrl`, built here because models.yml cannot declare the cursor-agent api. */
function cursorModel(baseUrl: string): Model<"cursor-agent"> {
	return buildModel({
		id: "acme-model",
		name: "acme-model",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1,
		maxTokens: 1,
	});
}

/** A Cursor HTTP/2 (h2c) endpoint that records each run request's credential and answers one clean turn. */
async function cursorHttp2Endpoint(ctx: RequestPathContext): Promise<{ url: string; stop(): Promise<void> }> {
	const server = http2.createServer();
	const sessions = new Set<http2.ServerHttp2Session>();
	server.on("session", session => {
		sessions.add(session);
		session.on("close", () => sessions.delete(session));
	});
	server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
		ctx.sent.push(String(headers.authorization ?? "").replace(/^Bearer /, ""));
		stream.on("data", () => {});
		stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		stream.write(cursorUpdateFrame("ok"));
		stream.write(cursorUpdateFrame());
		stream.end();
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected the Cursor endpoint on a TCP port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		async stop() {
			for (const session of sessions) session.destroy();
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			await closed.promise;
		},
	};
}

/**
 * A Cursor HTTP/1 endpoint (RunSSE plus BidiAppend) that records the credential of every request and
 * answers the turn on the RunSSE stream once the run request's BidiAppend arrives.
 */
function cursorHttp1Endpoint(ctx: RequestPathContext) {
	const runStream = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
	let answered = false;
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			ctx.sent.push(sentCredential(request));
			await request.arrayBuffer();
			if (new URL(request.url).pathname === "/agent.v1.AgentService/RunSSE") {
				return new Response(
					new ReadableStream<Uint8Array>({ start: controller => runStream.resolve(controller) }),
					{
						headers: { "content-type": "application/connect+proto" },
					},
				);
			}
			if (!answered) {
				answered = true;
				const controller = await runStream.promise;
				controller.enqueue(cursorUpdateFrame("ok"));
				controller.enqueue(cursorUpdateFrame());
				controller.close();
			}
			return new Response(null, { headers: { "content-type": "application/proto" } });
		},
	});
}

const REQUEST_PATHS: RequestPathRow[] = [
	{
		id: "I1",
		path: "agentLoop (agent/src/agent-loop.ts) seeds the key, then wrapStreamFnWithProviderConcurrency (task/provider-concurrency.ts) holds the request 3 s for its slot before streamSimple",
		async run(ctx) {
			const settings = Settings.isolated({ "providers.ollama-cloud.maxConcurrency": 1 });
			const registry = await ctx.registry({ "ollama-cloud": ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "ollama-cloud", "acme-model");
			const semaphore = getProviderSemaphore(settings, "ollama-cloud");
			if (!semaphore) throw new Error("Expected an ollama-cloud semaphore");
			const held = new AssistantMessageEventStream();
			await wrapStreamFnWithProviderConcurrency(settings, () => held)(model, { messages: [] });
			const waiting = Promise.withResolvers<void>();
			const acquire = semaphore.acquire.bind(semaphore);
			spyOn(semaphore, "acquire").mockImplementation(signal => {
				waiting.resolve();
				return acquire(signal);
			});
			const loop = agentLoop(
				[{ role: "user", content: "hi", timestamp: 0 }],
				{ systemPrompt: ["s"], messages: [], tools: [] },
				{
					model,
					convertToLlm,
					getApiKey: target => registry.resolver(target),
					fetch: ctx.fetch(okChatCompletionStream),
					maxTokens: 16,
				},
				undefined,
				wrapStreamFnWithProviderConcurrency(settings, streamSimple),
			);
			try {
				await waiting.promise;
				ctx.passLimit();
			} finally {
				held.end();
			}
			await loop.result();
		},
	},
	{
		id: "I2a",
		path: "streamSimple (ai/src/stream.ts) with registry.resolver(model): key read, then headers",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			await drain(
				streamSimple(ctx.slowHeaders(model), CONTEXT, {
					apiKey: registry.resolver(model),
					fetch: ctx.fetch(okChatCompletionStream),
					maxTokens: 16,
				}),
			);
		},
	},
	{
		id: "I2b",
		path: "completeSimple (ai/src/stream.ts) with registry.resolver(model)",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			await completeSimple(ctx.slowHeaders(model), CONTEXT, {
				apiKey: registry.resolver(model),
				fetch: ctx.fetch(okChatCompletionStream),
				maxTokens: 16,
			});
		},
	},
	{
		id: "I4",
		path: "compact sendV2 (agent/src/compaction/compaction.ts) to requestCompactionV2Streaming: no header resolution, so the 3 s pass before the request",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.passLimit();
			await compact(compactionPreparation(true), model, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(() =>
					sse([
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { type: "compaction", encrypted_content: "enc" },
						},
						{
							type: "response.completed",
							response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
						},
					]),
				),
			});
		},
	},
	{
		id: "I4b",
		path: "compact sendV2 (agent/src/compaction/compaction.ts) on an Amazon Bedrock OpenAI route: prepareBedrockCompactionRequest (agent/src/compaction/bedrock.ts) resolves the model headers, then requestCompactionV2Streaming sends",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
					api: "openai-responses",
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			await compact(
				compactionPreparation(true),
				ctx.slowHeaders(model),
				registry.resolver(model),
				undefined,
				undefined,
				{
					fetch: ctx.fetch(() =>
						sse([
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "enc" },
							},
							{
								type: "response.completed",
								response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
							},
						]),
					),
				},
			);
		},
	},
	{
		id: "I5",
		path: "compact sendV1 (agent/src/compaction/compaction.ts) to requestOpenAiRemoteCompaction: no header resolution, so the 3 s pass before the request",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					remoteCompaction: { enabled: true, v2StreamingEnabled: false },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.passLimit();
			await compact(compactionPreparation(false), model, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(() => Response.json({ output: [{ type: "compaction", encrypted_content: "enc" }] })),
			});
		},
	},
	{
		id: "I6",
		path: "generateSummary remote endpoint (agent/src/compaction/compaction.ts) to requestRemoteCompaction /chat/completions (compaction/openai.ts)",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			await generateSummary(
				[{ role: "user", content: "long history", timestamp: 1 }],
				ctx.slowHeaders(model),
				16_384,
				registry.resolver(model),
				undefined,
				undefined,
				undefined,
				{
					remoteEndpoint: "https://acme.example.com/v1/chat/completions",
					fetch: ctx.fetch(() => Response.json({ choices: [{ message: { content: "summary" } }] })),
				},
			);
		},
	},
	{
		id: "I7a",
		path: "generateImage openai-images generations: postJson withAuth (ai/src/images/shared.ts), then headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-image", "openai-images", "image")),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			await generateImage(
				ctx.slowHeaders(model),
				{ prompt: "a red circle" },
				{ apiKey: registry.resolver(model), fetch: ctx.fetch(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "I7b",
		path: "generateImage openai-images edits: postMultipart withAuth (ai/src/images/shared.ts), then headers",
		async run(ctx) {
			const registry = await ctx.registry({
				openai: ctx.provider(runnerModels("acme-image", "openai-images", "image")),
			});
			const model = ctx.model(registry, "openai", "acme-image");
			await generateImage(
				ctx.slowHeaders(model),
				{ prompt: "make it blue", inputImages: [{ data: PNG, mimeType: "image/png" }] },
				{ apiKey: registry.resolver(model), fetch: ctx.fetch(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "I7c",
		path: "generateImage google-generative-ai: generateGoogleImage withAuth (ai/src/images/google-generative-ai.ts), then headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-image", "google-generative-ai", "image")),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			await generateImage(
				ctx.slowHeaders(model),
				{ prompt: "a red circle" },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetch(() =>
						Response.json({
							candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }],
						}),
					),
				},
			);
		},
	},
	{
		id: "I7d",
		path: "generateImage openai-responses carrier: generateHostedImage withAuth (ai/src/images/openai-hosted.ts), then carrier headers",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ api: "openai-responses", models: CHAT_MODELS }) });
			const model = ctx.model(registry, "acme", "acme-model");
			await generateImage(
				model,
				{ prompt: "a red circle" },
				{
					apiKey: registry.resolver(model),
					carrier: ctx.slowHeaders(model),
					fetch: ctx.fetch(() => Response.json({ output: [{ type: "image_generation_call", result: PNG }] })),
				},
			);
		},
	},
	{
		id: "I7e",
		path: "generateImage factory-droid-agent: generateFactoryDroidImage withAuth (ai/src/images/factory-droid.ts), then headers; the model comes from the Factory catalog (models.yml cannot declare this api), the key from the models.yml factory-droid provider",
		async run(ctx) {
			const registry = await ctx.registry({ "factory-droid": ctx.provider({}) });
			const entry = factoryDroidRegistry().find(candidate => candidate.spec.id === "gpt-image-2.5-flare");
			if (!entry) throw new Error("Expected the Factory gpt-image-2.5-flare model");
			const model = buildModel(buildFactoryDroidModel(entry));
			await generateImage(
				ctx.slowHeaders(model),
				{ prompt: "a red circle" },
				{ apiKey: registry.resolver(model), fetch: ctx.fetch(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "I8",
		path: "synthesizeSpeech openai-speech: postSpeechRequest withAuth (ai/src/speech/transport.ts), then headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-voice", "openai-speech", "tts")),
			});
			const model = ctx.model(registry, "acme", "acme-voice");
			await synthesizeSpeech(
				ctx.slowHeaders(model),
				{ text: "hello", format: "mp3" },
				{ apiKey: registry.resolver(model), fetch: ctx.fetch(() => new Response(new Uint8Array([1, 2, 3]))) },
			);
		},
	},
	{
		id: "I9a",
		path: "rerank openrouter-rerank: rerankOpenRouter withAuth (ai/src/rerank/openrouter-rerank.ts), then headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-rerank", "openrouter-rerank", "rerank")),
			});
			const model = ctx.model(registry, "acme", "acme-rerank");
			await rerank(
				ctx.slowHeaders(model),
				{ query: "acme", documents: ["alpha", "beta"] },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetch(() => Response.json({ results: [{ index: 0, relevance_score: 0.9 }] })),
				},
			);
		},
	},
	{
		id: "I9b",
		path: "auth gateway POST /v1/rerank (ai/src/auth-gateway/routes/rerank.ts): gateway key read, then rerankOpenRouter headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-rerank", "openrouter-rerank", "rerank")),
			});
			const model = ctx.model(registry, "acme", "acme-rerank");
			await routeThroughGateway(
				ctx,
				ctx.slowHeaders(model),
				"/v1/rerank",
				{ model: "acme/acme-rerank", query: "acme", documents: ["alpha"] },
				ctx.fetch(() => Response.json({ results: [{ index: 0, relevance_score: 0.9 }] })),
			);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "I10a",
		path: "searchOpenAIResponses withAuth (coding-agent/src/web/search/providers/openai.ts), then resolveModelHeaders",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ api: "openai-responses", models: CHAT_MODELS }) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await searchOpenAIResponses({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					Response.json({
						output: [
							{
								type: "web_search_call",
								status: "completed",
								action: {
									type: "search",
									query: "acme",
									sources: [{ url: "https://alpha.example.com", title: "Alpha" }],
								},
							},
							{ type: "message", content: [{ type: "output_text", text: "answer" }] },
						],
					}),
				),
			});
		},
	},
	{
		id: "I10b",
		path: "searchOpenRouterGrounded withAuth (coding-agent/src/web/search/providers/openrouter.ts), then resolveModelHeaders",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await searchOpenRouterGrounded({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					Response.json({ id: "gen-1", model: "acme-model", choices: [{ message: { content: "answer" } }] }),
				),
			});
		},
	},
	{
		id: "I10c",
		path: "searchXAI: requestXAIResponses withAuth (coding-agent/src/web/search/providers/xai.ts), then resolveModelHeaders",
		async run(ctx) {
			const registry = await ctx.registry({ xai: ctx.provider({ api: "openai-responses", models: CHAT_MODELS }) });
			const model = ctx.model(registry, "xai", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await searchXAI({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					Response.json({
						id: "resp-1",
						model: "acme-model",
						output: [{ type: "message", content: [{ type: "output_text", text: "answer" }] }],
					}),
				),
			});
		},
	},
	{
		id: "I10d",
		path: "searchAnthropic withAuth (coding-agent/src/web/search/providers/anthropic.ts), then resolveModelHeaders",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({ api: "anthropic-messages", auth: "apiKey", models: CHAT_MODELS }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await searchAnthropic({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					Response.json({
						id: "msg_acme",
						model: "acme-model",
						content: [{ type: "text", text: "answer" }],
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
				),
			});
		},
	},
	{
		id: "I10e",
		path: "GeminiProvider.search google-generative-ai: searchGemini withAuth (coding-agent/src/web/search/providers/gemini.ts), then resolveModelHeaders",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/v1beta",
					api: "google-generative-ai",
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await new GeminiProvider().search({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() => sse([{ candidates: [{ content: { parts: [{ text: "answer" }] } }] }])),
			});
		},
	},
	{
		id: "I10f",
		path: "searchCodex custom endpoint: transport headers (coding-agent/src/web/search/providers/codex.ts), then withAuth",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({ api: "openai-codex-responses", models: CHAT_MODELS }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await searchCodex({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					sse([
						{
							type: "response.output_item.done",
							item: {
								type: "web_search_call",
								action: { sources: [{ url: "https://alpha.example.com", title: "Alpha" }] },
							},
						},
						{
							type: "response.output_item.done",
							item: { type: "message", content: [{ type: "output_text", text: "answer" }] },
						},
						{ type: "response.completed", response: { id: "resp-1", model: "acme-model" } },
					]),
				),
			});
		},
	},
	{
		id: "I11",
		path: "ChainJudge native judge: #createJudge resolveModelHeaders (coding-agent/src/judgment/index.ts), then NativeJudge withAuth (ai/src/judgment/native.ts) on the global fetch",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com",
					...runnerModels("acme-judge", "typesafe", "judge"),
				}),
			});
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			const fetch = ctx.fetch(() => Response.json(TYPESAFE_ANSWER));
			spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
			const settings = Settings.isolated({ modelRoles: { judge: "acme/acme-judge" } });
			await new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "redesign the scheduler",
				questions: { level: TIER_QUESTION },
			});
		},
	},
	{
		id: "I12",
		path: "createAutoLearnCaptureRunner (coding-agent/src/sdk.ts) freezes the source model's headers, then the capture agent loop reads the key",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			const fetch = ctx.fetch(okChatCompletionStream);
			const sourceAgent = new Agent({
				initialState: {
					model: ctx.slowHeaders(model),
					systemPrompt: ["s"],
					tools: [],
					messages: [{ role: "user", content: "hi", timestamp: 0 }],
				},
				convertToLlm,
				getApiKey: target => registry.resolver(target),
			});
			const runCapture = createAutoLearnCaptureRunner({
				sourceAgent,
				captureTools: () => [NOTE_TOOL],
				createAgent: options =>
					new Agent({
						...options,
						convertToLlm,
						streamFn: (target, context, streamOptions) =>
							streamSimple(target, context, { ...streamOptions, fetch }),
					}),
			});
			await runCapture("note one fact");
		},
	},
	{
		id: "I13a",
		path: "configured discovery openai-models-list: config headers (coding-agent/src/config/model-registry.ts), then discoverOpenAIModelsList withAuth (config/model-discovery.ts)",
		async run(ctx) {
			const fetch = ctx.fetch(discoveryResponse, url => url.endsWith("/models"));
			const registry = await ctx.registry(
				{ acme: ctx.provider({ api: "openai-completions", discovery: { type: "openai-models-list" } }) },
				fetch,
			);
			ctx.slowConfigHeaders();
			await registry.refreshProvider("acme", "online");
		},
	},
	{
		id: "I13b",
		path: "configured discovery llama.cpp: config headers (coding-agent/src/config/model-registry.ts), then discoverLlamaCppModelsAt withAuth (config/model-discovery.ts)",
		async run(ctx) {
			const fetch = ctx.fetch(discoveryResponse, url => url.endsWith("/models"));
			const registry = await ctx.registry(
				{
					acme: ctx.provider({
						baseUrl: "https://acme.example.com",
						api: "openai-completions",
						discovery: { type: "llama.cpp" },
					}),
				},
				fetch,
			);
			ctx.slowConfigHeaders();
			await registry.refreshProvider("acme", "online");
		},
	},
	{
		id: "I13c",
		path: "configured discovery proxy: config headers (coding-agent/src/config/model-registry.ts), then discoverProxyModels withAuth (config/model-discovery.ts)",
		async run(ctx) {
			const fetch = ctx.fetch(discoveryResponse, url => url.endsWith("/models"));
			const registry = await ctx.registry(
				{ acme: ctx.provider({ api: "openai-completions", discovery: { type: "proxy" } }) },
				fetch,
			);
			ctx.slowConfigHeaders();
			await registry.refreshProvider("acme", "online");
		},
	},
	{
		id: "I13d",
		path: "configured discovery litellm: config headers (coding-agent/src/config/model-registry.ts), then discoverLiteLLMModels withAuth (config/model-discovery.ts), first metadata probe recorded",
		async run(ctx) {
			const fetch = ctx.fetch(discoveryResponse, url => url.endsWith("/model_group/info"));
			const registry = await ctx.registry(
				{ acme: ctx.provider({ api: "openai-completions", discovery: { type: "litellm" } }) },
				fetch,
			);
			ctx.slowConfigHeaders();
			await registry.refreshProvider("acme", "online");
		},
	},
	{
		id: "I14",
		path: "refreshSelectedModelMetadata llama.cpp: resolveModelHeaders (coding-agent/src/config/model-registry.ts) carries the key only in the authHeader bearer",
		async run(ctx) {
			const fetch = ctx.fetch(discoveryResponse, url => url.endsWith("/models"));
			const registry = await ctx.registry(
				{
					acme: ctx.provider({
						baseUrl: "https://acme.example.com",
						api: "openai-completions",
						authHeader: true,
						discovery: { type: "llama.cpp" },
						models: CHAT_MODELS,
					}),
				},
				fetch,
			);
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			await registry.refreshSelectedModelMetadata(model);
		},
	},
	{
		id: "I15a",
		path: "ModelRegistry.getApiKeyAndHeaders (coding-agent/src/config/model-registry.ts): provider headers, then key",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "getProviderHeaders");
			const auth = await registry.getApiKeyAndHeaders(model);
			if (!auth.ok) throw new Error(auth.error);
			ctx.sent.push(auth.apiKey ?? "");
		},
	},
	{
		id: "I15b",
		path: "SessionAccountPoolScope registry getApiKeyAndHeaders (coding-agent/src/config/account-pools.ts): provider headers, then key",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "getProviderHeaders");
			const scoped = new SessionAccountPoolScope(ctx.authStorage, {}, "session-1").registry(registry);
			const auth = await scoped.getApiKeyAndHeaders(model);
			if (!auth.ok) throw new Error(auth.error);
			ctx.sent.push(auth.apiKey ?? "");
		},
	},
	{
		id: "I16a",
		path: "auth gateway POST /v1/chat/completions (ai/src/auth-gateway/server.ts): gateway key read, then completeSimple and its headers (ai/src/stream.ts)",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			await routeThroughGateway(
				ctx,
				ctx.slowHeaders(model),
				"/v1/chat/completions",
				{ model: "acme/acme-model", messages: [{ role: "user", content: "hi" }], stream: false },
				ctx.fetch(okChatCompletionStream),
			);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "I16b",
		path: "auth gateway POST /v1/images/generations (ai/src/auth-gateway/routes/images.ts): gateway key read, then postJson headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-image", "openai-images", "image")),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			await routeThroughGateway(
				ctx,
				ctx.slowHeaders(model),
				"/v1/images/generations",
				{ model: "acme/acme-image", prompt: "a red circle" },
				ctx.fetch(() => Response.json(IMAGES_RESPONSE)),
			);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "I16c",
		path: "auth gateway POST /v1/audio/speech (ai/src/auth-gateway/routes/speech.ts): gateway key read, then postSpeechRequest headers",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-voice", "openai-speech", "tts")),
			});
			const model = ctx.model(registry, "acme", "acme-voice");
			await routeThroughGateway(
				ctx,
				ctx.slowHeaders(model),
				"/v1/audio/speech",
				{ model: "acme/acme-voice", input: "hello", response_format: "mp3" },
				ctx.fetch(() => new Response(new Uint8Array([1, 2, 3]))),
			);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "I16d",
		path: "auth gateway POST /v1/systemone (ai/src/auth-gateway/routes/systemone.ts): the judge gets no headers, so the 3 s pass before the request",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com",
					...runnerModels("acme-judge", "typesafe", "judge"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-judge");
			ctx.passLimit();
			await routeThroughGateway(
				ctx,
				model,
				"/v1/systemone",
				{ model: "acme/acme-judge", state: "redesign the scheduler", questions: { level: TIER_QUESTION } },
				ctx.fetch(() => Response.json(TYPESAFE_ANSWER)),
			);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "I17a",
		path: "transcribeAudio openai-transcriptions withAuth (ai/src/transcription/openai-transcriptions.ts), no header resolution: a request at 1 s, then one at 3 s",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-listen", "openai-transcriptions", "stt")),
			});
			const model = ctx.model(registry, "acme", "acme-listen");
			const fetch = ctx.fetch(() => Response.json({ text: "hello" }));
			ctx.key.emit("key-2");
			for (const delayMs of REQUEST_DELAYS_MS) {
				ctx.advance(delayMs);
				await transcribeAudio(
					model,
					{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" },
					{ apiKey: registry.resolver(model), fetch },
				);
			}
		},
	},
	{
		id: "I17b",
		path: "embed openai-embeddings withAuth (ai/src/embeddings/openai-embeddings.ts), no header resolution: a request at 1 s, then one at 3 s",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-embed", "openai-embeddings", "embedding")),
			});
			const model = ctx.model(registry, "acme", "acme-embed");
			const fetch = ctx.fetch(() => Response.json({ data: [{ index: 0, embedding: [0.5] }], model: "acme-embed" }));
			ctx.key.emit("key-2");
			for (const delayMs of REQUEST_DELAYS_MS) {
				ctx.advance(delayMs);
				await embed(
					model,
					{ input: "hello", encodingFormat: "float" },
					{ apiKey: registry.resolver(model), fetch },
				);
			}
		},
	},
	{
		id: "I17c",
		path: "submitVideo openrouter-video: authenticatedFetch withAuth (ai/src/video/openrouter-video.ts), no header resolution: a request at 1 s, then one at 3 s",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider(runnerModels("acme-video", "openrouter-video", "video")),
			});
			const model = ctx.model(registry, "acme", "acme-video");
			const fetch = ctx.fetch(() => Response.json({ id: "job-1", status: "queued" }));
			ctx.key.emit("key-2");
			for (const delayMs of REQUEST_DELAYS_MS) {
				ctx.advance(delayMs);
				await submitVideo(model, { prompt: "a red circle" }, { apiKey: registry.resolver(model), fetch });
			}
		},
	},
	{
		id: "I18",
		path: "resolveModelHeaders with authHeader: createConfigHeaderResolver (coding-agent/src/config/resolve-config-value.ts) puts the key in Authorization, read at 1 s, then at 3 s",
		expected: ["key-1", "key-2"].map(token => `Bearer ${token}`),
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ ...COMPLETIONS, authHeader: true }) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.key.emit("key-2");
			for (const delayMs of REQUEST_DELAYS_MS) {
				ctx.advance(delayMs);
				ctx.sent.push((await registry.resolveModelHeaders(model))?.Authorization ?? "");
			}
		},
	},
	{
		id: "F3a",
		path: "GeminiProvider.search google-generative-ai: callGeminiDeveloperSearch fetchWithRetry (coding-agent/src/web/search/providers/gemini.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/v1beta",
					api: "google-generative-ai",
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await new GeminiProvider().search({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(
					rateLimitedOnce(() => sse([{ candidates: [{ content: { parts: [{ text: "answer" }] } }] }])),
				),
			});
		},
	},
	{
		id: "F3a-control",
		path: "the F3a retry without apiKeyMaxAgeSeconds: the key command runs once and both attempts carry its output",
		expected: ["key-1", "key-1"],
		runs: 1,
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/v1beta",
					api: "google-generative-ai",
					apiKeyMaxAgeSeconds: undefined,
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await new GeminiProvider().search({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(
					rateLimitedOnce(() => sse([{ candidates: [{ content: { parts: [{ text: "answer" }] } }] }])),
				),
			});
		},
	},
	{
		id: "F3b",
		path: "ChainJudge native judge: NativeJudge #attempt retry loop (ai/src/judgment/native.ts) answered 429 with Retry-After: 3, so the 3 s pass in its backoff before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com",
					...runnerModels("acme-judge", "typesafe", "judge"),
				}),
			});
			const fetch = ctx.fetch(rateLimitedOnce(() => Response.json(TYPESAFE_ANSWER)));
			spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
			ctx.slowRetryWait("Bun.sleep");
			const settings = Settings.isolated({ modelRoles: { judge: "acme/acme-judge" } });
			await new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "redesign the scheduler",
				questions: { level: TIER_QUESTION },
			});
		},
	},
	{
		id: "F3c",
		path: "compact sendV2 (agent/src/compaction/compaction.ts): requestCompactionV2Streaming retry loop (agent/src/compaction/compaction-v2-streaming.ts) answered 429, so the 3 s pass in its backoff before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("Bun.sleep");
			await compact(compactionPreparation(true), model, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(
					rateLimitedOnce(() =>
						sse([
							{
								type: "response.output_item.done",
								output_index: 0,
								item: { type: "compaction", encrypted_content: "enc" },
							},
							{
								type: "response.completed",
								response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
							},
						]),
					),
				),
			});
		},
	},
	{
		id: "F3d",
		path: "mnemopi embed with the openrouter key resolver (coding-agent/src/mnemopi/backend.ts openrouterKeyResolver): embedApiBatch fetchWithRetry (mnemopi/src/core/embeddings.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ openrouter: ctx.provider({}) });
			spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(ctx.fetch(rateLimitedOnce(() => Response.json({ data: [{ embedding: [0.5] }] })))),
			);
			ctx.slowRetryWait("scheduler.wait");
			await withMnemopiRuntimeOptions(
				{
					embeddings: {
						model: "openai/text-embedding-3-small",
						apiUrl: "https://acme.example.com/v1",
						apiKey: registry.resolver("openrouter"),
					},
				},
				() => embedMemories(["hello"]),
			);
		},
	},
	{
		id: "F3e",
		path: "mnemopi callRemoteLlm with the openrouter key resolver (coding-agent/src/mnemopi/backend.ts openrouterKeyResolver): fetchWithRetry (mnemopi/src/core/local-llm.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ openrouter: ctx.provider({}) });
			ctx.slowRetryWait("scheduler.wait");
			await withMnemopiRuntimeOptions(
				{ llm: { baseUrl: "https://acme.example.com/v1", apiKey: registry.resolver("openrouter") } },
				() =>
					callRemoteLlm("hello", 0.3, {
						fetch: ctx.fetch(rateLimitedOnce(() => Response.json({ choices: [{ message: { content: "ok" } }] }))),
					}),
			);
		},
	},
	{
		id: "F3f",
		path: "mnemopi ExtractionClient.chat with the openrouter key resolver: its 429 backoff loop (mnemopi/src/core/extraction/client.ts); the 3 s pass while the 429 is answered, and the client's own 1 s backoff timer follows",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ openrouter: ctx.provider({}) });
			const respond = rateLimitedOnce(() => Response.json({ choices: [{ message: { content: "ok" } }] }));
			const client = new ExtractionClient({
				apiKey: registry.resolver("openrouter"),
				baseUrl: "https://acme.example.com/v1",
				fetch: ctx.fetch((url, init) => {
					const response = respond(url, init);
					if (response.status === 429) ctx.slowStep();
					return response;
				}),
			});
			await client.chat([{ role: "user", content: "hello" }]);
		},
	},
	{
		id: "F3g",
		path: "generateImage google-gemini-cli: generateAntigravityImage withAuth (ai/src/images/google-antigravity.ts) looks the image model up, taking 3 s, before the image request; the key is a JSON credential whose token the request carries",
		async run(ctx) {
			const credential = (token: string): string => JSON.stringify({ token, projectId: "acme-project" });
			ctx.key.emit(credential("key-1"));
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com",
					...runnerModels("acme-image", "google-gemini-cli", "image"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			let lookedUp = false;
			await generateImage(
				model,
				{ prompt: "a red circle" },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetch(
						url => {
							if (url.includes("streamGenerateContent")) {
								return sse([
									{
										response: {
											candidates: [
												{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } },
											],
										},
									},
								]);
							}
							if (url.includes("fetchAvailableModels") && !lookedUp) {
								lookedUp = true;
								ctx.advance(3_000);
								ctx.key.emit(credential("key-2"));
							}
							return new Response("not found", { status: 404 });
						},
						url => url.includes("streamGenerateContent"),
					),
				},
			);
		},
	},
	{
		id: "F3h",
		path: "streamSimple google-gemini-cli (ai/src/providers/google-gemini-cli.ts): the key is a JSON credential whose token the request carries; fetchWithRetry answered 429 with Retry-After: 3, so the 3 s pass in the retry wait before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(token => JSON.stringify({ token, projectId: "acme-project" }));
			const registry = await ctx.registry({
				acme: ctx.provider({ baseUrl: "https://acme.example.com", api: "google-gemini-cli", models: CHAT_MODELS }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await drain(
				streamSimple(model, CONTEXT, {
					apiKey: registry.resolver(model),
					maxTokens: 16,
					fetch: ctx.fetch(
						rateLimitedOnce(() =>
							sse([
								{ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } },
							]),
						),
					),
				}),
			);
		},
	},
	{
		id: "F3i",
		path: "GeminiProvider.search google-generative-ai through a Cloudflare AI Gateway endpoint (coding-agent/src/web/search/providers/gemini.ts): the key is a Cloudflare JSON credential whose token cf-aig-authorization carries; fetchWithRetry answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(token => JSON.stringify({ token }));
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://gateway.ai.cloudflare.com/v1/acme-account/acme-gateway/google-ai-studio/v1beta",
					api: "google-generative-ai",
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await new GeminiProvider().search({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(
					rateLimitedOnce(() => sse([{ candidates: [{ content: { parts: [{ text: "answer" }] } }] }])),
				),
			});
		},
	},
	{
		id: "F3j",
		path: "streamSimple cloudflare-ai-gateway: prepareRequest (ai/src/registry/cloudflare-ai-gateway.ts) puts the token of a JSON credential in cf-aig-authorization, then postOpenAIStream fetchWithRetry (ai/src/utils/openai-http.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(token => JSON.stringify({ token, accountId: "acme-account", gatewayId: "acme-gateway" }));
			const registry = await ctx.registry({ "cloudflare-ai-gateway": ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "cloudflare-ai-gateway", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await drain(
				streamSimple(model, CONTEXT, {
					apiKey: registry.resolver(model),
					maxTokens: 16,
					fetch: ctx.fetch(rateLimitedOnce(okChatCompletionStream)),
				}),
			);
		},
	},
	{
		id: "F3k",
		path: "streamSimple snowflake: prepareRequest (ai/src/registry/snowflake.ts) sends the token of the JSON OAuth form of the key, then postOpenAIStream fetchWithRetry (ai/src/utils/openai-http.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(token => JSON.stringify({ token, enterpriseUrl: "https://acme.snowflakecomputing.com" }));
			const registry = await ctx.registry({
				snowflake: ctx.provider({
					...COMPLETIONS,
					baseUrl: "https://acme.snowflakecomputing.com/api/v2/cortex/v1",
				}),
			});
			const model = ctx.model(registry, "snowflake", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await drain(
				streamSimple(model, CONTEXT, {
					apiKey: registry.resolver(model),
					maxTokens: 16,
					fetch: ctx.fetch(rateLimitedOnce(okChatCompletionStream)),
				}),
			);
		},
	},
	{
		id: "F3l",
		path: "streamSimple muse-code: prepareRequest (ai/src/registry/muse-code.ts) sends the Model API key inside the JSON credential, then postOpenAIStream fetchWithRetry (ai/src/utils/openai-http.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(apiKey => JSON.stringify({ oauthAccessToken: `account-of-${apiKey}`, apiKey }));
			const registry = await ctx.registry({ "muse-code": ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "muse-code", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await drain(
				streamSimple(model, CONTEXT, {
					apiKey: registry.resolver(model),
					maxTokens: 16,
					fetch: ctx.fetch(rateLimitedOnce(okChatCompletionStream)),
				}),
			);
		},
	},
	{
		id: "F4a",
		path: "streamSimple openai-responses WebSocket (ai/src/providers/openai-responses.ts): handshake headers built, then the onPayload hook takes 3 s, then connection.connect sends the handshake (ai/src/providers/responses-websocket-connection.ts)",
		async run(ctx) {
			const server = webSocketEndpoint(ctx, () => responsesTextEvents("resp_ws"));
			try {
				const registry = await ctx.registry({ openai: ctx.provider({ baseUrl: `${server.url.origin}/v1` }) });
				const model = ctx.model(registry, "openai", "gpt-5-mini");
				await drain(
					streamSimple(model, CONTEXT, {
						apiKey: registry.resolver(model),
						preferWebsockets: true,
						maxTokens: 16,
						onPayload: () => {
							ctx.slowStep();
						},
					}),
				);
			} finally {
				server.stop(true);
			}
		},
	},
	{
		id: "F4b",
		path: "streamSimple openai-codex-responses WebSocket (ai/src/providers/openai-codex-responses.ts): the first socket answers websocket_connection_limit_reached, the 3 s pass in the reconnect wait, then a new handshake opens the second socket",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const server = webSocketEndpoint(ctx, connection =>
				connection === 1
					? [{ type: "error", code: "websocket_connection_limit_reached", message: "connection limit reached" }]
					: responsesTextEvents("resp_codex"),
			);
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const registry = await ctx.registry({
					acme: ctx.provider({ baseUrl: server.url.origin, api: "openai-codex-responses", models: CHAT_MODELS }),
				});
				const model = ctx.model(registry, "acme", "acme-model");
				ctx.slowRetryWait("scheduler.wait");
				await drain(
					streamSimple(model, CONTEXT, {
						apiKey: registry.resolver(model),
						sessionId: "codex-socket",
						providerSessionState,
						maxTokens: 16,
					}),
				);
			} finally {
				for (const state of providerSessionState.values()) state.close();
				server.stop(true);
			}
		},
	},
	{
		id: "F4c",
		path: "streamSimple cursor-agent over HTTP/2 (ai/src/providers/cursor.ts): the onPayload hook takes 3 s, then the request headers are built and client.request sends them; the model is built in the test (models.yml cannot declare this api), the key comes from the models.yml cursor provider",
		async run(ctx) {
			const server = await cursorHttp2Endpoint(ctx);
			try {
				const registry = await ctx.registry({ cursor: ctx.provider({}) });
				const model = cursorModel(server.url);
				await drain(
					streamSimple(model, CONTEXT, {
						apiKey: registry.resolver(model),
						onPayload: () => {
							ctx.slowStep();
						},
					}),
				);
			} finally {
				await server.stop();
			}
		},
	},
	{
		id: "F4d",
		path: "streamCursor over HTTP/1 (ai/src/providers/cursor.ts createHttp1RunTransport), called directly with the key the registry's resolver read at 0 s, since streamSimple selects no HTTP/1 transport: the onPayload hook takes 3 s, then RunSSE and the run request's BidiAppend go out; model and key as in F4c",
		expected: ["key-2", "key-2"],
		async run(ctx) {
			const server = cursorHttp1Endpoint(ctx);
			try {
				const registry = await ctx.registry({ cursor: ctx.provider({}) });
				const model = cursorModel(server.url.origin);
				const apiKey = resolvedApiKeyBearer(
					await registry.resolver(model)({ lastChance: false, error: undefined }),
				);
				if (!apiKey) throw new Error("Expected the command key");
				await drain(
					streamCursor(model, CONTEXT, {
						apiKey,
						transport: "http1",
						onPayload: () => {
							ctx.slowStep();
						},
					}),
				);
			} finally {
				server.stop(true);
			}
		},
	},
	{
		id: "G1",
		path: "GeminiProvider.search google-generative-ai with authHeader: true: callGeminiDeveloperSearch fetchWithRetry (coding-agent/src/web/search/providers/gemini.ts) answered 429 with Retry-After: 3, so the 3 s pass in the retry wait before the second attempt; both copies of the key, x-goog-api-key and the Authorization bearer, recorded for each attempt",
		expected: ["x-goog-api-key=key-1", "authorization=key-1", "x-goog-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/v1beta",
					api: "google-generative-ai",
					authHeader: true,
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRetryWait("scheduler.wait");
			await new GeminiProvider().search({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(
					rateLimitedOnce(() => sse([{ candidates: [{ content: { parts: [{ text: "answer" }] } }] }])),
				),
			});
		},
	},
	{
		id: "G2",
		path: "GeminiProvider.search google-generative-ai: callGeminiDeveloperSearch's error path (coding-agent/src/web/search/providers/gemini.ts) redacts the key from an error body that echoes it; the answer comes after the limit passed: the redaction runs no key command, and the error carries no copy of the key sent",
		expected: ["key-1"],
		runs: 1,
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/v1beta",
					api: "google-generative-ai",
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const error = await rejectionOf(
				new GeminiProvider().search({
					query: "acme",
					systemPrompt: "s",
					authStorage: ctx.authStorage,
					model,
					modelRegistry: registry,
					fetch: ctx.fetch((_url, init) => {
						ctx.passLimit();
						const sent = new Headers(init?.headers).get("x-goog-api-key");
						return Response.json({ error: { message: `API key not valid: ${sent}` } }, { status: 400 });
					}),
				}),
			);
			expect(String(error)).not.toContain("key-1");
		},
	},
	{
		id: "C1",
		path: "streamSimple cursor-agent over HTTP/2 behind a proxy (ai/src/providers/cursor.ts): the request headers are built, then the proxy tunnel (connectProxiedSocket, ai/src/utils/proxy.ts) takes 3 s, then client.request sends them; the tunnel is a plain socket to the h2c endpoint, model and key as in F4c",
		async run(ctx) {
			const server = await cursorHttp2Endpoint(ctx);
			try {
				const registry = await ctx.registry({ cursor: ctx.provider({}) });
				const model = cursorModel(server.url);
				spyOn(proxy, "getProxyForUrl").mockImplementation(provider =>
					provider === "cursor" ? "http://proxy.example.com:3128" : undefined,
				);
				spyOn(proxy, "connectProxiedSocket").mockImplementation(async () => {
					ctx.slowStep();
					// Plain TCP stands in for the TLS tunnel: the endpoint speaks h2c.
					return net.connect(Number(new URL(server.url).port), "127.0.0.1") as TLSSocket;
				});
				await drain(streamSimple(model, CONTEXT, { apiKey: registry.resolver(model) }));
			} finally {
				await server.stop();
			}
		},
	},
	{
		id: "J1",
		path: "ChainJudge native judge whose provider sets a header to the key's command (x-api-key): NativeJudge #attempt retry loop (ai/src/judgment/native.ts) answered 429 with Retry-After: 3, so the 3 s pass in its backoff before the second attempt; both copies of the key, the x-api-key header resolved with the judge and the Authorization bearer, recorded for each attempt",
		expected: ["x-api-key=key-1", "authorization=key-1", "x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com",
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-judge", "typesafe", "judge"),
				}),
			});
			const fetch = ctx.fetchEveryCopy(rateLimitedOnce(() => Response.json(TYPESAFE_ANSWER)));
			spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
			ctx.slowRetryWait("Bun.sleep");
			const settings = Settings.isolated({ modelRoles: { judge: "acme/acme-judge" } });
			await new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "redesign the scheduler",
				questions: { level: TIER_QUESTION },
			});
		},
	},
	{
		id: "J2",
		path: "ChainJudge native judge on Cloudflare Workers AI (workers-ai-systemone): the key is a Cloudflare JSON credential whose token the Authorization bearer carries (ai/src/judgment/systemone.ts workersAiWire); NativeJudge #attempt retry loop (ai/src/judgment/native.ts) answered 429 with Retry-After: 3, so the 3 s pass in its backoff before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			ctx.keyFormat(token => JSON.stringify({ token, accountId: "acme-account" }));
			const registry = await ctx.registry({
				acme: ctx.provider({
					baseUrl: "https://acme.example.com/ai/run",
					...runnerModels("acme-judge", "workers-ai-systemone", "judge"),
				}),
			});
			const fetch = ctx.fetch(rateLimitedOnce(() => Response.json({ result: TYPESAFE_ANSWER, success: true })));
			spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
			ctx.slowRetryWait("Bun.sleep");
			const settings = Settings.isolated({ modelRoles: { judge: "acme/acme-judge" } });
			await new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "redesign the scheduler",
				questions: { level: TIER_QUESTION },
			});
		},
	},
	{
		id: "V2a",
		path: "compact sendV2 with the model's resolved headers frozen into model.headers (as createAutoLearnCaptureRunner and prepareBedrockCompactionRequest freeze them), carrying the authHeader bearer, which wins over the key's own bearer (resolveOpenAIRequestSetup): requestCompactionV2Streaming retry loop (agent/src/compaction/compaction-v2-streaming.ts) answered 429, so the 3 s pass in its backoff before the second attempt",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					authHeader: true,
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			ctx.slowRetryWait("Bun.sleep");
			await compact(compactionPreparation(true), frozen, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(rateLimitedOnce(compactionV2Stream)),
			});
		},
	},
	{
		id: "V2b",
		path: "compact sendV2 on an openai-codex-responses model: requestCompactionV2Streaming (agent/src/compaction/compaction-v2-streaming.ts) opens the Codex transport (openCodexCompactionEventStream, ai/src/providers/openai-codex-responses.ts), whose attestation step (getCodexAttestationHeader, ai/src/providers/openai-codex-attestation.ts) takes 3 s before its SSE request",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-codex-responses",
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			spyOn(codexAttestation, "getCodexAttestationHeader").mockImplementation(async () => {
				ctx.slowStep();
				return undefined;
			});
			await compact(compactionPreparation(true), model, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(compactionV2Stream),
			});
		},
	},
	{
		id: "V1c",
		path: "compact sendV1 on an openai-codex-responses model (agent/src/compaction/compaction.ts): requestOpenAiRemoteCompaction (agent/src/compaction/openai.ts) builds the request headers, then its Codex attestation step (getCodexAttestationHeader) takes 3 s before the send",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-codex-responses",
					remoteCompaction: { enabled: true, v2StreamingEnabled: false },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			spyOn(codexAttestation, "getCodexAttestationHeader").mockImplementation(async () => {
				ctx.slowStep();
				return undefined;
			});
			await compact(compactionPreparation(false), model, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(() => Response.json({ output: [{ type: "compaction", encrypted_content: "enc" }] })),
			});
		},
	},
	{
		id: "R1",
		path: "generateSummary remote endpoint (agent/src/compaction/compaction.ts) to requestRemoteCompaction /chat/completions (compaction/openai.ts): the request headers are built, then the onPayload hook takes 3 s before the send",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			await generateSummary(
				[{ role: "user", content: "long history", timestamp: 1 }],
				model,
				16_384,
				registry.resolver(model),
				undefined,
				undefined,
				undefined,
				{
					remoteEndpoint: "https://acme.example.com/v1/chat/completions",
					fetch: ctx.fetch(() => Response.json({ choices: [{ message: { content: "summary" } }] })),
					onPayload: () => {
						ctx.slowStep();
					},
				},
			);
		},
	},
	{
		id: "X1",
		path: "searchCodex custom endpoint (coding-agent/src/web/search/providers/codex.ts): withAuth reads the key, then runSearch resolves the transport headers again for the attempt, taking 3 s, before callCodexSearch sends",
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({ api: "openai-codex-responses", models: CHAT_MODELS }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const keyRead = ctx.afterKeyRead(registry);
			const resolve = registry.resolveModelHeaders.bind(registry);
			spyOn(registry, "resolveModelHeaders").mockImplementation(async (target, signal) => {
				// Only the resolution inside the attempt, after its key read, takes the 3 s.
				if (keyRead()) ctx.slowStep();
				return resolve(target, signal);
			});
			await searchCodex({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetch(() =>
					sse([
						{
							type: "response.output_item.done",
							item: {
								type: "web_search_call",
								action: { sources: [{ url: "https://alpha.example.com", title: "Alpha" }] },
							},
						},
						{
							type: "response.output_item.done",
							item: { type: "message", content: [{ type: "output_text", text: "answer" }] },
						},
						{ type: "response.completed", response: { id: "resp-1", model: "acme-model" } },
					]),
				),
			});
		},
	},
	{
		id: "E1",
		path: "searchExa with a models.yml exa key (coding-agent/src/web/search/providers/exa.ts): withAuth reads the key, then callExaSearch waits for its pacing slot (waitForExaSearchSlot, exa.searchDelayMs), which takes 3 s, before the send",
		async run(ctx) {
			const registry = await ctx.registry({ exa: ctx.provider({}) });
			resetExaSearchThrottleForTest();
			// The slot wait reads its pacing delay first: the 3 s pass there, after the key read.
			spyOn(cfgExaSearchDelayMs, "get").mockImplementation(() => {
				ctx.slowStep();
				return 1;
			});
			try {
				await searchExa({
					query: "acme",
					authStorage: ctx.authStorage,
					fetch: ctx.fetch(() => Response.json({ results: [] })),
				});
			} finally {
				resetExaSearchThrottleForTest();
			}
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "T1",
		path: "searchTinyFish with a models.yml tinyfish key (coding-agent/src/web/search/providers/tinyfish.ts): one withAuth attempt fetches page after page; the first page's answer takes 3 s, then the second page goes out",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ tinyfish: ctx.provider({}), acme: ctx.provider(COMPLETIONS) });
			const firstPage = Array.from({ length: 10 }, (_, index) => ({
				title: `Result ${index}`,
				url: `https://result-${index}.example.com`,
			}));
			let pages = 0;
			await searchTinyFish({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model: ctx.model(registry, "acme", "acme-model"),
				modelRegistry: registry,
				numSearchResults: 20,
				fetch: ctx.fetch(() => {
					pages += 1;
					if (pages > 1) return Response.json({ results: [] });
					ctx.slowStep();
					return Response.json({ results: firstPage });
				}),
			});
		},
	},
	{
		id: "Z1",
		path: "searchZai with a models.yml zai key (coding-agent/src/web/search/providers/zai.ts): one withAuth attempt sends the MCP initialize request, whose answer takes 3 s, then the initialized notification and the tools/call request",
		expected: ["key-1", "key-2", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ zai: ctx.provider({}) });
			await searchZai({
				query: "acme",
				authStorage: ctx.authStorage,
				fetch: ctx.fetch((_url, init) => {
					const { method } = JSON.parse(String(init?.body)) as { method?: string };
					if (method === "initialize") {
						ctx.slowStep();
						return Response.json(
							{ jsonrpc: "2.0", id: "init", result: {} },
							{ headers: { "Mcp-Session-Id": "session-1" } },
						);
					}
					if (method !== "tools/call") return new Response(null, { status: 202 });
					const results = { search_result: [{ title: "Alpha", link: "https://alpha.example.com" }] };
					return Response.json({
						jsonrpc: "2.0",
						id: "call",
						result: { content: [{ type: "text", text: JSON.stringify(results) }] },
					});
				}),
			});
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		},
	},
	{
		id: "L1",
		path: "configured discovery litellm: discoverLiteLLMModels withAuth (coding-agent/src/config/model-discovery.ts) probes the metadata routes one after another with the attempt's headers (fetchLiteLLMRichModels, catalog/src/provider-models/openai-compat.ts); the first probe's answer takes 3 s, then the second probe goes out",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const fetch = ctx.fetch(
				url => {
					if (url.endsWith("/model_group/info")) ctx.slowStep();
					return discoveryResponse(url);
				},
				url => url.endsWith("/model_group/info") || url.endsWith("/v2/model/info"),
			);
			const registry = await ctx.registry(
				{ acme: ctx.provider({ api: "openai-completions", discovery: { type: "litellm" } }) },
				fetch,
			);
			await registry.refreshProvider("acme", "online");
		},
	},
	{
		id: "H1",
		path: "generateImage openai-images generations: postJson withAuth (ai/src/images/shared.ts) resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies, x-api-key and the Authorization bearer, recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-image", "openai-images", "image"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			await generateImage(
				ctx.slowAfterHeaders(model),
				{ prompt: "a red circle" },
				{ apiKey: registry.resolver(model), fetch: ctx.fetchEveryCopy(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "H2",
		path: "generateImage openai-images edits: postMultipart withAuth (ai/src/images/shared.ts) resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				openai: ctx.provider({
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-image", "openai-images", "image"),
				}),
			});
			const model = ctx.model(registry, "openai", "acme-image");
			await generateImage(
				ctx.slowAfterHeaders(model),
				{ prompt: "make it blue", inputImages: [{ data: PNG, mimeType: "image/png" }] },
				{ apiKey: registry.resolver(model), fetch: ctx.fetchEveryCopy(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "H3",
		path: "generateImage google-generative-ai: generateGoogleImage withAuth (ai/src/images/google-generative-ai.ts) resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies, x-api-key and x-goog-api-key, recorded",
		expected: ["x-api-key=key-2", "x-goog-api-key=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-image", "google-generative-ai", "image"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-image");
			await generateImage(
				ctx.slowAfterHeaders(model),
				{ prompt: "a red circle" },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(() =>
						Response.json({
							candidates: [{ content: { parts: [{ inlineData: { data: PNG, mimeType: "image/png" } }] } }],
						}),
					),
				},
			);
		},
	},
	{
		id: "H4",
		path: "generateImage openai-responses carrier: generateHostedImage withAuth (ai/src/images/openai-hosted.ts) resolves the carrier's header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					headers: { "x-api-key": `!${ctx.key.command}` },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			await generateImage(
				model,
				{ prompt: "a red circle" },
				{
					apiKey: registry.resolver(model),
					carrier: ctx.slowAfterHeaders(model),
					fetch: ctx.fetchEveryCopy(() =>
						Response.json({ output: [{ type: "image_generation_call", result: PNG }] }),
					),
				},
			);
		},
	},
	{
		id: "H5",
		path: "generateImage factory-droid-agent: generateFactoryDroidImage withAuth (ai/src/images/factory-droid.ts) resolves a header set to the key's command (x-api-key, a config header resolved by resolveConfigHeaders, since the model comes from the Factory catalog), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ "factory-droid": ctx.provider({}) });
			const entry = factoryDroidRegistry().find(candidate => candidate.spec.id === "gpt-image-2.5-flare");
			if (!entry) throw new Error("Expected the Factory gpt-image-2.5-flare model");
			const model = buildModel(buildFactoryDroidModel(entry));
			const withKeyHeader: Model<Api> = {
				...model,
				resolveHeaders: signal => configValues.resolveConfigHeaders({ "x-api-key": `!${ctx.key.command}` }, signal),
			};
			await generateImage(
				ctx.slowAfterHeaders(withKeyHeader),
				{ prompt: "a red circle" },
				{ apiKey: registry.resolver(model), fetch: ctx.fetchEveryCopy(() => Response.json(IMAGES_RESPONSE)) },
			);
		},
	},
	{
		id: "H6",
		path: "synthesizeSpeech openai-speech: postSpeechRequest withAuth (ai/src/speech/transport.ts) resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-voice", "openai-speech", "tts"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-voice");
			await synthesizeSpeech(
				ctx.slowAfterHeaders(model),
				{ text: "hello", format: "mp3" },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(() => new Response(new Uint8Array([1, 2, 3]))),
				},
			);
		},
	},
	{
		id: "H7",
		path: "rerank openrouter-rerank: rerankOpenRouter withAuth (ai/src/rerank/openrouter-rerank.ts) resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					headers: { "x-api-key": `!${ctx.key.command}` },
					...runnerModels("acme-rerank", "openrouter-rerank", "rerank"),
				}),
			});
			const model = ctx.model(registry, "acme", "acme-rerank");
			await rerank(
				ctx.slowAfterHeaders(model),
				{ query: "acme", documents: ["alpha", "beta"] },
				{
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(() => Response.json({ results: [{ index: 0, relevance_score: 0.9 }] })),
				},
			);
		},
	},
	{
		id: "H8",
		path: "searchAnthropic withAuth (coding-agent/src/web/search/providers/anthropic.ts): resolveModelHeaders resolves a header set to the key's command (x-goog-api-key), then the header step takes 3 s more; both copies, x-goog-api-key and the Authorization bearer, recorded",
		expected: ["x-goog-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "anthropic-messages",
					auth: "apiKey",
					headers: { "x-goog-api-key": `!${ctx.key.command}` },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowAfterRegistryHeaders(registry);
			await searchAnthropic({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(() =>
					Response.json({
						id: "msg_acme",
						model: "acme-model",
						content: [{ type: "text", text: "answer" }],
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
				),
			});
		},
	},
	{
		id: "H9",
		path: "searchOpenAIResponses withAuth (coding-agent/src/web/search/providers/openai.ts): resolveModelHeaders resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					headers: { "x-api-key": `!${ctx.key.command}` },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowAfterRegistryHeaders(registry);
			await searchOpenAIResponses({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(() =>
					Response.json({
						output: [
							{
								type: "web_search_call",
								status: "completed",
								action: {
									type: "search",
									query: "acme",
									sources: [{ url: "https://alpha.example.com", title: "Alpha" }],
								},
							},
							{ type: "message", content: [{ type: "output_text", text: "answer" }] },
						],
					}),
				),
			});
		},
	},
	{
		id: "H10",
		path: "searchOpenRouterGrounded withAuth (coding-agent/src/web/search/providers/openrouter.ts): resolveModelHeaders resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({ ...COMPLETIONS, headers: { "x-api-key": `!${ctx.key.command}` } }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowAfterRegistryHeaders(registry);
			await searchOpenRouterGrounded({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(() =>
					Response.json({ id: "gen-1", model: "acme-model", choices: [{ message: { content: "answer" } }] }),
				),
			});
		},
	},
	{
		id: "H11",
		path: "searchXAI: requestXAIResponses withAuth (coding-agent/src/web/search/providers/xai.ts), sent by postXAIResponses: resolveModelHeaders resolves a header set to the key's command (x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				xai: ctx.provider({
					api: "openai-responses",
					headers: { "x-api-key": `!${ctx.key.command}` },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "xai", "acme-model");
			ctx.slowAfterRegistryHeaders(registry);
			await searchXAI({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(() =>
					Response.json({
						id: "resp-1",
						model: "acme-model",
						output: [{ type: "message", content: [{ type: "output_text", text: "answer" }] }],
					}),
				),
			});
		},
	},
	{
		id: "H12",
		path: "searchCodex custom endpoint (coding-agent/src/web/search/providers/codex.ts), sent by callCodexSearch: the attempt's transport headers resolve a header set to the key's command (x-goog-api-key; callCodexSearch drops x-api-key), then the header step takes 3 s more; both copies recorded",
		expected: ["x-goog-api-key=key-2", "authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-codex-responses",
					headers: { "x-goog-api-key": `!${ctx.key.command}` },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowAfterRegistryHeaders(registry);
			await searchCodex({
				query: "acme",
				systemPrompt: "s",
				authStorage: ctx.authStorage,
				model,
				modelRegistry: registry,
				fetch: ctx.fetchEveryCopy(() =>
					sse([
						{
							type: "response.output_item.done",
							item: {
								type: "web_search_call",
								action: { sources: [{ url: "https://alpha.example.com", title: "Alpha" }] },
							},
						},
						{
							type: "response.output_item.done",
							item: { type: "message", content: [{ type: "output_text", text: "answer" }] },
						},
						{ type: "response.completed", response: { id: "resp-1", model: "acme-model" } },
					]),
				),
			});
		},
	},
	{
		id: "K1",
		path: "compact sendV2 with the model's resolved headers frozen into model.headers, carrying the authHeader bearer, which wins over the key's own bearer (as V2a): requestCompactionV2Streaming (agent/src/compaction/compaction-v2-streaming.ts) answered 401, the forced run of step (b) prints key-2, and withAuth sends the retry",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					authHeader: true,
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			await compact(compactionPreparation(true), frozen, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(unauthorizedOnce(ctx, compactionV2Stream)),
			});
		},
	},
	{
		id: "K1c",
		path: "the K1 401 retry without apiKeyMaxAgeSeconds: the 401 runs the key command again as before, and the frozen bearer goes out unchanged on both requests",
		expected: ["key-1", "key-1"],
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({
					api: "openai-responses",
					authHeader: true,
					apiKeyMaxAgeSeconds: undefined,
					remoteCompaction: { enabled: true, v2StreamingEnabled: true },
					models: CHAT_MODELS,
				}),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			await compact(compactionPreparation(true), frozen, registry.resolver(model), undefined, undefined, {
				fetch: ctx.fetch(unauthorizedOnce(ctx, compactionV2Stream)),
			});
		},
	},
	{
		id: "K2",
		path: "streamSimple (ai/src/stream.ts) with registry.resolver(model) on a model whose resolved headers were frozen into model.headers at 0 s, while key-1 was current (an authHeader bearer, which wins over the key's own bearer); the request goes out past the limit; every copy of the key recorded",
		expected: ["authorization=key-2"],
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ ...COMPLETIONS, authHeader: true }) });
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			ctx.passLimit();
			await drain(
				streamSimple(frozen, CONTEXT, {
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(okChatCompletionStream),
				}),
			);
		},
	},
	{
		id: "K2c",
		path: "the K2 frozen copy without apiKeyMaxAgeSeconds: the key command runs once and the request carries key-1",
		expected: ["authorization=key-1"],
		runs: 1,
		async run(ctx) {
			const registry = await ctx.registry({
				acme: ctx.provider({ ...COMPLETIONS, authHeader: true, apiKeyMaxAgeSeconds: undefined }),
			});
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			ctx.passLimit();
			await drain(
				streamSimple(frozen, CONTEXT, {
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(okChatCompletionStream),
				}),
			);
		},
	},
	{
		id: "K3",
		path: "a copy frozen at 0 s (K2's model) outlives nine later outputs of the key command, each read past the limit, before the request goes out past the limit again: it carries the output of the run that request started",
		expected: ["authorization=key-11"],
		runs: 11,
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ ...COMPLETIONS, authHeader: true }) });
			const model = ctx.model(registry, "acme", "acme-model");
			const frozen: Model<Api> = {
				...model,
				resolveHeaders: undefined,
				headers: await registry.resolveModelHeaders(model),
			};
			for (let output = 2; output <= 10; output++) {
				ctx.advance(3_000);
				ctx.key.emit(`key-${output}`);
				expect(await registry.getApiKeyForProvider("acme")).toBe(`key-${output}`);
			}
			ctx.advance(3_000);
			ctx.key.emit("key-11");
			await drain(
				streamSimple(frozen, CONTEXT, {
					apiKey: registry.resolver(model),
					fetch: ctx.fetchEveryCopy(okChatCompletionStream),
				}),
			);
		},
	},
	{
		id: "D1",
		path: "streamSimple (ai/src/stream.ts) given the key as a string read at 0 s (as the agent loop seeds it, or an extension's getApiKeyAndHeaders hands it over), sent past the limit to an extension provider's custom streamSimple, which gets options.apiKey and no fetch",
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const apiKey = await registry.getApiKeyForProvider("acme");
			if (!apiKey) throw new Error("Expected the command key");
			registry.registerProvider(
				"acme-extension",
				{
					baseUrl: "https://acme-extension.example.com/v1",
					api: "acme-extension-api",
					apiKey: ["extension", "literal"].join("-"),
					streamSimple: recordingCustomStream(ctx.sent),
					models: [
						{
							id: "acme-extension-model",
							name: "Acme Extension",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 4_096,
							maxTokens: 1_024,
						},
					],
				},
				"acme-extension-source",
			);
			try {
				const model = ctx.model(registry, "acme-extension", "acme-extension-model");
				ctx.passLimit();
				await drain(streamSimple(model, CONTEXT, { apiKey }));
			} finally {
				registry.clearSourceRegistrations(["acme-extension-source"]);
			}
		},
	},
	{
		id: "RJa",
		path: "searchOpenAIResponses withAuth (coding-agent/src/web/search/providers/openai.ts): resolveModelHeaders takes 3 s, so the attempt sends key-2, read after it; the provider answers 401 and the forced run of step (b) prints key-2 again: the rejected key is not sent a second time and the 401 goes back to the caller",
		runs: 3,
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider({ api: "openai-responses", models: CHAT_MODELS }) });
			const model = ctx.model(registry, "acme", "acme-model");
			ctx.slowRegistryHeaders(registry, "resolveModelHeaders");
			const error = await rejectionOf(
				searchOpenAIResponses({
					query: "acme",
					systemPrompt: "s",
					authStorage: ctx.authStorage,
					model,
					modelRegistry: registry,
					fetch: ctx.fetch(unauthorized),
				}),
			);
			expect(String(error)).toContain("401");
		},
	},
	{
		id: "RJb",
		path: "streamSimple (ai/src/stream.ts) with registry.resolver(model): the model's header resolution takes 3 s, so the attempt dispatches key-2, read after it; the provider answers 401 and the forced run of step (b) prints key-2 again: the rejected key is not sent a second time and the 401 goes back to the caller",
		runs: 3,
		async run(ctx) {
			const registry = await ctx.registry({ acme: ctx.provider(COMPLETIONS) });
			const model = ctx.model(registry, "acme", "acme-model");
			const handle = streamSimple(ctx.slowHeaders(model), CONTEXT, {
				apiKey: registry.resolver(model),
				fetch: ctx.fetch(unauthorized),
			});
			await drain(handle);
			expect((await handle.result()).stopReason).toBe("error");
		},
	},
	{
		id: "S1",
		path: "streamSimple openai-responses WebSocket (ai/src/providers/openai-responses.ts), two requests of one session: the second goes out past the limit with request headers resolved at 0 s (an authHeader bearer, as getApiKeyAndHeaders hands them over), so the socket the first opened would match them (OpenAIResponsesTransportSessions.acquire, ai/src/providers/openai-responses-session.ts); each handshake's credential recorded",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			// A new response id per request: a reused socket skips frames of the response it carried before.
			let responses = 0;
			const server = webSocketEndpoint(ctx, () => responsesTextEvents(`resp_ws_${++responses}`));
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const registry = await ctx.registry({
					openai: ctx.provider({ baseUrl: `${server.url.origin}/v1`, authHeader: true }),
				});
				const model = ctx.model(registry, "openai", "gpt-5-mini");
				const headers = await registry.resolveModelHeaders(model);
				const request = () =>
					drain(
						streamSimple(model, CONTEXT, {
							apiKey: registry.resolver(model),
							headers,
							preferWebsockets: true,
							sessionId: "socket-reuse",
							providerSessionState,
							maxTokens: 16,
						}),
					);
				await request();
				ctx.passLimit();
				await request();
			} finally {
				for (const state of providerSessionState.values()) state.close();
				server.stop(true);
			}
		},
	},
	{
		id: "S2",
		path: "streamSimple openai-codex-responses WebSocket (ai/src/providers/openai-codex-responses.ts), two requests of one session: the second request's attestation step (getCodexAttestationHeader) takes 3 s after its headers took the key, so the socket the first opened would match them (getOrCreateCodexWebSocketConnection matchesAuth); each handshake's credential recorded",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			// A new response id per request: a reused socket skips frames of the response it carried before.
			let responses = 0;
			const server = webSocketEndpoint(ctx, () => responsesTextEvents(`resp_codex_${++responses}`));
			const providerSessionState = new Map<string, ProviderSessionState>();
			try {
				const registry = await ctx.registry({
					acme: ctx.provider({ baseUrl: server.url.origin, api: "openai-codex-responses", models: CHAT_MODELS }),
				});
				const model = ctx.model(registry, "acme", "acme-model");
				let secondRequest = false;
				spyOn(codexAttestation, "getCodexAttestationHeader").mockImplementation(async () => {
					if (secondRequest) ctx.slowStep();
					return undefined;
				});
				const request = () =>
					drain(
						streamSimple(model, CONTEXT, {
							apiKey: registry.resolver(model),
							sessionId: "codex-socket-reuse",
							providerSessionState,
							maxTokens: 16,
						}),
					);
				await request();
				secondRequest = true;
				await request();
			} finally {
				for (const state of providerSessionState.values()) state.close();
				server.stop(true);
			}
		},
	},
	{
		id: "U1",
		path: "Gemini model discovery of a models.yml google provider (fetchGeminiModels, catalog/src/discovery/gemini.ts, through googleModelManagerOptions, catalog/src/provider-models/google.ts): the key goes in each page's URL as ?key=; the first page's answer takes 3 s, then the second page goes out; the key of each page's URL recorded",
		expected: ["key-1", "key-2"],
		async run(ctx) {
			const fetch: FetchImpl = async input => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				// Other catalog sources of the refresh (models.dev) carry no key; only the models list pages are recorded.
				if (!url.pathname.endsWith("/models")) return new Response("not found", { status: 404 });
				ctx.sent.push(url.searchParams.get("key") ?? "");
				if (url.searchParams.get("pageToken") === null) {
					ctx.slowStep();
					return geminiModelsPage(1, false);
				}
				return geminiModelsPage(2, true);
			};
			const registry = await ctx.registry({ google: ctx.provider({}) }, fetch);
			await registry.refreshProvider("google", "online");
		},
	},
	{
		id: "3",
		path: "stream() and complete() given a string key (ai/src/stream.ts)",
		reason:
			"A string key that is an output of an age-limited command (read earlier with keys.get or getApiKeyAndHeaders, or seeded by the agent loop) is read again at dispatch by its value: D1 drives that dispatch (dispatchToProvider) with a custom API that gets options.apiKey; stream() and complete() reach the same dispatch, and their HTTP sends go through transportFetch as K2's does. Any other string key goes out as given.",
	},
	{
		id: "17b",
		path: "key reads with no header resolution through authStorage.keys.resolver(...) and withAuth that send one request per attempt: web search deepseek, ollama, synthetic, kimi, brave, kagi, firecrawl, jina, keenable, parallel, tavily",
		reason:
			"Each attempt sends its one request right after withAuth reads the key, with no retry, backoff or other wait between the read and the send (Tavily's second search without time filters is a new withAuth call, so a new read); I17a to I17c hold the age rule at the key read these paths share. The paths this row listed before that do wait before a send have their own rows: images google-antigravity, mnemopi embeddings, local-llm and the extraction client (F3d to F3g), Exa's pacing slot (E1), TinyFish's later pages (T1) and Z.AI's later MCP requests (Z1).",
	},
];

describe("apiKeyMaxAgeSeconds on every request path", () => {
	let tempDir = "";
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-command-key-paths-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// The outputs a row's key command printed (`key-1`, `key-2`) are no later row's.
		configValues.clearConfigValueCache();
		authStorage.close();
		if (!tempDir || !fs.existsSync(tempDir)) return;
		try {
			removeSyncWithRetries(tempDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
		}
	});

	for (const row of REQUEST_PATHS) {
		const run = row.run;
		if (!run) continue;
		test(`${row.id} ${row.path}`, async () => {
			const ctx = createContext(tempDir, authStorage);
			await run(ctx);
			expect(ctx.sent).toEqual(row.expected ?? ["key-2"]);
			expect(ctx.key.runs()).toBe(row.runs ?? 2);
		});
	}
});
