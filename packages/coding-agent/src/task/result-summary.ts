/**
 * Model-facing `<task-result>` envelope for a settled subagent run.
 *
 * Rendered by the task tool for spawn results and by the IRC wake-turn relay
 * when a woken subagent re-yields, so a parent reads the same shape (status,
 * preview, `agent://` pointer) regardless of which path delivered it.
 */
import { escapeXmlAttribute, prompt } from "@oh-my-pi/pi-utils";
import taskSummaryTemplate from "../prompts/tools/task-summary.md" with { type: "text" };
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { ASYNC_INLINE_RESULT_MAX_CHARS } from "../session/async-job-delivery";
import { escapeHarnessTags } from "../session/harness-tags";
import { formatBytes, formatDuration } from "@oh-my-pi/pi-tui/render/render-utils";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";

/**
 * Largest output inlined whole. A cut output costs the parent a
 * `read agent://<id>` turn plus the preview it then holds twice, which parents
 * pay for most outputs past ~8k chars. A background task result arrives as an
 * async follow-up, which cuts anything over {@link ASYNC_INLINE_RESULT_MAX_CHARS};
 * an envelope whose `<error>` or `<merge-summary>` would push it over falls back
 * to the preview instead.
 */
export const INLINE_OUTPUT_CHARS = ASYNC_INLINE_RESULT_MAX_CHARS - 500;
/** Head shown for an output over {@link INLINE_OUTPUT_CHARS}, with a pointer to `agent://<id>`. */
const PREVIEW_CHARS = 5000;

/**
 * Preview text for a child result. Falls back to "(no output)" — annotated
 * with the request count when the child actually did work, so the parent can
 * tell a no-op child from one that burned requests before being cancelled.
 */
export function formatResultOutputFallback(result: Pick<SingleResult, "output" | "stderr" | "requests">): string {
	const base = result.output.trim() || result.stderr.trim();
	if (base) return base;
	return result.requests > 0 ? `(no output) after ${result.requests} req` : "(no output)";
}

/**
 * Head of `output` that fits the inline budget. Prefers a line boundary so a
 * markdown preview does not end mid-row, but falls back to a hard cut when the
 * only boundary is near the start (pretty-printed JSON whose second line is
 * one huge string would otherwise preview as a lone `{`).
 */
function previewHead(output: string): string {
	const slice = output.slice(0, PREVIEW_CHARS);
	const lastNewline = slice.lastIndexOf("\n");
	return lastNewline >= PREVIEW_CHARS / 2 ? slice.slice(0, lastNewline) : slice;
}

/** Render the `<task-result>` envelope for a settled run. */
export function formatTaskResultSummary(
	result: SingleResult,
	options: { totalDurationMs: number; mergeSummary?: string },
): string {
	const status = result.aborted
		? "cancelled"
		: result.exitCode === 0 && result.error
			? "merge failed"
			: result.exitCode === 0
				? "completed"
				: result.endedEmpty
					? // The run handed back nothing, but the agent is not dead: a
						// parent that reads "failed" re-dispatches work a message resumes.
						"no final message"
					: `failed (exit ${result.exitCode})`;
	const output = formatResultOutputFallback(result);
	// The preview prefers `output` over `stderr`, so a run that failed after
	// streaming prose (provider stream error, missing yield) would otherwise
	// show only the half-written text and no reason. Aborts carry their own
	// <abort-reason>; an output that is empty or already opens with the error
	// (a missing-yield warning prefixed to the report) previews it itself.
	const failed = result.exitCode !== 0 && !result.aborted;
	const streamed = result.output.trim();
	const error =
		failed && streamed.length > 0 && result.error !== undefined && !streamed.startsWith(result.error.trim())
			? result.error
			: undefined;
	// The prose error names the provider's wording; the kind and reset time let
	// the parent decide between waiting for the limit and rerouting the work.
	const retryFailure =
		failed && result.retryFailure?.kind
			? {
					kind: result.retryFailure.kind,
					resetAt:
						result.retryFailure.resetAtMs === undefined
							? undefined
							: new Date(result.retryFailure.resetAtMs).toISOString(),
				}
			: undefined;
	const outputCharCount = result.outputMeta?.charCount ?? output.length;
	// A stopped-but-adopted agent (soft-budget stop, or any other recoverable
	// abort) stays messageable; tell the parent so it can resume via irc
	// instead of redoing the work. The same "still live, not isolated" check
	// also applies to a run that crossed budget but cooperated and completed
	// normally — it is still the same resumable, kept-alive agent. Isolated
	// runs are parked without a reviver (their worktree is gone), so they must
	// not read as resumable.
	//
	// What a message would reach is the lifecycle's answer, not the registry's
	// status: a release in flight tears the ref down while its row still reads
	// `idle`, and `ensureLive` then refuses the very address this line names.
	// A parked agent with a transcript is `unknown` — it may revive — so the
	// parent is told both doors instead of one promise.
	const reachability = AgentLifecycleManager.global().messageReachability(result.id);
	// Whether a message would reach the agent is the whole question, and the lifecycle answers
	// exactly it: a child that already started another turn reads `running` in the registry, and
	// the resume address works throughout — the bus injects into the turn in flight.
	const resumable = !result.isolated && reachability !== "unreachable";
	const resumeUncertain = resumable && reachability === "unknown";
	const budgetCrossed = result.budgetCrossed === true;
	// A fallback answered for the requested model: name what served, so the
	// parent never reads a substituted run as the model it dispatched. The
	// template renders unescaped, so the selectors are escaped as attribute
	// values: neither can close the `<model>` line early.
	const modelFallback =
		result.resolvedModelIsFallback && result.resolvedModel
			? {
					served: escapeXmlAttribute(result.resolvedModel),
					requested:
						result.modelOverride === undefined
							? undefined
							: escapeXmlAttribute([result.modelOverride].flat().join(", ")),
				}
			: undefined;
	const render = (truncated: boolean): string =>
		prompt.render(taskSummaryTemplate, {
			agentName: result.agent,
			id: result.id,
			status,
			missingYield: result.missingYield,
			duration: formatDuration(options.totalDurationMs),
			abortReason: result.aborted ? escapeHarnessTags(result.abortReason ?? "") || undefined : undefined,
			error: error === undefined ? undefined : escapeHarnessTags(error),
			retryFailure,
			resumable,
			resumeUncertain,
			budgetCrossed,
			endedEmpty: result.endedEmpty === true,
			budgetRequests: result.requests,
			budgetLimit: result.softRequestBudget,
			preview: escapeHarnessTags(truncated ? previewHead(output) : output),
			modelFallback,
			truncated,
			meta: result.outputMeta
				? {
						lineCount: result.outputMeta.lineCount,
						charSize: formatBytes(result.outputMeta.charCount),
					}
				: undefined,
			mergeSummary: options.mergeSummary === undefined ? "" : escapeHarnessTags(options.mergeSummary),
		});
	if (result.outputPath === undefined) return render(false);
	if (outputCharCount > INLINE_OUTPUT_CHARS) return render(true);
	const whole = render(false);
	return whole.length > ASYNC_INLINE_RESULT_MAX_CHARS && outputCharCount > PREVIEW_CHARS ? render(true) : whole;
}
