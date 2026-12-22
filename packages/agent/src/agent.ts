/** Agent class that uses the agent-loop directly.
 * No transport abstraction - calls streamSimple via the loop.
 */
import { isPromise } from "node:util/types";
import {
	type ApiKey,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type CursorExecHandlers,
	type CursorToolResultHandler,
	type Effort,
	type ImageContent,
	type Message,
	type Model,
	type ProviderSessionState,
	type ServiceTier,
	type SimpleStreamOptions,
	streamSimple,
	type TextContent,
	type ThinkingBudgets,
	type Tool,
	type ToolChoice,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { type Dialect, encodeInbandToolHistory } from "@oh-my-pi/pi-ai/dialect";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { experimentalBetasDisabled } from "@oh-my-pi/pi-ai/providers/anthropic-beta-kill-switch";
import {
	anthropicDeclaredTools,
	anthropicKeepsToolDeclaration,
	declareAnthropicTools,
} from "@oh-my-pi/pi-ai/providers/anthropic-tool-declaration";
import { anthropicStrictnessHashedTools } from "@oh-my-pi/pi-ai/providers/anthropic-tool-schema";
import { createDispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { isOpenAIToolsModel, openAIStrictnessHashedTools } from "@oh-my-pi/pi-ai/providers/openai-tool-strict";
import { strictToolsFallbackHolds } from "@oh-my-pi/pi-ai/providers/provider-fallbacks";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import type { HarmonyAuditEvent } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { errorMessage as formatErrorMessage, Laps, logger } from "@oh-my-pi/pi-utils";
import {
	AgentLoopError,
	abortReasonText,
	agentLoop,
	agentLoopContinue,
	createSyntheticToolResultMessage,
	lastContextMessage,
	type NormalizeToolsOptions,
	normalizeMessagesForProvider,
	normalizeTools,
	resolveOwnedDialectFromEnv,
	steeringQueueState,
	unpairedToolCallTail,
} from "./agent-loop";
import {
	type AppendOnlyContextManager,
	sameToolKeys,
	type ToolKey,
	toolKeyForPrefix,
	toolSpecsFingerprint,
} from "./append-only-context";
import { agentPauseGate } from "./pause";
import { filterProviderReplayMessages } from "./replay-policy";
import { InheritedToolDescriptions } from "./inherited-tool-descriptions";
import { RepeatedPerCallMessages } from "./repeated-per-call-messages";
import { latestToolDeclaration, type RecordedToolDeclaration, SentToolDefinitions } from "./sent-tool-definitions";
import { Tokenizer } from "./tokenizer";
import {
	createAdditionalContextMessage,
	joinAdditionalContext,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
	transformToolResultMessage,
} from "./tool-context";
import type {
	AgentBeforeModelCall,
	AgentContext,
	AgentEvent,
	AgentInputPreparation,
	AgentLoopConfig,
	AgentMessage,
	AgentRouteChange,
	AgentRouteChoice,
	AgentRouteHook,
	AgentRouteStop,
	AgentRunRoute,
	AgentRunRefusal,
	AgentState,
	AgentTool,
	AgentToolCallingOptions,
	AgentToolContext,
	AgentTurnEndContext,
	AsideBoundary,
	AsideMessage,
	PreparedModelCall,
	PrepareQueuedMessages,
	ProviderContextRequest,
	QueuedMessageGate,
	QueuedMessageQueue,
	SpeculativeToolExecutionConfig,
	StreamFn,
	ToolCallContext,
	ToolChoiceDirective,
} from "./types";
import { isSoftToolRequirement } from "./types";

/** The request {@link Agent.buildSideRequestContext} passes its provider-context transform. */
const SIDE_REQUEST: ProviderContextRequest = { sideRequest: true };

// Options of this agent's own loop that the exported loop config leaves out, under the loop's registered symbols.
const LOOP_INPUT_SENT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-input-sent");
const LOOP_RUN_REFUSAL: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-run-refusal");
const LOOP_LIVE_STEERING_ACCEPTED: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-accepted");
const LOOP_LIVE_STEERING_WRITTEN: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-written");
const LOOP_LIVE_STEERING_DECLINED: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-steering-declined");
const LOOP_WITHDRAWN_INPUT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-withdrawn-input");
const LOOP_LIVE_TAKE: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-take");
const LOOP_LIVE_CARRY: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/loop-live-carry");

/**
 * Marks the messages a live frame of the response that streams now delivered, as the provider accepts them
 * (`onInputSent`): a live frame is no request of its own and carries no held input. The session reads the same
 * registered symbol.
 */
const LIVE_FRAME: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/live-frame");

/**
 * Marks held input a host adds to a batch (`QueuedMessagePreparation.commit`) or a prompt: the transcript records it only
 * once its request is accepted, and the host puts it back where it was held if that request is not. A key the exported
 * types leave out; the session sets it under the same registered symbol.
 */
const HELD_ADDITION: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/held-addition");

/**
 * Marks content a host derives for a request (a prompt's mode messages and notices, a batch's preparation context): the
 * transcript records it with its turn, but not with a turn whose refusal came before that request was accepted. A key
 * the exported types leave out; the session sets it under the same registered symbol.
 */
const DERIVED_INPUT: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/derived-input");

/**
 * Marks input a host drained into a request from a queue of its own (an aside): if that request is refused or aborted
 * before it is accepted, the value puts the given messages back where the host queued them, unrecorded. The session
 * sets it under the same registered symbol.
 */
const UNACCEPTED_RETURN: unique symbol = Symbol.for("@oh-my-pi/pi-agent-core/unaccepted-return");

/**
 * Default convertToLlm: Keep only LLM-compatible replay messages.
 */
function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return filterProviderReplayMessages(
		messages.filter(
			(m): m is Message =>
				m.role === "assistant" || m.role === "user" || m.role === "developer" || m.role === "toolResult",
		),
	);
}

function refusalDisplayMessage(value: unknown, fallback = "Request refused"): string {
	try {
		return formatErrorMessage(value);
	} catch {
		return fallback;
	}
}

/**
 * `queue` without the batch a dequeue took from it: one queued copy leaves per message taken, the earliest. Input the
 * batch passed over (withheld by a refused request) keeps its place, and so does a later copy of a message queued more
 * than once.
 */
function withoutTaken(queue: readonly AgentMessage[], taken: readonly AgentMessage[]): AgentMessage[] {
	if (taken.length === queue.length) return [];
	const counts = new Map<AgentMessage, number>();
	for (const message of taken) counts.set(message, (counts.get(message) ?? 0) + 1);
	return queue.filter(message => {
		const count = counts.get(message);
		if (!count) return true;
		counts.set(message, count - 1);
		return false;
	});
}
function refreshToolChoiceForActiveTools(
	toolChoice: ToolChoice | undefined,
	tools: AgentContext["tools"] = [],
): ToolChoice | undefined {
	if (!toolChoice || typeof toolChoice === "string") {
		return toolChoice;
	}
	if (toolChoice.type === "computer") {
		return tools.some(tool => tool.native?.type === "computer") ? toolChoice : undefined;
	}

	const toolName =
		toolChoice.type === "tool"
			? toolChoice.name
			: "function" in toolChoice
				? toolChoice.function.name
				: toolChoice.name;

	return tools.some(tool => tool.name === toolName) ? toolChoice : undefined;
}

interface QueuedMessageHold {
	readonly agent: number;
	readonly session?: number;
}

export class AgentBusyError extends Error {
	constructor(
		message: string = "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
	) {
		super(message);
		this.name = "AgentBusyError";
	}
}
export interface AgentOptions extends AgentToolCallingOptions {
	initialState?: Partial<AgentState>;

	/**
	 * Converts AgentMessage[] to LLM-compatible Message[] before each LLM call.
	 * Default filters to user/assistant/toolResult and converts attachments.
	 */
	convertToLlm?: AgentLoopConfig["convertToLlm"];

	/** Image replacement policy used by the request converter, read on every tokenizer access. */
	imagePlaceholder?: (model: Model) => string | undefined;

	/**
	 * Optional transform applied to context before convertToLlm.
	 * Use for context pruning, injecting external context, etc.
	 */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;

	/**
	 * Optional transform applied after provider context assembly and before
	 * telemetry capture/provider send. A side request ({@link Agent.buildSideRequestContext})
	 * passes `{ sideRequest: true }`; the loop's own requests pass no `request`.
	 */
	transformProviderContext?: (
		context: Context,
		model: Model,
		signal?: AbortSignal,
		request?: ProviderContextRequest,
	) => Context | Promise<Context>;

	/**
	 * Steering mode: "all" = send all steering messages at once, "one-at-a-time" = one per turn
	 */
	steeringMode?: "all" | "one-at-a-time";

	/**
	 * Follow-up mode: "all" = send all follow-up messages at once, "one-at-a-time" = one per turn
	 */
	followUpMode?: "all" | "one-at-a-time";

	/**
	 * When to interrupt tool execution for steering messages.
	 * - "immediate": check after each tool call (default)
	 * - "wait": defer steering until the current turn completes
	 */
	interruptMode?: "immediate" | "wait";

	/**
	 * API format for Kimi Code provider: "openai" or "anthropic" (default: "anthropic")
	 */
	kimiApiFormat?: "openai" | "anthropic";
	/**
	 * Kimi Code API format read at each main request, for the request and for the model it goes out as
	 * ({@link Agent.declaredToolsFingerprint}); authoritative when set (replaces {@link kimiApiFormat}), so a host
	 * setting changed mid-session reaches the next request. Undefined leaves the model's catalog format.
	 */
	kimiApiFormatResolver?: () => "openai" | "anthropic" | undefined;

	/** Hint that websocket transport should be preferred when supported by the provider implementation. */
	preferWebsockets?: boolean;

	/**
	 * Custom stream function (for proxy backends, etc.). Default uses streamSimple.
	 */
	streamFn?: StreamFn;
	/** Absolute wall-clock deadline in Unix epoch milliseconds. */
	deadline?: number;

	/**
	 * Optional session identifier forwarded to LLM providers.
	 * Used by providers that support session-based caching (e.g., OpenAI Codex).
	 */
	sessionId?: string;
	/**
	 * Optional prompt cache key forwarded to LLM providers.
	 * When omitted, providers may fall back to sessionId.
	 */
	promptCacheKey?: string;
	/**
	 * Shared provider state map for session-scoped transport/session caches.
	 */
	providerSessionState?: Map<string, ProviderSessionState>;
	/**
	 * Tool definitions already sent, for an Agent that replays another Agent's request history
	 * (see {@link Agent.copySentToolDefinitions}). Defaults to an empty store.
	 */
	sentToolDefinitions?: SentToolDefinitions;

	/**
	 * Resolves an API key or resolver dynamically for each LLM call.
	 * Useful for expiring tokens and model-scoped credential routing.
	 */
	getApiKey?: (model: Model) => Promise<ApiKey | undefined> | ApiKey | undefined;

	/**
	 * Inspect or replace provider payloads before they are sent.
	 */
	onPayload?: SimpleStreamOptions["onPayload"];
	/**
	 * Inspect provider response metadata after headers arrive and before streaming body consumption.
	 */
	onResponse?: SimpleStreamOptions["onResponse"];
	/**
	 * Inspect raw Server-Sent Events from HTTP streaming providers.
	 */
	onSseEvent?: SimpleStreamOptions["onSseEvent"];
	/**
	 * Inspect assistant streaming events before they are emitted to subscribers.
	 * Use this when abort decisions must happen before buffered events continue flowing.
	 */
	onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void;

	/**
	 * Called when GPT-5 Harmony protocol leakage is detected and mitigated.
	 */
	onHarmonyLeak?: (event: HarmonyAuditEvent) => void | Promise<void>;
	/**
	 * Custom token budgets for thinking levels (token-based providers only).
	 */
	thinkingBudgets?: ThinkingBudgets;

	/**
	 * Sampling temperature for LLM calls. `undefined` uses provider default.
	 */
	temperature?: number;

	/** Additional sampling controls for providers that support them. */
	topP?: number;
	topK?: number;
	minP?: number;
	presencePenalty?: number;
	repetitionPenalty?: number;
	serviceTier?: ServiceTier;
	/**
	 * Per-call effective service-tier resolver. When set, it authoritatively
	 * supplies the request's tier (replacing the static `serviceTier` and its
	 * telemetry) per model — used to scope a provider/model into a priority
	 * serving path without mutating the shared session `serviceTier`.
	 */
	serviceTierResolver?: (model: Model) => ServiceTier | undefined;
	/**
	 * If true, request that the underlying provider omit reasoning/thinking summaries
	 * from the response. The model still reasons internally; only the human-readable
	 * summary stream is suppressed. Useful when the UI hides thinking blocks anyway.
	 */
	hideThinkingSummary?: boolean;

	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately,
	 * allowing higher-level retry logic to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;

	/**
	 * Provides tool execution context, resolved per tool call.
	 * Use for late-bound UI or session state access.
	 */
	getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;

	/** Whether the side request's route uses provider-side tool-description pruning. */
	pruneToolDescriptionsFor?: (model: Model) => boolean;

	/**
	 * Per-request owned-dialect resolver, consulted with the model being requested.
	 * Authoritative when set (like {@link serviceTierResolver}): replaces {@link dialect}.
	 */
	dialectResolver?: (model: Model) => Dialect | undefined;
	/**
	 * When owned tool calling is active and the model fabricates a tool result
	 * mid-turn: `true` (default) aborts the provider request immediately; `false`
	 * drains the request and discards the fabricated continuation. Forwarded to
	 * the loop's {@link AgentLoopConfig.abortOnFabricatedToolResult}.
	 */
	abortOnFabricatedToolResult?: boolean;
	/** Dynamic tool-choice directive (hard {@link ToolChoice} or {@link SoftToolRequirement}), resolved once per turn. */
	getToolChoice?: () => ToolChoiceDirective | undefined;
	/** Reject a deferred hard choice when its named tool is no longer active. */
	onToolChoiceUnavailable?: () => void;

	/**
	 * Cursor exec handlers for local tool execution, or a factory resolved on the first
	 * request dispatched to Cursor (including a mid-session model switch).
	 */
	cursorExecHandlers?: CursorExecHandlers | (() => Promise<CursorExecHandlers>);
	/** Additional tools Cursor executes through its MCP request-context bridge, resolved before each provider call. */
	getCursorTools?: () => AgentTool[];

	/**
	 * Optional rewrite of Cursor exec-channel tool results. May return a Promise.
	 *
	 * The Agent reserves the original result in its Cursor result buffer first,
	 * then awaits this hook and patches the reserved entry in place. That keeps
	 * the call paired even if `message_end` arrives while the Promise is still
	 * pending, and `#emitCursorSplitAssistantMessage` waits for any transformer
	 * still in flight before persisting, so a late rewrite is not lost. A
	 * rejecting transformer is swallowed and the reserved payload stands in.
	 * Hosts that only pass `cursorExecHandlers` (the coding-agent path) never
	 * hit this hook.
	 */
	cursorOnToolResult?: CursorToolResultHandler;

	/** Current working directory used by local tool execution. */
	cwd?: string;
	/**
	 * Resolver for the live working directory, re-read on every turn. When set, it
	 * overrides the static {@link cwd} at config-build time so a session move
	 * (`/move`, which updates the host's cwd without reconstructing the Agent) is
	 * reflected in provider options — e.g. GitLab Duo Agent namespace/project
	 * discovery keys off this cwd's git remote. Falls back to `cwd` when it returns
	 * `undefined`.
	 */
	cwdResolver?: () => string | undefined;
	/**
	 * Called after a tool call has been validated and is about to execute.
	 * See {@link AgentLoopConfig.beforeToolCall} for full semantics.
	 */
	beforeToolCall?: AgentLoopConfig["beforeToolCall"];

	/**
	 * Called after a tool finishes executing, before `tool_execution_end` and the tool-result
	 * message are emitted. See {@link AgentLoopConfig.afterToolCall} for full semantics.
	 */
	afterToolCall?: AgentLoopConfig["afterToolCall"];

	/**
	 * Called once an assistant message is finalized, before it reaches the
	 * context, the UI, or tool dispatch. May mutate the message in place (text +
	 * tool-call arguments). See {@link AgentLoopConfig.transformAssistantMessage}.
	 */
	transformAssistantMessage?: AgentLoopConfig["transformAssistantMessage"];
	/** See {@link AgentLoopConfig.transformAssistantMessagePreservesToolCalls}. */
	transformAssistantMessagePreservesToolCalls?: boolean;

	/**
	 * Opt-in OpenTelemetry instrumentation. Passing `{}` enables the loop's
	 * GenAI-semantic-convention spans using the global tracer provider. See
	 * {@link AgentLoopConfig.telemetry} for the full surface.
	 */
	telemetry?: AgentLoopConfig["telemetry"];
	/**
	 * Immutable context mode — stabilizes system prompt + tool spec bytes
	 * across turns so DeepSeek/Anthropic prefix caches hit at maximum rate.
	 */
	appendOnlyContext?: AppendOnlyContextManager;
}

export interface AgentPromptOptions {
	toolChoice?: ToolChoice;
}

export interface AgentContinueOptions {
	/**
	 * The tool choice of the turn the run sends again, served to its first turn ahead of any queued directive: a
	 * retry of a turn that ended with nothing to keep goes out as that turn did (see {@link Agent.lastTurnToolChoice}).
	 */
	toolChoice?: ToolChoice;
	/** A follow-up wake: the run starts only on the follow-up batch it accepts ({@link FollowUpWake}). */
	followUpWake?: FollowUpWake;
	/** Drain queued input without making a model call when no batch is accepted. */
	queuedOnly?: boolean;
}

type FollowUpWake = {
	/** The opening batch must still contain an input allowed to wake the run. */
	accept: (batch: readonly AgentMessage[]) => boolean;
	onClaimed?: () => void;
};

/** Buffered Cursor exec-channel tool result waiting to be emitted after the assistant message. */
interface CursorToolResultEntry {
	toolResult: ToolResultMessage;
	/**
	 * Set while an async `cursorOnToolResult` transformer is still running for
	 * this entry, and cleared once it settles. The drain awaits it so a
	 * transformer that rewrites the payload is not silently discarded when
	 * `message_end` lands in the same chunk as the tool result.
	 */
	pending?: Promise<void>;
	/**
	 * Passive context the executor attached via
	 * {@link TOOL_RESULT_ADDITIONAL_CONTEXT}, captured before any transformer
	 * can replace the message. Injected after the buffered results.
	 */
	additionalContext?: string;
}

interface QueuedMessageDelivery {
	queue: QueuedMessageQueue;
	readonly controller: AbortController | undefined;
	messages: AgentMessage[];
	next: number;
	additional: readonly AgentMessage[];
	replaced?: boolean;
	/** The request carrying it went to the stream function, so a withdrawal cannot take it back. */
	written?: boolean;
	/** A withdrawal found it written and left it with its run, which records it however that run ends. */
	kept?: boolean;
	/** The queue each held companion in `messages` came from, so the run's end puts it back there. */
	lanes?: ReadonlyMap<AgentMessage, QueuedMessageQueue>;
}

interface UndeliveredQueuedBatch {
	queue: QueuedMessageQueue;
	/** Whether the batch is written ({@link LiveSteeredEntry.written}): a withdrawal leaves it with its run. */
	written: boolean;
	messages: readonly AgentMessage[];
	start: number;
}

interface LiveSteeredEntry {
	message: AgentMessage;
	delivery: QueuedMessageDelivery;
	/** Context preparation committed for the batch, carried by its last adopted entry. Never requeued. */
	additional?: readonly AgentMessage[];
	/** The provider accepted it into the in-flight response, so it reached the model: a refused run still records it. */
	accepted?: true;
	/**
	 * A live claim handed it to the provider and the provider has not declined it, or a request carrying it went to the
	 * stream function: it may reach the model, so a withdrawal cannot take it back.
	 */
	written?: true;
	/** A withdrawal found it written and left it with its run, which records it however that run ends. */
	kept?: true;
}

interface QueuedMessageClaim {
	messages: AgentMessage[];
	controller: AbortController;
}

/**
 * A run in flight. `model` is its route: the model the run started on, then the one its route hook installs
 * ({@link Agent.#chooseRunRoute}), then only a refit of that route ({@link Agent.refitModel}); every request of the run
 * goes to it, whatever {@link Agent.setModel} writes meanwhile. `endsAfterTurn`: the host ended the run at the turn
 * that just ended ({@link Agent.endRunAfterTurn}).
 */
interface AgentRunState {
	model: Model;
	endsAfterTurn: boolean;
}

/** The upstream routing a model's requests carry (OpenRouter's, Vercel AI Gateway's), part of its route. */
function upstreamRouting(model: Model): unknown[] {
	const { compat } = model;
	if (!compat || typeof compat !== "object") return [];
	return [
		"openRouterRouting" in compat ? compat.openRouterRouting : undefined,
		"vercelGatewayRouting" in compat ? compat.vercelGatewayRouting : undefined,
	];
}

/** Whether `a` and `b` are one route: the same provider, model id and upstream routing. */
function isSameRoute(a: Model, b: Model): boolean {
	return a.provider === b.provider && a.id === b.id && Bun.deepEquals(upstreamRouting(a), upstreamRouting(b));
}

/** A hook {@link Agent.addBeforeQueuedMessageDequeueHook} registers. */
type BeforeQueuedMessageDequeueHook = (
	signal?: AbortSignal,
	onRefusal?: (error: unknown) => void,
) => Promise<void> | void;

/**
 * A hook {@link Agent.addBeforeModelCallHook} registers. `dependsOnWithdrawableInput` says whether the call owes its
 * existence only to input a withdrawal can still take back.
 */
type BeforeModelCallHook = (
	signal: AbortSignal | undefined,
	context: AgentContext,
	onRefusal: (error: unknown) => void,
	dependsOnWithdrawableInput: boolean,
) => Promise<void> | void;
export class Agent {
	#state: AgentState = {
		systemPrompt: [],
		model: getBundledModel("google", "gemini-2.5-flash-lite-preview-06-17"),
		thinkingLevel: undefined,
		disableReasoning: false,
		tools: [],
		messages: [],
		isStreaming: false,
		streamMessage: null,
		pendingToolCalls: new Set<string>(),
		error: undefined,
	};
	#tokenizer = new Tokenizer(this.#state.model);
	#listeners = new Set<(e: AgentEvent) => void>();
	#queueListeners = new Set<() => void>();
	#pauseListeners = new Set<(paused: boolean) => void>();
	#abortController?: AbortController;
	/** The running loop's `detachSignal` source; see {@link Agent.abort}. */
	#detachController?: AbortController;
	#convertToLlm: AgentLoopConfig["convertToLlm"];
	#transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	#transformProviderContext?: AgentOptions["transformProviderContext"];
	#sentToolDefinitions = new SentToolDefinitions();
	#standbyTools: AgentTool[] = [];
	/**
	 * {@link declaredToolsFingerprint} for the active tools and the other inputs it was last computed from, the tools
	 * by their per-tool keys ({@link toolKeyForPrefix}): a tool that renders its definition from live settings changes
	 * it under the same array. `strictWire` is the model where the tools go out on Anthropic's messages API or an
	 * OpenAI API, undefined under an owned dialect, which is resolved per request.
	 */
	#declaredToolsMemo:
		| {
				model: Model | undefined;
				toolKeys: readonly ToolKey[];
				standbyKeys: readonly ToolKey[];
				intentTracing: boolean;
				intentDescription: string | undefined;
				pruneDescriptions: boolean;
				declaration: RecordedToolDeclaration | undefined;
				sentRevision: number;
				strictWire: Model | undefined;
				betasDisabled: boolean;
				strictFallback: boolean;
				fingerprint: string;
		  }
		| undefined;
	/** {@link declaredTools} under a kept declaration, with the inputs it was computed from (the tools by their keys). */
	#declaredToolsListMemo:
		| {
				toolKeys: readonly ToolKey[];
				standbyKeys: readonly ToolKey[];
				declaration: RecordedToolDeclaration | undefined;
				sentRevision: number;
				declared: readonly Tool[];
		  }
		| undefined;
	/** What this Agent's previous main request sent per call; side requests leave it alone. */
	#repeatedPerCallMessages = new RepeatedPerCallMessages();
	#steeringQueue: AgentMessage[] = [];
	#followUpQueue: AgentMessage[] = [];
	#queuedMessageClaims: Partial<Record<QueuedMessageQueue, QueuedMessageClaim>> = {};
	#retryQueuedMessageClaims?: Partial<Record<QueuedMessageQueue, QueuedMessageClaim>>;
	/**
	 * Steering live steering took for the in-flight response (`onLiveSteeringTaken`) that the
	 * transcript has not recorded yet, whether or not the provider accepted it. Kept apart from
	 * {@link #queuedMessageDeliveries}: the loop drops it on abort instead of recording it, so queue
	 * replacement must not drop it too; the run's end records what a withdrawal kept with it and
	 * requeues whatever else it did not record, and {@link withdrawUndeliveredQueuedMessages} takes
	 * back what no live claim or request has written, ahead of an abort.
	 */
	#liveSteered: LiveSteeredEntry[] = [];
	/**
	 * Each queued message's place: the queue it entered last and its order of entry there, which input put back keeps
	 * ({@link #requeue}).
	 */
	readonly #queuePlaces = new WeakMap<AgentMessage, { readonly queue: QueuedMessageQueue; readonly order: number }>();
	#queuePlaceNext = 0;
	/** Dequeued originals remain recoverable until their transcript events arrive. `additional` is
	 *  the context preparation appended after them, which the transcript records with them. */
	#queuedMessageDeliveries = new Set<QueuedMessageDelivery>();
	/**
	 * Withheld input a release made deliverable ({@link releaseWithheldQueuedMessages}), each message with the refusal
	 * generation it was withheld under, until a request carrying it is accepted ({@link onInputSent}). A release is made
	 * for the explicit input of the request about to go out, so a dequeue (other than a live take) takes every such
	 * message after its own batch; the transcript records it only once its request is accepted, and a run that took it
	 * and ended first withholds it again under that generation.
	 */
	#heldCompanions = new Map<AgentMessage, QueuedMessageHold>();
	/** Transcript events of held companions whose request is not accepted yet, recorded at acceptance. */
	#companionEvents = new Map<AgentMessage, AgentEvent[]>();
	/**
	 * Input events of the request being sent, held back in order from its first derived input ({@link DERIVED_INPUT})
	 * until the request is accepted or its turn ends ({@link #settleInputEvents}).
	 */
	#pendingInputEvents: AgentEvent[] = [];
	/** Input of requests accepted so far ({@link #acceptInput}). */
	readonly #acceptedInput = new WeakSet<AgentMessage>();
	/** Derived input a refusal kept out of the transcript, left out of the run's `agent_end` messages too. */
	readonly #droppedInput = new WeakSet<AgentMessage>();
	/**
	 * Per run, the messages {@link withdrawUndeliveredQueuedMessages} took back that it must not record. Keyed
	 * by the run, not the message: a withdrawn message an interrupt records later can live on as a session
	 * entry, behind a compaction's cut too, and must not keep the aborted run's controller with it.
	 */
	#withdrawnMessages = new WeakMap<AbortController, WeakSet<AgentMessage>>();
	/** Independent of queue-display records, which may shrink or move to live steering during the run. */
	#inputPreparations = new WeakMap<AbortController, WeakMap<AgentMessage, AgentInputPreparation>>();
	#publishedInputPolicies = new WeakMap<AbortController, WeakSet<AgentMessage>>();
	/** Pending queue-delivery records for this run, with whether the loop has emitted them to the event reader. */
	#queuedInputEmissions?: {
		controller: AbortController;
		emitted: WeakMap<AgentMessage, boolean | readonly AgentMessage[]>;
	};
	/**
	 * Queued input a refused request touched, each message with the refusal generation it was withheld under
	 * ({@link refusalGeneration}): the batch whose preparation it refused, and, when its run ended refused, what the run
	 * restores and the steering that waited for it. That input stays queued and visible, but no run dequeues it, so no
	 * automatic drain or continuation sends it again, until a later explicit request releases its generation
	 * ({@link releaseWithheldQueuedMessages}). A dequeue passes over withheld input to the input no refused request
	 * touched, and takes only those messages out of their queue.
	 */
	#withheldMessages = new WeakMap<AgentMessage, QueuedMessageHold>();
	/** Whether anything was withheld since the last whole release; until then every queued message is deliverable. */
	#anyWithheld = false;
	/** How many times a later explicit request released withheld input ({@link releaseWithheldQueuedMessages}). */
	#withheldReleases = 0;
	/** Accepted refusals so far ({@link refusalGeneration}). */
	#refusalGeneration = 0;
	#steeringWaiters = new Set<() => void>();
	#queuedMessageGrouping?: (previous: AgentMessage, next: AgentMessage) => boolean;
	#imagePlaceholder?: (model: Model) => string | undefined;

	#steeringMode: "all" | "one-at-a-time";
	#followUpMode: "all" | "one-at-a-time";
	#interruptMode: "immediate" | "wait";
	#sessionId?: string;
	#deadline?: number;
	#promptCacheKey?: string;
	#metadata?: Record<string, unknown>;
	#metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	#modelResolver?: (model: Model) => Model;
	#providerSessionState?: Map<string, ProviderSessionState>;
	#thinkingBudgets?: ThinkingBudgets;
	#temperature?: number;
	#topP?: number;
	#topK?: number;
	#minP?: number;
	#presencePenalty?: number;
	#repetitionPenalty?: number;
	#serviceTier?: ServiceTier;
	#serviceTierResolver?: (model: Model) => ServiceTier | undefined;
	#hideThinkingSummary?: boolean;
	#maxRetryDelayMs?: number;
	#getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	#cursorExecHandlers?: CursorExecHandlers;
	#loadCursorExecHandlers?: () => Promise<CursorExecHandlers>;
	#getCursorTools?: () => AgentTool[];
	#cursorOnToolResult?: CursorToolResultHandler;
	#cwd?: string;
	#cwdResolver?: () => string | undefined;

	#runningPrompt?: Promise<void>;
	#isPaused = false;

	/** True while this unfinished turn is safely parked by the process pause gate. */
	get isPaused(): boolean {
		return this.#isPaused && agentPauseGate.paused && !this.#abortController?.signal.aborted;
	}
	#toolFreeTurn = false;

	/**
	 * The running turn takes no tool call: nothing of a tool call its reply streams runs, so a host starts no work from
	 * it ({@link AgentLoopConfig.onToolFreeTurn}). False between runs.
	 */
	get toolFreeTurn(): boolean {
		return this.#toolFreeTurn;
	}
	#resolveRunningPrompt?: () => void;
	#kimiApiFormat?: "openai" | "anthropic";
	#kimiApiFormatResolver?: () => "openai" | "anthropic" | undefined;
	#preferWebsockets?: boolean;
	#transformToolCallArguments?: AgentToolCallingOptions["transformToolCallArguments"];
	#prepareToolExecutionArguments?: AgentToolCallingOptions["prepareToolExecutionArguments"];
	#transformToolResult?: AgentToolCallingOptions["transformToolResult"];
	#sanitizeToolText?: AgentToolCallingOptions["sanitizeToolText"];
	#speculativeToolExecution?: SpeculativeToolExecutionConfig;
	#resolveFallbackTool?: (name: string, advertised: readonly AgentTool<any>[]) => AgentTool<any> | undefined;
	#suggestFallbackToolNames?: () => Iterable<string>;
	#intentTracing: boolean;
	#intentDescription?: string;
	#pruneToolDescriptions: boolean;
	#inheritedToolDescriptions?: InheritedToolDescriptions;
	#pruneToolDescriptionsFor?: (model: Model) => boolean;
	#dialect?: Dialect;
	#dialectResolver?: (model: Model) => Dialect | undefined;
	#abortOnFabricatedToolResult?: boolean;
	#getToolChoice?: () => ToolChoiceDirective | undefined;
	#onToolChoiceUnavailable?: () => void;
	#softToolRequirementState: NonNullable<AgentLoopConfig["softToolRequirementState"]> = { escalations: 0 };
	#deferredToolChoice?: { choice: ToolChoice };
	/** The hard tool choice getToolChoice served the latest turn; see {@link lastTurnToolChoice}. */
	#lastTurnToolChoice?: ToolChoice;
	#onPayload?: SimpleStreamOptions["onPayload"];
	#onResponse?: SimpleStreamOptions["onResponse"];
	#onSseEvent?: SimpleStreamOptions["onSseEvent"];
	#onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void;
	#onHarmonyLeak?: (event: HarmonyAuditEvent) => void | Promise<void>;
	#onBeforeYield?: () => Promise<void> | void;
	#onTurnEnd?: (messages: AgentMessage[], signal?: AbortSignal, context?: AgentTurnEndContext) => Promise<void> | void;
	#onModelCallSystemPrompt?: (systemPrompt: string[]) => void;
	#capturePreparedModelCall?: (draft: PreparedModelCall) => (() => void) | undefined;
	#onModelCallHandoff?: () => void;
	#beforeModelCall?: AgentBeforeModelCall;
	#additionalBeforeModelCalls = new Set<AgentBeforeModelCall>();
	#routeHook?: AgentRouteHook;
	#onRouteChange?: AgentRouteChange;
	/** The stop the last run ended with when its route hook let no request go out (`agent_end.stop`). */
	#lastRunStop?: AgentRouteStop;
	/** The run in flight ({@link AgentRunState}); a run that ends clears it unless a newer run replaced it. */
	#run?: AgentRunState;
	#asideMessageProvider?: (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>;
	#missingContextMessageProvider?: AgentLoopConfig["getMissingContextMessages"];
	#telemetry?: AgentLoopConfig["telemetry"];
	#appendOnlyContext?: AppendOnlyContextManager;
	#beforeQueuedMessageDequeueHooks = new Set<BeforeQueuedMessageDequeueHook>();
	#beforeModelCallHooks = new Set<BeforeModelCallHook>();

	/** Buffered Cursor tool results with text length at time of call (for correct ordering) */
	#cursorToolResultBuffer: CursorToolResultEntry[] = [];
	#cursorToolResultDrain: CursorToolResultEntry[] | undefined;

	streamFn: StreamFn;
	prepareInputMessages?: AgentLoopConfig["prepareInputMessages"];
	settleInputMessages?: AgentLoopConfig["settleInputMessages"];
	prepareInputSettlement?: AgentLoopConfig["prepareInputSettlement"];
	/** Synchronous boundary where the loop commits input events. */
	onInputMessagesEmitted?: AgentLoopConfig["onInputMessagesEmitted"];
	hasPendingDrainedAside?: AgentLoopConfig["hasPendingDrainedAside"];
	commitInputThinking?: AgentLoopConfig["commitInputThinking"];
	/** Scope the usual directive selection for particular unrecorded inputs. */
	withInputToolChoice?: (
		inputs: readonly AgentMessage[],
		select: (preserveDeferred?: (discard: () => void) => void) => ToolChoiceDirective | undefined,
	) => ToolChoiceDirective | undefined;
	getApiKey?: (model: Model) => Promise<ApiKey | undefined> | ApiKey | undefined;
	/** Prepare actual queue deliveries after dequeue gates; commit runs only while ownership remains valid. */
	prepareQueuedMessages?: PrepareQueuedMessages;
	/**
	 * Called when a dequeue that ran the before-dequeue hooks ends without a batch to prepare: the queue was cleared
	 * while the hooks awaited, the gate vetoed every message, or the run was aborted. Whatever the hooks left for that
	 * batch ends with it.
	 */
	onEmptyQueuedMessageDequeue?: () => void;
	/**
	 * @internal The host's carry for a batch about to go out, called once its preparation committed: it releases the
	 * held input the batch's explicit items may carry, so released companions join the batch, and returns held additions
	 * to send after it. `live` marks a live frame, which carries no held input. `deferred` is live input the provider
	 * declined, sent with this batch at its run's next boundary: its explicit items carry as the batch's own would. A
	 * run's first request calls it even with nothing queued, with no batch. Only AgentSession sets it.
	 */
	batchCarry?: (
		messages: readonly AgentMessage[],
		live: boolean,
		deferred?: readonly AgentMessage[],
	) => AgentMessage[];
	/** @internal Exact session/agent refusal ordering. Only AgentSession installs it. */
	queuedMessageCustody?: {
		toSession(generation: number): number;
		toAgent(generation: number): number;
	};
	/**
	 * Consulted synchronously whenever queued messages are removed for delivery and
	 * told about claimed messages that went back undelivered (see {@link QueuedMessageGate}).
	 * Unset, batches are taken as they are.
	 */
	queuedMessageGate?: QueuedMessageGate;
	/**
	 * Called synchronously when queued or prompted input reaches the model: with a request's input messages when that
	 * request is accepted (its provider stream starts or, with no start, the loop takes a provider reply that is no error
	 * or abort as its answer, before recording it), after the input of earlier requests of the run that were never
	 * accepted and that it sends again; and with live steering when the provider accepts it into the response it streams.
	 * A request whose reply is re-sampled before its stream starts is not accepted: the re-sample, once accepted, reports
	 * its input. Never for a request that a gate, a failure, an error, a refusal or an abort ends before it is accepted.
	 */
	onInputSent?: (messages: readonly AgentMessage[]) => void;
	/**
	 * Hook invoked after tool arguments are validated and before execution.
	 * Reassign at any time to swap the implementation (e.g. on extension reload).
	 */
	beforeToolCall?: AgentLoopConfig["beforeToolCall"];
	/**
	 * Hook invoked after tool execution and before `tool_execution_end` / tool-result
	 * message emission. Reassign at any time to swap the implementation.
	 */
	afterToolCall?: AgentLoopConfig["afterToolCall"];
	/**
	 * Hook invoked once an assistant message is finalized, before context append,
	 * UI emission, and tool dispatch. Reassign at any time to swap the implementation.
	 */
	transformAssistantMessage?: AgentLoopConfig["transformAssistantMessage"];
	/** Declares {@link transformAssistantMessage} never rewrites streamed tool calls; reassign alongside it. */
	transformAssistantMessagePreservesToolCalls?: boolean;
	/**
	 * Hook that peeks whether interrupting IRC asides are queued for the next boundary.
	 */
	hasIrcInterrupts?: AgentLoopConfig["hasIrcInterrupts"];
	/**
	 * Hook that peeks whether background completions (jobs, supervised processes)
	 * are queued for the next boundary.
	 */
	hasBackgroundCompletions?: AgentLoopConfig["hasBackgroundCompletions"];
	/**
	 * Hook that peeks whether a passive aside is queued for the next boundary;
	 * ends an interruptible wait without interrupting other tools.
	 */
	hasQueuedAsides?: AgentLoopConfig["hasQueuedAsides"];

	constructor(opts: AgentOptions = {}) {
		this.#state = { ...this.#state, ...opts.initialState };
		if (opts.initialState?.messages) this.#state.messages = opts.initialState.messages.slice();
		if (opts.initialState?.pendingToolCalls)
			this.#state.pendingToolCalls = new Set(opts.initialState.pendingToolCalls);
		this.#imagePlaceholder = opts.imagePlaceholder;
		this.#syncTokenizer(this.#state.model);
		this.#convertToLlm = opts.convertToLlm || defaultConvertToLlm;
		this.#transformContext = opts.transformContext;
		this.#steeringMode = opts.steeringMode || "one-at-a-time";
		this.#followUpMode = opts.followUpMode || "one-at-a-time";
		this.#interruptMode = opts.interruptMode || "immediate";
		this.streamFn = opts.streamFn || streamSimple;
		this.#sessionId = opts.sessionId;
		this.#deadline = opts.deadline;
		this.#promptCacheKey = opts.promptCacheKey;
		this.#providerSessionState = opts.providerSessionState;
		if (opts.sentToolDefinitions) this.#sentToolDefinitions = opts.sentToolDefinitions;
		this.#thinkingBudgets = opts.thinkingBudgets;
		this.#temperature = opts.temperature;
		this.#topP = opts.topP;
		this.#topK = opts.topK;
		this.#minP = opts.minP;
		this.#presencePenalty = opts.presencePenalty;
		this.#repetitionPenalty = opts.repetitionPenalty;
		this.#serviceTier = opts.serviceTier;
		this.#serviceTierResolver = opts.serviceTierResolver;
		this.#hideThinkingSummary = opts.hideThinkingSummary;
		this.#maxRetryDelayMs = opts.maxRetryDelayMs;
		this.getApiKey = opts.getApiKey;
		this.#onPayload = opts.onPayload;
		this.#onResponse = opts.onResponse;
		this.#onSseEvent = opts.onSseEvent;
		this.#getToolContext = opts.getToolContext;
		if (typeof opts.cursorExecHandlers === "function") {
			const load = opts.cursorExecHandlers;
			this.#loadCursorExecHandlers = async () => (this.#cursorExecHandlers ??= await load());
		} else {
			this.#cursorExecHandlers = opts.cursorExecHandlers;
		}
		this.#getCursorTools = opts.getCursorTools;
		this.#cursorOnToolResult = opts.cursorOnToolResult;
		this.#cwd = opts.cwd;
		this.#cwdResolver = opts.cwdResolver;
		this.#kimiApiFormat = opts.kimiApiFormat;
		this.#kimiApiFormatResolver = opts.kimiApiFormatResolver;
		this.#preferWebsockets = opts.preferWebsockets;
		this.#transformToolCallArguments = opts.transformToolCallArguments;
		this.#prepareToolExecutionArguments = opts.prepareToolExecutionArguments;
		this.#transformToolResult = opts.transformToolResult;
		this.#sanitizeToolText = opts.sanitizeToolText;
		this.#speculativeToolExecution = opts.speculativeToolExecution;
		this.#resolveFallbackTool = opts.resolveFallbackTool;
		this.#suggestFallbackToolNames = opts.suggestFallbackToolNames;
		this.#intentTracing = opts.intentTracing === true;
		this.#intentDescription = opts.intentDescription;
		this.#pruneToolDescriptions = opts.pruneToolDescriptions === true;
		this.#pruneToolDescriptionsFor = opts.pruneToolDescriptionsFor;
		this.#dialect = opts.dialect;
		this.#dialectResolver = opts.dialectResolver;
		this.#abortOnFabricatedToolResult = opts.abortOnFabricatedToolResult;
		this.#getToolChoice = opts.getToolChoice;
		this.#onToolChoiceUnavailable = opts.onToolChoiceUnavailable;
		this.#onAssistantMessageEvent = opts.onAssistantMessageEvent;
		this.#onHarmonyLeak = opts.onHarmonyLeak;
		this.beforeToolCall = opts.beforeToolCall;
		this.afterToolCall = opts.afterToolCall;
		this.transformAssistantMessage = opts.transformAssistantMessage;
		this.transformAssistantMessagePreservesToolCalls = opts.transformAssistantMessagePreservesToolCalls;
		this.#telemetry = opts.telemetry;
		this.#appendOnlyContext = opts.appendOnlyContext;
		this.#transformProviderContext = opts.transformProviderContext;
	}

	/**
	 * Get the current session ID used for provider caching.
	 */
	get sessionId(): string | undefined {
		return this.#sessionId;
	}

	/**
	 * Set the session ID for provider caching.
	 * Call this when switching sessions (new session, branch, resume).
	 */
	set sessionId(value: string | undefined) {
		this.#sessionId = value;
	}

	/**
	 * Get the prompt cache key forwarded to providers.
	 */
	get promptCacheKey(): string | undefined {
		return this.#promptCacheKey;
	}

	/**
	 * Set the prompt cache key forwarded to providers.
	 */
	set promptCacheKey(value: string | undefined) {
		this.#promptCacheKey = value;
	}

	/**
	 * A detached copy of the tool definitions this agent has sent (`AgentOptions.sentToolDefinitions`), without the
	 * names `keep` rejects.
	 */
	copySentToolDefinitions(keep?: (name: string) => boolean): SentToolDefinitions {
		return this.#sentToolDefinitions.copy(keep);
	}

	/** The definition this agent last sent for the tool `name` ({@link SentToolDefinitions}); undefined for none. */
	sentToolDefinition(name: string): Tool | undefined {
		return this.#sentToolDefinitions.get(name);
	}

	/**
	 * Takes `tools` as definitions this agent sent, as a resumed transcript stores what its requests sent: a withdrawn
	 * tool the conversation's declaration holds is re-declared in those bytes ({@link SentToolDefinitions}) until this
	 * agent sends the tool itself.
	 */
	restoreSentToolDefinitions(tools: readonly Tool[]): void {
		this.#sentToolDefinitions.record(tools);
	}

	/**
	 * Provider-bound specs of the tools the next request to the active model declares, before the
	 * provider-context transform; empty without a model or under an owned dialect. A fork passes
	 * its owner's to {@link inheritToolDescriptions}.
	 */
	normalizedTools(): Tool[] {
		const model = this.#state.model;
		if (!model || this.#ownedDialect(model)) return [];
		return normalizeTools(this.#toolsForModel(model), this.#toolOptions()) ?? [];
	}

	/**
	 * Send `owner`'s wording for every current tool that differs from it only in description, so
	 * this fork's requests open with the owner's cached prefix. Call once the fork's tool set is
	 * final; see {@link InheritedToolDescriptions}.
	 */
	inheritToolDescriptions(owner: readonly Tool[]): void {
		this.#inheritedToolDescriptions = undefined;
		this.#inheritedToolDescriptions = new InheritedToolDescriptions(this.normalizedTools(), owner);
		this.#declaredToolsMemo = undefined;
		this.#declaredToolsListMemo = undefined;
	}

	#toolOptions(): NormalizeToolsOptions {
		return {
			injectIntent: this.#intentTracing,
			intentDescription: this.#intentDescription,
			pruneDescriptions: this.#pruneToolDescriptions,
			inheritedDescriptions: this.#inheritedToolDescriptions,
		};
	}

	/**
	 * Fingerprint of the tool definitions the next main request on `model` declares, as the wire carries them: the
	 * active tools, normalized as that request sends them, and on a provider that keeps its tool declaration
	 * across a conversation, in the order and with the deferral that declaration gives them, each withdrawn tool it
	 * still holds re-declared from the definition this agent sent ({@link SentToolDefinitions}) while a tool is
	 * active. Withdrawing such a tool beside an active one leaves the fingerprint as it was; it changes when the last
	 * active tool is withdrawn (the request then declares none) or a withdrawn tool this agent never sent (a resumed
	 * process's) leaves the declaration. Where the request sends a tool with another `strict` or `eager_input_streaming`
	 * flag than it would under default settings, the tool counts with the flag it goes out with, read on the model the
	 * request goes out as ({@link wireModel}: a wrapper transport's inner model, as Factory Droid's route, GitLab Duo's
	 * upstream model, Kimi Code's Anthropic format or Cloudflare AI Gateway's reroute sends it): on Anthropic's messages
	 * API through {@link anthropicStrictnessHashedTools}, which reads the flags the provider builds its tools with, so
	 * turning `PI_NO_STRICT` or Claude Code's experimental-beta kill switch on or off, or the provider's strict-tools
	 * fallback after the endpoint rejected strict tools ({@link strictToolsFallbackHolds}, kept under that model's id),
	 * changes it exactly where it changes the wire (a tool the provider never sends strict counts as it is); on an OpenAI
	 * API (an `openrouter` model's included) through {@link openAIStrictnessHashedTools}, `PI_NO_STRICT` and the fallback
	 * alike. Neither applies under an owned dialect, which carries the tools in the prompt. Under default settings it is
	 * what it was before the flags counted; a change of the model's compat is not seen. With `tools`, the fingerprint
	 * the request would declare with them in place of the active tools.
	 */
	declaredToolsFingerprint(model: Model | undefined, tools: AgentTool[] = this.#state.tools): string {
		const intentTracing = this.#intentTracing;
		const intentDescription = this.#intentDescription;
		const pruneDescriptions = this.prunesToolDescriptions(model);
		const wire = this.#wireModel(model);
		const anthropicWire = wire !== undefined && isAnthropicMessagesModel(wire) ? wire : undefined;
		const declaration = this.#toolDeclaration(anthropicWire, this.#state.messages);
		const standby = anthropicWire && anthropicKeepsToolDeclaration(anthropicWire) ? this.#standbyTools : [];
		const standbyKeys = standby.map(toolKeyForPrefix);
		// The sent definitions change the fingerprint only through a declaration.
		const sentRevision = declaration ? this.#sentToolDefinitions.revision : 0;
		const openAIWire = wire !== undefined && isOpenAIToolsModel(wire) ? wire : undefined;
		const strictWire = anthropicWire ?? openAIWire;
		const strictFallback =
			strictWire !== undefined && strictToolsFallbackHolds(this.#providerSessionState, strictWire);
		const betasDisabled = anthropicWire !== undefined && experimentalBetasDisabled(anthropicWire);
		// Only the active tools are memoized: a caller's tools are computed without touching the memo.
		const toolKeys = tools === this.#state.tools ? tools.map(toolKeyForPrefix) : undefined;
		const memo = this.#declaredToolsMemo;
		if (
			toolKeys !== undefined &&
			memo !== undefined &&
			memo.model === model &&
			sameToolKeys(memo.toolKeys, toolKeys) &&
			sameToolKeys(memo.standbyKeys, standbyKeys) &&
			memo.intentTracing === intentTracing &&
			memo.intentDescription === intentDescription &&
			memo.pruneDescriptions === pruneDescriptions &&
			memo.declaration === declaration &&
			memo.sentRevision === sentRevision &&
			memo.strictWire === strictWire &&
			memo.betasDisabled === betasDisabled &&
			memo.strictFallback === strictFallback
		) {
			return memo.fingerprint;
		}
		const active =
			normalizeTools(tools, {
				...this.#toolOptions(),
				pruneDescriptions,
			}) ?? [];
		const declared = this.#declaredFrom(
			active,
			declaration,
			normalizeTools(standby, { ...this.#toolOptions(), pruneDescriptions }),
		);
		const fingerprint = this.#fingerprintModelCallTools(declared, anthropicWire, openAIWire, strictFallback);
		if (toolKeys !== undefined) {
			this.#declaredToolsMemo = {
				model,
				toolKeys,
				standbyKeys,
				intentTracing,
				intentDescription,
				pruneDescriptions,
				declaration,
				sentRevision,
				strictWire,
				betasDisabled,
				strictFallback,
				fingerprint,
			};
		}
		return fingerprint;
	}

	#fingerprintModelCallTools(
		tools: readonly Tool[],
		anthropicWire: Parameters<typeof anthropicStrictnessHashedTools>[0] | undefined,
		openAIWire: Parameters<typeof openAIStrictnessHashedTools>[0] | undefined,
		strictFallback: boolean,
	): string {
		return toolSpecsFingerprint(
			anthropicWire
				? anthropicStrictnessHashedTools(anthropicWire, tools, { disableStrictTools: strictFallback })
				: openAIWire
					? openAIStrictnessHashedTools(openAIWire, tools, { disableStrictTools: strictFallback })
					: tools,
		);
	}

	#captureModelCallTools(
		model: Model,
		context: Context,
		inBandTools: Context["tools"],
	): Pick<PreparedModelCall, "tools" | "recountTools"> {
		const wire = inBandTools ? undefined : this.#wireModel(model);
		const anthropic = wire && isAnthropicMessagesModel(wire) ? wire : undefined;
		const openAI = wire && isOpenAIToolsModel(wire) ? wire : undefined;
		const strictWire = anthropic ?? openAI;
		const previous = this.#toolDeclaration(anthropic, context.messages);
		const tools = previous
			? anthropicDeclaredTools(context.tools ?? [], context.inactiveTools, previous)
			: (inBandTools ?? context.tools);
		return {
			tools,
			recountTools: () =>
				this.#fingerprintModelCallTools(
					tools ?? [],
					anthropic,
					openAI,
					strictWire !== undefined && strictToolsFallbackHolds(this.#providerSessionState, strictWire),
				),
		};
	}

	/**
	 * The tools the next main request on `model` declares, in wire order, as {@link declaredToolsFingerprint} hashes
	 * them (the `strict` and `eager_input_streaming` flags it counts aside): the active tools as they are (not
	 * normalized for the wire), and on a provider that keeps its tool declaration across a conversation, while a tool
	 * is active, each withdrawn tool it still holds as this agent last sent it, a newly active tool as a copy with
	 * `deferLoading`. The same list, copies included, until the active tools or their definitions, the declaration or
	 * the sent definitions change; the active tools' array itself where no declaration is kept.
	 */
	declaredTools(model: Model | undefined): readonly Tool[] {
		const tools = this.#state.tools;
		const wire = this.#wireModel(model);
		const anthropicWire = wire !== undefined && isAnthropicMessagesModel(wire) ? wire : undefined;
		const declaration = this.#toolDeclaration(anthropicWire, this.#state.messages);
		const standby = anthropicWire && anthropicKeepsToolDeclaration(anthropicWire) ? this.#standbyTools : [];
		if (!declaration && standby.length === 0) return tools;
		const standbyKeys = standby.map(toolKeyForPrefix);
		const sentRevision = this.#sentToolDefinitions.revision;
		const toolKeys = tools.map(toolKeyForPrefix);
		const memo = this.#declaredToolsListMemo;
		if (
			memo !== undefined &&
			sameToolKeys(memo.toolKeys, toolKeys) &&
			sameToolKeys(memo.standbyKeys, standbyKeys) &&
			memo.declaration === declaration &&
			memo.sentRevision === sentRevision
		) {
			return memo.declared;
		}
		const declared = this.#declaredFrom(tools, declaration, standby);
		this.#declaredToolsListMemo = { toolKeys, standbyKeys, declaration, sentRevision, declared };
		return declared;
	}

	/**
	 * The tools a main request with the `active` tools declares: under a kept `declaration`, in its wire order, each
	 * withdrawn tool it holds as this agent last sent it, none when `active` is empty
	 * ({@link SentToolDefinitions.inactiveFor}, {@link anthropicDeclaredTools}); `active` itself without one.
	 */
	#declaredFrom(
		active: readonly Tool[],
		declaration: RecordedToolDeclaration | undefined,
		standby?: readonly Tool[],
	): readonly Tool[] {
		if (active.length === 0 || (!declaration && !standby?.length)) return active;
		return declareAnthropicTools(
			active,
			this.#sentToolDefinitions.inactiveFor(declaration, active, standby),
			declaration,
		).tools;
	}

	/**
	 * The declaration the next Anthropic messages request keeps from `messages` ({@link latestToolDeclaration}).
	 * Undefined off that API or on a model that keeps none there ({@link anthropicKeepsToolDeclaration}).
	 */
	#toolDeclaration(
		anthropic: Model<"anthropic-messages"> | undefined,
		messages: readonly AgentMessage[],
	): RecordedToolDeclaration | undefined {
		return anthropic && anthropicKeepsToolDeclaration(anthropic) ? latestToolDeclaration(messages) : undefined;
	}

	/**
	 * The model the next main request on `model` goes out as ({@link wireModel}, in the Kimi Code API format that
	 * request goes out in); undefined under an owned dialect, which carries the tools in the prompt.
	 */
	#wireModel(model: Model | undefined): Model | undefined {
		if (model === undefined || this.#ownedDialect(model)) return undefined;
		return wireModel(model, { kimiApiFormat: this.#requestKimiApiFormat() });
	}

	/** The Kimi Code API format the next main request goes out in. */
	#requestKimiApiFormat(): "openai" | "anthropic" | undefined {
		return this.#kimiApiFormatResolver ? this.#kimiApiFormatResolver() : this.#kimiApiFormat;
	}

	/**
	 * Fields added to every log record written while this agent runs (the
	 * owning session's `sessionId`), so in-process agents' records stay apart.
	 */
	logContext: Readonly<Record<string, unknown>> | undefined;

	/**
	 * The scope of every model call this agent's runs make (`runInModelCallScope` in pi-ai): the
	 * process's model-call guards registered for it see those calls. The owning session sets it.
	 */
	modelCallScope: object | undefined;

	/**
	 * Static metadata forwarded to every API request when no resolver is installed
	 * (e.g. `metadata.user_id` for Anthropic session attribution). Setting this
	 * clears any installed resolver.
	 *
	 * For live/provider-aware metadata (e.g. Anthropic OAuth `account_uuid` that
	 * must reflect the credential selected per-request), use
	 * {@link setMetadataResolver} and read via {@link metadataForProvider}.
	 */
	get metadata(): Record<string, unknown> | undefined {
		return this.#metadata;
	}

	set metadata(value: Record<string, unknown> | undefined) {
		this.#metadata = value;
		this.#metadataResolver = undefined;
	}

	/**
	 * Resolve request metadata for the given provider at call time. When a
	 * resolver is installed via {@link setMetadataResolver}, it is invoked with
	 * the provider string so the result can be scoped (e.g. `account_uuid` is
	 * only included for `"anthropic"` requests). Falls back to the static
	 * {@link metadata} value when no resolver is set.
	 */
	metadataForProvider(provider: string): Record<string, unknown> | undefined {
		if (this.#metadataResolver) return this.#metadataResolver(provider);
		return this.#metadata;
	}

	/**
	 * Install a function that resolves request metadata at call time. The
	 * resolver receives the target provider string and can gate provider-specific
	 * fields (e.g. `account_uuid` only for `"anthropic"`). Invoked per LLM
	 * request by `agent-loop` after `getApiKey` selects the session-sticky
	 * credential. Pass `undefined` to clear and revert to the static
	 * {@link metadata} value.
	 */
	setMetadataResolver(resolver: ((provider: string) => Record<string, unknown> | undefined) | undefined): void {
		this.#metadataResolver = resolver;
	}

	/**
	 * Read the active OpenTelemetry configuration. Returns `undefined` when
	 * instrumentation is disabled. Callers spawning child runs (e.g. subagent
	 * dispatch) forward this to the child's loop so its spans appear under the
	 * parent's active context with the subagent's own identity stamped.
	 */
	get telemetry(): AgentLoopConfig["telemetry"] | undefined {
		return this.#telemetry;
	}

	/**
	 * Replace the active OpenTelemetry configuration. Pass `undefined` to
	 * disable instrumentation. Applies to the *next* `agentLoop` invocation —
	 * in-flight loops keep the configuration they started with.
	 */
	setTelemetry(telemetry: AgentLoopConfig["telemetry"] | undefined): void {
		this.#telemetry = telemetry;
	}

	/**
	 * Get provider-scoped mutable session state store.
	 */
	get providerSessionState(): Map<string, ProviderSessionState> | undefined {
		return this.#providerSessionState;
	}

	/**
	 * Set provider-scoped mutable session state store.
	 */
	set providerSessionState(value: Map<string, ProviderSessionState> | undefined) {
		this.#providerSessionState = value;
	}

	/**
	 * Get the current thinking budgets.
	 */
	get thinkingBudgets(): ThinkingBudgets | undefined {
		return this.#thinkingBudgets;
	}

	/**
	 * Set custom thinking budgets for token-based providers.
	 */
	set thinkingBudgets(value: ThinkingBudgets | undefined) {
		this.#thinkingBudgets = value;
	}

	/**
	 * Get the current sampling temperature.
	 */
	get temperature(): number | undefined {
		return this.#temperature;
	}

	/**
	 * Set sampling temperature for LLM calls. `undefined` uses provider default.
	 */
	set temperature(value: number | undefined) {
		this.#temperature = value;
	}

	get topP(): number | undefined {
		return this.#topP;
	}

	set topP(value: number | undefined) {
		this.#topP = value;
	}

	get topK(): number | undefined {
		return this.#topK;
	}

	set topK(value: number | undefined) {
		this.#topK = value;
	}

	get minP(): number | undefined {
		return this.#minP;
	}

	set minP(value: number | undefined) {
		this.#minP = value;
	}

	get presencePenalty(): number | undefined {
		return this.#presencePenalty;
	}

	set presencePenalty(value: number | undefined) {
		this.#presencePenalty = value;
	}

	get repetitionPenalty(): number | undefined {
		return this.#repetitionPenalty;
	}

	set repetitionPenalty(value: number | undefined) {
		this.#repetitionPenalty = value;
	}

	get serviceTier(): ServiceTier | undefined {
		return this.#serviceTier;
	}

	set serviceTier(value: ServiceTier | undefined) {
		this.#serviceTier = value;
	}

	get serviceTierResolver(): ((model: Model) => ServiceTier | undefined) | undefined {
		return this.#serviceTierResolver;
	}

	set serviceTierResolver(value: ((model: Model) => ServiceTier | undefined) | undefined) {
		this.#serviceTierResolver = value;
	}

	get hideThinkingSummary(): boolean | undefined {
		return this.#hideThinkingSummary;
	}

	set hideThinkingSummary(value: boolean | undefined) {
		this.#hideThinkingSummary = value;
	}

	/** Strip tool descriptions from provider-bound specs; read per request. */
	get pruneToolDescriptions(): boolean {
		return this.#pruneToolDescriptions;
	}

	set pruneToolDescriptions(value: boolean) {
		this.#pruneToolDescriptions = value;
	}

	/**
	 * Whether requests to `model` actually ship description-stripped tool specs.
	 * Owned dialects render full definitions in-band, so they never prune; the
	 * loop applies the same rule (`pruneToolDescriptions && !ownedDialect`). A
	 * model whose own policy keeps them ({@link AgentOptions.pruneToolDescriptionsFor})
	 * gets them. Context accounting reads this instead of the raw setting.
	 */
	prunesToolDescriptions(model: Model | undefined): boolean {
		return (
			this.#pruneToolDescriptions &&
			model !== undefined &&
			!this.#ownedDialect(model) &&
			(this.#pruneToolDescriptionsFor?.(model) ?? true)
		);
	}

	#ownedDialect(model: Model): Dialect | undefined {
		return (
			(this.#dialectResolver ? this.#dialectResolver(model) : this.#dialect) ??
			resolveOwnedDialectFromEnv(Bun.env.PI_DIALECT)
		);
	}

	/** Inject/strip the intent field on tool calls; applies from the next model call. */
	get intentTracing(): boolean {
		return this.#intentTracing;
	}

	set intentTracing(value: boolean) {
		this.#intentTracing = value;
	}

	/** The intent field's schema description this agent was built with (`PI_INTENT_DESC` still overrides it). */
	get intentDescription(): string | undefined {
		return this.#intentDescription;
	}

	/** Abort the provider request on a fabricated tool result; applies from the next prompt run. */
	get abortOnFabricatedToolResult(): boolean | undefined {
		return this.#abortOnFabricatedToolResult;
	}

	set abortOnFabricatedToolResult(value: boolean | undefined) {
		this.#abortOnFabricatedToolResult = value;
	}

	/**
	 * Get the current max retry delay in milliseconds.
	 */
	get maxRetryDelayMs(): number | undefined {
		return this.#maxRetryDelayMs;
	}

	/**
	 * Set the maximum delay to wait for server-requested retries.
	 * Set to 0 to disable the cap.
	 */
	set maxRetryDelayMs(value: number | undefined) {
		this.#maxRetryDelayMs = value;
	}
	get state(): AgentState {
		return this.#state;
	}

	/**
	 * Tokenizer for the active model. The instance is replaced whenever the
	 * active model's encoding, image or thinking-replay pricing, or
	 * replayed-reasoning reader changes (see {@link setModel}), or its Responses
	 * session turns cold or warm, or its image replacement policy changes, so
	 * callers must not cache it across model switches or requests.
	 */
	get tokenizer(): Tokenizer {
		// The provider warms or closes a session inside a request, so the replay
		// state is read here rather than only on model switches.
		const model = this.#state.model;
		if (
			openAIResponsesReplaysNativeHistory(model, this.#providerSessionState) !==
				this.#tokenizer.nativeHistoryReplay ||
			(model ? this.imagePlaceholderFor(model) : undefined) !== this.#tokenizer.imagePlaceholder
		) {
			this.#syncTokenizer(model);
		}
		return this.#tokenizer;
	}

	/** Text requests to `model` send instead of each image, or undefined when they send pixels. */
	imagePlaceholderFor(model: Model): string | undefined {
		return this.#imagePlaceholder?.(model);
	}

	/**
	 * Swap the tokenizer only when the encoding, image or thinking-replay
	 * pricing, replayed-reasoning reader or native-history replay state
	 * actually changes, so the warm
	 * per-message memo survives same-pricing model switches.
	 */
	#syncTokenizer(model: Model | null | undefined): void {
		const options = {
			nativeHistoryReplay: openAIResponsesReplaysNativeHistory(model, this.#providerSessionState),
			imagePlaceholder: model ? this.imagePlaceholderFor(model) : undefined,
		};
		if (!this.#tokenizer.countsAlike(model, options)) this.#tokenizer = new Tokenizer(model, options);
	}

	get appendOnlyContext(): AppendOnlyContextManager | undefined {
		return this.#appendOnlyContext;
	}

	setAppendOnlyContext(manager?: AppendOnlyContextManager): void {
		this.#appendOnlyContext = manager;
	}

	#toolsForModel(model: Model): AgentTool[] {
		if (model.api !== "cursor-agent" || !this.#getCursorTools) return this.#state.tools;
		const cursorTools = this.#getCursorTools();
		if (cursorTools.length === 0) return this.#state.tools;

		const names = new Set(this.#state.tools.map(tool => tool.name));
		let merged: AgentTool[] | undefined;
		for (const tool of cursorTools) {
			if (names.has(tool.name)) continue;
			merged ??= this.#state.tools.slice();
			merged.push(tool);
			names.add(tool.name);
		}
		return merged ?? this.#state.tools;
	}

	/** Native tool declarations after the main loop's intent and description transforms, for a request to `model`. */
	normalizeNativeTools(model: Model, tools: AgentTool[] = this.#toolsForModel(model)): Tool[] {
		if (this.#ownedDialect(model)) return [];
		return (
			normalizeTools(tools, {
				...this.#toolOptions(),
				pruneDescriptions: this.prunesToolDescriptions(model),
			}) ?? []
		);
	}

	/**
	 * Assemble the provider Context for a side-channel (no-loop) request, mirroring
	 * the main loop's prefix (system + normalized tools) so it shares the prompt
	 * cache. Never touches the append-only log or the tool-choice queue. Owned/
	 * in-band dialect routes stay tools-less (matching their no-native-tools wire
	 * shape and avoiding tool-markup leakage). `llmMessages` is already converted
	 * (and, in production, obfuscated) by the caller. The provider-context transform
	 * is told the request is a side request, so state it keeps for the conversation's
	 * requests (image drops) stays as the loop's requests left it.
	 *
	 * `model` is the route the side request goes to (default: the agent's own): its
	 * tool dialect, description pruning, history normalization and provider-context
	 * transform apply, so a request a router sends to another route than the agent's
	 * is built for that route. Under an owned dialect the history goes out in it
	 * ({@link encodeDialectHistory}), as the loop sends it, never as native tool calls.
	 * `systemPrompt` defaults to the live agent prompt so the side request hits the
	 * same cached prefix as the main loop. Callers that must pin a different prompt
	 * pass it explicitly.
	 */
	async buildSideRequestContext(
		llmMessages: Message[],
		{
			model = this.#state.model,
			systemPrompt = this.#state.systemPrompt,
		}: { model?: Model; systemPrompt?: string[] } = {},
		signal?: AbortSignal,
	): Promise<Context> {
		if (!model) throw new Error("No active model on agent");
		const ownedDialect = this.#ownedDialect(model);
		const messages = normalizeMessagesForProvider(llmMessages, model);
		const toolOptions = { ...this.#toolOptions(), pruneDescriptions: this.prunesToolDescriptions(model) };
		const tools = this.normalizeNativeTools(model);
		const standby = ownedDialect ? undefined : normalizeTools(this.#standbyTools, toolOptions);
		let context: Context = { systemPrompt, messages, tools };
		// Side requests reuse the main loop's sent definitions without recording their own; attached before the
		// transform too, so a request-size clamp in it measures them.
		context = this.#sentToolDefinitions.withInactiveTools(context, standby);
		if (this.#transformProviderContext) {
			context = await this.#transformProviderContext(context, model, signal, SIDE_REQUEST);
		}
		context = this.#sentToolDefinitions.withInactiveTools(context, context.inactiveTools);
		const sent = this.encodeDialectHistory(context.messages, model);
		return sent === context.messages ? context : { ...context, messages: sent };
	}

	/**
	 * `messages` as a request to `model` sends them: under its owned dialect, encoded in it as the loop encodes them
	 * (`encodeInbandToolHistory`: tool calls as the dialect's text, a run of tool results as one user message), with
	 * the tool definitions the loop renders in-band; else `messages` itself.
	 */
	encodeDialectHistory(messages: Message[], model: Model): Message[] {
		const dialect = this.#ownedDialect(model);
		if (!dialect) return messages;
		const tools = normalizeTools(this.#toolsForModel(model), {
			injectIntent: this.#intentTracing,
			intentDescription: this.#intentDescription,
		});
		return encodeInbandToolHistory(messages, dialect, tools);
	}

	subscribe(fn: (e: AgentEvent) => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	/** Register a listener notified after any steering/follow-up queue mutator
	 *  (enqueue, dequeue-on-delivery, clear, restore, live-steering adoption,
	 *  withdrawal, and landing in the transcript) runs. Internal-only signal —
	 *  the queue itself has no concept of display filtering — so listeners
	 *  recompute their own snapshot from `peekSteeringQueue()`/`peekFollowUpQueue()`
	 *  (or a higher-level view) on notification. */
	onQueueChange(listener: () => void): () => void {
		this.#queueListeners.add(listener);
		return () => this.#queueListeners.delete(listener);
	}

	/** Notify a session when this agent parks or resumes at a safe process-pause boundary. */
	onPauseChange(listener: (paused: boolean) => void): () => void {
		this.#pauseListeners.add(listener);
		return () => this.#pauseListeners.delete(listener);
	}

	/**
	 * Register an independently removable hook that runs before queued messages are consumed. A hook that refuses the
	 * request the queued messages would start records its refusal through `onRefusal` before it throws it. A refusal
	 * recorded before the dequeue is cancelled is accepted at once: the batch the dequeue would take loses automatic
	 * delivery (before any run exists, too), and the run that dequeues ends as refused (`errorDispatchRefused`).
	 */
	addBeforeQueuedMessageDequeueHook(hook: BeforeQueuedMessageDequeueHook): () => void {
		const registration: BeforeQueuedMessageDequeueHook = (signal, onRefusal) => hook(signal, onRefusal);
		this.#beforeQueuedMessageDequeueHooks.add(registration);
		return () => this.#beforeQueuedMessageDequeueHooks.delete(registration);
	}

	/** Register an independently removable hook that runs immediately before each model call, with the
	 *  loop's live context (mutating `context.messages` changes what this and later calls send). A hook that refuses
	 *  the call before any stream exists records its refusal through `onRefusal`, the run's record, before it throws
	 *  it: the run ends as refused (`errorDispatchRefused`), and no retry, fallback or recovery reads its text. Its
	 *  fourth argument says whether the call owes its existence only to withdrawable input. */
	addBeforeModelCallHook(hook: BeforeModelCallHook): () => void {
		const registration: BeforeModelCallHook = (signal, context, onRefusal, dependsOnWithdrawableInput) =>
			hook(signal, context, onRefusal, dependsOnWithdrawableInput);
		this.#beforeModelCallHooks.add(registration);
		return () => this.#beforeModelCallHooks.delete(registration);
	}

	async #runBeforeModelCallHooks(
		signal: AbortSignal | undefined,
		context: AgentContext,
		onRefusal: (error: unknown) => void,
		dependsOnWithdrawableInput: boolean,
	): Promise<void> {
		for (const hook of this.#beforeModelCallHooks) await hook(signal, context, onRefusal, dependsOnWithdrawableInput);
	}

	async #runBeforeQueuedMessageDequeueHooks(
		signal?: AbortSignal,
		onRefusal?: (error: unknown) => void,
	): Promise<void> {
		for (const hook of this.#beforeQueuedMessageDequeueHooks) await hook(signal, onRefusal);
	}

	/**
	 * Run the before-dequeue hooks, then take and prepare `queue`'s next batch. Logs at debug how
	 * long each took: queued input shows nowhere new until its turn's request opens. `record` is the dequeuing run's
	 * refusal authority: a refused run takes no more queued input, and ends at its next dequeue, as refused. A dequeue
	 * before any run has none; its refusals still withhold the batch they touched. `live` marks a live take for the
	 * response that streams now ({@link LIVE_FRAME}).
	 */
	async #dequeueAfterHooks(
		queue: QueuedMessageQueue,
		signal: AbortSignal,
		record?: AgentRunRefusal,
		live = false,
		accept?: (batch: readonly AgentMessage[]) => boolean,
	): Promise<AgentMessage[]> {
		record?.throwIfRefused();
		const pending = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
		if (signal.aborted || (!this.#hasDeliverable(pending) && !this.#companionsJoinDequeue(live))) return [];
		const laps = new Laps();
		// Accepted only while this dequeue is not cancelled. Accepted, the refusal withdraws the automatic delivery of the
		// batch the dequeue would take, as the queue holds it at that moment, and reaches the run, before any wait.
		await this.#runBeforeQueuedMessageDequeueHooks(signal, error => {
			if (signal.aborted) return;
			const batch = this.#deliverableBatch(queue);
			this.#withhold(batch, this.#agentHold(this.#acceptDequeueRefusal(record, error)));
		});
		laps.lap("hooksMs");
		record?.throwIfRefused();
		if (signal.aborted || this.#run?.endsAfterTurn) {
			this.onEmptyQueuedMessageDequeue?.();
			return [];
		}
		const messages = await this.#prepareQueuedMessageBatch(queue, signal, record, live, false, [], accept);
		laps.lap("prepareMs");
		if (messages.length > 0)
			logger.debug("Queued messages dequeued", { queue, count: messages.length, ...laps.record() });
		else this.onEmptyQueuedMessageDequeue?.();
		return messages;
	}

	/**
	 * Takes `queue`'s next batch and prepares it. `heldOnly` takes no queued input, only the held companions and the
	 * host's held additions for the run's next request ({@link LOOP_LIVE_CARRY}): those a live frame's explicit item
	 * deferred, or those `deferred`, live input the provider declined and that request sends, carries. `accept` filters
	 * the follow-up batch a dequeue may take. A selective withdrawal that took back a claimed batch while it was being
	 * prepared lets the dequeue take the next one.
	 */
	async #prepareQueuedMessageBatch(
		queue: QueuedMessageQueue,
		signal: AbortSignal,
		record: AgentRunRefusal | undefined,
		live: boolean,
		heldOnly = false,
		deferred: readonly AgentMessage[] = [],
		accept?: (batch: readonly AgentMessage[]) => boolean,
	): Promise<AgentMessage[]> {
		for (;;) {
			if (this.#queuedMessageClaims[queue]) return [];
			let messages: AgentMessage[] = heldOnly
				? []
				: queue === "steering"
					? this.#dequeueSteeringMessages()
					: this.#dequeueFollowUpMessages(accept);
			// The queue the run's end puts each held companion back in.
			const lanes = new Map<AgentMessage, QueuedMessageQueue>();
			// Held companions alone, released for a request whose explicit item is its control or a frame it already sent.
			if (messages.length === 0 && (heldOnly || this.#companionsJoinDequeue(live))) {
				for (const [message, lane] of this.#takeHeldCompanions()) lanes.set(message, lane);
				messages = [...lanes.keys()];
			}
			const prepare = this.prepareQueuedMessages;
			const runController = this.#abortController;
			if (messages.length === 0 && !heldOnly) return messages;
			// Without a preparation, or for held companions alone that need none, the batch goes out as it is.
			if (!prepare || messages.length === 0) {
				const carried = this.batchCarry?.(messages, live, deferred) ?? [];
				if (this.#companionsJoinDequeue(live)) {
					for (const [message, lane] of this.#takeHeldCompanions()) {
						lanes.set(message, lane);
						messages.push(message);
					}
				}
				if (messages.length > 0) {
					this.#trackQueuedMessageDelivery({
						queue,
						controller: runController,
						messages,
						next: 0,
						additional: carried,
						lanes,
					});
					this.#emitQueueChanged();
				}
				return carried.length > 0 ? [...messages, ...carried] : messages;
			}

			const claim: QueuedMessageClaim = { messages, controller: new AbortController() };
			this.#queuedMessageClaims[queue] = claim;
			const preparationSignal = AbortSignal.any(
				record ? [signal, claim.controller.signal, record.refusalSignal] : [signal, claim.controller.signal],
			);
			// The batch's own record. A refusal is accepted only while this claim still owns the batch and its preparation
			// was not cancelled first; accepted, it withholds the batch from every later automatic dequeue and reaches the
			// run's record at once, never later in a catch.
			const preparationRefusal = createDispatchRefusalRecord(error => {
				const generation = this.#agentHold(this.#acceptDequeueRefusal(record, error));
				// Held companions keep the generation they were held under.
				for (const message of messages) {
					const heldUnder = this.#heldCompanions.get(message);
					if (heldUnder !== undefined) this.#withhold([message], heldUnder);
				}
				this.#withhold(messages, generation);
			});
			const refuse = (error: unknown): void => {
				if (preparationSignal.aborted || this.#queuedMessageClaims[queue] !== claim) return;
				preparationRefusal.refuse(error);
			};
			this.#emitQueueChanged();
			let retry = false;
			try {
				const preparation = await prepare(messages, preparationSignal, queue, refuse);
				// A refusal accepted first, the batch's or the run's, outlasts whatever came after it.
				preparationRefusal.throwIfRefused();
				record?.throwIfRefused();
				signal.throwIfAborted();
				// A queued task's owned route change takes effect in a new run, before this queue is claimed again.
				if (this.#run?.endsAfterTurn) return [];
				const additional =
					!preparationSignal.aborted && this.#queuedMessageClaims[queue] === claim
						? preparation?.commit()
						: undefined;
				if (!preparationSignal.aborted && this.#queuedMessageClaims[queue] === claim) {
					if (preparation && additional === undefined) {
						// Stop this attempt before the loop can immediately reclaim the restored batch.
						runController?.abort();
						throw new DOMException("Queued message preparation cancelled", "AbortError");
					}
					delete this.#queuedMessageClaims[queue];
					if (preparation?.inputContext && runController) {
						this.#stageInputContext(runController, preparation.inputContext);
					}
					if (preparation?.publishedSystemPrompt && runController && this.#inputPreparations.has(runController)) {
						let policies = this.#publishedInputPolicies.get(runController);
						if (!policies) this.#publishedInputPolicies.set(runController, (policies = new WeakSet()));
						for (const message of messages) policies.add(message);
					}
					// Released for this batch's explicit input, held input goes out after it, in the same request.
					const carried = this.batchCarry?.(messages, live, deferred) ?? [];
					if (this.#companionsJoinDequeue(live)) {
						for (const [message, lane] of this.#takeHeldCompanions()) {
							lanes.set(message, lane);
							messages.push(message);
						}
					}
					const added = carried.length > 0 ? [...(additional ?? []), ...carried] : (additional ?? []);
					this.#trackQueuedMessageDelivery({
						queue,
						controller: runController,
						messages,
						next: 0,
						additional: added,
						lanes,
					});
					this.#emitQueueChanged();
					return added.length > 0 ? [...messages, ...added] : messages;
				}
			} catch (error) {
				// The recorded decision is restored before cancellation is read; the finally below restores the refused
				// batch to its queue, withheld since its refusal.
				preparationRefusal.throwIfRefused();
				record?.throwIfRefused();
				if (signal.aborted || (!preparationSignal.aborted && this.#queuedMessageClaims[queue] === claim))
					throw error;
			} finally {
				if (this.#queuedMessageClaims[queue] === claim) this.#cancelQueuedMessagePreparation(queue, true);
				const retries = this.#retryQueuedMessageClaims;
				if (retries?.[queue] === claim) {
					delete retries[queue];
					retry = true;
				}
			}
			// Selective withdrawal can leave this queue as the only way to open a continuation.
			if (!retry || signal.aborted) return [];
		}
	}

	#cancelQueuedMessagePreparation(queue: QueuedMessageQueue, restore = false, scope: "all" | "pending" = "all"): void {
		if (!restore && this.#retryQueuedMessageClaims) delete this.#retryQueuedMessageClaims[queue];
		if (!restore && scope === "all") {
			for (const delivery of this.#queuedMessageDeliveries) {
				if (delivery.queue !== queue) continue;
				delivery.replaced = true;
				// A written request may still be accepted, so its input stays with its run. An unwritten one must not carry
				// it: the run drops it before the write as it drops input a withdrawal took back.
				if (delivery.written || !delivery.controller) continue;
				this.#suppressRunMessages(delivery.controller, [
					...delivery.messages.slice(delivery.next),
					...delivery.additional,
				]);
			}
		}
		this.#cancelQueuedMessageClaim(queue, restore);
	}

	#cancelQueuedMessageClaim(queue: QueuedMessageQueue, restore = false): void {
		const claim = this.#queuedMessageClaims[queue];
		if (!claim) return;
		delete this.#queuedMessageClaims[queue];
		this.queuedMessageGate?.release(claim.messages);
		if (restore) {
			this.#requeue(queue, claim.messages);
			this.#emitQueueChanged();
		}
		claim.controller.abort();
	}

	#stageInputContext(controller: AbortController, preparation: AgentInputPreparation): void {
		let staged = this.#inputPreparations.get(controller);
		if (!staged) {
			staged = new WeakMap();
			this.#inputPreparations.set(controller, staged);
		}
		for (const owner of preparation.owners) staged.set(owner, preparation);
	}

	#trackQueuedMessageDelivery(delivery: QueuedMessageDelivery): void {
		this.#queuedMessageDeliveries.add(delivery);
		const { controller, messages } = delivery;
		if (!controller) return;
		let inputs = this.#queuedInputEmissions;
		if (inputs?.controller !== controller) {
			inputs = this.#queuedInputEmissions = { controller, emitted: new WeakMap() };
		}
		for (const message of messages) {
			if (!inputs.emitted.has(message)) inputs.emitted.set(message, false);
		}
	}

	/**
	 * Requeue what `controller`'s run dequeued but did not record. A run that ended refused withholds `refused.messages`,
	 * the input its refusal touched when it was accepted (the steering that waited for it and any batch being prepared
	 * for it), with what the run itself still holds undelivered ({@link #withheldMessages}), under that refusal's
	 * generation: its request touched them, so only a later explicit request may send them. Input queued after the
	 * refusal keeps its own eligibility. Held companions the run took whose request was not accepted
	 * ({@link #heldCompanions}) go back to their own queue and their hold, under the generation they were withheld under
	 * unless the refusal touched them.
	 */
	#restoreUndeliveredQueuedMessages(
		controller: AbortController,
		refused?: { readonly generation: QueuedMessageHold; readonly messages: readonly AgentMessage[] },
	): void {
		if (this.#queuedInputEmissions?.controller === controller) this.#queuedInputEmissions = undefined;
		// Held companions keep the generation they were held under, whatever the refusal touched.
		if (refused) {
			this.#withhold(
				refused.messages.filter(message => !this.#heldCompanions.has(message)),
				refused.generation,
			);
		}
		const heldAgain: Array<[AgentMessage, QueuedMessageHold]> = [];
		if (this.#queuedMessageDeliveries.size > 0 || this.#liveSteered.length > 0) {
			const restored: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
			for (const delivery of this.#queuedMessageDeliveries) {
				if (delivery.controller !== controller || delivery.replaced) continue;
				for (let i = delivery.next; i < delivery.messages.length; i++) {
					const message = delivery.messages[i];
					restored[delivery.lanes?.get(message) ?? delivery.queue].push(message);
					// A held companion this run took whose request was not accepted goes back to its hold.
					const heldUnder = this.#heldCompanions.get(message);
					if (heldUnder !== undefined) heldAgain.push([message, heldUnder]);
				}
			}
			this.#liveSteered = this.#liveSteered.filter(entry => {
				if (entry.delivery.controller !== controller) return true;
				if (entry.message.role === "user") delete entry.message.liveSteered;
				restored.steering.push(entry.message);
				return false;
			});
			for (const delivery of this.#queuedMessageDeliveries) {
				if (delivery.controller !== controller) continue;
				this.#queuedMessageDeliveries.delete(delivery);
				for (const message of delivery.messages) {
					this.#droppedInput.delete(message);
					if (delivery.replaced) this.#forgetHeldCompanion(message);
				}
			}
			if (restored.steering.length > 0 || restored.followUp.length > 0) {
				for (const [message, generation] of heldAgain) this.#withhold([message], generation);
				if (refused) {
					this.#withhold(restored.steering, refused.generation);
					this.#withhold(restored.followUp, refused.generation);
				}
				this.queuedMessageGate?.release([...restored.steering, ...restored.followUp]);
				// Sent, taken live or still waiting, restored input goes back where it was queued.
				if (restored.steering.length > 0) this.#requeue("steering", restored.steering);
				if (restored.followUp.length > 0) this.#requeue("followUp", restored.followUp);
				this.#emitQueueChanged();
			}
		}
		// Held input no accepted request carried never reaches the transcript: companions went back to their hold above,
		// and the host puts its held additions back (it may already have unmarked them at `agent_end`).
		this.#companionEvents.clear();
	}

	#recordMessage(message: AgentMessage): void {
		this.appendMessage(message);
		this.#emit({ type: "message_start", message });
		this.#emit({ type: "message_end", message });
	}

	/**
	 * Record, after the run's last message, the live steering `controller`'s ending run must not put back: what a
	 * withdrawal kept with the run, and, when a refusal ended the run, what a response accepted before it, which reached
	 * the model, so it was delivered, not touched by the refused request. The refused and undelivered steering stays for
	 * restoration. Returns what it recorded.
	 */
	#recordRunLiveSteering(controller: AbortController, refused: boolean): AgentMessage[] {
		const recorded: AgentMessage[] = [];
		const owed = this.#liveSteered.filter(
			entry => entry.delivery.controller === controller && (entry.kept || (refused && entry.accepted)),
		);
		for (const entry of owed) {
			for (const message of [entry.message, ...(entry.additional ?? [])]) {
				if (entry.accepted && message.role === "user") message.liveSteered = true;
				this.#recordMessage(message);
				recorded.push(message);
			}
		}
		return recorded;
	}

	/** Move steering live steering took out of the queue-delivery records into {@link #liveSteered}. */
	#adoptLiveSteering(taken: readonly AgentMessage[]): void {
		let adopted = false;
		for (const delivery of this.#queuedMessageDeliveries) {
			const pending = delivery.messages.slice(delivery.next);
			const kept = pending.filter(message => !taken.includes(message));
			if (kept.length === pending.length) continue;
			let last: LiveSteeredEntry | undefined;
			adopted = true;
			for (const message of pending) {
				if (!taken.includes(message)) continue;
				last = { message, delivery };
				this.#liveSteered.push(last);
			}
			if (kept.length === 0) {
				// The delivery record goes away; keep its context withdrawable with the adopted batch.
				if (last && delivery.additional.length > 0) last.additional = delivery.additional;
				this.#queuedMessageDeliveries.delete(delivery);
			} else {
				delivery.messages = kept;
				delivery.next = 0;
			}
		}
		// The adopted messages move into #liveSteered, which queue snapshots
		// (peekLiveSteeredMessages) count as still pending; listeners must hear
		// about the swap or their queue view goes stale for the rest of the turn.
		if (adopted) this.#emitQueueChanged();
	}

	/**
	 * Take back dequeued input the transcript has not recorded yet, ahead of an abort (Esc restores it to the editor):
	 * steering live steering took for the in-flight response, then each batch dequeued for the next model call, oldest
	 * first. The run then neither records it (or the context prepared for it) nor requeues it, and drops it from any
	 * request or live claim it has not written yet, also when no abort follows. Input already written (a live claim the
	 * provider has not declined, or a request that went to the stream function) may reach the model, so it stays with
	 * its run: the run records it once, whether the provider accepts it or the run is aborted or refused first.
	 * A filtered withdrawal (`matches`) takes back only matching input the run's reader has not been handed yet.
	 */
	withdrawUndeliveredQueuedMessages(matches?: (message: AgentMessage) => boolean): {
		steering: AgentMessage[];
		followUp: AgentMessage[];
	} {
		const withdrawn: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
		const shouldWithdraw = (message: AgentMessage): boolean =>
			!matches || (!this.hasEmittedRunInput(message) && matches(message));
		let keptLive: LiveSteeredEntry[] | undefined;
		for (let i = 0; i < this.#liveSteered.length; i++) {
			const entry = this.#liveSteered[i];
			const { message, additional, delivery } = entry;
			if (!shouldWithdraw(message)) {
				keptLive?.push(entry);
				continue;
			}
			if (entry.written) {
				entry.kept = true;
				keptLive?.push(entry);
				continue;
			}
			keptLive ??= this.#liveSteered.slice(0, i);
			withdrawn.steering.push(message);
			this.#suppressRunMessages(delivery.controller, [message]);
			if (additional?.length) {
				// The extra context is attached to the last adopted entry of its delivery.
				const survivor = keptLive.findLast(other => other.delivery === delivery);
				if (survivor) survivor.additional = additional;
				else this.#suppressRunMessages(delivery.controller, additional);
			}
		}
		if (keptLive) this.#liveSteered = keptLive;
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.replaced) continue;
			if (delivery.written) {
				if (delivery.messages.slice(delivery.next).some(shouldWithdraw)) delivery.kept = true;
				continue;
			}
			const messages = withdrawn[delivery.queue];
			const start = messages.length;
			let kept: AgentMessage[] | undefined;
			for (let i = delivery.next; i < delivery.messages.length; i++) {
				const message = delivery.messages[i];
				if (shouldWithdraw(message)) {
					kept ??= delivery.messages.slice(delivery.next, i);
					messages.push(message);
				} else kept?.push(message);
			}
			if (!kept) continue;
			this.#suppressRunMessages(delivery.controller, messages, start);
			if (kept.length > 0) {
				delivery.messages = kept;
				delivery.next = 0;
			} else {
				if (!matches || delivery.next === 0) this.#suppressRunMessages(delivery.controller, delivery.additional);
				this.#queuedMessageDeliveries.delete(delivery);
			}
		}
		if (withdrawn.steering.length > 0 || withdrawn.followUp.length > 0) {
			this.queuedMessageGate?.release([...withdrawn.steering, ...withdrawn.followUp]);
		}
		if (withdrawn.steering.length > 0 || withdrawn.followUp.length > 0) this.#emitQueueChanged();
		return withdrawn;
	}

	/** Omit records the host has withdrawn from this run's transcript events. */
	suppressCurrentRunMessages(messages: readonly AgentMessage[]): void {
		this.#suppressRunMessages(this.#abortController, messages);
	}

	/** Whether a queued delivery record has been emitted but not yet appended. */
	hasEmittedRunInput(message: AgentMessage): boolean {
		const state = this.#queuedInputEmissions?.emitted.get(message);
		return state !== undefined && state !== false;
	}

	#suppressRunMessages(controller: AbortController | undefined, messages: readonly AgentMessage[], start = 0): void {
		if (!controller || start === messages.length) return;
		let withdrawn = this.#withdrawnMessages.get(controller);
		if (!withdrawn) {
			withdrawn = new WeakSet();
			this.#withdrawnMessages.set(controller, withdrawn);
		}
		const inputs = this.#queuedInputEmissions;
		for (let i = start; i < messages.length; i++) {
			const message = messages[i];
			withdrawn.add(message);
			const replacement = inputs?.controller === controller ? inputs.emitted.get(message) : undefined;
			if (replacement && replacement !== true) {
				for (const companion of replacement) withdrawn.add(companion);
			}
		}
	}

	/** Steering live steering took for the streaming response; the transcript records it once
	 *  that response (or its tool batch) ends, which is when the model switches to it. */
	peekLiveSteeredMessages(): AgentMessage[] {
		return this.#liveSteered.map(entry => entry.message);
	}

	setProviderResponseInterceptor(fn: SimpleStreamOptions["onResponse"] | undefined): void {
		this.#onResponse = fn;
	}

	setRawSseEventInterceptor(fn: SimpleStreamOptions["onSseEvent"] | undefined): void {
		this.#onSseEvent = fn;
	}

	setAssistantMessageEventInterceptor(
		fn: ((message: AssistantMessage, event: AssistantMessageEvent) => void) | undefined,
	): void {
		this.#onAssistantMessageEvent = fn;
	}

	setOnBeforeYield(fn: (() => Promise<void> | void) | undefined): void {
		this.#onBeforeYield = fn;
	}
	setOnTurnEnd(
		fn:
			| ((messages: AgentMessage[], signal?: AbortSignal, context?: AgentTurnEndContext) => Promise<void> | void)
			| undefined,
	): void {
		this.#onTurnEnd = fn;
	}

	/** Called with the ordinary system prompt after context sync, before provider preparation. */
	setOnModelCallSystemPrompt(fn: ((systemPrompt: string[]) => void) | undefined): void {
		this.#onModelCallSystemPrompt = fn;
	}

	setCapturePreparedModelCall(fn: ((draft: PreparedModelCall) => (() => void) | undefined) | undefined): void {
		this.#capturePreparedModelCall = fn;
	}

	/** Called as each model request is handed to the stream function, before its send admission. */
	setOnModelCallHandoff(fn: (() => void) | undefined): void {
		this.#onModelCallHandoff = fn;
	}

	/**
	 * Install or replace the host pre-model-call gate; pass `undefined` to
	 * remove it. Gates are consulted at each model call: one installed while
	 * a run is in flight stops that run's next call, and one removed no longer
	 * applies to it. Each call passes the gate the request's route and whether
	 * it opens a new turn ({@link AgentModelCall}).
	 */
	setBeforeModelCall(fn: AgentBeforeModelCall | undefined): void {
		this.#beforeModelCall = fn;
	}

	/**
	 * Add a pre-model callback without replacing callbacks owned by the host.
	 * Returns a disposer that removes only this callback. Like
	 * {@link setBeforeModelCall}, it is consulted at each model call, a run
	 * already in flight included. The host gate runs first, then each added
	 * gate in the order added, each with the same call; the first stop wins.
	 */
	addBeforeModelCall(fn: AgentBeforeModelCall): () => void {
		this.#additionalBeforeModelCalls.add(fn);
		return () => {
			this.#additionalBeforeModelCalls.delete(fn);
		};
	}

	/**
	 * Install or replace the hook that chooses the route serving each run ({@link AgentRouteHook}), and the host's
	 * step that follows a route change ({@link AgentRouteChange}); `undefined` removes both. Sampled when a run starts.
	 */
	setRouteHook(hook: AgentRouteHook | undefined, onRouteChange?: AgentRouteChange): void {
		this.#routeHook = hook;
		this.#onRouteChange = hook ? onRouteChange : undefined;
	}

	/**
	 * The stop the last run ended with when its route hook let no request go out ({@link AgentRouteStop}), until
	 * the next run starts; undefined after a run that sent its requests.
	 */
	get lastRunStop(): AgentRouteStop | undefined {
		return this.#lastRunStop;
	}

	/**
	 * The run's route ({@link AgentLoopConfig.chooseRoute}). A route other than the run's is installed here for the
	 * run (its model, with the tokenizer and context window {@link setModel} fits, and its effort, with reasoning on
	 * or off as the choice says), the host then follows it ({@link AgentRouteChange}), and the loop gets the agent's
	 * messages, which are then the history rebuilt for the route. The loop asks before it emits anything, so those
	 * messages are the run's starting history and stay this agent's copy of the loop's context: the run's messages
	 * join both as their events arrive. The same route keeps the run's effort unless the choice names one. The route
	 * installed is `run`'s for the rest of the run: a model the host writes while it follows the switch is not.
	 *
	 * A run that resumes a tail of unpaired tool calls runs them on the new route too: when the rebuilt history no
	 * longer ends in that tail (a compaction for the route folded it in), the tail goes back at its end, in the
	 * agent's copy and so in the loop's.
	 *
	 * A hook that answers at once with the run's own route is read in the same step: the run then takes no
	 * asynchronous step before its first request, as without a hook.
	 */
	#chooseRunRoute(
		hook: AgentRouteHook,
		run: AgentRunState,
		signal: AbortSignal,
	): AgentRunRoute | Promise<AgentRunRoute> {
		const from = run.model;
		const previousThinkingLevel = this.#state.thinkingLevel;
		const previousDisableReasoning = this.#state.disableReasoning === true;
		const take = (choice: AgentRouteChoice): AgentRunRoute | Promise<AgentRunRoute> => {
			if (!("model" in choice)) return choice;
			if (signal.aborted) return {};
			if ("thinkingLevel" in choice) {
				this.setThinkingLevel(choice.thinkingLevel);
				this.setDisableReasoning(choice.disableReasoning === true);
			}
			if (choice.model === from) return {};
			return this.#installRunRoute(choice.model, run, signal, previousThinkingLevel, previousDisableReasoning);
		};
		const choice = hook({ model: from, signal });
		return isPromise(choice) ? choice.then(take) : take(choice);
	}

	/** Installs `to`, a route other than `run`'s, for the run, and has the host follow it ({@link #chooseRunRoute}). */
	async #installRunRoute(
		to: Model,
		run: AgentRunState,
		signal: AbortSignal,
		previousThinkingLevel: Effort | undefined,
		previousDisableReasoning: boolean,
	): Promise<AgentRunRoute> {
		const from = run.model;
		const resumedTail = unpairedToolCallTail(this.#state.messages);
		this.setModel(to);
		const installed = this.#state.model ?? to;
		run.model = installed;
		const stop = await this.#onRouteChange?.({
			from,
			to: installed,
			signal,
			previousThinkingLevel,
			previousDisableReasoning,
		});
		// Reconciliation and its event delivery can suspend. A cancelled choice never admits a route.
		if (signal.aborted) {
			run.model = from;
			if (this.#state.model === installed) {
				this.setModel(from);
				this.setThinkingLevel(previousThinkingLevel);
				this.setDisableReasoning(previousDisableReasoning);
			}
			return {};
		}
		if (resumedTail && !unpairedToolCallTail(this.#state.messages)) this.#state.messages.push(resumedTail);
		if (stop) return { blocked: stop };
		return { history: this.#state.messages.slice() };
	}

	/**
	 * The run options that follow the model a run serves on: its model and effort, the sampling and service tier the
	 * host set for it, the prompt cache key, the Kimi request format, the websocket preference, the dialect, the
	 * intent and description options and append-only context. A run reads them when it starts and again, all of
	 * them, once its route hook installs another route ({@link #chooseRunRoute}), so no option of the old route
	 * goes out with the new one's requests.
	 */
	#modelRunOptions(
		model: Model,
		reasoning: AgentLoopConfig["reasoning"],
	): Pick<
		AgentLoopConfig,
		| "model"
		| "reasoning"
		| "disableReasoning"
		| "temperature"
		| "topP"
		| "topK"
		| "minP"
		| "presencePenalty"
		| "repetitionPenalty"
		| "serviceTier"
		| "hideThinkingSummary"
		| "promptCacheKey"
		| "thinkingBudgets"
		| "kimiApiFormat"
		| "preferWebsockets"
		| "intentTracing"
		| "pruneToolDescriptions"
		| "dialect"
		| "appendOnlyContext"
	> {
		return {
			model,
			reasoning,
			disableReasoning: this.#state.disableReasoning,
			temperature: this.#temperature,
			topP: this.#topP,
			topK: this.#topK,
			minP: this.#minP,
			presencePenalty: this.#presencePenalty,
			repetitionPenalty: this.#repetitionPenalty,
			serviceTier: this.#serviceTier,
			hideThinkingSummary: this.#hideThinkingSummary,
			promptCacheKey: this.#promptCacheKey,
			thinkingBudgets: this.#thinkingBudgets,
			kimiApiFormat: this.#requestKimiApiFormat(),
			preferWebsockets: this.#preferWebsockets,
			intentTracing: this.#intentTracing,
			pruneToolDescriptions: this.#pruneToolDescriptions,
			dialect: this.#dialect,
			appendOnlyContext: this.#appendOnlyContext,
		};
	}

	/**
	 * Provide a source of non-interrupting "aside" messages (e.g. background-job
	 * completions, late LSP diagnostics) drained at each step boundary. Never
	 * aborts foreground tools; an interruptible `wait` may end early through the
	 * peek hooks. See `AgentLoopConfig.getAsideMessages`.
	 */
	setAsideMessageProvider(
		fn: ((boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>) | undefined,
	): void {
		this.#asideMessageProvider = fn;
	}

	/**
	 * Provide the messages each model call must carry that its context lacks; they join the inputs of the turn the
	 * call opens. See `AgentLoopConfig.getMissingContextMessages`.
	 */
	setMissingContextMessageProvider(fn: AgentLoopConfig["getMissingContextMessages"]): void {
		this.#missingContextMessageProvider = fn;
	}

	emitExternalEvent(event: AgentEvent) {
		switch (event.type) {
			case "message_start":
			case "message_update":
				this.#state.streamMessage = event.message;
				break;
			case "message_end":
				this.#state.streamMessage = null;
				this.appendMessage(event.message);
				break;
			case "tool_execution_start":
				this.#state.pendingToolCalls.add(event.toolCallId);
				break;
			case "tool_execution_end":
				this.#state.pendingToolCalls.delete(event.toolCallId);
				break;
		}

		this.#emit(event);
	}

	// State mutators
	setSystemPrompt(v: string[] | string) {
		this.#state.systemPrompt = typeof v === "string" ? [v] : v;
	}

	/**
	 * Installs `model` as the agent's model: a run's route hook installs the route it chose ({@link #chooseRunRoute}),
	 * and a host its route choice between runs. A run in flight keeps its route: every request of the run goes to the
	 * model it started on or its hook installed, whatever this writes meanwhile.
	 */
	setModel(model: Model) {
		// Sessions may start with no model selected (`initialState.model: undefined`).
		const resolved = this.#modelResolver && model ? this.#modelResolver(model) : model;
		this.#state.model = resolved;
		this.#syncTokenizer(resolved);
	}

	/**
	 * Refits the agent's model with `model`, newer metadata of the same route (a context window a setting or a probe
	 * changed), adopted through the model resolver as {@link setModel} adopts a model; a run in flight on that route goes
	 * on with it. Returns false, and changes nothing, when `model` or the model the resolver makes of it is another
	 * route, or the agent holds no model: a refit never changes the route, the agent's or a run's.
	 */
	refitModel(model: Model): boolean {
		const current = this.#state.model;
		if (!current || !isSameRoute(current, model)) return false;
		const refitted = this.#modelResolver ? this.#modelResolver(model) : model;
		if (!isSameRoute(current, refitted)) return false;
		this.#state.model = refitted;
		this.#syncTokenizer(refitted);
		const run = this.#run;
		if (run && isSameRoute(run.model, refitted)) run.model = refitted;
		return true;
	}

	/**
	 * Ends the run in flight at the turn that is ending, before another model call
	 * ({@link AgentLoopConfig.endsRunAfterTurn}): a host that hands off to another model at that boundary goes on in a
	 * new run, whose route hook chooses again. Called from the {@link setOnTurnEnd} callback or from a tool call of
	 * that turn. Returns whether a run was in flight; with none it does nothing.
	 */
	endRunAfterTurn(): boolean {
		const run = this.#run;
		if (!run) return false;
		run.endsAfterTurn = true;
		return true;
	}

	/**
	 * Route every model this agent adopts through `resolver` (e.g. to fit a
	 * shared catalog row to this agent's own settings) from now on, and refit the
	 * current one with it ({@link refitModel}): a resolver that would move the
	 * current model to another route (another upstream) leaves it, and a run in
	 * flight, on its route; the next model the agent adopts takes the resolver's.
	 * `undefined` adopts models as given from now on.
	 */
	setModelResolver(resolver: ((model: Model) => Model) | undefined): void {
		this.#modelResolver = resolver;
		if (resolver && this.#state.model) this.refitModel(this.#state.model);
	}

	setThinkingLevel(l: Effort | undefined) {
		this.#state.thinkingLevel = l;
	}

	setDisableReasoning(disabled: boolean) {
		this.#state.disableReasoning = disabled;
	}

	setSteeringMode(mode: "all" | "one-at-a-time") {
		this.#steeringMode = mode;
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.#steeringMode;
	}

	setFollowUpMode(mode: "all" | "one-at-a-time") {
		this.#followUpMode = mode;
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.#followUpMode;
	}

	setInterruptMode(mode: "immediate" | "wait") {
		this.#interruptMode = mode;
	}

	getInterruptMode(): "immediate" | "wait" {
		return this.#interruptMode;
	}

	setTools(t: AgentTool<any>[]) {
		this.#state.tools = t;
	}

	/** Set the inactive tools that may become active later ({@link AgentContext.standbyTools}). */
	setStandbyTools(tools: AgentTool[]) {
		this.#standbyTools = tools;
	}

	replaceMessages(ms: AgentMessage[]) {
		const previous = this.#state.messages;
		// New array assignment is intentional: caller-owned `ms` may be mutated
		// after handoff; snapshot it so external mutations cannot leak in.
		const next = ms.slice();
		this.#state.messages = next;
		// A message the new history drops (a compaction's summarized turns) can
		// outlive it as a session entry whose body moved to a store; the
		// tokenizer's memo must not keep its count for the session's life.
		// The old messages the new history starts with are kept; when they are
		// all of the old history (an append), nothing was dropped.
		const shared = Math.min(previous.length, next.length);
		let prefix = 0;
		while (prefix < shared && previous[prefix] === next[prefix]) prefix++;
		if (prefix === previous.length) return;
		const kept = new Set(next);
		for (let index = prefix; index < previous.length; index++) {
			const message = previous[index];
			if (!kept.has(message)) this.#tokenizer.forget(message);
		}
	}

	/** Signal after a queue transition has settled its pending, claim, and
	 *  delivery state, so AgentSession's `queue_update` coalescing observes
	 *  a consistent snapshot across enqueue, preparation, delivery, and restore. */
	#emitQueueChanged(): void {
		for (const listener of this.#queueListeners) {
			try {
				listener();
			} catch (err) {
				logger.warn("Agent queue listener threw", {
					error: err,
				});
			}
		}
	}

	/** Report a safe-boundary park/resume transition; a throwing observer never disrupts the loop. */
	#emitPauseChanged(paused: boolean): void {
		for (const listener of this.#pauseListeners) {
			try {
				listener(paused);
			} catch (err) {
				logger.warn("Agent pause listener threw", {
					error: err,
				});
			}
		}
	}

	replaceQueues(
		steering: AgentMessage[],
		followUp: AgentMessage[],
		/** @internal */ scope: "all" | "pending" = "all",
	) {
		this.#steeringQueue = steering.slice();
		this.#followUpQueue = followUp.slice();
		for (const message of steering) this.#queueOrder("steering", message);
		for (const message of followUp) this.#queueOrder("followUp", message);
		this.#cancelQueuedMessagePreparation("steering", false, scope);
		this.#cancelQueuedMessagePreparation("followUp", false, scope);
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	/**
	 * Replace one pending queue without changing the other queue.
	 *
	 * Cancels a live claimed prefix so it cannot commit removed input or deliver surviving input twice. The default also
	 * replaces committed delivery in this lane; its accepted requests remain history, its unaccepted requests do not.
	 */
	replaceQueue(
		queue: "steering" | "followUp",
		messages: readonly AgentMessage[],
		/** @internal */ scope: "all" | "pending" = "all",
	): void {
		if (queue === "steering") {
			this.#steeringQueue = messages.slice();
			for (const message of messages) this.#queueOrder("steering", message);
			this.#cancelQueuedMessagePreparation("steering", false, scope);
			this.#notifySteeringWaiters();
		} else {
			this.#followUpQueue = messages.slice();
			for (const message of messages) this.#queueOrder("followUp", message);
			this.#cancelQueuedMessagePreparation("followUp", false, scope);
		}
		this.#emitQueueChanged();
	}

	/** Remove pending records by identity, without disturbing deliveries a run already owns. */
	removePendingQueuedMessages(removed: ReadonlySet<AgentMessage>): void {
		let changed = false;
		for (const queue of ["steering", "followUp"] as const) {
			const pending = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
			const claim = this.#queuedMessageClaims[queue];
			const cancelClaim = claim?.messages.some(message => removed.has(message)) ?? false;
			if (!cancelClaim && !pending.some(message => removed.has(message))) continue;
			const remaining = pending.filter(message => !removed.has(message));
			if (cancelClaim && claim) {
				remaining.unshift(...claim.messages.filter(message => !removed.has(message)));
				if (remaining.length > 0) (this.#retryQueuedMessageClaims ??= {})[queue] = claim;
			}
			if (queue === "steering") this.#steeringQueue = remaining;
			else this.#followUpQueue = remaining;
			if (cancelClaim) this.#cancelQueuedMessageClaim(queue);
			if (queue === "steering") this.#notifySteeringWaiters();
			changed = true;
		}
		if (changed) this.#emitQueueChanged();
	}

	/**
	 * Install `followUp` as the pending follow-up queue (same claim handling as
	 * {@link replaceQueue}) and append `promoted` to the steering queue, then notify
	 * queue listeners once. A live steering claim is left alone. Listeners never
	 * observe the moved messages in both queues or in neither.
	 */
	moveFollowUpsToSteering(
		followUp: readonly AgentMessage[],
		promoted: readonly AgentMessage[],
		/** @internal */ scope: "all" | "pending" = "all",
	): void {
		this.#followUpQueue = followUp.slice();
		for (const message of followUp) this.#queueOrder("followUp", message);
		this.#cancelQueuedMessagePreparation("followUp", false, scope);
		for (const message of promoted) this.#queueOrder("steering", message);
		this.#steeringQueue.push(...promoted);
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	appendMessage(m: AgentMessage) {
		this.#state.messages.push(m);
		if (this.#settleQueuedDelivery(m)) this.#emitQueueChanged();
	}

	/** Retire a delivery; only live steering needs to notify queue listeners. */
	#settleQueuedDelivery(m: AgentMessage): boolean {
		const live = this.#liveSteered.findIndex(entry => entry.message === m);
		if (live >= 0) {
			this.#liveSteered.splice(live, 1);
			return true;
		}
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.messages[delivery.next] !== m) continue;
			if (++delivery.next === delivery.messages.length) this.#queuedMessageDeliveries.delete(delivery);
			// It stops showing as on its way ({@link peekDeliveringMessages}) now that it is recorded.
			this.#emitQueueChanged();
			break;
		}
		return false;
	}

	/** Retire only originals that won't get an append event, even behind still-pending originals. */
	#omitQueuedDeliveries(omitted: ReadonlySet<AgentMessage>): boolean {
		const live = this.#liveSteered;
		let kept = 0;
		for (const entry of live) {
			if (!omitted.has(entry.message)) {
				live[kept++] = entry;
			} else if (entry.additional) {
				// The last entry held the delivery's extra context. Move it to the last survivor.
				const last = live[kept - 1];
				if (last?.delivery === entry.delivery) last.additional = entry.additional;
			}
		}
		const changed = live.length !== kept;
		live.length = kept;
		for (const delivery of this.#queuedMessageDeliveries) {
			const { messages, next } = delivery;
			let end = next;
			for (let index = next; index < messages.length; index++) {
				const message = messages[index];
				if (!omitted.has(message)) messages[end++] = message;
			}
			messages.length = end;
			if (end === next) this.#queuedMessageDeliveries.delete(delivery);
		}
		return changed;
	}

	popMessage(): AgentMessage | undefined {
		const removed = this.#state.messages.pop();
		if (removed && this.#state.streamMessage === removed) {
			this.#state.streamMessage = null;
		}
		return removed;
	}

	/**
	 * Queue a steering message or group to interrupt the agent mid-run.
	 * Delivered after current tool execution, skips remaining tools.
	 * Queue listeners see the entire group at once.
	 */
	steer(input: AgentMessage | readonly AgentMessage[]): void {
		if ("role" in input) {
			this.#queueOrder("steering", input);
			this.#steeringQueue.push(input);
		} else {
			if (input.length === 0) return;
			for (const message of input) {
				this.#queueOrder("steering", message);
				this.#steeringQueue.push(message);
			}
		}
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	/**
	 * Move the given pending steering messages (by identity) ahead of the rest,
	 * keeping both groups' relative order, so one-at-a-time delivery takes them
	 * first. Messages no longer pending, including a claimed batch already
	 * being delivered, are ignored. Input put back after an abort keeps this order.
	 */
	prioritizeSteering(messages: readonly AgentMessage[]): void {
		const wanted = new Set(messages);
		const front = this.#steeringQueue.filter(message => wanted.has(message));
		if (front.every((message, index) => this.#steeringQueue[index] === message)) return;
		const orders = this.#steeringQueue.map(message => this.#queueOrder("steering", message)).sort((a, b) => a - b);
		this.#steeringQueue = [...front, ...this.#steeringQueue.filter(message => !wanted.has(message))];
		for (const [index, message] of this.#steeringQueue.entries()) {
			this.#queuePlaces.set(message, { queue: "steering", order: orders[index] });
		}
		this.#emitQueueChanged();
	}

	/**
	 * Queue a follow-up message or group to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Queue listeners see the entire group at once.
	 */
	followUp(input: AgentMessage | readonly AgentMessage[]): void {
		if ("role" in input) {
			this.#queueOrder("followUp", input);
			this.#followUpQueue.push(input);
		} else {
			if (input.length === 0) return;
			for (const message of input) {
				this.#queueOrder("followUp", message);
				this.#followUpQueue.push(message);
			}
		}
		this.#emitQueueChanged();
	}

	/** The order `message` entered `queue` in ({@link #queuePlaces}); entering it now when it was last in another queue. */
	#queueOrder(queue: QueuedMessageQueue, message: AgentMessage): number {
		const place = this.#queuePlaces.get(message);
		if (place?.queue === queue) return place.order;
		const order = ++this.#queuePlaceNext;
		this.#queuePlaces.set(message, { queue, order });
		return order;
	}

	/**
	 * Put `messages`, taken from `queue` and not recorded, back where they were: each after the last message still
	 * queued there that entered the queue before it, so it keeps its place around input that stayed queued (a held
	 * companion skipped by a dequeue) or was queued since.
	 */
	#requeue(queue: QueuedMessageQueue, messages: readonly AgentMessage[]): void {
		const lane = queue === "steering" ? [...this.#steeringQueue] : [...this.#followUpQueue];
		for (const message of messages) {
			const order = this.#queueOrder(queue, message);
			let index = 0;
			for (let i = lane.length - 1; i >= 0; i--) {
				if (this.#queueOrder(queue, lane[i]) < order) {
					index = i + 1;
					break;
				}
			}
			lane.splice(index, 0, message);
		}
		if (queue === "steering") {
			this.#steeringQueue = lane;
			this.#notifySteeringWaiters();
		} else {
			this.#followUpQueue = lane;
		}
	}

	clearSteeringQueue() {
		this.#steeringQueue = [];
		this.#cancelQueuedMessagePreparation("steering");
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	clearFollowUpQueue() {
		this.#followUpQueue = [];
		this.#cancelQueuedMessagePreparation("followUp");
		this.#emitQueueChanged();
	}

	/**
	 * Drop tool-directive state retained across a gate-stopped run: the
	 * deferred hard choice and the soft-requirement lifecycle.
	 */
	clearDeferredToolDirectives() {
		this.#deferredToolChoice = undefined;
		this.#softToolRequirementState = { escalations: 0 };
	}

	/**
	 * The hard tool choice the latest turn's request went out with: a queued or deferred directive, or the prompt's
	 * `toolChoice`. `undefined` for the model's default and for a soft requirement, whose own state outlives the run.
	 * A retry of a turn that ended with nothing to keep sends it again (`continue(signal, { toolChoice })`).
	 */
	get lastTurnToolChoice(): ToolChoice | undefined {
		return this.#lastTurnToolChoice;
	}

	clearAllQueues() {
		this.#steeringQueue = [];
		this.#followUpQueue = [];
		this.#liveSteered = [];
		this.#heldCompanions.clear();
		this.#companionEvents.clear();
		this.#cancelQueuedMessagePreparation("steering");
		this.#cancelQueuedMessagePreparation("followUp");
		this.#notifySteeringWaiters();
		this.clearDeferredToolDirectives();
		this.#emitQueueChanged();
	}

	hasQueuedMessages(): boolean {
		return (
			this.#steeringQueue.length > 0 ||
			this.#followUpQueue.length > 0 ||
			this.#queuedMessageClaims.steering !== undefined ||
			this.#queuedMessageClaims.followUp !== undefined
		);
	}

	/**
	 * Whether `continue()` would deliver queued input: a queued message no refused request withheld, or a batch being
	 * prepared. {@link hasQueuedMessages} also counts withheld input, which stays queued until a later explicit request
	 * releases it ({@link releaseWithheldQueuedMessages}).
	 */
	hasDeliverableQueuedMessages(): boolean {
		return (
			this.#hasDeliverable(this.#steeringQueue) ||
			this.#hasDeliverable(this.#followUpQueue) ||
			this.#queuedMessageClaims.steering !== undefined ||
			this.#queuedMessageClaims.followUp !== undefined ||
			[...this.#steeringQueue, ...this.#followUpQueue].some(message => this.#heldCompanions.has(message))
		);
	}

	/**
	 * Make the queued input refused requests touched deliverable again, in queue order: what was withheld under refusal
	 * `generation` or an earlier one ({@link refusalGeneration}), all of it when omitted. The host calls this for the
	 * explicit input of the request about to go out: the next dequeue takes the released input after its own batch, the
	 * transcript records it once that request is accepted ({@link onInputSent}), and a run that took it and ends before
	 * that withholds it again under the generation it was withheld under. Input a later refusal withheld stays withheld.
	 * Returns the queued messages it released, in queue order, each with the generation it was withheld under, so a host
	 * whose request stops before any run takes the queue can withhold exactly those again ({@link withholdQueuedMessages}).
	 */
	releaseWithheldQueuedMessages(generation = Number.POSITIVE_INFINITY): Map<AgentMessage, number> {
		return this.#releaseWithheldQueuedMessages(generation, false);
	}

	/** @internal Releases exact aggregate session generations; public refusal counts remain on the agent scale. */
	releaseSessionQueuedMessages(generation: number): Map<AgentMessage, number> {
		return this.#releaseWithheldQueuedMessages(generation, true);
	}

	#releaseWithheldQueuedMessages(generation: number, session: boolean): Map<AgentMessage, number> {
		const released = new Map<AgentMessage, number>();
		if (!this.#anyWithheld) return released;
		for (const message of [...this.peekSteeringQueue(), ...this.peekFollowUpQueue()]) {
			const held = this.#withheldMessages.get(message);
			if (held === undefined) continue;
			const heldUnder = session ? (held.session ?? held.agent) : held.agent;
			if (!(heldUnder <= generation)) continue;
			released.set(message, heldUnder);
			this.#heldCompanions.set(message, held);
			this.#withheldMessages.delete(message);
		}
		if (generation === Number.POSITIVE_INFINITY) {
			this.#anyWithheld = false;
			this.#withheldMessages = new WeakMap();
		}
		if (released.size === 0) return released;
		this.#withheldReleases++;
		this.#notifySteeringWaiters();
		return released;
	}

	/**
	 * Withhold queued `messages` in the same custody a refused request puts the input it touched in, under refusal
	 * `generation` (by default the latest, {@link refusalGeneration}): no automatic dequeue takes them until a later
	 * explicit request releases that generation ({@link releaseWithheldQueuedMessages}). It exists for input no refusal
	 * touched that still must not go out automatically, such as what the agent or an extension queued itself before a
	 * run was refused. Messages not in a queue are ignored, and a message already withheld keeps its earlier generation.
	 */
	withholdQueuedMessages(messages: Iterable<AgentMessage>, generation = this.#refusalGeneration): void {
		this.#withholdQueuedMessages(messages, this.#agentHold(generation));
	}

	/** @internal Withholds on the session's exact aggregate scale, without changing public agent refusal counts. */
	withholdSessionQueuedMessages(messages: Iterable<AgentMessage>, generation: number): void {
		this.#withholdQueuedMessages(messages, {
			agent: this.queuedMessageCustody?.toAgent(generation) ?? generation,
			session: generation,
		});
	}

	#withholdQueuedMessages(messages: Iterable<AgentMessage>, generation: QueuedMessageHold): void {
		const queued = new Set([...this.#steeringQueue, ...this.#followUpQueue]);
		this.#withhold(
			Array.from(messages).filter(message => queued.has(message)),
			generation,
		);
	}

	/**
	 * How many refusals this agent has accepted, each counted where it captures the queued input it touches: a run's
	 * refusal, or a refusal of a dequeue before any run. Withheld input records the generation it was withheld under
	 * ({@link withholdQueuedMessages}), so a release can stop at the refusals its request came after.
	 */
	get refusalGeneration(): number {
		return this.#refusalGeneration;
	}

	/**
	 * @internal The release epoch of queued input: how many times a later explicit request released what refused
	 * requests withheld ({@link releaseWithheldQueuedMessages}). A host's hold on queued delivery belongs to the epoch it
	 * was taken in; a newer release owns the queue.
	 */
	get queuedMessageReleaseEpoch(): number {
		return this.#withheldReleases;
	}

	#agentHold(generation: number): QueuedMessageHold {
		return { agent: generation, session: this.queuedMessageCustody?.toSession(generation) };
	}

	#withhold(messages: Iterable<AgentMessage>, generation: QueuedMessageHold): void {
		for (const message of messages) {
			const withheld = this.#withheldMessages.get(message);
			if (
				withheld === undefined ||
				(generation.session ?? generation.agent) < (withheld.session ?? withheld.agent)
			) {
				this.#withheldMessages.set(message, generation);
			}
			this.#anyWithheld = true;
			this.#forgetHeldCompanion(message);
		}
	}

	#forgetHeldCompanion(message: AgentMessage): void {
		this.#heldCompanions.delete(message);
		this.#companionEvents.delete(message);
	}

	/**
	 * Whether queued held companions join the batch being dequeued ({@link #heldCompanions}): some wait, and the dequeue
	 * is not a live take into the response that streams now, whose frames carry only plain queued input; they wait for
	 * the next request instead.
	 */
	#companionsJoinDequeue(live: boolean): boolean {
		if (live || this.#heldCompanions.size === 0) return false;
		return [...this.#steeringQueue, ...this.#followUpQueue].some(message => this.#heldCompanions.has(message));
	}

	/**
	 * Take every held companion still queued out of its queue, for the batch being dequeued; returns each with the queue
	 * it came from.
	 */
	#takeHeldCompanions(): Map<AgentMessage, QueuedMessageQueue> {
		const lanes = new Map<AgentMessage, QueuedMessageQueue>();
		if (this.#heldCompanions.size === 0) return lanes;
		for (const message of this.#steeringQueue) if (this.#heldCompanions.has(message)) lanes.set(message, "steering");
		for (const message of this.#followUpQueue) if (this.#heldCompanions.has(message)) lanes.set(message, "followUp");
		if (lanes.size === 0) return lanes;
		this.#steeringQueue = this.#steeringQueue.filter(message => !lanes.has(message));
		this.#followUpQueue = this.#followUpQueue.filter(message => !lanes.has(message));
		return lanes;
	}

	/**
	 * Whether `message` is held input a request carries ({@link #heldCompanions}, or a host's held addition to a batch or
	 * prompt marked under {@link HELD_ADDITION}): the transcript records it only once that request is accepted.
	 */
	#isHeldInput(message: AgentMessage): boolean {
		return this.#heldCompanions.has(message) || HELD_ADDITION in message;
	}

	/**
	 * A request carrying `messages` was accepted: held input among them is carried, so the transcript records it now,
	 * with the events its request held back.
	 */
	#acceptInput(messages: readonly AgentMessage[]): void {
		for (const message of messages) this.#acceptedInput.add(message);
		if (this.#pendingInputEvents.some(event => "message" in event && this.#acceptedInput.has(event.message))) {
			this.#settleInputEvents("accepted");
		}
		for (const message of messages) {
			const companion = this.#heldCompanions.delete(message);
			if (!companion && !(HELD_ADDITION in message)) continue;
			Reflect.deleteProperty(message, HELD_ADDITION);
			const events = this.#companionEvents.get(message);
			this.#companionEvents.delete(message);
			for (const event of events ?? []) {
				if (event.type === "message_end") this.appendMessage(event.message);
				this.#emit(event);
			}
		}
		this.onInputSent?.(messages);
	}

	/**
	 * Records the input events held back for the request being sent ({@link #pendingInputEvents}), in order, by how that
	 * request ended. Accepted, or ended by a stop or a failure, ordinary input is recorded. Full-replaced input records
	 * only after acceptance. Refused or aborted queued input stays unrecorded for restoration; context prepared for that
	 * input leaves with it. A refusal also drops content derived for its turn, while an abort records that content.
	 * Input a withdrawal took back ({@link withdrawUndeliveredQueuedMessages}) is never recorded: a listener this settle
	 * emits to may withdraw, and that hands back the input of an unwritten request still among these events.
	 */
	#settleInputEvents(outcome: "accepted" | "ended" | "refused" | "aborted"): void {
		const events = this.#pendingInputEvents;
		this.#pendingInputEvents = [];
		const run = this.#abortController;
		const unaccepted = outcome === "refused" || outcome === "aborted";
		const returned = new Map<(messages: AgentMessage[], refused: boolean) => void, Set<AgentMessage>>();
		for (const event of events) {
			if (event.type !== "message_start" && event.type !== "message_end") continue;
			const message = event.message;
			if (run && this.#withdrawnMessages.get(run)?.has(message)) continue;
			if (!this.#acceptedInput.has(message) && this.#isReplacedQueuedMessage(message)) {
				this.#droppedInput.add(message);
				continue;
			}
			if (unaccepted && !this.#acceptedInput.has(message)) {
				if (UNACCEPTED_RETURN in message) {
					const giveBack = (message as unknown as Record<symbol, unknown>)[UNACCEPTED_RETURN] as (
						messages: AgentMessage[],
						refused: boolean,
					) => void;
					const messages = returned.get(giveBack) ?? new Set();
					messages.add(message);
					returned.set(giveBack, messages);
					this.#droppedInput.add(message);
					continue;
				}
				if (this.#isUndeliveredQueuedMessage(message) || (outcome === "refused" && DERIVED_INPUT in message)) {
					this.#droppedInput.add(message);
					continue;
				}
			}
			if (event.type === "message_end") {
				Reflect.deleteProperty(message, UNACCEPTED_RETURN);
				this.appendMessage(message);
			}
			this.#emit(event);
		}
		for (const [giveBack, messages] of returned) {
			for (const message of messages) Reflect.deleteProperty(message, UNACCEPTED_RETURN);
			giveBack([...messages], outcome === "refused");
		}
	}

	/** How the request the loop was sending ended, read where its held-back input events settle. */
	#requestOutcome(record: { readonly refusal?: unknown }, signal: AbortSignal): "ended" | "refused" | "aborted" {
		if (record.refusal !== undefined) return "refused";
		return signal.aborted ? "aborted" : "ended";
	}

	/**
	 * Accepts a refusal a dequeue's hook or preparation reported, and returns its generation: a run's record takes it,
	 * once per run; a dequeue before any run has no record, so its refusal is a generation of its own.
	 */
	#acceptDequeueRefusal(record: AgentRunRefusal | undefined, error: unknown): number {
		if (record) record.refuse(error);
		else this.#refusalGeneration++;
		return this.#refusalGeneration;
	}

	/**
	 * The queued input a run's refusal touches when it is accepted: the steering that waited for the refused request and
	 * any batch being prepared for it.
	 */
	#refusalCohort(): AgentMessage[] {
		return [
			...this.#steeringQueue,
			...(this.#queuedMessageClaims.steering?.messages ?? []),
			...(this.#queuedMessageClaims.followUp?.messages ?? []),
		];
	}

	/**
	 * `queue` without the input refused requests withheld ({@link #withheldMessages}) and without held companions, which
	 * join a batch only after it ({@link #heldCompanions}): what a dequeue may take, in order.
	 */
	#deliverable(queue: readonly AgentMessage[]): readonly AgentMessage[] {
		const excluded = (message: AgentMessage): boolean =>
			this.#heldCompanions.has(message) || (this.#anyWithheld && this.#withheldMessages.has(message));
		return queue.some(excluded) ? queue.filter(message => !excluded(message)) : queue;
	}

	/** Whether `queue` holds a message a dequeue may take ({@link #deliverable}). */
	#hasDeliverable(queue: readonly AgentMessage[]): boolean {
		if (!this.#anyWithheld && this.#heldCompanions.size === 0) return queue.length > 0;
		return queue.some(
			message => !this.#heldCompanions.has(message) && !(this.#anyWithheld && this.#withheldMessages.has(message)),
		);
	}

	/** Non-consuming view of the pending steering queue (insertion order, newest
	 *  last). The session layer derives its queued-message display/count from
	 *  this live view instead of a mirror, so the agent-core queue stays the
	 *  single source of truth. Includes exclusively claimed originals while
	 *  preparation is pending, so editor restoration can cancel their delivery. */
	peekSteeringQueue(): readonly AgentMessage[] {
		const claim = this.#queuedMessageClaims.steering;
		return claim ? [...claim.messages, ...this.#steeringQueue] : this.#steeringQueue;
	}

	/**
	 * Whether `message` is dequeued input a run has not recorded and may still put back. Input a withdrawal kept with its
	 * run is not: it is that run's own input, recorded however the run ends.
	 */
	#isUndeliveredQueuedMessage(message: AgentMessage): boolean {
		for (const entry of this.#liveSteered) {
			if (entry.kept) continue;
			if (entry.message === message || entry.additional?.includes(message)) return true;
		}
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.kept) continue;
			if (delivery.additional.includes(message)) return true;
			for (let i = delivery.next; i < delivery.messages.length; i++) {
				if (delivery.messages[i] === message) return true;
			}
		}
		return false;
	}

	#isReplacedQueuedMessage(message: AgentMessage): boolean {
		for (const delivery of this.#queuedMessageDeliveries) {
			if (!delivery.replaced) continue;
			if (delivery.additional.includes(message)) return true;
			for (let index = delivery.next; index < delivery.messages.length; index++) {
				if (delivery.messages[index] === message) return true;
			}
		}
		return false;
	}

	/** Dequeued messages not yet in the transcript: steering a provider took into its
	 *  in-flight response via live steering ({@link peekLiveSteeredMessages}), and messages
	 *  on their way into the next request ({@link peekDeliveringMessages}). Aborting the run
	 *  requeues them, except what a withdrawal kept with the run, which the run records, so
	 *  the session's empty-submit interrupt counts them as pending input even though
	 *  {@link peekSteeringQueue} no longer does. */
	peekUndeliveredQueuedMessages(): AgentMessage[] {
		return [...this.peekLiveSteeredMessages(), ...this.peekDeliveringMessages()];
	}

	/** Messages dequeued from `queue` (both queues when omitted) for the next model request that the
	 *  transcript has not recorded yet, oldest first. Their events only emit once the request opens,
	 *  so queue displays keep listing them until then. */
	peekDeliveringMessages(queue?: QueuedMessageQueue): AgentMessage[] {
		const messages: AgentMessage[] = [];
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.replaced) continue;
			if (queue !== undefined && delivery.queue !== queue) continue;
			for (let i = delivery.next; i < delivery.messages.length; i++) messages.push(delivery.messages[i]);
		}
		return messages;
	}

	/** Whether an input already taken from a queue still awaits transcript acceptance. */
	hasUndeliveredQueuedMessages(): boolean {
		for (const { message } of this.#liveSteered) {
			if (!this.hasEmittedRunInput(message)) return true;
		}
		for (const { messages, next } of this.#queuedMessageDeliveries) {
			for (let i = next; i < messages.length; i++) {
				if (!this.hasEmittedRunInput(messages[i])) return true;
			}
		}
		return false;
	}

	/** Read-only batch views for a synchronous scan. Check each record against the emission boundary. */
	peekUndeliveredQueuedBatches(): UndeliveredQueuedBatch[] {
		const batches: UndeliveredQueuedBatch[] = [];
		let previous: QueuedMessageDelivery | undefined;
		let live: AgentMessage[] | undefined;
		for (const { message, delivery, written = false } of this.#liveSteered) {
			if (!live || delivery !== previous || batches.at(-1)?.written !== written) {
				live = [];
				batches.push({ queue: "steering", written, messages: live, start: 0 });
				previous = delivery;
			}
			live.push(message);
		}
		for (const delivery of this.#queuedMessageDeliveries) {
			batches.push({
				queue: delivery.queue,
				written: delivery.written === true,
				messages: delivery.messages,
				start: delivery.next,
			});
		}
		return batches;
	}

	/** Non-consuming view of the pending follow-up queue. See
	 *  {@link peekSteeringQueue}. */
	peekFollowUpQueue(): readonly AgentMessage[] {
		const claim = this.#queuedMessageClaims.followUp;
		return claim ? [...claim.messages, ...this.#followUpQueue] : this.#followUpQueue;
	}

	/**
	 * Non-consuming view of the batch the next dequeue of `queue` takes in its delivery mode (one-at-a-time grouping
	 * included), before any {@link queuedMessageGate} veto. Input a refused request withheld is passed over, as the
	 * dequeue passes over it; empty when no deliverable message is queued.
	 */
	peekNextQueuedBatch(queue: QueuedMessageQueue): AgentMessage[] {
		const mode = queue === "steering" ? this.#steeringMode : this.#followUpMode;
		return this.#dequeueMessages(queue === "steering" ? this.peekSteeringQueue() : this.peekFollowUpQueue(), mode);
	}

	/**
	 * Preview the next follow-up delivery unit without claiming it or running the queue gate. A follow-up a refused
	 * request withheld is passed over, as the dequeue passes over it.
	 */
	peekNextFollowUpBatch(): readonly AgentMessage[] {
		const queue = this.#deliverable(this.peekFollowUpQueue());
		return this.#followUpMode === "all" ? queue : this.#dequeueMessages(queue, this.#followUpMode);
	}

	/**
	 * {@link peekSteeringQueue} without the input a refused request withheld: what a drain would deliver now. A host
	 * deciding whether queued input starts or extends work reads this; a display may still show the withheld input.
	 */
	peekDeliverableSteeringQueue(): readonly AgentMessage[] {
		return this.#deliverable(this.peekSteeringQueue());
	}

	/** {@link peekFollowUpQueue} without withheld input; see {@link peekDeliverableSteeringQueue}. */
	peekDeliverableFollowUpQueue(): readonly AgentMessage[] {
		return this.#deliverable(this.peekFollowUpQueue());
	}
	/** Nonblocking snapshot of the latest results, including provisional payloads while transforms are pending. */
	getPendingToolResults(): readonly ToolResultMessage[] {
		const results = this.#cursorToolResultDrain?.map(({ toolResult }) => toolResult) ?? [];
		for (const { toolResult } of this.#cursorToolResultBuffer) results.push(toolResult);
		return results;
	}

	get isAborting(): boolean {
		return this.#abortController?.signal.aborted === true && this.#state.isStreaming;
	}

	/**
	 * Join adjacent queued records into one delivery unit in one-at-a-time mode.
	 * The predicate must be synchronous and side-effect-free. By default each
	 * record is independent; all mode, queue inspection, and removal stay unchanged.
	 */
	setQueuedMessageGrouping(predicate: ((previous: AgentMessage, next: AgentMessage) => boolean) | undefined): void {
		this.#queuedMessageGrouping = predicate;
	}

	#dequeueMessages(queue: readonly AgentMessage[], mode: "all" | "one-at-a-time"): AgentMessage[] {
		// Withheld input keeps its place; the batch passes over it to the input no refused request touched.
		const deliverable = this.#deliverable(queue);
		if (mode === "all") return deliverable.slice();
		let count = Math.min(1, deliverable.length);
		while (count < deliverable.length && this.#queuedMessageGrouping?.(deliverable[count - 1], deliverable[count]))
			count++;
		return deliverable.slice(0, count);
	}

	#deliverableBatch(queue: QueuedMessageQueue): AgentMessage[] {
		return queue === "steering"
			? this.#dequeueMessages(this.#steeringQueue, this.#steeringMode)
			: this.#dequeueMessages(this.#followUpQueue, this.#followUpMode);
	}

	/**
	 * The next delivery batch of `queue`. With a {@link queuedMessageGate}, the
	 * gate sees each candidate batch first; what it vetoes leaves the queue and
	 * the batch is recomputed, and candidates it claimed that the final batch no
	 * longer holds are released again.
	 */
	#nextDeliveryBatch(queue: QueuedMessageQueue, accept?: (batch: readonly AgentMessage[]) => boolean): AgentMessage[] {
		const mode = queue === "steering" ? this.#steeringMode : this.#followUpMode;
		let batch = this.#deliverableBatch(queue);
		const gate = this.queuedMessageGate;
		if ((!accept && !gate) || batch.length === 0) return batch;
		let claimedEarlier: AgentMessage[] | undefined;
		let dropped = false;
		while (batch.length > 0) {
			if (accept && !accept(batch)) {
				batch = [];
				break;
			}
			if (!gate) break;
			const veto = gate.claim(queue, batch);
			if (veto.length === 0) break;
			const drop = new Set(veto);
			const pending = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
			const kept = pending.filter(message => !drop.has(message));
			if (kept.length === pending.length) break;
			for (const message of batch) if (!drop.has(message)) (claimedEarlier ??= []).push(message);
			if (queue === "steering") this.#steeringQueue = kept;
			else this.#followUpQueue = kept;
			dropped = true;
			batch = this.#dequeueMessages(kept, mode);
		}
		if (claimedEarlier) {
			const final = new Set(batch);
			const stale = claimedEarlier.filter(message => !final.has(message));
			if (stale.length > 0) gate?.release(stale);
		}
		if (dropped && batch.length === 0) this.#emitQueueChanged();
		return batch;
	}

	#dequeueSteeringMessages(): AgentMessage[] {
		const messages = this.#nextDeliveryBatch("steering");
		if (messages.length > 0) this.#steeringQueue = withoutTaken(this.#steeringQueue, messages);
		return messages;
	}

	#dequeueFollowUpMessages(accept?: (batch: readonly AgentMessage[]) => boolean): AgentMessage[] {
		const messages = this.#nextDeliveryBatch("followUp", accept);
		if (messages.length > 0) this.#followUpQueue = withoutTaken(this.#followUpQueue, messages);
		return messages;
	}

	/**
	 * Remove and return the last steering message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastSteer(): AgentMessage | undefined {
		if (this.#steeringQueue.length === 0) this.#cancelQueuedMessagePreparation("steering", true);
		const popped = this.#steeringQueue.pop();
		if (popped !== undefined) this.#emitQueueChanged();
		return popped;
	}

	/**
	 * Remove and return the last follow-up message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastFollowUp(): AgentMessage | undefined {
		if (this.#followUpQueue.length === 0) this.#cancelQueuedMessagePreparation("followUp", true);
		const popped = this.#followUpQueue.pop();
		if (popped !== undefined) this.#emitQueueChanged();
		return popped;
	}

	clearMessages() {
		this.#state.messages.length = 0;
	}

	/**
	 * Abort the current run. `detachTools` first raises the running tool batch's
	 * cooperative `steeringSignal` (see {@link AgentLoopConfig.detachSignal}), so
	 * tools that can move their work into a background job do so instead of being
	 * killed; they observe it before the abort.
	 */
	abort(reason?: unknown, options?: { detachTools?: boolean }) {
		if (options?.detachTools) this.#detachController?.abort();
		this.#abortController?.abort(reason);
	}

	waitForIdle(): Promise<void> {
		return this.#runningPrompt ?? Promise.resolve();
	}

	/**
	 * Wait for deliverable steering without consuming the steering queue.
	 *
	 * The signal releases the waiter when the prompt ends, so an in-flight
	 * tool watcher never survives the tool batch that owns it. A `closed` wait
	 * (a refused run's, which takes no more steering) ends only with the signal.
	 */
	#waitForSteeringMessages(signal?: AbortSignal, closed = false): Promise<void> {
		if ((!closed && this.#hasDeliverable(this.#steeringQueue)) || signal?.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const onAbort = (): void => resolve();
		if (!closed) this.#steeringWaiters.add(resolve);
		signal?.addEventListener("abort", onAbort, { once: true });
		return promise.finally(() => {
			this.#steeringWaiters.delete(resolve);
			signal?.removeEventListener("abort", onAbort);
		});
	}

	#notifySteeringWaiters(): void {
		const waiters = [...this.#steeringWaiters];
		for (const resolve of waiters) resolve();
	}

	reset() {
		// A loop the reset leaves behind returns without settling the input it held back for its request: that request
		// stops here, final, so what it carried goes back where it came from instead of being lost.
		if (this.#pendingInputEvents.length > 0) this.#settleInputEvents("aborted");
		if (this.#queuedMessageClaims.steering || this.#queuedMessageClaims.followUp) {
			this.#abortController?.abort();
			this.#abortController = undefined;
			this.#resolveRunningPrompt?.();
			this.#runningPrompt = undefined;
			this.#resolveRunningPrompt = undefined;
		}
		this.#state.messages.length = 0;
		this.#state.isStreaming = false;
		this.#state.streamMessage = null;
		this.#state.pendingToolCalls.clear();
		this.#state.error = undefined;
		this.clearAllQueues();
	}

	/** Send a prompt with an AgentMessage */
	async prompt(message: AgentMessage | AgentMessage[], options?: AgentPromptOptions): Promise<void>;
	async prompt(input: string, options?: AgentPromptOptions): Promise<void>;
	async prompt(input: string, images?: ImageContent[], options?: AgentPromptOptions): Promise<void>;
	async prompt(
		input: string | AgentMessage | AgentMessage[],
		imagesOrOptions?: ImageContent[] | AgentPromptOptions,
		options?: AgentPromptOptions,
	) {
		if (this.#state.isStreaming) {
			throw new AgentBusyError();
		}

		const model = this.#state.model;
		if (!model) throw new Error("No model configured");

		let msgs: AgentMessage[];
		let promptOptions: AgentPromptOptions | undefined;
		let images: ImageContent[] | undefined;

		if (Array.isArray(input)) {
			msgs = input;
			promptOptions = imagesOrOptions as AgentPromptOptions | undefined;
		} else if (typeof input === "string") {
			if (Array.isArray(imagesOrOptions)) {
				images = imagesOrOptions;
				promptOptions = options;
			} else {
				promptOptions = imagesOrOptions;
			}
			const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
			if (images && images.length > 0) {
				content.push(...images);
			}
			msgs = [
				{
					role: "user",
					content,
					timestamp: Date.now(),
				},
			];
		} else {
			msgs = [input];
			promptOptions = imagesOrOptions as AgentPromptOptions | undefined;
		}

		await this.#inLogContext(() => this.#runLoop(msgs, promptOptions));
	}

	#continuationDequeueSignal(signal?: AbortSignal): AbortSignal | undefined {
		const signals: AbortSignal[] = [];
		if (this.#abortController) signals.push(this.#abortController.signal);
		if (signal) signals.push(signal);
		if (this.#deadline !== undefined) {
			const delay = this.#deadline - Date.now();
			if (delay <= 0) {
				const controller = new AbortController();
				controller.abort(new DOMException("Deadline exceeded", "TimeoutError"));
				signals.push(controller.signal);
			} else {
				signals.push(AbortSignal.timeout(delay));
			}
		}
		if (signals.length === 0) return undefined;
		return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
	}

	/**
	 * Retry the current context or start a turn with queued input. Set `queuedOnly` to drain the queue without
	 * making a model call on its own when nothing is delivered; `followUpWake` makes the run a wake that only
	 * an accepted opening batch authorizes.
	 */
	continue(signal?: AbortSignal, options?: AgentContinueOptions): Promise<void> {
		// Queued-message hooks run before the loop and are this agent's work too.
		return this.#inLogContext(() => this.#continue(signal, options));
	}

	async #continue(signal?: AbortSignal, options?: AgentContinueOptions) {
		if (this.#state.isStreaming) {
			throw new AgentBusyError();
		}
		if (options?.queuedOnly && !this.hasDeliverableQueuedMessages()) return;

		const { promise, resolve } = Promise.withResolvers<void>();
		this.#runningPrompt = promise;
		this.#resolveRunningPrompt = resolve;
		const continuationAbortController = new AbortController();
		this.#abortController = continuationAbortController;
		this.#state.isStreaming = true;
		this.#state.streamMessage = null;
		this.#state.error = undefined;

		try {
			const dequeueSignal = this.#continuationDequeueSignal(signal) ?? continuationAbortController.signal;
			const firstTurnToolChoice = options?.toolChoice;
			const followUpWake = options?.followUpWake;
			const messages = this.#state.messages;
			if (followUpWake) {
				// This wake is authorized only by its opening input, not by prior
				// history or a different batch left behind after a withdrawal.
				if (unpairedToolCallTail(messages)) return;
				const batch = await this.#dequeueAfterHooks("followUp", dequeueSignal, followUpWake.accept);
				if (batch.length > 0 && this.#abortController === continuationAbortController) {
					await this.#runLoop(
						[],
						{
							dequeued: { queue: "followUp", messages: batch, onClaimed: followUpWake.onClaimed },
							firstTurnToolChoice,
						},
						signal,
						true,
					);
				}
				return;
			}
			const literalTail = messages.at(-1);
			// Excluded rows do not hide the last provider-visible message from queued delivery.
			const tail = lastContextMessage(messages);
			if (options?.queuedOnly || !tail || tail.role === "assistant") {
				// Unanswered tool calls must run before queued messages to preserve tool/result pairing.
				if (tail?.role === "assistant" && unpairedToolCallTail([tail])) {
					await this.#runLoop(undefined, { firstTurnToolChoice }, signal, true);
					return;
				}
				// Start with queued input, not an extra model call on the existing context.
				const queuedSteering = await this.#dequeueAfterHooks("steering", dequeueSignal);
				if (this.#abortController !== continuationAbortController) return;
				if (queuedSteering.length > 0) {
					await this.#runLoop(
						[],
						{ dequeued: { queue: "steering", messages: queuedSteering }, firstTurnToolChoice },
						signal,
						true,
					);
					return;
				}

				const queuedFollowUp = await this.#dequeueAfterHooks("followUp", dequeueSignal);
				if (this.#abortController !== continuationAbortController) return;
				if (queuedFollowUp.length > 0) {
					await this.#runLoop(
						[],
						{ dequeued: { queue: "followUp", messages: queuedFollowUp }, firstTurnToolChoice },
						signal,
						true,
					);
					return;
				}

				// A dequeue hook may withdraw the queued input while the drain starts.
				if (options?.queuedOnly) return;
				if (!literalTail) throw new Error("No messages to continue from");
				if (literalTail === tail) throw new Error("Cannot continue from message role: assistant");
			}

			await this.#runLoop(undefined, { firstTurnToolChoice }, signal, true);
		} finally {
			this.#restoreUndeliveredQueuedMessages(continuationAbortController);
			resolve();
			if (this.#abortController === continuationAbortController) {
				this.#state.isStreaming = false;
				this.#state.streamMessage = null;
				this.#state.pendingToolCalls.clear();
				this.#toolFreeTurn = false;
				this.#abortController = undefined;
				if (this.#runningPrompt === promise) {
					this.#runningPrompt = undefined;
					this.#resolveRunningPrompt = undefined;
				}
			}
		}
	}

	/** Run `fn` with {@link logContext} on every record it logs, in this agent's {@link modelCallScope}. */
	#inLogContext<T>(fn: () => T): T {
		return runInModelCallScope(this.modelCallScope, () =>
			this.logContext ? logger.withContext(this.logContext, fn) : fn(),
		);
	}

	/**
	 * Run the agent loop.
	 * If messages are provided, starts a new conversation turn with those messages.
	 * Otherwise, continues from existing context.
	 *
	 * `dequeued` is a batch a continuation already took from its queue. The loop receives it as the
	 * opening turn's dequeued input rather than as prompts, because dequeued input stays the queue's
	 * until a turn records it: a run that aborts first (e.g. while paused) leaves it for
	 * {@link #restoreUndeliveredQueuedMessages} to requeue instead of recording it unanswered.
	 * `firstTurnToolChoice` is {@link AgentContinueOptions.toolChoice}.
	 */
	async #runLoop(
		messages?: AgentMessage[],
		options?: AgentPromptOptions & {
			dequeued?: { queue: QueuedMessageQueue; messages: AgentMessage[]; onClaimed?: () => void };
			firstTurnToolChoice?: ToolChoice;
		},
		continuationSignal?: AbortSignal,
		runStateClaimed = false,
	) {
		const model = this.#state.model;
		if (!model) throw new Error("No model configured");

		let openingBatch = options?.dequeued;
		let firstSteeringPoll = true;
		if (!runStateClaimed) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#runningPrompt = promise;
			this.#resolveRunningPrompt = resolve;
			this.#abortController = new AbortController();
		}
		const resolveRun = this.#resolveRunningPrompt;
		const loopAbortController = this.#abortController;
		if (!loopAbortController) throw new Error("Agent run state was not initialized");
		const loopSignal = continuationSignal
			? AbortSignal.any([loopAbortController.signal, continuationSignal])
			: loopAbortController.signal;
		const detachController = new AbortController();
		this.#detachController = detachController;
		this.#state.isStreaming = true;
		this.#state.streamMessage = null;
		this.#state.error = undefined;
		this.#lastRunStop = undefined;
		this.#isPaused = false;
		this.#toolFreeTurn = false;

		// Clear Cursor tool result buffer at start of each run
		this.#cursorToolResultBuffer = [];

		const reasoning = this.#state.thinkingLevel;
		const routeHook = this.#routeHook;
		// The run's route: the model it starts on until its hook installs another; no other write reaches its requests.
		const run: AgentRunState = { model, endsAfterTurn: false };
		this.#run = run;

		// The run's one copy of the messages. A route the run's hook installs replaces it with the history rebuilt for
		// that route before the loop records anything (`#chooseRunRoute`).
		const context: AgentContext = {
			systemPrompt: this.#state.systemPrompt,
			messages: this.#state.messages.slice(),
			tools: this.#state.tools,
			standbyTools: this.#standbyTools,
		};

		// Installed unconditionally. Both `cursorExecHandlers` and
		// `cursorOnToolResult` are optional, but the Cursor provider resolves
		// native todo calls server-side and synthesizes exec blocks regardless,
		// marking both `kCursorExecResolved` — `agent-loop.ts` then emits no
		// placeholder result for them. The provider always offers a paired result
		// for those blocks (its todo fallback, and every `resolveExecHandler`
		// exit including the no-handler one), but only through this sink: without
		// it the result is dropped on the floor, the assistant block is left
		// unpaired, and `buildSessionContext` strips the whole interaction on
		// replay. A non-Cursor provider never calls this, so the closure costs
		// nothing.
		const cursorOnToolResult = async (message: ToolResultMessage) => {
			// Cursor executes tools server-side during streaming. We buffer each
			// toolResult and emit them right after the assistant message closes
			// (see `#emitCursorSplitAssistantMessage`), so replay receives
			// (assistant with interleaved toolCall blocks) → results.
			//
			// The entry is reserved SYNCHRONOUSLY, before awaiting the optional
			// transformer. The provider's data loop dispatches messages with
			// `void handleServerMessage(...)`, so a `message_end` decoded from the
			// same chunk can drain the buffer while a transformer is still pending
			// — pushing afterwards would drop the result and strip its toolCall
			// block as dangling on replay.
			//
			// The transformer's in-flight promise is recorded on the entry so the
			// drain can await it (`#emitCursorSplitAssistantMessage`). Without
			// that, a transformer resolving after the swap would patch a detached
			// object while the persisted result kept the original payload — the
			// rewrite silently lost.
			//
			// A result for a call already buffered is the server re-dispatching
			// that call; the provider keeps one block for it, so the re-run's
			// result replaces the first rather than pairing a second result with
			// the same id (issue #15749).
			const entry: CursorToolResultEntry = {
				toolResult: message,
				additionalContext: (message as ToolResultWithAdditionalContext)[TOOL_RESULT_ADDITIONAL_CONTEXT],
			};
			const superseded = this.#cursorToolResultBuffer.findIndex(
				({ toolResult }) => toolResult.toolCallId === message.toolCallId,
			);
			if (superseded >= 0) this.#cursorToolResultBuffer.splice(superseded, 1);
			this.#cursorToolResultBuffer.push(entry);
			const transform = this.#cursorOnToolResult;
			if (transform) {
				const pending = (async () => {
					let updated = message;
					try {
						updated = (await transform(message)) ?? message;
					} catch (error) {
						const text = refusalDisplayMessage(error, "<unprintable callback failure>");
						logger.warn("agent: cursor tool result transform failed", {
							error: this.#sanitizeToolText?.(text) ?? text,
						});
					}
					entry.toolResult = transformToolResultMessage(
						updated,
						this.#transformToolResult,
						this.#sanitizeToolText,
					);
				})();
				entry.pending = pending;
				await pending;
				entry.pending = undefined;
			}
			return entry.toolResult;
		};

		let claimedToolChoice: ToolChoice | undefined;
		let firstTurnToolChoice = options?.firstTurnToolChoice;
		const selectToolChoice = (preserveDeferred?: (discard: () => void) => void): ToolChoiceDirective | undefined => {
			claimedToolChoice = undefined;
			// The retried turn's choice, claimed as a deferred one is, so a gate stop defers it to the next run.
			const retried = firstTurnToolChoice;
			firstTurnToolChoice = undefined;
			if (retried !== undefined) {
				const active = refreshToolChoiceForActiveTools(retried, this.#state.tools);
				if (active !== undefined) {
					claimedToolChoice = retried;
					return active;
				}
			}
			const deferred = this.#deferredToolChoice;
			if (deferred !== undefined) {
				if (preserveDeferred) {
					preserveDeferred(() => {
						if (this.#deferredToolChoice === deferred) this.#deferredToolChoice = undefined;
					});
				} else {
					this.#deferredToolChoice = undefined;
					const active = refreshToolChoiceForActiveTools(deferred.choice, this.#state.tools);
					if (active !== undefined) {
						claimedToolChoice = deferred.choice;
						return active;
					}
					this.#onToolChoiceUnavailable?.();
				}
			}

			const queued = this.#getToolChoice?.();
			if (queued !== undefined) {
				if (isSoftToolRequirement(queued)) {
					return (this.#state.tools ?? []).some(tool => tool.name === queued.toolName) ? queued : undefined;
				}
				const active = refreshToolChoiceForActiveTools(queued, this.#state.tools);
				if (active !== undefined) claimedToolChoice = queued;
				return active;
			}
			return refreshToolChoiceForActiveTools(options?.toolChoice, this.#state.tools);
		};

		let requestModel: Model | undefined;
		// The run's refusal authority, created before any of its hooks runs and shared with each of its model calls: a model
		// call its `beforeDispatch` admission refused, a live claim's dequeue or preparation, or a before-model-call hook,
		// queue hook or queued preparation, ends the run, the active call included, and the turn's error message carries
		// that terminal state for every recovery decision after it. A refusal is accepted only while this run still owns
		// its work and no cancellation came first; a cancellation after it does not replace it.
		// What the refusal touched, how many explicit releases had come, and its generation are taken when it is accepted:
		// a release after it (new explicit input) takes what the refused run restores, and input queued after it keeps its
		// own eligibility ({@link #restoreUndeliveredQueuedMessages}).
		let refusalCohort: { releases: number; generation: QueuedMessageHold; messages: AgentMessage[] } | undefined;
		const refusalAbort = new AbortController();
		const record = createDispatchRefusalRecord(() => {
			refusalCohort = {
				releases: this.#withheldReleases,
				generation: this.#agentHold(++this.#refusalGeneration),
				messages: this.#refusalCohort(),
			};
			refusalAbort.abort();
		});
		const runRefusal: AgentRunRefusal = {
			get refusal() {
				return record.refusal;
			},
			refuse: error => {
				if (loopSignal.aborted || this.#abortController !== loopAbortController) return;
				record.refuse(error);
			},
			outcome: record.outcome,
			throwIfRefused: record.throwIfRefused,
			refusalSignal: refusalAbort.signal,
		};
		const ownedSettlementInputs = (messages: readonly AgentMessage[]): readonly AgentMessage[] | undefined => {
			if (this.#abortController !== loopAbortController) return undefined;
			const withdrawn = this.#withdrawnMessages.get(loopAbortController);
			return withdrawn && messages.length > 0 ? messages.filter(message => !withdrawn.has(message)) : messages;
		};

		const config: AgentLoopConfig & {
			readonly [LOOP_INPUT_SENT]: (messages: readonly AgentMessage[]) => void;
			readonly [LOOP_RUN_REFUSAL]: AgentRunRefusal;
			readonly [LOOP_LIVE_STEERING_ACCEPTED]: (messages: AgentMessage[]) => void;
			readonly [LOOP_LIVE_STEERING_WRITTEN]: (messages: AgentMessage[]) => void;
			readonly [LOOP_LIVE_STEERING_DECLINED]: (messages: AgentMessage[]) => void;
			readonly [LOOP_WITHDRAWN_INPUT]: (message: AgentMessage) => boolean;
			readonly [LOOP_LIVE_TAKE]: (signal: AbortSignal) => Promise<AgentMessage[]>;
			readonly [LOOP_LIVE_CARRY]: (
				signal: AbortSignal | undefined,
				deferred?: readonly AgentMessage[],
			) => Promise<AgentMessage[]>;
		} = {
			...this.#modelRunOptions(model, reasoning),
			owner: this,
			[LOOP_RUN_REFUSAL]: runRefusal,
			interruptMode: this.#interruptMode,
			detachSignal: detachController.signal,
			sessionId: this.#sessionId,
			deadline: this.#deadline,
			metadata: this.#metadataResolver ? undefined : this.#metadata,
			metadataResolver: this.#metadataResolver,
			providerSessionState: this.#providerSessionState,
			maxRetryDelayMs: this.#maxRetryDelayMs,
			convertToLlm: this.#convertToLlm,
			transformProviderContext: this.#transformProviderContext,
			sentToolDefinitions: this.#sentToolDefinitions,
			repeatedPerCallMessages: this.#repeatedPerCallMessages,
			transformContext: this.#transformContext,
			onPayload: this.#onPayload,
			onResponse: this.#onResponse,
			onSseEvent: this.#onSseEvent,
			getApiKey: this.getApiKey,
			getToolContext: this.#getToolContext,
			getInputPreparations: inputs => {
				const staged = this.#inputPreparations.get(loopAbortController);
				if (!staged) return;
				let preparations: AgentInputPreparation[] | undefined;
				for (const input of inputs) {
					const preparation = staged.get(input);
					if (preparation && !preparations?.includes(preparation)) (preparations ??= []).push(preparation);
				}
				return preparations;
			},
			isPublishedInputPolicy: input => this.#publishedInputPolicies.get(loopAbortController)?.has(input) === true,
			isInputSuppressed: input =>
				this.#abortController !== loopAbortController ||
				this.#withdrawnMessages.get(loopAbortController)?.has(input) === true,
			cancelPreparedInput: () => loopAbortController.abort(),
			onModelCallSystemPrompt: prompt => this.#onModelCallSystemPrompt?.(prompt),
			capturePreparedModelCall: this.#capturePreparedModelCall
				? (model, context, systemPrompt, baseSystemPrompt, inBandTools, sourceTools) =>
						this.#capturePreparedModelCall?.({
							model,
							systemPrompt,
							baseSystemPrompt,
							sourceTools,
							...this.#captureModelCallTools(model, context, inBandTools),
						})
				: undefined,
			syncContextBeforeModelCall: async (context, signal, dependsOnWithdrawableInput) => {
				// A refused run makes no further model call: it ends here, as refused.
				record.throwIfRefused();
				await this.#runBeforeModelCallHooks(signal, context, runRefusal.refuse, dependsOnWithdrawableInput);
				if (this.#listeners.size > 0) {
					await Bun.sleep(0);
				}
				context.systemPrompt = this.#state.systemPrompt;
				context.tools = this.#toolsForModel(run.model);
				context.standbyTools = this.#standbyTools;
				// The intent field and description pruning follow the agent's switches at each call, as the prompt and
				// tools above do, so a rebuild that changes them all changes them at the same request. A response's
				// calls are stripped by the switch of the request that produced it: the next sync runs after them.
				config.intentTracing = this.#intentTracing;
				config.pruneToolDescriptions = this.#pruneToolDescriptions;
				// The request goes out in the Kimi Code format the declared tools read it in.
				config.kimiApiFormat = this.#requestKimiApiFormat();
				config.thinkingBudgets = this.#thinkingBudgets;
			},
			getMissingContextMessages: (context, recallOwner, promptOwner) =>
				this.#missingContextMessageProvider?.(context, recallOwner, promptOwner) ?? [],
			prepareInputMessages: this.prepareInputMessages,
			commitInputThinking: (messages, requestModel) => {
				if (this.#abortController === loopAbortController && !loopSignal.aborted) {
					return this.commitInputThinking?.(messages, requestModel);
				}
			},
			beforeModelCall: async (context, signal, call) => {
				const result = (await this.#beforeModelCall?.(context, signal, call)) || undefined;
				if (result?.stop) return result;
				for (const callback of this.#additionalBeforeModelCalls) {
					const callbackResult = (await callback(context, signal, call)) || undefined;
					if (callbackResult?.stop) return callbackResult;
				}
				return undefined;
			},
			hasBeforeModelCall: () => this.#beforeModelCall !== undefined || this.#additionalBeforeModelCalls.size > 0,
			chooseRoute: routeHook
				? signal => {
						const follow = (route: AgentRunRoute): AgentRunRoute => {
							if ("history" in route && route.history) {
								// The run started with the old route's request options: every option that follows the
								// model is read again, from the state the host's switch left ({@link #modelRunOptions}).
								Object.assign(config, this.#modelRunOptions(run.model, this.#state.thinkingLevel));
							} else if (!("wait" in route) && !("blocked" in route)) {
								// The same route at the effort its choice named.
								config.reasoning = this.#state.thinkingLevel;
								config.disableReasoning = this.#state.disableReasoning;
							}
							return route;
						};
						// A choice made at once is followed in the same step ({@link #chooseRunRoute}).
						const route = this.#chooseRunRoute(routeHook, run, signal ?? loopSignal);
						return isPromise(route) ? route.then(follow) : follow(route);
					}
				: undefined,
			endsRunAfterTurn: () => run.endsAfterTurn,
			cursorExecHandlers: this.#cursorExecHandlers,
			loadCursorExecHandlers: this.#loadCursorExecHandlers,
			cursorOnToolResult,
			cwd: this.#cwd,
			getCwd: this.#cwdResolver,
			transformToolCallArguments: this.#transformToolCallArguments,
			prepareToolExecutionArguments: this.#prepareToolExecutionArguments,
			transformToolResult: this.#transformToolResult,
			sanitizeToolText: this.#sanitizeToolText,
			speculativeToolExecution: this.#speculativeToolExecution,
			resolveFallbackTool: this.#resolveFallbackTool,
			suggestFallbackToolNames: this.#suggestFallbackToolNames,
			intentDescription: this.#intentDescription,
			pruneToolDescriptions: this.#pruneToolDescriptions,
			getPruneToolDescriptions: () => this.#pruneToolDescriptions,
			inheritedToolDescriptions: this.#inheritedToolDescriptions,
			onModelCallHandoff: () => {
				// The request goes to the stream function carrying all this run took and has not recorded.
				for (const delivery of this.#queuedMessageDeliveries) {
					if (delivery.controller === loopAbortController) delivery.written = true;
				}
				for (const entry of this.#liveSteered) {
					if (entry.delivery.controller === loopAbortController) entry.written = true;
				}
				this.#onModelCallHandoff?.();
			},
			dialect: this.#dialect,
			getDialect: this.#dialectResolver,
			abortOnFabricatedToolResult: this.#abortOnFabricatedToolResult,
			beforeToolCall: this.beforeToolCall ? (ctx, signal) => this.beforeToolCall?.(ctx, signal) : undefined,
			afterToolCall: this.afterToolCall ? (ctx, signal) => this.afterToolCall?.(ctx, signal) : undefined,
			transformAssistantMessage: this.transformAssistantMessage
				? (message, signal) => this.transformAssistantMessage?.(message, signal)
				: undefined,
			transformAssistantMessagePreservesToolCalls: this.transformAssistantMessagePreservesToolCalls,
			onAssistantMessageEvent: this.#onAssistantMessageEvent,
			onHarmonyLeak: this.#onHarmonyLeak,
			onTurnEnd: (messages, signal, context) => this.#onTurnEnd?.(messages, signal, context),
			onTurnEndEmitted: () => {
				requestModel = undefined;
			},
			onPauseChange: paused => {
				if (this.#isPaused === paused) return;
				this.#isPaused = paused;
				this.#emitPauseChanged(paused);
			},
			getToolChoice: inputs => {
				const scope = this.withInputToolChoice;
				const directive = scope && inputs?.length ? scope(inputs, selectToolChoice) : selectToolChoice();
				this.#lastTurnToolChoice =
					directive === undefined || isSoftToolRequirement(directive) ? undefined : directive;
				return directive;
			},
			softToolRequirementState: this.#softToolRequirementState,
			onToolChoiceRejected: () => {
				if (claimedToolChoice !== undefined) {
					this.#deferredToolChoice = { choice: claimedToolChoice };
				}
			},
			onToolFreeTurn: toolFree => {
				if (this.#abortController === loopAbortController) this.#toolFreeTurn = toolFree;
			},
			// Every request of the run goes to its route, whatever the agent's model is set to meanwhile.
			getModel: () => {
				requestModel = run.model;
				return requestModel;
			},
			getReasoning: () => this.#state.thinkingLevel,
			getDisableReasoning: () => this.#state.disableReasoning,
			getServiceTier: this.#serviceTierResolver,
			getSteeringMessages: async signal => {
				const opening = openingBatch;
				openingBatch = undefined;
				const first = firstSteeringPoll;
				firstSteeringPoll = false;
				// The loop's first poll takes the continuation's batch. A steering batch is this
				// boundary's whole dequeue; a follow-up batch is joined by steering queued after it.
				if (opening?.queue === "steering") return opening.messages;
				const pollSignal = signal ?? loopSignal;
				const messages = await this.#dequeueAfterHooks("steering", pollSignal, runRefusal);
				if (opening) return [...opening.messages, ...messages];
				if (!first || messages.length > 0 || pollSignal.aborted) return messages;
				// With nothing queued, the run's first request still carries what the host holds for it (the control item
				// of an explicit continue or retry), after the context it continues from.
				runRefusal.throwIfRefused();
				return this.#prepareQueuedMessageBatch("steering", pollSignal, runRefusal, false, true);
			},
			isUndeliveredQueuedMessage: message =>
				this.#withdrawnMessages.get(loopAbortController)?.has(message) === true ||
				this.#isUndeliveredQueuedMessage(message),
			hasPendingDrainedAside: this.hasPendingDrainedAside,
			settleInputMessages: this.settleInputMessages
				? messages => {
						const accepted = ownedSettlementInputs(messages);
						if (accepted !== undefined) return this.settleInputMessages?.(accepted);
					}
				: undefined,
			prepareInputSettlement: this.prepareInputSettlement
				? messages => {
						const owned = ownedSettlementInputs(messages);
						if (owned !== undefined) return this.prepareInputSettlement?.(owned);
					}
				: undefined,
			onInputMessagesEmitted: (messages, replacements, forProvider) => {
				if (this.#abortController !== loopAbortController) return;
				const withdrawn = this.#withdrawnMessages.get(loopAbortController);
				const emitted = withdrawn ? messages.filter(message => !withdrawn.has(message)) : messages;
				const policies = this.#publishedInputPolicies.get(loopAbortController);
				if (policies) for (const message of messages) policies.delete(message);
				const staged = this.#inputPreparations.get(loopAbortController);
				if (staged) {
					for (const message of emitted) staged.delete(message);
				}
				const inputs = this.#queuedInputEmissions;
				let omitted: Set<AgentMessage> | undefined;
				if (inputs?.controller === loopAbortController) {
					for (const message of emitted) {
						if (inputs.emitted.get(message) !== false) continue;
						const replacement = replacements?.get(message);
						if (replacement && !replacement.includes(message)) {
							(omitted ??= new Set()).add(message);
							inputs.emitted.delete(message);
						} else {
							inputs.emitted.set(message, replacement ?? true);
						}
					}
				}
				this.onInputMessagesEmitted?.(emitted, replacements, forProvider);
				if (omitted && this.#omitQueuedDeliveries(omitted)) this.#emitQueueChanged();
			},
			hasSteeringMessages: () => {
				const steering = this.#deliverable(this.#steeringQueue);
				return steeringQueueState(
					steering,
					this.#steeringMode === "one-at-a-time" ? Math.min(1, steering.length) : steering.length,
				);
			},
			waitForSteeringMessages: signal => this.#waitForSteeringMessages(signal, record.refusal !== undefined),
			onLiveSteeringTaken: messages => this.#adoptLiveSteering(messages),
			[LOOP_LIVE_TAKE]: signal => this.#dequeueAfterHooks("steering", signal, runRefusal, true),
			[LOOP_LIVE_CARRY]: async (signal, deferred) => {
				runRefusal.throwIfRefused();
				const carrySignal = signal ?? loopSignal;
				if (carrySignal.aborted) return [];
				return this.#prepareQueuedMessageBatch("steering", carrySignal, runRefusal, false, true, deferred);
			},
			[LOOP_LIVE_STEERING_WRITTEN]: messages => {
				for (const entry of this.#liveSteered) {
					if (entry.delivery.controller === loopAbortController && messages.includes(entry.message)) {
						entry.written = true;
					}
				}
			},
			[LOOP_LIVE_STEERING_DECLINED]: messages => {
				// Declined, it did not reach the model; what a withdrawal kept before the decline stays kept.
				for (const entry of this.#liveSteered) {
					if (
						entry.delivery.controller === loopAbortController &&
						!entry.kept &&
						messages.includes(entry.message)
					) {
						delete entry.written;
					}
				}
			},
			[LOOP_WITHDRAWN_INPUT]: message => this.#withdrawnMessages.get(loopAbortController)?.has(message) === true,
			[LOOP_LIVE_STEERING_ACCEPTED]: messages => {
				if (!(LIVE_FRAME in messages)) Object.defineProperty(messages, LIVE_FRAME, { value: true });
				for (const entry of this.#liveSteered) {
					if (entry.delivery.controller === loopAbortController && messages.includes(entry.message)) {
						entry.accepted = true;
					}
				}
				this.#acceptInput(messages);
			},
			[LOOP_INPUT_SENT]: messages => this.#acceptInput(messages),
			hasIrcInterrupts: this.hasIrcInterrupts,
			hasBackgroundCompletions: this.hasBackgroundCompletions,
			hasQueuedAsides: this.hasQueuedAsides,
			getFollowUpMessages: async signal => this.#dequeueAfterHooks("followUp", signal ?? loopSignal, runRefusal),
			getAsideMessages: async boundary => (await this.#asideMessageProvider?.(boundary)) ?? [],
			onBeforeYield: () => this.#onBeforeYield?.(),
			onDetachedToolUpdate: event => this.emitExternalEvent(event),
			telemetry: this.#telemetry,
		};

		let partial: AgentMessage | null = null;
		const completedToolCallIds = new Set<string>();
		let turnOpen = false;

		this.#pendingInputEvents = [];
		try {
			options?.dequeued?.onClaimed?.();
			const stream = messages
				? agentLoop(messages, context, config, loopSignal, this.streamFn)
				: agentLoopContinue(context, config, loopSignal, this.streamFn);

			for await (let event of stream) {
				if (this.#abortController !== loopAbortController) return;
				// Withdrawn input the loop already holds for this run never reaches the transcript.
				if (
					(event.type === "message_start" || event.type === "message_end") &&
					this.#withdrawnMessages.get(loopAbortController)?.has(event.message)
				) {
					continue;
				}
				// Held input reaches the transcript only once its request is accepted ({@link #acceptInput}).
				if ((event.type === "message_start" || event.type === "message_end") && this.#isHeldInput(event.message)) {
					const events = this.#companionEvents.get(event.message);
					if (events) events.push(event);
					else this.#companionEvents.set(event.message, [event]);
					continue;
				}
				// From a request's first derived or dequeued queue input, its input events wait for the request's
				// acceptance or its turn's end.
				if (
					(event.type === "message_start" || event.type === "message_end") &&
					event.message.role !== "assistant" &&
					(this.#pendingInputEvents.length > 0 ||
						(!this.#acceptedInput.has(event.message) &&
							(DERIVED_INPUT in event.message ||
								UNACCEPTED_RETURN in event.message ||
								this.#isUndeliveredQueuedMessage(event.message))))
				) {
					this.#pendingInputEvents.push(event);
					continue;
				}
				if (this.#pendingInputEvents.length > 0) this.#settleInputEvents(this.#requestOutcome(record, loopSignal));
				if (event.type === "agent_end") {
					const withdrawn = this.#withdrawnMessages.get(loopAbortController);
					const messages = event.messages.filter(
						m => !withdrawn?.has(m) && !this.#isHeldInput(m) && !this.#droppedInput.has(m),
					);
					// Live steering a withdrawal kept with this run and no request recorded is recorded last.
					const kept = this.#recordRunLiveSteering(loopAbortController, false);
					if (messages.length < event.messages.length || kept.length > 0) {
						event = { ...event, messages: [...messages, ...kept] };
					}
					if (event.stop) this.#lastRunStop = event.stop;
				}
				if (event.type === "turn_start") turnOpen = true;
				if (event.type === "turn_end") turnOpen = false;
				// Update internal state based on events
				switch (event.type) {
					case "message_start":
						partial = event.message;
						this.#state.streamMessage = event.message;
						break;

					case "message_update":
						partial = event.message;
						this.#state.streamMessage = event.message;
						if (event.assistantMessageEvent.type === "toolcall_end") {
							completedToolCallIds.add(event.assistantMessageEvent.toolCall.id);
						}
						break;

					case "message_end":
						partial = null;
						// Check if this is an assistant message with buffered Cursor tool results.
						// If so, split the message to emit tool results at the correct position.
						if (event.message.role === "assistant" && this.#cursorToolResultBuffer.length > 0) {
							await this.#emitCursorSplitAssistantMessage(event.message as AssistantMessage);
							continue; // Skip default emit - split method handles everything
						}
						this.#state.streamMessage = null;
						this.appendMessage(event.message);
						const inputs = this.#queuedInputEmissions;
						if (inputs?.controller === loopAbortController) inputs.emitted.delete(event.message);
						break;

					case "tool_execution_start":
						this.#state.pendingToolCalls.add(event.toolCallId);
						break;

					case "tool_execution_end":
						this.#state.pendingToolCalls.delete(event.toolCallId);
						break;

					case "turn_end":
						if (event.message.role === "assistant" && event.message.errorMessage) {
							this.#state.error = event.message.errorMessage;
						}
						break;

					case "agent_end":
						this.#state.isStreaming = false;
						this.#state.streamMessage = null;
						break;
				}

				// Emit to listeners
				this.#emit(event);
			}

			// Handle any remaining partial message
			if (partial && partial.role === "assistant" && Array.isArray(partial.content) && partial.content.length > 0) {
				const onlyEmpty = !partial.content.some(
					c =>
						(c.type === "thinking" && c.thinking.trim().length > 0) ||
						(c.type === "text" && c.text.trim().length > 0) ||
						(c.type === "toolCall" && c.name.trim().length > 0),
				);
				if (!onlyEmpty) {
					this.appendMessage(partial);
				} else {
					if (loopSignal.aborted) {
						throw new Error("Request was aborted");
					}
				}
			}
		} catch (err) {
			if (this.#abortController !== loopAbortController) return;
			if (this.#pendingInputEvents.length > 0) this.#settleInputEvents(this.#requestOutcome(record, loopSignal));
			// Like the normal Cursor drain, join transforms before snapshotting their results or the terminal decision.
			const pendingTransforms = this.#cursorToolResultBuffer
				.filter(entry => entry.pending !== undefined)
				.map(entry => entry.pending);
			if (pendingTransforms.length > 0) {
				try {
					await Promise.all(pendingTransforms);
				} catch (error) {
					// A rejected output boundary can leave sibling transforms running. Finish the join before
					// selecting the refusal, retaining the original rejection when no refusal was accepted.
					await Promise.allSettled(pendingTransforms);
					if (this.#abortController !== loopAbortController) return;
					if (!record.refusal) throw error;
				}
			}
			if (this.#abortController !== loopAbortController) return;
			// A refusal is the request's own terminal state, not a provider failure: it is not classified as one. Accepted
			// only before any cancellation, it is read before the signal: a cancellation after it does not replace it.
			const dispatchRefused = record.refusal !== undefined || undefined;
			const stoppedForAbort = !dispatchRefused && loopSignal.aborted;
			const failure = record.outcome(err);
			const rawErrorMessage = stoppedForAbort
				? abortReasonText(loopSignal)
				: dispatchRefused
					? refusalDisplayMessage(failure)
					: formatErrorMessage(failure);
			const errorMessage = this.#sanitizeToolText?.(rawErrorMessage) ?? rawErrorMessage;
			const errorModel = requestModel ?? this.#state.model ?? model;
			const errorStatus = stoppedForAbort || dispatchRefused ? undefined : AIError.status(err);
			const errorId = stoppedForAbort
				? rawErrorMessage === "Request was aborted"
					? AIError.create(AIError.Flag.Abort)
					: AIError.classify(loopSignal.reason) || undefined
				: dispatchRefused
					? undefined
					: AIError.classify(err, errorModel.api) || undefined;
			const errorFromAgentLoop = (!stoppedForAbort && err instanceof AgentLoopError) || undefined;
			// A credential source that produced no key (a failed key command, stored
			// credentials that cannot serve now, a transient OAuth refresh failure)
			// keeps its Transient flag so turn recovery retries it: the key may come
			// back, and nothing was sent. Only that error marks the message
			// `credentialUnavailable`, so the turn stays resumable if the retries run
			// out. Other thrown errors keep their classification and are not marked.
			const credentialUnavailable =
				!stoppedForAbort && err instanceof AIError.CredentialUnavailableError ? true : undefined;
			const shouldEmitVisibleError = !stoppedForAbort;
			const assistantPartial = partial?.role === "assistant" ? partial : undefined;
			const hadAssistantStart = assistantPartial !== undefined;
			const bufferedCursorResults = this.#cursorToolResultBuffer.map(({ toolResult }) => toolResult);
			const bufferedCursorContext = joinAdditionalContext(
				this.#cursorToolResultBuffer.map(({ additionalContext }) => additionalContext),
			);
			const retainedToolCallIds = new Set(completedToolCallIds);
			for (const { toolCallId } of bufferedCursorResults) retainedToolCallIds.add(toolCallId);
			const errorMsg: AssistantMessage =
				shouldEmitVisibleError && assistantPartial
					? {
							...assistantPartial,
							content: assistantPartial.content.filter(
								block => block.type !== "toolCall" || retainedToolCallIds.has(block.id),
							),
							stopReason: "error",
							errorMessage,
							errorStatus,
							errorId,
							errorFromAgentLoop,
							credentialUnavailable,
							...(dispatchRefused && { errorDispatchRefused: true }),
						}
					: {
							role: "assistant",
							content: [{ type: "text", text: "" }],
							api: errorModel.api,
							provider: errorModel.provider,
							model: errorModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: stoppedForAbort ? "aborted" : "error",
							errorMessage,
							errorStatus,
							errorId,
							errorFromAgentLoop,
							credentialUnavailable,
							...(dispatchRefused && { errorDispatchRefused: true }),
							timestamp: Date.now(),
						};

			if (shouldEmitVisibleError) {
				if (!turnOpen) {
					this.#emit({ type: "turn_start" });
					turnOpen = true;
				}
				this.#publishRunErrorMessage(errorMsg, errorMessage, hadAssistantStart);
				const toolResults: ToolResultMessage[] = [];
				this.#cursorToolResultBuffer = [];
				const bufferedCursorToolCallIds = new Set(bufferedCursorResults.map(({ toolCallId }) => toolCallId));
				for (const toolResult of bufferedCursorResults) {
					this.#recordMessage(toolResult);
					toolResults.push(toolResult);
				}
				for (const block of errorMsg.content) {
					if (block.type !== "toolCall") continue;
					if (bufferedCursorToolCallIds.has(block.id)) continue;
					const toolResult = transformToolResultMessage(
						createSyntheticToolResultMessage(block, "error", { upstreamError: errorMessage }),
						this.#transformToolResult,
					);
					this.#emit({
						type: "tool_execution_start",
						toolCallId: block.id,
						toolName: block.name,
						args: block.arguments,
						intent: block.intent,
					});
					this.#emit({
						type: "tool_execution_end",
						toolCallId: block.id,
						toolName: block.name,
						result: { content: toolResult.content, details: toolResult.details },
						isError: true,
					});
					this.#recordMessage(toolResult);
					toolResults.push(toolResult);
				}
				const liveSteering = this.#recordRunLiveSteering(loopAbortController, dispatchRefused === true);
				const agentEndMessages: AgentMessage[] = [errorMsg, ...toolResults, ...liveSteering];
				if (bufferedCursorContext !== undefined) {
					agentEndMessages.push(this.#emitCursorAdditionalContext(bufferedCursorContext));
				}
				this.#emit({ type: "turn_end", message: errorMsg, toolResults });
				turnOpen = false;
				this.#emit({ type: "agent_end", messages: agentEndMessages });
			} else {
				// Context hooks can reject on abort before provider streaming starts.
				// Publish the boundary just like a streaming abort so subscribers can
				// persist it and recover the interrupted turn after a reload.
				if (!turnOpen) this.#emit({ type: "turn_start" });
				this.#publishRunErrorMessage(errorMsg, errorMessage, hadAssistantStart);
				const kept = this.#recordRunLiveSteering(loopAbortController, false);
				this.#emit({ type: "turn_end", message: errorMsg, toolResults: [] });
				this.#emit({ type: "agent_end", messages: [errorMsg, ...kept] });
			}
		} finally {
			this.#isPaused = false;
			if (this.#run === run) this.#run = undefined;
			this.#restoreUndeliveredQueuedMessages(
				loopAbortController,
				refusalCohort?.releases === this.#withheldReleases ? refusalCohort : undefined,
			);
			resolveRun?.();
			if (this.#detachController === detachController) this.#detachController = undefined;
			if (this.#abortController === loopAbortController) {
				this.#state.isStreaming = false;
				this.#state.streamMessage = null;
				this.#state.pendingToolCalls.clear();
				this.#toolFreeTurn = false;
				this.#abortController = undefined;
				this.#runningPrompt = undefined;
				this.#resolveRunningPrompt = undefined;
			}
		}
	}

	/** Publish a run's terminal error message: open it unless streaming already did, then append and close it. */
	#publishRunErrorMessage(errorMsg: AssistantMessage, errorMessage: string, hadAssistantStart: boolean): void {
		if (!hadAssistantStart) {
			this.#state.streamMessage = errorMsg;
			this.#emit({ type: "message_start", message: errorMsg });
		}
		this.#state.streamMessage = null;
		this.appendMessage(errorMsg);
		this.#state.error = errorMessage;
		this.#emit({ type: "message_end", message: errorMsg });
	}

	#emit(e: AgentEvent) {
		for (const listener of this.#listeners) {
			try {
				const result = listener(e) as unknown;
				if (isPromise(result)) {
					result.catch(err => {
						logger.warn("Agent listener rejected", {
							error: err instanceof Error ? err.message : String(err),
						});
					});
				}
			} catch (err) {
				logger.warn("Agent listener threw", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	/**
	 * Emit a Cursor assistant message with buffered exec-channel toolResults.
	 *
	 * Since the Cursor provider now synthesizes `toolCall` content blocks at the
	 * point each exec tool starts (issue #4348), the assistant message content
	 * already interleaves text/thinking with toolCall blocks in execution order.
	 * We emit the message as-is and let the buffered toolResults follow — the
	 * transcript rebuild in `renderSessionContext` pairs them by `toolCallId`.
	 *
	 * Historical note: this used to split the assistant message at
	 * `textLengthAtCall` to interpose toolResults between preamble and
	 * continuation. That workaround existed because native cursor tools had no
	 * toolCall blocks; it also copied `preambleText` into every text block on
	 * multi-text turns, producing duplicated text on replay.
	 */
	async #emitCursorSplitAssistantMessage(assistantMessage: AssistantMessage): Promise<void> {
		const buffer = this.#cursorToolResultBuffer;
		this.#cursorToolResultBuffer = [];
		this.#cursorToolResultDrain = buffer;
		try {
			// Keep the detached batch observable while its transforms finish.
			const pending = buffer.filter(entry => entry.pending !== undefined).map(entry => entry.pending);
			if (pending.length > 0) await Promise.all(pending);

			this.#state.streamMessage = null;
			this.appendMessage(assistantMessage);
			this.#emit({ type: "message_end", message: assistantMessage });

			for (const { toolResult } of buffer) {
				this.#emit({ type: "message_start", message: toolResult });
				this.appendMessage(toolResult);
				this.#emit({ type: "message_end", message: toolResult });
			}
			const additionalContext = joinAdditionalContext(buffer.map(entry => entry.additionalContext));
			if (additionalContext !== undefined) this.#emitCursorAdditionalContext(additionalContext);
		} finally {
			this.#cursorToolResultDrain = undefined;
		}
	}

	/**
	 * Append passive context reported by Cursor exec-channel tools after their
	 * results, mirroring the loop's post-batch developer message. Cursor runs
	 * those tools server-side mid-stream, so the context reaches the next
	 * provider request instead of the current one.
	 */
	#emitCursorAdditionalContext(text: string): AgentMessage {
		const message = createAdditionalContextMessage(text);
		this.#emit({ type: "message_start", message });
		this.appendMessage(message);
		this.#emit({ type: "message_end", message });
		return message;
	}
}
