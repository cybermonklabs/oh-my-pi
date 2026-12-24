import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession, CallerTaskFollower } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TaskRun } from "@oh-my-pi/pi-coding-agent/session/task-run";

/**
 * A fake session's {@link AgentSession.followCallerTasks}: a fake runs one task at a time, so the caller's task result
 * is the fake's own last assistant message.
 */
export function fakeCallerTasks(lastAssistant: () => AssistantMessage | undefined): CallerTaskFollower {
	return {
		get result() {
			return { outcome: lastAssistant(), routeStop: undefined };
		},
		// A fake runs one task at a time: every reply is that task's.
		owns: () => true,
		stop: () => {},
	};
}

/** Spread first in a session fake; keep state and behavior overrides on the fake itself. */
export function createSessionDefaults() {
	return {
		applyPendingPrompt: async (_reason: string) => {},
		setActiveToolsByName: async (_toolNames: string[]) => {},
		getMountedXdevToolNames: () => [],
		waitForIdle: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getToolByName: () => undefined,
		getLastAssistantMessage: (): AssistantMessage | undefined => undefined,
		// Reads the fake's `getLastAssistantMessage` override, since the fake spreads these defaults first.
		followCallerTasks(this: { getLastAssistantMessage(): AssistantMessage | undefined }): CallerTaskFollower {
			return fakeCallerTasks(() => this.getLastAssistantMessage());
		},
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

/** The task members of a hand-built `TurnRecoveryHost`: one task, and no reply the host received for it. */
export function singleTaskHost() {
	const task = new TaskRun(1, "prompt");
	return { currentTask: () => task, runTask: () => task, receiptOf: () => undefined };
}
