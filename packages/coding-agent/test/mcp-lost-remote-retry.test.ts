import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { invalidateCommandConfig, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager, type MCPStartupRetryPolicy } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPHttpServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { type FlakyHttpMcpServer, startFlakyHttpMcpServer } from "./fixtures/flaky-http-mcp";

const STARTUP_RETRY: MCPStartupRetryPolicy = { retryBaseMs: 50, retryMaxMs: 200 };
const GUARD_MS = 5_000;
const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

async function until(check: () => boolean, what: string, timeoutMs = GUARD_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

/**
 * Name each `initialize` a server receives by the path that sent it. Both carry the same headers and
 * body, so only the order tells them apart: the era probe asks `server/discover` and sends its
 * `initialize` straight after it, while the hosted connection's `initialize` follows no discover.
 */
function initializeLog() {
	const methods: string[] = [];
	return {
		beforeRequest: async (request: Request) => {
			if (request.method !== "POST") return;
			// Read a copy: the fixture reads the body itself.
			const message: unknown = await request.clone().json();
			if (isRecord(message) && typeof message.method === "string") methods.push(message.method);
		},
		handshakes: () =>
			methods.flatMap((method, i) =>
				method === "initialize" ? [methods[i - 1] === "server/discover" ? "probe" : "hosted"] : [],
			),
	};
}

describe("MCP lost remote server", () => {
	let dir: TempDir | undefined;
	let manager: MCPManager | undefined;
	let flaky: FlakyHttpMcpServer | undefined;

	afterEach(async () => {
		await manager?.disconnectAll();
		flaky?.stop();
		manager = undefined;
		flaky = undefined;
		await disposeLocalMcpHost();
		await dir?.remove();
	});

	async function connected() {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		flaky = startFlakyHttpMcpServer();
		manager = new MCPManager(dir.path());
		const statuses: McpConnectionStatusEvent["type"][] = [];
		manager.addConnectionStatusListener(event => statuses.push(event.type));
		const config: MCPHttpServerConfig = { type: "http", url: flaky.url, timeout: GUARD_MS };
		await manager.connectServers({ flaky: config }, {});
		// connectServers returns after a short non-blocking window; a loaded machine can leave the
		// server connected with `tools/list` still in flight. Settle startup before reading tools.
		expect((await manager.waitForStartup(0)).connected).toEqual(["flaky"]);
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered");
		return { manager, flaky, statuses, ping };
	}

	/**
	 * Connect `closing` with a close that waits for `release`. A host link closes without waiting for
	 * its server, so this is what keeps `disconnectAll` inside its teardown while the configs are known.
	 */
	async function holdClose(manager: MCPManager, url: string) {
		await manager.connectServers({ closing: { type: "http", url } }, {}, undefined, 0);
		const link = manager.getConnection("closing")?.transport;
		if (!link) throw new Error("closing server not connected");
		const close = link.close.bind(link);
		const allowClose = Promise.withResolvers<void>();
		let held = false;
		spyOn(link, "close").mockImplementation(async () => {
			held = true;
			await allowClose.promise;
			await close();
		});
		return { held: () => held, release: allowClose.resolve };
	}

	it("fails a tool call on a lost server promptly, then reaches the returned server once its expired session is replaced", async () => {
		const { flaky, ping } = await connected();
		const before = await ping.execute("call-1", {}, noop, noCtx);
		expect(before.content[0]).toEqual({ type: "text", text: flaky.pong });
		const initializesBefore = flaky.initializes;

		flaky.setDown(true);
		const started = Date.now();
		const lost = await ping.execute("call-2", {}, noop, noCtx);

		expect(lost.isError).toBe(true);
		expect(lost.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("HTTP 503") });
		expect(Date.now() - started).toBeLessThan(GUARD_MS / 2);

		flaky.setDown(false);
		// The returned server no longer knows the session this call was sent on; the call is not sent again.
		const expired = await ping.execute("call-3", {}, noop, noCtx);
		expect(expired.details).toMatchObject({ isError: true, mcpOutcome: "unknown" });
		const back = await ping.execute("call-4", {}, noop, noCtx);

		expect(back.isError).toBeFalsy();
		// The redeployed server is a new generation, reached through a new session.
		expect(back.content[0]).toEqual({ type: "text", text: flaky.pong });
		expect(back.content[0]).not.toEqual(before.content[0]);
		expect(flaky.initializes).toBeGreaterThan(initializesBefore);
	});

	it("a declined auth challenge on a working server leaves it connected and usable", async () => {
		const { manager, flaky, statuses, ping } = await connected();
		const initializesBefore = flaky.initializes;
		manager.setAuthHandler(async () => undefined);

		expect(await manager.reconnectServer("flaky", { authChallenge: { wwwAuthenticate: ["Bearer"] } })).toBeNull();

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "connected")).toHaveLength(1);
		const result = await ping.execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
		// The server session was not torn down and opened again.
		expect(flaky.initializes).toBe(initializesBefore);
	});

	it("schedules a remote server whose first connect failed because its !command header failed, and connects once the command succeeds", async () => {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		const readyFile = path.join(dir.path(), "approved");
		const initializes = initializeLog();
		flaky = startFlakyHttpMcpServer({ authorization: () => "Bearer ok", beforeRequest: initializes.beforeRequest });
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, STARTUP_RETRY);
		let recovered = false;
		manager.addConnectionStatusListener(event => {
			if (event.type === "connected" && event.serverName === "flaky") recovered = true;
		});
		const config: MCPHttpServerConfig = {
			type: "http",
			url: flaky.url,
			timeout: GUARD_MS,
			headers: { Authorization: `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${readyFile}'` },
		};
		await manager.connectServers({ flaky: config }, {});
		expect((await manager.waitForStartup(0)).failed).toEqual([
			{ name: "flaky", error: expect.stringContaining("401") },
		]);
		expect(flaky.initializes).toBe(0);

		await Bun.write(readyFile, "");
		await until(() => recovered, "the startup retry to connect and register tools", 2_000);
		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(initializes.handshakes()).toEqual(["probe", "hosted"]);
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered after startup retry");
		expect((await ping.execute("call-1", {}, noop, noCtx)).isError).toBeFalsy();
	});

	/**
	 * Start a server whose startup fails because its `!command` header returned no value. The manager records each
	 * wait of its startup retry instead of starting a timer, so a retry runs only when the test fires it.
	 */
	async function armedStartupRetry(beforePost?: () => Promise<void>) {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		const readyFile = path.join(dir.path(), "approved");
		const counts = { posts: 0, failed: 0 };
		flaky = startFlakyHttpMcpServer({
			authorization: () => "Bearer ok",
			beforeRequest: async request => {
				if (request.method !== "POST") return;
				counts.posts += 1;
				await beforePost?.();
			},
		});
		const waits: { delayMs: number; fire: () => void; cancelled: boolean }[] = [];
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, {
			retryBaseMs: 15_000,
			retryMaxMs: 5 * 60_000,
			setTimer: (fire, delayMs) => {
				const wait = { delayMs, fire, cancelled: false };
				waits.push(wait);
				return () => {
					wait.cancelled = true;
				};
			},
		});
		manager.addConnectionStatusListener(event => {
			if (event.type === "failed") counts.failed += 1;
		});
		const config: MCPHttpServerConfig = {
			type: "http",
			url: flaky.url,
			timeout: GUARD_MS,
			headers: { Authorization: `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${readyFile}'` },
		};
		await manager.connectServers({ flaky: config }, {}, undefined, 0);
		expect((await manager.waitForStartup(0)).failed).toEqual([
			{ name: "flaky", error: expect.stringContaining("401") },
		]);
		const timeline = () => waits.map(({ delayMs, cancelled }) => ({ delayMs, cancelled }));
		expect(timeline()).toEqual([{ delayMs: 15_000, cancelled: false }]);
		return { manager, counts, waits, timeline, approve: () => fs.writeFileSync(readyFile, "") };
	}

	it("sets an armed startup retry again at the next doubled wait when a manual reconnect fails before it is due", async () => {
		const { manager, counts, waits, timeline } = await armedStartupRetry();
		const reported = counts.failed;

		expect(await manager.reconnectServer("flaky", { manual: true })).toBeNull();
		expect(counts.failed).toBe(reported + 1);
		expect(timeline()).toEqual([
			{ delayMs: 15_000, cancelled: true },
			{ delayMs: 30_000, cancelled: false },
		]);

		const posted = counts.posts;
		waits[1].fire();
		await until(() => waits.length === 3, "the fired retry to fail and wait again");
		expect(counts.posts).toBeGreaterThan(posted);
		expect(waits.map(wait => wait.delayMs)).toEqual([15_000, 30_000, 60_000]);
		expect(waits[2].cancelled).toBe(false);
		// The startup already reported the failure; the retry's own stays quiet.
		expect(counts.failed).toBe(reported + 1);
	});

	it("sets an armed startup retry again at the next doubled wait when the auth handler declines a challenge before it is due", async () => {
		const { manager, counts, timeline } = await armedStartupRetry();
		manager.setAuthHandler(async () => undefined);
		const posted = counts.posts;

		expect(await manager.reconnectServer("flaky", { authChallenge: { wwwAuthenticate: ["Bearer"] } })).toBeNull();
		// The reconnect ended at the declined challenge, before it sent a request.
		expect(counts.posts).toBe(posted);
		expect(timeline()).toEqual([
			{ delayMs: 15_000, cancelled: true },
			{ delayMs: 30_000, cancelled: false },
		]);
	});

	it("sets a startup retry that falls due during a failing manual reconnect again only once", async () => {
		let hold: PromiseWithResolvers<void> | undefined;
		let held = 0;
		const { manager, counts, waits, timeline } = await armedStartupRetry(async () => {
			if (!hold) return;
			held += 1;
			await hold.promise;
		});
		const reported = counts.failed;
		const release = Promise.withResolvers<void>();
		hold = release;

		const reconnect = manager.reconnectServer("flaky", { manual: true });
		await until(() => held === 1, "the manual reconnect's request");
		waits[0].fire();
		hold = undefined;
		release.resolve();
		expect(await reconnect).toBeNull();
		// A second settlement of the retry would land within the same turn of the event loop.
		await Bun.sleep(0);

		expect(counts.failed).toBe(reported + 1);
		expect(timeline()).toEqual([
			{ delayMs: 15_000, cancelled: true },
			{ delayMs: 30_000, cancelled: false },
		]);
	});

	it("ends an armed startup retry when a manual reconnect connects", async () => {
		const { manager, timeline, approve } = await armedStartupRetry();
		approve();

		expect(await manager.reconnectServer("flaky", { manual: true })).not.toBeNull();
		expect(timeline()).toEqual([{ delayMs: 15_000, cancelled: true }]);
	});

	it("does not retry a startup aborted while disconnectAll is closing another server", async () => {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		const readyFile = path.join(dir.path(), "approved");
		const allowStartupResponse = Promise.withResolvers<void>();
		let startupHeld = false;
		flaky = startFlakyHttpMcpServer();
		const startup = startFlakyHttpMcpServer({
			authorization: () => "Bearer ok",
			beforeRequest: async request => {
				if (request.method === "POST" && !request.headers.has("Authorization")) {
					startupHeld = true;
					await allowStartupResponse.promise;
				}
				return undefined;
			},
		});
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, STARTUP_RETRY);
		const closing = await holdClose(manager, flaky.url);
		let disconnect: Promise<void> | undefined;
		try {
			const connecting = manager.connectServers(
				{
					startup: {
						type: "http",
						url: startup.url,
						headers: { Authorization: `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${readyFile}'` },
					},
				},
				{},
				undefined,
				0,
			);
			await until(() => startupHeld, "the unauthenticated startup POST");
			await Bun.write(readyFile, "");

			disconnect = manager.disconnectAll();
			await until(closing.held, "disconnectAll to close the other server");
			await connecting;
			// Long enough for a leaked retry to run the command, which now succeeds, and reach the server.
			await Bun.sleep(STARTUP_RETRY.retryMaxMs * 4);
			expect(startup.initializes).toBe(0);
		} finally {
			closing.release();
			allowStartupResponse.resolve();
			await disconnect;
			startup.stop();
		}
	});

	it("does not run a startup retry that falls due while disconnectAll is closing another server", async () => {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		const readyFile = path.join(dir.path(), "approved");
		flaky = startFlakyHttpMcpServer();
		const startup = startFlakyHttpMcpServer({ authorization: () => "Bearer ok" });
		const policy = { retryBaseMs: 250, retryMaxMs: 250 };
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, policy);
		const closing = await holdClose(manager, flaky.url);
		let disconnect: Promise<void> | undefined;
		try {
			await manager.connectServers(
				{
					startup: {
						type: "http",
						url: startup.url,
						headers: { Authorization: `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${readyFile}'` },
					},
				},
				{},
				undefined,
				0,
			);
			expect((await manager.waitForStartup(0)).failed).toEqual([
				{ name: "startup", error: expect.stringContaining("401") },
			]);
			disconnect = manager.disconnectAll();
			await until(closing.held, "disconnectAll to close the other server");
			// Only now can a retry connect: one that fell due before the hold failed again and re-armed, so the test
			// does not depend on how soon disconnectAll starts. The retry falls due during this hold, while
			// disconnectAll still knows the server's config.
			fs.writeFileSync(readyFile, "");
			await Bun.sleep(policy.retryMaxMs * 4);
			closing.release();
			await disconnect;
			expect(startup.initializes).toBe(0);
			expect(manager.getConnectedServers()).toEqual([]);
		} finally {
			closing.release();
			await disconnect;
			startup.stop();
		}
	});

	it("does not retry a startup with a successful header when another resolution of its command fails", async () => {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		const readyFile = path.join(dir.path(), "approved");
		fs.writeFileSync(readyFile, "");
		const command = `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${readyFile}'`;
		const allowRefusal = Promise.withResolvers<void>();
		let startupHeaders: Headers | undefined;
		flaky = startFlakyHttpMcpServer({
			beforeRequest: async request => {
				if (request.method === "POST" && !startupHeaders) {
					startupHeaders = request.headers;
					await allowRefusal.promise;
				}
				return undefined;
			},
		});
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, STARTUP_RETRY);
		const config: MCPHttpServerConfig = {
			type: "http",
			url: flaky.url,
			timeout: GUARD_MS,
			headers: { Authorization: command },
		};
		try {
			const connecting = manager.connectServers({ flaky: config }, {}, undefined, 0);
			await until(() => startupHeaders !== undefined, "the authenticated startup POST");
			expect(startupHeaders?.get("Authorization")).toBe("Bearer ok");
			fs.unlinkSync(readyFile);
			invalidateCommandConfig(command);
			expect(await resolveConfigValue(command)).toBeUndefined();
			flaky.setDown(true);
			allowRefusal.resolve();
			await connecting;
			expect((await manager.waitForStartup(0)).failed).toEqual([
				{ name: "flaky", error: expect.stringContaining("503") },
			]);

			// An erroneous retry has to run the shell command again before its POST.
			await Bun.sleep(2_000);
			expect(flaky.refusals).toBe(1);
			expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
		} finally {
			allowRefusal.resolve();
		}
	});

	it("does not retry a queued startup after its config is replaced with a lazy server", async () => {
		dir = TempDir.createSync("@omp-mcp-lost-remote-");
		flaky = startFlakyHttpMcpServer({ authorization: () => "Bearer ok" });
		const initializes = initializeLog();
		const replacement = startFlakyHttpMcpServer({ beforeRequest: initializes.beforeRequest });
		const policy = { retryBaseMs: 250, retryMaxMs: 250 };
		manager = new MCPManager(dir.path(), undefined, undefined, undefined, policy);
		try {
			await manager.connectServers(
				{
					flaky: {
						type: "http",
						url: flaky.url,
						headers: { Authorization: `!false '${dir.path()}'` },
					},
				},
				{},
				undefined,
				0,
			);
			expect((await manager.waitForStartup(0)).failed).toEqual([
				{ name: "flaky", error: expect.stringContaining("401") },
			]);
			await manager.connectServers({ flaky: { type: "http", url: replacement.url, lazy: true } }, {});

			// A leaked timer would make a real HTTP handshake against the replacement.
			await Bun.sleep(policy.retryMaxMs * 4);
			expect(replacement.initializes).toBe(0);
			expect(await manager.reconnectServer("flaky", { manual: true })).not.toBeNull();
			expect(initializes.handshakes()).toEqual(["probe", "hosted"]);
		} finally {
			await manager.disconnectAll();
			replacement.stop();
		}
	});
});
