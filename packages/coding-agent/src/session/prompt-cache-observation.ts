import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { observedPromptCacheTtlMs } from "./cache-warmer";
import type { SessionEntry } from "./session-entries";
import { promptDigestOfEntry, toolsDigestOfEntry } from "./session-tools";

/** What a branch says about the prompt cache its newest cached reply left. */
export interface BranchPromptCacheObservation {
	reply: AssistantMessage;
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
interface PromptCacheFold {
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
		reply,
		warmedAt: 0,
		refreshMissed: false,
		compacted: false,
		promptDigest: fold.digest,
		toolsDigest: fold.toolsDigest,
		reportedTtlMs:
			reported?.provider === reply.provider && reported.model === reply.model ? reported.ttlMs : undefined,
	};
}

/** What a fold of the whole `branch` observes of the prompt cache. */
export function observePromptCache(branch: readonly SessionEntry[]): BranchPromptCacheObservation | undefined {
	const fold = emptyPromptCacheFold();
	for (const entry of branch) stepPromptCache(fold, entry);
	return fold.observation;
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

	read(branch: readonly SessionEntry[], revision: number): BranchPromptCacheObservation | undefined {
		let scan = this.#scans.get(branch);
		if (!scan || scan.revision !== revision) {
			scan = { revision, scanned: 0, fold: emptyPromptCacheFold() };
			this.#scans.set(branch, scan);
		}
		for (; scan.scanned < branch.length; scan.scanned++) stepPromptCache(scan.fold, branch[scan.scanned]!);
		const { observation } = scan.fold;
		return observation && { ...observation };
	}
}
