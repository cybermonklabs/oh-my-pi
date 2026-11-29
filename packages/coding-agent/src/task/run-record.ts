import { progressMetrics } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { type AgentProgress, oneLineLabel } from "@oh-my-pi/pi-tui/tools/task";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { ToolSession } from "../tools";

/** Characters of the spawn's description a run's record keeps. */
const OUTCOME_MAX = 200;

/**
 * The main session whose subagent tree a spawn from `session` joins (`ExecutorOptions.rootSessionId`): the main
 * session passes its own id; a subagent session passes the root it was spawned under, or none when it holds none.
 */
export function spawnRootSessionId(
	session: Pick<ToolSession, "taskDepth" | "getSessionId" | "getRootSessionId">,
): string | undefined {
	if ((session.taskDepth ?? 0) > 0) return session.getRootSessionId?.();
	return session.getSessionId?.() ?? undefined;
}

/**
 * Keep on the agent's registry record what its observer row showed of the run that just ended, for when the row
 * leaves at park: the spawn's description cut to its first line (never the task text), one bounded line, the run's
 * model and role, and its usage.
 */
export function recordRunSummary(registry: AgentRegistryApi, id: string, progress: AgentProgress): void {
	const firstLine = progress.description?.trim().split(/\r?\n/, 1)[0];
	registry.setHistory(id, {
		description: (firstLine && oneLineLabel(firstLine, OUTCOME_MAX)) || undefined,
		modelRole: progress.modelRole,
		resolvedModel: progress.resolvedModel,
		// A model the run names without the mark served as requested.
		resolvedModelIsFallback:
			progress.resolvedModel === undefined ? undefined : progress.resolvedModelIsFallback === true,
		metrics: progressMetrics(progress),
	});
}
