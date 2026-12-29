import { afterEach, beforeEach, type Mock, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

/**
 * Sessions, a mock model and the file-log spy for the extension send hold tests
 * (`AgentSession.sendCustomMessage`).
 *
 * The log messages are literals, not imports: a test file that reads only these runs against a tree
 * without the hold API too, and fails there for the reason each row names.
 */
export const HOLD_LOG = "Extension send held for a later delivery";
export const CANCEL_LOG = "Extension send cancelled before delivery";

export type Fields = Record<string, unknown>;

export interface Harness {
	session: AgentSession;
	mock: MockModel;
}

export interface HarnessOptions {
	/** A transcript file on disk, not an in-memory one. */
	persisted?: boolean;
	/** An ACP client bridge that defers agent-initiated turns to the client's next prompt. */
	acp?: boolean;
	/** An extension whose `session_stop` handler runs this: a send made as a run settles. */
	onSessionStop?: () => Promise<void>;
	/** An extension whose `before_agent_start` handler runs this: the preparation of every turn awaits it. */
	onBeforeAgentStart?: () => Promise<void>;
	/** A worker session whose assignment prompt has not arrived yet: only that prompt clears it. */
	awaitingAssignment?: boolean;
}

/**
 * Registers the per-test setup and teardown in the calling `describe`, and returns the helpers. Teardown
 * runs {@link ExtensionSendHarness.beforeDispose}, disposes every session, then runs
 * {@link ExtensionSendHarness.afterDispose} while the log spy still records, so a check there reads what
 * the disposals logged.
 */
export function useExtensionSendHarness() {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let debug: Mock<typeof logger.debug>;
	const sessions: AgentSession[] = [];
	const harnesses: Harness[] = [];
	/** Readings taken before the disposals: a disposal empties what they read. */
	const beforeDispose: (() => void)[] = [];
	/** Checks that read what the disposals log: each runs after every session is disposed. */
	const afterDispose: (() => void)[] = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-ext-send-holds-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		debug = spyOn(logger, "debug");
	});

	afterEach(async () => {
		const errors: unknown[] = [];
		try {
			for (const reading of beforeDispose.splice(0)) reading();
			// Disposal cancels what is still parked, and the log spy must still see it.
			for (const session of sessions.splice(0)) await session.dispose();
			for (const check of afterDispose.splice(0)) {
				try {
					check();
				} catch (error) {
					errors.push(error);
				}
			}
		} finally {
			debug.mockRestore();
			harnesses.length = 0;
			authStorage.close();
			tempDir.removeSync();
			AsyncJobManager.resetForTests();
		}
		if (errors.length > 0) throw errors[0];
	});

	async function createHarness(options?: HarnessOptions): Promise<Harness> {
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ provider: "openai", id: "gpt-test", handler: { content: ["Acknowledged."] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const sessionManager = options?.persisted
			? SessionManager.create(tempDir.path(), path.join(tempDir.path(), `sessions-${sessions.length}`))
			: SessionManager.inMemory(tempDir.path());
		let extensionRunner: ExtensionRunner | undefined;
		const onSessionStop = options?.onSessionStop;
		const onBeforeAgentStart = options?.onBeforeAgentStart;
		if (onSessionStop || onBeforeAgentStart) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					if (onSessionStop) {
						pi.on("session_stop", async () => {
							await onSessionStop();
						});
					}
					if (onBeforeAgentStart) {
						pi.on("before_agent_start", async () => {
							await onBeforeAgentStart();
						});
					}
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"send-at-session-stop",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		}
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(),
			extensionRunner,
			awaitingAssignment: options?.awaitingAssignment,
		});
		sessions.push(session);
		if (options?.acp) session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const harness = { session, mock };
		harnesses.push(harness);
		return harness;
	}

	function records(message: string): Fields[] {
		return debug.mock.calls.filter(call => call[0] === message).map(call => (call[1] ?? {}) as Fields);
	}

	return {
		createHarness,
		records,
		holds: (): Fields[] => records(HOLD_LOG),
		cancellations: (): Fields[] => records(CANCEL_LOG),
		/** Every session this test made, with its mock model. */
		harnesses: harnesses as readonly Harness[],
		beforeDispose,
		afterDispose,
		/** The `logger.debug` spy of the running test. */
		get debug(): Mock<typeof logger.debug> {
			return debug;
		},
		get tempDir(): TempDir {
			return tempDir;
		},
		get authStorage(): AuthStorage {
			return authStorage;
		},
	};
}

/** An extension card: hidden from the transcript view, attributed to the agent. */
export function card(content: string) {
	return { customType: "ext-card", content, display: false, attribution: "agent" as const };
}

/** Waits until `target` is idle with no run left to start. */
export async function settle(target: AgentSession): Promise<void> {
	do {
		await target.waitForIdle();
		await setImmediate();
	} while (target.isStreaming);
}

/** How many model requests carried `text`. */
export function requestsContaining(mock: MockModel, text: string): number {
	return mock.calls.filter(call => JSON.stringify(call.context.messages).includes(text)).length;
}

/** Holds the first model call of `target` until released: a turn that streams while the test acts. */
export function gateFirstModelCall(target: AgentSession) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let gated = false;
	const remove = target.agent.addBeforeModelCallHook(async () => {
		if (gated) return;
		gated = true;
		reached.resolve();
		await release.promise;
	});
	return { reached: reached.promise, release: () => release.resolve(), remove };
}

/** Holds the next `waitForContextReplacement` calls, as a running compaction would. */
export function holdContextReplacement(calls: number) {
	const release = Promise.withResolvers<void>();
	const spy = spyOn(SessionMaintenance.prototype, "waitForContextReplacement");
	for (let i = 0; i < calls; i++) spy.mockImplementationOnce(() => release.promise);
	return { release: () => release.resolve(), restore: () => spy.mockRestore() };
}
