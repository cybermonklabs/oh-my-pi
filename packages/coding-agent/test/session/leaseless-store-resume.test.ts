/**
 * A Redis session store takes no ownership lease: nothing keeps a second omp process off a session the first one
 * writes. Before, an SDK agent loop resumed a stored session on it as on a store that leases, so two processes that
 * resumed one session both appended to its one journal. Now the resume is refused before anything writes the session,
 * unless the caller opts in with `allowUnleasedResume`. A new session needs no opt-in, and a subagent this process
 * parked revives as before: its owner opts in. Two stores over one in-memory Redis double are two processes.
 * The refusal comes before a startup write, before a switch adopts anything (also when this store's keys predate the
 * other process's write), and also for a clone of a manager that may not write the session; an opt-in that a failed
 * start took is withdrawn with its claim, and a refused claim leaves the manager as it was.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createFakeRedis, type FakeRedis } from "../helpers/fake-redis";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";
import { transcript } from "./sql-session-lease-fixture";

// An agent session's start reads settings, models and extensions: on a loaded machine that takes longer than 5 s.
setDefaultTimeout(60_000);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function refusal(id: string): string {
	return (
		`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
		`write the same session. To open it anyway, set allowUnleasedResume to true in the SDK call.`
	);
}

/** A store over `redis` with every key loaded, as one process opens it. */
async function store(redis: FakeRedis): Promise<RedisSessionStorage> {
	const storage = await RedisSessionStorage.create({ client: redis });
	await storage.refresh();
	return storage;
}

/** A session another process stored on `redis`, and a store of this process's own over the same Redis. */
async function storedSession() {
	const dir = TempDir.createSync("@omp-leaseless-resume-");
	cleanups.push(() => dir.remove());
	const redis = createFakeRedis();
	const other = await store(redis);
	const id = Bun.randomUUIDv7();
	const sessionDir = dir.join("sessions");
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const body = transcript(id, "stored", dir.path());
	await other.writeText(file, body);
	await other.drain();
	return { dir, sessionDir, id, file, body, other, storage: await store(redis) };
}

/** An agent loop on `manager`, disposed at the end of the case. */
async function agentOn(
	manager: SessionManager,
	cwd: string,
	allowUnleasedResume?: boolean,
	additionalDirectories?: string[],
) {
	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		allowUnleasedResume,
		additionalDirectories,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
	});
	cleanups.push(() => session.dispose());
	return session;
}

