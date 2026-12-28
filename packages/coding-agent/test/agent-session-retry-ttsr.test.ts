/**
 * The retry's own run is interrupted by a TTSR rule (plan v5.3 §5 row 4; §3b `run end begins`, `successor
 * registration`; §3d `end-done`, `successor-done`). The first request fails with a retryable 503 and is retried; the
 * retry's run streams output that breaks a rule, so the TTSR coordinator aborts it and schedules its delayed task,
 * which schedules the child continuation (source `ttsr-interrupt`) whose run continues the turn. The interrupted run's
 * end decides nothing: the attempt goes to that follow-up work, and the work's end (an answer, or no reply) decides.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentEvent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DispatchHold, Message, Model } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, shouldRenderAbortReason } from "@oh-my-pi/pi-coding-agent/session/messages";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TtsrCoordinator } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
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
/** What the retry's run streams: it breaks {@link NO_UNWRAP}, so the TTSR coordinator interrupts the run. */
const VIOLATION = "let val = result.unwrap(";
const CONTINUATION_ANSWER = "Fixed: the value is read with expect().";
const CONTINUATION_STOPPED = "The continuation's run stops before it sends.";
/** What the unrelated later turn streams before the user aborts it. */
const SECOND_TURN_TEXT = "Working on the second task.";
/** The delay the TTSR coordinator schedules its delayed task with (TT:797). */
const TTSR_DELAY_MS = 50;
/** Upper bound for a hold the scenario reaches on every tree: turns a hang into a named failure. */
const HOLD_MS = 10_000;
/** Upper bound for the waits a probe is about: past it the wait is reported as `hung`. */
const HANG_MS = 5_000;

const NO_UNWRAP: Rule = {
	name: "no-unwrap",
	path: "/tmp/no-unwrap.md",
	content: "Do not use .unwrap()",
	condition: ["\\.unwrap\\("],
	_source: { provider: "test", providerName: "test", path: "/tmp/no-unwrap.md", level: "project" },
};

function textOf(message: AgentMessage | Message): string {
	if (!("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block =>
			typeof block === "object" &&
			block !== null &&
			"type" in block &&
			block.type === "text" &&
			"text" in block &&
			typeof block.text === "string"
				? block.text
				: "",
		)
		.join("");
}

/**
 * A provider response that streams `text` and ends aborted once the run's signal aborts, as a provider stream does when
 * its request is cancelled. The partial and the final reply share one timestamp: the TTSR coordinator finds an
 * interrupted reply in the agent's messages by it.
 */
function abortableTextStream(
	model: Model,
	signal: AbortSignal | undefined,
	text: string,
	onEnd: () => void,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const timestamp = Date.now();
	const reply = (body: string, stopReason: "stop" | "aborted"): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text: body }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp,
	});
	queueMicrotask(() => {
		stream.push({ type: "start", partial: reply("", "stop") });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: reply(text, "stop") });
		const end = () => {
			onEnd();
			stream.push({ type: "error", reason: "aborted", error: reply(text, "aborted") });
		};
		if (signal?.aborted) end();
		else signal?.addEventListener("abort", end, { once: true });
	});
	return stream;
}

/** `returned`, `hung` (still pending after {@link HANG_MS}), or `threw: <message>`. */
async function outcome(promise: Promise<unknown>): Promise<string> {
	const hung = new Error("hung");
	return withTimeout(
		promise.then(() => "returned"),
		HANG_MS,
		hung,
	).catch(error => (error === hung ? "hung" : `threw: ${error instanceof Error ? error.message : String(error)}`));
}

