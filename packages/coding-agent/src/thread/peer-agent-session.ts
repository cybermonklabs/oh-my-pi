/**
 * Worker-side handle for an agent session homed on another thread (the main
 * thread or a sibling worker).
 *
 * One canonical instance per instance key (see `./session-directory`), built
 * by the `"agent-session"` codec. Every synchronous member is a `callSync` to
 * the main thread's bridge, which answers from its local session or its
 * `RemoteAgentSession` mirror; commands go to main asynchronously and main
 * routes them to the home thread. `subscribe`, `subscribeRunState` and
 * `subscribeWakeState` keep one main-side forwarding subscription each, shared
 * by every local listener.
 */
import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { IrcMessage, IrcSessionDelivery } from "../irc/irc-types";
import type { EffectiveExtensionRoots } from "../capability/types";
import type {
	AgentModelChange,
	AgentModelSelectionState,
	AgentSessionAdvisorOverview,
	AgentSessionHandle,
	AgentSessionLoopHandle,
	AgentSessionManagerHandle,
	InheritedContext,
} from "../session/agent-session-handle";
import type { AgentSessionEvent, AgentSessionEventListener } from "../session/agent-session-events";
import type {
	AgentSessionDisposeOptions,
	HeadReload,
	PromptOptions,
	SessionStats,
	SteerOptions,
} from "../session/agent-session-types";
import type { CustomMessage } from "../session/messages";
import type { ServingModel } from "../session/retry-fallback-chains";
import type { TranscriptViewOptions } from "../session/transcript-view";
import type { AgentDefinition } from "../task/types";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { ThreadId } from "./identity";
import { emptyMirrorState } from "./remote-agent-session";
import { RpcClosedError } from "./rpc";
import { findRemoteSession, rememberRemoteSession } from "./session-directory";
import type {
	PeerStateField,
	SessionAbortOptions,
	SessionBridgeClient,
	SessionMirrorState,
	SessionRunState,
} from "./session-mirror";

let bridge: SessionBridgeClient | undefined;

/** Worker boot only: the main thread's session bridge every peer handle talks through. */
export function installPeerBridge(client: SessionBridgeClient): void {
	bridge = client;
}

function mainBridge(): SessionBridgeClient {
	if (!bridge) throw new Error("Agent session bridge is not installed on this worker");
	return bridge;
}

/** Canonical worker-side handle for the session `key` homed on `home` (another thread). */
export function peerAgentSession(key: string, home: ThreadId): PeerAgentSession {
	const known = findRemoteSession(key);
	if (known instanceof PeerAgentSession) return known;
	const session = new PeerAgentSession(key, home);
	rememberRemoteSession(key, session);
	return session;
}

const DEFAULTS = emptyMirrorState();

/** {@link AgentSessionHandle} for a session homed on another thread; see the module doc. */
export class PeerAgentSession implements AgentSessionHandle {
	readonly instanceKey: string;
	/** Thread the session lives on. */
	readonly home: ThreadId;
	readonly agent: AgentSessionLoopHandle;
	readonly sessionManager: AgentSessionManagerHandle;
	readonly #listeners = new Set<AgentSessionEventListener>();
	readonly #runStateListeners = new Set<(state: SessionRunState) => void>();
	readonly #wakeStateListeners = new Set<() => void>();
	#unsubscribe: (() => void) | undefined;
	#unsubscribeRunState: (() => void) | undefined;
	#unsubscribeWakeState: (() => void) | undefined;
	/** Prompts and steers asked through this handle that have not returned (see {@link turnInFlight}). */
	#turnCalls = 0;

