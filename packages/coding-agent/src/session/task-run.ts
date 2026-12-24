/**
 * One admitted unit of work and its recovery state.
 *
 * Every model run is admitted either as a new task or as a continuation of an admitted one
 * ({@link TaskAdmission}). A task owns everything its retries and recoveries count: the retry episode with its
 * attempts, wait, cancellation and route walk, the per-task recovery budgets, and its latest outcome. Settings and
 * provider-wide cooldowns stay with the session. A provider reply carries back the task, request ordinal and retry
 * episode it was sent under ({@link ReplyReceipt}), so a late reply, a superseded attempt or another task's work
 * can change only the state it was sent for.
 */
import type { AgentMessage, AgentRouteStop } from "@oh-my-pi/pi-agent-core";
import type { AnthropicFallbackCreditHandle, AssistantMessage, AssistantRetryRecoveryKind } from "@oh-my-pi/pi-ai";
import { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { assistantTurnProducedOutput } from "./messages";

/** Where a new task came from. */
export type TaskEntry =
	/** The session before any admitted work: a resumed transcript's last reply is its outcome. */
	| "session"
	/** A typed, custom or hidden prompt. */
	| "prompt"
	/** An IRC message that wakes an idle session. */
	| "wake"
	/** A background result the yield queue delivers to an idle session. */
	| "idle-delivery"
	/** A turn an extension or the agent asks for (`triggerTurn`). */
	| "agent-message"
	/** A manual continue (`resume`). */
	| "manual-continue"
	/** Queued input that arrived with no run in flight to take it. */
	| "queued-input"
	/** An explicit retry or restore of a selected turn: a fresh execution with a fresh budget. */
	| "replay"
	/** A run started on the agent directly (an extension or SDK caller) when the current task may no longer run. */
	| "agent-run";

/**
 * How a model run is admitted: as a new task, or as a continuation of an admitted task (a tool loop, an automatic
 * retry, a compaction or frame rescue, a hand-off, a reminder, input queued during a run).
 */
export type TaskAdmission =
	| { readonly kind: "new"; readonly entry: TaskEntry; readonly acceptTerminalEmptyStop?: boolean }
	| { readonly kind: "continue"; readonly task: TaskRun; readonly cause: string };

/** What a provider reply carries back: the task it was sent for, its request ordinal, and its retry episode. */
export interface ReplyReceipt {
	readonly task: TaskRun;
	readonly ordinal: number;
	readonly episode: number;
	readonly message: AssistantMessage;
}

/** A task's result: its own latest reply (also one a retry took out of the live context), and its route stop. */
export interface TaskResult {
	readonly outcome: AssistantMessage | undefined;
	readonly routeStop: AgentRouteStop | undefined;
}

/** What a reader of one task reads of it: that task's result, whatever later task runs in the session. */
export interface TaskResultSource {
	readonly result: TaskResult;
}

/** The results of the tasks a caller drives on a session ({@link AgentSession.followCallerTasks}). */
export interface CallerTaskFollower {
	/** The latest followed task's result; undefined before the caller started one. */
	readonly result: TaskResult | undefined;
	/** Whether `message` is a reply of a followed task: the replies whose report is the caller's result. */
	owns(message: AgentMessage): boolean;
	/** Ends following. */
	stop(): void;
}

/** A failed attempt a retry episode recorded, marked when the episode ends. */
export interface PendingRetryError {
	entryId: string;
	persistenceKey: string;
	recovery: AssistantRetryRecoveryKind;
	attempt: number;
	note: string;
}

/**
 * A task's retry episode: from the failure that starts it to its end (an answer, a spent budget, a cancel, a local
 * failure). Its first attempt numbers it ({@link TaskRun.beginEpisode}); a reply bound under another number cannot
 * settle it.
 */
export class RetryEpisode {
	/** 0 until the episode begins; then its number within the task. */
	id = 0;
	attempt = 0;
	/** Ordinal of the failed request the latest attempt retries: only a reply to a later request settles the episode. */
	failedOrdinal = 0;
	/** The failed turn whose retry is scheduled or running. */
	retriedTurn: AssistantMessage | undefined;
	abortController: AbortController | undefined;
	/**
	 * Whether the latest cancel stops the turn (the user's Esc, an abort) rather than cutting it off (a process exit
	 * or shutdown).
	 */
	cancelStopsTurn = false;
	pendingErrors: PendingRetryError[] = [];
	/**
	 * The episode continues an answer a rate limit cut off after its text rendered: a rate limit on any of its
	 * attempts stays on this model.
	 */
	continuingCommittedText = false;
	/**
	 * The one continuation that may run the episode's next attempt: its own scheduled retry, or the prompt a
	 * compaction opened in its place. A continuation that is no longer the owner neither runs nor closes it.
	 */
	owner: object | undefined;
	/**
	 * How the episode ends once no reply that could settle it is still being settled ({@link TaskRun.settling}): its
	 * owner ended without a reply (`failed`, with the local error), or its task closed (`cancelled`).
	 */
	endOnSettle: { readonly kind: "failed"; readonly error: string } | { readonly kind: "cancelled" } | undefined;
	/** The continuation of the latest attempt claimed its run: the retried request went out, or is going out. */
	dispatched = false;
	/** Fallback routes whose key a walk of this episode resolved to nothing. */
	readonly walkKeyless = new Set<string>();
	genericAbortStreak = 0;
	/** Selectors a classifier refusal has already moved off in this episode. */
	readonly refusalWalkTried = new Set<string>();
	/** `provider/id` of each model a classifier refusal came from in this episode. */
	readonly refusedModels = new Set<string>();
	/** Catalog product keys of each refused model. */
	readonly refusedIdentities = new Set<string>();
	/** The walk after OpenAI's `cyber_policy` refusal. */
	refusalWalk = new RefusalWalk();
	/** The provider a long usage limit's walk passed over, for the check before the call that switch leads to. */
	walkExcludedProvider: string | undefined;
	/** Same-model retries each model has had for a classifier refusal in this episode. */
	readonly refusalRetries = new Map<string, number>();
	/** Per-model account walk allowance. */
	readonly accountPolicyRotationsRemaining = new Map<string, number>();
	/** Routes the walk held back: every run of the episode passes over them. */
	readonly heldRoutes = new Set<string>();
	#wait: PromiseWithResolvers<void> | undefined;

	/** Settled when the episode's wait ends: what `waitForRetry()` and the prompt's recovery wait follow. */
	get waiting(): Promise<void> | undefined {
		return this.#wait?.promise;
	}

	/** Opens the episode's wait, once per wait. */
	hold(): void {
		this.#wait ??= Promise.withResolvers<void>();
	}

	/** Ends the wait, releasing whoever follows it. */
	release(): void {
		const wait = this.#wait;
		this.#wait = undefined;
		wait?.resolve();
	}

	/** Clears the walk: the refusal walk, held routes and the continuation of a rate-limited answer. */
	clearWalk(): void {
		this.refusalWalkTried.clear();
		this.heldRoutes.clear();
		this.refusedModels.clear();
		this.refusedIdentities.clear();
		this.walkExcludedProvider = undefined;
		this.refusalWalk = new RefusalWalk();
		this.accountPolicyRotationsRemaining.clear();
		this.continuingCommittedText = false;
	}
}

/** One admitted unit of work, from its admission through its continuations to its terminal result. */
export class TaskRun implements TaskResultSource {
	readonly id: number;
	readonly entry: TaskEntry;
	/**
	 * The task that was current when this one was admitted, until this one starts its first run, is released or
	 * closes: a released admission hands the session back to it. Severed then, so no task keeps the tasks before it.
	 */
	previous: TaskRun | undefined;
	/** The open retry episode, or an idle one (attempt 0) until a failure begins it. */
	retry = new RetryEpisode();
	#episodes = 0;
	/** Episodes an end took whose wait the end has not released yet: the task still reads as retrying. */
	readonly #closing = new Set<RetryEpisode>();
	#ordinals = 0;
	/** Whether a run of this task has been claimed. */
	dispatched = false;
	/** Why no further run of this task may be admitted (a stop, a session change, a dispose); empty while live. */
	readonly revocations = new Set<string>();
	/** A stop left input the stopped run had queued: one drain of it continues this task, then the task closes. */
	drainGrant = false;
	closed = false;
	#outcome: AssistantMessage | undefined;
	#routeStop: AgentRouteStop | undefined;
	/**
	 * Replies of this task still being settled: an answer until its message_end settles, a failure until its run's
	 * end maintenance does.
	 */
	readonly settling = new Set<ReplyReceipt>();
	// Per-task recovery budgets.
	emptyStopRetryCount = 0;
	unexpectedStopRetryCount = 0;
	malformedFunctionCallRetryCount = 0;
	streamStallContinueCount = 0;
	keyCommandRetryCount = 0;
	/** One terminal empty stop is accepted for this task. */
	acceptTerminalEmptyStop: boolean;
	/**
	 * An idle delivery of this session's own background job results (`async-result`): a caller that awaits those jobs
	 * (the task executor's barrier) goes on with its request in it ({@link AgentSession.followCallerTasks}).
	 */
	readonly ownerWork: boolean;
	/** The Anthropic fallback credit a retry of this task queued for its next request. */
	activeFallbackCreditRedemption: { targetSelector: string; handle: AnthropicFallbackCreditHandle } | undefined;
	/** Credential rows that failed with a usage limit in this task's current retry episode. */
	readonly usageLimitFailedCredentialIds = new Set<number>();
	/** Failed turns kept in context to be continued from. */
	keptTurns: AssistantMessage[] = [];

	constructor(
		id: number,
		entry: TaskEntry,
		options: { previous?: TaskRun; acceptTerminalEmptyStop?: boolean; ownerWork?: boolean } = {},
	) {
		this.id = id;
		this.entry = entry;
		this.previous = options.previous;
		this.acceptTerminalEmptyStop = options.acceptTerminalEmptyStop === true;
		this.ownerWork = options.ownerWork === true;
		// The transcript's own work ran before this session took it over: it is dispatched work, which a continuation
		// (a resume after compaction, a retry of its last turn) goes on with.
		this.dispatched = entry === "session";
	}

	/** Whether a run of this task may still be admitted. */
	get live(): boolean {
		return this.revocations.size === 0 && !this.closed;
	}

	/**
	 * This task claimed its first run. Returns the earlier tasks it supersedes (each one that ran, and each one that may
	 * no longer run) and severs its link to them; a task still in its setup is a concurrent entry it leaves.
	 */
	dispatch(): TaskRun[] {
		if (this.dispatched) return [];
		this.dispatched = true;
		const superseded: TaskRun[] = [];
		for (let earlier = this.previous; earlier && !earlier.closed; earlier = earlier.previous) {
			if (earlier.dispatched || !earlier.live) superseded.push(earlier);
		}
		this.previous = undefined;
		return superseded;
	}

	/** This task's admission ended without a run of its own. Returns the task it hands the session back to. */
	release(): TaskRun | undefined {
		this.revocations.add("released");
		const previous = this.previous;
		this.previous = undefined;
		return previous;
	}

	/** Whether `receipt` is this task's newest reply: no later reply of the task arrived after it. */
	isLatest(receipt: ReplyReceipt): boolean {
		return receipt.task === this && receipt.ordinal === this.#ordinals;
	}

	/**
	 * Records a reply sent for this task, in the order the replies arrive, before anything settles it. A closed task
	 * starts no run, so a reply that reaches it after its close is its run in flight at the close (the aborted reply of
	 * a stopped run): it is still this task's outcome.
	 */
	receive(message: AssistantMessage, episode: number): ReplyReceipt {
		const receipt: ReplyReceipt = { task: this, ordinal: ++this.#ordinals, episode, message };
		this.#outcome = message;
		this.settling.add(receipt);
		return receipt;
	}

	/** The run of this task ended because no route could serve it. */
	noteRouteStop(stop: AgentRouteStop): void {
		this.#routeStop = stop;
	}

	/** Begins a retry episode: the idle one gets the next number. */
	beginEpisode(): RetryEpisode {
		const episode = this.retry;
		episode.id = ++this.#episodes;
		return episode;
	}

	/** Takes the retry episode for an end, leaving an idle one: a reply that settles meanwhile finds nothing open. */
	takeEpisode(): RetryEpisode {
		const episode = this.retry;
		// The episode's wait (a backoff, a usage-limit wait) ends with it, whatever ends it.
		episode.abortController?.abort();
		episode.abortController = undefined;
		this.retry = new RetryEpisode();
		if (episode.waiting) this.#closing.add(episode);
		return episode;
	}

	/** The end of a taken episode is done: whoever follows its wait goes on. */
	releaseEpisode(episode: RetryEpisode): void {
		this.#closing.delete(episode);
		episode.release();
	}

	/** The wait of the open episode, or of one whose end is still running. */
	get retryWait(): Promise<void> | undefined {
		const open = this.retry.waiting;
		if (open) return open;
		for (const episode of this.#closing) return episode.waiting;
		return undefined;
	}

	/**
	 * Whether `receipt` can settle `episode`: a reply sent for this task under that episode, to a request after the
	 * one whose failure the episode retries.
	 */
	settles(receipt: ReplyReceipt | undefined, episode: RetryEpisode): boolean {
		return (
			receipt !== undefined &&
			receipt.task === this &&
			episode.id !== 0 &&
			receipt.episode === episode.id &&
			receipt.ordinal > episode.failedOrdinal
		);
	}

	/** Whether a reply that can still settle `episode` is being settled. */
	settlesLater(episode: RetryEpisode): boolean {
		for (const receipt of this.settling) {
			if (!this.settles(receipt, episode)) continue;
			if (receipt.message.stopReason === "error" || assistantTurnProducedOutput(receipt.message)) return true;
		}
		return false;
	}

	/** The task's result: its own latest reply and route stop, whatever task runs after it. */
	get result(): TaskResult {
		return { outcome: this.#outcome, routeStop: this.#routeStop };
	}

	/**
	 * Closes the task once, before anything about its close is announced: no run of it starts again, so its result
	 * changes only by the run it had in flight. Returns false when already closed.
	 */
	close(): boolean {
		if (this.closed) return false;
		this.closed = true;
		this.previous = undefined;
		return true;
	}
}