describe("AgentSession retry whose own run a TTSR rule interrupts", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-ttsr-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-ttsr-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		modelRegistry.clearSuppressedSelectors();
		sessions = [];
		managers = [];
	});

	afterEach(async () => {
		for (const activeSession of sessions.splice(0).reverse()) {
			await activeSession.dispose();
		}
		for (const manager of managers.splice(0).reverse()) {
			await manager.close();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		fixtureDir.removeSync();
	});

	/**
	 * A session whose first request fails with a retryable 503, whose retry's run (the second request) breaks
	 * {@link NO_UNWRAP} and is interrupted, and whose TTSR continuation's run is gated at its model call: held until
	 * `releaseContinuation` (`"hold"`) or stopped before it sends (`"stop"`). The continuation's answer is the mock's
	 * second response.
	 *
	 * - `heldEnds`: run ends whose goal accounting (`GoalRuntime.onAgentEnd`, the first wait of every end's
	 *   maintenance) is held, by index among run ends: 0 the first request's, 1 the interrupted run's.
	 * - `scheduleBeforeInterruptedEnd`: the interrupted run is held after its reply's `message_end` and before its
	 *   `agent_end` (in the loop's awaited `onChatUsage` telemetry hook) until the TTSR continuation is scheduled.
	 * - `holdInterruptedContinuation`: the retry's continuation, whose run is the interrupted one, does not return until
	 *   `releaseInterruptedContinuation`; a continuation coalesced into it waits with it.
	 * - `failDelayedTask`: the TTSR delayed task throws as it appends its injection, before it schedules the child.
	 * - `ttsrDelay`: the delay the TTSR delayed task is scheduled with (`schedulePostPromptTask`'s `scheduler.wait`) is
	 *   held until `releaseTtsrDelay`, then runs on (`"hold"`) or rejects without an abort (`"reject"`).
	 */
	function createTtsrRetrySession(options: {
		continuation: "hold" | "stop";
		/** The repair's run, and each continuation after it, gets an empty stop instead of {@link CONTINUATION_ANSWER}. */
		emptyStopsAfterRepair?: boolean;
		/**
		 * False: the requests after the interrupted one report no dispatch, as a stream function that reads no dispatch
		 * hold (an extension's own SDK, a native bridge) does.
		 */
		reportsRepairDispatch?: boolean;
		heldEnds?: readonly number[];
		scheduleBeforeInterruptedEnd?: boolean;
		holdInterruptedContinuation?: boolean;
		failDelayedTask?: boolean;
		ttsrDelay?: "hold" | "reject";
		/**
		 * An unrelated later turn: its request (the third) streams {@link SECOND_TURN_TEXT} until the run is aborted, and
		 * the `willContinue` of each run end settled after `beginSecondTurn` is recorded (the extension agent_end
		 * notification).
		 */
		secondTurn?: boolean;
	}) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const mock = createMockModel({
			responses: [
				{ throw: RETRIABLE_SERVER_ERROR },
				...(options.emptyStopsAfterRepair
					? Array.from({ length: 4 }, () => ({ content: [] }))
					: [{ content: [CONTINUATION_ANSWER] }]),
			],
		});
		/** Releases every hold, so a probe that failed midway leaves nothing waiting. */
		const teardown = Promise.withResolvers<void>();
		const until = (gate: Promise<void>) => Promise.race([gate, teardown.promise]);

		let requests = 0;
		let interruptedStreamEnded = false;
		let interruptedEndEmitted = false;
		let continuationScheduledBeforeInterruptedEnd: boolean | undefined;
		const continuationScheduled = Promise.withResolvers<void>();
		const interruptedRunHeld = Promise.withResolvers<void>();
		let interruptedRunHoldTaken = false;
		// The session's TTSR coordinator: its resume gate, and whether an interruption is pending.
		let coordinator: TtsrCoordinator | undefined;
		const ttsrDelayHeld = Promise.withResolvers<void>();
		const releaseTtsrDelay = Promise.withResolvers<void>();
		let ttsrDelayTaken = false;
		let ttsrDelayRejected = false;
		const secondTurnRequestSent = Promise.withResolvers<void>();
		/** For each run end settled after `beginSecondTurn`: whether it was published as continuing. */
		const secondTurnEnds: boolean[] = [];
		/** The assistant replies the agent published after `beginSecondTurn`, one entry for each published event. */
		const secondTurnReplies: AssistantMessage[] = [];
		// The session subscribes to the agent more than once (its own handler, and the one that records which reply a
		// tool result answers), and the spy below wraps every listener, so one published event reaches this collector
		// once for each subscriber. Count the event, not the delivery: a second publish is a different event.
		const countedReplyEvents = new Set<AgentEvent>();
		let secondTurnStarted = false;
		if (options.ttsrDelay) {
			const wait = scheduler.wait.bind(scheduler);
			vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
				if (!ttsrDelayTaken && delay === TTSR_DELAY_MS && coordinator?.abortPending) {
					ttsrDelayTaken = true;
					ttsrDelayHeld.resolve();
					await until(releaseTtsrDelay.promise);
					if (options.ttsrDelay === "reject") {
						ttsrDelayRejected = true;
						throw new Error("The delay of the TTSR delayed task failed.");
					}
				}
				return wait(delay, waitOptions);
			});
		}
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			// The session's conversion, so the continuation's request carries the TTSR injection as a production one does.
			convertToLlm,
			streamFn: (streamModel, context, streamOptions) => {
				if (requests < 2 || options.reportsRepairDispatch !== false) {
					(streamOptions?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				}
				if (++requests === 2) {
					return abortableTextStream(streamModel, streamOptions?.signal, VIOLATION, () => {
						interruptedStreamEnded = true;
					});
				}
				if (requests === 3 && options.secondTurn) {
					secondTurnRequestSent.resolve();
					return abortableTextStream(streamModel, streamOptions?.signal, SECOND_TURN_TEXT, () => {});
				}
				return mock.stream(streamModel, context, streamOptions);
			},
			...(options.scheduleBeforeInterruptedEnd
				? {
						telemetry: {
							// The loop awaits this after it publishes a reply's message_end and before the run's agent_end.
							onChatUsage: async () => {
								if (!interruptedStreamEnded || interruptedRunHoldTaken) return;
								interruptedRunHoldTaken = true;
								interruptedRunHeld.resolve();
								await until(continuationScheduled.promise);
							},
						},
					}
				: {}),
		});

		// The handlers of each message_end and agent_end, so a probe can wait for the session to finish handling one (an end
		// routine and what its finish reports) without polling.
		const handlersOf = new Map<AgentEvent, unknown[]>();
		const interruptedReplyEnd = Promise.withResolvers<AgentEvent>();
		const interruptedEnd = Promise.withResolvers<AgentEvent>();
		// The interrupted run's reply: aborted, carrying the text that broke the rule.
		const isInterruptedReply = (message: AgentMessage) =>
			message.role === "assistant" && message.stopReason === "aborted" && textOf(message).includes(VIOLATION);
		const subscribe = agent.subscribe.bind(agent);
		vi.spyOn(agent, "subscribe").mockImplementation(listener =>
			subscribe(event => {
				const handled: unknown = listener(event);
				if (event.type === "message_end" || event.type === "agent_end") {
					const handlers = handlersOf.get(event) ?? [];
					handlers.push(handled);
					handlersOf.set(event, handlers);
				}
				if (event.type === "message_end" && isInterruptedReply(event.message)) interruptedReplyEnd.resolve(event);
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					secondTurnStarted &&
					!countedReplyEvents.has(event)
				) {
					countedReplyEvents.add(event);
					secondTurnReplies.push(event.message);
				}
				if (event.type === "agent_end" && event.messages.some(isInterruptedReply)) {
					interruptedEndEmitted = true;
					interruptedEnd.resolve(event);
				}
				return handled;
			}),
		);
		/** Resolves once every handler of `event` (a message_end or an agent_end) has finished. */
		const eventHandled = async (event: AgentEvent): Promise<void> => {
			await Promise.allSettled((handlersOf.get(event) ?? []).map(handled => Promise.resolve(handled)));
		};
		const interruptedEndHandled = async (): Promise<void> => eventHandled(await interruptedEnd.promise);
		const interruptedReplyHandled = async (): Promise<void> => eventHandled(await interruptedReplyEnd.promise);

		// The TTSR delayed task appends its injection and schedules the child continuation in the same synchronous step.
		let delayedTaskFailed = false;
		const appendMessage = agent.appendMessage.bind(agent);
		vi.spyOn(agent, "appendMessage").mockImplementation(message => {
			const injection =
				message.role === "custom" && "customType" in message && message.customType === "ttsr-injection";
			if (injection && options.failDelayedTask) {
				delayedTaskFailed = true;
				throw new Error("The TTSR delayed task failed before it scheduled its continuation.");
			}
			appendMessage(message);
			if (injection) {
				continuationScheduledBeforeInterruptedEnd ??= !interruptedEndEmitted;
				continuationScheduled.resolve();
			}
		});

		// Every `agent.continue` the session makes (a continuation that claims the agent for a run); the retry's
		// continuation, whose run is the interrupted one, can be held after it returns.
		const interruptedContinuationReturned = Promise.withResolvers<void>();
		const releaseInterruptedContinuation = Promise.withResolvers<void>();
		let continueCalls = 0;
		const continueRun = agent.continue.bind(agent);
		let interruptedContinuationHeld = false;
		vi.spyOn(agent, "continue").mockImplementation(async (signal, continueOptions) => {
			continueCalls++;
			await continueRun(signal, continueOptions);
			if (!options.holdInterruptedContinuation || interruptedContinuationHeld || !interruptedStreamEnded) return;
			interruptedContinuationHeld = true;
			interruptedContinuationReturned.resolve();
			await until(releaseInterruptedContinuation.promise);
		});

		const continuationAtModelCall = Promise.withResolvers<void>();
		const releaseContinuation = Promise.withResolvers<void>();
		let continuationModelCalls = 0;
		agent.addBeforeModelCall(async context => {
			if (!context.messages.some(message => textOf(message).includes(NO_UNWRAP.content))) return undefined;
			continuationModelCalls++;
			continuationAtModelCall.resolve();
			if (options.continuation === "stop") return { stop: true, reason: CONTINUATION_STOPPED };
			await until(releaseContinuation.promise);
			return undefined;
		});

		const heldEnds = options.heldEnds ?? [];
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
				await until(end.release.promise);
			}
			return onAgentEnd.apply(this, args);
		});

		// Captures the session's TTSR coordinator.
		const checkMessageUpdate = TtsrCoordinator.prototype.checkMessageUpdate;
		vi.spyOn(TtsrCoordinator.prototype, "checkMessageUpdate").mockImplementation(function (
			this: TtsrCoordinator,
			event: AgentEvent,
		) {
			coordinator = this;
			return checkMessageUpdate.call(this, event);
		});

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(NO_UNWRAP);
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		managers.push(sessionManager);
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
			ttsrManager,
			...(options.secondTurn
				? {
						extensionRunner: {
							hasHandlers: (type: string) => type === "agent_end",
							emit: async (event: { type: string; willContinue?: boolean }) => {
								if (event.type === "agent_end" && secondTurnStarted) {
									secondTurnEnds.push(event.willContinue === true);
								}
								return undefined;
							},
							emitBeforeAgentStart: async () => undefined,
						} as never,
					}
				: {}),
		});
		sessions.push(session);
		const retryEvents: string[] = [];
		const retryStarts: number[] = [];
		const retryEnds: Array<{ attempt: number; success: boolean }> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retryEvents.push(`start ${event.attempt}`);
				retryStarts.push(event.attempt);
			}
			if (event.type === "auto_retry_end") {
				retryEvents.push(`end ${event.attempt}: ${event.success ? "success" : event.finalError}`);
				retryEnds.push({ attempt: event.attempt, success: event.success });
			}
		});
		return {
			session,
			agent,
			eventHandled,
			interruptedReplyHandled,
			retryEvents,
			retryStarts,
			retryEnds,
			ends,
			teardown,
			requests: () => requests,
			continuationModelCalls: () => continuationModelCalls,
			continueCalls: () => continueCalls,
			delayedTaskFailed: () => delayedTaskFailed,
			ttsrDelayRejected: () => ttsrDelayRejected,
			ttsrDelayHeld,
			releaseTtsrDelay,
			secondTurnRequestSent,
			secondTurnEnds,
			secondTurnReplies,
			beginSecondTurn: () => {
				secondTurnStarted = true;
			},
			continuationScheduledBeforeInterruptedEnd: () => continuationScheduledBeforeInterruptedEnd,
			continuationScheduled,
			interruptedRunHeld,
			interruptedEndHandled,
			continuationAtModelCall,
			releaseContinuation,
			interruptedContinuationReturned,
			releaseInterruptedContinuation,
			/** The TTSR resume gate after the run, or why it could not be read. */
			resumeGate: () =>
				coordinator === undefined
					? "unknown: the TTSR coordinator was never seen"
					: coordinator.resumeGate === undefined
						? "cleared"
						: "pending",
		};
	}

	it("hands attempt 1 from the interrupted retry run's end to its TTSR continuation, whose answer recovers it", async () => {
		// The interrupted run's end is held in its goal accounting until the TTSR continuation is scheduled and its run
		// waits at its model call; then that end finishes, and only then does the continuation's run answer.
		const held = createTtsrRetrySession({ continuation: "hold", heldEnds: [1] });
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		let retryEventsAfterInterruptedEnd: string[] | undefined;
		try {
			await withTimeout(held.ends[0]!.held.promise, HOLD_MS, "The interrupted run's end was not held");
			await withTimeout(
				held.continuationAtModelCall.promise,
				HOLD_MS,
				"The TTSR continuation's run did not reach its model call",
			);
			held.ends[0]!.release.resolve();
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			retryEventsAfterInterruptedEnd = [...held.retryEvents];
			held.releaseContinuation.resolve();
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			retryEventsAfterInterruptedEnd,
			retryEvents: held.retryEvents,
			requests: held.requests(),
			last: held.session.getLastAssistantMessage()?.content,
			prompt,
			idle,
			isRetrying: held.session.isRetrying,
			isStreaming: held.session.isStreaming,
		}).toEqual({
			// The interrupted run's end decided nothing: its continuation's work holds the attempt.
			retryEventsAfterInterruptedEnd: ["start 1"],
			retryEvents: ["start 1", "end 1: success"],
			requests: 3,
			last: [{ type: "text", text: CONTINUATION_ANSWER }],
			prompt: "returned",
			idle: "returned",
			isRetrying: false,
			isStreaming: false,
		});
	});

	// The repair carries on the interrupted run's turn, outside every end's scope: its run takes the attempt the end of
	// the interrupted run holds, whether or not its request reports that it left, so the empty stop cap the repair's run
	// then reaches ends that attempt once.
	it.each([
		["a repair whose request reports its dispatch", true],
		["a repair whose request reports no dispatch", false],
	] as const)(
		"closes the retry once at the empty stop cap after a TTSR repair (%s)",
		async (_label, reportsRepairDispatch) => {
			const held = createTtsrRetrySession({
				continuation: "hold",
				emptyStopsAfterRepair: true,
				reportsRepairDispatch,
			});
			held.releaseContinuation.resolve();
			try {
				expect(await outcome(held.session.prompt("First task."))).toBe("returned");
				expect(await outcome(held.session.waitForIdle())).toBe("returned");
				expect(held.requests()).toBe(6);
				expect(held.retryEvents).toEqual([
					"start 1",
					expect.stringContaining("end 1: Assistant returned empty stop"),
				]);
			} finally {
				held.teardown.resolve();
			}
		},
	);

	it("settles the retry once, returns from waitForIdle and clears the TTSR resume gate when the continuation's run ends before it sends", async () => {
		// The continuation's run is stopped at its model call before any request goes out: no reply, no message_end.
		const held = createTtsrRetrySession({ continuation: "stop" });
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		try {
			await withTimeout(
				held.continuationAtModelCall.promise,
				HOLD_MS,
				"The TTSR continuation's run did not reach its model call",
			);
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			// The continuation's run reached its model call once and was stopped there: it sent nothing.
			continuationModelCalls: held.continuationModelCalls(),
			retryStarts: held.retryStarts,
			retryEnds: held.retryEnds,
			prompt,
			idle,
			resumeGate: held.resumeGate(),
			isRetrying: held.session.isRetrying,
			requests: held.requests(),
		}).toEqual({
			continuationModelCalls: 1,
			retryStarts: [1],
			retryEnds: [{ attempt: 1, success: false }],
			prompt: "returned",
			idle: "returned",
			resumeGate: "cleared",
			isRetrying: false,
			requests: 2,
		});
	});

	it("settles the retry once, after its TTSR continuation, when that continuation was scheduled before the interrupted run ended and completes without a run", async () => {
		// The interrupted run is held between its reply's end and its run's end until the TTSR delayed task has scheduled
		// the child continuation, so the child exists before the interrupted run's end begins and joins the retry's
		// still-active continuation (it starts no run of its own). That continuation is held until the interrupted run's
		// end routine has finished, so the child is still pending then.
		const held = createTtsrRetrySession({
			continuation: "hold",
			scheduleBeforeInterruptedEnd: true,
			holdInterruptedContinuation: true,
		});
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		let retryEventsWhileContinuationPending: string[] | undefined;
		try {
			await withTimeout(
				held.interruptedRunHeld.promise,
				HOLD_MS,
				"The interrupted run was not held after its reply",
			);
			await withTimeout(held.continuationScheduled.promise, HOLD_MS, "The TTSR continuation was not scheduled");
			await withTimeout(held.interruptedContinuationReturned.promise, HOLD_MS, "The interrupted run did not end");
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			retryEventsWhileContinuationPending = [...held.retryEvents];
			held.releaseInterruptedContinuation.resolve();
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			// The control that this probe sees the order it names: the child was scheduled before the interrupted run's
			// agent_end, and it ran no model call of its own.
			continuationScheduledBeforeInterruptedEnd: held.continuationScheduledBeforeInterruptedEnd(),
			continuationModelCalls: held.continuationModelCalls(),
			requests: held.requests(),
			retryEventsWhileContinuationPending,
			retryStarts: held.retryStarts,
			retryEnds: held.retryEnds,
			prompt,
			idle,
			resumeGate: held.resumeGate(),
			isRetrying: held.session.isRetrying,
		}).toEqual({
			continuationScheduledBeforeInterruptedEnd: true,
			continuationModelCalls: 0,
			requests: 2,
			// The interrupted run's end decided nothing while its continuation was pending.
			retryEventsWhileContinuationPending: ["start 1"],
			retryStarts: [1],
			retryEnds: [{ attempt: 1, success: false }],
			prompt: "returned",
			idle: "returned",
			resumeGate: "cleared",
			isRetrying: false,
		});
	});

	it("settles the retry once, returns from waitForIdle and clears the TTSR resume gate when the TTSR delayed task fails before it schedules the continuation", async () => {
		// Plan row 4: the resume gate also resolves when the delayed task fails before scheduling the child, and the
		// delayed task is follow-up work of the interrupted run's end like the child is.
		const held = createTtsrRetrySession({ continuation: "stop", failDelayedTask: true });
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			delayedTaskFailed: held.delayedTaskFailed(),
			continuationModelCalls: held.continuationModelCalls(),
			requests: held.requests(),
			retryStarts: held.retryStarts,
			retryEnds: held.retryEnds,
			prompt,
			idle,
			resumeGate: held.resumeGate(),
			isRetrying: held.session.isRetrying,
		}).toEqual({
			delayedTaskFailed: true,
			continuationModelCalls: 0,
			requests: 2,
			retryStarts: [1],
			retryEnds: [{ attempt: 1, success: false }],
			prompt: "returned",
			idle: "returned",
			resumeGate: "cleared",
			isRetrying: false,
		});
	});

	it("settles the retry once, returns from waitForIdle and clears the TTSR resume gate when the delay of the TTSR delayed task rejects", async () => {
		// The `scheduler.wait` the delayed task is scheduled with rejects without an abort (no throw inside the task), after
		// the interrupted run's end has finished: that end left the attempt to the delayed task, which ends having
		// scheduled nothing.
		const held = createTtsrRetrySession({ continuation: "stop", ttsrDelay: "reject" });
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		let retryEventsAfterInterruptedEnd: string[] | undefined;
		try {
			await withTimeout(held.ttsrDelayHeld.promise, HOLD_MS, "The delay of the TTSR delayed task was not held");
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			retryEventsAfterInterruptedEnd = [...held.retryEvents];
			held.releaseTtsrDelay.resolve();
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			ttsrDelayRejected: held.ttsrDelayRejected(),
			continuationModelCalls: held.continuationModelCalls(),
			requests: held.requests(),
			retryEventsAfterInterruptedEnd,
			retryStarts: held.retryStarts,
			retryEnds: held.retryEnds,
			prompt,
			idle,
			resumeGate: held.resumeGate(),
			isRetrying: held.session.isRetrying,
		}).toEqual({
			ttsrDelayRejected: true,
			continuationModelCalls: 0,
			requests: 2,
			// The interrupted run's end decided nothing while the delayed task was pending.
			retryEventsAfterInterruptedEnd: ["start 1"],
			retryStarts: [1],
			retryEnds: [{ attempt: 1, success: false }],
			prompt: "returned",
			idle: "returned",
			resumeGate: "cleared",
			isRetrying: false,
		});
	});

	it("stops a later user-aborted turn as a terminal abort, not as TTSR self-repair, after the delay of the TTSR delayed task rejected", async () => {
		// The first part is the delay-rejection scenario above, bounded: where the rejected delay leaves the first prompt
		// waiting, an abort releases it so the later turn can still be observed, and `firstPrompt` reports the wait as it
		// stood. Then an unrelated turn's request is in flight when the user aborts it.
		const held = createTtsrRetrySession({ continuation: "stop", ttsrDelay: "reject", secondTurn: true });
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		try {
			await withTimeout(held.ttsrDelayHeld.promise, HOLD_MS, "The delay of the TTSR delayed task was not held");
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			held.releaseTtsrDelay.resolve();
		} finally {
			held.teardown.resolve();
		}
		const firstPrompt = await outcome(first);
		if (firstPrompt === "hung") await held.session.abort();
		const retryEndsBeforeSecondTurn = held.retryEnds.length;
		held.beginSecondTurn();
		const second = held.session.prompt("Second task.");
		second.catch(() => {});
		await withTimeout(held.secondTurnRequestSent.promise, HOLD_MS, "The second turn's request was not sent");
		const secondTurnAbort = await outcome(held.session.abort());
		const secondPrompt = await outcome(second);
		const idle = secondPrompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		const last = held.session.getLastAssistantMessage();
		expect({
			firstPrompt,
			secondTurnAbort,
			secondPrompt,
			idle,
			// Whether each run end settled during the second turn was published as continuing.
			secondTurnEnds: held.secondTurnEnds,
			retryStarts: held.retryStarts,
			retryEndsDuringSecondTurn: held.retryEnds.length - retryEndsBeforeSecondTurn,
			requests: held.requests(),
			continuationModelCalls: held.continuationModelCalls(),
			secondTurnReplies: held.secondTurnReplies.map(reply => reply.stopReason),
			lastIsSecondTurnReply: last !== undefined && last === held.secondTurnReplies[0],
			// A user abort's reason is shown; a TTSR interruption's is suppressed (AS:7331).
			abortShown: last ? shouldRenderAbortReason(last) : "no reply",
			isTtsrAbortPending: held.session.isTtsrAbortPending,
			isRetrying: held.session.isRetrying,
		}).toEqual({
			firstPrompt: "returned",
			secondTurnAbort: "returned",
			secondPrompt: "returned",
			idle: "returned",
			// One end, terminal: the abort stops the turn and schedules no TTSR self-repair.
			secondTurnEnds: [false],
			retryStarts: [1],
			retryEndsDuringSecondTurn: 0,
			requests: 3,
			continuationModelCalls: 0,
			secondTurnReplies: ["aborted"],
			lastIsSecondTurnReply: true,
			abortShown: true,
			isTtsrAbortPending: false,
			isRetrying: false,
		});
	});

	it("ends the retry once as cancelled, schedules no TTSR continuation and clears the TTSR resume gate when the user cancels the retry while the delayed task waits", async () => {
		// The interrupted run's end has handed attempt 1 to the TTSR follow-up work, whose delayed task still waits in its
		// delay. The user cancels the retry; then the delay resolves.
		const held = createTtsrRetrySession({ continuation: "hold", ttsrDelay: "hold" });
		// A continuation's run that does start passes its model call at once, so a request it makes is counted.
		held.releaseContinuation.resolve();
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		let retryEventsAfterInterruptedEnd: string[] | undefined;
		let continueCallsBeforeCancel = 0;
		try {
			await withTimeout(held.ttsrDelayHeld.promise, HOLD_MS, "The delay of the TTSR delayed task was not held");
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			retryEventsAfterInterruptedEnd = [...held.retryEvents];
			continueCallsBeforeCancel = held.continueCalls();
			held.session.abortRetry();
			held.releaseTtsrDelay.resolve();
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			retryEventsAfterInterruptedEnd,
			retryEvents: held.retryEvents,
			continueCallsAfterCancel: held.continueCalls() - continueCallsBeforeCancel,
			continuationModelCalls: held.continuationModelCalls(),
			requests: held.requests(),
			prompt,
			idle,
			resumeGate: held.resumeGate(),
			isRetrying: held.session.isRetrying,
		}).toEqual({
			// The interrupted run's end decided nothing: the TTSR follow-up work held the attempt.
			retryEventsAfterInterruptedEnd: ["start 1"],
			retryEvents: ["start 1", "end 1: Retry cancelled"],
			continueCallsAfterCancel: 0,
			continuationModelCalls: 0,
			requests: 2,
			prompt: "returned",
			idle: "returned",
			resumeGate: "cleared",
			isRetrying: false,
		});
	});

	it("binds the TTSR interruption to the interrupted run's own end, not to a foreign agent_end that arrives first, and the continuation's answer recovers attempt 1", async () => {
		// While the interruption is pending and the interrupted run is held after its reply (before its agent_end), and once
		// the session has handled that reply's message_end, an external agent_end arrives and is handled. Only then does
		// the delayed task schedule the child continuation, so the child is registered before the interrupted run's end
		// begins. The foreign end marked the retry's continuation's turn ended, so the child waits for that continuation
		// instead of joining it, and then runs. Its run waits at its model call until the interrupted run's end has
		// finished.
		const held = createTtsrRetrySession({
			continuation: "hold",
			scheduleBeforeInterruptedEnd: true,
			ttsrDelay: "hold",
		});
		const first = held.session.prompt("First task.");
		first.catch(() => {});
		let retryEventsAfterInterruptedEnd: string[] | undefined;
		try {
			await withTimeout(held.ttsrDelayHeld.promise, HOLD_MS, "The delay of the TTSR delayed task was not held");
			await withTimeout(
				held.interruptedRunHeld.promise,
				HOLD_MS,
				"The interrupted run was not held after its reply",
			);
			await withTimeout(held.interruptedReplyHandled(), HOLD_MS, "The interrupted run's reply was not handled");
			const foreignEnd: AgentEvent = { type: "agent_end", messages: [] };
			held.agent.emitExternalEvent(foreignEnd);
			await withTimeout(held.eventHandled(foreignEnd), HOLD_MS, "The foreign agent_end was not handled");
			held.releaseTtsrDelay.resolve();
			await withTimeout(held.continuationScheduled.promise, HOLD_MS, "The TTSR continuation was not scheduled");
			await withTimeout(
				held.continuationAtModelCall.promise,
				HOLD_MS,
				"The TTSR continuation's run did not reach its model call",
			);
			await withTimeout(held.interruptedEndHandled(), HOLD_MS, "The interrupted run's end did not finish");
			retryEventsAfterInterruptedEnd = [...held.retryEvents];
			held.releaseContinuation.resolve();
		} finally {
			held.teardown.resolve();
		}
		const prompt = await outcome(first);
		const idle = prompt === "returned" ? await outcome(held.session.waitForIdle()) : "not reached";
		expect({
			// The control that this probe sees the order it names: the child was registered before the interrupted run's
			// agent_end.
			continuationScheduledBeforeInterruptedEnd: held.continuationScheduledBeforeInterruptedEnd(),
			retryEventsAfterInterruptedEnd,
			retryEvents: held.retryEvents,
			requests: held.requests(),
			last: held.session.getLastAssistantMessage()?.content,
			prompt,
			idle,
			isRetrying: held.session.isRetrying,
			isStreaming: held.session.isStreaming,
		}).toEqual({
			continuationScheduledBeforeInterruptedEnd: true,
			// Neither the foreign end nor the interrupted run's end decided anything: the child holds the attempt.
			retryEventsAfterInterruptedEnd: ["start 1"],
			retryEvents: ["start 1", "end 1: success"],
			requests: 3,
			last: [{ type: "text", text: CONTINUATION_ANSWER }],
			prompt: "returned",
			idle: "returned",
			isRetrying: false,
			isStreaming: false,
		});
	});
});
