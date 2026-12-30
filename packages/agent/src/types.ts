import type {
	ApiKey,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	Effort,
	ImageContent,
	Message,
	Model,
	ServiceTier,
	SimpleStreamOptions,
	Static,
	streamSimple,
	TextContent,
	Tool,
	ToolCallProviderMetadata,
	ToolChoice,
	ToolResultMessage,
	ToolResultProviderMetadata,
	TSchema,
} from "@oh-my-pi/pi-ai";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import type { HarmonyAuditEvent } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import type { AppendOnlyContextManager } from "./append-only-context";
import type { RepeatedPerCallMessages } from "./repeated-per-call-messages";
import type { AgentRunCoverage, AgentRunSummary } from "./run-collector";
import type { SentToolDefinitions } from "./sent-tool-definitions";
import type { AgentTelemetryConfig } from "./telemetry";
import type { ToolExecution } from "./tool-context";

/** Stream function - can return sync or Promise for async config lookup */
export type StreamFn = (
	...args: Parameters<typeof streamSimple>
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/** Runtime identity copied by request transforms, never serialized as part of a message. */
export const INPUT_THINKING_OWNER = Symbol("input-thinking-owner");
export type InputThinkingOwner = { [INPUT_THINKING_OWNER]?: object };

/** Request options belonging to input that is about to reach the provider. */
export interface PreparedInputThinking {
	reasoning: Effort | undefined;
	disableReasoning: boolean;
	promptCacheKey: string | undefined;
}

/** Effects that require a provider start, not just a recorded input. */
export interface PreparedInputDelivery {
	/** History as it reads after an input-owned live model switch. */
	history?: readonly AgentMessage[];
	modelState?: {
		appendOnlyContext: AppendOnlyContextManager | undefined;
		thinking: PreparedInputThinking;
	};
	messages?: readonly AgentMessage[];
	removeHistory?: (message: AgentMessage) => boolean;
	commit(): void;
}

/** A policy and its companions rendered for one request, not yet published to the agent or transcript. */
export interface PreparedInputContext {
	systemPrompt: string[];
	baseSystemPrompt: string[];
	replaceSystemPromptPrefix?: boolean;
	/** Later inputs in this request prepare against this base instead of performing their own first recall. */
	claimsRecall: boolean;
	messages: readonly AgentMessage[];
	delivery?: PreparedInputDelivery;
	isCurrent(recordAborted?: boolean): boolean;
	commit(publishSystemPrompt: boolean): boolean;
}

export interface AgentInputPreparation {
	/** Exact original inputs that contributed to the preparation. A subset cannot accept it. */
	owners: readonly AgentMessage[];
	initial: PreparedInputContext;
	isOwned(recordAborted?: boolean): boolean;
	/** Re-render if the base changed or an earlier preparation in this request owns the recall. */
	prepare(
		recallBase: string[] | undefined,
		signal?: AbortSignal,
		forProvider?: boolean,
	): PreparedInputContext | undefined | Promise<PreparedInputContext | undefined>;
}

/** Staged queue preparation; commit synchronously only while the batch is still owned. */
export interface QueuedMessagePreparation {
	/** Append context after the originals; undefined stops this attempt, retaining originals unless explicitly removed. */
	commit(): readonly AgentMessage[] | undefined;
	/** A direct preparation that may need visible history before its policy is committed. */
	replaceSystemPromptPrefix?: boolean;
	/** Policy that still belongs to these originals after this queue claim is handed to the run. */
	inputContext?: AgentInputPreparation;
	/** This queue batch installed its system prompt without staging it. */
	publishedSystemPrompt?: boolean;
}

/** The draft before the model gate and credential waits. */
export interface PreparedModelCall {
	systemPrompt: string[];
	baseSystemPrompt?: string[];
	model: Model;
	/** Active definitions before wire normalization, for replaying a held declaration. */
	sourceTools: AgentContext["tools"];
	tools: Context["tools"];
	recountTools: () => string;
}

/** Which agent queue a batch came from: steering amends the running task, follow-ups start the next one. */
export type QueuedMessageQueue = "steering" | "followUp";

/** Prepare an exclusively claimed batch. Undefined delivers unchanged; the signal also aborts when the claim is cancelled. */
export type PrepareQueuedMessages = (
	messages: readonly AgentMessage[],
	signal: AbortSignal,
	queue: QueuedMessageQueue,
) => QueuedMessagePreparation | undefined | Promise<QueuedMessagePreparation | undefined>;

/**
 * Synchronous arbiter over queued messages leaving a queue for delivery, for a
 * queue whose messages someone else may withdraw concurrently (a session homed
 * on another thread whose view pops them).
 */
export interface QueuedMessageGate {
	/**
	 * Called with the batch about to be removed from `queue` for delivery; returns
	 * the candidates that must be dropped from the queue instead. The others are
	 * claimed for delivery.
	 */
	claim(queue: QueuedMessageQueue, candidates: readonly AgentMessage[]): readonly AgentMessage[];
	/** Called with claimed messages that left delivery undelivered (requeued, withdrawn, or cancelled). */
	release(messages: readonly AgentMessage[]): void;
}

/** The queue {@link QueuedDeliveryHold.stage} places a message in. */
export type QueuedDeliveryQueue = QueuedMessageQueue;

/**
 * A hold on the delivery of queued input (`Agent.holdQueuedDelivery`). While any hold is up, a take returns only
 * staged messages, oldest first across every hold and both queues, and never unstaged input.
 */
export interface QueuedDeliveryHold {
	/**
	 * Place `message` at the front of `queue`, ahead of unstaged input, after earlier staged messages; it becomes an
	 * exemption taken in staging order: a take of `queue` returns it once it is the oldest staged message still queued.
	 */
	stage(queue: QueuedDeliveryQueue, message: AgentMessage): void;
	/** Staging is complete: from now the hold ends by itself as soon as none of its staged messages is still queued. */
	completeStaging(): void;
	/** Staged messages of this hold still queued. */
	readonly stagedPending: number;
	/**
	 * End the hold now (idempotent). Its staged messages still queued stay at the front of their queues as ordinary
	 * input. Wakes steering waiters and emits the queue change when the last hold ends.
	 */
	release(): void;
	readonly ended: boolean;
	/** Resolves once the hold ended (by release or by completeStaging + empty). */
	readonly whenEnded: Promise<void>;
}

/** Called once an aside has been inserted into the agent's live context. */
export const ASIDE_MESSAGE_COMMIT = Symbol("aside-message-commit");
/** Symbol-keyed handoff for one finalized, tool-owned stream speculation session. */
export const SPECULATIVE_STREAM_SESSION = Symbol("speculative-stream-session");
/** Called when an aside was drained but the agent loop ended before inserting it. */
export const ASIDE_MESSAGE_DISCARD = Symbol("aside-message-discard");

export type CommittableAsideMessage = AgentMessage & {
	[ASIDE_MESSAGE_COMMIT]?: () => void;
	[ASIDE_MESSAGE_DISCARD]?: (error: Error) => void;
};

/**
 * An aside entry: a ready {@link AgentMessage}, or a sync thunk evaluated at
 * injection time that returns the message to inject or `null` to skip it. Thunks
 * let the producer make the final inject-or-drop decision against current state
 * (e.g. dropping late diagnostics a newer edit superseded).
 */
export type AsideMessage = CommittableAsideMessage | (() => CommittableAsideMessage | null);

/** Where the loop polls asides: after a tool batch (`"work"`) or after a turn without tool calls (`"stop"`). */
export type AsideBoundary = "work" | "stop";

export interface AgentTurnEndContext {
	/** Assistant/user message that just completed this turn boundary. */
	message: AgentMessage;
	/** Tool results produced by this turn, already paired with `message` in the live context. */
	toolResults: ToolResultMessage[];
	/**
	 * Passive model-visible messages appended after the tool results at this
	 * boundary. The agent loop always sends an array (possibly empty);
	 * absent is equivalent to empty for hosts that construct the context.
	 */
	additionalMessages?: AgentMessage[];
	/** True when the current tool-loop batch is continuing without yielding to post-turn steering. */
	willContinue: boolean;
}

export interface AgentPreModelCallStop {
	/** Stop the agent loop before sending the next provider request. */
	stop: true;
	/** Optional owner-facing reason, logged by the loop when it stops. */
	reason?: string;
	/** Preserve unaccepted queued inputs for the continuation committed by this stop. */
	requeueUndelivered?: boolean;
	/**
	 * Commits what the stop starts (a continuation in a new run). The loop calls it with the call it takes the stop
	 * for, once the gate has answered, and not when the run was aborted or `Agent.reset` retired it. It answers
	 * {@link AgentPreModelCallTake}: true when it committed (the loop takes the stop), false when it refuses the stop
	 * and the request goes out (a stop made for another request, or state that changed since), or a bare stop when
	 * it refuses the stop and the request may not go out either (a cost cap reached since): the loop takes that stop,
	 * which commits nothing. A stop the loop does not take commits nothing. The stop's own maker binds it to the
	 * request it was made for ({@link AgentModelCall.request}) and commits it once.
	 */
	accept?: (call: AgentModelCallRequest) => AgentPreModelCallTake;
}

export type AgentPreModelCallResult = AgentPreModelCallStop | undefined;

/**
 * What {@link AgentPreModelCallStop.accept} answers: `true`, it committed and the loop takes the stop; `false`, it
 * refuses the stop and the request goes out; a bare stop, it refuses the stop and the loop stops with this one,
 * which commits nothing (its `reason` is logged as a gate's is).
 */
export type AgentPreModelCallTake = boolean | { stop: true; reason?: string };

/** The request a stop's `accept` is asked for: its route, its turn-boundary flag and its identity. */
export type AgentModelCallRequest = Pick<AgentModelCall, "model" | "turnBoundary" | "request">;

/**
 * What a pre-model-call gate is told about the request it gates ({@link AgentBeforeModelCall}).
 */
export interface AgentModelCall {
	/** The route the request goes to: the run's model. */
	model: Model;
	/**
	 * True when the request opens a new turn after a turn of this run ended: no turn is open, the run has had a reply
	 * (so this is not the run's first request after its route was chosen), and the request is not the rest of the turn
	 * that reply left open. False for a re-sample or retry inside an open turn (a Harmony re-sample) and for a
	 * continuation of the same turn: a re-sample of a paused reply (`pause_turn`), also once the tool calls it carried
	 * ran, the continuation after a reply cut at its output limit, a soft tool requirement's forced turn, the nudge
	 * after a tool call leaked as text, whatever steer or aside joins it. A gate that stops here leaves no turn open;
	 * it records the turn's input unless {@link AgentPreModelCallStop.requeueUndelivered} keeps queued input for the
	 * continuation. A host can go on in a new run, whose route hook chooses again.
	 */
	turnBoundary: boolean;
	/**
	 * The request this call gates: one value per pre-model call, the same for every gate composed on it. A stop that
	 * commits for one request compares it in its `accept`, so a stop kept and returned for a later request is refused
	 * there. `{ ...call }` keeps it.
	 */
	request: symbol;
	/**
	 * Holds an answer for this call: the loop waits for it once the gate has answered, and the first held stop is the
	 * gate's answer, whatever the gate returned or threw after it (the throw is logged, and thrown again if the stop's
	 * `accept` refuses it and the request goes out). A held answer that rejects, with no held stop, fails the call as
	 * a throw of the gate would. Holds are taken until the gate returns, before anything is awaited: a hold made later
	 * (by an async gate after its first `await`, or by a task the gate queued) is ignored, and logged. Hold the answer
	 * as soon as it exists, so a caller that drops or replaces it cannot lose it; the answer is copied when it
	 * settles. `{ ...call }` keeps the hold.
	 */
	hold(answer: AgentPreModelCallResult | Promise<AgentPreModelCallResult>): void;
}

/**
 * A pre-model-call gate. Return {@link AgentPreModelCallStop} to refuse the
 * request, or nothing to proceed; the signal aborts with the run. `call`
 * names the request's route and whether it opens a new turn.
 */
export type AgentBeforeModelCall = (
	context: Context,
	signal: AbortSignal | undefined,
	call: AgentModelCall,
) => AgentPreModelCallResult | void | Promise<AgentPreModelCallResult | void>;

/**
 * Why a run's route hook let no request go out ({@link AgentRouteChoice} `blocked`, or the stop an
 * {@link AgentRouteChange} returns). The run's `agent_end` carries it (`stop`), so every caller that started the run
 * reads one code:
 * - `model_cooldown`: every route the run may take is cooling, and the soonest cooldown (`route`, until
 *   `retryAtMs`) ends past the host's wait bound. Retryable: the same input can go once the cooldown ends.
 * - `context_overflow`: the route the run chose (`route`) cannot hold the run's history, compacted or not.
 * - `no_route`: no route the run may take can serve it and none is cooling: each is above the run's effort cap or
 *   held back by the host's own tests, and none lacks only a key. `route` names the model the run was asked for.
 */
export interface AgentRouteStop {
	code: "model_cooldown" | "context_overflow" | "no_route";
	/** Owner-facing text naming the route, and its deadline for a cooldown. */
	reason: string;
	/** Whether the same input may be sent again later and succeed (a cooldown ends by its time). */
	retryable: boolean;
	/**
	 * The route the stop names (`provider/id` with its `@upstream`): the cooldown that ends soonest, the route chosen,
	 * or, for `no_route`, the model the run was asked for.
	 */
	route: string;
	/** When that cooldown ends (epoch ms), for `model_cooldown`. */
	retryAtMs?: number;
}

/**
 * The route that serves one run, as a host's route hook answers it ({@link AgentRouteHook}):
 * - `model`: every request of the run goes to `model`, at `thinkingLevel` when the key is present (`undefined`
 *   there: no effort, for a model without reasoning or a route run with reasoning off), with reasoning turned off
 *   when `disableReasoning` is true (an explicit `off`) and on otherwise. Answering the agent's own model object keeps
 *   the route, and keeps its effort unless `thinkingLevel` is present; any other model object installs it for the run.
 * - `wait`: no route can serve yet; the run waits `wait` ms (the run's abort signal ends the wait) and asks again.
 * - `blocked`: no route can serve within the host's bound; the run ends where it would send its first request, as a
 *   gate stop does ({@link AgentPreModelCallStop}): its input is recorded and nothing is sent (a resumed tail of
 *   unpaired tool calls runs first, so their results pair with them). Its `agent_end` carries `stop`.
 */
export type AgentRouteChoice =
	| {
			model: Model;
			thinkingLevel?: Effort;
			disableReasoning?: boolean;
			/**
			 * `model` is the resolver's own result, which the host read before it answered
			 * ({@link Agent.resolveModel}): the agent installs it as it is. Resolving it again would move a resolver
			 * that does not answer its own output with itself off the route the host chose.
			 */
			adopted?: boolean;
	  }
	| { wait: number }
	| { blocked: AgentRouteStop };

/** What a route hook is asked: the model the agent holds, and the run's abort signal. */
export interface AgentRouteRequest {
	model: Model;
	signal: AbortSignal;
}

/** Chooses the route that serves a run; asked once per run, before its first request. */
export type AgentRouteHook = (request: AgentRouteRequest) => Promise<AgentRouteChoice>;

/**
 * Called once a run installed a route other than the agent's model (the agent already holds `to` and its effort).
 * The host makes its own state follow the switch (provider sessions, prompt cache key, system prompt), and leaves
 * the agent's messages as the history the run goes on from: the history rebuilt for `to`, compacted to fit it. A
 * stop it returns (`to` cannot hold that history) ends the run as a `blocked` answer does, before any request.
 */
export type AgentRouteChange = (change: {
	from: Model;
	to: Model;
	signal: AbortSignal;
}) => Promise<AgentRouteStop | undefined | void>;

/**
 * The loop's view of a route answer ({@link AgentLoopConfig.chooseRoute}). `history`, set when the route changed,
 * is the history the run started from, rebuilt for the new route: the run's context becomes it followed by the run's
 * new messages.
 */
export type AgentRunRoute = { history?: AgentMessage[] } | { wait: number } | { blocked: AgentRouteStop };

/**
 * What a session route hook's preparation answers ({@link AgentSessionRouteHook.prepare}):
 * - `route`: a candidate the host prepared with nothing visible changed (the route, its effort, the history rebuilt
 *   for it and its fit); `token` is the host's own record of it, opaque to the agent, which hands it back to
 *   {@link AgentSessionRouteHook.commit} unread.
 * - `wait`, `blocked`: as an {@link AgentRouteChoice} answers them; no commit follows.
 */
export type AgentRoutePreparation =
	| { readonly kind: "route"; readonly token: unknown }
	| { wait: number }
	| { blocked: AgentRouteStop };

/**
 * What a session route hook's commit answers ({@link AgentSessionRouteHook.commit}):
 * - `installed`: the commit installed `model` (route, effort and the history rebuilt for it, all at once); every
 *   request of the run goes to `model`, and the run goes on from `history`.
 * - `kept`: the route serving stays the run's; the commit may have changed only its effort and reasoning flag.
 * - `retry`: what the preparation was computed from changed before the commit; the agent prepares again.
 * - `blocked`: the candidate cannot serve (a route whose history does not fit); the run ends as a `blocked`
 *   preparation ends it.
 */
export type AgentRouteCommit =
	| { readonly kind: "installed"; readonly model: Model; readonly history: AgentMessage[] }
	| { readonly kind: "kept" }
	| { readonly kind: "retry" }
	| { readonly blocked: AgentRouteStop };

/**
 * The route hook of an agent whose host owns the commit of its selections ({@link Agent.setSessionRouteHook}). Asked
 * once per run before its first request, as an {@link AgentRouteHook} is, in two steps: `prepare` (async) reads and
 * builds the candidate and changes nothing any reader can see; it may throw, which ends the run with an assistant
 * error and no route stop. `commit` (sync) validates the preparation and installs every prepared value that differs
 * from the installed one. On this path the agent writes no route and no effort itself.
 */
export interface AgentSessionRouteHook {
	prepare(request: AgentRouteRequest): Promise<AgentRoutePreparation>;
	commit(
		prepared: Extract<AgentRoutePreparation, { kind: "route" }>,
		run: { readonly model: Model; readonly signal: AbortSignal },
	): AgentRouteCommit;
}

/**
 * A soft tool requirement: the host wants `toolName` called before the loop
 * runs other tools or yields, but WITHOUT paying the forced-`toolChoice` cost
 * up front (changing `tool_choice` invalidates the provider message cache).
 * Returned from {@link AgentLoopConfig.getToolChoice} in place of a hard
 * {@link ToolChoice}: the loop injects `reminder` once when a new `id` becomes
 * active, runs with `toolChoice` unchanged, and escalates to a one-turn forced
 * choice only if the model fails to call `toolName`. Auto-clears when the host
 * stops returning it or `toolName` is no longer an active tool.
 */
export interface SoftToolRequirement {
	/** Discriminates a soft requirement from a hard {@link ToolChoice}. */
	soft: true;
	/**
	 * Stable id of the *current* requirement. The loop injects `reminder` when
	 * this id first becomes active and again whenever it changes (e.g. one
	 * stacked preview resolves and the next becomes the head), but never
	 * re-injects for an unchanged id across turns.
	 */
	id: string;
	/** Tool that must be called before the loop runs other tools or yields. */
	toolName: string;
	/**
	 * Per-call compliance check: a turn satisfies the requirement only when every
	 * tool call passes. Defaults to `name === toolName`. Lets a host demand a
	 * specific invocation shape (e.g. `write` targeting a virtual device path)
	 * instead of any call to `toolName`. Escalation still forces `toolName`.
	 */
	satisfies?(toolCall: { name: string; arguments?: Record<string, unknown> }): boolean;
	/** Host-owned reminder messages, injected once per `id` activation. */
	reminder: AgentMessage[];
}

/**
 * A per-turn tool-choice directive: either a hard provider {@link ToolChoice}
 * (applied verbatim) or a {@link SoftToolRequirement} (remind-then-escalate).
 */
export type ToolChoiceDirective = ToolChoice | SoftToolRequirement;

/** Mutable soft-requirement lifecycle retained across stopped agent runs. */
export interface SoftToolRequirementState {
	id?: string;
	forcedToolChoice?: ToolChoice;
	escalations: number;
}

/** True when a {@link ToolChoiceDirective} is a soft requirement, not a hard choice. */
export function isSoftToolRequirement(directive: ToolChoiceDirective | undefined): directive is SoftToolRequirement {
	return typeof directive === "object" && directive !== null && (directive as SoftToolRequirement).soft === true;
}

/**
 * Source category for a queued steering interrupt observed without consuming the queue.
 * Distinguishes real-user, agent-authored, system/advisor, and unknown steering.
 */
export type SteeringInterruptSource = "user" | "agent" | "system" | "unknown";

/** Non-consuming summary of whether queued steering should interrupt a tool batch. */
export interface SteeringQueueState {
	/** True when at least one steering message is queued. */
	queued: boolean;
	/** Best-effort origin used only to word synthetic skipped-tool results. */
	source?: SteeringInterruptSource;
}

/** What a provider-context transform (`AgentOptions.transformProviderContext`) shapes a context for. */
export interface ProviderContextRequest {
	/**
	 * A side request (`Agent.buildSideRequestContext`): it shares the conversation's prompt prefix but is no part of
	 * its history, so a transform that keeps state for the conversation's requests reads that state and leaves it as
	 * it was.
	 */
	sideRequest?: boolean;
	/**
	 * The ticket the request carries to its host's send point, opaque here: a transform that sends requests of its own
	 * for this one (a provider-file upload) sends them under it. A side request carries its caller's; the loop's own
	 * requests carry none here, and the host reads the ticket of the model call it admitted.
	 */
	ticket?: object;
}

/**
 * Delivery-time substitutions keyed by the original queued records.
 */
export type InputMessageReplacements = ReadonlyMap<AgentMessage, readonly AgentMessage[]>;

/** Input effects staged for the provider boundary. No effect may remain published across a correction wait. */
export interface PreparedInputSettlement {
	/** Edits needed before the first publication attempt. */
	replacements?: InputMessageReplacements;
	/** Return cumulative edits on a new failure, with no newly published effects left behind. */
	publish(): InputMessageReplacements | undefined;
	/** Accept publication or roll back only the newly published effects. The host owns private staging. */
	finish(result: "accept" | "rollback"): void;
}

/**
 * Where an event an agent run emitted stands among that agent's runs and model requests ({@link eventOrderOf}). Each
 * run takes an ordinal when it starts, before any gate, hook or setup step, and each model request takes the next one
 * when it goes out: one sequence, so two events compare across runs ({@link isLaterEventOrder}).
 */
export interface AgentEventOrder {
	/** The ordinal the event's run took when it started. */
	readonly run: number;
	/** The run's newest ordinal when it emitted the event: its own, or that of the newest request it began. */
	readonly ordinal: number;
	/** The number of the model request the event answers ({@link modelRequestOf}), when it is a reply to one. */
	readonly request?: number;
	/**
	 * The event came from outside the agent's runs ({@link Agent.emitExternalEvent}, or sent between runs): it has no
	 * run of its own, and its ordinal is its arrival's.
	 */
	readonly external?: true;
}

/**
 * What happens to each run of an {@link Agent}, reported synchronously as it happens ({@link Agent.setRunObserver}),
 * by the run's ordinal ({@link AgentEventOrder.run}). Each report is made once per run.
 */
export interface AgentRunObserver {
	/** The run took its ordinal: a continuation as it claims the agent, a prompt as its loop starts. */
	started(run: number): void;
	/**
	 * The run has evidence that a request of it left: the transport accepted it, the provider answered it, or the
	 * provider's own reply carried output. A request number, a local refusal or a local rewrite is no such evidence.
	 */
	sent(run: number): void;
	/** {@link Agent.reset} left the run behind: it sends nothing more, and what it still emits is not the agent's. */
	retired(run: number): void;
	/** The run is over: it emits nothing more. */
	ended(run: number): void;
}

/** Configuration for the agent loop. */
export interface AgentLoopConfig extends SimpleStreamOptions {
	model: Model;

	/** Reports whether this loop has reached a safe process-pause boundary. */
	onPauseChange?: (paused: boolean) => void;

	/**
	 * When to interrupt tool execution for steering messages.
	 * - "immediate" = cut interruptible waits short and raise the cooperative
	 *   `steeringSignal` for other running tools (default)
	 * - "wait" = let non-interruptible tools finish undisturbed; interruptible
	 *   waits are still cut short, since they have no work to complete
	 */
	interruptMode?: "immediate" | "wait";

	/**
	 * Optional session identifier forwarded to LLM providers.
	 * Used by providers that support session-based caching (e.g., OpenAI Codex).
	 */
	sessionId?: string;

	/** Absolute wall-clock deadline in Unix epoch milliseconds. */
	deadline?: number;

	/**
	 * Optional resolver called per LLM request to produce request metadata.
	 * When set, the agent loop evaluates it **after** `getApiKey` resolves the
	 * session-sticky credential, ensuring the metadata's `account_uuid` reflects
	 * the credential actually used for the request (not the credential that was
	 * current when `AgentLoopConfig` was first constructed). Overrides the static
	 * `metadata` field when present.
	 */
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;

	/**
	 * Converts AgentMessage[] to LLM-compatible Message[] before each LLM call.
	 *
	 * Each AgentMessage must be converted to a UserMessage, AssistantMessage, or ToolResultMessage
	 * that the LLM can understand. AgentMessages that cannot be converted (e.g., UI-only notifications,
	 * status messages) should be filtered out.
	 *
	 * @example
	 * ```typescript
	 * convertToLlm: (messages) => messages.flatMap(m => {
	 *   if (m.role === "custom") {
	 *     // Convert custom message to user message
	 *     return [{ role: "user", content: m.content, timestamp: m.timestamp }];
	 *   }
	 *   if (m.role === "notification") {
	 *     // Filter out UI-only messages
	 *     return [];
	 *   }
	 *   // Pass through standard LLM messages
	 *   return [m];
	 * })
	 * ```
	 */
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;

	/**
	 * Optional transform applied to the context before `convertToLlm`.
	 *
	 * Use this for operations that work at the AgentMessage level:
	 * - Context window management (pruning old messages)
	 * - Injecting context from external sources
	 *
	 * @example
	 * ```typescript
	 * transformContext: async (messages) => {
	 *   if (agent.tokenizer.countMessages(messages) > MAX_TOKENS) {
	 *     return pruneOldMessages(messages);
	 *   }
	 *   return messages;
	 * }
	 * ```
	 */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;

	/**
	 * Optional transform applied to the final provider context after conversion,
	 * normalization, and append-only context handling, but before telemetry capture
	 * and provider send.
	 */
	transformProviderContext?: (context: Context, model: Model) => Context | Promise<Context>;

	/** Remembers sent tool definitions to fill {@link Context.inactiveTools}. */
	sentToolDefinitions?: SentToolDefinitions;

	/**
	 * Sends each per-call message that repeats the previous main request's bytes at its position as history, so
	 * prompt caching treats it like the rest of the history. Applied to main requests only.
	 */
	repeatedPerCallMessages?: RepeatedPerCallMessages;

	/**
	 * Resolves the API key or resolver for the current model before each LLM call.
	 *
	 * Returning an ApiKeyResolver lets the stream retry policy refresh or rotate
	 * the model-scoped credential after auth/usage-limit errors.
	 */
	getApiKey?: (model: Model) => Promise<ApiKey | undefined> | ApiKey | undefined;

	/**
	 * Returns steering messages to inject into the conversation mid-run.
	 *
	 * Called at injection boundaries only (loop start and after a tool batch
	 * fully settles). The mid-batch interrupt poll uses
	 * {@link hasSteeringMessages} instead and never consumes the queue.
	 *
	 * Taking a message from the queue does not record it. A turn records it
	 * when it emits the message's events, and between the two the boundary can
	 * still park on the pause gate or the run can abort. Nothing answers input
	 * once the run has aborted, so an aborted run records none of what it took:
	 * the host owns each message until a turn records it, and puts back
	 * whatever the run did not record.
	 */
	getSteeringMessages?: (signal?: AbortSignal) => Promise<AgentMessage[]>;

	/** Whether input is still owned by a queue until the run records it. */
	isUndeliveredQueuedMessage?: (message: AgentMessage) => boolean;
	/** Hand queued input in a stopped request to the next run without accepting it. */
	handoffUndeliveredQueuedMessages?: (messages: readonly AgentMessage[]) => readonly AgentMessage[];

	/** Whether the call includes an unrecorded tagged aside drained by the existing run. */
	hasPendingDrainedAside?: (messages: readonly AgentMessage[]) => boolean;

	/** Refresh companions, retaining the notices already accepted by the provider as prior announcements. */
	prepareInputMessages?: (
		inputs: readonly AgentMessage[],
		acceptedReplacements?: InputMessageReplacements,
	) => InputMessageReplacements | undefined;

	/** Settle record-only input effects and return any companion edits. */
	settleInputMessages?: (messages: readonly AgentMessage[]) => InputMessageReplacements | undefined;

	/** Screen provider input effects while the input can still be withdrawn. */
	prepareInputSettlement?: (messages: readonly AgentMessage[]) => PreparedInputSettlement | undefined;

	/** Original input records committed to the event stream. `forProvider` distinguishes a request from record-only input. */
	onInputMessagesEmitted?: (
		messages: readonly AgentMessage[],
		replacements?: InputMessageReplacements,
		forProvider?: boolean,
	) => void;

	/** Commit pending effort after input recording, using the messages this request will carry. */
	commitInputThinking?: (messages: readonly Message[], model: Model) => PreparedInputThinking | undefined;

	/**
	 * Peeks whether steering messages are queued, without consuming them.
	 *
	 * Polled while a tool batch runs (in "wait" mode, only when the batch holds an
	 * interruptible tool) to decide whether to abort in-flight and skip
	 * not-yet-started *interruptible* waits, unless they handle queued interrupts;
	 * every other already-emitted call still executes and the message injects
	 * at the batch boundary. The queue keeps
	 * owning its messages until the loop reaches the next injection boundary and
	 * dequeues via {@link getSteeringMessages} — so callers can still cancel or
	 * restore queued messages while in-flight tools settle, and an external
	 * abort in that window leaves the queue intact for a post-abort continue.
	 *
	 * Returning `true` is treated as user-originated steering for compatibility.
	 * Return a {@link SteeringQueueState} when the queue can distinguish system
	 * advisories from real user messages.
	 *
	 * When omitted, steering never interrupts a running tool batch; queued
	 * messages are still delivered at the next injection boundary.
	 */
	hasSteeringMessages?: () => boolean | SteeringQueueState | Promise<boolean | SteeringQueueState>;

	/**
	 * Wakes the in-flight tool interrupt watcher when a steering message is queued.
	 * The callback must not consume the queue; the loop still calls
	 * {@link hasSteeringMessages} before aborting and injects through
	 * {@link getSteeringMessages}.
	 */
	waitForSteeringMessages?: (signal?: AbortSignal) => Promise<void>;

	/**
	 * Called when live steering dequeues messages via {@link getSteeringMessages}
	 * for the response being streamed. The loop records them in the transcript
	 * after that response (or its tool batch); an abort before then leaves them
	 * unrecorded for the host to requeue.
	 */
	onLiveSteeringTaken?: (messages: AgentMessage[]) => void;
	/** Called synchronously on socket send with the original messages taken for the live frame. */
	onLiveSteeringSent?: (messages: readonly AgentMessage[]) => void;

	/**
	 * Peeks whether IRC messages should interrupt an interruptible waiting tool.
	 *
	 * Uses the same delivery rules as steering: the poll is non-consuming, only
	 * runs for interruptible tools, and cuts them short even when interruptMode
	 * is "wait".
	 * The host owns message injection at the next boundary.
	 */
	hasIrcInterrupts?: () => boolean | Promise<boolean>;
	/**
	 * Peeks whether a background completion (finished job, exited supervised
	 * process) is queued for aside injection at the next boundary.
	 *
	 * Same rules as {@link hasIrcInterrupts}: non-consuming, only cuts
	 * *interruptible* waits short, in either interruptMode. Without
	 * it a completion notice sits behind an hour-long `wait` that the agent
	 * would have abandoned had it seen the notice. Unlike a peer IRC it never
	 * raises {@link ToolCallContext.steeringSignal}: a queued completion must
	 * not push ordinary foreground work (auto-background bash/eval) into the
	 * background.
	 */
	hasBackgroundCompletions?: () => boolean | Promise<boolean>;
	/**
	 * Peeks whether a passive aside (an extension or user message queued with
	 * `deliverAs: "aside"`) is waiting for injection at the next boundary.
	 *
	 * Same rules as {@link hasBackgroundCompletions}: non-consuming, ends only
	 * *interruptible* waits, never raises {@link ToolCallContext.steeringSignal}.
	 * The host still injects the aside once at the boundary; ordinary running
	 * tools finish first.
	 */
	hasQueuedAsides?: () => boolean | Promise<boolean>;
	/**
	 * Receives a tool's `onUpdate` frames that arrive after this run's event
	 * stream ended: a call that returned while its background job keeps
	 * reporting (`details.async`), whose run yielded before the job settled.
	 * Without it those frames are dropped.
	 */
	onDetachedToolUpdate?: (event: Extract<AgentEvent, { type: "tool_execution_update" }>) => void;

	/**
	 * Returns follow-up messages to process after the agent would otherwise stop.
	 *
	 * Called when the agent has no more tool calls and no steering messages.
	 * If messages are returned, the agent continues with another turn, which
	 * records them. As with {@link getSteeringMessages}, taking them does not
	 * record them: a run that aborts first records none of them, and the host
	 * puts back whatever the run did not record.
	 */
	getFollowUpMessages?: (signal?: AbortSignal) => Promise<AgentMessage[]>;
	/**
	 * Returns non-interrupting "aside" messages to inject at a step boundary.
	 *
	 * Polled after each tool batch (before the next LLM call) AND at the yield
	 * check. Unlike steering, these never abort foreground tools (only an
	 * interruptible `wait` ends early, via the peek hooks) — they are passive
	 * notifications (e.g. background-job completions, late LSP diagnostics) that
	 * should reach the model between requests without waiting for the agent to
	 * fully stop. Returned messages are appended to the context with normal
	 * message events and keep the loop running so the model can react.
	 *
	 * `boundary` is `"work"` after a tool batch and `"stop"` when the model ended
	 * its turn without tool calls; a provider may hold back messages that should
	 * not extend a finished turn.
	 */
	getAsideMessages?: (boundary: AsideBoundary) => Promise<AsideMessage[]>;
	/**
	 * Hook fired right before the loop would exit.
	 *
	 * Called when the agent has no more tool calls and no steering messages,
	 * immediately before polling follow-up messages.
	 */
	onBeforeYield?: () => Promise<void> | void;

	/**
	 * Provides tool execution context, resolved per tool call.
	 * Use for late-bound UI or session state access. The loop passes the tool
	 * call's {@link ToolCallContext}; hosts that support passive tool context
	 * surface its `addAdditionalContext` sink as
	 * {@link AgentToolContext.addAdditionalContext}. The returned object is
	 * handed to the tool as-is.
	 */
	getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;

	/**
	 * Chooses the route that serves this run, once, before anything else the run does that a route bears on: before
	 * the run's first steering dequeue, the tool calls of a resumed tail and its first provider call, so the run has
	 * recorded and emitted none of its messages yet. The route then stays fixed for the run: provider state, the
	 * prompt cache key, tools and the system prompt follow the model. `wait` sleeps under the run's signal and asks
	 * again; `blocked` ends the run where it would make its first provider call, as a gate stop does (its input
	 * recorded, nothing sent), after the tool calls of a resumed tail, so their results pair with them: the steering
	 * and follow-ups queued for it are taken and recorded as its input too, after those results, and its `agent_end`
	 * carries the stop ({@link AgentRouteStop}); `history` replaces
	 * the run's starting history, so the context becomes `history` followed by the run's new messages.
	 */
	chooseRoute?: (signal: AbortSignal | undefined) => Promise<AgentRunRoute>;

	/**
	 * Read after each turn ends ({@link onTurnEnd} included): true ends the run there, before another model call, as an
	 * elapsed {@link deadline} does. The host goes on in a new run, whose {@link chooseRoute} chooses again: a
	 * hand-off to another model at a turn boundary takes effect at a run boundary, so no route changes inside a run.
	 */
	endsRunAfterTurn?: () => boolean;

	/**
	 * Refreshes prompt/tool context from live session state before each model call.
	 * Use this when tool availability or the system prompt can change mid-turn.
	 *
	 * Runs after pending messages are folded in and before provider conversion.
	 * Mutate the agent context here; use `beforeModelCall` to inspect the
	 * provider-bound context.
	 * The third argument says whether that call owes its existence only to withdrawable input.
	 */
	syncContextBeforeModelCall?: (
		context: AgentContext,
		signal: AbortSignal | undefined,
		dependsOnWithdrawableInput: boolean,
	) => void | Promise<void>;

	/** Staged preparations from this run, in the order their original inputs enter the request. */
	getInputPreparations?: (inputs: readonly AgentMessage[]) => readonly AgentInputPreparation[] | undefined;
	isPublishedInputPolicy?: (input: AgentMessage) => boolean;
	isInputSuppressed?: (input: AgentMessage) => boolean;
	cancelPreparedInput?: () => void;
	/** Records an ordinary model call as soon as its context is synced, including on a later request error. */
	onModelCallSystemPrompt?: (systemPrompt: string[]) => void;
	/** Captures bookkeeping without publishing; the returned stamp runs only for an accepted draft. */
	capturePreparedModelCall?: (
		model: Model,
		context: Context,
		systemPrompt: string[],
		baseSystemPrompt: string[] | undefined,
		inBandTools: Context["tools"],
		sourceTools: AgentContext["tools"],
	) => (() => void) | undefined;

	/**
	 * Messages the next model call must carry that its context lacks, asked before each model call once
	 * {@link syncContextBeforeModelCall} has run. They are appended to the context as input messages of the turn
	 * the call opens, and emitted with its other inputs, so a host records them where the call sent them and later
	 * calls replay them as history.
	 */
	getMissingContextMessages?: (
		context: AgentContext,
		recallOwner?: PreparedInputContext,
		promptOwner?: PreparedInputContext,
	) => AgentMessage[] | Promise<AgentMessage[]>;

	/**
	 * Asked after the complete provider context has been built, including
	 * message conversion, provider transforms, normalized tools, and owned
	 * dialect prompt injection. Returning {@link AgentPreModelCallStop} ends
	 * the stream without emitting `turn_start`, so no turn is left open and no
	 * request is billed. Return nothing to proceed. The signal aborts when
	 * the run is canceled or its deadline expires. The call ({@link AgentModelCall})
	 * names the request's route and whether it opens a new turn: a gate that hands
	 * the task to another model in a new run stops only where `turnBoundary` is true.
	 */
	beforeModelCall?: AgentBeforeModelCall;

	/**
	 * Called once for each model request the loop makes, after every gate let it through and before the stream
	 * function runs: returns the request's number. The reply that request produces (its answer, its error, or its
	 * abort) carries the number on its `message_end` ({@link modelRequestOf}); an assistant message no request produced
	 * (a gate's stop, an abort before the model call) carries none.
	 */
	beginModelRequest?: () => number;

	/**
	 * Called when the loop has evidence that its current model request left: the transport accepted it (its dispatch
	 * hold heard of the send), the provider answered it (`onResponse`), or the provider's own reply carried output
	 * before any local transform. Never for a request a hold, a guard or an abort stopped, or one still being built.
	 */
	onRequestEvidence?: () => void;

	/**
	 * Whether {@link Agent.reset} left this loop's run behind. Its dispatch hold then refuses (the attempt fails with
	 * nothing sent), and the loop calls no stream function for it.
	 */
	isRunRetired?: () => boolean;

	/**
	 * Optional transform applied to tool call arguments before execution.
	 * Use for deobfuscating secrets or rewriting arguments.
	 */
	transformToolCallArguments?: (args: Record<string, unknown>, toolName: string) => Record<string, unknown>;
	/**
	 * Opt-in speculative execution for finalized, discard-safe tool calls.
	 *
	 * Candidates remain invisible until ordinary dispatch commits their result.
	 */
	speculativeToolExecution?: SpeculativeToolExecutionConfig;
	/**
	 * Resolve a tool call whose name matched no advertised tool (including
	 * `customWireName` aliases). Lets hosts route calls to tools they expose
	 * through side transports (e.g. `xd://` device mounts) instead of failing
	 * with "Tool not found". Returning `undefined` keeps the failure.
	 *
	 * `advertised` is the very snapshot exact-name dispatch just searched — the
	 * set offered to THIS request. A host must resolve against it rather than
	 * its own live tool state: an MCP `tools/list_changed` mid-stream reassigns
	 * the agent's tools, so live state can hold a roster the model never saw,
	 * and a name-recovering host would dispatch a tool this request never
	 * advertised while exact dispatch still answered from the snapshot.
	 */
	resolveFallbackTool?: (name: string, advertised: readonly AgentTool<any>[]) => AgentTool<any> | undefined;
	/**
	 * Names reachable through {@link resolveFallbackTool} but absent from the
	 * advertised set (e.g. `xd://` device mounts). Consulted only to name a
	 * plausible target when a call misses, so a mis-transcribed device call is
	 * recoverable; never a dispatch source.
	 */
	suggestFallbackToolNames?: () => Iterable<string>;

	/**
	 * Enable intent tracing for tool calls.
	 * When enabled, the harness injects a `string` field into tool schemas sent to the model,
	 * then strips from arguments before executing tools.
	 */
	intentTracing?: boolean;
	/** Schema description of the injected intent field; `PI_INTENT_DESC` overrides it. Default `concise intent`. */
	intentDescription?: string;
	/**
	 * Strip tool descriptions (top-level + nested schema annotations) from the
	 * provider-bound tool specs. Use when the full catalog is rendered into the
	 * system prompt instead, so descriptions are not duplicated on the wire.
	 */
	pruneToolDescriptions?: boolean;
	/**
	 * Owned tool calling dialect.
	 *
	 * Undefined keeps provider-native tool calling. A dialect value sends no
	 * native `tools`, forces `toolChoice` off, appends that dialect's tool catalog
	 * instructions, re-encodes prior tool calls/results as text, and parses the
	 * model's text output back into canonical `toolCall` blocks.
	 */
	dialect?: Dialect;
	/**
	 * Per-call owned-dialect resolver, read once per LLM call with the model
	 * being requested. Authoritative when set: its return value (including
	 * `undefined` = native tool calling) replaces the static {@link dialect}.
	 */
	getDialect?: (model: Model) => Dialect | undefined;
	/**
	 * When owned (in-band) tool calling is active and the model starts
	 * fabricating a tool result inside its own turn, control how the loop reacts:
	 * - `true` (default): abort the provider request immediately so it stops
	 *   generating the hallucinated continuation (cheaper, lower latency).
	 * - `false`: let the request finish and silently discard everything past the
	 *   fabrication boundary (keeps the connection alive but pays for the tokens
	 *   the model spends on the discarded tail).
	 * Only meaningful when {@link dialect} (or `PI_DIALECT`) selects an
	 * owned dialect; native tool calling never fabricates results in text.
	 */
	abortOnFabricatedToolResult?: boolean;
	/**
	 * Append-only context mode — stabilizes system prompt + tool spec bytes
	 * across turns so provider prefix caches hit at maximum rate.
	 *
	 * When set, the loop reads messages from the append-only log (stable
	 * byte prefix) and caches system prompt + tools. Tools exclude per-turn
	 * `i` intent fields.
	 */
	appendOnlyContext?: AppendOnlyContextManager;

	/**
	 * Inspect assistant streaming events before they are published to the outer agent event stream.
	 * Callers may abort synchronously to stop consuming buffered provider events.
	 */
	onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void;

	/**
	 * Called when GPT-5 Harmony protocol leakage is detected and mitigated.
	 */
	onHarmonyLeak?: (event: HarmonyAuditEvent) => void | Promise<void>;

	/**
	 * Dynamic tool-choice directive, resolved once per turn. Returns a hard
	 * {@link ToolChoice} (applied verbatim, overriding the static `toolChoice`),
	 * a {@link SoftToolRequirement} (the loop reminds-then-escalates instead of
	 * forcing `tool_choice` immediately, so a model that complies with the
	 * reminder pays no message-cache invalidation), or `undefined` to fall back
	 * to the static `toolChoice`.
	 */
	getToolChoice?: (inputs?: readonly AgentMessage[]) => ToolChoiceDirective | undefined;

	/**
	 * Soft-requirement lifecycle retained by the host when a pre-model-call
	 * gate stops a run before its pending reminder or escalation is served.
	 */
	softToolRequirementState?: SoftToolRequirementState;

	/**
	 * Notifies the host that the pre-model-call gate stopped the run after a
	 * hard tool choice was obtained from {@link getToolChoice} but before it
	 * was served, so the host can retain it for the next admitted request.
	 */
	onToolChoiceRejected?: () => void;

	/**
	 * Called when the loop resolves a logical turn's tool choice, before that turn's first request, with whether the
	 * turn takes no tool call: nothing of a tool call its reply makes runs, not even while the call streams. The turn's
	 * continuations keep the value. A host that starts work from a streaming tool call (a subagent worker's boot) skips
	 * it for such a turn, as the loop skips its own speculative work.
	 */
	onToolFreeTurn?: (toolFree: boolean) => void;

	/**
	 * Dynamic reasoning effort override, resolved per LLM call.
	 * When set and returns a value, overrides the static `reasoning` captured
	 * at run-loop start. Use this so mid-run thinking-level changes apply on
	 * the next model call instead of waiting for the next prompt.
	 */
	getReasoning?: () => Effort | undefined;
	/**
	 * Dynamic model override, resolved once per LLM call. When set, each
	 * provider call re-reads the model (like {@link getReasoning}) so mid-run
	 * model switches — context promotion, retry fallback — apply on the next
	 * call instead of the run finishing on the stale model captured at
	 * run-loop start. Falls back to the static {@link model} when unset.
	 */
	getModel?: () => Model;

	/**
	 * Dynamic reasoning-disable override, resolved per LLM call. When set,
	 * its return value overrides the static `disableReasoning` from
	 * `SimpleStreamOptions` for that request. Pair with `getReasoning` so
	 * mid-run transitions into and out of the explicit `off` state propagate
	 * to the next provider call.
	 */
	getDisableReasoning?: () => boolean | undefined;

	/**
	 * Per-call effective service-tier resolver. Unlike {@link getReasoning},
	 * this is *authoritative*: when set, its return value (including
	 * `undefined`) fully replaces the static `serviceTier` for the request and
	 * its telemetry. The resolver receives the model being requested so the
	 * caller can scope the tier per provider/model without mutating the shared
	 * session `serviceTier` (e.g. opting a Fireworks model into the Priority
	 * serving path while leaving the OpenAI/Anthropic tier untouched).
	 */
	getServiceTier?: (model: Model) => ServiceTier | undefined;

	/**
	 * Per-call working-directory resolver, read once per LLM call. When set, its
	 * return value overrides the static {@link SimpleStreamOptions.cwd} for the
	 * request (falling back to that static `cwd` when it returns `undefined`).
	 * Lets the host reflect a session move (`/move`, which updates the working
	 * directory without reconstructing the loop config) into provider options —
	 * e.g. GitLab Duo Agent namespace/project discovery keys off this cwd's git
	 * remote, so a stale value would strand discovery on the original repo.
	 */
	getCwd?: () => string | undefined;

	/**
	 * Called once per tool call after argument validation, in call order, before
	 * the call is scheduled — ahead of concurrency resolution,
	 * `tool_execution_start`, and `tool.execute`. On the streamed path it runs
	 * before the assistant message's `message_start`/`message_end` are emitted.
	 *
	 * Return `{ block: true }` to prevent execution. The loop emits an error tool
	 * result instead (using `reason` as the error text, or a default if omitted).
	 *
	 * Return `{ args }` to replace the arguments the call runs with. The
	 * replacement is revalidated against the tool schema and written back to the
	 * tool-call block, making it the single source of truth: history, execution
	 * events, persistence, provider replay, concurrency scheduling, and
	 * `tool.execute` all see the revised arguments. Mutating `context.args` in
	 * place also survives into execution, but a returned `args` object wins.
	 *
	 * Return `{ deadlineMs }` to bound the call's execution time; see
	 * {@link BeforeToolCallResult}.
	 *
	 * The hook receives the run's request abort signal and is responsible for
	 * honoring it. Throwing surfaces as a tool-error result and does not abort the
	 * rest of the batch.
	 */
	beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined> | BeforeToolCallResult | undefined;
	/**
	 * Called after a turn ends and before the loop polls steering/asides for the
	 * next iteration. `context` carries the just-finished turn; `context.willContinue`
	 * is true when the current tool-loop batch is continuing without yielding to
	 * post-turn steering.
	 */
	onTurnEnd?: (messages: AgentMessage[], signal?: AbortSignal, context?: AgentTurnEndContext) => Promise<void> | void;

	/**
	 * Called once an assistant message is finalized from the model stream, before
	 * it is appended to the context, emitted as `message_end`, or its tool calls
	 * are validated and dispatched. The hook may mutate the message in place —
	 * both its text content and its tool-call arguments — and those edits are seen
	 * by the transcript, the UI, and tool execution alike (single source of truth).
	 *
	 * Used for inline macro expansion: rewriting `@[[runtime.name(args)]]` tokens
	 * to host-computed values before anything downstream consumes the message.
	 * Runs at most once per assistant message; must not throw (a throw would abort
	 * the turn).
	 */
	transformAssistantMessage?: (message: AssistantMessage, signal?: AbortSignal) => Promise<void> | void;

	/**
	 * Declares that {@link transformAssistantMessage} never rewrites or removes a
	 * tool call the model streamed (it may edit text or append new calls). Stream
	 * speculation sessions and direct speculative candidates plan from streamed
	 * calls, so they stay disabled under a transform unless this is set.
	 */
	transformAssistantMessagePreservesToolCalls?: boolean;

	/**
	 * Called after a tool finishes executing, before `tool_execution_end` and the
	 * tool-result message are emitted.
	 *
	 * Return an `AfterToolCallResult` to override individual fields of the executed
	 * tool result. Omitted fields keep their original values; there is no deep merge.
	 *
	 * Throwing surfaces as a tool-error result and does not abort the rest of the batch.
	 */
	afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined> | AfterToolCallResult | undefined;
	/**
	 * Opt-in OpenTelemetry instrumentation. Passing `{}` enables the loop's
	 * GenAI-semantic-convention spans (`invoke_agent`, `chat`, `execute_tool`)
	 * using the global tracer provider. Leaving this field undefined disables
	 * the instrumentation entirely — the loop performs zero tracer lookups.
	 *
	 * See {@link AgentTelemetryConfig} for the full surface (hooks, content
	 * capture, cost estimator, agent identity).
	 */
	telemetry?: AgentTelemetryConfig;
	/**
	 * Whose executions this loop's tool calls are. Work a tool starts is bound to the call and to
	 * this owner for the length of that one execution ({@link runInToolCall}), so a host can tell
	 * which of several agents sharing a process is executing a call id — two of them can hold the
	 * same id at once. Without an owner nothing is bound and no work is attributed.
	 */
	owner?: object;
}

/**
 * Batch/sequencing metadata for the tool call currently being processed.
 */
export interface ToolCallContext {
	batchId: string;
	index: number;
	total: number;
	toolCalls: Array<{ id: string; name: string }>;
	/**
	 * The run this call is about to make, when the executor prepared one. A context built for a
	 * call keeps this rather than the call's id: the id is reused by a later run of the same call,
	 * and a context kept past its own run must not speak for that one.
	 */
	execution?: ToolExecution;
	/** Provider-native metadata for the current call, when present. */
	providerMetadata?: ToolCallProviderMetadata;
	/**
	 * Cooperative steering signal: aborted when a queued user/steering message
	 * (or an interrupting peer IRC) is detected while this tool batch runs. Its
	 * `reason` names the source: a {@link SteeringInterruptSource} or `"irc"`.
	 * Unlike the hard abort signal it NEVER kills the tool — long-running
	 * tools MAY observe it (via `ctx.toolCall.steeringSignal`) to finish early
	 * or background themselves so the message injects promptly; ignoring it is
	 * always safe (the message injects at the next batch boundary).
	 */
	steeringSignal?: AbortSignal;
	/**
	 * Loop-owned sink for passive context reported while this call executes.
	 * Values join the call's context at the batch boundary and are injected
	 * after the batch's tool results, in assistant tool-call order, before the
	 * next provider request. Blank values are ignored.
	 */
	addAdditionalContext?: (context: string) => void;
	/**
	 * Present when the call runs under a deadline (`BeforeToolCallResult.deadlineMs`).
	 * Stops the deadline's clock while the tool waits on something that is no
	 * part of its execution, such as a person deciding an approval; the returned
	 * function starts it again with the time that was left.
	 */
	holdDeadline?: () => () => void;
}

/** A single tool-call content block emitted by an assistant message. */
export type AgentToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

export interface SpeculativeResourceAccess {
	scheme: "file";
	path: string;
	access: "read";
}

/** Declares an operation whose early execution can be discarded without rollback. */
export type ToolSpeculationEffect =
	| { kind: "pure" }
	| { kind: "local_read"; resources: readonly SpeculativeResourceAccess[] };

export type ToolSpeculationAssessment =
	| { eligible: false; reason: string }
	| { eligible: true; effect: ToolSpeculationEffect };

/** Immutable finalized call data provided to a tool-owned policy. */
export interface ToolSpeculationAssessmentContext {
	toolCall: AgentToolCall;
	args: Readonly<Record<string, unknown>>;
}

export interface ToolSpeculationExecutionContext extends ToolSpeculationAssessmentContext {
	effect: ToolSpeculationEffect;
}

export interface ToolSpeculationCommitContext extends ToolSpeculationExecutionContext {
	physicalOutcome: SpeculativePhysicalOutcome;
}

export interface ToolSpeculationDiscardContext extends ToolSpeculationExecutionContext {
	reason: string;
}

export interface SpeculativePhysicalOutcome {
	kind: "result";
	result: AgentToolResult<unknown>;
	isError: boolean;
	/** Opaque evidence binding the result to the local bytes actually consumed. */
	evidence?: unknown;
}

export interface SpeculativeToolReference {
	name: string;
	approval?: ToolApproval;
	formatApprovalDetails?: (args: unknown) => string | string[] | undefined;
}

export interface SpeculativeOperationContext extends ToolSpeculationExecutionContext {
	tool: SpeculativeToolReference;
	candidateId: string;
	source: "direct" | "eval_shadow";
	dependencies: readonly string[];
}

export interface SpeculativeCommitContext extends SpeculativeOperationContext {
	physicalOutcome: SpeculativePhysicalOutcome;
}

export interface SpeculativeDiscardContext extends SpeculativeOperationContext {
	reason: string;
}

export type SpeculativeAuthorization =
	| { allowed: false; reason: string }
	| { allowed: true; deferBeforeToolCall?: boolean };

export type SpeculativeCommitDecision =
	| { kind: "committed"; result: AgentToolResult<unknown> }
	| { kind: "fallback"; reason: string }
	| { kind: "failed"; error: unknown };

export interface SpeculativeExecutionHost {
	authorize(context: SpeculativeOperationContext): SpeculativeAuthorization | Promise<SpeculativeAuthorization>;
	/**
	 * Capture content evidence after admission gates pass but before the
	 * candidate executes. The coordinator invokes this immediately before
	 * starting speculative execution — which for hook-deferred candidates is
	 * after `beforeToolCall` runs — so content inspection never precedes a
	 * hook that may block the call. Return false (or throw) to veto the
	 * candidate without executing it. Hosts without this hook keep the legacy
	 * behavior of capturing during `authorize`.
	 */
	captureEvidence?(context: SpeculativeOperationContext): boolean | Promise<boolean>;
	validate?(context: SpeculativeCommitContext): boolean | Promise<boolean>;
	commit?(
		context: SpeculativeCommitContext,
		commitDefault: () => Promise<AgentToolResult<unknown>>,
	): Promise<SpeculativeCommitDecision>;
	discard?(context: SpeculativeDiscardContext): void | Promise<void>;
	/**
	 * Authorize a stream session to start effectful work (e.g. subagents) from
	 * partially streamed arguments. The session owns that work and must abort it
	 * when the finalized call is invalid, blocked, or changed. Hosts without this
	 * hook deny every launch.
	 */
	authorizeLaunch?(context: SpeculativeLaunchContext): SpeculativeAuthorization | Promise<SpeculativeAuthorization>;
	close?(reason: string): void | Promise<void>;
}

/** Effectful work a tool-owned stream session asks to start before its outer call dispatches. */
export interface SpeculativeLaunchContext {
	tool: SpeculativeToolReference;
	toolCall: AgentToolCall;
	/** Arguments the launch was planned from: the streamed prefix of the outer call. */
	args: Readonly<Record<string, unknown>>;
}

export interface ToolSpeculationStreamContext {
	readonly coordinator: SpeculativeOperationSink;
	readonly parentToolCallId: string;
}

/** One dependency-aware child operation projected by a streamed outer tool. */
export interface SpeculativeChildDefinition {
	candidateId: string;
	parentToolCallId: string;
	dependencies: readonly string[];
	toolCall: AgentToolCall;
	tool: AgentTool;
	source: "eval_shadow";
	virtualDurationMs?: number;
}

/** Opaque ownership handle returned after agent-core validates and authorizes a child. */
export interface SpeculativeChildHandle {
	readonly candidateId: string;
	readonly fingerprint: string;
	readonly effect: ToolSpeculationEffect;
	readonly outcome: Promise<SpeculativePhysicalOutcome>;
	commit(actualArgs: Readonly<Record<string, unknown>>): Promise<AgentToolResult<unknown> | undefined>;
	discard(reason: string): Promise<void>;
}

export interface ToolSpeculationStreamSession {
	/** True when the tool owns claim routing and does not need an AgentToolContext attachment. */
	readonly contextIndependent?: boolean;
	update(toolCall: AgentToolCall, partialJson?: string): void | Promise<void>;
	finalize(context: ToolSpeculationAssessmentContext): void | Promise<void>;
	commit(): void | Promise<void>;
	discard(reason: string): void | Promise<void>;
	/**
	 * Whether the session's streamed plan still authorizes these final
	 * arguments. The coordinator discards the session when the finalized call
	 * kept its ID but a hook or argument transform replaced its arguments:
	 * deferred work planned from the original code must never release.
	 * Sessions without this predicate are always retained.
	 */
	matchesFinalArgs?(args: Readonly<Record<string, unknown>>): boolean;
}

export interface SpeculativeOperationSink {
	readonly maxInFlight: number;
	admit(definition: SpeculativeChildDefinition): Promise<SpeculativeChildHandle | undefined>;
	/** Host-gated permission for effectful stream work; see {@link SpeculativeExecutionHost.authorizeLaunch}. */
	authorizeLaunch?(context: SpeculativeLaunchContext): Promise<SpeculativeAuthorization>;
	discardChildren?(parentToolCallId: string, reason: string): void | Promise<void>;
	close(reason: string): void | Promise<void>;
}

export interface ToolSpeculationPolicy {
	finalized?: {
		assess(context: ToolSpeculationAssessmentContext): ToolSpeculationAssessment | Promise<ToolSpeculationAssessment>;
		execute(context: ToolSpeculationExecutionContext, signal: AbortSignal): Promise<SpeculativePhysicalOutcome>;
		commit?(
			context: ToolSpeculationCommitContext,
			outcome: SpeculativePhysicalOutcome,
		): Promise<AgentToolResult<unknown>>;
		discard?(context: ToolSpeculationDiscardContext): void | Promise<void>;
	};
	stream?: {
		open(
			context: ToolSpeculationStreamContext,
		): ToolSpeculationStreamSession | Promise<ToolSpeculationStreamSession | undefined>;
	};
}

/** Diagnostic information for one speculative operation. */
export interface SpeculativeToolTelemetry {
	source: "direct" | "eval_shadow";
	candidateId: string;
	parentToolCallId?: string;
	toolName: string;
	effectKind?: ToolSpeculationEffect["kind"];
	candidateStartedAt?: number;
	candidateFinishedAt?: number;
	dispatchReachedAt?: number;
	dependencyCount: number;
	queueMs?: number;
	executionDurationMs?: number;
	overlapMs?: number;
	outcome: "committed" | "discarded" | "ineligible" | "fingerprint_mismatch" | "aborted" | "commit_conflict";
	reason?: string;
	resourceCount: number;
}

/** Opt-in configuration for discard-safe speculative tool execution. */
export interface SpeculativeToolExecutionConfig {
	enabled: boolean;
	maxInFlight?: number;
	host?: SpeculativeExecutionHost;
	onTelemetry?: (event: SpeculativeToolTelemetry) => void;
}

/**
 * Result returned from `beforeToolCall`.
 *
 * Set `block: true` to prevent the tool from executing. The loop emits an error tool
 * result instead, using `reason` as the error text (or a default if omitted).
 *
 * Set `args` to replace the tool-call arguments. The replacement is revalidated
 * against the tool schema (a failure surfaces as a validation-error tool result),
 * written back to the tool-call block on the assistant message, and seen by
 * history, scheduling, execution events, and `tool.execute` alike. It is
 * ignored when `block` is true.
 *
 * Set `additionalContext` to attach passive model-visible context to this call.
 * Non-empty values from a tool batch are injected in assistant tool-call order,
 * a value identical to an earlier one in the batch only once,
 * after every result settles and before the next provider request. It is
 * dropped when the call is blocked or skipped, or when its final result is an
 * error (including an approval denial raised by the tool's own gate). Within a
 * call it follows any context the tool reported during execution.
 *
 * Set `deadlineMs` (a positive, finite number of milliseconds; any other value is
 * ignored) to bound the call's execution. The clock starts when the tool starts
 * executing, not when the call is scheduled, and stops while the tool holds it
 * ({@link ToolCallContext.holdDeadline}). When it runs out, the loop aborts the
 * call's signal, stops waiting for the tool even if the tool ignores the signal,
 * reports one error result for the call, drops whatever the tool returns,
 * streams or reports as passive context after that (what it reported before
 * stays), and goes on to the next model request.
 */
export interface BeforeToolCallResult {
	block?: boolean;
	reason?: string;
	args?: Record<string, unknown>;
	additionalContext?: string;
	deadlineMs?: number;
}

/**
 * Partial override returned from `afterToolCall`.
 *
 * Merge semantics are field-by-field; omitted fields keep the executed values.
 * No deep merge is performed.
 */
export interface AfterToolCallResult {
	/** If provided, replaces the tool result content array in full. */
	content?: (TextContent | ImageContent)[];
	/** If provided, replaces the tool result details payload in full. */
	details?: unknown;
	/** If provided, replaces the provider-native result metadata in full. */
	providerMetadata?: ToolResultProviderMetadata;
	/** If provided, replaces the error flag carried with the tool result. */
	isError?: boolean;
	/** If provided, replaces the contextually-useless flag carried with the tool result. */
	useless?: boolean;
	/**
	 * Trusted post-tool instructions for the next provider request. Delivered
	 * outside the tool result, after all calls in the batch settle. Unlike
	 * `BeforeToolCallResult.additionalContext`, this is retained for error
	 * results because the callback receives the finalized outcome.
	 */
	additionalContext?: string;
}

/** Context passed to `beforeToolCall`. */
export interface BeforeToolCallContext {
	/** The assistant message that requested the tool call. */
	assistantMessage: AssistantMessage;
	/** The raw tool call block from `assistantMessage.content`. */
	toolCall: AgentToolCall;
	/** The resolved tool the call dispatches to. */
	tool: AgentTool;
	/**
	 * Validated tool arguments. The same reference is forwarded to `tool.execute`
	 * (after any `transformToolCallArguments` pass), so in-place mutations stick;
	 * a returned `BeforeToolCallResult.args` replaces them entirely.
	 */
	args: Record<string, unknown>;
	/** Current agent context at the time the tool call is prepared. */
	context: AgentContext;
}

/** Context passed to `afterToolCall`. */
export interface AfterToolCallContext {
	/** The assistant message that requested the tool call. */
	assistantMessage: AssistantMessage;
	/** The raw tool call block from `assistantMessage.content`. */
	toolCall: AgentToolCall;
	/** Validated tool arguments used for execution (post `beforeToolCall` mutations). */
	args: Record<string, unknown>;
	/** The executed tool result before any `afterToolCall` overrides are applied. */
	result: AgentToolResult<any>;
	/** Whether the executed tool result is currently treated as an error. */
	isError: boolean;
	/** Current agent context at the time the tool call is finalized. */
	context: AgentContext;
}

/**
 * Extensible interface for custom app messages.
 * Apps can extend via declaration merging:
 *
 * @example
 * ```typescript
 * declare module "@oh-my-pi/agent" {
 *   interface CustomAgentMessages {
 *     artifact: ArtifactMessage;
 *     notification: NotificationMessage;
 *   }
 * }
 * ```
 */
export interface CustomAgentMessages {
	// Empty by default - apps extend via declaration merging
}

/**
 * AgentMessage: Union of LLM messages + custom messages.
 * This abstraction allows apps to add custom message types while maintaining
 * type safety and compatibility with the base LLM messages.
 */
export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];

