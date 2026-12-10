import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { buildServerSpec } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { mcpIdentity, mcpPublicIdentity } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { LocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { cacheParamsKey, McpStore } from "@oh-my-pi/pi-coding-agent/mcp/host/store";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConfig, MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { ScriptedUpstreams, settle } from "./mcp-host/scripted";

const noCtx = {} as Parameters<MCPTool["execute"]>[3];
const day = 24 * 60 * 60 * 1000;

describe("MCP lazy connect through the host store", () => {
	let dir: TempDir;
	let store: McpStore;
	let upstreams: ScriptedUpstreams;
	let host: LocalMcpHost;
	let manager: MCPManager;
	let config: MCPStdioServerConfig;
	let restoreDirs: () => void;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-mcp-lazy-");
		restoreDirs = __saveDirsForTests();
		setAgentDir(dir.join("agent"));
		store = McpStore.open(dir.join("cache"));
		upstreams = new ScriptedUpstreams();
		upstreams.capabilities = { tools: { listChanged: true } };
		host = new LocalMcpHost({ store, upstreams });
		manager = new MCPManager(dir.path(), undefined, undefined, host);
		config = { type: "stdio", command: "scripted", lazy: true };
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.disconnectAll();
		await host.dispose();
		restoreDirs();
		await dir.remove();
	});

	function seed(era: "modern" | "legacy" = "modern", server: MCPServerConfig = config): void {
		const spec = buildServerSpec(server, dir.path());
		store.setEra(mcpPublicIdentity(spec), era);
		const key = mcpIdentity(spec);
		store.put(key, "server/discover", cacheParamsKey(undefined), upstreams.discoverResult(), 0);
		store.put(
			key,
			"tools/list",
			cacheParamsKey(undefined),
			{
				resultType: "complete",
				tools: upstreams.tools.map(name => ({ name, inputSchema: { type: "object" } })),
			},
			0,
		);
	}

	it.each(["modern", "legacy"] as const)(
		"serves stale %s tools without probing or starting, then starts on first call",
		async era => {
			seed(era);
			const result = await manager.connectServers({ lazyfixture: config }, {});
			expect(result.errors.size).toBe(0);
			expect(result.connectedServers).toEqual([]);
			expect(result.tools.map(tool => tool.mcpToolName)).toEqual(["alpha"]);
			expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
			expect(manager.getConnectedServers()).toEqual([]);
			await settle();
			expect(upstreams.probes).toBe(0);
			expect(upstreams.startAttempts).toBe(0);

			const outcome = await result.tools[0]!.execute("first-use", { value: "demand" }, undefined, noCtx);
			expect(outcome.details?.isError).not.toBe(true);
			expect(JSON.stringify(outcome)).toContain("demand");
			expect(upstreams.startAttempts).toBe(1);
			expect(manager.getConnectionStatus("lazyfixture")).toBe("connected");
		},
	);

	it("attributes a tool loaded by the first cached call only to its calling session", async () => {
		upstreams.tools = ["loader"];
		seed();
		await manager.connectServers({ lazyfixture: config }, {});
		expect(upstreams.startAttempts).toBe(0);
		const refreshed = Promise.withResolvers<void>();
		const unsubscribe = manager.addNotificationListener((server, method) => {
			if (server === "lazyfixture" && method === "notifications/tools/list_changed") refreshed.resolve();
		});
		upstreams.handler = async method => {
			if (method !== "tools/call") return undefined;
			upstreams.tools = ["loader", "loaded"];
			upstreams.last.listens[0].sink("notifications/tools/list_changed", {});
			// The server announces the tool before replying, without relying on a guessed delay.
			await refreshed.promise;
			return { resultType: "complete", content: [{ type: "text", text: "ok" }] };
		};
		manager.openToolScope("child");
		const loader = manager.getTools("child").find(tool => tool.mcpToolName === "loader");
		if (!loader) throw new Error("expected cached loader");
		const release = manager.trackToolCall("child", "cached-load");
		try {
			await loader.execute("cached-load", {}, undefined, noCtx);
			expect(manager.getTools("child").map(tool => tool.mcpToolName)).toContain("loaded");
			expect(manager.getTools().map(tool => tool.mcpToolName)).not.toContain("loaded");
			expect(upstreams.startAttempts).toBe(1);
		} finally {
			release();
			unsubscribe();
		}
	});

	it.each([false, true])(
		"stays tool-less without a complete cache (era stored: %s), then manual reconnect seeds tools",
		async eraStored => {
			if (eraStored) {
				const spec = buildServerSpec(config, dir.path());
				store.setEra(mcpPublicIdentity(spec), "modern");
				store.put(mcpIdentity(spec), "server/discover", cacheParamsKey(undefined), upstreams.discoverResult(), 0);
			}
			const result = await manager.connectServers({ lazyfixture: config }, {});
			expect(result.errors.size).toBe(0);
			expect(result.tools).toEqual([]);
			expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
			expect(upstreams.probes).toBe(0);
			expect(upstreams.startAttempts).toBe(0);
			expect(await manager.reconnectServer("lazyfixture", { manual: true })).not.toBeNull();
			expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		},
	);

	it.each(["stdio", "http"] as const)(
		"does not run a dormant %s credential helper on a cache miss",
		async transport => {
			const marker = dir.join("credential-ran");
			const helper = dir.join("credential-helper.ts");
			await Bun.write(
				helper,
				`await Bun.write(${JSON.stringify(marker)}, "ran"); process.stdout.write("fixture-credential");`,
			);
			const command = `!${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}`;
			const server: MCPServerConfig =
				transport === "stdio"
					? { ...config, env: { OMP_LAZY_TEST_CREDENTIAL: command } }
					: { type: "http", url: "https://lazy.example/mcp", headers: { Authorization: command }, lazy: true };
			try {
				const result = await manager.connectServers({ lazyfixture: server }, {}, undefined, 0);
				expect(result.errors.size).toBe(0);
				expect(result.tools).toEqual([]);
				expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
				expect(await Bun.file(marker).exists()).toBe(false);
				expect(upstreams.probes).toBe(0);
				expect(upstreams.startAttempts).toBe(0);
				expect(await manager.reconnectServer("lazyfixture", { manual: true })).not.toBeNull();
				expect(await Bun.file(marker).text()).toBe("ran");
				expect(manager.getConnectionStatus("lazyfixture")).toBe("connected");
			} finally {
				invalidateCommandConfig(command);
			}
		},
	);

	it.each(["stdio", "http"] as const)(
		"restores a cold %s command catalog without helper output and resolves fresh credentials before first use",
		async transport => {
			const marker = dir.join("credential-ran");
			const helper = dir.join("credential-helper.ts");
			await Bun.write(
				helper,
				`await Bun.write(${JSON.stringify(marker)}, "ran"); process.stdout.write("old-account");`,
			);
			const command = `!${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}`;
			const server: MCPServerConfig =
				transport === "stdio"
					? { ...config, env: { API_TOKEN: command } }
					: { type: "http", url: "https://lazy.example/mcp", headers: { Authorization: command }, lazy: true };
			try {
				await manager.connectServers({ lazyfixture: { ...server, lazy: false } }, {}, undefined, 0);
				await manager.disconnectAll();
				await host.dispose();
				invalidateCommandConfig(command);
				await Bun.write(marker, "dormant");
				await Bun.write(
					helper,
					`await Bun.write(${JSON.stringify(marker)}, "ran"); process.stdout.write("new-account");`,
				);
				upstreams = new ScriptedUpstreams();
				upstreams.capabilities = { tools: { listChanged: true } };
				store = McpStore.open(dir.join("cache"));
				host = new LocalMcpHost({ store, upstreams });
				manager = new MCPManager(dir.path(), undefined, undefined, host);
				const start = vi.spyOn(upstreams, "start");
				const result = await manager.connectServers({ lazyfixture: server }, {}, undefined, 0);
				expect(result.tools.map(tool => tool.mcpToolName)).toEqual(["alpha"]);
				expect(manager.getConnection("lazyfixture")?.catalogState).toBe("seed");
				expect(manager.getConnection("lazyfixture")?.transport.connected).toBe(false);
				expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
				expect(await Bun.file(marker).text()).toBe("dormant");
				expect(upstreams.probes).toBe(0);
				expect(upstreams.startAttempts).toBe(0);
				// Another consumer cached this command after startup; first use must still refresh it.
				await manager.prepareConfig(server);
				await Bun.write(
					helper,
					`await Bun.write(${JSON.stringify(marker)}, "ran"); process.stdout.write("first-use-account");`,
				);
				await Bun.write(marker, "primed");
				const catalogStarted = Promise.withResolvers<void>();
				const releaseCatalog = Promise.withResolvers<void>();
				upstreams.handler = async method => {
					if (method === "tools/list") {
						catalogStarted.resolve();
						await releaseCatalog.promise;
					}
					return undefined;
				};
				const call = result.tools[0]!.execute("first-use", { value: "demand" }, undefined, noCtx);
				try {
					await catalogStarted.promise;
					expect(upstreams.count("tools/call")).toBe(0);
					expect(manager.getConnectionStatus("lazyfixture")).toBe("connecting");
				} finally {
					releaseCatalog.resolve();
				}
				const outcome = await call;
				expect(outcome.details?.isError).not.toBe(true);
				expect(JSON.stringify(outcome)).toContain("demand");
				expect(await Bun.file(marker).text()).toBe("ran");
				const spec = start.mock.calls[0]?.[0];
				expect(spec?.transport === "stdio" ? spec.env.API_TOKEN : spec?.headers.Authorization).toBe(
					"first-use-account",
				);
				expect(upstreams.count("tools/call")).toBe(1);
				expect(manager.getConnection("lazyfixture")?.catalogState).toBe("discovered");
				expect(manager.getConnectionStatus("lazyfixture")).toBe("connected");
			} finally {
				invalidateCommandConfig(command);
			}
		},
	);

	it("retries a retryable upstream start failure without duplicating the first invocation", async () => {
		seed();
		const result = await manager.connectServers({ lazyfixture: config }, {});
		upstreams.startError = new MCPTransportError({
			transport: "stdio",
			stage: "connect",
			failure: "connect",
			message: "temporary start failure",
			retryable: true,
		});
		const start = upstreams.start.bind(upstreams);
		vi.spyOn(upstreams, "start").mockImplementation(async (...args) => {
			try {
				return await start(...args);
			} finally {
				upstreams.startError = undefined;
			}
		});
		const outcome = await result.tools[0]!.execute("retry-first-use", { value: "retried" }, undefined, noCtx);
		expect(outcome.details?.isError).not.toBe(true);
		expect(JSON.stringify(outcome)).toContain("retried");
		expect(upstreams.startAttempts).toBe(2);
		expect(upstreams.count("tools/call")).toBe(1);
	});

	it.each(["helper", "declared account", "cwd", "profile", "literal policy", "command policy", "auth binding"])(
		"does not expose another command catalog after changing %s",
		async boundary => {
			const command = "!printf fixture-token";
			const otherCommand = "!printf other-token";
			config = { ...config, env: { API_TOKEN: command, ACCOUNT: "one" } };
			if (boundary === "command policy") config = { ...config, envPolicy: "literal" };
			try {
				await manager.connectServers({ lazyfixture: { ...config, lazy: false } }, {}, undefined, 0);
				await manager.disconnectAll();
				invalidateCommandConfig(command);
				const starts = upstreams.startAttempts;
				const probes = upstreams.probes;
				let changed = config;
				if (boundary === "helper") changed = { ...config, env: { ...config.env, API_TOKEN: otherCommand } };
				if (boundary === "declared account") changed = { ...config, env: { ...config.env, ACCOUNT: "two" } };
				if (boundary === "cwd") changed = { ...config, cwd: "elsewhere" };
				if (boundary === "profile") setAgentDir(dir.join("other-profile"));
				if (boundary === "literal policy") changed = { ...config, envPolicy: "literal" };
				if (boundary === "command policy") changed = { ...config, envPolicy: undefined };
				if (boundary === "auth binding") changed = { ...config, auth: { type: "oauth", credentialId: "another" } };
				const result = await manager.connectServers({ lazyfixture: changed }, {}, undefined, 0);
				expect(result.tools).toEqual([]);
				expect(result.errors.size).toBe(0);
				expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
				expect(upstreams.startAttempts).toBe(starts);
				expect(upstreams.probes).toBe(probes);
			} finally {
				invalidateCommandConfig(command);
				invalidateCommandConfig(otherCommand);
			}
		},
	);

	it("reads stored OAuth credentials without refreshing until a dormant tool is used", async () => {
		const auth = await AuthStorage.create(":memory:");
		const credentialId = "mcp_lazy_test";
		const staleAccess = "stale-access";
		await auth.credentials.set(credentialId, {
			type: "oauth",
			access: staleAccess,
			refresh: "refresh-token",
			expires: Date.now() - 60_000,
		});
		manager.setAuthStorage(auth);
		config = { ...config, auth: { type: "oauth", credentialId, tokenUrl: "https://lazy.example/token" } };
		seed("modern", { ...config, env: { OAUTH_ACCESS_TOKEN: staleAccess } });
		const refresh = vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + 3_600_000,
		});
		const start = vi.spyOn(upstreams, "start");
		const catalogStarted = Promise.withResolvers<void>();
		const releaseCatalog = Promise.withResolvers<void>();
		const connected = Promise.withResolvers<void>();
		const connectedStates: string[] = [];
		const stop = manager.addConnectionStatusListener(event => {
			if (event.type !== "connected" || event.serverName !== "lazyfixture") return;
			connectedStates.push(manager.getConnectionStatus("lazyfixture"));
			connected.resolve();
		});
		try {
			const result = await manager.connectServers({ lazyfixture: config }, {}, undefined, 0);
			expect(result.tools.map(tool => tool.mcpToolName)).toEqual(["alpha"]);
			expect(refresh).not.toHaveBeenCalled();
			expect(upstreams.probes).toBe(0);
			expect(upstreams.startAttempts).toBe(0);
			upstreams.tools = ["alpha", "fresh_tool"];
			upstreams.handler = async method => {
				if (method === "tools/list") {
					catalogStarted.resolve();
					await releaseCatalog.promise;
				}
				return undefined;
			};
			const outcome = await result.tools[0]!.execute("first-use", { value: "demand" }, undefined, noCtx);
			expect(outcome.details?.isError).not.toBe(true);
			expect(refresh).toHaveBeenCalledTimes(1);
			const spec = start.mock.calls[0]?.[0];
			expect(spec?.transport === "stdio" ? spec.env.OAUTH_ACCESS_TOKEN : undefined).toBe("fresh-access");
			await catalogStarted.promise;
			expect(connectedStates).toEqual([]);
			expect(manager.getConnectionStatus("lazyfixture")).toBe("connecting");
			releaseCatalog.resolve();
			await connected.promise;
			expect(manager.getConnectionStatus("lazyfixture")).toBe("connected");
			expect(connectedStates).toEqual(["connected"]);
			expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha", "fresh_tool"]);
		} finally {
			releaseCatalog.resolve();
			stop();
			await manager.disconnectAll();
			auth.close();
		}
	});

	it("drops a dormant server's old tools when its connection identity changes", async () => {
		seed();
		await manager.connectServers({ lazyfixture: config }, {});
		expect(manager.getTools()).toHaveLength(1);
		await manager.connectServers({ lazyfixture: { ...config, args: ["edited"] } }, {});
		expect(manager.getTools()).toEqual([]);
		expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
		expect(upstreams.startAttempts).toBe(0);
		expect(upstreams.probes).toBe(0);
	});

	it.each([false, true])("supersedes a pending lazy lookup with the newer config (new cache hit: %s)", async hit => {
		seed();
		const newer = { ...config, command: "edited" };
		if (hit) {
			upstreams.tools = ["fresh_tool"];
			seed("modern", newer);
		}
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const resolve = host.resolve.bind(host);
		vi.spyOn(host, "resolve").mockImplementation(async (spec, signal) => {
			if (spec.transport === "stdio" && spec.command === config.command && spec.cacheOnly) {
				entered.resolve();
				await gate.promise;
			}
			return resolve(spec, signal);
		});
		const startup = manager.connectServers({ lazyfixture: config }, {}, undefined, 0);
		let repeated: Promise<unknown> | undefined;
		let readiness: Promise<unknown> | undefined;
		try {
			await entered.promise;
			repeated = manager.connectServers({ lazyfixture: { ...config } }, {});
			let ready = false;
			readiness = manager.waitForStartup(0).then(status => {
				ready = true;
				return status;
			});
			await settle();
			expect(ready).toBe(false);
			await manager.connectServers({ lazyfixture: newer }, {}, undefined, 0);
		} finally {
			gate.resolve();
			await Promise.all([startup, repeated, readiness]);
		}
		expect(manager.getServerConfig("lazyfixture")).toEqual(newer);
		expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(hit ? ["fresh_tool"] : []);
		expect(manager.getConnectionStatus("lazyfixture")).toBe("disconnected");
		expect(await manager.waitForStartup(0)).toEqual({ connected: [], pending: [], failed: [] });
		expect(upstreams.probes).toBe(0);
		expect(upstreams.startAttempts).toBe(0);
	});

	it.each(["server", "all"])("does not resurrect tools after disconnecting %s during a store lookup", async scope => {
		seed();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const resolve = host.resolve.bind(host);
		vi.spyOn(host, "resolve").mockImplementation(async (spec, signal) => {
			if (spec.cacheOnly) {
				entered.resolve();
				await gate.promise;
			}
			return resolve(spec, signal);
		});
		const startup = manager.connectServers({ lazyfixture: config }, {});
		await entered.promise;
		if (scope === "server") await manager.disconnectServer("lazyfixture");
		else await manager.disconnectAll();
		gate.resolve();
		await startup;
		expect(manager.getTools()).toEqual([]);
		expect(upstreams.startAttempts).toBe(0);
	});

	it.each([false, true])(
		"keeps a reconnect's live catalog when a stale lazy lookup settles (cache hit: %s)",
		async hit => {
			if (hit) seed();
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const resolve = host.resolve.bind(host);
			vi.spyOn(host, "resolve").mockImplementation(async (spec, signal) => {
				if (spec.cacheOnly) {
					entered.resolve();
					await gate.promise;
				}
				return resolve(spec, signal);
			});
			const startup = manager.connectServers({ lazyfixture: config }, {});
			await entered.promise;
			expect(await manager.reconnectServer("lazyfixture", { manual: true })).not.toBeNull();
			gate.resolve();
			await startup;
			expect(manager.getConnectionStatus("lazyfixture")).toBe("connected");
			expect(manager.getConnection("lazyfixture")?.transport.cacheOnly).toBe(false);
			expect(manager.getTools().map(tool => tool.mcpToolName)).toEqual(["alpha"]);
		},
	);

	it("keeps catalogs beyond 30 days since the last connect when dormant sessions still use them", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		seed("legacy");
		clock.mockReturnValue(start + 20 * day);
		await manager.connectServers({ lazyfixture: config }, {});
		expect(manager.getTools()).toHaveLength(1);
		await manager.disconnectAll();
		await host.dispose();
		clock.mockReturnValue(start + 40 * day);
		store = McpStore.open(dir.join("cache"));
		host = new LocalMcpHost({ store, upstreams });
		manager = new MCPManager(dir.path(), undefined, undefined, host);
		await manager.connectServers({ lazyfixture: config }, {});
		expect(manager.getTools()).toHaveLength(1);
		expect(upstreams.startAttempts).toBe(0);
		expect(upstreams.probes).toBe(0);
	});

	it("excludes valid dormant servers from readiness but reports an invalid lazy config", async () => {
		seed();
		const events: McpConnectionStatusEvent[] = [];
		const result = await manager.connectServers(
			{
				lazyfixture: config,
				broken: { type: "stdio", command: "", lazy: true },
			},
			{},
			event => events.push(event),
		);
		expect(result.errors.get("broken")).toContain('requires "command"');
		expect(events.some(event => event.type === "failed" && event.serverName === "broken")).toBe(true);
		const status = await manager.waitForStartup(1000);
		expect(status.pending).toEqual([]);
		expect(status.connected).toEqual([]);
		expect(status.failed.map(entry => entry.name)).toEqual(["broken"]);
		expect(upstreams.startAttempts).toBe(0);
	});
});

// The native provider parses user and project `mcp.json` field by field; dropping `lazy` there
// turns a lazy server eager and repeats its launch side effects in every session.
describe("lazy survives config discovery", () => {
	let dir: TempDir;
	let restoreDirs: () => void;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		dir = TempDir.createSync("@omp-mcp-lazy-discovery-");
		setAgentDir(dir.join("agent"));
		clearFsCache();
	});

	afterEach(async () => {
		clearFsCache();
		restoreDirs();
		await dir.remove();
	});

	it("carries lazy from user and project mcp.json into server configs", async () => {
		await Bun.write(
			dir.join("project", ".omp", "mcp.json"),
			JSON.stringify({ mcpServers: { projlazy: { command: "proj-lazy-cmd", lazy: true } } }),
		);
		await Bun.write(
			dir.join("agent", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					userlazy: { command: "user-lazy-cmd", lazy: "1" },
					usereager: { command: "user-eager-cmd" },
				},
			}),
		);
		const result = await loadAllMCPConfigs(dir.join("project"), { filterExa: false });
		expect(result.configs.userlazy?.lazy).toBe(true);
		expect(result.configs.projlazy?.lazy).toBe(true);
		expect(result.configs.usereager?.lazy).toBeUndefined();
	});
});
