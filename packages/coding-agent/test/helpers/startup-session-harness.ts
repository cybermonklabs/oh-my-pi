import { afterAll, afterEach, beforeAll, beforeEach, vi } from "bun:test";
import { Agent, type AgentMessage, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import system from "../fixtures/startup-write/system.md" with { type: "text" };
import { createInMemoryAuthStorage } from "./agent-session-setup";

interface StartupSessionOptions {
	sessionManager?: SessionManager;
	messages?: AgentMessage[];
	mock?: MockModelOptions;
	agent?: Partial<AgentOptions>;
	settings?: Readonly<Record<string, unknown>>;
	config?: Partial<AgentSessionConfig>;
}

interface StartupSessionFixture {
	session: AgentSession;
	sessionManager: SessionManager;
	agent: Agent;
	mock: MockModel;
}

export interface StartupSessionHarness {
	readonly cwd: string;
	readonly modelRegistry: ModelRegistry;
	create(options?: StartupSessionOptions): StartupSessionFixture;
}

/** Real base-SHA AgentSession and persistence, with only the model provider scripted. */
export function useStartupSessionHarness(): StartupSessionHarness {
	let shared: TempDir;
	let directory: TempDir;
	let auth: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	beforeAll(() => {
		shared = TempDir.createSync("omp-startup-shared-");
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "startup-test-key");
		modelRegistry = new ModelRegistry(auth, shared.join("models.yml"), { cacheDbPath: shared.join("models.db") });
	});
	beforeEach(() => {
		directory = TempDir.createSync("omp-startup-session-");
	});
	afterEach(async () => {
		try {
			for (const session of sessions.splice(0)) await session.dispose();
		} finally {
			vi.restoreAllMocks();
			directory.removeSync();
		}
	});
	afterAll(() => {
		auth.close();
		shared.removeSync();
	});
	return {
		get cwd() {
			return directory.path();
		},
		get modelRegistry() {
			return modelRegistry;
		},
		create(options = {}) {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled startup-test model");
			const mock = createMockModel({ handler: () => ({ content: ["Startup test completed"] }), ...options.mock });
			const agent = new Agent({
				getApiKey: () => "startup-test-key",
				convertToLlm,
				...options.agent,
				initialState: { model, systemPrompt: [system], tools: [], messages: options.messages ?? [] },
				streamFn: mock.stream,
			});
			const sessionManager = options.sessionManager ?? SessionManager.inMemory(directory.path());
			const session = new AgentSession({
				agent,
				sessionManager,
				modelRegistry,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"advisor.enabled": false,
					...options.settings,
				}),
				...options.config,
			});
			session.subscribe(() => {});
			sessions.push(session);
			return { session, sessionManager, agent, mock };
		},
	};
}

export async function inlineStartupExtensionRunner(
	harness: StartupSessionHarness,
	manager: SessionManager,
	factory: ExtensionFactory,
): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, harness.cwd, new EventBus(), runtime, "startup-test");
	return new ExtensionRunner([extension], runtime, harness.cwd, manager, harness.modelRegistry);
}
