/**
 * A dispatch hold whose probe must be read at the wire (`DispatchHold.requiresWireRead`) and that refuses there, after
 * the payload hook ran: nothing reaches the wire, the route makes one attempt with no backoff, and the caller gets
 * what the probe threw, the same object. The refusal's text reads transient on purpose ("timed out", "connection
 * error", "overloaded"), so a retry layer that judges by text alone would send it again.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import http2 from "node:http2";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai";
import * as registry from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import { streamAppleFoundationModels } from "@oh-my-pi/pi-ai/providers/apple-foundation-models";
import { streamFactoryDroid } from "@oh-my-pi/pi-ai/providers/factory-droid";
import {
	clearGitLabDuoDirectAccessCache,
	getGitLabDuoModels,
	streamGitLabDuo,
} from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { streamOpenAIAnthropicShim } from "@oh-my-pi/pi-ai/providers/openai-anthropic-shim";
import * as registerBuiltins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { completeSimple, stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, DispatchHold, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as natives from "@oh-my-pi/pi-natives";
import * as droidGemini from "../src/providers/factory-droid/gemini";
import {
	anthropicChunks,
	captureFetch,
	completionsChunks,
	gemini,
	geminiChunks,
	gptTerra,
	kimiK3,
	responsesChunks,
	sonnet5,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const SOURCE_ID = "test/dispatch-wire-refusal";
/** Under the shortest backoff any retry layer here waits (500 ms). */
const NO_BACKOFF_MS = 450;

afterEach(() => {
	registry.unregisterCustomApis(SOURCE_ID);
});

/** A hold that answers at once and whose probe throws `refusal` once `stale()` says so. */
function staleHold(stale: () => boolean) {
	const refusal = new Error("stale ticket: request timed out, connection error (overloaded)");
	let refusals = 0;
	const hold: DispatchHold = () => {};
	hold.isClosed = () => {
		if (!stale()) return false;
		refusals += 1;
		throw refusal;
	};
	hold.requiresWireRead = true;
	return { hold, refusal, refusals: () => refusals };
}

/** A fetch that is the wire: it records each request and never answers usefully. */
function fakeWire() {
	const requests: string[] = [];
	const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
		requests.push(input instanceof Request ? input.url : String(input));
		return new Response('{"error":{"message":"unreachable"}}', { status: 400 });
	};
	return { fetch: Object.assign(fetchImpl, { preconnect: () => {} }), requests };
}

/** What the caller gets: the error the call failed with, else the refusal its reply carries, else the reply. */
async function reached(call: Promise<AssistantMessage>): Promise<unknown> {
	try {
		const reply = await call;
		return ("dispatchRefusalOf" in AIError ? AIError.dispatchRefusalOf(reply) : undefined) ?? reply;
	} catch (error) {
		return error;
	}
}

/** What ended a call, for a failure message. */
function failure(got: unknown): string {
	if (got instanceof Error) return `${got.name}: ${got.message}`;
	const reply = got as Partial<AssistantMessage> | undefined;
	return `${reply?.stopReason}: ${reply?.errorMessage}`;
}

function model<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	return buildModel({
		id: `${provider}-model`,
		name: `${provider} model`,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		contextWindow: 8192,
		maxTokens: 256,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as Parameters<typeof buildModel>[0]) as Model<TApi>;
}

