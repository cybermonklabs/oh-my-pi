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
		hasQueuedSteering: () => false,
		waitForRunEnd: async () => {},
		waitForTurnObservations: async () => {},
		abort: async () => {},
		dispose: async () => {},
		setIrcWakeTurnObserver: () => {},
		isIrcRecordWithdrawn: () => false,
		holdIrcWakes: () => () => {},
		ownContinuations: () => () => {},
		isParentIrcSteer: () => false,
		parentIrcSteerAddress: () => undefined,
		isAdvisorActive: () => false,
		subscribeRunState: () => () => {},
		addDisposer: () => {},
		setProjectMoveScope: () => {},
		getWorkPoolYieldItems: () => [],
		settings: Settings.isolated(),
	} satisfies Partial<AgentSession>;
}
