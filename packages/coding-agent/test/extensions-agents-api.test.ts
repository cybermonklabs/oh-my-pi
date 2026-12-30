import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAgentsApi } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgentsModule from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const cleanups: Array<() => unknown> = [];

async function loadAgentsApi(
	cwd: string,
	agentId: string = MAIN_AGENT_ID,
	sessionFile?: string | (() => string),
): Promise<ExtensionAgentsApi> {
	let agents: ExtensionAgentsApi | undefined;
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		api => {
			agents = api.agents;
		},
		cwd,
		new EventBus(),
		runtime,
	);
	const authStorage = await AuthStorage.create(":memory:");
	cleanups.push(() => authStorage.close());
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(authStorage),
	);

	await initializeExtensions(
		{
			extensionRunner: runner,
			getAgentId: () => agentId,
			sessionManager: {
				getSessionFile: () => (typeof sessionFile === "function" ? sessionFile() : sessionFile),
				getStorage: () => defaultSessionStorage(),
			},
			discoverStartupSkillPaths: async () => {},
		} as unknown as AgentSession,
		{
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw error.error;
			},
		},
	);
	if (!agents) throw new Error("Extension factory did not receive api.agents");
	return agents;
}

function sessionStub(
	options: { onPrompt?: (text: string, deliverAs: "steer" | "followUp") => void } = {},
): AgentSession {
	return {
		dispose: async () => {},
		prompt: async (text: string, promptOptions: { streamingBehavior: "steer" | "followUp" }) => {
			options.onPrompt?.(text, promptOptions.streamingBehavior);
		},
	} as unknown as AgentSession;
}

function persistedWorkerTranscript(): string {
	return [
		JSON.stringify({ type: "session", id: "session", parentId: null, timestamp: "2026-08-24T00:00:00.000Z" }),
		JSON.stringify({
			type: "session_init",
			id: "init",
			parentId: "session",
			timestamp: "2026-08-24T00:00:01.000Z",
			agent: "task",
			task: "persisted task",
		}),
	].join("\n");
}