/**
 * Agent state containing all configuration and conversation data.
 */
export interface AgentState {
	systemPrompt: string[];
	model: Model;
	thinkingLevel?: Effort;
	disableReasoning?: boolean;
	tools: AgentTool<any>[];
	messages: AgentMessage[]; // Can include attachments + custom message types
	isStreaming: boolean;
	streamMessage: AgentMessage | null;
	pendingToolCalls: Set<string>;
	error?: string;
}

export interface AgentToolResult<T = any, _TInput = unknown> {
	// Content blocks supporting text and images
	content: (TextContent | ImageContent)[];
	// Details to be displayed in a UI or logged
	details?: T;
	// Marks a non-throwing failure (e.g. an aggregator catching per-entry errors).
	// agent-loop honors this and surfaces it as a tool error on the wire.
	isError?: boolean;
	/** Provider-native metadata that must survive into history replay unchanged. */
	providerMetadata?: ToolResultProviderMetadata;
	/** Marks the result as contextually useless: safe for compaction to elide once consumed (e.g. zero matches, wait timeout). Ignored when isError is set. */
	useless?: boolean;
}

// Callback for streaming tool execution updates
export type AgentToolUpdateCallback<T = any, TInput = unknown> = (partialResult: AgentToolResult<T, TInput>) => void;

