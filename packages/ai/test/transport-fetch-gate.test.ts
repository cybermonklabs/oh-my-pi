import * as fs from "node:fs/promises";
import { expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	lastDispatchOrigin,
	transportFetch,
	withInferenceDispatchReport,
	withoutDispatchHold,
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

it("reports DispatchHold.onDispatch only for opted-in inference requests that reach the wire, and never fails a sent request", async () => {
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
	const inferenceFetch = withInferenceDispatchReport(wrapped);

	// An opted-in inference request that goes out tells every hold, in order, as it is handed to the fetch: what the
	// fetch runs before it returns is the provider's time, after the send. A throwing hook fails nothing.
	const response = await inferenceFetch("https://dispatch.invalid/v1/chat/completions", { method: "POST" });
	expect(response.status).toBe(200);
	expect(events).toEqual(["first", "second", "send"]);

	// Un-opted-in POSTs (setup/auth/keepalive), GETs, aborted requests, and held requests do not report a dispatch.
	events.length = 0;
	await wrapped("https://dispatch.invalid/v1/setup", { method: "POST" });
	await wrapped("https://dispatch.invalid/v1/models", { method: "GET" });
	const aborted = new AbortController();
	aborted.abort(new Error("cancelled"));
	await expect(
		inferenceFetch("https://dispatch.invalid/v1/chat/completions", { method: "POST", signal: aborted.signal }),
	).rejects.toThrow("cancelled");
	block = true;
	await expect(inferenceFetch("https://dispatch.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"blocked",
	);
	expect(events).toEqual(["send", "send"]);
});

it("keeps the dispatch hold on un-opted-in setup POSTs without firing onDispatch", async () => {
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

	await expect(
		wrapped("https://setup.invalid/api/v4/ai/duo_workflows/direct_access", { method: "POST" }),
	).rejects.toThrow("paused");
	expect(sent).toBe(0);
	expect(dispatches).toBe(0);

	blocked = false;
	const response = await wrapped("https://setup.invalid/api/v4/ai/duo_workflows/direct_access", { method: "POST" });
	expect(response.status).toBe(200);
	expect(sent).toBe(1);
	expect(dispatches).toBe(0);

	// Derived unheld cleanup traffic still bypasses the hold cleanly.
	blocked = true;
	const cleanupResponse = await withoutDispatchHold(wrapped)("https://setup.invalid/stop", { method: "PATCH" });
	expect(cleanupResponse.status).toBe(200);
	expect(sent).toBe(2);
	expect(dispatches).toBe(0);
});

it("does not report DispatchHold.onDispatch or call fetch when PI_REQ_DEBUG=1 request-log write fails", async () => {
	const model = buildModel({
		id: "debug-fail",
		name: "Debug Fail",
		api: "openai-completions",
		provider: "test-debug-fail-transport",
		baseUrl: "https://debug-fail.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	let dispatches = 0;
	let sent = 0;
	const hold = Object.assign(() => {}, {
		onDispatch: () => {
			dispatches++;
		},
	});
	const inferenceFetch = withInferenceDispatchReport(
		transportFetch(
			model,
			async () => {
				sent++;
				return new Response("ok", { status: 200 });
			},
			hold,
		),
	);
	const previousDebug = Bun.env.PI_REQ_DEBUG;
	const openSpy = vi
		.spyOn(fs, "open")
		.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
	Bun.env.PI_REQ_DEBUG = "1";
	try {
		await expect(
			inferenceFetch("https://debug-fail.invalid/v1/chat/completions", { method: "POST", body: "{}" }),
		).rejects.toThrow("EACCES");
	} finally {
		openSpy.mockRestore();
		if (previousDebug === undefined) delete Bun.env.PI_REQ_DEBUG;
		else Bun.env.PI_REQ_DEBUG = previousDebug;
	}
	expect(sent).toBe(0);
	expect(dispatches).toBe(0);
});
