/**
 * Cancellation of an open retry (retry cut (1) plan v5.3, §5 row 6; §3c `cancel`, `decide`, `begin`; §3b `abort;
 * disconnect-first switch, /new, manual compaction` and `public cancel`; §3d `cancel{stopped, final}`; §4 `Cancelled
 * tokens`).
 *
 * A cancellation drops every parked failure, cancels every live end routine and resume (what they decide from then on
 * decides nothing), and closes the open attempt at once unless a live run owns it. That run's next exit (its reply,
 * its end, its observer-reported end when the session no longer hears its `agent_end`) closes it then, with the
 * cancellation's intent. `Retry cancelled` is written only for a sequence that announced a start, and a stop ends the
 * turn with a `Retry cancelled` record only when neither a run nor a run end owned the attempt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import type { DispatchHold, Message } from "@oh-my-pi/pi-ai";
import type { UsageLimitMarkResult } from "@oh-my-pi/pi-ai/auth/types";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	ModelRouter,
	type RouteAnswer,
	type RouteCandidate,
	type RouteRequest,
} from "@oh-my-pi/pi-coding-agent/session/model-router";
import { retryOwnershipChecks } from "@oh-my-pi/pi-coding-agent/session/retry-ownership";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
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
/** A usage limit: its failure's end records the limit, and the retry policy awaits that record before it decides. */
const USAGE_LIMIT_429 = "429 Too Many Requests: usage_limit_reached: The usage limit has been reached";
/** The model-cooldown guard's refusal of a request to a cooling route: the turn goes on in a new run on another. */
const COOLING_ROUTE_HOLD = "The route is cooling; no request goes to anthropic/claude-sonnet-4-5 for now.";
/** A byte-limit rejection: no retry takes it, an active goal's end consults the hard-error fallback, then compaction. */
const PAYLOAD_ERROR_MESSAGE =
	"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)";
/** A context overflow on a 200k window: no retry takes it; the run's end compacts and continues. */
const CONTEXT_OVERFLOW = "prompt is too long: 250000 tokens > 200000 maximum";
/** Why a newer run is stopped in its model-call gate, before its request goes out. */
const RUN_STOPPED = "Stopped before send";
/** The `finalError` of a cancelled retry, and the error of the record a stop ends its turn with. */
const RETRY_CANCELLED = "Retry cancelled";
/** The local failure a retry's continuation reports when it completed without its run settling the attempt. */
const CONTINUATION_ENDED_WITHOUT_RUN = "The retry's continuation ended without starting a run.";
/** An upper bound that turns a hang into a failure; nothing waits for it to pass. */
const BOUND_MS = 10_000;

const noop = (): void => {};

const carries = (messages: readonly AgentMessage[], text: string): boolean => JSON.stringify(messages).includes(text);

/** Resolves once `signal` aborts (at once if it already has). */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (!signal || signal.aborted) resolve();
	else signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

/** Whether `promise` settles within the bound: the bound only turns a hang into a recorded `false`. */
async function settlesWithinBound(promise: Promise<unknown>): Promise<boolean> {
	try {
		await withTimeout(promise, BOUND_MS, "bound");
		return true;
	} catch {
		return false;
	}
}

/**
 * Older turns large enough that a compaction has something to summarize: four ~10k-token answers, each followed by a
 * user message, so the turns before the kept recent window can be cut.
 */
function summarizablePriorTurns(): Message[] {
	const text = "lorem ipsum ".repeat(4000);
	return Array.from({ length: 4 }, (): Message[] => [
		{
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 1000,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1050,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		},
		{ role: "user", content: "next", timestamp: Date.now() },
	]).flat();
}

