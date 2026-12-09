import { logger } from "@oh-my-pi/pi-utils";
import { messageEstimateVersion } from "@oh-my-pi/pi-agent-core/compaction";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { shortenPath } from "../utils/render-utils";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { findPersistedRecall, persistRecall } from "../memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-entries";
import type { BasePromptRebuildOptions } from "../session/session-tools";
import { type BankScope, ensureBankExists, type HindsightBankSet, hindsightRecallScope } from "./bank";
import type { HindsightClientApi } from "./client";
import type { HindsightConfig } from "./config";
import {
	composeRecallQuery,
	formatMemories,
	HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
	type HindsightMessage,
	prepareRetentionTranscript,
	sliceLastTurnsByUserBoundary,
	truncateRecallQuery,
} from "./content";
import {
	ensureMentalModels,
	MENTAL_MODEL_FIRST_TURN_DEADLINE_MS,
	resolveSeedsForScope,
	tryLoadMentalModelsBlock,
} from "./mental-models";
import { countUserTurns, extractLastTurns, extractMessages, retentionStart } from "./transcript";
import { type DrainResult, HindsightOutbox, type RetainInput } from "./outbox";
import { RecallFailureWait, recallSkippedNotice } from "./recall-wait";

/** `notice` source of Hindsight recall/retain failures; print mode writes these to stderr. */
export const HINDSIGHT_NOTICE_SOURCE = "Hindsight";

const RETAIN_FLUSH_BATCH_SIZE = 16;
const RETAIN_FLUSH_INTERVAL_MS = 5_000;
const RETAIN_RETRY_MAX_MS = 30 * 60 * 1000;
const MENTAL_MODEL_LOAD_TIMED_OUT = Symbol("mental-model-load-timed-out");

/**
 * Transcript retain requests: `auto` after a turn once `retainEveryNTurns` new turns
 * arrived, `remaining` at session end for any turns left, `forced` for `/memory enqueue`.
 */
type RetainKind = "auto" | "remaining" | "forced";
const RETAIN_KIND_RANK: Record<RetainKind, number> = { auto: 0, remaining: 1, forced: 2 };

interface RecallOutcome {
	context: string | null;
	ok: boolean;
	/** Cause of a failure whose generation is current, as its notice shows it. */
	failure?: string;
}
/**
 * What a subagent alias reads from its parent state: the routing it copies and the
 * snippets the developer prompt shows. A subagent worker holds a remote implementation
 * whose client and bank set are main's live ones.
 */
export interface HindsightSessionStateApi {
	readonly client: HindsightClientApi;
	readonly bankId: string;
	readonly retainTags?: string[];
	readonly recallTags?: string[];
	readonly recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	readonly config: HindsightConfig;
	readonly banksSet: HindsightBankSet;
	readonly lastRecallSnippet?: string;
	readonly mentalModelsSnippet?: string;
}

export interface HindsightSessionStateOptions {
	agentDir?: string;
	/** Session id used for retain-queue metadata. */
	sessionId: string;
	client: HindsightClientApi;
	bankId: string;
	/** Tags on project-scoped retains (transcripts and tool writes) — non-empty in per-project-tagged mode. Global tool writes omit them. */
	retainTags?: string[];
	/** Tag filter applied to every recall/reflect — non-empty in per-project-tagged mode. */
	recallTags?: string[];
	recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	config: HindsightConfig;
	session: AgentSession;
	banksSet: HindsightBankSet;
	lastRetainedTurn?: number;
	hasRecalledForFirstTurn?: boolean;
	/**
	 * When set, this entry is a subagent alias that reuses the parent's bank,
	 * scope, config, client, and banksSet. Aliases skip auto-recall and
	 * auto-retain — those run on the parent only — but the recall/retain/reflect
	 * tools resolve via the alias so they persist to the same bank as the parent.
	 */
	aliasOf?: HindsightSessionStateApi;
}

/**
 * Debounced delivery of tool-initiated `retain` calls owned by one Hindsight
 * session state. Items are persisted in the {@link HindsightOutbox} before
 * `enqueue` resolves; flushes deliver every pending event for this destination,
 * including ones earlier processes left behind.
 *
 * Auto-retain (`HindsightSessionState.retainSession`) is intentionally not
 * routed through this queue — it submits a full transcript as one large item
 * and already runs `async: true` server-side.
 */
export class HindsightRetainQueue {
	readonly #state: HindsightSessionState;
	readonly #agentDir: string;
	#outbox?: HindsightOutbox;
	#timer?: NodeJS.Timeout;
	#flushing?: Promise<void>;
	#closed = false;
	/** Events this queue published since its last drain started. */
	#pending = 0;
	/** Consecutive drains stopped by a retryable failure; drives the retry backoff. */
	#failures = 0;

	constructor(state: HindsightSessionState, agentDir: string) {
		this.#state = state;
		this.#agentDir = agentDir;
	}

