/** `/mcp` commands on a `lazy: true` server: what they say of a dormant one, and that a test loads its tools. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCPToolCache } from "@oh-my-pi/pi-coding-agent/mcp/tool-cache";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { GATE_ENV, STARTS_ENV, TOOL_NAME } from "./fixtures/lazy-mcp";
import { useMcpTestEnv, writeMcpConfig } from "./helpers/halve-mcp-command";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-mcp.ts");

describe("/mcp on a lazy server", () => {
	const env = useMcpTestEnv();
	let starts: string;
	let gate: string;
	let configFile: string;
	let cache: MCPToolCache;
	const managers: MCPManager[] = [];

	beforeEach(async () => {
		starts = path.join(env.projectDir, "starts");
		gate = path.join(env.projectDir, "gate");
		fs.writeFileSync(gate, "");
		configFile = path.join(env.projectDir, ".mcp.json");
		// No `type`: discovery fills it in, and the tool cache is keyed by the discovered config.
		const server: MCPStdioServerConfig = {
			command: process.execPath,
			args: [FIXTURE_PATH],
			env: { [STARTS_ENV]: starts, [GATE_ENV]: gate },
			lazy: true,
		};
		await writeMcpConfig(configFile, { mcpServers: { apify: server } });
		cache = new MCPToolCache(await AgentStorage.open(path.join(env.agentDir, "agent.db")));
	});

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.disconnectAll();
		await disposeLocalMcpHost();
		AgentStorage.close();
	});

	/** A session that discovered the project's servers, and what its commands print. */
	async function openSession() {
		const manager = new MCPManager(env.projectDir, undefined, undefined, undefined, cache);
		managers.push(manager);
		await manager.discoverAndConnect();
		const ctx = createInteractiveModeContext({ mcpManager: manager });
		vi.mocked(ctx.showCommandReport).mockImplementation(({ body }) => void ctx.present(body));
		const controller = new MCPCommandController(ctx);
		const run = async (command: string) => {
			await controller.handle(command);
			return renderTranscript(ctx, 160).join("\n");
		};
		return { manager, ctx, run };
	}

	const toolsOf = (manager: MCPManager) => manager.getTools().map(tool => tool.mcpToolName);

	it("a test loads the tools into this session and the next, which lists the server without starting it", async () => {
		const first = await openSession();
		expect(await first.run("/mcp list")).toContain("no tools yet, /mcp reconnect apify loads them");
		expect(fs.existsSync(starts)).toBe(false);

		const tested = await first.run("/mcp test apify");
		expect(tested).toContain('Successfully connected to "apify"');
		expect(tested).not.toContain("could not connect");
		expect(first.manager.getConnectionStatus("apify")).toBe("connected");
		expect(first.ctx.session.refreshMCPTools).toHaveBeenLastCalledWith(first.manager.getTools());
		expect(toolsOf(first.manager)).toEqual([TOOL_NAME]);
		await first.manager.disconnectAll();
		fs.rmSync(starts);

		const next = await openSession();
		expect(toolsOf(next.manager)).toEqual([TOOL_NAME]);
		expect(await next.run("/mcp list")).toContain("1 tool, starts on first use");
		expect(await next.run("/mcp reload")).toContain("Connecting servers: 0");
		expect(toolsOf(next.manager)).toEqual([TOOL_NAME]);
		expect(fs.existsSync(starts)).toBe(false);
	});

	it("a test says so when the session itself could not connect the server", async () => {
		const { manager, run } = await openSession();
		const reconnect = manager.reconnectServer.bind(manager);
		vi.spyOn(manager, "reconnectServer").mockImplementation((name, options) => {
			fs.rmSync(gate, { force: true });
			return reconnect(name, options);
		});

		const tested = await run("/mcp test apify");

		expect(tested).toContain('Successfully connected to "apify"');
		expect(tested).toContain('could not connect "apify"');
		expect(tested).toContain("/mcp reconnect apify");
	});

	it("enabling the server again leaves it dormant and says when it starts", async () => {
		const first = await openSession();
		await first.run("/mcp disable apify");
		expect(await first.run("/mcp enable apify")).toContain(
			"Status: Not started · no tools yet, /mcp reconnect apify loads them",
		);

		const { configs } = await loadAllMCPConfigs(env.projectDir);
		cache.set("apify", configs.apify!, [{ name: TOOL_NAME, inputSchema: { type: "object", properties: {} } }]);
		const { manager, run } = await openSession();

		await run("/mcp disable apify");
		expect(toolsOf(manager)).toEqual([]);
		const enabled = await run("/mcp enable apify");

		expect(enabled).toContain("Status: Not started · 1 tool, starts on first use");
		expect(enabled).not.toContain("Could not connect");
		expect(toolsOf(manager)).toEqual([TOOL_NAME]);
		expect(fs.existsSync(starts)).toBe(false);
	});
});
