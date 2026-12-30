import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionAgentsApi, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

describe("the agents API of an ACP session's extensions", () => {
	const workspace = useMockWorkspace("@omp-acp-extension-agents-", "test/acp-extension-agents");

	it("wakes an agent this process ran, and says why it cannot wake one from an earlier process", async () => {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ handler: () => ({ content: ["done"] }) });
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
		const settings = quietWorkerSettings({
			"task.workerThreads": 0,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			"todo.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		});
		const apis = new Map<string, ExtensionAgentsApi>();
		const extensionPath = workspace.join("agents-extension.ts");
		const extension: PreparedExtension = {
			path: extensionPath,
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
				agentId: `acp:root-${roots.length}`,
				sessionManager: SessionManager.create(cwd, workspace.join("sessions")),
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

		try {
			const cwd = workspace.join("home", "work");
			await acp.newSession({ cwd, mcpServers: [] });
			await acp.newSession({ cwd, mcpServers: [] });
			const [root, otherRoot] = roots;
			if (!root || !otherRoot) throw new Error("Expected two concurrent ACP sessions");

			await root.getToolByName("task")!.execute("spawn-child", {
				context: "Report to the parent.",
				tasks: [{ agent: "task", name: "Child", task: "Report done." }],
			});
			await root.asyncJobManager?.waitForAll();
			await AgentLifecycleManager.global().park("Child");
			expect(agentsOf(root).get("Child")).toMatchObject({ status: "parked" });
			await agentsOf(root).prompt("Child", "Go on with the report.");
			expect(localSession(AgentRegistry.global().get("Child")?.session).messages).toContainEqual(
				expect.objectContaining({
					role: "user",
					content: expect.arrayContaining([{ type: "text", text: "Go on with the report." }]),
				}),
			);

			const earlier = SessionManager.create(cwd, fileOf(root).slice(0, -6));
			const earlierFile = earlier.getSessionFile();
			if (!earlierFile) throw new Error("Expected a persisted descendant transcript");
			earlier.appendSessionInit({
				systemPrompt: ["Persisted descendant contract"],
				task: "Resume the saved work.",
				agent: "task",
				resolvedModel: "mock/mock-model",
				tools: [],
				spawns: "",
			});
			earlier.appendMessage({
				...createAssistantMessage("saved work"),
				provider: model.provider,
				model: model.id,
				api: model.api,
			});
			await earlier.close();
			const earlierId = path.basename(earlierFile, ".jsonl");
			await expect(agentsOf(root).ensureLive(earlierId, { parentSessionFile: fileOf(root) })).rejects.toThrow(
				/is parked and cannot be revived \(no reviver registered\)\. Its transcript remains readable at history:/,
			);
			await expect(agentsOf(root).prompt(earlierId, "Go on.")).rejects.toThrow(/no reviver registered/);
			expect(agentsOf(root).get(earlierId)).toMatchObject({ status: "parked", sessionFile: earlierFile });

			for (const id of ["Child", earlierId]) {
				expect(agentsOf(otherRoot).get(id)).toBeUndefined();
				expect(
					agentsOf(otherRoot)
						.list()
						.some(ref => ref.id === id),
				).toBe(false);
				await expect(agentsOf(otherRoot).ensureLive(id)).rejects.toThrow(/not visible to this session/);
				await expect(agentsOf(otherRoot).prompt(id, "Do not deliver this.")).rejects.toThrow(
					/not visible to this session/,
				);
			}
		} finally {
			await AgentLifecycleManager.global().dispose();
			await acp.dispose();
			authStorage.close();
		}
	}, 60_000);
});
