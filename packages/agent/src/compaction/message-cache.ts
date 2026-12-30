/**
 * Cache-coherence seams for the two hot history walks: token estimation
 * ({@link Tokenizer.countMessage}) and LLM conversion (the coding-agent's
 * `convertToLlm`).
 *
 * Long sessions re-walk a settled `AgentMessage[]` every turn, re-tokenizing and
 * re-converting historical objects that only the newest suffix can change. Each
 * `Tokenizer` memoizes estimates per message identity; this module owns the two
 * invariants that keep those memos (and the cross-package convert memo) honest:
 *
 * 1. **Settle gate.** A streaming assistant is mutated under one identity while
 *    its `usage`/`stopReason` are provisional (the seed carries zeroed usage and
 *    a placeholder `stopReason`). Caching it would freeze a mid-stream count, so
 *    estimation only caches assistants that are settled — real `usage`
 *    (`totalTokens > 0`) with a terminal `stopReason` that is not `"aborted"` /
 *    `"error"`. Unsettled assistants never read or insert. Non-assistant roles
 *    are immutable once appended and cache by identity.
 * 2. **Owner invalidation.** `blankToolResult` (both prune passes, the
 *    session's prune-record replay, and the advisor's stale-result eviction),
 *    `applyShakeRegion`, and `stripImagesFromMessage` rewrite message content in
 *    place under a stable identity. Each MUST call {@link invalidateMessageCache}
 *    on the mutated message before the next convert/estimate pass. Invalidation
 *    stores the version by message identity, so every live `Tokenizer` memo
 *    drops its stale entry without registering anywhere. The convert cache
 *    lives in another package and subscribes via
 *    {@link registerMessageCacheInvalidator}.
 */
import { logger } from "@oh-my-pi/pi-utils";
import {
	assertSessionCanDispatch,
	type SessionDispatchSite,
	SessionObserverBeforePublication,
	sessionObserverErrorMessage,
	sessionDispatchSite,
} from "@oh-my-pi/pi-utils/session-publication";
import type { ReadonlyAgentMessage } from "../types";

/** External cache invalidators (e.g. the coding-agent `convertToLlm` memo). */
const externalInvalidators = new Set<(message: ReadonlyAgentMessage) => void>();

/**
 * Subscribe to eviction requests for cached message derivations. Check
 * {@link messageEstimateVersion} or an equivalent generation on every read.
 * SessionManager advances the version before delivery and logs failures at WARN
 * while continuing delivery. Returns an unregister function.
 */
export function registerMessageCacheInvalidator(invalidate: (message: ReadonlyAgentMessage) => void): () => void {
	externalInvalidators.add(invalidate);
	return () => {
		externalInvalidators.delete(invalidate);
	};
}

const estimateVersions = new WeakMap<object, number>();
let generation = 0;

/**
 * Current estimate version of `message` (0 until first invalidation). A
 * `Tokenizer` memo entry stamped with an older version is stale and must be
 * recounted.
 */
export function messageEstimateVersion(message: object): number {
	return estimateVersions.get(message) ?? 0;
}

export function getMessageCacheGeneration(): number {
	return generation;
}

/** Make all reads of this message see a fresh version before notifying any invalidators. */
export function advanceMessageCacheVersion(message: ReadonlyAgentMessage): void {
	estimateVersions.set(message, (messageEstimateVersion(message) + 1) | 0);
	generation++;
}

export function notifyMessageCacheInvalidators(
	message: ReadonlyAgentMessage,
	onError: (error: unknown) => void = error => {
		throw error;
	},
	site?: SessionDispatchSite,
): void {
	assertSessionCanDispatch(site ?? sessionDispatchSite("notifyMessageCacheInvalidators"));
	let firstFailure: { error: unknown } | undefined;
	for (const invalidate of externalInvalidators) {
		try {
			invalidate(message);
		} catch (error) {
			if (SessionObserverBeforePublication.is(error)) throw error;
			try {
				onError(error);
			} catch (unhandledError) {
				if (SessionObserverBeforePublication.is(unhandledError)) throw unhandledError;
				if (firstFailure) {
					logger.warn("Session message cache observer failed", {
						error: sessionObserverErrorMessage(unhandledError),
					});
				} else {
					firstFailure = { error: unhandledError };
				}
			}
		}
	}
	if (firstFailure) throw firstFailure.error;
}

/**
 * True when this message's estimate is safe to cache by identity. Non-assistants
 * are immutable once appended; assistants are cached only once settled (see the
 * settle-gate invariant above).
 */
export function isEstimateCacheable(message: ReadonlyAgentMessage): boolean {
	if (message.role !== "assistant") return true;
	return (
		message.stopReason !== "aborted" &&
		message.stopReason !== "error" &&
		message.usage != null &&
		message.usage.totalTokens > 0
	);
}

/**
 * Drop every cached derivation of `message` after an in-place rewrite. Owners of
 * mutation (prune, shake, strip-images) call this at the mutation seam so the
 * next convert/estimate pass recomputes from the new content.
 */
export function invalidateMessageCache(message: ReadonlyAgentMessage): void {
	advanceMessageCacheVersion(message);
	notifyMessageCacheInvalidators(
		message,
		undefined,
		sessionDispatchSite("notifyMessageCacheInvalidators", undefined, 1),
	);
}
