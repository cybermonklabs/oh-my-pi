/**
 * The first-event bound a configured entry's `compat` sets. A models.yml entry
 * gives `streamFirstEventTimeoutMs` (and usually `streamIdleTimeoutMs`); the
 * provider must honour it as the floor of the first-event deadline, not fall
 * back to the built-in default. Each row reads the bound the provider computed
 * (the SDK request timeout, or the request's `X-Stainless-Timeout` header), or
 * runs a fake clock past it, so no row waits for a real deadline.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessagesClient } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { getStreamFirstEventTimeoutMs } from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import { sayHiContext as context, fakeClient, anthropicSonnet as model, textEvents } from "./helpers/tai10-anthropic";

const ENV_KEYS = [
	"PI_STREAM_IDLE_TIMEOUT_MS",
	"PI_OPENAI_STREAM_IDLE_TIMEOUT_MS",
	"PI_STREAM_FIRST_EVENT_TIMEOUT_MS",
	"PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS",
];

/** The built-in first-event default: the stream variables are unset in every row. */
function builtInFirstEventMs(): number {
	const bound = getStreamFirstEventTimeoutMs();
	if (bound === undefined) throw new Error("no built-in first-event default");
	return bound;
}

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, Bun.env[key]);
		delete Bun.env[key];
	}
});

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
});

interface EntryCompat {
	streamFirstEventTimeoutMs?: number;
	streamIdleTimeoutMs?: number;
	replayUnsignedThinking?: boolean;
	supportsLongCacheRetention?: boolean;
}

/** An anthropic-messages entry whose models.yml `compat` block is `compat`, resolved by the catalog. */
const configuredAnthropic = (compat: EntryCompat): Model<"anthropic-messages"> =>
	buildModel({ ...model, compat: { ...model.compatConfig, ...compat } } as ModelSpec<"anthropic-messages">);

/** The first-event bound one Anthropic request ran with: the SDK request timeout derived from it. */
async function anthropicFirstEventBound(
	testModel: Model<"anthropic-messages">,
	options: { streamFirstEventTimeoutMs?: number } = {},
): Promise<number | undefined> {
	const { client, calls } = fakeClient(() => textEvents("bounded"));
	const result = await streamAnthropic(testModel, context, { client, ...options }).result();
	expect(result.stopReason).toBe("stop");
	expect(calls).toHaveLength(1);
	return calls[0]?.options?.timeout;
}

/**
 * Sends one request through the real client to a server that holds its response headers, runs the fake clock
 * `ms` forward, and returns whether anything ended that request by then. The caller's abort then ends the stream.
 */
async function heldRequestEndedWithin(testModel: Model<"anthropic-messages">, ms: number): Promise<boolean> {
	vi.useFakeTimers();
	const controller = new AbortController();
	const signals: AbortSignal[] = [];
	// The server never sends its headers: the request ends only when its signal aborts.
	const fetch: FetchImpl = (_input, init) => {
		const { promise, reject } = Promise.withResolvers<Response>();
		const signal = init?.signal;
		if (signal) {
			signals.push(signal);
			const abortError = new DOMException("The operation was aborted.", "AbortError");
			signal.addEventListener("abort", () => reject(abortError), { once: true });
		}
		return promise;
	};
	const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch });
	const resultPromise = streamAnthropic(testModel, context, { client, signal: controller.signal }).result();
	for (let i = 0; i < 1000 && signals.length === 0; i++) await Promise.resolve();
	expect(signals).toHaveLength(1);

	vi.advanceTimersByTime(ms);
	for (let i = 0; i < 100; i++) await Promise.resolve();
	const ended = signals[0].aborted;

	controller.abort();
	await resultPromise;
	return ended;
}

const FIRST_EVENT_TIMEOUT = "Anthropic stream timed out while waiting for the first event";

/** The bytes of `events` as the Messages API streams them. */
function sseBytes(events: readonly Record<string, unknown>[]): Uint8Array {
	return new TextEncoder().encode(
		events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
}

/** An `onResponse` hook that returns `ms` later on the fake clock. */
function hookReturningAfter(ms: number): () => Promise<void> {
	return () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, ms);
		return promise;
	};
}

