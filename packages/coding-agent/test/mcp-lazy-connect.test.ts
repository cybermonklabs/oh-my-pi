/**
 * MCP servers with `lazy: true`: a session offers the tools the server had when it last connected and
 * starts it only when one of them is called. Every start is a real process that leaves a mark.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { LoadMCPConfigsResult } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { type MCPConfigLoader, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import { MCPToolCache } from "@oh-my-pi/pi-coding-agent/mcp/tool-cache";
import type { MCPServerConfig, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { LOADED_TOOL, LOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { GATE_ENV, SERVER_INSTRUCTIONS, STARTS_ENV, TOOL_NAME, TOOL_RESULT } from "./fixtures/lazy-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-mcp.ts");
const LOADER_FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts");
const SERVER = "apify";
const ctx = {} as CustomToolContext;

describe("MCP servers with lazy: true", () => {
	let workDir: string;
	let starts: string;
	let gate: string;
	let storage: AgentStorage;
	const managers: MCPManager[] = [];

	beforeEach(async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-lazy-"));
		starts = path.join(workDir, "starts");
		gate = path.join(workDir, "gate");
		fs.writeFileSync(gate, "");
		storage = await AgentStorage.open(path.join(workDir, "agent.db"));
	});

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.disconnectAll();
		await disposeLocalMcpHost();
		AgentStorage.close();
		removeSyncWithRetries(workDir);
	});

	function createManager(loadConfigs?: MCPConfigLoader): MCPManager {
		const manager = new MCPManager(workDir, loadConfigs, undefined, undefined, new MCPToolCache(storage));
		managers.push(manager);
		return manager;
	}

	function eager(overrides: Partial<MCPStdioServerConfig> = {}): MCPStdioServerConfig {
		return {
			type: "stdio",
			command: process.execPath,
			args: [FIXTURE_PATH],
			env: { [STARTS_ENV]: starts, [GATE_ENV]: gate },
			...overrides,
		};
	}

	const lazy = (overrides: Partial<MCPStdioServerConfig> = {}) => eager({ lazy: true, ...overrides });

	const startCount = () => (fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").trim().split("\n").length : 0);
	const serverTools = (manager: MCPManager) => manager.getTools().filter(tool => tool.mcpServerName === SERVER);

	function toolOf(manager: MCPManager): CustomTool {
		const [tool] = serverTools(manager);
		if (!tool) throw new Error(`expected a tool of ${SERVER}`);
		return tool;
	}

	const call = async (tool: CustomTool, id = "call-1") => {
		const result = await tool.execute(id, {}, undefined, ctx);
		return {
			isError: result.isError === true,
			text: result.content.map(part => (part.type === "text" ? part.text : "")).join("\n"),
		};
	};

	/** An earlier session that connected `config`, so its tools are in the tool cache; its starts are not counted. */
	async function earlierSession(config: MCPServerConfig = eager()): Promise<void> {
		const manager = createManager();
		await manager.connectServers({ [SERVER]: config }, {}, undefined, 0);
		if (config.lazy) await manager.reconnectServer(SERVER, { manual: true });
		expect(serverTools(manager)).toHaveLength(1);
		await manager.disconnectAll();
		fs.rmSync(starts, { force: true });
	}

	// A host that has never seen the server starts it to learn its protocol, so a session that asked would show here.
	it.each([{ host: "has seen" }, { host: "has never seen" }])(
		"offers the tools of the last connect without starting a server the host $host",
		async ({ host }) => {
			await earlierSession();
			if (host === "has never seen") await disposeLocalMcpHost();
			const manager = createManager();
			const events: McpConnectionStatusEvent[] = [];

			const result = await manager.connectServers({ [SERVER]: lazy() }, {}, event => events.push(event), 0);

			await manager.waitForPendingConnections();
			expect(startCount()).toBe(0);
			expect(result.tools.map(tool => tool.mcpToolName)).toEqual([TOOL_NAME]);
			expect(result.connectedServers).toEqual([]);
			expect(result.errors.size).toBe(0);
			expect(events).toEqual([]);
			expect(manager.getConnectionStatus(SERVER)).toBe("disconnected");
		},
	);

	it("starts at the first call, once for two calls at the same time", async () => {
		await earlierSession();
		const manager = createManager();
		await manager.connectServers({ [SERVER]: lazy() }, {});
		expect(manager.getConnectionStatus(SERVER)).toBe("disconnected");
		const tool = toolOf(manager);

		const [first, second] = await Promise.all([call(tool, "call-1"), call(tool, "call-2")]);

		expect(first).toEqual({ isError: false, text: TOOL_RESULT });
		expect(second).toEqual({ isError: false, text: TOOL_RESULT });
		expect(manager.getConnectionStatus(SERVER)).toBe("connected");
		expect(startCount()).toBe(1);
		// The tools the session holds from here on use the running server.
		expect(await call(toolOf(manager), "call-3")).toEqual({ isError: false, text: TOOL_RESULT });
		expect(startCount()).toBe(1);
	});

	it("has no tools while nothing is cached, and gets them from a requested reconnect", async () => {
		const manager = createManager();

		const result = await manager.connectServers({ [SERVER]: lazy() }, {}, undefined, 0);

		expect(result.tools).toEqual([]);
		expect(result.errors.size).toBe(0);
		expect(startCount()).toBe(0);

		expect(await manager.reconnectServer(SERVER, { manual: true })).not.toBeNull();
		expect(await call(toolOf(manager))).toEqual({ isError: false, text: TOOL_RESULT });
		await manager.disconnectAll();

		const next = createManager();
		await next.connectServers({ [SERVER]: lazy() }, {});
		expect(serverTools(next)).toHaveLength(1);
	});

	// The host answers for a server it has seen without a process, so there the call itself fails; a server it has
	// never seen fails before the call is sent.
	it.each([{ host: "has seen" }, { host: "has never seen" }])(
		"fails the call that cannot start a server the host $host, naming it, and starts it for a later call",
		async ({ host }) => {
			await earlierSession();
			if (host === "has never seen") await disposeLocalMcpHost();
			fs.rmSync(gate);
			const manager = createManager();
			await manager.connectServers({ [SERVER]: lazy() }, {});
			const tool = toolOf(manager);

			const failed = await call(tool, "call-1");

			expect(failed.isError).toBe(true);
			expect(failed.text).toContain(`server: ${SERVER}`);
			expect(failed.text).toContain("the gate is closed");
			expect(failed.text).not.toContain("Outcome unknown");
			expect(startCount()).toBeGreaterThan(0);

			fs.writeFileSync(gate, "");
			expect(serverTools(manager)).toHaveLength(1);
			expect(await call(tool, "call-2")).toEqual({ isError: false, text: TOOL_RESULT });
		},
	);

	it("closes a session that never used the server without starting it", async () => {
		await earlierSession();
		const manager = createManager();
		await manager.connectServers({ [SERVER]: lazy() }, {});
		const tool = toolOf(manager);

		await manager.disconnectAll();

		expect(serverTools(manager)).toEqual([]);
		// A call still held by a closing session starts nothing either.
		expect((await call(tool)).isError).toBe(true);
		expect(startCount()).toBe(0);
	});

	it("keeps a dormant server out of the startup barrier, and reports one whose config is invalid", async () => {
		await earlierSession();
		const manager = createManager();
		const events: McpConnectionStatusEvent[] = [];
		const broken: MCPStdioServerConfig = { type: "stdio", command: "", lazy: true };

		const result = await manager.connectServers({ [SERVER]: lazy(), broken }, {}, event => events.push(event));
		const status = await manager.waitForStartup(1_000);

		expect(result.errors.get("broken")).toContain('requires "command"');
		expect(events).toEqual([
			{ type: "failed", serverName: "broken", error: expect.stringContaining('requires "command"') },
		]);
		expect(status.pending).toEqual([]);
		expect(status.failed.map(entry => entry.name)).toEqual(["broken"]);
		expect(startCount()).toBe(0);
	});

	it("drops cached tools of another connection, and keeps them across settings that only change how it is used", async () => {
		await earlierSession();
		const manager = createManager();
		await manager.connectServers({ [SERVER]: lazy() }, {});

		await manager.connectServers({ [SERVER]: lazy({ timeout: 5_000, instructions: false }) }, {});
		expect(serverTools(manager)).toHaveLength(1);

		await manager.connectServers({ [SERVER]: lazy({ args: [FIXTURE_PATH, "--edited"] }) }, {});
		expect(serverTools(manager)).toEqual([]);
		expect(startCount()).toBe(0);
	});

	it("is dormant again after a reload and across a project-config toggle", async () => {
		await earlierSession();
		const manager = createManager(async (_cwd, options) => {
			const loaded: LoadMCPConfigsResult = { configs: {}, sources: {}, exaApiKeys: [] };
			if (options?.enableProjectConfig !== false) {
				const file = path.join(workDir, ".mcp.json");
				loaded.configs[SERVER] = lazy();
				loaded.sources[SERVER] = { provider: "test", providerName: "Test", path: file, level: "project" };
			}
			return loaded;
		});
		let owned: string[] = [];
		manager.setOnToolsChanged(tools => {
			owned = tools.map(tool => tool.mcpToolName ?? "");
		});
		await manager.discoverAndConnect({ enableProjectConfig: true });
		await manager.reconcileProjectConfig(false);
		expect(serverTools(manager)).toEqual([]);
		await manager.reconcileProjectConfig(true);
		expect(serverTools(manager)).toHaveLength(1);
		await manager.waitForStartup(1_000);
		expect(owned).toEqual([TOOL_NAME]);
		expect(startCount()).toBe(0);

		await call(toolOf(manager));
		expect(startCount()).toBe(1);
		await manager.disconnectAll();
		await manager.discoverAndConnect({ enableProjectConfig: true });

		expect(manager.getConnectionStatus(SERVER)).toBe("disconnected");
		expect(serverTools(manager)).toHaveLength(1);
		expect(startCount()).toBe(1);
	});

	it("runs no credential command before the first call", async () => {
		const asked = path.join(workDir, "asked");
		const command = `!echo asked >> ${asked}; echo token`;
		const config = eager({ env: { [STARTS_ENV]: starts, [GATE_ENV]: gate, FIXTURE_TOKEN: command } });
		await earlierSession(config);
		fs.rmSync(asked);
		const manager = createManager();

		await manager.connectServers({ [SERVER]: { ...config, lazy: true } }, {});

		expect(serverTools(manager)).toHaveLength(1);
		expect(fs.existsSync(asked)).toBe(false);
		expect(await call(toolOf(manager))).toEqual({ isError: false, text: TOOL_RESULT });
		expect(fs.existsSync(asked)).toBe(true);
	});

	it("has the server's instructions once it started, not before", async () => {
		await earlierSession();
		const manager = createManager();
		await manager.connectServers({ [SERVER]: lazy() }, {});
		expect([...manager.getServerInstructions()]).toEqual([]);

		await call(toolOf(manager));

		expect([...manager.getServerInstructions()]).toEqual([[SERVER, SERVER_INSTRUCTIONS]]);
	});

	it("shows a tool loaded by the call that started the server to the calling session alone", async () => {
		const config: MCPStdioServerConfig = { type: "stdio", command: process.execPath, args: [LOADER_FIXTURE_PATH] };
		const earlier = createManager();
		await earlier.connectServers({ [SERVER]: config }, {}, undefined, 0);
		await earlier.disconnectAll();
		const manager = createManager();
		await manager.connectServers({ [SERVER]: { ...config, lazy: true } }, {});
		manager.openToolScope("child");
		const loader = manager.getTools("child").find(tool => tool.mcpToolName === LOADER_TOOL)!;

		const release = manager.trackToolCall("child", "load");
		await loader.execute("load", {}, undefined, ctx);
		release();

		expect(manager.getTools("child").map(tool => tool.mcpToolName)).toContain(LOADED_TOOL);
		expect(manager.getTools().map(tool => tool.mcpToolName)).not.toContain(LOADED_TOOL);
	});

	it("tells a dormant server from one whose start failed", async () => {
		await earlierSession();
		await disposeLocalMcpHost();
		fs.rmSync(gate);
		const manager = createManager();
		await manager.connectServers({ [SERVER]: lazy() }, {});
		expect(manager.describeServer(SERVER)).toMatchObject({ status: "disconnected", dormant: true });

		await call(toolOf(manager));
		expect(manager.describeServer(SERVER)?.dormant).toBeUndefined();
		expect(manager.describeServer(SERVER)?.error).toBeDefined();

		fs.writeFileSync(gate, "");
		await call(toolOf(manager));
		expect(manager.describeServer(SERVER)).toMatchObject({ status: "connected" });
		expect(manager.describeServer(SERVER)?.dormant).toBeUndefined();
	});

	it("connects a mounted server now and after a reload, whatever its lazy says", async () => {
		const manager = createManager(async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));

		expect(await manager.mountServer(SERVER, lazy())).toMatchObject({ status: "connected" });
		await manager.disconnectAll();
		await manager.discoverAndConnect({ startupTimeoutMs: 0 });

		expect(manager.getConnectionStatus(SERVER)).toBe("connected");
	});

	it("names a dormant server's tools as startup mounts until its owner holds them", async () => {
		await earlierSession();
		const manager = createManager(async () => ({ configs: { [SERVER]: lazy() }, sources: {}, exaApiKeys: [] }));
		const mounted: boolean[] = [];
		manager.setOnToolsChanged(tools => {
			for (const tool of tools) mounted.push(manager.isStartupMount(tool.name));
		});

		await manager.discoverAndConnect({ startup: true });
		await manager.waitForStartup(1_000);

		expect(mounted).toEqual([true]);
		expect(manager.isStartupMount(toolOf(manager).name)).toBe(false);
	});
});