describe("a refusal at the wire, after the payload hook", () => {
	const routes = [
		{
			route: "anthropic-messages",
			target: model("anthropic-messages", "wire-probe-anthropic", "https://anthropic.invalid"),
		},
		{
			route: "openai-completions (fetchWithRetry)",
			target: model("openai-completions", "wire-probe-openai", "https://openai.invalid/v1"),
		},
		{
			route: "openai-responses (fetchWithRetry)",
			target: model("openai-responses", "wire-probe-responses", "https://responses.invalid/v1"),
		},
	];

	for (const { route, target } of routes) {
		test(`${route}: sends nothing, tries once, and fails with the probe's error`, async () => {
			let hookRan = false;
			const { hold, refusal, refusals } = staleHold(() => hookRan);
			const wire = fakeWire();
			const started = performance.now();
			const got = await reached(
				streamSimple(target, context, {
					apiKey: "test-key",
					fetch: wire.fetch,
					beforeDispatch: hold,
					onPayload: () => {
						hookRan = true;
						return undefined;
					},
				}).result(),
			);
			const elapsed = performance.now() - started;

			expect(hookRan).toBe(true);
			expect(wire.requests).toEqual([]);
			expect(refusals()).toBe(1);
			expect(elapsed).toBeLessThan(NO_BACKOFF_MS);
			expect(got).toBe(refusal);
		});
	}

	// The provider entry, as the bridge's own tests call it: the reply it ends on carries the refusal.
	test("apple-foundation-models: the on-device call never starts", async () => {
		const generate = spyOn(natives, "appleFmGenerate").mockImplementation((_request, callback) => {
			callback(null, JSON.stringify({ type: "done" }));
			return 1;
		});
		const cancel = spyOn(natives, "appleFmCancel").mockImplementation(() => {});
		try {
			let hookRan = false;
			const { hold, refusal, refusals } = staleHold(() => hookRan);
			const started = performance.now();
			const got = await reached(
				streamAppleFoundationModels(model("apple-foundation-models", "apple", ""), context, {
					beforeDispatch: hold,
					onPayload: () => {
						hookRan = true;
						return undefined;
					},
				}).result(),
			);

			expect(hookRan).toBe(true);
			expect(generate).toHaveBeenCalledTimes(0);
			expect(refusals()).toBe(1);
			expect(performance.now() - started).toBeLessThan(NO_BACKOFF_MS);
			expect(got).toBe(refusal);
		} finally {
			generate.mockRestore();
			cancel.mockRestore();
		}
	});

	test("retryTransientCompletion runs a refused completion once", async () => {
		let hookRan = false;
		const { hold, refusal } = staleHold(() => hookRan);
		const wire = fakeWire();
		let runs = 0;
		const target = model("openai-completions", "wire-probe-oneshot", "https://oneshot.invalid/v1");
		const got = await reached(
			retryTransientCompletion(
				() => {
					runs += 1;
					return completeSimple(target, context, {
						apiKey: "test-key",
						fetch: wire.fetch,
						beforeDispatch: hold,
						onPayload: () => {
							hookRan = true;
							return undefined;
						},
					});
				},
				{ baseDelayMs: 1 },
			),
		);

		expect(runs).toBe(1);
		expect(wire.requests).toEqual([]);
		expect(got).toBe(refusal);
	});
});

describe("an Anthropic client the caller injected", () => {
	const target = model("anthropic-messages", "wire-probe-injected", "https://injected.invalid");

	function injected() {
		let creates = 0;
		const client = {
			messages: {
				create() {
					creates += 1;
					throw new Error("the injected client sent the request");
				},
			},
		};
		return { client, creates: () => creates };
	}

	test("is refused with a typed error, before it sends, when the hold must be read at the wire", async () => {
		const { hold } = staleHold(() => false);
		const { client, creates } = injected();
		const got = await reached(stream(target, context, { apiKey: "test-key", client, beforeDispatch: hold }).result());

		expect(creates()).toBe(0);
		expect(got instanceof Error ? got.name : got).toBe("WireReadUnsupportedError");
		expect("isDispatchRefusal" in AIError && AIError.isDispatchRefusal(got)).toBe(true);
	});

	test("control: sends through the injected client when the hold needs no wire read", async () => {
		const hold: DispatchHold = () => {};
		hold.isClosed = () => false;
		const { client, creates } = injected();
		await reached(stream(target, context, { apiKey: "test-key", client, beforeDispatch: hold }).result());

		expect(creates()).toBe(1);
	});
});

