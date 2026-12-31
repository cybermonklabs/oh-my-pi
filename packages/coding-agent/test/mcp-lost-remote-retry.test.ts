/**
 * A remote (`http`/`sse`) MCP server that was connected and then lost comes back by itself: a redeploy, a laptop
 * waking. A session that only waited for its next tool call would miss every notification until then, and a server
 * that never got its command-backed header has no tool to call.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { invalidateCommandConfig, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager, type MCPReconnectPolicy } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPHttpServerConfig, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { type FlakyHttpMcpServer, startFlakyHttpMcpServer } from "./fixtures/flaky-http-mcp";
import { GATE_ENV, STARTS_ENV } from "./fixtures/lazy-mcp";

const GUARD_MS = 5_000;
/** Retries after 50, 100, 200, 200… ms: slow enough to stay under the host's guard of five failed starts. */
const FAST: MCPReconnectPolicy = { retryBaseMs: 50, retryMaxMs: 200 };
/**
 * A retry that must not happen has no event to wait for, so its tests wait out the longest delay a timer can have
 * several times over. Fake timers cannot drive the real server and `fetch` round trips behind an attempt.
 */
const QUIET_MS = FAST.retryMaxMs * 4;
const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + GUARD_MS;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

describe("MCP lost remote server", () => {
	let dir: TempDir;
	let manager: MCPManager | undefined;
	const servers: { stop(): unknown }[] = [];

	afterEach(async () => {
		await manager?.disconnectAll();
		for (const server of servers.splice(0)) server.stop();
		manager = undefined;
		await disposeLocalMcpHost();
		await dir.remove();
	});

	function startServer(options?: Parameters<typeof startFlakyHttpMcpServer>[0]): FlakyHttpMcpServer {
		const server = startFlakyHttpMcpServer(options);
		servers.push(server);
		return server;
	}

	function createManager(policy?: MCPReconnectPolicy) {
		dir = TempDir.createSync("omp-mcp-lost-remote-");
		const created = new MCPManager(dir.path(), undefined, undefined, undefined, undefined, policy);
		manager = created;
		const statuses: McpConnectionStatusEvent["type"][] = [];
		created.addConnectionStatusListener(event => statuses.push(event.type));
		return { manager: created, statuses };
	}

	const remote = (server: FlakyHttpMcpServer, overrides: Partial<MCPHttpServerConfig> = {}): MCPHttpServerConfig => ({
		type: "http",
		url: server.url,
		timeout: GUARD_MS,
		...overrides,
	});

	/** An `Authorization` header whose command answers `Bearer ok` only while `file` exists. */
	const approvedBy = (file: string) => `!sh -c 'test -f "$1" && printf "Bearer ok"' sh '${file}'`;

	function pingOf(manager: MCPManager) {
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered");
		return ping;
	}

	async function connected(options?: { policy?: MCPReconnectPolicy } & Parameters<typeof startFlakyHttpMcpServer>[0]) {
		const flaky = startServer(options);
		const { manager, statuses } = createManager(options?.policy);
		await manager.connectServers({ flaky: remote(flaky) }, {});
		// connectServers returns after a short non-blocking window; a loaded machine can leave the
		// server connected with `tools/list` still in flight. Settle startup before reading tools.
		expect((await manager.waitForStartup(0)).connected).toEqual(["flaky"]);
		return { manager, flaky, statuses, ping: pingOf(manager) };
	}

	/** A connected server that is down, with a reconnect somebody asked for already failed. */
	async function lost(options?: Parameters<typeof startFlakyHttpMcpServer>[0]) {
		const session = await connected({ policy: FAST, ...options });
		session.flaky.setDown(true);
		expect(await session.manager.reconnectServer("flaky", { manual: true })).toBeNull();
		expect(session.manager.getConnectionStatus("flaky")).not.toBe("connected");
		return session;
	}

	it("fails a tool call on a lost server promptly, then reaches the returned server once its expired session is replaced", async () => {
		const { flaky, ping } = await connected();
		const before = await ping.execute("call-1", {}, noop, noCtx);
		expect(before.content[0]).toEqual({ type: "text", text: flaky.pong });
		const initializesBefore = flaky.initializes;

		flaky.setDown(true);
		const started = Date.now();
		const refused = await ping.execute("call-2", {}, noop, noCtx);

		expect(refused.isError).toBe(true);
		expect(refused.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("HTTP 503") });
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
		const { manager, flaky, statuses, ping } = await connected({ policy: FAST });
		const initializesBefore = flaky.initializes;
		manager.setAuthHandler(async () => undefined);

		expect(await manager.reconnectServer("flaky", { authChallenge: { wwwAuthenticate: ["Bearer"] } })).toBeNull();
		await Bun.sleep(QUIET_MS);

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "connected")).toHaveLength(1);
		const result = await ping.execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
		// The server session was not torn down and opened again.
		expect(flaky.initializes).toBe(initializesBefore);
	});

	it("brings a lost server back on its own, however long it stays down, reporting the outage once", async () => {
		const { manager, flaky, statuses } = await lost();
		const refusedBefore = flaky.refusals;
		await until(() => flaky.refusals >= refusedBefore + 2, "attempts while the server is still down");

		flaky.setDown(false);
		const failedAt = statuses.indexOf("failed");
		await until(() => statuses.indexOf("connected", failedAt) !== -1, "the server to come back");

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "failed")).toHaveLength(1);
		const result = await pingOf(manager).execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
	});

	it("opens a new session with a redeployed server while nobody calls it", async () => {
		let listens = 0;
		const { manager, flaky, statuses, ping } = await connected({
			policy: FAST,
			listenerRetryMs: 25,
			beforeRequest: request => {
				if (request.method === "GET") listens++;
			},
		});
		const initializesBefore = flaky.initializes;

		flaky.setDown(true);
		const listensBefore = listens;
		await until(() => listens >= listensBefore + 5, "the event stream to be asked for all through the outage");
		flaky.setDown(false);
		await until(() => flaky.initializes > initializesBefore, "a session with the redeployed server");
		await until(() => manager.getServerRuntime("flaky")?.state === "running", "the new session to be ready");

		expect(statuses).not.toContain("failed");
		const result = await ping.execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
	});

	it("opens a lost HTTP+SSE stream again while nobody calls the server, and takes nothing away until then", async () => {
		const encoder = new TextEncoder();
		let streams = 0;
		let refusals = 0;
		let down = false;
		let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			idleTimeout: 0,
			async fetch(request) {
				if (request.method === "GET") {
					if (down) {
						refusals++;
						return new Response("restarting", { status: 503 });
					}
					streams++;
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							stream = controller;
							controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
						},
					});
					return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
				}
				const { id, method } = (await request.json()) as { id?: number | string; method: string };
				if (id === undefined) return new Response(null, { status: 202 });
				const result =
					method === "initialize"
						? {
								protocolVersion: "2024-11-05",
								capabilities: { tools: {} },
								serverInfo: { name: "sse", version: "1" },
							}
						: { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] };
				stream?.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`));
				return new Response(null, { status: 202 });
			},
		});
		servers.push({ stop: () => server.stop(true) });
		const { manager, statuses } = createManager(FAST);
		await manager.connectServers({ flaky: { type: "sse", url: `http://127.0.0.1:${server.port}/sse` } }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["flaky"]);
		await until(() => manager.getServerRuntime("flaky")?.state === "running", "the server to run");
		const streamsBefore = streams;

		down = true;
		stream?.close();
		await until(() => refusals >= 2, "attempts while the server is still down");
		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "connected")).toHaveLength(1);

		down = false;
		await until(() => streams > streamsBefore, "the stream to be opened again");
		await until(() => manager.getServerRuntime("flaky")?.state === "running", "the server to run again");
	});

	it("shares an attempt already running with a reconnect somebody asks for", async () => {
		const release = Promise.withResolvers<void>();
		let holding = false;
		let waiting = 0;
		const { manager, flaky } = await lost({
			beforeRequest: request => {
				if (request.method !== "POST" || !holding) return undefined;
				waiting++;
				return release.promise;
			},
		});
		holding = true;
		flaky.setDown(false);
		const initializesBefore = flaky.initializes;
		await until(() => waiting > 0, "an attempt to reach the server");

		const asked = manager.reconnectServer("flaky", { manual: true });
		release.resolve();

		expect(await asked).not.toBeNull();
		await Bun.sleep(QUIET_MS);
		expect(flaky.initializes).toBe(initializesBefore + 1);
	});

	it.each<[string, (manager: MCPManager) => Promise<void>]>([
		["was disconnected", manager => manager.disconnectServer("flaky")],
		["belonged to a session that ended", manager => manager.disconnectAll()],
	])("leaves alone a lost server that %s", async (_label, end) => {
		const { manager, flaky, statuses } = await lost();
		await end(manager);
		const initializesBefore = flaky.initializes;
		const heardBefore = statuses.length;

		flaky.setDown(false);
		await Bun.sleep(QUIET_MS);

		expect(flaky.initializes).toBe(initializesBefore);
		expect(statuses).toHaveLength(heardBefore);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
	});

	it("connects a server that failed at startup without its command-backed header once the command succeeds", async () => {
		const flaky = startServer({ authorization: () => "Bearer ok" });
		const { manager, statuses } = createManager(FAST);
		const approval = path.join(dir.path(), "approved");
		await manager.connectServers({ flaky: remote(flaky, { headers: { Authorization: approvedBy(approval) } }) }, {});
		expect((await manager.waitForStartup(0)).failed).toEqual([
			{ name: "flaky", error: expect.stringContaining("401") },
		]);
		expect(flaky.initializes).toBe(0);

		fs.writeFileSync(approval, "");
		await until(() => statuses.includes("connected"), "the server to connect");

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(statuses.filter(status => status === "failed")).toHaveLength(1);
		const result = await pingOf(manager).execute("call-1", {}, noop, noCtx);
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
	});

	it("does not try a startup again that was aborted while the session closes another server", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const flaky = startServer({
			authorization: () => "Bearer ok",
			beforeRequest: () => {
				reached.resolve();
				return release.promise;
			},
		});
		const { manager } = createManager(FAST);
		await manager.connectServers({ other: remote(startServer()) }, {}, undefined, 0);
		const other = manager.getConnection("other")!.transport;
		const closeOther = other.close.bind(other);
		const allowClose = Promise.withResolvers<void>();
		other.close = () => allowClose.promise;
		const approval = path.join(dir.path(), "approved");
		const connecting = manager.connectServers(
			{ flaky: remote(flaky, { headers: { Authorization: approvedBy(approval) } }) },
			{},
			undefined,
			0,
		);
		await reached.promise;
		fs.writeFileSync(approval, "");

		const ended = manager.disconnectAll();
		release.resolve();
		await connecting;
		await Bun.sleep(QUIET_MS);

		expect(flaky.initializes).toBe(0);
		await closeOther();
		allowClose.resolve();
		await ended;
	});

	it("does not try a startup again that sent its header, though the command failed for somebody else", async () => {
		const reached = Promise.withResolvers<Headers>();
		const release = Promise.withResolvers<void>();
		const flaky = startServer({
			beforeRequest: request => {
				reached.resolve(request.headers);
				return release.promise;
			},
		});
		const { manager } = createManager(FAST);
		const approval = path.join(dir.path(), "approved");
		fs.writeFileSync(approval, "");
		const command = approvedBy(approval);
		const connecting = manager.connectServers(
			{ flaky: remote(flaky, { headers: { Authorization: command } }) },
			{},
			undefined,
			0,
		);
		expect((await reached.promise).get("Authorization")).toBe("Bearer ok");
		fs.unlinkSync(approval);
		invalidateCommandConfig(command);
		expect(await resolveConfigValue(command)).toBeUndefined();
		flaky.setDown(true);
		release.resolve();
		await connecting;
		expect((await manager.waitForStartup(0)).failed).toEqual([
			{ name: "flaky", error: expect.stringContaining("503") },
		]);
		const refusedBefore = flaky.refusals;

		await Bun.sleep(QUIET_MS);

		expect(flaky.refusals).toBe(refusedBefore);
	});

	it("does not try a plain server again that never connected", async () => {
		const flaky = startServer();
		flaky.setDown(true);
		const { manager } = createManager(FAST);
		await manager.connectServers({ flaky: remote(flaky) }, {});
		expect((await manager.waitForStartup(0)).failed.map(failure => failure.name)).toEqual(["flaky"]);
		expect(await manager.reconnectServer("flaky", { manual: true })).toBeNull();

		flaky.setDown(false);
		await Bun.sleep(QUIET_MS);

		expect(flaky.initializes).toBe(0);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
	});

	it("never starts a lazy server, not even one that replaced a server it was trying or whose first call failed", async () => {
		const refusing = startServer({ authorization: () => "Bearer ok" });
		let requests = 0;
		const dormant = startServer({ beforeRequest: () => void requests++ });
		const { manager } = createManager(FAST);
		const headers = { Authorization: `!false '${dir.path()}'` };
		await manager.connectServers({ flaky: remote(refusing, { headers }) }, {});
		expect((await manager.waitForStartup(0)).failed).toHaveLength(1);

		await manager.connectServers({ flaky: remote(dormant, { headers, lazy: true }) }, {});
		await Bun.sleep(QUIET_MS);
		expect(requests).toBe(0);

		dormant.setDown(true);
		// What the first call of a dormant server's tool runs.
		expect(await manager.reconnectServer("flaky")).toBeNull();
		dormant.setDown(false);
		await Bun.sleep(QUIET_MS);
		expect(dormant.initializes).toBe(0);
	});

	it("leaves a stdio server alone that exited or cannot start", async () => {
		const { manager } = createManager(FAST);
		const starts = path.join(dir.path(), "starts");
		const gate = path.join(dir.path(), "gate");
		fs.writeFileSync(gate, "");
		const config: MCPStdioServerConfig = {
			type: "stdio",
			command: process.execPath,
			args: [path.join(import.meta.dir, "fixtures", "lazy-mcp.ts")],
			env: { [STARTS_ENV]: starts, [GATE_ENV]: gate },
		};
		const startCount = () => fs.readFileSync(starts, "utf8").trim().split("\n").length;
		await manager.connectServers({ local: config }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["local"]);
		await until(() => manager.getServerRuntime("local")?.pid !== undefined, "the server to run");

		const running = startCount();
		process.kill(manager.getServerRuntime("local")!.pid!);
		await until(() => manager.getServerRuntime("local")?.state === "failed", "the server to exit");
		await Bun.sleep(QUIET_MS);
		expect(startCount()).toBe(running);

		fs.unlinkSync(gate);
		expect(await manager.reconnectServer("local", { manual: true })).toBeNull();
		fs.writeFileSync(gate, "");
		const refused = startCount();
		await Bun.sleep(QUIET_MS);
		expect(startCount()).toBe(refused);
	});

	it("does not keep a process alive for a retry", async () => {
		dir = TempDir.createSync("omp-mcp-lost-remote-");
		const flaky = startServer({ authorization: () => "Bearer ok" });
		const probe = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "fixtures/mcp-armed-retry-probe.ts"), flaky.url],
			{
				cwd: path.join(import.meta.dir, ".."),
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		try {
			expect(await new Response(probe.stdout).text()).toBe("flaky\n");
			// The first retry is due after 15 s; the process has nothing else left to do.
			expect(await withTimeout(probe.exited, GUARD_MS, "the armed retry held the process")).toBe(0);
		} finally {
			probe.kill();
		}
	}, 30_000);
});