describe("an SDK resume on a Redis store, which takes no ownership lease", () => {
	it("is refused before anything writes the session, and the journal stays as the other process left it", async () => {
		const { dir, id, file, body, other, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		await expect(agentOn(manager, dir.path())).rejects.toThrow(refusal(id));
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("is refused before a startup write changes the journal (workspace roots)", async () => {
		const { dir, id, file, body, other, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const extraRoot = dir.join("extra-root");
		fs.mkdirSync(extraRoot);
		await expect(agentOn(manager, dir.path(), undefined, [extraRoot])).rejects.toThrow(refusal(id));
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("refuses an agent loop on a clone of a manager that may not write the session", async () => {
		const { dir, id, file, body, other, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const clone = manager.cloneCurrentSession();
		cleanups.push(() => clone.close());
		await expect(agentOn(clone, dir.path())).rejects.toThrow(refusal(id));
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("control: a clone of the agent's own stored session runs an agent loop", async () => {
		const { dir, sessionDir, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		manager.appendMessage({ role: "user", content: "own", timestamp: Date.now() });
		await manager.flush();
		const clone = manager.cloneCurrentSession();
		cleanups.push(() => clone.close());
		const session = await agentOn(clone, dir.path());
		expect(session.sessionManager.getSessionId()).toBe(manager.getSessionId());
	});

	it("refuses SessionManager.setSessionFile of an agent loop's manager before it changes anything", async () => {
		const { dir, sessionDir, id, file, body, other, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		await expect(manager.setSessionFile(file)).rejects.toThrow(refusal(id));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("refuses a switch to a session another store wrote after this store loaded its keys, and stays", async () => {
		const dir = TempDir.createSync("@omp-leaseless-resume-");
		cleanups.push(() => dir.remove());
		const redis = createFakeRedis();
		const storage = await store(redis);
		const other = await store(redis);
		const sessionDir = dir.join("sessions");
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		const id = Bun.randomUUIDv7();
		const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
		const body = transcript(id, "stored", dir.path());
		await other.writeText(file, body);
		await other.drain();
		await expect(manager.setSessionFile(file)).rejects.toThrow(refusal(id));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("leaves a manager whose claim it refused as it was: it still opens another stored session", async () => {
		const { dir, sessionDir, id, file, other, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		expect(() => manager.claimForWriting()).toThrow(refusal(id));
		const second = Bun.randomUUIDv7();
		const secondFile = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${second}.jsonl`);
		await other.writeText(secondFile, transcript(second, "second", dir.path()));
		await other.drain();
		await manager.setSessionFile(secondFile);
		expect(manager.getSessionId()).toBe(second);
	});

	it("control: an opt-in given to setSessionFile carries to the agent loop started on that manager", async () => {
		const { dir, sessionDir, id, file, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		await manager.setSessionFile(file, { allowUnleasedResume: true });
		const session = await agentOn(manager, dir.path());
		expect(session.sessionManager.getSessionId()).toBe(id);
	});

	it("withdraws the opt-in with the claim when the start that took it fails", async () => {
		const { id, file, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const undo = manager.claimForWriting({ allowUnleasedResume: true });
		undo();
		expect(() => manager.claimForWriting()).toThrow(refusal(id));
	});

	it("control: with allowUnleasedResume the same resume opens the session", async () => {
		const { dir, id, file, storage } = await storedSession();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path(), true);
		expect(session.sessionManager.getSessionId()).toBe(id);
	});

	it("control: a new session needs no opt-in", async () => {
		const { dir, sessionDir, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		session.sessionManager.appendMessage({ role: "user", content: "new", timestamp: Date.now() });
		await session.sessionManager.flush();
		expect(session.sessionManager.getSessionId()).toBe(manager.getSessionId());
	});

	it("refuses a switch to a stored session, and the agent stays on the session it had", async () => {
		const { dir, sessionDir, id, file, body, other, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		const before = { id: manager.getSessionId(), file: manager.getSessionFile() };
		await expect(session.switchSession(file)).rejects.toThrow(refusal(id));
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(before);
		await other.refresh();
		expect(await other.readText(file)).toBe(body);
	});

	it("control: a switch back to the agent's own session after it left with an opt-in is not refused", async () => {
		const { dir, sessionDir, id, file, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		session.sessionManager.appendMessage({ role: "user", content: "own", timestamp: Date.now() });
		await session.sessionManager.flush();
		const own = { id: manager.getSessionId(), file: manager.getSessionFile() };
		if (!own.file) throw new Error("Expected the agent's own session file");
		expect(await session.switchSession(file, { allowUnleasedResume: true })).toBe(true);
		expect(manager.getSessionId()).toBe(id);
		expect(await session.switchSession(own.file)).toBe(true);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual(own);
	});

	it("control: a switch with allowUnleasedResume adopts the stored session", async () => {
		const { dir, sessionDir, id, file, storage } = await storedSession();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		cleanups.push(() => manager.close());
		const session = await agentOn(manager, dir.path());
		expect(await session.switchSession(file, { allowUnleasedResume: true })).toBe(true);
		expect(manager.getSessionId()).toBe(id);
	});
});

const AGENT_ID = "LeaselessRevive";
const workspace = useMockWorkspace("omp-leaseless-revive-", "test/leaseless-store-resume");

describe("a subagent on a Redis store", () => {
	it("runs, parks, and revives from its transcript in the store", async () => {
		const redis = createFakeRedis();
		const storage = await store(redis);
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({
			handler: context =>
				(context.tools ?? []).some(tool => tool.name === "yield")
					? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
					: { content: ["label"] },
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		const result = await runSubprocess({
			cwd: workspace.join("home", "work"),
			artifactsDir: workspace.join("artifacts"),
			sessionStorage: storage,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } }),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);
		await AgentLifecycleManager.global().park(AGENT_ID);
		expect(AgentRegistry.global().get(AGENT_ID)).toMatchObject({ status: "parked", session: null });
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(revived.sessionManager.getStorage()).toBe(storage);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).not.toBe("parked");
	}, 60_000);
});
