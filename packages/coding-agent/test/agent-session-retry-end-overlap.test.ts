import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { dispatchWhenOpen, reportDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const OLDER_PROMPT = "Older task.";
const WAITING_PROMPT = "Prompt waiting for the core.";
const FRESH_PROMPT = "Fresh SDK task.";
const FRESH_ANSWER = "The fresh task answered.";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
const noop = (): void => {};

function requestedPrompts(mock: MockModel, from = 0): (string | undefined)[] {
	return mock.calls.slice(from).map(call => {
		const user = call.context.messages.findLast(message => message.role === "user");
		return typeof user?.content === "string"
			? user.content
			: user?.content.find(block => block.type === "text")?.text;
	});
}

function sdkPrompt(agent: Agent, text: string): Promise<void> {
	return agent.prompt([{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }]);
}

function holdOlderResponse() {
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const releaseResponse = (): void => release.resolve();
	const respond: MockHandler = async (_context, options) => {
		const signal = options?.signal;
		if (signal?.aborted) releaseResponse();
		else signal?.addEventListener("abort", releaseResponse, { once: true });
		requested.resolve();
		try {
			await withTimeout(release.promise, BOUND_MS, "Older mock response was not released");
			return signal?.aborted
				? { stopReason: "aborted", errorMessage: "Older request stopped." }
				: { content: ["The older task answered."] };
		} finally {
			signal?.removeEventListener("abort", releaseResponse);
		}
	};
	return { requested: requested.promise, release: releaseResponse, respond };
}

describe("AgentSession Stop scope", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let sessionToDispose: AgentSession | undefined;

	afterEach(async () => {
		try {
			if (sessionToDispose) {
				await withTimeout(sessionToDispose.dispose(), BOUND_MS, "Session disposal did not finish");
			}
		} finally {
			sessionToDispose = undefined;
			vi.restoreAllMocks();
			authStorage?.close();
			authStorage = undefined;
			tempDir?.removeSync();
			tempDir = undefined;
		}
	});

	async function createSession(responses: MockHandler[], beforeAgentStart?: (prompt: string) => Promise<void>) {
		tempDir = TempDir.createSync("@pi-retry-stop-scope-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses, handler: { content: ["Unscripted request."] } });
		const agent = new Agent({
			getApiKey: requestModel => modelRegistry.resolver(requestModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: (requestModel, context, options) =>
				dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => {
					reportDispatch(options?.beforeDispatch);
					return mock.stream(requestModel, context, options);
				}),
		});
		const extensionRunner = beforeAgentStart
			? { hasHandlers: () => false, emitBeforeAgentStart: beforeAgentStart }
			: undefined;
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions")),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessionToDispose = session;
		return { session, agent, mock };
	}

	async function overlappingEnds(stopBeforeFailure: boolean) {
		const older = holdOlderResponse();
		const olderEnd = Promise.withResolvers<void>();
		const freshEnd = Promise.withResolvers<void>();
		const releaseOlderEnd = Promise.withResolvers<void>();
		const releaseFreshEnd = Promise.withResolvers<void>();
		const { session, agent, mock } = await createSession([
			older.respond,
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: [FRESH_ANSWER] },
		]);
		const original = GoalRuntime.prototype.onAgentEnd;
		let calls = 0;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (this: GoalRuntime, ...args) {
			const call = ++calls;
			if (call === 1) {
				olderEnd.resolve();
				await withTimeout(releaseOlderEnd.promise, BOUND_MS, "Older run end was not released");
			} else if (call === 2) {
				freshEnd.resolve();
				await withTimeout(releaseFreshEnd.promise, BOUND_MS, "Fresh 503 end was not released");
			}
			return original.apply(this, args);
		});
		const olderRun = sdkPrompt(agent, OLDER_PROMPT);
		void olderRun.catch(noop);
		let stop: Promise<void> | undefined;
		let fresh: Promise<void> | undefined;
		try {
			await withTimeout(older.requested, BOUND_MS, "Older request did not go out");
			stop = session.abort();
			void stop.catch(noop);
			await withTimeout(olderEnd.promise, BOUND_MS, "Older run end did not open");
			await withTimeout(olderRun, BOUND_MS, "Older core was not idle");
			if (stopBeforeFailure) {
				releaseOlderEnd.resolve();
				await withTimeout(stop, BOUND_MS, "Stop did not finish before the fresh prompt");
			}
			fresh = sdkPrompt(agent, FRESH_PROMPT);
			void fresh.catch(noop);
			await withTimeout(freshEnd.promise, BOUND_MS, "Fresh 503 end did not open");
			await withTimeout(fresh, BOUND_MS, "Fresh core was not idle");
			expect(requestedPrompts(mock)).toEqual([OLDER_PROMPT, FRESH_PROMPT]);
			releaseOlderEnd.resolve();
			await withTimeout(stop, BOUND_MS, "Stop waited for the fresh 503 end");
			releaseFreshEnd.resolve();
			await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not become idle after the failure");
			return requestedPrompts(mock);
		} finally {
			older.release();
			releaseOlderEnd.resolve();
			releaseFreshEnd.resolve();
			await withTimeout(Promise.allSettled([olderRun, stop, fresh]), BOUND_MS, "Run cleanup did not finish");
		}
	}

	it("End control: retries the fresh 503 whose end opens after Stop finishes", async () => {
		expect(await overlappingEnds(true)).toEqual([OLDER_PROMPT, FRESH_PROMPT, FRESH_PROMPT]);
	});

	it("End overlap: retries the fresh 503 whose end opens before the older Stop finishes", async () => {
		expect(await overlappingEnds(false)).toEqual([OLDER_PROMPT, FRESH_PROMPT, FRESH_PROMPT]);
	});

	async function stopAtFailure(stop: boolean) {
		const { session, agent, mock } = await createSession([
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: [FRESH_ANSWER] },
		]);
		const sawError = Promise.withResolvers<void>();
		let stopped: Promise<void> | undefined;
		const unsubscribe = agent.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant" || event.message.stopReason !== "error")
				return;
			if (stop && !stopped) {
				stopped = session.abort();
				void stopped.catch(noop);
			}
			sawError.resolve();
		});
		try {
			await withTimeout(sdkPrompt(agent, FRESH_PROMPT), BOUND_MS, "First core run failed to settle");
			await withTimeout(sawError.promise, BOUND_MS, "The actual retryable provider error did not reach message_end");
			await withTimeout(stopped ?? Promise.resolve(), BOUND_MS, "Stop did not finish");
			await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not settle");
			return requestedPrompts(mock);
		} finally {
			unsubscribe();
		}
	}

	it("Policy control: a real 503 retries without a stop after the provider reply", async () => {
		expect(await stopAtFailure(false)).toEqual([FRESH_PROMPT, FRESH_PROMPT]);
	});

	it("Policy entry: a stop after the provider 503 but before agent_end forbids a retry", async () => {
		expect(await stopAtFailure(true)).toEqual([FRESH_PROMPT]);
	});
});