describe("an extension's custom API that does not read the hold at its own wire", () => {
	const api = "wire-probe-extension";
	const target = { ...model("openai-completions", "wire-probe-extension", ""), api } as Model<Api>;

	function registerExtension() {
		let calls = 0;
		registry.registerCustomApi(
			api,
			(called, _context) => {
				calls += 1;
				const events = new AssistantMessageEventStream();
				queueMicrotask(() =>
					events.push({
						type: "done",
						reason: "stop",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
							api: called.api,
							provider: called.provider,
							model: called.id,
							timestamp: 0,
							stopReason: "stop",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						},
					}),
				);
				return events;
			},
			SOURCE_ID,
		);
		return () => calls;
	}

	test("a ticket gone stale while its request waited on the hold calls the extension zero times", async () => {
		const calls = registerExtension();
		let answered = false;
		const { hold, refusal } = staleHold(() => answered);
		const asked: DispatchHold = Object.assign(
			() => {
				answered = true;
				return hold();
			},
			{ isClosed: hold.isClosed, requiresWireRead: true as const },
		);
		const got = await reached(stream(target, context, { beforeDispatch: asked }).result());

		expect(answered).toBe(true);
		expect(calls()).toBe(0);
		expect(got).toBe(refusal);
	});

	test("control: an open probe calls the extension once", async () => {
		const calls = registerExtension();
		const { hold } = staleHold(() => false);
		const reply = await stream(target, context, { beforeDispatch: hold }).result();

		expect(calls()).toBe(1);
		expect(reply.stopReason).toBe("stop");
	});
});

describe("Codex", () => {
	const originalWebSocket = globalThis.WebSocket;
	afterEach(() => {
		globalThis.WebSocket = originalWebSocket;
	});

	function codexModel(preferWebsockets: boolean): Model<"openai-codex-responses"> {
		return buildModel({
			id: "gpt-6-sol",
			name: "GPT-6 Sol",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272000,
			maxTokens: 128000,
		});
	}

	function codexToken(): string {
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		return `aaa.${payload}.bbb`;
	}

	/** A Responses WebSocket that opens at once and records the type of every frame it is given to send. */
	class WireSocket {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;
		static frames: string[] = [];
		readyState = WireSocket.CONNECTING;
		binaryType = "nodebuffer";
		onopen: ((event: Event) => void) | null = null;
		onmessage: ((event: MessageEvent) => void) | null = null;
		onerror: ((event: Event) => void) | null = null;
		onclose: ((event: CloseEvent) => void) | null = null;

		constructor() {
			queueMicrotask(() => {
				this.readyState = WireSocket.OPEN;
				this.onopen?.(new Event("open"));
			});
		}

		send(data: string): void {
			WireSocket.frames.push(String((JSON.parse(data) as { type?: unknown }).type));
		}

		close(): void {
			this.readyState = WireSocket.CLOSED;
		}
	}

	test("SSE (fetchWithRetry): sends nothing, tries once, and fails with the probe's error", async () => {
		let hookRan = false;
		const { hold, refusal, refusals } = staleHold(() => hookRan);
		const wire = fakeWire();
		const started = performance.now();
		const got = await reached(
			streamSimple(codexModel(false), context, {
				apiKey: codexToken(),
				fetch: wire.fetch,
				beforeDispatch: hold,
				onPayload: () => {
					hookRan = true;
					return undefined;
				},
			}).result(),
		);

		expect(hookRan).toBe(true);
		expect(wire.requests).toEqual([]);
		expect(refusals()).toBe(1);
		expect(performance.now() - started).toBeLessThan(NO_BACKOFF_MS);
		expect(got).toBe(refusal);
	});

	test("WebSocket: a refused response.create is sent on no transport and recovered by nothing", async () => {
		WireSocket.frames = [];
		globalThis.WebSocket = WireSocket as unknown as typeof WebSocket;
		let hookRan = false;
		const { hold, refusal, refusals } = staleHold(() => hookRan);
		const wire = fakeWire();
		const got = await reached(
			streamSimple(codexModel(true), context, {
				apiKey: codexToken(),
				sessionId: "wire-probe-codex",
				providerSessionState: new Map(),
				fetch: wire.fetch,
				beforeDispatch: hold,
				onPayload: () => {
					hookRan = true;
					return undefined;
				},
			}).result(),
		);

		expect(hookRan).toBe(true);
		expect(WireSocket.frames.filter(type => type === "response.create")).toEqual([]);
		expect(wire.requests).toEqual([]);
		expect(refusals()).toBe(1);
		expect(got).toBe(refusal);
	});
});

