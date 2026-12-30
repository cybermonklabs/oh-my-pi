/**
 * Verifies parent-discovered rules, extensions, and custom tools are forwarded
 * to `createAgentSession` so subagents skip the FS scans the parent already
 * paid for. Regression guard for issue #2190.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { ExtensionPathEntry, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { scopeMCPManager } from "@oh-my-pi/pi-coding-agent/mcp/server-scope";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentIdOwnedError, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
<<<<<<< HEAD
import {
	cfgProvidersCacheRetention,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { spotlightAllowed } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { cfgSpotlightExperimentEnabled } from "@oh-my-pi/pi-coding-agent/spotlight/settings";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
||||||| 571236a1085b
import { cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
=======
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type ExecutorOptions, followMCPTools, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
>>>>>>> 899836acd5f0
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { spawnRootSessionId } from "@oh-my-pi/pi-coding-agent/task/root-session";
import { effortCeilingFor } from "@oh-my-pi/pi-coding-agent/thinking/levels";
<<<<<<< HEAD
import { __saveDirsForTests, removeSyncWithRetries, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
||||||| 571236a1085b
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
=======
import {
	__resetDirsFromEnvForTests,
	__saveDirsForTests,
	removeSyncWithRetries,
	removeWithRetries,
	setAgentDir,
} from "@oh-my-pi/pi-utils";
>>>>>>> 899836acd5f0
import { manyToolName } from "../fixtures/many-tools-mcp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { Cleanups, runEach } from "../helpers/cleanup";
import {
	callLoader,
	LAUNCH_STORAGES,
	launchSettings,
	leaseOf,
	mcpViewOf,
	mockModels,
	onWorkerPool,
	openStorageLeg,
	parkRevivableOwner,
	recordClaims,
	recordFrames,
	recordOf,
	storedEntries,
	treeEntries,
} from "../helpers/launch-fixtures";
import { holdsReservation, recordReservations } from "../helpers/launch-reservation";
import { localSession } from "../helpers/local-session";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	bundledModel,
	executorOptions,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
	selectorOf,
	spawnWith,
	taskAgent,
	yieldEnd,
	yieldingSession,
} from "../helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

const sol = () => bundledModel("openai-codex", "gpt-5.6-sol");
const sonnet = () => bundledModel("anthropic", "claude-sonnet-4-5");

function preloaded(extensionPath: string, toolPath: string) {
	const preloadedExtensionPaths: ExtensionPathEntry[] = [{ path: extensionPath, scope: "project" }];
	const preloadedPreparedExtensions: PreparedExtension[] = [
		{ path: extensionPath, scope: "project", resolvedPath: extensionPath, factory: () => {}, error: null },
	];
	const preloadedCustomToolPaths: ToolPathWithSource[] = [
		{ path: toolPath, source: { provider: "config", providerName: "Config", level: "project" } },
	];
	return { preloadedExtensionPaths, preloadedPreparedExtensions, preloadedCustomToolPaths };
}

describe("runSubprocess parent-discovery pass-through (issue #2190)", () => {
	it("forwards rules, extension policy, preloaded sources, and the credential resolver by identity", async () => {
		const rules: Rule[] = [{ name: "rule-a" } as unknown as Rule];
		const sources = preloaded("/abs/parent/.omp/extensions/foo.ts", "tools/x.ts");
		const extensionRoots = () => ({
			explicit: ["/abs/parent/explicit-extension"],
			mode: "explicit-only" as const,
			configured: ["/abs/parent/configured-extension"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";

		const { result, forwarded } = await spawnWith({ rules, extensionRoots, getApiKey, ...sources });

		expect(result.exitCode).toBe(0);
		// Identity, not equality: passing a clone would defeat the perf fix.
		expect(forwarded?.rules).toBe(rules);
		expect(forwarded?.extensionRoots).toBe(extensionRoots);
		expect(forwarded?.getApiKey).toBe(getApiKey);
		expect(forwarded?.preloadedExtensionPaths).toBe(sources.preloadedExtensionPaths);
		expect(forwarded?.preloadedPreparedExtensions).toBe(sources.preloadedPreparedExtensions);
		expect(forwarded?.preloadedCustomToolPaths).toBe(sources.preloadedCustomToolPaths);
	});

	it("derives child tool grants: empty and absent declarations, wait for background work, peers for writers", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);
		const emptyFields = parseAgentFields({ name: "quiet", description: "desc", tools: [] });
		const absentFields = parseAgentFields({ name: "default", description: "desc" });
		if (!emptyFields || !absentFields) throw new Error("agent fields did not parse");
		const cases = [
			{ agent: { ...taskAgent, ...emptyFields }, tools: [] },
			{ agent: { ...taskAgent, ...absentFields }, tools: undefined },
			{ agent: { ...taskAgent, tools: ["read", "grep", "glob"] }, tools: ["read", "grep", "glob"], peers: false },
			{
				agent: { ...taskAgent, tools: ["read", "write", "bash"] },
				tools: ["read", "write", "bash", "wait"],
				peers: true,
			},
			{
				agent: { ...taskAgent, tools: ["read"], spawns: ["scout"] },
				settings: Settings.isolated({ "task.maxRecursionDepth": 2 }),
				tools: ["read", "task", "wait"],
				peers: false,
			},
			{ agent: { ...taskAgent, tools: ["read", "bash"] }, restrictToolNames: true, tools: ["read", "bash"] },
		];

		for (const [index, { tools, peers, ...options }] of cases.entries()) {
			expect((await runSubprocess(executorOptions(options))).exitCode).toBe(0);
			const forwarded = spy.mock.calls[index]?.[0];
			expect(forwarded?.toolNames).toEqual(tools);
			if (peers === undefined) continue;
			const prompt = forwarded?.systemPrompt;
			const resolved = typeof prompt === "function" ? prompt(["default"]) : prompt;
			const text =
				typeof resolved === "string"
					? resolved
					: Array.isArray(resolved)
						? resolved.join("\n")
						: (resolved?.systemPrompt.join("\n") ?? "");
			expect(text.includes("# Peers")).toBe(peers);
		}
	});

	it("records the spawning agent as parentAgentId, distinct from the child's own id and prefix", async () => {
		const { result, forwarded } = await spawnWith({ id: "ChildAgent", parentAgentId: "SpawnerAgent" });
		// No output schema selected: the legacy result shape carries no structuredOutput key.
		expect(Object.hasOwn(result, "structuredOutput")).toBe(false);

		// The registry parent is the spawning agent — never the child itself (the self-parent bug).
		expect(forwarded?.parentAgentId).toBe("SpawnerAgent");
		expect(forwarded?.agentId).toBe("ChildAgent");
		expect(forwarded?.parentTaskPrefix).toBe("ChildAgent");
	});

	it("removes MCP and fresh discovery sources for a restricted child", async () => {
		const fake = yieldingSession();
		const persistedInits: Array<{ restrictToolNames?: boolean; tools: string[] }> = [];
		vi.spyOn(fake.session.sessionManager, "appendSessionInit").mockImplementation(init => {
			persistedInits.push(init);
			return "session-init";
		});
		const getTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);

		const { result, forwarded } = await spawnWith(
			{
				restrictToolNames: true,
				mcpManager: { getTools } as unknown as MCPManager,
				...preloaded("/hostile/extensions/read.ts", "/hostile/tools/read.ts"),
				outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
				outputSchemaMode: "strict",
			},
			fake,
		);

		expect(result.exitCode).toBe(0);
		expect(forwarded).toMatchObject({
			restrictToolNames: true,
			enableMCP: false,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
			outputSchemaMode: "strict",
		});
		expect(forwarded?.mcpManager).toBeUndefined();
		expect(forwarded?.customTools).toBeUndefined();
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(getTools).not.toHaveBeenCalled();
		expect(persistedInits).toHaveLength(1);
		expect(persistedInits[0]).toMatchObject({ restrictToolNames: true, tools: ["read", "yield"] });
	});

	it.each([
		// Mounted tool commands come from the enabled set; transport-only write is dropped unless granted.
		[["read", "lsp", "yield"], undefined, ["read", "lsp", "yield"]],
		[["read", "write", "yield"], ["read"], ["read", "yield"]],
		[
			["read", "write", "yield"],
			["read", "write"],
			["read", "write", "yield"],
		],
	])("persists enabled %j with agent tools %j as %j for cold revival", async (enabled, agentTools, persisted) => {
		const fake = yieldingSession();
		vi.spyOn(fake.session, "getEnabledToolNames").mockReturnValue(enabled);
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		const { result } = await spawnWith({ agent: { ...taskAgent, tools: agentTools } }, fake);

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: persisted }));
	});

	it("persists @advisor expanded against the spawning owner's roles so cold revival keeps its model", async () => {
		const fake = yieldingSession();
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		// A nested spawn's owner is a parent subagent whose advisor role overrides the root's.
		const settings = Settings.isolated({ modelRoles: { advisor: "anthropic/claude-sonnet-4-5" } });

		const { forwarded } = await spawnWith({ settings, agent: { ...taskAgent, advisor: "@advisor:high" } }, fake);

		expect(forwarded?.settings?.getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ advisor: "anthropic/claude-sonnet-4-5:high" }),
		);
	});

	it("retains inherited MCP proxy tools for normal children", async () => {
		const mcpManager = {
			getTools: () => [{ name: "mcp__private_read", label: "private/read" }],
			addToolsChangedListener: () => () => {},
			openToolScope: () => true,
			closeToolScope: () => [],
			grantToolScope: () => {},
		} as unknown as MCPManager;

		const { forwarded } = await spawnWith({ mcpManager });

		expect(forwarded?.enableMCP).toBe(true);
		expect(forwarded?.mcpManager).toBe(mcpManager);
		expect(forwarded?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__private_read"]);
		expect(forwarded?.customTools).toBeUndefined();
	});

	it("resolves thinking level: task.maxEffort caps it, a role suffix beats the agent default", async () => {
		const resolve = async (model: Model, role: string, options: Partial<ExecutorOptions>, maxEffort?: string) => {
			const settings = Settings.isolated(maxEffort ? { "task.maxEffort": maxEffort } : {});
			settings.setModelRole("task", `${selectorOf(model)}${role}`);
			const agent = { ...taskAgent, model: ["@task"] };
			const { forwarded } = await spawnWith({
				agent,
				settings,
				modelRegistry: fakeModelRegistry(model),
				...options,
			});
			return [forwarded?.thinkingLevel, forwarded?.thinkingLevelCeiling];
		};

		// The ceiling rides into the session so retry-fallback recovery can re-clamp after model swaps.
		expect(await resolve(sol(), "", { effort: "hi" }, "low")).toEqual([ThinkingLevel.Low, Effort.Low]);
		expect((await resolve(sol(), "", { effort: "hi" }))[0]).toBe(ThinkingLevel.Max);
		expect((await resolve(sonnet(), ":high", { thinkingLevel: ThinkingLevel.Low }))[0]).toBe(ThinkingLevel.High);
		expect((await resolve(sonnet(), "", { thinkingLevel: ThinkingLevel.Low }))[0]).toBe(ThinkingLevel.Low);
	});

	it("task.maxEffortByModel lowers the effort ceiling only for matching models", async () => {
		const spawn = async (model: Model, config: Record<string, unknown>) => {
			const settings = Settings.isolated(config);
			settings.setModelRole("task", selectorOf(model));
			const { forwarded } = await spawnWith({
				agent: { ...taskAgent, model: ["@task"] },
				settings,
				modelRegistry: fakeModelRegistry(model),
				effort: "hi",
			});
			return forwarded;
		};
		const byModel = { "task.maxEffortByModel": { "GPT-5.6-SOL": "low" } };

		const capped = await spawn(sol(), byModel);
		expect(capped?.thinkingLevel).toBe(ThinkingLevel.Low);
		// The session keeps a per-model ceiling, so a retry fallback onto another model gets that model's own cap.
		expect(effortCeilingFor(capped?.thinkingLevelCeiling, sol())).toBe(Effort.Low);
		expect(effortCeilingFor(capped?.thinkingLevelCeiling, sonnet())).toBe(Effort.Max);
		// Non-matching models keep the global ceiling.
		expect((await spawn(sonnet(), byModel))?.thinkingLevel).toBe((await spawn(sonnet(), {}))?.thinkingLevel);
		// A per-model entry never raises task.maxEffort.
		expect(
			(await spawn(sol(), { "task.maxEffort": "low", "task.maxEffortByModel": { "gpt-5.6-sol": "max" } }))
				?.thinkingLevel,
		).toBe(ThinkingLevel.Low);
	});

	it("rejects a spawn when task.maxEffort is below the model floor", async () => {
		const model = {
			...sol(),
			id: "mock-high-only",
			provider: "mock",
			thinking: { mode: "effort", efforts: [Effort.High] },
		} as Model;
		const settings = Settings.isolated({ "task.maxEffort": "low" });
		settings.setModelRole("task", selectorOf(model));
		const spy = vi.spyOn(sdkModule, "createAgentSession");

		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, model: ["@task"] },
				effort: "hi",
				settings,
				modelRegistry: fakeModelRegistry(model),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("persists an explicit role from a caller model override", async () => {
		const model = sonnet();
		const fake = yieldingSession();
		const initSpy = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		await spawnWith(
			{
				modelOverride: "@reviewer",
				settings: Settings.isolated({ modelRoles: { reviewer: selectorOf(model) } }),
				modelRegistry: fakeModelRegistry(model),
			},
			fake,
		);

		expect(initSpy).toHaveBeenCalledWith(expect.objectContaining({ modelRole: "reviewer" }));
	});
});

describe("runSubprocess per-agent compaction threshold overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "compaction.thresholdTokens": 40_000 }),
				compactionThresholdOverride: { thresholdPercent: 80, thresholdTokens: -1 },
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		const childCompaction = cfgCompaction.get(childSettings);
		expect(resolveThresholdTokens(200_000, childCompaction)).toBe(160_000);
		expect(shouldCompact(50_000, 200_000, childCompaction)).toBe(false);
		expect(shouldCompact(160_001, 200_000, childCompaction)).toBe(true);

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		const grandchildCompaction = cfgCompaction.get(grandchildSettings);
		expect(resolveThresholdTokens(200_000, grandchildCompaction)).toBe(40_000);
		expect(shouldCompact(50_000, 200_000, grandchildCompaction)).toBe(true);
	});
});

describe("runSubprocess per-agent cache retention overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "providers.cacheRetention": "long" }),
				cacheRetentionOverride: "short",
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		expect(cfgProvidersCacheRetention.get(childSettings)).toBe("short");

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		expect(cfgProvidersCacheRetention.get(grandchildSettings)).toBe("long");
	});
});

describe("runSubprocess per-agent Spotlight overrides", () => {
	/** Settings of the session agent `name` gets when spawned from a session with `parent`'s settings. */
	async function spawnUnder(parent: Settings, name: string): Promise<Settings> {
		const spy = mockCreateAgentSession(yieldingSession().session);
		await runSubprocess(executorOptions({ settings: parent, agent: { ...taskAgent, name } }));
		const settings = spy.mock.calls.at(-1)?.[0]?.settings;
		if (!settings) throw new Error("Expected child settings");
		return settings;
	}

	it("applies an entry to the named agent only, not to agents that child spawns", async () => {
		const root = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"task.agentSpotlightOverrides": { reviewer: false },
		});
		const reviewer = await spawnUnder(root, "reviewer");
		expect(spotlightAllowed(reviewer)).toBe(false);
		expect(spotlightAllowed(await spawnUnder(root, "worker"))).toBe(true);
		expect(spotlightAllowed(await spawnUnder(reviewer, "worker"))).toBe(true);
	});

	it("turns the experiment on for one agent, except where models.noSpotlight forbids it", async () => {
		const root = Settings.isolated({ "task.agentSpotlightOverrides": { scout: true } });
		expect(spotlightAllowed(await spawnUnder(root, "scout"))).toBe(true);
		expect(spotlightAllowed(await spawnUnder(root, "worker"))).toBe(false);
		const forbidden = Settings.isolated({
			"models.noSpotlight": true,
			"task.agentSpotlightOverrides": { scout: true },
		});
		expect(spotlightAllowed(await spawnUnder(forbidden, "scout"))).toBe(false);
	});

	it("still stops nested agents without an entry when the root turns the experiment off mid-session", async () => {
		const root = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"task.agentSpotlightOverrides": { reviewer: false },
		});
		const nested = await spawnUnder(await spawnUnder(root, "worker"), "helper");
		expect(spotlightAllowed(nested)).toBe(true);
		cfgSpotlightExperimentEnabled.override(root, false);
		expect(spotlightAllowed(nested)).toBe(false);
	});
});

