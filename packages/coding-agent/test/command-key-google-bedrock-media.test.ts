import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
} from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import { requestOpenAiRemoteCompaction, requestRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction/openai";
import type { ApiKey, ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { generateAntigravityImage } from "@oh-my-pi/pi-ai/images/google-antigravity";
import { generateGoogleImage } from "@oh-my-pi/pi-ai/images/google-generative-ai";
import { generateHostedImage } from "@oh-my-pi/pi-ai/images/openai-hosted";
import { generateOpenAIImage } from "@oh-my-pi/pi-ai/images/openai-images";
import { generateFactoryDroidImage } from "@oh-my-pi/pi-ai/images/factory-droid";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { downloadVideo } from "@oh-my-pi/pi-ai/video";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Api, AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import * as dispatchHold from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import * as transport from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
// A namespace import, so the cases whose seam exists at M still load where `preparedFetch` does not.
import * as utils from "@oh-my-pi/pi-utils";
import { bedrockHappyPathFrames } from "../../ai/test/helpers/bedrock-stream";
import { factoryModel, workosJwt } from "../../ai/test/helpers/factory-droid";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okGoogleStream,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

type HeaderEntries = Array<[string, string]>;

interface Sent {
	url: string;
	headers: HeaderEntries;
	body: string | undefined;
}

/** The headers a request carried, in their container's own order and casing. */
function headerEntries(input: string | URL | Request, init: RequestInit | undefined): HeaderEntries {
	const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (headers === undefined) return [];
	if (headers instanceof Headers || Array.isArray(headers)) return [...new Headers(headers)];
	return Object.entries(headers);
}

/** `entries` with each name of `owned` (case-insensitive) set as the credential sets it: its casing and value. */
function withOwned(entries: HeaderEntries, owned: Record<string, string>): HeaderEntries {
	const fields = new Map(Object.entries(owned).map(([name, value]) => [name.toLowerCase(), [name, value] as const]));
	return entries.map(([name, value]) => {
		const field = fields.get(name.toLowerCase());
		return field ? [field[0], field[1]] : [name, value];
	});
}

function header(sent: Sent, name: string): string | undefined {
	return sent.headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

function sse(events: unknown[]): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function converseStream(): Response {
	const frames = bedrockHappyPathFrames();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(frame);
				controller.close();
			},
		}),
		{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
	);
}

function ollamaChat(): Response {
	return new Response(
		`${JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" })}\n`,
	);
}

function geminiCliStream(url: string, text = "ok"): Response {
	const response = sse([{ response: { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] } }]);
	Object.defineProperty(response, "url", { value: url });
	return response;
}

function piNativeStream(model: Model<Api>): Response {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	return sse([
		{ type: "start", partial: message },
		{ type: "done", reason: "stop", message },
	]);
}

/** Where a test sends one request twice: the expiry between both sends runs once per test. */
interface DoubleSend {
	between: () => void;
	used: boolean;
}

/**
 * Sends the first key-bearing request it forwards twice, running the seam's expiry between both
 * sends, and passes every other request through (a keyless probe, such as Antigravity's version
 * manifest, is not a send of the key). Carries every stamp and the `preconnect` of `below`, so a
 * transport or final step below it is still recognized as one.
 */
function sendFirstTwice(below: FetchImpl, seam: DoubleSend): FetchImpl {
	const twice: FetchImpl = async (input, init) => {
		const headers = sentHeaders(input, init);
		const carriesKey = ["authorization", "x-goog-api-key", "x-api-key", "api-key"].some(name => headers.has(name));
		if (seam.used || !carriesKey) return below(input, init);
		seam.used = true;
		const first = await below(input, init);
		await first.body?.cancel();
		seam.between();
		return below(input, init);
	};
	for (const stamp of Object.getOwnPropertySymbols(below)) {
		Object.defineProperty(twice, stamp, Object.getOwnPropertyDescriptor(below, stamp)!);
	}
	if (below.preconnect) twice.preconnect = below.preconnect;
	return twice;
}

/** Note §8.1 seam: the transport each call builds, wrapped with its stamp copied. */
function doubleAtTransport(between: () => void): void {
	const seam: DoubleSend = { between, used: false };
	const build = transport.transportFetch;
	spyOn(transport, "transportFetch").mockImplementation((model, fetchImpl, beforeDispatch) => {
		const built = build(model, fetchImpl, beforeDispatch);
		return built === fetchImpl ? built : sendFirstTwice(built, seam);
	});
}

/** Note §8.1 seam: the `fetch` option of each `fetchWithRetry` call. */
function doubleAtFetchWithRetry(between: () => void): void {
	const seam: DoubleSend = { between, used: false };
	const run = utils.fetchWithRetry;
	spyOn(utils, "fetchWithRetry").mockImplementation((url, options = {}) =>
		run(url, { ...options, fetch: sendFirstTwice(options.fetch ?? fetch, seam) }),
	);
}