/** Options passed to renderResult */
export interface RenderResultOptions {
	/** Whether the result view is expanded */
	expanded: boolean;
	/** Whether this is a partial/streaming result */
	isPartial: boolean;
	/** Current spinner frame index for animated elements (optional) */
	spinnerFrame?: number;
}

/** Capability tier a tool exercises. Determines which approval modes auto-approve it. */
export type ToolTier = "read" | "write" | "exec";

/**
 * How an enabled tool is presented to the model. `"essential"` tools are exposed
 * as normal top-level tools. `"discoverable"` tools are removed from the top-level
 * schema and either mounted under `xd://` device URLs (when that transport is
 * active) or surfaced through BM25 tool search — keeping their schemas off every
 * request. Selection (settings, `hidden`, `defaultInactive`, explicit `--tools`,
 * provider availability) decides whether a tool is enabled; `loadMode` only
 * decides how an enabled tool is presented.
 */
export type ToolLoadMode = "essential" | "discoverable";

/**
 * Per-tool approval declaration.
 * - bare tier ("read" / "write" / "exec") — static classification.
 * - object form — adds a `reason` (shown in the prompt) and/or `override: true`
 *   (force-prompt even in modes that would otherwise auto-approve this tier).
 *   `policy: "deny"` blocks the call at the approval gate.
 * - function — dynamic, given parsed args. Returns either form above.
 *
 * Omitted approvals are treated as "exec" by callers that enforce approvals.
 */
