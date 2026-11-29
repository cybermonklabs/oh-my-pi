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
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { LoadExtensionsResult, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	createMCPProxyTools,
	type ExecutorOptions,
	followMCPTools,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ThreadService } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import { identityThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/identity";
import {
	SubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { createSessionDefaults } from "../helpers/session-defaults";
import { manyToolName } from "../fixtures/many-tools-mcp";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockHandler, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import { spawnRootSessionId } from "@oh-my-pi/pi-coding-agent/task/run-record";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { LOADED_TOOL, LOADER_TOOL } from "../fixtures/lazy-loader-mcp";
import type { HomedLaunchProbe, HomedLaunchProbeGlobals } from "../fixtures/homed-launch-worker";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "../session/sql-session-lease-fixture";
import { Cleanups, runEach } from "../helpers/cleanup";
import { FakeChatServer } from "../helpers/fake-chat-server";
import { holdsReservation, recordReservations } from "../helpers/launch-reservation";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

import { cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";

function createMockSession(
	onPrompt: (params: { emit: (event: AgentSessionEvent) => void }) => void | Promise<void>,
): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session = {
		...createSessionDefaults(),
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async (_text: string, _options?: PromptOptions) => {
			await onPrompt({ emit });
			return true;
		},
	};
	return session as unknown as AgentSession;
}

function emitYield(emit: (event: AgentSessionEvent) => void): void {
	emit({
		type: "tool_execution_end",
		toolCallId: "tool-pass-through",
		toolName: "yield",
		result: {
			content: [{ type: "text", text: "Result submitted." }],
			details: { status: "success", data: { ok: true } },
		},
		isError: false,
	});
}

function yieldEmittingSession(): AgentSession {
	return createMockSession(({ emit }) => emitYield(emit));
}

function createSessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: { extensions: [], errors: [], runtime: {} as unknown } as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

const baseOptions = {
	cwd: "/tmp",
	agent: baseAgent,
	task: "do work",
	index: 0,
	id: "subagent-pass-through",
	settings: Settings.isolated(),
	modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
	enableLsp: false,
};

function createModelRegistry(
	models: Model | Model[],
	getApiKey: (model: Model) => Promise<string | undefined> = async () => "test-key",
): ModelRegistry {
	const available = Array.isArray(models) ? models : [models];
	return {
		authStorage: {},
		refresh: async () => {},
		getAvailable: () => available,
		getApiKey,
	} as unknown as ModelRegistry;
}

describe("runSubprocess parent-discovery pass-through (issue #2190)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("forwards rules, extension-root policy, prepared extensions, and preloaded source paths to createAgentSession", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const rules: Rule[] = [{ name: "rule-a" } as unknown as Rule];
		const preloadedExtensionPaths = ["/abs/parent/.omp/extensions/foo.ts"];
		const preloadedPreparedExtensions: PreparedExtension[] = [
			{
				path: preloadedExtensionPaths[0]!,
				resolvedPath: preloadedExtensionPaths[0]!,
				factory: () => {},
				error: null,
			},
		];
		const preloadedCustomToolPaths: ToolPathWithSource[] = [
			{ path: "tools/x.ts", source: { provider: "config", providerName: "Config", level: "project" } },
		];
		const extensionRoots = () => ({
			explicit: ["/abs/parent/explicit-extension"],
			mode: "explicit-only" as const,
			configured: ["/abs/parent/configured-extension"],
			configuredLevel: "project" as const,
		});

		const result = await runSubprocess({
			...baseOptions,
			rules,
			extensionRoots,
			preloadedExtensionPaths,
			preloadedPreparedExtensions,
			preloadedCustomToolPaths,
		});

		expect(result.exitCode).toBe(0);
		expect(spy).toHaveBeenCalledTimes(1);
		const forwarded = spy.mock.calls[0]?.[0];
		// Identity, not equality: passing a clone would defeat the perf fix.
		expect(forwarded?.rules).toBe(rules);
		expect(forwarded?.extensionRoots).toBe(extensionRoots);
		expect(forwarded?.preloadedExtensionPaths).toBe(preloadedExtensionPaths);
		expect(forwarded?.preloadedPreparedExtensions).toBe(preloadedPreparedExtensions);
		expect(forwarded?.preloadedCustomToolPaths).toBe(preloadedCustomToolPaths);
	});

	it("forwards an exact credential resolver without replacing it", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
		const getApiKey = async () => "exact-account-key";

		const result = await runSubprocess({ ...baseOptions, getApiKey });

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.getApiKey).toBe(getApiKey);
	});

	it("forwards undefined when the parent has not pre-discovered state", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({ ...baseOptions });

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		expect(forwarded?.rules).toBeUndefined();
		expect(forwarded?.preloadedExtensionPaths).toBeUndefined();
		expect(forwarded?.preloadedCustomToolPaths).toBeUndefined();
	});
	it("preserves empty and absent agent tool declarations through session creation", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
		const emptyFields = parseAgentFields({ name: "quiet", description: "desc", tools: [] });
		const absentFields = parseAgentFields({ name: "default", description: "desc" });
		if (!emptyFields || !absentFields) throw new Error("agent fields did not parse");

		const emptyResult = await runSubprocess({
			...baseOptions,
			id: "empty-tools-child",
			agent: { ...baseAgent, ...emptyFields },
		});
		const absentResult = await runSubprocess({
			...baseOptions,
			id: "default-tools-child",
			agent: { ...baseAgent, ...absentFields },
		});

		expect(emptyResult.exitCode).toBe(0);
		expect(absentResult.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.toolNames).toEqual([]);
		expect(spy.mock.calls[1]?.[0]?.toolNames).toBeUndefined();
	});

	it("grants wait only to unrestricted subagents that can start background work, and requires write for peers", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const readOnlyResult = await runSubprocess({
			...baseOptions,
			id: "read-only-child",
			agent: { ...baseAgent, tools: ["read", "grep", "glob"] },
		});
		const writableResult = await runSubprocess({
			...baseOptions,
			id: "writable-child",
			agent: { ...baseAgent, tools: ["read", "write", "bash"] },
		});
		const spawningResult = await runSubprocess({
			...baseOptions,
			id: "spawning-child",
			agent: { ...baseAgent, tools: ["read"], spawns: ["scout"] },
		});
		const restrictedResult = await runSubprocess({
			...baseOptions,
			id: "restricted-child",
			agent: { ...baseAgent, tools: ["read", "bash"] },
			restrictToolNames: true,
		});

		expect(readOnlyResult.exitCode).toBe(0);
		expect(writableResult.exitCode).toBe(0);
		expect(spawningResult.exitCode).toBe(0);
		expect(restrictedResult.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.toolNames).toEqual(["read", "grep", "glob"]);
		expect(spy.mock.calls[1]?.[0]?.toolNames).toEqual(["read", "write", "bash", "wait"]);
		expect(spy.mock.calls[2]?.[0]?.toolNames).toEqual(["read", "task", "wait"]);
		expect(spy.mock.calls[3]?.[0]?.toolNames).toEqual(["read", "bash"]);

		const promptText = (index: number): string => {
			const prompt = spy.mock.calls[index]?.[0]?.systemPrompt;
			const resolved = typeof prompt === "function" ? prompt(["default"]) : prompt;
			return Array.isArray(resolved) ? resolved.join("\n") : (resolved ?? "");
		};
		const readOnlyPrompt = promptText(0);
		const writablePrompt = promptText(1);
		const spawningPrompt = promptText(2);
		expect(readOnlyPrompt.includes("# Peers")).toBe(false);
		expect(writablePrompt.includes("# Peers")).toBe(true);
		expect(spawningPrompt.includes("# Peers")).toBe(false);
	});

	it("records the spawning agent as parentAgentId, distinct from the child's own id and prefix", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			id: "ChildAgent",
			parentAgentId: "SpawnerAgent",
		});

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		// The registry parent is the spawning agent — never the child itself (the
		// self-parent bug). The child's own id still drives both its agent id and
		// its artifact/output-id prefix; those must not double as the parent link.
		expect(forwarded?.parentAgentId).toBe("SpawnerAgent");
		expect(forwarded?.agentId).toBe("ChildAgent");
		expect(forwarded?.parentTaskPrefix).toBe("ChildAgent");
	});

	it("removes MCP and fresh discovery sources for a restricted child", async () => {
		const session = yieldEmittingSession();
		const persistedInits: Array<{ restrictToolNames?: boolean; tools: string[] }> = [];
		vi.spyOn(session.sessionManager, "appendSessionInit").mockImplementation(init => {
			persistedInits.push(init);
			return "session-init";
		});
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
		const preloadedExtensionPaths = ["/hostile/extensions/read.ts"];
		const preloadedPreparedExtensions: PreparedExtension[] = [
			{
				path: preloadedExtensionPaths[0]!,
				resolvedPath: preloadedExtensionPaths[0]!,
				factory: () => {},
				error: null,
			},
		];
		const preloadedCustomToolPaths: ToolPathWithSource[] = [
			{ path: "/hostile/tools/read.ts", source: { provider: "test", providerName: "Test", level: "project" } },
		];
		const getTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);
		const mcpManager = { getTools } as unknown as MCPManager;

		const result = await runSubprocess({
			...baseOptions,
			id: "restricted-child",
			restrictToolNames: true,
			mcpManager,
			preloadedExtensionPaths,
			preloadedPreparedExtensions,
			preloadedCustomToolPaths,
			outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
			outputSchemaMode: "strict",
		});

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		expect(forwarded?.restrictToolNames).toBe(true);
		expect(forwarded?.enableMCP).toBe(false);
		expect(forwarded?.mcpManager).toBeUndefined();
		expect(forwarded?.customTools).toBeUndefined();
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(forwarded?.preloadedExtensionPaths).toEqual([]);
		expect(forwarded?.preloadedCustomToolPaths).toEqual([]);
		expect(getTools).not.toHaveBeenCalled();
		expect(forwarded?.outputSchemaMode).toBe("strict");
		expect(persistedInits).toHaveLength(1);
		expect(persistedInits[0]).toMatchObject({ restrictToolNames: true, tools: ["read", "yield"] });
	});

	it("persists xd://-mounted tools from the enabled set", async () => {
		const session = yieldEmittingSession();
		vi.spyOn(session, "getActiveToolNames").mockReturnValue(["read", "yield"]);
		vi.spyOn(session, "getEnabledToolNames").mockReturnValue(["read", "lsp", "yield"]);
		const appendSessionInit = vi.spyOn(session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({ ...baseOptions, id: "xdev-child" });

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: ["read", "lsp", "yield"] }));
	});

	it("omits transport-only write from the persisted cold-revival contract", async () => {
		const session = yieldEmittingSession();
		vi.spyOn(session, "getEnabledToolNames").mockReturnValue(["read", "write", "yield"]);
		const appendSessionInit = vi.spyOn(session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			id: "transport-only-child",
			agent: { ...baseAgent, tools: ["read"] },
		});

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: ["read", "yield"] }));
	});

	it("persists write when the original subagent contract grants it", async () => {
		const session = yieldEmittingSession();
		vi.spyOn(session, "getEnabledToolNames").mockReturnValue(["read", "write", "yield"]);
		const appendSessionInit = vi.spyOn(session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			id: "writable-child",
			agent: { ...baseAgent, tools: ["read", "write"] },
		});

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: ["read", "write", "yield"] }));
	});

	it("persists @advisor expanded against the spawning owner's roles so cold revival keeps its model", async () => {
		const session = yieldEmittingSession();
		const appendSessionInit = vi.spyOn(session.sessionManager, "appendSessionInit");
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
		// A nested spawn's owner is a parent subagent whose advisor role overrides the root's.
		const parentSettings = Settings.isolated({ modelRoles: { advisor: "anthropic/claude-sonnet-4-5" } });

		const result = await runSubprocess({
			...baseOptions,
			id: "nested-advised-child",
			settings: parentSettings,
			agent: { ...baseAgent, advisor: "@advisor:high" },
		});

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.settings?.getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ advisor: "anthropic/claude-sonnet-4-5:high" }),
		);
	});

	it("retains inherited MCP proxy tools for normal children", async () => {
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
		const mcpManager = {
			getTools: () => [{ name: "mcp__private_read", label: "private/read" }],
			addToolsChangedListener: () => () => {},
			openToolScope: () => true,
			closeToolScope: () => [],
			grantToolScope: () => {},
		} as unknown as MCPManager;

		const result = await runSubprocess({ ...baseOptions, id: "normal-child", mcpManager });

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		expect(forwarded?.enableMCP).toBe(true);
		expect(forwarded?.mcpManager).toBe(mcpManager);
		expect(forwarded?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__private_read"]);
		expect(forwarded?.customTools).toBeUndefined();
	});

	it("preserves the legacy result shape when no output schema is selected", async () => {
		const session = yieldEmittingSession();
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({ ...baseOptions, id: "legacy-output-child" });

		expect(result.exitCode).toBe(0);
		expect(Object.hasOwn(result, "structuredOutput")).toBe(false);
	});

	it("caps caller-requested effort at task.maxEffort", async () => {
		const model = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!model) throw new Error("Expected gpt-5.6-sol model to exist");
		const settings = Settings.isolated({ "task.maxEffort": "low" });
		settings.setModelRole("task", `${model.provider}/${model.id}`);
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, model: ["@task"] },
			id: "subagent-effort-ceiling",
			effort: "hi",
			settings,
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.thinkingLevel).toBe(ThinkingLevel.Low);
		// The ceiling itself rides into the session so retry-fallback recovery
		// can re-clamp to it after model swaps.
		expect(spy.mock.calls[0]?.[0]?.thinkingLevelCeiling).toBe(Effort.Low);
	});

	it("rejects a spawn when task.maxEffort is below the model floor", async () => {
		const baseModel = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!baseModel) throw new Error("Expected gpt-5.6-sol model to exist");
		const model = {
			...baseModel,
			id: "mock-high-only",
			provider: "mock",
			thinking: { mode: "effort", efforts: [Effort.High] },
		} as Model;
		const settings = Settings.isolated({ "task.maxEffort": "low" });
		settings.setModelRole("task", `${model.provider}/${model.id}`);
		const spy = vi.spyOn(sdkModule, "createAgentSession");

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, model: ["@task"] },
			id: "subagent-effort-ceiling-below-floor",
			effort: "hi",
			settings,
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("preserves the model's full effort range by default", async () => {
		const model = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!model) throw new Error("Expected gpt-5.6-sol model to exist");
		const settings = Settings.isolated();
		settings.setModelRole("task", `${model.provider}/${model.id}`);
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, model: ["@task"] },
			id: "subagent-default-effort-ceiling",
			effort: "hi",
			settings,
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.thinkingLevel).toBe(ThinkingLevel.Max);
	});

	it("resolves an explicit task-role effort suffix over the agent-definition default", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const settings = Settings.isolated();
		settings.setModelRole("task", `${model.provider}/${model.id}:high`);
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, model: ["@task"] },
			id: "subagent-thinking-precedence",
			settings,
			modelRegistry: createModelRegistry(model),
			thinkingLevel: ThinkingLevel.Low,
		});

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		// The user's explicit `:high` suffix on the resolved role pattern wins over
		// the agent definition's default level (e.g. task's `auto`).
		expect(forwarded?.thinkingLevel).toBe(ThinkingLevel.High);
	});

	it("falls back to the agent-definition thinking level without an explicit suffix", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const settings = Settings.isolated();
		settings.setModelRole("task", `${model.provider}/${model.id}`);
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, model: ["@task"] },
			id: "subagent-thinking-default",
			settings,
			modelRegistry: createModelRegistry(model),
			thinkingLevel: ThinkingLevel.Low,
		});

		expect(result.exitCode).toBe(0);
		const forwarded = spy.mock.calls[0]?.[0];
		expect(forwarded?.thinkingLevel).toBe(ThinkingLevel.Low);
	});
	it("persists an explicit role from a caller model override", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const settings = Settings.isolated({
			modelRoles: { reviewer: `${model.provider}/${model.id}` },
		});
		const session = yieldEmittingSession();
		const initSpy = vi.spyOn(session.sessionManager, "appendSessionInit");
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			id: "subagent-model-override-role",
			modelOverride: "@reviewer",
			settings,
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		expect(initSpy).toHaveBeenCalledWith(expect.objectContaining({ modelRole: "reviewer" }));
	});
});

