import { afterEach, describe, expect, it, vi } from "bun:test";
import * as net from "node:net";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { fetchConnectingWithin } from "@oh-my-pi/pi-ai/utils/connect-timeout";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { withEnv } from "./helpers";
import { testModel } from "./helpers/uai2";

const LIMIT_MS = 10_000;
const URL_TEXT = "http://gateway.test:81/v1/messages";

/** A request in flight, and what settles it. */
function pendingFetch() {
	const response = Promise.withResolvers<Response>();
	const sent = Promise.withResolvers<void>();
	const fetch: FetchImpl = (_input, init) => {
		init?.signal?.addEventListener("abort", () => response.reject(init.signal?.reason), { once: true });
		sent.resolve();
		return response.promise;
	};
	return { fetch, sent: sent.promise, answer: () => response.resolve(new Response("late")) };
}

/** Stands in for the second connection; the test says what becomes of it. */
function stubConnections(): net.Socket[] {
	const opened: net.Socket[] = [];
	vi.spyOn(net, "connect").mockImplementation((() => {
		const socket = new net.Socket();
		opened.push(socket);
		return socket;
	}) as typeof net.connect);
	return opened;
}

describe("the connect limit", () => {
	const servers: net.Server[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		for (const server of servers.splice(0)) server.close();
	});

	it("gives up a request whose packets vanish, as a failure to retry and no timeout of the model", async () => {
		vi.useFakeTimers();
		stubConnections();
		const { fetch } = pendingFetch();
		const failure = fetchConnectingWithin(LIMIT_MS, fetch, URL_TEXT, undefined).catch((error: unknown) => error);
		vi.advanceTimersByTime(LIMIT_MS);

		const error = await failure;
		expect(String(error)).toContain("no connection to gateway.test:81 within 10s");
		const id = AIError.classify(error);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		// A timed-out model is not asked again; a host that cannot be reached is.
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(false);
	});

	it.each(["connect", "error"])("leaves a slow answer alone once the address gives a %s", async event => {
		vi.useFakeTimers();
		const opened = stubConnections();
		const { fetch, answer } = pendingFetch();
		const response = fetchConnectingWithin(LIMIT_MS, fetch, URL_TEXT, undefined);
		vi.advanceTimersByTime(LIMIT_MS / 2);
		expect(opened).toHaveLength(1);
		opened[0].emit(event, new Error("connection refused"));
		vi.advanceTimersByTime(60 * LIMIT_MS);
		answer();
		expect(await (await response).text()).toBe("late");
	});

	it("keeps the caller's own abort reason", async () => {
		vi.useFakeTimers();
		stubConnections();
		const controller = new AbortController();
		const { fetch } = pendingFetch();
		const failure = fetchConnectingWithin(LIMIT_MS, fetch, URL_TEXT, { signal: controller.signal }).catch(
			(error: unknown) => error,
		);
		const reason = new Error("stopped by the user");
		controller.abort(reason);
		expect(await failure).toBe(reason);
	});

	it("bounds the default fetch of a request that sets it, and no other", async () => {
		vi.useFakeTimers();
		stubConnections();
		const model = testModel("openai-completions", "gateway", "m", { baseUrl: "http://gateway.test:81/v1" });
		const outcome = async (connectTimeoutMs: number | undefined) => {
			const { fetch, sent, answer } = pendingFetch();
			vi.spyOn(globalThis, "fetch").mockImplementation(fetch as typeof globalThis.fetch);
			const transport = transportFetch(
				model,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				connectTimeoutMs,
			);
			const settled = transport(URL_TEXT, { method: "POST" }).then(
				() => "answered",
				() => "given up",
			);
			await sent;
			vi.advanceTimersByTime(LIMIT_MS);
			answer();
			return settled;
		};
		expect(await outcome(LIMIT_MS)).toBe("given up");
		expect(await outcome(undefined)).toBe("answered");
	});

	it.each(["before", "after"])(
		"leaves an accepted request alone when omp is busy from just %s the second try",
		async at => {
			// The real clock: which of two due timers and a socket a busy event loop handles first is what the case is about.
			const limitMs = 1_000;
			const block = (): void => {
				const startedAt = performance.now();
				while (performance.now() - startedAt < 0.6 * limitMs);
			};
			vi.spyOn(net, "connect").mockImplementation((() => {
				const socket = new net.Socket();
				if (at === "after") setTimeout(block, 0);
				// A name is looked up before the connection comes up, which takes turns of the event loop.
				const lookup = (turns: number): void => {
					if (turns === 0) socket.emit("connect");
					else setTimeout(lookup, 1, turns - 1);
				};
				lookup(4);
				return socket;
			}) as typeof net.connect);
			const { fetch, answer } = pendingFetch();
			const response = fetchConnectingWithin(limitMs, fetch, URL_TEXT, undefined);
			if (at === "before") setTimeout(block, 0.45 * limitMs);
			setTimeout(answer, 1.3 * limitMs);
			expect(await (await response).text()).toBe("late");
		},
	);

	describe("behind a proxy", () => {
		const PROXY = { host: "proxy.test", port: 3128 };
		const PROXY_URL = `http://${PROXY.host}:${PROXY.port}`;
		const NO_PROXIES = {
			HTTP_PROXY: undefined,
			http_proxy: undefined,
			ALL_PROXY: undefined,
			all_proxy: undefined,
			NO_PROXY: undefined,
			no_proxy: undefined,
		};
		const named: RequestInit & { proxy: string } = { proxy: PROXY_URL };

		it.each([
			["the request names", {}, named],
			["the environment names", { HTTP_PROXY: PROXY_URL }, undefined],
		])("tries the proxy %s, and not the provider", async (_name, environment, init) => {
			await withEnv({ ...NO_PROXIES, ...environment }, async () => {
				vi.useFakeTimers();
				stubConnections();
				const { fetch } = pendingFetch();
				const failure = fetchConnectingWithin(LIMIT_MS, fetch, URL_TEXT, init).catch((error: unknown) => error);
				vi.advanceTimersByTime(LIMIT_MS);
				expect(String(await failure)).toContain("no connection to gateway.test:81");
				expect(vi.mocked(net.connect).mock.calls).toEqual([[PROXY]] as never);
			});
		});

		it("keeps the limit when NO_PROXY leaves the way open and only the provider itself refuses", async () => {
			await withEnv({ ...NO_PROXIES, HTTP_PROXY: PROXY_URL, NO_PROXY: "*.internal" }, async () => {
				vi.useFakeTimers();
				const opened = stubConnections();
				const { fetch } = pendingFetch();
				const failure = fetchConnectingWithin(LIMIT_MS, fetch, URL_TEXT, undefined).catch(
					(error: unknown) => error,
				);
				vi.advanceTimersByTime(LIMIT_MS / 2);
				expect(opened).toHaveLength(2);
				opened[0].emit("error", new Error("connection refused"));
				vi.advanceTimersByTime(LIMIT_MS / 2);
				expect(String(await failure)).toContain("no connection to gateway.test:81");
			});
		});
	});

	it("gives up an Anthropic connection whose TLS handshake gets no reply", async () => {
		// Takes the connection and never speaks, so TLS does not come up.
		const server = net.createServer(() => {});
		servers.push(server);
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const { port } = server.address() as net.AddressInfo;
		const init: RequestInit & { connectTimeoutMs: number; tls: { serverName: string } } = {
			method: "POST",
			headers: { accept: "text/event-stream" },
			body: "{}",
			connectTimeoutMs: 50,
			// TLS takes no IP address for a server name.
			tls: { serverName: "gateway.test" },
		};
		const error = await coworkFetch(`https://127.0.0.1:${port}/v1/messages`, init).catch((reason: unknown) => reason);
		expect(String(error)).toContain(`no connection to 127.0.0.1:${port} within 0.05s`);
	});
});
