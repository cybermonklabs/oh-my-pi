/**
 * A `SessionMaintenance` over a session manager the tests write directly, with a host that answers every member a
 * compaction, a speculative run, an overflow recovery or a rollover reads, and does nothing else.
 */
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/**
 * A `SessionMaintenance` over `sessionManager` on `model`, its host every member the speculative run and an overflow
 * recovery's checks read, and `members`; its compaction settings `overrides` over a soft summary at half the window
 * that keeps the newest 2,000 tokens and continues nothing.
 */
export function maintenanceOver(
	sessionManager: SessionManager,
	model: Model,
	modelRegistry: ModelRegistry,
	members: Partial<SessionMaintenanceHost> = {},
	overrides: Record<string, unknown> = {},
): SessionMaintenance {
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const settings = Settings.isolated({
		"compaction.enabled": true,
		"compaction.asyncEnabled": true,
		"compaction.methodOrder": ["soft"],
		"compaction.thresholdPercent": 50,
		"compaction.keepRecentTokens": 2000,
		"compaction.autoContinue": false,
		...overrides,
	});
	const host = {
		agent,
		sessionManager,
		settings,
		modelRegistry,
		extensionRunner: undefined,
		providerSessionState: new Map(),
		preferWebsockets: () => undefined,
		model: () => model,
		thinkingLevel: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isGeneratingHandoff: () => false,
		promptGeneration: () => 0,
		hasExperimentalContextRolloverTools: () => false,
		sessionId: () => sessionManager.getSessionId(),
		messages: () => agent.state.messages,
		goalModeState: () => undefined,
		nonMessageTokenSource: () => ({}),
		memoryBackendSession: () => undefined,
		emitSessionEvent: async () => {},
		emitNotice: () => {},
		convertToLlmForSideRequest: (messages: AgentMessage[]) => messages as never,
		buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
		obfuscateTextForProvider: (text: string | undefined) => text,
		obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
		getPromptCacheKeyForModel: () => undefined,
		chooseSideRoute: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
			models.find(candidate => !tried.has(formatModelStringWithRouting(candidate))),
		sideRouteServes: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
			models.some(candidate => !tried.has(formatModelStringWithRouting(candidate))),
		removeAssistantMessageFromActiveContext: () => {},
		retainTerminalFailure: () => {},
		dropPersistedAssistantTurn: async () => undefined,
		scheduleAgentContinue: () => {},
		scheduleCompactionContinuation: () => false,
		hasDrainableQueuedMessages: () => false,
		getContextBreakdown: () => undefined,
		getContextUsage: () => undefined,
		findLastAssistantMessage: () => undefined,
		persistEvalStateContext: () => {},
		buildDisplaySessionContext: () => sessionManager.buildSessionContext({ model }),
		replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
		rebaseAfterCompaction: () => {},
		releaseBeforeCut: () => {},
		resetPlanReference: () => {},
		resetAdvisorRuntimes: () => {},
		syncTodoPhasesFromBranch: () => {},
		closeCodexProviderSessionsForHistoryRewrite: () => {},
		resetCodexProviderAfterCompaction: () => {},
		queueExperimentalContextNotesReminder: () => {},
		...members,
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}
