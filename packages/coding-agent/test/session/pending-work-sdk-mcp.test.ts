import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { until } from "../fixtures/daemon-proc-harness";
import { startFlakyHttpMcpServer } from "../fixtures/flaky-http-mcp";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

/** The value `read` returns unchanged for 10 reads 20 ms apart, within 5 s. */
async function steady<T>(read: () => T, what: string): Promise<T> {
	const deadline = Date.now() + 5000;
	let last = read();
	let same = 0;
	while (same < 10) {
		if (Date.now() >= deadline) throw new Error(`Timed out after 5000ms waiting for a steady ${what}`);
		await Bun.sleep(20);
		const next = read();
		same = Bun.deepEquals(next, last) ? same + 1 : 0;
		last = next;
	}
	return last;
}

it("reports work while an HTTP MCP handshake outlives the SDK's deferred startup wait", async () => {
	await using kit = new LeanSessionKit("@pi-pending-mcp-", { keys: ["openai"] });
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const server = startFlakyHttpMcpServer({
		beforeRequest: async request => {
			if (request.method !== "POST") return;
			entered.resolve();
			await release.promise;
		},
	});
	try {
		await Bun.write(
			kit.dir.join(".mcp.json"),
			JSON.stringify({ mcpServers: { slow: { type: "http", url: server.url, timeout: 30_000 } } }),
		);
		const session = await kit.start({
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
		if (!ctx) throw new Error("Expected the SDK to bind an extension context");
		await until(() => (ctx.pendingWork().turnRunning ? undefined : true), "initial service probe");
		expect(ctx.pendingWork()).toEqual(idle);
		const discovery = session.startPendingMCPDiscovery();
		if (!discovery) throw new Error("Expected the SDK to defer discovery");
		await entered.promise;
		await discovery;
		expect(server.initializes).toBe(0);
		// Other startup work settles on its own; the held handshake does not until the test releases it.
		const during = await steady(() => ctx.pendingWork(), "the reading while the handshake is held");
		release.resolve();
		await until(
			() => session.getToolCommandEntries().some(entry => entry.name === "mcp__slow_ping") || undefined,
			"the SDK to mount the delayed MCP tool",
		);
		expect(server.initializes).toBeGreaterThan(0);
		// The mount is published before the startup's own refresh settles: the actor reads idle once that ends.
		await until(() => (Bun.deepEquals(ctx.pendingWork(), idle) ? true : undefined), "the MCP startup work to settle");
		expect(during).toEqual({ ...idle, turnRunning: true });
	} finally {
		release.resolve();
		await kit.disposeSessions();
		server.stop();
		await disposeLocalMcpHost();
	}
}, 60_000);
