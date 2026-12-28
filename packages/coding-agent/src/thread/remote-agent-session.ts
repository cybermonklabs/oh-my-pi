/**
 * Main-thread mirror of an agent session homed on a subagent worker.
 *
 * Created when the worker's `SessionPublisher` posts `opened` and held by the
 * session directory until `closed` (or the worker dies). It serves both the
 * cross-agent {@link AgentSessionHandle} surface and the TUI's
 * {@link AgentViewSession} surface, without ever blocking on the worker:
 *
 * - handle state reads come from the mirrored {@link SessionMirrorState} and
 *   message list the publisher keeps current;
 * - view reads come from the {@link SessionViewState} and entry list the
 *   publisher pushes while main watches the session (any `subscribe`
 *   listener, e.g. the focused TUI view; the entry list is kept between
 *   watches, so a new watch only catches it up), or are computed on main
 *   from them: the transcript context (entries + leaf), role-model cycles,
 *   temporary model thinking levels and service tiers (main-side settings
 *   and model registry), async job views (the root job manager scoped to the
 *   child's agent id), and generation tok/s (a main-local meter fed by
 *   forwarded events);
 * - `settings` is rebuilt on main from the main instance the worker's
 *   settings mirror plus the child's own overlay layers, and `modelRegistry`
 *   is the main registry the worker's registry mirrors;
 * - tool renderers and extension renderers resolve through the nearest
 *   main-thread ancestor session (worker tool copies carry no render hooks);
 * - synchronous commands (thinking level, queued-message restore, todo
 *   phases, custom entries) apply optimistically to the mirror and are sent
 *   to the home worker, whose next patch reconciles; asynchronous commands
 *   are RPC to the publisher.
 *
 * The message list and the entry list share one object for a message both
 * hold: an incoming message or message entry takes the object the other list
 * already has when the two have the same persistence key and are deep-equal,
 * so main keeps one copy of it, as a local session does. An entry whose
 * secrets the worker restored for display differs from its message and stays
 * apart. Each list keeps the messages the other has no object for yet by key,
 * so finding a counterpart is one lookup, never a scan of either list. Nothing
 * on main changes a mirrored message in place.
 *
 * `subscribe` turns the worker's event stream (and view state) on while any
 * listener is attached; run-state listeners are fed by every transition the
 * publisher reports. A closed mirror keeps its last state, rejects commands
 * with an error naming the worker, and treats `dispose` as already done.
 */
import { type AgentMessage, type AgentTool, ThinkingLevel, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { Effort, ImageContent, Model, ServiceTier, ToolResultMessage, UsageReport } from "@oh-my-pi/pi-ai";
import { callsSettledUnseen, isSettledJobFrame } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { JobWidgetEntry } from "@oh-my-pi/pi-tui/tools/job-widget";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { getBlobsDir, logger, withTimeout } from "@oh-my-pi/pi-utils";
import type { AsyncJobManagerApi } from "../async";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { EvalToolDescriptor } from "../eval/types";
import type { ExtensionRunner } from "../extensibility/extensions";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import type { GoalModeState } from "../goals/state";
import { ThreadNotEndedError, threadEndTimeout } from "../registry/agent-lifecycle";
import { AgentRegistry, agentAncestors, MAIN_AGENT_ID } from "../registry/agent-registry";
import { settingsStoreMask } from "../secrets/session-store-mask";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionEvent, AgentSessionEventListener } from "../session/agent-session-events";
import {
	type AgentSessionAdvisorOverview,
	type AgentViewLoop,
	type AgentViewRuleSource,
	type AgentViewSession,
	type AgentViewSessionManager,
	type AgentViewState,
	isLocalAgentSession,
	type ToolExecutionUpdateEvent,
} from "../session/agent-session-handle";
import type {
	AgentSessionDisposeOptions,
	AsyncJobInspection,
	AsyncJobSnapshot,
	AsyncJobTree,
	EphemeralTurnOptions,
	EphemeralTurnResult,
	Prewalk,
	PromptOptions,
	QueuedMessageTarget,
	ResolvedRoleModel,
	RestoredQueuedMessage,
	RoleModelCycle,
	RoleModelCycleResult,
	SessionStats,
	SteerOptions,
} from "../session/agent-session-types";
import {
	asyncJobSnapshot,
	asyncJobTree,
	cancelOwnedAsyncJob,
	inspectAsyncJob,
	requestJobTreeCaptions,
	runningJobWidgets,
} from "../session/async-job-views";
import { BlobStore, type BlobPutOptions, type BlobPutResult, lazyImageDataSync } from "../session/blob-store";
import type { IdleMaintenanceOptions } from "../session/idle-maintenance";
import type { CustomMessage } from "../session/messages";
import { resolveRoleModelCycle, roleThinkingLevelForModel, serviceTierForModel } from "../session/model-controls";
import type { ServingModel } from "../session/retry-fallback-chains";
import {
	buildSessionContext,
	type SessionContext,
	type TranscriptSessionContextOptions,
} from "../session/session-context";
import type { CustomEntry, SessionEntry } from "../session/session-entries";
import { conversationTip, lastModelChangeRole, SessionEntryIndex } from "../session/session-manager";
import { sessionMessagePersistenceKey } from "../session/turn-persistence";
import type { SubagentParentInputs } from "../task/persisted-revive";
import type { AgentDefinition } from "../task/types";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import { type ApprovalGrantStore, getApprovalGrants } from "../tools/approval-cache";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../session/session-entries";
import { TokenRateMeter } from "../utils/token-rate";
import type { ThreadId } from "./identity";
import { type RemoteObject, RpcClosedError, rpcSync } from "./rpc";
import {
	type SessionAbortOptions,
	type SessionEntriesDelta,
	type SessionHostProtocol,
	type SessionMessagesDelta,
	type SessionMirrorState,
	type SessionQueuedEntry,
	type SessionRestorableQueue,
	type SessionRunState,
	type SessionViewState,
	settingsFromSource,
	settingsSourceBase,
	toWireData,
} from "./session-mirror";

/**
 * How long a park waits for the home worker to write what a session owes ({@link RemoteAgentSession.writeOwedTranscript}).
 * A park in flight holds off a release of the agent, so a worker that never answers must not hold it for good.
 */
const OWED_TRANSCRIPT_WRITE_TIMEOUT_DEFAULT_MS = 60_000;
let owedTranscriptWriteTimeoutMs = OWED_TRANSCRIPT_WRITE_TIMEOUT_DEFAULT_MS;

/** Sets how long a park waits for the home worker's owed write; `undefined` restores the default. */
export function setOwedTranscriptWriteTimeoutForTests(ms: number | undefined): void {
	owedTranscriptWriteTimeoutMs = ms ?? OWED_TRANSCRIPT_WRITE_TIMEOUT_DEFAULT_MS;
}

/**
 * How long main waits for a worker to dispose a session ({@link RemoteAgentSession.dispose}), or to run a release hook
 * the worker holds.
 */
const REMOTE_DISPOSE_TIMEOUT_DEFAULT_MS = 60_000;
let remoteDisposeTimeoutMs = REMOTE_DISPOSE_TIMEOUT_DEFAULT_MS;

/** How long main waits for a worker to dispose a session or to run a release hook it holds. */
export function remoteDisposeTimeout(): number {
	return remoteDisposeTimeoutMs;
}

/** Sets {@link remoteDisposeTimeout}; `undefined` restores the default. */
export function setRemoteDisposeTimeoutForTests(ms: number | undefined): void {
	remoteDisposeTimeoutMs = ms ?? REMOTE_DISPOSE_TIMEOUT_DEFAULT_MS;
}

