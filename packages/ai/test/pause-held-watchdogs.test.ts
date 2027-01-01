import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as http2 from "node:http2";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { GetUserJwtResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { pollOpenAIResponsesResultForCompletion } from "../src/providers/openai-responses";
import { readOpenRouterGenerationError } from "../src/providers/openrouter-generation";
import { stream } from "../src/stream";
import type { Api, AssistantMessage, Context, FetchImpl, ModelSpec, OptionsForApi } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";
import { transportFetch } from "../src/utils/transport-fetch";

/**
 * A request that a dispatch hold keeps back inside the transport, after its provider armed the timers that bound the
 * wait for a response: held far past every budget it still goes out once the hold opens, and a provider that then
 * stalls is still timed out.
 *
 * Bun's fake timers cover `setTimeout`, `Date` and `AbortSignal.timeout`; the real `setImmediate` lets the async chains
 * between them run.
 */

const realSetImmediate = globalThis.setImmediate;
const BUDGET_MS = 1_000;

/** Lets every pending async chain run to its next timer or I/O wait. */
async function settle(): Promise<void> {
	for (let round = 0; round < 25; round++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		realSetImmediate(resolve);
		await promise;
	}
}

/** `/pause` engaged after the first `passes` holds: every later hold parks until `release`. */
function pauseAfter(passes: number) {
	let calls = 0;
	let parks = 0;
	let open = false;
	const parked = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		hold: (): Promise<void> | undefined => {
			calls++;
			if (open || calls <= passes) return undefined;
			parks++;
			parked.resolve();
			return gate.promise;
		},
		parked: parked.promise,
		/** Holds that parked; a watchdog firing during the pause shows up as a retry parking again. */
		get parks() {
			return parks;
		},
		release: () => {
			open = true;
			gate.resolve();
		},
	};
}

/** A request the provider accepted and never answers; it rejects only when its signal aborts. */
function stall(signal: AbortSignal | null | undefined): Promise<Response> {
	const pending = Promise.withResolvers<Response>();
	if (signal?.aborted) pending.reject(signal.reason);
	signal?.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
	return pending.promise;
}

interface TrackedStream {
	/** The stream's final message, once it settles. */
	readonly settled: AssistantMessage | undefined;
}

function track(response: AssistantMessageEventStream): TrackedStream {
	let settled: AssistantMessage | undefined;
	void response.result().then(message => {
		settled = message;
	});
	return {
		get settled() {
			return settled;
		},
	};
}

/** Advances the clock a budget at a time until the stream settles, so retries and backoffs can play out. */
async function advanceUntilSettled(tracked: TrackedStream): Promise<void> {
	for (let step = 0; step < 40 && !tracked.settled; step++) {
		vi.advanceTimersByTime(BUDGET_MS);
		await settle();
	}
}

function urlOf(input: string | URL | Request): string {
	return input instanceof Request ? input.url : String(input);
}

const common = {
	name: "held watchdog fixture",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1_000,
};
const context: Context = { systemPrompt: ["test"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const devinAuth = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));

interface HeldCase {
	name: string;
	spec: ModelSpec<Api>;
	options: Record<string, unknown>;
	/** Answers traffic that is not the inference request (session tokens). */
	answer?: (url: string) => Response | undefined;
	/** Checked against the inference request's URL. */
	wireUrl?: RegExp;
}

