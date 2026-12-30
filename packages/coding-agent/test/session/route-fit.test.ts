/**
 * Contract: the fit of a run's route takes the candidate's own request —
 * `SessionMaintenance.requestFits` counts the context and the request surface prepared for the
 * candidate, and `fitRoute`'s compaction runs under the candidate's compaction policy, not the
 * policy of the model that still serves. After a compaction commits, the fit asks the host to
 * rebuild the context of the route still serving.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { servingRouteKey } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import {
	type RouteFitRequest,
	SessionMaintenance,
	type SessionMaintenanceHost,
} from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { ConversationEdits } from "@oh-my-pi/pi-coding-agent/session/selection/conversation";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionlessTicket } from "../helpers/send-ticket";

const SERVING_WINDOW = 400_000;

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("the fit of a run's route", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessionManager: SessionManager;
	let maintenance: SessionMaintenance;
	let agent: Agent;
	/** The model that still serves while the candidate is fitted. */
	let serving: Model;
	/** The route a run is about to serve on. */
	let candidate: Model;
	let startActions: string[];
	let rebuilds: number;

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), serving));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", serving));
	}

	function createMaintenance(options: { methodOrder?: CompactionMethod[] } = {}): SessionMaintenance {
		agent = new Agent({
			initialState: { model: serving, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": options.methodOrder ?? ["soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
		});
		const host = {
			agent,
			conversation: new ConversationEdits(agent, () => {}),
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			requestTicket: sessionlessTicket,
			providerSessionState: new Map(),
			requiresVisibleCompaction: undefined,
			buildVisibleCompactionContext: async () =>
				sessionManager.buildSessionContext({ model: serving, allowOpenAiNativeCompactionReplay: false }),
			preferWebsockets: () => undefined,
			model: () => serving,
			thinkingLevel: () => undefined,
			isDisposed: () => false,
			disposeSignal: () => new AbortController().signal,
			isStreaming: () => false,
			isGeneratingHandoff: () => false,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => false,
			queueExperimentalContextNotesReminder: () => {},
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			goalModeState: () => undefined,
			planReferencePath: () => "",
			// The live surface counts nothing, so anything the fit counts came from the request.
			nonMessageTokenSource: () => ({}),
			memoryBackendSession: () => undefined,
			emitSessionEvent: async (event: { type: string; action?: string }) => {
				if (event.type === "auto_compaction_start") startActions.push(event.action ?? "");
			},
			emitNotice: () => {},
			scheduleAgentContinue: () => {},
			scheduleCompactionContinuation: () => false,
			hasDrainableQueuedMessages: () => false,
			persistTurnMessagesForMidRunCompaction: async () => false,
			findLastAssistantMessage: () => undefined,
			disconnectFromAgent: () => {},
			reconnectToAgent: () => {},
			drainStrandedQueuedMessages: () => {},
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			// P6c installs the context the serving route reads; the unit host only counts the call.
			rebuildServingContext: () => {
				rebuilds++;
			},
			persistEvalStateContext: () => {},
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages as never,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			getPromptCacheKeyForModel: () => undefined,
			closeCodexProviderSessionsForHistoryRewrite: () => {},
			resetCodexProviderAfterCompaction: () => {},
			resetPlanReference: () => {},
			syncTodoPhasesFromBranch: () => {},
			resetAdvisorRuntimes: () => {},
			rebaseAfterCompaction: () => {},
			releaseBeforeCut: () => {},
			recordAnchoredHistoryRewrite: () => {},
			getContextBreakdown: () => undefined,
			getContextUsage: () => undefined,
			getContextAnswer: () => undefined,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			applyPendingPrompt: async () => {},
			generateHandoffDocument: async () => undefined,
			removeAssistantMessageFromActiveContext: () => {},
			dropPersistedAssistantTurn: async () => undefined,
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			parseRetryAfterMsFromError: () => undefined,
			setModelTemporary: async () => true,
			selectionRevision: () => 0,
			abort: async () => {},
			abortHandoff: () => {},
			chooseSideRoute: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
				models.find(model => !tried.has(servingRouteKey(model))),
			sideRouteServes: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
				models.some(model => !tried.has(servingRouteKey(model))),
		} as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	function request(overrides: {
		candidate?: Model;
		messages: readonly AgentMessage[];
		systemPrompt?: readonly string[];
	}): RouteFitRequest {
		const route = overrides.candidate ?? candidate;
		return {
			candidate: route,
			context: { messages: overrides.messages },
			view: { model: route, systemPrompt: overrides.systemPrompt ?? [], tools: [] },
		};
	}

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const openai = getBundledModel("openai", "gpt-5");
		const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!openai || !anthropic) throw new Error("Expected the built-in models");
		// The serving model reads images on the wire, the candidate does not: the method order below is
		// usable for one and not the other, so the fit's choice names the policy it read.
		serving = { ...openai, input: ["text", "image"], contextWindow: SERVING_WINDOW };
		candidate = { ...anthropic, input: ["text"], contextWindow: 20_000 };
	});

	beforeEach(() => {
		sessionManager = SessionManager.inMemory();
		startActions = [];
		rebuilds = 0;
		appendSummarizableConversation();
		maintenance = createMaintenance();
		agent.replaceMessages(sessionManager.buildSessionContext({ model: serving }).messages);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("compacts under the candidate's compaction policy, then asks for the serving route's context", async () => {
		// Control: the two models differ in exactly what `snapcompact` eligibility reads.
		expect({ serving: sendsImageInputOnWire(serving), candidate: sendsImageInputOnWire(candidate) }).toEqual({
			serving: true,
			candidate: false,
		});
		const summarizer = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary of the conversation",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance = createMaintenance({ methodOrder: ["snapcompact", "soft"] });
		agent.replaceMessages(sessionManager.buildSessionContext({ model: serving }).messages);
		const installedBefore = agent.state.messages.length;

		const outcome = await maintenance.fitRoute(request({ messages: agent.state.messages }));

		const committed = sessionManager.getEntries().findLast(entry => entry.type === "compaction");
		expect({
			outcome: outcome.kind,
			startActions,
			method: committed?.method,
			rebuilds,
			summarized: summarizer.mock.calls.length,
			installedBefore: installedBefore > 0,
		}).toEqual({
			// `snapcompact` is the serving model's first usable method; the candidate's is `soft`.
			outcome: "compacted",
			startActions: ["context-full"],
			method: "soft",
			rebuilds: 1,
			summarized: 1,
			installedBefore: true,
		});
	});

	it("counts the request's own context and surface, not the installed ones", () => {
		const long = "conversation ".repeat(8_000);
		const heavy = [userMessage(long), assistantMessage("response ".repeat(8_000), serving), userMessage(long)];
		const light = [userMessage("one short question")];
		// The installed context is the heavy one: a fit that reads it refuses the light request.
		agent.replaceMessages(heavy);
		const lightRequestFits = maintenance.requestFits(request({ messages: light }));
		// And the other way round: the installed context is light, the request is heavy.
		agent.replaceMessages(light);
		const heavyRequestFits = maintenance.requestFits(request({ messages: heavy }));
		// The surface comes from the request too: the live source counts nothing (`nonMessageTokenSource`).
		const heavySurfaceFits = maintenance.requestFits(
			request({ messages: light, systemPrompt: ["system ".repeat(20_000)] }),
		);

		expect({ lightRequestFits, heavyRequestFits, heavySurfaceFits }).toEqual({
			lightRequestFits: true,
			heavyRequestFits: false,
			heavySurfaceFits: false,
		});
	});

	it("reports a context the candidate holds as fitting, with no compaction and no rebuild", async () => {
		const summarizer = vi.spyOn(compactionModule, "compact");

		const outcome = await maintenance.fitRoute(request({ messages: [userMessage("one short question")] }));

		expect({ outcome: outcome.kind, startActions, rebuilds, summarized: summarizer.mock.calls.length }).toEqual({
			outcome: "fits",
			startActions: [],
			rebuilds: 0,
			summarized: 0,
		});
	});
});
