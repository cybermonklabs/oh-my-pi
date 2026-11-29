import { progressMetrics } from "../modes/view-model/overlays/agent-hub-projection";
import { stripInlineMarkdown } from "../plan-mode/plan-toc";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { ToolSession } from "../tools";
import { type AgentProgress, oneLineLabel } from "./task-details";

/** Characters of a run's last output line its record keeps. */
const OUTCOME_MAX = 200;

/** A code fence's opening or closing line. */
const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})/;
/** A thematic break (`---`, `***`, `___`). */
const RULE_LINE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

/**
 * The first line of model-written markdown that says something, as plain
 * text: fences and rules skipped, quote, heading and list markers dropped,
 * inline markup stripped. Empty when no line has text.
 */
export function plainTextLine(lines: readonly string[]): string {
	for (const raw of lines) {
		if (FENCE_LINE.test(raw) || RULE_LINE.test(raw)) continue;
		const text = raw
			.trim()
			.replace(/^(>\s?)+/, "")
			.replace(/^#{1,6}(\s+|$)/, "")
			.replace(/^([-*+]|\d+[.)])(\s+|$)/, "")
			.replace(/^\[[ xX]\](\s+|$)/, "");
		const plain = stripInlineMarkdown(text, { keepIntrawordUnderscores: true });
		if (plain) return plain;
	}
	return "";
}

/**
 * The main session whose subagent tree a spawn from `session` joins (`ExecutorOptions.rootSessionId`): the root the
 * session holds (a subagent's, a revived agent's or a `/tan` clone's), else a main session's own id. A subagent
 * session that holds none passes none on.
 */
export function spawnRootSessionId(
	session: Pick<ToolSession, "taskDepth" | "getSessionId" | "getRootSessionId">,
): string | undefined {
	const root = session.getRootSessionId?.();
	if (root !== undefined || (session.taskDepth ?? 0) > 0) return root;
	return session.getSessionId?.() ?? undefined;
}

/**
 * Keep on the agent's registry record what its observer row showed of the run that just ended, for when the row
 * leaves at park: the spawn's description cut to its first line (never the task text), the run's newest output line
 * as plain text (empty when it said nothing, so no earlier run's line stays), the run's model and role, and its
 * usage.
 */
export function recordRunSummary(registry: AgentRegistryApi, id: string, progress: AgentProgress): void {
	const description = progress.description?.trim().split(/\r?\n/, 1)[0];
	const outcome = plainTextLine(progress.recentOutput);
	registry.setHistory(id, {
		description: description || undefined,
		outcome: outcome && oneLineLabel(outcome, OUTCOME_MAX),
		modelRole: progress.modelRole,
		resolvedModel: progress.resolvedModel,
		// A model the run names without the mark served as requested.
		resolvedModelIsFallback:
			progress.resolvedModel === undefined ? undefined : progress.resolvedModelIsFallback === true,
		metrics: progressMetrics(progress),
	});
}
