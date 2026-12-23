import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const TOOL = { name: "write", inputSchema: { type: "object" } };
const WRITTEN = [{ type: "text" as const, text: "written" }];

/** What meets the first `tools/call` after the server has read it. */
type Fault = "reset" | "gateway" | "stale" | "unauthorized" | "redirect" | "challenge";

interface FixtureServer {
	readonly url: string;
	/** `tools/call` requests that reached the server. */
	readonly writes: number;
	/** The path each of those requests was sent to. */
	readonly toolPaths: readonly string[];
	close(): Promise<void>;
}

/**
 * A handshake-era MCP server, Streamable HTTP or HTTP+SSE, whose one tool records a write.
 * `moved` answers every POST to the configured endpoint with a same-origin 307 to `/moved`.
 */
async function startServer(type: "http" | "sse", fault: Fault | undefined, moved: boolean): Promise<FixtureServer> {
	const state = { writes: 0, sessions: 0 };
	const toolPaths: string[] = [];
	const sessions = new Set<string>();
	const streams = new Map<string, http.ServerResponse>();
	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://fixture");
		if (request.method === "GET") {
			if (type === "http") {
				response.writeHead(405).end();
				return;
			}
			const session = String(++state.sessions);
			streams.set(session, response);
			request.on("close", () => streams.delete(session));
			response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			response.write(`event: endpoint\ndata: /messages?session=${session}\n\n`);
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(200).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const message = JSON.parse(Buffer.concat(chunks).toString()) as { id?: number | string; method: string };
		if (moved && url.pathname !== "/moved") {
			response.writeHead(307, { Location: `/moved${url.search}` }).end();
			return;
		}
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		const header = request.headers["mcp-session-id"];
		let session = typeof header === "string" ? header : undefined;
		if (type === "http" && session !== undefined && !sessions.has(session)) {
			response.writeHead(404).end("Session not found");
			return;
		}
		let result: unknown = {};
		switch (message.method) {
			case "initialize":
				result = {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "fixture", version: "1.0.0" },
				};
				if (type === "http") {
					session = `s${++state.sessions}`;
					sessions.add(session);
				}
				break;
			case "tools/list":
				result = { tools: [TOOL] };
				break;
			case "tools/call": {
				toolPaths.push(url.pathname);
				const first = ++state.writes === 1;
				if (first && fault === "reset") {
					request.socket.destroy();
					return;
				}
				if (first && fault === "gateway") {
					response.writeHead(502).end("Tool reply lost");
					return;
				}
				if (first && fault === "stale" && session !== undefined) {
					sessions.delete(session);
					response.writeHead(404).end("Session not found");
					return;
				}
				if (first && fault === "unauthorized") {
					response.writeHead(401).end("unauthorized");
					return;
				}
				if (first && fault === "redirect") {
					response.writeHead(307, { Location: `${url.pathname}${url.search}` }).end();
					return;
				}
				result =
					first && fault === "challenge"
						? { content: WRITTEN, isError: true, _meta: { "mcp/www_authenticate": ['Bearer scope="write"'] } }
						: { content: WRITTEN };
				break;
			}
		}
		const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
		if (type === "http") {
			response.writeHead(200, {
				"Content-Type": "application/json",
				...(session === undefined ? {} : { "Mcp-Session-Id": session }),
			});
			response.end(reply);
			return;
		}
		streams.get(url.searchParams.get("session") ?? "")?.write(`event: message\ndata: ${reply}\n\n`);
		response.writeHead(202).end();
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}${type === "http" ? "/mcp" : "/sse"}`,
		get writes() {
			return state.writes;
		},
		toolPaths,
		async close() {
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			server.closeAllConnections();
			await closed.promise;
		},
	};
}

describe("MCP tool calls that may have run", () => {
	let cleanup: (() => Promise<void>) | undefined;

	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		await disposeLocalMcpHost();
	});

	async function connected(type: "http" | "sse", fault?: Fault, moved = false) {
		const dir = TempDir.createSync("@omp-mcp-reissue-");
		const server = await startServer(type, fault, moved);
		const manager = new MCPManager(dir.path());
		cleanup = async () => {
			await manager.disconnectAll();
			await server.close();
			await dir.remove();
		};
		const tokenFile = dir.join("token");
		fs.writeFileSync(tokenFile, "Bearer fixture");
		// A `!command` header is what lets a refused call refresh its credentials.
		const config: MCPServerConfig = {
			type,
			url: server.url,
			timeout: 5_000,
			headers: { Authorization: `!cat '${tokenFile}'` },
		};
		manager.setAuthHandler(async () => config);
		await manager.connectServers({ fixture: config }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["fixture"]);
		const tool = manager.getTools().find(candidate => candidate.mcpServerName === "fixture");
		if (!tool) throw new Error("fixture tool not registered");
		return { server, tool };
	}

	const faults: Record<"http" | "sse", Fault[]> = {
		http: ["reset", "gateway", "stale", "unauthorized", "redirect", "challenge"],
		sse: ["reset", "gateway", "unauthorized", "redirect", "challenge"],
	};

	for (const type of ["http", "sse"] as const) {
		it.each(faults[type])(
			`${type}: does not send a tool call again after %s once the server read it`,
			async fault => {
				const { server, tool } = await connected(type, fault);

				const result = await tool.execute("first", {}, noop, noCtx);

				expect(server.writes).toBe(1);
				expect(result.details).toMatchObject({ isError: true, mcpOutcome: "unknown" });
				expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/^Outcome unknown:/) });

				const next = await tool.execute("second", {}, noop, noCtx);
				expect(next.content).toEqual(WRITTEN);
				expect(server.writes).toBe(2);
			},
			20_000,
		);

		it(`${type}: sends a tool call once to the endpoint a redirect moved the session to`, async () => {
			const { server, tool } = await connected(type, undefined, true);

			const result = await tool.execute("call", {}, noop, noCtx);

			expect(result.content).toEqual(WRITTEN);
			expect(server.toolPaths).toEqual(["/moved"]);
		}, 20_000);
	}
});
