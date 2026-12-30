import { expect, it, mock } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { lastDispatchOrigin, transportFetch, withTransportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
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

// A caller that hands a request to a provider cannot build its transport: the provider builds it
// from the options the session completes (its delta tunnel among them). The option's check runs
// in that transport before every attempt, once, however many entry points build it again.
it.each([
	["no fetch", false],
	["a fetch transportFetch already built", true],
])("runs beforeHttpAttempt once before every attempt of a request with %s", async (_label, built) => {
	const model = modelFixture({
		id: `http-attempt-${built}`,
		api: "openai-completions",
		provider: `test-http-attempt-${built}`,
		baseUrl: "https://http-attempt.invalid/v1",
	});
	const send = mock(async () => new Response("retryable", { status: 429 }));
	const order: string[] = [];
	const own = mock(() => {
		order.push("own");
	});
	const beforeHttpAttempt = mock(() => {
		order.push("option");
	});
	const fetch = built ? transportFetch(model, send, own) : send;
	const once = withTransportFetch(model, { fetch, beforeHttpAttempt });
	const again = withTransportFetch(model, once);
	expect(again.fetch).toBe(once.fetch);
	await again.fetch?.(`${model.baseUrl}/chat/completions`, { method: "POST" });
	await again.fetch?.(`${model.baseUrl}/chat/completions`, { method: "POST" });
	expect(send).toHaveBeenCalledTimes(2);
	expect(beforeHttpAttempt).toHaveBeenCalledTimes(2);
	expect(order).toEqual(built ? ["own", "option", "own", "option"] : ["option", "option"]);
});

it.each([
	{ name: "sends once the hold is over and the check passes", refuses: false },
	{ name: "sends nothing when the check refuses after the hold", refuses: true },
])("holds an attempt before its last check: $name", async ({ refuses }) => {
	const steps: string[] = [];
	const pause = Promise.withResolvers<void>();
	const { model } = transportFixture(`held-${refuses}`, () => {});
	const send: FetchImpl = async () => {
		steps.push("send");
		return new Response("ok");
	};
	const { fetch } = withTransportFetch(model, {
		fetch: send,
		beforeDispatch: () => {
			steps.push("hold");
			return pause.promise;
		},
		beforeHttpAttempt: () => {
			steps.push("check");
			if (refuses) throw new Error("expired while held");
		},
	});
	const sending = Promise.resolve(fetch(`${model.baseUrl}/chat/completions`, { method: "POST" })).then(
		() => "sent",
		(error: Error) => error.message,
	);
	await Bun.sleep(5);
	expect(steps).toEqual(["hold"]);
	pause.resolve();
	expect(await sending).toBe(refuses ? "expired while held" : "sent");
	expect(steps).toEqual(refuses ? ["hold", "check"] : ["hold", "check", "send"]);
});
