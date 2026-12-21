/**
 * A subagent launched while the store refuses its transcript's writes (a full disk: ENOSPC on every
 * directory and write under its transcript's directory) still runs. It asks the model, and once the
 * store accepts writes again its transcript is written whole: by its next append, or, when its idle-TTL
 * park came while writes were refused, by a later park once they land. The park that cannot write keeps
 * the subagent live with the transcript held. The control launches on a disk that accepts writes.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { installFullDisk, storedIds } from "../helpers/refusing-session-stores";

const AGENT_ID = "RefusedStore";
const MOCK_API_SOURCE = "test/executor-refused-first-write";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-refused-first-write-"));
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/**
 * Runs `AGENT_ID` to its yield with its transcript under `artifactsDir`; `beforeFirstTurn` runs when the
 * subagent makes its first model request, before the model answers. The kept-alive subagent parks after
 * `idleTtlMs` idle, never when it is 0.
 */
async function runSubagent(artifactsDir: string, beforeFirstTurn: () => void, idleTtlMs = 0) {
	const cwd = path.join(root, "home", "work");
	fs.mkdirSync(cwd, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const turns = { count: 0 };
	const mock = createMockModel({
		handler: context => {
			if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
			if (turns.count++ === 0) beforeFirstTurn();
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": idleTtlMs,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		return { result, turns: turns.count };
	} finally {
		authStorage.close();
	}
}

/** Poll `check`, which the subagent's idle timer changes, until it holds. */
async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

/** Flushes the kept-alive subagent's transcript and returns what the file holds and what the session holds. */
async function transcriptOf(artifactsDir: string): Promise<{ stored: string[]; held: string[] }> {
	const manager = localSession(AgentRegistry.global().get(AGENT_ID)?.session).sessionManager;
	await manager.flush();
	return {
		stored: storedIds(fs.readFileSync(path.join(artifactsDir, `${AGENT_ID}.jsonl`), "utf8")),
		held: [manager.getHeader()?.id as string, ...manager.getEntries().map(entry => entry.id)],
	};
}

it("a subagent launched while its transcript's writes are refused runs, and the transcript is written once writes come back", async () => {
	const artifactsDir = path.join(root, "artifacts");
	const disk = installFullDisk(fpath => fpath.startsWith(artifactsDir + path.sep));

	const run = await runSubagent(artifactsDir, () => {
		disk.full = false;
	});

	expect({ exitCode: run.result.exitCode, error: run.result.error }).toEqual({ exitCode: 0, error: undefined });
	expect(run.turns).toBeGreaterThan(0);
	expect(disk.refused).toBeGreaterThan(0);
	const { stored, held } = await transcriptOf(artifactsDir);
	expect(stored).toEqual(held);
	expect(held.length).toBeGreaterThan(2);
}, 30_000);

it("a subagent whose writes the store refuses from its first turn stays live with its transcript held while its idle-TTL park cannot write it, and parks with the transcript written once writes land", async () => {
	const artifactsDir = path.join(root, "artifacts");
	// The launch lands; the store refuses from the subagent's first model request on.
	const disk = installFullDisk(fpath => fpath.startsWith(artifactsDir + path.sep), false);

	const run = await runSubagent(
		artifactsDir,
		() => {
			disk.full = true;
		},
		100,
	);
	expect({ exitCode: run.result.exitCode, error: run.result.error }).toEqual({ exitCode: 0, error: undefined });
	expect(disk.refused).toBeGreaterThan(0);
	const ref = AgentRegistry.global().get(AGENT_ID);
	if (!ref) throw new Error("expected the subagent's record");
	const session = localSession(ref.session);
	const manager = session.sessionManager;
	const sessionFile = path.join(artifactsDir, `${AGENT_ID}.jsonl`);

	// The idle-TTL park cannot write what the session owes: the subagent stays live, the session and its
	// manager keep the transcript, and the next TTL tries again.
	await waitFor(() => ref.parkError !== undefined);
	const held = [manager.getHeader()?.id as string, ...manager.getEntries().map(entry => entry.id)];
	expect(held.length).toBeGreaterThan(2);
	expect({
		status: ref.status,
		live: ref.session === session,
		parkError: ref.parkError,
		heldMessages: session.messages.length > 0,
		storedWhole: storedIds(fs.readFileSync(sessionFile, "utf8")).join() === held.join(),
	}).toEqual({
		status: "idle",
		live: true,
		parkError: expect.stringContaining("ENOSPC"),
		heldMessages: true,
		storedWhole: false,
	});

	disk.full = false;
	await waitFor(() => ref.status === "parked");
	await AgentLifecycleManager.global().park(AGENT_ID);

	// Written whole by the park, which adds its own entries after the ones held, then released.
	expect(storedIds(fs.readFileSync(sessionFile, "utf8")).slice(0, held.length)).toEqual(held);
	expect({
		parkError: ref.parkError,
		live: ref.session !== null,
		sessionMessages: session.messages.length,
		managerEntries: manager.getEntries().length,
	}).toEqual({ parkError: undefined, live: false, sessionMessages: 0, managerEntries: 0 });
}, 30_000);

it("control: a subagent launched into a directory that accepts writes runs and keeps its whole transcript", async () => {
	const artifactsDir = path.join(root, "artifacts");
	fs.mkdirSync(artifactsDir);

	const run = await runSubagent(artifactsDir, () => {});

	expect({ exitCode: run.result.exitCode, error: run.result.error }).toEqual({ exitCode: 0, error: undefined });
	expect(run.turns).toBeGreaterThan(0);
	const { stored, held } = await transcriptOf(artifactsDir);
	expect(stored).toEqual(held);
	expect(held.length).toBeGreaterThan(2);
}, 30_000);
