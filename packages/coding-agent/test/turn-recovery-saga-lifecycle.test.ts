import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AnthropicFallbackCreditHandle, AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CyberPolicyClosure } from "@oh-my-pi/pi-coding-agent/session/cyber-policy-closure";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type RetrySagaEvent, retrySagaViolations } from "./helpers/retry-saga-invariants";

/**
 * A retry saga's lifetime is a cancellation scope: once another path takes or cancels it, nothing the saga's policy
 * call or continuation still holds may publish, arm or dispatch for it. These rows drive `TurnRecovery` through its
 * host's async seams, each held until the row lets it go, and land a take or a cancel at each seam and at the first
 * microtasks after it.
 */

function bundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled model ${provider}/${id}`);
	return found;
}

const sonnet = bundled("anthropic", "claude-sonnet-4-5");
// Fable → Opus 4.8 is a catalog-permitted fallback-credit pair.
const fable = bundled("anthropic", "claude-fable-5");
const opus = bundled("anthropic", "claude-opus-4-8");
const gpt = bundled("openai", "gpt-5.5");
const selector = (model: Model) => `${model.provider}/${model.id}`;

function assistant(from: Model, extra: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: from.api,
		provider: from.provider,
		model: from.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...extra,
	};
}

/** A refusal on Fable that carries Anthropic fallback credit Opus 4.8 may redeem. */
function refusedWithCredit(): AssistantMessage {
	const handle: AnthropicFallbackCreditHandle = {
		token: "fct_signed_test",
		prefillClaim: true,
		params: {
			model: fable.id,
			messages: [{ role: "user", content: "Test prompt" }],
			max_tokens: 1024,
			stream: true,
		},
		betas: ["fallback-credit-2026-06-01"],
		expiresAt: Date.now() + 60_000,
	};
	return assistant(fable, {
		stopReason: "error",
		errorMessage: "Refusal (cyber): Classifier declined this turn.",
		stopDetails: {
			type: "refusal",
			category: "cyber",
			explanation: "Classifier declined this turn.",
			fallback_credit_token: "fct_signed_test",
			fallback_has_prefill_claim: true,
		},
		content: [
			{ type: "thinking", thinking: "Fable thinking.", thinkingSignature: "sig_fable_opaque_signature_12345" },
		],
		fallbackCreditHandle: handle,
	});
}

const overloaded = () =>
	assistant(sonnet, { stopReason: "error", errorMessage: "503 service unavailable: overloaded_error" });
const reply = (from: Model = sonnet) => assistant(from, { content: [{ type: "text", text: "answered" }] });

/** A host seam whose calls wait until the row lets them go. */
class Gate {
	readonly #entered = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();
	get entered(): Promise<void> {
		return this.#entered.promise;
	}
	release(): void {
		this.#released.resolve();
	}
	async pass(): Promise<void> {
		this.#entered.resolve();
		await this.#released.promise;
	}
}

type ScheduledContinuation = Parameters<TurnRecoveryHost["scheduleAgentContinue"]>[0];
/** A wait the policy armed: `settled` once it elapsed or its signal aborted. */
type ArmedWait = { settled: boolean };

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

/** A `TurnRecovery` whose attempt save, start delivery and waits are held at gates. */
function createRecovery(options: { current?: Model; settings?: Record<string, unknown> } = {}) {
	const gates = { save: new Gate(), start: new Gate(), wait: new Gate(), redeem: new Gate() };
	gates.redeem.release();
	const events: AgentSessionEvent[] = [];
	const continuations: ScheduledContinuation[] = [];
	const waits: ArmedWait[] = [];
	const resetRedemptions = { calls: 0 };
	const sessionMessages: AgentMessage[] = [];
	const current = options.current ?? sonnet;
	const settings = Settings.isolated({ "retry.baseDelayMs": 1, ...options.settings });
	const state: { messages: AgentMessage[]; systemPrompt: string[]; tools: never[] } = {
		messages: [],
		systemPrompt: ["Test"],
		tools: [],
	};
	const router = new ModelRouter({ registry: modelRegistry, settings });
	const wait = (signal: AbortSignal): Promise<void> => {
		const armed: ArmedWait = { settled: false };
		waits.push(armed);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const aborted = () => {
			armed.settled = true;
			reject(signal.reason);
		};
		if (signal.aborted) {
			aborted();
			return promise;
		}
		signal.addEventListener("abort", aborted, { once: true });
		void gates.wait.pass().then(() => {
			armed.settled = true;
			resolve();
		});
		return promise;
	};
	const host: TurnRecoveryHost = {
		agent: {
			state,
			appendMessage: (appended: AgentMessage) => state.messages.push(appended),
			replaceMessages: (next: AgentMessage[]) => void (state.messages = next),
		} as never,
		sessionManager: {
			getLastModelChangeRole: () => undefined,
			getBranch: () => [],
			getBranchView: () => [],
			getSessionId: () => "lifecycle-session",
			appendModelChange: () => {},
			patchEntries: async () => {},
		} as never,
		persistedAssistantEntryId: () => undefined,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => current,
		requestedModel: () => current,
		modelRouter: () => router,
		contextFitsModel: () => true,
		getContextUsage: () => undefined,
		textOutputCommitted: () => true,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "lifecycle-session",
		emitSessionEvent: async event => {
			events.push(event);
			if (event.type === "auto_retry_start") await gates.start.pass();
		},
		scheduleAgentContinue: continuation => continuations.push(continuation),
		waitForSessionMessagePersistence: () => gates.save.pass(),
		appendSessionMessage: appended => void sessionMessages.push(appended),
		sessionMessageAlreadyPersisted: () => true,
		resolveActiveEditMode: () => "hashline",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => {
			resetRedemptions.calls++;
			await gates.redeem.pass();
			return { restored: false };
		},
		sleep: (_delayMs, signal) => wait(signal),
		sleepUntil: (_deadlineMs, signal) => wait(signal),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => false,
		withBashBranchTransition: <T>(operation: () => T): T => operation(),
	};
	const recovery = new TurnRecovery(host);
	const ends: Promise<void>[] = [];
	/** Another run's reply ends: it takes the open saga and settles it as recovered. */
	const answer = () => {
		const answered = reply(current);
		const taken = recovery.takeRetrySagaAnsweredBy(answered);
		if (taken) ends.push(recovery.onAssistantSettledSuccessfully(answered, taken));
	};
	/**
	 * A prior run's failure tail ends the saga that was open when that failure arrived. Its end is published in the
	 * same step as its take, unlike a reply's, whose end follows the reply's settle.
	 */
	const failTail = () => {
		const failure = assistant(current, { stopReason: "error", errorMessage: "a prior run's failure" });
		const noCompaction = { continuationScheduled: false } as RecoveryCompactionResult;
		ends.push(recovery.onErrorSettledWithoutRetry(failure, noCompaction, recovery.retrySaga));
	};
	let cancelled = false;
	/** The user's cancel: from here on, no continuation of the saga may reach the provider. */
	const cancel = () => {
		cancelled = true;
		recovery.abortRetry();
	};
	/**
	 * Runs each scheduled continuation as the session's scheduler does for an automatic retry: its `shouldContinue`
	 * decides, else its skip runs. Returns how many reached the provider. A request sent after a cancel fails
	 * instead of answering, so a saga that sends one never ends as cancelled.
	 */
	const runContinuations = (): number => {
		let dispatched = 0;
		for (const continuation of continuations.splice(0)) {
			if (continuation.shouldContinue && !continuation.shouldContinue()) {
				continuation.onSkip?.();
				continue;
			}
			dispatched++;
			if (cancelled) failTail();
			else answer();
		}
		return dispatched;
	};
	/** Sends each scheduled continuation's request as {@link runContinuations} does, and leaves it unanswered. */
	const sendContinuations = (): number => {
		let sent = 0;
		for (const continuation of continuations.splice(0)) {
			if (continuation.shouldContinue && !continuation.shouldContinue()) {
				continuation.onSkip?.();
				continue;
			}
			sent++;
		}
		return sent;
	};
	return {
		recovery,
		host,
		gates,
		events,
		waits,
		ends,
		resetRedemptions,
		sessionMessages,
		answer,
		failTail,
		cancel,
		runContinuations,
		sendContinuations,
	};
}

const microtasks = async (count: number) => {
	for (let i = 0; i < count; i++) await Promise.resolve();
};

/** Runs queued microtasks and a few event-loop turns; every seam of these hosts settles within them unless held. */
const quiesce = async () => {
	for (let turn = 0; turn < 5; turn++) {
		const next = Promise.withResolvers<void>();
		setImmediate(next.resolve);
		await next.promise;
	}
};

/** "settled" when `work` settles once the event loop is quiet; a call held by a wait nothing will end is "held". */
const settledWhenQuiet = async (work: Promise<unknown>) => {
	let settled = false;
	void work.then(
		() => (settled = true),
		() => (settled = true),
	);
	await quiesce();
	return settled ? "settled" : "held";
};

const sagaEvents = (events: AgentSessionEvent[]) =>
	events.filter(
		(event): event is RetrySagaEvent => event.type === "auto_retry_start" || event.type === "auto_retry_end",
	);

/** How each published `auto_retry_end` ended its saga. */
const endKinds = (events: AgentSessionEvent[]) =>
	events.flatMap(event =>
		event.type !== "auto_retry_end"
			? []
			: [event.finalError === "Retry cancelled" ? "cancelled" : event.success ? "recovered" : "failed"],
	);

type Seam = "save" | "start" | "wait";
type Interrupt = "reply" | "tail" | "cancel";
type Timing = "while-held" | 0 | 1 | 2 | 3;

/**
 * One failure's policy call, interrupted at `seam`: while the seam is held, or after it is let go and `timing`
 * microtasks have run. Returns what must hold for every interleaving.
 */
async function interleave(seam: Seam, interrupt: Interrupt, timing: Timing) {
	const run = createRecovery();
	for (const name of ["save", "start", "wait"] as const) if (name !== seam) run.gates[name].release();
	const interrupts: Record<Interrupt, () => void> = {
		reply: run.answer,
		tail: run.failTail,
		cancel: run.cancel,
	};
	const interruptNow = interrupts[interrupt];
	const policy = run.recovery.handleRetryableError(overloaded());
	let reached = false;
	void run.gates[seam].entered.then(() => (reached = true));
	await quiesce();
	if (timing === "while-held") {
		interruptNow();
		// A wait that the interrupt retired must end without being let go.
		if (seam !== "wait") run.gates[seam].release();
	} else {
		run.gates[seam].release();
		await microtasks(timing);
		interruptNow();
	}
	const policyOutcome = await settledWhenQuiet(policy);
	const armedWaitsLeft = run.waits.filter(armed => !armed.settled).length;
	run.gates.wait.release();
	await policy;
	const dispatched = run.runContinuations();
	await Promise.all(run.ends);
	await run.recovery.retryPromise;
	return {
		reached,
		policyOutcome,
		dispatched,
		armedWaitsLeft,
		retryPromise: run.recovery.retryPromise,
		ends: endKinds(run.events),
		violations: retrySagaViolations(sagaEvents(run.events)),
	};
}

describe("TurnRecovery retry saga lifecycle", () => {
	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-turn-recovery-lifecycle-");
		authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(() => mock.restore());

	const timings: Timing[] = ["while-held", 0, 1, 2, 3];
	const cases = (["save", "start", "wait"] as const).flatMap(seam =>
		(["reply", "tail", "cancel"] as const).flatMap(interrupt => timings.map(timing => ({ seam, interrupt, timing }))),
	);

	const endOf: Record<Interrupt, string> = { reply: "recovered", tail: "failed", cancel: "cancelled" };

	// Failure mode: a take or cancel that lands while the policy awaits, or in the microtasks before it resumes, is
	// missed. The policy then publishes a start after the saga's end, sleeps out a backoff that holds the session's
	// waiters, or schedules a continuation that calls the provider for a saga that has ended or was cancelled.
	it.each(cases)(
		"keeps one end per saga when a $interrupt lands at the $seam seam ($timing)",
		async ({ seam, interrupt, timing }) => {
			expect(await interleave(seam, interrupt, timing)).toEqual({
				reached: true,
				policyOutcome: "settled",
				dispatched: 0,
				armedWaitsLeft: 0,
				retryPromise: undefined,
				ends: [endOf[interrupt]],
				violations: [],
			});
		},
	);

	// A failure tail can land in the microtasks around the end of the attempt save, on either side of the policy's
	// check after the save; no start may follow the saga's end.
	it("publishes no start for a saga a failure tail ended just after the attempt was saved", async () => {
		const violations: string[][] = [];
		for (const hops of [0, 1, 2, 3] as const) {
			const run = createRecovery();
			for (const gate of Object.values(run.gates)) gate.release();
			let armed = true;
			// The save's last synchronous step: the failure tail lands `hops` microtasks later, around the moment the
			// save's own open check has passed and the policy has not resumed yet.
			run.host.sessionMessageAlreadyPersisted = () => {
				if (armed) {
					armed = false;
					void microtasks(hops).then(run.failTail);
				}
				return true;
			};
			await run.recovery.handleRetryableError(overloaded());
			run.runContinuations();
			await Promise.all(run.ends);
			violations.push(retrySagaViolations(sagaEvents(run.events)));
		}
		expect(violations).toEqual([[], [], [], []]);
	});

	// Failure mode: a refusal's walk queues Anthropic fallback credit for the saga's next request, and another reply
	// takes the saga before that request goes out. The credit stays queued, and the next request to the target from
	// any turn replays the refused request's frozen body.
	it("drops the fallback credit a walk queued for a saga another reply took before its retry was sent", async () => {
		const run = createRecovery({
			current: fable,
			// No same-model resend: the refusal walks to the credit's target at once.
			settings: { "retry.maxRetries": 0, "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
		});
		run.gates.start.release();
		run.gates.wait.release();
		const policy = run.recovery.handleRetryableError(refusedWithCredit());
		await run.gates.save.entered;
		const queued = run.recovery.routeHolds().heldRoutes;
		run.answer();
		run.gates.save.release();
		await policy;
		run.runContinuations();
		await Promise.all(run.ends);

		expect({
			queued,
			credit: run.recovery.consumeActiveFallbackCreditRedemption(opus),
			violations: retrySagaViolations(sagaEvents(run.events)),
		}).toEqual({ queued: [selector(fable)], credit: undefined, violations: [] });
	});

	/** Holds the first key lookup for `held` until `release()`; every lookup resolves a key. */
	function holdKeyLookup(held: Model) {
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holding = true;
		spyOn(modelRegistry, "getApiKey").mockImplementation(async (model: Model) => {
			if (holding && model.id === held.id) {
				holding = false;
				entered.resolve();
				await released.promise;
			}
			return "test-key";
		});
		return { entered: entered.promise, release: () => released.resolve() };
	}

	// Failure mode: another reply takes the saga, or a cancel ends it, while its refusal's walk reads the credit
	// target's key. The walk then finishes for a saga that has ended: it queues the fallback credit after the end has
	// retired the saga's credit, and the next request to the target from any turn replays the refused request.
	it.each(["reply", "cancel"] as const)(
		"queues no fallback credit for a refusal walk a %s ended while it read the target's key",
		async interrupt => {
			const run = createRecovery({
				current: fable,
				// No same-model resend: the refusal walks to the credit's target at once.
				settings: { "retry.maxRetries": 0, "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
			});
			for (const gate of Object.values(run.gates)) gate.release();
			const lookup = holdKeyLookup(opus);
			const policy = run.recovery.handleRetryableError(refusedWithCredit());
			await lookup.entered;
			if (interrupt === "reply") run.answer();
			else run.cancel();
			lookup.release();
			const policyOutcome = await settledWhenQuiet(policy);
			await policy;
			const dispatched = run.runContinuations();
			await Promise.all(run.ends);

			expect({
				policyOutcome,
				dispatched,
				armedWaitsLeft: run.waits.filter(armed => !armed.settled).length,
				credit: run.recovery.consumeActiveFallbackCreditRedemption(opus),
				retryPromise: run.recovery.retryPromise,
				events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
				ends: endKinds(run.events),
			}).toEqual({
				policyOutcome: "settled",
				dispatched: 0,
				armedWaitsLeft: 0,
				credit: undefined,
				retryPromise: undefined,
				events: [{ type: "auto_retry_end", saga: 1 }],
				ends: [interrupt === "reply" ? "recovered" : "cancelled"],
			});
		},
	);

	// Failure mode: a run whose route cools goes on in a new run of the open saga, but reads the router before it
	// joins that saga. A reply that takes the saga meanwhile leaves the route's continuation to open a saga of its
	// own, which announces a retry the reply already answered and sends another request.
	it("opens no saga of its own for a cooling route's continuation when a reply takes the open saga as it starts", async () => {
		const run = createRecovery();
		run.gates.save.release();
		run.gates.start.release();
		const policy = run.recovery.handleRetryableError(overloaded());
		await run.gates.wait.entered;
		const held = assistant(sonnet, {
			stopReason: "error",
			errorMessage: `The route is cooling; no request goes to ${selector(sonnet)}`,
		});
		const continuing = run.recovery.continueOnNextRoute(held);
		// The reply lands in the first step after the call returns.
		run.answer();
		await continuing;
		await policy;
		const dispatched = run.runContinuations();
		await Promise.all(run.ends);
		await run.recovery.retryPromise;

		expect({
			dispatched,
			events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
			ends: endKinds(run.events),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({
			dispatched: 0,
			events: [
				{ type: "auto_retry_start", saga: 1 },
				{ type: "auto_retry_start", saga: 1 },
				{ type: "auto_retry_end", saga: 1 },
			],
			ends: ["recovered"],
			retryPromise: undefined,
		});
	});

	// Failure mode: a usage-limit failure waits on its reset redemption while a second failure joins its saga and
	// reaches a dead end. Neither published a start, so an end that decides by the start alone ends the saga
	// silently, though two attempts joined it.
	it("closes a saga two attempts joined with a numbered end at a dead end, though no start was published", async () => {
		const run = createRecovery();
		run.gates.redeem = new Gate();
		for (const gate of [run.gates.save, run.gates.start, run.gates.wait]) gate.release();
		spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const limited = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			errorModelScoped: true,
		});
		await run.recovery.recordUsageLimitOutcome(limited);
		const waiting = run.recovery.handleRetryableError(limited);
		await run.gates.redeem.entered;
		// A hard error the chain was asked to recover, with no chain to walk, is a dead end of the policy. A refusal
		// is not one on a saga's second attempt: sami resends a refusal to the same model first.
		const rejected = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "400 invalid_request_error: messages.0.content: text content blocks must be non-empty",
		});
		await run.recovery.handleRetryableError(rejected, { hardErrorFallback: true });
		run.gates.redeem.release();
		await waiting;
		await Promise.all(run.ends);

		expect({
			events: sagaEvents(run.events).map(({ type, saga, attempt }) => ({ type, saga, attempt })),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({ events: [{ type: "auto_retry_end", saga: 1, attempt: 1 }], retryPromise: undefined });
	});

	/**
	 * A failure opens saga 1, and its retry's request is in flight when the user cancels. No session abort stops a
	 * streaming request, so the cancel releases the saga's wait and leaves the saga open; then `failure` ends that
	 * request. Returns what must hold for the saga.
	 */
	async function failAfterInFlightCancel(failure: AssistantMessage, settings: Record<string, unknown> = {}) {
		const run = createRecovery({ settings });
		for (const gate of Object.values(run.gates)) gate.release();
		await run.recovery.handleRetryableError(overloaded());
		const sent = run.sendContinuations();
		run.cancel();
		await run.recovery.recordUsageLimitOutcome(failure);
		const retried = await run.recovery.handleRetryableError(failure);
		const dispatched = run.runContinuations();
		await Promise.all(run.ends);
		await run.recovery.retryPromise;
		return {
			sent,
			retried,
			dispatched,
			resetRedemptions: run.resetRedemptions.calls,
			stoppedTurnRecords: run.sessionMessages.filter(
				message => message.role === "assistant" && message.stopReason === "aborted",
			).length,
			failureText: failure.errorMessage,
			ends: sagaEvents(run.events).flatMap(event =>
				event.type === "auto_retry_end"
					? [{ saga: event.saga, success: event.success, attempt: event.attempt, finalError: event.finalError }]
					: [],
			),
			endKinds: sagaEvents(run.events).flatMap(event => (event.type === "auto_retry_end" ? [event.kind] : [])),
			retryPromise: run.recovery.retryPromise,
		};
	}

	// Failure mode: the next policy call joins the cancelled saga and runs its recovery before it reads the cancel: for
	// a usage limit it asks the host to redeem a saved reset, so a retry the user cancelled can spend the reset.
	it("redeems no reset for a usage-limit failure of a retry cancelled while its request was in flight", async () => {
		spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const weeklyLimit = "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000";
		const limited = assistant(sonnet, { stopReason: "error", errorMessage: weeklyLimit, errorModelScoped: true });

		expect(await failAfterInFlightCancel(limited)).toEqual({
			sent: 1,
			retried: false,
			dispatched: 0,
			resetRedemptions: 0,
			stoppedTurnRecords: 1,
			failureText: weeklyLimit,
			ends: [{ saga: 1, success: false, attempt: 1, finalError: weeklyLimit }],
			endKinds: [undefined],
			retryPromise: undefined,
		});
	});

	// Failure mode: the next policy call joins the cancelled saga as another attempt, so a failure that spends the
	// retry budget closes the saga as exhausted: the failed turn reads as a spent retry budget, though the cancel let
	// no further attempt run, and the turn the user stopped gets no stop record.
	it("ends a retry cancelled while its request was in flight once, on the failure that ends that request", async () => {
		const failure = overloaded();

		expect(await failAfterInFlightCancel(failure, { "retry.maxRetries": 1 })).toEqual({
			sent: 1,
			retried: false,
			dispatched: 0,
			resetRedemptions: 0,
			stoppedTurnRecords: 1,
			failureText: "503 service unavailable: overloaded_error",
			ends: [{ saga: 1, success: false, attempt: 1, finalError: "503 service unavailable: overloaded_error" }],
			endKinds: [undefined],
			retryPromise: undefined,
		});
	});

	// Failure mode: a cancel lands while the retried request is in flight, and that request then fails on OpenAI's
	// cyber_policy, which goes on through continueOnNextRoute. That entry reads the next route and joins the cancelled
	// saga before it reads the cancel: it publishes another start and ends the saga as cancelled at an attempt the
	// cancel never let run. A later policy call for the same failure must not open a saga of its own either.
	it.each(["model", "cooling"] as const)(
		"ends a cancelled retry on the cyber_policy failure of its in-flight request before the next route is read (%s)",
		async route => {
			const cyberPolicy =
				"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
			const run = createRecovery({ current: gpt });
			for (const gate of Object.values(run.gates)) gate.release();
			const closure = new CyberPolicyClosure();
			closure.record();
			run.host.cyberPolicyClosure = () => closure;
			await run.recovery.handleRetryableError(
				assistant(gpt, { stopReason: "error", errorMessage: "503 service unavailable: overloaded_error" }),
			);
			const sent = run.sendContinuations();
			run.cancel();
			if (route === "cooling") {
				run.host.modelRouter().recordFailure(gpt, { cause: "error", errorMessage: "503 service unavailable" });
			}
			const nextRoute = run.host.modelRouter().chooseNow(run.recovery.routeRequest(gpt)).kind;
			const refused = assistant(gpt, { stopReason: "error", errorMessage: cyberPolicy });
			const continued = await run.recovery.continueOnNextRoute(refused);
			const retried = await run.recovery.handleRetryableError(refused);
			const dispatched = run.runContinuations();
			await Promise.all(run.ends);
			await run.recovery.retryPromise;

			expect({
				sent,
				nextRoute,
				continued,
				retried,
				dispatched,
				resetRedemptions: run.resetRedemptions.calls,
				stoppedTurnRecords: run.sessionMessages.filter(
					message => message.role === "assistant" && message.stopReason === "aborted",
				).length,
				events: sagaEvents(run.events).map(event =>
					event.type === "auto_retry_end"
						? { type: event.type, saga: event.saga, attempt: event.attempt, finalError: event.finalError }
						: { type: event.type, saga: event.saga, attempt: event.attempt },
				),
				retryPromise: run.recovery.retryPromise,
			}).toEqual({
				sent: 1,
				nextRoute: route === "model" ? "model" : expect.stringMatching(/^(wait|blocked)$/),
				continued: false,
				retried: false,
				dispatched: 0,
				resetRedemptions: 0,
				stoppedTurnRecords: 1,
				events: [
					{ type: "auto_retry_start", saga: 1, attempt: 1 },
					{ type: "auto_retry_end", saga: 1, attempt: 1, finalError: cyberPolicy },
				],
				retryPromise: undefined,
			});
		},
	);

	// Failure mode: a cancel lands while the policy awaits the usage-limit record, before its reset wait is armed. The
	// wait starts aborted, but the policy asks the host to redeem a saved reset before it reads that, so a retry the
	// user cancelled can spend the reset.
	it("redeems no reset for a retry cancelled while its policy call read the usage-limit record", async () => {
		const run = createRecovery();
		for (const gate of Object.values(run.gates)) gate.release();
		const marking = Promise.withResolvers<void>();
		const marked = Promise.withResolvers<void>();
		spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			marking.resolve();
			await marked.promise;
			return { switched: false };
		});
		const limited = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "429 usage_limit_reached: Weekly limit reached, retry-after-ms=1000",
			errorModelScoped: true,
		});
		const recording = run.recovery.recordUsageLimitOutcome(limited);
		await marking.promise;
		const retrying = run.recovery.handleRetryableError(limited);
		run.cancel();
		marked.resolve();
		await recording;
		const retried = await retrying;
		await Promise.all(run.ends);

		expect({
			retried,
			resetRedemptions: run.resetRedemptions.calls,
			events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({
			retried: false,
			resetRedemptions: 0,
			events: [{ type: "auto_retry_end", saga: 1 }],
			retryPromise: undefined,
		});
	});

	// Failure mode: the user cancels the retry while its policy call awaits, and another run's reply takes the cancelled
	// saga before the call resumes. The call reads the take as an attempt the reply owns and reports a retry, so the
	// session settles the failure as continuing and the turn the cancel stopped gets no error tail. Once the call reports
	// no retry, the session's second policy call for the same failure must not open a saga of its own either.
	it.each(["save", "wait"] as const)(
		"reports no retry for a cancelled saga a reply took while the policy call held the %s seam, nor on the next call",
		async seam => {
			const run = createRecovery();
			for (const name of ["save", "start", "wait"] as const) if (name !== seam) run.gates[name].release();
			const failure = overloaded();
			const policy = run.recovery.handleRetryableError(failure);
			await run.gates[seam].entered;
			run.cancel();
			run.answer();
			for (const gate of Object.values(run.gates)) gate.release();
			const retried = await policy;
			// The session hands the failure to the policy again only when the first call started no retry.
			const retriedAgain = retried ? undefined : await run.recovery.handleRetryableError(failure);
			const dispatched = run.runContinuations();
			await Promise.all(run.ends);
			await run.recovery.retryPromise;

			expect({
				retried,
				retriedAgain,
				dispatched,
				sagas: [...new Set(sagaEvents(run.events).map(event => event.saga))],
				ends: endKinds(run.events),
				retryPromise: run.recovery.retryPromise,
			}).toEqual({
				retried: false,
				retriedAgain: false,
				dispatched: 0,
				sagas: [1],
				ends: ["recovered"],
				retryPromise: undefined,
			});
		},
	);

	/**
	 * The next route's entry for a `cyber_policy` refusal, with the user's cancel, another run's reply, or both landing
	 * while the entry's drop of the refused turn waits for persistence. Returns what must hold.
	 */
	async function dropRefusedTurnUnder(interrupt: { cancel: boolean; reply: boolean }) {
		const run = createRecovery({ current: gpt });
		run.gates.start.release();
		run.gates.wait.release();
		const closure = new CyberPolicyClosure();
		closure.record();
		run.host.cyberPolicyClosure = () => closure;
		const refused = assistant(gpt, {
			stopReason: "error",
			errorMessage:
				"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
		});
		const continuing = run.recovery.continueOnNextRoute(refused);
		// The drop waits for the refused turn's persistence before it takes the turn off the branch.
		await run.gates.save.entered;
		if (interrupt.cancel) run.cancel();
		if (interrupt.reply) run.answer();
		run.gates.save.release();
		const continued = await continuing;
		// The session hands the failure to the policy only when the entry started no continuation.
		const retried = continued ? undefined : await run.recovery.handleRetryableError(refused);
		const dispatched = run.runContinuations();
		await Promise.all(run.ends);
		await run.recovery.retryPromise;
		return {
			continued,
			retried,
			dispatched,
			sagas: [...new Set(sagaEvents(run.events).map(event => event.saga))],
			ends: endKinds(run.events),
			retryPromise: run.recovery.retryPromise,
		};
	}

	// Failure mode: the user cancels the retry while the cooling-route continuation takes the refused turn off the branch,
	// and the saga is still open when the entry resumes, or another run's reply took it meanwhile. The entry reports a
	// continuation that will not run, so the session settles the failure as continuing and the turn the cancel stopped
	// gets no error tail. Once the entry reports none, the session's policy call for the same failure must not open a saga
	// of its own either.
	it.each([
		{ taker: "nothing", end: "cancelled" },
		{ taker: "a reply", end: "recovered" },
	])(
		"reports no continuation for a cancelled saga $taker took while the next route's entry dropped the refused turn",
		async ({ taker, end }) => {
			expect(await dropRefusedTurnUnder({ cancel: true, reply: taker === "a reply" })).toEqual({
				continued: false,
				retried: false,
				dispatched: 0,
				sagas: [1],
				ends: [end],
				retryPromise: undefined,
			});
		},
	);

	// Failure mode: another run's reply takes the saga, which nobody cancelled, while the cooling-route continuation takes
	// the refused turn off the branch. The retry is the reply's, and the reply recovered it. An entry that then reports no
	// continuation makes the session hand the failure to the policy, which opens a saga of its own and retries a failure
	// the reply already answered.
	it("reports the continuation of an uncancelled saga a reply took while the next route's entry dropped the refused turn", async () => {
		expect(await dropRefusedTurnUnder({ cancel: false, reply: true })).toEqual({
			continued: true,
			retried: undefined,
			dispatched: 0,
			sagas: [1],
			ends: ["recovered"],
			retryPromise: undefined,
		});
	});

	const cancelledEntryRoutes = [
		"attempt save",
		"backoff",
		"refusal walk",
		"next route's start",
		"next route's start under a newer prompt",
	] as const;
	type CancelledEntryRoute = (typeof cancelledEntryRoutes)[number];

	/**
	 * The session's first recovery entry for one failure, with the user's cancel landing while the entry awaits at
	 * `route`, then its second entry for the same failure, the policy. Returns what must hold for both.
	 */
	async function askAgainAfterCancelledEntry(route: CancelledEntryRoute) {
		const cyberPolicy =
			"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
		// A newer prompt makes the next route's entry end the cancelled saga at its first exit; without one, the cancel
		// ends it through the entry's aborted start wait.
		const nextRoute = route === "next route's start" || route === "next route's start under a newer prompt";
		const run =
			route === "refusal walk"
				? createRecovery({
						current: fable,
						// No same-model resend: the refusal walks to the credit's target at once.
						settings: { "retry.maxRetries": 0, "retry.fallbackChains": { [selector(fable)]: [selector(opus)] } },
					})
				: createRecovery({ current: nextRoute ? gpt : sonnet });
		const seams: Record<CancelledEntryRoute, Gate | undefined> = {
			"attempt save": run.gates.save,
			backoff: run.gates.wait,
			"refusal walk": undefined,
			"next route's start": run.gates.start,
			"next route's start under a newer prompt": run.gates.start,
		};
		const seam = seams[route];
		for (const gate of Object.values(run.gates)) if (gate !== seam) gate.release();
		const lookup = route === "refusal walk" ? holdKeyLookup(opus) : undefined;
		const failure =
			route === "refusal walk"
				? refusedWithCredit()
				: nextRoute
					? assistant(gpt, { stopReason: "error", errorMessage: cyberPolicy })
					: overloaded();
		if (nextRoute) {
			const closure = new CyberPolicyClosure();
			closure.record();
			run.host.cyberPolicyClosure = () => closure;
		}
		const first = nextRoute ? run.recovery.continueOnNextRoute(failure) : run.recovery.handleRetryableError(failure);
		await (lookup ? lookup.entered : seam?.entered);
		if (route === "next route's start under a newer prompt") run.host.promptGeneration = () => 1;
		run.cancel();
		lookup?.release();
		for (const gate of Object.values(run.gates)) gate.release();
		const firstRetried = await first;
		const retried = await run.recovery.handleRetryableError(failure);
		const dispatched = run.runContinuations();
		await Promise.all(run.ends);
		await run.recovery.retryPromise;
		return {
			firstRetried,
			retried,
			dispatched,
			sagas: [...new Set(sagaEvents(run.events).map(event => event.saga))],
			ends: endKinds(run.events),
			retryPromise: run.recovery.retryPromise,
		};
	}

	// Failure mode: the user cancels the retry while the session's first recovery entry for a failure awaits, and that
	// entry ends the saga as cancelled. The session can hand the same failure to a second entry (the policy after the
	// Fireworks Fast degrade, the hard-error chain consult or the cooling-route continuation), which opens a saga of its
	// own and retries the failure the user cancelled.
	it.each(cancelledEntryRoutes)(
		"opens no saga on a failure's second recovery entry after a cancel at the %s ended its first",
		async route => {
			expect(await askAgainAfterCancelledEntry(route)).toEqual({
				firstRetried: false,
				retried: false,
				dispatched: 0,
				sagas: [1],
				ends: ["cancelled"],
				retryPromise: undefined,
			});
		},
	);

	// Failure mode: the session asks the policy again for a failure on another route (a Fireworks Fast turn asks for its
	// degrade, then for its retryable error). Each failure of a cancelled saga, the one that closed it and the one whose
	// call that close stopped, then opens a new saga and retries what the user cancelled.
	it("retries neither failure of a cancelled saga when the session asks the policy again", async () => {
		const run = createRecovery();
		run.gates.start.release();
		run.gates.wait.release();
		let saves = 0;
		// Only the first failure's attempt save waits, so the second failure's call saves its turn without waiting for it.
		run.host.waitForSessionMessagePersistence = () => (++saves === 1 ? run.gates.save.pass() : Promise.resolve());
		const first = overloaded();
		const second = assistant(sonnet, {
			stopReason: "error",
			errorMessage: "503 service unavailable: upstream reset",
		});
		const firstCall = run.recovery.handleRetryableError(first);
		await run.gates.save.entered;
		run.recovery.abortRetry();
		// The cancelled saga is still open, so the second failure's call closes it with that failure.
		const secondOutcomes = [
			await run.recovery.handleRetryableError(second),
			await run.recovery.handleRetryableError(second),
		];
		run.gates.save.release();
		const firstOutcomes = [await firstCall, await run.recovery.handleRetryableError(first)];
		await Promise.all(run.ends);

		expect({
			outcomes: { first: firstOutcomes, second: secondOutcomes },
			events: sagaEvents(run.events).map(({ type, saga }) => ({ type, saga })),
			closedWith: run.events.flatMap(event => (event.type === "auto_retry_end" ? [event.finalError] : [])),
			retryPromise: run.recovery.retryPromise,
		}).toEqual({
			outcomes: { first: [false, false], second: [false, false] },
			events: [{ type: "auto_retry_end", saga: 1 }],
			closedWith: ["503 service unavailable: upstream reset"],
			retryPromise: undefined,
		});
	});
});