export type ToolApprovalDecision =
	| ToolTier
	| {
			tier: ToolTier;
			reason?: string;
			override?: boolean;
			policy?: "allow" | "deny" | "prompt";
			/** User-policy key for this decision. When set, `tools.approval.<policyKey>`
			 *  is consulted instead of `tools.approval.<tool.name>`. Lets a dispatcher
			 *  tool (e.g. `write` for an `xd://` device call) scope user allow/deny/
			 *  prompt policies to the tool it dispatches into. */
			policyKey?: string;
	  };
export type ToolApproval = ToolApprovalDecision | ((args: unknown, context?: AgentToolContext) => ToolApprovalDecision);

/**
 * Context passed to tool execution.
 * Apps can extend via declaration merging.
 */
export interface AgentToolContext {
	/**
	 * Attach trusted, agent-authored instructions to the next provider request.
	 * The host emits them after tool results with developer/system priority where
	 * the selected transport supports it. Do not use this channel for raw tool
	 * output, retrieved documents, web content, or other untrusted data; return
	 * those through the ordinary tool result instead. Hosts populate it from
	 * {@link ToolCallContext.addAdditionalContext} (or their own collector for
	 * calls dispatched outside the loop); absent when the host has no sink.
	 */
	addAdditionalContext?(context: string): void;
	/** Present only while the matching outer tool owns its finalized stream session. */
	[SPECULATIVE_STREAM_SESSION]?: ToolSpeculationStreamSession;
}

