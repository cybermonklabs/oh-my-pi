import { expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { until } from "../fixtures/daemon-proc-harness";
import { startFlakyHttpMcpServer } from "../fixtures/flaky-http-mcp";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

it("reports work while an HTTP MCP handshake outlives the SDK's deferred startup wait", async () => {
	await using kit = new LeanSessionKit("@pi-pending-mcp-", { keys: ["openai"] });
	const handshakeTimeoutMs = 30_000;
	const entered = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const server = startFlakyHttpMcpServer({
		beforeRequest: async request => {
			if (request.method !== "POST") return;
			entered.resolve(Date.now());
			await release.promise;
		},
	});
	try {
		await Bun.write(
			kit.dir.join(".mcp.json"),
			JSON.stringify({ mcpServers: { slow: { type: "http", url: server.url, timeout: handshakeTimeoutMs } } }),
		);
		const { session, mcpManager } = await kit.create({
			hasUI: true,
			enableMCP: true,
			deferInteractiveStartupWork: true,
			settings: Settings.isolated({
				"mcp.enableProjectConfig": true,
				"mcp.startupTimeoutMs": 50,
				"launch.enabled": false,
			}),
			extensions: [
				pi => {
					pi.on("session_start", () => {});
				},
			],
		});
		const ctx = session.extensionRunner?.createContext();
		if (!ctx || !mcpManager) throw new Error("Expected the SDK to bind an extension context and MCP manager");
		expect(ctx.pendingWork()).toEqual(idle);
		const beforeDiscovery = Date.now();
		const discovery = session.startPendingMCPDiscovery();
		if (!discovery) throw new Error("Expected the SDK to defer discovery");
		const requestEnteredAt = await entered.promise;
		await discovery;
		expect(server.initializes).toBe(0);
		const during = ctx.pendingWork();
		const pendingDuringHandshake = Bun.inspect(describeHostWork());
		expect(during, pendingDuringHandshake).toEqual({
			...idle,
			turnRunning: true,
			earliestWakeup: expect.any(String),
		});
		const deadline = Date.parse(during.earliestWakeup!);
		expect(deadline, "the held HTTP handshake's connection timeout").toBeGreaterThanOrEqual(
			beforeDiscovery + handshakeTimeoutMs,
		);
		expect(deadline, "the held HTTP handshake's connection timeout").toBeLessThanOrEqual(
			requestEnteredAt + handshakeTimeoutMs,
		);
		release.resolve();
		const startup = await mcpManager.waitForStartup(0);
		expect(startup).toEqual({ connected: ["slow"], pending: [], failed: [] });
		await until(
			() => session.getToolCommandEntries().some(entry => entry.name === "mcp__slow_ping") || undefined,
			"the SDK to mount the delayed MCP tool",
		);
		expect(server.initializes).toBeGreaterThan(0);
		await setImmediate();
		expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);
	} finally {
		release.resolve();
		await kit.disposeSessions();
		server.stop();
		await disposeLocalMcpHost();
	}
}, 60_000);
