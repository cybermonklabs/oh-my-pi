/**
 * A task subagent's own retry-fallback role (`subagent:<id>`) is recorded with its model in the history session
 * creation writes, before the session's commit point claims the selection records: a later write of that record
 * through the session manager is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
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
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { runSubprocess, subagentRetryFallbackRole } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, isRecord, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { restoreEnvValue } from "../helpers/settings-test-state";

const MOCK_API_SOURCE = "test/subagent-retry-role-record";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let cwd: string;
let artifactsDir: string;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-retry-role-record-"));
	const home = path.join(root, "home");
	cwd = path.join(home, "work");
	artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);

	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	// Every run yields at once; the turn after the yield result (if any) ends with text.
	const yielding = (id: string) =>
		createMockModel({
			id,
			handler: context =>
				context.messages.at(-1)?.role === "toolResult"
					? { content: ["done"] }
					: { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] },
		});
	const primary = yielding("mock-model");
	const fallback = yielding("mock-fallback");
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [primary, fallback, ...catalogAvailable(kind)]);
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
	authStorage.close();
	await removeWithRetries(root);
});

describe("a subagent's retry fallback role record", () => {
	it("a subagent spawn with a retry fallback role and a new history records the role once and does not throw", async () => {
		const id = "RoleRecord";
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "You report done.", source: "bundled" },
			task: "report done",
			index: 0,
			id,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			// A configured `default` chain gives the spawn's single model a chain of its own, under its own role.
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "mock/mock-model" },
				"retry.fallbackChains": { default: ["mock/mock-fallback"] },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);

		const records: unknown[] = Bun.JSONL.parse(await Bun.file(path.join(artifactsDir, `${id}.jsonl`)).text());
		const modelChanges = records.filter(record => isRecord(record) && record.type === "model_change");
		const role = subagentRetryFallbackRole(id);
		const roleRecords = modelChanges.filter(record => isRecord(record) && record.role === role);
		expect(roleRecords).toHaveLength(1);
		expect(roleRecords[0]).toMatchObject({ model: "mock/mock-model", role, resolvedModelIsFallback: false });
		// The role is the history's last model role, so the child's chain lookup prefers its own chain.
		expect(modelChanges.at(-1)).toMatchObject({ role });
	});
});
