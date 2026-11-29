import { progressMetrics } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { type AgentProgress, oneLineLabel } from "@oh-my-pi/pi-tui/tools/task";
import type { AgentRef, AgentRegistryApi } from "../registry/agent-registry";
import type { ToolSession } from "../tools";

/** Characters of the spawn's description a run's record keeps. */
const OUTCOME_MAX = 200;

/**
 * The main session whose subagent tree a spawn from `session` joins (`ExecutorOptions.rootSessionId`): the root the
 * session holds (a subagent's, a revived agent's, a `/tan` clone's or the main session's advisor's), else a main
 * session's own id. A subagent session that holds none passes none on.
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
 * leaves at park: the spawn's description cut to its first line (never the task text), one bounded line, the run's
 * model and role, and its usage. It goes only onto `ref`, the registry generation the run acquired, and only while
 * that generation still holds its id: never onto another generation of the same id.
 */
export function recordRunSummary(registry: AgentRegistryApi, ref: AgentRef, progress: AgentProgress): void {
	const firstLine = progress.description?.trim().split(/\r?\n/, 1)[0];
	registry.setHistory(
		ref.id,
		{
			description: (firstLine && oneLineLabel(firstLine, OUTCOME_MAX)) || undefined,
			modelRole: progress.modelRole,
			resolvedModel: progress.resolvedModel,
			// A model the run names without the mark served as requested.
			resolvedModelIsFallback:
				progress.resolvedModel === undefined ? undefined : progress.resolvedModelIsFallback === true,
			metrics: progressMetrics(progress),
		},
		undefined,
		ref,
	);
}
