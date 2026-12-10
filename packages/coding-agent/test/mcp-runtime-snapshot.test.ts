import { describe, expect, test } from "bun:test";
import {
	type MCPRuntimeSource,
	snapshotMcpRuntime,
} from "@oh-my-pi/pi-coding-agent/extensibility/inventory/mcp-runtime";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { rowHint } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/extensions-data";

const source = { provider: "native", providerName: "OMP", path: "/project/.omp/mcp.json", level: "project" } as const;
const server = { name: "github", command: "github-mcp", _source: source };
const extension: Extension = {
	id: "mcp:github",
	kind: "mcp",
	name: "github",
	displayName: "github",
	path: source.path,
	source,
	state: "active",
	raw: server,
};

describe("MCP dashboard lazy runtime hints", () => {
	test("shows cached tools as usable on first use, not unavailable", () => {
		const dormant: MCPRuntimeSource = {
			getConnectionStatus: () => "disconnected",
			getConnection: () => ({ name: "github", config: server, transport: { cacheOnly: true } }),
			getTools: () => [{ mcpServerName: "github", mcpToolName: "search_code", description: "Search code." }],
		};
		const snapshot = snapshotMcpRuntime(server, dormant);
		expect(snapshot.health).toBe("disconnected");
		expect(snapshot.tools.map(tool => tool.name)).toEqual(["search_code"]);
		expect(rowHint(extension, snapshot, undefined)).toContain("1 tool · connects on first use");
	});

	test("does not advertise first-use recovery for an ordinary failed connection retaining old tools", () => {
		const failed: MCPRuntimeSource = {
			getConnectionStatus: () => "disconnected",
			getConnection: () => ({ name: "github", config: server, transport: { cacheOnly: false } }),
			getTools: () => [{ mcpServerName: "github", mcpToolName: "search_code" }],
		};
		expect(rowHint(extension, snapshotMcpRuntime(server, failed), undefined)).toContain("unavailable");
		expect(rowHint(extension, snapshotMcpRuntime(server, undefined), undefined)).toContain("unavailable");
	});
});