/** Note §8.1 seam: the final step `preparedFetch` returns. */
function doubleAtPreparedFetch(between: () => void): void {
	const seam: DoubleSend = { between, used: false };
	const prepare = utils.preparedFetch;
	spyOn(utils, "preparedFetch").mockImplementation(fetchImpl => {
		const prepared = prepare(fetchImpl);
		return prepared === fetchImpl ? prepared : sendFirstTwice(prepared, seam);
	});
}

/**
 * Note §8.1 seam on the composed head for S's barriers that run the request's list themselves (the native judge):
 * the barrier form `dispatchPreparedWhenOpen`, called twice with the same request for the first key-bearing one.
 */
function doubleAtPreparedBarrier(between: () => void): void {
	const seam: DoubleSend = { between, used: false };
	const barrier = dispatchHold.dispatchPreparedWhenOpen;
	spyOn(dispatchHold, "dispatchPreparedWhenOpen").mockImplementation((async (hold, input, init, send, site) => {
		const headers = sentHeaders(input, init);
		const carriesKey = ["authorization", "x-goog-api-key", "x-api-key", "api-key"].some(name => headers.has(name));
		if (seam.used || !carriesKey) return barrier(hold, input, init, send, site);
		seam.used = true;
		const first = await barrier(hold, input, init, send, site);
		if (first instanceof Response) await first.body?.cancel();
		seam.between();
		return barrier(hold, input, init, send, site);
	}) as typeof barrier);
}

/** The raw fetch below T or P: records each physical send and answers it with `respond`. */
function observer(sent: Sent[], respond: (sent: Sent, count: number) => Response | Promise<Response>): FetchImpl {
	return async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const body = typeof init?.body === "string" ? init.body : undefined;
		const record = { url, headers: headerEntries(input, init), body };
		sent.push(record);
		return respond(record, sent.length);
	};
}

