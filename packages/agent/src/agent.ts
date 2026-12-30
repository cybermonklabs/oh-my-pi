/** Agent class that uses the agent-loop directly.
 * No transport abstraction - calls streamSimple via the loop.
 */
import * as asyncHooks from "node:async_hooks";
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
} from "@oh-my-pi/pi-ai/providers/anthropic-tool-declaration";
import { anthropicStrictnessHashedTools } from "@oh-my-pi/pi-ai/providers/anthropic-tool-schema";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { isOpenAIToolsModel, openAIStrictnessHashedTools } from "@oh-my-pi/pi-ai/providers/openai-tool-strict";
import { strictToolsFallbackHolds } from "@oh-my-pi/pi-ai/providers/provider-fallbacks";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import type { HarmonyAuditEvent } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import {
	abortReasonText,
	agentLoop,
	agentLoopContinue,
	createSyntheticToolResultMessage,
	eventOrderOf,
	modelRequestOf,
	normalizeMessagesForProvider,
	normalizeTools,
	resolveOwnedDialectFromEnv,
	steeringQueueState,
	unpairedToolCallTail,
	withEventOrder,
	withModelRequest,
} from "./agent-loop";
import {
	type AppendOnlyContextManager,
	sameToolKeys,
	type ToolKey,
	toolKeyForPrefix,
	toolSpecsFingerprint,
} from "./append-only-context";
import { holdModelCall } from "./model-call-hold";
import { agentPauseGate } from "./pause";
import { RepeatedPerCallMessages } from "./repeated-per-call-messages";
import { isProviderRefusalMessage } from "./replay-policy";
import { latestToolDeclaration, type RecordedToolDeclaration, SentToolDefinitions } from "./sent-tool-definitions";
import { Tokenizer } from "./tokenizer";
import {
	createAdditionalContextMessage,
	joinAdditionalContext,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
} from "./tool-context";
import type {
	AgentBeforeModelCall,
	AgentContext,
	AgentEvent,
	AgentInputPreparation,
	AgentLoopConfig,
	AgentMessage,
	AgentRouteChange,
	AgentRouteHook,
	AgentRouteStop,
	AgentRunObserver,
	AgentRunRoute,
	AgentSessionRouteHook,
	AgentState,
	AgentTool,
	AgentToolContext,
	AgentTurnEndContext,
	AsideBoundary,
	AsideMessage,
	PreparedModelCall,
	PrepareQueuedMessages,
	ProviderContextRequest,
	QueuedDeliveryHold,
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

const executingRun = new asyncHooks.AsyncLocalStorage<{ agent: Agent; ordinal: number }>();

/**
 * Default convertToLlm: Keep only LLM-compatible replay messages.
 */
function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter((m): m is Message => {
		if (m.role === "assistant") return !isProviderRefusalMessage(m);
		return m.role === "user" || m.role === "developer" || m.role === "toolResult";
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

export class AgentBusyError extends Error {
	constructor(
		message: string = "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
	) {
		super(message);
		this.name = "AgentBusyError";
	}
}
export interface AgentOptions {
	initialState?: Partial<AgentState>;

	/**
	 * Converts AgentMessage[] to LLM-compatible Message[] before each LLM call.
	 * Default filters to user/assistant/toolResult and converts attachments.
	 */
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;

	/**
	 * The text a request to `model` carries in place of each image block, or
	 * `undefined` when it carries the images. Give it the image policy
	 * {@link convertToLlm} applies, so {@link Agent.tokenizer} counts each
	 * image as the request sends it; read on every `tokenizer` access, so a
	 * model switch or a setting change applies at once. Default: images are
	 * charged at their pixel size.
	 */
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

	/**
	 * Optional transform applied to tool call arguments before execution.
	 * Use for deobfuscating secrets or rewriting arguments.
	 */
	transformToolCallArguments?: (args: Record<string, unknown>, toolName: string) => Record<string, unknown>;
	/** Host authorization and telemetry for opt-in speculative tool execution. */
	speculativeToolExecution?: SpeculativeToolExecutionConfig;

	/**
	 * Resolve a tool call whose name matched no advertised tool. Lets hosts
	 * route calls to tools exposed through side transports (e.g. `xd://`
	 * device mounts) instead of failing with "Tool not found".
	 */
	resolveFallbackTool?: (name: string, advertised: readonly AgentTool<any>[]) => AgentTool<any> | undefined;

	/**
	 * Names routable by {@link resolveFallbackTool} that the advertised set
	 * omits (e.g. `xd://` device mounts), used only to suggest a target when a
	 * call misses.
	 */
	suggestFallbackToolNames?: () => Iterable<string>;

	/** Enable intent tracing schema injection/stripping in the harness. */
	intentTracing?: boolean;
	/** Schema description of the injected intent field; `PI_INTENT_DESC` overrides it. Default `concise intent`. */
	intentDescription?: string;
	/**
	 * Strip tool descriptions from provider-bound tool specs (top-level + nested
	 * schema annotations). Use when the full catalog is rendered into the system
	 * prompt so descriptions are not duplicated on the wire. Native tool calling only.
	 */
	pruneToolDescriptions?: boolean;
	/**
	 * Whether requests to `model` prune tool descriptions where {@link pruneToolDescriptions} is on (the prompt
	 * carries them): read for a side request built for another route than the agent's
	 * ({@link Agent.buildSideRequestContext}), which prunes only where that route's own policy does. Omitted: every
	 * model does.
	 */
	pruneToolDescriptionsFor?: (model: Model) => boolean;
	/** Owned tool-calling dialect. Undefined keeps provider-native tool calling. */
	dialect?: Dialect;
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
	 * Cursor exec handlers for local tool execution.
	 */
	cursorExecHandlers?: CursorExecHandlers;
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
	/**
	 * Called with the ordinal the run took as it claimed the agent ({@link Agent.eventOrdinal}), before any hook, gate
	 * or setup step: every event the run emits carries it ({@link eventOrderOf}), so the claimer can tell its run's
	 * events from another run's.
	 */
	onRunClaimed?: (runOrdinal: number) => void;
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
	controller: AbortController | undefined;
	messages: AgentMessage[];
	next: number;
	additional: readonly AgentMessage[];
	/** A stopped model-return run still owns this delivery until its continuation adopts it. */
	handoff?: {
		preparations: readonly AgentInputPreparation[];
		publishedPolicies: readonly AgentMessage[];
	};
	/** Its continuation adopted it but has not taken it into a turn yet: no request holds it. */
	adopted?: true;
}

interface UndeliveredQueuedBatch {
	queue: QueuedMessageQueue;
	/** Whether the socket already sent this live-steering batch. */
	sent: boolean;
	/** Whether a stopped run parked this batch for its continuation: no run holds it. */
	handedOff: boolean;
	messages: readonly AgentMessage[];
	start: number;
}

interface LiveSteeredEntry {
	message: AgentMessage;
	delivery: QueuedMessageDelivery;
	sent: boolean;
	/** Context preparation committed for the batch, carried by its last adopted entry. Never requeued. */
	additional?: readonly AgentMessage[];
}

interface QueuedMessageClaim {
	messages: AgentMessage[];
	controller: AbortController;
}

/** One {@link Agent.holdQueuedDelivery} hold. */
interface QueuedDeliveryHoldState {
	/** {@link QueuedDeliveryHold.completeStaging} ran: the hold ends once none of its staged messages is queued. */
	stagingComplete: boolean;
	ended: boolean;
	resolveEnded: () => void;
}

/** A message a hold staged: an exemption from the holds, taken in staging order. */
interface StagedQueuedMessage {
	message: AgentMessage;
	queue: QueuedMessageQueue;
	hold: QueuedDeliveryHoldState;
}

/**
 * A run in flight. `model` is its route: the model the run started on, then the one its route hook installs
 * ({@link Agent.#chooseRunRoute}) or its session route hook's commit installs ({@link Agent.#chooseSessionRunRoute}),
 * then only a refit of that route ({@link Agent.refitModel}); every request of the run goes to it, whatever
 * {@link Agent.setModel} writes meanwhile. `endsAfterTurn`: the host ended the run at the turn that just ended
 * ({@link Agent.endRunAfterTurn}).
 */
interface AgentRunState {
	model: Model;
	endsAfterTurn: boolean;
}

/**
 * A route an agent prepared without installing it ({@link Agent.prepareModel}): `requested` through the agent's model
 * resolver once (`resolved`), and the tokenizer that counts for `resolved`, built while the agent still held its own
 * model. Only its `owner` installs it ({@link Agent.installPrepared}), and only while the resolver it was prepared
 * with is still the agent's (`resolverRevision`, {@link Agent.modelResolverRevision}).
 */
export interface PreparedModel {
	readonly owner: Agent;
	readonly requested: Model;
	readonly resolved: Model;
	readonly tokenizer: Tokenizer;
	readonly resolverRevision: number;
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

/**
 * Whether `a` and `b` are one route: the same provider, model id, API and upstream routing. The API is part of it: the
 * history a request reads (the compaction boundary it can replay) and the provider state follow the API, and a run's
 * history is built for its route.
 */
function isSameRoute(a: Model, b: Model): boolean {
	return (
		a.provider === b.provider &&
		a.id === b.id &&
		a.api === b.api &&
		Bun.deepEquals(upstreamRouting(a), upstreamRouting(b))
	);
}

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
	#convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	#transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	#transformProviderContext?: (
		context: Context,
		model: Model,
		request?: ProviderContextRequest,
	) => Context | Promise<Context>;
	#sentToolDefinitions = new SentToolDefinitions();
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
				declaration: RecordedToolDeclaration;
				sentRevision: number;
				declared: readonly Tool[];
		  }
		| undefined;
	/** What this Agent's previous main request sent per call; side requests leave it alone. */
	#repeatedPerCallMessages = new RepeatedPerCallMessages();
	#steeringQueue: AgentMessage[] = [];
	#followUpQueue: AgentMessage[] = [];
	/** Holds on the delivery of queued input ({@link holdQueuedDelivery}). */
	#queuedDeliveryHolds = new Set<QueuedDeliveryHoldState>();
	/** The holds' staged messages, in staging order across holds and queues ({@link #settleStagedMessages}). */
	#stagedQueuedMessages: StagedQueuedMessage[] = [];
	/** Takes a hold turned away, counted so a continuation knows it found held input even after the hold ended. */
	#heldTakes = 0;
	/**
	 * Per run, the messages a take of that run returned while a hold was up: handed over together with other input,
	 * they go first. Keyed by the run, so a message parked or requeued into a later run carries no rank there.
	 */
	#stagedTakes = new WeakMap<AbortController, WeakSet<AgentMessage>>();
	#queuedMessageClaims: Partial<Record<QueuedMessageQueue, QueuedMessageClaim>> = {};
	#retryQueuedMessageClaims?: Partial<Record<QueuedMessageQueue, QueuedMessageClaim>>;
	/**
	 * Steering live steering took for the in-flight response (`onLiveSteeringTaken`) that the
	 * transcript has not recorded yet, whether or not the provider accepted it. Kept apart from
	 * {@link #queuedMessageDeliveries}: the loop drops it on abort instead of recording it, so queue
	 * replacement must not drop it too; the run's end requeues whatever it did not record, and
	 * {@link withdrawUndeliveredQueuedMessages} takes it back ahead of an abort.
	 */
	#liveSteered: LiveSteeredEntry[] = [];
	/** Dequeued originals remain recoverable until their transcript events arrive. `additional` is
	 *  the context preparation appended after them, which the transcript records with them. */
	#queuedMessageDeliveries = new Set<QueuedMessageDelivery>();
	/** Partially withdrawn handoff inputs that must open on a fresh preparation. */
	#handoffReprepare = new Map<QueuedMessageQueue, Set<AgentMessage>>();
	#queuedMessageOrder = new WeakMap<AgentMessage, number>();
	#nextQueuedMessageOrder = 0;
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
	#steeringWaiters = new Set<() => void>();
	#queuedMessageGrouping?: (previous: AgentMessage, next: AgentMessage) => boolean;

	#steeringMode: "all" | "one-at-a-time";
	#followUpMode: "all" | "one-at-a-time";
	#interruptMode: "immediate" | "wait";
	#sessionId?: string;
	#deadline?: number;
	#promptCacheKey?: string;
	#metadata?: Record<string, unknown>;
	#metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	#modelResolver?: (model: Model) => Model;
	/** Moved by each {@link setModelResolver}: a route prepared before it was resolved by another resolver. */
	#resolverRevision = 0;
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
	#imagePlaceholder?: (model: Model) => string | undefined;
	#hideThinkingSummary?: boolean;
	#maxRetryDelayMs?: number;
	#getToolContext?: (toolCall?: ToolCallContext) => AgentToolContext | undefined;
	#cursorExecHandlers?: CursorExecHandlers;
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
	#transformToolCallArguments?: (args: Record<string, unknown>, toolName: string) => Record<string, unknown>;
	#speculativeToolExecution?: SpeculativeToolExecutionConfig;
	#resolveFallbackTool?: (name: string, advertised: readonly AgentTool<any>[]) => AgentTool<any> | undefined;
	#suggestFallbackToolNames?: () => Iterable<string>;
	#intentTracing: boolean;
	#intentDescription?: string;
	#pruneToolDescriptions: boolean;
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
	#beforeModelCall?: AgentBeforeModelCall;
	#additionalBeforeModelCalls = new Set<AgentBeforeModelCall>();
	#routeHook?: AgentRouteHook;
	#onRouteChange?: AgentRouteChange;
	/** The host's two-step route hook ({@link setSessionRouteHook}); while set, it alone chooses each run's route. */
	#sessionRouteHook?: AgentSessionRouteHook;
	/** The stop the last run ended with when its route hook let no request go out (`agent_end.stop`). */
	#lastRunStop?: AgentRouteStop;
	/** Model requests this agent's loops have made ({@link modelRequests}). */
	#modelRequests = 0;
	/** Ordinals this agent's runs and model requests took as each started, in one sequence ({@link eventOrdinal}). */
	#ordinals = 0;
	/** The ordinal a continuation's run took as it claimed the agent, until its loop starts ({@link #runLoop}). */
	#claimedRunOrdinal: number | undefined;
	/** The newest model request whose reply has not been emitted yet: a run that throws ends on its reply. */
	#unansweredRequest: number | undefined;
	/** The run in flight ({@link AgentRunState}); a run that ends clears it unless a newer run replaced it. */
	#run?: AgentRunState;
	/** Runs that took an ordinal and have not ended, with what the observer has heard of each ({@link setRunObserver}). */
	readonly #liveRuns = new Map<number, { sent: boolean; retired: boolean }>();
	#runObserver?: AgentRunObserver;
	#asideMessageProvider?: (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>;
	#missingContextMessageProvider?: AgentLoopConfig["getMissingContextMessages"];
	#telemetry?: AgentLoopConfig["telemetry"];
	#appendOnlyContext?: AppendOnlyContextManager;
	#beforeQueuedMessageDequeueHooks = new Set<(signal?: AbortSignal) => Promise<void> | void>();
	#beforeModelCallHooks = new Set<
		(
			signal: AbortSignal | undefined,
			context: AgentContext,
			dependsOnWithdrawableInput: boolean,
		) => Promise<void> | void
	>();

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
	 * Consulted synchronously whenever queued messages are removed for delivery and
	 * told about claimed messages that went back undelivered (see {@link QueuedMessageGate}).
	 * Unset, batches are taken as they are.
	 */
	queuedMessageGate?: QueuedMessageGate;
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
		this.#cursorExecHandlers = opts.cursorExecHandlers;
		this.#getCursorTools = opts.getCursorTools;
		this.#cursorOnToolResult = opts.cursorOnToolResult;
		this.#cwd = opts.cwd;
		this.#cwdResolver = opts.cwdResolver;
		this.#kimiApiFormat = opts.kimiApiFormat;
		this.#kimiApiFormatResolver = opts.kimiApiFormatResolver;
		this.#preferWebsockets = opts.preferWebsockets;
		this.#transformToolCallArguments = opts.transformToolCallArguments;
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
		const active = normalizeTools(tools, { injectIntent: intentTracing, intentDescription, pruneDescriptions }) ?? [];
		const declared = this.#declaredFrom(active, declaration);
		const fingerprint = this.#fingerprintModelCallTools(declared, anthropicWire, openAIWire, strictFallback);
		if (toolKeys !== undefined) {
			this.#declaredToolsMemo = {
				model,
				toolKeys,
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
		if (!declaration) return tools;
		const sentRevision = this.#sentToolDefinitions.revision;
		const toolKeys = tools.map(toolKeyForPrefix);
		const memo = this.#declaredToolsListMemo;
		if (
			memo !== undefined &&
			sameToolKeys(memo.toolKeys, toolKeys) &&
			memo.declaration === declaration &&
			memo.sentRevision === sentRevision
		) {
			return memo.declared;
		}
		const declared = this.#declaredFrom(tools, declaration);
		this.#declaredToolsListMemo = { toolKeys, declaration, sentRevision, declared };
		return declared;
	}

	/**
	 * The tools a main request with the `active` tools declares: under a kept `declaration`, in its wire order, each
	 * withdrawn tool it holds as this agent last sent it, none when `active` is empty
	 * ({@link SentToolDefinitions.inactiveFor}, {@link anthropicDeclaredTools}); `active` itself without one.
	 */
	#declaredFrom(active: readonly Tool[], declaration: RecordedToolDeclaration | undefined): readonly Tool[] {
		return declaration
			? anthropicDeclaredTools(active, this.#sentToolDefinitions.inactiveFor(declaration, active), declaration)
			: active;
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
	 * replayed-reasoning reader changes (see {@link setModel}), its Responses
	 * session turns cold or warm, or the text its requests carry for images
	 * ({@link imagePlaceholderFor}) changes, so callers must not cache it
	 * across model switches or requests.
	 */
	get tokenizer(): Tokenizer {
		// The provider warms or closes a session inside a request, and the image
		// placeholder follows host settings, so both are read here rather than
		// only on model switches.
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

	/**
	 * The text this agent's requests to `model` carry in place of each image
	 * block, or `undefined` when they carry the images
	 * ({@link AgentOptions.imagePlaceholder}).
	 */
	imagePlaceholderFor(model: Model): string | undefined {
		return this.#imagePlaceholder?.(model);
	}

	/**
	 * Swap the tokenizer only when the encoding, image or thinking-replay
	 * pricing, replayed-reasoning reader, native-history replay state or image
	 * placeholder actually changes, so the warm per-message memo survives
	 * same-pricing model switches.
	 */
	#syncTokenizer(model: Model | null | undefined): void {
		this.#tokenizer = this.#tokenizerFor(model);
	}

	/**
	 * The tokenizer that counts for `model` with this agent's native-history replay state and the host's image
	 * placeholder for it ({@link imagePlaceholderFor}, which gets `model` as its argument): the current one when it
	 * counts alike, else a new one. Writes nothing.
	 */
	#tokenizerFor(model: Model | null | undefined): Tokenizer {
		const options = {
			nativeHistoryReplay: openAIResponsesReplaysNativeHistory(model, this.#providerSessionState),
			imagePlaceholder: model ? this.imagePlaceholderFor(model) : undefined,
		};
		return this.#tokenizer.countsAlike(model, options) ? this.#tokenizer : new Tokenizer(model, options);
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
				injectIntent: this.#intentTracing,
				intentDescription: this.#intentDescription,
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
			ticket,
		}: { model?: Model; systemPrompt?: string[]; ticket?: object } = {},
	): Promise<Context> {
		if (!model) throw new Error("No active model on agent");
		const tools = this.normalizeNativeTools(model);
		const messages = normalizeMessagesForProvider(llmMessages, model);
		let context: Context = { systemPrompt, messages, tools };
		// Side requests reuse the main loop's sent definitions without recording their own; attached before the
		// transform too, so a request-size clamp in it measures them.
		context = this.#sentToolDefinitions.withInactiveTools(context);
		if (this.#transformProviderContext) {
			context = await this.#transformProviderContext(
				context,
				model,
				ticket ? { ...SIDE_REQUEST, ticket } : SIDE_REQUEST,
			);
		}
		context = this.#sentToolDefinitions.withInactiveTools(context);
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

	/** Register an independently removable hook that runs before queued messages are consumed. */
	addBeforeQueuedMessageDequeueHook(hook: (signal?: AbortSignal) => Promise<void> | void): () => void {
		const registration = (signal?: AbortSignal) => hook(signal);
		this.#beforeQueuedMessageDequeueHooks.add(registration);
		return () => this.#beforeQueuedMessageDequeueHooks.delete(registration);
	}

	/** Register an independently removable hook that runs immediately before each model call, with the
	 *  loop's live context (mutating `context.messages` changes what this and later calls send). */
	addBeforeModelCallHook(
		hook: (
			signal: AbortSignal | undefined,
			context: AgentContext,
			dependsOnWithdrawableInput: boolean,
		) => Promise<void> | void,
	): () => void {
		const registration: Parameters<Agent["addBeforeModelCallHook"]>[0] = (
			signal,
			context,
			dependsOnWithdrawableInput,
		) => hook(signal, context, dependsOnWithdrawableInput);
		this.#beforeModelCallHooks.add(registration);
		return () => this.#beforeModelCallHooks.delete(registration);
	}

	async #runBeforeModelCallHooks(
		signal: AbortSignal | undefined,
		context: AgentContext,
		dependsOnWithdrawableInput: boolean,
	): Promise<void> {
		for (const hook of this.#beforeModelCallHooks) await hook(signal, context, dependsOnWithdrawableInput);
	}

	async #runBeforeQueuedMessageDequeueHooks(signal?: AbortSignal): Promise<void> {
		for (const hook of this.#beforeQueuedMessageDequeueHooks) await hook(signal);
	}

	/**
	 * `options.wake`: the take of a follow-up wake, which takes nothing when a hold began while the hooks ran (staged
	 * input stays for the hold's owner); `options.accept` is the wake's eligibility check.
	 */
	async #dequeueQueuedMessagesAfterHooks(
		queue: QueuedMessageQueue,
		signal: AbortSignal,
		options?: { wake?: boolean; accept?: (batch: readonly AgentMessage[]) => boolean },
	): Promise<AgentMessage[]> {
		const queueList = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
		if (signal.aborted || queueList.length === 0) return [];
		// Under a hold, a take with no staged message due runs no hook: it would take nothing.
		if (this.isQueuedDeliveryHeld && this.#stagedBatch(queue, queueList).length === 0) {
			this.#heldTakes++;
			return [];
		}
		await this.#runBeforeQueuedMessageDequeueHooks(signal);
		if (signal.aborted) {
			this.onEmptyQueuedMessageDequeue?.();
			return [];
		}
		if (options?.wake && this.isQueuedDeliveryHeld) {
			this.#heldTakes++;
			this.onEmptyQueuedMessageDequeue?.();
			return [];
		}
		const messages = await this.#prepareQueuedMessageBatch(queue, signal, options?.accept);
		if (messages.length === 0) this.onEmptyQueuedMessageDequeue?.();
		return messages;
	}

	async #prepareQueuedMessageBatch(
		queue: QueuedMessageQueue,
		signal: AbortSignal,
		accept?: (batch: readonly AgentMessage[]) => boolean,
	): Promise<AgentMessage[]> {
		for (;;) {
			if (this.#queuedMessageClaims[queue]) return [];
			// Read at every take, after the hooks' awaits and on every retry: under a hold only staged messages leave.
			const held = this.isQueuedDeliveryHeld;
			const messages =
				queue === "steering" ? this.#dequeueSteeringMessages() : this.#dequeueFollowUpMessages(accept);
			const prepare = this.prepareQueuedMessages;
			if (messages.length === 0) {
				const left = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
				if (held && left.length > 0) this.#heldTakes++;
				return messages;
			}
			const runController = this.#abortController;
			if (!prepare) {
				this.#trackQueuedMessageDelivery({ queue, controller: runController, messages, next: 0, additional: [] });
				if (held) this.#markStagedTake(runController, messages);
				this.#emitQueueChanged();
				return messages;
			}

			const claim: QueuedMessageClaim = { messages, controller: new AbortController() };
			this.#queuedMessageClaims[queue] = claim;
			const preparationSignal = AbortSignal.any([signal, claim.controller.signal]);
			this.#emitQueueChanged();
			let retry = false;
			try {
				const preparation = await prepare(messages, preparationSignal, queue);
				signal.throwIfAborted();
				// A hold that started while the batch prepared turns the claim away before it commits, unless the batch
				// is the next staged one: the `finally` puts it back at the front of its queue, still visible and editable.
				if (
					this.isQueuedDeliveryHeld &&
					this.#queuedMessageClaims[queue] === claim &&
					!this.#isNextStagedBatch(messages)
				) {
					this.#heldTakes++;
					return [];
				}
				if (!preparationSignal.aborted && this.#queuedMessageClaims[queue] === claim) {
					const additional = preparation?.commit();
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
						if (
							preparation?.publishedSystemPrompt &&
							runController &&
							this.#inputPreparations.has(runController)
						) {
							let policies = this.#publishedInputPolicies.get(runController);
							if (!policies) this.#publishedInputPolicies.set(runController, (policies = new WeakSet()));
							for (const message of messages) policies.add(message);
						}
						this.#trackQueuedMessageDelivery({
							queue,
							controller: runController,
							messages,
							next: 0,
							additional: additional ?? [],
						});
						if (held) this.#markStagedTake(runController, messages);
						this.#emitQueueChanged();
						return additional?.length ? [...messages, ...additional] : messages;
					}
				}
			} catch (error) {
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

	/** Record `messages` as a take the run `controller` made while a hold was up ({@link #stagedTakes}). */
	#markStagedTake(controller: AbortController | undefined, messages: readonly AgentMessage[]): void {
		if (!controller) return;
		let taken = this.#stagedTakes.get(controller);
		if (!taken) this.#stagedTakes.set(controller, (taken = new WeakSet()));
		for (const message of messages) taken.add(message);
	}

	#cancelQueuedMessagePreparation(queue: QueuedMessageQueue, restore = false): void {
		if (!restore) {
			this.#handoffReprepare.delete(queue);
			if (this.#retryQueuedMessageClaims) delete this.#retryQueuedMessageClaims[queue];
			for (const delivery of this.#queuedMessageDeliveries) {
				// No pending view lists handed-off input, parked or adopted by a continuation that has not taken it
				// into a turn, so a replaced queue keeps it.
				if (delivery.queue === queue && !delivery.handoff && !delivery.adopted) {
					this.#queuedMessageDeliveries.delete(delivery);
				}
			}
		}
		this.#cancelQueuedMessageClaim(queue, restore);
	}

	/**
	 * Clearing `queue` removes the handed-off input no turn has taken yet, parked or adopted by its continuation, and
	 * releases the gate's claim on it. A continuation left with nothing to answer then sends no request.
	 */
	#dropHandoffInput(queue: QueuedMessageQueue): void {
		let dropped: AgentMessage[] | undefined;
		for (const delivery of this.#queuedMessageDeliveries) {
			if ((!delivery.handoff && !delivery.adopted) || delivery.queue !== queue) continue;
			this.#queuedMessageDeliveries.delete(delivery);
			dropped ??= [];
			for (let i = delivery.next; i < delivery.messages.length; i++) dropped.push(delivery.messages[i]);
		}
		if (dropped) this.queuedMessageGate?.release(dropped);
	}

	#cancelQueuedMessageClaim(queue: QueuedMessageQueue, restore = false): void {
		const claim = this.#queuedMessageClaims[queue];
		if (!claim) return;
		delete this.#queuedMessageClaims[queue];
		this.queuedMessageGate?.release(claim.messages);
		if (restore) {
			if (queue === "steering") {
				this.#steeringQueue = [...claim.messages, ...this.#steeringQueue];
				this.#notifySteeringWaiters();
			} else {
				this.#followUpQueue = [...claim.messages, ...this.#followUpQueue];
			}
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
		for (const message of messages) {
			if (!this.#queuedMessageOrder.has(message))
				this.#queuedMessageOrder.set(message, this.#nextQueuedMessageOrder++);
		}
		for (const message of delivery.additional) {
			if (!this.#queuedMessageOrder.has(message))
				this.#queuedMessageOrder.set(message, this.#nextQueuedMessageOrder++);
		}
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
	 * Park still-unaccepted deliveries without releasing their claims. Re-running
	 * queue preparation would repeat prewalk and lose its pending decision.
	 */
	#handoffQueuedMessages(controller: AbortController, inputs: readonly AgentMessage[]): AgentMessage[] {
		const included = new Set(inputs);
		const live = new Map<QueuedMessageDelivery, AgentMessage[]>();
		this.#liveSteered = this.#liveSteered.filter(entry => {
			if (entry.delivery.controller !== controller || !included.has(entry.message)) return true;
			let messages = live.get(entry.delivery);
			if (!messages) live.set(entry.delivery, (messages = []));
			messages.push(entry.message);
			return false;
		});
		for (const [delivery, messages] of live) {
			this.#queuedMessageDeliveries.add({
				queue: delivery.queue,
				controller,
				messages,
				next: 0,
				additional: delivery.additional,
			});
		}
		const staged = this.#inputPreparations.get(controller);
		const policies = this.#publishedInputPolicies.get(controller);
		const transferred: AgentMessage[] = [];
		const retry: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.controller !== controller || delivery.handoff) continue;
			const pending = delivery.messages.slice(delivery.next);
			if (!pending.some(message => included.has(message))) continue;
			const preparations: AgentInputPreparation[] = [];
			for (const message of pending) {
				const preparation = staged?.get(message);
				if (preparation && !preparations.includes(preparation)) preparations.push(preparation);
			}
			if (preparations.some(preparation => preparation.owners.some(owner => !pending.includes(owner)))) {
				// Withdrawal raced the gate. A partial batch cannot use a policy
				// prepared from its former owners.
				retry[delivery.queue].push(...pending);
				this.#queuedMessageDeliveries.delete(delivery);
			} else {
				delivery.handoff = { preparations, publishedPolicies: pending.filter(message => policies?.has(message)) };
			}
			transferred.push(...pending.filter(message => included.has(message)));
			transferred.push(...delivery.additional.filter(message => included.has(message)));
		}
		this.#requeuePartialHandoffs(retry);
		return transferred;
	}

	#requeuePartialHandoffs(retry: Record<QueuedMessageQueue, AgentMessage[]>): void {
		if (!retry.steering.length && !retry.followUp.length) return;
		this.queuedMessageGate?.release([...retry.steering, ...retry.followUp]);
		for (const queue of ["steering", "followUp"] as const) {
			if (retry[queue].length) {
				let pending = this.#handoffReprepare.get(queue);
				if (!pending) this.#handoffReprepare.set(queue, (pending = new Set()));
				for (const message of retry[queue]) pending.add(message);
			}
		}
		this.#steeringQueue = [...retry.steering, ...this.#steeringQueue];
		this.#followUpQueue = [...retry.followUp, ...this.#followUpQueue];
		if (retry.steering.length) this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	#forgetHandoffReprepare(queue: QueuedMessageQueue, message: AgentMessage): void {
		const pending = this.#handoffReprepare.get(queue);
		if (pending?.delete(message) && pending.size === 0) this.#handoffReprepare.delete(queue);
	}

	/** Adopt parked deliveries before the next route is chosen; that run rebuilds their context. */
	#adoptHandedOffQueuedMessages(controller: AbortController): AgentMessage[] | undefined {
		let messages: AgentMessage[] | undefined;
		for (const delivery of this.#queuedMessageDeliveries) {
			const handoff = delivery.handoff;
			if (!handoff) continue;
			delivery.controller = controller;
			delete delivery.handoff;
			delivery.adopted = true;
			for (const preparation of handoff.preparations) this.#stageInputContext(controller, preparation);
			if (handoff.publishedPolicies.length > 0) {
				let policies = this.#publishedInputPolicies.get(controller);
				if (!policies) this.#publishedInputPolicies.set(controller, (policies = new WeakSet()));
				for (const message of handoff.publishedPolicies) policies.add(message);
			}
			this.#trackQueuedMessageDelivery(delivery);
			messages ??= [];
			for (let i = delivery.next; i < delivery.messages.length; i++) messages.push(delivery.messages[i]);
			messages.push(...delivery.additional);
		}
		return messages;
	}

	/** The continuation took its adopted input into a turn: its request holds it now, as any input a run dequeued. */
	#takeAdoptedQueuedMessages(controller: AbortController): void {
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.controller === controller) delete delivery.adopted;
		}
	}

	/**
	 * Park again adopted input the run has not taken into a turn (a hold began after the run adopted it): no run holds
	 * it until a run adopts it, and it keeps its preparation.
	 */
	#reparkAdoptedQueuedMessages(controller: AbortController, messages: readonly AgentMessage[]): void {
		this.#handoffQueuedMessages(controller, messages);
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.controller === controller && delivery.handoff) delete delivery.adopted;
		}
	}

	/** Whether a stopped run has parked unaccepted input in `queue` for its continuation. */
	hasHandedOffQueuedMessages(queue?: QueuedMessageQueue, matches?: (message: AgentMessage) => boolean): boolean {
		for (const delivery of this.#queuedMessageDeliveries) {
			if (!delivery.handoff || (queue !== undefined && delivery.queue !== queue)) continue;
			for (let index = delivery.next; index < delivery.messages.length; index++) {
				if (!matches || matches(delivery.messages[index])) return true;
			}
		}
		return false;
	}

	/** The oldest parked batch of a queue, for the same eligibility checks as a queued batch. */
	peekHandedOffQueuedBatch(queue: QueuedMessageQueue): readonly AgentMessage[] | undefined {
		for (const delivery of this.#queuedMessageDeliveries) {
			if (!delivery.handoff || delivery.queue !== queue || delivery.next >= delivery.messages.length) continue;
			return delivery.next === 0 ? delivery.messages : delivery.messages.slice(delivery.next);
		}
		return undefined;
	}

	#restoreUndeliveredQueuedMessages(controller: AbortController): void {
		if (this.#queuedInputEmissions?.controller === controller) this.#queuedInputEmissions = undefined;
		if (this.#queuedMessageDeliveries.size === 0 && this.#liveSteered.length === 0) return;
		const restored: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
		// Live steering was taken before anything the run still holds undelivered.
		this.#liveSteered = this.#liveSteered.filter(entry => {
			if (entry.delivery.controller !== controller) return true;
			if (entry.message.role === "user") delete entry.message.liveSteered;
			restored.steering.push(entry.message);
			return false;
		});
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.controller !== controller || (delivery.handoff && !controller.signal.aborted)) continue;
			this.#queuedMessageDeliveries.delete(delivery);
			for (let i = delivery.next; i < delivery.messages.length; i++) {
				restored[delivery.queue].push(delivery.messages[i]);
			}
		}
		if (restored.steering.length === 0 && restored.followUp.length === 0) return;
		this.queuedMessageGate?.release([...restored.steering, ...restored.followUp]);
		if (restored.steering.length > 0) {
			this.#steeringQueue = [...restored.steering, ...this.#steeringQueue];
			this.#notifySteeringWaiters();
		}
		if (restored.followUp.length > 0) this.#followUpQueue = [...restored.followUp, ...this.#followUpQueue];
		this.#emitQueueChanged();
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
				last = { message, delivery, sent: false };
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

	#markLiveSteeringSent(originals: readonly AgentMessage[]): void {
		if (originals.length === 0) return;
		const sent = originals.length > 1 ? new Set(originals) : undefined;
		for (const entry of this.#liveSteered) {
			if (!entry.sent && (sent ? sent.has(entry.message) : originals[0] === entry.message)) entry.sent = true;
		}
	}

	/**
	 * Take back dequeued input the transcript has not recorded yet, ahead of an abort (Esc restores
	 * it to the editor): steering live steering took for the in-flight response, then each batch
	 * dequeued for the next model call, oldest first. The aborted run then neither records it (or
	 * the context prepared for it) nor requeues it.
	 * A filtered withdrawal leaves live steering that was sent with the run.
	 * The unfiltered form still takes it back for native queue restoration.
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
			if ((matches && entry.sent) || !shouldWithdraw(message)) {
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
		this.#withdrawFromDeliveries(shouldWithdraw, withdrawn, false, matches !== undefined);
		if (withdrawn.steering.length > 0 || withdrawn.followUp.length > 0) {
			this.queuedMessageGate?.release([...withdrawn.steering, ...withdrawn.followUp]);
		}
		// Only live-steered input still appears in the queue display.
		if (keptLive) this.#emitQueueChanged();
		return withdrawn;
	}

	/**
	 * Take the input `shouldWithdraw` matches out of the queue deliveries, oldest first, into `withdrawn`;
	 * `handedOffOnly` leaves the deliveries a run holds alone. `filtered` keeps a partly taken delivery's
	 * context with the run once its first record went out.
	 */
	#withdrawFromDeliveries(
		shouldWithdraw: (message: AgentMessage) => boolean,
		withdrawn: Record<QueuedMessageQueue, AgentMessage[]>,
		handedOffOnly: boolean,
		filtered: boolean,
	): void {
		const retry: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
		for (const delivery of this.#queuedMessageDeliveries) {
			if (handedOffOnly && !delivery.handoff) continue;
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
			if (
				kept.length > 0 &&
				delivery.handoff?.preparations.some(preparation => preparation.owners.some(owner => !kept.includes(owner)))
			) {
				// A preparation owns its whole batch. Re-prepare the surviving subset,
				// rather than publishing a policy built from a withdrawn owner.
				retry[delivery.queue].push(...kept);
				this.#queuedMessageDeliveries.delete(delivery);
			} else if (kept.length > 0) {
				delivery.messages = kept;
				delivery.next = 0;
			} else {
				if (!filtered || delivery.next === 0) this.#suppressRunMessages(delivery.controller, delivery.additional);
				this.#queuedMessageDeliveries.delete(delivery);
			}
		}
		this.#requeuePartialHandoffs(retry);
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

	/**
	 * Install or replace the host pre-model-call gate; pass `undefined` to
	 * remove it. Gates are sampled when a run starts: installing the first
	 * gate while a run is in flight takes effect on the next run. Each call
	 * passes the gate the request's route and whether it opens a new turn
	 * ({@link AgentModelCall}).
	 */
	setBeforeModelCall(fn: AgentBeforeModelCall | undefined): void {
		this.#beforeModelCall = fn;
	}

	/**
	 * Add a pre-model callback without replacing callbacks owned by the host.
	 * Returns a disposer that removes only this callback. Like
	 * {@link setBeforeModelCall}, the first gate installed while a run is in
	 * flight takes effect on the next run. The host gate runs first, then each
	 * added gate in the order added, each with the same call; the first stop wins.
	 */
	addBeforeModelCall(fn: AgentBeforeModelCall): () => void {
		this.#additionalBeforeModelCalls.add(fn);
		return () => {
			this.#additionalBeforeModelCalls.delete(fn);
		};
	}

	/**
	 * Install or replace the hook that chooses the route serving each run ({@link AgentRouteHook}), and the host's
	 * step that follows a route change ({@link AgentRouteChange}); on this plain path the agent installs the chosen
	 * route and effort itself before that step. `undefined` removes both, and the session route hook too
	 * ({@link setSessionRouteHook}): a host's dispose clears every route hook with it. Sampled when a run starts.
	 *
	 * Throws when this agent has a session route hook: a plain hook beside it would install routes around the commit
	 * its host owns.
	 */
	setRouteHook(hook: AgentRouteHook | undefined, onRouteChange?: AgentRouteChange): void {
		if (hook !== undefined && this.#sessionRouteHook) {
			throw new Error(
				"This agent has a session route hook; a plain route hook would install routes around its commit",
			);
		}
		this.#routeHook = hook;
		this.#onRouteChange = hook ? onRouteChange : undefined;
		if (hook === undefined) this.#sessionRouteHook = undefined;
	}

	/**
	 * Install, replace or (`undefined`) remove the route hook of a host that commits its own selections
	 * ({@link AgentSessionRouteHook}). While it is set it alone chooses each run's route, and the agent writes no route
	 * and no effort itself: the hook's commit installs them. Sampled when a run starts.
	 */
	setSessionRouteHook(hook: AgentSessionRouteHook | undefined): void {
		this.#sessionRouteHook = hook;
	}

	/**
	 * The stop the last run ended with when its route hook let no request go out ({@link AgentRouteStop}), until
	 * the next run starts; undefined after a run that sent its requests.
	 */
	get lastRunStop(): AgentRouteStop | undefined {
		return this.#lastRunStop;
	}

	/**
	 * How many model requests this agent's loops have made: the number of the newest. Each reply carries the number of
	 * the request it answers on its `message_end` ({@link modelRequestOf}), so a reply whose handling ends after newer
	 * requests went out can tell that it is older.
	 */
	get modelRequests(): number {
		return this.#modelRequests;
	}

	/**
	 * The newest ordinal a run or a model request of this agent took. Each run takes one when it starts, before any gate,
	 * hook or setup step, and each request the next when it goes out; every event a run emits carries its place
	 * ({@link eventOrderOf}), so one that happened before a newer run or request started can tell that it is older.
	 */
	get eventOrdinal(): number {
		return this.#ordinals;
	}

	/** The run executing this work, including tool calls dispatched inside a provider request. */
	static executingRunOrdinal(agent: Agent | undefined): number | undefined {
		const scope = executingRun.getStore();
		if (!agent || scope?.agent !== agent) return undefined;
		const run = agent.#liveRuns.get(scope.ordinal);
		return run && !run.retired ? scope.ordinal : undefined;
	}

	/**
	 * Reports what happens to each run of this agent ({@link AgentRunObserver}), synchronously, as it happens; `undefined`
	 * stops the reports. One observer at a time; a report that throws is logged and changes nothing for the run.
	 */
	setRunObserver(observer: AgentRunObserver | undefined): void {
		this.#runObserver = observer;
	}

	#reportRun(report: keyof AgentRunObserver, run: number): void {
		const observer = this.#runObserver;
		if (!observer) return;
		try {
			observer[report](run);
		} catch (error) {
			logger.warn("Agent run observer threw", {
				report,
				run,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#runStarted(run: number): void {
		this.#liveRuns.set(run, { sent: false, retired: false });
		this.#reportRun("started", run);
	}

	/** Evidence that a request of `run` left ({@link AgentLoopConfig.onRequestEvidence}): reported once per run. */
	#runSent(run: number): void {
		const state = this.#liveRuns.get(run);
		if (!state || state.sent || state.retired) return;
		state.sent = true;
		this.#reportRun("sent", run);
	}

	/** The run is over; reported once, by whichever of its `finally` blocks runs first. */
	#runEnded(run: number): void {
		if (!this.#liveRuns.delete(run)) return;
		this.#reportRun("ended", run);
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
	 */
	async #chooseRunRoute(hook: AgentRouteHook, run: AgentRunState, signal: AbortSignal): Promise<AgentRunRoute> {
		const from = run.model;
		const choice = await hook({ model: from, signal });
		if (!("model" in choice)) return choice;
		if (signal.aborted) return {};
		if ("thinkingLevel" in choice) {
			this.setThinkingLevel(choice.thinkingLevel);
			this.setDisableReasoning(choice.disableReasoning === true);
		}
		if (choice.model === from) return {};
		const resumedTail = unpairedToolCallTail(this.#state.messages);
		this.setModel(choice.model, choice.adopted === true ? { resolved: true } : undefined);
		const to = this.#state.model ?? choice.model;
		run.model = to;
		const stop = await this.#onRouteChange?.({ from, to, signal });
		if (resumedTail && !unpairedToolCallTail(this.#state.messages)) this.#state.messages.push(resumedTail);
		if (stop) return { blocked: stop };
		return { history: this.#state.messages.slice() };
	}

	/**
	 * The run's route through a session route hook ({@link setSessionRouteHook}): the host prepares a candidate
	 * (async, nothing visible changed; a throw ends the run with an assistant error and no route stop), then commits it
	 * (sync). The agent writes no route and no effort itself here: the commit installs route, effort and history
	 * together, or keeps the route (with only a new effort when it changed one), or asks for another preparation when
	 * what the candidate was built from moved. A `wait` or `blocked` preparation is the run's answer as it is, and no
	 * commit follows it.
	 *
	 * A resumed tail of unpaired tool calls goes back at the end of an installed route's history, as on the plain path
	 * ({@link #chooseRunRoute}).
	 */
	async #chooseSessionRunRoute(
		hook: AgentSessionRouteHook,
		run: AgentRunState,
		signal: AbortSignal,
	): Promise<AgentRunRoute> {
		for (;;) {
			const prepared = await hook.prepare({ model: run.model, signal });
			if (!("kind" in prepared)) return prepared;
			if (signal.aborted) return {};
			const resumedTail = unpairedToolCallTail(this.#state.messages);
			const commit = hook.commit(prepared, { model: run.model, signal });
			if ("blocked" in commit) return commit;
			if (commit.kind === "retry") continue;
			if (commit.kind === "kept") return {};
			run.model = commit.model;
			if (!resumedTail) return { history: commit.history };
			if (!unpairedToolCallTail(this.#state.messages)) this.#state.messages.push(resumedTail);
			if (unpairedToolCallTail(commit.history)) return { history: commit.history };
			return { history: [...commit.history, resumedTail] };
		}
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

	/**
	 * Applies and sends an event from outside the agent's runs. An assistant reply takes an ordinal of its own as it
	 * arrives ({@link eventOrderOf}, marked external): it comes after every run, request and external reply before it.
	 * An event the caller stamped stays external too: nothing from outside the runs speaks for a run.
	 */
	emitExternalEvent(event: AgentEvent) {
		const stamped = eventOrderOf(event);
		if (stamped) {
			if (!stamped.external) withEventOrder(event, { ...stamped, external: true });
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const ordinal = ++this.#ordinals;
			withEventOrder(event, { run: ordinal, ordinal, external: true });
		}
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
	setModel(model: Model, options?: { resolved?: boolean }) {
		// Sessions may start with no model selected (`initialState.model: undefined`). `options.resolved` marks a
		// model the caller already ran the resolver on (a route hook's `adopted` choice): resolving it again would
		// move a non-idempotent resolver off the route the caller installed.
		const resolved = model ? (options?.resolved ? model : this.resolveModel(model)) : model;
		this.#state.model = resolved;
		this.#syncTokenizer(resolved);
	}

	/**
	 * Prepares `route` without installing it ({@link PreparedModel}): the model resolver once (none when
	 * `options.resolved` marks a model the caller already resolved), and the tokenizer for the resolved model, whose
	 * image placeholder the host's callback answers with that model as its argument while the agent still holds its
	 * own. Writes nothing; a throw (the resolver's, the callback's) leaves the agent as it was.
	 */
	prepareModel(route: Model, options?: { resolved?: boolean }): PreparedModel {
		const resolved = options?.resolved ? route : this.resolveModel(route);
		return {
			owner: this,
			requested: route,
			resolved,
			tokenizer: this.#tokenizerFor(resolved),
			resolverRevision: this.#resolverRevision,
		};
	}

	/**
	 * Installs a route this agent prepared ({@link prepareModel}) as two plain assignments, the model and its
	 * tokenizer: no resolver and no host callback runs, so nothing observes the agent between them. Throws, and
	 * installs nothing, when another agent prepared it or the model resolver changed since
	 * ({@link modelResolverRevision}).
	 */
	installPrepared(prepared: PreparedModel): void {
		if (prepared.owner !== this) throw new Error("This prepared model belongs to another agent");
		if (prepared.resolverRevision !== this.#resolverRevision) {
			throw new Error("The model resolver changed after this model was prepared; prepare it again");
		}
		this.#state.model = prepared.resolved;
		this.#tokenizer = prepared.tokenizer;
	}

	/** Moves at each {@link setModelResolver}; a route prepared at another revision is not installed. */
	get modelResolverRevision(): number {
		return this.#resolverRevision;
	}

	/**
	 * The model the agent adopts for `model` ({@link setModel}, {@link refitModel}): `model` through the model resolver
	 * when one is set ({@link setModelResolver}), which may put it on another route. A host that compares the route
	 * serving with a model it asks for compares this.
	 */
	resolveModel(model: Model): Model {
		return this.#modelResolver ? this.#modelResolver(model) : model;
	}

	/**
	 * Refits the agent's model with `model`, newer metadata of the same route (a context window a setting or a probe
	 * changed), adopted through the model resolver as {@link setModel} adopts a model; a run in flight on that route goes
	 * on with it. Returns false, and changes nothing, when `model` or the model the resolver makes of it is another
	 * route ({@link isSameRoute}: another API is one), or the agent holds no model: a refit never changes the route, the
	 * agent's or a run's, so a run's requests always read the history built for its API.
	 */
	refitModel(model: Model): boolean {
		const current = this.#state.model;
		if (!current || !isSameRoute(current, model)) return false;
		const refitted = this.resolveModel(model);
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
	 * current model to another route (another upstream or API) leaves it, and a run in
	 * flight, on its route; the next model the agent adopts takes the resolver's.
	 * `undefined` adopts models as given from now on.
	 */
	setModelResolver(resolver: ((model: Model) => Model) | undefined): void {
		this.#modelResolver = resolver;
		this.#resolverRevision++;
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
	 *  a consistent snapshot across enqueue, preparation, delivery, and restore.
	 *  The delivery holds follow the transition first ({@link #settleStagedMessages}). */
	#emitQueueChanged(): void {
		this.#settleStagedMessages();
		for (const listener of this.#queueListeners) {
			try {
				listener();
			} catch (err) {
				logger.warn("Agent queue listener threw", {
					error: err instanceof Error ? err.message : String(err),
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
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	replaceQueues(steering: AgentMessage[], followUp: AgentMessage[]) {
		this.#steeringQueue = steering.slice();
		this.#followUpQueue = followUp.slice();
		this.#cancelQueuedMessagePreparation("steering");
		this.#cancelQueuedMessagePreparation("followUp");
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	/**
	 * Replace one pending queue without changing the other queue.
	 *
	 * The caller's snapshot comes from {@link peekSteeringQueue} /
	 * {@link peekFollowUpQueue}, which prepend the live claimed batch. Installing
	 * it while that claim is still live would commit a removed message anyway and
	 * deliver the surviving claimed prefix twice, so the claim and its pending
	 * delivery are dropped here exactly as {@link replaceQueues} does. Input a
	 * stopped run parked for its continuation ({@link hasHandedOffQueuedMessages})
	 * is in neither view, so the snapshot cannot drop it and it stays parked.
	 */
	replaceQueue(queue: "steering" | "followUp", messages: readonly AgentMessage[]): void {
		if (queue === "steering") {
			this.#steeringQueue = messages.slice();
			this.#cancelQueuedMessagePreparation("steering");
			this.#notifySteeringWaiters();
		} else {
			this.#followUpQueue = messages.slice();
			this.#cancelQueuedMessagePreparation("followUp");
		}
		this.#emitQueueChanged();
	}

	/**
	 * Remove pending records by identity, without disturbing deliveries a run already owns. Input a stopped run
	 * parked for its continuation is owned by no run, so a record of it named here goes too.
	 */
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
			for (const message of removed) this.#forgetHandoffReprepare(queue, message);
			if (cancelClaim) this.#cancelQueuedMessageClaim(queue);
			if (queue === "steering") this.#notifySteeringWaiters();
			changed = true;
		}
		if (this.hasHandedOffQueuedMessages(undefined, message => removed.has(message))) {
			const parked: Record<QueuedMessageQueue, AgentMessage[]> = { steering: [], followUp: [] };
			this.#withdrawFromDeliveries(message => removed.has(message), parked, true, true);
			this.queuedMessageGate?.release([...parked.steering, ...parked.followUp]);
			changed = true;
		}
		if (changed) this.#emitQueueChanged();
	}

	/**
	 * Install `followUp` as the pending follow-up queue (same claim handling as
	 * {@link replaceQueue}) and append `promoted` to the steering queue, then notify
	 * queue listeners once. A live steering claim is left alone. Listeners never
	 * observe the moved messages in both queues or in neither. A promoted message a
	 * {@link holdQueuedDelivery} hold staged stays staged, as a steer, in its staging order.
	 */
	moveFollowUpsToSteering(followUp: readonly AgentMessage[], promoted: readonly AgentMessage[]): void {
		this.#followUpQueue = followUp.slice();
		this.#cancelQueuedMessagePreparation("followUp");
		this.#steeringQueue.push(...promoted);
		for (const entry of this.#stagedQueuedMessages) {
			if (entry.queue === "followUp" && promoted.includes(entry.message)) entry.queue = "steering";
		}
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
		if ("role" in input) this.#steeringQueue.push(input);
		else {
			if (input.length === 0) return;
			for (const message of input) this.#steeringQueue.push(message);
		}
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	/**
	 * Move the given pending steering messages (by identity) ahead of the rest,
	 * keeping both groups' relative order, so one-at-a-time delivery takes them
	 * first. Messages no longer pending, including a claimed batch already
	 * being delivered, are ignored.
	 */
	prioritizeSteering(messages: readonly AgentMessage[]): void {
		const wanted = new Set(messages);
		const front = this.#steeringQueue.filter(message => wanted.has(message));
		if (front.every((message, index) => this.#steeringQueue[index] === message)) return;
		this.#steeringQueue = [...front, ...this.#steeringQueue.filter(message => !wanted.has(message))];
		this.#emitQueueChanged();
	}

	/**
	 * Queue a follow-up message or group to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Queue listeners see the entire group at once.
	 */
	followUp(input: AgentMessage | readonly AgentMessage[]): void {
		if ("role" in input) this.#followUpQueue.push(input);
		else {
			if (input.length === 0) return;
			for (const message of input) this.#followUpQueue.push(message);
		}
		this.#emitQueueChanged();
	}

	clearSteeringQueue() {
		this.#steeringQueue = [];
		this.#cancelQueuedMessagePreparation("steering");
		this.#dropHandoffInput("steering");
		this.#notifySteeringWaiters();
		this.#emitQueueChanged();
	}

	clearFollowUpQueue() {
		this.#followUpQueue = [];
		this.#cancelQueuedMessagePreparation("followUp");
		this.#dropHandoffInput("followUp");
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
		this.#cancelQueuedMessagePreparation("steering");
		this.#cancelQueuedMessagePreparation("followUp");
		this.#dropHandoffInput("steering");
		this.#dropHandoffInput("followUp");
		this.#queuedMessageOrder = new WeakMap();
		this.#nextQueuedMessageOrder = 0;
		this.#notifySteeringWaiters();
		this.clearDeferredToolDirectives();
		this.#emitQueueChanged();
	}

	/**
	 * Hold back the delivery of queued steering and follow-up messages until the hold ends. The queues stay visible
	 * and editable. While any hold is up, every take (a run's opening batch, a turn boundary, live steering, end-of-run
	 * follow-ups) returns only staged messages ({@link QueuedDeliveryHold.stage}): the oldest one across every hold and
	 * both queues when it is in the queue taken, with the next staged messages of that queue while each is the next
	 * staged one in "all" mode. Unstaged input is never taken, a queued steer interrupts no tool unless it is the oldest
	 * staged message, no run adopts a batch a stopped run parked, a follow-up wake does not run, and a continuation
	 * that found only held input ends without a run. Input a run took before the hold started (a live-steering claim,
	 * a batch it is preparing that already committed) stays that run's. Counted: unstaged delivery resumes when the
	 * last hold ends, which wakes the steering waiters and emits the queue change.
	 */
	holdQueuedDelivery(): QueuedDeliveryHold {
		const { promise: whenEnded, resolve: resolveEnded } = Promise.withResolvers<void>();
		const hold: QueuedDeliveryHoldState = { stagingComplete: false, ended: false, resolveEnded };
		this.#queuedDeliveryHolds.add(hold);
		const stagedPending = (): number =>
			this.#stagedQueuedMessages.filter(entry => entry.hold === hold && this.#isStagedPending(entry)).length;
		return {
			stage: (queue, message) => this.#stageQueuedMessage(hold, queue, message),
			completeStaging: () => {
				if (hold.ended || hold.stagingComplete) return;
				hold.stagingComplete = true;
				if (stagedPending() === 0) this.#releaseQueuedDeliveryHold(hold);
			},
			get stagedPending() {
				return stagedPending();
			},
			release: () => this.#releaseQueuedDeliveryHold(hold),
			get ended() {
				return hold.ended;
			},
			whenEnded,
		};
	}

	/** Whether a {@link holdQueuedDelivery} hold is up. */
	get isQueuedDeliveryHeld(): boolean {
		return this.#queuedDeliveryHolds.size > 0;
	}

	#stageQueuedMessage(hold: QueuedDeliveryHoldState, queue: QueuedMessageQueue, message: AgentMessage): void {
		if (hold.ended) throw new Error("The queued delivery hold has ended");
		// A message is queued once: staging a queued message moves it.
		this.#stagedQueuedMessages = this.#stagedQueuedMessages.filter(entry => entry.message !== message);
		const steering = this.#steeringQueue.filter(queued => queued !== message);
		const followUp = this.#followUpQueue.filter(queued => queued !== message);
		(queue === "steering" ? steering : followUp).unshift(message);
		this.#steeringQueue = steering;
		this.#followUpQueue = followUp;
		this.#stagedQueuedMessages.push({ message, queue, hold });
		// Settling puts it after the earlier staged messages and wakes the steering waiters when it is due.
		this.#emitQueueChanged();
	}

	/** End `hold` now; the last hold's end wakes every steering waiter and emits the queue change. */
	#releaseQueuedDeliveryHold(hold: QueuedDeliveryHoldState): void {
		if (hold.ended) return;
		const last = this.#endQueuedDeliveryHold(hold);
		// While another hold is up, a steer staged behind this hold's messages may be due now.
		this.#notifySteeringWaiters();
		if (last) this.#emitQueueChanged();
	}

	/**
	 * End `hold`: its staged messages still queued stay at the front of their queues as ordinary input. Returns
	 * whether it was the last hold.
	 */
	#endQueuedDeliveryHold(hold: QueuedDeliveryHoldState): boolean {
		if (hold.ended) return false;
		this.#frontStagedMessages();
		hold.ended = true;
		this.#queuedDeliveryHolds.delete(hold);
		this.#stagedQueuedMessages = this.#stagedQueuedMessages.filter(entry => entry.hold !== hold);
		hold.resolveEnded();
		return this.#queuedDeliveryHolds.size === 0;
	}

	/**
	 * Bring the holds up to date after a queue transition: a staged message that left its queue by any path (taken,
	 * replaced, removed, cleared, vetoed) leaves its hold, the staged messages still queued stay at the front of their
	 * queues in staging order, and a hold whose staging is complete ends once none of its staged messages is queued.
	 */
	#settleStagedMessages(): void {
		if (this.#queuedDeliveryHolds.size === 0) return;
		this.#stagedQueuedMessages = this.#stagedQueuedMessages.filter(entry => this.#isStagedPending(entry));
		this.#frontStagedMessages();
		for (const hold of this.#queuedDeliveryHolds) {
			if (hold.stagingComplete && !this.#stagedQueuedMessages.some(entry => entry.hold === hold)) {
				this.#endQueuedDeliveryHold(hold);
			}
		}
		// A steer that became the oldest staged message, or the last hold's end, wakes the steering waiters.
		this.#notifySteeringWaiters();
	}

	/** Move the staged messages still queued to the front of their queues, in staging order. */
	#frontStagedMessages(): void {
		for (const queue of ["steering", "followUp"] as const) {
			const queued = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
			const front: AgentMessage[] = [];
			for (const entry of this.#stagedQueuedMessages) {
				if (entry.queue === queue && queued.includes(entry.message)) front.push(entry.message);
			}
			if (front.every((message, index) => queued[index] === message)) continue;
			const staged = new Set(front);
			const ordered = [...front, ...queued.filter(message => !staged.has(message))];
			if (queue === "steering") this.#steeringQueue = ordered;
			else this.#followUpQueue = ordered;
		}
	}

	/** Whether a staged message is still in its queue, or in the batch claimed from it while that batch prepares. */
	#isStagedPending({ message, queue }: StagedQueuedMessage): boolean {
		const queued = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
		return queued.includes(message) || this.#queuedMessageClaims[queue]?.messages.includes(message) === true;
	}

	/**
	 * The batch a take of `queue` returns under a hold, from `members` (the queue, or its view with a claimed batch):
	 * the oldest staged message still queued when it is in `queue`, then the following staged messages of `queue`
	 * while each is the next staged one: all of them in "all" mode, the rest of its group in one-at-a-time mode.
	 */
	#stagedBatch(queue: QueuedMessageQueue, members: readonly AgentMessage[]): AgentMessage[] {
		const mode = queue === "steering" ? this.#steeringMode : this.#followUpMode;
		const batch: AgentMessage[] = [];
		for (const entry of this.#stagedQueuedMessages) {
			if (!this.#isStagedPending(entry)) continue;
			if (entry.queue !== queue || !members.includes(entry.message)) break;
			const previous = batch.at(-1);
			if (previous && mode !== "all" && !this.#queuedMessageGrouping?.(previous, entry.message)) break;
			batch.push(entry.message);
		}
		return batch;
	}

	/** Whether `messages` are the oldest staged messages still queued, in staging order. */
	#isNextStagedBatch(messages: readonly AgentMessage[]): boolean {
		let index = 0;
		for (const entry of this.#stagedQueuedMessages) {
			if (index === messages.length) break;
			if (!this.#isStagedPending(entry)) continue;
			if (entry.message !== messages[index]) return false;
			index++;
		}
		return index === messages.length;
	}

	/** Whether a steering take would return input now: under a hold, only when the oldest staged message is a steer. */
	#hasDeliverableSteering(): boolean {
		return this.isQueuedDeliveryHeld
			? this.#stagedBatch("steering", this.#steeringQueue).length > 0
			: this.#steeringQueue.length > 0;
	}

	hasQueuedMessages(): boolean {
		return (
			this.#steeringQueue.length > 0 ||
			this.#followUpQueue.length > 0 ||
			this.#queuedMessageClaims.steering !== undefined ||
			this.#queuedMessageClaims.followUp !== undefined ||
			this.hasHandedOffQueuedMessages()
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

	#isUndeliveredQueuedMessage(message: AgentMessage): boolean {
		for (const entry of this.#liveSteered) {
			if (entry.message === message || entry.additional?.includes(message)) return true;
		}
		for (const delivery of this.#queuedMessageDeliveries) {
			if (delivery.additional.includes(message)) return true;
			for (let i = delivery.next; i < delivery.messages.length; i++) {
				if (delivery.messages[i] === message) return true;
			}
		}
		return false;
	}

	/** Dequeued messages not yet in the transcript, e.g. steering a provider
	 *  took into its in-flight response via live steering. Aborting the run
	 *  requeues them, so the session's empty-submit interrupt counts them as
	 *  pending input even though {@link peekSteeringQueue} no longer does. */
	peekUndeliveredQueuedMessages(): AgentMessage[] {
		const messages = this.peekLiveSteeredMessages();
		for (const delivery of this.#queuedMessageDeliveries) {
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
		for (const { message, delivery, sent } of this.#liveSteered) {
			if (!live || delivery !== previous || batches.at(-1)?.sent !== sent) {
				live = [];
				batches.push({ queue: "steering", sent, handedOff: false, messages: live, start: 0 });
				previous = delivery;
			}
			live.push(message);
		}
		for (const delivery of this.#queuedMessageDeliveries) {
			batches.push({
				queue: delivery.queue,
				sent: false,
				handedOff: delivery.handoff !== undefined,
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
	 * included), before any {@link queuedMessageGate} veto; under a {@link holdQueuedDelivery} hold, its staged batch.
	 */
	peekNextQueuedBatch(queue: QueuedMessageQueue): AgentMessage[] {
		const pending = queue === "steering" ? this.peekSteeringQueue() : this.peekFollowUpQueue();
		if (this.isQueuedDeliveryHeld) return this.#stagedBatch(queue, pending);
		const mode = queue === "steering" ? this.#steeringMode : this.#followUpMode;
		return this.#dequeueMessages(pending, mode);
	}

	/** Preview the next follow-up delivery unit without claiming it or running the queue gate. */
	peekNextFollowUpBatch(): readonly AgentMessage[] {
		const queue = this.peekFollowUpQueue();
		if (this.isQueuedDeliveryHeld) return this.#stagedBatch("followUp", queue);
		return this.#followUpMode === "all" ? queue : this.#dequeueMessages(queue, this.#followUpMode);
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
		if (mode === "all") return queue.slice();
		let count = Math.min(1, queue.length);
		while (count < queue.length && this.#queuedMessageGrouping?.(queue[count - 1], queue[count])) count++;
		return queue.slice(0, count);
	}

	/**
	 * The next delivery batch of `queue`. With a {@link queuedMessageGate}, the
	 * gate sees each candidate batch first; what it vetoes leaves the queue and
	 * the batch is recomputed, and candidates it claimed that the final batch no
	 * longer holds are released again.
	 */
	#nextDeliveryBatch(queue: QueuedMessageQueue, accept?: (batch: readonly AgentMessage[]) => boolean): AgentMessage[] {
		const mode = queue === "steering" ? this.#steeringMode : this.#followUpMode;
		// Under a hold a take returns only staged messages (see #stagedBatch).
		const next = (pending: readonly AgentMessage[]): AgentMessage[] =>
			this.isQueuedDeliveryHeld ? this.#stagedBatch(queue, pending) : this.#dequeueMessages(pending, mode);
		let batch = next(queue === "steering" ? this.#steeringQueue : this.#followUpQueue);
		const gate = this.queuedMessageGate;
		if (!accept && !gate) return batch;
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
			for (const message of veto) this.#forgetHandoffReprepare(queue, message);
			for (const message of batch) if (!drop.has(message)) (claimedEarlier ??= []).push(message);
			if (queue === "steering") this.#steeringQueue = kept;
			else this.#followUpQueue = kept;
			dropped = true;
			batch = next(kept);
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
		this.#steeringQueue = this.#withoutTakenBatch(this.#steeringQueue, messages);
		return messages;
	}

	#dequeueFollowUpMessages(accept?: (batch: readonly AgentMessage[]) => boolean): AgentMessage[] {
		const messages = this.#nextDeliveryBatch("followUp", accept);
		if (messages.length > 0) this.#followUpQueue = this.#withoutTakenBatch(this.#followUpQueue, messages);
		return messages;
	}

	/** `queue` without the batch a take returned: its head, or under a hold its staged messages, wherever they are. */
	#withoutTakenBatch(queue: AgentMessage[], batch: readonly AgentMessage[]): AgentMessage[] {
		if (!this.isQueuedDeliveryHeld) return queue.slice(batch.length);
		const taken = new Set(batch);
		return queue.filter(message => !taken.has(message));
	}

	/**
	 * Remove and return the last steering message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastSteer(): AgentMessage | undefined {
		if (this.#steeringQueue.length === 0) this.#cancelQueuedMessagePreparation("steering", true);
		const popped = this.#steeringQueue.pop();
		if (popped !== undefined) {
			this.#forgetHandoffReprepare("steering", popped);
			this.#emitQueueChanged();
		}
		return popped;
	}

	/**
	 * Remove and return the last follow-up message from the queue (LIFO).
	 * Used by dequeue keybinding.
	 */
	popLastFollowUp(): AgentMessage | undefined {
		if (this.#followUpQueue.length === 0) this.#cancelQueuedMessagePreparation("followUp", true);
		const popped = this.#followUpQueue.pop();
		if (popped !== undefined) {
			this.#forgetHandoffReprepare("followUp", popped);
			this.#emitQueueChanged();
		}
		return popped;
	}

	clearMessages() {
		this.#state.messages.length = 0;
	}

	abort(reason?: unknown) {
		this.#abortController?.abort(reason);
	}

	waitForIdle(): Promise<void> {
		return this.#runningPrompt ?? Promise.resolve();
	}

	/**
	 * Wait for a steering message without consuming the steering queue.
	 *
	 * The signal releases the waiter when the prompt ends, so an in-flight
	 * tool watcher never survives the tool batch that owns it.
	 */
	#waitForSteeringMessages(signal?: AbortSignal): Promise<void> {
		// A steer a take would not return (held) does not resolve the wait: the watcher would take nothing and wait
		// again at once.
		if (this.#hasDeliverableSteering() || signal?.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const onAbort = (): void => resolve();
		this.#steeringWaiters.add(resolve);
		signal?.addEventListener("abort", onAbort, { once: true });
		return promise.finally(() => {
			this.#steeringWaiters.delete(resolve);
			signal?.removeEventListener("abort", onAbort);
		});
	}

	#notifySteeringWaiters(): void {
		// Under a hold a waiter wakes only for a steer a take returns; the last hold's end wakes every waiter.
		if (this.isQueuedDeliveryHeld && !this.#hasDeliverableSteering()) return;
		const waiters = [...this.#steeringWaiters];
		for (const resolve of waiters) resolve();
	}

	reset() {
		// Every run still live is left behind: it sends nothing more (its dispatch hold refuses), and the observer hears it.
		for (const [run, state] of this.#liveRuns) {
			if (state.retired) continue;
			state.retired = true;
			this.#reportRun("retired", run);
		}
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

	/**
	 * Continue from current context (used for retries and resuming queued messages).
	 */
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

	continue(signal?: AbortSignal, options?: AgentContinueOptions): Promise<void> {
		// Queued-message hooks run before the loop and are this agent's work too.
		return this.#inLogContext(() => this.#continue(signal, options));
	}

	async #continue(signal?: AbortSignal, options?: AgentContinueOptions) {
		if (this.#state.isStreaming) {
			throw new AgentBusyError();
		}
		// Whether a hold turned away a take of this continuation (even if it has ended since) or holds what is queued.
		const heldTakesAtStart = this.#heldTakes;
		const foundHeldInput = (): boolean =>
			this.#heldTakes !== heldTakesAtStart || (this.isQueuedDeliveryHeld && this.hasQueuedMessages());

		const { promise, resolve } = Promise.withResolvers<void>();
		this.#runningPrompt = promise;
		this.#resolveRunningPrompt = resolve;
		const continuationAbortController = new AbortController();
		this.#abortController = continuationAbortController;
		this.#state.isStreaming = true;
		this.#state.streamMessage = null;
		this.#state.error = undefined;
		// The run's ordinal, taken as it claims the agent: before the dequeue and preparation hooks below.
		const runOrdinal = ++this.#ordinals;
		this.#claimedRunOrdinal = runOrdinal;
		this.#runStarted(runOrdinal);

		try {
			options?.onRunClaimed?.(runOrdinal);
			const dequeueSignal = this.#continuationDequeueSignal(signal) ?? continuationAbortController.signal;
			const firstTurnToolChoice = options?.toolChoice;
			const followUpWake = options?.followUpWake;
			const messages = this.#state.messages;
			if (!followUpWake && this.#handoffReprepare.size > 0 && !unpairedToolCallTail(messages)) {
				for (const queue of ["steering", "followUp"] as const) {
					const pending = this.#handoffReprepare.get(queue);
					if (!pending) continue;
					this.#handoffReprepare.delete(queue);
					const queued = queue === "steering" ? this.#steeringQueue : this.#followUpQueue;
					if (!queued.some(message => pending.has(message))) continue;
					const batch = await this.#dequeueQueuedMessagesAfterHooks(queue, dequeueSignal);
					if (batch.length > 0 && this.#abortController === continuationAbortController) {
						await this.#runLoop([], { dequeued: { queue, messages: batch }, firstTurnToolChoice }, signal, true);
						return;
					}
				}
			}
			if (!followUpWake && this.isQueuedDeliveryHeld && this.hasHandedOffQueuedMessages()) {
				// A batch a stopped run parked is queued input too: a hold keeps it parked while staged input goes first.
				this.#heldTakes++;
			} else if (!followUpWake && this.hasHandedOffQueuedMessages()) {
				// A model-return continuation can start on an assistant tail because
				// its opening inputs still belong to the queue, not the transcript.
				await this.#runLoop(unpairedToolCallTail(messages) ? undefined : [], { firstTurnToolChoice }, signal, true);
				return;
			}
			if (followUpWake) {
				// This wake is authorized only by its opening input, not by prior
				// history or a different batch left behind after a withdrawal.
				// Under a hold no wake runs: the hold's holder delivers staged input, and unstaged input waits.
				if (unpairedToolCallTail(messages) || this.isQueuedDeliveryHeld) return;
				const parked = this.peekHandedOffQueuedBatch("followUp");
				if (parked) {
					const queued = this.#followUpMode === "all" ? this.peekNextFollowUpBatch() : [];
					if (!followUpWake.accept(queued.length ? [...parked, ...queued] : parked)) return;
					const batch = queued.length
						? await this.#dequeueQueuedMessagesAfterHooks("followUp", dequeueSignal, { wake: true })
						: [];
					// A hold that began while the take's hooks ran keeps the wake from starting: the parked batch it
					// would open on stays parked.
					if (this.isQueuedDeliveryHeld) return;
					const current = this.peekHandedOffQueuedBatch("followUp");
					const eligible = current && (batch.length ? [...current, ...batch] : current);
					if (eligible && followUpWake.accept(eligible) && this.#abortController === continuationAbortController) {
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
				const batch = await this.#dequeueQueuedMessagesAfterHooks("followUp", dequeueSignal, {
					wake: true,
					accept: followUpWake.accept,
				});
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
			if (messages.length === 0) {
				// An empty transcript has nothing to resume, but a queued steer/follow-up
				// must still be delivered as the opening turn — mirroring the assistant-tail
				// branch below. Throwing here leaves the message undeliverable, and idle-drain
				// callers (AgentSession#scheduleQueuedMessageDrain) re-arm continue() on every
				// microtask because hasQueuedMessages() never clears, spinning an unbounded
				// allocation loop until OOM (issue #6344).
				const queuedSteering = await this.#dequeueQueuedMessagesAfterHooks("steering", dequeueSignal);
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
				const queuedFollowUp = await this.#dequeueQueuedMessagesAfterHooks("followUp", dequeueSignal);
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
				// Input that is only held is not missing: end without a run, as a drain that found the queue empty
				// would, so the caller neither reports a failure nor blocks the queue for the hold's end.
				if (foundHeldInput()) return;
				throw new Error("No messages to continue from");
			}
			if (messages[messages.length - 1].role === "assistant") {
				// A tail with unpaired runnable tool calls resumes by re-executing
				// them (see `unpairedToolCallTail` in agent-loop). This must win over
				// queued-message delivery: injecting a message between the tool_use
				// blocks and their results would break the provider's pairing
				// invariant. Queued messages drain inside the resumed loop instead.
				if (unpairedToolCallTail(messages)) {
					await this.#runLoop(undefined, { firstTurnToolChoice }, signal, true);
					return;
				}
				const queuedSteering = await this.#dequeueQueuedMessagesAfterHooks("steering", dequeueSignal);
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

				const queuedFollowUp = await this.#dequeueQueuedMessagesAfterHooks("followUp", dequeueSignal);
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

				if (foundHeldInput()) return;
				throw new Error("Cannot continue from message role: assistant");
			}

			await this.#runLoop(undefined, { firstTurnToolChoice }, signal, true);
		} finally {
			// The run is over, whether or not a loop ran (a claim that dequeued nothing, a throw before the loop).
			this.#runEnded(runOrdinal);
			this.#restoreUndeliveredQueuedMessages(continuationAbortController);
			resolve();
			if (this.#claimedRunOrdinal === runOrdinal) this.#claimedRunOrdinal = undefined;
			if (this.#abortController === continuationAbortController) {
				this.#state.isStreaming = false;
				this.#state.streamMessage = null;
				this.#state.pendingToolCalls.clear();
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
		// The run's place among this agent's runs and requests, taken before any gate, hook or setup step (a continuation
		// took it as it claimed the agent). Every event the run emits carries it: the run's ordinal, that of the newest
		// request it began, and the request a reply answers.
		const claimedOrdinal = runStateClaimed ? this.#claimedRunOrdinal : undefined;
		this.#claimedRunOrdinal = undefined;
		const runOrdinal = claimedOrdinal ?? ++this.#ordinals;
		// A continuation's claim reported its run; a prompt's run starts here (see the `try` below).
		const ownsRunReport = claimedOrdinal === undefined;
		let runNewestOrdinal = runOrdinal;
		const requestOrdinals = new Map<number, number>();
		const stamp = <E extends AgentEvent>(event: E): E => {
			const request = modelRequestOf(event);
			if (request === undefined) return withEventOrder(event, { run: runOrdinal, ordinal: runNewestOrdinal });
			return withEventOrder(event, {
				run: runOrdinal,
				ordinal: requestOrdinals.get(request) ?? runNewestOrdinal,
				request,
			});
		};
		// Every event the run emits goes through this one path, bound to the run: an emission that ends late (a Cursor
		// result transform awaited past a reset and a newer run) still carries this run's place.
		const emit = (event: AgentEvent): void => this.#emit(stamp(event));
		const model = this.#state.model;
		if (!model) throw new Error("No model configured");

		let openingBatch = options?.dequeued;
		if (!runStateClaimed) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#runningPrompt = promise;
			this.#resolveRunningPrompt = resolve;
			this.#abortController = new AbortController();
		}
		const resolveRun = this.#resolveRunningPrompt;
		const loopAbortController = this.#abortController;
		if (!loopAbortController) throw new Error("Agent run state was not initialized");
		// A hold keeps a batch a stopped run parked out of the run until the run's first poll with no hold (see
		// #continue and getSteeringMessages below).
		let parkedHeldBack = this.isQueuedDeliveryHeld;
		let handedOff = parkedHeldBack ? undefined : this.#adoptHandedOffQueuedMessages(loopAbortController);
		const loopSignal = continuationSignal
			? AbortSignal.any([loopAbortController.signal, continuationSignal])
			: loopAbortController.signal;
		this.#state.isStreaming = true;
		this.#state.streamMessage = null;
		this.#state.error = undefined;
		this.#lastRunStop = undefined;
		this.#isPaused = false;

		// Clear Cursor tool result buffer at start of each run
		this.#cursorToolResultBuffer = [];

		const reasoning = this.#state.thinkingLevel;
		const routeHook = this.#routeHook;
		const sessionRouteHook = this.#sessionRouteHook;
		// The run's route: the model it starts on until its hook installs another; no other write reaches its requests.
		const run: AgentRunState = { model, endsAfterTurn: false };
		this.#run = run;
		// The run's route question: the session route hook's prepare and commit when the host set one, else the plain
		// route hook's choice, which the agent installs itself.
		const chooseRunRoute = sessionRouteHook
			? (signal: AbortSignal) => this.#chooseSessionRunRoute(sessionRouteHook, run, signal)
			: routeHook
				? (signal: AbortSignal) => this.#chooseRunRoute(routeHook, run, signal)
				: undefined;

		// The run's one copy of the messages. A route the run's hook installs replaces it with the history rebuilt for
		// that route before the loop records anything (`#chooseRunRoute`).
		const context: AgentContext = {
			systemPrompt: this.#state.systemPrompt,
			messages: this.#state.messages.slice(),
			tools: this.#state.tools,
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
					try {
						const updated = await transform(message);
						if (updated) entry.toolResult = updated;
					} catch {}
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

		const ownedSettlementInputs = (messages: readonly AgentMessage[]): readonly AgentMessage[] | undefined => {
			if (this.#abortController !== loopAbortController) return undefined;
			const withdrawn = this.#withdrawnMessages.get(loopAbortController);
			return withdrawn && messages.length > 0 ? messages.filter(message => !withdrawn.has(message)) : messages;
		};

		const config: AgentLoopConfig = {
			...this.#modelRunOptions(model, reasoning),
			interruptMode: this.#interruptMode,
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
				await this.#runBeforeModelCallHooks(signal, context, dependsOnWithdrawableInput);
				if (this.#listeners.size > 0) {
					await Bun.sleep(0);
				}
				context.systemPrompt = this.#state.systemPrompt;
				context.tools = this.#toolsForModel(run.model);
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
			onRequestEvidence: () => this.#runSent(runOrdinal),
			isRunRetired: () => this.#liveRuns.get(runOrdinal)?.retired === true,
			beginModelRequest: () => {
				this.#unansweredRequest = ++this.#modelRequests;
				runNewestOrdinal = ++this.#ordinals;
				requestOrdinals.set(this.#modelRequests, runNewestOrdinal);
				return this.#modelRequests;
			},
			beforeModelCall:
				this.#beforeModelCall || this.#additionalBeforeModelCalls.size > 0
					? async (context, signal, call) => {
							// Each gate holds its answers on a call of its own for the same request, taken until that gate
							// returns and settled before the next gate runs: a stop it held is its answer, and the first stop
							// wins ({@link AgentModelCall.hold}). The host gate is called as the agent's member, as before;
							// each added gate bare.
							const result = this.#beforeModelCall
								? await holdModelCall(call).ask(gateCall => this.#beforeModelCall?.(context, signal, gateCall))
								: undefined;
							if (result?.stop) return result;
							for (const callback of this.#additionalBeforeModelCalls) {
								const callbackResult = await holdModelCall(call).ask(gateCall =>
									callback(context, signal, gateCall),
								);
								if (callbackResult?.stop) return callbackResult;
							}
							return undefined;
						}
					: undefined,
			chooseRoute: chooseRunRoute
				? async signal => {
						const route = await chooseRunRoute(signal ?? loopSignal);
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
					}
				: undefined,
			endsRunAfterTurn: () => run.endsAfterTurn,
			cursorExecHandlers: this.#cursorExecHandlers,
			cursorOnToolResult,
			cwd: this.#cwd,
			getCwd: this.#cwdResolver,
			transformToolCallArguments: this.#transformToolCallArguments,
			speculativeToolExecution: this.#speculativeToolExecution,
			resolveFallbackTool: this.#resolveFallbackTool,
			suggestFallbackToolNames: this.#suggestFallbackToolNames,
			intentDescription: this.#intentDescription,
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
			getModel: () => run.model,
			getReasoning: () => this.#state.thinkingLevel,
			getDisableReasoning: () => this.#state.disableReasoning,
			getServiceTier: this.#serviceTierResolver,
			getSteeringMessages: async signal => {
				const opening = openingBatch;
				openingBatch = undefined;
				const withdrawn = this.#withdrawnMessages.get(loopAbortController);
				// Parked input a hold kept out of the run joins it at its first poll with no hold, in its order.
				if (parkedHeldBack && !this.isQueuedDeliveryHeld) {
					parkedHeldBack = false;
					handedOff = this.#adoptHandedOffQueuedMessages(loopAbortController);
				}
				let transferred = handedOff?.filter(
					message => !withdrawn?.has(message) && this.#isUndeliveredQueuedMessage(message),
				);
				if (transferred?.length && this.isQueuedDeliveryHeld) {
					// Adopted before a hold began and still undelivered: parked again while the hold is up.
					this.#reparkAdoptedQueuedMessages(loopAbortController, transferred);
					transferred = undefined;
					parkedHeldBack = true;
				} else if (handedOff) this.#takeAdoptedQueuedMessages(loopAbortController);
				handedOff = undefined;
				// A newly queued steer follows a transferred batch. Preserve the
				// existing one-at-a-time boundary for an ordinary opening steer.
				if (opening?.queue === "steering" && !transferred?.length) return opening.messages;
				const steering = await this.#dequeueQueuedMessagesAfterHooks("steering", signal ?? loopSignal);
				if (!transferred?.length && !opening?.messages.length) return steering;
				const inputs = [...(transferred ?? []), ...(opening?.messages ?? []), ...steering];
				if (transferred?.length) {
					// Input this run's takes let through under a hold goes first (a staged batch ahead of parked input);
					// the rest keeps its queue order.
					const stagedTakes = this.#stagedTakes.get(loopAbortController);
					inputs.sort(
						(a, b) =>
							Number(!stagedTakes?.has(a)) - Number(!stagedTakes?.has(b)) ||
							(this.#queuedMessageOrder.get(a) ?? Infinity) - (this.#queuedMessageOrder.get(b) ?? Infinity),
					);
				}
				return inputs;
			},
			isUndeliveredQueuedMessage: message =>
				this.#withdrawnMessages.get(loopAbortController)?.has(message) === true ||
				this.#isUndeliveredQueuedMessage(message),
			handoffUndeliveredQueuedMessages: inputs => this.#handoffQueuedMessages(loopAbortController, inputs),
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
			// Under a hold only the oldest staged message, when it is a steer, counts as queued: no tool interrupt
			// and no live-steering take for anything else.
			hasSteeringMessages: () =>
				this.isQueuedDeliveryHeld
					? steeringQueueState(this.#stagedBatch("steering", this.#steeringQueue))
					: steeringQueueState(
							this.#steeringQueue,
							this.#steeringMode === "one-at-a-time"
								? Math.min(1, this.#steeringQueue.length)
								: this.#steeringQueue.length,
						),
			waitForSteeringMessages: signal => this.#waitForSteeringMessages(signal),
			onLiveSteeringTaken: messages => this.#adoptLiveSteering(messages),
			onLiveSteeringSent: messages => this.#markLiveSteeringSent(messages),
			hasIrcInterrupts: this.hasIrcInterrupts,
			hasBackgroundCompletions: this.hasBackgroundCompletions,
			hasQueuedAsides: this.hasQueuedAsides,
			getFollowUpMessages: signal => this.#dequeueQueuedMessagesAfterHooks("followUp", signal ?? loopSignal),
			getAsideMessages: async boundary => (await this.#asideMessageProvider?.(boundary)) ?? [],
			onBeforeYield: () => this.#onBeforeYield?.(),
			onDetachedToolUpdate: event => this.emitExternalEvent(event),
			telemetry: this.#telemetry,
			// Whose executions these are: work started inside one of this agent's
			// tool calls is attributable to it and to no other agent sharing the
			// process (see `runInToolCall`).
			owner: this,
		};

		let partial: AgentMessage | null = null;
		const completedToolCallIds = new Set<string>();
		let turnOpen = false;

		if (ownsRunReport) this.#runStarted(runOrdinal);
		try {
			options?.dequeued?.onClaimed?.();
			// A request a superseded run left unanswered is not this run's.
			this.#unansweredRequest = undefined;
			const streamFn = this.streamFn;
			const stream = executingRun.run({ agent: this, ordinal: runOrdinal }, () =>
				messages
					? agentLoop(messages, context, config, loopSignal, streamFn)
					: agentLoopContinue(context, config, loopSignal, streamFn),
			);

			for await (let event of stream) {
				if (this.#abortController !== loopAbortController) return;
				// A run `reset()` left behind is not the agent's any more: what it still emits reaches neither the
				// transcript nor the listeners (its end is still reported, in the `finally` below).
				if (this.#liveRuns.get(runOrdinal)?.retired) continue;
				// Withdrawn input the loop already holds for this run never reaches the transcript.
				if (event.type === "message_start" || event.type === "message_end") {
					if (this.#withdrawnMessages.get(loopAbortController)?.has(event.message)) continue;
				} else if (event.type === "agent_end") {
					const withdrawn = this.#withdrawnMessages.get(loopAbortController);
					if (withdrawn) {
						const messages = event.messages.filter(m => !withdrawn.has(m));
						if (messages.length < event.messages.length) event = { ...event, messages };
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
						if (modelRequestOf(event) === this.#unansweredRequest) this.#unansweredRequest = undefined;
						// Check if this is an assistant message with buffered Cursor tool results.
						// If so, split the message to emit tool results at the correct position.
						if (event.message.role === "assistant" && this.#cursorToolResultBuffer.length > 0) {
							await this.#emitCursorSplitAssistantMessage(
								event.message as AssistantMessage,
								modelRequestOf(event),
								emit,
								() => this.#abortController === loopAbortController && !this.#liveRuns.get(runOrdinal)?.retired,
							);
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
						if (event.message.role === "assistant" && (event.message as any).errorMessage) {
							this.#state.error = (event.message as any).errorMessage;
						}
						break;

					case "agent_end":
						this.#state.isStreaming = false;
						this.#state.streamMessage = null;
						break;
				}

				// Emit to listeners
				emit(event);
			}

			// Handle any remaining partial message (a run a reset left behind appends nothing)
			if (
				partial &&
				partial.role === "assistant" &&
				Array.isArray(partial.content) &&
				partial.content.length > 0 &&
				!this.#liveRuns.get(runOrdinal)?.retired
			) {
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
			// A run a reset left behind (its hold refused with `RunRetiredError`, say) writes no reply into the history the
			// reset cleared.
			if (this.#liveRuns.get(runOrdinal)?.retired) return;
			// The run ends on the reply to the request it was making, if it made one: that request's number goes with it.
			const request = this.#unansweredRequest;
			this.#unansweredRequest = undefined;
			const stoppedForAbort = loopSignal.aborted;
			const errorMessage = stoppedForAbort
				? abortReasonText(loopSignal)
				: err instanceof Error
					? err.message
					: String(err);
			// A credential source that produced no key (a failed key command, stored
			// credentials that cannot serve now, a transient OAuth refresh failure)
			// keeps its Transient flag so turn recovery retries it: the key may come
			// back, and nothing was sent. Only that error marks the message
			// `credentialUnavailable`, so the turn stays resumable if the retries run
			// out. Other thrown errors stay classified by text and are not marked.
			const credentialUnavailable =
				!stoppedForAbort && err instanceof AIError.CredentialUnavailableError ? true : undefined;
			const errorId = credentialUnavailable ? AIError.classify(err) : undefined;
			const shouldEmitVisibleError = !stoppedForAbort;
			const assistantPartial = partial?.role === "assistant" ? partial : undefined;
			const hadAssistantStart = assistantPartial !== undefined;
			// Same contract as the normal drain in `#emitCursorSplitAssistantMessage`:
			// a transformer still in flight must be awaited before the payload is
			// snapshotted, or its rewrite patches an entry this catch path already
			// detached and the original is persisted instead. A provider error is
			// exactly when a transform is most likely to be mid-flight.
			const pendingTransforms = this.#cursorToolResultBuffer
				.filter(entry => entry.pending !== undefined)
				.map(entry => entry.pending);
			if (pendingTransforms.length > 0) {
				await Promise.all(pendingTransforms);
				// A reset (or a newer run) during that wait: this run writes nothing more.
				if (this.#abortController !== loopAbortController || this.#liveRuns.get(runOrdinal)?.retired) return;
			}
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
							errorId,
							credentialUnavailable,
						}
					: {
							role: "assistant",
							content: [{ type: "text", text: "" }],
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
							stopReason: stoppedForAbort ? "aborted" : "error",
							errorMessage,
							errorId,
							credentialUnavailable,
							timestamp: Date.now(),
						};
			// A call a guard held sent nothing, whichever layer ended the run with the hold's error (a dispatch hold's
			// probe that refused it, say): the reply is the hold's (`isHeldModelCall`), so turn recovery neither retries
			// it nor falls back from it, and no classifier reads a provider refusal into its reason.
			if (!stoppedForAbort && AIError.isHeldModelCall(err)) AIError.markHeldModelCall(errorMsg);

			if (shouldEmitVisibleError) {
				if (!turnOpen) {
					emit({ type: "turn_start" });
					turnOpen = true;
				}
				if (!hadAssistantStart) {
					this.#state.streamMessage = errorMsg;
					emit({ type: "message_start", message: errorMsg });
				}
				this.#state.streamMessage = null;
				this.appendMessage(errorMsg);
				this.#state.error = errorMessage;
				emit(withModelRequest({ type: "message_end", message: errorMsg }, request));
				const toolResults: ToolResultMessage[] = [];
				this.#cursorToolResultBuffer = [];
				const bufferedCursorToolCallIds = new Set(bufferedCursorResults.map(({ toolCallId }) => toolCallId));
				for (const toolResult of bufferedCursorResults) {
					this.appendMessage(toolResult);
					emit({ type: "message_start", message: toolResult });
					emit({ type: "message_end", message: toolResult });
					toolResults.push(toolResult);
				}
				for (const block of errorMsg.content) {
					if (block.type !== "toolCall") continue;
					if (bufferedCursorToolCallIds.has(block.id)) continue;
					// The provider's text, so `details` only — never the model's view.
					const toolResult = createSyntheticToolResultMessage(block, "error", { upstreamError: errorMessage });
					emit({
						type: "tool_execution_start",
						toolCallId: block.id,
						toolName: block.name,
						args: block.arguments,
						intent: block.intent,
					});
					emit({
						type: "tool_execution_end",
						toolCallId: block.id,
						toolName: block.name,
						result: { content: toolResult.content, details: toolResult.details },
						isError: true,
					});
					this.appendMessage(toolResult);
					emit({ type: "message_start", message: toolResult });
					emit({ type: "message_end", message: toolResult });
					toolResults.push(toolResult);
				}
				const agentEndMessages: AgentMessage[] = [errorMsg, ...toolResults];
				if (bufferedCursorContext !== undefined) {
					agentEndMessages.push(this.#emitCursorAdditionalContext(bufferedCursorContext, emit));
				}
				emit({ type: "turn_end", message: errorMsg, toolResults });
				turnOpen = false;
				emit({ type: "agent_end", messages: agentEndMessages });
			} else {
				// Context hooks can reject on abort before provider streaming starts.
				// Publish the boundary just like a streaming abort so subscribers can
				// persist it and recover the interrupted turn after a reload.
				if (!turnOpen) emit({ type: "turn_start" });
				if (!hadAssistantStart) {
					this.#state.streamMessage = errorMsg;
					emit({ type: "message_start", message: errorMsg });
				}
				this.#state.streamMessage = null;
				this.appendMessage(errorMsg);
				this.#state.error = errorMessage;
				emit(withModelRequest({ type: "message_end", message: errorMsg }, request));
				emit({ type: "turn_end", message: errorMsg, toolResults: [] });
				emit({ type: "agent_end", messages: [errorMsg] });
			}
		} finally {
			// Before the prompt resolves: whoever waits on it finds the run's end reported.
			this.#runEnded(runOrdinal);
			this.#isPaused = false;
			if (this.#run === run) this.#run = undefined;
			this.#restoreUndeliveredQueuedMessages(loopAbortController);
			resolveRun?.();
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

	/**
	 * Sends `e` to the listeners, stamped with its place ({@link eventOrderOf}): a run's events come stamped through that
	 * run's own emitter; any other event is stamped external, at the agent's newest ordinal.
	 */
	#emit(e: AgentEvent) {
		if (!eventOrderOf(e)) withEventOrder(e, { run: this.#ordinals, ordinal: this.#ordinals, external: true });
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
	async #emitCursorSplitAssistantMessage(
		assistantMessage: AssistantMessage,
		request: number | undefined,
		/** The emitter of the run the message ends: it stamps that run's place ({@link eventOrderOf}). */
		emit: (event: AgentEvent) => void,
		/** Whether the run still owns the agent after the transforms' wait (a reset or a newer run ends that). */
		stillOwns: () => boolean,
	): Promise<void> {
		const buffer = this.#cursorToolResultBuffer;
		this.#cursorToolResultBuffer = [];
		this.#cursorToolResultDrain = buffer;
		try {
			// Keep the detached batch observable while its transforms finish.
			const pending = buffer.filter(entry => entry.pending !== undefined).map(entry => entry.pending);
			if (pending.length > 0) await Promise.all(pending);
			// A reset or a newer run during that wait: the retired run appends and emits nothing more.
			if (!stillOwns()) return;

			this.#state.streamMessage = null;
			this.appendMessage(assistantMessage);
			emit(withModelRequest({ type: "message_end", message: assistantMessage }, request));

			for (const { toolResult } of buffer) {
				emit({ type: "message_start", message: toolResult });
				this.appendMessage(toolResult);
				emit({ type: "message_end", message: toolResult });
			}
			const additionalContext = joinAdditionalContext(buffer.map(entry => entry.additionalContext));
			if (additionalContext !== undefined) this.#emitCursorAdditionalContext(additionalContext, emit);
		} finally {
			// Clear only this batch's drain record: a newer run's drain stays.
			if (this.#cursorToolResultDrain === buffer) this.#cursorToolResultDrain = undefined;
		}
	}

	/**
	 * Append passive context reported by Cursor exec-channel tools after their
	 * results, mirroring the loop's post-batch developer message. Cursor runs
	 * those tools server-side mid-stream, so the context reaches the next
	 * provider request instead of the current one.
	 */
	#emitCursorAdditionalContext(text: string, emit: (event: AgentEvent) => void): AgentMessage {
		const message = createAdditionalContextMessage(text);
		emit({ type: "message_start", message });
		this.appendMessage(message);
		emit({ type: "message_end", message });
		return message;
	}
}