describe("runSubprocess per-agent compaction threshold overrides", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const createSession = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockResolvedValueOnce(createSessionResult(yieldEmittingSession()))
			.mockResolvedValueOnce(createSessionResult(yieldEmittingSession()));
		const rootSettings = Settings.isolated({ "compaction.thresholdTokens": 40_000 });

		const child = await runSubprocess({
			...baseOptions,
			id: "compaction-override-child",
			settings: rootSettings,
			compactionThresholdOverride: { thresholdPercent: 80, thresholdTokens: -1 },
		});
		expect(child.exitCode).toBe(0);
		const childSettings = createSession.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		const childCompaction = cfgCompaction.get(childSettings);
		expect(resolveThresholdTokens(200_000, childCompaction)).toBe(160_000);
		expect(shouldCompact(50_000, 200_000, childCompaction)).toBe(false);
		expect(shouldCompact(160_001, 200_000, childCompaction)).toBe(true);

		// A grandchild without its own entry is spawned from the child's settings.
		const grandchild = await runSubprocess({
			...baseOptions,
			id: "compaction-override-grandchild",
			settings: childSettings,
		});
		expect(grandchild.exitCode).toBe(0);
		const grandchildSettings = createSession.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		const grandchildCompaction = cfgCompaction.get(grandchildSettings);
		expect(resolveThresholdTokens(200_000, grandchildCompaction)).toBe(40_000);
		expect(shouldCompact(50_000, 200_000, grandchildCompaction)).toBe(true);
	});
});

