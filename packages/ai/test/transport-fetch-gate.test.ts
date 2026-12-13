import { expect, it, mock } from "bun:test";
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

it("reports DispatchHold.onDispatch only when a POST reaches the wire, and never fails a sent request", async () => {
	const model = modelFixture({
		id: "dispatch-report",
		api: "openai-completions",
		provider: "test-dispatch-report-transport",
		baseUrl: "https://dispatch.invalid/v1",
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

	const response = await wrapped("https://dispatch.invalid/v1/chat/completions", { method: "POST" });
	expect(response.status).toBe(200);
	expect(events).toEqual(["send", "first", "second"]);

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