describe("Gemini CLI", () => {
	const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;
	afterEach(() => {
		unregisterOAuthProviders(SOURCE_ID);
		if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
		else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
	});

	function geminiModel(id: string, provider: string, baseUrl: string): Model<"google-gemini-cli"> {
		return buildModel({
			id,
			name: id,
			api: "google-gemini-cli",
			provider,
			baseUrl,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});
	}

	const routes = [
		{
			route: "Cloud Code (fetchWithRetry)",
			target: geminiModel("gemini-2.5-pro", "google-gemini-cli", "https://cloudcode-pa.googleapis.com"),
		},
		{
			route: "Antigravity, two endpoints (endpoint walk)",
			target: geminiModel("gemini-3-flash", "google-antigravity", "https://daily-cloudcode-pa.googleapis.com"),
		},
	];

	for (const { route, target } of routes) {
		test(`${route}: sends nothing, asks one endpoint once, and fails with the probe's error`, async () => {
			// Antigravity is paused in its auth rules; an extension that registers its own login under the id takes it
			// back, which is how a request reaches its endpoint walk.
			if (target.provider === "google-antigravity") {
				registerOAuthProvider({
					id: "google-antigravity",
					name: "Antigravity (extension login)",
					sourceId: SOURCE_ID,
					login: async () => ({ refresh: "refresh", access: "access", expires: Date.now() + 60_000 }),
				});
			}
			// Keeps the client-version lookup off the wire fetch.
			process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
			let hookRan = false;
			const { hold, refusal, refusals } = staleHold(() => hookRan);
			const wire = fakeWire();
			const started = performance.now();
			const got = await reached(
				stream(target, context, {
					apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
					antigravityEndpointMode: "auto",
					fetch: wire.fetch,
					beforeDispatch: hold,
					onPayload: () => {
						hookRan = true;
						return undefined;
					},
				} as Parameters<typeof stream>[2]).result(),
			);

			// A request that ends before the payload hook tests nothing here: say what ended it.
			expect(hookRan ? "the payload hook ran" : failure(got)).toBe("the payload hook ran");
			expect(wire.requests).toEqual([]);
			expect(refusals()).toBe(1);
			expect(performance.now() - started).toBeLessThan(NO_BACKOFF_MS);
			expect(got).toBe(refusal);
		});
	}
});

describe("Cursor HTTP/2 run request", () => {
	const target = model("cursor-agent", "cursor", "https://cursor.invalid");

	/** The half of an HTTP/2 stream this fixture answers: it never replies, so only its open, writes and close matter. */
	type FakeStream = EventEmitter & {
		closed: boolean;
		writableEnded: boolean;
		write(): void;
		end(): void;
		close(): void;
	};

	function fakeSession(onRequest: (request: FakeStream) => void, onWrite: () => void) {
		return Object.assign(new EventEmitter(), {
			request(): FakeStream {
				const request: FakeStream = Object.assign(new EventEmitter(), {
					closed: false,
					writableEnded: false,
					write() {
						onWrite();
					},
					end() {
						request.writableEnded = true;
					},
					close() {
						request.closed = true;
					},
				});
				onRequest(request);
				return request;
			},
			close() {},
		});
	}

	test("a hold that refuses after the stream opened writes no run request on it, and closes it", async () => {
		const abort = new AbortController();
		let opened: FakeStream | undefined;
		let writes = 0;
		const connect = spyOn(http2, "connect").mockImplementation((() =>
			fakeSession(
				request => {
					opened = request;
				},
				() => {
					writes += 1;
					// The stream never answers: a run request that went out ends the turn here.
					setImmediate(() => abort.abort());
				},
			)) as unknown as typeof http2.connect);
		try {
			const { hold, refusal, refusals } = staleHold(() => opened !== undefined);
			const got = await reached(
				stream(target, context, {
					apiKey: "fake",
					transport: "http2",
					beforeDispatch: hold,
					signal: abort.signal,
				} as Parameters<typeof stream>[2]).result(),
			);

			expect(opened).toBeDefined();
			expect(writes).toBe(0);
			expect(refusals()).toBe(1);
			expect(got).toBe(refusal);
			expect(opened?.closed).toBe(true);
		} finally {
			connect.mockRestore();
		}
	});
});

/**
 * A provider that routes a request to another provider's stream hands that stream the caller's hold, so a send site
 * of the routed provider that reads `options.beforeDispatch` itself (the Responses WebSocket, an injected client's
 * refusal) reads it. Their HTTP requests read the hold in the transport fetch either way.
 */