/**
 * What a worker's end leaves on an agent whose session held a change its storage had not durably taken
 * ({@link RemoteAgentSession.holdsUnsavedChange}), after the subject that names the worker. The transcript can hold
 * the change all the same: a stop between a write that lands and the session's word of it leaves that word set.
 */
export const UNSAVED_CHANGE_LOST =
	"exited before storage confirmed a change the session owed its transcript; the transcript may lack it";

/** Main-side proxy of a worker's publisher (remote-object kind `"agent-session-host"`). */
export class SessionHostClient {
	constructor(readonly remote: RemoteObject<SessionHostProtocol>) {}
}

/** State of a mirror that never received (or no longer has) data from its home. */
export function emptyMirrorState(): SessionMirrorState {
	return {
		isStreaming: false,
		runStartedAt: undefined,
		ircWakesPending: false,
		ircQueuedFrom: [],
		isPaused: false,
		streamMessage: null,
		pendingToolCalls: [],
		model: undefined,
		requestedModel: undefined,
		servingModel: undefined,
		thinkingLevel: undefined,
		sessionFile: undefined,
		sessionId: "",
		cwd: "",
		artifactsDir: null,
		usageStatistics: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			orchestrationInput: 0,
			orchestrationOutput: 0,
			orchestrationCacheRead: 0,
			premiumRequests: 0,
			cost: 0,
			subagentCost: 0,
		},
		sessionStats: {
			sessionFile: undefined,
			sessionId: "",
			userMessages: 0,
			assistantMessages: 0,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 0,
			tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			premiumRequests: 0,
			cost: 0,
		},
		advisorOverview: { configured: false, advisors: [] },
		sessionAgents: [],
		hindsightActive: false,
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
	};
}

/** View state of a mirror main has not watched yet. */
function emptyViewState(): SessionViewState {
	return {
		providerSessionId: "",
		sessionName: undefined,
		seanceSourceArtifactsDir: null,
		leafId: null,
		agentEffort: undefined,
		tools: [],
		toolNames: [],
		builtInTools: [],
		pendingToolResults: [],
		runToolCallIds: [],
		toolCallsSettledUnseen: 0,
		systemPrompt: [],
		skills: [],
		rules: null,
		hasAbortedToolCallTail: false,
		isAutoThinking: false,
		isCompacting: false,
		compactionSpeculation: "idle",
		contextUsageRevision: 0,
		contextUsage: undefined,
		isGeneratingHandoff: false,
		isRetrying: false,
		retryAttempt: 0,
		isTtsrAbortPending: false,
		hasInterruptibleInput: false,
		autoResolvedThinkingLevel: undefined,
		configuredThinkingLevel: undefined,
		availableEffortSelectors: [],
		serviceTierByFamily: {},
		fastModeActive: false,
		anthropicSlowModeLabel: undefined,
		prewalk: undefined,
		goalMode: undefined,
		advisorCost: 0,
		advisorUsingSubscription: false,
		todoPhases: [],
		queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
		restorableQueue: { steering: [], followUp: [] },
		approvals: { scopes: [], grants: [] },
		ephemeralMaxTokensPreservesRequest: false,
		settings: { base: null, layers: [] },
		activeToolExecutionUpdates: [],
	};
}

/** Options for {@link RemoteAgentSession}. */
export interface RemoteAgentSessionInit {
	readonly key: string;
	readonly home: ThreadId;
	readonly agentId: string | undefined;
	readonly host: SessionHostClient | undefined;
	readonly state: SessionMirrorState;
	readonly messages: AgentMessage[];
	/** Main registry the worker session's registry mirrors. */
	readonly modelRegistry?: ModelRegistry | null;
	/** Main job manager the worker session registers its async jobs with. */
	readonly asyncJobManager?: AsyncJobManagerApi | null;
	/**
	 * Give up on the session after its dispose got no answer in time: the mirror closes as lost, and the worker stops
	 * when it hosts nothing else. Returns the stopped worker's end, which settles once its thread let go of what it
	 * held; `undefined` when the worker goes on.
	 */
	readonly abandon?: (reason: string) => Promise<void> | undefined;
	/**
	 * The home worker's end: settles once its thread has stopped and let go of what it held (the session's journal
	 * among them), after a crash or a stop.
	 */
	readonly homeEnded?: () => Promise<void> | undefined;
	/** The worker's word for the session ({@link SessionOpened.unsavedChange}); absent for a mirror never opened. */
	readonly unsavedChange?: SharedArrayBuffer;
	/** End main's hold of the home worker for this session, which else lasts until its close settled there. Idempotent. */
	readonly releaseHome?: () => void;
}

/** Content-addressed blob store shared by every session of this process (the worker writes to the same directory). */
let sharedBlobs: BlobStore | undefined;
function blobs(): BlobStore {
	sharedBlobs ??= new BlobStore(getBlobsDir());
	return sharedBlobs;
}

/** `list` without the item at `index` (unchanged when out of range). */
function withoutIndex<T>(list: readonly T[], index: number): T[] {
	return index < 0 || index >= list.length ? [...list] : [...list.slice(0, index), ...list.slice(index + 1)];
}

/** Messages one mirrored list holds that the other list has no object for, by persistence key. */
type UnpairedMessages = Map<string, AgentMessage[]>;

/** Record `message` as one the other list has no object for yet; a message without a persistence key never pairs. */
function addUnpaired(
	unpaired: UnpairedMessages,
	message: AgentMessage,
	key = sessionMessagePersistenceKey(message),
): void {
	if (key === undefined) return;
	const list = unpaired.get(key);
	if (list) list.push(message);
	else unpaired.set(key, [message]);
}

