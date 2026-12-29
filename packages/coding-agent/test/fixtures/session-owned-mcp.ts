import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
	const request = JSON.parse(line);
	if (request.id === undefined) continue;
	const result =
		request.method === "initialize"
			? {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {} },
					serverInfo: {
						name: "fixture",
						version: `${process.env.FIXTURE_SESSION_WORKER ?? "missing"}:${process.env.FIXTURE_MCP_CONTROL}:${process.pid}`,
					},
				}
			: { tools: [] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
}
