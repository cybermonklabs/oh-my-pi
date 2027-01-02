import { describe, expect, test } from "bun:test";
import {
	type MCPRuntimeSource,
	snapshotMcpRuntime,
} from "@oh-my-pi/pi-coding-agent/extensibility/inventory/mcp-runtime";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { rowHint } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/extensions-data";

const source = { provider: "native", providerName: "OMP", path: "/project/.omp/mcp.json", level: "project" } as const;
const server = { name: "apify", command: "apify-mcp", _source: source };
const extension: Extension = {
	id: "mcp:apify",
	kind: "mcp",
	name: "apify",
	displayName: "apify",
	path: source.path,
	source,
	state: "active",
	raw: server,
};

const TOOL = { mcpServerName: "apify", mcpToolName: "run_actor", description: "Run an actor." };

/** A manager that holds `tools` of a server that is not connected. */
function disconnected(dormant: true | undefined, tools = [TOOL]): MCPRuntimeSource {
	return {
		getConnectionStatus: () => "disconnected",
		describeServer: () => ({ dormant }),
		getConnection: () => undefined,
		getTools: () => tools,
	};
}

describe("/extensions row of an MCP server that is not connected", () => {
	test("a dormant lazy server is ready to use, a failed one is unavailable", () => {
		const dormant = snapshotMcpRuntime(server, disconnected(true));
		expect(dormant.tools.map(tool => tool.name)).toEqual(["run_actor"]);
		expect(rowHint(extension, dormant, undefined)).toContain("1 tool · starts on first use");
		const neverConnected = rowHint(extension, snapshotMcpRuntime(server, disconnected(true, [])), undefined);
		expect(neverConnected).toContain("not started · no tools yet");

		expect(rowHint(extension, snapshotMcpRuntime(server, disconnected(undefined)), undefined)).toContain(
			"unavailable",
		);
	});
});
