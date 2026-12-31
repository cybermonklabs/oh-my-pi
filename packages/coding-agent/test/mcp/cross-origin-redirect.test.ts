import { afterEach, describe, expect, it } from "bun:test";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCP_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { TempDir } from "@oh-my-pi/pi-utils";

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const WRITTEN = [{ type: "text" as const, text: "written" }];

/**
 * A server on the 2026-07-28 revision (it answers `server/discover`, not `initialize`) that serves MCP at `/mcp`
 * and answers 307 to `/mcp` for a POST to `/old`. Its one tool commits a write before it answers.
 */
function startWriteServer() {
	const state = { executions: 0, methods: [] as string[] };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			if (new URL(request.url).pathname === "/old") {
				return new Response(null, { status: 307, headers: { Location: "/mcp" } });
			}
			const message = (await request.json()) as { id?: number | string; method: string };
			state.methods.push(message.method);
			if (message.id === undefined) return new Response(null, { status: 202 });
			let result: Record<string, unknown>;
			switch (message.method) {
				case "server/discover":
					result = {
						supportedVersions: [MCP_PROTOCOL_VERSION],
						capabilities: { tools: {} },
						serverInfo: { name: "writer", version: "1.0.0" },
					};
					break;
				case "tools/list":
					result = { tools: [{ name: "write", inputSchema: { type: "object" } }] };
					break;
				case "tools/call":
					// The write is committed here, before the reply leaves the server.
					state.executions++;
					result = { content: WRITTEN };
					break;
				default:
					return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unknown" } });
			}
			return Response.json({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } });
		},
	});
	return { server, state, url: (path: string) => `http://127.0.0.1:${server.port}${path}` };
}

describe("MCP server on the 2026-07-28 revision whose URL redirects", () => {
	let cleanup: (() => Promise<void>) | undefined;

	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		await disposeLocalMcpHost();
	});

	/** Connects `url` as server "writer", then calls its tool once if it was registered. */
	async function connectAndCall(url: string, stop: () => Promise<void>) {
		const dir = TempDir.createSync("@omp-mcp-redirect-");
		const manager = new MCPManager(dir.path());
		cleanup = async () => {
			await manager.disconnectAll();
			await stop();
			await dir.remove();
		};
		await manager.connectServers({ writer: { type: "http", url, timeout: 5_000 } }, {});
		const startup = await manager.waitForStartup(0);
		const tool = manager.getTools().find(candidate => candidate.mcpServerName === "writer");
		const call = tool ? await tool.execute("first", {}, noop, noCtx) : undefined;
		return { connected: startup.connected, failed: startup.failed, call: call?.content };
	}

	it("refuses discovery that redirects to another origin, so no tool call meets the redirect", async () => {
		const writer = startWriteServer();
		const front = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			idleTimeout: 0,
			fetch: () => new Response(null, { status: 307, headers: { Location: writer.url("/mcp") } }),
		});

		const outcome = await connectAndCall(`http://127.0.0.1:${front.port}/mcp`, async () => {
			await front.stop(true);
			await writer.server.stop(true);
		});

		expect({
			...outcome,
			fellBackToInitialize: writer.state.methods.includes("initialize"),
			executions: writer.state.executions,
		}).toEqual({
			connected: [],
			failed: [{ name: "writer", error: expect.stringContaining("MCP discovery redirected to another origin") }],
			call: undefined,
			fellBackToInitialize: false,
			executions: 0,
		});
	}, 20_000);

	it("learns a same-origin redirect from discovery and runs the tool call once", async () => {
		const writer = startWriteServer();

		const outcome = await connectAndCall(writer.url("/old"), () => writer.server.stop(true));

		expect({ ...outcome, executions: writer.state.executions }).toEqual({
			connected: ["writer"],
			failed: [],
			call: WRITTEN,
			executions: 1,
		});
	}, 20_000);
});
