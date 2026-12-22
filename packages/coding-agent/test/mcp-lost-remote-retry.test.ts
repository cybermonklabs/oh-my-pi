/**
 * A remote (`http`/`sse`) MCP server that was connected and then lost comes
 * back on its own schedule — a redeploy, a laptop waking. Without a schedule
 * on the client side, the manager's reconnect ladder is the only retry: once
 * it fails the server stays "not connected" until a tool call happens to hit
 * it, and its resource subscriptions are dead for as long as the client idles.
 *
 * Contracts defended here:
 * - a reconnect awaited by a caller (a tool call, `/mcp reconnect`) is still
 *   bounded by the ladder — the schedule never makes a tool call wait for it;
 * - a lost remote server is brought back with no tool call and no user action,
 *   however long it stays down, and the outage is reported once — every
 *   `failed` event repaints the /extensions dashboard and logs at error level;
 * - a server the user disconnected is not reconnected by the schedule;
 * - a failed startup command can recover on the schedule, but an ordinary
 *   first connection failure does not start it;
 * - a reconnect that never replaced the live connection (a declined auth
 *   challenge) does not schedule one that would.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { invalidateCommandConfig, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { MCPManager, type MCPReconnectPolicy } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPHttpServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { type FlakyHttpMcpServer, startFlakyHttpMcpServer } from "./fixtures/flaky-http-mcp";

/** Short ladder, fast schedule: three attempts per reconnect, retries at 20/40/80/80… ms. */
const FAST: MCPReconnectPolicy = { ladderMs: [10, 10], retryBaseMs: 20, retryMaxMs: 80 };
const STARTUP_RETRY: MCPReconnectPolicy = { ladderMs: [], retryBaseMs: 50, retryMaxMs: 200 };
/** Any armed timer fires within `retryMaxMs`; this much silence proves none was armed. */
const QUIET_MS = FAST.retryMaxMs * 4;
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

