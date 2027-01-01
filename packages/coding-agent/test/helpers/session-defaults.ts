import type { AsyncJob, AsyncJobFilter } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Spread first in a session fake; keep state and behavior overrides on the fake itself. */
export function createSessionDefaults() {
	return {
		setActiveToolsByName: async (_toolNames: string[]) => {},
		getMountedToolCommandNames: () => [],
		discoverStartupSkillPaths: async () => {},
		waitForIdle: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getToolByName: () => undefined,
		getLastAssistantMessage: () => undefined,
		isRunActive: false,
		wakeSources: undefined,
		// The awaited reads a subagent worker's session makes, answered at once from the fake's own surface, as a
		// session on main answers them.
		readWakeSources(this: Pick<AgentSession, "wakeSources">) {
			return this.wakeSources;
		},
		readRunningJobs(this: Partial<Pick<AgentSession, "getAsyncJobSnapshot">>): AsyncJob[] {
			// The fake's snapshot rows stand in for the manager's running rows.
			const rows: unknown = this.getAsyncJobSnapshot?.()?.running ?? [];
			return rows as AsyncJob[];
		},
		readJobs(this: Partial<Pick<AgentSession, "asyncJobManager">>, filter?: AsyncJobFilter) {
			return this.asyncJobManager?.getAllJobs(filter) ?? [];
		},
		hasQueuedSteering: () => false,
		waitForRunEnd: async () => {},
		waitForTurnObservations: async () => {},
		abort: async () => {},
		dispose: async () => {},
		setIrcWakeTurnObserver: () => {},
		holdIrcWakes: () => () => {},
		ownContinuations: () => () => {},
		isParentIrcSteer: () => false,
		isAdvisorActive: () => false,
		subscribeRunState: () => () => {},
		addDisposer: () => {},
		setProjectMoveScope: () => {},
		getWorkPoolYieldItems: () => [],
		settings: Settings.isolated(),
	} satisfies Partial<AgentSession>;
}
