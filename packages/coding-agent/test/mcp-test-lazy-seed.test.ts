import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPServerConfig, MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import {
	__saveDirsForTests,
	getMCPConfigPath,
	getProjectDir,
	setAgentDir,
	setProjectDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { ScriptedUpstreams } from "./mcp-host/scripted";

const originalProjectDir = getProjectDir();

beforeAll(initTheme);

describe("/mcp test lazy catalog seeding", () => {
	let dir: TempDir;
	let restoreDirs: () => void;
	let host: LocalMcpHost;
	let upstreams: ScriptedUpstreams;
	let manager: MCPManager;
	let ctx: InteractiveModeContext;
	let session: AgentSession;
	let controller: MCPCommandController;
	let failNext = 0;
	let failingConnect = Promise.withResolvers<void>();
	let releaseFailure = Promise.withResolvers<void>();
	const config: MCPServerConfig = { command: "scripted", lazy: true };
	const managers: MCPManager[] = [];

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		dir = TempDir.createSync("@omp-mcp-test-seed-");
		setProjectDir(dir.path());
		setAgentDir(dir.join("agent"));
		clearCache();
		upstreams = new ScriptedUpstreams();
		upstreams.capabilities = { tools: { listChanged: true } };
		host = new LocalMcpHost({ store: McpStore.memory(), upstreams });
		// The probe resolves its working directory from the project dir; the manager must reach the same server.
		manager = new MCPManager(getProjectDir(), undefined, undefined, host);
		ctx = createInteractiveModeContext({ mcpManager: manager });
		session = new AgentSession({
			agent: new Agent(),
			sessionManager: SessionManager.inMemory(),
			settings: ctx.settings,
			modelRegistry: ctx.session.modelRegistry,
			toolRegistry: new Map(),
			builtInToolNames: [],
			rebuildSystemPrompt: async names => ({ systemPrompt: [names.join(",")] }),
		});
		ctx.session = session;
		controller = new MCPCommandController(ctx);
		failNext = 0;
		failingConnect = Promise.withResolvers<void>();
		releaseFailure = Promise.withResolvers<void>();
		const connect = mcpClient.connectToServer;
		vi.spyOn(mcpClient, "connectToServer").mockImplementation(async (name, server, options) => {
			if (!options?.live && !options?.cacheOnly && failNext > 0) {
				failNext--;
				failingConnect.resolve();
				await releaseFailure.promise;
				throw new Error("simulated manager connect failure");
			}
			return connect(name, server, { ...options, access: host });
		});
	});

	afterEach(async () => {
		releaseFailure.resolve();
		vi.useRealTimers();
		vi.restoreAllMocks();
		await manager.disconnectAll();
		await session.dispose();
		await Promise.all(managers.splice(0).map(other => other.disconnectAll()));
		await host.dispose();
		clearCache();
		restoreDirs();
		setProjectDir(originalProjectDir);
		await dir.remove();
	});

	async function writeConfig(server: MCPServerConfig = config): Promise<void> {
		await Bun.write(getMCPConfigPath("project", dir.path()), JSON.stringify({ mcpServers: { lazysrv: server } }));
		clearCache();
	}

	const output = () => renderTranscript(ctx).join("\n");

	test("a successful test seeds a first-time lazy server and the next session can use its cached tools", async () => {
		await writeConfig();
		await controller.handle("/mcp test lazysrv");
		expect(output()).toContain('Successfully connected to "lazysrv"');
		expect(output()).not.toContain("could not connect");
		expect(manager.getConnectionStatus("lazysrv")).toBe("connected");
		expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		expect(session.getActiveToolNames()).toEqual(["mcp__lazysrv_alpha"]);
		const starts = upstreams.startAttempts;
		const next = new MCPManager(getProjectDir(), undefined, undefined, host);
		managers.push(next);
		await next.discoverAndConnect();
		expect(next.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		expect(next.getConnectionStatus("lazysrv")).toBe("disconnected");
		expect(upstreams.startAttempts).toBe(starts);
	});

	test("seeds with the same normalized config that discovery uses", async () => {
		await writeConfig();
		await controller.handle("/mcp test lazysrv");
		const discovered = (await loadAllMCPConfigs(dir.path())).configs.lazysrv;
		expect(discovered?.type).toBe("stdio");
		expect(manager.getServerConfig("lazysrv")).toEqual(discovered);
	});

	test("does not force an eager server to reconnect", async () => {
		await writeConfig({ ...config, lazy: false });
		const reconnect = vi.spyOn(manager, "reconnectServer");
		await controller.handle("/mcp test lazysrv");
		expect(reconnect).not.toHaveBeenCalled();
		expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
	});

	test("replaces an already cached catalog with the tested server's current tools", async () => {
		await writeConfig();
		await manager.connectServers({ lazysrv: { ...config, lazy: false } }, {}, undefined, 0);
		await manager.disconnectAll();
		await manager.connectServers({ lazysrv: config }, {});
		expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		upstreams.tools = ["fresh_tool"];
		await controller.handle("/mcp test lazysrv");
		expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["fresh_tool"]);
		expect(session.getActiveToolNames()).toEqual(["mcp__lazysrv_fresh_tool"]);
		expect(session.getToolByName("mcp__lazysrv_alpha")).toBeUndefined();
	});

	test("releases the test connection before the manager's seeding connect", async () => {
		await writeConfig();
		const order: string[] = [];
		const disconnect = mcpClient.disconnectServer;
		vi.spyOn(mcpClient, "disconnectServer").mockImplementation(async connection => {
			await disconnect(connection);
			expect(connection.transport.connected).toBe(false);
			if (!connection.live) expect(connection.transport.cacheOnly).toBe(true);
			order.push(connection.live ? "probe released" : "cache-only link released");
		});
		const reconnect = manager.reconnectServer.bind(manager);
		vi.spyOn(manager, "reconnectServer").mockImplementation((name, options) => {
			order.push("reconnect");
			return reconnect(name, options);
		});
		await controller.handle("/mcp test lazysrv");
		// The live probe does not store tools: startup closes its partial cache-only link
		// when tools/list misses, then the manual reconnect seeds the missing catalog.
		expect(order).toEqual(["probe released", "cache-only link released", "reconnect"]);
		expect(manager.reconnectServer).toHaveBeenCalledWith("lazysrv", { manual: true });
	});

	test("does not wait for a hung probe close when an eager connection is already mounted", async () => {
		await writeConfig({ ...config, lazy: false });
		await manager.connectServers({ lazysrv: { ...config, lazy: false } }, {}, undefined, 0);
		const closing = Promise.withResolvers<void>();
		const closeGate = Promise.withResolvers<void>();
		vi.spyOn(mcpClient, "disconnectServer").mockImplementation(connection => {
			expect(connection.live).toBe(true);
			closing.resolve();
			return closeGate.promise;
		});
		try {
			await controller.handle("/mcp test lazysrv");
			expect(output()).toContain('Successfully connected to "lazysrv"');
			await closing.promise;
		} finally {
			closeGate.resolve();
		}
	});

	test("bounds a hung probe close before seeding a lazy server", async () => {
		await writeConfig();
		const closing = Promise.withResolvers<void>();
		const closeGate = Promise.withResolvers<void>();
		const seeded = Promise.withResolvers<void>();
		vi.spyOn(mcpClient, "disconnectServer").mockImplementation(() => {
			closing.resolve();
			return closeGate.promise;
		});
		const reconnect = manager.reconnectServer.bind(manager);
		vi.spyOn(manager, "reconnectServer").mockImplementation((name, options) => {
			seeded.resolve();
			return reconnect(name, options);
		});
		vi.useFakeTimers();
		const handled = controller.handle("/mcp test lazysrv");
		try {
			await closing.promise;
			expect(manager.reconnectServer).not.toHaveBeenCalled();
			vi.advanceTimersByTime(2001);
		} finally {
			vi.useRealTimers();
		}
		await seeded.promise;
		closeGate.resolve();
		await handled;
		expect(manager.reconnectServer).toHaveBeenCalledTimes(1);
		expect(manager.reconnectServer).toHaveBeenCalledWith("lazysrv", { manual: true });
		expect(manager.getConnectionStatus("lazysrv")).toBe("connected");
	});

	test("seeds a dormant link through a manual reconnect that restarts the host upstream and its crash guard", async () => {
		await writeConfig();
		const discovered = (await loadAllMCPConfigs(dir.path())).configs.lazysrv;
		if (!discovered) throw new Error("lazysrv was not discovered");
		await manager.connectServers({ lazysrv: { ...discovered, lazy: false } }, {}, undefined, 0);
		await manager.disconnectAll();
		await manager.connectServers({ lazysrv: discovered }, {});
		expect(manager.getConnection("lazysrv")?.transport.cacheOnly).toBe(true);
		await controller.handle("/mcp test lazysrv");
		expect(upstreams.peers.some(peer => peer.closeReasons.includes("restart requested"))).toBe(true);
		expect(manager.getConnectionStatus("lazysrv")).toBe("connected");
		expect(output()).not.toContain("could not connect");
	});

	test.each(["already in flight", "starts during seed"])(
		"seeds after a failed automatic reconnect that %s",
		async timing => {
			await writeConfig();
			upstreams.tools = ["stale_tool"];
			await manager.connectServers({ lazysrv: { command: "previous-server" } }, {}, undefined, 0);
			await session.refreshMCPTools(manager.getTools());
			await manager.disconnectAll();
			upstreams.tools = ["alpha"];
			await manager.connectServers({ lazysrv: config }, {});
			expect(session.getActiveToolNames()).toEqual(["mcp__lazysrv_stale_tool"]);
			failNext = 1;
			let automatic: Promise<MCPServerConnection | null> | undefined;
			if (timing === "already in flight") {
				automatic = manager.reconnectServer("lazysrv");
				await failingConnect.promise;
			} else {
				const connect = manager.connectServers.bind(manager);
				vi.spyOn(manager, "connectServers").mockImplementation(async (...args) => {
					const registration = connect(...args);
					automatic = manager.reconnectServer("lazysrv");
					await failingConnect.promise;
					return registration;
				});
			}
			const reconnect = manager.reconnectServer.bind(manager);
			vi.spyOn(manager, "reconnectServer").mockImplementation((name, options) => {
				const attempt = reconnect(name, options);
				if (options?.manual) releaseFailure.resolve();
				return attempt;
			});
			await controller.handle("/mcp test lazysrv");
			expect(await automatic).toBeNull();
			expect(manager.getConnectionStatus("lazysrv")).toBe("connected");
			expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
			expect(session.getActiveToolNames()).toEqual(["mcp__lazysrv_alpha"]);
			expect(session.getToolByName("mcp__lazysrv_stale_tool")).toBeUndefined();
			expect(output()).not.toContain("could not connect");
		},
	);

	test.each(["null", "throw"])("reports that the probe passed but the session seed failed (%s)", async failure => {
		await writeConfig();
		if (failure === "null") vi.spyOn(manager, "reconnectServer").mockResolvedValue(null);
		else vi.spyOn(manager, "reconnectServer").mockRejectedValue(new Error("spawn failed"));
		await controller.handle("/mcp test lazysrv");
		expect(output()).toContain('Successfully connected to "lazysrv"');
		expect(output()).toContain('this session could not connect "lazysrv"');
		expect(output()).toContain("/mcp reconnect lazysrv");
	});

	test("a real manager seed failure leaves the session disconnected with no live tools", async () => {
		await writeConfig();
		await manager.connectServers({ lazysrv: config }, {});
		failNext = Number.POSITIVE_INFINITY;
		releaseFailure.resolve();
		await controller.handle("/mcp test lazysrv");
		expect(manager.getConnectionStatus("lazysrv")).toBe("disconnected");
		expect(manager.getTools()).toHaveLength(0);
		expect(output()).toContain('Successfully connected to "lazysrv"');
		expect(output()).toContain('this session could not connect "lazysrv"');
		expect(output()).toContain("/mcp reconnect lazysrv");
	});

	test("lists a dormant cached server as connecting on first use, not an unreachable server", async () => {
		await writeConfig();
		upstreams.tools = ["alpha", "beta"];
		await manager.connectServers({ lazysrv: { ...config, lazy: false } }, {}, undefined, 0);
		await manager.disconnectAll();
		await manager.connectServers({ lazysrv: config }, {});
		await Bun.write(
			getMCPConfigPath("project", dir.path()),
			JSON.stringify({
				mcpServers: { lazysrv: config, downsrv: { command: "down-server" } },
			}),
		);
		clearCache();
		const report = vi.spyOn(ctx, "showCommandReport");
		await controller.handle("/mcp list");
		const body = report.mock.calls[0]?.[0].body;
		if (!body) throw new Error("MCP list did not produce a report");
		const term = createTestTerminal(() => ({ main: body() }), { columns: 200, rows: 40 });
		try {
			const lines = term.screen();
			const lazyLine = lines.find(line => line.includes("lazysrv"));
			const downLine = lines.find(line => line.includes("downsrv"));
			expect(lazyLine).toContain("2 tools");
			expect(lazyLine).toContain("connects on first use");
			expect(downLine).toContain("not connected");
			expect(downLine).not.toContain("connects on first use");
		} finally {
			term.dispose();
		}
	});
});