export type AgentToolExecFn<TParameters extends TSchema = TSchema, TDetails = any, TTheme = unknown> = (
	this: AgentTool<TParameters, TDetails, TTheme>,
	toolCallId: string,
	params: Static<TParameters>,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback<TDetails, TParameters>,
	context?: AgentToolContext,
) => Promise<AgentToolResult<TDetails, TParameters>>;

/** Live receiver for a tool call's streamed arguments (see AgentTool.openArgStream). */
export interface AgentToolArgStream {
	/** Raw wire fragment of the arguments (JSON text, or verbatim payload for custom-format tools). */
	push(delta: string): void;
	/**
	 * Arguments are complete; `args` is the object the provider sent. `execute` can get other arguments: a
	 * `beforeToolCall` hook or an argument transform can revise them, so compare before reusing streamed work.
	 */
	end(args: unknown): void;
	/** The stream stopped before its arguments completed (stream error, abort): the call will never execute. Release resources. */
	cancel(): void;
	/**
	 * The call whose arguments completed is over. Called once: after the tool results of its whole reply
	 * (also for a call blocked by a hook, failed validation, skipped, or denied inside `execute`), or with
	 * no result when the loop drops the reply (a retry of the response, an error after the arguments, an
	 * exception out of the loop). An `execute` whose deadline passed can still be running, so release only
	 * what `execute` has not taken over.
	 */
	settle?(): void;
}