const cases: HeldCase[] = [
	{
		name: "Bedrock",
		spec: {
			...common,
			id: "amazon.nova-lite-v1:0",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		},
		options: { bearerToken: "fake" },
		wireUrl: /converse-stream$/,
	},
	{
		name: "Bedrock compaction",
		spec: {
			...common,
			id: "anthropic.claude-sonnet-4-5",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			compat: { supportsServerCompaction: true },
		},
		options: { bearerToken: "fake", anthropicCompaction: {} },
		wireUrl: /invoke-with-response-stream$/,
	},
	{
		name: "Google shared",
		spec: {
			...common,
			id: "gemini-3-flash",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.example/v1beta",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "Google Vertex",
		spec: {
			...common,
			id: "gemini-2.5-flash",
			api: "google-vertex",
			provider: "google-vertex",
			baseUrl: "https://vertex.example",
		},
		options: { apiKey: "fake", project: "p", location: "us-central1" },
	},
	{
		name: "Ollama",
		spec: {
			...common,
			id: "llama-local",
			api: "ollama-chat",
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "Anthropic",
		spec: {
			...common,
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.example",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "OpenAI completions",
		spec: {
			...common,
			id: "gpt-4o-mini",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.example/v1",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "OpenAI responses",
		spec: {
			...common,
			id: "gpt-4o-mini",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.example/v1",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "Azure OpenAI responses",
		spec: {
			...common,
			id: "gpt-4o-mini",
			api: "azure-openai-responses",
			provider: "azure-openai-responses",
			baseUrl: "https://held.openai.azure.com/openai/v1",
		},
		options: { apiKey: "fake" },
	},
	{
		name: "Devin",
		spec: {
			...common,
			id: "devin-test",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.example",
		},
		options: { apiKey: "fake" },
		answer: url => (url.includes("GetUserJwt") ? new Response(devinAuth) : undefined),
	},
];

describe("held time is excluded from every watchdog before the wire", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	for (const entry of cases) {
		it(`${entry.name}: a pause past the first-event budget sends the request on resume, and a stall after it still times out`, async () => {
			const pause = pauseAfter(1);
			const wireUrls: string[] = [];
			let abortedAtWire = false;
			const wired = Promise.withResolvers<void>();
			const fetch: FetchImpl = async (input, init) => {
				const url = urlOf(input);
				const answered = entry.answer?.(url);
				if (answered) return answered;
				wireUrls.push(url);
				abortedAtWire ||= init?.signal?.aborted ?? false;
				wired.resolve();
				return stall(init?.signal);
			};
			const tracked = track(
				stream(buildModel(entry.spec), context, {
					...entry.options,
					streamFirstEventTimeoutMs: BUDGET_MS,
					streamIdleTimeoutMs: BUDGET_MS,
					maxHttpAttempts: 1,
					maxRetryDelayMs: 1,
					providerRetryWait: async () => {},
					beforeDispatch: pause.hold,
					fetch,
				} as OptionsForApi<Api>),
			);

			await pause.parked;
			vi.advanceTimersByTime(BUDGET_MS * 10);
			await settle();
			const parks = pause.parks;
			vi.advanceTimersByTime(BUDGET_MS * 10);
			await settle();
			expect(tracked.settled?.errorMessage).toBeUndefined();
			expect(wireUrls).toEqual([]);
			// A watchdog that fired during the pause would have re-dispatched a retry.
			expect(pause.parks).toBe(parks);

			pause.release();
			await wired.promise;
			expect(abortedAtWire).toBe(false);
			if (entry.wireUrl) expect(wireUrls[0]).toMatch(entry.wireUrl);

			await advanceUntilSettled(tracked);
			expect(tracked.settled?.stopReason).toBe("error");
			expect(tracked.settled?.errorMessage).toMatch(/timed out|stalled/i);
		});
	}
});

/** Cursor's transport does not go through the transport fetch: the provider asks the hold itself. */
describe("Cursor HTTP/2: held time is excluded from the stream watchdog", () => {
	let server: http2.Http2Server | undefined;
	const sessions = new Set<http2.Http2Session>();

	afterEach(async () => {
		vi.useRealTimers();
		for (const session of sessions) session.destroy();
		sessions.clear();
		const closing = server;
		server = undefined;
		if (!closing) return;
		const closed = Promise.withResolvers<void>();
		closing.close(() => closed.resolve());
		await closed.promise;
	});

	it("sends the turn on resume and still times out a server that then goes silent", async () => {
		let requests = 0;
		server = http2.createServer();
		server.on("session", session => {
			sessions.add(session);
			session.on("close", () => sessions.delete(session));
		});
		server.on("stream", (providerStream: http2.ServerHttp2Stream) => {
			requests++;
			providerStream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		});
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("expected an HTTP/2 fixture address");

		vi.useFakeTimers();
		const pause = pauseAfter(1);
		const tracked = track(
			stream(
				buildModel({
					...common,
					id: "claude-sonnet-4",
					api: "cursor-agent",
					provider: "cursor",
					baseUrl: `http://127.0.0.1:${address.port}`,
				}),
				context,
				{
					apiKey: "fake",
					transport: "http2",
					streamFirstEventTimeoutMs: BUDGET_MS,
					streamIdleTimeoutMs: BUDGET_MS,
					providerRetryWait: async () => {},
					beforeDispatch: pause.hold,
				} as OptionsForApi<Api>,
			),
		);

		await pause.parked;
		vi.advanceTimersByTime(BUDGET_MS * 10);
		await settle();
		expect(tracked.settled?.errorMessage).toBeUndefined();
		expect(requests).toBe(0);

		pause.release();
		while (requests === 0) await settle();
		await advanceUntilSettled(tracked);
		expect(tracked.settled?.stopReason).toBe("error");
		expect(tracked.settled?.errorMessage).toMatch(/timed out/i);
	});
});

/** Requests that follow a response, each with a time budget of its own. */
describe("a held follow-up request keeps its budget", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const responsesModel = buildModel({
		...common,
		id: "gpt-4o-mini",
		api: "openai-responses",
		provider: "openrouter",
		baseUrl: "https://openrouter.example/api/v1",
	});

	it("a stored-result poll held past its attempt timeout and the recovery deadline still adopts the result", async () => {
		const pause = pauseAfter(0);
		const fetchImpl = transportFetch(
			responsesModel,
			async () => new Response(JSON.stringify({ id: "resp_held", status: "completed", output: [] })),
			undefined,
			undefined,
			pause.hold,
		);
		let adopted: Record<string, unknown> | undefined;
		let done = false;
		void pollOpenAIResponsesResultForCompletion({
			fetchImpl,
			url: "https://openrouter.example/api/v1/responses/resp_held",
			headers: {},
			responseId: "resp_held",
			wait: async () => {},
		}).then(result => {
			adopted = result;
			done = true;
		});

		await pause.parked;
		vi.advanceTimersByTime(10 * 60_000);
		await settle();
		expect(done).toBe(false);
		pause.release();
		while (!done) await settle();
		expect(adopted).toMatchObject({ id: "resp_held", status: "completed" });
	});

	it("an OpenRouter generation lookup held past its 2 s budget still reads the native failure", async () => {
		const pause = pauseAfter(0);
		const fetch = transportFetch(
			responsesModel,
			async () =>
				new Response(JSON.stringify({ data: { id: "gen_held", native_finish_reason: "MALFORMED_FUNCTION_CALL" } })),
			undefined,
			undefined,
			pause.hold,
		);
		let found: string | undefined;
		let done = false;
		void readOpenRouterGenerationError({
			baseUrl: "https://openrouter.example/api/v1",
			headers: {},
			responseId: "gen_held",
			fetch,
			signal: new AbortController().signal,
		}).then(result => {
			found = result;
			done = true;
		});

		await pause.parked;
		vi.advanceTimersByTime(10_000);
		await settle();
		expect(done).toBe(false);
		pause.release();
		while (!done) await settle();
		expect(found).toContain("gen_held");
	});
});