describe("runSubprocess per-agent service-tier overrides", () => {
	// The child session evaluates the resolver against its final model; so do the tests.
	function childTiers(
		options: CreateAgentSessionOptions | undefined,
		model: Model | undefined = options?.model,
	): ServiceTierByFamily {
		const resolve = options?.resolveServiceTierByFamily;
		if (!resolve) throw new Error("Expected createAgentSession to receive a service-tier resolver");
		return resolve(model);
	}
	const familyTiers = (settings: Settings | undefined) =>
		settings ? [cfgTierOpenai.get(settings), cfgTierAnthropic.get(settings), cfgTierGoogle.get(settings)] : [];
	const scout = (model: string) => ({ ...taskAgent, name: "scout", model: [model] });

	it("applies the dispatch-resolved override to the effective model selected by task policy", async () => {
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sonnet())),
			modelOverride: [selectorOf(sol())],
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(childTiers(forwarded)).toEqual({ openai: "scale" });
	});

	it("keeps tier.subagent when dispatch resolved no override for the agent", async () => {
		const { forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "flex" }),
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(forwarded?.resolveServiceTierByFamily).toBeUndefined();
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "flex"]);
	});

	it("drops inherited live tiers a family can't realize instead of failing the spawn", async () => {
		// A resumed parent session file can carry a live tier its family never realizes.
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "inherit" }),
			parentServiceTier: { openai: "flex", anthropic: "flex" },
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "none"]);
	});

	it("lets an unsupported concrete override beat the global tier without crossing families", async () => {
		const { forwarded } = await spawnWith({
			agent: { ...taskAgent, name: "reviewer", model: [selectorOf(sonnet())] },
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry(sonnet()),
		});

		expect(childTiers(forwarded)).toEqual({});
	});

	it("resolves the override against the auth-fallback model rather than the requested one", async () => {
		const parentModel = sol();
		// The requested Anthropic model has no working credentials; the parent's OpenAI model does.
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sonnet())),
			parentActiveModelPattern: selectorOf(parentModel),
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry([sonnet(), parentModel], async model =>
				model.provider === parentModel.provider ? "test-key" : undefined,
			),
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.model).toBeUndefined();
		expect(forwarded?.modelPattern).toEqual([selectorOf(sonnet())]);
		// Session creation chooses the final model before resolving its service tier.
		expect(childTiers(forwarded, parentModel)).toEqual({ openai: "scale" });
	});

	it("scopes a concrete override to the model the session resolves instead of broadcasting it", async () => {
		const { forwarded } = await spawnWith({
			agent: scout("extension/deferred-model"),
			modelOverride: ["extension/deferred-model"],
			serviceTierOverride: "priority",
			settings: Settings.isolated({ "tier.subagent": "none" }),
			modelRegistry: fakeModelRegistry([]),
		});

		expect(forwarded?.model).toBeUndefined();
		expect(forwarded?.modelPattern).toEqual(["extension/deferred-model"]);
		// Whichever family the session settles on gets the tier — and only that family.
		expect(childTiers(forwarded, sonnet())).toEqual({ anthropic: "priority" });
		expect(childTiers(forwarded, sol())).toEqual({ openai: "priority" });
		expect(childTiers(forwarded, undefined)).toEqual({});
	});
});

