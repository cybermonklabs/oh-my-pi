/**
 * Park and resume of a failure's retry decision (retry-ownership plan v5.3, §4 and §5 row 1).
 *
 * A failure whose retry policy decides while a newer run of the same session is live and has not sent its request
 * (it waits in its model-call gate) is parked on that run: the failure's end routine finishes at once. When that run
 * ends without sending, the parked routine is resumed by a tracked task from its checkpoint, the policy call inside its
 * step, under a resume token that owns what the parked pass owned. These tests read only the session's public
 * behaviour: its retry events, its replies, the model calls, and the collaborators the routine calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, Model } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

/** The exact diagnostic of a Responses request-body-read timeout (`AIError.isRequestBodyReadTimeout`). */
const REQUEST_BODY_READ_TIMEOUT = "Timed out reading request body.";
const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
/** The retry run's own failure: retryable (a 503), and told apart from the first failure by its text. */
const RETRY_RUN_FAILURE = "503 Service Unavailable: the retry's request was refused";
/** Why the newer run ends in its model-call gate, before it sends anything. */
const RUN_SETUP_FAILED = "Request setup failed before send";
const RUN_STOPPED = "Stopped before send";
/** The reason `TurnRecovery.handleResponsesRequestBodyReadTimeout` prunes a timeout it ends as terminal with. */
const TERMINAL_TIMEOUT_PRUNE = "request-body-timeout-terminal";
/** Upper bound that turns a hang into a failure. */
const HANG_MS = 10_000;

/**
 * The stream of a request a Responses endpoint failed with its exact pre-output body-read timeout on a full replay
 * (`AIError.isResponsesRequestBodyReadTimeout`), as `openai-responses.ts` reports it.
 */
function requestBodyReadTimeout(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorStatus: 408,
		errorMessage: REQUEST_BODY_READ_TIMEOUT,
		requestBodyReadTimeoutFullReplay: true,
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: failure });
		stream.push({ type: "error", reason: "error", error: failure });
	});
	return stream;
}

const carries = (messages: readonly AgentMessage[], text: string): boolean => JSON.stringify(messages).includes(text);

