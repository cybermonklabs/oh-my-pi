/**
 * Session maintenance compares models as serving routes: the same provider and model id on another API is another
 * route. The history a route reads, its native compaction lane, its window and its payload limits follow the API, so
 * maintenance never takes a turn, a compaction candidate, a failure or a preparation of one route for the other.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { shouldUseOpenAiRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction/openai";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, UserMessage } from "@oh-my-pi/pi-ai";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import type { RefusalWalk } from "@oh-my-pi/pi-ai/refusal-walk";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { servingRouteKey } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import { observePromptCache } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { ConversationEdits } from "@oh-my-pi/pi-coding-agent/session/selection/conversation";
import type { SelectionOutcome, Ticket } from "@oh-my-pi/pi-coding-agent/session/selection/types";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { isTurnOnRoute } from "@oh-my-pi/pi-coding-agent/session/turn-route";
import * as snapcompactModule from "@oh-my-pi/snapcompact";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer as gatewayAnswer,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
} from "../helpers/anthropic-gateway";
import { sessionlessTicket } from "../helpers/send-ticket";

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return { ...model, contextWindow: CONTEXT_WINDOW };
}

/** `model` on another API: a discovery row or a host resolver that serves the same selector elsewhere. */
function onApi(model: Model, api: string, extra: Partial<Model> = {}): Model {
	return { ...model, api, ...extra } as Model;
}

