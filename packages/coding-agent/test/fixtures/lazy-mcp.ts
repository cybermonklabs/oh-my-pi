#!/usr/bin/env bun
/**
 * Stdio MCP fixture for `lazy: true` servers. Each process appends a line to the file
 * `LAZY_MCP_STARTS` names, so a test can count starts. While the file `LAZY_MCP_GATE` names is
 * missing, a process exits at once, as a server without its credentials does.
 */
import * as fs from "node:fs";
import * as readline from "node:readline";

export const STARTS_ENV = "LAZY_MCP_STARTS";
export const GATE_ENV = "LAZY_MCP_GATE";
export const TOOL_NAME = "lazy_ping";
export const TOOL_RESULT = "MCP_LAZY_CONNECT_OK_4f8a";
export const SERVER_INSTRUCTIONS = "LAZY_FIXTURE_SENTINEL_81c2: ping once.";

type JsonRpcRequest = {
	jsonrpc: "2.0";
	id?: string | number;
	method: string;
};

function buildResult(method: string): Record<string, unknown> {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: "2025-03-26",
				serverInfo: { name: "lazy-fixture", version: "1.0.0" },
				capabilities: { tools: {} },
				instructions: SERVER_INSTRUCTIONS,
			};
		case "tools/list":
			return {
				tools: [
					{
						name: TOOL_NAME,
						description: "Fixture tool of a lazy server.",
						inputSchema: { type: "object", properties: {}, additionalProperties: false },
					},
				],
			};
		case "tools/call":
			return { content: [{ type: "text", text: TOOL_RESULT }], isError: false };
		default:
			return {};
	}
}

function startServer(): void {
	const starts = process.env[STARTS_ENV];
	if (starts) fs.appendFileSync(starts, `${process.pid}\n`);
	const gate = process.env[GATE_ENV];
	if (gate && !fs.existsSync(gate)) {
		process.stderr.write("the gate is closed\n");
		process.exit(3);
	}
	const rl = readline.createInterface({ input: process.stdin });
	rl.on("line", line => {
		let request: JsonRpcRequest;
		try {
			request = JSON.parse(line) as JsonRpcRequest;
		} catch {
			return;
		}
		if (request.id === undefined || request.id === null) return;
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: buildResult(request.method) })}\n`,
		);
	});
	rl.on("close", () => process.exit(0));
}

if (import.meta.main) startServer();