describe("AgentSession retry park and resume", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-park-resume-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-park-resume-");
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

	const violations: string[] = [];
	beforeEach(() => {
		violations.length = 0;
		retryOwnershipChecks.onViolation = violation => violations.push(violation);
	});
	afterEach(() => {
		retryOwnershipChecks.onViolation = undefined;
		expect(violations).toEqual([]);
	});

	/**
	 * A session whose run ends can be held as they begin (`GoalRuntime.onAgentEnd` is the first wait of every end's
	 * maintenance), whose settled ends are observed through their extension notification (the session holds its own
	 * `agent_end` frame back while a prompt is open), and whose stream function reports dispatch to the loop's hold
	 * before it answers, as a transport does. `firstCall` answers the first request in place of the mock. `continueTask`
	 * makes a second request of the first prompt's own task while that prompt is still open: a synthetic follow-up,
	 * taken by a session-owned continuation that starts no task and resets nothing.
	 */
	function createEndHoldingSession(
		responses: MockHandler[],
		heldEnds: readonly number[],
		options: { maxRetries?: number; firstCall?: () => AssistantMessageEventStream } = {},
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({ responses });
		let requests = 0;
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel: Model, context, streamOptions) => {
				(streamOptions?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				const request = requests++;
				if (request === 0 && options.firstCall) return options.firstCall();
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settledEnds: AgentMessage[][] = [];
		const settledEndListeners: Array<(messages: AgentMessage[]) => void> = [];
		const extensionRunner = {
			hasHandlers: (type: string) => type === "agent_end",
			emit: async (event: { type: string; messages?: AgentMessage[] }) => {
				if (event.type === "agent_end" && event.messages) {
					settledEnds.push(event.messages);
					for (const listener of settledEndListeners) listener(event.messages);
				}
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
				"retry.maxRetries": options.maxRetries ?? 1,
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
		const ends = heldEnds.map(() => ({
			held: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		let endCount = 0;
		const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
		vi.spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
			this: GoalRuntime,
			...args: Parameters<GoalRuntime["onAgentEnd"]>
		) {
			const end = ends[heldEnds.indexOf(endCount++)];
			if (end) {
				end.held.resolve();
				await end.release.promise;
			}
			return onAgentEnd.apply(this, args);
		});
		const continueTask = async (text: string): Promise<void> => {
			await session.agent.waitForIdle();
			await session.followUp(text, undefined, { synthetic: true });
			session.resumeAfterAskReanswer();
		};
		/** Resolves at the first settled end (seen so far or later) whose messages `matches`. */
		const settledEnd = (matches: (messages: AgentMessage[]) => boolean): Promise<void> => {
			if (settledEnds.some(matches)) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			settledEndListeners.push(messages => {
				if (matches(messages)) resolve();
			});
			return promise;
		};
		return {
			session,
			retryEvents,
			ends,
			continueTask,
			settledEnd,
			requests: () => requests,
			releaseAll: () => {
				for (const end of ends) end.release.resolve();
			},
		};
	}

	/** A run held in its model-call gate: `reached` when it gets there, released by `release`. */
	interface RunGate {
		reached: PromiseWithResolvers<void>;
		release: PromiseWithResolvers<void>;
	}

	/**
	 * Holds the next run to reach its model-call gate there, unsent, until `release`; it then ends there without sending
	 * anything: its gate throws, or stops the run. Later runs pass the gate.
	 */
	function gateNextRun(session: AgentSession, exit: "throws" | "aborts"): RunGate {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armed = true;
		session.agent.addBeforeModelCall(async () => {
			if (!armed) return;
			armed = false;
			reached.resolve();
			await release.promise;
			if (exit === "throws") throw new Error(RUN_SETUP_FAILED);
			session.agent.abort(new Error(RUN_STOPPED));
		});
		return { reached, release };
	}

	/** Waits for the session to go idle; false when it never does (a hang). */
	async function idles(session: AgentSession): Promise<boolean> {
		try {
			await withTimeout(session.waitForIdle(), HANG_MS, "The session never went idle");
			return true;
		} catch {
			return false;
		}
	}

	describe("a Responses request-body-read timeout", () => {
		function spyTimeoutRecovery() {
			// The shake succeeds: the one-shot reduction made the request smaller, so the policy may retry it.
			const shake = vi.spyOn(SessionMaintenance.prototype, "shakeForRequestBodyReadTimeout").mockResolvedValue(true);
			const prune = vi.spyOn(TurnRecovery.prototype, "removeAssistantMessageFromActiveContext");
			return {
				shakes: () => shake.mock.calls.length,
				terminalPrunes: () => prune.mock.calls.filter(call => call[1] === TERMINAL_TIMEOUT_PRUNE).length,
			};
		}

		it("control: with no newer run, shakes once, retries once, and the retry answers with no terminal prune", async () => {
			const recovery = spyTimeoutRecovery();
			const held = createEndHoldingSession([{ content: ["Recovered."] }], [], { firstCall: requestBodyReadTimeout });
			await withTimeout(held.session.prompt("First task."), HANG_MS, "The task did not settle").catch(() => {});
			const idle = await idles(held.session);
			expect({
				idle,
				shakes: recovery.shakes(),
				requests: held.requests(),
				retryEvents: held.retryEvents,
				terminalPrunes: recovery.terminalPrunes(),
				retrying: held.session.isRetrying,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				idle: true,
				shakes: 1,
				requests: 2,
				retryEvents: ["start 1", "end 1: success"],
				terminalPrunes: 0,
				retrying: false,
				last: [{ type: "text", text: "Recovered." }],
			});
		});

		// Plan §5 row 1 "body-read-timeout park → one shake, one retry, success, no prune"; §4 resume re-enters
		// `body-read-timeout` at the nested policy (TR:2727) after the one-shot marker and shake already ran; §3c
		// "nested decided-elsewhere → no prune". 0e85a605: the newer started run supersedes the failure at TR:4333, the
		// nested policy refuses, `terminal()` prunes it, and the run's unsent end decides nothing: no retry.
		// Mutation G32 (resume restarts the step): the one-shot marker then ends the timeout as terminal (no retry, a
		// terminal prune), or a second shake runs.
		it.each(["throws", "aborts"] as const)(
			"parks the timeout on a newer run that has not sent, and when that run's gate %s resumes it: one shake, one retry that answers, no terminal prune",
			async exit => {
				const recovery = spyTimeoutRecovery();
				// A run stopped in its gate before its turn recorded its input hands the follow-up back to the queue: once the
				// retry answered, a new run takes it and gets the third answer.
				const held = createEndHoldingSession(
					[{ content: ["Recovered."] }, { content: ["The follow-up's answer."] }],
					[0],
					{ firstCall: requestBodyReadTimeout },
				);
				const first = held.session.prompt("First task.");
				let idle = false;
				let gate: RunGate | undefined;
				try {
					await withTimeout(held.ends[0]!.held.promise, HANG_MS, "The timeout's end was not held");
					// The newer run waits in its model-call gate: started, its request not sent.
					gate = gateNextRun(held.session, exit);
					await held.continueTask("Second request.");
					await withTimeout(gate.reached.promise, HANG_MS, "The newer run did not reach its gate");
					// The timeout's end goes on, and its retry policy decides while the newer run is live and unsent.
					const timeoutEndSettled = held.settledEnd(
						messages => carries(messages, REQUEST_BODY_READ_TIMEOUT) && !carries(messages, "Second request."),
					);
					held.ends[0]!.release.resolve();
					await withTimeout(timeoutEndSettled, HANG_MS, "The timeout's end did not settle");
					// The newer run ends in its gate, before it sent anything.
					gate.release.resolve();
					idle = await idles(held.session);
				} finally {
					gate?.release.resolve();
					held.releaseAll();
					await withTimeout(first, HANG_MS, "The task did not settle").catch(() => {});
				}
				expect({
					idle,
					shakes: recovery.shakes(),
					requests: held.requests(),
					retryEvents: held.retryEvents,
					terminalPrunes: recovery.terminalPrunes(),
					retrying: held.session.isRetrying,
					last: held.session.getLastAssistantMessage()?.content,
				}).toEqual({
					idle: true,
					shakes: 1,
					requests: exit === "aborts" ? 3 : 2,
					retryEvents: ["start 1", "end 1: success"],
					terminalPrunes: 0,
					retrying: false,
					last: [{ type: "text", text: exit === "aborts" ? "The follow-up's answer." : "Recovered." }],
				});
			},
		);
	});

	describe("follow-up work an end schedules for an open retry", () => {
		/**
		 * The retry run's failure, at its end's compaction check, schedules follow-up work as a compaction continuation
		 * does: a continuation of the session (here a synthetic follow-up and `resumeAfterAskReanswer`, both through the
		 * session's own continuation path, as compaction's `#scheduleAutoContinuePrompt` is), reported as
		 * `continuationScheduled`. Every other check runs as is (compaction is disabled, so it schedules nothing).
		 *
		 * A stand-in, because a real compaction continuation needs a failure no retry policy parks here: an error turn is
		 * compacted only for an overflow or a payload rejection (threshold compaction skips error turns,
		 * `SessionMaintenance.checkCompaction`), the `retryable` policy refuses an overflow (`isRetryableError`), and the
		 * only policies that take one are the hard-error fallbacks, which need a configured fallback chain.
		 */
		function scheduleFollowUpAtRetryRunCompaction(session: AgentSession) {
			let scheduled = 0;
			const check = SessionMaintenance.prototype.checkCompaction;
			vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
				this: SessionMaintenance,
				...args: Parameters<SessionMaintenance["checkCompaction"]>
			) {
				const [message] = args;
				if (message.errorMessage === RETRY_RUN_FAILURE && scheduled === 0) {
					scheduled++;
					await session.followUp("Continue after the compaction.", undefined, { synthetic: true });
					session.resumeAfterAskReanswer();
					return { continuationScheduled: true };
				}
				return check.apply(this, args);
			});
			const policy = vi.spyOn(TurnRecovery.prototype, "handleRetryableError");
			return {
				scheduled: () => scheduled,
				/** Whether the retry run's failure reached a retry policy (it is the parked decision). */
				retryRunFailureDecided: () =>
					policy.mock.calls.some(([message]) => message.errorMessage === RETRY_RUN_FAILURE),
			};
		}

		const RESPONSES: MockHandler[] = [
			{ throw: RETRIABLE_SERVER_ERROR },
			{ throw: RETRY_RUN_FAILURE },
			{ content: ["Continued."] },
		];

		it("control: with no newer run, the follow-up its own end scheduled answers and settles the open retry", async () => {
			const held = createEndHoldingSession(RESPONSES, [1], { maxRetries: 2 });
			const followUp = scheduleFollowUpAtRetryRunCompaction(held.session);
			const first = held.session.prompt("First task.");
			let idle = false;
			try {
				// The retry run's end is held; auto-retry is turned off (the `set_auto_retry` session API) before its
				// policy reads the setting.
				await withTimeout(held.ends[0]!.held.promise, HANG_MS, "The retry run's end was not held");
				held.session.setAutoRetryEnabled(false);
				held.ends[0]!.release.resolve();
				idle = await idles(held.session);
			} finally {
				held.releaseAll();
				await withTimeout(first, HANG_MS, "The task did not settle").catch(() => {});
			}
			expect({
				idle,
				followUps: followUp.scheduled(),
				requests: held.requests(),
				retryEvents: held.retryEvents,
				retrying: held.session.isRetrying,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				idle: true,
				followUps: 1,
				requests: 3,
				retryEvents: ["start 1", "end 1: success"],
				retrying: false,
				last: [{ type: "text", text: "Continued." }],
			});
		});

		// Plan §5 row 1 "resumed routine registers compaction / empty-stop successors under its token"; §3b successor
		// registration ("a resumed routine's scope holds its resume token"); §3d `end-done` → `handoff`, then the
		// successor's evidence or its end decides. The retry run's 503 (attempt 1 open and announced) parks on a newer
		// run waiting unsent in its gate. While it is parked, auto-retry is turned off: the resumed `retryable` step's
		// policy then declines before it decides (the enabled check precedes `decide`, §3c), so the resume token still
		// owns the attempt when the routine's compaction check schedules the follow-up. That follow-up is the attempt's
		// successor, and its answer settles the attempt. With auto-retry on, the resumed policy decides `eligible` and
		// begins attempt 2 (`begin`), and every decline after `begin` settles the attempt itself (TR:4869, 4903/4913,
		// 4930/4940, 4950), so no follow-up of a resumed routine is ever an attempt's successor; an empty-stop retry
		// (AS:7867) comes before every checkpoint, so no resumed routine schedules one.
		// 0e85a605: the newer started run supersedes the failure (AS:8026), the newer run's unsent end leaves the open
		// retry alone (`#endsRetry`), and nothing settles attempt 1: a hang.
		it("settles the open retry when the follow-up work its resumed end scheduled answers", async () => {
			const held = createEndHoldingSession(RESPONSES, [1], { maxRetries: 2 });
			const followUp = scheduleFollowUpAtRetryRunCompaction(held.session);
			const first = held.session.prompt("First task.");
			let idle = false;
			let gate: RunGate | undefined;
			try {
				await withTimeout(held.ends[0]!.held.promise, HANG_MS, "The retry run's end was not held");
				// The newer run waits in its model-call gate: started, its request not sent.
				gate = gateNextRun(held.session, "throws");
				await held.continueTask("Second request.");
				await withTimeout(gate.reached.promise, HANG_MS, "The newer run did not reach its gate");
				const retryRunEndSettled = held.settledEnd(
					messages => carries(messages, RETRY_RUN_FAILURE) && !carries(messages, "Second request."),
				);
				held.ends[0]!.release.resolve();
				await withTimeout(retryRunEndSettled, HANG_MS, "The retry run's end did not settle");
				// Parked; the resumed policy will find auto-retry off.
				held.session.setAutoRetryEnabled(false);
				gate.release.resolve();
				idle = await idles(held.session);
			} finally {
				gate?.release.resolve();
				held.releaseAll();
				await withTimeout(first, HANG_MS, "The task did not settle").catch(() => {});
			}
			expect({
				idle,
				parkedDecision: followUp.retryRunFailureDecided(),
				followUps: followUp.scheduled(),
				requests: held.requests(),
				retryEvents: held.retryEvents,
				retrying: held.session.isRetrying,
				last: held.session.getLastAssistantMessage()?.content,
			}).toEqual({
				idle: true,
				parkedDecision: true,
				followUps: 1,
				requests: 3,
				retryEvents: ["start 1", "end 1: success"],
				retrying: false,
				last: [{ type: "text", text: "Continued." }],
			});
		});
	});
});