/** An `onResponse` hook that never returns. */
const hookNeverReturning = (): Promise<void> => Promise.withResolvers<void>().promise;

interface LateHeadersServer {
	/** When the server sends its response headers, in ms after the request. */
	headersAtMs: number;
	/**
	 * What it sends at `eventsAtMs` (with the headers when not later), then it ends the body; without events the body
	 * stays open and silent.
	 */
	events?: readonly Record<string, unknown>[];
	eventsAtMs?: number;
}

/**
 * Sends a request (no provider retry unless `attempts` allows it) through the real client to a server that answers
 * each attempt as `server` says, on a fake clock. `headers()` moves the clock to the headers and waits until the stream
 * reads the body, or until it calls `onResponse`; `at(ms)` moves it to `ms` after the request and returns the stream
 * result once it has settled; `cancel()` aborts as the caller; `end()` aborts and returns the result. `bodyCancelled`
 * says whether the client side cancelled each attempt's body; `earlierBodiesCancelled`, at each fetch after the first,
 * whether every earlier body was cancelled by then.
 */
async function lateHeadersRequest(
	testModel: Model<"anthropic-messages">,
	server: LateHeadersServer,
	onResponse?: () => Promise<void>,
	attempts = 1,
) {
	vi.useFakeTimers();
	const controller = new AbortController();
	let fetches = 0;
	let bodyRead = false;
	let responded = false;
	const bodyCancelled: boolean[] = [];
	const earlierBodiesCancelled: boolean[] = [];
	const abortError = () => new DOMException("The operation was aborted.", "AbortError");
	const fetch: FetchImpl = (_input, init) => {
		const attempt = fetches++;
		if (attempt > 0) earlierBodiesCancelled.push(bodyCancelled.slice(0, attempt).every(Boolean));
		bodyCancelled[attempt] = false;
		const signal = init?.signal ?? undefined;
		const { promise, resolve, reject } = Promise.withResolvers<Response>();
		signal?.addEventListener("abort", () => reject(abortError()), { once: true });
		setTimeout(() => {
			const body = new ReadableStream<Uint8Array>(
				{
					start(stream) {
						const { events, eventsAtMs } = server;
						if (!events || eventsAtMs === undefined) return;
						const send = () => {
							stream.enqueue(sseBytes(events));
							stream.close();
						};
						if (eventsAtMs <= server.headersAtMs) send();
						else setTimeout(send, eventsAtMs - server.headersAtMs);
					},
					pull() {
						bodyRead = true;
					},
					cancel() {
						bodyCancelled[attempt] = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const headers = { "content-type": "text/event-stream", "request-id": "req_late" };
			resolve(new Response(body, { status: 200, headers }));
		}, server.headersAtMs);
		return promise;
	};
	const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 0, fetch });
	let settled: AssistantMessage | undefined;
	const resultPromise = streamAnthropic(testModel, context, {
		client,
		signal: controller.signal,
		maxHttpAttempts: attempts,
		providerRetryWait: async () => {},
		...(onResponse
			? {
					onResponse: async () => {
						responded = true;
						await onResponse();
					},
				}
			: {}),
	}).result();
	void resultPromise.then(message => {
		settled = message;
	});
	for (let i = 0; i < 1000 && fetches === 0; i++) await Promise.resolve();
	expect(fetches).toBe(1);

	let clockMs = 0;
	const advanceTo = (ms: number): void => {
		if (ms > clockMs) vi.advanceTimersByTime(ms - clockMs);
		clockMs = ms;
	};
	return {
		bodyCancelled,
		earlierBodiesCancelled,
		get fetches() {
			return fetches;
		},
		async headers(): Promise<void> {
			advanceTo(server.headersAtMs);
			for (let i = 0; i < 10_000 && !bodyRead && !responded; i++) await Promise.resolve();
			expect(bodyRead || responded).toBe(true);
		},
		async at(ms: number): Promise<AssistantMessage | undefined> {
			advanceTo(ms);
			for (let i = 0; i < 10_000 && settled === undefined; i++) await Promise.resolve();
			return settled;
		},
		cancel(): void {
			controller.abort();
		},
		async end(): Promise<AssistantMessage> {
			controller.abort();
			return resultPromise;
		},
	};
}

describe("anthropic first-event bound from compat", () => {
	it("takes a 300 s bound from a gateway entry's 300 s first-event and idle compat", async () => {
		// A model-gateway provider entry's whole compat block, as its models.yml gives it.
		const gatewayEntryCompat = {
			replayUnsignedThinking: false,
			supportsLongCacheRetention: true,
			streamFirstEventTimeoutMs: 300_000,
			streamIdleTimeoutMs: 300_000,
		};
		expect(await anthropicFirstEventBound(configuredAnthropic(gatewayEntryCompat))).toBe(300_000);
	});

	it("takes the bound from the resolved model's compat", async () => {
		// 120 s is below both built-in defaults this line has had (300 s and 900 s), so only the compat value gives it.
		const resolved = {
			...model,
			compat: { ...model.compat, streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 },
		} satisfies Model<"anthropic-messages">;
		expect(await anthropicFirstEventBound(resolved)).toBe(120_000);
	});

	it("keeps the idle timeout as the floor of a shorter compat first-event bound", async () => {
		const bound = await anthropicFirstEventBound(
			configuredAnthropic({ streamFirstEventTimeoutMs: 60_000, streamIdleTimeoutMs: 200_000 }),
		);
		expect(bound).toBe(200_000);
	});

	it("sends the longest timer as the request timeout when compat sets the first-event bound to 0", async () => {
		// Not undefined: the client would apply its own 600 s pre-response default.
		expect(await anthropicFirstEventBound(configuredAnthropic({ streamFirstEventTimeoutMs: 0 }))).toBe(
			MAX_TIMER_DELAY_MS,
		);
	});

	it("waits through the real client for a server that holds its headers when compat sets the bound to 0", async () => {
		// Past the client's 600 s default and the built-in first-event default: nothing may end the request.
		const ended = await heldRequestEndedWithin(configuredAnthropic({ streamFirstEventTimeoutMs: 0 }), 1_000_000);
		expect(ended).toBe(false);
	});

	it("ends a request whose server holds its headers at a 120 s compat bound, through the real client", async () => {
		const compat = { streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 };
		expect(await heldRequestEndedWithin(configuredAnthropic(compat), 119_999)).toBe(false);
		expect(await heldRequestEndedWithin(configuredAnthropic(compat), 120_000)).toBe(true);
	});

	// Controls: these hold with or without the compat first-event read.
	it("keeps the built-in default for an entry without stream compat", async () => {
		expect(await anthropicFirstEventBound(configuredAnthropic({}))).toBe(builtInFirstEventMs());
	});

	it("ends a request whose server holds its headers at the built-in default, through the real client", async () => {
		const bound = builtInFirstEventMs();
		expect(await heldRequestEndedWithin(configuredAnthropic({}), bound - 1)).toBe(false);
		expect(await heldRequestEndedWithin(configuredAnthropic({}), bound)).toBe(true);
	});

	it("keeps the built-in default for an entry with only a 60 s idle compat", async () => {
		expect(await anthropicFirstEventBound(configuredAnthropic({ streamIdleTimeoutMs: 60_000 }))).toBe(
			builtInFirstEventMs(),
		);
	});

	it("lets an explicit streamFirstEventTimeoutMs option win over compat", async () => {
		const bound = await anthropicFirstEventBound(
			configuredAnthropic({ streamFirstEventTimeoutMs: 300_000, streamIdleTimeoutMs: 300_000 }),
			{ streamFirstEventTimeoutMs: 45_000 },
		);
		expect(bound).toBe(45_000);
	});

	it.each([
		["a 300 s compat bound", { streamFirstEventTimeoutMs: 300_000, streamIdleTimeoutMs: 300_000 }],
		["a compat bound of 0", { streamFirstEventTimeoutMs: 0 }],
	] as const)("lets PI_STREAM_FIRST_EVENT_TIMEOUT_MS win over %s", async (_case, compat) => {
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "120000";
		expect(await anthropicFirstEventBound(configuredAnthropic(compat))).toBe(120_000);
	});
});

describe("anthropic first-event budget across late response headers", () => {
	const compat = { streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 };

	it("ends an attempt whose headers come 1 ms before a 120 s bound and whose body stays silent at the bound", async () => {
		const request = await lateHeadersRequest(configuredAnthropic(compat), { headersAtMs: 119_999 });
		await request.headers();
		expect(await request.at(119_999)).toBeUndefined();
		const result = await request.at(120_000);
		expect(result?.stopReason).toBe("error");
		expect(result?.errorMessage).toBe(FIRST_EVENT_TIMEOUT);
	});

	// Control: what the headers leave of the budget still covers a first event inside the bound.
	it("streams an answer whose first event comes inside the bound after late headers", async () => {
		const request = await lateHeadersRequest(configuredAnthropic(compat), {
			headersAtMs: 60_000,
			events: textEvents("in time"),
			eventsAtMs: 119_999,
		});
		await request.headers();
		const result = await request.at(119_999);
		expect(result?.stopReason).toBe("stop");
	});

	// The caller's `onResponse` hook runs between the headers and the first event, inside the same budget.
	it.each([
		["a 45 s", hookReturningAfter(45_000)],
		["a never-settling", hookNeverReturning],
	] as const)("ends an attempt at the bound while %s response hook runs after late headers", async (_case, hook) => {
		const request = await lateHeadersRequest(configuredAnthropic(compat), { headersAtMs: 119_999 }, hook);
		await request.headers();
		expect(await request.at(119_999)).toBeUndefined();
		const result = await request.at(120_000);
		expect(result?.stopReason).toBe("error");
		expect(result?.errorMessage).toBe(FIRST_EVENT_TIMEOUT);
		// No reader ever took the body, so the attempt itself must release it.
		expect(request.bodyCancelled).toEqual([true]);
	});

	it("ends an attempt the caller cancels while the response hook runs", async () => {
		const request = await lateHeadersRequest(configuredAnthropic(compat), { headersAtMs: 1_000 }, hookNeverReturning);
		await request.headers();
		request.cancel();
		expect((await request.at(1_000))?.stopReason).toBe("aborted");
		expect(request.bodyCancelled).toEqual([true]);
	});

	it("releases the body of an attempt that timed out in the response hook before it retries", async () => {
		const request = await lateHeadersRequest(
			configuredAnthropic(compat),
			{ headersAtMs: 119_999 },
			hookNeverReturning,
			2,
		);
		await request.headers();
		expect(await request.at(120_000)).toBeUndefined();
		expect(request.fetches).toBe(2);
		expect(request.earlierBodiesCancelled).toEqual([true]);
		expect((await request.end()).stopReason).toBe("aborted");
	});

	// A hook that holds the thread (synchronous work) can run past the deadline before the timer gets to fire.
	it("ends an attempt whose response hook ran past the bound, though the server already sent its answer", async () => {
		let clock: { mockRestore(): void } | undefined;
		try {
			const request = await lateHeadersRequest(
				configuredAnthropic(compat),
				{ headersAtMs: 60_000, events: textEvents("too late"), eventsAtMs: 60_000 },
				async () => {
					// The clock moves 100 s on; the fake timer queue, as a busy thread's, does not run.
					const now = Date.now();
					clock = spyOn(Date, "now").mockImplementation(() => now + 100_000);
				},
			);
			await request.headers();
			const result = await request.at(60_000);
			expect(result?.stopReason).toBe("error");
			expect(result?.errorMessage).toBe(FIRST_EVENT_TIMEOUT);
			expect(request.bodyCancelled).toEqual([true]);
		} finally {
			clock?.mockRestore();
		}
	});

	// Control: what the headers and the hook leave of the budget still covers a first event inside the bound.
	it("streams an answer whose first event comes inside the bound after late headers and a 30 s response hook", async () => {
		const request = await lateHeadersRequest(
			configuredAnthropic(compat),
			{ headersAtMs: 60_000, events: textEvents("in time"), eventsAtMs: 119_999 },
			hookReturningAfter(30_000),
		);
		await request.headers();
		const result = await request.at(119_999);
		expect(result?.stopReason).toBe("stop");
	});
});

describe("PI_STREAM_FIRST_EVENT_TIMEOUT_MS=0", () => {
	const positiveCompat = { streamFirstEventTimeoutMs: 120_000, streamIdleTimeoutMs: 60_000 };

	it.each([
		["a positive compat bound", 120_000],
		["a compat bound of 0", 0],
	] as const)("returns the disable value 0 over %s", (_case, compatMs) => {
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "0";
		expect(getStreamFirstEventTimeoutMs(60_000, compatMs)).toBe(0);
	});

	it.each([
		["a positive compat bound", positiveCompat],
		["a compat bound of 0", { streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 60_000 }],
	] as const)("sends the longest timer as the request timeout over %s", async (_case, entryCompat) => {
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "0";
		expect(await anthropicFirstEventBound(configuredAnthropic(entryCompat))).toBe(MAX_TIMER_DELAY_MS);
	});

	it("leaves a silent body pending past the 60 s idle timeout over a positive compat bound", async () => {
		Bun.env.PI_STREAM_FIRST_EVENT_TIMEOUT_MS = "0";
		const request = await lateHeadersRequest(configuredAnthropic(positiveCompat), { headersAtMs: 1 });
		await request.headers();
		expect(await request.at(1_000_000)).toBeUndefined();
		expect((await request.end()).stopReason).toBe("aborted");
	});
});

describe("anthropic prompt-cache pre-warm bound", () => {
	it.each([
		["a 30 s compat bound", { streamFirstEventTimeoutMs: 30_000, streamIdleTimeoutMs: 20_000 }, 30_000],
		["a compat bound of 0", { streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 20_000 }, MAX_TIMER_DELAY_MS],
	] as const)("keeps the built-in bound for the pre-warm over %s", async (_case, entryCompat, streamBound) => {
		const testModel = configuredAnthropic(entryCompat);
		const { client, calls } = fakeClient(() => ({
			withResponse: async () => ({
				data: { id: "msg_prewarm", type: "message", role: "assistant", content: [], usage: { input_tokens: 3 } },
				response: new Response(null, { status: 200 }),
				request_id: "req_prewarm",
			}),
		}));
		const result = await streamAnthropic(testModel, context, { client, prewarm: true }).result();
		expect(result.stopReason).toBe("length");
		expect(calls.map(call => [call.params.stream, call.options?.timeout])).toEqual([[false, builtInFirstEventMs()]]);
		// The streaming request of the same entry keeps the compat bound.
		expect(await anthropicFirstEventBound(testModel)).toBe(streamBound);
	});
});

describe("openai-completions first-event bound from compat (control)", () => {
	it("keeps a 90 s compat first-event bound over a 20 s idle compat", async () => {
		const completionsModel: Model<"openai-completions"> = buildModel({
			id: "some-chat-model",
			name: "Some Chat Model",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "https://example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			compat: { streamFirstEventTimeoutMs: 90_000, streamIdleTimeoutMs: 20_000 },
		});
		const chunk = (choice: object) => ({
			id: "chatcmpl-bounded",
			object: "chat.completion.chunk",
			created: 0,
			model: completionsModel.id,
			choices: [{ index: 0, ...choice }],
		});
		const body = [chunk({ delta: { content: "bounded" } }), chunk({ delta: {}, finish_reason: "stop" }), "[DONE]"]
			.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
			.join("");
		const timeouts: (string | null)[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
			timeouts.push(new Headers(headers).get("X-Stainless-Timeout"));
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		};

		const result = await streamOpenAICompletions(completionsModel, context, { apiKey: "test-key", fetch }).result();

		expect(result.stopReason).toBe("stop");
		expect(completionsModel.compat.streamFirstEventTimeoutMs).toBe(90_000);
		expect(timeouts).toEqual(["90"]);
	});
});
