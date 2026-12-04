import { expect, it, mock } from "bun:test";
import { lastDispatchOrigin, transportFetch, withInferenceSend } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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

it("reports no send for an inference request aborted while the transport loads the Anthropic fetch", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	const controller = new AbortController();
	const reason = new Error("caller cancelled");
	let reports = 0;
	const request = transportFetch(model, undefined)(
		`${model.baseUrl}/v1/messages`,
		withInferenceSend({ method: "POST", body: "{}", signal: controller.signal }, () => reports++),
	);
	// The transport resolves the cowork fetch it loads for `anthropic` before it reports the send.
	controller.abort(reason);
	const failure = await request.then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(reports).toBe(0);
	expect(failure).toBe(reason);
});
