import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { registerCustomApi, unregisterCustomApis } from "../src/api-registry";
import type { ApiKeyResolver } from "../src/auth-retry";
import { streamSimple } from "../src/stream";
import type { Api, FetchImpl, Model } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

/**
 * A caller's own key (an `ApiKeyResolver`, such as a stored OAuth login) is resolved before the request reaches the
 * dispatch hold that /pause closes. omp's refresher hands out an access token only while it has the provider's refresh
 * window (60 s by default) left, so a key resolved before a long pause can expire during it. The request asks the
 * resolver again after a hold that outlasted half of that window; a shorter hold keeps the key it has.
 */

const MINTED = new Date("2027-01-02T10:00:00Z");
const LONG_PAUSE_MS = 10 * 60_000;
const SHORT_PAUSE_MS = 5_000;
const SOURCE_ID = "credential-after-hold-test";

/** `/pause`: closed, its hold waits until it opens. */
interface PauseGate {
	hold: () => void | Promise<void>;
	close(): void;
	open(): void;
	/** Resolves once a request waits on the closed gate. */
	waited: Promise<void>;
}

function pauseGate(): PauseGate {
	let closed = false;
	let reopened = Promise.withResolvers<void>();
	const waited = Promise.withResolvers<void>();
	return {
		hold: () => {
			if (!closed) return undefined;
			waited.resolve();
			return reopened.promise;
		},
		close() {
			closed = true;
			reopened = Promise.withResolvers<void>();
		},
		open() {
			closed = false;
			reopened.resolve();
		},
		waited: waited.promise,
	};
}

/** A resolver that mints `key-HHMMSS` at the fake clock on each ask; the first ask closes `pause`. */
function mintingResolver(pause: PauseGate): { resolver: ApiKeyResolver; minted: string[] } {
	const minted: string[] = [];
	const resolver: ApiKeyResolver = () => {
		const key = `key-${new Date().toISOString().slice(11, 19).replaceAll(":", "")}`;
		minted.push(key);
		if (minted.length === 1) pause.close();
		return key;
	};
	return { resolver, minted };
}

const common = {
	reasoning: false,
	input: ["text"] as ("text" | "image")[],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1_000,
};

const openaiModel = buildModel({
	...common,
	id: "gpt-4o",
	name: "OpenAI",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
});

const customApi = "credential-after-hold" as Api;
const customModel = buildModel({
	...common,
	id: "custom",
	name: "Custom",
	api: customApi,
	provider: "custom",
	baseUrl: "http://127.0.0.1:9",
}) as Model<Api>;

/** The key each dispatch to the custom API carried. */
const customWire: (string | undefined)[] = [];

function registerRecordingApi(): void {
	registerCustomApi(
		customApi,
		(model, _context, options) => {
			customWire.push(typeof options?.apiKey === "string" ? options.apiKey : undefined);
			const events = new AssistantMessageEventStream();
			queueMicrotask(() =>
				events.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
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
}

/** Records the bearer of every inference request and answers it with a terminal 400. */
function recordingFetch(wire: (string | null)[]): FetchImpl {
	return async (_input, init) => {
		wire.push(new Headers(init?.headers).get("authorization"));
		return Response.json({ error: { message: "fixture terminal response" } }, { status: 400 });
	};
}

afterEach(() => {
	setSystemTime();
	unregisterCustomApis(SOURCE_ID);
	customWire.length = 0;
});

async function pausedRequest(
	model: Model<Api>,
	pauseMs: number,
	fetch?: FetchImpl,
): Promise<{ minted: string[]; sentBeforeOpen: number }> {
	setSystemTime(MINTED);
	const pause = pauseGate();
	const { resolver, minted } = mintingResolver(pause);
	const result = streamSimple(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{ apiKey: resolver, beforeDispatch: pause.hold, fetch },
	).result();
	await pause.waited;
	const sentBeforeOpen = customWire.length;
	setSystemTime(new Date(MINTED.getTime() + pauseMs));
	pause.open();
	await result;
	return { minted, sentBeforeOpen };
}

/** Routes that write the key into their own request, past the chokepoint. */
const OWN_ROUTES = [
	buildModel({
		...common,
		id: "kimi-for-coding",
		name: "Kimi",
		api: "openai-completions",
		provider: "kimi-code",
		baseUrl: "https://api.kimi.com/coding/v1",
	}),
	buildModel({
		...common,
		id: "hf:zai-org/GLM-4.6",
		name: "Synthetic",
		api: "openai-completions",
		provider: "synthetic",
		baseUrl: "https://api.synthetic.new/openai/v1",
	}),
];

describe("a request /pause held with a key its caller resolved", () => {
	it("an HTTP provider: carries a key resolved after a pause longer than half the refresh window", async () => {
		const wire: (string | null)[] = [];
		const { minted } = await pausedRequest(openaiModel, LONG_PAUSE_MS, recordingFetch(wire));
		expect(minted).toEqual(["key-100000", "key-101000"]);
		expect(wire).toEqual(["Bearer key-101000"]);
	});

	it("a custom API: carries a key resolved after a pause longer than half the refresh window", async () => {
		registerRecordingApi();
		const { minted, sentBeforeOpen } = await pausedRequest(customModel, LONG_PAUSE_MS);
		expect(sentBeforeOpen).toBe(0);
		expect(minted).toEqual(["key-100000", "key-101000"]);
		expect(customWire).toEqual(["key-101000"]);
	});

	for (const model of OWN_ROUTES) {
		it(`${model.provider}: carries a key resolved after a pause longer than half the refresh window`, async () => {
			const wire: (string | null)[] = [];
			const { minted } = await pausedRequest(model, LONG_PAUSE_MS, recordingFetch(wire));
			expect(minted).toEqual(["key-100000", "key-101000"]);
			expect(wire).toEqual(["Bearer key-101000"]);
		});
	}

	it("keeps the key it has after a short pause (control)", async () => {
		const wire: (string | null)[] = [];
		const { minted } = await pausedRequest(openaiModel, SHORT_PAUSE_MS, recordingFetch(wire));
		expect(minted).toEqual(["key-100000"]);
		expect(wire).toEqual(["Bearer key-100000"]);
	});
});
