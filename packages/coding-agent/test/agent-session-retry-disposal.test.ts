/**
 * Disposal of a session whose retry is open (retry cut (1) plan v5.3, §5 row 2; §3b `dispose begins`, `dispose
 * cancels`, `dispose detaches`; §3d `dispose-begin`, `cancel{stopped, final}`).
 *
 * `beginDispose` hands an attempt that no live run holds to the disposal, which keeps it (`disposing` takes no newer
 * run's evidence) until the dispose's own cancellation settles it with the stop or cut-off the dispose chooses: a stop
 * ends the turn with a `Retry cancelled` record, a cut-off leaves the failed attempt as the turn's tail. An attempt a
 * live run holds stays that run's, and the run's exit settles it with the cancellation's intent, also an exit with no
 * `agent_end`, exactly once and with nothing left waiting.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, Usage } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const violations: string[] = [];
beforeEach(() => {
	violations.length = 0;
	retryOwnershipChecks.onViolation = violation => violations.push(violation);
});
afterEach(() => {
	retryOwnershipChecks.onViolation = undefined;
	expect(violations).toEqual([]);
});

const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
/** The `finalError` of a cancelled retry, and the error of the record a stop ends its turn with. */
const RETRY_CANCELLED = "Retry cancelled";
/** Why the retry's run fails in its queue dequeue once the disposal aborts it there. */
const DEQUEUE_FAILED = "The queue gate failed as the session went away";
/** An upper bound that turns a hang into a failure; nothing waits for it to pass. */
const BOUND_MS = 10_000;

type StoredAssistantTurn = { stopReason: AssistantMessage["stopReason"]; errorMessage: string | undefined };

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Resolves once `signal` aborts (at once if it already has). */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (!signal || signal.aborted) resolve();
	else signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

