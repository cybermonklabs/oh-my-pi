import { expect, it, mock } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { lastDispatchOrigin, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { modelFixture } from "./helpers/uai9";

function transportFixture(id: string, onAdmit: () => void) {
	const model = modelFixture({
		id,
		api: "openai-completions",
		provider: `test-${id}`,
		baseUrl: `https://${id}.invalid/v1`,
	});
	const send = mock(async () => new Response("retryable", { status: 429 }));
	const admit = mock(onAdmit);
	return { model, send, admit, fetch: transportFetch(model, send, admit) };
}

it("refuses a later attempt after closing the cost gate without recording a dispatch", async () => {
	let budget = 1;
	const { model, fetch, send } = transportFixture("cost-gate-attempt", () => {
		if (budget-- <= 0) throw new Error("cost cap reached");
	});
	await fetch("https://first.invalid/v1/chat/completions", { method: "POST" });
	await expect(fetch("https://second.invalid/v1/chat/completions", { method: "POST" })).rejects.toThrow(
		"cost cap reached",
	);
	expect(send).toHaveBeenCalledTimes(1);
	expect(lastDispatchOrigin(model)).toBe("https://first.invalid");
});

it.each(["init", "request"])("rejects an already-aborted %s signal before admission or dispatch", async source => {
	const { model, fetch, send, admit } = transportFixture(`aborted-${source}`, () => {});
	const url = `${model.baseUrl}/chat/completions`;
	const reason = new Error("caller cancelled");
	const signal = AbortSignal.abort(reason);
	const request = new Request(url, { method: "POST", signal });
	if (source === "request") {
		await expect(fetch(request)).rejects.toBe(reason);
		await expect(fetch(request, { signal: undefined })).rejects.toBe(reason);
	} else {
		await expect(fetch(url, { method: "POST", signal })).rejects.toBe(reason);
	}
	expect(send).not.toHaveBeenCalled();
	expect(admit).not.toHaveBeenCalled();
	expect(lastDispatchOrigin(model)).toBeUndefined();

	const live = new AbortController().signal;
	if (source === "request") {
		// An explicit init.signal replaces the Request's signal, even when null.
		await fetch(request, { signal: live });
		await fetch(request, { signal: null });
		expect(send).toHaveBeenCalledTimes(2);
	} else {
		await fetch(url, { method: "POST", signal: live });
		expect(send).toHaveBeenCalledTimes(1);
	}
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