describe("AgentSession retry cancellation", () => {
	let tempDir: TempDir;
	let fixtureDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];

	beforeAll(async () => {
		fixtureDir = TempDir.createSync("@pi-retry-cancel-fixture-");
		authStorage = await AuthStorage.create(path.join(fixtureDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-cancel-");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		await authStorage.credentials.remove("anthropic");
		authStorage.keys.removeRuntime("anthropic");
		authStorage.keys.removeRuntime("openai");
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
	 * A persisted session whose run ends can be held as they begin (`GoalRuntime.onAgentEnd`, the first wait of every
	 * end's maintenance), whose settled ends are seen through the extension runner's `agent_end` emit, and whose retry
	 * continuations are counted at the 1 ms wait they are scheduled with. Its `streamFn` reports dispatch to the loop's
	 * hold before calling the mock, as a transport does. A request past the script answers, so it shows in the calls.
	 *
	 * With `compaction`, a context overflow compacts for real: the mock answers as the session's model (compaction reads
	 * only failures of the model it serves), the branch starts with older turns to summarize, and an extension supplies
	 * the summary at `session_before_compact` once `compaction.release` resolves (no summarizer request goes out).
	 *
	 * With `reportsDispatch`, a request reports its dispatch only when it answers true for the calls the mock took before
	 * it: false as a stream function that reads no dispatch hold (an extension's own SDK, a native bridge) does.
	 */
	function createCancelSession(
		responses: MockHandler[],
		heldEnds: readonly number[],
		settings: Parameters<typeof Settings.isolated>[0] = {},
		options: {
			compaction?: { held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
			reportsDispatch?: (calls: number) => boolean;
		} = {},
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const compaction = options.compaction;
		const mock = createMockModel({
			responses,
			handler: { content: ["Unscripted request."] },
			...(compaction ? { id: model.id, provider: model.provider } : {}),
		});
		const priorTurns = compaction ? summarizablePriorTurns() : [];
		const agent = new Agent({
			getApiKey: requestedModel => modelRegistry.resolver(requestedModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [...priorTurns] },
			streamFn: (requestModel, context, streamOptions) => {
				if (options.reportsDispatch?.(mock.calls.length) !== false) {
					(streamOptions?.beforeDispatch as DispatchHold | undefined)?.onDispatch?.();
				}
				return mock.stream(requestModel, context, streamOptions);
			},
		});
		const settledEnds: AgentMessage[][] = [];
		/** Whether each settled end said its run goes on (`willContinue`), by the index of `settledEnds`. */
		const settledEndContinues: boolean[] = [];
		const settledEndListeners: Array<() => void> = [];
		const extensionRunner = {
			hasHandlers: (type: string) =>
				type === "agent_end" || (compaction !== undefined && type === "session_before_compact"),
			emit: async (event: {
				type: string;
				messages?: AgentMessage[];
				willContinue?: boolean;
				preparation?: CompactionPreparation;
			}) => {
				if (event.type === "agent_end" && event.messages) {
					settledEnds.push(event.messages);
					settledEndContinues.push(event.willContinue === true);
					for (const listener of settledEndListeners) listener();
				}
				if (event.type === "session_before_compact" && event.preparation && compaction) {
					compaction.held.resolve();
					await compaction.release.promise;
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				}
				return undefined;
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		for (const message of priorTurns) sessionManager.appendMessage(message);
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 25,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
				...settings,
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
		/** One entry per retry continuation scheduled (the 1 ms wait it starts with). */
		const continuationWaits: number[] = [];
		/**
		 * Set `delay` to hold the next post-prompt wait of that many ms until `release` resolves, or until the wait's
		 * signal aborts, as the real wait ends then.
		 */
		const delayHold: {
			delay: number | undefined;
			held: PromiseWithResolvers<void>;
			release: PromiseWithResolvers<void>;
		} = { delay: undefined, held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const wait = scheduler.wait.bind(scheduler);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, waitOptions) => {
			if (delay === 1) continuationWaits.push(delay);
			if (delayHold.delay !== undefined && delay === delayHold.delay) {
				delayHold.delay = undefined;
				delayHold.held.resolve();
				await Promise.race([delayHold.release.promise, aborted(waitOptions?.signal ?? undefined)]);
			}
			await wait(delay, waitOptions);
		});
		const continueTask = async (text: string): Promise<void> => {
			await session.agent.waitForIdle();
			await session.followUp(text, undefined, { synthetic: true });
			session.resumeAfterAskReanswer();
		};
		return {
			session,
			sessionManager,
			mock,
			retryEvents,
			ends,
			continuationWaits,
			delayHold,
			continueTask,
			settledEnds,
			/** For each settled end that matches `predicate`, whether it was published as continuing. */
			publicationsWhere(predicate: (messages: AgentMessage[]) => boolean): boolean[] {
				return settledEnds.flatMap((messages, index) => (predicate(messages) ? [settledEndContinues[index]!] : []));
			},
			/** Resolves once a settled end at index `from` or later matches `predicate`. */
			settledEndWhere(predicate: (messages: AgentMessage[]) => boolean, from = 0): Promise<void> {
				const { promise, resolve } = Promise.withResolvers<void>();
				const check = () => {
					if (settledEnds.slice(from).some(predicate)) resolve();
				};
				check();
				settledEndListeners.push(check);
				return promise;
			},
			/** The `Retry cancelled` records a stop ended the turn with, on the stored branch. */
			stopRecords(): number {
				return sessionManager
					.getBranch()
					.filter(
						entry =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.stopReason === "aborted" &&
							entry.message.errorMessage === RETRY_CANCELLED,
					).length;
			},
		};
	}

	it("ends a failure parked on a newer gated run as Retry cancelled at the user's cancel, and schedules nothing", async () => {
		// The retry's own run fails again while a newer run waits in its model-call gate: that failure's decision is
		// parked on the newer run. The user's cancel drops the park and closes the announced attempt once.
		const gateHeld = Promise.withResolvers<void>();
		const releaseGate = Promise.withResolvers<void>();
		const held = createCancelSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: RETRIABLE_SERVER_ERROR }, { content: ["Answer."] }],
			[1],
		);
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; calls: number } | undefined;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(held.ends[0]!.held.promise, BOUND_MS, "The retry run's failure end was not held");
			let gate = true;
			held.session.agent.addBeforeModelCall(async () => {
				if (!gate) return;
				gate = false;
				gateHeld.resolve();
				await releaseGate.promise;
			});
			await held.continueTask("Second request.");
			await withTimeout(gateHeld.promise, BOUND_MS, "The newer run did not reach its gate");
			const settledBefore = held.settledEnds.length;
			held.ends[0]!.release.resolve();
			await withTimeout(
				held.settledEndWhere(messages => !carries(messages, "Second request."), settledBefore),
				BOUND_MS,
				"The retry run's failure end did not settle",
			);
			atCancel = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			releaseGate.resolve();
		} finally {
			for (const end of held.ends) end.release.resolve();
			releaseGate.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			newerRunSent: carries(held.mock.calls[2]?.context.messages ?? [], "Second request."),
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], calls: 2 },
			taskSettled: true,
			idle: true,
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			calls: 3,
			newerRunSent: true,
			continuationsAfterCancel: 0,
			stopRecords: 1,
			retrying: false,
		});
	});

	it("ends the sequence once when the user cancels after attempt 2 began and before it was announced", async () => {
		// The retry's own run fails with a usage limit. Its end records the limit (the record waits on the credential
		// store) and goes on; the retry policy begins attempt 2 and waits for that record before it announces anything.
		const held = createCancelSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: USAGE_LIMIT_429 }, { content: ["Not sent: cancelled."] }],
			[],
		);
		const releaseUsage = Promise.withResolvers<UsageLimitMarkResult>();
		let usageMarks = 0;
		vi.spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			usageMarks++;
			return releaseUsage.promise;
		});
		const record = TurnRecovery.prototype.recordUsageLimitOutcome;
		vi.spyOn(TurnRecovery.prototype, "recordUsageLimitOutcome").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["recordUsageLimitOutcome"]>
		) {
			const recording = record.apply(this, args);
			if (args[0].errorMessage !== USAGE_LIMIT_429) return recording;
			// The end's own accounting step goes on; the record it started stays pending for the policy to await.
			recording.catch(noop);
			return false;
		});
		const policyAtHold = Promise.withResolvers<void>();
		const policy = TurnRecovery.prototype.handleRetryableError;
		vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["handleRetryableError"]>
		) {
			const deciding = policy.apply(this, args);
			if (args[0].errorMessage === USAGE_LIMIT_429) policyAtHold.resolve();
			return deciding;
		});
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; attempt: number; usageMarks: number; calls: number } | undefined;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(policyAtHold.promise, BOUND_MS, "The usage-limit failure reached no retry policy");
			atCancel = {
				retryEvents: [...held.retryEvents],
				attempt: held.session.retryAttempt,
				usageMarks,
				calls: held.mock.calls.length,
			};
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			releaseUsage.resolve({ switched: true });
		} finally {
			releaseUsage.resolve({ switched: true });
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		const ends = held.retryEvents.filter(event => event.startsWith("end "));
		expect({
			atCancel,
			taskSettled,
			idle,
			starts: held.retryEvents.filter(event => event.startsWith("start ")),
			ends: ends.map(event => event.replace(/^end \d+: /, "")),
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], attempt: 2, usageMarks: 1, calls: 2 },
			taskSettled: true,
			idle: true,
			starts: ["start 1"],
			ends: [RETRY_CANCELLED],
			calls: 2,
			continuationsAfterCancel: 0,
			stopRecords: 1,
			retrying: false,
		});
	});

	/**
	 * Holds the first model-router choice made without a key read (the next-route step's choice) after `arm()`, until
	 * released.
	 */
	function holdRouteChoices() {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armed = false;
		const choose = ModelRouter.prototype.choose;
		vi.spyOn(ModelRouter.prototype, "choose").mockImplementation(async function <T extends RouteCandidate>(
			this: ModelRouter,
			request: RouteRequest<T>,
		): Promise<RouteAnswer<T>> {
			if (request.key === false && armed) {
				armed = false;
				held.resolve();
				await release.promise;
			}
			return choose.call(this, request) as Promise<RouteAnswer<T>>;
		});
		return {
			held,
			release,
			arm: () => {
				armed = true;
			},
		};
	}

	it("starts and schedules nothing when the user cancels while a resumed route choice is held", async () => {
		// A cooling-route refusal's end chooses the next route while a newer run waits in its gate: its decision is
		// parked on that run. The newer run is then stopped in its gate, so the parked routine resumes and chooses the
		// route again. The user cancels while that resumed choice is held.
		const gateHeld = Promise.withResolvers<void>();
		const releaseGate = Promise.withResolvers<void>();
		const held = createCancelSession([{ throw: COOLING_ROUTE_HOLD }, { content: ["Not sent: cancelled."] }], [0]);
		const route = holdRouteChoices();
		const first = held.session.prompt("First task.").then(noop, noop);
		let resumedChoiceHeld = false;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(held.ends[0]!.held.promise, BOUND_MS, "The cooling refusal's end was not held");
			let gate = true;
			held.session.agent.addBeforeModelCall(async () => {
				if (!gate) return;
				gate = false;
				gateHeld.resolve();
				await releaseGate.promise;
				held.session.agent.abort(new Error(RUN_STOPPED));
			});
			await held.continueTask("Second request.");
			await withTimeout(gateHeld.promise, BOUND_MS, "The newer run did not reach its gate");
			held.ends[0]!.release.resolve();
			await withTimeout(
				held.settledEndWhere(messages => !carries(messages, "Second request.")),
				BOUND_MS,
				"The cooling refusal's end did not settle",
			);
			route.arm();
			// The newer run ends in its gate without sending: the parked routine resumes at its route choice.
			releaseGate.resolve();
			resumedChoiceHeld = await settlesWithinBound(route.held.promise);
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			route.release.resolve();
		} finally {
			for (const end of held.ends) end.release.resolve();
			releaseGate.resolve();
			route.release.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			resumedChoiceHeld,
			taskSettled,
			idle,
			retryEvents: held.retryEvents,
			// The newer task's own input goes out again once its stopped run restores it; nothing else is sent.
			laterRequestsAreTheNewerTask: held.mock.calls
				.slice(1)
				.every(call => carries(call.context.messages, "Second request.")),
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
		}).toEqual({
			resumedChoiceHeld: true,
			taskSettled: true,
			idle: true,
			retryEvents: [],
			laterRequestsAreTheNewerTask: true,
			continuationsAfterCancel: 0,
			stopRecords: 0,
			retrying: false,
		});
	});

	it("starts and schedules nothing when the user cancels while a failure's own route choice is held", async () => {
		// The same route choice in the failure's first pass, with no newer run: the cancel cancels the end routine that
		// waits there, so the choice it then gets decides nothing.
		const held = createCancelSession([{ throw: COOLING_ROUTE_HOLD }, { content: ["Not sent: cancelled."] }], []);
		const route = holdRouteChoices();
		route.arm();
		const first = held.session.prompt("First task.").then(noop, noop);
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(route.held.promise, BOUND_MS, "The cooling refusal's end chose no route");
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			route.release.resolve();
		} finally {
			route.release.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			taskSettled,
			idle,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
		}).toEqual({
			taskSettled: true,
			idle: true,
			retryEvents: [],
			calls: 1,
			continuationsAfterCancel: 0,
			stopRecords: 0,
			retrying: false,
		});
	});

	/**
	 * A session working on an active goal whose payload rejections consult a configured hard-error fallback (an OpenAI
	 * model with a credential) before compaction. Compaction checks of the rejected turn are recorded.
	 */
	function createGoalPayloadSession(responses: MockHandler[], heldEnds: readonly number[]) {
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
		if (!fallbackModel) throw new Error("Expected bundled openai fallback model to exist");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		const held = createCancelSession(responses, heldEnds, {
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [`${fallbackModel.provider}/${fallbackModel.id}`] },
		});
		const now = Date.now();
		held.session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-cancel",
				objective: "finish the ongoing work",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: now,
				updatedAt: now,
			},
		});
		const rejectedTurnCompactionChecks: string[] = [];
		const checkCompaction = SessionMaintenance.prototype.checkCompaction;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["checkCompaction"]>
		) {
			if (args[0].errorMessage === PAYLOAD_ERROR_MESSAGE) rejectedTurnCompactionChecks.push(args[0].errorMessage);
			return checkCompaction.apply(this, args);
		});
		return { ...held, fallbackModel, rejectedTurnCompactionChecks };
	}

	it("runs no compaction for an active goal's payload rejection when the user cancels during its fallback consult", async () => {
		// An active goal's payload rejection first consults the hard-error fallback (AS:7892-7926), then compaction. The
		// user cancels while that consult is held: the end routine it runs in is cancelled, so it goes no further.
		const held = createGoalPayloadSession(
			[{ throw: PAYLOAD_ERROR_MESSAGE }, { content: ["Not sent: cancelled."] }],
			[],
		);
		const { fallbackModel, rejectedTurnCompactionChecks } = held;
		const consultHeld = Promise.withResolvers<void>();
		const releaseConsult = Promise.withResolvers<void>();
		let consults = 0;
		const policy = TurnRecovery.prototype.handleRetryableError;
		vi.spyOn(TurnRecovery.prototype, "handleRetryableError").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["handleRetryableError"]>
		) {
			if (args[1]?.hardErrorFallback === true && consults++ === 0) {
				consultHeld.resolve();
				await releaseConsult.promise;
			}
			return policy.apply(this, args);
		});
		const first = held.session.prompt("Work on the goal.").then(noop, noop);
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(consultHeld.promise, BOUND_MS, "The payload rejection consulted no hard-error fallback");
			// The fallback has lost its credential by the time the consult goes on: a consult that decided would find no
			// route and decline, and the routine's next step would be compaction.
			authStorage.keys.removeRuntime(fallbackModel.provider);
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			releaseConsult.resolve();
		} finally {
			releaseConsult.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			consults,
			taskSettled,
			idle,
			rejectedTurnCompactionChecks,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
		}).toEqual({
			consults: 1,
			taskSettled: true,
			idle: true,
			rejectedTurnCompactionChecks: [],
			retryEvents: [],
			calls: 1,
			continuationsAfterCancel: 0,
			stopRecords: 0,
			retrying: false,
		});
	});

	it("runs no compaction and schedules no recovery for an active goal's payload rejection a newer run's send decided", async () => {
		// The payload rejection's end waits at its first await while a newer run starts and sends its request: that run
		// decides. The older end's fallback consult is decided elsewhere, so it runs no compaction and recovers nothing,
		// and publishes its end once, as continuing.
		const newerSent = Promise.withResolvers<void>();
		const answerNewer = Promise.withResolvers<void>();
		const held = createGoalPayloadSession(
			[
				{ throw: PAYLOAD_ERROR_MESSAGE },
				async () => {
					newerSent.resolve();
					await answerNewer.promise;
					return { content: ["Newer answer."] };
				},
			],
			[0],
		);
		const olderEnd = (messages: AgentMessage[]) =>
			carries(messages, PAYLOAD_ERROR_MESSAGE) && !carries(messages, "Second request.");
		const first = held.session.prompt("Work on the goal.").then(noop, noop);
		let olderEndSettledWhileNewerInFlight = false;
		try {
			await withTimeout(held.ends[0]!.held.promise, BOUND_MS, "The payload rejection's end was not held");
			await held.continueTask("Second request.");
			await withTimeout(newerSent.promise, BOUND_MS, "The newer run did not send its request");
			held.ends[0]!.release.resolve();
			olderEndSettledWhileNewerInFlight = await settlesWithinBound(held.settledEndWhere(olderEnd));
			answerNewer.resolve();
		} finally {
			for (const end of held.ends) end.release.resolve();
			answerNewer.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			olderEndSettledWhileNewerInFlight,
			taskSettled,
			idle,
			rejectedTurnCompactionChecks: held.rejectedTurnCompactionChecks,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuations: held.continuationWaits.length,
			olderEndPublishedAsContinuing: held.publicationsWhere(olderEnd),
			last: held.session.getLastAssistantMessage()?.content,
		}).toEqual({
			olderEndSettledWhileNewerInFlight: true,
			taskSettled: true,
			idle: true,
			rejectedTurnCompactionChecks: [],
			retryEvents: [],
			calls: 2,
			continuations: 0,
			olderEndPublishedAsContinuing: [true],
			last: [{ type: "text", text: "Newer answer." }],
		});
	});

	it("ends a claimed retry run's attempt as Retry cancelled when /new switches away, with no local-failure end", async () => {
		// `/new` disconnects from the agent and then aborts: the session hears no `agent_end` of the retry's run, whose
		// request is in flight. The run's end, which the agent's run observer still reports, closes the attempt with the
		// switch's cancellation; the continuation that claimed the run then completes and finds it closed.
		const retrySent = Promise.withResolvers<void>();
		const held = createCancelSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				async (_context, options) => {
					retrySent.resolve();
					await aborted(options?.signal);
					return { throw: RUN_STOPPED };
				},
			],
			[],
		);
		const agent = held.session.agent;
		const continueRun = agent.continue.bind(agent);
		const continuations: string[] = [];
		vi.spyOn(agent, "continue").mockImplementation(async (...args: Parameters<Agent["continue"]>) => {
			try {
				await continueRun(...args);
				continuations.push("completed");
			} catch (error) {
				continuations.push("threw");
				throw error;
			}
		});
		const first = held.session.prompt("First task.").then(noop, noop);
		let atSwitch: { retryEvents: string[]; calls: number } | undefined;
		let switched: boolean | undefined;
		try {
			await withTimeout(retrySent.promise, BOUND_MS, "The retry's request was not sent");
			atSwitch = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
			switched = await withTimeout(held.session.newSession(), BOUND_MS, "/new did not finish");
		} finally {
			agent.abort(new Error(RUN_STOPPED));
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		expect({
			atSwitch,
			switched,
			taskSettled,
			idle,
			retryContinuation: continuations,
			retryRunEndHeard: held.settledEnds.some(messages => carries(messages, RUN_STOPPED)),
			retryEvents: held.retryEvents,
			localFailureEnd: held.retryEvents.some(event => event.includes(CONTINUATION_ENDED_WITHOUT_RUN)),
			calls: held.mock.calls.length,
			retrying: held.session.isRetrying,
		}).toEqual({
			atSwitch: { retryEvents: ["start 1"], calls: 2 },
			switched: true,
			taskSettled: true,
			idle: true,
			retryContinuation: ["completed"],
			retryRunEndHeard: false,
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			localFailureEnd: false,
			calls: 2,
			retrying: false,
		});
	});

	it("ends the retry once as Retry cancelled when the user cancels while its request is in flight and it then gets a 503", async () => {
		// The user's cancel finds the attempt owned by the live retry run: that run's exit closes it, here its reply,
		// and the run's own end then decides nothing, so its 503 starts no new retry.
		const retrySent = Promise.withResolvers<void>();
		const answerRetry = Promise.withResolvers<void>();
		const held = createCancelSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				async () => {
					retrySent.resolve();
					await answerRetry.promise;
					return { throw: RETRIABLE_SERVER_ERROR };
				},
				{ content: ["Not sent: cancelled."] },
			],
			[],
		);
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; calls: number } | undefined;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(retrySent.promise, BOUND_MS, "The retry's request was not sent");
			atCancel = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			answerRetry.resolve();
		} finally {
			answerRetry.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
			streaming: held.session.isStreaming,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], calls: 2 },
			taskSettled: true,
			idle: true,
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			calls: 2,
			continuationsAfterCancel: 0,
			stopRecords: 0,
			retrying: false,
			streaming: false,
		});
	});

	it("ends the retry once as Retry cancelled when the user cancels while its request is in flight and it then gets an empty stop", async () => {
		// As above, with an empty `stop` reply: the run's end, cancelled with the attempt, runs no empty-stop recovery
		// (AS:7867), so nothing is sent again.
		const retrySent = Promise.withResolvers<void>();
		const answerRetry = Promise.withResolvers<void>();
		const held = createCancelSession(
			[
				{ throw: RETRIABLE_SERVER_ERROR },
				async () => {
					retrySent.resolve();
					await answerRetry.promise;
					return { content: [] };
				},
				{ content: ["Not sent: cancelled."] },
			],
			[],
		);
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; calls: number } | undefined;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(retrySent.promise, BOUND_MS, "The retry's request was not sent");
			atCancel = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			answerRetry.resolve();
		} finally {
			answerRetry.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			stopRecords: held.stopRecords(),
			retrying: held.session.isRetrying,
			streaming: held.session.isStreaming,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], calls: 2 },
			taskSettled: true,
			idle: true,
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			calls: 2,
			continuationsAfterCancel: 0,
			stopRecords: 0,
			retrying: false,
			streaming: false,
		});
	});

	// The retry's own run fails with a context overflow; its end compacts the history and continues the turn (the
	// compaction-retry continuation). That continuation's run takes the attempt the end handed on, whether or not its
	// request reports that it left, so the empty stop cap it then reaches ends that attempt once.
	it.each([
		["a repair whose request reports its dispatch", true],
		["a repair whose request reports no dispatch", false],
	] as const)(
		"closes the retry once at the empty stop cap after an overflow compaction's retry (%s)",
		async (_label, reportsRepairDispatch) => {
			const compaction = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			compaction.release.resolve();
			const held = createCancelSession(
				[
					{ throw: RETRIABLE_SERVER_ERROR },
					{ throw: CONTEXT_OVERFLOW },
					{ content: [] },
					{ content: [] },
					{ content: [] },
					{ content: [] },
				],
				[],
				{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
				{ compaction, reportsDispatch: calls => calls < 2 || reportsRepairDispatch },
			);
			const retriedCompactions: boolean[] = [];
			held.session.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.result) retriedCompactions.push(event.willRetry === true);
			});
			expect(await settlesWithinBound(held.session.prompt("First task."))).toBe(true);
			expect(await settlesWithinBound(held.session.waitForIdle())).toBe(true);
			expect(retriedCompactions).toEqual([true]);
			expect(held.mock.calls).toHaveLength(6);
			expect(held.retryEvents).toEqual(["start 1", expect.stringContaining("end 1: Assistant returned empty stop")]);
		},
	);

	it("runs no compaction continuation when the user cancels while the retry run's overflow compaction is held", async () => {
		// The retry's own run fails with a context overflow; its end compacts the history and would then continue the
		// turn. The user cancels while the compaction waits for its summary, before it offers that continuation; the
		// compaction then completes, and nothing continues.
		const compaction = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const held = createCancelSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: CONTEXT_OVERFLOW }, { content: ["Not sent: cancelled."] }],
			[],
			{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
			{ compaction },
		);
		const compactionEnds: string[] = [];
		held.session.subscribe(event => {
			if (event.type === "auto_compaction_end") {
				compactionEnds.push(event.aborted ? "aborted" : event.result ? "committed" : "skipped");
			}
		});
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; calls: number } | undefined;
		let continuationWaitsAtCancel = 0;
		try {
			await withTimeout(compaction.held.promise, BOUND_MS, "The retry run's overflow reached no compaction");
			atCancel = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length };
			continuationWaitsAtCancel = held.continuationWaits.length;
			held.session.abortRetry();
			compaction.release.resolve();
		} finally {
			compaction.release.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			compactionEnds,
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			continuationsAfterCancel: held.continuationWaits.length - continuationWaitsAtCancel,
			retrying: held.session.isRetrying,
			streaming: held.session.isStreaming,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], calls: 2 },
			taskSettled: true,
			idle: true,
			compactionEnds: ["committed"],
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			calls: 2,
			continuationsAfterCancel: 0,
			retrying: false,
			streaming: false,
		});
	});

	it("appends no empty-stop reminder and sends nothing when the user cancels while the empty turn's durable drop is held", async () => {
		// The retry's own run ends on an empty stop. Its end drops the empty turn durably, then would append the
		// empty-stop reminder and continue the turn (TR:2288-2306). The user cancels while that drop is held.
		const dropHeld = Promise.withResolvers<void>();
		const releaseDrop = Promise.withResolvers<void>();
		let holdDrop = true;
		const drop = TurnRecovery.prototype.dropPersistedAssistantTurnDurably;
		vi.spyOn(TurnRecovery.prototype, "dropPersistedAssistantTurnDurably").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["dropPersistedAssistantTurnDurably"]>
		) {
			if (holdDrop && args[0].stopReason === "stop" && args[0].content.length === 0) {
				holdDrop = false;
				dropHeld.resolve();
				await releaseDrop.promise;
			}
			return drop.apply(this, args);
		});
		const held = createCancelSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { content: [] }, { content: ["Not sent: cancelled."] }],
			[],
		);
		const reminders = () => ({
			stored: held.sessionManager
				.getEntries()
				.filter(entry => entry.type === "message" && entry.message.role === "developer").length,
			live: held.session.agent.state.messages.filter(message => message.role === "developer").length,
		});
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { retryEvents: string[]; calls: number; reminders: { stored: number; live: number } } | undefined;
		try {
			await withTimeout(dropHeld.promise, BOUND_MS, "The empty stop's end dropped no turn");
			atCancel = { retryEvents: [...held.retryEvents], calls: held.mock.calls.length, reminders: reminders() };
			held.session.abortRetry();
			releaseDrop.resolve();
		} finally {
			releaseDrop.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			reminders: reminders(),
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			retrying: held.session.isRetrying,
			streaming: held.session.isStreaming,
		}).toEqual({
			atCancel: { retryEvents: ["start 1"], calls: 2, reminders: { stored: 0, live: 0 } },
			taskSettled: true,
			idle: true,
			reminders: { stored: 0, live: 0 },
			retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
			calls: 2,
			retrying: false,
			streaming: false,
		});
	});

	// The retry's own run ends on an empty stop; a newer input is stored while the empty turn's durable drop is held,
	// before it starts. The reminder's place is its end's own, read as the end began; the drop never reads it again
	// after its waits, so it cannot take in the newer input, and the old reminder is not written after that input.
	for (const newerInput of [false, true]) {
		it(`writes no empty-stop reminder after input stored while its drop waits (newer: ${newerInput})`, async () => {
			const dropHeld = Promise.withResolvers<void>();
			const releaseDrop = Promise.withResolvers<void>();
			let holdDrop = true;
			const drop = TurnRecovery.prototype.dropPersistedAssistantTurnDurably;
			vi.spyOn(TurnRecovery.prototype, "dropPersistedAssistantTurnDurably").mockImplementation(async function (
				this: TurnRecovery,
				...args: Parameters<TurnRecovery["dropPersistedAssistantTurnDurably"]>
			) {
				if (holdDrop && args[1] && args[0].stopReason === "stop" && args[0].content.length === 0) {
					holdDrop = false;
					dropHeld.resolve();
					await releaseDrop.promise;
				}
				return drop.apply(this, args);
			});
			const held = createCancelSession(
				[{ throw: RETRIABLE_SERVER_ERROR }, { content: [] }, { content: ["Finished."] }],
				[],
			);
			const newer = "Input stored while the empty-stop drop is held";
			const first = held.session.prompt("First task.");
			try {
				await withTimeout(dropHeld.promise, BOUND_MS, "Never reached the empty-stop drop");
				expect(held.mock.calls.length).toBe(2);
				if (newerInput) held.sessionManager.appendMessage({ role: "user", content: newer, timestamp: Date.now() });
			} finally {
				releaseDrop.resolve();
				await withTimeout(first, BOUND_MS, "First task never settled");
				await withTimeout(held.session.waitForIdle(), BOUND_MS, "Session never became idle");
			}
			await held.sessionManager.flush();
			const branch = held.sessionManager.getBranch();
			const newerAt = branch.findIndex(
				entry => entry.type === "message" && entry.message.role === "user" && entry.message.content === newer,
			);
			const reminders = branch.flatMap((entry, index) =>
				entry.type === "message" && entry.message.role === "developer" ? [index] : [],
			);
			expect({ newerStored: newerAt >= 0, reminders: reminders.length }).toEqual({
				newerStored: newerInput,
				reminders: newerInput ? 0 : 1,
			});
		});
	}

	/**
	 * A retry whose own run fails with a context overflow. Its end compacts the history (the summary is not held),
	 * queues the compaction's continuation ("compaction-retry", which first waits 100 ms) and finishes, publishing the
	 * end as continuing: the attempt is left to that follow-up. From the moment the compaction commits, the follow-up is
	 * held at its `timer` (that wait) or at its `claim` (`applyPendingPrompt`, the session's last await before it
	 * claims the agent). Each `agent.continue` call is counted.
	 */
	function holdCompactionFollowUp(at: "timer" | "claim") {
		const compaction = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		compaction.release.resolve();
		const held = createCancelSession(
			[{ throw: RETRIABLE_SERVER_ERROR }, { throw: CONTEXT_OVERFLOW }, { content: ["Not sent: cancelled."] }],
			[],
			{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
			{ compaction },
		);
		const claimHeld = Promise.withResolvers<void>();
		const releaseClaim = Promise.withResolvers<void>();
		let holdClaim = false;
		const applyPendingPrompt = held.session.applyPendingPrompt.bind(held.session);
		vi.spyOn(held.session, "applyPendingPrompt").mockImplementation(
			async (...args: Parameters<AgentSession["applyPendingPrompt"]>) => {
				if (holdClaim) {
					holdClaim = false;
					claimHeld.resolve();
					await releaseClaim.promise;
				}
				return applyPendingPrompt(...args);
			},
		);
		const compactionEnds: string[] = [];
		held.session.subscribe(event => {
			if (event.type !== "auto_compaction_end") return;
			const outcome = event.aborted ? "aborted" : event.result ? "committed" : "skipped";
			compactionEnds.push(outcome);
			if (outcome !== "committed") return;
			if (at === "timer") held.delayHold.delay = 100;
			else holdClaim = true;
		});
		const agent = held.session.agent;
		const continueRun = agent.continue.bind(agent);
		const claims: number[] = [];
		vi.spyOn(agent, "continue").mockImplementation((...args: Parameters<Agent["continue"]>) => {
			claims.push(claims.length + 1);
			return continueRun(...args);
		});
		return {
			...held,
			compactionEnds,
			claims,
			followUpHeld: at === "timer" ? held.delayHold.held.promise : claimHeld.promise,
			releaseFollowUp(): void {
				held.delayHold.release.resolve();
				releaseClaim.resolve();
			},
			/**
			 * Resolves once the retry run's end has published as continuing and finished: its own `finally` (its
			 * end-done) runs in the microtasks after that publication, and one event-loop turn lets them run.
			 */
			async retryRunEndFinished(): Promise<void> {
				await held.settledEndWhere(messages => carries(messages, CONTEXT_OVERFLOW));
				const turn = Promise.withResolvers<void>();
				setImmediate(turn.resolve);
				await turn.promise;
			},
		};
	}

	it.each([
		{ at: "timer", name: "waits on its timer" },
		{ at: "claim", name: "waits before its claim" },
	] as const)(
		"runs nothing when the user cancels while the compaction follow-up a retry run's end handed off $name",
		async ({ at }) => {
			const held = holdCompactionFollowUp(at);
			const first = held.session.prompt("First task.").then(noop, noop);
			let atCancel:
				| { retryEvents: string[]; calls: number; compactionEnds: string[]; retryRunEndAsContinuing: boolean[] }
				| undefined;
			let claimsAtCancel = 0;
			try {
				await withTimeout(held.followUpHeld, BOUND_MS, `The compaction's follow-up was not held at its ${at}`);
				await withTimeout(held.retryRunEndFinished(), BOUND_MS, "The retry run's end did not finish");
				atCancel = {
					retryEvents: [...held.retryEvents],
					calls: held.mock.calls.length,
					compactionEnds: [...held.compactionEnds],
					retryRunEndAsContinuing: held.publicationsWhere(messages => carries(messages, CONTEXT_OVERFLOW)),
				};
				claimsAtCancel = held.claims.length;
				held.session.abortRetry();
				held.releaseFollowUp();
			} finally {
				held.releaseFollowUp();
			}
			const taskSettled = await settlesWithinBound(first);
			const idle = await settlesWithinBound(held.session.waitForIdle());
			await held.sessionManager.flush();
			expect({
				atCancel,
				taskSettled,
				idle,
				retryEvents: held.retryEvents,
				calls: held.mock.calls.length,
				claimsAfterCancel: held.claims.length - claimsAtCancel,
				retrying: held.session.isRetrying,
				streaming: held.session.isStreaming,
			}).toEqual({
				atCancel: {
					retryEvents: ["start 1"],
					calls: 2,
					compactionEnds: ["committed"],
					retryRunEndAsContinuing: [true],
				},
				taskSettled: true,
				idle: true,
				retryEvents: ["start 1", `end 1: ${RETRY_CANCELLED}`],
				calls: 2,
				claimsAfterCancel: 0,
				retrying: false,
				streaming: false,
			});
		},
	);

	it("stops an end that a cancel caught inside its routine at its next step, with no compaction (a plain answer, no retry open)", async () => {
		// A cancel cancels every live end, an attempt open or not (§3d). This end's reply is a plain answer, so no policy
		// and no terminal decision reads its token: only the routine's own check before each step stops it. The cancel
		// comes while the routine's first step (usage accounting) waits, after the routine began.
		const held = createCancelSession([{ content: ["Answer."] }], []);
		const usageHeld = Promise.withResolvers<void>();
		const releaseUsage = Promise.withResolvers<void>();
		let holdUsage = true;
		const record = TurnRecovery.prototype.recordUsageLimitOutcome;
		vi.spyOn(TurnRecovery.prototype, "recordUsageLimitOutcome").mockImplementation(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["recordUsageLimitOutcome"]>
		) {
			if (holdUsage && carries([args[0]], "Answer.")) {
				holdUsage = false;
				usageHeld.resolve();
				await releaseUsage.promise;
			}
			return record.apply(this, args);
		});
		let answerCompactionChecks = 0;
		const checkCompaction = SessionMaintenance.prototype.checkCompaction;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["checkCompaction"]>
		) {
			if (carries([args[0]], "Answer.")) answerCompactionChecks++;
			return checkCompaction.apply(this, args);
		});
		let answerErrorTails = 0;
		const errorTail = TurnRecovery.prototype.onErrorSettledWithoutRetry;
		vi.spyOn(TurnRecovery.prototype, "onErrorSettledWithoutRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["onErrorSettledWithoutRetry"]>
		) {
			if (carries([args[0]], "Answer.")) answerErrorTails++;
			return errorTail.apply(this, args);
		});
		const first = held.session.prompt("First task.").then(noop, noop);
		let atCancel: { calls: number; answerCompactionChecks: number; answerErrorTails: number } | undefined;
		try {
			await withTimeout(usageHeld.promise, BOUND_MS, "The answer's end reached no usage accounting");
			atCancel = { calls: held.mock.calls.length, answerCompactionChecks, answerErrorTails };
			held.session.abortRetry();
			releaseUsage.resolve();
		} finally {
			releaseUsage.resolve();
		}
		const taskSettled = await settlesWithinBound(first);
		const idle = await settlesWithinBound(held.session.waitForIdle());
		await held.sessionManager.flush();
		expect({
			atCancel,
			taskSettled,
			idle,
			answerCompactionChecks,
			answerErrorTails,
			answerEndPublishedAsContinuing: held.publicationsWhere(messages => carries(messages, "Answer.")),
			retryEvents: held.retryEvents,
			calls: held.mock.calls.length,
			retrying: held.session.isRetrying,
			streaming: held.session.isStreaming,
		}).toEqual({
			atCancel: { calls: 1, answerCompactionChecks: 0, answerErrorTails: 0 },
			taskSettled: true,
			idle: true,
			answerCompactionChecks: 0,
			answerErrorTails: 0,
			answerEndPublishedAsContinuing: [false],
			retryEvents: [],
			calls: 1,
			retrying: false,
			streaming: false,
		});
	});
});
