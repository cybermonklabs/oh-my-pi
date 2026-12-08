import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { buildServerSpec } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { mcpIdentity, mcpPublicIdentity } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { cacheParamsKey, McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { __saveDirsForTests, getAgentDbPath, setAgentDir, stableStringifyJson, TempDir } from "@oh-my-pi/pi-utils";
import { ScriptedUpstreams, settle } from "./mcp-host/scripted";

describe("host catalog identity for lazy startup", () => {
	let dir: TempDir;
	let store: McpStore;
	let upstreams: ScriptedUpstreams;
	let host: LocalMcpHost;
	let restoreDirs: () => void;
	const managers: MCPManager[] = [];
	const original: MCPStdioServerConfig = { type: "stdio", command: "scripted", args: ["server"] };

	beforeEach(() => {
		dir = TempDir.createSync("@omp-mcp-cache-policy-");
		restoreDirs = __saveDirsForTests();
		setAgentDir(dir.join("agent"));
		store = McpStore.open(dir.join("cache"));
		upstreams = new ScriptedUpstreams();
		upstreams.capabilities = { tools: {} };
		host = new LocalMcpHost({ store, upstreams });
	});

	afterEach(async () => {
		await Promise.all(managers.splice(0).map(manager => manager.disconnectAll()));
		await host.dispose();
		restoreDirs();
		await dir.remove();
	});

	function seed(config: MCPStdioServerConfig): void {
		const spec = buildServerSpec(config, dir.path());
		store.setEra(mcpPublicIdentity(spec), "legacy");
		store.put(mcpIdentity(spec), "server/discover", cacheParamsKey(undefined), upstreams.discoverResult(), 0);
		store.put(
			mcpIdentity(spec),
			"tools/list",
			cacheParamsKey(undefined),
			{
				tools: [{ name: "cached_tool", inputSchema: { type: "object" } }],
			},
			0,
		);
	}

	async function tools(config: MCPStdioServerConfig, name = "srv") {
		const manager = new MCPManager(dir.path(), undefined, undefined, host);
		managers.push(manager);
		const result = await manager.connectServers({ [name]: config }, {});
		expect(result.errors.size).toBe(0);
		expect(upstreams.startAttempts).toBe(0);
		expect(upstreams.probes).toBe(0);
		return result.tools.map(tool => tool.mcpToolName);
	}

	async function legacy(config: MCPStdioServerConfig, excluded: readonly string[], name = "srv"): Promise<void> {
		const identity: Record<string, unknown> = { ...config };
		for (const key of excluded) delete identity[key];
		const value = JSON.stringify({
			version: 1,
			configHash: Bun.SHA256.hash(stableStringifyJson(identity), "hex"),
			tools: [{ name: "alpha", inputSchema: { type: "object" } }],
		});
		await fs.mkdir(path.dirname(getAgentDbPath()), { recursive: true });
		using db = new Database(getAgentDbPath(), { create: true });
		db.run(
			"CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)",
		);
		db.run("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)", [
			`mcp_tools:${name}`,
			value,
			Math.floor(Date.now() / 1000) + 86_400,
		]);
	}

	it.each([
		{ excluded: ["lazy", "enabled", "timeout", "requestIdFormat", "instructions"] },
		{ excluded: ["lazy", "enabled", "timeout", "instructions"] },
		{ excluded: ["lazy", "enabled", "instructions"] },
		{ excluded: ["lazy", "instructions"] },
		{ excluded: [] },
	])("imports old version-1 policy hashes without fabricating discovery: %j", async ({ excluded }) => {
		await legacy(
			{
				...original,
				lazy: false,
				enabled: true,
				timeout: 30_000,
				requestIdFormat: "number",
				instructions: false,
			},
			excluded,
		);
		const config = {
			...original,
			lazy: true,
			timeout: 60_000,
			requestIdFormat: "string",
			instructions: true,
		} as const;
		const manager = new MCPManager(dir.path(), undefined, undefined, host);
		managers.push(manager);
		const result = await manager.connectServers({ srv: config }, {}, undefined, 0);
		expect(result.errors.size).toBe(0);
		expect(result.tools.map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		const connection = manager.getConnection("srv");
		expect(connection?.catalogState).toBe("seed");
		expect(connection?.transport.connected).toBe(false);
		expect(connection?.capabilities).toEqual({});
		expect(connection?.instructions).toBeUndefined();
		expect(manager.getConnectionStatus("srv")).toBe("disconnected");
		expect(await manager.waitForStartup(0)).toEqual({ connected: [], pending: [], failed: [] });
		const spec = buildServerSpec(config, dir.path());
		expect(store.era(mcpPublicIdentity(spec))).toBeUndefined();
		expect(store.get(mcpIdentity(spec), "server/discover", cacheParamsKey(undefined))).toBeUndefined();
		expect(upstreams.probes).toBe(0);
		expect(upstreams.startAttempts).toBe(0);
		// The imported snapshot now belongs to cache.db, not to a second legacy writer.
		await manager.disconnectAll();
		await host.dispose();
		using db = new Database(getAgentDbPath());
		db.run("DELETE FROM cache WHERE key = ?", ["mcp_tools:srv"]);
		store = McpStore.open(dir.join("cache"));
		host = new LocalMcpHost({ store, upstreams });
		expect(await tools(config)).toEqual(["alpha"]);
	});

	it("keeps an unchanged nondefault timeout in a historical hash", async () => {
		await legacy({ ...original, timeout: 45_000 }, ["lazy", "enabled"]);
		expect(await tools({ ...original, lazy: true, timeout: 45_000 })).toEqual(["alpha"]);
	});

	it.each(["era", "discovery"])("imports old tools when cache.db has only %s metadata", async metadata => {
		await legacy(original, []);
		const spec = buildServerSpec(original, dir.path());
		store.setEra(mcpPublicIdentity(spec), "modern");
		if (metadata === "discovery") {
			store.put(mcpIdentity(spec), "server/discover", cacheParamsKey(undefined), upstreams.discoverResult(), 0);
		}
		expect(await tools({ ...original, lazy: true })).toEqual(["alpha"]);
	});

	it("imports unresolved command tools without running the helper and keeps its output out of cache.db", async () => {
		const marker = dir.join("helper-ran");
		const helper = dir.join("legacy-helper.ts");
		await Bun.write(
			helper,
			`await Bun.write(${JSON.stringify(marker)}, "ran"); process.stdout.write("legacy-helper-account");`,
		);
		const command = `!${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}`;
		const config: MCPStdioServerConfig = { ...original, env: { API_TOKEN: command } };
		await legacy(config, []);
		const manager = new MCPManager(dir.path(), undefined, undefined, host);
		managers.push(manager);
		try {
			const result = await manager.connectServers({ srv: { ...config, lazy: true } }, {}, undefined, 0);
			expect(result.tools.map(tool => tool.mcpToolName)).toEqual(["alpha"]);
			expect(await Bun.file(marker).exists()).toBe(false);
			expect(upstreams.probes).toBe(0);
			expect(upstreams.startAttempts).toBe(0);
			const outcome = await result.tools[0]!.execute(
				"legacy-command",
				{ value: "upgraded" },
				undefined,
				{} as Parameters<MCPTool["execute"]>[3],
			);
			expect(outcome.details?.isError).not.toBe(true);
			expect(await Bun.file(marker).text()).toBe("ran");
			expect(upstreams.count("tools/call")).toBe(1);
			using db = new Database(dir.join("cache", "cache.db"), { readonly: true });
			expect(JSON.stringify(db.query("SELECT * FROM catalogs").all())).not.toContain("legacy-helper-account");
			expect(JSON.stringify(db.query("SELECT * FROM results").all())).not.toContain("legacy-helper-account");
		} finally {
			invalidateCommandConfig(command);
		}
	});

	it("retries a failed seed discovery before invoking its cached tool", async () => {
		await legacy(original, []);
		const manager = new MCPManager(dir.path(), undefined, undefined, host);
		managers.push(manager);
		const result = await manager.connectServers({ srv: { ...original, lazy: true } }, {}, undefined, 0);
		upstreams.startError = new MCPTransportError({
			transport: "stdio",
			stage: "connect",
			failure: "connect",
			message: "temporary start failure",
			retryable: true,
		});
		const start = upstreams.start.bind(upstreams);
		// The host's real failed-start path runs once; its next start can succeed.
		const failingStart = upstreams.startError;
		let first = true;
		upstreams.start = async (...args) => {
			upstreams.startError = first ? failingStart : undefined;
			first = false;
			return start(...args);
		};
		const outcome = await result.tools[0]!.execute(
			"retry-upgrade",
			{ value: "retry" },
			undefined,
			{} as Parameters<MCPTool["execute"]>[3],
		);
		expect(outcome.details?.isError).not.toBe(true);
		expect(upstreams.startAttempts).toBe(2);
		expect(upstreams.count("tools/call")).toBe(1);
		expect(manager.getConnection("srv")?.catalogState).toBe("discovered");
	});

	it.each(["modern", "legacy"] as const)(
		"discovers an imported tool-only server as %s before sending its first invocation",
		async era => {
			await legacy(original, []);
			const manager = new MCPManager(dir.path(), undefined, undefined, host);
			managers.push(manager);
			const result = await manager.connectServers({ srv: { ...original, lazy: true } }, {}, undefined, 0);
			upstreams.probeResult = { era };
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			upstreams.handler = async method => {
				if (method === "server/discover") {
					entered.resolve();
					await gate.promise;
				}
				return undefined;
			};
			const call = result.tools[0]!.execute(
				"first-upgraded-call",
				{ value: "upgraded" },
				undefined,
				{} as Parameters<MCPTool["execute"]>[3],
			);
			try {
				await entered.promise;
				await settle();
				expect(upstreams.probes).toBe(1);
				expect(upstreams.count("tools/call")).toBe(0);
				expect(manager.getConnectionStatus("srv")).toBe("connecting");
			} finally {
				gate.resolve();
			}
			const outcome = await call;
			expect(outcome.details?.isError).not.toBe(true);
			expect(JSON.stringify(outcome)).toContain("upgraded");
			expect(upstreams.count("tools/call")).toBe(1);
			expect(upstreams.last.era).toBe(era);
			expect(manager.getConnection("srv")?.catalogState).toBe("discovered");
			expect(manager.getConnectionStatus("srv")).toBe("connected");
		},
	);

	it.each(["identity", "name", "expired", "version", "malformed"])(
		"does not expose an old catalog after a %s mismatch",
		async mismatch => {
			await legacy(original, []);
			using db = new Database(getAgentDbPath());
			if (mismatch === "expired") db.run("UPDATE cache SET expires_at = 0");
			if (mismatch === "version") db.run("UPDATE cache SET value = json_set(value, '$.version', 2)");
			if (mismatch === "malformed") db.run("UPDATE cache SET value = json_set(value, '$.tools', 'invalid')");
			expect(
				await tools(
					{ ...original, lazy: true, ...(mismatch === "identity" ? { command: "different" } : {}) },
					mismatch === "name" ? "different" : "srv",
				),
			).toEqual([]);
		},
	);

	it.each<Partial<MCPStdioServerConfig>>([
		{ lazy: true },
		{ lazy: true, enabled: true },
		{ lazy: true, timeout: 60_000 },
		{ lazy: true, timeout: 0 },
		{ lazy: true, requestIdFormat: "string" },
		{ lazy: true, instructions: false },
		{ lazy: true, instructions: true },
	])("retains an eager-cached catalog after changing policy: %j", async policy => {
		seed(original);
		expect(await tools({ ...original, ...policy })).toEqual(["cached_tool"]);
	});

	it.each([undefined, "number", "string"] as const)(
		"reads a host cache written with requestIdFormat=%s after the encoding changes",
		async requestIdFormat => {
			seed({ ...original, requestIdFormat });
			expect(
				await tools({
					...original,
					lazy: true,
					requestIdFormat: requestIdFormat === "string" ? "number" : "string",
				}),
			).toEqual(["cached_tool"]);
		},
	);

	it("retains an explicitly configured policy after its keys are dropped", async () => {
		seed({
			...original,
			lazy: false,
			enabled: true,
			timeout: 30_000,
			requestIdFormat: "number",
			instructions: false,
		});
		expect(await tools({ ...original, lazy: true })).toEqual(["cached_tool"]);
	});

	it.each<Partial<MCPStdioServerConfig>>([
		{ command: "another-server" },
		{ args: ["different"] },
		{ env: { API_TOKEN: "different-account" }, envPolicy: "literal" },
		{ cwd: "different-directory" },
	])("does not reuse a catalog after changing connection identity: %j", async identity => {
		seed(original);
		expect(await tools({ ...original, ...identity, lazy: true })).toEqual([]);
	});

	it("shares catalogs by endpoint identity rather than configured alias", async () => {
		seed(original);
		expect(await tools({ ...original, lazy: true }, "another-alias")).toEqual(["cached_tool"]);
	});
});