function isWalkedContainer(value: object): boolean {
	if (Array.isArray(value)) return Object.getPrototypeOf(value) === Array.prototype;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function ownEnumerableSymbols(value: object): symbol[] {
	const symbols = Object.getOwnPropertySymbols(value);
	if (symbols.length === 0) return symbols;
	return symbols.filter(sym => Object.prototype.propertyIsEnumerable.call(value, sym));
}

/**
 * Iterative strict deep equality: `Bun.deepEquals(a, b, true)` without growing the JS call stack on deeply nested
 * plain objects and arrays, except that objects with different prototypes and arrays with different non-index keys
 * are unequal, and cycles are equal when they unfold to equal trees. Other objects (Map, Set, Date, Error, typed
 * arrays, …) are compared with `Bun.deepEquals(…, true)`.
 */
function strictDeepEquals(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;

	const stack: Array<[unknown, unknown]> = [[a, b]];
	let seen: WeakMap<object, WeakSet<object>> | undefined;
	let steps = 0;

	while (stack.length > 0) {
		const pair = stack.pop()!;
		const x = pair[0];
		const y = pair[1];
		if (Object.is(x, y)) continue;
		if (typeof x !== "object" || x === null || typeof y !== "object" || y === null) return false;

		if (Object.getPrototypeOf(x) !== Object.getPrototypeOf(y)) return false;
		const xArray = Array.isArray(x);
		if (xArray !== Array.isArray(y)) return false;

		if (!isWalkedContainer(x)) {
			if (!Bun.deepEquals(x, y, true)) return false;
			continue;
		}

		steps++;
		if (steps > 16) {
			if (!seen) seen = new WeakMap();
			let mates = seen.get(x);
			if (mates?.has(y)) continue;
			if (!mates) {
				mates = new WeakSet();
				seen.set(x, mates);
			}
			mates.add(y);
		}

		if (xArray && (x as unknown[]).length !== (y as unknown[]).length) return false;

		const xKeys = Object.keys(x);
		const yKeys = Object.keys(y);
		if (xKeys.length !== yKeys.length) return false;

		const xSyms = ownEnumerableSymbols(x);
		const ySyms = ownEnumerableSymbols(y);
		if (xSyms.length !== ySyms.length) return false;

		const xRec = x as Record<PropertyKey, unknown>;
		const yRec = y as Record<PropertyKey, unknown>;
		for (let i = 0; i < xKeys.length; i++) {
			const key = xKeys[i];
			if (!Object.hasOwn(y, key) || !Object.prototype.propertyIsEnumerable.call(y, key)) return false;
			stack.push([xRec[key], yRec[key]]);
		}
		for (let i = 0; i < xSyms.length; i++) {
			const sym = xSyms[i];
			if (!Object.hasOwn(y, sym) || !Object.prototype.propertyIsEnumerable.call(y, sym)) return false;
			stack.push([xRec[sym], yRec[sym]]);
		}
	}

	return true;
}

/**
 * One object for a message both mirrored lists hold: the object of `others` (the other list's unpaired messages)
 * equal to `message`, which then leaves `others`, else `message` itself, which joins `own` until the other list
 * brings its counterpart. Equal is the same {@link sessionMessagePersistenceKey} and {@link strictDeepEquals}
 * (strict, iterative so deeply nested messages do not overflow the stack), so an entry shown with its secrets
 * restored stays apart from its message; each object pairs with at most one other.
 */
function share(message: AgentMessage, others: UnpairedMessages, own: UnpairedMessages): AgentMessage {
	const key = sessionMessagePersistenceKey(message);
	if (key === undefined) return message;
	const candidates = others.get(key);
	const at = candidates ? candidates.findIndex(candidate => strictDeepEquals(candidate, message)) : -1;
	const shared = at < 0 ? undefined : candidates?.[at];
	if (shared && candidates) {
		if (candidates.length === 1) others.delete(key);
		else candidates.splice(at, 1);
		return shared;
	}
	addUnpaired(own, message, key);
	return message;
}

/** {@link AgentViewSession} for a session homed on a subagent worker; see the module doc. */
export class RemoteAgentSession implements AgentViewSession {
	readonly instanceKey: string;
	/** Worker the session lives on. */
	readonly home: ThreadId;
	/** Registry id the session reported when it opened. */
	readonly agentId: string | undefined;
	readonly agent: AgentViewLoop;
	readonly state: AgentViewState;
	readonly sessionManager: AgentViewSessionManager;
	readonly tokenRate: TokenRateMeter;
	readonly #host: SessionHostClient | undefined;
	readonly #releaseHome: (() => void) | undefined;
	readonly #modelRegistry: ModelRegistry | undefined;
	readonly #asyncJobs: AsyncJobManagerApi | undefined;
	#state: SessionMirrorState;
	#pendingToolCalls: Set<string>;
	readonly #messages: AgentMessage[];
	#view: SessionViewState = emptyViewState();
	/**
	 * Queued entries that can no longer be restored (the home claimed them for
	 * delivery, dropped them, or retired them) while the mirror, until a queue
	 * the home published after that arrives, still lists them as restorable.
	 */
	readonly #settledQueued = new Set<string>();
	/** Queued entries restored here that the home has not retired yet; its gate drops them. */
	readonly #withdrawnQueued = new Set<string>();
	#toolNames = new Set<string>();
	#builtInTools = new Set<string>();
	#runToolCallIds = new Set<string>();
	readonly #activeUpdates = new Map<string, ToolExecutionUpdateEvent>();
	/** The calls of {@link #activeUpdates} whose newest update is no background job's last frame. */
	readonly #unsettledUpdates = new Set<string>();
	#entries: SessionEntry[] = [];
	readonly #entryIndex = new SessionEntryIndex();
	/**
	 * Messages of {@link #messages} and of {@link #entries}' message entries that the other list has no object for
	 * (see {@link share}): what an incoming message of the other list may take. A shared object is in neither, so
	 * while main watches the session both stay near empty.
	 */
	readonly #unpairedMessages: UnpairedMessages = new Map();
	readonly #unpairedEntries: UnpairedMessages = new Map();
	/** Custom entries appended here and not yet echoed back by the home worker. */
	readonly #provisional = new Set<SessionEntry>();
	#provisionalSeq = 0;
	#settings: Settings | undefined;
	#tokenizer: { model: Model | undefined; tokenizer: Tokenizer } | undefined;
	readonly #ruleSource: AgentViewRuleSource;
	readonly #listeners = new Set<AgentSessionEventListener>();
	readonly #runStateListeners = new Set<(state: SessionRunState) => void>();
	#closed: string | undefined;
	/**
	 * Why the session's close is not to be counted on: its worker died with it open or before its dispose settled, or
	 * a dispose of it got no answer in time and was abandoned, which may leave the worker running with the session.
	 */
	#lost: string | undefined;
	/** Settles as the home's dispose of the session did, once the home reported it began one. */
	#homeDispose: PromiseWithResolvers<void> | undefined;
	#disposeCall: Promise<void> | undefined;
	readonly #abandon: ((reason: string) => Promise<void> | undefined) | undefined;
	readonly #homeEnded: (() => Promise<void> | undefined) | undefined;
	readonly #unsavedChange: Int32Array | undefined;

	constructor(init: RemoteAgentSessionInit) {
		this.instanceKey = init.key;
		this.home = init.home;
		this.agentId = init.agentId;
		this.#host = init.host;
		this.#releaseHome = init.releaseHome;
		this.#modelRegistry = init.modelRegistry ?? undefined;
		this.#asyncJobs = init.asyncJobManager ?? undefined;
		this.#abandon = init.abandon;
		this.#homeEnded = init.homeEnded;
		this.#unsavedChange = init.unsavedChange && new Int32Array(init.unsavedChange);
		this.#state = init.state;
		this.#pendingToolCalls = new Set(init.state.pendingToolCalls);
		this.#messages = init.messages;
		if (!init.host) this.#closed = "never opened on its worker";
		else for (const message of init.messages) addUnpaired(this.#unpairedMessages, message);
		this.tokenRate = new TokenRateMeter(text => this.#countTokens(text));
		this.#reseedTokenRate();
		const mirror = this;
		const loopState = {
			get messages(): AgentMessage[] {
				return mirror.#messages;
			},
			get streamMessage(): AgentMessage | null {
				return mirror.#state.streamMessage;
			},
			get pendingToolCalls(): Set<string> {
				return mirror.#pendingToolCalls;
			},
			get tools() {
				return mirror.#view.tools;
			},
		};
		this.agent = {
			get isPaused(): boolean {
				return mirror.#state.isPaused;
			},
			state: loopState,
			getPendingToolResults: (): readonly ToolResultMessage[] => this.#view.pendingToolResults,
		};
		this.state = {
			get model(): Model | undefined {
				return mirror.#state.model;
			},
			get thinkingLevel(): Effort | undefined {
				return mirror.#view.agentEffort;
			},
			get messages(): AgentMessage[] {
				return mirror.#messages;
			},
		};
		this.#ruleSource = { getRules: () => this.#view.rules ?? [] };
		this.sessionManager = {
			getCwd: () => this.#state.cwd,
			getSessionId: () => this.#state.sessionId,
			getSessionFile: () => this.#state.sessionFile,
			getArtifactsDir: () => this.#state.artifactsDir,
			getUsageStatistics: () => this.#state.usageStatistics,
			getSessionName: () => this.#view.sessionName,
			getEntries: () => [...this.#entries],
			getBranch: fromId => this.#entryIndex.pathTo(fromId),
			getLeafId: () => this.#entryIndex.leafId(),
			getConversationTip: () => conversationTip(this.#entries, this.#entryIndex.branchView()),
			getSeanceSourceArtifactsDir: () => this.#view.seanceSourceArtifactsDir,
			appendCustomEntry: (customType, data) => this.#appendCustomEntry(customType, data),
			flush: () => this.#command("flushSession"),
			ensureOnDisk: () => this.#command("ensureOnDisk"),
			appendModelUsage: (usage, owner) => this.#notify("appendModelUsage", toWireData(usage), owner),
			putBlob: (data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> => blobs().put(data, options),
			putBlobSync: (data: Buffer, options?: BlobPutOptions): BlobPutResult => blobs().putSync(data, options),
			getArtifactPath: id => this.#command("getArtifactPath", id),
			getArtifactContent: id => this.#command("getArtifactContent", id),
			// Built here from the main-side settings: a mask is compiled regexes and never crosses threads.
			storeMask: () => settingsStoreMask(this.settings, this.#state.cwd),
		};
	}

	/** A closed mirror for a key whose home no longer has (or never published) the session. */
	static gone(key: string, home: ThreadId, reason: string): RemoteAgentSession {
		const session = new RemoteAgentSession({
			key,
			home,
			agentId: undefined,
			host: undefined,
			state: emptyMirrorState(),
			messages: [],
		});
		session.#closed = reason;
		return session;
	}

	/** Whether the home worker closed the session (dispose) or died. */
	get closed(): boolean {
		return this.#closed !== undefined;
	}

	get isStreaming(): boolean {
		return this.#state.isStreaming;
	}

	get runStartedAt(): number | undefined {
		return this.#state.runStartedAt;
	}

	get ircWakesPending(): boolean {
		return this.#state.ircWakesPending;
	}

	get messages(): AgentMessage[] {
		return this.#messages;
	}

	get sessionFile(): string | undefined {
		return this.#state.sessionFile;
	}

	get model(): Model | undefined {
		return this.#state.model;
	}

	/** The model the session asked for; {@link model} is the route serving its runs. */
	get requestedModel(): Model | undefined {
		return this.#state.requestedModel;
	}

	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#state.thinkingLevel;
	}

	get servingModel(): ServingModel | undefined {
		return this.#state.servingModel;
	}

	get effectiveExtensionRoots(): EffectiveExtensionRoots {
		return this.#state.effectiveExtensionRoots;
	}

	get hindsightActive(): boolean {
		return this.#state.hindsightActive;
	}

	/**
	 * The session holds a change its storage has not durably taken, as the worker's word says now: the worker stores it
	 * synchronously in the write path, so it holds at the moment of a stop and after the worker's thread has ended.
	 */
	get holdsUnsavedChange(): boolean {
		return this.#unsavedChange !== undefined && Atomics.load(this.#unsavedChange, 0) === 1;
	}

	/**
	 * Main-side equivalent of the child's settings: the mirrored main instance under the child's own overlay layers.
	 * Where a layer fails the check `restoreOverlay` makes, the mirrored main instance alone, with a warning: a reader
	 * of a session's settings does not expect a throw.
	 */
	get settings(): Settings {
		if (this.#settings) return this.#settings;
		const source = this.#view.settings;
		let settings: Settings;
		try {
			settings = settingsFromSource(source);
		} catch (error) {
			logger.warn("Worker-homed session's settings do not restore on main; reading the main settings below them", {
				agent: this.agentId ?? this.instanceKey,
				error: error instanceof Error ? error.message : String(error),
			});
			settings = settingsSourceBase(source);
		}
		this.#settings = settings;
		return settings;
	}

	/** The main registry the worker session's registry mirrors. */
	get modelRegistry(): ModelRegistry {
		if (this.#modelRegistry) return this.#modelRegistry;
		throw new Error(
			`Agent session ${this.agentId ?? this.instanceKey} on worker ${this.home} uses a worker-local model registry; ` +
				"worker-homed sessions must be built over a main registry to be viewed",
		);
	}

	/** Extension runner of the nearest main-thread ancestor session, which loaded the extensions the worker re-imported. */
	get extensionRunner(): ExtensionRunner | undefined {
		return this.#mainAncestor()?.extensionRunner;
	}

	get sessionId(): string {
		return this.#view.providerSessionId || this.#state.sessionId;
	}

	get ttsrManager(): AgentViewRuleSource | undefined {
		return this.#view.rules ? this.#ruleSource : undefined;
	}

	get hasAbortedToolCallTail(): boolean {
		return this.#view.hasAbortedToolCallTail;
	}

	get systemPrompt(): string[] {
		return this.#view.systemPrompt;
	}

	get skills(): readonly Skill[] {
		return this.#view.skills;
	}

	get isAutoThinking(): boolean {
		return this.#view.isAutoThinking;
	}

	get isCompacting(): boolean {
		return this.#view.isCompacting;
	}

	get compactionSpeculation(): "idle" | "running" | "armed" {
		return this.#view.compactionSpeculation;
	}

	get contextUsageRevision(): number {
		return this.#view.contextUsageRevision;
	}

	get isGeneratingHandoff(): boolean {
		return this.#view.isGeneratingHandoff;
	}

	get isRetrying(): boolean {
		return this.#view.isRetrying;
	}

	get retryAttempt(): number {
		return this.#view.retryAttempt;
	}

	get isTtsrAbortPending(): boolean {
		return this.#view.isTtsrAbortPending;
	}

	get hasInterruptibleInput(): boolean {
		return this.#view.hasInterruptibleInput;
	}

	getSessionStats(): SessionStats {
		return this.#state.sessionStats;
	}

	getAdvisorStatusOverview(): AgentSessionAdvisorOverview {
		return this.#state.advisorOverview;
	}

	getSessionAgents(): AgentDefinition[] {
		return this.#state.sessionAgents;
	}

	hasQueuedIrcFrom(from: string): boolean {
		return this.#state.ircQueuedFrom.includes(from);
	}

	/**
	 * Only ever called on the caller's own session, which is homed on the
	 * caller's thread; draining another thread's queue from a mirror would
	 * consume records its owner is about to inject.
	 */
	drainPendingIrcInboxMessages(_agentId: string, _opts?: { ifAny?: (msg: IrcMessage) => boolean }): IrcMessage[] {
		throw new Error(
			`drainPendingIrcInboxMessages must run on the session's home thread (${this.home}), not on a mirror`,
		);
	}

	emitIrcRelayObservation(record: CustomMessage): void {
		this.#notify("emitIrcRelayObservation", record);
	}

	activeToolExecutionUpdates(): readonly ToolExecutionUpdateEvent[] {
		return [...this.#activeUpdates.values()];
	}

	unsettledToolExecutionUpdates(): readonly ToolExecutionUpdateEvent[] {
		return [...this.#unsettledUpdates].flatMap(id => this.#activeUpdates.get(id) ?? []);
	}

	toolExecutionUpdate(toolCallId: string): ToolExecutionUpdateEvent | undefined {
		return this.#activeUpdates.get(toolCallId);
	}

	/** Keeps `update` as its call's newest, and whether the call is still unsettled. */
	#keepUpdate(update: ToolExecutionUpdateEvent): void {
		this.#activeUpdates.set(update.toolCallId, update);
		if (isSettledJobFrame(update.partialResult?.details)) this.#unsettledUpdates.delete(update.toolCallId);
		else this.#unsettledUpdates.add(update.toolCallId);
	}

	settleInFlightMessagePersistence(): Promise<void> {
		if (this.#closed !== undefined) return Promise.resolve();
		return this.#command("settleInFlightMessagePersistence");
	}

	/** Display transcript built on main from the mirrored entries (already in display form) and leaf. */
	buildTranscriptSessionContext(options?: TranscriptSessionContextOptions): SessionContext {
		const keepLive = options?.keepInFlightToolCalls === true && this.#state.isStreaming;
		return buildSessionContext(this.#entries, this.#entryIndex.leafId(), this.#entryIndex.entriesById(), {
			transcript: true,
			collapseCompactedHistory: options?.collapseCompactedHistory,
			includeTranscriptEntryIds: options?.includeTranscriptEntryIds,
			keptCompactionDividers: options?.keptCompactionDividers,
			liveFromEntryId: options?.liveFromEntryId,
			transcriptFromEntryId: options?.transcriptFromEntryId,
			inFlightToolCallIds: keepLive ? this.#runToolCallIds : undefined,
			resolveFrameData: data => lazyImageDataSync(blobs(), data),
		});
	}

	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined {
		const usage = this.#view.contextUsage;
		if (!usage || options?.contextWindow === undefined) return usage;
		const contextWindow =
			Number.isFinite(options.contextWindow) && options.contextWindow > 0 ? options.contextWindow : 0;
		return { ...usage, contextWindow, percent: contextWindow > 0 ? (usage.tokens / contextWindow) * 100 : 0 };
	}

	autoResolvedThinkingLevel(): Effort | undefined {
		return this.#view.autoResolvedThinkingLevel;
	}

	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#view.configuredThinkingLevel;
	}

	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		return this.#view.availableEffortSelectors;
	}

	/** Applied to the mirror at once; the home worker applies it (with clamping) and its next patch reconciles. */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist?: boolean): void {
		this.#view = { ...this.#view, configuredThinkingLevel: level, isAutoThinking: level === AUTO_THINKING };
		if (level !== AUTO_THINKING) this.#state = { ...this.#state, thinkingLevel: level };
		this.#notify("setThinkingLevel", level, persist);
	}

	/** Next selector in the mirrored cycle order (off → auto → minimal..max → off), applied like {@link setThinkingLevel}. */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.#view.availableEffortSelectors;
		if (levels.length === 0) return undefined;
		const configured = this.#view.configuredThinkingLevel;
		const current = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const index = current ? levels.indexOf(current) : -1;
		const next = levels[(index + 1) % levels.length];
		if (!next) return undefined;
		this.setThinkingLevel(next);
		return next;
	}

	resolveTemporaryModelThinkingLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return roleThinkingLevelForModel(this.settings, this.modelRegistry.getAvailable(), model);
	}

	setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean },
	): Promise<void> {
		return this.#command("setModelTemporary", toWireData(model), thinkingLevel, options);
	}

	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		return resolveRoleModelCycle(
			this.settings,
			this.modelRegistry.getAvailable(),
			this.#state.model,
			lastModelChangeRole(this.#entryIndex.branchView()),
			roleOrder,
		);
	}

	cycleRoleModels(
		roleOrder: readonly string[],
		direction?: "forward" | "backward",
	): Promise<RoleModelCycleResult | undefined> {
		return this.#command("cycleRoleModels", roleOrder, direction);
	}

	applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		return this.#command("applyRoleModel", toWireData(entry));
	}

	effectiveServiceTier(model: Model): ServiceTier | undefined {
		return serviceTierForModel(this.settings, model, this.#view.serviceTierByFamily);
	}

	isFastModeActive(): boolean {
		return this.#view.fastModeActive;
	}

	getAnthropicSlowModeLabel(): string | undefined {
		return this.#view.anthropicSlowModeLabel;
	}

	getPrewalkState(): Prewalk | undefined {
		return this.#view.prewalk;
	}

	getGoalModeState(): GoalModeState | undefined {
		return this.#view.goalMode;
	}

	getAdvisorCost(): number {
		return this.#view.advisorCost;
	}

	isAdvisorUsingSubscription(): boolean {
		return this.#view.advisorUsingSubscription;
	}

	fetchUsageReports(signal?: AbortSignal): Promise<UsageReport[] | null> {
		return this.#command("fetchUsageReports", signal);
	}

	getAsyncJobSnapshot(options?: { recentLimit?: number }): AsyncJobSnapshot | null {
		return this.#asyncJobs ? asyncJobSnapshot(this.#asyncJobs, this.agentId, options) : null;
	}

	getAsyncJobTree(options?: { recentLimit?: number }): AsyncJobTree | null {
		return this.#asyncJobs ? asyncJobTree(this.#asyncJobs, this.agentId, options) : null;
	}

	getRunningJobWidgets(): JobWidgetEntry[] {
		return this.#asyncJobs ? runningJobWidgets(this.#asyncJobs, this.agentId) : [];
	}

	inspectAsyncJob(id: string): AsyncJobInspection | undefined {
		return this.#asyncJobs ? inspectAsyncJob(this.#asyncJobs, this.agentId, id) : undefined;
	}

	cancelAsyncJob(id: string): boolean {
		return this.#asyncJobs !== undefined && cancelOwnedAsyncJob(this.#asyncJobs, this.agentId, id);
	}

	requestJobCaptions(): void {
		if (this.#asyncJobs) requestJobTreeCaptions(this.#asyncJobs, this.agentId);
	}

	getTodoPhases(): TodoPhase[] {
		return this.#view.todoPhases;
	}

	/** Applied to the mirror at once and sent to the home worker. */
	setTodoPhases(phases: TodoPhase[]): void {
		this.#view = { ...this.#view, todoPhases: phases };
		this.#notify("setTodoPhases", toWireData(phases));
	}

	/** Same two steps as a home session: the optimistic entry and the mirror update reach the worker in order. */
	commitTodoPhases(phases: TodoPhase[]): void {
		this.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases });
		this.setTodoPhases(phases);
	}

	/**
	 * Main-thread renderer source for the child's tool `name`: the nearest
	 * main-thread ancestor's tool of that name (worker tool copies drop their
	 * render hooks), and only while the child itself registers the name.
	 */
	getToolByName(name: string): AgentTool | undefined {
		return this.#toolNames.has(name) ? this.#mainAncestor()?.getToolByName(name) : undefined;
	}

	hasBuiltInTool(name: string): boolean {
		return this.#builtInTools.has(name);
	}

	getQueuedMessages(): { steering: readonly string[]; followUp: readonly string[]; liveSteered: number } {
		return this.#view.queuedMessages;
	}

	/**
	 * Restore the newest user-authored queued message (steering first) the home
	 * has not claimed for delivery, drop it from the mirror, and have the home
	 * take it out of its queue. Main decides: the home's gate asks main before
	 * delivering any restorable entry, so a message restored here is never
	 * delivered too.
	 */
	popLastQueuedMessage(): RestoredQueuedMessage | undefined {
		const queue = this.#view.restorableQueue;
		const chips = this.#view.queuedMessages;
		const steering = this.#lastRestorable(queue.steering);
		const followUp = steering < 0 ? this.#lastRestorable(queue.followUp) : -1;
		let popped: SessionQueuedEntry;
		if (steering >= 0) {
			popped = queue.steering[steering];
			// Chips list live-steered messages ahead of the queue: restorable entries align with their tail.
			const chip = chips.steering.length - (queue.steering.length - steering);
			this.#view = {
				...this.#view,
				restorableQueue: { steering: withoutIndex(queue.steering, steering), followUp: queue.followUp },
				queuedMessages: { ...chips, steering: withoutIndex(chips.steering, chip) },
			};
		} else if (followUp >= 0) {
			popped = queue.followUp[followUp];
			const chip = chips.followUp.length - (queue.followUp.length - followUp);
			this.#view = {
				...this.#view,
				restorableQueue: { steering: queue.steering, followUp: withoutIndex(queue.followUp, followUp) },
				queuedMessages: { ...chips, followUp: withoutIndex(chips.followUp, chip) },
			};
		} else {
			return undefined;
		}
		this.#withdraw(popped.id);
		return popped.message;
	}

	/**
	 * Bridge only, synchronous: the home's gate is about to deliver queued
	 * entries `ids`. Returns those already restored here, which the home drops;
	 * either way none of them is restorable any more.
	 */
	claimQueued(ids: readonly string[]): string[] {
		const restored: string[] = [];
		for (const id of ids) {
			if (this.#withdrawnQueued.has(id)) restored.push(id);
			this.#settle(id);
		}
		return restored;
	}

	hasSessionApproval(key: string): boolean {
		return this.#view.approvals.scopes.includes(key);
	}

	/** The child's conversation tier, as mirrored, over the database of its agent directory. */
	getApprovalGrants(): ApprovalGrantStore {
		const grants = getApprovalGrants(this.settings.getAgentDir());
		for (const key of this.#view.approvals.grants) grants.session.record(key);
		return grants;
	}

	resume(): Promise<void> {
		return this.#command("resume");
	}

	retry(): Promise<boolean> {
		return this.#command("retry");
	}

	abortRetry(): void {
		this.#notify("abortRetry");
	}

	abortCompaction(reason?: unknown): void {
		this.#notify("abortCompaction", toWireData(reason));
	}

	abortHandoff(): void {
		this.#notify("abortHandoff");
	}

	runEphemeralTurn(args: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
		return this.#command("runEphemeralTurn", args);
	}

	ephemeralMaxTokensPreservesRequest(): boolean {
		return this.#view.ephemeralMaxTokensPreservesRequest;
	}

	exportToHtml(outputPath?: string, useUserThemes?: boolean): Promise<string> {
		return this.#command("exportToHtml", outputPath, useUserThemes);
	}

	/** Idle maintenance runs on the home worker; its blocking predicates are answered synchronously from main. */
	enableIdleMaintenance(options: IdleMaintenanceOptions = {}): void {
		const { isBlocked, scheduledTurn, onRecap } = options;
		this.#notify("enableIdleMaintenance", {
			isBlocked: isBlocked && rpcSync(() => isBlocked()),
			scheduledTurn: scheduledTurn && rpcSync(() => scheduledTurn()),
			onRecap,
		});
	}

	refreshIdleMaintenance(): void {
		this.#notify("refreshIdleMaintenance");
	}

	/**
	 * What a cold revive of subagent `id`, a child of this session, takes from it, read on its home: its
	 * live inputs, settings and the tools of `descriptors` its kernels define now; null when it holds no
	 * tool session.
	 */
	subagentParentInputs(id: string, descriptors: readonly EvalToolDescriptor[]): Promise<SubagentParentInputs | null> {
		return this.#command("subagentParentInputs", id, descriptors);
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		const first = this.#listeners.size === 0;
		this.#listeners.add(listener);
		if (first) this.#watch(true);
		return () => {
			if (!this.#listeners.delete(listener)) return;
			if (this.#listeners.size === 0) this.#watch(false);
		};
	}

	subscribeRunState(listener: (state: SessionRunState) => void): () => void {
		this.#runStateListeners.add(listener);
		return () => {
			this.#runStateListeners.delete(listener);
		};
	}

	deliverIrcMessage(msg: IrcMessage): Promise<"injected" | "woken"> {
		return this.#command("deliverIrcMessage", msg);
	}

	waitForIrcReplies(): Promise<void> {
		if (this.#closed !== undefined) return Promise.resolve();
		return this.#command("waitForIrcReplies");
	}

	prompt(text: string, options?: PromptOptions): Promise<boolean> {
		return this.#command("prompt", text, options);
	}

	steer(text: string, images?: ImageContent[], options?: SteerOptions): Promise<void> {
		return this.#command("steer", text, images, options);
	}

	/** Take back a queued message on the home worker; a session that is already gone holds none. */
	removeQueuedMessage(target: QueuedMessageTarget, queue: "steering" | "followUp"): Promise<boolean> {
		if (this.#closed !== undefined) return Promise.resolve(false);
		return this.#command("removeQueuedMessage", target, queue);
	}

	abort(options?: SessionAbortOptions): Promise<void> {
		if (this.#closed !== undefined) return Promise.resolve();
		return this.#command("abort", options);
	}

	setWorkPoolYieldItems(items: readonly WorkPoolYieldItem[]): Promise<void> {
		return this.#command("setWorkPoolYieldItems", items);
	}

	/**
	 * Have the home worker write what the session's transcript owes while it stays open. A worker that is gone, or that
	 * does not answer within {@link OWED_TRANSCRIPT_WRITE_TIMEOUT_DEFAULT_MS}, fails it: nothing proves the change was
	 * written. A session whose home began its own dispose writes nothing here: that dispose's close writes what it
	 * owes, and {@link dispose} reports how it ended.
	 */
	writeOwedTranscript(): Promise<void> {
		if (this.#homeDispose) return Promise.resolve();
		const timeoutMs = owedTranscriptWriteTimeoutMs;
		return withTimeout(
			this.#command("writeOwedTranscript"),
			timeoutMs,
			`Subagent worker ${this.home} did not write what the session owes within ${timeoutMs}ms`,
		);
	}

	/**
	 * Dispose on the home worker; repeated calls share the outcome. A session whose home began disposing it ends as
	 * that dispose did, and the home is still asked to dispose it: that joins a dispose already running, or starts the
	 * one a `beginDispose` alone left owed. One whose close cannot have completed fails: its worker was lost with it
	 * open or before the close settled, or did not answer within the bound, after which the session is abandoned
	 * ({@link RemoteAgentSessionInit.abandon}). A worker stopped for that, or lost, has let go of what it held once this
	 * fails, unless its thread did not end within {@link threadEndTimeout}: then this fails with the
	 * {@link ThreadNotEndedError} that names that thread, which still holds the session's transcript. One whose worker
	 * ended holding a change of the session its storage had not durably taken ({@link holdsUnsavedChange}) says the
	 * change is not confirmed written. `wait` aborts when the caller stops waiting: main's hold of the home worker then
	 * ends before the close has settled ({@link RemoteAgentSessionInit.releaseHome}).
	 */
	dispose(options?: AgentSessionDisposeOptions, wait?: AbortSignal): Promise<void> {
		const disposing = (this.#disposeCall ??= this.#disposeOnHome(options).finally(() => this.#releaseHome?.()));
		if (wait) this.#releaseHomeOn(wait, disposing);
		return disposing;
	}

	/** End main's hold of the home worker once `wait` aborts, unless `disposing` settled first. */
	#releaseHomeOn(wait: AbortSignal, disposing: Promise<void>): void {
		const release = this.#releaseHome;
		if (!release) return;
		if (wait.aborted) {
			release();
			return;
		}
		wait.addEventListener("abort", release, { once: true });
		void disposing.catch(() => {}).then(() => wait.removeEventListener("abort", release));
	}

	async #disposeOnHome(options?: AgentSessionDisposeOptions): Promise<void> {
		const homeDispose = this.#homeDispose;
		if (!homeDispose && this.#lost !== undefined) throw await this.#lostOnHome(this.#lost);
		if (!homeDispose && (this.#closed !== undefined || !this.#host)) return;
		const timeoutMs = remoteDisposeTimeoutMs;
		const timedOut = new Error(
			`Subagent worker ${this.home} did not dispose agent session ${this.agentId ?? this.instanceKey} within ${timeoutMs}ms`,
		);
		try {
			await withTimeout(this.#homeDisposeCall(homeDispose, options), timeoutMs, timedOut);
		} catch (error) {
			if (error === timedOut) {
				const ended = this.#abandon?.(timedOut.message);
				if (ended) throw await this.#afterThreadEnd(ended, timedOut);
			} else if (error instanceof RpcClosedError) throw await this.#lostOnHome(error.message);
			else if (this.#lost !== undefined) throw await this.#lostOnHome(this.#lost);
			throw error;
		}
	}

	/**
	 * The failure of a dispose its worker was lost in, once the worker's thread has stopped: a revive or a move that
	 * follows the dispose then finds the session's journal let go, as it does after the worker's exit parks an agent.
	 */
	async #lostOnHome(reason: string): Promise<Error> {
		const ended = this.#homeEnded?.();
		const lost = this.#workerLostError(reason);
		return ended ? this.#afterThreadEnd(ended, lost) : this.#withUnsavedChange(lost);
	}

	/** `failure`, saying the change is not confirmed written when the session holds one its storage has not taken. */
	#withUnsavedChange(failure: Error): Error {
		return this.holdsUnsavedChange ? new Error(`${failure.message}, and ${UNSAVED_CHANGE_LOST}`) : failure;
	}

	/**
	 * `failure`, once the stopped worker's thread has ended (`ended`), saying the change is not confirmed written when
	 * the session's word is set then ({@link holdsUnsavedChange}); or within {@link threadEndTimeout} the failure that
	 * names that thread, which still holds the session's transcript: the lifecycle then holds the agent until `ended`,
	 * so only a revive waits for it.
	 */
	async #afterThreadEnd(ended: Promise<void>, failure: Error): Promise<Error> {
		const timeoutMs = threadEndTimeout();
		const thread = `Subagent worker ${this.home}`;
		const late = new ThreadNotEndedError(
			`${failure.message}; its thread has not stopped within ${timeoutMs}ms and still holds the session's transcript`,
			thread,
			ended,
		);
		try {
			await withTimeout(ended, timeoutMs, late);
			return this.#withUnsavedChange(failure);
		} catch (error) {
			if (error === late) return late;
			throw error;
		}
	}

	/**
	 * Have the home dispose the session. Once the home reported it began a dispose, the outcome it reports
	 * ({@link homeDisposed}) or the worker's loss settles this, whichever comes first, beside the answer to the call:
	 * the call goes straight to the host the mirror keeps, which still serves `dispose` after `closed`.
	 */
	#homeDisposeCall(homeDispose: PromiseWithResolvers<void> | undefined, options?: AgentSessionDisposeOptions) {
		if (!homeDispose) return this.#command("dispose", options);
		if (!this.#host) return homeDispose.promise;
		return Promise.race([homeDispose.promise, this.#host.remote.call("dispose", options)]);
	}

	#workerLostError(reason: string): Error {
		return new Error(
			`Subagent worker ${this.home} was lost before agent session ${this.agentId ?? this.instanceKey} closed: ${reason}`,
		);
	}

	/** Bridge only: merge a state patch from the publisher. */
	applyPatch(patch: Partial<SessionMirrorState>): void {
		if (this.#closed !== undefined) return;
		this.#state = { ...this.#state, ...patch };
		if (patch.pendingToolCalls) this.#pendingToolCalls = new Set(patch.pendingToolCalls);
	}

	/** Bridge only: apply a message-list change in place (the array identity is stable). */
	applyMessages(delta: SessionMessagesDelta): void {
		if (this.#closed !== undefined) return;
		if (delta.kind === "replace") {
			// The replaced messages go, so every message entry's object is unpaired again.
			this.#messages.length = 0;
			this.#unpairedMessages.clear();
			this.#unpairedEntries.clear();
			for (const entry of this.#entries) {
				if (entry.type === "message") addUnpaired(this.#unpairedEntries, entry.message);
			}
		}
		for (const message of delta.messages) {
			this.#messages.push(share(message, this.#unpairedEntries, this.#unpairedMessages));
		}
	}

	/**
	 * Bridge only: a watch started; replace the view state with the publisher's
	 * snapshot and catch the entry list (kept across watches) up with `entries`.
	 */
	applyView(state: SessionViewState, entries: SessionEntriesDelta | undefined): void {
		if (this.#closed !== undefined) return;
		this.#view = state;
		this.#pruneSettled(state.restorableQueue);
		this.#activeUpdates.clear();
		this.#unsettledUpdates.clear();
		for (const update of state.activeToolExecutionUpdates) this.#keepUpdate(update);
		if (entries) this.applyEntries(entries);
		this.#entryIndex.setLeaf(state.leafId);
		this.#syncViewDerived(state);
		this.#reseedTokenRate();
	}

	/** Bridge only: merge a view-state patch from the publisher. */
	applyViewPatch(patch: Partial<SessionViewState>): void {
		if (this.#closed !== undefined) return;
		this.#view = { ...this.#view, ...patch };
		if (patch.restorableQueue) this.#pruneSettled(patch.restorableQueue);
		if (patch.leafId !== undefined) this.#entryIndex.setLeaf(patch.leafId);
		if (patch.toolCallsSettledUnseen !== undefined) this.#settleUnseenUpdates();
		this.#syncViewDerived(patch);
	}

	/**
	 * Drops the frames the worker session dropped as it came back to its agent: the forwarded stream carried none of
	 * the events it missed, so this mirror holds the same stale frames, which the same rule finds from the worker's
	 * executing calls (sent in the state patch before this view patch) and the job manager both sides read.
	 */
	#settleUnseenUpdates(): void {
		const settled = callsSettledUnseen(
			this.#unsettledUpdates,
			id => this.#activeUpdates.get(id),
			this.#pendingToolCalls,
			this.getAsyncJobSnapshot()?.running ?? [],
		);
		for (const id of settled) {
			this.#unsettledUpdates.delete(id);
			this.#activeUpdates.delete(id);
		}
	}

	/** Bridge only: apply an entry-list change; locally appended entries give way to the worker's. */
	applyEntries(delta: SessionEntriesDelta): void {
		if (this.#closed !== undefined) return;
		if (delta.kind === "replace") {
			// The replaced entries go, so every message's object is unpaired again.
			this.#unpairedEntries.clear();
			this.#unpairedMessages.clear();
			for (const message of this.#messages) addUnpaired(this.#unpairedMessages, message);
		}
		for (const entry of delta.entries) {
			if (entry.type === "message") {
				entry.message = share(entry.message, this.#unpairedMessages, this.#unpairedEntries);
			}
		}
		if (delta.kind === "append" && this.#provisional.size === 0) {
			for (const entry of delta.entries) {
				this.#entries.push(entry);
				this.#entryIndex.insert(entry);
			}
			return;
		}
		// Provisional entries are custom entries: dropping them leaves no message unpaired.
		const kept = delta.kind === "replace" ? [] : this.#entries.filter(entry => !this.#provisional.has(entry));
		this.#provisional.clear();
		this.#entries = [...kept, ...delta.entries];
		this.#entryIndex.rebuild(this.#entries);
		this.#entryIndex.setLeaf(this.#view.leafId);
	}

	/** Bridge only: dispatch one forwarded event to subscribers. */
	applyEvent(event: AgentSessionEvent): void {
		if (this.#closed !== undefined) return;
		this.#trackEvent(event);
		// Snapshot the subscribers so callbacks can add or remove listeners during dispatch.
		for (const listener of Array.from(this.#listeners)) {
			try {
				listener(event);
			} catch (error) {
				logger.warn("RemoteAgentSession listener threw", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** Bridge only: report a run-state transition to run-state subscribers. */
	applyRunState(state: SessionRunState): void {
		if (this.#closed !== undefined) return;
		// Match event delivery: mutations during a callback affect the next dispatch.
		for (const listener of Array.from(this.#runStateListeners)) {
			try {
				listener(state);
			} catch (error) {
				logger.warn("RemoteAgentSession run-state listener threw", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** Bridge only: the home's own dispose of the session settled; `error` is how its close failed. */
	homeDisposed(error: string | undefined): void {
		if (error === undefined) this.#homeDispose?.resolve();
		else this.#homeDispose?.reject(new Error(error));
	}

	/**
	 * Bridge only: the home began disposing the session, or the worker was lost (`lost`) with it open or before that
	 * dispose settled. The mirror keeps its last data, reports idle to run-state subscribers that saw it running,
	 * and drops every listener and what it kept to pair the deltas it no longer applies.
	 */
	close(reason: string, lost = false): void {
		if (lost) {
			this.#lost ??= reason;
			this.#homeDispose?.reject(this.#workerLostError(reason));
		} else if (this.#closed === undefined) {
			this.#homeDispose = Promise.withResolvers<void>();
			// A dispose may never come to wait on it, so its failure must not surface as unhandled.
			this.#homeDispose.promise.catch(() => {});
		}
		if (this.#closed !== undefined) return;
		const wasRunning = this.#state.runStartedAt !== undefined;
		this.#state = { ...this.#state, isStreaming: false, runStartedAt: undefined, streamMessage: null };
		if (wasRunning) this.applyRunState("idle");
		this.#closed = reason;
		this.#settledQueued.clear();
		this.#withdrawnQueued.clear();
		this.#unpairedMessages.clear();
		this.#unpairedEntries.clear();
		this.#listeners.clear();
		this.#runStateListeners.clear();
	}

	/** Keep the event-derived mirror (stream message, running tool updates, tok/s meter) current. */
	#trackEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_start":
				if (event.message.role !== "assistant") return;
				this.#state = { ...this.#state, streamMessage: event.message };
				this.tokenRate.begin(event.message.timestamp);
				return;
			case "message_update": {
				if (event.message.role !== "assistant") return;
				this.#state = { ...this.#state, streamMessage: event.message };
				const delta = event.assistantMessageEvent;
				if (delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta") {
					this.tokenRate.push(delta.delta);
				}
				return;
			}
			case "message_end":
				this.#state = { ...this.#state, streamMessage: null };
				if (event.message.role === "assistant") {
					const message = event.message;
					this.tokenRate.end(
						message.usage.output,
						message.duration !== undefined ? message.timestamp + message.duration : undefined,
					);
				}
				return;
			case "tool_execution_update":
				this.#keepUpdate(event);
				return;
			case "tool_execution_end":
				this.#activeUpdates.delete(event.toolCallId);
				this.#unsettledUpdates.delete(event.toolCallId);
				return;
		}
	}

	/** Refresh lookups derived from view fields present in `changed`. */
	#syncViewDerived(changed: Partial<SessionViewState>): void {
		if (changed.toolNames) this.#toolNames = new Set(changed.toolNames);
		if (changed.builtInTools) this.#builtInTools = new Set(changed.builtInTools);
		if (changed.runToolCallIds) this.#runToolCallIds = new Set(changed.runToolCallIds);
		if (changed.settings) this.#settings = undefined;
	}

	/** Seed the tok/s meter from the newest completed assistant turn (attach, watch restart). */
	#reseedTokenRate(): void {
		for (let i = this.#messages.length - 1; i >= 0; i--) {
			const message = this.#messages[i];
			if (message?.role !== "assistant" || message.duration === undefined) continue;
			this.tokenRate.seed(message.usage.output, message.duration);
			return;
		}
		this.tokenRate.reset();
	}

	#countTokens(text: string): number {
		const model = this.#state.model;
		let cached = this.#tokenizer;
		if (!cached || cached.model !== model) {
			cached = { model, tokenizer: new Tokenizer(model) };
			this.#tokenizer = cached;
		}
		return cached.tokenizer.countTokens(text);
	}

	/** Optimistic local entry, replaced by the worker's own once its entries delta arrives. */
	#appendCustomEntry(customType: string, data: unknown): void {
		const wireData = toWireData(data);
		this.#notify("appendCustomEntry", customType, wireData);
		if (this.#closed !== undefined) return;
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data: wireData,
			id: `pending:${++this.#provisionalSeq}`,
			parentId: this.#entryIndex.leafId(),
			timestamp: new Date().toISOString(),
		};
		this.#provisional.add(entry);
		this.#entries.push(entry);
		this.#entryIndex.insert(entry);
	}

	/** Nearest main-thread session among the agent's recorded ancestors, else the main agent's. */
	#mainAncestor(): AgentSession | undefined {
		const registry = AgentRegistry.global();
		const ref = this.agentId === undefined ? undefined : registry.get(this.agentId);
		for (const id of agentAncestors(registry, ref)) {
			const session = registry.get(id)?.session;
			if (session && isLocalAgentSession(session)) return session;
		}
		const main = registry.get(MAIN_AGENT_ID)?.session;
		return main && isLocalAgentSession(main) ? main : undefined;
	}

	#goneError(): RpcClosedError {
		return new RpcClosedError(
			`Agent session ${this.agentId ?? this.instanceKey} on worker ${this.home} is gone: ${this.#closed ?? "worker link closed"}`,
		);
	}

	/** Index of the newest entry of `entries` neither claimed for delivery nor already restored; -1 when none. */
	#lastRestorable(entries: readonly SessionQueuedEntry[]): number {
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (!entry.claimed && !this.#settledQueued.has(entry.id) && !this.#withdrawnQueued.has(entry.id)) return i;
		}
		return -1;
	}

	/**
	 * Have the home retire restored entry `id`: take it out of its queue, or keep
	 * whatever holds it aside (a follow-up parked behind a wake turn) from putting
	 * it back. Until the home confirms, its gate drops the entry.
	 */
	#withdraw(id: string): void {
		if (this.#closed !== undefined || !this.#host) return;
		this.#withdrawnQueued.add(id);
		this.#host.remote.call("popQueuedMessage", id).then(
			() => this.#settle(id),
			(error: unknown) => {
				if (error instanceof RpcClosedError) return;
				logger.warn("RemoteAgentSession failed to withdraw a queued message", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			},
		);
	}

	/**
	 * The home settled entry `id` (claimed it for delivery, dropped it, or
	 * retired it): stop vetoing it, and keep it unrestorable while the mirror
	 * still lists it. Every queue the home publishes after this point lists it
	 * flagged or not at all, so the first one retires the mark.
	 */
	#settle(id: string): void {
		this.#withdrawnQueued.delete(id);
		const queue = this.#view.restorableQueue;
		const listed = (entry: SessionQueuedEntry) => entry.id === id && !entry.claimed;
		if (queue.steering.some(listed) || queue.followUp.some(listed)) this.#settledQueued.add(id);
	}

	/** A newly published queue lists settled entries flagged or not at all: their marks have served. */
	#pruneSettled(queue: SessionRestorableQueue): void {
		if (this.#settledQueued.size === 0) return;
		const restorable = new Set<string>();
		for (const entry of queue.steering) if (!entry.claimed) restorable.add(entry.id);
		for (const entry of queue.followUp) if (!entry.claimed) restorable.add(entry.id);
		for (const id of this.#settledQueued) if (!restorable.has(id)) this.#settledQueued.delete(id);
	}

	#watch(on: boolean): void {
		this.#notify("watch", on);
	}

	/** Fire-and-forget command to the home worker; dropped once the session is gone. */
	#notify<K extends keyof SessionHostProtocol & string>(method: K, ...args: SessionHostProtocol[K]["args"]): void {
		if (this.#closed !== undefined || !this.#host) return;
		this.#host.remote.notify(method, ...args);
	}

	async #command<K extends keyof SessionHostProtocol & string>(
		method: K,
		...args: SessionHostProtocol[K]["args"]
	): Promise<SessionHostProtocol[K]["result"]> {
		if (this.#closed !== undefined || !this.#host) throw this.#goneError();
		try {
			return await this.#host.remote.call(method, ...args);
		} catch (error) {
			if (error instanceof RpcClosedError) throw this.#goneError();
			throw error;
		}
	}
}
