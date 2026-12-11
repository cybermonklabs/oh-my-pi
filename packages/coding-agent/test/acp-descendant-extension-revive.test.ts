import { SQL } from "bun";
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAgentsApi, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

describe("ACP task descendants' extension agents API", () => {
	const workspace = useMockWorkspace("@omp-acp-descendant-revive-", "test/acp-descendant-extension-revive");

	it.each([
		["fresh", "file"],
		["reinitialized", "file"],
		["warm-revived", "file"],
		["fresh", "sql"],
	] as const)(
		"lets a %s task child (%s storage) revive and prompt its persisted children, but not its siblings or another ACP family's agents",
		async (transition, storageKind) => {
			// The process default stays file storage, so SQL-kept transcripts are found only through their sessions' storage.
			const sqlClient = storageKind === "sql" ? new SQL("sqlite::memory:") : undefined;
			const storage = sqlClient ? await SqlSessionStorage.create({ client: sqlClient }) : undefined;
			const previousStorage = defaultSessionStorage();
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const model = createMockModel({ handler: () => ({ content: ["done"] }) });
			const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
			const available = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
			const settings = quietWorkerSettings({
				"task.workerThreads": 0,
				"task.agentIdleTtlMs": 0,
				"task.maxRecursionDepth": 2,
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
			const roots: AgentSession[] = [];
			const connection = {
				sessionUpdate: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const acp = new AcpAgent(connection, async cwd => {
				const { session } = await createAgentSession({
					cwd,
					authStorage,
					modelRegistry,
					model,
					settings,
					agentId: `acp:descendant-root-${roots.length}`,
					sessionManager: SessionManager.create(cwd, workspace.join("sessions"), storage),
					toolNames: ["task"],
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
				});
				await session.sessionManager.ensureOnDisk();
				roots.push(session);
				return session;
			});

			const fileOf = (session: AgentSession): string => {
				const file = session.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a persisted test session");
				return file;
			};
			const agentsOf = (session: AgentSession): ExtensionAgentsApi => {
				const api = apis.get(fileOf(session));
				if (!api) throw new Error("The session's extension runtime did not start");
				return api;
			};
			const persistChild = async (parent: AgentSession) => {
				const manager = SessionManager.create(
					parent.sessionManager.getCwd(),
					fileOf(parent).slice(0, -6),
					parent.sessionManager.getStorage(),
				);
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected a persisted descendant transcript");
				try {
					manager.appendSessionInit({
						systemPrompt: ["Persisted descendant contract"],
						task: "Resume the saved work.",
						agent: "task",
						resolvedModel: "mock/mock-model",
						tools: [],
						spawns: "",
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

			try {
				setDefaultSessionStorage(new FileSessionStorage());
				const cwd = workspace.join("home", "work");
				await acp.newSession({ cwd, mcpServers: [] });
				await acp.newSession({ cwd, mcpServers: [] });
				const [root, foreignRoot] = roots;
				if (!root || !foreignRoot) throw new Error("Expected two concurrent ACP sessions");
				const task = root.getToolByName("task");
				if (!task) throw new Error("Expected the real SDK task tool");
				await task.execute("spawn-child", {
					agent: "task",
					name: "Child",
					task: "Report done.",
					solutionSpace: "One line.",
				});
				const registry = AgentRegistry.global();
				const childRef = registry.get("Child");
				if (!childRef?.session) throw new Error("The real task tool did not retain its child");
				let child = localSession(childRef.session);
				if (transition === "warm-revived") {
					await AgentLifecycleManager.global().park("Child");
					child = localSession(await AgentLifecycleManager.global().ensureLive("Child"));
				} else if (transition === "reinitialized") {
					await initializeExtensions(child, {
						reportSendError: (_action, error) => {
							throw error;
						},
						reportRuntimeError: error => {
							throw error.error;
						},
					});
				}

				const own = await persistChild(child);
				const sibling = await persistChild(root);
				const foreign = await persistChild(foreignRoot);
				await agentsOf(root).ensureLive(sibling.id, { parentSessionFile: fileOf(root) });
				await agentsOf(foreignRoot).ensureLive(foreign.id, { parentSessionFile: fileOf(foreignRoot) });
				const agents = agentsOf(child);
				expect(await agents.ensureLive(own.id, { parentSessionFile: fileOf(child) })).toMatchObject({
					id: own.id,
					status: "idle",
					sessionFile: own.file,
				});
				expect(registry.get(own.id)?.parentId).toBe("Child");
				await agents.prompt(own.id, "Continue this child's saved work.");
				const revived = registry.get(own.id)?.session;
				if (!revived) throw new Error("Expected the persisted grandchild to be live");
				expect(localSession(revived).messages).toContainEqual(
					expect.objectContaining({
						role: "user",
						content: expect.arrayContaining([{ type: "text", text: "Continue this child's saved work." }]),
					}),
				);
				// A child saved after the root's rescan is found only by the task child's own rescan.
				const late = await persistChild(child);
				expect(await agents.ensureLive(late.id, { parentSessionFile: fileOf(child) })).toMatchObject({
					id: late.id,
					status: "idle",
					sessionFile: late.file,
				});
				expect(registry.get(late.id)?.parentId).toBe("Child");
				// Transcripts live only where the sessions' storage keeps them.
				expect(await Bun.file(late.file).exists()).toBe(storage === undefined);
				for (const outside of [sibling, foreign]) {
					expect(agents.get(outside.id)).toBeUndefined();
					expect(agents.list().some(ref => ref.id === outside.id)).toBe(false);
					await expect(agents.ensureLive(outside.id)).rejects.toThrow(/not visible to this session/);
					await expect(agents.prompt(outside.id, "Do not deliver this.")).rejects.toThrow(
						/not visible to this session/,
					);
				}
			} finally {
				await AgentLifecycleManager.global().dispose();
				await acp.dispose();
				authStorage.close();
				setDefaultSessionStorage(previousStorage);
				await storage?.drain();
				await sqlClient?.end();
			}
		},
		60_000,
	);
});
