/**
 * The loop takes a main request's per-call record from the provider's response (`onResponse`), not from its local
 * dispatch notification. `streamProxy` must report the proxy's response headers and preserve its dispatch barrier:
 * a refusal there sends nothing, and an abort or async fetch rejection before the proxy answers is no record.
 */
import { describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type ProxyAssistantMessageEvent, streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import type { Context, DispatchHold, FetchImpl } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";

const PROXY_URL = "http://127.0.0.1:0";

/** A proxy server stand-in that answers every request with one text reply; `requests` counts what reached it. */
function proxyServer(): { fetch: FetchImpl; requests: number } {
	const server = {
		requests: 0,
		fetch: (async () => {
			server.requests++;
			const usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const events: ProxyAssistantMessageEvent[] = [
				{ type: "start" },
				{ type: "done", reason: "stop", usage, content: [{ type: "text", text: "ok" }] },
			];
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "x-request-id": "proxy-request" },
			});
		}) as FetchImpl,
	};
	return server;
}

describe("streamProxy as an Agent's stream function", () => {
	it("sends a per-call message the previous request sent at the same position as history", async () => {
		const server = proxyServer();
		const sent: Context[] = [];
		const agent = new Agent({
			initialState: { model: createMockModel().model },
			streamFn: (model, context, options) => {
				sent.push(context);
				return streamProxy(model, context, {
					...options,
					authToken: "not-a-secret",
					proxyUrl: PROXY_URL,
					fetch: server.fetch,
				});
			},
			// A context hook's note ahead of the history, rebuilt for every request.
			transformContext: async messages => {
				const status: AgentMessage = { role: "user", content: "status: idle", timestamp: 0 };
				markPerCallContextMessage(status);
				return [status, ...messages];
			},
		});

		await agent.prompt("first");
		await agent.prompt("second");

		expect(server.requests).toBe(2);
		const [first, second] = sent;
		expect(isPerCallContextMessage(first?.messages[0])).toBe(true);
		// The proxy sent the same note at this position last time: the cache holds it as history.
		expect(second?.messages[0]?.content).toBe("status: idle");
		expect(isPerCallContextMessage(second?.messages[0])).toBe(false);
	});

	it("reports the proxy's successful response headers to the configured observer", async () => {
		const server = proxyServer();
		const model = createMockModel().model;
		const onResponse = vi.fn();
		const result = await streamProxy(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{ authToken: "not-a-secret", proxyUrl: PROXY_URL, fetch: server.fetch, onResponse },
		).result();

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onResponse).toHaveBeenCalledWith(
			{ status: 200, headers: expect.objectContaining({ "x-request-id": "proxy-request" }) },
			model,
		);
	});

	it("keeps a changed note per-call after an abort in the proxy's pre-send hold", async () => {
		const server = proxyServer();
		const sent: Context[] = [];
		let note = "status: idle";
		let stopBeforeWire = false;
		const agent: Agent = new Agent({
			initialState: { model: createMockModel().model },
			streamFn: (model, context, options) => {
				sent.push(context);
				const original = options?.beforeDispatch;
				const beforeDispatch: DispatchHold = async () => {
					await original?.();
					// The hold answered, but the transport has not sent yet. Its signal probe must stop the send.
					if (stopBeforeWire) agent.abort();
				};
				beforeDispatch.isClosed = original?.isClosed;
				beforeDispatch.onDispatch = original?.onDispatch;
				return streamProxy(model, context, {
					...options,
					authToken: "not-a-secret",
					proxyUrl: PROXY_URL,
					fetch: server.fetch,
					beforeDispatch,
				});
			},
			transformContext: async messages => {
				const status: AgentMessage = { role: "user", content: note, timestamp: 0 };
				markPerCallContextMessage(status);
				return [status, ...messages];
			},
		});

		await agent.prompt("first");
		note = "status: busy";
		stopBeforeWire = true;
		await agent.prompt("second");
		stopBeforeWire = false;
		await agent.prompt("third");

		expect(sent).toHaveLength(3);
		expect(server.requests).toBe(2);
		expect(sent[2]?.messages[0]?.content).toBe("status: busy");
		expect(isPerCallContextMessage(sent[2]?.messages[0])).toBe(true);
	});

	it("keeps a changed note per-call after a request the user stopped before it reached the proxy", async () => {
		const server = proxyServer();
		const sent: Context[] = [];
		let note = "status: idle";
		let stopBeforeWire = false;
		const agent: Agent = new Agent({
			initialState: { model: createMockModel().model },
			streamFn: (model, context, options) => {
				sent.push(context);
				return streamProxy(model, context, {
					...options,
					authToken: "not-a-secret",
					proxyUrl: PROXY_URL,
					// The connection opens after the dispatch hold answered. Its async rejection reaches no proxy.
					fetch: (async (input, init) => {
						if (!stopBeforeWire) return server.fetch(input, init);
						agent.abort();
						throw init?.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
					}) as FetchImpl,
				});
			},
			transformContext: async messages => {
				const status: AgentMessage = { role: "user", content: note, timestamp: 0 };
				markPerCallContextMessage(status);
				return [status, ...messages];
			},
		});

		await agent.prompt("first");
		note = "status: busy";
		stopBeforeWire = true;
		await agent.prompt("second");
		stopBeforeWire = false;
		await agent.prompt("third");

		// Preconditions: three requests were prepared, and the second never reached the proxy.
		expect(sent).toHaveLength(3);
		expect(server.requests).toBe(2);
		expect(sent[2]?.messages[0]?.content).toBe("status: busy");
		// No request the proxy answered carried the changed note: it stays per-call.
		expect(isPerCallContextMessage(sent[2]?.messages[0])).toBe(true);
	});

	it("sends nothing to the proxy when the dispatch hook refuses the request", async () => {
		const server = proxyServer();
		const message = await streamProxy(
			createMockModel().model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{
				authToken: "not-a-secret",
				proxyUrl: PROXY_URL,
				fetch: server.fetch,
				beforeDispatch: () => {
					throw new Error("Session cost cap reached");
				},
			},
		).result();

		expect(server.requests).toBe(0);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Session cost cap reached");
	});
});
