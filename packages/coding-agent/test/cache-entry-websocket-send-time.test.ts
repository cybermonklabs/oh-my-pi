import { expect, it, vi } from "bun:test";
import type { DispatchHold } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ResponsesWebSocketConnection } from "../../ai/src/providers/responses-websocket-connection";
import { CacheWarmer } from "../src/session/cache-warmer";

it("keeps the cache entry's pre-send time when a WebSocket onSent callback advances the clock", async () => {
	const received = Promise.withResolvers<void>();
	const server = Bun.serve<undefined>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request, { data: undefined })) return;
			return new Response("upgrade required", { status: 426 });
		},
		websocket: { message: () => received.resolve() },
	});
	const connection = new ResponsesWebSocketConnection({
		url: `ws://127.0.0.1:${server.port}/responses`,
		headers: {},
		connectTimeoutMs: 1_000,
		maxIdleReuseMs: 30_000,
		messageQueueCapacity: 4096,
	});
	const warmer = new CacheWarmer({
		stream: () => {
			throw new Error("Warming is disabled in this test");
		},
		getPromptTokens: () => 100,
		getMode: () => "off",
	});
	try {
		await connection.connect();
		const beforeSend = Date.now();
		let now = beforeSend;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const model = { ...getBundledModel("openai", "gpt-5-mini"), promptCache: { short: 300 } };
		const dispatched = warmer.start(
			{ model, context: { messages: [] }, options: { cacheRetention: "short" } },
			() => undefined,
		);
		if (!dispatched) throw new Error("Expected a tracked default-choice request");
		const hold: DispatchHold = () => {};
		const events: string[] = [];
		hold.onDispatch = sentAt => {
			events.push("onDispatch");
			dispatched(sentAt);
		};
		connection.sendControl({ type: "response.create" }, hold, () => {
			events.push("onSent");
			now += 60_000;
		});
		await received.promise;
		warmer.onResponse({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: now,
			content: [],
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 100,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		expect(events).toEqual(["onSent", "onDispatch"]);
		expect(now).toBe(beforeSend + 60_000);
		expect(warmer.cacheEntry).toEqual({ touchedAt: beforeSend, tier: "short", ttlMs: 300_000 });
	} finally {
		warmer.cancel();
		connection.close();
		server.stop(true);
		vi.restoreAllMocks();
	}
});
