import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import type { SessionBeforeCompactResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";

/**
 * Where a `session_before_compact` hook lands the compaction's abort, if anywhere. The three "empty compaction getter"
 * points answer no compaction (so maintenance goes on to the `session.compacting` hook) and land the abort in that
 * getter at once, in a microtask it queues (after the getter returns), or not at all.
 */
export type BeforeCompactAbortPoint =
	| "nowhere"
	| "the hook"
	| "the cancel getter"
	| "the cancel getter, which then throws"
	| "the summary getter"
	| "the empty compaction getter at once"
	| "the empty compaction getter in a microtask"
	| "the empty compaction getter, which lands no abort";

/** What the hook received: the preparation it builds its compaction from and the compaction's signal. */
interface BeforeCompactHookEvent {
	preparation: CompactionPreparation;
	signal: AbortSignal;
}

/**
 * A hook's answer whose every field is a getter (extension code) that records its read in `reads`, as
 * `"<field> after the abort"` once the compaction's signal is aborted. The answer supplies a compaction built from
 * the preparation; `abortAt` names the step that calls `abort`.
 */
export function beforeCompactAnswer(
	event: BeforeCompactHookEvent,
	abortAt: BeforeCompactAbortPoint,
	abort: () => void,
	reads: string[],
): SessionBeforeCompactResult {
	const { preparation, signal } = event;
	const read = (field: string) => {
		reads.push(signal.aborted ? `${field} after the abort` : field);
	};
	if (abortAt === "the hook") abort();
	const compaction = {
		get summary() {
			read("summary");
			if (abortAt === "the summary getter") abort();
			return "compacted";
		},
		get shortSummary() {
			read("shortSummary");
			return undefined;
		},
		get firstKeptEntryId() {
			read("firstKeptEntryId");
			return preparation.firstKeptEntryId;
		},
		get tokensBefore() {
			read("tokensBefore");
			return preparation.tokensBefore;
		},
		get details() {
			read("details");
			return undefined;
		},
		get preserveData() {
			read("preserveData");
			return undefined;
		},
		get providerReplayThroughEntryId() {
			read("providerReplayThroughEntryId");
			return undefined;
		},
	};
	return {
		get cancel() {
			read("cancel");
			if (abortAt === "the cancel getter" || abortAt === "the cancel getter, which then throws") abort();
			if (abortAt === "the cancel getter, which then throws") throw new Error("the cancel getter failed");
			return false;
		},
		get compaction() {
			read("compaction");
			if (abortAt === "the empty compaction getter at once") {
				abort();
				return undefined;
			}
			if (abortAt === "the empty compaction getter in a microtask") {
				queueMicrotask(abort);
				return undefined;
			}
			if (abortAt === "the empty compaction getter, which lands no abort") return undefined;
			return compaction;
		},
	};
}

/**
 * A stand-in extension runner with one `session_before_compact` hook, which answers with
 * {@link beforeCompactAnswer}, and one `session.compacting` hook, which answers nothing and records its call in
 * `hook.reads` as `"session.compacting"`, or `"session.compacting after the abort"` once the signal of the
 * compaction it belongs to is aborted. With "the empty compaction getter, which lands no abort" that hook then
 * fails, so a compaction that reaches it ends there (it needs no model). `abort` is called where `abortAt` says; set
 * it once the session exists.
 */
export function beforeCompactHookRunner(abortAt: BeforeCompactAbortPoint) {
	const hook = { reads: [] as string[], calls: 0, abort: () => {} };
	let compactionSignal: AbortSignal | undefined;
	const runner = {
		initialize: () => {},
		onError: () => {},
		hasHandlers: (type: string) => type === "session_before_compact" || type === "session.compacting",
		emit: async (event: { type: string; preparation?: CompactionPreparation; signal?: AbortSignal }) => {
			if (event.type === "session.compacting") {
				hook.reads.push(compactionSignal?.aborted ? "session.compacting after the abort" : "session.compacting");
				if (abortAt === "the empty compaction getter, which lands no abort") {
					throw new Error("the session.compacting hook ran");
				}
				return undefined;
			}
			if (event.type !== "session_before_compact" || !event.preparation || !event.signal) return undefined;
			hook.calls++;
			const { preparation, signal } = event;
			compactionSignal = signal;
			return beforeCompactAnswer({ preparation, signal }, abortAt, () => hook.abort(), hook.reads);
		},
		emitBeforeAgentStart: async () => undefined,
		emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
		sends: new ExtensionSendQueue(),
	};
	return { hook, runner };
}

/** The reads a hook's answer recorded after the abort landed. */
export function readsAfterTheAbort(reads: readonly string[]): string[] {
	return reads.filter(read => read.endsWith(" after the abort"));
}
