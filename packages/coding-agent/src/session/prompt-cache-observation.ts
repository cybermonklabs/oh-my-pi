import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { observedPromptCacheTtlMs, promptTokensOf } from "./cache-warmer";
import { SHAKE_DELTA_TYPE } from "./compaction/types";
import type { ModelUsageEntry, SessionEntry } from "./session-entries";

/** What a branch says about the prompt cache its newest cached reply left. */
export interface BranchPromptCacheObservation {
	reply: AssistantMessage;
	/** Send time of the latest warm refresh or side turn after the reply that left the entry cached; 0 without one. */
	warmedAt: number;
	/** The latest warm refresh after the reply neither read nor wrote the cache. */
	refreshMissed: boolean;
	/** A model, thinking or speed change, or a side turn that wrote its own entry, means later side turns may read another entry. */
	switched: boolean;
	/** A compaction follows the reply. */
	compacted: boolean;
	/**
	 * Lifetime the provider named for the entry, from the newest reply of the same model that reported its
	 * cache-write split (a reply that only read the entry reports none); undefined when no reply named one.
	 */
	reportedTtlMs: number | undefined;
}

/** The branch's cache observations. */
export interface BranchPromptCacheView {
	/** The newest cached reply's observation, whichever model it answered for. */
	observation: BranchPromptCacheObservation | undefined;
	/** Newest observation per model ({@link cacheModelKey}), for models other than the current one. */
	byModel: ReadonlyMap<string, BranchPromptCacheObservation>;
	/** The branch's newest reply since the last `/clear`, whether or not it used the cache. */
	lastReply: AssistantMessage | undefined;
}

/** What {@link stepPromptCache} folds the branch's entries into. */
interface PromptCacheFold {
	byModel: Map<string, BranchPromptCacheObservation>;
	/** {@link cacheModelKey} of the newest observation. */
	newest: string | undefined;
	lastReply: AssistantMessage | undefined;
	/** The newest reply's model and the lifetime it named for the entry it wrote; see `reportedTtlMs`. */
	reported: { provider: string; model: string; ttlMs: number } | undefined;
}

/** Key of the model a reply or head belongs to, for matching branch observations: provider and model id. */
export function cacheModelKey(provider: string, modelId: string): string {
	return `${provider}\u0000${modelId}`;
}

/** Share of the last prompt a side turn must read: a reply that reports no cache writes understates what it cached. */
const SIDE_TURN_MIN_PROMPT_SHARE = 0.8;

/** Whether `entry` is a side turn that read all `reply` cached. */
function readsCachedPrompt(entry: ModelUsageEntry, reply: AssistantMessage): boolean {
	if (entry.provider !== reply.provider || entry.model !== reply.model) return false;
	// The reply's entry is the requested model's; the served model's cache says nothing about it.
	if (reply.content.some(block => block.type === "fallback")) return false;
	const { cacheRead, cacheWrite } = reply.usage;
	// A proxied provider can settle a request without usage.
	return (
		entry.usage?.cacheRead >=
		Math.max(cacheRead + cacheWrite, promptTokensOf(reply.usage) * SIDE_TURN_MIN_PROMPT_SHARE)
	);
}

function emptyPromptCacheFold(): PromptCacheFold {
	return { byModel: new Map(), newest: undefined, lastReply: undefined, reported: undefined };
}

