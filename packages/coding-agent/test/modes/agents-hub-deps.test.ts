<<<<<<< HEAD
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const SOURCE = "agents-hub-deps-test";

describe("generating an agent in /agents", () => {
	let kit: LeanSessionKit;
	let restoreDirs: () => void;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registerMockApi(SOURCE);
		kit = new LeanSessionKit("pi-agents-hub-deps-", { keys: ["anthropic"] });
		setAgentDir(kit.dir.path());
	});

	afterEach(async () => {
		try {
			closeModelCache();
			await kit[Symbol.asyncDispose]();
		} finally {
			vi.restoreAllMocks();
			unregisterCustomApis(SOURCE);
			restoreDirs();
			IrcBus.resetGlobalForTests();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});

	/** Runs the hub's generator on a model that answers once `onRequest` settles. */
	function generate(onRequest?: () => Promise<unknown>): Promise<string> {
		const model = createMockModel({
			provider: "anthropic",
			id: "agents-hub-deps",
			responses: [
				async () => {
					await onRequest?.();
					return { content: ['{"identifier":"helper"}'] };
				},
			],
		});
		vi.spyOn(kit.modelRegistry, "refresh").mockResolvedValue(undefined);
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
		const settings = Settings.isolated({ "retry.enabled": false });
		const deps = createAgentsHubDeps(kit.dir.path(), settings, kit.modelRegistry, () => ({
			explicit: [],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		}));
		return deps.generateAgent("Reviews code", () => {});
	}

	it("keeps subagent messages going to the main agent", async () => {
		const host = await kit.start();
		const received: string[] = [];
		vi.spyOn(host, "deliverIrcMessage").mockImplementation(async (message: IrcMessage) => {
			received.push(message.body);
			return "injected";
		});
		const report = (body: string) => IrcBus.global().send({ from: "Worker", to: MAIN_AGENT_ID, body });

		await generate(() => report("during"));

		expect(await report("after")).toMatchObject({ outcome: "injected" });
		expect(received).toEqual(["during", "after"]);
	});

	it("keeps the main agent's parked subagents revivable", async () => {
		await kit.start();
		const received: string[] = [];
		const revived = {
			isStreaming: false,
			deliverIrcMessage: async (message: IrcMessage) => {
				received.push(message.body);
				return "woken";
			},
			dispose: async () => {},
		} as unknown as AgentSession;
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("Worker", { idleTtlMs: 0, revive: async () => revived });

		await generate();

		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "Worker", body: "continue" });
		expect(receipt.outcome).toBe("revived");
		expect(received).toEqual(["continue"]);
||||||| 571236a1085b
=======
import { afterEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_API_SOURCE = "agents-hub-deps-test";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the Agent Hub's agent generator", () => {
	it("ends its helper session with a stop of its jobs, as the host session goes on", async () => {
		// This holds the rule that every dispose while the process goes on says "stop"
		// (`AgentSessionDisposeOptions.ownedJobsEnd`). The generator starts no job and no subagent, so "stop" decides
		// only how its own turn ends if one still runs at its end: stopped, instead of cut off as a process exit cuts it.
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5 model");
			vi.spyOn(modelRegistry, "refresh").mockResolvedValue(undefined);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
			const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
			const helper = {
				subscribe: () => () => {},
				prompt: async () => true,
				state: { messages: [createAssistantMessage("name: reviewer")] },
				dispose: async (options?: AgentSessionDisposeOptions) => {
					disposals.push(options);
				},
			};
			vi.spyOn(sdk, "createAgentSession").mockResolvedValue({
				session: helper,
			} as unknown as sdk.CreateAgentSessionResult);
			const deps = createAgentsHubDeps(process.cwd(), Settings.isolated(), modelRegistry, () => ({
				explicit: [],
				configured: [],
				configuredLevel: "user",
				mode: "explicit-only",
			}));

			expect(await deps.generateAgent("an agent that reviews diffs", () => {})).toBe("name: reviewer");
			expect(disposals).toEqual([{ ownedJobsEnd: "stop" }]);
		} finally {
			authStorage.close();
		}
	});

	it("leaves the host session's Main agent and the agent lifecycle as they were", async () => {
		// If this regresses, the generator's helper session registers under the host's `Main` agent id: it replaces the
		// host's registry ref and unregisters it at its end, so the host session drops out of the agent registry (IRC,
		// the Agent Hub) while it goes on; or its end tears down the process-global agent lifecycle the host owns.
		using dir = TempDir.createSync("@pi-agents-hub-generator-");
		registerMockApi(MOCK_API_SOURCE);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const hostSession = { dispose: async () => {} } as unknown as AgentSession;
		const hostRef = registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: hostSession,
			status: "running",
		});
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const model = createMockModel({ id: "generator-model", handler: () => ({ content: ["name: reviewer"] }) });
			vi.spyOn(modelRegistry, "refresh").mockResolvedValue(undefined);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
			// The generator's real session, kept off the user's agent directory.
			const createAgentSession = sdk.createAgentSession;
			vi.spyOn(sdk, "createAgentSession").mockImplementation(options =>
				createAgentSession({
					...options,
					agentDir: dir.join("agent"),
					sessionManager: SessionManager.inMemory(dir.path()),
				}),
			);
			const deps = createAgentsHubDeps(dir.path(), Settings.isolated(), modelRegistry, () => ({
				explicit: [],
				configured: [],
				configuredLevel: "user",
				mode: "explicit-only",
			}));

			expect(await deps.generateAgent("an agent that reviews diffs", () => {})).toBe("name: reviewer");
			expect(registry.get(MAIN_AGENT_ID)).toBe(hostRef);
			expect(hostRef.session).toBe(hostSession);
			expect(AgentLifecycleManager.global()).toBe(lifecycle);
		} finally {
			registry.unregister(MAIN_AGENT_ID, hostRef);
			authStorage.close();
			unregisterCustomApis(MOCK_API_SOURCE);
			// The generator's session opened agent storage under the temp dir removed below.
			AgentStorage.close();
		}
>>>>>>> 899836acd5f0
	});
});
