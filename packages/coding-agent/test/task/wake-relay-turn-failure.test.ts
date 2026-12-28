/**
 * What a peer is told when the wake turn it started dies instead of answering. The relay reads the
 * wake turn's own reply from the monitor attached to it, so these drive a real session against a
 * mock provider: a turn whose request fails and a turn whose stream is aborted both end with an
 * assistant `message_end` the monitor records, and the peer gets the attributed error or the
 * cancellation, never the generic "no output" a silent-but-healthy peer earns.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, refInstanceId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

const AGENT_ID = "Reporter";
const PARENT_ID = "Main";
const PEER_ID = "Peer";
const REPORT = "FULL_REPORT: findings one, two, three.";
const PEER_BODY = "Quick question?";
const PROVIDER_ERROR = "402 usage balance exhausted";
const MOCK_API_SOURCE = "test/wake-relay-turn-failure";
const AGENT = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read", "write"],
	source: "bundled",
} as const;
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let manager: AsyncJobManager;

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wake-relay-failure-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	manager = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(manager);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await manager.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** One started subagent, with the peer inbox its wake turn's relay lands in. */
interface WakeRunHandle {
	run: Promise<SingleResult>;
	peerInbox: Promise<IrcMessage | null>;
	close: () => void;
}

/** Starts a plain (message-result) subagent run that stays alive for its wake turn. */
async function startRun(respond: (request: number, context: Context) => MockResponse): Promise<WakeRunHandle> {
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let request = 0;
	const mock = createMockModel({ handler: async context => respond(++request, context) });
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	// The peer has no session: what the subagent sends it lands on this bus waiter.
	AgentRegistry.global().register({ id: PEER_ID, displayName: "peer", kind: "sub", session: null });
	const peerInbox = IrcBus.global().wait(PEER_ID, { from: AGENT_ID }, 30_000);
	const run = runSubprocess({
		cwd,
		artifactsDir,
		agent: { ...AGENT, tools: [...AGENT.tools] },
		task: "report",
		index: 0,
		id: AGENT_ID,
		parentAgentId: PARENT_ID,
		asyncJobManager: manager,
		structured: false,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: true,
	});
	return { run, peerInbox, close: () => authStorage.close() };
}

/** Wakes the idle subagent, waits for its turn's relay, and answers with what the peer was told. */
async function wakeAndReadRelay(child: WakeRunHandle): Promise<string | undefined> {
	expect((await child.run).output).toBe(REPORT);
	const bus = IrcBus.global();
	// Stamped as a real send from the peer is: with the session instance its record names.
	const fromInstance = refInstanceId(AgentRegistry.global().get(PEER_ID));
	expect((await bus.send({ from: PEER_ID, to: AGENT_ID, body: PEER_BODY, fromInstance })).outcome).toBe("woken");
	const relayed = await child.peerInbox;
	await localSession(AgentRegistry.global().get(AGENT_ID)?.session).waitForIrcReplies();
	return relayed?.body;
}

it("relays the attributed provider error of a wake turn whose request failed", async () => {
	const child = await startRun((request, _context) =>
		request === 1 ? { content: [REPORT] } : { stopReason: "error", errorMessage: PROVIDER_ERROR, content: [] },
	);
	try {
		const body = await wakeAndReadRelay(child);
		expect(body).toContain(PROVIDER_ERROR);
		expect(body).toContain(`history://${AGENT_ID}`);
		expect(body).not.toContain("produced no output");
	} finally {
		child.close();
	}
}, 30_000);

it("relays a cancellation notice for a wake turn whose stream was aborted", async () => {
	const child = await startRun((request, _context) =>
		request === 1
			? { content: [REPORT] }
			: { stopReason: "aborted", errorMessage: "Stopped by operator", content: [] },
	);
	try {
		const body = await wakeAndReadRelay(child);
		expect(body?.toLowerCase()).toContain("cancel");
		expect(body).toContain(`history://${AGENT_ID}`);
		expect(body).not.toContain("produced no output");
	} finally {
		child.close();
	}
}, 30_000);
