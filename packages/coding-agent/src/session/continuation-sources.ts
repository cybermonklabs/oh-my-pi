/**
 * Every continuation the session schedules names its source, and every source is classified here
 * ({@link CONTINUATION_KINDS}): what the run that serves it takes as it claims the agent. The request type
 * ({@link ContinuationRequest}) follows the class, so a source with no class, or a request without the claim its class
 * asks for, does not compile.
 *
 * The rule the classes serve: a continuation an end routine (or the resume of one) schedules while it holds a retry
 * attempt gives the run it claims that attempt (`successor-claimed`), whether or not that run's request reports that it
 * left. A stream function that reads no dispatch hold (an extension's own SDK, a native bridge) reports nothing; without
 * the claim, the end's handoff closes the attempt when the continuation's work ends while the run goes on, and the
 * attempt publishes a second `auto_retry_end`. The session's scheduler gives that claim to every continuation scheduled
 * within an end's scope, by that end's token ({@link TurnRecovery.continuationClaim}), so no call site opts in. A
 * continuation scheduled outside every end's scope states its claim, and its class decides which one it may state.
 */

/** Every source a scheduled continuation may name; each has its class in {@link CONTINUATION_KINDS}. */
export type ContinuationSource =
	| "empty-stop-retry"
	| "malformed-function-call-retry"
	| "stream-stall-continue"
	| "unexpected-stop-retry"
	| "compaction-retry"
	| "shake-retry"
	| "incomplete-retry"
	| "experimental-context-rollover-retry"
	| "context-promotion-overflow"
	| "promoted-model-overflow"
	| "context-promotion-incomplete"
	| "frame-rescue-queued-message"
	| "ttsr-interrupt"
	| "automatic-retry"
	| "manual-retry"
	| "manual-continue"
	| "ask-reanswer"
	| "queued-message-drain"
	| "compaction-queued-message"
	| "auto-continue-queued-message"
	| "todo-reminder"
	| "plan-mode-reminder"
	| "checkpoint-rewind-reminder"
	| "ttsr-injection"
	| "maintenance-release"
	| NewRunSource;

/** The choice a run made that ends it at a turn boundary, so the task goes on in a new run (`continueInNewRun`). */
export type NewRunSource = "prewalk-handoff" | "plan-yolo-handoff" | "context-promotion" | "model-return";

/** What the run that serves a continuation takes as it claims the agent. */
export type ContinuationKind =
	/**
	 * An end routine schedules it within its own scope to carry on its turn: the failed or cut-off turn sent again, or
	 * repaired first. The run that serves it takes the attempt that end, or the handoff it left, holds. It states no
	 * claim: the end's scope gives it.
	 */
	| "end-turn"
	/**
	 * Follow-up work held for an end and scheduled outside that end's scope (a TTSR interruption's child): it names the
	 * end it carries on ({@link HeldForEnd}), and the run that serves it takes that end's attempt.
	 */
	| "held-end-turn"
	/** A retry policy's own continuation: the run that serves it takes the attempt the policy began. */
	| "retry-attempt"
	/**
	 * New work, not an end's turn: queued input, a reminder, a hand-off to a new run, an operator's action. It states
	 * `"none"`. Scheduled within an end's scope, its run still takes that end's attempt, as every continuation does.
	 */
	| "new-work";

/** The class of every continuation source. A source missing here, or classified twice, does not compile. */
export const CONTINUATION_KINDS = {
	"empty-stop-retry": "end-turn",
	"malformed-function-call-retry": "end-turn",
	"stream-stall-continue": "end-turn",
	"unexpected-stop-retry": "end-turn",
	"compaction-retry": "end-turn",
	"shake-retry": "end-turn",
	"incomplete-retry": "end-turn",
	"experimental-context-rollover-retry": "end-turn",
	"context-promotion-overflow": "end-turn",
	"promoted-model-overflow": "end-turn",
	"context-promotion-incomplete": "end-turn",
	"frame-rescue-queued-message": "end-turn",
	"ttsr-interrupt": "held-end-turn",
	"automatic-retry": "retry-attempt",
	"manual-retry": "new-work",
	"manual-continue": "new-work",
	"ask-reanswer": "new-work",
	"queued-message-drain": "new-work",
	"compaction-queued-message": "new-work",
	"auto-continue-queued-message": "new-work",
	"todo-reminder": "new-work",
	"plan-mode-reminder": "new-work",
	"checkpoint-rewind-reminder": "new-work",
	"ttsr-injection": "new-work",
	"maintenance-release": "new-work",
	"prewalk-handoff": "new-work",
	"plan-yolo-handoff": "new-work",
	"context-promotion": "new-work",
	"model-return": "new-work",
} as const satisfies Record<ContinuationSource, ContinuationKind>;

/**
 * The claim of a `held-end-turn` continuation: the end it carries on, read as its run claims the agent (undefined while
 * no end holds it yet).
 */
export interface HeldForEnd {
	readonly heldFor: () => number | undefined;
}

/** The claim of a `retry-attempt` continuation: the attempt the retry policy began. */
export interface RetryAttemptClaim {
	readonly retryAttempt: number;
}

/** A claim a continuation states: `"none"`, the end it is held for, or the attempt its retry policy began. */
export type ContinuationClaim = "none" | HeldForEnd | RetryAttemptClaim;

/** The claim field a continuation of class `K` takes. */
type ClaimField<K extends ContinuationKind> = K extends "end-turn"
	? { readonly claim?: never }
	: K extends "held-end-turn"
		? { readonly claim: HeldForEnd }
		: K extends "retry-attempt"
			? { readonly claim: RetryAttemptClaim }
			: { readonly claim: "none" };

/**
 * A continuation request with scheduler options `Options`: its source, and the claim the source's class asks for. Every
 * scheduler of the session takes this type.
 */
export type ContinuationRequest<Options extends object = object> = {
	[S in ContinuationSource]: Options & { readonly source: S } & ClaimField<(typeof CONTINUATION_KINDS)[S]>;
}[ContinuationSource];
