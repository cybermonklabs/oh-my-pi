import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/context";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { PreparedSeanceSession } from "@oh-my-pi/pi-coding-agent/task/seance";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { prompt } from "@oh-my-pi/pi-utils";
import seanceAssignmentTemplate from "../../src/prompts/system/seance-assignment.md" with { type: "text" };
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("@omp-seance-artifact-lifecycle-", "test/seance-artifact-lifecycle", { irc: true });
const SOURCE_PROMPT = "host-only startup contract";

function preparedSession(sourceFile: string): PreparedSeanceSession {
	return {
		fork: { sourceFile },
		promptSuffix: model =>
			prompt.render(seanceAssignmentTemplate, { sourceSession: "host-session", model: model ?? "" }),
	};
}

function makeModelRegistry(authStorage: AuthStorage, model: MockModel): ModelRegistry {
	const registry = new ModelRegistry(authStorage, workspace.join("models.yml"));
	const available = registry.getAvailable.bind(registry);
	const find = registry.find.bind(registry);
	vi.spyOn(registry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
	vi.spyOn(registry, "find").mockImplementation((provider, id) =>
		provider === model.provider && id === model.id ? model : find(provider, id),
	);
	return registry;
}

async function sourceSession() {
	const cwd = workspace.join("home", "work");
	const sourceFile = workspace.join("sessions", "host.jsonl");
	const artifactsDir = sourceFile.slice(0, -".jsonl".length);
	const timestamp = "2026-10-01T00:00:00.000Z";
	const init = {
		type: "session_init",
		id: "host-init",
		parentId: null,
		timestamp,
		systemPrompt: [SOURCE_PROMPT],
		task: "host task",
		tools: ["read", "write", "task"],
		agent: "task",
		spawns: "*",
	};
	const laterInit = { ...init, id: "later-host-init", parentId: "host-message", systemPrompt: ["later host prompt"] };
	const entries = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "host-session", timestamp, cwd },
		init,
		{
			type: "message",
			id: "host-message",
			parentId: init.id,
			timestamp,
			message: { role: "user", content: "historical request", timestamp: 1 },
		},
		laterInit,
		{
			type: "message",
			id: "later-host-message",
			parentId: laterInit.id,
			timestamp,
			message: { role: "user", content: "later historical request", timestamp: 2 },
		},
	];
	const sourceText = `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
	await Bun.write(sourceFile, sourceText);
	return { cwd, sourceFile, artifactsDir, sourceText, inits: [init, laterInit] };
}

function revivalParent(cwd: string): AgentSession {
	return {
		sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "caller" },
		effectiveExtensionRoots: { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" },
		preparedExtensions: [],
		getSessionAgents: () => [],
	} as unknown as AgentSession;
}

async function waitForWake(session: AgentSession, eventBus: EventBus, id: string, messageId: string): Promise<void> {
	const settled = Promise.withResolvers<string>();
	const unsubscribe = eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
		if (!payload || typeof payload !== "object") return;
		const frame = payload as { id?: unknown; status?: unknown };
		if (frame.id === id && ["completed", "failed", "aborted"].includes(String(frame.status))) {
			settled.resolve(String(frame.status));
		}
	});
	try {
		expect(
			await session.deliverIrcMessage({
				id: messageId,
				from: "HistoricalReader",
				to: id,
				body: "Continue with the next follow-up.",
				ts: Date.now(),
			}),
		).toBe("woken");
		expect(await settled.promise).toBe("completed");
		await session.waitForIdle();
	} finally {
		unsubscribe();
	}
}

describe("seance artifact lifecycle", () => {
	it.each([true, false])(
		"preserves the result contract through fresh, warm, and cold turns (structured: %s)",
		async structured => {
			const source = await sourceSession();
			const id = structured ? "SeanceArtifactLifecycle" : "SeanceUnstructuredLifecycle";
			const answers = ["initial answer", "warm answer", "cold answer"];
			const mock = createMockModel({
				id: "seance-artifact-lifecycle",
				responses: answers.map(answer => ({
					content: structured ? [{ type: "toolCall", name: "yield", arguments: { data: { answer } } }] : [answer],
				})),
			});
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = makeModelRegistry(authStorage, mock);
			const settings = quietWorkerSettings({ "task.completionProbe": false, "todo.enabled": false });
			const eventBus = new EventBus();
			const agent = getBundledAgent("seance");
			if (!agent) throw new Error("Expected the bundled seance agent");
			let lifecycle = AgentLifecycleManager.global();
			try {
				const result = await runSubprocess({
					cwd: source.cwd,
					agent,
					task: "Consult the current host session.",
					assignment: "Read the saved context and submit a result.",
					index: 0,
					id,
					settings,
					modelRegistry,
					authStorage,
					getApiKey: async () => "test-key",
					modelOverride: [`${mock.provider}/${mock.id}`],
					preparedSession: preparedSession(source.sourceFile),
					artifactsDir: source.artifactsDir,
					outputSchema: structured ? {} : undefined,
					enableIrc: true,
					enableLsp: false,
					enableMCP: false,
					parentAgentId: "Main",
					eventBus,
				});
				expect(result.exitCode).toBe(0);
				const publishedPath = path.join(source.artifactsDir, `${id}.md`);
				expect(result.outputPath).toBe(publishedPath);
				expect(AgentRegistry.global().get(id)?.history?.outputPath).toBe(publishedPath);
				expect(await Bun.file(publishedPath).text()).toContain(answers[0]!);

				const live = localSession(AgentRegistry.global().get(id)?.session);
				expect(live.getActiveToolNames().includes("yield")).toBe(structured);
				// Actual prompt recording sees only this consult's init, never either unrestricted source init.
				const sourceInits = live.sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "source_session_init");
				expect(sourceInits.map(entry => (entry.type === "custom" ? entry.data : undefined))).toEqual(source.inits);
				const ownInits = live.sessionManager.getEntries().filter(entry => entry.type === "session_init");
				expect(ownInits.length).toBeGreaterThan(0);
				for (const init of ownInits) {
					expect(init).toMatchObject({ agent: "seance", restrictToolNames: true, spawns: "" });
					if (init.type === "session_init") expect(init.systemPrompt).not.toContain(SOURCE_PROMPT);
				}
				await waitForWake(live, eventBus, id, "warm-follow-up");
				// Peer-only unstructured follow-ups do not replace the original report; yields do.
				expect(await Bun.file(publishedPath).text()).toContain(structured ? answers[1]! : answers[0]!);

				await lifecycle.park(id);
				AgentLifecycleManager.resetGlobalForTests();
				lifecycle = AgentLifecycleManager.global();
				lifecycle.setPersistedSubagentReviverFactory(
					createPersistedSubagentReviverFactory({
						session: revivalParent(source.cwd),
						authStorage,
						modelRegistry,
						settings,
						enableLsp: false,
						eventBus,
					}),
					() => 0,
				);
				const cold = localSession(await lifecycle.ensureLive(id));
				expect(cold.getActiveToolNames().includes("yield")).toBe(structured);
				expect(cold.getActiveToolNames().toSorted()).toEqual(
					structured ? ["glob", "grep", "read", "yield"] : ["glob", "grep", "read"],
				);
				await waitForWake(cold, eventBus, id, "cold-follow-up");
				expect(await Bun.file(publishedPath).text()).toContain(structured ? answers[2]! : answers[0]!);
				expect(await fs.readFile(source.sourceFile, "utf8")).toBe(source.sourceText);
			} finally {
				await AgentLifecycleManager.global().release(id);
				authStorage.close();
			}
		},
		30_000,
	);

	it("allocates past source spills and reads inherited local URLs only from the source, not another session", async () => {
		const source = await sourceSession();
		for (let id = 0; id < 5; id++) {
			await Bun.write(path.join(source.artifactsDir, "local", `${id}.log`), `source spill ${id}`);
		}
		const otherFile = workspace.join("other", "other.jsonl");
		const otherArtifacts = otherFile.slice(0, -".jsonl".length);
		await Bun.write(path.join(otherArtifacts, "local", "2.log"), "other session spill 2");
		await Bun.write(path.join(otherArtifacts, "local", "9.log"), "other session only");
		AgentRegistry.global().register({
			id: "OtherSession",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: otherFile,
			status: "parked",
		});
		const forkFile = path.join(source.artifactsDir, "SeanceSpills.jsonl");
		const fork = await SessionManager.forkFrom(source.sourceFile, source.cwd, undefined, undefined, {
			seance: true,
			suppressBreadcrumb: true,
			sessionFile: forkFile,
			resetInheritedCost: true,
		});
		try {
			expect(await fork.saveArtifact("seance output")).toBe("5");
			const context = sessionResolveContext({
				cwd: source.cwd,
				hasUI: false,
				getSessionFile: () => fork.getSessionFile() ?? null,
				getSessionSpawns: () => "",
				getArtifactsDir: () => fork.getArtifactsDir(),
				settings: quietWorkerSettings(),
				seanceSourceArtifactsDir: fork.getSeanceSourceArtifactsDir() ?? undefined,
				seanceSourceLocalRoot: fork.getSeanceSourceLocalRoot() ?? undefined,
			} as ToolSession);
			const router = InternalUrlRouter.instance();
			expect((await router.resolve("local://2.log", context)).content).toBe("source spill 2");
			expect((await router.resolve("local://5.log", context)).content).toBe("seance output");
			expect(await router.locate("local://2.log", context)).toBe(path.join(source.artifactsDir, "local", "2.log"));
			await expect(router.resolve("local://9.log", context)).rejects.toThrow("Local file not found");
			// A create/write path never targets the source, even when that source file exists.
			expect(await router.locate("local://2.log", context, { create: true })).toBe(
				path.join(forkFile.slice(0, -".jsonl".length), "local", "2.log"),
			);
			expect(await Bun.file(path.join(source.artifactsDir, "local", "2.log")).text()).toBe("source spill 2");
		} finally {
			await fork.close();
		}
	});

	it("leaves only each consult's transcript and result beside the host's original artifacts on repeated consultation", async () => {
		const source = await sourceSession();
		await Bun.write(path.join(source.artifactsDir, "local", "0.log"), "host spill bytes");
		const ids = ["SeanceRepeatOne", "SeanceRepeatTwo"];
		const mock = createMockModel({
			id: "seance-repeat",
			responses: ids.map(answer => ({
				content: [{ type: "toolCall", name: "yield", arguments: { data: { answer } } }],
			})),
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = makeModelRegistry(authStorage, mock);
		const agent = getBundledAgent("seance");
		if (!agent) throw new Error("Expected the bundled seance agent");
		try {
			for (const id of ids) {
				const result = await runSubprocess({
					cwd: source.cwd,
					agent,
					task: "Consult the current host session.",
					index: 0,
					id,
					settings: quietWorkerSettings({ "task.completionProbe": false }),
					modelRegistry,
					authStorage,
					getApiKey: async () => "test-key",
					modelOverride: [`${mock.provider}/${mock.id}`],
					preparedSession: preparedSession(source.sourceFile),
					artifactsDir: source.artifactsDir,
					outputSchema: {},
					enableLsp: false,
					enableMCP: false,
					parentAgentId: "Main",
				});
				expect(result.exitCode).toBe(0);
			}
			const files = await Array.fromAsync(
				new Bun.Glob("**/*").scan({ cwd: source.artifactsDir, onlyFiles: true }),
				file => file.replaceAll("\\", "/"),
			);
			expect(files.toSorted()).toEqual([
				"SeanceRepeatOne.json",
				"SeanceRepeatOne.jsonl",
				"SeanceRepeatOne.md",
				"SeanceRepeatTwo.json",
				"SeanceRepeatTwo.jsonl",
				"SeanceRepeatTwo.md",
				"local/0.log",
			]);
			expect(await fs.readFile(source.sourceFile, "utf8")).toBe(source.sourceText);
		} finally {
			for (const id of ids) await AgentLifecycleManager.global().release(id);
			authStorage.close();
		}
	});
});
