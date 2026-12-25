import { messageEstimateVersion } from "@oh-my-pi/pi-agent-core/compaction";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, sanitizeText, truncate } from "@oh-my-pi/pi-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { type PersistedRecall, persistRecall, recallReducer } from "../memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry, SessionMessageEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { SessionHistoryNotLoadedError } from "../session/session-history-error";
import { SessionReducerWindowCache } from "../session/session-reducers";
import type { BasePromptRebuildOptions } from "../session/session-tools";
import { resolveEditMode } from "../utils/edit-mode";
import {
	type AppendDocumentState,
	appendDocumentId,
	appendOperationId,
	persistAppendClaim,
	persistAppendMarker,
	type UnfinishedAppend,
} from "./append-entry";
import { type BankScope, ensureBankExists, type HindsightBankSet, hindsightRecallScope } from "./bank";
import {
	type HindsightClientApi,
	HindsightError,
	hindsightRecordedServer,
	REJECTED_PAYLOAD_STATUSES,
	type RetainEntity,
} from "./client";
import type { HindsightConfig } from "./config";
import {
	composeRecallQuery,
	formatMemories,
	type HindsightMessage,
	prepareRetentionTranscript,
	recallIncludeOptions,
	recallReferences,
	sliceLastTurnsByUserBoundary,
	truncateRecallQuery,
} from "./content";
import {
	ensureMentalModels,
	MENTAL_MODEL_FIRST_TURN_DEADLINE_MS,
	resolveSeedsForScope,
	tryLoadMentalModelsBlock,
} from "./mental-models";
import { memoryTranscriptReducer, readMemoryTranscript } from "./memory-transcript";
import { RecallFailureWait, type RecallWait, recallSkippedNotice } from "./recall-wait";
import {
	codesMatch,
	cutParts,
	fromCodes,
	persistRetainedThrough,
	persistRetainPending,
	toCodes,
	type UnfinishedRetain,
} from "./retain-entry";
import {
	type AppendExtractOptions,
	extractMessages,
	extractMessagesFrom,
	messageVersions,
	sameMessageVersions,
} from "./transcript";
import { type DrainResult, HindsightOutbox, type RetainInput } from "./outbox";

/** `notice` source of Hindsight recall/retain failures; print mode writes these to stderr. */
export const HINDSIGHT_NOTICE_SOURCE = "Hindsight";

/** Error text for a failure notice: it can carry server response text, so strip terminal controls and bound it. */
function noticeErrorText(errorText: string): string {
	return truncate(sanitizeText(errorText).replace(/\s+/g, " ").trim(), 200);
}

/**
 * The repository path (`owner/name`) of a git remote URL in the `https://`, `ssh://` or
 * `git@host:` form, without userinfo and a trailing `.git`; undefined for any other form.
 */
function repositoryPath(remoteUrl: string | null | undefined): string | undefined {
	const trimmed = remoteUrl?.trim();
	if (!trimmed) return undefined;
	let repoPath: string | undefined;
	if (trimmed.includes("://")) {
		const url = URL.parse(trimmed);
		if (url && (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "ssh:"))
			repoPath = url.pathname;
	} else {
		repoPath = /^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/.exec(trimmed)?.[1];
	}
	const name = repoPath
		?.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	return name || undefined;
}

const RETAIN_FLUSH_BATCH_SIZE = 16;
const RETAIN_FLUSH_INTERVAL_MS = 5_000;
const RETAIN_RETRY_MAX_MS = 30 * 60 * 1000;
/** Delays of an append retain held behind an open operation: each later try waits the next, the last repeats. */
const HELD_RETAIN_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000];
/** Operation states after which an operation can no longer change its document. */
const FINAL_OPERATION_STATES: Record<string, "completed" | "lost"> = {
	completed: "completed",
	failed: "lost",
	cancelled: "lost",
	not_found: "lost",
};
const NO_PATTERNS: readonly string[] = [];
const MENTAL_MODEL_LOAD_TIMED_OUT = Symbol("mental-model-load-timed-out");

interface RecallOutcome {
	context: string | null;
	ok: boolean;
}
interface RetainOwnership {
	headerId: string | undefined;
	sessionFile: string | undefined;
	scope: string;
	/** The session's own append document of the scope. */
	ownDocumentId: string | undefined;
	bodies: SessionReducerWindowCache;
	/** The bank left a request of this retain unanswered: it asks nothing more about other sessions' documents. */
	unanswered: boolean;
}
/** One transcript retain request: its document, its text, its time and the `session_id` its metadata names. */
interface RetainRequest {
	documentId: string;
	transcript: string;
	timestamp: Date;
	metadataSessionId: string;
}
/**
 * How the bank answered one append-mode write: `sent` (accepted), `conflict` (409: its operation id
 * is in use, nothing was written), `too-large` (413 on a replace to a bank that keeps document text:
 * the windows go again as an append), `no-text` (400 on an append to a bank that keeps no document
 * text) or `refused` (400, 413 or 422 otherwise).
 */
type AppendOutcome = "sent" | "conflict" | "too-large" | "no-text" | "refused";
/**
 * What a subagent alias reads from its parent state: the routing it copies, the snippets
 * the developer prompt shows, and the recall pause it shares. A subagent worker holds a
 * remote implementation whose client, bank set and recall pause are main's live ones.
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
	/**
	 * The pause after a failed automatic recall, which this state and its subagent aliases
	 * share. An alias of a parent without one keeps a pause of its own.
	 */
	readonly recallWait?: RecallWait;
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
	 * scope, config, client, and banksSet. Aliases run no first-turn recall and
	 * no auto-retain — those run on the parent only — and their compaction
	 * recall shares the parent's pause after a failed recall. The
	 * recall/retain/reflect tools resolve via the alias so they persist to the
	 * same bank as the parent.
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
			notice(`Hindsight outbox unavailable: ${noticeErrorText(errorText)}. Undelivered memories stay on disk.`);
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
				`Memory retention failed; ${result.kept} ${result.kept === 1 ? "memory" : "memories"} kept in the Hindsight outbox for retry: ${noticeErrorText(result.error)}`,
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
	readonly lastRetainedMessageIndex: number;
	readonly cachedTranscript: string;
	readonly lastRetainedPrefixKey: string;
	readonly mentalModelsSnippet: string | undefined;
	readonly mentalModelsLoadedAt: number | undefined;
	/** The entries the full-session transcript cache covers; undefined when it covers none. */
	readonly retainedEntries: RetainedEntries | undefined;
}

/**
 * What the full-session transcript cache covers: every entry of the session file, its header aside, through the entry
 * `lastId` at file order `lastOrder` (its index among them: a whole manager's `getEntries()` index, the order a partial
 * manager's memory reducer keeps across records). A retain extends the cache from the entry after it while the session
 * and the read of it are the same, that entry is still at that order (no entry at or before it was removed or
 * inserted), and no covered user or assistant message was rewritten in place: every in-place rewrite bumps its
 * message's estimate version, including messages a later compaction hides from the reducer's resident tail.
 */
export interface RetainedEntries {
	/** The session's header id. */
	headerId: string | undefined;
	/** The manager's {@link SessionManager.readRevision}: a read of the session again replaces every entry. */
	readRevision: number;
	/** A body change rechecks `versionEntries`; unrelated patches do not invalidate the transcript cache. */
	bodyRevision: number;
	lastId: string;
	lastOrder: number;
	/**
	 * Non-owning user/assistant entry references that only a partial manager's retains take: they keep neither entry
	 * arrays nor omitted tool/custom payloads alive.
	 */
	versionEntries: readonly WeakRef<SessionMessageEntry>[];
	/** The estimate version of each covered user or assistant message whose version is not 0, by entry id. */
	versions: ReadonlyMap<string, number>;
}

/** What the transcript cache is validated against besides the entries it covers ({@link RetainedEntries}). */
type RetainSource = Pick<RetainedEntries, "headerId" | "readRevision" | "bodyRevision">;

/** Capture only message identities; checking their estimate versions never reads cold bodies. */
function weakMessageEntries(
	entries: readonly SessionEntry[],
	from: number,
	into?: readonly WeakRef<SessionMessageEntry>[],
): WeakRef<SessionMessageEntry>[] {
	const refs: WeakRef<SessionMessageEntry>[] = into ? [...into] : [];
	for (let index = from; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role === "user" || role === "assistant") refs.push(new WeakRef(entry));
	}
	return refs;
}

