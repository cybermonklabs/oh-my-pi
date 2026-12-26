import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";

/**
 * Provider/model attribution for subagent failure messages.
 *
 * A subagent can resolve to a different provider than its parent session:
 * modelRoles.task, agent frontmatter models, and catalog fallbacks can all
 * route a task away from the parent's transport. When such a spawn fails,
 * the raw stream error used to surface with no hint of which provider or
 * model produced it — in #4813 a Claude OAuth session reported Cursor
 * transport errors ("Connect error invalid_argument: Error") and the
 * misrouting was invisible to the user. Prefixing the failing model's
 * identity makes the failure name its transport, so a mismatch between the
 * expected provider and the one that actually errored is instantly visible.
 */

/** Minimal shape of the assistant message a failed turn leaves behind. */
export interface FailedAssistantModelInfo {
	provider?: string;
	model?: string;
	/** HTTP status the provider answered with, when it answered one. */
	errorStatus?: number;
	/** Wait the failed response asked for, from its `retry-after` header; absent when it asked for none. */
	errorRetryAfterMs?: number;
	/**
	 * The provider's own error text, never the display text: the display text
	 * can carry a local request-dump path whose numbers are not the provider's.
	 */
	errorMessage?: string;
}

/**
 * Says, in words a parent can act on, that a provider rate limit ended this
 * run, and names the wait it was asked to make.
 *
 * A run the organisation's token ceiling killed and a run that broke on its
 * own work read the same to a parent: exit 1 and a provider blob, or
 * `SYSTEM WARNING: Subagent ended without a final message.` One asks to be
 * launched again, the other asks to be read.
 *
 * The wait has two sources, and the whole point is to report the one the run
 * actually took: the response's `retry-after` header, stamped onto the turn as
 * `errorRetryAfterMs`, and the provider's own error text, which other
 * providers write as prose or JSON ("Please try again in 41ms", "will reset in
 * 13 minutes", a `retryDelay` field). Both go into one
 * `extractProviderRetryHint` call, the same parser and the same longest-first
 * merge the retry policy makes at turn-recovery.ts:3994, so the sentence and
 * the behaviour cannot disagree: a 3,000 ms header beside a 13-minute body
 * reset reports the 13 minutes the policy waits, not the header alone.
 *
 * It reads `errorMessage`, not the display text: a display-only request-dump
 * path carrying `retry-after-ms=99000` is a local file name, not a provider
 * wait, and reporting it would invent one. `undefined` for every other
 * failure, which keeps its text unchanged.
 */
function rateLimitEndReason(source: FailedAssistantModelInfo | undefined): string | undefined {
	if (source?.errorStatus !== 429) return undefined;
	const waitMs = extractProviderRetryHint(source.provider, source.errorMessage, source.errorRetryAfterMs);
	const asked = waitMs === undefined ? " It stated no wait." : ` It asked to retry after ${Math.round(waitMs)}ms.`;
	return `The provider rate-limited this subagent (HTTP 429) and the run ended with no result.${asked} The assignment itself did not fail: launch it again rather than looking for a defect in it.`;
}

/**
 * Attributes a subagent failure message with the provider/model that
 * produced it, falling back to the given text when the message is empty.
 * The prefix is skipped when the message already names the provider (some
 * provider errors embed it) or when no identity is known.
 */
export function attributeSubagentError(
	message: string | undefined,
	source: FailedAssistantModelInfo | undefined,
	fallback = "Subagent failed",
): string {
	const text = message?.trim() ? message : fallback;
	const provider = source?.provider?.trim() || undefined;
	const model = source?.model?.trim() || undefined;
	const identity = provider && model ? `${provider}/${model}` : (provider ?? model);
	const reason = rateLimitEndReason(source);
	const named = reason === undefined ? text : `${reason} ${text}`;
	if (!identity) return named;
	if (provider && text.toLowerCase().includes(provider.toLowerCase())) return named;
	return reason === undefined ? `[${identity}] ${text}` : `${reason} [${identity}] ${text}`;
}
