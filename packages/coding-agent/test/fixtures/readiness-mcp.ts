#!/usr/bin/env bun
/** Marker responses shared by the stdio and loopback HTTP readiness fixtures. */
import * as readline from "node:readline";

const name = Bun.env.SRV_NAME ?? "srv";
const startupDelayMs = Number(Bun.env.DELAY_STARTUP ?? 0);

export function readinessResult(method: string, name: string): object {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name, version: "1.0.0" },
			};
		case "tools/list":
			return {
				tools: [
					{
						name: `${name}_marker`,
						description: `Return the ${name} marker.`,
						inputSchema: { type: "object", properties: {} },
					},
				],
			};
		case "tools/call":
			return { content: [{ type: "text", text: `MARKER_OK::${name}` }] };
		default:
			return {};
	}
}

async function serve(): Promise<void> {
	if (startupDelayMs > 0) await Bun.sleep(startupDelayMs);
	const lines = readline.createInterface({ input: process.stdin });
	for await (const line of lines) {
		let request: unknown;
		try {
			request = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof request !== "object" || request === null || !("method" in request)) continue;
		if (typeof request.method !== "string" || !("id" in request)) continue;
		const result = readinessResult(request.method, name);
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
	}
}

if (import.meta.main) void serve();
