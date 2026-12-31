/**
 * What the model sees of a `lazy: true` MCP server: its tools are mounted as commands from the first request,
 * a call from `bash` or `eval` starts it, and its instructions follow then, once. The model's replies report a
 * written prompt cache, so the session holds its system prompt and tells changes in messages.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { discoverAndLoadMCPTools } from "@oh-my-pi/pi-coding-agent/mcp/loader";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SERVER_INSTRUCTIONS, STARTS_ENV, TOOL_NAME, TOOL_RESULT } from "./fixtures/lazy-mcp";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-mcp.ts");
const COMMAND = `mcp__apify_${TOOL_NAME}`;

interface SentRequest {
	prompt: string;
	messages: string;
}

describe("a lazy MCP server in a session", () => {
	let kit: LeanSessionKit;
	let settings: Settings;
	let starts: string;

	beforeEach(async () => {
		kit = new LeanSessionKit("pi-mcp-lazy-", { keys: ["openai"] });
		starts = kit.dir.join("starts");
		const storage = await AgentStorage.open(kit.dir.join("agent.db"));
		settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false });
		vi.spyOn(settings, "getStorage").mockReturnValue(storage);
		writeServer({});
		const earlier = await discoverAndLoadMCPTools(kit.dir.path(), { settings, startupTimeoutMs: 0 });
		expect(earlier.tools).toHaveLength(1);
		await earlier.manager.disconnectAll();
		fs.rmSync(starts);
		writeServer({ lazy: true });
	});

	afterEach(async () => {
		await kit[Symbol.asyncDispose]();
		await disposeLocalMcpHost();
		AgentStorage.close();
		vi.restoreAllMocks();
	});

	function writeServer(extra: { lazy?: boolean; args?: string[] }): void {
		const server = { command: process.execPath, args: [FIXTURE_PATH], env: { [STARTS_ENV]: starts }, ...extra };
		fs.writeFileSync(kit.dir.join(".mcp.json"), JSON.stringify({ mcpServers: { apify: server } }));
		clearFsCache();
	}

	const startCount = () => (fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").trim().split("\n").length : 0);

	/** A session whose model answers with `turns` in order, and the requests it received. */
	async function play(turns: MockContent[][]): Promise<{ session: AgentSession; requests: SentRequest[] }> {
		const requests: SentRequest[] = [];
		const model = createMockModel({
			provider: "openai",
			id: "gpt-4o-mini",
			handler: context => {
				requests.push({
					prompt: (context.systemPrompt ?? []).join("\n"),
					messages: JSON.stringify(context.messages),
				});
				return { content: turns.shift() ?? ["done"], usage: { input: 10, cacheWrite: 100 } };
			},
		});
		const session = await kit.start({ model, settings, enableMCP: true, hasUI: true });
		session.agent.streamFn = model.stream;
		return { session, requests };
	}

	it.each([
		{ from: "bash", call: { name: "bash", arguments: { command: COMMAND } } },
		{ from: "eval", call: { name: "eval", arguments: { language: "js", code: `await tool.${COMMAND}({})` } } },
	])(
		"is offered from the first request, starts at the first call from $from, and then gives its instructions",
		async ({ call }) => {
			const { session, requests } = await play([["hello"], [{ type: "toolCall", ...call }]]);

			await session.prompt("Say hello.");
			expect(requests[0]!.prompt).toContain(COMMAND);
			expect(JSON.stringify(requests[0])).not.toContain(SERVER_INSTRUCTIONS);
			expect(startCount()).toBe(0);

			await session.prompt("Ping the server.");
			expect(startCount()).toBe(1);
			expect(requests).toHaveLength(3);
			expect(requests[2]!.messages).toContain(TOOL_RESULT);
			expect(requests[2]!.messages.split(SERVER_INSTRUCTIONS)).toHaveLength(2);
			expect(requests[2]!.prompt).toBe(requests[0]!.prompt);
		},
		60_000,
	);

	it("withdraws no instructions when a reload leaves the server dormant again", async () => {
		const { session, requests } = await play([
			[{ type: "toolCall", name: "bash", arguments: { command: COMMAND } }],
			["done"],
		]);
		await session.prompt("Ping the server.");
		expect(requests.at(-1)!.messages).toContain(SERVER_INSTRUCTIONS);

		await session.reloadMCPServers();
		await session.prompt("Go on.");

		expect(startCount()).toBe(1);
		expect(requests).toHaveLength(3);
		expect(requests[2]!.prompt).toContain(COMMAND);
		expect(requests[2]!.messages).not.toContain("Withdrawn");
	}, 60_000);

	it("tells the model that the server starts on first use, not that it is down", async () => {
		const { session, requests } = await play([
			[{ type: "toolCall", name: "bash", arguments: { command: "o2ctl mcp list; o2ctl mcp status apify" } }],
		]);

		await session.prompt("Which MCP servers are there?");

		expect(requests[1]!.messages).toContain("apify  config  stdio  starts on first use  1 tool");
		expect(requests[1]!.messages).toContain("status: starts on first use");
		expect(requests[1]!.messages).toContain(COMMAND);
		expect(requests[1]!.messages).not.toContain("disconnected");
		expect(startCount()).toBe(0);
	}, 60_000);

	it("tells the model how to load the tools of a server that never connected", async () => {
		writeServer({ lazy: true, args: [FIXTURE_PATH, "--another-server"] });
		const { session, requests } = await play([
			[{ type: "toolCall", name: "bash", arguments: { command: "o2ctl mcp list; o2ctl mcp status apify" } }],
			[{ type: "toolCall", name: "bash", arguments: { command: "o2ctl mcp reconnect apify" } }],
		]);

		await session.prompt("Which MCP servers are there?");

		expect(requests[1]!.messages).toContain("apify  config  stdio  not started  0 tools");
		expect(requests[1]!.messages).toContain("`o2ctl mcp reconnect apify` starts the server and loads them");
		expect(requests[1]!.messages).not.toContain("starts on first use");
		expect(requests[2]!.messages).toContain("apify (stdio, connected): 1 tool");
	}, 60_000);
});
