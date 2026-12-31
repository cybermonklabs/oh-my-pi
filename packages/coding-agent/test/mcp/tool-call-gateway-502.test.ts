import { afterEach, describe, expect, it } from "bun:test";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

const noop = () => {};
const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const WRITTEN = [{ type: "text" as const, text: "written" }];

interface Listening {
	readonly url: string;
	close(): Promise<void>;
}

async function listen(server: http.Server, path: string): Promise<Listening> {
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}${path}`,
		async close() {
			const closed = Promise.withResolvers<void>();
			server.close(error => (error ? closed.reject(error) : closed.resolve()));
			server.closeAllConnections();
			await closed.promise;
		},
	};
}

async function readBody(request: http.IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString();
}

/** A handshake-era Streamable HTTP MCP server whose one tool commits a write before it answers. */
async function startWriteServer(): Promise<Listening & { readonly executions: number }> {
	const state = { executions: 0, sessions: 0 };
	const sessions = new Set<string>();
	const server = http.createServer(async (request, response) => {
		if (request.method !== "POST") {
			response.writeHead(request.method === "GET" ? 405 : 200).end();
			return;
		}
		const message = JSON.parse(await readBody(request)) as { id?: number | string; method: string };
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		const header = request.headers["mcp-session-id"];
		let session = typeof header === "string" ? header : undefined;
		if (session !== undefined && !sessions.has(session)) {
			response.writeHead(404).end("Session not found");
			return;
		}
		let result: unknown = {};
		if (message.method === "initialize") {
			session = `s${++state.sessions}`;
			sessions.add(session);
			result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "writer", version: "1.0.0" },
			};
		} else if (message.method === "tools/list") {
			result = { tools: [{ name: "write", inputSchema: { type: "object" } }] };
		} else if (message.method === "tools/call") {
			// The write is committed here, before the reply leaves the server.
			state.executions++;
			result = { content: WRITTEN };
		}
		response.writeHead(200, {
			"Content-Type": "application/json",
			...(session === undefined ? {} : { "Mcp-Session-Id": session }),
		});
		response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	const listening = await listen(server, "/mcp");
	return {
		...listening,
		get executions() {
			return state.executions;
		},
	};
}

function methodOf(body: string): unknown {
	const parsed: unknown = JSON.parse(body);
	return isRecord(parsed) ? parsed.method : undefined;
}

const FORWARDED = ["accept", "authorization", "content-type", "mcp-protocol-version", "mcp-session-id"];

/**
 * A gateway in front of `upstream`. It forwards every request, and for the first
 * `tools/call` it waits for the server's whole reply, drops it and answers 502.
 */
async function startGateway(upstream: string): Promise<Listening> {
	let dropped = false;
	const server = http.createServer(async (request, response) => {
		const body = request.method === "POST" ? await readBody(request) : undefined;
		const headers: Record<string, string> = {};
		for (const name of FORWARDED) {
			const value = request.headers[name];
			if (typeof value === "string") headers[name] = value;
		}
		const reply = await fetch(upstream, { method: request.method, headers, body });
		const text = await reply.text();
		if (!dropped && body !== undefined && methodOf(body) === "tools/call") {
			dropped = true;
			response.writeHead(502).end("Bad Gateway");
			return;
		}
		const out: Record<string, string> = {};
		for (const name of ["content-type", "mcp-session-id"]) {
			const value = reply.headers.get(name);
			if (value !== null) out[name] = value;
		}
		response.writeHead(reply.status, out).end(text);
	});
	return listen(server, "/mcp");
}

describe("MCP tool call behind a gateway that loses the reply", () => {
	let cleanup: (() => Promise<void>) | undefined;

	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		await disposeLocalMcpHost();
	});

	it("runs the write once when the server commits it and the gateway then answers 502", async () => {
		const dir = TempDir.createSync("@omp-mcp-gateway-");
		const writer = await startWriteServer();
		const gateway = await startGateway(writer.url);
		const manager = new MCPManager(dir.path());
		cleanup = async () => {
			await manager.disconnectAll();
			await gateway.close();
			await writer.close();
			await dir.remove();
		};
		await manager.connectServers({ writer: { type: "http", url: gateway.url, timeout: 5_000 } }, {});
		expect((await manager.waitForStartup(0)).connected).toEqual(["writer"]);
		const tool = manager.getTools().find(candidate => candidate.mcpServerName === "writer");
		if (!tool) throw new Error("writer tool not registered");

		const result = await tool.execute("first", {}, noop, noCtx);

		expect(writer.executions).toBe(1);
		expect(result.details).toMatchObject({ isError: true, mcpOutcome: "unknown" });

		// The gateway passes the next call through: the server runs it once more.
		const next = await tool.execute("second", {}, noop, noCtx);
		expect(next.content).toEqual(WRITTEN);
		expect(writer.executions).toBe(2);
	}, 20_000);
});