describe("the tool cache behind lazy servers", () => {
	const TOOLS = [{ name: TOOL_NAME, inputSchema: { type: "object" as const, properties: {} } }];
	const CONFIG: MCPStdioServerConfig = {
		type: "stdio",
		command: "npx",
		args: ["-y", "@apify/actors-mcp-server"],
		env: { APIFY_TOKEN: "!pass apify" },
		lazy: true,
	};
	let workDir: string;
	let storage: AgentStorage;

	beforeEach(async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-tool-cache-"));
		storage = await AgentStorage.open(path.join(workDir, "agent.db"));
	});

	afterEach(() => {
		AgentStorage.close();
		removeSyncWithRetries(workDir);
	});

	it("reads the entry release 18.18.6 wrote for the same server", () => {
		// Written by `MCPToolCache.set` of 18.18.6 for CONFIG; a lazy server that misses it would start with no tools.
		const configHash = "9e49bae3edee482b5ddeff70e46848a55bb6a500990613402f3b44c2c877d817";
		storage.setCache(
			"mcp_tools:apify",
			JSON.stringify({ version: 1, configHash, tools: TOOLS }),
			Math.floor(Date.now() / 1_000) + 60,
		);

		expect(new MCPToolCache(storage).get("apify", CONFIG)).toEqual(TOOLS);
		expect(new MCPToolCache(storage).get("apify", { ...CONFIG, command: "bunx" })).toBeUndefined();
	});

	it("renews the entry of a server that stays dormant, so it outlives its expiry", async () => {
		const cache = new MCPToolCache(storage);
		const expiresSoon = Math.floor(Date.now() / 1_000) + 60;
		cache.set("apify", CONFIG, TOOLS);
		const stored = storage.getCache("mcp_tools:apify")!;
		storage.setCache("mcp_tools:apify", stored, expiresSoon);
		const manager = new MCPManager(workDir, undefined, undefined, undefined, cache);

		await manager.connectServers({ apify: CONFIG }, {});
		await manager.disconnectAll();

		const renewed: number[] = [];
		const setCache = storage.setCache.bind(storage);
		storage.setCache = (key, value, expiresAtSec) => {
			renewed.push(expiresAtSec);
			setCache(key, value, expiresAtSec);
		};
		await manager.connectServers({ apify: CONFIG }, {});
		await manager.disconnectAll();
		expect(renewed).toHaveLength(1);
		expect(renewed[0]).toBeGreaterThan(expiresSoon + 86_400);
	});
});