describe("AgentSession disposal of an open retry", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-disposal-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-disposal-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	/**
	 * A persisted session whose retry continuation can be held at the 1 ms delay it is scheduled with (the first such
	 * wait after the retry is announced). The hold ends when released or when the wait's signal aborts, as the real
	 * wait does. Its `streamFn` reports dispatch to the loop's hold before calling the mock, as a transport does.
	 */
	function createDisposalSession(responses: MockHandler[]) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestModel, context, options) => {
				(options?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				return mock.stream(requestModel, context, options);
			},
		});
		const settledEnds: AgentMessage[][] = [];
		const extensionRunner = {
			hasHandlers: (type: string) => type === "agent_end",
			emit: async (event: { type: string; messages?: AgentMessage[] }) => {
				if (event.type === "agent_end" && event.messages) settledEnds.push(event.messages);
				return undefined;
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		sessions.push(session);
		const retryEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryEvents.push(`start ${event.attempt}`);
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
			}
		});
		const retryContinuation = {
			hold: false,
			taken: false,
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (delay === 1 && retryContinuation.hold && !retryContinuation.taken && retryEvents.length > 0) {
				retryContinuation.taken = true;
				retryContinuation.held.resolve();
				await Promise.race([retryContinuation.release.promise, aborted(waitOptions?.signal ?? undefined)]);
			}
			await wait(delay, waitOptions);
		});
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return {
			session,
			mock,
			retryEvents,
			retryContinuation,
			settledEnds,
			/** The assistant turns the session file holds on its branch, read back as `omp --restore` reads them. */
			async storedAssistantTurns(): Promise<StoredAssistantTurn[]> {
				const reopened = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
				try {
					return reopened
						.getBranch()
						.flatMap(entry =>
							entry.type === "message" && entry.message.role === "assistant"
								? [{ stopReason: entry.message.stopReason, errorMessage: entry.message.errorMessage }]
								: [],
						);
				} finally {
					await reopened.close();
				}
			},
		};
	}

	/**
	 * A task whose request fails with a 503: its retry is announced, and its continuation is held. `first` settles when
	 * the task's prompt does, resolved or rejected: how the prompt settles is not what these probes read.
	 */
	async function openRetryWaiting(responses: MockHandler[]) {
		const held = createDisposalSession([{ throw: RETRIABLE_SERVER_ERROR }, ...responses]);
		held.retryContinuation.hold = true;
		const first = held.session.prompt("First task.").then(
			() => undefined,
			() => undefined,
		);
		await withTimeout(held.retryContinuation.held.promise, BOUND_MS, "The failure armed no retry");
		return { ...held, first };
	}

	const failedAttempt: StoredAssistantTurn = {
		stopReason: "error",
		errorMessage: expect.stringContaining(RETRIABLE_SERVER_ERROR),
	};
	const stopRecord: StoredAssistantTurn = { stopReason: "aborted", errorMessage: RETRY_CANCELLED };

	it('ends a waiting retry with one "Retry cancelled" and a stop record when the dispose stops the turn', async () => {
		const held = await openRetryWaiting([]);
		await withTimeout(held.session.dispose({ ownedJobsEnd: "stop" }), BOUND_MS, "The dispose did not return");
		await withTimeout(held.first, BOUND_MS, "The task did not settle");
		const stored = await held.storedAssistantTurns();
		expect({
			retryEvents: held.retryEvents,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			tail: stored.slice(-2),
			stored,
		}).toEqual({
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			retrying: false,
			calls: 1,
			tail: [failedAttempt, stopRecord],
			stored: expect.any(Array),
		});
	});

	it('ends a waiting retry with one "Retry cancelled" and no stop record when the dispose cuts the turn off', async () => {
		const held = await openRetryWaiting([]);
		await withTimeout(held.session.dispose(), BOUND_MS, "The dispose did not return");
		await withTimeout(held.first, BOUND_MS, "The task did not settle");
		const stored = await held.storedAssistantTurns();
		expect({
			retryEvents: held.retryEvents,
			retrying: held.session.isRetrying,
			calls: held.mock.calls.length,
			tail: stored.at(-1),
			stopRecords: stored.filter(turn => turn.errorMessage === RETRY_CANCELLED).length,
			stored,
		}).toEqual({
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			retrying: false,
			calls: 1,
			tail: failedAttempt,
			stopRecords: 0,
			stored: expect.any(Array),
		});
	});

	it("keeps a waiting retry with the disposal when another run sends between beginDispose and the stop", async () => {
		// Mutation it catches: evidence moves the attempt out of `disposing` (G33). The other run would then own it, the
		// stop would settle it at that run's exit, and a run's settle writes no stop record.
		const otherSent = Promise.withResolvers<void>();
		const held = await openRetryWaiting([
			async (_context, options) => {
				otherSent.resolve();
				// In flight until the dispose aborts it.
				await aborted(options?.signal);
				return { content: [], stopReason: "aborted", errorMessage: "The other run was stopped." };
			},
		]);
		// Another run of the agent starts while the retry waits and waits in its model-call gate.
		const gateHeld = Promise.withResolvers<void>();
		const releaseGate = Promise.withResolvers<void>();
		let gate = true;
		held.session.agent.addBeforeModelCall(async () => {
			if (!gate) return;
			gate = false;
			gateHeld.resolve();
			await releaseGate.promise;
		});
		const other = held.session.agent.continue().catch(() => {});
		let sentAfterBegin = false;
		try {
			await withTimeout(gateHeld.promise, BOUND_MS, "The other run did not reach its gate");
			held.session.beginDispose();
			releaseGate.resolve();
			await withTimeout(otherSent.promise, BOUND_MS, "The other run sent no request after beginDispose");
			sentAfterBegin = true;
			await withTimeout(held.session.dispose({ ownedJobsEnd: "stop" }), BOUND_MS, "The dispose did not return");
		} finally {
			releaseGate.resolve();
		}
		await withTimeout(other, BOUND_MS, "The other run did not end");
		await withTimeout(held.first, BOUND_MS, "The task did not settle");
		const stored = await held.storedAssistantTurns();
		const failedAt = stored.findIndex(
			turn => turn.stopReason === "error" && turn.errorMessage?.includes(RETRIABLE_SERVER_ERROR),
		);
		const stopsAt = stored.flatMap((turn, index) =>
			turn.stopReason === "aborted" && turn.errorMessage === RETRY_CANCELLED ? [index] : [],
		);
		expect({
			sentAfterBegin,
			calls: held.mock.calls.length,
			retryEvents: held.retryEvents,
			retrying: held.session.isRetrying,
			stopRecords: stopsAt.length,
			stopAfterFailedAttempt: failedAt >= 0 && stopsAt.length === 1 && stopsAt[0]! > failedAt,
			stored,
		}).toEqual({
			sentAfterBegin: true,
			calls: 2,
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			retrying: false,
			stopRecords: 1,
			stopAfterFailedAttempt: true,
			stored: expect.any(Array),
		});
	});

	it.each([
		["stops the turn", { ownedJobsEnd: "stop" as const }],
		["cuts the turn off", {}],
	])(
		"settles the attempt once when its claimed run fails in its queue dequeue with no agent_end, as the dispose %s",
		async (_intent, disposeOptions) => {
			const held = await openRetryWaiting([]);
			const agent = held.session.agent;
			// The retry's run claims the agent on an answer already in the transcript, so it dequeues the queued steer
			// before its loop: its dequeue gate holds it there until the disposal aborts it, then throws, and the run ends
			// with no loop and no `agent_end`.
			agent.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "An answer already in the transcript." }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			});
			agent.steer({ role: "user", content: [{ type: "text", text: "A queued steer." }], timestamp: Date.now() });
			const dequeueHeld = Promise.withResolvers<void>();
			let gate = true;
			agent.addBeforeQueuedMessageDequeueHook(async signal => {
				if (!gate) return;
				gate = false;
				dequeueHeld.resolve();
				await aborted(signal);
				throw new Error(DEQUEUE_FAILED);
			});
			held.retryContinuation.release.resolve();
			await withTimeout(dequeueHeld.promise, BOUND_MS, "The retry's run did not reach its queue dequeue");
			await withTimeout(held.session.dispose(disposeOptions), BOUND_MS, "The dispose did not return");
			await withTimeout(held.session.waitForIdle(), BOUND_MS, "waitForIdle did not return");
			await withTimeout(held.first, BOUND_MS, "The task did not settle");
			expect({
				retrying: held.session.isRetrying,
				calls: held.mock.calls.length,
				ends: held.retryEvents.filter(event => event.startsWith("end ")).length,
				retryEvents: held.retryEvents,
				// The retry's run ended with no `agent_end`: the only settled end is the failed request's.
				settledEnds: held.settledEnds.length,
			}).toEqual({
				retrying: false,
				calls: 1,
				ends: 1,
				retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
				settledEnds: 1,
			});
		},
	);
});