/** `provider/id:api`: which route a request went to. */
function routeOf(model: Model): string {
	return `${model.provider}/${model.id}:${model.api}`;
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/**
 * A reply of `route` as the host records it: on the API its request went out on (`wireModel`: Kimi Code goes out on
 * Anthropic messages under its OpenAI-completions catalog row), stamped with the key of the model it went out as.
 */
function turnOn(
	route: Model,
	options: Partial<Pick<AssistantMessage, "stopReason" | "errorMessage">> & {
		input?: number;
		kimiApiFormat?: SimpleStreamOptions["kimiApiFormat"];
	} = {},
): AssistantMessage {
	const input = options.input ?? 10_000;
	return {
		role: "assistant",
		content: options.stopReason === "error" ? [] : [{ type: "text", text: "reply" }],
		api: wireModel(route, { kimiApiFormat: options.kimiApiFormat }).api,
		provider: route.provider,
		model: route.id,
		promptCacheModelKey: promptCacheModelKey(route, options.kimiApiFormat),
		servingRouteKey: servingRouteKey(route),
		stopReason: options.stopReason ?? "stop",
		...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
		usage: {
			input,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

const summaryOf = async (preparation: compactionModule.CompactionPreparation) => ({
	summary: "summary",
	firstKeptEntryId: preparation.firstKeptEntryId,
	tokensBefore: preparation.tokensBefore,
	details: {},
});

describe("session maintenance compares models by serving route, API included", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessionManager: SessionManager;
	/** The session's model as the host reports it now; a test moves it to switch the session's route. */
	let model: Model;
	let events: { type: string; skipped?: boolean }[];
	let select: Mock<SessionMaintenanceHost["select"]>;
	let runRecoveryCompactionWithRollback: Mock<SessionMaintenanceHost["runRecoveryCompactionWithRollback"]>;
	let dropPersistedAssistantTurn: Mock<SessionMaintenanceHost["dropPersistedAssistantTurn"]>;
	/** The `tried` set of the last route walk, as the host received it. */
	let lastTried: ReadonlySet<string> | undefined;

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage({ ...turnOn(model), content: [{ type: "text", text: "response ".repeat(8_000) }] });
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(turnOn(model));
	}

	function createMaintenance(
		options: {
			methodOrder?: CompactionMethod[];
			experimental?: boolean;
			asyncEnabled?: boolean;
			contextPromotion?: boolean;
			extensionRunner?: ExtensionRunner;
			defaultRole?: string;
			/** The agent's messages. */
			messages?: AgentMessage[];
			/** The provider usage the status count anchors on; none by default. */
			usageTokens?: number;
			/** The Kimi Code API format this session's requests go out in; `auto` (the model's own) by default. */
			kimiApiFormat?: "auto" | "openai" | "anthropic";
			/** The host's commit point ticket (`SessionMaintenanceHost.ticket`); none by default. */
			ticket?: SessionMaintenanceHost["ticket"];
		} = {},
	): SessionMaintenance {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: options.messages ?? [] },
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": options.asyncEnabled ?? true,
			"compaction.methodOrder": options.methodOrder ?? ["soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": options.experimental ?? false,
			"contextPromotion.enabled": options.contextPromotion ?? false,
			...(options.defaultRole ? { modelRoles: { default: options.defaultRole } } : {}),
			...(options.kimiApiFormat ? { "providers.kimiApiFormat": options.kimiApiFormat } : {}),
		});
		// A route walk hands out each model once: a router that passes over the routes it was told were tried never
		// sends one route twice. Keyed by the walk, which is one per summary.
		const handedOut = new WeakMap<RefusalWalk, Set<Model>>();
		const untried = (models: readonly Model[], walk: RefusalWalk): Model[] => {
			let routes = handedOut.get(walk);
			if (!routes) handedOut.set(walk, (routes = new Set()));
			const given = routes;
			return models.filter(candidate => !given.has(candidate));
		};
		const host = {
			agent,
			conversation: new ConversationEdits(agent, () => {}),
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner: options.extensionRunner,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			// Each compaction takes the request builder's ticket when it starts; here the conversation never moves.
			requestTicket: sessionlessTicket,
			providerSessionState: new Map(),
			buildVisibleCompactionContext: async () =>
				sessionManager.buildSessionContext({ model, allowOpenAiNativeCompactionReplay: false }),
			preferWebsockets: () => undefined,
			model: () => model,
			thinkingLevel: () => undefined,
			isDisposed: () => false,
			disposeSignal: () => new AbortController().signal,
			isStreaming: () => false,
			isGeneratingHandoff: () => false,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => true,
			queueExperimentalContextNotesReminder: () => {},
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			goalModeState: () => undefined,
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			memoryBackendSession: () => undefined,
			emitSessionEvent: async (event: { type: string; skipped?: boolean }) => {
				events.push({ type: event.type, skipped: event.skipped });
			},
			emitNotice: () => {},
			scheduleAgentContinue: () => {},
			scheduleCompactionContinuation: () => false,
			persistTurnMessagesForMidRunCompaction: async () => false,
			findLastAssistantMessage: () => undefined,
			disconnectFromAgent: () => {},
			reconnectToAgent: () => {},
			drainStrandedQueuedMessages: () => {},
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			persistEvalStateContext: () => {},
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages as never,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			getPromptCacheKeyForModel: () => undefined,
			retainsAppendOnlyPrefix: () => false,
			closeCodexProviderSessionsForHistoryRewrite: () => {},
			resetCodexProviderAfterCompaction: () => {},
			resetPlanReference: () => {},
			syncTodoPhasesFromBranch: () => {},
			resetAdvisorRuntimes: () => {},
			rebaseAfterCompaction: () => {},
			releaseBeforeCut: () => {},
			recordAnchoredHistoryRewrite: () => {},
			getContextBreakdown: () => undefined,
			getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
				options.usageTokens === undefined
					? undefined
					: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
			getContextAnswer: () => undefined,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			applyPendingPrompt: async () => {},
			generateHandoffDocument: async () => undefined,
			removeAssistantMessageFromActiveContext: () => {},
			retainTerminalFailure: () => {},
			dropPersistedAssistantTurn,
			runRecoveryCompactionWithRollback,
			parseRetryAfterMsFromError: () => undefined,
			select,
			ticket: options.ticket ?? (() => undefined),
			abort: async () => {},
			abortHandoff: () => {},
			chooseSideRoute: async (
				models: readonly Model[],
				_signal: AbortSignal,
				tried: ReadonlySet<string>,
				walk: RefusalWalk,
			) => {
				lastTried = tried;
				const next = untried(models, walk)[0];
				if (next) handedOut.get(walk)?.add(next);
				return next;
			},
			sideRouteServes: async (models: readonly Model[], _signal: AbortSignal, _tried: unknown, walk: RefusalWalk) =>
				untried(models, walk).length > 0,
		} as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("gateway", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	beforeEach(() => {
		model = bundled("openai", "gpt-5");
		sessionManager = SessionManager.inMemory();
		events = [];
		lastTried = undefined;
		select = vi.fn<SessionMaintenanceHost["select"]>(async () => ({
			kind: "committed",
			generation: 1,
			route: { installed: undefined },
			failuresAfterCommit: [],
		}));
		runRecoveryCompactionWithRollback = vi.fn<SessionMaintenanceHost["runRecoveryCompactionWithRollback"]>(
			async () => ({ continuationScheduled: false }),
		);
		dropPersistedAssistantTurn = vi.fn<SessionMaintenanceHost["dropPersistedAssistantTurn"]>(async () => undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	// session-maintenance `canUseLiveProviderNativeCompaction`: an OpenAI Responses payload needs a live model whose
	// API replays it. A gateway that serves Claude on Anthropic messages and GPT on Responses under one provider name
	// would otherwise compact the Claude session through the GPT row's `/responses/compact`, whose payload Claude reads
	// past.
	it("leaves out a same-provider Responses candidate the live model's API cannot replay", async () => {
		const gatewayGpt = onApi(bundled("openai", "gpt-5"), "openai-responses", {
			provider: "gateway",
			remoteCompaction: { enabled: true },
		});
		model = onApi(bundled("anthropic", "claude-sonnet-4-6"), "anthropic-messages", {
			provider: "gateway",
			compactionModel: "gateway/gpt-5",
		});
		appendSummarizableConversation();
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([gatewayGpt]);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(summaryOf);

		await createMaintenance({ methodOrder: ["remote", "soft"] }).compact();

		expect(compactSpy.mock.calls.map(call => routeOf(call[1]))).toEqual([
			"gateway/claude-sonnet-4-6:anthropic-messages",
		]);
	});

	// session-maintenance `#compactExperimentalContext` and `#runExperimentalContextRollover`: the preparation was
	// built for the source route, whose API decides the compaction boundary it reads.
	it("cancels a context rollover when a hook moves the session to the model's route on another API", async () => {
		const responses = model;
		const completions = onApi(responses, "openai-completions");
		appendSummarizableConversation();
		const extensionRunner = {
			hasHandlers: (type: string) => type === "session_before_compact",
			emit: async (event: { type: string }) => {
				if (event.type === "session_before_compact") model = completions;
				return undefined;
			},
		} as unknown as ExtensionRunner;
		await expect(createMaintenance({ experimental: true, extensionRunner }).compact()).rejects.toBeInstanceOf(
			compactionModule.CompactionCancelledError,
		);
		expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);

		model = responses;
		await createMaintenance({ experimental: true, extensionRunner }).runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
		});
		expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		expect(events.findLast(event => event.type === "auto_compaction_end")).toEqual({
			type: "auto_compaction_end",
			skipped: true,
		});
	});

	// session-maintenance `#nativeSpeculationKey`: the native compaction lane follows the API, so a native failure for
	// good on one API says nothing of the same model's lane on another.
	it("keeps native speculation for the model's route on another API after a native failure for good", async () => {
		const messages = bundled("anthropic", "claude-sonnet-4-6");
		const converse = onApi(messages, "bedrock-converse-stream", { remoteCompaction: { enabled: true } });
		model = messages;
		appendSummarizableConversation();
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(
				new compactionModule.NativeCompactionError(
					new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
				),
			);
		const maintenance = createMaintenance({ methodOrder: ["remote", "snapcompact"] });

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion;
		// The failure holds for the route that failed: its speculation is not sent again.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");

		model = converse;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion;
		expect(compactSpy.mock.calls.map(call => routeOf(call[1]))).toEqual([
			"anthropic/claude-sonnet-4-6:anthropic-messages",
			"anthropic/claude-sonnet-4-6:bedrock-converse-stream",
		]);
	});

	// session-maintenance `checkCompaction` `sameModel`: an overflow is evidence about the route that sent the request.
	it("takes an overflow from the model's route on another API for a foreign turn", async () => {
		const completions = onApi(model, "openai-completions");
		const overflow = {
			stopReason: "error",
			errorMessage: "context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		} as const;
		model = completions;
		appendSummarizableConversation();
		const maintenance = createMaintenance();

		await maintenance.checkCompaction(turnOn(bundled("openai", "gpt-5"), overflow));
		expect(runRecoveryCompactionWithRollback).not.toHaveBeenCalled();

		// Control: the same overflow on the session's own route recovers.
		await maintenance.checkCompaction(turnOn(completions, overflow));
		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// turn-route: two catalog rows of one model can send the same wire to one endpoint (Kimi Code's OpenAI row goes out
	// on Anthropic messages, and the same row re-described on `anthropic-messages` goes out the same way), so they
	// share the prompt-cache key. The route key tells them apart: the other row's 413 is not this row's evidence.
	it("takes a 413 from the model's other catalog row on the same wire for a foreign turn", async () => {
		const oldRow = bundled("kimi-code", "k3");
		const newRow = onApi(oldRow, "anthropic-messages");
		const overflow = {
			stopReason: "error",
			errorMessage: "request_too_large: context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		} as const;
		// Precondition: one wire, one endpoint, one prompt-cache key; only the catalog API differs.
		expect(promptCacheModelKey(oldRow, undefined)).toBe(promptCacheModelKey(newRow, undefined));
		expect([oldRow.api, newRow.api]).toEqual(["openai-completions", "anthropic-messages"]);
		model = newRow;
		appendSummarizableConversation();
		const maintenance = createMaintenance();

		await maintenance.checkCompaction(turnOn(oldRow, overflow));
		expect(runRecoveryCompactionWithRollback).not.toHaveBeenCalled();

		// Control: the same 413 on the row the session serves recovers.
		await maintenance.checkCompaction(turnOn(newRow, overflow));
		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// A turn written before the session stamped routes carries neither key, on a wrapper route as anywhere else:
	// provider and model id decide, as they did.
	it("takes an unstamped legacy overflow turn of a wrapper transport for the model's own", async () => {
		model = bundled("kimi-code", "k3");
		appendSummarizableConversation();
		const legacy = turnOn(model, {
			stopReason: "error",
			errorMessage: "context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		});
		legacy.promptCacheModelKey = undefined;
		legacy.servingRouteKey = undefined;

		await createMaintenance().checkCompaction(legacy);

		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// The session stamps a reply with the route its request went out on, and the stamp survives the session file: a
	// resumed process reads the route of every turn it inherits.
	it("stamps a reply with its route and keeps it through a persisted session file", async () => {
		using dir = TempDir.createSync("@pi-route-identity-stamp-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { restore } = mockGatewayFetch(turn => gatewayAnswer(turn));
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const gatewayModel = registry.find("anthropic", "claude-opus-5-5");
		if (!gatewayModel) throw new Error("Expected the gateway's claude-opus-5-5");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: manager,
			authStorage: auth,
			modelRegistry: registry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: gatewayModel,
			toolNames: [],
			contextFiles: [],
			skills: [],
		});
		let file: string | undefined;
		try {
			await session.prompt("first");
			file = manager.getSessionFile();
		} finally {
			await session.dispose();
			auth.close();
			restore();
		}
		if (!file) throw new Error("Expected a persisted session file");

		const reader = await SessionManager.open(file, dir.join("sessions"));
		const read = reader
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []))
			.at(-1);

		expect(read?.servingRouteKey).toBe(servingRouteKey(gatewayModel));
		expect(read?.promptCacheModelKey).toBe(promptCacheModelKey(gatewayModel, undefined));
		expect(read && isTurnOnRoute(read, gatewayModel, undefined)).toBe(true);
		expect(read && isTurnOnRoute(read, onApi(gatewayModel, "openai-completions"), undefined)).toBe(false);
	}, 60_000);

	// Wrapper control for `sameModel`: a turn records the API its request went out on, not the catalog API.
	it("takes an overflow on a wrapper transport's wire API for the model's own turn", async () => {
		const kimi = bundled("kimi-code", "k3");
		const overflow = turnOn(kimi, {
			stopReason: "error",
			errorMessage: "context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		});
		// Precondition: the reply is on Anthropic messages, the model's catalog row on OpenAI completions.
		expect([overflow.api, kimi.api]).toEqual(["anthropic-messages", "openai-completions"]);
		model = kimi;
		appendSummarizableConversation();

		await createMaintenance().checkCompaction(overflow);

		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// The route key names the route whatever format a later request goes out in: a Kimi Code setting moved between the
	// reply and the check leaves the reply on the route that wrote it, so its overflow still recovers.
	it("keeps a wrapper transport's reply its own turn after the session's API format setting moved", async () => {
		const kimi = bundled("kimi-code", "k3");
		// The reply went out under the model's own format; the session now sends Kimi's OpenAI format.
		const overflow = turnOn(kimi, {
			stopReason: "error",
			errorMessage: "context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		});
		expect(promptCacheModelKey(kimi, undefined)).not.toBe(promptCacheModelKey(kimi, "openai"));
		expect(overflow.servingRouteKey).toBe(servingRouteKey(kimi));
		model = kimi;
		appendSummarizableConversation();

		await createMaintenance({ kimiApiFormat: "openai" }).checkCompaction(overflow);

		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// A request the host sent to another base URL answered another route, even under the same selector and API: its
	// 413 is evidence about that endpoint, so this route's next request does not recover from it.
	it("takes an overflow sent to another endpoint of the route for a foreign turn", async () => {
		const gpt = bundled("openai", "gpt-5");
		const proxied = { ...gpt, baseUrl: "https://proxy.example.com/v1" };
		const overflow = {
			stopReason: "error",
			errorMessage: "request_too_large: context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		} as const;
		// Precondition: one route key; only the endpoint in the wire key differs.
		expect(servingRouteKey(proxied)).toBe(servingRouteKey(gpt));
		expect(promptCacheModelKey(proxied, undefined)).not.toBe(promptCacheModelKey(gpt, undefined));
		model = gpt;
		appendSummarizableConversation();
		const maintenance = createMaintenance();

		await maintenance.checkCompaction(turnOn(proxied, overflow));
		expect(runRecoveryCompactionWithRollback).not.toHaveBeenCalled();

		// Control: the same overflow from the endpoint the route sends to recovers.
		await maintenance.checkCompaction(turnOn(gpt, overflow));
		expect(runRecoveryCompactionWithRollback).toHaveBeenCalledTimes(1);
	});

	// session-maintenance `#tryContextPromotion`: a turn on another route says nothing of this route's window.
	it("promotes only for a turn on the session's own route, not the model's route on another API", async () => {
		const completions = onApi(model, "openai-completions", { contextPromotionTarget: "openai/gpt-4.1" });
		model = completions;
		appendSummarizableConversation();
		const maintenance = createMaintenance({ asyncEnabled: false, contextPromotion: true });
		const autoCompaction = vi
			.spyOn(maintenance, "runAutoCompaction")
			.mockResolvedValue({ continuationScheduled: false });

		await maintenance.checkCompaction(turnOn(bundled("openai", "gpt-5"), { input: THRESHOLD + 10_000 }));
		expect(select).not.toHaveBeenCalled();
		expect(autoCompaction).toHaveBeenCalledTimes(1);

		// Control: the same turn on the session's own route promotes.
		await maintenance.checkCompaction(turnOn(completions, { input: THRESHOLD + 10_000 }));
		expect(select.mock.calls.map(call => routeOf(call[0].model as Model))).toEqual([
			"openai/gpt-4.1:openai-responses",
		]);
	});

	// Wrapper control for `#tryContextPromotion`.
	it("promotes for a turn on a wrapper transport's wire API", async () => {
		const kimi = { ...bundled("kimi-code", "k3"), contextPromotionTarget: "openai/gpt-4.1" };
		model = kimi;
		appendSummarizableConversation();
		const maintenance = createMaintenance({ asyncEnabled: false, contextPromotion: true });
		vi.spyOn(maintenance, "runAutoCompaction").mockResolvedValue({ continuationScheduled: false });

		await maintenance.checkCompaction(turnOn(kimi, { input: THRESHOLD + 10_000 }));

		expect(select.mock.calls.map(call => routeOf(call[0].model as Model))).toEqual([
			"openai/gpt-4.1:openai-responses",
		]);
	});

	// session-maintenance `#promoteContextModel` (INFRA-3570 R3.7): the promotion is a decided choice. It takes its
	// ticket before it reads the target's credential, so a selection that commits during that read is the later choice:
	// the promotion's own selection answers superseded and writes nothing.
	it("a context promotion decided before a newer selection writes nothing", async () => {
		const completions = onApi(model, "openai-completions", { contextPromotionTarget: "openai/gpt-4.1" });
		const newer = bundled("anthropic", "claude-sonnet-4-5");
		model = completions;
		appendSummarizableConversation();
		// The host's commit point, as `SessionCommitPoint` answers: a ticket holds the selection generation it was taken
		// at; a selection whose basis is an older generation is superseded and writes nothing; a commit moves the
		// generation, the session's model and its journal.
		let generation = 0;
		const tickets = new WeakMap<object, number>();
		const ticket = (): Ticket => {
			const taken = {};
			tickets.set(taken, generation);
			return taken as Ticket;
		};
		const commit = (to: Model, role: string) => {
			generation++;
			model = to;
			sessionManager.appendModelChange(`${to.provider}/${to.id}`, role);
		};
		select.mockImplementation(async intent => {
			if (intent.basis !== undefined && tickets.get(intent.basis) !== generation) return { kind: "superseded" };
			commit(intent.model as Model, intent.recordRole ?? "default");
			return { kind: "committed", generation, route: { installed: model }, failuresAfterCommit: [] };
		});
		// A newer explicit selection commits while the promotion reads its target's credential.
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		let landed = false;
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (target, ...rest) => {
			if (!landed && target.id === "gpt-4.1") {
				landed = true;
				commit(newer, "default");
			}
			return getApiKey(target, ...rest);
		});
		const maintenance = createMaintenance({ asyncEnabled: false, contextPromotion: true, ticket });
		vi.spyOn(maintenance, "runAutoCompaction").mockResolvedValue({ continuationScheduled: false });
		const modelChanges = () =>
			sessionManager
				.getEntries()
				.flatMap(entry => (entry.type === "model_change" ? [`${entry.model} ${entry.role ?? ""}`] : []));

		await maintenance.checkCompaction(turnOn(completions, { input: THRESHOLD + 10_000 }));

		expect({
			landed,
			promotions: await Promise.all(
				select.mock.calls.map(async ([intent], index) => ({
					route: routeOf(intent.model as Model),
					outcome: (await (select.mock.results[index]?.value as Promise<SelectionOutcome> | undefined))?.kind,
				})),
			),
			model: routeOf(model),
			generation,
			modelChanges: modelChanges(),
		}).toEqual({
			landed: true,
			promotions: [{ route: "openai/gpt-4.1:openai-responses", outcome: "superseded" }],
			model: routeOf(newer),
			generation: 1,
			modelChanges: ["anthropic/claude-sonnet-4-5 default"],
		});
	});

	// session-maintenance `resolveContextPromotionTarget`: a configured target naming this model's own selector is a
	// row of its own, with its own window, when the catalog serves it on another API. Only the route the session
	// already serves is no promotion.
	it("promotes to the configured larger-window row of the same model on another API", async () => {
		const serving = { ...bundled("openai", "gpt-5"), contextPromotionTarget: "openai/gpt-5" };
		const larger = onApi(serving, "openai-completions", { contextWindow: 400_000 });
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([larger]);
		model = serving;
		const maintenance = createMaintenance({ contextPromotion: true });

		const target = await maintenance.resolveContextPromotionTarget(serving, CONTEXT_WINDOW);
		expect(target && routeOf(target)).toBe("openai/gpt-5:openai-completions");

		// Control: the route the session serves is no promotion, whatever window the catalog row claims.
		const sameRoute = { ...serving, contextWindow: 400_000 };
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([sameRoute]);
		expect(await maintenance.resolveContextPromotionTarget(serving, CONTEXT_WINDOW)).toBeUndefined();
	});

	// session-maintenance's post-promotion overflow path drops the failed turn and retries, because the session is
	// already on the failed model's promotion target. Another API of that target's name is another route, and the
	// run is not on the promoted model, so the turn must stay.
	it("keeps a pre-promotion overflow turn when the session serves another API of the promotion target", async () => {
		const failed = { ...bundled("openai", "gpt-5"), contextPromotionTarget: "openai/gpt-4.1" };
		const promoted = { ...bundled("openai", "gpt-4.1"), contextWindow: 1_000_000 };
		const overflow = turnOn(failed, {
			stopReason: "error",
			errorMessage: "context_length_exceeded",
			input: CONTEXT_WINDOW + 50_000,
		});
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === failed.provider && id === failed.id ? failed : undefined,
		);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([promoted]);
		const promotionRun = async (serving: Model) => {
			model = serving;
			appendSummarizableConversation();
			const maintenance = createMaintenance({ asyncEnabled: false, contextPromotion: true });
			vi.spyOn(maintenance, "runAutoCompaction").mockResolvedValue({ continuationScheduled: false });
			return maintenance.checkCompaction(overflow);
		};

		await promotionRun(onApi(promoted, "openai-completions"));
		expect(dropPersistedAssistantTurn).not.toHaveBeenCalled();

		// Control: on the promoted route itself, the dead turn is dropped and the run continues.
		const result = await promotionRun(promoted);
		expect(dropPersistedAssistantTurn).toHaveBeenCalledTimes(1);
		expect(result).toEqual({ continuationScheduled: true });
	});

	// session-maintenance `contextFitsModel` `usageDescribesModel`: the provider usage judges the active model when
	// its own route produced it. Kimi Code's reply is on Anthropic messages, its catalog row on OpenAI completions.
	it("judges a wrapper transport's model by the usage its own route reported", () => {
		const kimi = bundled("kimi-code", "k3");
		model = kimi;
		const usageTokens = CONTEXT_WINDOW - 1_000;
		const fits = (anchor: AssistantMessage) =>
			createMaintenance({ messages: [userMessage("Question?"), anchor], usageTokens }).contextFitsModel(kimi);

		// The provider counted nearly the whole window; the local count of these two short messages is small.
		expect(fits(turnOn(kimi))).toBe(false);
		// Control: a reply of the same model's row on another API is another route, so the local count decides.
		expect(fits(turnOn(onApi(kimi, "anthropic-messages")))).toBe(true);
	});

	// The usage a reply reports priced the request it answered. After a Kimi Code format change the next request goes
	// out on another wire, with another encoding of the same history, so the old figure does not size it.
	it("prices a context by a reply's usage only while the session sends the same Kimi Code format", () => {
		const kimi = bundled("kimi-code", "k3");
		model = kimi;
		const usageTokens = CONTEXT_WINDOW - 1_000;
		const fitsUnderOpenAiFormat = (anchor: AssistantMessage) =>
			createMaintenance({
				messages: [userMessage("Question?"), anchor],
				usageTokens,
				kimiApiFormat: "openai",
			}).contextFitsModel(kimi);

		// The reply went out in the model's own (Anthropic) format; the session now sends Kimi's OpenAI format.
		expect(fitsUnderOpenAiFormat(turnOn(kimi))).toBe(true);
		// Control: a reply in the format the session sends still carries the figure.
		expect(fitsUnderOpenAiFormat(turnOn(kimi, { kimiApiFormat: "openai" }))).toBe(false);
	});

	// A reply from another endpoint of the route priced another server's request.
	it("prices a context by a reply's usage only when the reply came from the route's endpoint", () => {
		const gpt = bundled("openai", "gpt-5");
		const proxied = { ...gpt, baseUrl: "https://proxy.example.com/v1" };
		model = gpt;
		const usageTokens = CONTEXT_WINDOW - 1_000;
		const fits = (anchor: AssistantMessage) =>
			createMaintenance({ messages: [userMessage("Question?"), anchor], usageTokens }).contextFitsModel(gpt);

		expect(fits(turnOn(proxied))).toBe(true);
		// Control: the route's own endpoint carries the figure.
		expect(fits(turnOn(gpt))).toBe(false);
	});

	// A pre-stamp anchor carries no key: provider and model id alone would take a turn of another API of the model
	// for this route's, and the usage of a request this route never sent would judge its context.
	it("ignores a pre-stamp anchor produced on another API of the model", () => {
		const gpt = bundled("openai", "gpt-5");
		model = gpt;
		const legacyOn = (api: string): AssistantMessage => ({
			...turnOn(gpt),
			api,
			promptCacheModelKey: undefined,
			servingRouteKey: undefined,
		});
		const usageTokens = CONTEXT_WINDOW - 1_000;
		const fits = (anchor: AssistantMessage) =>
			createMaintenance({ messages: [userMessage("Question?"), anchor], usageTokens }).contextFitsModel(gpt);

		// Control: an unstamped anchor of the model's own API still carries this route's usage.
		expect(fits(legacyOn(gpt.api))).toBe(false);
		expect(fits(legacyOn("openai-completions"))).toBe(true);
	});

	// session-maintenance `resolveCompactionModelCandidates` dedup: a configured compaction model resolves to the
	// catalog row of the session's selector on another API; a filter that rejects that row must not drop the route
	// the session serves.
	it("keeps the serving route when the filter rejects its selector's catalog row on another API", () => {
		const serving = { ...model, compactionModel: "openai/gpt-5" };
		const row = onApi(model, "openai-completions");

		const candidates = createMaintenance().resolveCompactionModelCandidates(
			serving,
			[row],
			candidate => candidate.api === "openai-responses",
		);

		expect(candidates.map(routeOf)).toEqual(["openai/gpt-5:openai-responses"]);
	});

	// session-maintenance `resolveCompactionModelCandidates` largest-context scan: it adds another model. The serving
	// model's row on another API shares its credentials, cooldown and refusal family, so it is no fallback for it.
	// The default role names another model here, so only the scan could list the row.
	it("adds another model as the largest-context fallback, not the serving model's row on another API", () => {
		const row = onApi(model, "openai-completions", { contextWindow: 2_000_000 });
		const other = { ...bundled("openai", "gpt-4.1"), contextWindow: 1_000_000 };
		const configured = bundled("openai", "gpt-4o");

		const candidates = createMaintenance({ defaultRole: "openai/gpt-4o" }).resolveCompactionModelCandidates(model, [
			row,
			other,
			configured,
		]);

		expect(candidates.map(routeOf)).toEqual([
			"openai/gpt-5:openai-responses",
			"openai/gpt-4o:openai-responses",
			"openai/gpt-4.1:openai-responses",
		]);
	});

	// session-maintenance `triedRoutes` of the manual walk (`#compactWithFallbackModel`) and of the automatic one
	// (`runAutoCompaction`): a failure on one API leaves the model's route on another API untried.
	for (const path of ["manual", "automatic"] as const) {
		it(`keeps the model's route on another API untried after a summary route fails on one API (${path})`, async () => {
			const serving = { ...model, compactionModel: "openai/gpt-5" };
			const row = onApi(model, "openai-completions");
			model = serving;
			appendSummarizableConversation();
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([row]);
			// The catalog row's chat completions endpoint refuses the key; the serving route's Responses endpoint
			// takes it.
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, candidate) => {
				if (candidate.api === "openai-completions") {
					throw Object.assign(new Error("401 invalid api key"), { status: 401 });
				}
				return summaryOf(preparation);
			});
			const maintenance = createMaintenance();

			if (path === "manual") await maintenance.compact();
			else await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD });

			expect(compactSpy.mock.calls.map(call => routeOf(call[1]))).toEqual([
				"openai/gpt-5:openai-completions",
				"openai/gpt-5:openai-responses",
			]);
			expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
			// The walk told its router both routes were tried: one key per route, not one per selector.
			expect(lastTried?.size).toBe(2);
		});
	}

	// packages/agent compaction/openai.ts `shouldUseOpenAiRemoteCompaction`: `/responses/compact` takes and returns
	// Responses items. An OpenAI model on chat completions would store a payload its own API cannot replay.
	it("sends OpenAI remote compaction only on a Responses-family lane", () => {
		const gpt = bundled("openai", "gpt-5");
		expect(shouldUseOpenAiRemoteCompaction(onApi(gpt, "openai-completions"))).toBe(false);
		expect(shouldUseOpenAiRemoteCompaction(onApi(gpt, "anthropic-messages"))).toBe(false);
		// Controls: the model's own Responses API, and a `remoteCompaction.api` override, keep the lane.
		expect(shouldUseOpenAiRemoteCompaction(gpt)).toBe(true);
		expect(
			shouldUseOpenAiRemoteCompaction(
				onApi(gpt, "openai-completions", { remoteCompaction: { api: "openai-responses" } }),
			),
		).toBe(true);
	});
});

// agent-session `requiresSpeculativeRecovery`: a running post-turn handoff speculation absorbs a `length` stop or a
// context overflow only of the route it was started for; a stop on another route of the model goes on without it.
describe("AgentSession awaits a speculative handoff only for a stop on the serving route", () => {
	const AWAITS = "await-speculative-compaction";
	const GOES_ON = "speculative-handoff-running";
	const sessions: AgentSession[] = [];
	let authStorage: AuthStorage;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("kimi-code", "test-key");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	/**
	 * The route `agent_end` takes for a `length` stop recorded on `replyRoute` while a speculative handoff the session
	 * on `serving` started is still running.
	 */
	async function routeForLengthStop(serving: Model, replyRoute: Model): Promise<string | undefined> {
		const routes: string[] = [];
		vi.spyOn(logger, "debug").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			if (message === "agent_end maintenance routing") routes.push(String(fields?.route));
		});
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: serving, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.asyncEnabled": true,
				"compaction.autoContinue": true,
				"compaction.methodOrder": ["handoff"],
				"compaction.thresholdTokens": 150_000,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			}),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: {
				initialize: () => {},
				onError: () => {},
				hasHandlers: () => false,
				emit: async () => undefined,
				emitBeforeAgentStart: async () => undefined,
				emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
				sends: new ExtensionSendQueue(),
			} as never,
		});
		sessions.push(session);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		const handoffStarted = Promise.withResolvers<void>();
		const handoffResult = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			handoffStarted.resolve();
			return handoffResult.promise;
		});

		// A turn inside the speculation band starts the handoff in the background.
		const trigger = turnOn(serving, { input: 143_000 });
		sessionManager.appendMessage(trigger);
		session.agent.emitExternalEvent({ type: "message_end", message: trigger });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [trigger] });
		await handoffStarted.promise;
		expect(session.compactionSpeculation).toBe("running");
		await session.waitForIdle();

		const lengthStop: AssistantMessage = {
			...turnOn(replyRoute, { input: 150_000 }),
			content: [{ type: "thinking", thinking: "unfinished reasoning" }],
			stopReason: "length",
			timestamp: trigger.timestamp + 1,
		};
		sessionManager.appendMessage(lengthStop);
		session.agent.emitExternalEvent({ type: "message_end", message: lengthStop });
		await scheduler.yield();
		session.agent.emitExternalEvent({ type: "agent_end", messages: [lengthStop] });
		for (let turn = 0; turn < 500 && !routes.some(route => route === AWAITS || route === GOES_ON); turn++) {
			await scheduler.yield();
		}
		handoffResult.resolve("speculative handoff");
		await session.waitForIdle();
		return routes.find(route => route === AWAITS || route === GOES_ON);
	}

	const claude = { ...bundled("anthropic", "claude-sonnet-4-5"), contextWindow: 200_000, maxTokens: 64_000 };

	it("goes on without the handoff for a length stop on the model's route on another API", async () => {
		expect(await routeForLengthStop(claude, onApi(claude, "openai-completions"))).toBe(GOES_ON);
	});

	it("awaits the handoff for a length stop on the serving route (control)", async () => {
		expect(await routeForLengthStop(claude, claude)).toBe(AWAITS);
	});

	// A turn records the API its request went out on: Kimi Code's reply is on Anthropic messages.
	it("awaits the handoff for a length stop on a wrapper transport's wire API (wrapper control)", async () => {
		const kimi = { ...bundled("kimi-code", "k3"), contextWindow: 200_000, maxTokens: 64_000 };
		expect(turnOn(kimi).api).toBe("anthropic-messages");
		expect(await routeForLengthStop(kimi, kimi)).toBe(AWAITS);
	});
});

// prompt-cache-observation `reportedTtlMs`: the lifetime a provider named belongs to the entry its request wrote, so
// it carries to a later reply only while that reply read or wrote the same entry — the same wire at the same endpoint.
describe("the prompt cache lifetime a reply inherits belongs to the entry its own request read", () => {
	const model = bundled("anthropic", "claude-sonnet-4-6");
	const proxied = { ...model, baseUrl: "https://proxy.example.com/v1" };

	/** A cached reply of `route`; `reportsHourTtl` adds the provider's one-hour cache-write split. */
	function cachedReply(route: Model, reportsHourTtl: boolean): AssistantMessage {
		const reply = turnOn(route);
		return {
			...reply,
			usage: {
				...reply.usage,
				cacheRead: 1_000,
				...(reportsHourTtl ? { cttl: { ephemeral1h: 1_000 } } : {}),
			},
		};
	}

	/** What a branch of the two replies says the second reply's entry lives for. */
	function inheritedTtlMs(second: Model): number | undefined {
		const manager = SessionManager.inMemory();
		manager.appendMessage(userMessage("First."));
		manager.appendMessage(cachedReply(model, true));
		manager.appendMessage(userMessage("Second."));
		manager.appendMessage(cachedReply(second, false));
		return observePromptCache(manager.getBranch())?.reportedTtlMs;
	}

	it("does not carry a lifetime across a reply from another endpoint of the route", () => {
		// Precondition: one route key and one API; only the endpoint in the wire key differs.
		expect(servingRouteKey(proxied)).toBe(servingRouteKey(model));
		expect(promptCacheModelKey(proxied, undefined)).not.toBe(promptCacheModelKey(model, undefined));

		expect(inheritedTtlMs(proxied)).toBeUndefined();
	});

	it("carries the lifetime to a later reply of the same endpoint (control)", () => {
		expect(inheritedTtlMs(model)).toBe(3_600_000);
	});
});
