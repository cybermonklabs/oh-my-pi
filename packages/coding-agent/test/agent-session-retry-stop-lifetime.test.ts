import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { DispatchHold } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const BOUND_MS = 10_000;
const STOP_BOUND_MS = 1_000;
const BACKOFF_MS = 2_000;
const RETRYABLE_ERROR = "503 service unavailable: overloaded_error";
const RETRY_ANSWER = "Unrelated task recovered.";
const UNRELATED_PROMPT = "Answer the unrelated request.";
const STOP_REASON = "Stop the first request";
const TEST_KEY = "test-key";

const carries = (messages: readonly AgentMessage[], text: string): boolean => JSON.stringify(messages).includes(text);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0)) {
			await cleanup();
		}
	} finally {
		vi.restoreAllMocks();
	}
});

async function createSession(responses: MockHandler[]) {
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	const dir = TempDir.createSync("@pi-retry-stop-lifetime-");
	const authStorage = await AuthStorage.create(path.join(dir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model");
	authStorage.keys.setRuntime("anthropic", TEST_KEY);
	const mock = createMockModel({ responses, handler: { content: ["Unexpected extra request."] } });
	const agent = new Agent({
		getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (requestModel, context, options) => {
			(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
			return mock.stream(requestModel, context, options);
		},
	});
	const sessionManager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
	const session = new AgentSession({
		agent,
		sessionManager,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": BACKOFF_MS,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
			"features.unexpectedStopDetection": "none",
		}),
	});
	cleanups.push(async () => {
		try {
			await withTimeout(session.dispose(), BOUND_MS, "Session disposal did not finish");
		} finally {
			authStorage.close();
			dir.removeSync();
		}
	});
	const retryStarted = Promise.withResolvers<number>();
	const retryEnds: Array<{ success: boolean; finalError: string | undefined }> = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarted.resolve(event.delayMs);
		if (event.type === "auto_retry_end") {
			retryEnds.push({ success: event.success, finalError: event.finalError });
		}
	});
	return { session, mock, authStorage, retryStarted, retryEnds };
}

async function runStopRace(withStop: boolean) {
	const firstSent = Promise.withResolvers<void>();
	const finishFirstRequest = Promise.withResolvers<void>();
	const stopReachedIdleWait = Promise.withResolvers<void>();
	const releaseStop = Promise.withResolvers<void>();
	let firstWasAborted = false;
	const { session, mock, retryStarted, retryEnds } = await createSession([
		async (_context, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("The first provider request has no abort signal");
			signal.addEventListener("abort", () => finishFirstRequest.resolve(), { once: true });
			firstSent.resolve();
			await withTimeout(finishFirstRequest.promise, BOUND_MS, "First provider request did not finish");
			firstWasAborted = signal.aborted;
			return signal.aborted
				? { stopReason: "aborted", errorMessage: STOP_REASON }
				: { content: ["First request finished."] };
		},
		{ throw: RETRYABLE_ERROR },
		{ content: [RETRY_ANSWER] },
	]);
	const waitForCoreIdle = session.agent.waitForIdle.bind(session.agent);
	let holdNextIdleWait = false;
	vi.spyOn(session.agent, "waitForIdle").mockImplementation(async () => {
		const hold = holdNextIdleWait;
		holdNextIdleWait = false;
		await waitForCoreIdle();
		if (hold) {
			stopReachedIdleWait.resolve();
			await withTimeout(releaseStop.promise, BOUND_MS, "Stop's core idle wait was not released");
		}
	});
	const firstEnded = Promise.withResolvers<void>();
	const unrelatedEnded = Promise.withResolvers<undefined>();
	session.subscribe(event => {
		if (event.type !== "agent_end") return;
		if (carries(event.messages, UNRELATED_PROMPT)) unrelatedEnded.resolve(undefined);
		else firstEnded.resolve();
	});

	let stop: Promise<void> | undefined;
	let stopElapsedMs = 0;
	let callsAtStop = 0;
	let announcedDelay: number | undefined;
	try {
		const first = session.agent.prompt("Answer the first request.");
		await withTimeout(firstSent.promise, BOUND_MS, "First provider request did not start");
		if (withStop) {
			holdNextIdleWait = true;
			const startedAt = performance.now();
			stop = session.abort({ reason: STOP_REASON }).then(() => {
				stopElapsedMs = performance.now() - startedAt;
				callsAtStop = mock.calls.length;
			});
		} else {
			finishFirstRequest.resolve();
		}
		await withTimeout(first, BOUND_MS, "First agent run did not finish");
		expect(firstWasAborted).toBe(withStop);
		await withTimeout(firstEnded.promise, BOUND_MS, "First request did not publish its end");
		if (stop) {
			await withTimeout(
				Promise.race([stopReachedIdleWait.promise, stop]),
				BOUND_MS,
				"Stop neither reached its core idle wait nor settled",
			);
		}

		// Let the stopped run finish before the new SDK request fails, so its end cannot mistake the new failure for its own.
		await withTimeout(session.agent.prompt(UNRELATED_PROMPT), BOUND_MS, "Unrelated agent run did not finish");
		announcedDelay = await withTimeout(
			Promise.race([retryStarted.promise, unrelatedEnded.promise]),
			BOUND_MS,
			"The unrelated failure neither started retrying nor published its end",
		);
	} finally {
		finishFirstRequest.resolve();
		releaseStop.resolve();
	}
	if (stop) await withTimeout(stop, BOUND_MS, "Stop did not settle");
	await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not settle after the unrelated request");
	return {
		stopElapsedMs,
		callsAtStop,
		announcedDelay,
		unrelatedRequests: mock.calls.filter(call => carries(call.context.messages, UNRELATED_PROMPT)).length,
		answer: session.getLastAssistantMessage()?.content,
		retryEnds,
	};
}

