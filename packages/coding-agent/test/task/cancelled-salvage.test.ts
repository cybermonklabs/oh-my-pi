/**
 * What a cancelled child reports as its last activity, read from a real session rather than a stub.
 * The salvage takes the transcript's last reply at the end of the drive and refuses one the monitor
 * already found there when it took the session, so what decides it is whether the reply arrived
 * during the drive. These rows put a real `AgentSession` on both sides of that: one driven
 * end-to-end against a mock provider and cancelled mid-stream, one whose own run leaves a reply the
 * monitor never sees, as a provider stream that stops on abort does.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type AgentDefinition,
	type SubagentEventPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const AGENT_ID = "salvage-child";
/** A second id: one registry entry per run, as two runs of one id are two generations of it. */
const LIVE_AGENT_ID = "salvage-live-child";
const SALVAGE_TEXT = "Reading the config loader before patching";
const MOCK_API_SOURCE = "test/cancelled-salvage";
const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read", "yield"],
	source: "bundled",
};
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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cancelled-salvage-"));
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

/** A directory pair for one child run. */
async function makeDirs(): Promise<{ cwd: string; artifactsDir: string }> {
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	return { cwd, artifactsDir };
}

/** Settings for the row driven against the mock provider, which resolves a model through it. */
function mockModelSettings(): Settings {
	return Settings.isolated({
		"task.maxRuntimeMs": 0,
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
}

/**
 * Drives a real subagent against the mock provider and cancels it from the caller the first time
 * `cancelOn` accepts one of its session events, as an operator's interrupt cuts a run off mid-work.
 */
async function runCancelled(
	respond: (request: number) => MockResponse,
	cancelOn: (event: AgentSessionEvent) => boolean,
): Promise<SingleResult> {
	const { cwd, artifactsDir } = await makeDirs();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let request = 0;
	const mock = createMockModel({ handler: async () => respond(++request) });
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const cancel = new AbortController();
	const eventBus = new EventBus();
	eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
		const { event } = data as SubagentEventPayload;
		if (!cancel.signal.aborted && cancelOn(event)) cancel.abort(new Error("Cancelled by the caller"));
	});
	try {
		return await runSubprocess({
			cwd,
			artifactsDir,
			agent: { ...AGENT, tools: [...(AGENT.tools ?? [])] },
			task: "report",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			eventBus,
			signal: cancel.signal,
			settings: mockModelSettings(),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
	} finally {
		cancel.abort(new Error("test over"));
		authStorage.close();
	}
}

it("gives the parent the text its own cancelled stream had produced, not (no output)", async () => {
	// End to end: a real session, a real cancel mid-stream. Whatever carries it, the work the child
	// had already done reaches the parent.
	const filler = Array.from({ length: 200 }, (_, index) => `filler line ${index}`);
	const result = await runCancelled(
		() => ({ content: [SALVAGE_TEXT, ...filler], stopReason: "stop" }),
		event => event.type === "message_update",
	);

	expect(result.aborted).toBe(true);
	expect(result.output).toContain(SALVAGE_TEXT);
	expect(result.output).not.toContain("(no output)");
}, 30_000);

function abortedReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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
		stopReason: "aborted",
		timestamp: Date.now(),
	} as AssistantMessage;
}

/**
 * A real session whose run leaves a reply in its transcript that no event carries to the monitor,
 * as a provider stream that stops on abort does: the salvage is the only reader that finds it.
 * Everything the salvage asks of a session — its reader, the `runsOnly` filter, what it held before
 * the drive — is the real one here; only the run that fills the transcript is scripted.
 */
it("salvages the reply its own run left in a real session's transcript", async () => {
	const { cwd, artifactsDir } = await makeDirs();
	const live = new AgentSession({
		agent: new Agent({ initialState: { systemPrompt: ["test"], messages: [], tools: [] } }),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: { find: () => undefined } as never,
	});
	const { promise: hang, resolve: releaseHang } = Promise.withResolvers<void>();
	vi.spyOn(live, "prompt").mockImplementation(async () => {
		live.agent.appendMessage(abortedReply(SALVAGE_TEXT));
		await hang;
		return true;
	});
	vi.spyOn(live, "waitForIdle").mockImplementation(async () => {
		await hang;
	});
	vi.spyOn(live, "abort").mockImplementation(async () => {
		releaseHang();
		return [];
	});
	vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
		session: live,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} satisfies CreateAgentSessionResult);

	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { ...AGENT, tools: [...(AGENT.tools ?? [])] },
			task: "report",
			index: 0,
			id: LIVE_AGENT_ID,
			modelRegistry: { refresh: async () => {} } as never,
			settings: Settings.isolated({ "task.maxRuntimeMs": 50, "compaction.enabled": false }),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});

		expect({ aborted: result.aborted, output: result.output, stderr: result.stderr }).toMatchObject({
			aborted: true,
		});
		expect(result.output).toContain("last activity:");
		expect(result.output).toContain(SALVAGE_TEXT);
	} finally {
		releaseHang();
	}
}, 30_000);
