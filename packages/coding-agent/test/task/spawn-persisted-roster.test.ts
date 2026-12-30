import { expect, it, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

async function transcript(
	cwd: string,
	dir: string,
	storage: FileSessionStorage,
): Promise<{ file: string; id: string }> {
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
		// File-backed transcripts are listed through the storage or, for the plain file storage the roster scan
		// does not route through it, through `fs.promises.readdir`: count both.
		const realList = FileSessionStorage.prototype.listFilesSync;
		vi.spyOn(FileSessionStorage.prototype, "listFilesSync").mockImplementation(function (
			this: FileSessionStorage,
			dir: string,
			pattern: string,
		) {
			if (dir === artifactsDir && pattern === "*.jsonl") listings++;
			return realList.call(this, dir, pattern);
		});
		const realReaddir = nodeFs.promises.readdir;
		vi.spyOn(nodeFs.promises, "readdir").mockImplementation(((dir: nodeFs.PathLike, ...rest: unknown[]) => {
			if (String(dir) === artifactsDir) listings++;
			return (realReaddir as (...args: unknown[]) => unknown)(dir, ...rest);
		}) as typeof nodeFs.promises.readdir);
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
			settings: Settings.isolated({ "advisor.enabled": false }),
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
