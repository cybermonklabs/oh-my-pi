import type { AgentProgress } from "@oh-my-pi/pi-tui/tools/task";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { ToolSession } from "../tools";

/** The main session whose subagent tree a spawn from `session` joins (`ExecutorOptions.rootSessionId`). */
export function spawnRootSessionId(
	_session: Pick<ToolSession, "taskDepth" | "getSessionId" | "getRootSessionId">,
): string | undefined {
	return undefined;
}

/** Keep on the agent's registry record what its observer row showed of the run that just ended. */
export function recordRunSummary(_registry: AgentRegistryApi, _id: string, _progress: AgentProgress): void {}
