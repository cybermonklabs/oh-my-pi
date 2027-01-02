/**
 * `streamProxy` sends a whole chat turn to an app's proxy (`POST /api/stream`). An app's cost cap reaches it as a
 * model-call guard registered for the session's scope (`addModelCallGuard(guard, scope)`), so the proxy reads the
 * guards in the step that sends, after its dispatch hold: a cap crossed while the call waited holds the request, and
 * nothing goes to the proxy. The guard of another session's scope does not hold it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { type ProxyAssistantMessageEvent, streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import type { AssistantMessage, Context, FetchImpl, Model, StreamOptions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

type DispatchHold = NonNullable<StreamOptions["beforeDispatch"]>;

const CAP_MESSAGE =
	"Cost cap reached: this session spent $1.20 of its $1.00 cap (--max-cost / session.maxCost), so the next model request was not sent.";

const model: Model = buildModel({
	id: "proxy-cost-cap",
	name: "Proxy Cost Cap",
	api: "openai-completions",
	provider: "proxy-cost-cap",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
});

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A proxy that answers every request with one finished text reply, and counts the requests it got. */
function countingProxy(): { fetch: FetchImpl; calls: () => number } {
	let calls = 0;
	const events: ProxyAssistantMessageEvent[] = [
		{ type: "start" },
		{ type: "text_start", contentIndex: 0 },
		{ type: "text_delta", contentIndex: 0, delta: "ok" },
		{ type: "text_end", contentIndex: 0 },
		{ type: "done", reason: "stop", usage },
	];
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	const fetch: FetchImpl = async () => {
		calls += 1;
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	};
	return { fetch, calls: () => calls };
}

/** The session's cap as an app registers it: a guard of the session's scope, refusing once capped. */
function capGuard(scope: object, capped: () => boolean): { refusals: () => number } {
	let refusals = 0;
	removals.push(
		addModelCallGuard(
			{
				refuse: () => {
					if (!capped()) return undefined;
					refusals += 1;
					return CAP_MESSAGE;
				},
			},
			scope,
		),
	);
	return { refusals: () => refusals };
}

const removals: Array<() => void> = [];

afterEach(() => {
	for (const remove of removals.splice(0)) remove();
});

/** Runs one proxied turn inside `scope`, with `beforeDispatch` as its hold; resolves to its final message. */
function proxiedTurn(scope: object, fetch: FetchImpl, beforeDispatch?: DispatchHold): Promise<AssistantMessage> {
	return runInModelCallScope(scope, () =>
		streamProxy(model, context, {
			proxyUrl: "http://proxy.test",
			authToken: "test-token",
			fetch,
			beforeDispatch,
		}).result(),
	);
}

describe("streamProxy and the session's cost cap", () => {
	it("sends nothing when the cap is crossed after the call started, before it leaves", async () => {
		const session = {};
		let capped = false;
		const guard = capGuard(session, () => capped);
		const proxy = countingProxy();
		// The call has started and waits at its hold (`/pause`, a slot); the session crosses its cap meanwhile.
		const hold: DispatchHold = async () => {
			capped = true;
		};

		const reply = await proxiedTurn(session, proxy.fetch, hold);

		expect(proxy.calls()).toBe(0);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toBe(CAP_MESSAGE);
		expect(AIError.isHeldModelCall(reply)).toBe(true);
		expect(guard.refusals()).toBe(1);
	});

	it("below the cap sends the request once", async () => {
		const session = {};
		capGuard(session, () => false);
		const proxy = countingProxy();
		const hold: DispatchHold = async () => {};

		const reply = await proxiedTurn(session, proxy.fetch, hold);

		expect(proxy.calls()).toBe(1);
		expect(reply.stopReason).toBe("stop");
		expect(AIError.isHeldModelCall(reply)).toBe(false);
	});

	it("another session's cap does not hold this session's request", async () => {
		const session = {};
		const otherSession = {};
		const other = capGuard(otherSession, () => true);
		const proxy = countingProxy();

		const reply = await proxiedTurn(session, proxy.fetch, async () => {});

		expect(proxy.calls()).toBe(1);
		expect(reply.stopReason).toBe("stop");
		expect(other.refusals()).toBe(0);
	});
});