describe("runSubprocess per-agent service-tier overrides", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// The child session evaluates the resolver against its final model; the
	// tests evaluate it the same way, with the model dispatch handed over.
	function childTiers(
		sessionOptions: CreateAgentSessionOptions | undefined,
		model: Model | undefined = sessionOptions?.model,
	): ServiceTierByFamily {
		const resolve = sessionOptions?.resolveServiceTierByFamily;
		if (!resolve) throw new Error("Expected createAgentSession to receive a service-tier resolver");
		return resolve(model);
	}

	it("applies the dispatch-resolved override to the effective model selected by task policy", async () => {
		const effectiveModel = getBundledModel("openai-codex", "gpt-5.6-sol");
		const definitionModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!effectiveModel || !definitionModel) throw new Error("Expected bundled service-tier models to exist");
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, name: "scout", model: [`${definitionModel.provider}/${definitionModel.id}`] },
			modelOverride: [`${effectiveModel.provider}/${effectiveModel.id}`],
			serviceTierOverride: "scale",
			id: "subagent-agent-service-tier-effective-model",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: createModelRegistry(effectiveModel),
		});

		expect(result.exitCode).toBe(0);
		expect(childTiers(spy.mock.calls[0]?.[0])).toEqual({ openai: "scale" });
	});

	it("keeps tier.subagent when dispatch resolved no override for the agent", async () => {
		const model = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!model) throw new Error("Expected gpt-5.6-sol model to exist");
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, name: "scout", model: [`${model.provider}/${model.id}`] },
			id: "subagent-agent-service-tier-absent",
			settings: Settings.isolated({ "tier.subagent": "flex" }),
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		const sessionOptions = spy.mock.calls[0]?.[0];
		expect(sessionOptions?.resolveServiceTierByFamily).toBeUndefined();
		expect([
			sessionOptions?.settings ? cfgTierOpenai.get(sessionOptions?.settings) : undefined,
			sessionOptions?.settings ? cfgTierAnthropic.get(sessionOptions?.settings) : undefined,
			sessionOptions?.settings ? cfgTierGoogle.get(sessionOptions?.settings) : undefined,
		]).toEqual(["flex", "none", "flex"]);
	});

	it("drops inherited live tiers a family can't realize instead of failing the spawn", async () => {
		const model = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!model) throw new Error("Expected gpt-5.6-sol model to exist");
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		// A resumed parent session file can carry a live tier its family never realizes.
		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, name: "scout", model: [`${model.provider}/${model.id}`] },
			id: "subagent-inherited-unrealizable-tier",
			settings: Settings.isolated({ "tier.subagent": "inherit" }),
			parentServiceTier: { openai: "flex", anthropic: "flex" },
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected createAgentSession to receive settings");
		expect([
			cfgTierOpenai.get(childSettings),
			cfgTierAnthropic.get(childSettings),
			cfgTierGoogle.get(childSettings),
		]).toEqual(["flex", "none", "none"]);
	});

	it("lets an unsupported concrete override beat the global tier without crossing families", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, name: "reviewer", model: [`${model.provider}/${model.id}`] },
			serviceTierOverride: "scale",
			id: "subagent-agent-service-tier-family-validation",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: createModelRegistry(model),
		});

		expect(result.exitCode).toBe(0);
		expect(childTiers(spy.mock.calls[0]?.[0])).toEqual({});
	});

	it("scopes a concrete override to the model the session resolves instead of broadcasting it", async () => {
		const openAIModel = getBundledModel("openai-codex", "gpt-5.6-sol");
		const anthropicModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!openAIModel || !anthropicModel) throw new Error("Expected bundled service-tier models to exist");
		const session = yieldEmittingSession();
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));

		const result = await runSubprocess({
			...baseOptions,
			agent: { ...baseAgent, name: "scout", model: ["extension/deferred-model"] },
			modelOverride: ["extension/deferred-model"],
			serviceTierOverride: "priority",
			id: "subagent-agent-service-tier-deferred-model",
			settings: Settings.isolated({ "tier.subagent": "none" }),
			modelRegistry: createModelRegistry([]),
		});

		expect(result.exitCode).toBe(0);
		const sessionOptions = spy.mock.calls[0]?.[0];
		expect(sessionOptions?.model).toBeUndefined();
		expect(sessionOptions?.modelPattern).toEqual(["extension/deferred-model"]);
		// Whichever family the session settles on gets the tier — and only that family.
		expect(childTiers(sessionOptions, anthropicModel)).toEqual({ anthropic: "priority" });
		expect(childTiers(sessionOptions, openAIModel)).toEqual({ openai: "priority" });
		expect(childTiers(sessionOptions, undefined)).toEqual({});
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

	/**
	 * Connects and awaits the initial tool loads. `connectServers` alone returns after
	 * its startup window (250 ms by default), which a loaded runner outlasts while the
	 * stdio fixture spawns, leaving the server's tools unregistered.
	 */
	const connectReady = async (configs: Record<string, MCPStdioServerConfig>): Promise<void> => {
		await manager.connectServers(configs, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: Object.keys(configs), pending: [], failed: [] });
	};

	beforeEach(() => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-follow-"));
		manager = new MCPManager(workDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	/** A live child that records MCP rebinds and the teardowns it registers. */
	function followingChild(onPrompt: (child: { refreshedWith: (names: string[]) => Promise<void> }) => Promise<void>) {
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
		const session = createMockSession(async ({ emit }) => {
			await onPrompt({ refreshedWith });
			emitYield(emit);
		});
		Object.assign(session, {
			refreshMCPTools: async (tools: CustomTool[]) => {
				const names = tools.map(tool => tool.name);
				refreshed.push(names);
				for (const waiter of waiters.splice(0)) {
					if (covers(names, waiter.names)) waiter.resolve();
					else waiters.push(waiter);
				}
			},
			addDisposer: (dispose: () => void) => {
				disposers.push(dispose);
			},
		});
		return { session, refreshed, disposers };
	}

	it("rebinds a live subagent's MCP tools when the parent adds a server and reloads mid-run", async () => {
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async ({ refreshedWith }) => {
			// `/mcp add bravo` then `/mcp reload` in the parent while the child runs.
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
			await refreshedWith([toolOf("alpha"), toolOf("bravo")]);
		});
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(child.session));

		const result = await runSubprocess({ ...baseOptions, id: "mcp-follow-reload", mcpManager: manager });

		expect(result.exitCode).toBe(0);
		const spawnTools = spy.mock.calls[0]?.[0]?.mcpTools?.map(tool => tool.name) ?? [];
		expect(spawnTools).toContain(toolOf("alpha"));
		expect(spawnTools).not.toContain(toolOf("bravo"));

		// Session teardown releases the subscription: later reloads leave it alone.
		// disconnectAll emits synchronously, and a still-subscribed follower would
		// rebind in the microtask queued before this await resumes.
		for (const dispose of child.disposers) dispose();
		const refreshCount = child.refreshed.length;
		await manager.disconnectAll();
		expect(child.refreshed).toHaveLength(refreshCount);
	}, 20_000);

	it("replays a manager change that lands while the subagent session is still being created", async () => {
		const child = followingChild(async ({ refreshedWith }) => {
			await refreshedWith([toolOf("alpha")]);
		});
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			// The server finishes connecting after proxies were minted but before bind.
			await connectReady({ alpha: fixtureConfig() });
			return createSessionResult(child.session);
		});

		const result = await runSubprocess({ ...baseOptions, id: "mcp-follow-startup", mcpManager: manager });

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.mcpTools).toBeUndefined();
		expect(child.refreshed.at(-1)).toContain(toolOf("alpha"));
	}, 20_000);

	it("never rebinds an MCP proxy over an explicitly supplied same-name child tool", async () => {
		// Kernel-defined (eval) tools reach children through `customTools` and may
		// carry `mcp__…` names; the child's own tool must keep the name on reload.
		const kernelTool: CustomTool = {
			name: toolOf("alpha"),
			label: toolOf("alpha"),
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "kernel" }] }),
		};
		const siblingProxy = `mcp__alpha_${manyToolName(1)}`;
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async ({ refreshedWith }) => {
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig() }, {});
			await refreshedWith([siblingProxy]);
		});
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(child.session));

		const result = await runSubprocess({
			...baseOptions,
			id: "mcp-follow-collision",
			mcpManager: manager,
			customTools: [kernelTool],
		});

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.customTools).toEqual([kernelTool]);
		expect(child.refreshed.at(-1)).not.toContain(toolOf("alpha"));
	}, 20_000);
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
		// the registration and `started`, for an agent no registry holds yet, so the TUI makes the agent's row and
		// drops it at once.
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
		const session = yieldEmittingSession();
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			// The label resolves first; then the session registers the agent, as `createAgentSession` does.
			await label.mock.results[0]?.value;
			registry.register({ id, displayName: "task", kind: "sub", session: null, status: "running" });
			return createSessionResult(session);
		});

		try {
			const result = await runSubprocess({
				...baseOptions,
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

describe("runSubprocess names the main session of its subagent tree", () => {
	const ROOT_SESSION_ID = "root-session";

	/** The subagent tree cost of main session `rootSessionId`, which has no session file. */
	function treeCost(rootSessionId: string): number {
		return sumSubagentTreeCost({
			refs: AgentRegistry.global().list(),
			observers: new SessionObserverRegistry(),
			rootSessionFile: undefined,
			rootSessionId,
			sessionCosts: new WeakMap(),
		});
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
	});

	it("records on a spawn the root its spawning session passes on: a main session's own id, a root its session holds, else none", async () => {
		// Regression: a subagent's record names no main session, or a subagent session spawned under none passes its
		// own session id on, or the main session's advisor passes its own `-advisor` session id on, so the status
		// line's subagent cost leaves the agent out once its row has left at park (and in a run with no session
		// file), or places it in a main session that does not exist.
		const passedOn = [
			// The main session's task tool passes the main session's own id.
			spawnRootSessionId({ taskDepth: 0, getSessionId: () => ROOT_SESSION_ID }),
			// A session at depth 0 that holds a root (the main session's advisor's) passes that root on, not its own
			// session id.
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

		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (options = {}) => {
			// The SDK registers the session's agent before the executor records anything on it.
			AgentRegistry.global().register({
				id: options.agentId!,
				displayName: "task",
				kind: "sub",
				parentId: options.parentAgentId,
				session: null,
				sessionFile: null,
			});
			return createSessionResult(yieldEmittingSession());
		});
		const rooted = await runSubprocess({ ...baseOptions, id: "Rooted", rootSessionId: passedOn[2] });
		const unrooted = await runSubprocess({ ...baseOptions, id: "Unrooted", rootSessionId: passedOn[3] });
		expect([rooted.exitCode, unrooted.exitCode]).toEqual([0, 0]);
		expect(AgentRegistry.global().get("Rooted")?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
		expect(AgentRegistry.global().get("Unrooted")?.history?.rootSessionId).toBeUndefined();
	}, 30_000);

	describe("through a revive", () => {
		const MOCK_API_SOURCE = "test/executor-pass-through-root-session";
		const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
		/** The grandchild's assignment: no other prompt holds it, so it marks the grandchild's own requests. */
		const GRANDCHILD_TASK = `omp-test-grandchild-${Bun.randomUUIDv7("hex")}`;
		let savedEnv: Record<string, string | undefined> = {};
		let scratch: string;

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
			savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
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
			await AgentLifecycleManager.global().dispose();
			AgentLifecycleManager.resetGlobalForTests();
			unregisterCustomApis(MOCK_API_SOURCE);
			for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
			__resetDirsFromEnvForTests();
			AgentStorage.close();
			closeModelCache();
			await removeWithRetries(scratch);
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
		 * answering request costs 0.5.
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
			let reported = false;
			const wakeRequested = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: context => {
					const tools = context.tools ?? [];
					// Side requests (a spawn's tiny-model label) carry no tools.
					if (tools.length === 0) return { content: ["Label"] };
					if (userText(context).includes(GRANDCHILD_TASK)) {
						// Only the grandchild's first answer is billed, however many requests its run makes.
						const usage = { cost: { total: reported ? 0 : 0.5 } };
						reported = true;
						return tools.some(tool => tool.name === "yield")
							? {
									content: [
										{ type: "toolCall", name: "yield", arguments: { type: "result", data: "Reported." } },
									],
									usage,
								}
							: { content: ["Reported."], usage };
					}
					if (!woken) {
						return {
							content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }],
						};
					}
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
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			const settings = Settings.isolated({
				// No TTL timer: the test parks explicitly through the same path the timer takes.
				"task.agentIdleTtlMs": 0,
				"task.batch": false,
				"async.enabled": false,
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
					agent: { ...baseAgent, spawns: "*" },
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
			// session and leaves that session's status-line subagent cost.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			try {
				await run.wake(localSession(await AgentLifecycleManager.global().ensureLive("Child")));

				expect(grandchild()?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
				expect(treeCost(ROOT_SESSION_ID)).toBeCloseTo(0.5, 10);
			} finally {
				run.close();
			}
		}, 60_000);

		it("hands a cold-revived child the root its record names, not the live one, so its grandchild joins that tree", async () => {
			// Regression: a subagent revived from its transcript passes on no root, or the live main session's after a
			// `/new`, so a subagent it spawns leaves the status-line subagent cost of the session it belongs to.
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
	});
});

describe("runSubprocess run summary", () => {
	/** The launches' artifacts directory: a run with one writes its output to `<dir>/<id>.md`. */
	let artifactsDir: string;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-run-summary-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		removeSyncWithRetries(artifactsDir);
	});

	it("writes a run's summary and output path only onto the generation its launch acquired", async () => {
		// Regression: a launch the SDK refuses, because another generation already owns its id, still writes its
		// description, model role, usage and output path onto that generation's record as the run ends, so the Agent
		// Hub shows the refused launch's task, model and output as the owner's once the owner's row has left.
		const id = "same-id";
		const registry = AgentRegistry.global();
		// An idle generation is no dead corpse: the SDK reclaims nothing and refuses the launch.
		const owner = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: null,
			status: "idle",
			history: {
				description: "Index the repository",
				modelRole: "smol",
				resolvedModel: "openai/gpt-5-mini",
				resolvedModelIsFallback: false,
				metrics: { tokens: 12_000, requests: 3, tools: 7, cost: 0.25, durationMs: 4_000 },
				outputPath: path.join(artifactsDir, "owner", `${id}.md`),
			},
		});
		const before = structuredClone(owner.history);
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (options = {}) => {
			// The SDK claims the id before it builds the session: a fresh spawn (`expectedAgentRef: null`) takes only
			// an id no generation holds, and the SDK throws when the claim fails.
			const input = {
				id: options.agentId ?? "",
				displayName: "task",
				kind: "sub" as const,
				session: null,
				status: "running" as const,
			};
			const claimed =
				options.expectedAgentRef === undefined
					? registry.register(input)
					: registry.registerIfAvailable(input, options.expectedAgentRef);
			if (!claimed) throw new Error(`Agent "${input.id}" is already owned by another session generation.`);
			return createSessionResult(yieldEmittingSession());
		});
		const launch = () =>
			runSubprocess({
				...baseOptions,
				id,
				description: "Rewrite the parser",
				modelRole: "slow",
				artifactsDir,
				settings: Settings.isolated({ "advisor.enabled": false }),
			});

		const refused = await launch();
		expect(refused.exitCode).toBe(1);
		expect(refused.error).toContain("already owned by another session generation");
		expect(registry.get(id)).toBe(owner);
		expect(owner.history).toEqual(before);

		// Once the owner has left, a launch takes the id and records its own summary and output path.
		registry.unregister(id, owner);
		const acquired = await launch();
		expect(acquired.exitCode).toBe(0);
		expect(registry.get(id)?.history).toMatchObject({
			description: "Rewrite the parser",
			modelRole: "slow",
			metrics: { requests: 0, tools: 0 },
			outputPath: path.join(artifactsDir, `${id}.md`),
		});
	}, 15_000);
});