export interface AgentToolArgStreamInit {
	toolCallId: string;
	toolName: string;
	/** Wire-level name for custom-format tools; undefined for JSON function tools. */
	customWireName?: string;
	/** Push a serializable projection of the in-flight call (e.g. diff previews); surfaces as `tool_stream_update`. */
	emit(update: unknown): void;
}

// AgentTool extends Tool but adds the execute function
export interface AgentTool<
	TParameters extends TSchema = TSchema,
	TDetails = any,
	TTheme = unknown,
> extends Tool<TParameters> {
	// A human-readable label for the tool to be displayed in UI
	label: string;
	/**
	 * Called at `toolcall_start`, before any argument delta. Return `undefined` to opt out.
	 */
	openArgStream?: (init: AgentToolArgStreamInit) => AgentToolArgStream | undefined;
	hidden?: boolean;
	/** If true, the tool can read `skill://<name>` instruction content; prompt builders gate skill guidance on it. */
	readsSkillUris?: boolean;
	/** If true, tool can stage a pending action that requires explicit resolution via the resolve tool. */
	deferrable?: boolean;
	/** How an enabled tool is presented. See {@link ToolLoadMode}. Omitted is treated as `"essential"` for built-ins; custom-tool adapters normalize omission to `"discoverable"`. */
	loadMode?: ToolLoadMode;
	/** Short one-line summary used for tool discovery indexes. */
	summary?: string;
	/**
	 * Instructions a same-name extension replacement inherits in its description, because results it
	 * obtains by delegating to this native tool through `ctx.invokeTool` follow this tool's contract.
	 */
	readonly delegationGuidance?: string;
	/**
	 * On-demand documentation topics (`topic → markdown`), readable as
	 * `xd://<tool>/<topic>`. Lets a tool keep large sub-surfaces out of its
	 * description and advertise only a one-line pointer per topic.
	 */
	docTopics?(): Readonly<Record<string, string>>;
	/**
	 * Concurrency mode for tool scheduling when multiple calls are in one turn.
	 * - "shared": can run alongside other shared tools (default)
	 * - "exclusive": runs alone; other tools wait until it finishes
	 * - function: resolved per call from the (raw, pre-validation) arguments
	 */
	concurrency?: "shared" | "exclusive" | ((args: Partial<Static<TParameters>>) => "shared" | "exclusive");

	/**
	 * Declares the bounded, validated effect of a finalized call that may execute
	 * before ordinary dispatch commits its result.
	 */
	speculation?: ToolSpeculationPolicy;
	/**
	 * Whether the agent loop may abort this tool mid-execution — or skip it
	 * before it starts — to deliver a queued steering message. A function
	 * resolves this per call from the raw, pre-validation arguments.
	 *
	 * Enable only for calls that purely *wait* and observe their abort signal
	 * cleanly (e.g. `job` poll), so the abort surfaces the tool's current
	 * snapshot rather than corrupting a side effect. Every other call runs to
	 * completion even when steering is queued; the message lands at the next
	 * batch boundary. Honored in both `interruptMode`s.
	 */
	interruptible?: boolean | ((args: Partial<Static<TParameters>>) => boolean);
	/**
	 * An interruptible tool can execute with an already-aborted
	 * `TOOL_INTERRUPT_ABORT_REASON` signal to drain caller-owned wake events.
	 * It must not block when that signal is aborted. External/user cancellation
	 * still prevents execution. Omitted tools keep the usual pre-start skip.
	 */
	handlesToolInterrupt?: boolean;
	/**
	 * Controls how the INTENT_FIELD (`i`) is handled for this tool.
	 * - `"require"` (default): `i` is injected and required in the parameter schema.
	 * - `"optional"`: `i` is injected as an optional/nullable field.
	 * - `"omit"`: `i` is NOT injected. Use for tools where intent is obvious (yield, resolve, todo, …).
	 * - function: `i` is NOT injected; intent is derived dynamically from (potentially partial / streaming) args.
	 */
	intent?: "omit" | "optional" | "require" | ((args: Partial<Static<TParameters>>) => string | undefined);

	/**
	 * Normalize (potentially partial) streamed arguments into the plain text that
	 * stream-content matchers (e.g. TTSR rules) should inspect — the real content
	 * the call introduces, without wire grammar such as patch prefixes or JSON
	 * string escaping. Return `undefined` to fall back to raw argument-delta
	 * matching.
	 */
	matcherDigest?: (args: unknown) => string | undefined;

	/**
	 * Surface the target file paths a (potentially partial) streamed call would
	 * touch, so path-scoped stream matchers (e.g. TTSR `tool:edit(*.ts)` globs)
	 * can match without a top-level `path`/`paths` argument. Used for tools whose
	 * wire grammar embeds paths inside the streamed payload (hashline section
	 * headers, apply_patch envelope markers). Return `undefined` (or an empty
	 * array) to fall back to the caller's top-level argument scan.
	 */
	matcherPaths?: (args: unknown) => readonly string[] | undefined;

	/**
	 * Per-file projection of a (potentially partial) streamed call, pairing each
	 * touched file path with the digest of only the lines added to that file.
	 * Path-scoped stream matchers (TTSR) evaluate each entry in isolation, so a
	 * scoped rule like `tool:edit(*.ts)` never fires on text that actually
	 * belongs to a sibling Markdown hunk in a multi-file payload. Takes
	 * precedence over {@link matcherDigest} + {@link matcherPaths} when present;
	 * returns `undefined` (or empty) to fall back to the combined hooks.
	 */
	matcherEntries?: (args: unknown) => readonly { path: string; digest: string }[] | undefined;

	/** Capability tier declaration used by approval gates. Omitted means "exec". */
	approval?: ToolApproval;

	/** Lines appended after the standard approval prompt header. */
	formatApprovalDetails?: (args: unknown) => string | string[] | undefined;

	/**
	 * Remembered-approval keys for `tools.approvalMode: always-ask-cached`: the files (or URL
	 * targets) this call touches. When every key is already granted the call skips its prompt;
	 * approving the call can record them. Omit it (or return `undefined`) and the call prompts by tier.
	 */
	approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;

	/**
	 * Capture per-invocation targets after extension preflight, before final approval and execution.
	 * The coding-agent wrapper calls this once with the final approval args, even without a prompt
	 * or restricted folders. Restriction queries and approval details may then read the binding.
	 */
	bindApprovalTargets?: (args: unknown) => void;

	/**
	 * Query paths a call reads beyond its working directory, matched against restricted folders when
	 * it reports no `approvalCacheTargets`. Never capture bindings here: this also runs before preflight.
	 * Unlike cache targets these paths never key a remembered grant.
	 */
	approvalRestrictionPaths?: (args: unknown) => readonly string[] | undefined;

	/** The main execution callback for this tool. */
	execute: AgentToolExecFn<TParameters, TDetails, TTheme>;

	/** Optional custom rendering for tool call display (returns UI component) */
	renderCall?: (args: Static<TParameters>, options: RenderResultOptions, theme: TTheme) => unknown;

	/** Optional custom rendering for tool result display (returns UI component) */
	renderResult?: (
		result: AgentToolResult<TDetails, TParameters>,
		options: RenderResultOptions,
		theme: TTheme,
	) => unknown;
}