	/** Use {@link peerAgentSession}; direct construction breaks identity. */
	constructor(key: string, home: ThreadId) {
		this.instanceKey = key;
		this.home = home;
		const peer = this;
		const loopState = {
			get messages(): AgentMessage[] {
				return peer.messages;
			},
			get streamMessage(): AgentMessage | null {
				return peer.#field("streamMessage");
			},
			get pendingToolCalls(): Set<string> {
				return new Set(peer.#field("pendingToolCalls"));
			},
		};
		this.agent = {
			get isPaused(): boolean {
				return peer.#field("isPaused");
			},
			state: loopState,
		};
		this.sessionManager = {
			getCwd: () => this.#field("cwd"),
			getSessionId: () => this.#field("sessionId"),
			getSessionFile: () => this.#field("sessionFile"),
			getArtifactsDir: () => this.#field("artifactsDir"),
			getUsageStatistics: () => this.#field("usageStatistics"),
			getForkBaseline: () => this.#field("forkBaseline"),
		};
	}

	get isStreaming(): boolean {
		return this.#field("isStreaming");
	}

	get runStartedAt(): number | undefined {
		return this.#field("runStartedAt");
	}

	get ircWakesPending(): boolean {
		return this.#field("ircWakesPending");
	}

	get turnInFlight(): boolean {
		return this.#turnCalls > 0 || this.#field("turnInFlight") || this.isStreaming;
	}

	ircWakesPendingNow(): Promise<boolean> {
		return mainBridge().remote.call("ircWakesPendingNow", this);
	}

	get hasPendingWake(): boolean {
		return this.#field("hasPendingWake");
	}

	hasPendingWakeAsync(): Promise<boolean> {
		return this.#fieldAsync("hasPendingWake");
	}

	get messages(): AgentMessage[] {
		return mainBridge().remote.callSync("readMessages", this);
	}

	get sessionFile(): string | undefined {
		return this.#field("sessionFile");
	}

	get model(): Model | undefined {
		return this.#field("model");
	}

	get requestedModel(): Model | undefined {
		return this.#field("requestedModel");
	}

	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#field("thinkingLevel");
	}

	get servingModel(): ServingModel | undefined {
		return this.#field("servingModel");
	}

	get effectiveExtensionRoots(): EffectiveExtensionRoots {
		return this.#field("effectiveExtensionRoots");
	}

	get hindsightActive(): boolean {
		return this.#field("hindsightActive");
	}

	getSessionStats(): SessionStats {
		return this.#field("sessionStats");
	}

	getAdvisorStatusOverview(): AgentSessionAdvisorOverview {
		return this.#field("advisorOverview");
	}

	getSessionAgents(): AgentDefinition[] {
		return this.#field("sessionAgents");
	}

	hasQueuedIrcFrom(from: string): boolean {
		return mainBridge().remote.callSync("hasQueuedIrcFrom", this, from);
	}

	/** Both reads go out together; main answers them in order, one after the other. */
	async canAnswerAsync(from: string): Promise<boolean> {
		const [streaming, queued] = await Promise.all([
			this.#fieldAsync("isStreaming"),
			mainBridge().remote.call("hasQueuedIrcFrom", this, from),
		]);
		return streaming || queued;
	}

	/** Only ever called on the caller's own session; a peer is never that. */
	hasIrcInterrupts(): boolean {
		throw new Error(`hasIrcInterrupts must run on the session's home thread (${this.home}), not on a peer handle`);
	}

	emitIrcRelayObservation(record: CustomMessage): void {
		mainBridge().remote.notify("emitIrcRelayObservation", this, record);
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		this.#listeners.add(listener);
		if (!this.#unsubscribe) {
			this.#unsubscribe = mainBridge().remote.callSync("subscribe", this, event => this.#dispatch(event));
		}
		return () => {
			if (!this.#listeners.delete(listener) || this.#listeners.size > 0) return;
			const unsubscribe = this.#unsubscribe;
			this.#unsubscribe = undefined;
			unsubscribe?.();
		};
	}

	subscribeRunState(listener: (state: SessionRunState) => void): () => void {
		this.#runStateListeners.add(listener);
		if (!this.#unsubscribeRunState) {
			this.#unsubscribeRunState = mainBridge().remote.callSync("subscribeRunState", this, state =>
				this.#dispatchRunState(state),
			);
		}
		return this.#runStateRelease(listener);
	}

