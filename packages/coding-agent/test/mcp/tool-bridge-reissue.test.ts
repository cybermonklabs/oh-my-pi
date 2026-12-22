import { describe, expect, it } from "bun:test";
import * as http from "node:http";
import { DeferredMCPTool, MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { HttpTransport } from "@oh-my-pi/pi-coding-agent/mcp/transports/http";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";

const definition = { name: "write", inputSchema: { type: "object" as const } };
const context = {} as Parameters<MCPTool["execute"]>[3];
const reply = { content: [{ type: "text" as const, text: "written" }] };
type Fault = "reset" | "stale" | "gateway" | "challenge" | "unauthorized" | "redirect" | "tool-redirect" | "none";

async function withServer(fault: Fault, run: (connection: MCPServerConnection, writes: () => number) => Promise<void>) {
	let writes = 0;
	const server = http.createServer(async (request, response) => {
		if (request.method === "DELETE") {
			response.writeHead(200).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string };
		if (fault === "redirect" && request.url === "/") {
			response.writeHead(307, { Location: "/mcp" }).end();
			return;
		}
		if (body.method === "initialize") {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
			return;
		}
		if (body.method !== "tools/call") {
			response.writeHead(400).end();
			return;
		}
		++writes;
		if (fault === "stale" && (writes === 1 || request.headers["mcp-session-id"] === "retired")) {
			response.writeHead(404, { "Mcp-Session-Id": "retired" }).end("Expired session");
			return;
		}
		if (writes === 1) {
			if (fault === "tool-redirect") {
				response.writeHead(307, { Location: "/mcp" }).end();
				return;
			}
			if (fault === "reset") {
				request.socket.destroy();
				return;
			}
			if (fault === "gateway") {
				response.writeHead(502).end("Tool reply lost");
				return;
			}
			if (fault === "unauthorized") {
				response.writeHead(401).end("Unauthorized");
				return;
			}
		}
		const result =
			fault === "challenge" && writes === 1
				? { ...reply, isError: true, _meta: { "mcp/www_authenticate": ['Bearer scope="write"'] } }
				: reply;
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
	});
	const ready = Promise.withResolvers<void>();
	server.once("error", ready.reject);
	server.listen(0, "127.0.0.1", () => ready.resolve());
	await ready.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
	const config = { type: "http" as const, url: `http://127.0.0.1:${address.port}`, timeout: 1500 };
	const transport = new HttpTransport(config);
	await transport.connect();
	try {
		await run(
			{ name: "fixture", config, transport, serverInfo: { name: "fixture", version: "1" }, capabilities: {} },
			() => writes,
		);
	} finally {
		await transport.close();
		const closed = Promise.withResolvers<void>();
		server.close(error => (error ? closed.reject(error) : closed.resolve()));
		server.closeAllConnections();
		await closed.promise;
	}
}

function createTool(
	connection: MCPServerConnection,
	reconnect: () => Promise<MCPServerConnection | null>,
	deferred: boolean,
) {
	return deferred
		? new DeferredMCPTool(connection.name, definition, async () => connection, undefined, reconnect)
		: new MCPTool(connection, definition, reconnect);
}
for (const deferred of [false, true]) {
	describe(deferred ? "deferred MCP tool" : "connected MCP tool", () => {
		it.each(["reset", "stale", "gateway", "challenge"] as const)(
			"does not reissue after %s once the server read it",
			async fault => {
				await withServer(fault, async (connection, writes) => {
					const tool = createTool(connection, async () => connection, deferred);
					const result = await tool.execute("call", {}, undefined, context);
					expect(writes()).toBe(1);
					expect(result.content[0]).toMatchObject({
						type: "text",
						text: expect.stringMatching(/^Outcome unknown:/),
					});
					expect(result.details).toMatchObject({ mcpOutcome: "unknown" });
				});
			},
		);

		it("reissues a call that never left the process", async () => {
			await withServer("none", async (connection, writes) => {
				const unavailable = http.createServer();
				const listening = Promise.withResolvers<void>();
				unavailable.once("error", listening.reject);
				unavailable.listen(0, "127.0.0.1", listening.resolve);
				await listening.promise;
				const address = unavailable.address();
				if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
				const closed = Promise.withResolvers<void>();
				unavailable.close(error => (error ? closed.reject(error) : closed.resolve()));
				await closed.promise;
				const config = { type: "http" as const, url: `http://127.0.0.1:${address.port}`, timeout: 1500 };
				const transport = new HttpTransport(config);
				await transport.connect();
				try {
					const tool = createTool({ ...connection, config, transport }, async () => connection, deferred);
					const result = await tool.execute("call", {}, undefined, context);
					expect(writes()).toBe(1);
					expect(result.content).toEqual(reply.content);
				} finally {
					await transport.close();
				}
			});
		});
	});
}

it("sends a tool call once to the endpoint discovered during initialization", async () => {
	await withServer("redirect", async (connection, writes) => {
		await connection.transport.request("initialize");
		const result = await new MCPTool(connection, definition).execute("call", {}, undefined, context);
		expect(result.content).toEqual(reply.content);
		expect(writes()).toBe(1);
	});
});

it.each([false, true])(
	"uses a fresh session for the next intentional call after expiration (deferred=%s)",
	async deferred => {
		await withServer("stale", async (connection, writes) => {
			if (connection.config.type !== "http") throw new Error("Expected HTTP transport");
			const next = new HttpTransport(connection.config);
			await next.connect();
			try {
				let active = connection;
				const reconnect = async () => (active = { ...connection, transport: next });
				const tool = deferred
					? new DeferredMCPTool(connection.name, definition, async () => active, undefined, reconnect)
					: new MCPTool(connection, definition, reconnect);
				expect((await tool.execute("first", {}, undefined, context)).details?.mcpOutcome).toBe("unknown");
				expect(writes()).toBe(1);
				expect((await tool.execute("second", {}, undefined, context)).content).toEqual(reply.content);
				expect(writes()).toBe(2);
			} finally {
				await next.close();
			}
		});
	},
);

it("does not repeat a sent tools/call inside HTTP authentication refresh", async () => {
	await withServer("unauthorized", async (connection, writes) => {
		if (!(connection.transport instanceof HttpTransport)) throw new Error("Expected HTTP transport");
		connection.transport.onAuthError = async () => ({ Authorization: "Bearer fixture" });
		const result = await new MCPTool(connection, definition).execute("call", {}, undefined, context);
		expect(writes()).toBe(1);
		expect(result.details).toMatchObject({ mcpOutcome: "unknown" });
	});
});

it("does not follow a redirect returned after a tool commits a write", async () => {
	await withServer("tool-redirect", async (connection, writes) => {
		await connection.transport.request("initialize");
		const tool = new MCPTool(connection, definition);
		expect((await tool.execute("first", {}, undefined, context)).details?.mcpOutcome).toBe("unknown");
		expect(writes()).toBe(1);
		expect((await tool.execute("second", {}, undefined, context)).content).toEqual(reply.content);
		expect(writes()).toBe(2);
	});
});

it("will not learn a foreign origin or send its configured headers there", async () => {
	const header = "x-fixture-auth";
	const observed: Array<{ method: string; auth: string | null }> = [];
	const target = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { id: number; method: string };
			observed.push({ method: body.method, auth: request.headers.get(header) });
			return Response.json({ jsonrpc: "2.0", id: body.id, result: reply });
		},
	});
	const origin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response(null, { status: 307, headers: { Location: target.url.href } }),
	});
	const transport = new HttpTransport({
		type: "http",
		url: origin.url.href,
		timeout: 1500,
		headerPolicy: "origin-locked",
		headers: { [header]: "origin-only-fixture" },
	});
	await transport.connect();
	try {
		// The foreign server did see the safely forwarded initialize, without the configured header.
		await expect(transport.request("initialize")).rejects.toThrow("redirected to another origin");
		await expect(transport.request("tools/call", { name: "write" })).rejects.toMatchObject({
			code: 307,
			requestSent: true,
		});
		expect(observed).toEqual([{ method: "initialize", auth: null }]);
	} finally {
		await transport.close();
		await origin.stop(true);
		await target.stop(true);
	}
});
