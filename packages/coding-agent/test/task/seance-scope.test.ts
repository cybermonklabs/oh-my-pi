/**
 * What a seance consult can reach beyond its source: neither the parent's context on a live reload, nor the live
 * agents of the process that hosts it through `agent://`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/context";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { seanceSourceArtifactsDir } from "@oh-my-pi/pi-coding-agent/task/seance-policy";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const MOCK_API_SOURCE = "seance-scope-test";
const TIMESTAMP = "2026-10-01T00:00:00.000Z";

beforeEach(() => {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(() => {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
});

describe("a seance consult's reach", () => {
	it("takes none of the parent's context files on a live reload (`/reload tree`)", async () => {
		using tempDir = TempDir.createSync("@omp-seance-reload-");
		const cwd = path.join(tempDir.path(), "project");
		const sourceFile = path.join(tempDir.path(), "sessions", "host.jsonl");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(
			sourceFile,
			`${[
				{ type: "session", version: CURRENT_SESSION_VERSION, id: "host", timestamp: TIMESTAMP, cwd },
				{
					type: "message",
					id: "host-message",
					parentId: null,
					timestamp: TIMESTAMP,
					message: { role: "user", content: "historical request", timestamp: 1 },
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const model = createMockModel({ id: "seance-reload", responses: [{ content: ["Initial answer"] }] });
		registerMockApi(MOCK_API_SOURCE);
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(modelRegistry, "getAvailableForProviders").mockReturnValue([model]);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([model]);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : undefined,
		);
		const previousAgentDir = getAgentDir();
		setAgentDir(path.join(tempDir.path(), "agent"));
		const agent = getBundledAgent("seance");
		if (!agent) throw new Error("Expected the bundled seance agent");
		const marker = "PARENT-CONTEXT-FILE-MARKER";
		const parentContextFile = { path: "/fixture/CLAUDE.md", content: marker };
		// The host's live main session, which a reload asks for its current context.
		AgentRegistry.global().register({
			id: "Main",
			displayName: "main",
			kind: "main",
			status: "running",
			session: {
				inheritableContext: async () => ({ rules: [], contextFiles: [parentContextFile], skills: [] }),
			} as unknown as AgentSession,
		});
		const id = "SeanceReload";
		try {
			const result = await runSubprocess({
				cwd,
				agent,
				task: "Consult the host session.",
				assignment: "Read the saved context and answer.",
				index: 0,
				id,
				settings: Settings.isolated({
					"task.agentIdleTtlMs": 0,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
				}),
				modelRegistry,
				authStorage,
				getApiKey: async () => "test-key",
				modelOverride: [`${model.provider}/${model.id}`],
				preparedSession: { fork: { sourceFile }, promptSuffix: () => "Consulting host." },
				artifactsDir: sourceFile.slice(0, -".jsonl".length),
				enableLsp: false,
				enableMCP: false,
				parentAgentId: "Main",
				// What every task spawn receives: the parent's lists.
				contextFiles: [parentContextFile],
				rules: [],
				skills: [],
			});
			expect(result.exitCode).toBe(0);
			const live = AgentRegistry.global().get(id)?.session as AgentSession | undefined;
			if (!live) throw new Error("Expected a kept-alive consult");
			// The fresh start already leaves the parent's file out, so only the reload can add it below.
			expect(live.systemPrompt.join("\n")).not.toContain(marker);
			expect(await live.reloadContext()).not.toBe("folded");
			expect(live.systemPrompt.join("\n")).not.toContain(marker);
		} finally {
			await AgentLifecycleManager.global()
				.release(id)
				.catch(() => false);
			authStorage.close();
			setAgentDir(previousAgentDir);
		}
	});

	it("reads through `agent://` only its source's outputs, never the live agents of its host", async () => {
		using tempDir = TempDir.createSync("@omp-seance-agent-scope-");
		const cwd = path.join(tempDir.path(), "project");
		await fs.mkdir(cwd, { recursive: true });
		const sourceFile = path.join(tempDir.path(), "sessions", "source.jsonl");
		const sourceArtifacts = sourceFile.slice(0, -".jsonl".length);
		await Bun.write(
			sourceFile,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "source", timestamp: TIMESTAMP, cwd })}\n`,
		);
		await Bun.write(path.join(sourceArtifacts, "SourceWorker.md"), "source worker output");
		// Live agents of the host process, unrelated to the source, each with a transcript.
		const said = (text: string) =>
			({
				messages: [
					{
						role: "assistant",
						content: [{ type: "text", text }],
						api: "mock",
						provider: "mock",
						model: "mock",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 1,
					},
				],
			}) as unknown as AgentSession;
		AgentRegistry.global().register({
			id: "Main",
			displayName: "main",
			kind: "main",
			status: "running",
			session: said("HOST-MAIN-TEXT"),
			sessionFile: path.join(tempDir.path(), "host.jsonl"),
		});
		AgentRegistry.global().register({
			id: "HostWorker",
			displayName: "task",
			kind: "sub",
			parentId: "Main",
			status: "running",
			session: said("HOST-WORKER-TEXT"),
			sessionFile: path.join(tempDir.path(), "host", "HostWorker.jsonl"),
		});
		const fork = await SessionManager.forkFrom(sourceFile, cwd, undefined, undefined, {
			seance: true,
			suppressBreadcrumb: true,
			sessionFile: path.join(tempDir.path(), "host", "Consult.jsonl"),
			resetInheritedCost: true,
		});
		try {
			const toolSession: ToolSession = {
				cwd,
				hasUI: false,
				getSessionFile: () => fork.getSessionFile() ?? null,
				getSessionSpawns: () => "",
				getArtifactsDir: () => fork.getArtifactsDir(),
				settings: Settings.isolated(),
				seanceSourceArtifactsDir: seanceSourceArtifactsDir(fork.getHeader()),
			};
			const context = sessionResolveContext(toolSession);
			const router = InternalUrlRouter.instance();
			// The source's own output resolves, so the refusals below are scope, not a broken read.
			expect((await router.resolve("agent://SourceWorker", context)).content).toContain("source worker output");
			// Without the consult's scope the host's agent is readable, so the refusal below is the scope.
			const unscoped = sessionResolveContext({ ...toolSession, seanceSourceArtifactsDir: undefined });
			expect((await router.resolve("agent://HostWorker", unscoped)).content).toContain("HOST-WORKER-TEXT");
			await expect(router.resolve("agent://HostWorker", context)).rejects.toThrow();
			await expect(router.resolve("agent://Main", context)).rejects.toThrow();
			// A miss names only the source's outputs, not the host's agents.
			const miss = await router.resolve("agent://NobodyAtAll", context).then(
				() => "",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(miss).not.toBe("");
			expect(miss).not.toContain("HostWorker");
			expect(miss).not.toContain("Main");
		} finally {
			await fork.close();
		}
	});
});