// AgentContext is like Context but uses AgentTool
export interface AgentContext {
	systemPrompt: string[];
	replaceSystemPromptPrefix?: boolean;
	messages: AgentMessage[];
	tools?: AgentTool<any>[];
}

/**
 * Events emitted by the Agent for UI updates.
 * These events provide fine-grained lifecycle information for messages, turns, and tool executions.
 */
export type AgentEvent =
	// Agent lifecycle
	| {
			type: "agent_start";
			/**
			 * Calls of the unpaired assistant tail a continued run executes before its
			 * first model request. They run without a new assistant `message_end`.
			 */
			resumedToolCallIds?: string[];
	  }
	| {
			type: "agent_end";
			messages: AgentMessage[];
			/** Present iff `AgentTelemetryConfig` was supplied on this run. */
			telemetry?: AgentRunSummary;
			coverage?: AgentRunCoverage;
			/** Set when the run's route hook let no request go out ({@link AgentRouteStop}). */
			stop?: AgentRouteStop;
	  }
	// Turn lifecycle - a turn is one assistant response + any tool calls/results
	| { type: "turn_start" }
	| { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
	// Message lifecycle - emitted for user, assistant, and toolResult messages
	| { type: "message_start"; message: AgentMessage }
	// Only emitted for assistant messages during streaming
	| { type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
	| { type: "message_end"; message: AgentMessage }
	// Tool execution lifecycle
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any; intent?: string }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any }
	| { type: "tool_stream_update"; toolCallId: string; toolName: string; update: unknown }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError?: boolean };
