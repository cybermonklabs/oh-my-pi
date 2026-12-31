import { afterEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type Context, type FetchImpl, type Model, streamSimple } from "../src";
import { __providerInFlightForTesting } from "../src/stream";
import type { AssistantMessageEventStream } from "../src/utils/event-stream";

const model: Model<"openai-completions"> = buildModel({
	id: "held-retry-model",
	name: "Held Retry Model",
	api: "openai-completions",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
});
const context: Context = { systemPrompt: ["Test"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
/** One request to the provider at a time. */
const oneAtATime = { "llama.cpp": 1 };

function completionStream(text: string): Response {
	const chunk = (delta: object, finish: string | null, extra: object = {}) => ({
		id: "chatcmpl-1",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason: finish }],
		...extra,
	});
	const chunks = [
		chunk({ role: "assistant", content: text }, null),
		chunk({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
	];
	const body = `${chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface Hold {
	/** The request's `beforeDispatch`: passes until {@link Hold.engage}, then parks until {@link Hold.open}. */
	hook: () => Promise<void> | undefined;
	engage(): void;
	/** Resolves when an attempt parks on the hold. */
	parked: Promise<void>;
	open(): void;
}

function hold(): Hold {
	let engaged = false;
	const parked = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		hook: () => {
			if (!engaged) return undefined;
			parked.resolve();
			return gate.promise;
		},
		engage: () => {
			engaged = true;
		},
		parked: parked.promise,
		open: gate.resolve,
	};
}

/** Resolves with the provider of the first request that has to wait for a slot. */
function nextSlotWait(): Promise<string> {
	const waited = Promise.withResolvers<string>();
	__providerInFlightForTesting.setWaitObserver(provider => waited.resolve(provider));
	return waited.promise;
}

describe("a held request and its provider slot", () => {
	afterEach(() => {
		__providerInFlightForTesting.setWaitObserver(undefined);
	});

	it("gives up the slot while a provider retry is held", async () => {
		const held = hold();
		let attempts = 0;
		// The first attempt fails with a retryable 503 and engages the hold, so the provider's retry parks on it.
		const fetchA: FetchImpl = async () => {
			attempts++;
			if (attempts > 1) return completionStream("A");
			held.engage();
			return new Response("overloaded", { status: 503, headers: { "retry-after": "0" } });
		};
		const a = streamSimple(model, context, {
			apiKey: "test-key",
			fetch: fetchA,
			maxRetryDelayMs: 10,
			maxInFlightRequests: oneAtATime,
			beforeDispatch: held.hook,
		}).result();
		let b: AssistantMessageEventStream | undefined;
		try {
			await held.parked;
			expect(attempts).toBe(1);

			const waited = nextSlotWait();
			b = streamSimple(model, context, {
				apiKey: "test-key",
				fetch: async () => completionStream("B"),
				maxInFlightRequests: oneAtATime,
			});
			// Another request to the provider goes out while the retry is held, instead of waiting for its slot.
			const sent = b.result().then(() => "sent");
			const first = await Promise.race([sent, waited.then(() => "waited for the slot")]);
			expect(first).toBe("sent");
		} finally {
			// Never leave the retry parked on the slot for later tests.
			held.open();
		}
		expect((await a).stopReason).toBe("stop");
		expect(attempts).toBe(2);
		expect((await b?.result())?.stopReason).toBe("stop");
	});

	it("control: another request waits for the slot while a request is sending", async () => {
		const sending = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		const a = streamSimple(model, context, {
			apiKey: "test-key",
			fetch: () => {
				sending.resolve();
				return answer.promise;
			},
			maxInFlightRequests: oneAtATime,
		}).result();
		await sending.promise;

		const waited = nextSlotWait();
		const b = streamSimple(model, context, {
			apiKey: "test-key",
			fetch: async () => completionStream("B"),
			maxInFlightRequests: oneAtATime,
		}).result();
		const first = await Promise.race([b.then(() => "sent"), waited.then(() => "waited for the slot")]);
		expect(first).toBe("waited for the slot");

		answer.resolve(completionStream("A"));
		expect((await a).stopReason).toBe("stop");
		expect((await b).stopReason).toBe("stop");
	});
});