describe("MCP lost remote server retry schedule", () => {
	let workDir: string;
	let manager: MCPManager | undefined;
	let flaky: FlakyHttpMcpServer | undefined;

	afterEach(async () => {
		await manager?.disconnectAll();
		flaky?.stop();
		manager = undefined;
		flaky = undefined;
		if (workDir) removeSyncWithRetries(workDir);
	});

	async function connected(policy: MCPReconnectPolicy) {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		flaky = startFlakyHttpMcpServer();
		manager = new MCPManager(workDir, null, undefined, policy);
		const statuses: McpConnectionStatusEvent["type"][] = [];
		manager.addConnectionStatusListener(event => statuses.push(event.type));
		const config: MCPHttpServerConfig = { type: "http", url: flaky.url, timeout: GUARD_MS };
		await manager.connectServers({ flaky: config }, {});
		// connectServers returns after a short non-blocking window; a loaded machine can leave the
		// server connected with `tools/list` still in flight. Settle startup before reading tools.
		expect((await manager.waitForStartup(0)).connected).toEqual(["flaky"]);
		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		return { manager, flaky, statuses, config };
	}

	it("a tool call on a lost server fails within the ladder instead of waiting for the schedule", async () => {
		// A schedule this slow can only help if the tool call waits for it.
		const { manager, flaky, statuses } = await connected({ ...FAST, retryBaseMs: 60_000, retryMaxMs: 60_000 });
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered");

		flaky.setDown(true);
		await until(() => statuses.includes("failed"), "the reconnect ladder to fail");

		const started = Date.now();
		const result = await ping.execute("call-1", {}, noop, noCtx);
		expect(result.isError).toBe(true);
		expect(Date.now() - started).toBeLessThan(GUARD_MS / 2);
	});

	it("brings a lost server back on its own, however long it stays down, reporting the outage once", async () => {
		const { manager, flaky, statuses } = await connected(FAST);
		const initializesBefore = flaky.initializes;

		flaky.setDown(true);
		await until(() => statuses.includes("failed"), "the reconnect ladder to fail");
		const refusedByLadder = flaky.refusals;
		// Several scheduled attempts land while the server is still down.
		await until(() => flaky.refusals >= refusedByLadder + 3, "scheduled attempts to probe the server");
		expect(manager.getConnectionStatus("flaky")).not.toBe("connected");

		flaky.setDown(false);
		const failedAt = statuses.indexOf("failed");
		await until(() => statuses.indexOf("connected", failedAt) !== -1, "the scheduled reconnect to succeed");

		expect(manager.getConnectionStatus("flaky")).toBe("connected");
		expect(flaky.initializes).toBeGreaterThan(initializesBefore);
		expect(statuses.filter(status => status === "failed")).toHaveLength(1);

		// The session's tools follow the new connection.
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered after reconnect");
		const result = await ping.execute("call-2", {}, noop, noCtx);
		expect(result.isError).toBeFalsy();
		expect(result.content[0]).toEqual({ type: "text", text: flaky.pong });
	});

	it("a disconnected server is not reconnected by the schedule when it comes back", async () => {
		const { manager, flaky, statuses } = await connected(FAST);

		flaky.setDown(true);
		await until(() => statuses.includes("failed"), "the reconnect ladder to fail");
		await manager.disconnectServer("flaky");
		const initializesAtDisconnect = flaky.initializes;

		flaky.setDown(false);
		// Negative contract: there is no event to wait for, so wait out the
		// longest delay the schedule can arm (see QUIET_MS). Fake timers cannot
		// drive a real Bun.serve + fetch round trip.
		await Bun.sleep(QUIET_MS);

		expect(flaky.initializes).toBe(initializesAtDisconnect);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
	});

	it("a declined auth challenge on a working server does not schedule a teardown", async () => {
		const { manager, flaky, statuses } = await connected(FAST);
		const initializesBefore = flaky.initializes;
		manager.setAuthHandler(async () => undefined);

		expect(await manager.reconnectServer("flaky", { authChallenge: { wwwAuthenticate: ["Bearer"] } })).toBeNull();
		expect(manager.getConnectionStatus("flaky")).toBe("connected");

		await Bun.sleep(QUIET_MS); // negative contract, see above

		expect(flaky.initializes).toBe(initializesBefore);
		expect(statuses.filter(status => status === "connected")).toHaveLength(1);
		expect(manager.getConnectionStatus("flaky")).toBe("connected");
	});

	it("schedules a remote server whose first connect failed because its !command header failed, and connects once the command succeeds", async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		const readyFile = path.join(workDir, "approved");
		flaky = startFlakyHttpMcpServer({ authorization: () => "Bearer ok" });
		manager = new MCPManager(workDir, null, undefined, STARTUP_RETRY);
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
		expect(flaky.initializes).toBe(1);
		const ping = manager.getTools().find(tool => tool.mcpServerName === "flaky");
		if (!ping) throw new Error("ping tool not registered after startup retry");
		expect((await ping.execute("call-1", {}, noop, noCtx)).isError).toBeFalsy();
	});

	it("does not retry a startup aborted while disconnectAll is closing another server", async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		const readyFile = path.join(workDir, "approved");
		const allowClose = Promise.withResolvers<void>();
		const allowStartupResponse = Promise.withResolvers<void>();
		let closing = false;
		let startupHeld = false;
		flaky = startFlakyHttpMcpServer({
			beforeRequest: async request => {
				if (request.method === "DELETE") {
					closing = true;
					await allowClose.promise;
				}
				return undefined;
			},
		});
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
		manager = new MCPManager(workDir, null, undefined, STARTUP_RETRY);
		let disconnect: Promise<void> | undefined;
		try {
			await manager.connectServers({ closing: { type: "http", url: flaky.url } }, {}, undefined, 0);
			expect(manager.getConnectionStatus("closing")).toBe("connected");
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
			await until(() => closing, "the other server's session DELETE");
			await connecting;
			// Keep the session DELETE open long enough for a real retry to reach the server.
			await Bun.sleep(STARTUP_RETRY.retryMaxMs * 4);
			expect(startup.initializes).toBe(0);
		} finally {
			allowClose.resolve();
			allowStartupResponse.resolve();
			await disconnect;
			await manager.disconnectAll();
			startup.stop();
		}
	});

	it("does not retry a startup with a successful header when another resolution of its command fails", async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		const readyFile = path.join(workDir, "approved");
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
		manager = new MCPManager(workDir, null, undefined, STARTUP_RETRY);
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
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		flaky = startFlakyHttpMcpServer({ authorization: () => "Bearer ok" });
		const replacement = startFlakyHttpMcpServer();
		const policy = { ladderMs: [], retryBaseMs: 250, retryMaxMs: 250 };
		manager = new MCPManager(workDir, null, undefined, policy);
		try {
			await manager.connectServers(
				{
					flaky: {
						type: "http",
						url: flaky.url,
						headers: { Authorization: `!false '${workDir}'` },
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
			expect(replacement.initializes).toBe(1);
		} finally {
			await manager.disconnectAll();
			replacement.stop();
		}
	});

	it("does not schedule a server that never connected", async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lost-remote-"));
		flaky = startFlakyHttpMcpServer();
		flaky.setDown(true);
		manager = new MCPManager(workDir, null, undefined, FAST);
		const config: MCPHttpServerConfig = { type: "http", url: flaky.url, timeout: GUARD_MS };
		await manager.connectServers({ flaky: config }, {});
		expect((await manager.waitForStartup(0)).failed.map(failure => failure.name)).toEqual(["flaky"]);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");

		// The explicit paths that reach the ladder for a never-connected server.
		expect(await manager.reconnectServer("flaky")).toBeNull();
		expect(await manager.reconnectServer("flaky", { manual: true })).toBeNull();

		flaky.setDown(false);
		await Bun.sleep(QUIET_MS); // negative contract, see above

		expect(flaky.initializes).toBe(0);
		expect(manager.getConnectionStatus("flaky")).toBe("disconnected");
	});
});
