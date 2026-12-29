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

	async function requestsAfterIdleWait(stop: boolean) {
		const preparing = Promise.withResolvers<void>();
		const resumePreparation = Promise.withResolvers<void>();
		const waitingForIdle = Promise.withResolvers<void>();
		const older = holdOlderResponse();
		const { session, agent, mock } = await createSession(
			[older.respond, { content: ["The waiting prompt answered."] }],
			async prompt => {
				if (prompt !== WAITING_PROMPT) return;
				preparing.resolve();
				await withTimeout(resumePreparation.promise, BOUND_MS, "Prompt preparation was not released");
			},
		);
		const waitForIdle = agent.waitForIdle.bind(agent);
		let watchIdleWait = false;
		vi.spyOn(agent, "waitForIdle").mockImplementation(() => {
			const idle = waitForIdle();
			if (watchIdleWait && agent.state.isStreaming) waitingForIdle.resolve();
			return idle;
		});
		const waiting = session.prompt(WAITING_PROMPT);
		void waiting.catch(noop);
		let olderRun: Promise<void> | undefined;
		try {
			await withTimeout(preparing.promise, BOUND_MS, "Waiting prompt did not reach preparation");
			olderRun = sdkPrompt(agent, OLDER_PROMPT);
			void olderRun.catch(noop);
			await withTimeout(older.requested, BOUND_MS, "Older task did not reach the provider");
			watchIdleWait = true;
			resumePreparation.resolve();
			await withTimeout(waitingForIdle.promise, BOUND_MS, "Waiting prompt did not reach the core idle wait");
			expect(requestedPrompts(mock)).toEqual([OLDER_PROMPT]);
			const requestsBeforeIdle = mock.calls.length;
			if (stop) await withTimeout(session.abort(), BOUND_MS, "Stop did not finish");
			else older.release();
			await withTimeout(waiting, BOUND_MS, "Waiting prompt did not settle");
			await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not become idle");
			return requestedPrompts(mock, requestsBeforeIdle);
		} finally {
			resumePreparation.resolve();
			older.release();
			await withTimeout(Promise.allSettled([waiting, olderRun]), BOUND_MS, "Prompt cleanup did not finish");
		}
	}

	it("H1 control: sends the parked prompt when the core goes idle without Stop", async () => {
		expect(await requestsAfterIdleWait(false)).toEqual([WAITING_PROMPT]);
	});

	it("H1: sends no provider request for a parked prompt revoked by Stop", async () => {
		expect(await requestsAfterIdleWait(true)).toEqual([]);
	});

	async function freshRetryDuringStop(holdStop: boolean) {
		const stopAtGoalCleanup = Promise.withResolvers<void>();
		const releaseStop = Promise.withResolvers<void>();
		const older = holdOlderResponse();
		const { session, agent, mock } = await createSession([
			older.respond,
			{ throw: RETRIABLE_SERVER_ERROR },
			{ content: [FRESH_ANSWER] },
		]);
		const retryEvents: string[] = [];
		const freshTaskSettled = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryEvents.push(`start ${event.attempt}`);
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
				freshTaskSettled.resolve();
			}
			if (
				event.type === "agent_end" &&
				event.isTerminal === true &&
				retryEvents.length === 0 &&
				event.messages.some(
					message => message.role === "assistant" && message.errorMessage?.includes(RETRIABLE_SERVER_ERROR),
				)
			) {
				freshTaskSettled.resolve();
			}
		});
		const onTaskAborted = GoalRuntime.prototype.onTaskAborted;
		vi.spyOn(GoalRuntime.prototype, "onTaskAborted").mockImplementation(async function (
			this: GoalRuntime,
			...args: Parameters<GoalRuntime["onTaskAborted"]>
		) {
			stopAtGoalCleanup.resolve();
			await withTimeout(releaseStop.promise, BOUND_MS, "Stop was not released at goal cleanup");
			return onTaskAborted.apply(this, args);
		});
		const olderRun = sdkPrompt(agent, OLDER_PROMPT);
		void olderRun.catch(noop);
		let stop: Promise<unknown> | undefined;
		try {
			await withTimeout(older.requested, BOUND_MS, "Older task did not reach the provider");
			stop = session.abort();
			void stop.catch(noop);
			await withTimeout(stopAtGoalCleanup.promise, BOUND_MS, "Stop did not reach goal cleanup");
			if (!holdStop) {
				releaseStop.resolve();
				await withTimeout(stop, BOUND_MS, "Stop did not finish before the fresh task");
			}
			expect(requestedPrompts(mock)).toEqual([OLDER_PROMPT]);
			const requestsBeforeFreshTask = mock.calls.length;
			await withTimeout(sdkPrompt(agent, FRESH_PROMPT), BOUND_MS, "Initial SDK run did not finish");
			// Session idle waits for Stop itself. The fresh task can settle while Stop is still held.
			await withTimeout(freshTaskSettled.promise, BOUND_MS, "Fresh task did not settle its provider failure");
			return {
				requests: requestedPrompts(mock, requestsBeforeFreshTask),
				retryEvents: [...retryEvents],
				answer: session.getLastAssistantMessage()?.content,
			};
		} finally {
			older.release();
			releaseStop.resolve();
			await withTimeout(Promise.all([olderRun, stop]), BOUND_MS, "Older task and Stop did not finish");
			await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not become idle");
		}
	}

	const answeredFreshTask = {
		requests: [FRESH_PROMPT, FRESH_PROMPT],
		retryEvents: ["start 1", "end 1: success"],
		answer: [{ type: "text" as const, text: FRESH_ANSWER }],
	};

	it("H3 control: retries a fresh SDK task after the older Stop has finished", async () => {
		expect(await freshRetryDuringStop(false)).toEqual(answeredFreshTask);
	});

	it("H3: retries a fresh SDK task while Stop is still unwinding the older task", async () => {
		expect(await freshRetryDuringStop(true)).toEqual(answeredFreshTask);
	});
});