describe("Stop and prompt setup during another task's retry", () => {
	it("control: the unrelated request retries after a real backoff when no Stop is in flight", async () => {
		const { announcedDelay, unrelatedRequests, answer, retryEnds } = await runStopRace(false);
		expect(announcedDelay).toBeGreaterThan(STOP_BOUND_MS);
		expect({ unrelatedRequests, answer, retryEnds }).toEqual({
			unrelatedRequests: 2,
			answer: [{ type: "text", text: RETRY_ANSWER }],
			retryEnds: [{ success: true, finalError: undefined }],
		});
	});

	it("settles Stop within one second while the unrelated request backs off", async () => {
		const { stopElapsedMs } = await runStopRace(true);
		expect(stopElapsedMs).toBeLessThan(STOP_BOUND_MS);
	});

	it("sends the unrelated retry after Stop settles and returns its answer", async () => {
		const { callsAtStop, unrelatedRequests, answer, retryEnds } = await runStopRace(true);
		expect(callsAtStop).toBeLessThan(3);
		expect({ unrelatedRequests, answer, retryEnds }).toEqual({
			unrelatedRequests: 2,
			answer: [{ type: "text", text: RETRY_ANSWER }],
			retryEnds: [{ success: true, finalError: undefined }],
		});
	});

	async function cancelRetryAfterSetupFailures(failures: number) {
		const { authStorage, session, mock, retryStarted, retryEnds } = await createSession([
			{ throw: RETRYABLE_ERROR },
			{ content: [RETRY_ANSWER] },
		]);
		await withTimeout(session.agent.prompt(UNRELATED_PROMPT), BOUND_MS, "Retryable agent run did not finish");
		const delay = await withTimeout(retryStarted.promise, BOUND_MS, "The retry was not announced");
		expect(delay).toBeGreaterThan(STOP_BOUND_MS);
		expect(session.isRetrying).toBe(true);
		if (failures > 0) {
			authStorage.keys.removeRuntime("anthropic");
			try {
				for (let index = 0; index < failures; index++) {
					await expect(
						withTimeout(
							session.prompt(`Cannot send prompt ${index + 1}.`),
							BOUND_MS,
							"Prompt setup did not finish",
						),
					).rejects.toThrow("No API key found for anthropic");
				}
			} finally {
				authStorage.keys.setRuntime("anthropic", TEST_KEY);
			}
		}
		expect(mock.calls).toHaveLength(1);
		const retryingBeforeCancel = session.isRetrying;
		session.abortRetry();
		await withTimeout(session.waitForIdle(), BOUND_MS, "Session did not settle after Cancel Retry");
		return { retryingBeforeCancel, requests: mock.calls.length, retryEnds };
	}

	const cancelledRetry = {
		retryingBeforeCancel: true,
		requests: 1,
		retryEnds: [{ success: false, finalError: "Retry cancelled" }],
	};

	it("control: Cancel Retry stops the SDK request's retry with no failed setup", async () => {
		expect(await cancelRetryAfterSetupFailures(0)).toEqual(cancelledRetry);
	});

	it("keeps the SDK request's retry visible and cancellable after prompt setup throws", async () => {
		expect(await cancelRetryAfterSetupFailures(3)).toEqual(cancelledRetry);
	});
});
