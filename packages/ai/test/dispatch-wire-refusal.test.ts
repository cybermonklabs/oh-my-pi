/**
 * A dispatch hold whose probe must be read at the wire (`DispatchHold.requiresWireRead`) and that refuses there, after
 * the payload hook ran: nothing reaches the wire, the route makes one attempt with no backoff, and the caller gets
 * what the probe threw, the same object. The refusal's text reads transient on purpose ("timed out", "connection
 * error", "overloaded"), so a retry layer that judges by text alone would send it again.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as registry from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import { streamAppleFoundationModels } from "@oh-my-pi/pi-ai/providers/apple-foundation-models";
import { completeSimple, stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, DispatchHold, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as natives from "@oh-my-pi/pi-natives";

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

/** What the caller gets: the error the call failed with, else what it can recover from the reply. */
async function reached(call: Promise<AssistantMessage>): Promise<unknown> {
	try {
		const reply = await call;
		return "dispatchRefusalOf" in AIError ? AIError.dispatchRefusalOf(reply) : reply;
	} catch (error) {
		return error;
	}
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
