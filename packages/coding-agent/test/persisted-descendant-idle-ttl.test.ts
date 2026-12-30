import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAgentsApi, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { type InitializeExtensionsOptions, initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "@oh-my-pi/pi-coding-agent/task/settings";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const TTL = 40;

const reporters: InitializeExtensionsOptions = {
	reportSendError: (_action, error) => {
		throw error;
	},
	reportRuntimeError: error => {
		throw new Error(error.error);
	},
};

describe("non-ACP persisted descendants' live idle TTL", () => {
	const workspace = useMockWorkspace("@omp-descendant-idle-ttl-", "test/persisted-descendant-idle-ttl");

	it.each(["cold-revived", "fresh-descendant", "warm-descendant", "reinitialized-descendant"] as const)(
		"resolves the current setting when a %s agent's actions cold-revive children",
		async transition => {
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const model = createMockModel({ handler: () => ({ content: ["done"] }) });
			const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
			const available = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
			const settings = quietWorkerSettings({
				"task.workerThreads": 0,
				"task.agentIdleTtlMs": TTL,
				"task.maxRecursionDepth": 3,
				"task.isolation.enabled": false,
				"task.enableLsp": false,
				"task.batch": false,
				"async.enabled": false,
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			});
			const apis = new Map<string, ExtensionAgentsApi>();
			const extensionPath = workspace.join("agents-extension.ts");
			const extension: PreparedExtension = {
				path: extensionPath,
				scope: "inline",
				resolvedPath: extensionPath,
				error: null,
				factory: api => {
					api.on("session_start", (_event, context) => {
						const file = context.sessionManager.getSessionFile();
						if (file) apis.set(file, api.agents);
					});
				},
			};
			const fileOf = (session: AgentSession): string => {
				const file = session.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a persisted test session");
				return file;
			};
			const agentsOf = (session: AgentSession): ExtensionAgentsApi => {
				const agents = apis.get(fileOf(session));
				if (!agents) throw new Error("The session's extension runtime did not start");
				return agents;
			};
			const persistChild = async (parent: AgentSession, canSpawn = false) => {
				const manager = SessionManager.create(parent.sessionManager.getCwd(), fileOf(parent).slice(0, -6));
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected a persisted descendant transcript");
				try {
					manager.appendSessionInit({
						systemPrompt: ["Persisted descendant contract"],
						task: "Resume the saved work.",
						agent: "task",
						resolvedModel: "mock/mock-model",
						tools: canSpawn ? ["task"] : [],
						spawns: canSpawn ? "*" : "",
					});
					manager.appendMessage({
						...createAssistantMessage("saved work"),
						provider: model.provider,
						model: model.id,
						api: model.api,
					});
				} finally {
					await manager.close();
				}
				return { id: path.basename(file, ".jsonl"), file };
			};

			let root: AgentSession | undefined;
			try {
				({ session: root } = await createAgentSession({
					cwd: workspace.join("home", "work"),
					authStorage,
					modelRegistry,
					model,
					settings,
					agentId: MAIN_AGENT_ID,
					sessionManager: SessionManager.create(workspace.join("home", "work"), workspace.join("sessions")),
					toolNames: [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					preloadedPreparedExtensions: [extension],
					preloadedCustomToolPaths: [],
					disableExtensionDiscovery: true,
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					skipPythonPreflight: true,
				}));
				await root.sessionManager.ensureOnDisk();
				await initializeExtensions(root, reporters);
				const lifecycle = AgentLifecycleManager.global();
				const registry = AgentRegistry.global();
				const factory = createPersistedSubagentReviverFactory({
					session: root,
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
				});
				// The same factory/live resolver pair main.ts installs, reused after the first revival.
				lifecycle.setPersistedSubagentReviverFactory(factory, () => cfgTaskAgentIdleTtlMs.get(settings));
				const primer = await persistChild(root);
				await agentsOf(root).ensureLive(primer.id, { parentSessionFile: fileOf(root) });
				cfgTaskAgentIdleTtlMs.override(settings, 0);
				const savedParent = await persistChild(root, true);
				await agentsOf(root).ensureLive(savedParent.id, { parentSessionFile: fileOf(root) });
				const revivedParent = localSession(registry.get(savedParent.id)?.session);
				let consumer = revivedParent;
				if (transition !== "cold-revived") {
					const task = revivedParent.getToolByName("task");
					if (!task) throw new Error("Expected the real task tool on the cold-revived parent");
					await task.execute("spawn-child", {
						agent: "task",
						name: "Child",
						task: "Report done.",
						solutionSpace: "One line.",
					});
					const child = registry.list().find(ref => ref.parentId === savedParent.id && ref.session);
					if (!child) throw new Error("The real task tool did not retain its child");
					consumer = localSession(child.session);
					if (transition === "warm-descendant") {
						await lifecycle.park(child.id);
						consumer = localSession(await lifecycle.ensureLive(child.id));
					} else if (transition === "reinitialized-descendant") {
						await initializeExtensions(consumer, reporters);
					}
				}

				const disabled = await persistChild(consumer);
				const raised = await persistChild(consumer);
				const timed = await persistChild(consumer);
				const agents = agentsOf(consumer);
				expect(await agents.ensureLive(disabled.id, { parentSessionFile: fileOf(consumer) })).toMatchObject({
					id: disabled.id,
					status: "idle",
				});
				cfgTaskAgentIdleTtlMs.override(settings, 60_000);
				// The preceding scan registered all three children; prompt must also cold-revive with the live TTL.
				await agents.prompt(raised.id, "Continue this child's saved work.");
				expect(localSession(registry.get(raised.id)?.session).messages).toContainEqual(
					expect.objectContaining({
						role: "user",
						content: expect.arrayContaining([{ type: "text", text: "Continue this child's saved work." }]),
					}),
				);
				cfgTaskAgentIdleTtlMs.override(settings, TTL);
				const parked = Promise.withResolvers<void>();
				const unsubscribe = registry.onChange(event => {
					if (event.ref.id === timed.id && event.type === "status_changed" && event.ref.status === "parked") {
						parked.resolve();
					}
				});
				try {
					await agents.ensureLive(timed.id);
					await untilAborted(AbortSignal.timeout(5_000), () => parked.promise);
				} finally {
					unsubscribe();
				}
				// These revivals preceded the timed one. A frozen initial TTL would have parked both by now.
				expect(registry.get(timed.id)).toMatchObject({ status: "parked", session: null });
				for (const saved of [disabled, raised]) {
					expect(registry.get(saved.id)).toMatchObject({ status: "idle", parentId: consumer.getAgentId() });
					expect(registry.get(saved.id)?.session).not.toBeNull();
				}
			} finally {
				await AgentLifecycleManager.global().dispose();
				await root?.dispose();
				authStorage.close();
			}
		},
		60_000,
	);
});