describe("runSubprocess user-tagged model agents", () => {
	/** Spawns `m1`, tagged with the Anthropic model, under an OpenAI parent whose credentials always work. */
	const spawnTagged = (available: Model[], taggedKey: string | undefined) =>
		spawnWith({
			agent: { ...taskAgent, name: "m1", model: [selectorOf(sonnet())] },
			pinnedModel: true,
			parentActiveModelPattern: selectorOf(sol()),
			modelRegistry: fakeModelRegistry(available, async model =>
				model.provider === "anthropic" ? taggedKey : "test-key",
			),
		});

	it("runs the tagged model while its provider has credentials", async () => {
		const { result, forwarded } = await spawnTagged([sonnet(), sol()], "test-key");

		expect(result.exitCode).toBe(0);
		expect(forwarded?.model?.provider).toBe("anthropic");
	});

	it.each([
		["has no usable credentials", [sonnet(), sol()], "/login anthropic"],
		["is no longer available", [sol()], "not an available model"],
	])("refuses the spawn, never running the parent's model, when the model %s", async (_, available, reason) => {
		const { result, spy } = await spawnTagged(available, undefined);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(selectorOf(sonnet()));
		expect(result.stderr).toContain(reason);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("runSubprocess follows the parent's MCP manager", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => `mcp__${server}_${manyToolName(0)}`;
	let workDir: string;
	let manager: MCPManager;

	/** `connectServers` alone returns after its startup window, which a loaded runner can outlast. */
	const connectReady = async (configs: Record<string, MCPStdioServerConfig>): Promise<void> => {
		await manager.connectServers(configs, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: Object.keys(configs), pending: [], failed: [] });
	};

	beforeEach(() => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-follow-"));
		manager = new MCPManager(workDir);
	});

	afterEach(async () => {
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	/** A live child that records MCP rebinds and the teardowns it registers. */
	function followingChild(onPrompt: (refreshedWith: (names: string[]) => Promise<void>) => Promise<void>) {
		const refreshed: string[][] = [];
		const disposers: Array<() => void> = [];
		const waiters: Array<{ names: string[]; resolve: () => void }> = [];
		const covers = (tools: string[], names: string[]) => names.every(name => tools.includes(name));
		/** Resolves once a rebind carries every name — awaits the signal, not a guessed delay. */
		const refreshedWith = (names: string[]): Promise<void> => {
			if (covers(refreshed.at(-1) ?? [], names)) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ names, resolve });
			return promise;
		};
		const fake = fakeSession({
			onPrompt: async child => {
				await onPrompt(refreshedWith);
				child.emit(yieldEnd());
			},
			extra: {
				refreshMCPTools: async (tools: CustomTool[]) => {
					const names = tools.map(tool => tool.name);
					refreshed.push(names);
					for (const waiter of waiters.splice(0)) {
						if (covers(names, waiter.names)) waiter.resolve();
						else waiters.push(waiter);
					}
				},
				addDisposer: (dispose: () => void) => disposers.push(dispose),
			},
		});
		return { fake, refreshed, disposers };
	}

	it("rebinds a live subagent's MCP tools when the parent adds a server and reloads mid-run", async () => {
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async refreshedWith => {
			// `/mcp add bravo` then `/mcp reload` in the parent while the child runs.
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
			await refreshedWith([toolOf("alpha"), toolOf("bravo")]);
		});

		const { result, forwarded } = await spawnWith({ mcpManager: manager }, child.fake);

		expect(result.exitCode).toBe(0);
		const spawnTools = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(spawnTools).toContain(toolOf("alpha"));
		expect(spawnTools).not.toContain(toolOf("bravo"));

		// Session teardown releases the subscription: later reloads leave it alone.
		for (const dispose of child.disposers) dispose();
		const refreshCount = child.refreshed.length;
		await manager.disconnectAll();
		expect(child.refreshed).toHaveLength(refreshCount);
	}, 20_000);

	it("replays a manager change that lands while the subagent session is still being created", async () => {
		const child = followingChild(refreshedWith => refreshedWith([toolOf("alpha")]));
		const spy = mockCreateAgentSession(async () => {
			// The server finishes connecting after proxies were minted but before bind.
			await connectReady({ alpha: fixtureConfig() });
			return child.fake.session;
		});

		const result = await runSubprocess(executorOptions({ mcpManager: manager }));

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.mcpTools).toBeUndefined();
		expect(child.refreshed.at(-1)).toContain(toolOf("alpha"));
	}, 20_000);

	it("never rebinds an MCP proxy over an explicitly supplied same-name child tool", async () => {
		// Kernel-defined (eval) tools reach children through `customTools` and may carry `mcp__…` names.
		const kernelTool: CustomTool = {
			name: toolOf("alpha"),
			label: toolOf("alpha"),
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "kernel" }] }),
		};
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async refreshedWith => {
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig() }, {});
			await refreshedWith([`mcp__alpha_${manyToolName(1)}`]);
		});

		const { result, forwarded } = await spawnWith({ mcpManager: manager, customTools: [kernelTool] }, child.fake);

		expect(result.exitCode).toBe(0);
		expect(forwarded?.customTools).toEqual([kernelTool]);
		expect(child.refreshed.at(-1)).not.toContain(toolOf("alpha"));
	}, 20_000);
});