describe("apiKeyMaxAgeSeconds: Google, Gemini CLI, Ollama, Bedrock and pi-native sends", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-google-bedrock-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * A models.yml provider whose key is the test's key command; its `X-Source` header comes from
	 * the same command (so its value derives from each resolution's key) and `X-Literal` is a
	 * literal equal to the first key.
	 */
	async function configured(
		api: Api,
		options: { limited?: boolean; baseUrl?: string; transport?: "pi-native" } = {},
	): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"stack-provider": {
						api: api === "ollama-chat" ? "openai-completions" : api,
						baseUrl: options.baseUrl ?? "https://provider.example/v1",
						apiKey: `!${source.command}`,
						...(options.limited === false ? {} : { apiKeyMaxAgeSeconds: 2 }),
						...(options.transport ? { transport: options.transport } : {}),
						headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
						models: [{ id: "stack-model", name: "Stack model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("stack-provider", "stack-model");
		if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
		return api === "ollama-chat" ? buildModel({ ...model, api, compat: model.compatConfig }) : model;
	}

	function expire(value = source.token(2)): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(value);
	}

	interface StackRow {
		name: string;
		api: Api;
		seam: (between: () => void) => void;
		key?: (n: number) => string;
		transport?: "pi-native";
		providerOptions?: Record<string, unknown>;
		respond: (model: Model<Api>, sent: Sent) => Response;
		/** The fields the stack's credential sets from key `n`, by name. */
		owned: (n: number) => Record<string, string>;
		/** Whether the model's own headers reach the wire. */
		sendsModelHeaders: boolean;
		/** Where caller headers travel: as request headers, or (pi-native) in the body's wire options. */
		callerHeadersIn: "headers" | "body";
	}

	const rows: StackRow[] = [
		{
			name: "4.6 Google",
			api: "google-generative-ai",
			seam: doubleAtTransport,
			respond: () => okGoogleStream(),
			owned: n => ({ "x-goog-api-key": source.token(n) }),
			sendsModelHeaders: true,
			callerHeadersIn: "headers",
		},
		{
			name: "4.7 Vertex API key",
			api: "google-vertex",
			seam: doubleAtTransport,
			respond: () => okGoogleStream(),
			owned: n => ({ "x-goog-api-key": source.token(n) }),
			sendsModelHeaders: true,
			callerHeadersIn: "headers",
		},
		{
			name: "4.16 pi-native",
			api: "openai-completions",
			transport: "pi-native",
			seam: doubleAtTransport,
			respond: model => piNativeStream(model),
			owned: n => ({ Authorization: `Bearer ${source.token(n)}` }),
			sendsModelHeaders: true,
			callerHeadersIn: "body",
		},
		{
			name: "4.8 Gemini CLI",
			api: "google-gemini-cli",
			seam: doubleAtFetchWithRetry,
			key: n => JSON.stringify({ token: source.token(n), projectId: `project-${n}` }),
			respond: (_model, sent) => geminiCliStream(sent.url),
			owned: n => ({ Authorization: `Bearer ${source.token(n)}` }),
			sendsModelHeaders: false,
			callerHeadersIn: "headers",
		},
		{
			name: "4.9 Ollama",
			api: "ollama-chat",
			seam: doubleAtFetchWithRetry,
			respond: () => ollamaChat(),
			owned: n => ({ Authorization: `Bearer ${source.token(n)}` }),
			sendsModelHeaders: true,
			callerHeadersIn: "headers",
		},
		{
			name: "4.10 Bedrock bearer",
			api: "bedrock-converse-stream",
			seam: doubleAtFetchWithRetry,
			providerOptions: { region: "us-east-1" },
			respond: () => converseStream(),
			owned: n => ({ Authorization: `Bearer ${source.token(n)}` }),
			sendsModelHeaders: true,
			callerHeadersIn: "headers",
		},
	];

	for (const row of rows) {
		test(`${row.name}: a request sent again 3 s later at its seam carries the new credential, and every other header keeps its value, casing and place`, async () => {
			const key = row.key ?? source.token;
			source.emit(key(1));
			const model = await configured(row.api, { transport: row.transport });
			const sent: Sent[] = [];
			row.seam(() => expire(key(2)));
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				headers: { "X-Caller": source.token(1) },
				providerOptions: row.providerOptions,
				fetch: observer(sent, record => row.respond(model, record)),
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(sent).toHaveLength(2);
			const owned = { ...row.owned(2), ...(row.sendsModelHeaders ? { "X-Source": source.token(2) } : {}) };
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, row.owned(1)));
			expect(sent[1].headers).toEqual(withOwned(sent[0].headers, owned));
			if (row.callerHeadersIn === "headers") {
				expect(header(sent[1], "X-Caller")).toBe(source.token(1));
			} else {
				const wire = JSON.parse(sent[1].body ?? "{}").options;
				expect(wire.headers).toEqual({ "X-Caller": source.token(1) });
				// The source holds the gateway bearer; the wire options never carry it.
				expect(wire).not.toHaveProperty("sendCredential");
			}
			if (row.sendsModelHeaders) expect(header(sent[1], "X-Literal")).toBe(source.token(1));
			if (row.api === "google-gemini-cli") {
				expect(sent.map(record => JSON.parse(record.body ?? "{}").project)).toEqual(["project-1", "project-2"]);
				expect({ ...JSON.parse(sent[1].body ?? "{}"), project: undefined }).toEqual({
					...JSON.parse(sent[0].body ?? "{}"),
					project: undefined,
				});
			} else {
				expect(sent[1].body).toBe(sent[0].body);
			}
			expect(source.runs()).toBe(2);
		});

		test(`${row.name} without the setting: the repeated request equals the first, with one command run, one key resolution and one header resolution`, async () => {
			const key = row.key ?? source.token;
			source.emit(key(1));
			const configuredModel = await configured(row.api, { limited: false, transport: row.transport });
			const resolveHeaders = vi.fn(configuredModel.resolveHeaders!);
			const model = { ...configuredModel, resolveHeaders };
			const resolver = vi.fn(registry.resolver(configuredModel));
			const sent: Sent[] = [];
			row.seam(() => expire(key(2)));
			const result = await streamSimple(model, context, {
				apiKey: resolver,
				headers: { "X-Caller": source.token(1) },
				providerOptions: row.providerOptions,
				fetch: observer(sent, record => row.respond(model, record)),
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual(sent[0]);
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, row.owned(1)));
			expect(source.runs()).toBe(1);
			expect(resolver).toHaveBeenCalledTimes(1);
			expect(resolveHeaders).toHaveBeenCalledTimes(1);
		});
	}

	test("Vertex API key: the empty-stream reopen after 3 s sends the new x-goog-api-key, though Vertex's request preparation ignores its arguments", async () => {
		const model = await configured("google-vertex");
		const sent: Sent[] = [];
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: observer(sent, (_record, count) => {
				if (count > 1) return okGoogleStream();
				expire();
				return sse([{ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] }]);
			}),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(sent.map(record => header(record, "x-goog-api-key"))).toEqual([source.token(1), source.token(2)]);
		expect(source.runs()).toBe(2);
	});

	// Antigravity is paused in stream dispatch, and only Antigravity has more than one endpoint, so these
	// cases call the provider with the call credential stream.ts would hand it.
	describe("Gemini CLI endpoint failover", () => {
		const document = (n: number) => JSON.stringify({ token: ["access", String(n)].join("-"), projectId: "failover" });

		/** The call's credential, admitted with document 1; its reread (the empty-stream retry's) fails when `rereadFails`. */
		function credential(rereadFails: boolean): { sendCredential: transport.CallCredential; rereads: () => number } {
			let rereads = 0;
			const source = utils.createSendCredentialSource({
				admitted: document(1),
				reread: async () => {
					rereads++;
					// A text the failover catch would retry if it judged the failure by its words.
					if (rereadFails && rereads === 1) throw new Error("The socket connection was closed unexpectedly");
					return { apiKey: document(rereads + 1) };
				},
			});
			if (!source) throw new Error("Expected a credential source");
			return { sendCredential: { source, derive: apiKey => ({ apiKey, patch: {} }) }, rereads: () => rereads };
		}

		const model: Model<"google-gemini-cli"> = buildModel({
			id: "gemini-3-flash",
			name: "gemini-3-flash",
			api: "google-gemini-cli",
			provider: "google-antigravity",
			baseUrl: "",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});

		/** Endpoint sends only; the keyless version manifest probe is answered 404 and not recorded. */
		function endpoints(sent: string[], retryFailure?: Error): FetchImpl {
			return transport.transportFetch(model, async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (!url.includes("streamGenerateContent")) return new Response(null, { status: 404 });
				sent.push(`${new URL(url).host} ${sentHeaders(input, init).get("authorization")}`);
				if (sent.length === 1) return geminiCliStream(url, "");
				if (sent.length === 2 && retryFailure) throw retryFailure;
				return geminiCliStream(url);
			});
		}

		test("a credential failure in the empty-stream retry's preparation fails the call without trying the next endpoint", async () => {
			const { sendCredential, rereads } = credential(true);
			const sent: string[] = [];
			const result = await streamGoogleGeminiCli(model, context, {
				apiKey: document(1),
				sendCredential,
				fetch: endpoints(sent),
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("The socket connection was closed unexpectedly");
			expect(AIError.is(result.errorId ?? 0, AIError.Flag.CredentialPreparation)).toBe(true);
			expect(sent).toHaveLength(1);
			expect(rereads()).toBe(1);
		});

		test("an unmarked network failure of the empty-stream retry still fails over to the next endpoint", async () => {
			const { sendCredential } = credential(false);
			const sent: string[] = [];
			const result = await streamGoogleGeminiCli(model, context, {
				apiKey: document(1),
				sendCredential,
				fetch: endpoints(sent, new Error("The socket connection was closed unexpectedly")),
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(sent).toHaveLength(3);
			expect(new Set(sent.map(entry => entry.split(" ")[0])).size).toBe(2);
		});
	});
});

describe("apiKeyMaxAgeSeconds: media and judge sends through preparedFetch", () => {
	const IMAGE = Buffer.from("png bytes").toString("base64");
	const MEDIA_BASE = "https://media.example/v1";
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-media-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A models.yml provider whose key and `X-Source` header come from the test's key command. */
	async function configured(api: Api, limited = true): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"media-provider": {
						api,
						baseUrl: MEDIA_BASE,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: { "X-Source": `!${source.command}`, "X-Literal": source.token(1) },
						models: [{ id: "media-model", name: "Media model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("media-provider", "media-model");
		if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
		return model;
	}

	function expire(value: string): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(value);
	}

	interface MediaRow {
		name: string;
		send: (model: Model<Api>, apiKey: ApiKey, fetch: FetchImpl) => Promise<unknown>;
		respond: () => Response;
		/** The fields the send's credential sets from key `n`, by name. */
		owned: (n: number) => Record<string, string>;
		key?: (n: number) => string;
		/** Where the row sends its request twice; `preparedFetch` unless the composed head moved it. */
		seam?: (between: () => void) => void;
	}

	const bearer = (n: number) => ({ Authorization: `Bearer ${source.token(n)}` });
	const imagesJson = () => Response.json({ data: [{ b64_json: IMAGE }] });

	const rows: MediaRow[] = [
		{
			name: "4.18 image generation through postJson (openai-images, openrouter-images)",
			send: (model, apiKey, fetch) =>
				generateOpenAIImage({ ...model, api: "openai-images" }, { prompt: "a circle" }, { apiKey, fetch }),
			respond: imagesJson,
			owned: n => ({ ...bearer(n), "X-Source": source.token(n) }),
		},
		{
			name: "4.18 image edits through postMultipart",
			send: (model, apiKey, fetch) =>
				generateOpenAIImage(
					{ ...model, provider: "openai", api: "openai-images" },
					{ prompt: "recolor it", inputImages: [{ data: IMAGE, mimeType: "image/png" }] },
					{ apiKey, fetch },
				),
			respond: imagesJson,
			owned: n => ({ ...bearer(n), "X-Source": source.token(n) }),
		},
		{
			name: "4.18 hosted image tool (openai-hosted)",
			send: (model, apiKey, fetch) =>
				generateHostedImage(
					model,
					{ prompt: "a circle" },
					{ apiKey, fetch, carrier: { ...model, api: "openai-responses" } },
				),
			respond: () => Response.json({ output: [{ type: "image_generation_call", result: IMAGE }] }),
			owned: n => ({ authorization: `Bearer ${source.token(n)}`, "x-source": source.token(n) }),
		},
		{
			name: "4.18 Google image (google-generative-ai)",
			send: (model, apiKey, fetch) =>
				generateGoogleImage({ ...model, api: "google-generative-ai" }, { prompt: "a circle" }, { apiKey, fetch }),
			respond: () =>
				Response.json({
					candidates: [{ content: { parts: [{ inlineData: { data: IMAGE, mimeType: "image/png" } }] } }],
				}),
			owned: n => ({ "x-goog-api-key": source.token(n), "X-Source": source.token(n) }),
		},
		{
			name: "4.18 Factory image (factory-droid), whose organization header derives from the key",
			key: n => workosJwt({ external_org_id: `org-${n}` }),
			send: (_model, apiKey, fetch) =>
				generateFactoryDroidImage(factoryModel("gpt-image-2.5-flare"), { prompt: "a circle" }, { apiKey, fetch }),
			respond: imagesJson,
			owned: n => ({
				Authorization: `Bearer ${workosJwt({ external_org_id: `org-${n}` })}`,
				"X-Factory-Org-Id": `org-${n}`,
			}),
		},
		{
			name: "4.20 speech synthesis (openai-speech, xai-tts)",
			send: (model, apiKey, fetch) =>
				synthesizeSpeech({ ...model, api: "openai-speech" }, { text: "hi", format: "mp3" }, { apiKey, fetch }),
			respond: () => new Response(new Uint8Array([1, 2, 3])),
			owned: n => ({ ...bearer(n), "X-Source": source.token(n) }),
		},
		{
			name: "rerank (openrouter-rerank)",
			send: (model, apiKey, fetch) =>
				rerank({ ...model, api: "openrouter-rerank" }, { query: "q", documents: ["a"] }, { apiKey, fetch }),
			respond: () => Response.json({ results: [{ index: 0, relevance_score: 1 }] }),
			owned: n => ({ ...bearer(n), "X-Source": source.token(n) }),
		},
		{
			name: "embeddings (openai-embeddings)",
			send: (model, apiKey, fetch) =>
				embed({ ...model, api: "openai-embeddings" }, { input: ["a"], encodingFormat: "float" }, { apiKey, fetch }),
			respond: () => Response.json({ data: [{ index: 0, embedding: [1, 0] }], model: "media-model" }),
			owned: bearer,
		},
		{
			name: "transcription (openai-transcriptions)",
			send: (model, apiKey, fetch) =>
				transcribeAudio(
					{ ...model, api: "openai-transcriptions" },
					{ audio: new Uint8Array([1, 2]), mimeType: "audio/wav", responseFormat: "json" },
					{ apiKey, fetch },
				),
			respond: () => Response.json({ text: "hi" }),
			owned: bearer,
		},
		{
			name: "video (openrouter-video)",
			send: (model, apiKey, fetch) => downloadVideo({ ...model, api: "openrouter-video" }, "job", { apiKey, fetch }),
			respond: () => new Response(new Uint8Array([1, 2, 3])),
			owned: bearer,
		},
		{
			name: "4.19 native judge",
			// On S the judge holds in its own barrier, which runs the request's list after the hold.
			seam: doubleAtPreparedBarrier,
			send: async (model, apiKey, fetch) => {
				const headers = await registry.resolveModelHeaders(model);
				return createNativeJudge({ ...model, api: "typesafe" }, { apiKey, headers, fetch }).judge({
					state: { ready: true },
					questions: { q: { type: "noul", instructions: "Is it ready?" } },
				});
			},
			respond: () =>
				Response.json({
					model: "media-model",
					answers: { q: { type: "noul", noul: 1 } },
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
			owned: n => ({ ...bearer(n), "X-Source": source.token(n) }),
		},
	];

	for (const row of rows) {
		test(`${row.name}: a request sent again 3 s later at its seam carries the new credential, and every other header keeps its value, casing and place`, async () => {
			const key = row.key ?? source.token;
			source.emit(key(1));
			const model = await configured("openai-completions");
			const sent: Sent[] = [];
			(row.seam ?? doubleAtPreparedFetch)(() => expire(key(2)));
			await row.send(model, registry.resolver(model), observer(sent, row.respond));
			expect(sent).toHaveLength(2);
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, row.owned(1)));
			expect(sent[1].headers).toEqual(withOwned(sent[0].headers, row.owned(2)));
			expect(sent[1].url).toBe(sent[0].url);
			expect(sent[1].body).toBe(sent[0].body);
			expect(source.runs()).toBe(2);
		});

		test(`${row.name} without the setting: the repeated request equals the first, with one command run and one key resolution`, async () => {
			const key = row.key ?? source.token;
			source.emit(key(1));
			const model = await configured("openai-completions", false);
			const resolver = vi.fn(registry.resolver(model));
			const sent: Sent[] = [];
			(row.seam ?? doubleAtPreparedFetch)(() => expire(key(2)));
			await row.send(model, resolver, observer(sent, row.respond));
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual(sent[0]);
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, row.owned(1)));
			expect(source.runs()).toBe(1);
			expect(resolver).toHaveBeenCalledTimes(1);
		});
	}

	/** A rereadable key whose first reread fails when `rereadFails`; otherwise every resolution returns `admitted`. */
	function rereadFailing(admitted: string, rereadFails: boolean): { resolver: ApiKeyResolver; calls: () => number } {
		let calls = 0;
		return {
			resolver: async () => {
				calls++;
				if (rereadFails && calls === 2) throw new Error("key command timed out");
				return { apiKey: admitted, rereadable: true };
			},
			calls: () => calls,
		};
	}

	describe("native judge retry", () => {
		const judgeModel = buildModel({
			id: "judge",
			name: "judge",
			api: "typesafe",
			provider: "typesafe",
			baseUrl: "https://judge.example/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		});

		function judge(apiKey: ApiKey, fetch: FetchImpl) {
			return createNativeJudge(judgeModel, { apiKey, fetch }).judge({
				state: { ready: true },
				questions: { q: { type: "noul", instructions: "Is it ready?" } },
			});
		}

		test("a credential failure in a retry's preparation is rethrown without another attempt", async () => {
			const { resolver, calls } = rereadFailing(["judge", "key"].join("-"), true);
			const sent: Sent[] = [];
			const failure = await judge(
				resolver,
				observer(sent, () => new Response("busy", { status: 503 })),
			).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).toContain("key command timed out");
			expect(utils.isCredentialFailure(failure)).toBe(true);
			expect(sent).toHaveLength(1);
			expect(calls()).toBe(2);
		});

		test("an unmarked network failure of a retry is still retried", async () => {
			const { resolver } = rereadFailing(["judge", "key"].join("-"), false);
			const sent: Sent[] = [];
			const result = await judge(
				resolver,
				observer(sent, (_record, count) => {
					if (count === 1) return new Response("busy", { status: 503 });
					if (count === 2) throw new Error("The socket connection was closed unexpectedly");
					return Response.json({
						model: "judge",
						answers: { q: { type: "noul", noul: 1 } },
						usage: { input_tokens: 1, output_tokens: 1 },
					});
				}),
			);
			expect(result.answers.q).toEqual({ type: "noul", noul: 1 });
			expect(sent).toHaveLength(3);
		});
	});

	describe("Antigravity image generation", () => {
		const document = (n: number) => JSON.stringify({ token: source.token(n), projectId: "image-project" });
		const discoveryPath = "/v1internal:fetchAvailableModels";
		const imageStream = () =>
			new Response(
				`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ inlineData: { data: IMAGE, mimeType: "image/png" } }] } }] } })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);

		/** Key-bearing sends only; the keyless version manifest probe is answered 404 and not recorded. */
		function antigravity(sent: Sent[], respond: (record: Sent, count: number) => Response): FetchImpl {
			const record = observer(sent, respond);
			return async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				return url.includes("/v1internal:") ? record(input, init) : new Response(null, { status: 404 });
			};
		}

		test("4.18 Antigravity image: the discovery request sent again 3 s later at preparedFetch carries the new bearer, and generation keeps it", async () => {
			source.emit(document(1));
			const model = await configured("google-gemini-cli");
			const sent: Sent[] = [];
			doubleAtPreparedFetch(() => expire(document(2)));
			await generateAntigravityImage(
				model,
				{ prompt: "a circle" },
				{
					apiKey: registry.resolver(model),
					fetch: antigravity(sent, record =>
						record.url.endsWith(discoveryPath)
							? Response.json({ imageGenerationModelIds: ["advertised-image"] })
							: imageStream(),
					),
				},
			);
			expect(
				sent.map(record => [new URL(record.url).pathname.endsWith(discoveryPath), header(record, "authorization")]),
			).toEqual([
				[true, `Bearer ${source.token(1)}`],
				[true, `Bearer ${source.token(2)}`],
				[false, `Bearer ${source.token(2)}`],
			]);
			expect(sent[1].headers).toEqual(withOwned(sent[0].headers, { Authorization: `Bearer ${source.token(2)}` }));
		});

		test("a credential failure on a later discovery endpoint rejects target resolution instead of falling back to the requested model", async () => {
			const model = await configured("google-gemini-cli");
			const { resolver, calls } = rereadFailing(document(1), true);
			const sent: Sent[] = [];
			const failure = await generateAntigravityImage(
				model,
				{ prompt: "a circle" },
				{ apiKey: resolver, fetch: antigravity(sent, () => new Response(null, { status: 503 })) },
			).catch((error: unknown) => error);
			expect(utils.isCredentialFailure(failure)).toBe(true);
			expect((failure as Error).message).toContain("key command timed out");
			expect(sent.map(record => new URL(record.url).pathname.endsWith(discoveryPath))).toEqual([true]);
			expect(calls()).toBe(2);
		});

		test("an unmarked transient discovery failure still falls back to the requested model", async () => {
			const model = await configured("google-gemini-cli");
			const { resolver } = rereadFailing(document(1), false);
			const sent: Sent[] = [];
			await generateAntigravityImage(
				model,
				{ prompt: "a circle" },
				{
					apiKey: resolver,
					fetch: antigravity(sent, record =>
						record.url.endsWith(discoveryPath) ? new Response(null, { status: 503 }) : imageStream(),
					),
				},
			);
			const generation = sent.find(record => !record.url.endsWith(discoveryPath));
			expect(generation?.url.startsWith(MEDIA_BASE)).toBe(true);
			expect(JSON.parse(generation?.body ?? "{}").model).toBe("media-model");
		});
	});
});

describe("apiKeyMaxAgeSeconds: compaction sends", () => {
	let dir: string;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let source: KeySource;
	const history = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
	const BEDROCK_BASE = "https://bedrock-mantle.us-east-1.api.aws/openai/v1";

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-compaction-"));
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		source = keySource(dir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(baseUrl: string, limited = true): Promise<Model<Api>> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"compaction-provider": {
						api: "openai-responses",
						baseUrl,
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: { "X-Literal": source.token(1) },
						models: [{ id: "compaction-model", name: "Compaction model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("compaction-provider", "compaction-model");
		if (!model) throw new Error(`Expected the configured model: ${JSON.stringify(registry.getError())}`);
		return {
			...model,
			remoteCompaction: { enabled: true, v2StreamingEnabled: true, v2Endpoint: `${baseUrl}/responses` },
		};
	}

	function expire(): void {
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
		source.emit(source.token(2));
	}

	const v2Stream = () =>
		sse([
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "compaction", encrypted_content: "summary" },
			},
			{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
		]);

	interface CompactionRow {
		name: string;
		baseUrl: string;
		seam: (between: () => void) => void;
		/** The seam of the row's no-setting control, when it differs: with no source the request keeps S's path. */
		controlSeam?: (between: () => void) => void;
		send: (model: Model<Api>, apiKey: ApiKey, fetch: FetchImpl) => Promise<unknown>;
		respond: () => Response;
		/** The bearer's name as the request's container keeps it (a `Headers` container lowercases it). */
		bearerHeader?: string;
	}

	const rows: CompactionRow[] = [
		{
			name: "4.23 V2 compaction off Bedrock",
			baseUrl: "https://provider.example/v1",
			// With a source the request goes through the call's transport on S; without one it keeps its own fetch.
			seam: doubleAtTransport,
			controlSeam: doubleAtPreparedFetch,
			send: (model, apiKey, fetch) =>
				withAuth(apiKey, (key, rereadApiKey) =>
					requestCompactionV2Streaming(
						model,
						key,
						buildCompactionV2Request(model, history, "Summarize"),
						undefined,
						{
							rereadApiKey,
							retryWait: async () => {},
							fetch,
						},
					),
				),
			respond: v2Stream,
		},
		{
			name: "4.23 V2 compaction on a Bedrock URL",
			baseUrl: BEDROCK_BASE,
			seam: doubleAtTransport,
			send: (model, apiKey, fetch) =>
				withAuth(apiKey, (key, rereadApiKey) =>
					requestCompactionV2Streaming(
						model,
						key,
						buildCompactionV2Request(model, history, "Summarize"),
						undefined,
						{
							rereadApiKey,
							retryWait: async () => {},
							fetch,
						},
					),
				),
			respond: v2Stream,
		},
		{
			name: "4.23 Responses compaction (V1) off Bedrock",
			baseUrl: "https://provider.example/v1",
			seam: doubleAtTransport,
			controlSeam: doubleAtPreparedFetch,
			send: (model, apiKey, fetch) =>
				withAuth(apiKey, (key, rereadApiKey) =>
					requestOpenAiRemoteCompaction(model, key, history, "Summarize", undefined, { fetch, rereadApiKey }),
				),
			respond: () => Response.json({ output: [{ type: "compaction", encrypted_content: "summary" }] }),
		},
		{
			name: "4.23 custom chat-completions compaction",
			baseUrl: "https://provider.example/v1",
			seam: doubleAtTransport,
			controlSeam: doubleAtPreparedFetch,
			send: (model, apiKey, fetch) =>
				withAuth(apiKey, (key, rereadApiKey) =>
					requestRemoteCompaction(
						"https://summarizer.example/v1/chat/completions",
						{ systemPrompt: "Summarize", prompt: "hi", maxTokens: 16 },
						undefined,
						{ fetch, model, apiKey: key, rereadApiKey },
					),
				),
			respond: () => Response.json({ choices: [{ message: { content: "summary" } }] }),
			bearerHeader: "authorization",
		},
	];

	for (const row of rows) {
		test(`${row.name}: a request sent again 3 s later at its seam carries the new bearer, and every other header keeps its value, casing and place`, async () => {
			const model = await configured(row.baseUrl);
			const sent: Sent[] = [];
			row.seam(expire);
			await row.send(model, registry.resolver(model), observer(sent, row.respond));
			expect(sent).toHaveLength(2);
			const bearerHeader = row.bearerHeader ?? "Authorization";
			expect(sent[0].headers).toEqual(withOwned(sent[0].headers, { [bearerHeader]: `Bearer ${source.token(1)}` }));
			expect(sent[1].headers).toEqual(withOwned(sent[0].headers, { [bearerHeader]: `Bearer ${source.token(2)}` }));
			expect(sent[1].url).toBe(sent[0].url);
			expect(sent[1].body).toBe(sent[0].body);
			expect(source.runs()).toBe(2);
		});

		test(`${row.name} without the setting: the repeated request equals the first, with one command run and one key resolution`, async () => {
			const model = await configured(row.baseUrl, false);
			const resolver = vi.fn(registry.resolver(model));
			const sent: Sent[] = [];
			(row.controlSeam ?? row.seam)(expire);
			await row.send(model, resolver, observer(sent, row.respond));
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual(sent[0]);
			expect(sent[0].headers).toEqual(
				withOwned(sent[0].headers, { [row.bearerHeader ?? "Authorization"]: `Bearer ${source.token(1)}` }),
			);
			expect(source.runs()).toBe(1);
			expect(resolver).toHaveBeenCalledTimes(1);
		});
	}

	describe("V2 compaction retry", () => {
		/** A rereadable key whose first reread fails with a text naming a timeout, when `rereadFails`. */
		function resolver(rereadFails: boolean): { apiKey: ApiKeyResolver; calls: () => number } {
			let calls = 0;
			return {
				apiKey: async () => {
					calls++;
					if (rereadFails && calls === 2) throw new Error("key command timeout after 30 s");
					return { apiKey: ["compaction", "key"].join("-"), rereadable: true };
				},
				calls: () => calls,
			};
		}

		async function compact(apiKey: ApiKey, fetch: FetchImpl): Promise<unknown> {
			const model = await configured("https://provider.example/v1");
			return withAuth(apiKey, (key, rereadApiKey) =>
				requestCompactionV2Streaming(model, key, buildCompactionV2Request(model, history, "Summarize"), undefined, {
					rereadApiKey,
					retryWait: async () => {},
					fetch,
				}),
			);
		}

		test("a credential failure whose text names a timeout ends the attempts instead of being retried", async () => {
			const { apiKey, calls } = resolver(true);
			const sent: Sent[] = [];
			const failure = await compact(
				apiKey,
				observer(sent, () => new Response("overloaded", { status: 503 })),
			).catch((error: unknown) => error);
			expect((failure as Error).message).toContain("key command timeout");
			expect(utils.isCredentialFailure(failure)).toBe(true);
			expect(sent).toHaveLength(1);
			expect(calls()).toBe(2);
		});

		test("an unmarked timeout of a later attempt is still retried", async () => {
			const { apiKey } = resolver(false);
			const sent: Sent[] = [];
			await compact(
				apiKey,
				observer(sent, (_record, count) => {
					if (count === 1) return new Response("overloaded", { status: 503 });
					if (count === 2) throw new Error("request timeout");
					return v2Stream();
				}),
			);
			expect(sent).toHaveLength(3);
		});
	});
});