	/** Opens main's forwarding subscription by an awaited call when this handle has none open yet. */
	async subscribeRunStateAsync(listener: (state: SessionRunState) => void): Promise<() => void> {
		if (!this.#unsubscribeRunState) {
			const opened = await mainBridge().remote.call("subscribeRunState", this, state =>
				this.#dispatchRunState(state),
			);
			// A blocking subscribe may have opened one meanwhile: keep that one.
			if (this.#unsubscribeRunState) opened();
			else this.#unsubscribeRunState = opened;
		}
		this.#runStateListeners.add(listener);
		return this.#runStateRelease(listener);
	}

	#runStateRelease(listener: (state: SessionRunState) => void): () => void {
		return () => {
			if (!this.#runStateListeners.delete(listener) || this.#runStateListeners.size > 0) return;
			const unsubscribe = this.#unsubscribeRunState;
			this.#unsubscribeRunState = undefined;
			unsubscribe?.();
		};
	}

	subscribeWakeState(listener: () => void): () => void {
		this.#wakeStateListeners.add(listener);
		if (!this.#unsubscribeWakeState) {
			this.#unsubscribeWakeState = mainBridge().remote.callSync("subscribeWakeState", this, () =>
				this.#dispatchWakeState(),
			);
		}
		return () => {
			if (!this.#wakeStateListeners.delete(listener) || this.#wakeStateListeners.size > 0) return;
			const unsubscribe = this.#unsubscribeWakeState;
			this.#unsubscribeWakeState = undefined;
			unsubscribe?.();
		};
	}

	deliverIrcMessage(msg: IrcMessage): Promise<IrcSessionDelivery> {
		return mainBridge().remote.call("deliverIrcMessage", this, msg);
	}

	waitForIrcReplies(): Promise<void> {
		return mainBridge().remote.call("waitForIrcReplies", this);
	}

	prompt(text: string, options?: PromptOptions): Promise<boolean> {
		return this.#turnCall(mainBridge().remote.call("prompt", this, text, options));
	}

	steer(text: string, images?: ImageContent[], options?: SteerOptions): Promise<void> {
		return this.#turnCall(mainBridge().remote.call("steer", this, text, images, options));
	}

	/**
	 * Count `call`, which asks for a turn, until it returns: a park must not dispose the session meanwhile. Wake-state
	 * listeners are told when the last one returns, as {@link turnInFlight} can turn false then.
	 */
	async #turnCall<T>(call: Promise<T>): Promise<T> {
		this.#turnCalls++;
		try {
			return await call;
		} finally {
			if (--this.#turnCalls === 0) this.#dispatchWakeState();
		}
	}

	abort(options?: SessionAbortOptions): Promise<void> {
		return mainBridge().remote.call("abort", this, options);
	}

	applyAgentModelChange(change: AgentModelChange): Promise<AgentModelSelectionState> {
		return mainBridge().remote.call("applyAgentModelChange", this, change);
	}

	setWorkPoolYieldItems(items: readonly WorkPoolYieldItem[]): Promise<void> {
		return mainBridge().remote.call("setWorkPoolYieldItems", this, items);
	}

	reloadContext(keepCache?: boolean): Promise<HeadReload> {
		return mainBridge().remote.call("reloadContext", this, keepCache);
	}

	inheritableContext(): Promise<InheritedContext> {
		return mainBridge().remote.call("inheritableContext", this);
	}

	async renderTranscript(
		options: TranscriptViewOptions,
		signal?: AbortSignal,
		writesLimit?: AbortSignal,
	): Promise<string | null> {
		try {
			return await mainBridge().remote.call("renderTranscript", this, options, signal, writesLimit);
		} catch (error) {
			if (error instanceof RpcClosedError) return null;
			throw error;
		}
	}

	dispose(options?: AgentSessionDisposeOptions): Promise<void> {
		return mainBridge().remote.call("dispose", this, options);
	}

	#field<K extends PeerStateField>(field: K): SessionMirrorState[K] {
		const value = mainBridge().remote.callSync("read", this, [field])[field];
		return value === undefined ? DEFAULTS[field] : value;
	}

	/** {@link #field}, awaited: the worker does not park on main while main's event loop is busy. */
	async #fieldAsync<K extends PeerStateField>(field: K): Promise<SessionMirrorState[K]> {
		const value = (await mainBridge().remote.call("read", this, [field]))[field];
		return value === undefined ? DEFAULTS[field] : value;
	}

	#dispatch(event: AgentSessionEvent): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove listeners
		for (const listener of [...this.#listeners]) {
			try {
				listener(event);
			} catch (error) {
				logger.warn("PeerAgentSession listener threw", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#dispatchRunState(state: SessionRunState): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove listeners
		for (const listener of [...this.#runStateListeners]) {
			try {
				listener(state);
			} catch (error) {
				logger.warn("PeerAgentSession run-state listener threw", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#dispatchWakeState(): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove listeners
		for (const listener of [...this.#wakeStateListeners]) {
			try {
				listener();
			} catch (error) {
				logger.warn("PeerAgentSession wake-state listener threw", {
					key: this.instanceKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
}
