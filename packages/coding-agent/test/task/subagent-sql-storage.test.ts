/**
 * Subagents of a session kept in SQL. Their transcripts are rows of the parent's store, under the parent's key, while
 * their artifacts stay files; a store lists only what it has read, so a process that did not write the rows must load
 * them before it can name, find or revive a subagent. SQLite always runs; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a throwaway database.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, agentTranscriptStorage } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";

const workspace = useMockWorkspace("omp-subagent-sql-", "test/subagent-sql-storage", { jobs: true });
const previousStorage = defaultSessionStorage();

afterEach(() => {
	setDefaultSessionStorage(previousStorage);
});

interface AgentSetup {
	authStorage: AuthStorage;
	model: Model;
	modelRegistry: ModelRegistry;
	settings: Settings;
}

/** One agent, `task`, on a model that answers every request with `reply`. */
function agentSetup(reply: string): AgentSetup {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler: () => ({ content: [reply] }) });
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	mockDiscovery([{ name: "task", description: "Test task", systemPrompt: "Reply directly.", source: "bundled" }]);
	const settings = quietWorkerSettings({
		"task.batch": true,
		"task.isolation.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	return { authStorage, model, modelRegistry, settings };
}

async function openParent(sessionManager: SessionManager, setup: AgentSetup, cwd: string): Promise<AgentSession> {
	const { session } = await createAgentSession({
		...setup,
		cwd,
		sessionManager,
		toolNames: ["task"],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
	});
	return session;
}

function coldReviver(session: AgentSession, { authStorage, modelRegistry, settings }: AgentSetup) {
	return createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false });
}

async function spawnByTool(session: AgentSession, name: string): Promise<void> {
	await session
		.getToolByName("task")!
		.execute("call", { context: "c", tasks: [{ agent: "task", name, task: "Write a reply." }] });
	await session.asyncJobManager?.waitForAll();
}

/** Drop what this process knows of agents, as a new process starts without it. */
async function forgetAgents(): Promise<void> {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
}