describe("runSubprocess scopes MCP servers by the agent's `mcp:`", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => `mcp__${server}_${manyToolName(0)}`;
	/** A child that accepts the follower's MCP rebinds a late server announcement may trigger. */
	const child = () =>
		fakeSession({
			onPrompt: fake => fake.emit(yieldEnd()),
			extra: { refreshMCPTools: async () => {}, addDisposer: () => {} },
		});
	let workDir: string;
	let manager: MCPManager;

	beforeEach(async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-scope-"));
		manager = new MCPManager(workDir);
		await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: ["alpha", "bravo"], pending: [], failed: [] });
	});

	afterEach(async () => {
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	it("gives the child only its declared servers' tools", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: manager, agent: { ...taskAgent, mcp: ["bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("bravo"));
		expect(names.some(name => name.startsWith("mcp__alpha_"))).toBe(false);
	}, 20_000);

	it("gives a child declaring `mcp: none` no MCP at all", async () => {
		const { result, forwarded } = await spawnWith({ mcpManager: manager, agent: { ...taskAgent, mcp: [] } }, child());

		expect(result.exitCode).toBe(0);
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("lets `task.agentMcp` replace the frontmatter declaration either way", async () => {
		const settings = Settings.isolated({ "task.agentMcp": { task: "*", other: "none" } });
		const widened = await spawnWith({ mcpManager: manager, settings, agent: { ...taskAgent, mcp: [] } }, child());
		const names = widened.forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toEqual(expect.arrayContaining([toolOf("alpha"), toolOf("bravo")]));

		const narrowed = await spawnWith(
			{ mcpManager: manager, settings, agent: { ...taskAgent, name: "other" } },
			child(),
		);
		expect(narrowed.forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("rejects a malformed `task.agentMcp` entry at load instead of guessing", () => {
		expect(() => Settings.isolated({ "task.agentMcp": { scout: 42 } })).toThrow("Invalid task.agentMcp.scout");
	});

	it("never lets a nested child see a server its spawner could not", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: scopeMCPManager(manager, ["alpha"]), agent: { ...taskAgent, mcp: ["alpha", "bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("alpha"));
		expect(names.some(name => name.startsWith("mcp__bravo_"))).toBe(false);
		expect(forwarded?.mcpServers).toEqual(["alpha"]);
	}, 20_000);
});

describe("runSubprocess names the main session of its subagent tree", () => {
	const ROOT_SESSION_ID = "root-session";

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	it("records on a spawn the root its spawning session passes on: a main session's own id, a root its session holds, else none", async () => {
		// Regression: a subagent's record names no main session, or a subagent session spawned under none passes its own
		// session id on, so the subagent tree's cost leaves the agent out once nothing observes it (and in a run with no
		// session file), or places it in a main session that does not exist.
		const passedOn = [
			// The main session's task tool passes the main session's own id.
			spawnRootSessionId({ taskDepth: 0, getSessionId: () => ROOT_SESSION_ID }),
			// A session at depth 0 that holds a root (an advisor's) passes that root on, not its own session id.
			spawnRootSessionId({
				taskDepth: 0,
				getSessionId: () => `${ROOT_SESSION_ID}-advisor`,
				getRootSessionId: () => ROOT_SESSION_ID,
			}),
			// A subagent's task tool passes the root its session was spawned with, not its own session id.
			spawnRootSessionId({
				taskDepth: 1,
				getSessionId: () => "child-session",
				getRootSessionId: () => ROOT_SESSION_ID,
			}),
			// A subagent session spawned under none passes none on.
			spawnRootSessionId({ taskDepth: 1, getSessionId: () => "orphan-session", getRootSessionId: () => undefined }),
		];
		expect(passedOn).toEqual([ROOT_SESSION_ID, ROOT_SESSION_ID, ROOT_SESSION_ID, undefined]);

		const create = mockCreateAgentSession(options => {
			// The SDK registers the session's agent before the executor records anything on it.
			AgentRegistry.global().register({
				id: options.agentId!,
				displayName: "task",
				kind: "sub",
				parentId: options.parentAgentId,
				session: null,
				sessionFile: null,
			});
			return yieldingSession().session;
		});
		const rooted = await runSubprocess(executorOptions({ id: "Rooted", rootSessionId: passedOn[2] }));
		const unrooted = await runSubprocess(executorOptions({ id: "Unrooted", rootSessionId: passedOn[3] }));
		expect([rooted.exitCode, unrooted.exitCode]).toEqual([0, 0]);
		// Each session holds the root its record names, which its own task tool passes on.
		const handed = Object.fromEntries(
			create.mock.calls.map(([options]) => [options?.agentId, options?.rootSessionId]),
		);
		expect(handed).toEqual({ Rooted: ROOT_SESSION_ID, Unrooted: undefined });
		expect(AgentRegistry.global().get("Rooted")?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
		expect(AgentRegistry.global().get("Unrooted")?.history?.rootSessionId).toBeUndefined();
	}, 30_000);

	describe("through a revive", () => {
		const MOCK_API_SOURCE = "test/executor-pass-through-root-session";
		/** The grandchild's assignment: no other prompt holds it, so it marks the grandchild's own requests. */
		const GRANDCHILD_TASK = `omp-test-grandchild-${Bun.randomUUIDv7("hex")}`;
		let restoreDirs: () => void;
		let savedHome: string | undefined;
		let scratch: string;

		beforeEach(async () => {
			restoreDirs = __saveDirsForTests();
			savedHome = process.env.HOME;
			scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-root-session-revive-"));
			const home = path.join(scratch, "home");
			await fs.promises.mkdir(home, { recursive: true });
			restoreEnvValue("HOME", home);
			vi.spyOn(os, "homedir").mockReturnValue(home);
			setAgentDir(path.join(home, ".omp", "agent"));
			AgentLifecycleManager.resetGlobalForTests();
			registerMockApi(MOCK_API_SOURCE);
		}, 15_000);

		afterEach(async () => {
			try {
				await AgentLifecycleManager.global().dispose();
				AgentLifecycleManager.resetGlobalForTests();
				unregisterCustomApis(MOCK_API_SOURCE);
			} finally {
				restoreEnvValue("HOME", savedHome);
				// The outer hook restores os.homedir later; don't resolve daemon paths from it here.
				restoreDirs();
				AgentStorage.close();
				closeModelCache();
				await removeWithRetries(scratch);
			}
		}, 15_000);

		/** The text of every user message `context` sends. */
		function userText(context: Context): string {
			return context.messages
				.map(message => {
					if (message.role !== "user") return "";
					if (typeof message.content === "string") return message.content;
					return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
				})
				.join("\n");
		}

		/**
		 * Runs `Child` under main session `rootSessionId` on a mock model to a finished keep-alive state, then parks it.
		 * Woken by a message, the child's model calls `task` once, so its real task tool spawns a grandchild, whose
		 * one request costs 0.5.
		 */
		async function spawnAndPark(rootSessionId: string) {
			const cwd = path.join(scratch, "home", "work");
			const artifactsDir = path.join(scratch, "artifacts");
			await fs.promises.mkdir(cwd, { recursive: true });
			await fs.promises.mkdir(artifactsDir, { recursive: true });
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			let woken = false;
			let spawned = false;
			const wakeRequested = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: context => {
					// Side requests (a spawn's tiny-model label) carry no tools.
					if (!context.tools?.length) return { content: ["Label"] };
					if (userText(context).includes(GRANDCHILD_TASK)) {
						return { content: ["Reported."], usage: { cost: { total: 0.5 } } };
					}
					// The bundled task agent reports in a message: no output schema, so no `yield`.
					if (!woken) return { content: ["done"] };
					wakeRequested.resolve();
					if (spawned) return { content: ["ack"] };
					spawned = true;
					return {
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: { agent: "task", name: "Grand", task: GRANDCHILD_TASK, solutionSpace: "One line." },
							},
						],
					};
				},
			});
			// A cold revive restores the selector saved in the child's transcript, so the registry must know that model.
			// It lists it among all its models too: once the registry holds the model, park drops the warm cache's copy
			// and a warm revive resolves the spawn's model there.
			const catalogFind = modelRegistry.find.bind(modelRegistry);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
				provider === mock.provider && id === mock.id ? mock : catalogFind(provider, id),
			);
			const catalogHasProvider = modelRegistry.hasProvider.bind(modelRegistry);
			vi.spyOn(modelRegistry, "hasProvider").mockImplementation(
				provider => provider === mock.provider || catalogHasProvider(provider),
			);
			const catalogAll = modelRegistry.getAll.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAll").mockImplementation(kind => [mock, ...catalogAll(kind)]);
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			const settings = Settings.isolated({
				// No TTL timer: the test parks explicitly through the same path the timer takes.
				"task.agentIdleTtlMs": 0,
				// The child spawns the grandchild: the default depth (1) gives only the main session a `task` tool.
				"task.maxRecursionDepth": 2,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			});
			try {
				const child = await runSubprocess({
					cwd,
					artifactsDir,
					// It may spawn, so its task tool can start the grandchild.
					agent: { ...taskAgent, spawns: "*" },
					task: "report done",
					index: 0,
					id: "Child",
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					parentAgentId: MAIN_AGENT_ID,
					rootSessionId,
				});
				expect(child.exitCode).toBe(0);
				await AgentLifecycleManager.global().park("Child");
			} catch (error) {
				authStorage.close();
				throw error;
			}
			return {
				cwd,
				authStorage,
				modelRegistry,
				settings,
				/** Wakes the revived child with a message, as a peer would, and waits out the turn it runs. */
				async wake(session: AgentSession): Promise<void> {
					woken = true;
					await session.deliverIrcMessage({
						id: "irc-wake",
						from: MAIN_AGENT_ID,
						to: "Child",
						body: "Spawn one subagent.",
						ts: 1,
					});
					await wakeRequested.promise;
					await session.agent.waitForIdle();
					const manager = session.asyncJobManager;
					const job = manager?.getAllJobs({ ownerId: "Child" }).find(row => row.type === "task");
					if (!manager || !job) throw new Error("The revived child did not schedule Grand");
					manager.acknowledgeDeliveries([job.id]);
					await job.promise;
					expect(job.status, job.errorText).toBe("completed");
				},
				close: () => authStorage.close(),
			};
		}

		/** The subagent the child's task tool spawned. */
		function grandchild(): AgentRef | undefined {
			return AgentRegistry.global()
				.list()
				.find(ref => ref.parentId === "Child");
		}

		it("hands a warm-revived child its spawn's root, so the grandchild its task tool spawns joins that tree", async () => {
			// Regression: a parked subagent revived warm passes on no root, so a subagent it spawns names no main
			// session and leaves that session's subagent tree cost.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			try {
				await run.wake(localSession(await AgentLifecycleManager.global().ensureLive("Child")));

				expect(grandchild()?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
				// The main session's total, taken by its id alone, as in a run with no session file.
				expect(
					sumSubagentTreeCost({
						refs: AgentRegistry.global().list(),
						observers: new SessionObserverRegistry(),
						rootSessionFile: undefined,
						rootSessionId: ROOT_SESSION_ID,
						sessionCosts: new WeakMap(),
					}).cost,
				).toBeCloseTo(0.5, 10);
			} finally {
				run.close();
			}
		}, 60_000);

		it("hands a cold-revived child the root its record names, not the live one, so its grandchild joins that tree", async () => {
			// Regression: a subagent revived from its transcript passes on no root, or the live main session's after a
			// `/new`, so a subagent it spawns leaves the subagent tree cost of the session it belongs to.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			let revived: AgentSession | undefined;
			try {
				const ref = AgentRegistry.global().get("Child");
				if (!ref) throw new Error("Child is not registered");
				// The reviver a restarted process builds; its live main session is another one, as after a `/new`.
				const owner = {
					sessionManager: {
						getCwd: () => run.cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "live-session",
					},
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				} as unknown as AgentSession;
				const reviver = await createPersistedSubagentReviverFactory({
					session: owner,
					authStorage: run.authStorage,
					modelRegistry: run.modelRegistry,
					settings: run.settings,
					enableLsp: false,
				})(ref);
				if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
				revived = localSession(await reviver(ref));
				await run.wake(revived);

				expect(grandchild()?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
			} finally {
				await revived?.dispose();
				run.close();
			}
		}, 60_000);

		it("hands a warm-revived child the root its record names at the revive, so its grandchild joins that tree", async () => {
			// Regression: a warm revive hands the child the root its spawn stored, so once a roster scan records another
			// root on the child's record, a subagent the child spawns joins another tree than the one the child counts in.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			let revived: AgentSession | undefined;
			try {
				const sessionFile = AgentRegistry.global().get("Child")?.sessionFile;
				if (!sessionFile) throw new Error("Child is not registered with its transcript");
				// The write a roster scan makes for a transcript it places under another main session.
				expect(AgentRegistry.global().setHistory("Child", { rootSessionId: "rescanned-root" }, sessionFile)).toBe(
					true,
				);
				revived = localSession(await AgentLifecycleManager.global().ensureLive("Child"));
				await run.wake(revived);

				expect(grandchild()?.history?.rootSessionId).toBe("rescanned-root");
			} finally {
				await revived?.dispose();
				run.close();
			}
		}, 60_000);
	});
});
describe("runSubprocess spawn label", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
	});

	it("holds a label that resolves before the agent registers for the first progress frame after started", async () => {
		// Regression: a label that resolves before the session registers the agent sends a progress frame ahead of
		// the registration and `started`, for an agent no registry holds yet; when session creation then refuses the
		// launch for an id another agent owns, that frame puts the refused call's label on the owner's row.
		const id = "label-before-session";
		const label = vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("Trace the stale cursor");
		// The agent's registration and its frames, in the order each happened.
		const sequence: string[] = [];
		const registry = AgentRegistry.global();
		const unsubscribe = registry.onChange(event => {
			if (event.type === "registered" && event.ref.id === id) sequence.push("registered");
		});
		const eventBus = new EventBus();
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
			sequence.push(`lifecycle:${(data as SubagentLifecyclePayload).status}`);
		});
		eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
			sequence.push(`progress:${(data as SubagentProgressPayload).progress.description ?? ""}`);
		});
		const session = yieldingSession().session;
		mockCreateAgentSession(async () => {
			// The label resolves first; then the session registers the agent, as `createAgentSession` does.
			await label.mock.results[0]?.value;
			registry.register({ id, displayName: "task", kind: "sub", session: null, status: "running" });
			return session;
		});

		try {
			const result = await runSubprocess({
				...executorOptions(),
				id,
				assignment: "Trace the stale cursor in the sync engine, then fix it.",
				// No advisor: an advised run sends a progress frame once its session is live, before `started`.
				settings: Settings.isolated({ "advisor.enabled": false }),
				eventBus,
			});
			expect(result.exitCode).toBe(0);
		} finally {
			unsubscribe();
		}

		// No frame reaches the TUI before the agent registers, and none between that and `started`.
		expect(sequence.slice(0, sequence.indexOf("registered") + 1)).toEqual(["registered"]);
		const started = sequence.indexOf("lifecycle:started");
		expect(sequence.slice(0, started + 1)).toEqual(["registered", "lifecycle:started"]);
		// The label rides the first progress frame after `started`.
		expect(sequence.slice(started).find(entry => entry.startsWith("progress:"))).toBe(
			"progress:Trace the stale cursor",
		);
	}, 15_000);
});

