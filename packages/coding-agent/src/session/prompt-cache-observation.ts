/**
 * What a branch says about the prompt cache its newest cached reply left, as a fold over the branch: read at open, so
 * that a resumed session's first request knows whether the provider still holds the entry its prefix wrote.
 */
import type { Api, AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { observedPromptCacheTtlMs, requestedModelId } from "./cache-warmer";
import type { SessionEntry } from "./session-entries";
import type { SessionReducer } from "./session-reducers";
import { promptDigestOfEntry, toolsDigestOfEntry } from "./session-tools";

/**
 * What the observation keeps of the reply that left the entry cached: the fields the inferred cache entry reads, the
 * usage whole, and the model its request asked for ({@link requestedModelId}), which a server-side fallback can differ
 * from `model` by. Its content and provider payload stay out, so the observation has a size no reply can grow.
 */
export interface PromptCacheReply {
	provider: string;
	model: string;
	api: Api;
	timestamp: number;
	usage: Usage;
	promptCacheModelKey?: string;
	/** {@link requestedModelId} of the reply. */
	requestedModel: string;
}

function promptCacheReplyOf(reply: AssistantMessage): PromptCacheReply {
	const projected: PromptCacheReply = {
		provider: reply.provider,
		model: reply.model,
		api: reply.api,
		timestamp: reply.timestamp,
		usage: reply.usage,
		requestedModel: requestedModelId(reply),
	};
	if (reply.promptCacheModelKey !== undefined) projected.promptCacheModelKey = reply.promptCacheModelKey;
	return projected;
}

/** What a branch says about the prompt cache its newest cached reply left. */
export interface BranchPromptCacheObservation {
	reply: PromptCacheReply;
	/** Send time of the latest warm refresh after the reply that left the entry cached; 0 without one. */
	warmedAt: number;
	/** The latest warm refresh after the reply neither read nor wrote the cache. */
	refreshMissed: boolean;
	/** A compaction follows the reply. */
	compacted: boolean;
	/** Digest of the base prompt the reply was produced under; undefined when none is recorded. */
	promptDigest: string | undefined;
	/** Digest of the tool definitions the reply's request declared; undefined when none is recorded. */
	toolsDigest: string | undefined;
	/**
	 * Lifetime the provider named for the entry, from the newest reply of the same model that reported its
	 * cache-write split (a reply that only read the entry reports none); undefined when no reply named one.
	 */
	reportedTtlMs: number | undefined;
}

/** What {@link stepPromptCache} folds the branch's entries into. */
export interface PromptCacheFold {
	/** Newest system prompt digest recorded in the scanned entries. */
	digest: string | undefined;
	/** Newest tool definitions digest recorded in the scanned entries. */
	toolsDigest: string | undefined;
	observation: BranchPromptCacheObservation | undefined;
	/** The newest reply's model and the lifetime it named for the entry it wrote; see `reportedTtlMs`. */
	reported: { provider: string; model: string; ttlMs: number } | undefined;
}

function emptyPromptCacheFold(): PromptCacheFold {
	return { digest: undefined, toolsDigest: undefined, observation: undefined, reported: undefined };
}

/** Folds `entry` into what the newest reply that read or wrote the prompt cache left. */
function stepPromptCache(fold: PromptCacheFold, entry: SessionEntry): void {
	const digest = promptDigestOfEntry(entry);
	if (digest !== null) {
		fold.digest = digest;
		return;
	}
	const toolsDigest = toolsDigestOfEntry(entry);
	if (toolsDigest !== null) {
		fold.toolsDigest = toolsDigest;
		return;
	}
	const observation = fold.observation;
	if (entry.type === "compaction") {
		if (observation) observation.compacted = true;
		return;
	}
	// `/clear` starts a new transcript: nothing before the boundary is a prefix of the next request.
	if (entry.type === "reset_boundary") {
		fold.observation = undefined;
		fold.reported = undefined;
		return;
	}
	// Failed, replaced and outdated refreshes carry no outcome: they say nothing about this entry.
	if (entry.type === "model_usage" && entry.cacheRefresh !== undefined) {
		if (!observation) return;
		const { sentAt, hit } = entry.cacheRefresh;
		// A refresh that wrote the prefix again left it cached from its send, as a hit does.
		const cached = hit || entry.usage.cacheWrite > 0;
		observation.warmedAt = cached ? sentAt : 0;
		observation.refreshMissed = !cached;
		return;
	}
	if (entry.type !== "message" || entry.message.role !== "assistant") return;
	const reply = entry.message;
	const cachedTokens = reply.usage.cacheRead + reply.usage.cacheWrite;
	const abortedAfterDispatch =
		reply.stopReason === "aborted" &&
		cachedTokens === 0 &&
		reply.usage.input === 0 &&
		reply.usage.output === 0 &&
		reply.promptCacheModelKey !== undefined &&
		fold.digest !== undefined;
	if (reply.stopReason === "error" || (cachedTokens <= 0 && !abortedAfterDispatch)) return;
	const ttlMs = observedPromptCacheTtlMs(reply.usage);
	if (ttlMs !== undefined) fold.reported = { provider: reply.provider, model: reply.model, ttlMs };
	const reported = fold.reported;
	fold.observation = {
		reply: promptCacheReplyOf(reply),
		warmedAt: 0,
		refreshMissed: false,
		compacted: false,
		promptDigest: fold.digest,
		toolsDigest: fold.toolsDigest,
		reportedTtlMs:
			reported?.provider === reply.provider && reported.model === reply.model ? reported.ttlMs : undefined,
	};
}

/** What a fold of `branch` observes of the prompt cache, as an open reads it. */
export function observePromptCache(branch: readonly SessionEntry[]): BranchPromptCacheObservation | undefined {
	const fold = emptyPromptCacheFold();
	for (const entry of branch) stepPromptCache(fold, entry);
	return fold.observation;
}

/** {@link observePromptCache} as a fold over the branch. */
export const promptCacheReducer: SessionReducer<PromptCacheFold, BranchPromptCacheObservation | undefined> = {
	id: "core.prompt-cache",
	version: 3,
	scope: "path",
	retains:
		"the newest reply that read or wrote the prompt cache, without its content, with what followed it, and the " +
		"newest digests",
	init: emptyPromptCacheFold,
	step: stepPromptCache,
	// Every field in one order: a digest the stored JSON leaves out while undefined, recorded after the cut, would
	// otherwise take another place in a state built on the previous record than in one built from every entry.
	bound: state => ({
		digest: state.digest,
		toolsDigest: state.toolsDigest,
		observation: state.observation,
		reported: state.reported,
	}),
	read: state => state.observation && { ...state.observation },
	validate: (state): state is PromptCacheFold =>
		isRecord(state) &&
		(state.observation === undefined ||
			(isRecord(state.observation) &&
				isRecord(state.observation.reply) &&
				typeof state.observation.reply.requestedModel === "string")),
};
