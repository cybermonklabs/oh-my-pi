import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";

export const WAIT_MS = 5_000;

export function createDropTestSession(responses: MockHandler[], retry = false) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({ responses });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": retry,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		}),
		modelRegistry,
	});
	const cleanups: (() => void)[] = [];
	return {
		session,
		modelRegistry,
		mock,
		onDispose(cleanup: () => void) {
			cleanups.push(cleanup);
		},
		hold() {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			cleanups.push(release.resolve);
			return {
				reached: reached.promise,
				release: release.resolve,
				wait: () => {
					reached.resolve();
					return release.promise;
				},
			};
		},
		async [Symbol.asyncDispose]() {
			for (const cleanup of cleanups) cleanup();
			try {
				await session.dispose();
			} finally {
				authStorage.close();
			}
		},
	};
}

/** Await Q's start without letting an unexpectedly rejected/completed Q go unobserved. */
export async function startLater(session: AgentSession): Promise<{ done: Promise<boolean> }> {
	const started = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") started.resolve();
	});
	const done = session.prompt("later");
	try {
		await withTimeout(
			Promise.race([
				started.promise,
				done.then(() => {
					throw new Error("Q settled without starting");
				}),
			]),
			WAIT_MS,
			"Q never started",
		);
		return { done };
	} finally {
		unsubscribe();
	}
}