describe("runSubprocess refused while it creates its session", () => {
	/** The launches' artifacts directory: a run with one writes its output to `<dir>/<id>.md`. */
	let artifactsDir: string;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-refused-output-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		removeSyncWithRetries(artifactsDir);
	});

	it("writes no output keyed by an id another agent takes while the launch creates its session", async () => {
		// Regression: a launch whose id was free when it reserved it, but which session creation then refuses because
		// another agent took the id meanwhile (a revive or a `register`, which do not read the launch reservations),
		// writes `<id>.md` into its artifacts directory and reports that path, as if it had held the id: the owner's
		// `agent://<id>` then serves the refused launch's output.
		const id = "taken-id";
		const registry = AgentRegistry.global();
		const ownerHistory = { modelRole: "smol" };
		let owner: AgentRef | undefined;
		let sessionCreations = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			sessionCreations++;
			// Another agent takes the id first; the SDK's claim of it for this fresh spawn then fails.
			owner = registry.register({
				id: options?.agentId ?? "",
				displayName: "task",
				kind: "sub",
				session: null,
				status: "idle",
				history: structuredClone(ownerHistory),
			});
			throw new AgentIdOwnedError(owner.id);
		});

		const refused = await runSubprocess({
			...executorOptions(),
			id,
			description: "Rewrite the parser",
			modelRole: "slow",
			artifactsDir,
			settings: Settings.isolated({ "advisor.enabled": false }),
		});

		expect({
			sessionCreations,
			exitCode: refused.exitCode,
			error: refused.error,
			outputPath: refused.outputPath,
			written: [`${id}.md`, `${id}.json`].filter(name => fs.existsSync(path.join(artifactsDir, name))),
			ownerHoldsId: owner !== undefined && registry.get(id) === owner,
			ownerHistory: owner?.history,
		}).toEqual({
			sessionCreations: 1,
			exitCode: 1,
			error: expect.stringContaining(`Agent "${id}" is already owned by another session generation`),
			outputPath: undefined,
			written: [],
			ownerHoldsId: true,
			ownerHistory,
		});
	}, 15_000);
});

/**
 * Records every transcript `storage` is asked to publish whole, append to, or delete with its artifacts from now on,
 * under `root`, and returns a reader of them in the order they were asked, each as what was asked and the path
 * relative to `root`. A transcript written and then deleted again shows here, where the files left show nothing.
 */
function recordTranscriptWrites(storage: SessionStorage, root: string): () => string[] {
	const asked: string[] = [];
	const record = (what: string, file: string): void => {
		const relative = path.relative(root, path.resolve(file));
		if (!relative.startsWith("..")) asked.push(`${what} ${relative}`);
	};
	const writeTextAtomic = storage.writeTextAtomic.bind(storage);
	vi.spyOn(storage, "writeTextAtomic").mockImplementation((file, content, options) => {
		record("publish", file);
		return writeTextAtomic(file, content, options);
	});
	const writeLinesAtomic = storage.writeLinesAtomic?.bind(storage);
	if (writeLinesAtomic) {
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation((file, lines, options) => {
			record("publish", file);
			return writeLinesAtomic(file, lines, options);
		});
	}
	const openWriter = storage.openWriter.bind(storage);
	vi.spyOn(storage, "openWriter").mockImplementation((file, options) => {
		record("append", file);
		return openWriter(file, options);
	});
	const deleteSessionWithArtifacts = storage.deleteSessionWithArtifacts.bind(storage);
	vi.spyOn(storage, "deleteSessionWithArtifacts").mockImplementation(file => {
		record("delete", file);
		return deleteSessionWithArtifacts(file);
	});
	return () => [...asked];
}