describe("a provider that routes to another provider hands it the hold", () => {
	afterEach(() => {
		clearGitLabDuoDirectAccessCache();
		mock.restore();
	});

	function openHold(): DispatchHold {
		const hold: DispatchHold = () => {};
		hold.isClosed = () => false;
		hold.requiresWireRead = true;
		return hold;
	}

	const stop = () => {
		throw new Error("stop after the routed call");
	};

	const duoRoutes = [
		["duo-chat-sonnet-4-5", "streamAnthropic"],
		["duo-chat-gpt-5-1", "streamOpenAICompletions"],
		["duo-chat-gpt-5-codex", "streamOpenAIResponses"],
	] as const;
	for (const [alias, routed] of duoRoutes) {
		test(`GitLab Duo ${alias} → ${routed}`, async () => {
			const target = getGitLabDuoModels().find(candidate => candidate.id === alias);
			if (!target) throw new Error(`GitLab Duo model ${alias} is missing`);
			const spy = spyOn(registerBuiltins, routed);
			const hold = openHold();
			await streamGitLabDuo(target, context, {
				apiKey: "gitlab-token",
				beforeDispatch: hold,
				onPayload: stop,
				fetch: async input => {
					if (String(input).includes("/direct_access")) {
						return new Response(JSON.stringify({ token: "direct-access-token", headers: {} }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					throw new Error("the payload hook stops the request before the proxy");
				},
			}).result();

			expect(spy).toHaveBeenCalledTimes(1);
			expect((spy.mock.calls[0]?.[2] as { beforeDispatch?: unknown } | undefined)?.beforeDispatch).toBe(hold);
		});
	}

	const droidWires = [
		["completions", kimiK3, completionsChunks("OK", "kimi-k3"), "streamOpenAICompletions"],
		["responses", gptTerra, responsesChunks("OK"), "streamOpenAIResponses"],
		["messages", sonnet5, anthropicChunks("OK"), "streamAnthropic"],
	] as const;
	for (const [wire, droidModel, chunks, routed] of droidWires) {
		test(`Factory Droid ${wire} wire → ${routed}`, async () => {
			const spy = spyOn(registerBuiltins, routed);
			const hold = openHold();
			await streamFactoryDroid(droidModel(), context, {
				apiKey: WORKOS_TOKEN,
				fetch: captureFetch([], [...chunks]),
				beforeDispatch: hold,
			}).result();

			expect(spy).toHaveBeenCalledTimes(1);
			expect((spy.mock.calls[0]?.[2] as { beforeDispatch?: unknown } | undefined)?.beforeDispatch).toBe(hold);
		});
	}

	test("Factory Droid generate wire → streamFactoryDroidGemini", async () => {
		const spy = spyOn(droidGemini, "streamFactoryDroidGemini");
		const hold = openHold();
		await streamFactoryDroid(gemini(), context, {
			apiKey: WORKOS_TOKEN,
			fetch: captureFetch([], geminiChunks("OK")),
			beforeDispatch: hold,
		}).result();

		expect(spy).toHaveBeenCalledTimes(1);
		expect((spy.mock.calls[0]?.[2] as { beforeDispatch?: unknown } | undefined)?.beforeDispatch).toBe(hold);
	});

	const shimFormats = [
		["anthropic", "streamAnthropic"],
		["openai", "streamOpenAICompletions"],
	] as const;
	for (const [format, routed] of shimFormats) {
		test(`the OpenAI/Anthropic shim (Kimi, Synthetic), ${format} format → ${routed}`, async () => {
			const spy = spyOn(registerBuiltins, routed);
			const hold = openHold();
			await streamOpenAIAnthropicShim(
				model("openai-completions", "wire-probe-shim", "https://shim.invalid/v1"),
				context,
				{ apiKey: "shim-key", format, beforeDispatch: hold, onPayload: stop, fetch: fakeWire().fetch },
				{ anthropicBaseUrl: "https://shim.invalid/anthropic", defaultFormat: "openai" },
			).result();

			expect(spy).toHaveBeenCalledTimes(1);
			expect((spy.mock.calls[0]?.[2] as { beforeDispatch?: unknown } | undefined)?.beforeDispatch).toBe(hold);
		});
	}
});