	/** Created on first use: states that never retain touch no disk. */
	#getOutbox(): HindsightOutbox {
		const state = this.#state;
		this.#outbox ??= new HindsightOutbox({
			agentDir: this.#agentDir,
			apiUrl: state.config.hindsightApiUrl!,
			bankId: state.bankId,
			apiToken: state.config.hindsightApiToken,
			client: state.client,
			ensureBank: () => ensureBankExists(state.client, state.bankId, state.config, state.banksSet),
		});
		return this.#outbox;
	}

	/** Resolves once every item is durable; rejects, queueing nothing, when it cannot be. */
	async enqueue(toolCallId: string, items: RetainInput[]): Promise<void> {
		if (this.#closed) {
			throw new Error("Hindsight retain queue is closed.");
		}
		const state = this.#state;
		if (items.some(item => item.scope === "global")) state.assertGlobalRetainAvailable();
		this.#pending += await this.#getOutbox().enqueue(
			{ sessionId: state.sessionId, toolCallId, context: state.config.retainContext, tags: state.retainTags },
			items,
		);
		if (this.#pending >= RETAIN_FLUSH_BATCH_SIZE) {
			void this.flush();
			return;
		}
		this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
	}

	#schedule(delay: number): void {
		if (!this.#closed && !this.#timer) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				void this.flush();
			}, delay);
			// Don't pin the event loop alive just for a pending retain flush.
			this.#timer.unref?.();
		}
	}

	async flush(): Promise<void> {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}

		if (this.#flushing) {
			// Coalesce: wait for the in-flight drain, then drain anything that
			// landed after it started so we don't strand items.
			await this.#flushing;
			if (this.#pending > 0) await this.flush();
			return;
		}

		this.#pending = 0;
		this.#flushing = this.#drain();
		try {
			await this.#flushing;
		} finally {
			this.#flushing = undefined;
		}
	}

	async #drain(): Promise<void> {
		const notice = (message: string) => this.#state.session.emitNotice("warning", message, HINDSIGHT_NOTICE_SOURCE);
		let outbox: HindsightOutbox;
		let result: DrainResult;
		try {
			outbox = this.#getOutbox();
			result = await outbox.drain();
		} catch (err) {
			const errorText = err instanceof Error ? err.message : String(err);
			logger.warn("Hindsight outbox drain failed", { bankId: this.#state.bankId, error: errorText });
			notice(
				`Hindsight outbox unavailable: ${memoryNoticeErrorText(errorText)}. Undelivered memories stay on disk.`,
			);
			this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
			return;
		}
		if (result.quarantined > 0) {
			notice(
				`${result.quarantined} Hindsight ${result.quarantined === 1 ? "memory" : "memories"} moved to ${shortenPath(outbox.quarantineDir)} (refused by the server, malformed, or undelivered for 7 days); review within 30 days.`,
			);
		}
		if (result.error === undefined) {
			this.#failures = 0;
			// Another holder owns this destination (draining it, or enqueueing a batch
			// that may still roll back); events it did not list wait for us.
			if (result.busy) this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
			return;
		}
		logger.warn("Hindsight retain delivery failed", {
			bankId: this.#state.bankId,
			kept: result.kept,
			error: result.error,
		});
		// One notice per outage, not per retry.
		if (++this.#failures === 1) {
			notice(
				`Memory retention failed; ${result.kept} ${result.kept === 1 ? "memory" : "memories"} kept in the Hindsight outbox for retry: ${memoryNoticeErrorText(result.error)}`,
			);
		}
		// Exponential backoff from the debounce interval; ±20% jitter spreads processes sharing an outage.
		const backoff = Math.min(RETAIN_RETRY_MAX_MS, RETAIN_FLUSH_INTERVAL_MS * 2 ** (this.#failures - 1));
		this.#schedule(Math.round(backoff * (0.8 + Math.random() * 0.4)));
	}

	dispose(): void {
		this.#closed = true;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}

/**
 * Rolling hash of messages[0, to) for retention-cache validation (see #lastRetainedPrefixKey),
 * continued from `key` = the rolling hash of messages[0, from).
 */
function extendRetentionPrefixKey(key: string, messages: HindsightMessage[], from: number, to: number): string {
	for (let i = from; i < to; i++) {
		const m = messages[i];
		if (m === undefined) break;
		key = Bun.hash(`${key}\u0000${m.role}\u0000${m.content}\u0000${m.timestamp ?? ""}`).toString(36);
	}
	return key;
}

/** A transcript's recall, retention and mental-model tracking ({@link HindsightSessionState.conversationTracking}). */
export interface HindsightConversationTracking {
	readonly lastRetainedTurn: number;
	readonly hasRecalledForFirstTurn: boolean;
	readonly lastRecallSnippet: string | undefined;
	readonly retryRecallAfterFailure: boolean;
	readonly lastRetainedMessageIndex: number;
	readonly cachedTranscript: string;
	readonly lastRetainedPrefixKey: string;
	readonly mentalModelsSnippet: string | undefined;
	readonly mentalModelsLoadedAt: number | undefined;
}

/** Entries in the retention span already covered by the full-session transcript cache. */
interface RetainedEntries {
	start: number;
	first: SessionEntry;
	last: SessionEntry;
	lastIndex: number;
	versions: number;
}

/** Sum of user and assistant estimate versions in `entries[from, through]`; reads no message body. */
function retainedMessageVersions(entries: readonly SessionEntry[], from: number, through: number): number {
	let versions = 0;
	for (let index = from; index <= through; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role === "user" || role === "assistant") versions += messageEstimateVersion(entry.message);
	}
	return versions;
}

interface PreparedRetain {
	retain(): Promise<void>;
	messages: number;
}

/** Per-session Hindsight runtime state owned by its AgentSession. */
export class HindsightSessionState implements HindsightSessionStateApi {
	/** Session id used for retain-queue metadata. */
	sessionId: string;
	client: HindsightClientApi;
	bankId: string;
	/** Tags on project-scoped retains (transcripts and tool writes) — non-empty in per-project-tagged mode. Global tool writes omit them. */
	retainTags?: string[];
	/** Tag filter applied to every recall/reflect — non-empty in per-project-tagged mode. */
	recallTags?: string[];
	recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	config: HindsightConfig;
	session: AgentSession;
	banksSet: HindsightBankSet;
	lastRetainedTurn: number;
	#lastRetainedMessageIndex: number = 0;
	#cachedTranscript: string = "";
	// Rolling hash of ALL messages in [0, #lastRetainedMessageIndex) at cache
	// time. The incremental full-session cache assumes the branch is append-only;
	// a rewind, branch switch, compaction, or in-place edit rewrites the prefix
	// without changing the session id. Re-hashing the current prefix at use time
	// makes the cache self-healing: on ANY prefix change (not just the boundary
	// message) we rebuild the full transcript instead of retaining stale content
	// or silently retaining nothing forever. Hashing is orders of magnitude
	// cheaper than the re-formatting this cache avoids.
	#lastRetainedPrefixKey: string = "";
	/** The retention-span entries covered by an automatic full-session retain; absent after a retain of given messages. */
	#retainedEntries: RetainedEntries | undefined;
	/** In-flight transcript retain run; see {@link #requestRetain}. */
	#retainRun?: Promise<void>;
	/** Retain requested while {@link #retainRun} is in flight; the strongest request wins. */
	#pendingRetain?: RetainKind;
	/** Cancels the pending `remaining` retain; see {@link retainRemainingTurns}. */
	#remainingSignal?: AbortSignal;
	/**
	 * User turns the transcript already held when tracking started (a resumed or branched
	 * session). A `remaining` retain does not count them as new: this process did not add them.
	 */
	#turnsAtTrackingStart = 0;
	hasRecalledForFirstTurn: boolean;
	lastRecallSnippet?: string;
	#recallGeneration = 0;
	/** A delivered failed recall may recover later without reopening first-turn injection. */
	#retryRecallAfterFailure = false;
	/** Pause after a failed automatic recall (`hindsight.recallCooldownMs`). */
	readonly #recallWait: RecallFailureWait;
	/** Cached `<mental_models>` block injected into developer instructions. */
	mentalModelsSnippet?: string;
	/** When the current bootstrap/boundary load settled; gates the first-turn race. */
	mentalModelsLoadedAt?: number;
	/**
	 * In-flight bootstrap or transcript-boundary load. `beforeAgentStartPrompt`
	 * awaits it on the first turn so a timely snapshot lands before generation,
	 * even though startup and transcript transitions remain non-blocking.
	 */
	mentalModelsLoadPromise?: Promise<void>;
	#mentalModelsLoadGeneration = 0;
	unsubscribe?: () => void;
	/** Alias states delegate persistence config to a primary parent state. */
	aliasOf?: HindsightSessionStateApi;
	readonly retainQueue: HindsightRetainQueue;

	constructor(options: HindsightSessionStateOptions) {
		this.sessionId = options.sessionId;
		this.client = options.client;
		this.bankId = options.bankId;
		this.retainTags = options.retainTags;
		this.recallTags = options.recallTags;
		this.recallTagsMatch = options.recallTagsMatch;
		this.config = options.config;
		this.session = options.session;
		this.banksSet = options.banksSet;
		this.#recallWait = new RecallFailureWait(this.config.recallCooldownMs, () => ({
			sessionManager: this.session.sessionManager,
			scope: hindsightRecallScope(this.config, this),
		}));
		this.lastRetainedTurn = options.lastRetainedTurn ?? 0;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		this.hasRecalledForFirstTurn = options.hasRecalledForFirstTurn ?? false;
		this.aliasOf = options.aliasOf;
		this.retainQueue = new HindsightRetainQueue(this, options.agentDir ?? getAgentDir());
		this.#turnsAtTrackingStart = this.#currentUserTurns();
	}

	/** User turns in the retention span of the current transcript. */
	#currentUserTurns(): number {
		const manager = this.session.sessionManager;
		const entries = manager?.getEntries?.();
		if (!entries) return 0;
		return countUserTurns(entries, retentionStart(entries, manager.getHeader?.()));
	}

	setSessionId(sessionId: string): void {
		if (this.sessionId !== sessionId) this.#recallGeneration++;
		this.sessionId = sessionId;
		this.#resetRetentionCache();
	}

	resetConversationTracking(): void {
		this.#recallGeneration++;
		this.lastRetainedTurn = 0;
		this.hasRecalledForFirstTurn = false;
		this.lastRecallSnippet = undefined;
		this.#retryRecallAfterFailure = false;
		this.#resetRetentionCache();
		this.#turnsAtTrackingStart = this.#currentUserTurns();
	}

	#resetRetentionCache(): void {
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		this.#retainedEntries = undefined;
	}

	/** What {@link resetConversationTracking} and a transcript's mental-model reload change, for {@link restoreConversationTracking}. */
	conversationTracking(): HindsightConversationTracking {
		return {
			lastRetainedTurn: this.lastRetainedTurn,
			hasRecalledForFirstTurn: this.hasRecalledForFirstTurn,
			lastRecallSnippet: this.lastRecallSnippet,
			retryRecallAfterFailure: this.#retryRecallAfterFailure,
			lastRetainedMessageIndex: this.#lastRetainedMessageIndex,
			cachedTranscript: this.#cachedTranscript,
			lastRetainedPrefixKey: this.#lastRetainedPrefixKey,
			mentalModelsSnippet: this.mentalModelsSnippet,
			mentalModelsLoadedAt: this.mentalModelsLoadedAt,
		};
	}

	/**
	 * Puts back the tracking of a transcript the session returns to (a session switch that failed after it reset the
	 * tracking for the target): its first turn already recalled, and its prompt keeps the mental models it was sent
	 * with. A recall or a mental-model reload still running for the target is dropped.
	 */
	restoreConversationTracking(tracking: HindsightConversationTracking): void {
		this.#recallGeneration++;
		this.#mentalModelsLoadGeneration++;
		this.lastRetainedTurn = tracking.lastRetainedTurn;
		this.hasRecalledForFirstTurn = tracking.hasRecalledForFirstTurn;
		this.lastRecallSnippet = tracking.lastRecallSnippet;
		this.#retryRecallAfterFailure = tracking.retryRecallAfterFailure;
		this.#lastRetainedMessageIndex = tracking.lastRetainedMessageIndex;
		this.#cachedTranscript = tracking.cachedTranscript;
		this.#lastRetainedPrefixKey = tracking.lastRetainedPrefixKey;
		this.#retainedEntries = undefined;
		this.mentalModelsSnippet = tracking.mentalModelsSnippet;
		this.mentalModelsLoadedAt = tracking.mentalModelsLoadedAt;
	}

	/**
	 * Whether `scope: "global"` is enabled (`hindsight.globalScope`, off by default) and has a destination every
	 * project recalls: untagged memories in the shared bank. `per-project` scoping recalls only the project's own bank,
	 * so a global write there would never surface. Reads this state's config, which a subagent alias copies from its
	 * parent, so tool exposure and enforcement agree even after the live settings change.
	 */
	isGlobalRetainAvailable(): boolean {
		return this.config.globalScope && this.config.scoping !== "per-project";
	}

	/** Throws, naming the reason, unless {@link isGlobalRetainAvailable}. */
	assertGlobalRetainAvailable(): void {
		if (!this.config.globalScope) {
			throw new Error("Hindsight global scope is off; set hindsight.globalScope to true to enable it.");
		}
		if (this.config.scoping === "per-project") {
			throw new Error("Hindsight global scope requires global or per-project-tagged scoping.");
		}
	}

	/** Queues a tool-initiated retain; `scope: "global"` retains it untagged (see {@link assertGlobalRetainAvailable}). */
	async enqueueRetain(toolCallId: string, items: RetainInput[]): Promise<void> {
		await this.retainQueue.enqueue(toolCallId, items);
	}

	async flushRetainQueue(): Promise<void> {
		await this.retainQueue.flush();
	}

	async recallForContext(query: string, signal?: AbortSignal): Promise<RecallOutcome> {
		const generation = this.#recallGeneration;
		try {
			const response = await this.client.recall(this.bankId, query, {
				budget: this.config.recallBudget,
				maxTokens: this.config.recallMaxTokens,
				types: this.config.recallTypes.length > 0 ? this.config.recallTypes : undefined,
				tags: this.recallTags,
				tagsMatch: this.recallTagsMatch,
				signal,
			});
			if (signal?.aborted) return { context: null, ok: false };
			const results = response.results ?? [];
			if (results.length === 0) return { context: null, ok: true };
			const formatted = formatMemories(results);
			const block = `<memories>\n${this.config.recallPromptPreamble}\n\n${formatted}\n</memories>`;
			return { context: block, ok: true };
		} catch (err) {
			// A cancelled turn (Esc) is not a failure.
			if (signal?.aborted) return { context: null, ok: false };
			const errorText = err instanceof Error ? err.message : String(err);
			// A conversation reset or session switch since the request makes its failure stale.
			const failure = this.#recallGeneration === generation ? memoryNoticeErrorText(errorText) : undefined;
			const retryAt = failure !== undefined ? this.#recallWait.retryAtAfterFailure(Date.now()) : undefined;
			const retryAfter = retryAt !== undefined ? new Date(retryAt).toISOString() : undefined;
			logger.warn("Hindsight: recall failed", { bankId: this.bankId, error: errorText, retryAfter });
			if (failure === undefined) return { context: null, ok: false };
			this.session.emitNotice("warning", `Memory recall failed: ${failure}`, HINDSIGHT_NOTICE_SOURCE);
			return { context: null, ok: false, failure };
		}
	}

	/**
	 * Whether an automatic recall waits out a recent failure; the first skip of a failure
	 * in this process logs and notifies, later ones stay quiet.
	 */
	#skipRecallAfterFailure(): boolean {
		const now = Date.now();
		const skip = this.#recallWait.skip(now);
		if (!skip) return false;
		if (skip.first) {
			// The stored cause comes from the session file, which can hold what the write side removed.
			const cause = memoryNoticeErrorText(skip.failure.error);
			logger.warn("Hindsight: recall skipped after a recent failure", {
				bankId: this.bankId,
				failedAt: new Date(skip.failure.at).toISOString(),
				retryAfter: new Date(skip.retryAt).toISOString(),
				failures: skip.failure.failures,
				error: cause,
			});
			this.session.emitNotice("warning", recallSkippedNotice(skip.retryAt, cause, now), HINDSIGHT_NOTICE_SOURCE);
		}
		return true;
	}

	#sessionSourceTimestamp(): Date | undefined {
		const header = this.session.sessionManager?.getHeader?.();
		const timestamp = header?.timestamp;
		if (typeof timestamp !== "string") return undefined;
		const trimmed = timestamp.trim();
		if (!trimmed) return undefined;
		const parsed = new Date(trimmed);
		return Number.isNaN(parsed.getTime()) ? undefined : parsed;
	}

	/**
	 * Sends the transcript. `windowTurns` sizes the chunk in `last-turn` mode (default
	 * `retainEveryNTurns + retainOverlapTurns`); `signal` cancels a retain that has not
	 * been sent yet.
	 */
	async retainSession(
		messages: HindsightMessage[],
		options: { windowTurns?: number; signal?: AbortSignal } = {},
	): Promise<void> {
		// A caller supplied messages: the cache no longer follows the session's entries.
		this.#retainedEntries = undefined;
		const retainedAt = new Date();
		const sourceTimestamp = this.#sessionSourceTimestamp() ?? retainedAt;
		const retainFullWindow = this.config.retainMode === "full-session";
		let documentId: string;
		let transcript: string;
		let nextCachedTranscript: string | undefined;
		let prefixKey = "";
		let hashedThrough = 0;

		if (retainFullWindow) {
			documentId = this.sessionId;
			const boundary = this.#lastRetainedMessageIndex;
			if (boundary <= messages.length) prefixKey = extendRetentionPrefixKey("", messages, 0, boundary);
			if (boundary > messages.length || prefixKey !== this.#lastRetainedPrefixKey) {
				this.#resetRetentionCache();
				prefixKey = "";
			}
			hashedThrough = this.#lastRetainedMessageIndex;
			const newMessages = messages.slice(hashedThrough);
			const { transcript: newPart } = prepareRetentionTranscript(newMessages, true, { includeTimestamps: true });
			if (!newPart) return;
			nextCachedTranscript = this.#cachedTranscript ? `${this.#cachedTranscript}\n\n${newPart}` : newPart;
			transcript = nextCachedTranscript;
		} else {
			const windowTurns = options.windowTurns ?? this.config.retainEveryNTurns + this.config.retainOverlapTurns;
			const target = sliceLastTurnsByUserBoundary(messages, windowTurns);
			documentId = `${this.sessionId}-${retainedAt.getTime()}`;
			this.#resetRetentionCache();
			const { transcript: windowTranscript } = prepareRetentionTranscript(target, true, { includeTimestamps: true });
			if (!windowTranscript) return;
			transcript = windowTranscript;
		}

		await this.#sendRetain(documentId, transcript, sourceTimestamp, options.signal);
		if (nextCachedTranscript !== undefined) {
			this.#cachedTranscript = nextCachedTranscript;
			// prefixKey hashes [0, hashedThrough) of this same snapshot; extend it instead of rehashing from 0.
			this.#lastRetainedPrefixKey = extendRetentionPrefixKey(prefixKey, messages, hashedThrough, messages.length);
			this.#lastRetainedMessageIndex = messages.length;
		}
	}

	async #sendRetain(
		documentId: string,
		transcript: string,
		sourceTimestamp: Date,
		signal?: AbortSignal,
	): Promise<void> {
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		signal?.throwIfAborted();
		await this.client.retain(this.bankId, transcript, {
			documentId,
			context: this.config.retainContext,
			metadata: { session_id: this.sessionId },
			tags: this.retainTags,
			timestamp: sourceTimestamp,
			async: true,
			signal,
		});
	}

	/**
	 * Read only the entries after the full-session cache. A new retention boundary, branch rewrite or in-place
	 * message edit invalidates it. Last-turn retains still use their own window and never extend this cache.
	 */
	#prepareEntryRetain(
		entries: readonly SessionEntry[],
		start: number,
		options: { windowTurns?: number; signal?: AbortSignal },
	): PreparedRetain | undefined {
		if (this.config.retainMode !== "full-session") {
			const windowTurns = options.windowTurns ?? this.config.retainEveryNTurns + this.config.retainOverlapTurns;
			// A bounded window cannot cross the retention boundary while it has enough turns after that boundary.
			// Otherwise keep the whole span, including any assistant messages before its first user.
			const messages =
				windowTurns > 0 && countUserTurns(entries, start) > windowTurns
					? extractLastTurns({ getEntries: () => entries }, windowTurns)
					: extractMessages(entries, start);
			return messages.length > 0
				? { retain: () => this.retainSession(messages, options), messages: messages.length }
				: undefined;
		}
		const covered = this.#retainedEntries;
		let from = start;
		let coveredVersions = 0;
		if (
			covered &&
			start === covered.start &&
			entries[start] === covered.first &&
			entries[covered.lastIndex] === covered.last &&
			retainedMessageVersions(entries, start, covered.lastIndex) === covered.versions
		) {
			from = covered.lastIndex + 1;
			coveredVersions = covered.versions;
		} else {
			this.#resetRetentionCache();
		}
		const messages = extractMessages(entries, from);
		if (from === start && messages.length === 0) return undefined;
		const lastIndex = entries.length - 1;
		const covers: RetainedEntries = {
			start,
			first: entries[start]!,
			last: entries[lastIndex]!,
			lastIndex,
			versions: coveredVersions + retainedMessageVersions(entries, from, lastIndex),
		};
		return { retain: () => this.#retainEntryMessages(covers, messages, options.signal), messages: messages.length };
	}

	/** Extend a full-session transcript with the messages after its covered entries, committing only after the send. */
	async #retainEntryMessages(
		covers: RetainedEntries,
		messages: HindsightMessage[],
		signal?: AbortSignal,
	): Promise<void> {
		const sourceTimestamp = this.#sessionSourceTimestamp() ?? new Date();
		const { transcript: newPart } = prepareRetentionTranscript(messages, true, { includeTimestamps: true });
		if (!newPart) return;
		const transcript = this.#cachedTranscript ? `${this.#cachedTranscript}\n\n${newPart}` : newPart;
		await this.#sendRetain(this.sessionId, transcript, sourceTimestamp, signal);
		this.#cachedTranscript = transcript;
		this.#lastRetainedPrefixKey = extendRetentionPrefixKey(this.#lastRetainedPrefixKey, messages, 0, messages.length);
		this.#lastRetainedMessageIndex += messages.length;
		this.#retainedEntries = covers;
	}

	/**
	 * Single-flight entry for transcript retains. At most one retain runs per session;
	 * requests arriving meanwhile coalesce into one follow-up that re-reads the session
	 * when it starts, so it carries the latest turns. A stronger request (forced over
	 * remaining over auto) wins over a pending weaker one. Resolves once the queue drains.
	 */
	#requestRetain(kind: RetainKind): Promise<void> {
		if (!this.#pendingRetain || RETAIN_KIND_RANK[kind] > RETAIN_KIND_RANK[this.#pendingRetain]) {
			this.#pendingRetain = kind;
		}
		// #drainRetains always awaits before returning, so its `finally` cannot clear
		// #retainRun before this assignment lands.
		this.#retainRun ??= this.#drainRetains();
		return this.#retainRun;
	}

	async #drainRetains(): Promise<void> {
		try {
			while (this.#pendingRetain) {
				const kind = this.#pendingRetain;
				this.#pendingRetain = undefined;
				if (kind === "forced") await this.#forceRetain();
				else await this.#retainIfDue(kind);
			}
		} finally {
			this.#retainRun = undefined;
		}
	}

	/**
	 * `auto`: retains once `retainEveryNTurns` user turns arrived since the last retain.
	 * `remaining`: retains any turns this process added since then, in `last-turn` mode
	 * only those plus the configured overlap.
	 */
	async #retainIfDue(kind: "auto" | "remaining"): Promise<void> {
		if (!this.config.autoRetain) return;
		const signal = kind === "remaining" ? this.#remainingSignal : undefined;
		if (signal?.aborted) return;
		// Cheap gate first: most turn ends are not retain turns, so skip text extraction.
		const manager = this.session.sessionManager;
		const entries = manager.getEntries();
		const start = retentionStart(entries, manager.getHeader?.());
		const userTurns = countUserTurns(entries, start);
		const newTurns =
			kind === "remaining"
				? userTurns - Math.max(this.lastRetainedTurn, this.#turnsAtTrackingStart)
				: userTurns - this.lastRetainedTurn;
		if (newTurns < (kind === "remaining" ? 1 : this.config.retainEveryNTurns)) return;
		const pending = this.#prepareEntryRetain(
			entries,
			start,
			kind === "remaining" ? { windowTurns: newTurns + this.config.retainOverlapTurns, signal } : {},
		);
		if (!pending) return;

		try {
			await pending.retain();
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug("Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					kind,
					userTurns,
					messages: pending.messages,
				});
			}
		} catch (err) {
			if (signal?.aborted) return;
			logger.warn("Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/** `/memory enqueue`: rebuild retention for the current session, after any in-flight retain settles. */
	forceRetainCurrentSession(): Promise<void> {
		return this.#requestRetain("forced");
	}

	/**
	 * Session end: retains the user turns added since the last auto-retain. Auto-retain waits
	 * for `retainEveryNTurns` new turns, so without this a session shorter than that never
	 * reaches the bank and a longer one loses its last turns. Honors `autoRetain`; subagent
	 * aliases, which never auto-retain, do nothing. Aborting `signal` cancels the retain,
	 * also mid-request.
	 */
	retainRemainingTurns(signal?: AbortSignal): Promise<void> {
		if (this.aliasOf) return Promise.resolve();
		this.#remainingSignal = signal;
		return this.#requestRetain("remaining");
	}

	async #forceRetain(): Promise<void> {
		const manager = this.session.sessionManager;
		const entries = manager.getEntries();
		const messages = extractMessages(entries, retentionStart(entries, manager.getHeader?.()));
		if (messages.length === 0) return;
		// Forced retains are user-initiated rebuilds (`/memory enqueue`): drop the
		// incremental cache so the full transcript is reformatted and resent even
		// when no new messages arrived since the last auto-retain — otherwise a
		// rebuild could never recover an upstream document that was deleted or a
		// previous async retain that never materialized.
		this.#resetRetentionCache();
		try {
			await this.retainSession(messages);
			this.lastRetainedTurn = messages.filter(m => m.role === "user").length;
		} catch (err) {
			logger.warn("Hindsight: forced retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	async beforeAgentStartPrompt(
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined> {
		if (this.config.mentalModelsEnabled && this.mentalModelsLoadPromise && this.mentalModelsLoadedAt === undefined) {
			await Promise.race([this.mentalModelsLoadPromise, Bun.sleep(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS)]);
		}

		if (signal?.aborted || !this.config.autoRecall || this.hasRecalledForFirstTurn) return undefined;

		const latestPrompt = promptText.trim();
		if (!latestPrompt) return undefined;
		const generation = ++this.#recallGeneration;
		// Reuse this transcript's recall so a resumed session sends the same prompt. Hindsight
		// memories cannot be looked up by id, so changes since are not reported.
		const persisted = findPersistedRecall(this.session.sessionManager, hindsightRecallScope(this.config, this));
		if (persisted !== undefined) {
			return {
				context: persisted.text || undefined,
				reused: true,
				commit: () => this.#commitRecall(generation, persisted.text, false),
			};
		}
		if (this.#skipRecallAfterFailure()) {
			// A paused first turn consumes injection, but unlike an actual failure does not arm a late retry.
			return { context: undefined, commit: () => this.#commitRecall(generation, "", false) };
		}

		const outcome = await this.#recallForPrompt(latestPrompt, generation, signal);
		if (!outcome) return undefined;
		const { context, ok } = outcome;
		// Consume first-turn injection on delivery. Recovery uses the separate late-recall path.
		if (!ok) return { context: undefined, commit: () => this.#commitRecall(generation, "", false, true) };

		return {
			context: context ?? undefined,
			commit: () => this.#commitRecall(generation, context ?? "", true),
		};
	}

	/**
	 * Retries an actual failed turn after its pause, not a first turn merely delivered during
	 * a pause. The session sends a late success after new content, never in the system prompt.
	 */
	async beforeLateRecall(promptText: string, signal?: AbortSignal): Promise<MemoryPromptPreparation | undefined> {
		if (signal?.aborted || !this.config.autoRecall || !this.#retryRecallAfterFailure) return undefined;
		const latestPrompt = promptText.trim();
		if (!latestPrompt || this.#skipRecallAfterFailure()) return undefined;
		const generation = ++this.#recallGeneration;
		const outcome = await this.#recallForPrompt(latestPrompt, generation, signal);
		if (!outcome?.ok) return undefined;
		return {
			context: outcome.context ?? undefined,
			hidden: true,
			commit: () => this.#commitRecall(generation, outcome.context ?? "", true),
		};
	}

	/** Query composition and outcome recording shared by first-turn injection and late recovery. */
	async #recallForPrompt(
		latestPrompt: string,
		generation: number,
		signal?: AbortSignal,
	): Promise<RecallOutcome | undefined> {
		const history = extractMessages(this.session.sessionManager.getEntries());
		const queryMessages = [...history, { role: "user" as const, content: latestPrompt }];
		const query = composeRecallQuery(latestPrompt, queryMessages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(
			query,
			latestPrompt,
			this.config.recallMaxQueryChars,
			HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
		);
		const outcome = await this.recallForContext(truncated, signal);
		// Neither an aborted turn nor a stale success may change a newer failure's pause.
		if (signal?.aborted || this.#recallGeneration !== generation) return undefined;
		this.#recallWait.record(outcome, Date.now());
		return outcome;
	}

	/** Adopts a first-turn recall unless a newer turn or reset superseded it; `""` means it found nothing. */
	#commitRecall(generation: number, context: string, persist: boolean, retry = false): boolean {
		if (this.#recallGeneration !== generation) return false;
		this.hasRecalledForFirstTurn = true;
		if (context) this.lastRecallSnippet = context;
		this.#retryRecallAfterFailure = retry;
		if (persist) {
			persistRecall(this.session.sessionManager, hindsightRecallScope(this.config, this), {
				text: context,
				memories: [],
			});
		}
		return true;
	}

	async recallForCompaction(messages: HindsightMessage[], signal?: AbortSignal): Promise<string | undefined> {
		const lastUser = messages.findLast(m => m.role === "user");
		if (!lastUser) return undefined;
		if (this.#skipRecallAfterFailure()) return undefined;

		const generation = this.#recallGeneration;
		const query = composeRecallQuery(lastUser.content, messages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(
			query,
			lastUser.content,
			this.config.recallMaxQueryChars,
			HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
		);
		const { context, ok, failure } = await this.recallForContext(truncated, signal);
		if (signal?.aborted || this.#recallGeneration !== generation) return undefined;
		this.#recallWait.record({ ok, failure }, Date.now());
		return context ?? undefined;
	}

	async runMentalModelLoad(scope: BankScope): Promise<void> {
		if (!this.config.mentalModelsEnabled) return;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		this.mentalModelsLoadedAt = undefined;

		const bootstrap = (async () => {
			// Create/ensure the bank BEFORE the first mental-model POST so we don't
			// land `createMentalModel` against a bank the server has never seen —
			// that surfaces as a FK / 404 on Hindsight's side. `ensureBankExists`
			// is idempotent (PUT) and skips after the first call via `banksSet`.
			await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);

			// Seeding is opt-in (`hindsight.mentalModelAutoSeed`). Default behaviour is
			// read-only: we surface whatever models the operator has curated on the
			// bank, but we do NOT POST to create new ones unless they explicitly
			// asked. `/memory mm seed` remains the explicit-write entry point.
			if (this.config.mentalModelAutoSeed) {
				const seeds = resolveSeedsForScope(scope, this.config.scoping, this.config.mentalModelMaxTokens);
				if (seeds.length > 0) {
					await ensureMentalModels(this.client, this.bankId, seeds, this.config.debug);
				}
			}

			// A backend apply or a settings rebuild installed this state: under a held settings rebuild (a switch to
			// Hindsight or a `hindsight.*` edit on a bound prompt) the snapshot is part of the held change and goes
			// out with it, and in a resumed process that still sends the transcript's stored prompt in place of its
			// own startup build it is part of that build and goes out with it.
			await this.#loadAndPublishMentalModels(generation, previousSnippet, "MM load", { joinsHeldChange: true });
		})();
		await this.#settleMentalModelsLoadWithinDeadline(bootstrap, generation, previousSnippet);
	}

	/**
	 * Starts a bounded reload for a new transcript without blocking the session
	 * transition. A result that misses the first-turn deadline is discarded so
	 * the previous snapshot stays frozen for the whole transcript.
	 */
	beginMentalModelsTranscriptReload(): void {
		if (!this.config.mentalModelsEnabled) return;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		this.mentalModelsLoadedAt = undefined;
		const reload = this.#settleMentalModelsLoadWithinDeadline(
			this.#loadAndPublishMentalModels(generation, previousSnippet, "MM transcript reload"),
			generation,
			previousSnippet,
		).catch(error => {
			if (generation === this.#mentalModelsLoadGeneration) {
				this.mentalModelsSnippet = previousSnippet;
				this.mentalModelsLoadedAt = Date.now();
			}
			logger.debug("Hindsight: mental-model transcript reload failed", { error: String(error) });
		});
		this.mentalModelsLoadPromise = reload;
	}

	async #settleMentalModelsLoadWithinDeadline(
		load: Promise<void>,
		generation: number,
		previousSnippet: string | undefined,
	): Promise<void> {
		const outcome = await Promise.race([
			load,
			Bun.sleep(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS).then(() => MENTAL_MODEL_LOAD_TIMED_OUT),
		]);
		if (outcome !== MENTAL_MODEL_LOAD_TIMED_OUT || generation !== this.#mentalModelsLoadGeneration) return;

		// Invalidate the still-running load before restoring the stable snapshot.
		// SessionTools checks the same generation before committing a prompt build,
		// so a queued publication cannot rewrite the prefix after this deadline.
		this.#mentalModelsLoadGeneration++;
		this.mentalModelsSnippet = previousSnippet;
		this.mentalModelsLoadedAt = Date.now();
	}

	async #loadAndPublishMentalModels(
		generation: number,
		previousSnippet: string | undefined,
		reason: "MM load" | "MM reload" | "MM transcript reload",
		rebuild?: BasePromptRebuildOptions,
	): Promise<void> {
		const result = await tryLoadMentalModelsBlock(
			this.client,
			this.bankId,
			this.config.mentalModelMaxRenderChars,
			this.recallTags,
		);
		if (generation !== this.#mentalModelsLoadGeneration) return;
		if (!result.ok) {
			this.mentalModelsLoadedAt = Date.now();
			return;
		}

		this.mentalModelsSnippet = result.block;
		const published = await this.#refreshBaseSystemPromptAfter(
			reason,
			() => generation === this.#mentalModelsLoadGeneration,
			rebuild,
		);
		if (generation !== this.#mentalModelsLoadGeneration) return;
		if (!published) this.mentalModelsSnippet = previousSnippet;
		this.mentalModelsLoadedAt = Date.now();
	}

	async reloadMentalModels(): Promise<boolean> {
		if (this.aliasOf) return false;
		if (!this.config.mentalModelsEnabled) return false;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		await this.#loadAndPublishMentalModels(generation, previousSnippet, "MM reload");
		return generation === this.#mentalModelsLoadGeneration;
	}

	attachSessionListeners(): void {
		this.unsubscribe?.();
		this.unsubscribe = this.session.subscribe(event => {
			// The run's `agent_end` waits until no job, child agent or peer can resume it;
			// a yielded pause is the model finishing its turn while such work keeps the run
			// open. Non-yielded pauses continue the model's own work (retry, compaction).
			if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
				void this.#requestRetain("auto");
				// Drain any queued tool-initiated retain calls now that the turn
				// is settled. The queue is also debounced/size-bounded, but
				// flushing here keeps the bank fresh between turns.
				void this.flushRetainQueue();
				// Mental models are deliberately NOT re-listed here. Rewriting the
				// cached <mental_models> block mid-session changes the base system
				// prompt bytes and busts the provider prompt-cache prefix (#11961).
				// The block is frozen for the current transcript — like local-memory
				// guidance after #3745 — so a background reflect applies when the
				// next transcript/session boundary reloads it. `/memory mm reload`
				// stays the explicit in-session invalidation.
			}
		});
	}

	dispose(): void {
		this.#recallGeneration++;
		this.#mentalModelsLoadGeneration++;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.retainQueue.dispose();
	}

	async #refreshBaseSystemPromptAfter(
		reason: "MM load" | "MM reload" | "MM transcript reload",
		commitIf?: () => boolean,
		rebuild?: BasePromptRebuildOptions,
	): Promise<boolean> {
		try {
			await this.session.refreshBaseSystemPrompt(commitIf, rebuild);
			return !commitIf || commitIf();
		} catch (err) {
			logger.debug(`Hindsight: refreshBaseSystemPrompt after ${reason} failed`, { error: String(err) });
			return false;
		}
	}
}