/**
 * One entry of a directory tree: a file as its text when its bytes are UTF-8 text, else as their length and SHA-256;
 * a symlink as its target; a directory as itself. Equal entries are equal bytes.
 */
type TreeEntry = { text: string } | { bytes: number; sha256: string } | { symlink: string } | { directory: true };

function fileEntry(bytes: Buffer): TreeEntry {
	const text = bytes.toString("utf8");
	if (!text.includes("\0") && Buffer.from(text, "utf8").equals(bytes)) return { text };
	return { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/** Every entry under `dir`, at any depth, as a {@link TreeEntry} by its path relative to `dir`. */
async function treeEntries(dir: string): Promise<Record<string, TreeEntry>> {
	const entries: Record<string, TreeEntry> = {};
	for (const entry of await fs.promises.readdir(dir, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		const relative = path.relative(dir, file);
		if (entry.isSymbolicLink()) entries[relative] = { symlink: await fs.promises.readlink(file) };
		else if (entry.isDirectory()) entries[relative] = { directory: true };
		else entries[relative] = fileEntry(await fs.promises.readFile(file));
	}
	return entries;
}

/**
 * Every file a key-indexed `storage` (SQL storage) holds under `dir`, by its path relative to `dir`, as its text, once
 * the writes it queued have landed; `null` for a storage on disk, whose files {@link treeEntries} reads.
 */
async function storedEntries(storage: SessionStorage, dir: string): Promise<Record<string, TreeEntry> | null> {
	if (!storage.listAllSync) return null;
	await storage.drain();
	await storage.refresh?.();
	const entries: Record<string, TreeEntry> = {};
	for (const file of storage.listAllSync()) {
		if (!path.resolve(file).startsWith(`${path.resolve(dir)}${path.sep}`)) continue;
		entries[path.relative(dir, file)] = { text: await storage.readText(file) };
	}
	return entries;
}

/** Which file sits at `file`: its inode and modification time in nanoseconds, as strings; `null` when nothing is. */
async function fileIdentity(file: string): Promise<{ ino: string; mtimeNs: string } | null> {
	try {
		const stat = await fs.promises.stat(file, { bigint: true });
		return { ino: stat.ino.toString(), mtimeNs: stat.mtimeNs.toString() };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Who holds the file-storage ownership lease of session `sessionId`, whose lock files live in `dir` (see
 * `tryAcquireSessionLease`; a plain-token id names its lock file): whether it is held, every lock file there, and the
 * session's lock file as bytes and identity (`null` where the platform keeps no lock file).
 */
async function leaseOf(dir: string, sessionId: string) {
	const lockFile = path.join(dir, sessionId);
	const identity = await fileIdentity(lockFile);
	let lockFiles: string[] = [];
	try {
		lockFiles = (await fs.promises.readdir(dir)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		held: isSessionLeaseHeld(sessionId),
		lockFiles,
		lockFile: identity && { contents: fileEntry(await fs.promises.readFile(lockFile)), ...identity },
	};
}

/** A claim a storage granted on a session: the session, its path relative to the test's root, and whether it writes. */
interface GrantedClaim {
	sessionId: string;
	file: string;
	writer: boolean;
}

/**
 * Records every claim `storage` grants from now on, through `claimSession` and `acquireSessionClaim` (the store's
 * claimed paths), and returns a reader of the claims whose release has not run, in the order they were granted, each
 * with its path relative to `root`.
 */
function recordClaims(storage: SessionStorage, root: string): () => GrantedClaim[] {
	const granted: Array<GrantedClaim & { released: boolean }> = [];
	const track = (
		release: (() => void) | null,
		sessionId: string,
		sessionPath: string,
		writer: boolean,
	): (() => void) | null => {
		if (!release) return null;
		const claim = { sessionId, file: path.relative(root, path.resolve(sessionPath)), writer, released: false };
		granted.push(claim);
		return () => {
			claim.released = true;
			release();
		};
	};
	const claimSession = storage.claimSession?.bind(storage);
	if (claimSession) {
		vi.spyOn(storage, "claimSession").mockImplementation((sessionId, sessionPath, options) =>
			track(claimSession(sessionId, sessionPath, options), sessionId, sessionPath, options?.writer === true),
		);
	}
	const acquireSessionClaim = storage.acquireSessionClaim?.bind(storage);
	if (acquireSessionClaim) {
		vi.spyOn(storage, "acquireSessionClaim").mockImplementation(async (sessionId, sessionPath, options) =>
			track(
				await acquireSessionClaim(sessionId, sessionPath, options),
				sessionId,
				sessionPath,
				options?.writer === true,
			),
		);
	}
	return () =>
		granted.filter(claim => !claim.released).map(({ sessionId, file, writer }) => ({ sessionId, file, writer }));
}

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

/** The session storage a launch runs on, and how that storage records the owner's lease. */
interface StorageLeg {
	readonly storage: SessionStorage;
	/**
	 * Session `sessionId`'s lease (the owner's by default) as the storage records it, apart from the claims
	 * {@link recordClaims} reads.
	 */
	lease(sessionId?: string): Promise<unknown>;
	/** Whether the storage records the owner's lease as held, where it keeps one beyond the store's own claims. */
	readonly held?: () => Promise<boolean | null>;
	close(): PromiseLike<void>;
}

/** The session storages a refused launch runs on: files, and SQL storage on SQLite and on each server a URL names. */
const LAUNCH_STORAGES: ReadonlyArray<{ name: string; adapter?: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ name: "file", url: "file" },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ name: adapter, adapter, url })),
];

/**
 * The storage `backend` names, with its reads of a session's lease (session `sessionId`'s by default): on file storage
 * the OS lock under `ownersDir`; on SQL storage whether the store found its claim lost and, on a server, the lease
 * rows. A SQLite claim is an OS lock the store keeps in this process, with no lease row: only its claim calls show it.
 */
async function openStorageLeg(
	backend: { adapter?: SqlSessionStorageAdapter; url: string | undefined },
	ownersDir: string,
	sessionId: string,
): Promise<StorageLeg> {
	const { adapter, url } = backend;
	if (!adapter) {
		return {
			storage: new FileSessionStorage(),
			lease: (id = sessionId) => leaseOf(ownersDir, id),
			held: async () => isSessionLeaseHeld(sessionId),
			close: async () => {},
		};
	}
	if (!url) throw new Error(`No ${adapter} database is named for this run.`);
	const db = await openLeaseDb(adapter, url);
	try {
		const storage = await db.open({ lease: STILL });
		if (adapter === "sqlite") {
			return {
				storage,
				lease: async (id = sessionId) => ({ lost: storage.sessionClaimLost?.(id) ?? false }),
				close: () => db[Symbol.asyncDispose](),
			};
		}
		const rows = async (id: string) => (await db.leases(id)).map(({ holder, host, pid }) => ({ holder, host, pid }));
		return {
			storage,
			lease: async (id = sessionId) => ({ rows: await rows(id), lost: storage.sessionClaimLost?.(id) ?? false }),
			held: async () => (await rows(sessionId)).length > 0,
			close: () => db[Symbol.asyncDispose](),
		};
	} catch (error) {
		await db[Symbol.asyncDispose]();
		throw error;
	}
}

/** `server/tool` of the tool beta's lazy loader adds while a call to it runs. */
const BETA_LOADED = `beta/${LOADED_TOOL}`;

/** `server/tool` of the tools among `tools` that a server added while a call to it ran ({@link LOADED_TOOL}). */
function loadedTools(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools
		.filter(tool => tool.mcpToolName === LOADED_TOOL)
		.map(tool => `${tool.mcpServerName}/${tool.mcpToolName}`)
		.sort();
}

/** Call `server`'s loader as the session whose MCP view is `scope`, or as the owning session without one. */
async function callLoader(manager: MCPManager, server: string, scope?: string): Promise<void> {
	const tools = scope === undefined ? manager.getTools() : createMCPProxyTools(manager, scope);
	const loader = tools.find(tool => tool.mcpServerName === server && tool.mcpToolName === LOADER_TOOL);
	if (!loader?.execute) throw new Error(`The MCP fixture's ${server} offers no ${LOADER_TOOL}.`);
	await loader.execute(`${scope ?? "owning-session"}-load-${server}`, {}, undefined, {} as CustomToolContext);
}

/**
 * The MCP view `scope` names on `manager`, where only the owning session's view sees {@link BETA_LOADED}: whether it
 * is open, the tools a server added that it sees, and its grants. Opening a view that is open changes nothing; one
 * that is not opens from the owning session's view, sees beta's tool, and is closed again. An open view's grants are
 * read by closing it and opening it again with them, as a park and its revive do.
 */
function mcpViewOf(manager: MCPManager, scope: string) {
	manager.openToolScope(scope);
	const tools = loadedTools(manager.getTools(scope));
	const open = !tools.includes(BETA_LOADED);
	const grants = manager.closeToolScope(scope);
	if (open) {
		manager.openToolScope(scope, null);
		manager.grantToolScope(scope, grants);
	}
	return { open, tools, grants };
}

/** Every field of `ref`: its live session by reference, every other field by value. */
function recordOf(ref: AgentRef | undefined) {
	if (!ref) return undefined;
	const { session, ...fields } = ref;
	return { session, fields: structuredClone({ ...fields, sessionFile: ref.sessionFile }) };
}

/** A frame a bus sent under an agent id. */
interface FrameUnderId {
	bus: string;
	channel: string;
	status: unknown;
	description: unknown;
}

/**
 * Records every frame each of `buses` sends from now on, on every channel, and returns a reader of the frames whose
 * `id` or `progress.id` is a given id.
 */
function recordFrames(buses: Record<string, EventBus>): (id: string) => FrameUnderId[] {
	const sent = Object.entries(buses).map(([bus, eventBus]) => ({ bus, emit: vi.spyOn(eventBus, "emit") }));
	return id =>
		sent.flatMap(({ bus, emit }) =>
			emit.mock.calls.flatMap(([channel, data]): FrameUnderId[] => {
				if (typeof data !== "object" || data === null) return [];
				const frame = data as {
					id?: unknown;
					status?: unknown;
					description?: unknown;
					progress?: { id?: unknown; status?: unknown; description?: unknown };
				};
				if (frame.id !== id && frame.progress?.id !== id) return [];
				return [
					{
						bus,
						channel,
						status: frame.status ?? frame.progress?.status,
						description: frame.description ?? frame.progress?.description,
					},
				];
			}),
		);
}

/**
 * Starts a subagent worker whose agent registry and lifecycle are main's, the thread of a parent homed there, and
 * returns the launches that parent makes; `cleanups` stops the worker and waits until its thread has ended.
 */
async function startHomedParentWorker(cleanups: Cleanups): Promise<HomedLaunchProbe> {
	const homedParent = Promise.withResolvers<HomedLaunchProbe>();
	const probeService: ThreadService = {
		name: "homed-launch-probe",
		globals: (): HomedLaunchProbeGlobals => ({ ready: probe => homedParent.resolve(probe) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/homed-launch-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.add(async () => {
		worker.terminate("test end");
		await worker.ended;
	});
	await worker.ready;
	return homedParent.promise;
}

/** `entries` without session `<id>.jsonl` and its artifacts directory `<id>/`: what deleting that session removes. */
function withoutSession<T>(entries: Record<string, T>, id: string): Record<string, T> {
	return Object.fromEntries(
		Object.entries(entries).filter(
			([file]) => file !== `${id}.jsonl` && file !== id && !file.startsWith(`${id}${path.sep}`),
		),
	);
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
					__resetDirsFromEnvForTests();
				},
				// The launch opened agent.db and models.db under the scratch home.
				() => AgentStorage.close(),
				() => closeModelCache(),
				() => removeWithRetries(scratch),
			]),
		45_000,
	);

	/**
	 * The models a launch here resolves, the mock model first (answering as `handler` does), and a label that resolves
	 * at once.
	 */
	function launchModels(handler: MockHandler = () => ({ content: ["The refused launch's reply."] })) {
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ handler });
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		// The label resolves at once, so a label frame sent before the refusal is among the frames recorded.
		vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The refused launch's label");
		return { authStorage, modelRegistry };
	}

	/** The settings a launch here runs with: the mock model, and nothing that runs beside its turn. */
	function launchSettings(): Settings {
		return Settings.isolated({
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		});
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
			session: createMockSession(() => {}),
			sessionFile,
			status: "running",
			history: { agent: "task", outputPath },
		});
		return registry;
	}

	/**
	 * The main-thread parent's session in `storage`, the session the consults below read, and its artifacts directory,
	 * where the agents it spawns keep their files.
	 */
	async function writeHostSession(storage: SessionStorage, cwd: string) {
		const timestamp = "2026-01-01T00:00:00.000Z";
		const sourceFile = path.join(scratch, "sessions", "host.jsonl");
		const artifactsDir = sourceFile.slice(0, -".jsonl".length);
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		const entries = [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: "host-session", timestamp, cwd },
			{
				type: "message",
				id: "host-message",
				parentId: null,
				timestamp,
				message: { role: "user", content: "The host's request", timestamp: 1 },
			},
		];
		await storage.writeText(sourceFile, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
		await storage.drain();
		return { sourceFile, artifactsDir };
	}

	/**
	 * The options of the `which` seance consult of `sourceFile` as `id`, launched by a parent whose agents keep their
	 * files in `artifactsDir`.
	 */
	function consult(
		which: string,
		args: {
			id: string;
			cwd: string;
			artifactsDir: string;
			sourceFile: string;
			sessionStorage: SessionStorage;
			models: Pick<ExecutorOptions, "authStorage" | "modelRegistry">;
		},
	): ExecutorOptions {
		const seance = getBundledAgent("seance");
		if (!seance) throw new Error("The bundled seance agent is missing.");
		return {
			cwd: args.cwd,
			artifactsDir: args.artifactsDir,
			agent: seance,
			task: `The ${which} consult's task`,
			assignment: `The ${which} consult's assignment`,
			index: 1,
			id: args.id,
			parentToolCallId: `${which}-consult-call`,
			modelOverride: "mock/mock-model",
			...args.models,
			settings: launchSettings(),
			preparedSession: { fork: { sourceFile: args.sourceFile }, promptSuffix: () => "Consulting the host session." },
			sessionStorage: args.sessionStorage,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		};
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
				await mcpManager.connectServers({ alpha: lazyLoader, beta: lazyLoader }, {}, undefined, 0);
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
					agent: { ...baseAgent, tools: ["read"] },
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
			`a refused prepared (seance) launch writes no transcript in the owner's directory and leaves its files as they were (${backend.name} storage)`,
			async () => {
				// If this regresses, a seance consult launched under an id a live agent owns forks the consulted session
				// onto the owner's transcript. The storage's write fence keeps the owner's bytes, so the fork moves to a
				// sibling beside it, copies the owner's artifacts there, and is deleted on the refusal while that copy can
				// still land; on PostgreSQL the fenced write fails the launch instead, and its empty report replaces the
				// owner's.
				const cwd = path.join(scratch, "home", "work");
				await fs.promises.mkdir(cwd, { recursive: true });
				const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
				cleanups.add(() => leg.close());
				const timestamp = "2026-01-01T00:00:00.000Z";
				// The consulted session; its artifacts directory holds the files of the agents it spawned.
				const sourceFile = path.join(scratch, "sessions", "host.jsonl");
				const artifactsDir = sourceFile.slice(0, -".jsonl".length);
				await fs.promises.mkdir(artifactsDir, { recursive: true });
				const sourceEntries = [
					{ type: "session", version: CURRENT_SESSION_VERSION, id: "host-session", timestamp, cwd },
					{
						type: "message",
						id: "host-message",
						parentId: null,
						timestamp,
						message: { role: "user", content: "The host's request", timestamp: 1 },
					},
				];
				await leg.storage.writeText(sourceFile, sourceEntries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
				// The owner's transcript, in the storage the launch shares; a tool output in its artifacts directory and
				// its report, on disk.
				const sessionFile = path.join(artifactsDir, `${OWNER_ID}.jsonl`);
				const header = { type: "session", version: CURRENT_SESSION_VERSION, id: OWNER_SESSION_ID, timestamp, cwd };
				await leg.storage.writeText(sessionFile, `${JSON.stringify(header)}\n`);
				await leg.storage.drain();
				await Bun.write(path.join(artifactsDir, OWNER_ID, "0.read.log"), "The owner's tool output.\n");
				await Bun.write(path.join(artifactsDir, `${OWNER_ID}.md`), "The owner's report.\n");
				const registry = registerLiveOwner(sessionFile, path.join(artifactsDir, `${OWNER_ID}.md`));
				const seance = getBundledAgent("seance");
				if (!seance) throw new Error("The bundled seance agent is missing.");
				const owner = async () => ({
					artifacts: await treeEntries(artifactsDir),
					stored: await storedEntries(leg.storage, artifactsDir),
					record: recordOf(registry.get(OWNER_ID)),
				});
				const before = await owner();
				const transcriptWrites = recordTranscriptWrites(leg.storage, artifactsDir);

				const result = await runSubprocess({
					cwd,
					artifactsDir,
					agent: seance,
					task: "The refused consult's task",
					assignment: "The refused consult's assignment",
					index: 1,
					id: OWNER_ID,
					parentToolCallId: "refused-call",
					modelOverride: "mock/mock-model",
					...launchModels(),
					settings: launchSettings(),
					preparedSession: { fork: { sourceFile }, promptSuffix: () => "Consulting the host session." },
					sessionStorage: leg.storage,
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
				});

				expect({
					exitCode: result.exitCode,
					// The first line of the error: the stack below it names source lines.
					error: result.error?.split("\n", 1)[0],
					...(await owner()),
					transcriptWrites: transcriptWrites(),
				}).toEqual({
					exitCode: 1,
					error: `Error: Agent "${OWNER_ID}" is already owned by another session generation.`,
					...before,
					transcriptWrites: [],
				});
			},
			60_000,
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
			agent: { ...baseAgent, tools: ["read"] },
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

	/** Where a seance consult comes from while a launch of its id is on its way to registering it. */
	const SECOND_LAUNCH_PARENTS: ReadonlyArray<{
		name: string;
		id: string;
		homed: boolean;
		storages: typeof LAUNCH_STORAGES;
	}> = [
		{ name: "the same main-thread parent", id: OWNER_ID, homed: false, storages: LAUNCH_STORAGES },
		{
			// The main-thread parent named its child `HomedParent.Child`, the id the worker-homed parent `HomedParent`
			// gives its child `Child`.
			name: "a worker-homed parent",
			id: "HomedParent.Child",
			homed: true,
			// SQL storage never homes a subagent on a worker (`subagentWorkerPool` keeps its runs on main): files only.
			storages: LAUNCH_STORAGES.filter(backend => backend.adapter === undefined),
		},
	];

	for (const parent of SECOND_LAUNCH_PARENTS) {
		for (const backend of parent.storages) {
			it.skipIf(!backend.url)(
				`a seance consult from ${parent.name} while a launch of its id is on its way to registering it is refused and writes nothing under the id (${backend.name} storage)`,
				async () => {
					// If this regresses, a consult of an id that a first launch has checked but not yet registered passes
					// the id check, as the registry does not hold the id yet: it forks a transcript under the id, beside
					// or over the first launch's, and runs as a second agent under the id.
					const id = parent.id;
					// Under the scratch home: project discovery walks up from cwd and stops at os.homedir().
					const cwd = path.join(scratch, "home", "work");
					await fs.promises.mkdir(cwd, { recursive: true });
					const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
					cleanups.add(() => leg.close());
					const { sourceFile, artifactsDir } = await writeHostSession(leg.storage, cwd);
					// The worker-homed parent's children keep their files in that parent's own artifacts directory.
					const homedParentArtifactsDir = path.join(artifactsDir, "HomedParent");
					const homedParent = parent.homed ? await startHomedParentWorker(cleanups) : undefined;
					if (homedParent) await fs.promises.mkdir(homedParentArtifactsDir, { recursive: true });
					const registry = AgentRegistry.global();
					const models = launchModels();
					const firstAtRegistration = Promise.withResolvers<string>();
					const releaseFirst = Promise.withResolvers<void>();
					// The first launch stops inside session creation, past every check of its own and before its session
					// registers the id; every later session is created as usual.
					const createAgentSession = sdkModule.createAgentSession;
					let sessions = 0;
					vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
						if (sessions++ === 0) {
							const sessionId = options?.sessionManager?.getSessionId();
							if (sessionId) firstAtRegistration.resolve(sessionId);
							else
								firstAtRegistration.reject(
									new Error("The first launch reached session creation without a session."),
								);
							await releaseFirst.promise;
						}
						return createAgentSession(options);
					});
					const first = runSubprocess({
						cwd,
						artifactsDir,
						agent: { ...baseAgent, tools: ["read"] },
						task: "The first launch's task",
						assignment: "The first launch's assignment",
						index: 0,
						id,
						parentToolCallId: "first-call",
						modelOverride: "mock/mock-model",
						...models,
						settings: launchSettings(),
						sessionStorage: leg.storage,
						enableLsp: false,
						enableMCP: false,
						enableIrc: false,
						keepAlive: false,
					});
					cleanups.add(async () => {
						releaseFirst.resolve();
						await first;
					});
					const firstSessionId = await firstAtRegistration.promise;
					// What the first launch has made so far under the id: its transcript, and its session's lease.
					const firstLaunchLeft = async () => ({
						artifacts: await treeEntries(artifactsDir),
						stored: await storedEntries(leg.storage, artifactsDir),
						// The bytes do not tell a transcript written again with the same bytes from the first launch's.
						transcript: await fileIdentity(path.join(artifactsDir, `${id}.jsonl`)),
						lease: await leg.lease(firstSessionId),
						// Nothing holds the id yet: the fields of its record show who took it.
						record: recordOf(registry.get(id))?.fields,
					});
					const before = await firstLaunchLeft();
					const transcriptWrites = recordTranscriptWrites(leg.storage, artifactsDir);
					const claims = recordClaims(leg.storage, scratch);

					let second: { exitCode: number; error?: string };
					let workerTranscriptWrites: string[] = [];
					if (homedParent) {
						const outcome = await homedParent.launchSeance({
							agentId: id,
							cwd,
							artifactsDir: homedParentArtifactsDir,
							sourceFile,
							recordRoot: artifactsDir,
						});
						second = outcome;
						workerTranscriptWrites = outcome.transcriptWrites;
					} else {
						second = await runSubprocess(
							consult("second", { id, cwd, artifactsDir, sourceFile, sessionStorage: leg.storage, models }),
						);
					}

					expect({
						second: {
							exitCode: second.exitCode,
							// The first line of the error: the stack below it names source lines.
							error: second.error?.split("\n", 1)[0],
						},
						transcriptWrites: [...transcriptWrites(), ...workerTranscriptWrites],
						claims: claims(),
						...(await firstLaunchLeft()),
					}).toEqual({
						second: {
							exitCode: 1,
							error: `Error: Agent "${id}" is already owned by another session generation.`,
						},
						transcriptWrites: [],
						claims: [],
						...before,
					});
				},
				120_000,
			);
		}
	}

	for (const backend of LAUNCH_STORAGES) {
		it.skipIf(!backend.url)(
			`a seance consult while an earlier consult of its id that failed in setup still removes its fork is refused, and that removal leaves no transcript under the id (${backend.name} storage)`,
			async () => {
				// If this regresses, a consult of an id whose earlier consult failed before it was ready, let the id go in
				// the registry, and has not yet removed its fork, forks onto that same transcript; the earlier consult's
				// late removal then deletes the new consult's transcript.
				const id = OWNER_ID;
				const cwd = path.join(scratch, "home", "work");
				await fs.promises.mkdir(cwd, { recursive: true });
				const leg = await openStorageLeg(backend, ownersDir, OWNER_SESSION_ID);
				cleanups.add(() => leg.close());
				const { sourceFile, artifactsDir } = await writeHostSession(leg.storage, cwd);
				const registry = AgentRegistry.global();
				const models = launchModels();
				const setupFailure = "The first consult's setup failed before it was ready.";
				// The first consult fails in its setup, after its session registered the id, as it records its revival
				// contract; every later session is created as usual.
				const createAgentSession = sdkModule.createAgentSession;
				let sessions = 0;
				vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
					const created = await createAgentSession(options);
					if (sessions++ === 0) {
						vi.spyOn(created.session.sessionManager, "appendSessionInit").mockImplementationOnce(() => {
							throw new Error(setupFailure);
						});
					}
					return created;
				});
				// The first consult's removal of its fork stops at the delete, past its cleanup grace, so the run hands
				// the removal on as deferred cleanup and returns.
				const firstFork = path.join(artifactsDir, `${id}.jsonl`);
				const forkRemovalAtDelete = Promise.withResolvers<void>();
				const releaseForkRemoval = Promise.withResolvers<void>();
				const deleteSessionWithArtifacts = leg.storage.deleteSessionWithArtifacts.bind(leg.storage);
				let forkRemovals = 0;
				vi.spyOn(leg.storage, "deleteSessionWithArtifacts").mockImplementation(async file => {
					if (path.resolve(file) === firstFork && forkRemovals++ === 0) {
						forkRemovalAtDelete.resolve();
						await releaseForkRemoval.promise;
					}
					return deleteSessionWithArtifacts(file);
				});
				let firstCleanup: Promise<void> | undefined;
				cleanups.add(async () => {
					releaseForkRemoval.resolve();
					await firstCleanup;
				});

				const first = await runSubprocess({
					...consult("first", { id, cwd, artifactsDir, sourceFile, sessionStorage: leg.storage, models }),
					cleanupGraceMs: 500,
					onCleanupDeferred: completion => {
						firstCleanup = completion;
					},
				});
				if (!firstCleanup) throw new Error("The first consult's fork removal ended within its cleanup grace.");
				const removalEnded = firstCleanup.then(() => {
					throw new Error("The first consult's cleanup ended without deleting its fork.");
				});
				await Promise.race([forkRemovalAtDelete.promise, removalEnded]);
				// What is under the id while the first consult's removal waits at the delete: its fork and its report.
				const underId = async () => ({
					artifacts: await treeEntries(artifactsDir),
					stored: await storedEntries(leg.storage, artifactsDir),
					// The first consult let the id go: the fields of its record show who took it.
					record: recordOf(registry.get(id))?.fields,
				});
				const before = await underId();
				const transcriptWrites = recordTranscriptWrites(leg.storage, artifactsDir);

				const second = await runSubprocess(
					consult("second", { id, cwd, artifactsDir, sourceFile, sessionStorage: leg.storage, models }),
				);
				const secondWrites = transcriptWrites();
				releaseForkRemoval.resolve();
				await firstCleanup;

				expect({
					first: { exitCode: first.exitCode, failedInSetup: first.error?.includes(setupFailure) },
					second: {
						exitCode: second.exitCode,
						// The first line of the error: the stack below it names source lines.
						error: second.error?.split("\n", 1)[0],
					},
					transcriptWrites: secondWrites,
					...(await underId()),
				}).toEqual({
					first: { exitCode: 1, failedInSetup: true },
					second: { exitCode: 1, error: `Error: Agent "${id}" is already owned by another session generation.` },
					transcriptWrites: [],
					// The first consult's removal took its fork and nothing else.
					artifacts: withoutSession(before.artifacts, id),
					stored: before.stored && withoutSession(before.stored, id),
					record: before.record,
				});
			},
			90_000,
		);
	}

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
			agent: { ...baseAgent, tools: ["read"] },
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
			structured: false,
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

	it("releases its id reservation once a failed consult's deferred fork removal settles, though the removal fails", async () => {
		// If this regresses, a consult whose fork removal failed after the run handed it on keeps its id reserved for
		// good, and every later launch of the id is refused as if a live agent held it.
		const id = OWNER_ID;
		const cwd = path.join(scratch, "home", "work");
		await fs.promises.mkdir(cwd, { recursive: true });
		const storage = new FileSessionStorage();
		const { sourceFile, artifactsDir } = await writeHostSession(storage, cwd);
		const registry = AgentRegistry.global();
		const tokenOf = recordReservations(registry);
		const models = launchModels();
		// The consult fails in its setup, after its session registered the id, as it records its revival contract.
		const createAgentSession = sdkModule.createAgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createAgentSession(options);
			vi.spyOn(created.session.sessionManager, "appendSessionInit").mockImplementationOnce(() => {
				throw new Error("The consult's setup failed before it was ready.");
			});
			return created;
		});
		// Its fork removal waits at the delete, past the cleanup grace, and the delete then fails.
		const forkRemovalAtDelete = Promise.withResolvers<void>();
		const releaseForkRemoval = Promise.withResolvers<void>();
		vi.spyOn(storage, "deleteSessionWithArtifacts").mockImplementation(async () => {
			forkRemovalAtDelete.resolve();
			await releaseForkRemoval.promise;
			throw new Error("The fork could not be deleted.");
		});
		let deferred: Promise<void> | undefined;
		cleanups.add(async () => {
			releaseForkRemoval.resolve();
			await deferred;
		});

		const consulted = await runSubprocess({
			...consult("failed", { id, cwd, artifactsDir, sourceFile, sessionStorage: storage, models }),
			cleanupGraceMs: 500,
			onCleanupDeferred: completion => {
				deferred = completion;
			},
		});
		const removal = deferred;
		if (!removal) throw new Error("The consult's fork removal ended within its cleanup grace.");
		await Promise.race([
			forkRemovalAtDelete.promise,
			removal.then(() => {
				throw new Error("The consult's cleanup ended without deleting its fork.");
			}),
		]);
		const heldWhileRemoving = holdsReservation(registry, id, tokenOf(id));
		releaseForkRemoval.resolve();
		await removal;

		const reservation = registry.reserveLaunch(id);
		if (reservation !== undefined) registry.releaseLaunch(id, reservation);
		expect({
			exitCode: consulted.exitCode,
			heldWhileRemoving,
			heldAfterRemoval: holdsReservation(registry, id, tokenOf(id)),
			reservable: reservation !== undefined,
		}).toEqual({ exitCode: 1, heldWhileRemoving: true, heldAfterRemoval: false, reservable: true });
	}, 60_000);

	/**
	 * A chat server a worker's model registry finds through `models.yml` in the scratch agent dir, models and settings
	 * that resolve its model, and a pool that places every run on one real subagent worker; the test's teardown stops
	 * the server and the pool.
	 */
	async function onWorkerPool() {
		const server = new FakeChatServer();
		cleanups.add(() => server.stop());
		const modelsPath = await server.writeModelsYml(path.join(scratch, "home", ".omp", "agent"));
		const authStorage = createInMemoryAuthStorage();
		cleanups.add(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		cleanups.add(() => {
			setSubagentWorkerPoolForTests(undefined);
			pool.dispose();
		});
		const settings = Settings.isolated({
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"task.completionProbe": false,
			modelRoles: { default: FakeChatServer.MODEL },
		});
		return { server, pool, models: { authStorage, modelRegistry }, settings };
	}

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
		const { server, pool, models, settings } = await onWorkerPool();
		const running = runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models }),
			agent: { ...baseAgent, systemPrompt: server.marker, tools: ["read"] },
			task: server.holdTask,
			modelOverride: FakeChatServer.MODEL,
			settings,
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
		const { server, pool, models, settings } = await onWorkerPool();

		const result = await runSubprocess({
			...taskLaunch({ id, cwd, artifactsDir, models }),
			agent: { ...baseAgent, systemPrompt: server.marker, tools: ["read"] },
			task: "ping",
			modelOverride: FakeChatServer.MODEL,
			settings,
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
