import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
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

	// A POST that goes out tells every hold, in order, once the fetch accepted it (returned without throwing), in the
	// same synchronous step: what the fetch runs before it returns (here the whole answer) is the provider's time,
	// after the send. A throwing hook fails nothing.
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

it("reports no dispatch for a fetch that throws before it submits, and one for a fetch that accepts", async () => {
	const model = buildModel({
		id: "dispatch-acceptance",
		name: "Dispatch Acceptance",
		api: "openai-completions",
		provider: "test-dispatch-acceptance-transport",
		baseUrl: "https://accept.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	let reports = 0;
	const hold = Object.assign(() => {}, { onDispatch: () => void reports++ });
	let refuse = true;
	const fetch = transportFetch(
		model,
		((): Promise<Response> => {
			if (refuse) throw new Error("refused locally before submitting");
			return Promise.resolve(new Response("ok", { status: 200 }));
		}) as unknown as typeof globalThis.fetch,
		hold,
	);
	await expect(fetch("https://accept.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"refused locally before submitting",
	);
	expect(reports).toBe(0);
	refuse = false;
	await fetch("https://accept.invalid/v1/chat/completions", { method: "POST" });
	expect(reports).toBe(1);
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

it("observes the body only after the local fetch accepts the dispatch", async () => {
	const model = buildModel({
		id: "capture-at-dispatch",
		name: "Capture At Dispatch",
		api: "openai-completions",
		provider: "capture-test",
		baseUrl: "https://capture.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	const events: unknown[] = [];
	let throws = true;
	const hold = Object.assign(() => {}, {
		onWireRequest: (_transport: string, _model: unknown, _url: unknown, _headers: unknown, body: unknown) => {
			events.push(body);
		},
	});
	const send = transportFetch(
		model,
		() => {
			events.push("fetch entered");
			if (throws) throw new Error("synchronous local failure");
			return Promise.resolve(new Response("passed to transport"));
		},
		hold,
	);
	const url = "https://capture.invalid/v1/chat/completions";
	await expect(send(url, { method: "POST", body: "not sent" })).rejects.toThrow("synchronous local failure");
	expect(events).toEqual(["fetch entered"]);
	throws = false;
	await send(url, { method: "POST", body: "sent" });
	expect(events).toEqual(["fetch entered", "fetch entered", "sent"]);
});
