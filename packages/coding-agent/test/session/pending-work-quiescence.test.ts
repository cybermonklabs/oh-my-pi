import { expect, it } from "bun:test";
import { setTimeout as waitForFixture } from "node:timers/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { daemonClient, isolateDaemonForSmokeTest } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { shProc } from "../fixtures/daemon-proc-harness";
import { startFlakyHttpMcpServer } from "../fixtures/flaky-http-mcp";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

it.skipIf(process.platform === "win32")(
	"an SDK session with a mounted MCP server and an idle daemon can suspend",
	async () => {
		await using kit = new LeanSessionKit("@pi-host-quiescence-", { keys: ["openai"] });
		const disposeDaemon = await isolateDaemonForSmokeTest();
		const server = startFlakyHttpMcpServer();
		let extensionBound = false;
		try {
			const { session, mcpManager } = await kit.create({
				hasUI: true,
				enableMCP: true,
				deferInteractiveStartupWork: true,
				settings: Settings.isolated({ "launch.enabled": true }),
				extensions: [
					pi => {
						pi.on("session_start", () => {});
						extensionBound = true;
					},
				],
			});
			if (!mcpManager) throw new Error("Missing the MCP manager");
			expect(extensionBound).toBe(true);
			await session.startPendingMCPDiscovery();
			await mcpManager.mountServer("quiescence", { type: "http", url: server.url });
			expect(session.getToolCommandEntries().some(tool => tool.name === "mcp__quiescence_ping")).toBe(true);
			const client = await daemonClient();
			const { unit } = await client.open({
				kind: "proc",
				scope: projectScope(kit.dir.path()),
				key: "quiescence-proc",
				proc: shProc("exec sleep 60", kit.dir.path()),
				policy: { hold: "persist" },
				lease: false,
			});
			expect(unit.state).toBe("running");
			expect(session.pendingWork().backgroundJobs).toBeGreaterThanOrEqual(1);
			await client.request({ op: "stop", unit: unit.id, timeoutMs: 1_000 });

			const deadline = performance.now() + 5_000;
			let observed = session.pendingWork();
			while (!Bun.deepEquals(observed, idle) && performance.now() < deadline) {
				await waitForFixture(25);
				observed = session.pendingWork();
			}
			expect({ reading: observed, pending: describeHostWork() }).toEqual({ reading: idle, pending: [] });
		} finally {
			await kit.disposeSessions();
			server.stop();
			await disposeLocalMcpHost();
			await disposeDaemon();
		}
	},
	60_000,
);
