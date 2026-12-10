import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, DispatchHold, FetchImpl, ModelSpec } from "@oh-my-pi/pi-ai/types";
import {
	heldFetch,
	lastDispatchOrigin,
	transportFetch,
	withoutDispatchHold,
	withoutDispatchReport,
} from "@oh-my-pi/pi-ai/utils/transport-fetch";

it("refuses a later HTTP attempt after the cost gate closes without recording a dispatch", async () => {
	const model = buildModel({
		id: "cost-gate-attempt",
		name: "Cost Gate Attempt",
		api: "openai-completions",
		provider: "test-cost-gate-transport",
		baseUrl: "https://first.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	let admitted = 0;
	let sent = 0;
	const fetch = transportFetch(
		model,
		async () => {
			sent++;
			return new Response("retryable", { status: 429 });
		},
		() => {
			if (++admitted > 1) throw new Error("cost cap reached");
		},
	);
	await fetch("https://first.invalid/v1/chat/completions", { method: "POST" });
	await expect(fetch("https://second.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"cost cap reached",
	);
	expect(sent).toBe(1);
	expect(lastDispatchOrigin(model)).toBe("https://first.invalid");
});

it("reports DispatchHold.onDispatch only when a POST reaches the wire, and never fails a sent request", async () => {
	const model = buildModel({
		id: "dispatch-report",
		name: "Dispatch Report",
		api: "openai-completions",
		provider: "test-dispatch-report-transport",
		baseUrl: "https://dispatch.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	const events: string[] = [];
	let block = false;
	const firstHold = Object.assign(
		() => {
			if (block) throw new Error("blocked");
		},
		{
			onDispatch: () => {
				events.push("first");
				throw new Error("observer failure");
			},
		},
	);
	const secondHold = Object.assign(() => {}, {
		onDispatch: () => {
			events.push("second");
		},
	});
	const wrapped = transportFetch(
		model,
		transportFetch(
			model,
			async () => {
				events.push("send");
				return new Response("ok", { status: 200 });
			},
			firstHold,
		),
		secondHold,
	);

	// A POST that goes out is handed to the fetch first, and only then is every hold told, in order, before its answer
	// is awaited: no hold's hook runs between the holds' last check and the send. A throwing hook fails nothing.
	const response = await wrapped("https://dispatch.invalid/v1/chat/completions", { method: "POST" });
	expect(response.status).toBe(200);
	expect(events).toEqual(["send", "first", "second"]);

	// A GET, an aborted POST, and a held POST do not report a dispatch.
	events.length = 0;
	await wrapped("https://dispatch.invalid/v1/models", { method: "GET" });
	const aborted = new AbortController();
	aborted.abort(new Error("cancelled"));
	await expect(
		wrapped("https://dispatch.invalid/v1/chat/completions", { method: "POST", signal: aborted.signal }),
	).rejects.toThrow("cancelled");
	block = true;
	await expect(wrapped("https://dispatch.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow("blocked");
	expect(events).toEqual(["send"]);
});

it("withoutDispatchReport keeps the dispatch hold on POSTs without firing onDispatch", async () => {
	const model = buildModel({
		id: "setup-hold",
		name: "Setup Hold",
		api: "gitlab-duo-agent",
		provider: "test-setup-hold-transport",
		baseUrl: "https://setup.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	let blocked = true;
	let dispatches = 0;
	let sent = 0;
	const hold = Object.assign(
		() => {
			if (blocked) throw new Error("paused");
		},
		{
			onDispatch: () => {
				dispatches++;
			},
		},
	);
	const wrapped = transportFetch(
		model,
		async () => {
			sent++;
			return new Response("ok", { status: 200 });
		},
		hold,
	);
	const setupFetch = withoutDispatchReport(wrapped);

	await expect(
		setupFetch("https://setup.invalid/api/v4/ai/duo_workflows/direct_access", { method: "POST" }),
	).rejects.toThrow("paused");
	expect(sent).toBe(0);
	expect(dispatches).toBe(0);

	blocked = false;
	const response = await setupFetch("https://setup.invalid/api/v4/ai/duo_workflows/direct_access", { method: "POST" });
	expect(response.status).toBe(200);
	expect(sent).toBe(1);
	expect(dispatches).toBe(0);

	// Derived unheld cleanup traffic still bypasses the hold cleanly.
	blocked = true;
	const cleanupResponse = await withoutDispatchHold(setupFetch)("https://setup.invalid/stop", { method: "PATCH" });
	expect(cleanupResponse.status).toBe(200);
	expect(sent).toBe(2);
	expect(dispatches).toBe(0);
});

const CONTEXT: Context = { systemPrompt: [], messages: [{ role: "user", content: "go", timestamp: 0 }] };

/** An OpenAI Completions model: its transport sends through `fetchWithRetry`, which tries a failed fetch again. */
function completionsModel(provider: string) {
	return buildModel({
		id: "retained-hold",
		name: "Retained Hold",
		api: "openai-completions",
		provider,
		baseUrl: "https://retained.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000,
		maxTokens: 16,
	} satisfies ModelSpec<"openai-completions">);
}

/** How an operation ended: rejected with any value, or resolved with its projected result. */
type Settled<V> = { via: "rejection"; value: unknown } | { via: "resolution"; value: V };

function settle<T, V>(result: Promise<T>, project: (value: T) => V): Promise<Settled<V>> {
	return result.then(
		value => ({ via: "resolution", value: project(value) }),
		(error: unknown) => ({ via: "rejection", value: error }),
	);
}

/** Sends a request through `fetch`, a transport the caller built, with HTTP retries on and no hold of the call's own. */
function sendThrough(
	provider: string,
	fetch: FetchImpl,
	extra: { signal?: AbortSignal; beforeDispatch?: DispatchHold; told?: unknown[] } = {},
) {
	return streamSimple(completionsModel(provider), CONTEXT, {
		apiKey: "k",
		maxHttpAttempts: 3,
		maxRetryDelayMs: 1,
		providerRetryWait: async () => {},
		fetch,
		signal: extra.signal,
		beforeDispatch: extra.beforeDispatch,
		onDispatchRefusal: error => extra.told?.push(error),
	}).result();
}

// Failure mode: a request whose fetch is a transport stamped with a caller's hold, and whose call supplies no hold of
// its own, has no request fence. The retained hold refuses the send once; `fetchWithRetry` takes the refusal for a
// network failure and tries again, the hold now admits, and the refused request goes out. Only the request's fence,
// whose record keeps any value, can stop that retry.
it.each([
	["an Error", new RangeError("Memory changed before this request could be sent")],
	["a string", "service unavailable"],
	["undefined", undefined],
] as const)(
	"ends a request its stamped transport's retained hold refuses once with %s, unretried",
	async (_kind, refusal) => {
		const provider = "test-retained-hold-only";
		let asked = 0;
		let sends = 0;
		const told: unknown[] = [];
		const fetch = transportFetch(
			completionsModel(provider),
			async () => {
				sends += 1;
				return new Response("{}", { status: 400 });
			},
			() => {
				asked += 1;
				if (asked === 1) throw refusal;
			},
		);

		const outcome = await settle(sendThrough(provider, fetch, { told }), message => message.stopReason);

		expect({ asked, sends }).toEqual({ asked: 1, sends: 0 });
		expect(outcome.via).toBe("rejection");
		expect(outcome.value).toBe(refusal);
		expect(told).toEqual([refusal]);
	},
);

// Control: a call that brings a hold of its own beside the stamped transport's already had the fence, and the
// retained hold reports its refusal through the init the fence's sends carry.
it("ends a request a retained hold refuses once beside a distinct hold of the call, unretried (control)", async () => {
	const provider = "test-retained-hold-beside";
	const refusal = "service unavailable";
	let asked = 0;
	let sends = 0;
	const told: unknown[] = [];
	const fetch = transportFetch(
		completionsModel(provider),
		async () => {
			sends += 1;
			return new Response("{}", { status: 400 });
		},
		() => {
			asked += 1;
			if (asked === 1) throw refusal;
		},
	);

	const outcome = await settle(
		sendThrough(provider, fetch, { told, beforeDispatch: () => {} }),
		message => message.stopReason,
	);

	expect({ asked, sends }).toEqual({ asked: 1, sends: 0 });
	expect(outcome.via).toBe("rejection");
	expect(outcome.value).toBe(refusal);
	expect(told).toEqual([refusal]);
});

// Control: the fence a retained hold gives a request trips on that hold's refusal only. A genuine 503 or network
// failure is still retried, the hold asked again for the retry, and nothing is told as a refusal.
it.each([
	["a 503", (): Response => new Response("{}", { status: 503 })],
	[
		"a network failure",
		(): Response => {
			throw new TypeError("fetch failed");
		},
	],
] as const)("retries %s under a stamped transport's retained hold (control)", async (_kind, fail) => {
	const provider = "test-retained-hold-transient";
	let asked = 0;
	let sends = 0;
	const told: unknown[] = [];
	const fetch = transportFetch(
		completionsModel(provider),
		async () => {
			sends += 1;
			return sends === 1 ? fail() : new Response("{}", { status: 400 });
		},
		() => {
			asked += 1;
		},
	);

	await settle(sendThrough(provider, fetch, { told }), message => message.stopReason);

	expect({ asked, sends, told }).toEqual({ asked: 2, sends: 2, told: [] });
});

// Control: a retained hold that pauses the request sends it once released, as one the call brings does.
it("sends a request its stamped transport's retained hold paused once the hold releases it (control)", async () => {
	const provider = "test-retained-hold-paused";
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let sends = 0;
	const fetch = transportFetch(
		completionsModel(provider),
		async () => {
			sends += 1;
			return new Response("{}", { status: 400 });
		},
		() => {
			entered.resolve();
			return released.promise;
		},
	);

	const outcome = settle(sendThrough(provider, fetch), message => message.stopReason);
	// Held: the send waits on the hold's answer.
	await entered.promise;
	expect(sends).toBe(0);
	released.resolve();
	await outcome;
	expect(sends).toBe(1);
});

// Control (cancellation twin): a request cancelled while its retained hold is pending ends as cancelled when the hold
// rejects afterwards. Nothing is told as a refusal, and nothing is sent.
it("ends a request cancelled while its stamped transport's retained hold is pending as an abort (control)", async () => {
	const provider = "test-retained-hold-cancelled";
	const entered = Promise.withResolvers<void>();
	const rejected = Promise.withResolvers<void>();
	const abort = new AbortController();
	let asked = 0;
	let sends = 0;
	const told: unknown[] = [];
	const fetch = transportFetch(
		completionsModel(provider),
		async () => {
			sends += 1;
			return new Response("{}", { status: 400 });
		},
		() => {
			asked += 1;
			entered.resolve();
			return rejected.promise;
		},
	);

	const outcome = settle(sendThrough(provider, fetch, { told, signal: abort.signal }), message => message.stopReason);
	await entered.promise;
	abort.abort(new Error("cancelled while the send was held"));
	rejected.reject("service unavailable");

	expect(await outcome).toEqual({ via: "resolution", value: "aborted" });
	expect({ asked, sends, told }).toEqual({ asked: 1, sends: 0, told: [] });
});

/** The model of the requests below, sent straight through the fetch {@link heldFetch} holds them on. */
const HELD_MODEL = completionsModel("test-held-fetch-dispatch");

const HELD_URL = "https://retained.invalid/v1/chat/completions";

/**
 * The fetches {@link heldFetch} holds a request on, for a request that enters below `stream`: a plain fetch of the
 * caller's, held where it is, and a transport fetch, which takes the hold as one of its own holds.
 */
const HELD_FETCHES = [
	["a plain fetch", (fetch: FetchImpl): FetchImpl => fetch],
	["a stamped transport", (fetch: FetchImpl): FetchImpl => transportFetch(HELD_MODEL, fetch)],
] as const;

// Failure mode: the hold is told of a POST before the fetch is handed it. `onDispatch` is the caller's code: one that
// changes what its hold admits (here it closes the gate once a request has gone out) then runs after the holds' last
// check and before the send, and the request goes out while the gate's probe reads closed. The fetch reads the probe
// as it takes the request, so the case sees which of the two came first, not only that both ran. The hook throws as
// well, which fails nothing, and the next request meets the closed gate and is not sent.
it.each(HELD_FETCHES)("hands a POST through %s to the fetch before the hold hears of it", async (_kind, given) => {
	const closedGate = new Error("gate closed");
	let closed = false;
	let told = 0;
	const hold: DispatchHold = Object.assign(
		() => {
			if (closed) throw closedGate;
		},
		{
			isClosed: () => closed,
			onDispatch: () => {
				told += 1;
				closed = true;
				throw new Error("observer failure");
			},
		},
	);
	// What the gate's probe read at each request the fetch was handed.
	const handoffs: string[] = [];
	const fetch = heldFetch(
		HELD_MODEL,
		given(async () => {
			handoffs.push(hold.isClosed?.() === true ? "closed" : "open");
			return new Response("ok", { status: 200 });
		}),
		hold,
	);

	const first = await settle(fetch(HELD_URL, { method: "POST" }), response => response.status);
	const next = await settle(fetch(HELD_URL, { method: "POST" }), response => response.status);

	expect(handoffs).toEqual(["open"]);
	expect(first).toEqual({ via: "resolution", value: 200 });
	expect(next).toEqual({ via: "rejection", value: closedGate });
	expect(told).toBe(1);
});

// Failure mode: a fetch that throws as it is called took no request, and nothing went out, yet a hold told before the
// call has heard of a send. The request fails with what the fetch threw, and the hold is told nothing.
it.each(HELD_FETCHES)("reports no POST whose fetch throws as it is called, through %s", async (_kind, given) => {
	const thrown = new TypeError("invalid request body");
	let told = 0;
	const hold: DispatchHold = Object.assign(() => {}, {
		onDispatch: () => {
			told += 1;
		},
	});
	const fetch = heldFetch(
		HELD_MODEL,
		given(() => {
			throw thrown;
		}),
		hold,
	);

	const outcome = await settle(fetch(HELD_URL, { method: "POST" }), response => response.status);

	expect(told).toBe(0);
	expect(outcome).toEqual({ via: "rejection", value: thrown });
});

// Control: a fetch answers asynchronously, and a POST it was handed has gone out whatever its answer. The hold is told
// of it once the fetch has it, before the answer is awaited, so a caller counts it sent before its reply (here a
// failure) arrives, and is told once. A GET goes out and is not reported.
it.each(HELD_FETCHES)("reports a POST through %s before its answer settles (control)", async (_kind, given) => {
	const handedOff = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	const failure = new TypeError("connection reset after the request went out");
	let told = 0;
	const hold: DispatchHold = Object.assign(() => {}, {
		onDispatch: () => {
			told += 1;
		},
	});
	const fetch = heldFetch(
		HELD_MODEL,
		given((_input, init) => {
			if (init?.method !== "POST") return Promise.resolve(new Response("{}", { status: 200 }));
			handedOff.resolve();
			return answer.promise;
		}),
		hold,
	);

	await fetch("https://retained.invalid/v1/models", { method: "GET" });
	expect(told).toBe(0);

	const outcome = settle(fetch(HELD_URL, { method: "POST" }), response => response.status);
	await handedOff.promise;
	expect(told).toBe(1);
	answer.reject(failure);
	expect(await outcome).toEqual({ via: "rejection", value: failure });
	expect(told).toBe(1);
});
