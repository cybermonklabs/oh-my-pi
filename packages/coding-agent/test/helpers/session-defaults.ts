import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionTurnOwner } from "@oh-my-pi/pi-coding-agent/session/turn-ownership";

/**
 * Spread first in a session fake; keep state and behavior overrides on the fake itself.
 *
 * `turns` issues turn ownership as the real session does, so a fake answers `liveTurnOwner`
 * rather than leaving every run to read every turn. Pass the tracker to mint an observed turn's
 * owner, or to bind a prompt's run the way `AgentSession.prompt` binds `runToken`.
 */
export function createSessionDefaults(turns: SessionTurnOwner = new SessionTurnOwner(() => false)) {
	return {
		liveTurnOwner: () => turns.live(),
		ownsTurn: (token: object) => turns.owns(token),
		holdTurnContinuations: (token: object, awaitingTurn?: () => boolean) =>
			turns.holdContinuations(token, awaitingTurn),
		bindTurnOwner: (records: readonly AgentMessage[], token?: object) => turns.bind(records, token),
		applyPendingPrompt: async (_reason: string) => {},
		setActiveToolsByName: async (_toolNames: string[]) => {},
		getMountedXdevToolNames: () => [],
		waitForIdle: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getToolByName: () => undefined,
		getLastAssistantMessage: () => undefined,
		hasPendingAsyncWork: () => false,
		abort: async () => {},
		dispose: async () => {},
		setIrcWakeTurnObserver: () => {},
		holdIrcWakes: () => () => {},
		isParentIrcSteer: () => false,
		isAdvisorActive: () => false,
		subscribeRunState: () => () => {},
		addDisposer: () => {},
	} satisfies Partial<AgentSession>;
}