/** Folds `entry` into what the replies that read or wrote the prompt cache left. */
function stepPromptCache(fold: PromptCacheFold, entry: SessionEntry): void {
	const observation = fold.newest === undefined ? undefined : fold.byModel.get(fold.newest);
	// History rewrites: no earlier cached prefix is a prefix of the next request, for any model.
	if (entry.type === "compaction" || (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE)) {
		for (const observed of fold.byModel.values()) observed.compacted = true;
		return;
	}
	// `/clear` starts a new transcript: nothing before the boundary is a prefix of the next request.
	if (entry.type === "reset_boundary") {
		fold.byModel = new Map();
		fold.newest = undefined;
		fold.lastReply = undefined;
		fold.reported = undefined;
		return;
	}
	// Failed, replaced and outdated refreshes carry no outcome, and a damaged one can hold null: they say nothing here.
	if (entry.type === "model_usage" && entry.cacheRefresh) {
		if (!observation) return;
		const { sentAt, hit } = entry.cacheRefresh;
		// A refresh that wrote the prefix again left it cached from its send, as a hit does.
		const cached = hit || entry.usage.cacheWrite > 0;
		observation.warmedAt = cached ? sentAt : 0;
		observation.refreshMissed = !cached;
		return;
	}
	// The provider keeps a separate entry per model, thinking level and speed.
	if (
		entry.type === "model_change" ||
		entry.type === "thinking_level_change" ||
		entry.type === "service_tier_change"
	) {
		if (observation) observation.switched = true;
		return;
	}
	// A read restarts the entry's lifetime.
	if (entry.type === "model_usage") {
		const readAt = entry.conversationReadAt;
		if (readAt === undefined || !observation || observation.switched) return;
		if (readsCachedPrompt(entry, observation.reply)) {
			if (readAt > observation.warmedAt) observation.warmedAt = readAt;
		} else if (entry.usage?.cacheWrite > 0) {
			// It missed and wrote an entry of its own, which later side turns read instead.
			observation.switched = true;
		}
		return;
	}
	if (entry.type !== "message" || entry.message.role !== "assistant") return;
	const reply = entry.message;
	fold.lastReply = reply;
	const cachedTokens = reply.usage.cacheRead + reply.usage.cacheWrite;
	// The reply names its cache key once its request went out, so a cut-off one still wrote the entry.
	const abortedAfterDispatch =
		reply.stopReason === "aborted" &&
		cachedTokens === 0 &&
		reply.usage.input === 0 &&
		reply.usage.output === 0 &&
		reply.promptCacheModelKey !== undefined;
	if (reply.stopReason === "error" || (cachedTokens <= 0 && !abortedAfterDispatch)) return;
	const ttlMs = observedPromptCacheTtlMs(reply.usage);
	if (ttlMs !== undefined) fold.reported = { provider: reply.provider, model: reply.model, ttlMs };
	const reported = fold.reported;
	fold.newest = cacheModelKey(reply.provider, reply.model);
	fold.byModel.set(fold.newest, {
		reply,
		warmedAt: 0,
		refreshMissed: false,
		switched: false,
		compacted: false,
		reportedTtlMs:
			reported?.provider === reply.provider && reported.model === reply.model ? reported.ttlMs : undefined,
	});
}

function viewOf(fold: PromptCacheFold): BranchPromptCacheView {
	const byModel = new Map<string, BranchPromptCacheObservation>();
	for (const [key, observation] of fold.byModel) byModel.set(key, { ...observation });
	return {
		observation: fold.newest === undefined ? undefined : byModel.get(fold.newest),
		byModel,
		lastReply: fold.lastReply,
	};
}

/** What a fold of the whole `branch` observes of the prompt cache. */
export function observePromptCache(branch: readonly SessionEntry[]): BranchPromptCacheView {
	const fold = emptyPromptCacheFold();
	for (const entry of branch) stepPromptCache(fold, entry);
	return viewOf(fold);
}

/** The fold of one branch view, as far as it was read. */
interface PromptCacheScan {
	readonly revision: number;
	scanned: number;
	readonly fold: PromptCacheFold;
}

export class PromptCacheObservationReader {
	/** Kept with the branch view, so the reader holds neither a branch the session left nor its replies. */
	readonly #scans = new WeakMap<readonly SessionEntry[], PromptCacheScan>();

	read(branch: readonly SessionEntry[], revision: number): BranchPromptCacheView {
		let scan = this.#scans.get(branch);
		if (!scan || scan.revision !== revision) {
			scan = { revision, scanned: 0, fold: emptyPromptCacheFold() };
			this.#scans.set(branch, scan);
		}
		for (; scan.scanned < branch.length; scan.scanned++) stepPromptCache(scan.fold, branch[scan.scanned]!);
		return viewOf(scan.fold);
	}

	/**
	 * Folds in `entry`, a side turn's usage recorded off `branch`, after what `branch` holds now. Kept until the branch
	 * is edited or read under another view.
	 */
	noteOffBranchRead(branch: readonly SessionEntry[], revision: number, entry: ModelUsageEntry): void {
		this.read(branch, revision);
		const scan = this.#scans.get(branch);
		if (scan) stepPromptCache(scan.fold, entry);
	}
}