describe("ExtensionAPI agents", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("agents.list exposes registry refs and ensureLive revives a parked agent", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-");
		const agents = await loadAgentsApi(tempDir.path());
		const registry = AgentRegistry.global();
		const sessionFile = path.join(tempDir.path(), "Worker1.jsonl");
		await Bun.write(sessionFile, "");
		const revived = sessionStub();
		registry.register({
			id: "Worker1",
			displayName: "Worker 1",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("Worker1", { idleTtlMs: 0, revive: async () => revived });

		expect(agents.list()).toEqual([{ id: "Worker1", status: "parked", kind: "sub", sessionFile }]);
		expect(agents.get("Worker1")).toEqual({ id: "Worker1", status: "parked", kind: "sub", sessionFile });

		expect(await agents.ensureLive("Worker1")).toEqual({ id: "Worker1", status: "idle", kind: "sub", sessionFile });
		expect(registry.get("Worker1")?.status).toBe("idle");
	});

	it("ensureLive rescans a parent transcript when its registry ref is absent", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-");
		const parentSessionFile = path.join(tempDir.path(), "main.jsonl");
		const agents = await loadAgentsApi(tempDir.path(), MAIN_AGENT_ID, parentSessionFile);
		const sessionFile = path.join(tempDir.path(), "main", "Rescanned.jsonl");
		await Bun.write(parentSessionFile, "");
		await Bun.write(sessionFile, `${persistedWorkerTranscript()}\n`);
		const revived = sessionStub();
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => {
				return ref.id === "Rescanned" ? async () => revived : undefined;
			},
			() => 0,
		);

		expect(await agents.ensureLive("Rescanned", { parentSessionFile })).toEqual({
			id: "Rescanned",
			status: "idle",
			kind: "sub",
			sessionFile,
		});
		expect(AgentRegistry.global().get("Rescanned")?.status).toBe("idle");
	});

	it("prompt delivers a follow-up turn to a revived agent", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-");
		const agents = await loadAgentsApi(tempDir.path());
		const registry = AgentRegistry.global();
		const sessionFile = path.join(tempDir.path(), "Worker2.jsonl");
		await Bun.write(sessionFile, "");
		let delivered: { text: string; deliverAs: "steer" | "followUp" } | undefined;
		const revived = sessionStub({
			onPrompt: (text, deliverAs) => {
				delivered = { text, deliverAs };
			},
		});
		registry.register({
			id: "Worker2",
			displayName: "Worker 2",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("Worker2", { idleTtlMs: 0, revive: async () => revived });

		await agents.prompt("Worker2", "continue from the saved transcript", { deliverAs: "followUp" });

		expect(delivered).toEqual({ text: "continue from the saved transcript", deliverAs: "followUp" });
		expect(registry.get("Worker2")?.status).toBe("idle");
	});

	it("scopes agents.list/get/ensureLive/prompt to the calling session's own family", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-scope-");
		const cwd = tempDir.path();
		const agentsA = await loadAgentsApi(cwd, "AcpSessionA");
		const agentsB = await loadAgentsApi(cwd, "AcpSessionB");
		const registry = AgentRegistry.global();

		const fileA = path.join(cwd, "ChildA.jsonl");
		const fileB = path.join(cwd, "ChildB.jsonl");
		await Bun.write(fileA, "");
		await Bun.write(fileB, "");
		registry.register({
			id: "ChildA",
			displayName: "Child A",
			kind: "sub",
			parentId: "AcpSessionA",
			session: null,
			sessionFile: fileA,
			status: "parked",
		});
		registry.register({
			id: "ChildB",
			displayName: "Child B",
			kind: "sub",
			parentId: "AcpSessionB",
			session: null,
			sessionFile: fileB,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("ChildA", { idleTtlMs: 0, revive: async () => sessionStub() });
		AgentLifecycleManager.global().adopt("ChildB", { idleTtlMs: 0, revive: async () => sessionStub() });

		expect(agentsA.list().map(ref => ref.id)).toEqual(["ChildA"]);
		expect(agentsB.list().map(ref => ref.id)).toEqual(["ChildB"]);
		expect(agentsA.get("ChildA")).toBeDefined();
		expect(agentsA.get("ChildB")).toBeUndefined();
		expect(agentsB.get("ChildA")).toBeUndefined();

		await expect(agentsA.ensureLive("ChildB")).rejects.toThrow(/not visible to this session/);
		await expect(agentsA.prompt("ChildB", "hi")).rejects.toThrow(/not visible to this session/);
		await expect(agentsB.ensureLive("ChildA")).rejects.toThrow(/not visible to this session/);

		expect(await agentsA.ensureLive("ChildA")).toMatchObject({ id: "ChildA", status: "idle" });
	});

	it("refuses ensureLive's rescan when parentSessionFile belongs to another session, keeping the foreign agent invisible", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-foreign-scan-");
		const cwd = tempDir.path();
		const parentFileA = path.join(cwd, "mainA.jsonl");
		const parentFileB = path.join(cwd, "mainB.jsonl");
		const childFileB = path.join(cwd, "mainB", "Secret.jsonl");
		await Bun.write(parentFileA, "");
		await Bun.write(parentFileB, "");
		await Bun.write(childFileB, `${persistedWorkerTranscript()}\n`);
		// A's own transcript is parentFileA; it never owns parentFileB.
		const agentsA = await loadAgentsApi(cwd, "AcpSessionA", parentFileA);
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);

		await expect(agentsA.ensureLive("Secret", { parentSessionFile: parentFileB })).rejects.toThrow(
			/not visible to this session/,
		);

		expect(AgentRegistry.global().get("Secret")).toBeUndefined();
		expect(agentsA.list()).toEqual([]);
	});

	it("ensureLive's rescan follows a session transition to the new transcript, refusing the stale one", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-transition-");
		const cwd = tempDir.path();
		const oldSessionFile = path.join(cwd, "before.jsonl");
		const oldChildFile = path.join(cwd, "before", "OldChild.jsonl");
		const newSessionFile = path.join(cwd, "after.jsonl");
		const newChildFile = path.join(cwd, "after", "NewChild.jsonl");
		await Bun.write(oldSessionFile, "");
		await Bun.write(oldChildFile, `${persistedWorkerTranscript()}\n`);
		await Bun.write(newSessionFile, "");
		await Bun.write(newChildFile, `${persistedWorkerTranscript()}\n`);
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);

		// As with `/new` or `ctx.switchSession()`, the transcript changes while the
		// extension actions stay installed.
		let currentSessionFile = oldSessionFile;
		const agents = await loadAgentsApi(cwd, MAIN_AGENT_ID, () => currentSessionFile);

		currentSessionFile = newSessionFile;

		expect(await agents.ensureLive("NewChild", { parentSessionFile: newSessionFile })).toMatchObject({
			id: "NewChild",
			status: "idle",
			sessionFile: newChildFile,
		});

		await expect(agents.ensureLive("OldChild", { parentSessionFile: oldSessionFile })).rejects.toThrow(
			/not visible to this session/,
		);
		expect(AgentRegistry.global().get("OldChild")).toBeUndefined();
	});

	it("refuses a rescan whose session transitioned WHILE it was in flight, not just one started against a stale transcript", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-midscan-transition-");
		const cwd = tempDir.path();
		const oldSessionFile = path.join(cwd, "before.jsonl");
		const oldChildFile = path.join(cwd, "before", "OldChild.jsonl");
		const newSessionFile = path.join(cwd, "after.jsonl");
		await Bun.write(oldSessionFile, "");
		await Bun.write(oldChildFile, `${persistedWorkerTranscript()}\n`);
		await Bun.write(newSessionFile, "");
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);

		let currentSessionFile = oldSessionFile;
		const agents = await loadAgentsApi(cwd, MAIN_AGENT_ID, () => currentSessionFile);

		// The transcript changes in the same tick as the call, so before any of the
		// scan's filesystem reads settles.
		const ensureLivePromise = agents.ensureLive("OldChild", { parentSessionFile: oldSessionFile });
		currentSessionFile = newSessionFile;

		await expect(ensureLivePromise).rejects.toThrow(/not visible to this session/);
		expect(AgentRegistry.global().get("OldChild")).toBeUndefined();
	});

	it("keeps three live same-named transcript generations distinct and resolves the current one", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-stale-samename-");
		const cwd = tempDir.path();
		const oldSessionFile = path.join(cwd, "before.jsonl");
		const oldChildFile = path.join(cwd, "before", "Worker.jsonl");
		const newSessionFile = path.join(cwd, "after.jsonl");
		const newChildFile = path.join(cwd, "after", "Worker.jsonl");
		const thirdSessionFile = path.join(cwd, "latest.jsonl");
		const thirdChildFile = path.join(cwd, "latest", "Worker.jsonl");
		await Bun.write(oldSessionFile, "");
		await Bun.write(oldChildFile, `${persistedWorkerTranscript()}\n`);
		await Bun.write(newSessionFile, "");
		await Bun.write(newChildFile, `${persistedWorkerTranscript()}\n`);
		await Bun.write(thirdSessionFile, "");
		await Bun.write(thirdChildFile, `${persistedWorkerTranscript()}\n`);
		const deliveries: Array<{ sessionFile: string | null; text: string }> = [];
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => async () =>
				sessionStub({
					onPrompt: text => deliveries.push({ sessionFile: ref.sessionFile, text }),
				}),
			() => 0,
		);

		let currentSessionFile = oldSessionFile;
		const agents = await loadAgentsApi(cwd, MAIN_AGENT_ID, () => currentSessionFile);

		const oldRevived = await agents.ensureLive("Worker", { parentSessionFile: oldSessionFile });
		expect(oldRevived).toMatchObject({ id: "Worker", status: "idle", sessionFile: oldChildFile });

		currentSessionFile = newSessionFile;
		const scanSpy = vi.spyOn(persistedAgentsModule, "registerPersistedSubagents");

		const newRevived = await agents.ensureLive("Worker", { parentSessionFile: newSessionFile });
		expect(newRevived.sessionFile).toBe(newChildFile);
		expect(newRevived.status).toBe("idle");
		expect(newRevived.id).toBe(`${MAIN_AGENT_ID}/Worker`);
		expect(await agents.ensureLive("Worker", { parentSessionFile: newSessionFile })).toEqual(newRevived);
		expect(scanSpy).toHaveBeenCalledTimes(1);

		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(oldChildFile);
		expect(AgentRegistry.global().get(newRevived.id)?.sessionFile).toBe(newChildFile);

		const registry = AgentRegistry.global();
		const oldRef = registry.get(oldRevived.id);
		const secondRef = registry.get(newRevived.id);
		const oldSession = oldRef?.session;
		const secondSession = secondRef?.session;
		// Bun replaces asymmetric-matched properties, so match snapshots rather than live refs.
		expect({ status: oldRef?.status, session: oldSession }).toMatchObject({
			status: "idle",
			session: expect.any(Object),
		});
		expect({ status: secondRef?.status, session: secondSession }).toMatchObject({
			status: "idle",
			session: expect.any(Object),
		});
		expect(oldSession).not.toBeNull();
		expect(secondSession).not.toBeNull();
		currentSessionFile = thirdSessionFile;

		const thirdRevived = await agents.ensureLive("Worker", { parentSessionFile: thirdSessionFile });
		expect(thirdRevived).toMatchObject({ status: "idle", sessionFile: thirdChildFile });
		expect(new Set([oldRevived.id, newRevived.id, thirdRevived.id]).size).toBe(3);
		expect(agents.list()).toHaveLength(3);
		expect(agents.list()).toEqual(expect.arrayContaining([oldRevived, newRevived, thirdRevived]));
		expect(registry.get(oldRevived.id)).toBe(oldRef);
		expect(registry.get(newRevived.id)).toBe(secondRef);
		expect(registry.get(oldRevived.id)?.session).toBe(oldSession);
		expect(registry.get(newRevived.id)?.session).toBe(secondSession);

		expect(agents.get("Worker")).toEqual(thirdRevived);
		expect(await agents.ensureLive("Worker")).toEqual(thirdRevived);
		expect(await agents.ensureLive("Worker", { parentSessionFile: thirdSessionFile })).toEqual(thirdRevived);
		expect(scanSpy).toHaveBeenCalledTimes(2);
		await agents.prompt("Worker", "continue the latest generation");
		expect(deliveries).toEqual([{ sessionFile: thirdChildFile, text: "continue the latest generation" }]);

		for (const [file, ref] of [
			[oldSessionFile, oldRevived],
			[newSessionFile, newRevived],
			[thirdSessionFile, thirdRevived],
		] as const) {
			currentSessionFile = file;
			expect(agents.get("Worker")).toEqual(ref);
			expect(await agents.ensureLive("Worker", { parentSessionFile: file })).toEqual(ref);
		}
		expect(scanSpy).toHaveBeenCalledTimes(2);
	});

	it("get, prompt, and option-less ensureLive resolve to the current-transcript agent, not a stale same-named sibling", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-get-prompt-current-");
		const cwd = tempDir.path();
		const oldSessionFile = path.join(cwd, "before.jsonl");
		const oldChildFile = path.join(cwd, "before", "Worker.jsonl");
		const newSessionFile = path.join(cwd, "after.jsonl");
		const newChildFile = path.join(cwd, "after", "Worker.jsonl");
		await Bun.write(oldSessionFile, "");
		await Bun.write(oldChildFile, `${persistedWorkerTranscript()}\n`);
		await Bun.write(newSessionFile, "");
		await Bun.write(newChildFile, `${persistedWorkerTranscript()}\n`);
		const prompts: Record<"old" | "new", string[]> = { old: [], new: [] };
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => {
				const label = ref.sessionFile === oldChildFile ? "old" : "new";
				return async () => sessionStub({ onPrompt: text => prompts[label].push(text) });
			},
			() => 0,
		);

		let currentSessionFile = oldSessionFile;
		const agents = await loadAgentsApi(cwd, MAIN_AGENT_ID, () => currentSessionFile);

		const oldRevived = await agents.ensureLive("Worker", { parentSessionFile: oldSessionFile });
		expect(oldRevived).toMatchObject({ id: "Worker", sessionFile: oldChildFile });

		currentSessionFile = newSessionFile;
		const newRevived = await agents.ensureLive("Worker", { parentSessionFile: newSessionFile });
		expect(newRevived.sessionFile).toBe(newChildFile);
		expect(newRevived.id).not.toBe(oldRevived.id);

		// The agent of the earlier transcript still holds the bare id "Worker".
		expect(agents.get("Worker")).toMatchObject({ id: newRevived.id, sessionFile: newChildFile });

		await agents.prompt("Worker", "hello current transcript");
		expect(prompts.new).toEqual(["hello current transcript"]);
		expect(prompts.old).toEqual([]);

		expect(await agents.ensureLive("Worker")).toMatchObject({ id: newRevived.id, sessionFile: newChildFile });
	});

	it.each(["after", "during"] as const)(
		"keeps one agent for a transcript that a roster scan meets, started %s the extension's own scan",
		async start => {
			using tempDir = TempDir.createSync("@omp-extension-agents-roster-");
			const cwd = tempDir.path();
			const oldSessionFile = path.join(cwd, "before.jsonl");
			const oldChildFile = path.join(cwd, "before", "Worker.jsonl");
			const newSessionFile = path.join(cwd, "after.jsonl");
			const newChildFile = path.join(cwd, "after", "Worker.jsonl");
			await Bun.write(oldSessionFile, "");
			await Bun.write(oldChildFile, `${persistedWorkerTranscript()}\n`);
			await Bun.write(newSessionFile, "");
			await Bun.write(newChildFile, `${persistedWorkerTranscript()}\n`);
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
				async () => async () => sessionStub(),
				() => 0,
			);
			let currentSessionFile = oldSessionFile;
			const agents = await loadAgentsApi(cwd, MAIN_AGENT_ID, () => currentSessionFile);
			await agents.ensureLive("Worker", { parentSessionFile: oldSessionFile });
			await AgentLifecycleManager.global().park("Worker");
			currentSessionFile = newSessionFile;

			const registry = AgentRegistry.global();
			const rosterScan = () => persistedAgentsModule.registerPersistedSubagents(registry, newSessionFile);
			const during = start === "during" ? rosterScan() : undefined;
			const woken = await agents.ensureLive("Worker", { parentSessionFile: newSessionFile });
			await during;
			await rosterScan();

			expect(woken).toMatchObject({ status: "idle", sessionFile: newChildFile });
			expect(registry.list().filter(ref => ref.sessionFile === newChildFile)).toHaveLength(1);
			expect(agents.get("Worker")).toEqual(woken);
			expect(registry.get(woken.id)?.session).not.toBeNull();
		},
	);

	it("resolves a bare persisted id that collides with an unrelated session's same-named agent", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-collision-");
		const cwd = tempDir.path();
		const parentFileA = path.join(cwd, "mainA.jsonl");
		const childFileA = path.join(cwd, "mainA", "Worker.jsonl");
		const parentFileB = path.join(cwd, "mainB.jsonl");
		const childFileB = path.join(cwd, "mainB", "Worker.jsonl");
		await Bun.write(parentFileA, "");
		await Bun.write(childFileA, `${persistedWorkerTranscript()}\n`);
		await Bun.write(parentFileB, "");
		await Bun.write(childFileB, `${persistedWorkerTranscript()}\n`);
		const agentsA = await loadAgentsApi(cwd, "AcpSessionA", parentFileA);
		const agentsB = await loadAgentsApi(cwd, "AcpSessionB", parentFileB);
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);

		const revivedA = await agentsA.ensureLive("Worker", { parentSessionFile: parentFileA });
		expect(revivedA).toEqual({ id: "Worker", status: "idle", kind: "sub", sessionFile: childFileA });

		// The registry is one map for the process, but a subagent's name is unique
		// only within its own session's tree.
		const revivedB = await agentsB.ensureLive("Worker", { parentSessionFile: parentFileB });
		expect(revivedB.sessionFile).toBe(childFileB);
		expect(revivedB.id).not.toBe(revivedA.id);
		expect(revivedB.status).toBe("idle");

		expect(agentsA.get("Worker")).toMatchObject({ sessionFile: childFileA });
		expect(agentsB.get("Worker")).toMatchObject({ sessionFile: childFileB });
		expect(agentsA.list().map(ref => ref.sessionFile)).toEqual([childFileA]);
		expect(agentsB.list().map(ref => ref.sessionFile)).toEqual([childFileB]);
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childFileA);
	});

	it("does not rescan the persisted tree once a collision-qualified agent already resolves in scope", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-collision-rescan-");
		const cwd = tempDir.path();
		const parentFileA = path.join(cwd, "mainA.jsonl");
		const childFileA = path.join(cwd, "mainA", "Worker.jsonl");
		const parentFileB = path.join(cwd, "mainB.jsonl");
		const childFileB = path.join(cwd, "mainB", "Worker.jsonl");
		await Bun.write(parentFileA, "");
		await Bun.write(childFileA, `${persistedWorkerTranscript()}\n`);
		await Bun.write(parentFileB, "");
		await Bun.write(childFileB, `${persistedWorkerTranscript()}\n`);
		const agentsA = await loadAgentsApi(cwd, "AcpSessionA", parentFileA);
		const agentsB = await loadAgentsApi(cwd, "AcpSessionB", parentFileB);
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);
		await agentsA.ensureLive("Worker", { parentSessionFile: parentFileA });
		const scanSpy = vi.spyOn(persistedAgentsModule, "registerPersistedSubagents");

		// A rescan reads every transcript under B's tree, so a repeated call must
		// find the qualified id without one.
		const first = await agentsB.ensureLive("Worker", { parentSessionFile: parentFileB });
		const second = await agentsB.ensureLive("Worker", { parentSessionFile: parentFileB });
		expect(second).toEqual(first);
		expect(second.sessionFile).toBe(childFileB);
		expect(scanSpy).toHaveBeenCalledTimes(1);
	});

	it("resolves a nested persisted id through a collision-qualified parent chain", async () => {
		using tempDir = TempDir.createSync("@omp-extension-agents-nested-collision-");
		const cwd = tempDir.path();
		const parentFileA = path.join(cwd, "mainA.jsonl");
		const parentAgentFileA = path.join(cwd, "mainA", "Parent.jsonl");
		const childFileA = path.join(cwd, "mainA", "Parent", "Child.jsonl");
		const parentFileB = path.join(cwd, "mainB.jsonl");
		const parentAgentFileB = path.join(cwd, "mainB", "Parent.jsonl");
		const childFileB = path.join(cwd, "mainB", "Parent", "Child.jsonl");
		await Bun.write(parentFileA, "");
		await Bun.write(parentAgentFileA, `${persistedWorkerTranscript()}\n`);
		await Bun.write(childFileA, `${persistedWorkerTranscript()}\n`);
		await Bun.write(parentFileB, "");
		await Bun.write(parentAgentFileB, `${persistedWorkerTranscript()}\n`);
		await Bun.write(childFileB, `${persistedWorkerTranscript()}\n`);
		const agentsA = await loadAgentsApi(cwd, "AcpSessionA", parentFileA);
		const agentsB = await loadAgentsApi(cwd, "AcpSessionB", parentFileB);
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async () => async () => sessionStub(),
			() => 0,
		);

		// A scans first: its whole "Parent" -> "Child" tree registers under the
		// bare filenames, so B's identically-named tree collides at BOTH levels.
		const revivedParentA = await agentsA.ensureLive("Parent", { parentSessionFile: parentFileA });
		expect(revivedParentA).toMatchObject({ id: "Parent", sessionFile: parentAgentFileA });

		// B's "Child" is qualified by its already-qualified parent:
		// "AcpSessionB/Parent/Child".
		const revivedChildB = await agentsB.ensureLive("Child", { parentSessionFile: parentFileB });
		expect(revivedChildB.sessionFile).toBe(childFileB);
		expect(revivedChildB.status).toBe("idle");

		expect(agentsA.get("Child")).toMatchObject({ sessionFile: childFileA });
		expect(agentsB.get("Child")).toMatchObject({ sessionFile: childFileB });
	});
});