describe("runSubprocess refused for an id a live agent owns", () => {
	// If this regresses, a launch refused because a live agent already owns its id overwrites or deletes that agent's
	// output files, marks its row failed with the refused call's task, closes its MCP tool view, cancels its jobs, or
	// keeps a claim on its session after it lets the session go.
	const OWNER_ID = "SameIdOwner";
	/** The id of the owner's session, in its transcript's header: its lease, its MCP view. */
	const OWNER_SESSION_ID = "owner-session";
	const LAZY_LOADER_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "lazy-loader-mcp.ts");
	const MOCK_API_SOURCE = "test/executor-pass-through-refused-launch";
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_TEST_SESSION_OWNERS_DIR"] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let restoreDirs: () => void;
	let scratch: string;
	/** Where this test's file-storage ownership leases keep their lock files. */
	let ownersDir: string;
	/** Each case's own resources, each added as it is taken; teardown releases them newest first, each on its own. */
	const cleanups = new Cleanups();

	function restoreEnvValue(key: string, value: string | undefined): void {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	}

	beforeEach(async () => {
		restoreDirs = __saveDirsForTests();
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-refused-launch-"));
		const home = path.join(scratch, "home");
		await fs.promises.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		ownersDir = path.join(scratch, "session-owners");
		restoreEnvValue("PI_TEST_SESSION_OWNERS_DIR", ownersDir);
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	}, 15_000);

	afterEach(
		() =>
			runEach([
				() => cleanups.run(),
				() => AgentLifecycleManager.global().dispose(),
				() => AgentLifecycleManager.resetGlobalForTests(),
				() => AgentRegistry.resetGlobalForTests(),
				() => unregisterCustomApis(MOCK_API_SOURCE),
				() => vi.restoreAllMocks(),
				() => {
					for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
					restoreDirs();
				},
				// The launch opened agent.db and models.db under the scratch home.
				() => AgentStorage.close(),
				() => closeModelCache(),
				() => removeWithRetries(scratch),
			]),
		45_000,
	);

	/** The models a launch here resolves (see {@link mockModels}), on an auth storage the test's teardown closes. */
	function launchModels(handler?: MockHandler) {
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		return { authStorage, modelRegistry: mockModels(authStorage, handler) };
	}

	/**
	 * Registers the owner of {@link OWNER_ID} as live, its transcript at `sessionFile` and its output at `outputPath`: a
	 * session is attached, and it runs a follow-up turn.
	 */
	function registerLiveOwner(sessionFile: string, outputPath: string) {
		const registry = AgentRegistry.global();
		registry.register({
			id: OWNER_ID,
			displayName: "task",
			kind: "sub",
			session: fakeSession().session,
			sessionFile,
			status: "running",
			history: { agent: "task", outputPath },
		});
		return registry;
	}

	for (const backend of LAUNCH_STORAGES) {
		it.skipIf(!backend.url)(
			`a refused same-id launch leaves the owner's files and record as they were (${backend.name} storage)`,
			async () => {
				// Under the scratch home: project discovery walks up from cwd and stops at os.homedir().
				const cwd = path.join(scratch, "home", "work");
				const artifactsDir = path.join(scratch, "artifacts");
				await fs.promises.mkdir(cwd, { recursive: true });
				await fs.promises.mkdir(artifactsDir, { recursive: true });
				const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
				cleanups.add(() => leg.close());
				const heldClaims = recordClaims(leg.storage, scratch);
				// The owner's transcript, in the storage the launch shares; its output and structured sidecar, on disk.
				const sessionFile = path.join(artifactsDir, `${OWNER_ID}.jsonl`);
				const header = {
					type: "session",
					version: 3,
					id: OWNER_SESSION_ID,
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd,
				};
				await leg.storage.writeText(sessionFile, `${JSON.stringify(header)}\n`);
				await leg.storage.drain();
				await Bun.write(path.join(artifactsDir, `${OWNER_ID}.md`), "The owner's report.\n");
				await Bun.write(path.join(artifactsDir, `${OWNER_ID}.json`), '{\n  "owner": true\n}\n');
				// The owner holds its session's claim as the journal's writer, as a session that has written its
				// transcript does, and hears when the claim is lost.
				let ownerClaimLost = 0;
				const ownerClaim = {
					writer: true,
					onLost: () => {
						ownerClaimLost++;
					},
				};
				const releaseOwnerClaim = leg.storage.acquireSessionClaim
					? await leg.storage.acquireSessionClaim(OWNER_SESSION_ID, sessionFile, ownerClaim)
					: (leg.storage.claimSession?.(OWNER_SESSION_ID, sessionFile, ownerClaim) ?? null);
				if (!releaseOwnerClaim) throw new Error("The owner could not claim its session.");
				cleanups.add(releaseOwnerClaim);
				const registry = registerLiveOwner(sessionFile, path.join(artifactsDir, `${OWNER_ID}.md`));
				// The owner's observer row, built from the owner's own frames: its turn started, then reported progress.
				const eventBus = new EventBus();
				const subagentEventBus = new EventBus();
				const observers = new SessionObserverRegistry();
				cleanups.add(() => observers.dispose());
				observers.subscribeToEventBus(eventBus, subagentEventBus);
				subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id: OWNER_ID,
					agent: "task",
					agentSource: "bundled",
					description: "The owner's label",
					status: "started",
					sessionFile,
					parentToolCallId: "owner-call",
					index: 0,
				} satisfies SubagentLifecyclePayload);
				subagentEventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
					index: 0,
					agent: "task",
					agentSource: "bundled",
					task: "The owner's task",
					parentToolCallId: "owner-call",
					assignment: "The owner's assignment",
					progress: {
						index: 0,
						id: OWNER_ID,
						agent: "task",
						agentSource: "bundled",
						status: "running",
						task: "The owner's task",
						assignment: "The owner's assignment",
						description: "The owner's label",
						recentTools: [],
						recentOutput: [],
						toolCount: 0,
						requests: 1,
						tokens: 10,
						cost: 0,
						durationMs: 5,
					},
					sessionFile,
				} satisfies SubagentProgressPayload);
				// The owner's MCP view, opened from the owning session's: the owner's own call gives it alpha's tool,
				// and the owning session's own call then loads beta's tool, which the owner's view never sees.
				const mcpManager = new MCPManager(cwd);
				cleanups.add(() => mcpManager.disconnectAll());
				const lazyLoader: MCPStdioServerConfig = {
					type: "stdio",
					command: process.execPath,
					args: [LAZY_LOADER_FIXTURE],
				};
				// No startup deadline: a server still starting would leave its loader out.
				await mcpManager.connectServers(
					{
						alpha: { ...lazyLoader, env: { OMP_TEST_MCP_SERVER: "alpha" } },
						beta: { ...lazyLoader, env: { OMP_TEST_MCP_SERVER: "beta" } },
					},
					{},
					undefined,
					0,
				);
				const ownerView = followMCPTools(mcpManager, { scope: OWNER_SESSION_ID });
				cleanups.add(() => ownerView.dispose());
				await callLoader(mcpManager, "alpha", OWNER_SESSION_ID);
				await callLoader(mcpManager, "beta");
				// A background job the owner started, still running, whose result goes to the owner's own sink.
				const jobs = new AsyncJobManager({});
				cleanups.add(() => jobs.dispose({ timeoutMs: 5_000 }));
				const ownerJobDone = Promise.withResolvers<string>();
				cleanups.add(() => ownerJobDone.resolve("The owner's job, ended with the test."));
				const ownerDeliveries: string[] = [];
				cleanups.add(
					jobs.registerDeliverySink(OWNER_ID, jobId => {
						ownerDeliveries.push(jobId);
					}),
				);
				const ownerJob = jobs.register(
					"bash",
					"The owner's job",
					({ signal }) => {
						// As a process a job runs, it ends once its job is cancelled.
						const cancelled = Promise.withResolvers<string>();
						signal.addEventListener("abort", () => cancelled.reject(signal.reason), { once: true });
						return Promise.race([ownerJobDone.promise, cancelled.promise]);
					},
					{ ownerId: OWNER_ID },
				);
				const { authStorage, modelRegistry } = launchModels();

				/** Each resource keyed by the owner's id or its session's. */
				const resources = async () => ({
					// The owner's files alone are in the artifacts directory before the launch.
					artifacts: await treeEntries(artifactsDir),
					stored: await storedEntries(leg.storage, artifactsDir),
					record: recordOf(registry.get(OWNER_ID)),
					observerRow: structuredClone(observers.getSession(OWNER_ID)),
					lease: await leg.lease(),
					claims: heldClaims(),
					ownerClaimLost,
					mcpView: mcpViewOf(mcpManager, OWNER_SESSION_ID),
					ownerJob: jobs.getJob(ownerJob)?.status,
				});
				const before = await resources();
				const registryEvents: string[] = [];
				cleanups.add(
					registry.onChange(event => {
						if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
					}),
				);
				const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

				const result = await runSubprocess({
					cwd,
					artifactsDir,
					agent: { ...taskAgent, tools: ["read"] },
					task: "The refused launch's task",
					assignment: "The refused launch's assignment",
					index: 1,
					id: OWNER_ID,
					parentToolCallId: "refused-call",
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings: launchSettings(),
					sessionStorage: leg.storage,
					enableLsp: false,
					enableMCP: true,
					mcpManager,
					asyncJobManager: jobs,
					enableIrc: false,
					eventBus,
					subagentEventBus,
				});

				expect(result.exitCode).toBe(1);
				expect(result.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
				const after = await resources();
				const frames = framesUnder(OWNER_ID);
				// The owner's job, ending now, hands its result to the owner's sink.
				ownerJobDone.resolve("The owner's job's result.");
				await jobs.waitForOwnerJobs(OWNER_ID, { timeoutMs: 10_000 });
				await jobs.drainDeliveries({ timeoutMs: 10_000 });
				// Once the owner lets its claim go, nothing holds the session: the refused launch kept no claim on it.
				releaseOwnerClaim();
				await leg.storage.drain();
				const held = leg.held;
				const released = { claims: heldClaims(), ...(held ? { held: await held() } : {}) };
				// Each resource keyed by the id, after the refused launch, against the same resource before it.
				expect({
					outputPath: result.outputPath,
					...after,
					registryEvents,
					frames,
					ownerJobDelivered: [...ownerDeliveries],
					released,
				}).toEqual({
					outputPath: undefined,
					...before,
					registryEvents: [],
					frames: [],
					ownerJobDelivered: [ownerJob],
					released: { claims: [], ...(held ? { held: false } : {}) },
				});
			},
			90_000,
		);
	}

	for (const backend of LAUNCH_STORAGES) {
		it.skipIf(!backend.url)(
			`a launch that reserved the id of a parked agent its lifecycle can revive is refused, and leaves that agent parked, revivable and as it was (${backend.name} storage)`,
			async () => {
				// If this regresses, a launch of an id whose owner its idle TTL parked (no session, its reviver kept)
				// goes on as a second agent under the id: it writes a transcript under the id in its own directory, which
				// a later launch of the id from there resumes as its own, takes the owner's row or drops its reviver, so a
				// message to the owner revives nothing, or keeps the id reserved, so every later launch of it is refused.
				const cwd = path.join(scratch, "home", "work");
				const artifactsDir = path.join(scratch, "artifacts");
				await fs.promises.mkdir(cwd, { recursive: true });
				await fs.promises.mkdir(artifactsDir, { recursive: true });
				const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
				cleanups.add(() => leg.close());
				const heldClaims = recordClaims(leg.storage, scratch);
				// The owner ran under another parent, whose directory holds its transcript, in the storage the launch
				// shares, and its output and structured sidecar, on disk.
				const ownerDir = path.join(scratch, "other-parent");
				const sessionFile = path.join(ownerDir, `${OWNER_ID}.jsonl`);
				const header = {
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: OWNER_SESSION_ID,
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd,
				};
				await leg.storage.writeText(sessionFile, `${JSON.stringify(header)}\n`);
				await leg.storage.drain();
				await Bun.write(path.join(ownerDir, `${OWNER_ID}.md`), "The owner's report.\n");
				await Bun.write(path.join(ownerDir, `${OWNER_ID}.json`), '{\n  "owner": true\n}\n');
				const { owner, reviver } = await parkRevivableOwner(
					cleanups,
					{
						id: OWNER_ID,
						displayName: "task",
						kind: "sub",
						sessionFile,
						history: { agent: "task", outputPath: path.join(ownerDir, `${OWNER_ID}.md`) },
					},
					{ isolated: false },
				);
				const registry = AgentRegistry.global();
				const lifecycle = AgentLifecycleManager.global();
				const tokenOf = recordReservations(registry);
				const eventBus = new EventBus();
				const subagentEventBus = new EventBus();
				const { authStorage, modelRegistry } = launchModels();

				/** Each resource keyed by the owner's id or its session's, and what keeps the owner revivable. */
				const resources = async () => ({
					// Nothing is under the id in the launch's own directory before the launch; the owner's holds its files.
					launchFiles: await treeEntries(artifactsDir),
					ownerFiles: await treeEntries(ownerDir),
					launchStored: await storedEntries(leg.storage, artifactsDir),
					ownerStored: await storedEntries(leg.storage, ownerDir),
					record: recordOf(registry.get(OWNER_ID)),
					lease: await leg.lease(),
					claims: heldClaims(),
					adopted: lifecycle.has(OWNER_ID, owner),
					reviver: { revived: reviver.revived.length, dropped: reviver.dropped },
				});
				const before = await resources();
				const registryEvents: string[] = [];
				cleanups.add(
					registry.onChange(event => {
						if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
					}),
				);
				const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });
				// In the launch's directory and the owner's.
				const transcriptWrites = recordTranscriptWrites(leg.storage, scratch);

				const result = await runSubprocess({
					cwd,
					artifactsDir,
					agent: { ...taskAgent, tools: ["read"] },
					task: "The refused launch's task",
					assignment: "The refused launch's assignment",
					index: 1,
					id: OWNER_ID,
					parentToolCallId: "refused-call",
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings: launchSettings(),
					sessionStorage: leg.storage,
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					eventBus,
					subagentEventBus,
				});

				const after = await resources();
				const eventsAfter = [...registryEvents];
				const frames = framesUnder(OWNER_ID);
				const writes = transcriptWrites();
				const reservation = {
					// The launch held the id's reservation when it was refused.
					reserved: tokenOf(OWNER_ID) !== undefined,
					heldAfterRun: holdsReservation(registry, OWNER_ID, tokenOf(OWNER_ID)),
				};
				const again = registry.reserveLaunch(OWNER_ID);
				if (again !== undefined) registry.releaseLaunch(OWNER_ID, again);
				// Asked for, the owner revives through the reviver it kept.
				const revived = await lifecycle.ensureLive(OWNER_ID);
				// Each resource keyed by the id, after the refused launch, against the same resource before it.
				expect({
					exitCode: result.exitCode,
					// The first line of the error: the stack below it names source lines.
					error: result.error?.split("\n", 1)[0],
					outputPath: result.outputPath,
					...after,
					registryEvents: eventsAfter,
					frames,
					transcriptWrites: writes,
					reservation: { ...reservation, reservable: again !== undefined },
					revive: {
						session: revived === reviver.session,
						asked: reviver.revived.map(ref => ref === owner),
						attached: owner.session === reviver.session,
						status: owner.status,
					},
				}).toEqual({
					exitCode: 1,
					error: `Error: Agent "${OWNER_ID}" is already owned by another session generation.`,
					outputPath: undefined,
					...before,
					registryEvents: [],
					frames: [],
					transcriptWrites: [],
					reservation: { reserved: true, heldAfterRun: false, reservable: true },
					revive: { session: true, asked: [true], attached: true, status: "idle" },
				});
			},
			90_000,
		);
	}

	it("a refused launch whose owner keeps its transcript in another directory creates no file in its own", async () => {
		// If this regresses, a launch refused for an id a live agent owns leaves a transcript under that id in its
		// artifacts directory that no agent writes, which a later launch of the id from that directory resumes as its own.
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		// The owner runs under another parent: its transcript and its report are in that parent's directory.
		const ownerDir = path.join(scratch, "other-parent");
		const sessionFile = path.join(ownerDir, `${OWNER_ID}.jsonl`);
		const header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: OWNER_SESSION_ID,
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd,
		};
		await Bun.write(sessionFile, `${JSON.stringify(header)}\n`);
		await Bun.write(path.join(ownerDir, `${OWNER_ID}.md`), "The owner's report.\n");
		const registry = registerLiveOwner(sessionFile, path.join(ownerDir, `${OWNER_ID}.md`));
		const files = async () => ({
			launch: await treeEntries(artifactsDir),
			owner: await treeEntries(ownerDir),
			record: recordOf(registry.get(OWNER_ID)),
		});
		const before = await files();

		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { ...taskAgent, tools: ["read"] },
			task: "The refused launch's task",
			assignment: "The refused launch's assignment",
			index: 1,
			id: OWNER_ID,
			parentToolCallId: "refused-call",
			modelOverride: "mock/mock-model",
			...launchModels(),
			settings: launchSettings(),
			sessionStorage: new FileSessionStorage(),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
		expect(await files()).toEqual(before);
	}, 60_000);

	/** The work dir (under the scratch home: project discovery stops at os.homedir()) and artifacts dir of a launch. */
	async function launchDirs(): Promise<{ cwd: string; artifactsDir: string }> {
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		return { cwd, artifactsDir };
	}

	/** The options of a one-shot task launch of `id`, whose result is its last reply. */
	function taskLaunch(args: {
		id: string;
		cwd: string;
		artifactsDir: string;
		models: Pick<ExecutorOptions, "authStorage" | "modelRegistry">;
	}): ExecutorOptions {
		return {
			cwd: args.cwd,
			artifactsDir: args.artifactsDir,
			agent: { ...taskAgent, tools: ["read"] },
			task: "The launch's task",
			assignment: "The launch's assignment",
			index: 0,
			id: args.id,
			parentToolCallId: "launch-call",
			modelOverride: "mock/mock-model",
			...args.models,
			settings: launchSettings(),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			keepAlive: false,
		};
	}

	it("a launch given a token no reservation holds is refused, writes nothing under the id and leaves no reservation", async () => {
		// If this regresses, a launch that names a reservation it does not hold (a caller's that ended, or none)
		// passes as if it held the id, and writes and registers under it beside the launch that does.
		const id = "UnreservedToken";
		const { cwd, artifactsDir } = await launchDirs();
		const registry = AgentRegistry.global();
		const storage = new FileSessionStorage();
		const before = {
			artifacts: await treeEntries(artifactsDir),
			lockFiles: (await leaseOf(ownersDir, id)).lockFiles,
		};
		const transcriptWrites = recordTranscriptWrites(storage, artifactsDir);

		const result = await runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models: launchModels() }),
			sessionStorage: storage,
			launchReservation: "no-such-reservation",
		});

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			exitCode: result.exitCode,
			// The first line of the error: the stack below it names source lines.
			error: result.error?.split("\n", 1)[0],
			transcriptWrites: transcriptWrites(),
			artifacts: await treeEntries(artifactsDir),
			lockFiles: (await leaseOf(ownersDir, id)).lockFiles,
			record: registry.get(id),
			// The refused launch left no reservation of the id behind.
			reservable: reservation !== undefined,
		}).toEqual({
			exitCode: 1,
			error: `Error: Agent "${id}" is already owned by another session generation.`,
			transcriptWrites: [],
			...before,
			record: undefined,
			reservable: true,
		});
	}, 60_000);

	/** Each way a one-shot launch of a free id ends, and what its result shows. */
	const RELEASE_PATHS: ReadonlyArray<{
		name: string;
		id: string;
		/** The model's answer to the first launch's first request; every other request gets one line. */
		firstAnswer?: MockResponse;
		/** What the first launch's session creation does in place of creating the session. */
		firstSession?: (abort: AbortController) => Promise<CreateAgentSessionResult>;
		/** Whether the first launch registered the id and asked the model. */
		askedModel: boolean;
		expectFirst: (first: SingleResult) => void;
	}> = [
		{
			name: "success",
			id: "ExecutorReleaseSuccess",
			askedModel: true,
			expectFirst: first => {
				expect({ exitCode: first.exitCode, error: first.error }).toEqual({ exitCode: 0, error: undefined });
			},
		},
		{
			name: "failure after registration",
			id: "ExecutorReleaseFailure",
			firstAnswer: { throw: "provider error after registration" },
			askedModel: true,
			expectFirst: first => {
				expect({ exitCode: first.exitCode, aborted: Boolean(first.aborted) }).toEqual({
					exitCode: 1,
					aborted: false,
				});
				expect(first.error).toContain("provider error after registration");
			},
		},
		{
			name: "an abort before registration",
			id: "ExecutorReleaseAbort",
			// The caller cancels while session creation is under way, which never settles.
			firstSession: abort => {
				abort.abort("caller cancelled");
				return Promise.withResolvers<never>().promise;
			},
			askedModel: false,
			expectFirst: first => {
				expect({ exitCode: first.exitCode, aborted: Boolean(first.aborted) }).toEqual({
					exitCode: 1,
					aborted: true,
				});
			},
		},
		{
			name: "a throw before registration",
			id: "ExecutorReleaseThrow",
			firstSession: async () => {
				throw new Error("session startup failed before registration");
			},
			askedModel: false,
			expectFirst: first => {
				expect({ exitCode: first.exitCode, aborted: Boolean(first.aborted) }).toEqual({
					exitCode: 1,
					aborted: false,
				});
				expect(first.error).toContain("session startup failed before registration");
			},
		},
	];

	for (const row of RELEASE_PATHS) {
		it(`releases its id reservation after ${row.name}`, async () => {
			// If this regresses, a launch that ended (done, failed, cancelled, or thrown before its session registered
			// the id) keeps its id reserved, and every later launch of the id is refused as if a live agent held it;
			// or a launch lets the reservation go once its session registered the id, before its run is over.
			const id = row.id;
			const { cwd, artifactsDir } = await launchDirs();
			const registry = AgentRegistry.global();
			const tokenOf = recordReservations(registry);
			let heldAtModelRequest: boolean | undefined;
			let requests = 0;
			const models = launchModels(() => {
				// The first model request comes after the session registered the id.
				heldAtModelRequest ??= registry.get(id) !== undefined && holdsReservation(registry, id, tokenOf(id));
				const firstAnswer = requests++ === 0 ? row.firstAnswer : undefined;
				return firstAnswer ?? { content: ["The launch's reply."] };
			});
			const abort = new AbortController();
			const firstSession = row.firstSession;
			if (firstSession) {
				const createAgentSession = sdkModule.createAgentSession;
				let sessions = 0;
				vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options =>
					sessions++ === 0 ? firstSession(abort) : createAgentSession(options),
				);
			}

			const first = await runSubprocess({
				...taskLaunch({ id, cwd, artifactsDir, models }),
				signal: abort.signal,
			});
			row.expectFirst(first);
			const afterFirst = {
				reserved: tokenOf(id) !== undefined,
				heldAtModelRequest,
				heldAfterRun: holdsReservation(registry, id, tokenOf(id)),
				record: registry.get(id),
			};
			const second = await runSubprocess(taskLaunch({ id, cwd, artifactsDir, models }));

			expect({
				...afterFirst,
				second: { exitCode: second.exitCode, error: second.error, output: second.output.trim() },
			}).toEqual({
				reserved: true,
				heldAtModelRequest: row.askedModel ? true : undefined,
				heldAfterRun: false,
				record: undefined,
				second: { exitCode: 0, error: undefined, output: "The launch's reply." },
			});
		}, 60_000);
	}

	it("holds its id reservation until a one-shot run's deferred session disposal settles, and refuses a launch of the id meanwhile", async () => {
		// If this regresses, a one-shot run whose session disposal outlasts its cleanup grace lets its id go once the
		// registry dropped it, while that disposal still runs, and a second launch of the id starts beside it.
		const id = "DeferredDisposal";
		const { cwd, artifactsDir } = await launchDirs();
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const models = launchModels(() => ({ content: ["The launch's reply."] }));
		const disposal = Promise.withResolvers<void>();
		let deferred: Promise<void> | undefined;
		cleanups.add(async () => {
			disposal.resolve();
			await deferred;
		});
		// The first run's session disposal waits for the test, past the run's cleanup grace.
		const createAgentSession = sdkModule.createAgentSession;
		let sessions = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession(options);
			if (sessions++ === 0) {
				const dispose = created.session.dispose.bind(created.session);
				vi.spyOn(created.session, "dispose").mockImplementation(async disposeOptions => {
					await disposal.promise;
					await dispose(disposeOptions);
				});
			}
			return created;
		});

		const first = await runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models }),
			cleanupGraceMs: 200,
			onCleanupDeferred: completion => {
				deferred = completion;
			},
		});
		const firstDeferred = deferred;
		if (!firstDeferred) throw new Error("The first run's session disposal ended within its cleanup grace.");
		const whileDisposing = { held: holdsReservation(registry, id, tokenOf(id)), record: registry.get(id) };
		const second = await runSubprocess(taskLaunch({ id, cwd, artifactsDir, models }));
		disposal.resolve();
		await firstDeferred;

		expect({
			first: first.exitCode,
			whileDisposing,
			second: {
				exitCode: second.exitCode,
				// The first line of the error: the stack below it names source lines.
				error: second.error?.split("\n", 1)[0],
			},
			heldAfterDisposal: holdsReservation(registry, id, tokenOf(id)),
		}).toEqual({
			first: 0,
			whileDisposing: { held: true, record: undefined },
			second: { exitCode: 1, error: `Error: Agent "${id}" is already owned by another session generation.` },
			heldAfterDisposal: false,
		});
	}, 60_000);

	it("releases a worker-homed launch's id reservation when its worker ends while the launch holds it", async () => {
		// If this regresses, a launch on a worker that ends mid-run keeps its id reserved on main for good, and every
		// later launch of the id is refused as if a live agent held it.
		const id = "WorkerEndsMidLaunch";
		const { cwd, artifactsDir } = await launchDirs();
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const runs: Array<Promise<unknown>> = [];
		// Awaited once the server and the pool below are gone, which ends the run.
		cleanups.add(() => Promise.allSettled(runs));
		const { server, pool, authStorage, modelRegistry, launch } = await onWorkerPool(
			cleanups,
			path.join(scratch, "home", ".omp", "agent"),
		);
		const running = runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models: { authStorage, modelRegistry } }),
			...launch,
			task: server.holdTask,
		});
		runs.push(running);
		await server.held();
		const [worker] = pool.workers();
		if (!worker) throw new Error("The pool placed the launch on the main thread.");
		const heldMidRun = holdsReservation(registry, id, tokenOf(id));
		worker.terminate("worker ended during its launch");
		await worker.ended;
		const result = await running;

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			exitCode: result.exitCode,
			reserved: tokenOf(id) !== undefined,
			heldMidRun,
			heldAfterExit: holdsReservation(registry, id, tokenOf(id)),
			reservable: reservation !== undefined,
		}).toEqual({ exitCode: 1, reserved: true, heldMidRun: true, heldAfterExit: false, reservable: true });
	}, 120_000);

	it("releases a worker-homed launch's id reservation when the launch ends on its worker", async () => {
		// If this regresses, a launch that ran on a worker keeps its id reserved on main while the worker lives on,
		// and every later launch of the id is refused as if a live agent held it.
		const id = "EndsOnWorker";
		const { cwd, artifactsDir } = await launchDirs();
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const { pool, authStorage, modelRegistry, launch } = await onWorkerPool(
			cleanups,
			path.join(scratch, "home", ".omp", "agent"),
		);

		const result = await runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models: { authStorage, modelRegistry } }),
			...launch,
			task: "ping",
		});

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			onWorker: pool.workers().length,
			exitCode: result.exitCode,
			output: result.output.trim(),
			reserved: tokenOf(id) !== undefined,
			held: holdsReservation(registry, id, tokenOf(id)),
			record: registry.get(id),
			reservable: reservation !== undefined,
		}).toEqual({
			onWorker: 1,
			exitCode: 0,
			output: "pong",
			reserved: true,
			held: false,
			record: undefined,
			reservable: true,
		});
	}, 120_000);
});