/** A retain an `agent_end` owes, and how many messages it read for it. */
interface PendingRetain {
	/**
	 * Sends it; true once it ran for the retention tracking it was read under (sent, or had nothing to send), false when
	 * a session switch or conversation reset replaced that tracking first.
	 */
	retain(): Promise<boolean>;
	messages: number;
	userTurns: number;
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
	/** The entries `#cachedTranscript` was built from by an auto-retain; unset after a retain of given messages. */
	#retainedEntries: RetainedEntries | undefined;
	/**
	 * Bumped by each change of the transcript the retention tracking follows: a session id set, a conversation reset and
	 * a restore of a transcript's tracking. A full-session retain read or sent under an earlier value records neither
	 * the transcript cache nor the retain position (`lastRetainedTurn`), and one not sent yet sends nothing.
	 */
	#retentionGeneration = 0;
	/** In-flight transcript retain run; see {@link #requestRetain}. */
	#retainRun?: Promise<void>;
	/** Retain requested while {@link #retainRun} is in flight. */
	#pendingRetain?: "auto" | "forced";
	/** Append mode: the bank's resolved `config.store_document_text`, read once before the first write. */
	#bankKeepsText?: boolean;
	/** Append mode: the next try of a retain held behind an open operation ({@link #holdAppendRetain}). */
	#heldRetainTimer?: NodeJS.Timeout;
	/** Whether a held retain was a forced one (`/memory enqueue`), so its next try is forced too. */
	#heldRetainForced = false;
	/** Tries of the held retain since a retain last ran through; picks the next delay. */
	#heldRetainTries = 0;
	/** The session a held retain belongs to: its next try sends nothing once the state holds another. */
	#heldRetainOwnership?: Pick<RetainOwnership, "headerId" | "sessionFile" | "scope">;
	/**
	 * The other session's document whose repair a retain tried last: the next retain starts after
	 * it, so that one whose reads get no answer cannot keep the rest waiting.
	 */
	#lastRepairTried?: string;
	/** Metadata sources of `hindsight.retainMetadata` already logged as having no known form. */
	readonly #warnedMetadataSources = new Set<string>();
	#disposed = false;
	hasRecalledForFirstTurn: boolean;
	lastRecallSnippet?: string;
	#recallGeneration = 0;
	/** Pause after a failed automatic recall (`hindsight.recallCooldownMs`); an alias holds its parent's. */
	readonly recallWait: RecallWait;
	/** The failure record whose first skip this state already announced. */
	#shownFailureId: number | undefined;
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
	/** Alias states delegate persistence config to a primary parent state and share its recall pause. */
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
		this.recallWait = options.aliasOf?.recallWait ?? new RecallFailureWait(this.config.recallCooldownMs);
		this.lastRetainedTurn = options.lastRetainedTurn ?? 0;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		this.hasRecalledForFirstTurn = options.hasRecalledForFirstTurn ?? false;
		this.aliasOf = options.aliasOf;
		this.retainQueue = new HindsightRetainQueue(this, options.agentDir ?? getAgentDir());
	}

	setSessionId(sessionId: string): void {
		if (this.sessionId !== sessionId) this.#recallGeneration++;
		this.sessionId = sessionId;
		this.#retentionGeneration++;
		this.#resetRetentionCache();
	}

	resetConversationTracking(): void {
		this.#recallGeneration++;
		this.#retentionGeneration++;
		this.lastRetainedTurn = 0;
		this.hasRecalledForFirstTurn = false;
		this.lastRecallSnippet = undefined;
		this.#resetRetentionCache();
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
			lastRetainedMessageIndex: this.#lastRetainedMessageIndex,
			cachedTranscript: this.#cachedTranscript,
			lastRetainedPrefixKey: this.#lastRetainedPrefixKey,
			mentalModelsSnippet: this.mentalModelsSnippet,
			mentalModelsLoadedAt: this.mentalModelsLoadedAt,
			retainedEntries: this.#retainedEntries,
		};
	}

	/**
	 * Puts back the tracking of a transcript the session returns to (a session switch that failed after it reset the
	 * tracking for the target): its first turn already recalled, and its prompt keeps the mental models it was sent
	 * with. A recall or a mental-model reload still running for the target is dropped, and a full-session retain still
	 * running records neither the transcript cache nor the retain position.
	 */
	restoreConversationTracking(tracking: HindsightConversationTracking): void {
		this.#recallGeneration++;
		this.#mentalModelsLoadGeneration++;
		this.#retentionGeneration++;
		this.lastRetainedTurn = tracking.lastRetainedTurn;
		this.hasRecalledForFirstTurn = tracking.hasRecalledForFirstTurn;
		this.lastRecallSnippet = tracking.lastRecallSnippet;
		this.#lastRetainedMessageIndex = tracking.lastRetainedMessageIndex;
		this.#cachedTranscript = tracking.cachedTranscript;
		this.#lastRetainedPrefixKey = tracking.lastRetainedPrefixKey;
		this.mentalModelsSnippet = tracking.mentalModelsSnippet;
		this.mentalModelsLoadedAt = tracking.mentalModelsLoadedAt;
		this.#retainedEntries = tracking.retainedEntries;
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

	/**
	 * The automatic recall, of the first turn and of compaction. It records the outcome in
	 * {@link recallWait}: an answer ends the pause. A failure of the current generation starts
	 * a pause, or a doubled one when an earlier pause has ended; a failure while a pause runs
	 * changes nothing. An aborted recall and a stale failure record nothing. The `recall` tool
	 * calls the client directly and does not use it.
	 */
	async recallForContext(query: string, signal?: AbortSignal): Promise<RecallOutcome> {
		const generation = this.#recallGeneration;
		let context: string | null = null;
		try {
			const response = await this.client.recall(this.bankId, query, {
				budget: this.config.recallBudget,
				maxTokens: this.config.recallMaxTokens,
				types: this.config.recallTypes.length > 0 ? this.config.recallTypes : undefined,
				tags: this.recallTags,
				tagsMatch: this.recallTagsMatch,
				include: recallIncludeOptions(this.config.recallReferenceKeys),
				signal,
			});
			if (signal?.aborted) return { context: null, ok: false };
			const results = response.results ?? [];
			if (results.length > 0) {
				const formatted = formatMemories(results, recallReferences(this.config.recallReferenceKeys, response));
				context = `<memories>\n${this.config.recallPromptPreamble}\n\n${formatted}\n</memories>`;
			}
		} catch (err) {
			// A cancelled turn (Esc) is not a failure.
			if (signal?.aborted) return { context: null, ok: false };
			const errorText = err instanceof Error ? err.message : String(err);
			// A conversation reset or session switch since the request makes its failure stale.
			const failure = this.#recallGeneration === generation ? noticeErrorText(errorText) : undefined;
			const retryAt = failure !== undefined ? this.recallWait.record({ ok: false, failure }) : undefined;
			const retryAfter = retryAt !== undefined ? new Date(retryAt).toISOString() : undefined;
			logger.warn("Hindsight: recall failed", { bankId: this.bankId, error: errorText, retryAfter });
			if (failure !== undefined) {
				this.session.emitNotice("warning", `Memory recall failed: ${failure}`, HINDSIGHT_NOTICE_SOURCE);
			}
			return { context: null, ok: false };
		}
		// Outside the `try`, so nothing the record does reads as a failed recall.
		this.recallWait.record({ ok: true });
		return { context, ok: true };
	}

	/**
	 * Whether an automatic recall waits out a recent failure. The first skip of each failure
	 * record logs and notifies in this state's session, later ones stay quiet; an alias
	 * shares the record but announces its first skip in its own session.
	 */
	#skipRecallAfterFailure(): boolean {
		const skip = this.recallWait.skip();
		if (!skip) return false;
		if (skip.failure.id !== this.#shownFailureId) {
			const now = Date.now();
			const cause = skip.failure.error;
			logger.warn("Hindsight: recall skipped after a recent failure", {
				bankId: this.bankId,
				failedAt: new Date(skip.failure.at).toISOString(),
				retryAfter: new Date(skip.retryAt).toISOString(),
				failures: skip.failure.failures,
				error: cause,
			});
			this.session.emitNotice("warning", recallSkippedNotice(skip.retryAt, cause, now), HINDSIGHT_NOTICE_SOURCE);
			this.#shownFailureId = skip.failure.id;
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
	 * Retains `messages`; in `full-session` mode the whole transcript, extending the transcript cache. The request is
	 * built before it is sent and goes out as built: a session switch or conversation reset while it is sent does not
	 * redirect it, and its completion then leaves the transcript cache as the switch or reset set it.
	 */
	async retainSession(messages: HindsightMessage[]): Promise<void> {
		const generation = this.#retentionGeneration;
		// The cache now follows `messages`, not the session's entries.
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
			const windowTurns = this.config.retainEveryNTurns + this.config.retainOverlapTurns;
			const target = sliceLastTurnsByUserBoundary(messages, windowTurns);
			documentId = `${this.sessionId}-${retainedAt.getTime()}`;
			this.#resetRetentionCache();
			const { transcript: windowTranscript } = prepareRetentionTranscript(target, true, { includeTimestamps: true });
			if (!windowTranscript) return;
			transcript = windowTranscript;
		}

		await this.#sendRetain({ documentId, transcript, timestamp: sourceTimestamp, metadataSessionId: this.sessionId });
		if (nextCachedTranscript !== undefined && generation === this.#retentionGeneration) {
			this.#cachedTranscript = nextCachedTranscript;
			// prefixKey hashes [0, hashedThrough) of this same snapshot; extend it instead of rehashing from 0.
			this.#lastRetainedPrefixKey = extendRetentionPrefixKey(prefixKey, messages, hashedThrough, messages.length);
			this.#lastRetainedMessageIndex = messages.length;
		}
	}

	async #sendRetain(request: RetainRequest): Promise<void> {
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		await this.#postRetain(request);
	}

	/**
	 * The `full-session` retain an `agent_end` owes, reading only the messages it sends: the
	 * messages after the entry the transcript cache covers through (all of them again once the
	 * cache no longer covers the entries as it was built, {@link #coveredIndex}). Undefined when
	 * the session holds no message. A `last-turn` retain reads its window in {@link #retainSinceMarker}.
	 */
	#fullSessionRetain(sessionManager: SessionManager, forced: boolean, userTurns: number): PendingRetain | undefined {
		const source = this.#retainSource(sessionManager);
		const entries = sessionManager.getEntries();
		const start = this.#coveredIndex(source, entries, 0) + 1;
		if (start === 0) this.#resetRetentionCache();
		return this.#retainFrom(source, entries, 0, start, forced, userTurns, false);
	}

	/**
	 * A partial manager stays partial. Its first full-session retain reads every older message into the operation's
	 * own map; later retains validate and extend the same transcript cache over the entries the reducer holds from the
	 * newest entry the cache covers on: its resident tail, and, once a compaction in this process moved the cut past
	 * that entry, the stored frames from it to the tail with their messages as the manager holds them (`residentTail`).
	 * A cut the cache cannot follow (the record dropped an entry after the one it covers through), or a cache that no
	 * longer covers those entries as it was built, reads every older message again. A body change also rechecks the
	 * covered messages through non-owning references: a new compaction can hide a patched message before the newest
	 * covered entry. This checks message versions only, without reading their bodies or rejecting unrelated patches.
	 * A session switch or conversation reset during the read of every message leaves nothing to send, and the tracking
	 * as the switch or reset set it. A failed read throws, as a failed send does, for the caller to report as it reports
	 * a retain of a manager that holds every entry.
	 */
	async #partialFullSessionRetain(
		sessionManager: SessionManager,
		forced: boolean,
	): Promise<PendingRetain | undefined> {
		// Taken in the same tick as the full read's own snapshot of the manager's entries below, before it awaits.
		const source = this.#retainSource(sessionManager);
		const generation = this.#retentionGeneration;
		try {
			const read = sessionManager.readReducer(memoryTranscriptReducer, {
				residentTail: { from: this.#retainedEntries?.lastOrder },
			});
			if (!forced && read.userTurns - this.lastRetainedTurn < this.config.retainEveryNTurns) return undefined;
			const { entries, from } = read.residentTail!;
			const start = this.#coveredIndex(source, entries, from) + 1;
			if (start > 0) return this.#retainFrom(source, entries, from, start, forced, read.userTurns, true);
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		}
		const ownership = { headerId: sessionManager.getHeader()?.id, sessionFile: sessionManager.getSessionFile() };
		const full = await sessionManager.readFullRetentionMessages();
		const messages = extractMessagesFrom(full.messages, 0);
		const userTurns = messages.filter(message => message.role === "user").length;
		if (
			generation !== this.#retentionGeneration ||
			!this.#ownsSession(sessionManager, ownership) ||
			messages.length === 0 ||
			(!forced && userTurns - this.lastRetainedTurn < this.config.retainEveryNTurns)
		)
			return undefined;
		const tail = full.residentTail;
		const lastIndex = tail.length - 1;
		const covers: RetainedEntries = {
			...source,
			lastId: tail[lastIndex]!.id,
			lastOrder: full.residentFrom + lastIndex,
			versionEntries: weakMessageEntries(tail, 0),
			versions: full.residentVersions,
		};
		this.#resetRetentionCache();
		return {
			retain: () => this.#retainEntryMessages(covers, messages, forced, generation),
			messages: messages.length,
			userTurns,
		};
	}

	/** The session and its read and body revisions: what the transcript cache validates against. */
	#retainSource(sessionManager: SessionManager): RetainSource {
		return {
			headerId: sessionManager.getHeader?.()?.id,
			readRevision: sessionManager.readRevision,
			bodyRevision: sessionManager.bodyRevision,
		};
	}

	/**
	 * The index in `entries`, the session file's entries from file order `from` on, of the newest entry the transcript
	 * cache covers; -1 when the cache covers none of `entries` as it was built: there is no cache, the session or its
	 * read changed, that entry is not at its order (an entry at or before it was removed or inserted), or a covered
	 * user or assistant message was rewritten in place, even if a later compaction hides it from `entries`.
	 */
	#coveredIndex(source: RetainSource, entries: readonly SessionEntry[], from: number): number {
		const covered = this.#retainedEntries;
		if (!covered || covered.headerId !== source.headerId || covered.readRevision !== source.readRevision) return -1;
		const index = covered.lastOrder - from;
		if (index < 0 || index >= entries.length || entries[index]!.id !== covered.lastId) return -1;
		if (covered.bodyRevision !== source.bodyRevision) {
			for (const reference of covered.versionEntries) {
				const entry = reference.deref();
				if (!entry || messageEstimateVersion(entry.message) !== (covered.versions.get(entry.id) ?? 0)) return -1;
			}
		}
		return sameMessageVersions(entries, 0, index, covered.versions) ? index : -1;
	}

	/**
	 * The full-session retain of the messages of `entries[start…]`, where `entries` are the session file's entries from
	 * file order `from` on and the cache covers those before `start`; the cache then covers every one of `entries`.
	 * Only the retain of a `partial` manager, whose later entries can start after messages it covers, takes weak
	 * references to them; a manager that holds every entry gives each covered message to {@link #coveredIndex}, so
	 * its retain keeps the cache's references as they are.
	 * Undefined when the session holds no message.
	 */
	#retainFrom(
		source: RetainSource,
		entries: readonly SessionEntry[],
		from: number,
		start: number,
		forced: boolean,
		userTurns: number,
		partial: boolean,
	): PendingRetain | undefined {
		const messages = extractMessagesFrom(entries, start);
		const generation = this.#retentionGeneration;
		if (start === 0 && messages.length === 0 && !(forced && this.#cachedTranscript)) return undefined;
		const lastIndex = entries.length - 1;
		const covers: RetainedEntries = {
			...source,
			lastId: entries[lastIndex]!.id,
			lastOrder: from + lastIndex,
			versionEntries: partial
				? weakMessageEntries(entries, start, this.#retainedEntries?.versionEntries)
				: (this.#retainedEntries?.versionEntries ?? []),
			versions: messageVersions(entries, start, lastIndex, this.#retainedEntries?.versions),
		};
		return {
			retain: () => this.#retainEntryMessages(covers, messages, forced, generation),
			messages: messages.length,
			userTurns,
		};
	}

	/**
	 * Full-session retain of the cached transcript followed by `messages`, those of the entries after the ones the cache
	 * covers; the cache then covers `covers`. `generation` is the retention tracking the retain was read under: once a
	 * session switch or conversation reset replaced it, a retain not sent yet sends nothing, and one already sent goes
	 * on as it was built and records nothing in the cache. True when it ran under that tracking to the end.
	 */
	async #retainEntryMessages(
		covers: RetainedEntries,
		messages: HindsightMessage[],
		forced: boolean,
		generation: number,
	): Promise<boolean> {
		if (generation !== this.#retentionGeneration) return false;
		const sourceTimestamp = this.#sessionSourceTimestamp() ?? new Date();
		const { transcript: newPart } = prepareRetentionTranscript(messages, true, { includeTimestamps: true });
		if (!newPart && !(forced && this.#cachedTranscript)) return true;
		const transcript = newPart
			? this.#cachedTranscript
				? `${this.#cachedTranscript}\n\n${newPart}`
				: newPart
			: this.#cachedTranscript;
		await this.#sendRetain({
			documentId: this.sessionId,
			transcript,
			timestamp: sourceTimestamp,
			metadataSessionId: this.sessionId,
		});
		if (generation !== this.#retentionGeneration) return false;
		this.#cachedTranscript = transcript;
		this.#lastRetainedPrefixKey = extendRetentionPrefixKey(this.#lastRetainedPrefixKey, messages, 0, messages.length);
		this.#lastRetainedMessageIndex += messages.length;
		this.#retainedEntries = covers;
		return true;
	}

	/**
	 * Single-flight entry for transcript retains. At most one retain runs per session;
	 * requests arriving meanwhile coalesce into one follow-up that re-reads the session
	 * when it starts, so it carries the latest turns. A forced request wins over a
	 * pending auto one. Resolves once the queue drains.
	 */
	#requestRetain(forced: boolean): Promise<void> {
		this.#pendingRetain = forced || this.#pendingRetain === "forced" ? "forced" : "auto";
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
				else await this.#retainIfDue();
			}
		} finally {
			this.#retainRun = undefined;
		}
	}

	async #retainIfDue(): Promise<void> {
		if (!this.config.autoRetain) return;
		const sessionManager = this.session.sessionManager;
		let userTurns: number | undefined;
		try {
			userTurns = sessionManager.readReducer(memoryTranscriptReducer, {}).userTurns;
			if (userTurns - this.lastRetainedTurn < this.config.retainEveryNTurns) return;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		}
		if (this.config.retainMode !== "full-session") {
			await this.#retainFromPosition(false);
			return;
		}
		try {
			// After a partial resume, a failed read of every message is reported as a failed send is.
			const pending =
				sessionManager.isHistoryLoaded?.() === false
					? await this.#partialFullSessionRetain(sessionManager, false)
					: this.#fullSessionRetain(sessionManager, false, userTurns!);
			// A session switch or conversation reset during the retain keeps the retain position it set.
			if (!pending || !(await pending.retain())) return;
			this.lastRetainedTurn = pending.userTurns;
			if (this.config.debug) {
				logger.debug("Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					userTurns,
					messages: pending.messages,
				});
			}
		} catch (err) {
			logger.warn("Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/**
	 * The retain a turn's end (`agent_end`) asks for: it runs once `retainEveryNTurns` user
	 * turns have passed since the last one, after any in-flight retain settles.
	 */
	maybeRetainOnAgentEnd(): Promise<void> {
		return this.#requestRetain(false);
	}

	/**
	 * `/memory enqueue`: retain now, after any in-flight retain settles: the whole transcript in
	 * `full-session` mode; in `last-turn` mode the last turns again plus anything no retain sent;
	 * in `append` mode the document whole, once its open operations are final.
	 */
	forceRetainCurrentSession(): Promise<void> {
		return this.#requestRetain(true);
	}

	async #forceRetain(): Promise<void> {
		if (this.config.retainMode !== "full-session") {
			await this.#retainFromPosition(true);
			return;
		}
		const sessionManager = this.session.sessionManager;
		try {
			if (sessionManager.isHistoryLoaded?.() === false) {
				const pending = await this.#partialFullSessionRetain(sessionManager, true);
				if (pending && (await pending.retain())) this.lastRetainedTurn = pending.userTurns;
				return;
			}
			const messages = extractMessages(sessionManager);
			if (messages.length === 0) return;
			const generation = this.#retentionGeneration;
			// Forced retains are user-initiated rebuilds (`/memory enqueue`): drop the
			// incremental cache so the full transcript is reformatted and resent even
			// when no new messages arrived since the last auto-retain — otherwise a
			// rebuild could never recover an upstream document that was deleted or a
			// previous async retain that never materialized.
			this.#resetRetentionCache();
			await this.retainSession(messages);
			// A session switch or conversation reset while it was sent keeps the retain position it set.
			if (generation === this.#retentionGeneration) {
				this.lastRetainedTurn = messages.filter(m => m.role === "user").length;
			}
		} catch (err) {
			logger.warn("Hindsight: forced retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/**
	 * A retain of a mode that keeps its position in the session file: this session's own window
	 * first, then the repairs that it still has to do of other sessions' documents.
	 */
	async #retainFromPosition(forced: boolean): Promise<void> {
		const sessionManager = this.session.sessionManager;
		const ownership = this.#retainOwnership(sessionManager);
		if (this.config.retainMode === "append") await this.#appendRetain(sessionManager, ownership, forced);
		else await this.#retainSinceMarker(sessionManager, ownership, forced);
		await this.#repairOtherDocuments(sessionManager, ownership);
	}

	/**
	 * A `last-turn` retain: sends what no earlier retain to this scope sent, as one new
	 * document, then appends a marker naming the last entry it sent (the reducer's retain window).
	 * `forced` (`/memory enqueue`) also sends the last turns again. Runs inside
	 * {@link #drainRetains}, so two turn ends never read the same marker.
	 *
	 * In the step that reads the window, it appends a pending record of that window
	 * ({@link persistRetainPending}), and it sends only once the session's storage holds the
	 * record, so a process that stops between the send and the marker leaves the window
	 * recorded. A record with no marker of its scope after it is an unfinished window:
	 * a retain first sends its transcript again under the
	 * record's document id and session id, which the bank replaces, then takes its own window;
	 * an unfinished append claim is finished by the append mode's own resend ({@link #finishUnfinished}).
	 * The marker that completes a record ends it. That marker is written only while the record
	 * is still the newest record of its scope that counts and no marker names a later entry
	 * than its window's last; otherwise another retain has moved the position on, and this one
	 * stops. A window that the bank refuses with a definitive answer (400, 413 or 422) is
	 * logged and completed with a marker that says `refused`, so the messages after it still go.
	 *
	 * The record keeps the window's text as the session store holds it: masked whole, once, with
	 * the session manager's own store mask (`secrets.maskSessionStore`), and only then cut into
	 * parts, since the store's writer masks each part on its own and would miss a secret that a
	 * cut splits. The first send is the text unmasked; a resend sends the record's joined parts.
	 */
	async #retainSinceMarker(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		forced: boolean,
	): Promise<void> {
		const { scope } = ownership;
		this.#resetRetentionCache();
		let sentMessages = 0;
		try {
			const query = {
				scope,
				gate: { lastUserTurn: this.lastRetainedTurn, everyNTurns: this.config.retainEveryNTurns, forced },
				retain: {
					everyNTurns: this.config.retainEveryNTurns,
					overlapTurns: this.config.retainOverlapTurns,
					forced,
				},
			};
			let read = await readMemoryTranscript(sessionManager, query, ownership.bodies);
			let userTurns = read.userTurns;
			if (!forced && userTurns - this.lastRetainedTurn < this.config.retainEveryNTurns) return;
			if (read.unfinished) {
				if (!(await this.#finishUnfinished(sessionManager, ownership, undefined))) return;
				read = await readMemoryTranscript(sessionManager, query, ownership.bodies);
				userTurns = read.userTurns;
			}
			if (!this.#ownsSession(sessionManager, ownership)) return;
			const fresh = sessionManager.readReducer(
				memoryTranscriptReducer,
				{ scope, metadataOnly: true },
				undefined,
				ownership.bodies,
			);
			if (fresh.newestPending !== read.newestPending || fresh.retained?.entryId !== read.retained?.entryId) return;
			const window = read.retainWindow;
			const transcript = window
				? prepareRetentionTranscript(window.messages, true, { includeTimestamps: true }).transcript
				: null;
			if (window && transcript) {
				const retainedAt = Date.now();
				const sourceTime = this.#sessionSourceTimestamp()?.getTime() ?? retainedAt;
				const documentTime = read.documentTime;
				const sendingId = this.sessionId;
				const pendingEntryId = persistRetainPending(sessionManager, {
					version: 1,
					scopeCodes: toCodes(scope),
					firstEntryCodes: toCodes(window.firstEntryId),
					lastEntryCodes: toCodes(window.lastEntryId),
					transcriptParts: cutParts(sessionManager.storeMask()?.maskText(transcript) ?? transcript),
					documentTime,
					sourceTime,
					sessionIdCodes: toCodes(sendingId),
				});
				if (!(await this.#durable(sessionManager, ownership, pendingEntryId))) return;
				const outcome = await this.#sendPendingRetain(sessionManager, ownership, pendingEntryId, {
					documentId: `${sendingId}-r-${documentTime}`,
					transcript,
					timestamp: new Date(sourceTime),
					metadataSessionId: sendingId,
				});
				if (outcome === "stale") return;
				const completed = this.#completeRetain(
					sessionManager,
					ownership,
					{
						pendingEntryId,
						lastEntryId: window.lastEntryId,
						documentTime,
						firstEntryId: window.firstEntryId,
					},
					outcome === "refused",
				);
				if (!completed) return;
				if (outcome === "sent") sentMessages = window.messages.length;
			}
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug(forced ? "Hindsight: forced retain succeeded" : "Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					userTurns,
					messages: sentMessages,
				});
			}
		} catch (err) {
			ownership.unanswered = true;
			logger.warn(forced ? "Hindsight: forced retain failed" : "Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/**
	 * Sends again each unfinished record of the scope, as each becomes the newest, by its own
	 * mode's resend, until none is left: either mode finishes the other's records. An append claim
	 * of a document other than `currentDocument` leaves that document's repair pending
	 * ({@link #repairOtherDocuments}). Its resend erases nothing newer, a replace included: the
	 * session that made the claim sends it again, under the same operation id, before any later
	 * write, so where that session went on the bank holds the id and does nothing.
	 *
	 * This does not hold for a replace that a copy claimed itself, as an earlier client's repair
	 * did: no other file holds its id, so it could erase what the other session wrote since. Such a
	 * claim has neither a window nor entities of its own, and it ends unsent. A session's own
	 * `/memory enqueue` can look the same where no entity keys are set; ending that one unsent
	 * leaves out no text, since earlier claims hold all of it and the repair covers those.
	 *
	 * False when this run must stop: a flush failed, the manager moved to another session, or
	 * another retain moved the position on.
	 */
	async #finishUnfinished(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		currentDocument: string | undefined,
	): Promise<boolean> {
		for (;;) {
			const read = await readMemoryTranscript(sessionManager, { scope: ownership.scope }, ownership.bodies);
			if (!this.#ownsSession(sessionManager, ownership)) return false;
			if (!read.unfinished) return true;
			if (read.unfinishedRetain) {
				if (!(await this.#finishRetainRecord(sessionManager, ownership, read.unfinishedRetain))) return false;
				continue;
			}
			const claim = read.unfinishedAppend!;
			const { replace, parts, entities } = claim.data;
			let kind: "resend" | "other" | "unsent" = "other";
			if (claim.documentId === currentDocument) kind = "resend";
			else if (claim.documentId !== ownership.ownDocumentId && replace && parts.length + entities.length === 0) {
				kind = "unsent";
			}
			if (!(await this.#sendAppendClaim(sessionManager, ownership, claim, kind))) return false;
		}
	}

	/**
	 * Tries once the repair of each document that the retain does not write and whose marker says
	 * `repairPending` (a whole-file copy, its parent's), and sends what the try claims. It runs after
	 * the session's own window, which so never waits for it, and stops at the first request that the
	 * bank leaves unanswered: a retain waits for one unanswered request about these documents at
	 * most, however many there are (a copy of a copy has several). What is left stays pending for
	 * the next retain, which starts after the document tried last.
	 */
	async #repairOtherDocuments(sessionManager: SessionManager, ownership: RetainOwnership): Promise<void> {
		if (ownership.unanswered || !this.#ownsSession(sessionManager, ownership)) return;
		const { ownDocumentId, scope } = ownership;
		const written = this.config.retainMode === "append" ? ownDocumentId : undefined;
		try {
			const read = await readMemoryTranscript(sessionManager, { scope }, ownership.bodies);
			if (read.unfinished) return;
			const pending = read.repairDocuments?.filter(id => id !== written) ?? [];
			const from = this.#lastRepairTried === undefined ? 0 : pending.indexOf(this.#lastRepairTried) + 1;
			for (const documentId of [...pending.slice(from), ...pending.slice(0, from)]) {
				if (ownership.unanswered || !this.#ownsSession(sessionManager, ownership)) return;
				this.#lastRepairTried = documentId;
				const claim = await this.#claimRepair(sessionManager, ownership, documentId);
				if (claim && !(await this.#sendAppendClaim(sessionManager, ownership, claim, "other"))) return;
			}
		} catch (err) {
			logger.warn("Hindsight: repair of another session's document failed; a later retain tries again", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	async #finishRetainRecord(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		unfinished: UnfinishedRetain,
	): Promise<boolean> {
		if (!(await this.#durable(sessionManager, ownership, unfinished.pendingEntryId))) return false;
		const outcome = await this.#sendPendingRetain(sessionManager, ownership, unfinished.pendingEntryId, {
			documentId: unfinished.documentId,
			transcript: unfinished.transcript,
			timestamp: new Date(unfinished.sourceTime),
			metadataSessionId: unfinished.sessionId,
		});
		if (outcome === "stale") return false;
		return this.#completeRetain(sessionManager, ownership, unfinished, outcome === "refused");
	}

	/**
	 * An append-mode retain: each message after the scope's position goes to the session's one
	 * document of the scope ({@link appendDocumentId}), as one async write with its own
	 * `operation_id`. A document's first write, a write after `/memory enqueue` (`forced`), and every
	 * write to a bank that keeps no document text replace the document with every claim's text; any
	 * other write appends. After a write that the bank may lack (`replaceNext`), the next append also
	 * carries each claim whose operation the bank did not complete ({@link #unstoredOperations}).
	 * Runs inside {@link #drainRetains}.
	 *
	 * Each run first finishes every unfinished record of the scope ({@link #finishUnfinished}).
	 * A document has at most one open write: before a new write, the client reads each operation
	 * of the document that no read has shown final; while one is still open the run sends
	 * nothing, leaves the position where it is and tries again by itself ({@link #holdAppendRetain}).
	 * A lost operation (`failed`, `cancelled`, `not_found`) sets `replaceNext`. The claim is read
	 * and appended in one synchronous step, and sent once the session's storage holds it.
	 *
	 * The claim holds its request as the session store holds it: its text masked whole, once, with
	 * the session manager's own store mask (`secrets.maskSessionStore`) before the cut, and each
	 * metadata value and entity text masked the same way. Its `operation_id` is made from that
	 * text, and every send of the claim, the first one included, sends that stored form, so each
	 * send of a claim is the same request whatever the mask holds by then.
	 */
	async #appendRetain(sessionManager: SessionManager, ownership: RetainOwnership, forced: boolean): Promise<void> {
		// A retry held for another session ends here: the state no longer holds that session.
		if (this.#heldRetainOwnership && !this.#ownsSession(sessionManager, this.#heldRetainOwnership)) {
			this.#clearHeldRetain();
		}
		const { headerId, ownDocumentId: documentId, scope } = ownership;
		this.#resetRetentionCache();
		if (!headerId || !documentId) return;
		const extract: AppendExtractOptions = {
			cwd: sessionManager.getCwd(),
			excludePatterns: this.config.retainExcludePatterns ?? NO_PATTERNS,
			editMode: resolveEditMode(this.session),
		};
		let replaceAll = forced;
		// A forced run sends the document whole, unless the bank refused that replace.
		let replaceRefused = false;
		let sentMessages = 0;
		let userTurns = this.lastRetainedTurn;
		try {
			for (;;) {
				let read = await readMemoryTranscript(
					sessionManager,
					{
						scope,
						gate: { lastUserTurn: this.lastRetainedTurn, everyNTurns: this.config.retainEveryNTurns, forced },
						documentId,
						documentText: true,
						append: { everyNTurns: this.config.retainEveryNTurns, options: extract },
					},
					ownership.bodies,
				);
				userTurns = read.userTurns;
				if (!forced && userTurns - this.lastRetainedTurn < this.config.retainEveryNTurns) return;
				if (read.unfinished) {
					if (!(await this.#finishUnfinished(sessionManager, ownership, documentId))) return;
					continue;
				}
				if (!this.#ownsSession(sessionManager, ownership)) return;
				let state = read.appendState!;
				if (replaceAll) {
					replaceAll = false;
					if (state.written && !state.replaceNext) {
						state = { ...state, replaceNext: true };
						this.#writeAppendState(sessionManager, ownership, documentId, state);
					}
				}
				let window = read.appendWindow!;
				if (window.length === 0 && !(state.written && state.replaceNext)) break;

				await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
				const keepsText = await this.#readBankKeepsText();
				if (!this.#ownsSession(sessionManager, ownership)) return;
				if (state.openOperationIds.length > 0) {
					const read = await this.#settleOpenOperations(sessionManager, ownership, documentId, state);
					if (!read) return;
					state = read;
					if (state.openOperationIds.length > 0) {
						this.#holdAppendRetain(forced, ownership);
						return;
					}
				}
				let carry: string[] | undefined;
				if (state.replaceNext && state.written && keepsText && (!forced || replaceRefused)) {
					carry = await this.#unstoredOperations(sessionManager, ownership, documentId);
					if (!this.#ownsSession(sessionManager, ownership)) return;
					if (carry === undefined) {
						this.#holdAppendRetain(forced, ownership);
						return;
					}
				}
				const metadata = await this.#resolveMetadata(extract.cwd);
				if (!this.#ownsSession(sessionManager, ownership)) return;

				// Fetch bodies first, then recheck ownership/position and claim with no intervening await.
				read = await readMemoryTranscript(
					sessionManager,
					{
						scope,
						documentId,
						append: { everyNTurns: this.config.retainEveryNTurns, options: extract },
					},
					ownership.bodies,
				);
				userTurns = read.userTurns;
				if (!this.#ownsSession(sessionManager, ownership)) return;
				if (read.unfinished) continue;
				const fresh = sessionManager.readReducer(
					memoryTranscriptReducer,
					{
						scope,
						documentId,
						metadataOnly: true,
					},
					undefined,
					ownership.bodies,
				).appendState!;
				// Another retain wrote this document meanwhile: start over from what it left.
				if (fresh.lastOperationId !== state.lastOperationId) continue;
				// `written` stays the whole read's: a record's bound may have dropped the claims that say so.
				state = { ...state, openOperationIds: [], replaceNext: fresh.replaceNext || state.replaceNext };
				window = read.appendWindow!;
				if (window.length === 0 && !(state.written && state.replaceNext)) break;
				const replace = carry === undefined && (state.replaceNext || !state.written || !keepsText);
				const transcript =
					window.length > 0
						? prepareRetentionTranscript(
								window.flatMap(record => record.messages),
								true,
								{ includeTimestamps: true },
							).transcript
						: null;
				const storeMask = sessionManager.storeMask();
				const stored = (value: string): string => storeMask?.maskText(value) ?? value;
				const parts = transcript ? cutParts(stored(transcript)) : [];
				const document = await readMemoryTranscript(
					sessionManager,
					{
						scope,
						documentId,
						documentText: true,
						documentRequest: { replace, parts, entities: [], carry },
					},
					ownership.bodies,
				);
				if (!this.#ownsSession(sessionManager, ownership)) return;
				const latest = sessionManager.readReducer(
					memoryTranscriptReducer,
					{ scope, documentId, metadataOnly: true },
					undefined,
					ownership.bodies,
				);
				if (latest.unfinished || latest.appendState!.lastOperationId !== state.lastOperationId) continue;
				const text = document.documentText!;
				const lastEntryId = window.at(-1)?.entryId ?? read.retained?.entryId;
				if (!text || lastEntryId === undefined) {
					// Nothing left after the cut: the position still moves past the window, and a repair
					// with nothing to carry is done.
					const last = window.at(-1);
					const settled = carry === undefined ? state : { ...state, replaceNext: false };
					if (last || carry) this.#writeAppendState(sessionManager, ownership, documentId, settled, last?.entryId);
					break;
				}
				const operationId = appendOperationId(
					this.bankId,
					documentId,
					replace ? "replace" : "append",
					state.lastOperationId,
					text,
				);
				const storedMetadata: Record<string, string> = {};
				for (const [key, value] of Object.entries(metadata)) storedMetadata[key] = stored(value);
				const files = [...new Set(window.flatMap(record => record.files))];
				const entities: RetainEntity[] = [
					...(this.config.retainEntityKeys ?? []).flatMap(key =>
						storedMetadata[key] ? [{ text: storedMetadata[key], type: key }] : [],
					),
					...files.map(file => ({ text: stored(file), type: "file" })),
				];
				const data = {
					version: 1 as const,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(lastEntryId),
					documentCodes: toCodes(documentId),
					operationCodes: toCodes(operationId),
					replace,
					parts,
					sourceTime: this.#sessionSourceTimestamp()?.getTime() ?? Date.now(),
					sessionIdCodes: toCodes(headerId),
					metadata: storedMetadata,
					entities,
					...(window[0] ? { firstEntryCodes: toCodes(window[0].entryId) } : {}),
					...(carry ? { carryCodes: carry.map(toCodes) } : {}),
				};
				const entryId = persistAppendClaim(sessionManager, data);
				const claim: UnfinishedAppend = { data, entryId, lastEntryId, documentId, operationId };
				const outcome = await this.#sendAppendClaim(sessionManager, ownership, claim, "new");
				if (outcome === undefined) return;
				if (outcome === "too-large" || (outcome === "refused" && data.replace)) replaceRefused = true;
				if (outcome === "sent") {
					for (const record of window) sentMessages += record.messages.length;
				}
			}
			this.#clearHeldRetain();
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug(forced ? "Hindsight: forced retain succeeded" : "Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					documentId,
					userTurns,
					messages: sentMessages,
				});
			}
		} catch (err) {
			ownership.unanswered = true;
			logger.warn(forced ? "Hindsight: forced retain failed" : "Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				documentId,
				error: String(err),
			});
		}
	}

	/**
	 * Sends `claim` as it was claimed (its joined parts, or for a replace every earlier claim's
	 * text and its own; its metadata; the document's entities so far), then records the answer in
	 * a marker while the claim is still the newest record of its scope. A `resend` may have reached
	 * the bank before, so the document's open operations, its own included, are read after the
	 * answer. An `other` claim is of a document that the retain does not write itself: its marker
	 * says `repairPending` while no read has shown that the bank completed it, and
	 * {@link #repairOtherDocuments} reads that. An `unsent` claim ends as an `other` one does, but
	 * nothing is sent: its operation's status says whether the bank took it before. Undefined when
	 * this run must stop, sending or writing nothing more.
	 */
	async #sendAppendClaim(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		claim: UnfinishedAppend,
		kind: "new" | "resend" | "other" | "unsent",
	): Promise<AppendOutcome | undefined> {
		if (!(await this.#durable(sessionManager, ownership, claim.entryId))) return undefined;
		const outcome = kind === "unsent" ? "sent" : await this.#postAppendClaim(sessionManager, ownership, claim);
		if (outcome === undefined || !this.#ownsPending(sessionManager, ownership, claim.entryId)) return undefined;
		const { data, documentId, operationId } = claim;
		const { scope } = ownership;
		const prior = sessionManager.readReducer(
			memoryTranscriptReducer,
			{ scope, documentId, metadataOnly: true },
			undefined,
			ownership.bodies,
		).appendState!;
		let open =
			outcome === "sent" || outcome === "no-text"
				? [...new Set([...prior.openOperationIds, operationId])]
				: prior.openOperationIds;
		// An append that carries the claims the bank did not complete is the repair `replaceNext` asked for.
		let replaceNext =
			outcome === "conflict" ||
			outcome === "too-large" ||
			outcome === "no-text" ||
			(prior.replaceNext && !data.replace && data.carryCodes === undefined);
		// A refusal passes over the claim's own window, not the earlier ones it held: after a replace, or a
		// carry with a window of its own, they go in an append of their own. A carry refused alone, or a
		// replace refused by a bank that keeps no document text, was the last try for what it held.
		let gaveUp = false;
		if (outcome === "refused" && (data.replace || data.carryCodes !== undefined)) {
			replaceNext = data.replace ? await this.#readBankKeepsText() : data.parts.length > 0;
			gaveUp = !replaceNext;
		}
		if (kind === "resend" && open.length > 0) {
			const read = await this.#readOperations(ownership, open);
			open = read.open;
			replaceNext ||= read.lost;
		}
		if (!this.#mayComplete(sessionManager, ownership, claim.entryId, claim.lastEntryId)) return undefined;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(claim.lastEntryId),
			documentCodes: data.documentCodes,
			lastOperationCodes: data.operationCodes,
			openOperationCodes: open.map(toCodes),
			replaceNext,
			refused: outcome === "refused",
			...(outcome === "refused" ? { passedOver: true } : {}),
			...(gaveUp ? { gaveUp: true } : {}),
			...(outcome === "refused" && data.firstEntryCodes ? { firstEntryCodes: data.firstEntryCodes } : {}),
			...((kind === "other" || kind === "unsent") && (replaceNext || open.length > 0)
				? { repairPending: true }
				: {}),
		});
		return outcome;
	}

	/** Posts the request of `claim` as it was claimed; undefined when the record is no longer the state's to send. */
	async #postAppendClaim(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		claim: UnfinishedAppend,
	): Promise<AppendOutcome | undefined> {
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		if (!this.#ownsPending(sessionManager, ownership, claim.entryId)) return undefined;
		const { data, documentId, operationId } = claim;
		const request = await readMemoryTranscript(
			sessionManager,
			{
				scope: ownership.scope,
				documentId,
				documentText: true,
				documentRequest: {
					replace: data.replace,
					parts: data.parts,
					entities: data.entities,
					before: claim.entryId,
					carry: data.carryCodes?.map(fromCodes),
				},
			},
			ownership.bodies,
		);
		if (!this.#ownsPending(sessionManager, ownership, claim.entryId)) return undefined;
		try {
			await this.client.retain(this.bankId, request.documentText!, {
				documentId,
				context: this.config.retainContext,
				metadata: { ...data.metadata, session_id: fromCodes(data.sessionIdCodes) },
				tags: this.retainTags,
				timestamp: new Date(data.sourceTime),
				async: true,
				updateMode: data.replace ? "replace" : "append",
				operationId,
				entities: request.documentEntities,
			});
			return "sent";
		} catch (err) {
			if (!(err instanceof HindsightError)) throw err;
			return this.#appendRefusal(err, data.replace, documentId);
		}
	}

	/**
	 * What a refused append-mode write means. 409: the operation id is in use, so the document
	 * is repaired next. 413 on a replace to a bank that keeps document text: the windows the bank
	 * lacks go next as an append. 400 on an append to a bank that, read again, keeps no document
	 * text: the document is sent whole once the write's own operation is final. Any other 400, 413
	 * or 422 passes the claim's own window over ({@link #sendAppendClaim} says what stays owed).
	 * Every other failure is thrown: the claim stays unfinished.
	 */
	async #appendRefusal(err: HindsightError, replace: boolean, documentId: string): Promise<AppendOutcome> {
		const status = err.statusCode ?? 0;
		if (status === 409) {
			logger.warn("Hindsight: retain operation id in use; repairing the document next", {
				bankId: this.bankId,
				documentId,
				error: String(err),
			});
			return "conflict";
		}
		if (!REJECTED_PAYLOAD_STATUSES.has(status)) throw err;
		if (status === 413 && replace && (await this.#readBankKeepsText())) {
			logger.warn("Hindsight: replace too large for the bank; sending what it lacks as an append next", {
				bankId: this.bankId,
				documentId,
				error: String(err),
			});
			return "too-large";
		}
		if (status === 400 && !replace && !(await this.#readBankKeepsText(true))) return "no-text";
		logger.warn("Hindsight: retain refused by bank; passing over window", {
			providerSessionId: this.sessionId,
			bankId: this.bankId,
			documentId,
			status,
			error: String(err),
		});
		return "refused";
	}

	/**
	 * One try at the repair of `documentId`, a document that the retain does not write. Once the
	 * document's operations are final, claims an append that carries what the bank did not complete.
	 * Claims nothing and leaves the repair pending while an operation is open or its read gets no
	 * answer; ends the repair when the bank lacks nothing.
	 *
	 * A bank that keeps no document text takes only a replace. This session may replace its own
	 * document (an append document that a `last-turn` retain finishes), never another session's:
	 * that session may have written more since this file was copied, and nothing here can tell. The
	 * repair then ends with a log line, and the other session's own next retain repairs its document.
	 */
	async #claimRepair(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		documentId: string,
	): Promise<UnfinishedAppend | undefined> {
		const { scope } = ownership;
		const { appendState } = await readMemoryTranscript(
			sessionManager,
			{ scope, documentId, metadataOnly: true },
			ownership.bodies,
		);
		if (!this.#ownsSession(sessionManager, ownership)) return undefined;
		const state = await this.#settleOpenOperations(sessionManager, ownership, documentId, appendState!);
		if (!state?.replaceNext || state.openOperationIds.length > 0) return undefined;
		const keepsText = await this.#readBankKeepsText();
		if (!this.#ownsSession(sessionManager, ownership)) return undefined;
		if (!keepsText && documentId !== ownership.ownDocumentId) {
			logger.warn("Hindsight: bank keeps no document text; leaving a lost write to the session that made it", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				documentId,
			});
			this.#writeAppendState(sessionManager, ownership, documentId, { ...state, repairPending: false });
			return undefined;
		}
		const carry = keepsText ? await this.#unstoredOperations(sessionManager, ownership, documentId) : undefined;
		if (keepsText && !carry) return undefined;
		const repair = await readMemoryTranscript(
			sessionManager,
			{
				scope,
				documentId,
				documentText: true,
				documentRequest: { replace: !keepsText, parts: [], entities: [], carry },
			},
			ownership.bodies,
		);
		if (!this.#ownsSession(sessionManager, ownership) || repair.unfinished) return undefined;
		const text = repair.documentText;
		if (!text) {
			this.#writeAppendState(sessionManager, ownership, documentId, { ...state, replaceNext: false });
			return undefined;
		}
		// This session's own windows may have moved the position past the repaired ones since.
		const lastEntryId = repair.retained?.entryId;
		if (lastEntryId === undefined) return undefined;
		const { carryCodes: _carried, firstEntryCodes, ...base } = repair.documentClaim!;
		const operationId = appendOperationId(
			this.bankId,
			documentId,
			keepsText ? "append" : "replace",
			state.lastOperationId,
			text,
		);
		const data = {
			...base,
			...(firstEntryCodes && codesMatch(base.lastEntryCodes, lastEntryId) ? { firstEntryCodes } : {}),
			lastEntryCodes: toCodes(lastEntryId),
			operationCodes: toCodes(operationId),
			replace: !keepsText,
			parts: [],
			entities: [],
			...(carry ? { carryCodes: carry.map(toCodes) } : {}),
		};
		const entryId = persistAppendClaim(sessionManager, data);
		return { data, entryId, lastEntryId, documentId, operationId };
	}

	/**
	 * The operation ids of the claims of `documentId` that the bank may lack, in file order: each
	 * claim not passed over, from the newest back to the first write that the bank completed or
	 * the first plain append, whose claim was made only once every write before it was known
	 * stored, so nothing older is asked about. An earlier client's refused replace that no write
	 * has held since keeps the walk going until it is reached. Undefined when an operation is
	 * still open or its read failed, so that nothing the bank may still apply is sent twice.
	 *
	 * Two writes can be sent again although the bank holds them: a failed operation that had
	 * applied part of its write, sent whole, and an operation whose record the bank pruned before
	 * it was read. `not_found` also answers for a write the bank never took and a pruned failure,
	 * so it counts as lost.
	 */
	async #unstoredOperations(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		documentId: string,
	): Promise<string[] | undefined> {
		const read = await readMemoryTranscript(
			sessionManager,
			{
				scope: ownership.scope,
				documentId,
				documentText: true,
				documentRequest: { replace: false, parts: [], entities: [] },
			},
			ownership.bodies,
		);
		const claims = read.repairClaims ?? [];
		const known = new Set(claims.map(claim => claim.operationId));
		const owed = new Set(claims.filter(claim => claim.owed).map(claim => claim.operationId));
		const unstored: string[] = [];
		for (let index = claims.length - 1; index >= 0; index--) {
			const { operationId, replace, plain, holds } = claims[index]!;
			owed.delete(operationId);
			const status = await this.#readOperation(ownership, operationId);
			if (status === "completed") {
				// A replace holds every claim before it.
				if (replace) break;
				for (const held of holds) owed.delete(held);
			} else if (status === "lost") {
				unstored.unshift(operationId);
				for (const held of holds) if (known.has(held)) owed.add(held);
			} else {
				return undefined;
			}
			if ((status === "completed" || plain) && owed.size === 0) break;
		}
		return unstored;
	}

	/**
	 * Records `state` of `documentId` in a marker at the scope's position, or at `lastEntryId`
	 * (past a window the cut left empty). Writes nothing while a record of the scope is
	 * unfinished, since a marker would end it, or when the scope has no position entry.
	 */
	#writeAppendState(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		documentId: string,
		state: AppendDocumentState,
		lastEntryId?: string,
	): void {
		const { scope } = ownership;
		const read = sessionManager.readReducer(
			memoryTranscriptReducer,
			{ scope, metadataOnly: true },
			undefined,
			ownership.bodies,
		);
		if (read.unfinished) return;
		const at = lastEntryId ?? read.retained?.entryId;
		if (at === undefined) return;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(at),
			documentCodes: toCodes(documentId),
			lastOperationCodes: toCodes(state.lastOperationId),
			openOperationCodes: state.openOperationIds.map(toCodes),
			replaceNext: state.replaceNext,
			refused: false,
			...(state.repairPending && (state.replaceNext || state.openOperationIds.length > 0)
				? { repairPending: true }
				: {}),
		});
	}

	/**
	 * `state` of `documentId` once each of its open operations is read, recorded in a marker when a
	 * read showed one final. Undefined when the manager moved to another session meanwhile.
	 */
	async #settleOpenOperations(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		documentId: string,
		state: AppendDocumentState,
	): Promise<AppendDocumentState | undefined> {
		const read = await this.#readOperations(ownership, state.openOperationIds);
		if (!this.#ownsSession(sessionManager, ownership)) return undefined;
		if (read.open.length === state.openOperationIds.length) return state;
		const settled = { ...state, openOperationIds: read.open, replaceNext: state.replaceNext || read.lost };
		this.#writeAppendState(sessionManager, ownership, documentId, settled);
		return settled;
	}

	/**
	 * Reads each operation of `ids`: those still open, and whether any ended without its write
	 * applied. After one read without an answer the rest count as open too.
	 */
	async #readOperations(
		ownership: RetainOwnership,
		ids: readonly string[],
	): Promise<{ open: string[]; lost: boolean }> {
		const open: string[] = [];
		let lost = false;
		for (const [index, id] of ids.entries()) {
			const status = await this.#readOperation(ownership, id);
			if (status === "unanswered") {
				open.push(...ids.slice(index));
				break;
			}
			if (status === "open") open.push(id);
			else if (status === "lost") lost = true;
		}
		return { open, lost };
	}

	/** How operation `id` stands: `open` until it is final, `unanswered` when the read fails. */
	async #readOperation(ownership: RetainOwnership, id: string): Promise<"completed" | "lost" | "open" | "unanswered"> {
		try {
			const { status } = await this.client.getOperation(this.bankId, id);
			return status !== undefined && Object.hasOwn(FINAL_OPERATION_STATES, status)
				? FINAL_OPERATION_STATES[status]!
				: "open";
		} catch (err) {
			ownership.unanswered = true;
			logger.debug("Hindsight: operation read failed; it counts as open", {
				bankId: this.bankId,
				operationId: id,
				error: String(err),
			});
			return "unanswered";
		}
	}

	/** The bank's resolved `config.store_document_text`, read once per state, and again on `refresh`. */
	async #readBankKeepsText(refresh = false): Promise<boolean> {
		if (refresh || this.#bankKeepsText === undefined) {
			const response = await this.client.getBankConfig(this.bankId);
			this.#bankKeepsText = response.config?.store_document_text !== false;
		}
		return this.#bankKeepsText;
	}

	/**
	 * The values of `hindsight.retainMetadata` at this retain: `env:<NAME>` from the process's
	 * environment, `repository` (the `origin` remote's path) and `commit` (the head commit) from
	 * the working directory's git repository. A key with no value is left out, and a source of no
	 * known form is logged once and left out; `session_id` is the client's own.
	 */
	async #resolveMetadata(cwd: string): Promise<Record<string, string>> {
		const metadata: Record<string, string> = {};
		let repo: VcsGitRepo | null | undefined;
		const gitRepo = (): VcsGitRepo | null => {
			if (repo === undefined) repo = vcs.git(cwd);
			return repo;
		};
		for (const [key, source] of Object.entries(this.config.retainMetadata ?? {})) {
			if (key === "session_id") continue;
			let value: string | null | undefined;
			try {
				if (source.startsWith("env:")) value = Bun.env[source.slice("env:".length)];
				else if (source === "repository") value = repositoryPath(await gitRepo()?.remoteUrl("origin"));
				else if (source === "commit") value = gitRepo()?.headSync().commit;
				else {
					if (!this.#warnedMetadataSources.has(source)) {
						this.#warnedMetadataSources.add(source);
						logger.warn("Hindsight: retain metadata source has no known form; leaving its key out", {
							key,
							source,
						});
					}
					continue;
				}
			} catch (err) {
				logger.debug("Hindsight: retain metadata source gave no value", { key, source, error: String(err) });
				continue;
			}
			if (value) metadata[key] = value;
		}
		return metadata;
	}

	/**
	 * A retain held behind an open operation tries again by itself, after 2, 4, 8, 16 and 32
	 * seconds and then every minute, so the session's last turn reaches the document once the
	 * open write is final, with no further turn. A held `/memory enqueue` tries again as an
	 * enqueue, so its replace is sent with no further turn either. A retain that runs through
	 * clears it. The hold belongs to the session of `ownership`: once the state holds another
	 * session, its next try sends nothing and clears it, and so does a retain of another session.
	 */
	#holdAppendRetain(forced: boolean, { headerId, sessionFile, scope }: RetainOwnership): void {
		if (forced) this.#heldRetainForced = true;
		const held = { headerId, sessionFile, scope };
		this.#heldRetainOwnership = held;
		if (this.#disposed || this.#heldRetainTimer) return;
		const delay = HELD_RETAIN_DELAYS_MS[Math.min(this.#heldRetainTries, HELD_RETAIN_DELAYS_MS.length - 1)];
		this.#heldRetainTries++;
		this.#heldRetainTimer = setTimeout(() => {
			this.#heldRetainTimer = undefined;
			if (!this.#ownsSession(this.session.sessionManager, held)) {
				this.#clearHeldRetain();
				return;
			}
			void this.#requestRetain(this.#heldRetainForced);
		}, delay);
		this.#heldRetainTimer.unref?.();
	}

	#clearHeldRetain(): void {
		clearTimeout(this.#heldRetainTimer);
		this.#heldRetainTimer = undefined;
		this.#heldRetainTries = 0;
		this.#heldRetainForced = false;
		this.#heldRetainOwnership = undefined;
	}

	/** The session `sessionManager` holds now and this state's scope: what a retain checks it still owns. */
	#retainOwnership(sessionManager: SessionManager): RetainOwnership {
		const headerId = sessionManager.getHeader()?.id;
		const scope = this.#retainScope();
		return {
			headerId,
			sessionFile: sessionManager.getSessionFile(),
			scope,
			ownDocumentId: headerId ? appendDocumentId(headerId, scope) : undefined,
			bodies: new SessionReducerWindowCache(),
			unanswered: false,
		};
	}

	#ownsSession(sessionManager: SessionManager, ownership: Pick<RetainOwnership, "headerId" | "sessionFile">): boolean {
		return (
			sessionManager.getHeader()?.id === ownership.headerId &&
			sessionManager.getSessionFile() === ownership.sessionFile
		);
	}
	#ownsPending(sessionManager: SessionManager, ownership: RetainOwnership, pendingEntryId: string): boolean {
		return (
			this.#ownsSession(sessionManager, ownership) &&
			sessionManager.readReducer(
				memoryTranscriptReducer,
				{ hasEntry: pendingEntryId, metadataOnly: true },
				undefined,
				ownership.bodies,
			).hasEntry === true
		);
	}

	async #durable(sessionManager: SessionManager, ownership: RetainOwnership, entryId: string): Promise<boolean> {
		try {
			await sessionManager.flush();
		} catch (err) {
			logger.warn("Hindsight: session flush before retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
			return false;
		}
		return this.#ownsPending(sessionManager, ownership, entryId);
	}

	#completeRetain(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pending: { pendingEntryId: string; lastEntryId: string; documentTime: number; firstEntryId?: string },
		refused = false,
	): boolean {
		if (!this.#mayComplete(sessionManager, ownership, pending.pendingEntryId, pending.lastEntryId)) return false;
		persistRetainedThrough(sessionManager, ownership.scope, pending.lastEntryId, pending.documentTime, {
			refused,
			firstEntryId: pending.firstEntryId,
		});
		return true;
	}

	/**
	 * Whether a marker may complete the pending record `pendingEntryId`: the state still holds its
	 * session and the record, the record is still the newest counted one of the scope, and the
	 * session still holds its window's last entry, `lastEntryId`, with no marker naming a later one.
	 */
	#mayComplete(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pendingEntryId: string,
		lastEntryId: string,
	): boolean {
		if (!this.#ownsPending(sessionManager, ownership, pendingEntryId)) return false;
		return (
			sessionManager.readReducer(
				memoryTranscriptReducer,
				{
					scope: ownership.scope,
					metadataOnly: true,
					completing: { pendingEntryId, lastEntryId },
				},
				undefined,
				ownership.bodies,
			).mayComplete === true
		);
	}

	async #sendPendingRetain(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pendingEntryId: string,
		request: RetainRequest,
	): Promise<"sent" | "refused" | "stale"> {
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		if (!this.#ownsPending(sessionManager, ownership, pendingEntryId)) return "stale";
		try {
			await this.#postRetain(request);
			return "sent";
		} catch (err) {
			if (err instanceof HindsightError && REJECTED_PAYLOAD_STATUSES.has(err.statusCode ?? 0)) {
				logger.warn("Hindsight: retain refused by bank; passing over window", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					documentId: request.documentId,
					status: err.statusCode,
					error: String(err),
				});
				return "refused";
			}
			throw err;
		}
	}

	async #postRetain({ documentId, transcript, timestamp, metadataSessionId }: RetainRequest): Promise<void> {
		await this.client.retain(this.bankId, transcript, {
			documentId,
			context: this.config.retainContext,
			metadata: { session_id: metadataSessionId },
			tags: this.retainTags,
			timestamp,
			async: true,
		});
	}

	/**
	 * Identifies the server, bank and tags a transcript retain writes to, so a retain marker
	 * only counts for the same ones and a change of bank starts that bank's position afresh.
	 * The server is named as a recorded recall names it, without a key the URL's userinfo or
	 * query can carry ({@link hindsightRecordedServer}). Nothing in it derives from a
	 * credential: the marker is written into the session, which is stored, copied and read
	 * wherever the transcript is.
	 */
	#retainScope(): string {
		return JSON.stringify(["hindsight", hindsightRecordedServer(this.config), this.bankId, this.retainTags ?? []]);
	}

	async beforeAgentStartPrompt(
		promptText: string,
		signal?: AbortSignal,
		staged = false,
	): Promise<MemoryPromptPreparation | undefined> {
		if (this.config.mentalModelsEnabled && this.mentalModelsLoadPromise && this.mentalModelsLoadedAt === undefined) {
			await Promise.race([this.mentalModelsLoadPromise, Bun.sleep(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS)]);
		}

		if (!this.config.autoRecall || this.hasRecalledForFirstTurn) return undefined;

		const latestPrompt = promptText.trim();
		if (!latestPrompt) return undefined;
		const generation = staged ? this.#recallGeneration : ++this.#recallGeneration;
		const canCommit = () => this.#recallGeneration === generation && !this.hasRecalledForFirstTurn;
		// Reuse this transcript's recall so a resumed session sends the same prompt. Hindsight
		// memories cannot be looked up by id, so changes since are not reported. The recall reducer
		// answers from a partial resume's record, where a walk of the branch would meet the history fence.
		let persisted: PersistedRecall | undefined;
		try {
			persisted = this.session.sessionManager.readReducer(recallReducer, {
				scope: hindsightRecallScope(this.config, this),
			}).persisted;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return this.#recallHistoryUnavailable(error);
		}
		if (persisted !== undefined) {
			const { text } = persisted;
			return {
				context: text || undefined,
				reused: true,
				canCommit,
				commit: () => this.#commitRecall(canCommit, text, false),
			};
		}
		if (this.#skipRecallAfterFailure()) return undefined;

		let history: HindsightMessage[];
		try {
			history = (
				await readMemoryTranscript(this.session.sessionManager, {
					recallTurns: this.config.recallContextTurns,
				})
			).recallMessages!;
		} catch (error) {
			if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			return this.#recallHistoryUnavailable(error);
		}
		const queryMessages = [...history, { role: "user" as const, content: latestPrompt }];
		const query = composeRecallQuery(latestPrompt, queryMessages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(query, latestPrompt, this.config.recallMaxQueryChars);
		const { context, ok } = await this.recallForContext(truncated, signal);
		if (!ok) return undefined;

		return {
			context: context ?? undefined,
			canCommit,
			commit: () => this.#commitRecall(canCommit, context ?? "", true),
		};
	}

	/** A recall that cannot read the history it needs is reported and skipped: nothing is stored, the turn goes on. */
	#recallHistoryUnavailable(error: SessionHistoryNotLoadedError): undefined {
		logger.warn("Hindsight: recall history unavailable", { bankId: this.bankId, error: error.message });
		this.session.emitNotice(
			"warning",
			`Memory recall skipped: ${noticeErrorText(error.message)}`,
			HINDSIGHT_NOTICE_SOURCE,
		);
		return undefined;
	}

	/** Adopts a first-turn recall unless a newer turn or reset superseded it; `""` means it found nothing. */
	#commitRecall(canCommit: () => boolean, context: string, persist: boolean): boolean {
		if (!canCommit()) return false;
		this.hasRecalledForFirstTurn = true;
		if (context) this.lastRecallSnippet = context;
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

		const query = composeRecallQuery(lastUser.content, messages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(query, lastUser.content, this.config.recallMaxQueryChars);
		const { context } = await this.recallForContext(truncated, signal);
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
				const seeds = resolveSeedsForScope(scope, this.config.scoping);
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
			if (event.type === "agent_end") {
				void this.maybeRetainOnAgentEnd().catch(error => {
					logger.warn("Hindsight: auto-retain failed", { bankId: this.bankId, error: String(error) });
				});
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
		this.#disposed = true;
		this.#clearHeldRetain();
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