const answered = (text: string) =>
	expect.objectContaining({
		role: "assistant",
		content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]),
	});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent of a session in SQL (${adapter})`, () => {
		it("is stored under its parent, and revives from there after a park and after a restart", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("durable child reply");
			const store = await db.open({ load: false });
			const manager = SessionManager.create(cwd, workspace.join("sessions"), store);
			const parentFile = manager.getSessionFile()!;
			const artifactsDir = parentFile.slice(0, -".jsonl".length);
			const childFile = path.join(artifactsDir, "DurableChild.jsonl");
			const session = await openParent(manager, setup, cwd);
			const lifecycle = AgentLifecycleManager.global();

			await spawnByTool(session, "DurableChild");
			const ref = AgentRegistry.global().get("DurableChild")!;
			expect(ref.sessionFile).toBe(childFile);
			expect(agentTranscriptStorage(ref)).toBe(store);
			const childId = localSession(ref.session).sessionManager.getSessionId();
			// The live child holds its transcript: no second writer opens beside it.
			expect(store.claimSession?.(childId, childFile, { writer: true })).toBeNull();

			await lifecycle.park("DurableChild");
			await store.drain();
			const release = store.claimSession?.(childId, childFile, { writer: true });
			expect(release).toBeFunction();
			release?.();
			expect((await db.row(childFile))?.content).toContain("durable child reply");
			expect(fs.existsSync(childFile)).toBe(false);
			expect(fs.existsSync(path.join(artifactsDir, "DurableChild.md"))).toBe(true);

			const warm = localSession(await lifecycle.ensureLive("DurableChild"));
			expect(warm.messages).toContainEqual(answered("durable child reply"));
			await lifecycle.park("DurableChild");
			await session.dispose();
			await store.drain();
			await forgetAgents();

			const laterStore = await db.open({ load: false });
			const later = await openParent(await SessionManager.open(parentFile, undefined, laterStore), setup, cwd);
			try {
				await ensurePersistedRoster(AgentRegistry.global(), parentFile, laterStore);
				const parked = AgentRegistry.global().get("DurableChild")!;
				expect(parked.status).toBe("parked");
				const revive = await coldReviver(later, setup)(parked);
				if (typeof revive !== "function") throw new Error(`Not revivable: ${JSON.stringify(revive)}`);
				const cold = localSession(await revive(parked));
				expect(cold.messages).toContainEqual(answered("durable child reply"));
				expect(cold.sessionManager.getStorage()).toBe(laterStore);
				await cold.dispose();
			} finally {
				await later.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("gets a name of its own in a process that has not read its siblings", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("second reply");
			const store = await db.open({ load: false });
			const manager = SessionManager.create(cwd, workspace.join("sessions"), store);
			await manager.ensureOnDisk();
			const parentFile = manager.getSessionFile()!;
			await manager.close();
			const sibling = path.join(parentFile.slice(0, -".jsonl".length), "Anna.jsonl");
			await store.writeText(sibling, '{"type":"session","id":"anna"}\n');
			await store.drain();

			const laterStore = await db.open({ load: false });
			const later = await openParent(await SessionManager.open(parentFile, undefined, laterStore), setup, cwd);
			try {
				await spawnByTool(later, "Anna");
				await laterStore.drain();
				expect((await db.row(sibling))?.content).toBe('{"type":"session","id":"anna"}\n');
				expect((await db.row(sibling.replace("Anna.jsonl", "Anna-2.jsonl")))?.content).toContain("second reply");
			} finally {
				await later.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("is not revived once the store no longer holds its transcript", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("reply");
			const store = await db.open({ load: false });
			const manager = SessionManager.create(cwd, workspace.join("sessions"), store);
			const session = await openParent(manager, setup, cwd);
			try {
				await spawnByTool(session, "Gone");
				await AgentLifecycleManager.global().park("Gone");
				const ref = AgentRegistry.global().get("Gone")!;
				await store.unlink(ref.sessionFile!);

				await expect(AgentLifecycleManager.global().ensureLive("Gone")).rejects.toThrow();
				expect(await coldReviver(session, setup)(ref)).toBeUndefined();
				expect(await db.row(ref.sessionFile!)).toBeUndefined();
			} finally {
				await session.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("is read but never revived or written to when it is a consult of a dead agent", async () => {
			const refused = "historical-session consultation was removed";
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("consult reply");
			const store = await db.open({ load: false });
			const manager = SessionManager.create(cwd, workspace.join("sessions"), store);
			const parentFile = manager.getSessionFile()!;
			const session = await openParent(manager, setup, cwd);
			await spawnByTool(session, "Consult");
			await AgentLifecycleManager.global().park("Consult");
			const ref = AgentRegistry.global().get("Consult")!;
			const childFile = ref.sessionFile!;
			const prepared = await coldReviver(session, setup)(ref);
			if (typeof prepared !== "function") throw new Error(`Not revivable: ${JSON.stringify(prepared)}`);
			await store.drain();
			const marked = (await db.row(childFile))!.content.replace(
				'"type":"session",',
				'"type":"session","seanceSource":"dead",',
			);
			expect(marked).toContain("seanceSource");
			await store.writeText(childFile, marked);
			await store.drain();

			// A revive prepared before the header said so reads it again when it opens the transcript.
			await expect(prepared(ref)).rejects.toThrow(refused);
			await session.dispose();
			await store.drain();
			await forgetAgents();

			const laterStore = await db.open({ load: false });
			const later = await openParent(await SessionManager.open(parentFile, undefined, laterStore), setup, cwd);
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(coldReviver(later, setup), () => 0);
			try {
				await ensurePersistedRoster(AgentRegistry.global(), parentFile, laterStore);
				const parked = AgentRegistry.global().get("Consult")!;
				expect(parked.status).toBe("parked");
				expect(await coldReviver(later, setup)(parked)).toEqual({ refused });
				await expect(lifecycle.ensureLive("Consult")).rejects.toThrow(refused);
				await laterStore.drain();
				expect((await db.row(childFile))?.content).toBe(marked);
			} finally {
				await later.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("goes on after `omp --restore` when a crash cut its turn off", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const notes = path.join(cwd, "notes.txt");
			await Bun.write(notes, "42\n");
			const setup = agentSetup("resumed answer");
			const store = await db.open({ load: false });
			setSystemTime(new Date("2026-10-09T00:00:00Z"));
			const main = SessionManager.create(cwd, workspace.join("sessions"), store);
			recordSessionActivation(main);
			setSystemTime();
			main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
			const mainFile = main.getSessionFile()!;
			const childFile = path.join(mainFile.slice(0, -".jsonl".length), "Restored.jsonl");
			const child = await SessionManager.open(childFile, undefined, store, {
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			});
			child.appendSessionInit({
				systemPrompt: ["test"],
				task: "report",
				tools: ["read"],
				agent: "task",
				resolvedModel: "mock/mock-model",
			});
			child.appendMessage({ role: "user", content: "report", timestamp: Date.now() });
			child.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: notes } }],
				api: "mock",
				provider: "mock",
				model: "mock-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
			await child.close();
			recordSessionActivation(main);
			await main.ensureOnDisk();
			await main.close();
			await store.drain();

			const laterStore = await db.open({ load: false });
			const session = await openParent(await SessionManager.open(mainFile, undefined, laterStore), setup, cwd);
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(coldReviver(session, setup), () => 0);
			try {
				expect((await restoreSession(session)).subagents).toEqual(["Restored"]);
				await session.asyncJobManager?.waitForAll();
				await laterStore.drain();
				expect((await db.row(childFile))?.content).toContain("resumed answer");
			} finally {
				await session.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("leaves no row behind at exit when its parent is unsaved, its kill marker included", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("reply");
			const store = await db.open({ load: false });
			setDefaultSessionStorage(store);
			const session = await openParent(SessionManager.inMemory(cwd), setup, cwd);
			try {
				const { session: toolSession } = session.getToolByName("task") as unknown as { session: ToolSession };
				let releaseArtifacts: (() => Promise<void>) | undefined;
				// The lease's release at the process's exit, which the run registers for its kept-alive agent.
				const atExit: Array<() => Promise<void> | void> = [];
				const register = postmortem.register;
				vi.spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
					if (!id.startsWith("temporary-lease:")) return register(id, callback, options);
					atExit.push(() => callback(postmortem.Reason.EXIT));
					return () => {};
				});
				const { result, artifactsDir } = await runStructuredSubagent({
					session: toolSession,
					invocationKind: "task",
					assignment: "Reply.",
					agent: "task",
					keepAlive: true,
					retainArtifacts: true,
					onArtifactsRetained: release => {
						releaseArtifacts = release;
					},
				});
				expect(result.exitCode, result.stderr).toBe(0);
				await store.drain();
				expect(await db.paths()).toEqual([path.join(artifactsDir, `${result.id}.jsonl`)]);

				await releaseArtifacts?.();
				await AgentLifecycleManager.global().release(result.id, undefined, { tombstone: true });
				await store.drain();
				// The killed agent can come back from its transcript while the process runs.
				expect(await db.paths()).toContain(path.join(artifactsDir, `${result.id}.jsonl`));
				expect(atExit).toHaveLength(1);
				await atExit[0]!();
				await store.drain();
				expect(await db.paths()).toEqual([]);
				expect(fs.existsSync(artifactsDir)).toBe(false);
			} finally {
				await session.dispose();
				setup.authStorage.close();
			}
		}, 60_000);

		it("stays under its parent's key when that key is spelled relative", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const cwd = workspace.join("home", "work");
			const setup = agentSetup("relative child reply");
			const store = await db.open({ load: false });
			// A leading `./` is what `path.join` drops, which files the child in another key's tree.
			const stem = `./${path.relative(process.cwd(), workspace.join("relative"))}/2026-12-30T00-00-00-000Z_01a2a000-9126-7000-8000-000000000002`;
			const header = { type: "session", version: 3, id: "01a2a000-9126-7000-8000-000000000002", cwd };
			await store.writeText(
				`${stem}.jsonl`,
				`${JSON.stringify({ ...header, timestamp: new Date().toISOString() })}\n`,
			);
			try {
				const result = await runSubprocess({
					cwd,
					artifactsDir: stem,
					sessionFile: `${stem}.jsonl`,
					sessionStorage: store,
					agent: { name: "task", description: "t", systemPrompt: "t", source: "bundled", tools: ["read"] },
					task: "say done",
					index: 0,
					id: "Rel",
					modelOverride: "mock/mock-model",
					authStorage: setup.authStorage,
					modelRegistry: setup.modelRegistry,
					settings: setup.settings,
					enableIrc: true,
					enableLsp: false,
					enableMCP: false,
				});
				expect(result.exitCode, result.stderr).toBe(0);
				await store.drain();
				expect(await db.paths()).toEqual([`${stem}.jsonl`, `${stem}/Rel.jsonl`]);

				const lifecycle = AgentLifecycleManager.global();
				await lifecycle.park("Rel");
				const revived = localSession(await lifecycle.ensureLive("Rel"));
				expect(revived.messages).toContainEqual(answered("relative child reply"));
			} finally {
				setup.authStorage.close();
			}
		}, 60_000);
	});
}
