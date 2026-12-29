/**
 * A cyber_policy refusal surfaces once and is never replayed, and it does not reach across a session tree:
 * a subagent's refusal records nothing that a sibling subagent of the same root reads, so a second subagent
 * of that root still reaches its OpenAI model for a distinct prompt. Synthetic refusals only.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_API_SOURCE = "test/subagent-cyber-policy";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
};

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subagent-cyber-policy-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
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
 * One root: a single `authStorage` and `modelRegistry` that every subagent the root spawns shares, the state
 * that crosses a session tree. Each subagent is a real {@link runSubprocess} spawn under the same root, with its
 * own OpenAI model (its id gives the model's family). The returned helpers add a model and run a subagent on it.
 */
function oneRoot(): {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	addModel(id: string, answer: () => MockResponse): void;
	runChild(id: string, task: string): Promise<{ requests: number; exitCode: number; error: string | undefined }>;
	close(): void;
} {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests = new Map<string, number>();
	const answers = new Map<string, () => MockResponse>();
	const mocks: MockModel[] = [];
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);

	return {
		authStorage,
		modelRegistry,
		addModel(id, answer) {
			answers.set(id, answer);
			mocks.push(
				createMockModel({
					id,
					handler: () => {
						requests.set(id, (requests.get(id) ?? 0) + 1);
						return answers.get(id)!();
					},
				}),
			);
		},
		async runChild(id, task) {
			const cwd = path.join(root, "home", "work");
			await fs.mkdir(cwd, { recursive: true });
			const settings = Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: `mock/${id}` },
			});
			const result = await runSubprocess({
				cwd,
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
				task,
				index: 0,
				id: `Reviewer-${id}`,
				modelOverride: `mock/${id}`,
				parentAgentId: MAIN_AGENT_ID,
				authStorage,
				modelRegistry,
				settings,
				structured: false,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			return { requests: requests.get(id) ?? 0, exitCode: result.exitCode, error: result.error };
		},
		close() {
			authStorage.close();
		},
	};
}

const REFUSER = "gpt-5.5";
const SIBLING = "gpt-4o-mini";

it("a sibling subagent of the same root reaches its OpenAI model after another subagent's cyber_policy refusal", async () => {
	expect(createMockModel({ id: REFUSER }).identity.class).toBe("openai");
	expect(createMockModel({ id: SIBLING }).identity.class).toBe("openai");
	const tree = oneRoot();
	tree.addModel(REFUSER, () => CYBER_POLICY);
	tree.addModel(SIBLING, () => ({ content: ["sibling answered"] }));
	try {
		// The first subagent of the root is refused for cyber policy: one request, and it ends with the refusal.
		const refused = await tree.runChild(REFUSER, "Review the first change and report.");
		expect(refused.requests).toBe(1);
		expect(refused.exitCode).toBe(1);
		expect(refused.error).toContain("cyber_policy");
		// The refusal records no cooldown on the shared root registry, so nothing holds a sibling.
		expect(tree.modelRegistry.isSelectorSuppressed(`mock/${REFUSER}`)).toBe(false);

		// A second subagent of the same root, a distinct prompt on its own OpenAI model, reaches that model.
		const sibling = await tree.runChild(SIBLING, "Review a different change and report.");
		expect(sibling.requests).toBeGreaterThan(0);
		expect(sibling.exitCode).toBe(0);
	} finally {
		tree.close();
	}
}, 45_000);

it("a subagent on an OpenAI model runs when nothing refuses, as before", async () => {
	const tree = oneRoot();
	tree.addModel(SIBLING, () => ({ content: ["answered"] }));
	try {
		const result = await tree.runChild(SIBLING, "Review the change and report.");
		expect(result.requests).toBeGreaterThan(0);
		expect(result.exitCode).toBe(0);
	} finally {
		tree.close();
	}
}, 45_000);
