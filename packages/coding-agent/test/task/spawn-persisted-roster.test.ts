import { expect, it, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

async function transcript(cwd: string, dir: string, storage: SessionStorage): Promise<{ file: string; id: string }> {
	const manager = SessionManager.create(cwd, dir, storage);
	try {
		await manager.ensureOnDisk();
		manager.appendSessionInit({ systemPrompt: ["test prompt"], task: "earlier task", tools: ["read"] });
		manager.appendMessage({ role: "user", content: "earlier work", timestamp: Date.now() });
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted transcript");
		return { file, id: manager.getSessionId() };
	} finally {
		await manager.close();
	}
}

it("starts an IRC-enabled subagent without listing older transcripts, which are still discoverable on demand", async () => {
	using temp = TempDir.createSync("@omp-cold-spawn-");
	const cwd = temp.path();
	const storage = new FileSessionStorage();
	const root = await transcript(cwd, temp.join("sessions"), storage);
	const template = await transcript(cwd, temp.join("template"), storage);
	const contents = await fs.readFile(template.file, "utf8");
	const artifactsDir = root.file.slice(0, -".jsonl".length);
	await fs.mkdir(artifactsDir);
	for (let i = 0; i < 2_048; i++) {
		await fs.writeFile(path.join(artifactsDir, `Older${i}.jsonl`), contents.replaceAll(template.id, randomUUID()));
	}

	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const authStorage = createInMemoryAuthStorage();
	const source = "test/spawn-persisted-roster";
	registerMockApi(source);
	try {
		authStorage.keys.setRuntime("mock", "test-key");
		let listingsAtFirstModelCall: number | undefined;
		let parkedAtFirstModelCall: number | undefined;
		let firstSystemPrompt: readonly string[] | undefined;
		let listings = 0;
		const realList = FileSessionStorage.prototype.listFilesSync;
		vi.spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
			this: FileSessionStorage,
			dir: string,
			pattern: string,
		) {
			if (dir === artifactsDir && pattern === "*.jsonl") listings++;
			return realList.call(this, dir, pattern);
		});
		const model = createMockModel({
			handler: context => {
				listingsAtFirstModelCall ??= listings;
				parkedAtFirstModelCall ??= registry.list().filter(ref => ref.status === "parked").length;
				firstSystemPrompt ??= context.systemPrompt;
				return { content: ["done"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				tools: ["read", "write"],
			},
			task: "say done",
			index: 0,
			id: "Fresh",
			modelOverride: `${model.provider}/${model.id}`,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "async.enabled": false, "advisor.enabled": false }),
			sessionStorage: storage,
			enableIrc: true,
			enableLsp: false,
			enableMCP: false,
		});
		expect(result.exitCode, result.stderr).toBe(0);
		expect(firstSystemPrompt?.join("\n")).toContain("# Peers");

		// Use a fresh registry so the on-demand control cannot reuse a scan latched by startup.
		const listingsBeforeDiscovery = listings;
		const lookupRegistry = new AgentRegistry();
		await ensurePersistedRoster(lookupRegistry, root.file, storage);
		expect(listings).toBeGreaterThan(listingsBeforeDiscovery);
		expect(lookupRegistry.get("Older2047")).toMatchObject({
			status: "parked",
			sessionFile: path.join(artifactsDir, "Older2047.jsonl"),
		});
		expect(lookupRegistry.list().filter(ref => ref.status === "parked").length).toBeGreaterThanOrEqual(2_048);
		expect(listingsAtFirstModelCall).toBe(0);
		expect(parkedAtFirstModelCall).toBe(0);
	} finally {
		vi.restoreAllMocks();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(source);
		await authStorage.close();
	}
}, 60_000);

it("counts only its own tree's parked peers when the indexed SQL store has not loaded the parent transcript", async () => {
	using temp = TempDir.createSync("@omp-indexed-roster-root-");
	const cwd = temp.path();
	const client = new SQL("sqlite::memory:");
	const storage = await SqlSessionStorage.create({ client });
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const authStorage = createInMemoryAuthStorage();
	const source = "test/spawn-indexed-roster-root";
	registerMockApi(source);
	try {
		const root = await transcript(cwd, temp.join("sessions"), storage);
		const artifactsDir = root.file.slice(0, -".jsonl".length);
		await storage.drain();
		// The premise: the store holds the root transcript by a key it has not loaded, so a
		// synchronous question about that key is refused.
		expect(storage.isLoaded(root.file)).toBe(false);
		expect(() => storage.existsSync(root.file)).toThrow(SessionIndexScopeError);
		const parked = { kind: "sub", parentId: MAIN_AGENT_ID, status: "parked", session: null } as const;
		registry.register({
			...parked,
			id: "Kin",
			displayName: "Kin",
			sessionFile: path.join(artifactsDir, "Kin.jsonl"),
		});
		registry.register({
			...parked,
			id: "Stranger",
			displayName: "Stranger",
			sessionFile: temp.join("elsewhere", "Stranger.jsonl"),
		});

		authStorage.keys.setRuntime("mock", "test-key");
		let firstSystemPrompt: readonly string[] | undefined;
		const model = createMockModel({
			handler: context => {
				firstSystemPrompt ??= context.systemPrompt;
				return { content: ["done"] };
			},
		});
		const modelRegistry = new ModelRegistry(authStorage);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				tools: ["read", "write"],
			},
			task: "say done",
			index: 0,
			id: "Fresh",
			modelOverride: `${model.provider}/${model.id}`,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "async.enabled": false, "advisor.enabled": false }),
			sessionStorage: storage,
			enableIrc: true,
			enableLsp: false,
			enableMCP: false,
		});
		expect(result.exitCode, result.stderr).toBe(0);
		// The roster root is the root transcript, so only Kin, parked in its tree, counts. Without a root
		// the prompt would count every parked ref, Stranger's tree too.
		const prompt = firstSystemPrompt?.join("\n");
		expect(prompt).toContain("# Peers");
		expect(prompt).toContain("1 parked peer(s) omitted.");
	} finally {
		vi.restoreAllMocks();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(source);
		await authStorage.close();
		await storage.drain();
		await client.end();
	}
}, 60_000);
