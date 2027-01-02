import { asGlobalFetch } from "./helpers/fetch-mock";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, type AgentMessage, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { observeSocketOpensForTesting } from "@oh-my-pi/pi-ai/providers/responses-websocket-connection";
import { streamSimple, streamSimpleWithPolicy } from "@oh-my-pi/pi-ai/stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CompactionMethod,
	HandoffTimeoutError,
	resolveSpeculationMethod,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SPECULATION_LEAD_MIN_TOKENS } from "@oh-my-pi/pi-coding-agent/session/speculation-lead";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { fetchWithRetry, logger, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompactModule from "@oh-my-pi/snapcompact";

import {
	cfgCompaction,
	cfgCompactionAsyncEnabled,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionRemoteEndpoint,
	cfgCompactionThresholdPercent,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

/** A side stream that has ended with `message`: it yields its `done` event, as a real stream does. */
function finishedStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message });
	return stream;
}

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;
const LENGTH_FAILURE = () =>
	new compactionModule.NativeCompactionError(
		new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
	);
// The Anthropic Messages provider loop already retried this pre-response closure before compact() reported it.
const RETRIED_TRANSPORT_FAILURE = () =>
	new compactionModule.NativeCompactionError(
		new Error(
			"Anthropic compaction failed: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
		),
		true,
	);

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

describe("async speculative compaction", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let defaultModel: Model;
	let sessionManager: SessionManager;
	let maintenance: SessionMaintenance;
	let maintenanceSettings: Settings;
	let agent: Agent;
	let events: string[];

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), model));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", model));
	}

	type HostOptions = {
		asyncEnabled?: boolean;
		methodOrder?: CompactionMethod[];
		experimental?: boolean;
		recoveryTools?: boolean;
	} & Partial<
		Pick<
			SessionMaintenanceHost,
			| "obfuscatePreparationForProvider"
			| "convertToLlmForSideRequest"
			| "persistTurnMessagesForMidRunCompaction"
			| "generateHandoffDocument"
			| "extensionRunner"
			| "nonMessageTokenSource"
			| "shake"
			| "routeReaders"
			| "emitSessionEvent"
			| "buildLiveProviderContext"
			| "sideStreamFn"
			| "guardedSideStreamFn"
			| "heldFallback"
			| "modelRegistry"
			| "emitNotice"
			| "imageDescriptionModel"
			| "prepareImageDescriptions"
		>
	>;

	function createMaintenance({
		asyncEnabled = true,
		methodOrder = ["soft"],
		experimental = false,
		recoveryTools = true,
		...overrides
	}: HostOptions = {}): SessionMaintenance {
		agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		maintenanceSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": asyncEnabled,
			"compaction.methodOrder": methodOrder,
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": experimental,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager,
			settings: maintenanceSettings,
			modelRegistry,
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			guardedSideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the guarded side stream");
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => recoveryTools,
			queueExperimentalContextNotesReminder: () => events.push("notes-reminder"),
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async (event: { type: string }) => void events.push(event.type),
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			...overrides,
		};
		// Every other host callback is a no-op returning undefined.
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	/** Spies `compact`; call `n` returns `summary n` plus `extra(n)`, after awaiting `before`. */
	function stubCompact(
		extra: (call: number) => Partial<compactionModule.CompactionResult> = () => ({}),
		before?: () => Promise<void>,
	) {
		let call = 0;
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			const n = ++call;
			await before?.();
			return {
				summary: `summary ${n}`,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
				...extra(n),
			};
		});
	}

	function stubSnapcompact() {
		return vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
	}

	/** Holds the stubbed summarizer until `release()`. */
	function gate() {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		return {
			started: started.promise,
			release: () => released.resolve(),
			hold: async () => {
				started.resolve();
				await released.promise;
			},
		};
	}

	function useModel(provider: string, id: string, methodOrder: CompactionMethod[] = ["remote"]): void {
		const bundled = getBundledModel(provider, id);
		if (!bundled) throw new Error(`Expected built-in ${provider}/${id}`);
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime(provider, "test-key");
		maintenance = createMaintenance({ methodOrder });
	}

	async function waitForState(state: "idle" | "running" | "armed"): Promise<void> {
		for (let microtask = 0; microtask < 100 && maintenance.speculationState !== state; microtask++) {
			await Promise.resolve();
		}
		if (maintenance.speculationState !== state) throw new Error(`Speculation did not become ${state}`);
	}

	async function arm(): Promise<void> {
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
	}

	const defer = (tokens: number) => maintenance.deferThresholdCompactionToSpeculation(tokens, CONTEXT_WINDOW);
	const runThreshold = (triggerContextTokens = THRESHOLD, pendingContextTokens?: number) =>
		maintenance.runAutoCompaction("threshold", false, { triggerContextTokens, pendingContextTokens });
	const compactions = () => sessionManager.getEntries().filter(entry => entry.type === "compaction");
	const lastCompaction = () => compactions().at(-1);
	const rewindLastReply = () => {
		const branch = sessionManager.getBranch();
		sessionManager.branch(branch[branch.length - 2].id);
	};

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		defaultModel = { ...bundled, contextWindow: CONTEXT_WINDOW };
	});

	beforeEach(() => {
		model = defaultModel;
		sessionManager = SessionManager.inMemory();
		events = [];
		appendSummarizableConversation();
		maintenance = createMaintenance();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("projects the compacted context of a session holding an entry with the projection's id", async () => {
		using dir = TempDir.createSync("@omp-projection-review-");
		const file = dir.join("case.jsonl");
		const now = Date.now();
		const timestamp = new Date(now).toISOString();
		const collision = "leaf:compaction-tokens-projection";
		const previous = sessionManager;
		await Bun.write(
			file,
			[
				{ ...sessionManager.getHeader(), id: crypto.randomUUID(), cwd: dir.path() },
				{ type: "message", id: "root", parentId: null, timestamp, message: userMessage("first ".repeat(8000)) },
				{
					type: "compaction",
					id: collision,
					parentId: "root",
					timestamp,
					summary: "old summary",
					firstKeptEntryId: "",
					tokensBefore: 20_000,
				},
				{
					type: "message",
					id: "middle",
					parentId: collision,
					timestamp,
					message: assistantMessage("answer ".repeat(8000), model),
				},
				{ type: "message", id: "next", parentId: "middle", timestamp, message: userMessage("next ".repeat(8000)) },
				{
					type: "message",
					id: "leaf",
					parentId: "next",
					timestamp,
					message: assistantMessage("final answer", model),
				},
			]
				.map(record => JSON.stringify(record))
				.join("\n") + "\n",
		);
		sessionManager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(sessionManager.getBranch().map(entry => entry.id)).toEqual([
				"root",
				collision,
				"middle",
				"next",
				"leaf",
			]);
			maintenance = createMaintenance();
			const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "review summary",
				firstKeptEntryId: "next",
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));
			await maintenance.compact();
			expect(summarize).toHaveBeenCalledTimes(1);
			const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
			if (entry?.type !== "compaction") throw new Error("No compaction committed");
			expect(entry.firstKeptEntryId).toBe("next");
			const actual = agent.tokenizer.countMessages(convertToLlm(agent.state.messages), {
				excludeEncryptedReasoning: true,
			});
			expect(entry.tokensAfter).toBe(actual);
		} finally {
			await sessionManager.close();
			sessionManager = previous;
		}
	});

	it("projects only the summary when the pending compaction's parent is an empty id", async () => {
		const prefix = sessionManager.getBranch();
		const kept = prefix.findLast(entry => entry.type === "message" && entry.message.role === "user");
		if (!kept) throw new Error("Expected a kept user message");
		const previousLeaf = sessionManager.getLeafId();
		sessionManager.ingestReplicatedEntry({
			type: "thinking_level_change",
			id: "",
			parentId: previousLeaf,
			timestamp: new Date(1).toISOString(),
			thinkingLevel: "off",
		});
		expect(sessionManager.getBranch().map(entry => entry.id)).toEqual([...prefix.map(entry => entry.id), ""]);
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "review summary",
			firstKeptEntryId: kept.id,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		await maintenance.compact();
		expect(summarize).toHaveBeenCalledTimes(1);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("No compaction committed");
		// The walk from the compaction stops at its empty parent id: the compacted context is the summary alone.
		expect(entry.parentId).toBe("");
		const walkedTokens = agent.tokenizer.countMessages(convertToLlm(buildSessionContext([entry]).messages), {
			excludeEncryptedReasoning: true,
		});
		expect(entry.tokensAfter).toBe(walkedTokens);
	});

	it("reminds only near threshold once per experimental window, including the first and reset windows", async () => {
		maintenance = createMaintenance({ experimental: true });
		const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const reminders = () => events.filter(event => event === "notes-reminder").length;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(0);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		maintenance.resetForNewPrompt();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 1, CONTEXT_WINDOW);
		expect(reminders()).toBe(1);
		expect(maintenance.speculationState).toBe("idle");

		await runThreshold();
		expect(lastCompaction()?.details).toEqual({ kind: "experimental-context-rollover", version: 1 });
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(2);
		sessionManager.appendResetBoundary();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(reminders()).toBe(3);
		expect(network).not.toHaveBeenCalled();
	});

	it.each([
		{ cache: "never", phase: "pre_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "never", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "turn-end", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		{ cache: "turn-end", phase: "pre_turn", methods: ["handoff", "soft"], handoff: true },
		{ cache: "always", phase: "mid_turn", methods: ["handoff", "soft"], handoff: true },
		// The live session is warm between turns only.
		{ cache: "never", session: "live", phase: "pre_turn", methods: ["handoff", "soft"], handoff: true },
		{ cache: "never", session: "live", phase: "mid_turn", methods: ["handoff", "soft"], handoff: false },
		// Compacting cold beats not compacting at all.
		{ cache: "never", phase: "pre_turn", methods: ["handoff"], handoff: true },
	] as Array<{
		cache: Model["sideTurnCache"];
		session?: Model["handoffSession"];
		phase: "pre_turn" | "mid_turn";
		methods: CompactionMethod[];
		handoff: boolean;
	}>)(
		"threshold compaction with side-turn-cache $cache, handoff-session $session at $phase over $methods runs handoff: $handoff",
		async ({ cache, session, phase, methods, handoff }) => {
			model = { ...defaultModel, sideTurnCache: cache, handoffSession: session };
			const generateHandoffDocument = vi.fn<SessionMaintenanceHost["generateHandoffDocument"]>(
				async () => "## Goal\nContinue",
			);
			const compactSpy = stubCompact();
			maintenance = createMaintenance({ asyncEnabled: false, methodOrder: methods, generateHandoffDocument });
			await maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: THRESHOLD, phase });
			expect(generateHandoffDocument).toHaveBeenCalledTimes(handoff ? 1 : 0);
			if (handoff) expect(generateHandoffDocument.mock.calls[0]![1].betweenTurns).toBe(phase === "pre_turn");
			expect(compactSpy).toHaveBeenCalledTimes(handoff ? 0 : 1);
			expect(compactions()).toHaveLength(1);
		},
	);

	const interceptingExtension = {
		hasHandlers: (event: string) => event === "session_before_compact",
		emit: async () => undefined,
	} as unknown as SessionMaintenanceHost["extensionRunner"];
	const prepared = { thresholdPercent: 50, speculationPercent: (SPECULATION_BAND_START / CONTEXT_WINDOW) * 100 };
	const blocking = { thresholdPercent: 50, speculationPercent: null };
	it.each<{ when: string; options: HostOptions; textOnly?: boolean; expected: object | null }>([
		{ when: "a summary is prepared", options: {}, expected: prepared },
		{ when: "background preparation is off", options: { asyncEnabled: false }, expected: blocking },
		{
			when: "an extension intercepts compaction",
			options: { extensionRunner: interceptingExtension },
			expected: blocking,
		},
		{ when: "rollover needs no method", options: { experimental: true, methodOrder: [] }, expected: blocking },
		{
			when: "the only method needs images on a text-only model",
			options: { methodOrder: ["snapcompact"] },
			textOnly: true,
			expected: null,
		},
		{
			when: "fixed context overfills the threshold",
			options: { nonMessageTokenSource: () => ({ systemPrompt: ["word ".repeat(CONTEXT_WINDOW)] }) },
			expected: null,
		},
	])("reports the boundaries a threshold pass acts on when $when", async ({ options, textOnly, expected }) => {
		if (textOnly) model = { ...defaultModel, input: ["text"] };
		stubCompact();
		maintenance = createMaintenance(options);
		expect(maintenance.compactionBoundaries).toEqual(expected as never);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		if (expected) expect(maintenance.speculationState !== "idle").toBe(expected === prepared);
		await runThreshold();
		expect(compactions()).toHaveLength(expected ? 1 : 0);
	});

	it("keeps legacy speculation when experimental recovery tools are unavailable", async () => {
		maintenance = createMaintenance({ experimental: true, recoveryTools: false });
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("notes-reminder");
	});

	it("does not call the summarizer below the speculative band, then arms inside it", async () => {
		const compactSpy = stubCompact();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("does not recall unused memory while arming native Codex compaction", async () => {
		useModel("openai-codex", "gpt-5.6-sol");
		cfgMemoryBackend.override(maintenanceSettings, "hindsight");
		const recallSpy = vi.spyOn(hindsightBackend, "preCompactionContext").mockResolvedValue("fresh memory");
		stubCompact(() => ({
			preserveData: { openaiRemoteCompaction: { provider: model.provider, replacementHistory: [] } },
		}));
		await arm();
		expect(recallSpy).not.toHaveBeenCalled();
	});

	it("applies an Anthropic snapshot after append-only growth without dropping its tail or new turns", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const held = gate();
		const compactSpy = stubCompact(
			() => ({
				preserveData: {
					anthropicCompaction: { provider: "anthropic", content: "summary 1", signature: "snapshot-signature" },
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
		// Growth beyond the recovery band does not change the signed snapshot.
		const added = [
			userMessage(`post-snapshot request ${"growth ".repeat(45_000)}`),
			assistantMessage("post-snapshot reply", model),
		];
		for (const message of added) sessionManager.appendMessage(message);
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(lastCompaction()?.providerReplayThroughEntryId).toBe(snapshotLeafId);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		const rebuilt = sessionManager.buildSessionContext().messages;
		for (const messages of [agent.state.messages, rebuilt]) {
			expect(messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user", "assistant"]);
			expect(messages[0]).toMatchObject({ providerPayload: { signature: "snapshot-signature" } });
			expect(messages.slice(-2)).toEqual(added);
		}
	});

	it("invalidates an Anthropic snapshot when its prefix is rewound", async () => {
		useModel("anthropic", "claude-sonnet-4-6");
		const compactSpy = stubCompact(n => ({
			preserveData: {
				anthropicCompaction: { provider: "anthropic", content: `summary ${n}`, signature: `signature ${n}` },
			},
		}));
		await arm();
		rewindLastReply();
		sessionManager.appendMessage(assistantMessage("rewritten prefix", model));
		sessionManager.appendMessage(userMessage("new suffix"));

		await runThreshold();
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("preserves an in-flight native interval through the next compaction", async () => {
		useModel("openai", "gpt-5");
		const held = gate();
		stubCompact(
			() => ({
				preserveData: {
					openaiRemoteCompaction: {
						version: "v2",
						provider: model.provider,
						replacementHistory: [{ type: "compaction_summary", summary: "snapshot" }],
						usedTokens: 1_000,
					},
				},
			}),
			held.hold,
		);
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await held.started;
		sessionManager.appendMessage(userMessage("post-snapshot request"));
		sessionManager.appendMessage({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-after-snapshot", name: "read", arguments: { path: "src/index.ts" } }],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-after-snapshot",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMessage("post-snapshot follow-up"));
		held.release();
		await waitForState("armed");

		await runThreshold();
		expect(agent.state.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
		expect(agent.state.messages[1]).toMatchObject({ content: [{ type: "text", text: "post-snapshot request" }] });

		const prepare = () => {
			const preparation = compactionModule.prepareCompaction(
				sessionManager.getBranch(),
				{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
				model,
				agent.tokenizer,
			);
			if (!preparation) throw new Error("Expected a compactable branch");
			const all = [
				...preparation.messagesToSummarize,
				...preparation.turnPrefixMessages,
				...preparation.recentMessages,
			];
			return { preparation, all };
		};
		const replayedInterval = agent.state.messages.slice(1);
		// The journal still ends at the compaction record, but the payload does
		// not cover the user/tool exchange appended after its snapshot.
		const next = prepare();
		expect(next.all).toEqual(replayedInterval);
		expect(next.preparation.recentMessages.map(message => message.role)).toEqual(["user"]);

		const afterCommit = userMessage("request after native commit");
		sessionManager.appendMessage(afterCommit);
		const later = prepare();
		expect(later.all).toEqual([...replayedInterval, afterCommit]);
		expect(later.preparation.previousPreserveData).toEqual(next.preparation.previousPreserveData);

		sessionManager.appendResetBoundary();
		const fresh = [userMessage("fresh history after clear"), userMessage("fresh retained request")];
		for (const message of fresh) sessionManager.appendMessage(message);
		const cleared = prepare();
		expect(cleared.preparation.previousPreserveData).toBeUndefined();
		expect(cleared.all).toEqual(fresh);
	});

	it("routes speculative compaction through the session secret boundary", async () => {
		model = { ...getBundledModel("openai", "gpt-5")!, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({
			methodOrder: ["remote"],
			obfuscatePreparationForProvider: preparation => ({ ...preparation, previousSummary: "MARKED PREVIOUS" }),
			convertToLlmForSideRequest: messages =>
				messages.map(message =>
					"content" in message && typeof message.content === "string"
						? { ...message, content: `MARKED:${message.content}` }
						: message,
				) as never,
		});
		const compactSpy = stubCompact();
		await arm();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		const [capturedPreparation, , , , , capturedOptions] = compactSpy.mock.calls[0] ?? [];
		expect(capturedPreparation?.previousSummary).toBe("MARKED PREVIOUS");
		const converted = capturedOptions?.convertToLlm?.([{ role: "user", content: "probe", timestamp: 1 }]);
		expect(converted?.[0]).toMatchObject({ role: "user", content: "MARKED:probe" });
	});

	it("discards stale remote speculation when visible native replacement history exceeds recovery headroom", async () => {
		useModel("openai", "gpt-5");
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-state" };
		const retainedNativeMessage = {
			role: "user",
			content: [{ type: "input_text", text: "native-history-token ".repeat(45_000) }],
		};
		const compactSpy = stubCompact(n =>
			n === 1
				? {
						preserveData: {
							openaiRemoteCompaction: {
								provider: model.provider,
								replacementHistory: [retainedNativeMessage, nativeCompactionItem],
								compactionItem: nativeCompactionItem,
							},
						},
					}
				: {},
		);
		await arm();
		sessionManager.appendMessage(userMessage("post-snapshot request"));

		await runThreshold(THRESHOLD + 1_000);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it("keeps a shrinking native compaction even when its opaque ciphertext is large", async () => {
		model = { ...getBundledModel("openai", "gpt-5")!, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote"] });
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-native-state ".repeat(50_000) };
		stubCompact(() => ({
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [nativeCompactionItem],
					compactionItem: nativeCompactionItem,
				},
			},
		}));

		await runThreshold();
		expect(lastCompaction()?.method).toBe("remote");
		expect(lastCompaction()?.tokensAfter).toBeLessThan(THRESHOLD);
		expect(agent.state.messages[0]).toMatchObject({
			role: "compactionSummary",
			providerPayload: { type: "openaiResponsesHistory", items: [nativeCompactionItem] },
		});
	});

	it("does not use cleared native history to accept an expanding post-clear summary", async () => {
		sessionManager.appendCompaction("old native summary", undefined, "", THRESHOLD, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [
						{ role: "user", content: [{ type: "input_text", text: "cleared history ".repeat(40_000) }] },
					],
				},
			},
		});
		sessionManager.appendResetBoundary();
		const freshUser = userMessage("fresh conversation ".repeat(400));
		sessionManager.appendMessage(freshUser);
		sessionManager.appendMessage(assistantMessage("fresh response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		stubCompact(() => ({ summary: "expanding summary ".repeat(4_000) }));

		const result = await runThreshold();
		expect(result.automaticContinuationBlocked).toBe(true);
		expect(compactions()).toHaveLength(1);
		expect(agent.state.messages[0]).toEqual(freshUser);
	});

	/** A short conversation ending in `last`. */
	function appendShortConversation(last: AssistantMessage): AssistantMessage {
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMessage("earlier request ".repeat(400)));
		sessionManager.appendMessage(assistantMessage("earlier response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		sessionManager.appendMessage(last);
		return last;
	}

	it("neither speculates nor compacts again once compaction could not get under the ceiling", async () => {
		const boundary = assistantMessage("tool boundary", model);
		boundary.usage = { ...boundary.usage, input: THRESHOLD + 1_000, output: 0, totalTokens: THRESHOLD + 1_000 };
		appendShortConversation(boundary);
		maintenance = createMaintenance({
			asyncEnabled: false,
			persistTurnMessagesForMidRunCompaction: async () => true,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const activeMessages = agent.state.messages;
		const compactSpy = stubCompact(() => ({ summary: "expanding summary ".repeat(20_000) }));
		const context = { message: boundary, toolResults: [], willContinue: true };
		const midRun = async () => {
			await maintenance.maintainContextMidRun(activeMessages, undefined, context);
			await maintenance.speculationCompletion();
		};

		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		cfgCompactionAsyncEnabled.override(maintenanceSettings, true);
		// A new cut point does not lift the stop either.
		const nextRequest = userMessage("new request opens a cut point");
		sessionManager.appendMessage(nextRequest);
		activeMessages.push(nextRequest);
		await midRun();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactions()).toHaveLength(0);
	});

	/** An assistant turn whose reported usage puts the context at `tokens`. */
	function boundaryAt(tokens: number): AssistantMessage {
		const boundary = assistantMessage("tool boundary", model);
		boundary.usage = { ...boundary.usage, input: tokens, output: 0, totalTokens: tokens };
		return boundary;
	}

	/** A shake that frees a little, as a long session's does between requests: never enough to get under the ceiling. */
	const shakeFreeingALittle = () =>
		vi.fn(async () => ({ mode: "elide" as const, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 500 }));

	/**
	 * A session whose every summary grows the context and whose shake frees too little: a dead end. With a
	 * `window`, the model has that window and the default trigger; otherwise a 50% trigger on the default model.
	 */
	function deadEndSession(
		overrides: Partial<Pick<SessionMaintenanceHost, "shake">> & { barrier?: () => void; window?: number } = {},
	) {
		const { window } = overrides;
		if (window) model = { ...model, contextWindow: window };
		const trigger = window
			? compactionModule.resolveThresholdTokens(window, compactionModule.DEFAULT_COMPACTION_SETTINGS)
			: THRESHOLD;
		const first = boundaryAt(trigger + 1_000);
		appendShortConversation(first);
		maintenance = createMaintenance({
			asyncEnabled: false,
			methodOrder: ["soft", "shake"],
			persistTurnMessagesForMidRunCompaction: async () => {
				overrides.barrier?.();
				return true;
			},
			shake: overrides.shake ?? shakeFreeingALittle(),
		});
		if (window) cfgCompactionThresholdPercent.override(maintenanceSettings, -1);
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const activeMessages = agent.state.messages;
		const compactSpy = stubCompact(() => ({ summary: "expanding summary ".repeat(20_000) }));
		const midRun = (message: AssistantMessage) =>
			maintenance.maintainContextMidRun(activeMessages, undefined, { message, toolResults: [], willContinue: true });
		const turnAt = (tokens: number) => {
			const next = boundaryAt(tokens);
			sessionManager.appendMessage(next);
			activeMessages.push(next);
			return midRun(next);
		};
		return { first: () => midRun(first), turnAt, compactSpy, trigger };
	}

	it("tries every method again once the context has grown well past a failed pass", async () => {
		const session = deadEndSession();
		await session.first();
		expect(session.compactSpy).toHaveBeenCalledTimes(1);
		// Some growth is not enough: the same methods would fail the same way.
		await session.turnAt(THRESHOLD + 5_000);
		expect(session.compactSpy).toHaveBeenCalledTimes(1);
		// A quarter of the ceiling past the failed pass, the summary gets another try.
		await session.turnAt(THRESHOLD + 1_000 + THRESHOLD / 4 + 1_000);
		expect(session.compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ window: 200_000, quarterPastWindow: true },
		{ window: 400_000, quarterPastWindow: true },
		{ window: 1_000_000, quarterPastWindow: false },
	])("tries again before a $window-token window at the default trigger", async ({ window, quarterPastWindow }) => {
		const session = deadEndSession({ window });
		await session.first();
		expect(session.compactSpy).toHaveBeenCalledTimes(1);
		// Whether a quarter of the trigger past the failure lies beyond the window; the retry comes before it either way.
		expect(session.trigger + 1_000 + session.trigger / 4 > window).toBe(quarterPastWindow);
		await session.turnAt(session.trigger + 5_000);
		expect(session.compactSpy).toHaveBeenCalledTimes(1);
		await session.turnAt(window - 10_000);
		expect(session.compactSpy).toHaveBeenCalledTimes(2);
	});

	it("tries a pass that failed at the window again once per minimum lead, not at every step", async () => {
		let barriers = 0;
		const shake = shakeFreeingALittle();
		const window = 200_000;
		const session = deadEndSession({ window, barrier: () => barriers++, shake });
		await session.first();
		await session.turnAt(window - 10_000);
		// The second retry lands just under the window and fails there too: a dead end at 199,000.
		const deadEnd = window - 1_000;
		await session.turnAt(deadEnd);
		expect(session.compactSpy).toHaveBeenCalledTimes(3);
		// The context goes on past the window in steps of 500, as a provider that cuts the input short lets it.
		const retriedAt: number[] = [];
		const end = deadEnd + 3 * (SPECULATION_LEAD_MIN_TOKENS + 500);
		for (let tokens = deadEnd + 500; tokens <= end; tokens += 500) {
			const before = [session.compactSpy.mock.calls.length, barriers, shake.mock.calls.length];
			await session.turnAt(tokens);
			const after = [session.compactSpy.mock.calls.length, barriers, shake.mock.calls.length];
			// A step that retries nothing neither waits for the store nor shakes.
			if (after[0] > before[0]) retriedAt.push(tokens);
			else expect(after).toEqual(before);
		}
		expect(retriedAt).toHaveLength(3);
		const gaps = retriedAt.map((tokens, i) => tokens - (i === 0 ? deadEnd : retriedAt[i - 1]!));
		for (const gap of gaps) {
			expect(gap).toBeGreaterThanOrEqual(SPECULATION_LEAD_MIN_TOKENS);
			expect(gap).toBeLessThan(SPECULATION_LEAD_MIN_TOKENS + 500);
		}
	});

	it("neither waits for the store nor trims before each request after a dead end", async () => {
		let barriers = 0;
		const shake = shakeFreeingALittle();
		const session = deadEndSession({ barrier: () => barriers++, shake });
		await session.first();
		const [barriersAtDeadEnd, shakesAtDeadEnd] = [barriers, shake.mock.calls.length];
		expect(shakesAtDeadEnd).toBeGreaterThan(0);
		for (let turn = 1; turn <= 5; turn++) await session.turnAt(THRESHOLD + 1_000 + turn * 1_000);
		expect(barriers - barriersAtDeadEnd).toBe(0);
		expect(shake.mock.calls.length - shakesAtDeadEnd).toBe(0);
		expect(session.compactSpy).toHaveBeenCalledTimes(1);
	});

	/** A short conversation ending in a tool call whose result has not arrived. */
	function appendPendingToolCall(): AssistantMessage {
		return appendShortConversation({
			...assistantMessage("", model),
			content: [{ type: "toolCall", id: "call-1", name: "wait", arguments: {} }],
			stopReason: "toolUse",
		});
	}

	it("uses the live post-rescue token count and the persisted count after a reload", async () => {
		const kept = () => maintenance.bridgeCompactionEstimate(80_000)?.keptTokens;
		using dir = TempDir.createSync("bridge-estimate-");
		sessionManager = SessionManager.create(dir.path(), dir.path());
		try {
			maintenance = createMaintenance({ methodOrder: ["handoff"] });
			const root = sessionManager.appendMessage(userMessage("retained"));
			sessionManager.appendCompaction("summary", undefined, root, THRESHOLD, { tokensAfter: 4_000 });
			await sessionManager.ensureOnDisk();
			expect(kept()).toBe(4_000);
			const entry = sessionManager.getLeafEntry();
			if (entry?.type !== "compaction") throw new Error("Expected a compaction");
			entry.tokensAfter = 2_000;
			await sessionManager.rewriteEntries();
			expect(kept()).toBe(2_000);
			entry.tokensAfter = 1_000;
			expect(kept()).toBe(1_000);
			await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
			expect(kept()).toBe(2_000);
		} finally {
			await sessionManager.close();
		}
	});

	it("bridges a pending tool call from what preceded it and commits at the tool's turn end below the threshold", async () => {
		const pending = appendPendingToolCall();
		let handoffMessages: readonly AgentMessage[] | undefined;
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			persistTurnMessagesForMidRunCompaction: async () => true,
			generateHandoffDocument: async (_instructions, options) => {
				handoffMessages = options.messages;
				return "## Goal\nFinish once the tool returns.\n";
			},
		});
		// The live loop holds the call while its tool runs.
		agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
		expect(maintenance.bridgeCompactionEstimate(80_000)).toEqual({ summaryTokens: 5_000, keptTokens: 5_001 });

		expect(await maintenance.startBridgeCompaction()).toBe("armed");
		// The call's result has not arrived: the summarized request is the one the cache holds.
		expect(handoffMessages?.map(message => message.role)).toEqual(["user", "assistant", "user"]);

		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "wait",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: Date.now(),
		};
		sessionManager.appendMessage(result);
		agent.state.messages.push(result);
		await maintenance.maintainContextMidRun(agent.state.messages, undefined, {
			message: pending,
			toolResults: [result],
			willContinue: true,
		});

		expect(compactions()).toHaveLength(1);
		const roles = sessionManager.buildSessionContext().messages.map(message => message.role);
		expect(roles[0]).toBe("compactionSummary");
		expect(roles.slice(-2)).toEqual(["assistant", "toolResult"]);
	});

	it("reports whether a failed bridge reached the provider, and offers none without a bridge-capable method", async () => {
		const pending = appendPendingToolCall();
		for (const billed of [false, true]) {
			maintenance = createMaintenance({
				methodOrder: ["handoff"],
				generateHandoffDocument: async (_instructions, options) => {
					if (billed) options.onAttempt?.(assistantMessage("", model));
					return undefined;
				},
			});
			agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
			expect(maintenance.bridgeCompactionEstimate(80_000)).toBeDefined();
			expect(await maintenance.startBridgeCompaction()).toBe(billed ? "failed-accepted" : "failed-unaccepted");
			// The unusable handoff is not offered to the next long tool call.
			expect(maintenance.bridgeCompactionEstimate(80_000)).toBeUndefined();
		}

		// Soft summaries read nothing from the prompt cache; compaction hooks keep exact blocking semantics.
		expect(createMaintenance({ methodOrder: ["soft"] }).bridgeCompactionEstimate(80_000)).toBeUndefined();
		const hooked = createMaintenance({
			methodOrder: ["handoff"],
			extensionRunner: { hasHandlers: (event: string) => event === "session_before_compact" } as never,
		});
		expect(hooked.bridgeCompactionEstimate(80_000)).toBeUndefined();
	});

	describe("a remote result made before a route that cannot read it joined the session's routes", () => {
		const claude = getBundledModel("anthropic", "claude-opus-5-5") as Model;
		/** Claude's environment keys: the rows below set Claude's auth with a runtime key alone. */
		const CLAUDE_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY"];
		const savedEnv = new Map<string, string | undefined>();
		/** The routes a run of the session may go to: the OpenAI model, and Claude while it has auth. */
		const routeReaders = () => (modelRegistry.hasConfiguredAuth(claude) ? [model, claude] : [model]);
		const joinClaude = () => authStorage.keys.setRuntime("anthropic", "test-key");
		const remotePayload = (): Partial<compactionModule.CompactionResult> => ({
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [{ type: "compaction", encrypted_content: "opaque-state" }],
					compactionItem: { type: "compaction", encrypted_content: "opaque-state" },
				},
			},
		});
		/** Per summary request, whether it asked for the provider-native method. */
		const remoteRequests = (spy: Mock<typeof compactionModule.compact>) =>
			spy.mock.calls.map(([preparation]) => preparation.settings.remoteEnabled === true);
		/** An `emitSessionEvent` that records each event and runs `atStart` as an automatic compaction starts. */
		const onStart =
			(atStart: () => void) =>
			async (event: { type: string }): Promise<void> => {
				events.push(event.type);
				if (event.type === "auto_compaction_start") atStart();
			};
		/** compact() as the module exports it, before a row spies on it. */
		const realCompact = compactionModule.compact;
		const softAnswer = (preparation: compactionModule.CompactionPreparation): compactionModule.CompactionResult => ({
			summary: "soft summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		});
		/** A `buildLiveProviderContext` that holds each build until `release()`; `building` settles as one starts. */
		function heldContextBuild() {
			const building = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			return {
				building: building.promise,
				release: () => released.resolve(),
				build: async (summarized: AgentMessage[], retained: AgentMessage[]): Promise<Context> => {
					building.resolve();
					await released.promise;
					return { systemPrompt: ["Test"], messages: convertToLlm([...summarized, ...retained]), tools: [] };
				},
			};
		}

		/**
		 * The token sentinel of a guarded request. `wrap(policy)` is the policy its side transport gets: each admission
		 * is counted (`checks`, and `refused` when it throws) and, once it lets the request go, mints one token, which
		 * lapses at the next microtask. `check` is an HTTP attempt hook of a request with no policy, counted the same way.
		 * `spend` is the primitive (the fetch): it spends a live token, or counts a send no admission let go in its own
		 * step.
		 */
		function tokenSentinel() {
			const counts = { checks: 0, refused: 0, unchecked: 0 };
			let tokens = 0;
			const mint = () => {
				tokens++;
				queueMicrotask(() => {
					tokens = 0;
				});
			};
			return {
				counts,
				wrap: (policy: SendPolicy, atCheck: () => void = () => {}): SendPolicy => ({
					admit: () => {
						atCheck();
						counts.checks++;
						try {
							policy.admit();
						} catch (error) {
							counts.refused++;
							throw error;
						}
						mint();
					},
					admitCredential: () => policy.admitCredential(),
					refuse: error => policy.refuse(error),
					refusal: () => policy.refusal(),
				}),
				check: () => {
					counts.checks++;
					mint();
				},
				spend: () => {
					if (tokens > 0) tokens--;
					else counts.unchecked++;
				},
			};
		}

		beforeEach(() => {
			for (const name of CLAUDE_ENV) {
				savedEnv.set(name, process.env[name]);
				delete process.env[name];
			}
			authStorage.keys.removeRuntime("anthropic");
			model = { ...getBundledModel("openai", "gpt-5")!, contextWindow: CONTEXT_WINDOW };
			authStorage.keys.setRuntime("openai", "test-key");
			expect(routeReaders()).toEqual([model]);
		});

		afterEach(() => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			for (const [name, value] of savedEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			savedEnv.clear();
		});

		it("a threshold pass discards an armed remote result and summarizes with soft", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			const compactSpy = stubCompact(call => (call === 1 ? remotePayload() : {}));
			await arm();
			expect(remoteRequests(compactSpy)).toEqual([true]);
			joinClaude();
			await runThreshold();
			expect(remoteRequests(compactSpy)).toEqual([true, false]);
			expect(lastCompaction()).toMatchObject({ summary: "summary 2" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		it("control: with every route able to read it, a threshold pass commits the armed remote result", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			const compactSpy = stubCompact(remotePayload);
			await arm();
			await runThreshold();
			expect(remoteRequests(compactSpy)).toEqual([true]);
			expect(lastCompaction()).toMatchObject({ summary: "summary 1", method: "remote" });
		});

		// The claim checks the routes before the start event, whose listeners run before the commit.
		it("a threshold pass does not commit an armed remote result when the route joins as the pass starts", async () => {
			maintenance = createMaintenance({
				methodOrder: ["remote", "soft"],
				routeReaders,
				emitSessionEvent: onStart(joinClaude),
			});
			stubCompact(call => (call === 1 ? remotePayload() : {}));
			await arm();
			await runThreshold();
			expect(compactions()).toHaveLength(1);
			expect(lastCompaction()).toMatchObject({ summary: "summary 2" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		it("a remote speculation sends no request when the route joins while the compaction hooks run", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			const compactSpy = stubCompact(remotePayload);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			// The run chose remote and waits on the compaction hooks.
			expect(maintenance.speculationState).toBe("running");
			joinClaude();
			await maintenance.speculationCompletion();
			expect(compactSpy).not.toHaveBeenCalled();
			expect(maintenance.speculationState).toBe("idle");
		});

		it("control: with every route able to read it, the remote speculation sends its request and arms", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			const compactSpy = stubCompact(remotePayload);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			expect(maintenance.speculationState).toBe("running");
			await maintenance.speculationCompletion();
			expect(remoteRequests(compactSpy)).toEqual([true]);
			expect(maintenance.speculationState).toBe("armed");
		});

		// The run checks the routes after the hooks; its request is then built (the live context, a key, image
		// descriptions) before it goes out.
		it("a remote speculation sends no request when the route joins while it is built, nor fails the method", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			let joinWhileBuilding = true;
			const sent: boolean[] = [];
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
					if (joinWhileBuilding) joinClaude();
					// A transport asks the dispatch hold, then the send check as the request goes out, and compact()
					// reports a native request that did not go out as a native failure.
					try {
						await options?.beforeDispatch?.();
						options?.attempt?.policy.admit();
					} catch (error) {
						throw new compactionModule.NativeCompactionError(error);
					}
					sent.push(preparation.settings.remoteEnabled === true);
					return { ...softAnswer(preparation), ...remotePayload() };
				});
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(sent).toEqual([]);
			expect(maintenance.speculationState).toBe("idle");
			// The refusal failed no method for the cycle: with Claude gone, the next run is remote again.
			joinWhileBuilding = false;
			authStorage.keys.removeRuntime("anthropic");
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(sent).toEqual([true]);
			expect(maintenance.speculationState).toBe("armed");
		});

		/**
		 * Bridges a pending tool call with remote, then runs the tool's turn end; `persist` runs as the turn persists,
		 * and `atStart` as the compaction that commits the bridge starts.
		 */
		async function bridgeThenTurnEnd(persist: () => void, atStart: () => void = () => {}) {
			const pending = appendPendingToolCall();
			maintenance = createMaintenance({
				methodOrder: ["remote", "soft"],
				routeReaders,
				persistTurnMessagesForMidRunCompaction: async () => {
					persist();
					return true;
				},
				emitSessionEvent: onStart(atStart),
			});
			agent.replaceMessages([...sessionManager.buildSessionContext().messages, pending]);
			const compactSpy = stubCompact(remotePayload);
			expect(await maintenance.startBridgeCompaction()).toBe("armed");
			expect(remoteRequests(compactSpy)).toEqual([true]);
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "wait",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: Date.now(),
			};
			sessionManager.appendMessage(result);
			agent.state.messages.push(result);
			await maintenance.maintainContextMidRun(agent.state.messages, undefined, {
				message: pending,
				toolResults: [result],
				willContinue: true,
			});
			return compactSpy;
		}

		it("a remote bridge result is not committed when the route joins while the turn persists", async () => {
			const compactSpy = await bridgeThenTurnEnd(joinClaude);
			expect(remoteRequests(compactSpy)).toEqual([true]);
			// The pass drops the bridge before it starts a compaction; the commit check is not needed.
			expect(events).not.toContain("auto_compaction_start");
			expect(compactions()).toHaveLength(0);
		});

		it("a remote bridge result is not committed when the route joins as its compaction starts", async () => {
			const compactSpy = await bridgeThenTurnEnd(() => {}, joinClaude);
			expect(remoteRequests(compactSpy)).toEqual([true]);
			// The pass claimed the bridge and started: the commit refused it.
			expect(events).toContain("auto_compaction_start");
			expect(compactions()).toHaveLength(0);
		});

		it("control: with every route able to read it, the remote bridge result is committed", async () => {
			await bridgeThenTurnEnd(() => {});
			expect(compactions()).toHaveLength(1);
			expect(lastCompaction()).toMatchObject({ method: "remote" });
		});

		it("control: a remote bridge result every route reads commits after the configured order drops remote", async () => {
			await bridgeThenTurnEnd(() => cfgCompactionMethodOrder.override(maintenanceSettings, ["soft"]));
			expect(compactions()).toHaveLength(1);
			expect(lastCompaction()).toMatchObject({ method: "remote" });
		});

		/**
		 * A threshold pass with `order` whose first method fails at every request; `whileFailing` runs during the first
		 * of them. The other method's requests succeed. Each request asks the dispatch hold, then the send check, as a
		 * transport does.
		 */
		async function thresholdAfterFailedFirst(order: CompactionMethod[], whileFailing: () => void) {
			maintenance = createMaintenance({ asyncEnabled: false, methodOrder: order, routeReaders });
			let failures = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
					await options?.beforeDispatch?.();
					options?.attempt?.policy.admit();
					const remote = preparation.settings.remoteEnabled === true;
					if (remote === (order[0] === "remote")) {
						if (failures++ === 0) whileFailing();
						throw new Error("compaction failed");
					}
					return {
						summary: remote ? "remote summary" : "soft summary",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
						...(remote ? remotePayload() : {}),
					};
				});
			await runThreshold();
			return remoteRequests(compactSpy);
		}

		// A failed method hands the pass to the next index of its order: Claude joining while remote runs must not take
		// remote out from under that index, which would move it past soft.
		it("a threshold pass runs soft after remote fails while a route that cannot read it joins", async () => {
			const requests = await thresholdAfterFailedFirst(["remote", "soft"], joinClaude);
			expect(requests[0]).toBe(true);
			expect(requests.at(-1)).toBe(false);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		it("control: with no route joining, a threshold pass runs soft after remote fails", async () => {
			const requests = await thresholdAfterFailedFirst(["remote", "soft"], () => {});
			expect(requests[0]).toBe(true);
			expect(requests.at(-1)).toBe(false);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		it("a threshold pass does not run remote after a failed method once a route that cannot read it joined", async () => {
			const requests = await thresholdAfterFailedFirst(["soft", "remote"], joinClaude);
			expect(requests[0]).toBe(false);
			expect(requests).not.toContain(true);
			// Remote is passed over at its index: the pass starts no attempt for it, which would fail with an error.
			expect(events.filter(type => type === "auto_compaction_start")).toHaveLength(1);
			expect(compactions()).toHaveLength(0);
		});

		it("control: with no route joining, a threshold pass runs remote after a failed method", async () => {
			const requests = await thresholdAfterFailedFirst(["soft", "remote"], () => {});
			expect(requests[0]).toBe(false);
			expect(requests.at(-1)).toBe(true);
			expect(events.filter(type => type === "auto_compaction_start")).toHaveLength(2);
			expect(lastCompaction()).toMatchObject({ summary: "remote summary", method: "remote" });
		});

		/**
		 * A threshold pass with remote, then soft, whose requests succeed; `whileRemoteRuns` runs during the first, after
		 * it asked the dispatch hold and the send check.
		 */
		async function thresholdAfterRemoteResult(whileRemoteRuns: () => void) {
			maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote", "soft"], routeReaders });
			let calls = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
					await options?.beforeDispatch?.();
					options?.attempt?.policy.admit();
					const remote = preparation.settings.remoteEnabled === true;
					if (calls++ === 0) whileRemoteRuns();
					return {
						summary: remote ? "remote summary" : "soft summary",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
						...(remote ? remotePayload() : {}),
					};
				});
			await runThreshold();
			return remoteRequests(compactSpy);
		}

		it("a threshold pass does not commit a remote result made while a route that cannot read it joined", async () => {
			const requests = await thresholdAfterRemoteResult(joinClaude);
			expect(requests).toEqual([true, false]);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		it("control: with no route joining, a threshold pass commits its remote result", async () => {
			const requests = await thresholdAfterRemoteResult(() => {});
			expect(requests).toEqual([true]);
			expect(lastCompaction()).toMatchObject({ summary: "remote summary", method: "remote" });
		});

		/**
		 * A threshold pass with remote, then soft. The remote request runs through compact()'s own OpenAI transport
		 * (`/responses/compact`, fetched), and the host holds the live context it builds for that request until
		 * `whileBuilding` ran. The soft request is stubbed. Returns the addresses fetched.
		 */
		async function thresholdThroughTransport(whileBuilding: () => void) {
			const context = heldContextBuild();
			maintenance = createMaintenance({
				asyncEnabled: false,
				methodOrder: ["remote", "soft"],
				routeReaders,
				buildLiveProviderContext: context.build,
			});
			const fetched: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(input => {
					const address = String(input);
					fetched.push(address);
					if (!address.endsWith("/responses/compact")) throw new Error(`Unexpected request to ${address}`);
					return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
				}),
			);
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, ...rest) =>
				preparation.settings.remoteEnabled === true ? realCompact(preparation, ...rest) : softAnswer(preparation),
			);
			const pass = runThreshold();
			await context.building;
			whileBuilding();
			context.release();
			await pass;
			return fetched;
		}

		it("a threshold pass sends no remote request once the route joins while the transport builds it", async () => {
			expect(await thresholdThroughTransport(joinClaude)).toEqual([]);
			expect(compactions()).toHaveLength(1);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		it("control: with no route joining, the transport sends the remote request and the pass commits it", async () => {
			const fetched = await thresholdThroughTransport(() => {});
			expect(fetched).toHaveLength(1);
			expect(fetched[0]).toEndWith("/responses/compact");
			expect(lastCompaction()).toMatchObject({ method: "remote" });
		});

		/**
		 * A threshold pass on Claude with remote, then soft. Claude's native request runs through compact()'s own
		 * Anthropic request on the session's guarded side transport. That transport asks the request's dispatch hook,
		 * then makes its HTTP attempts through `fetchWithRetry`, as the Codex SSE transport does, each asking the
		 * attempt's send policy as its last step before it sends, and answers with a signed native summary. The host holds the
		 * live context it builds for the request; while it does, the session comes to be held on a fallback
		 * (`retry.fallbackReturn: compaction`) when `heldWhileBuilding`. With `heldAfterDispatch` it comes to be held
		 * between the dispatch hook and the first HTTP attempt (a credential lookup or signing awaits there). The soft
		 * request is stubbed. Returns the HTTP attempts of each side request and the models a request was sent to.
		 */
		async function claudeThroughSideTransport(heldWhileBuilding: boolean, heldAfterDispatch = false) {
			model = { ...getBundledModel("anthropic", "claude-sonnet-4-6")!, contextWindow: CONTEXT_WINDOW };
			authStorage.keys.setRuntime("anthropic", "test-key");
			let held: Model | undefined;
			const context = heldContextBuild();
			const attempts: number[] = [];
			const sent: string[] = [];
			maintenance = createMaintenance({
				asyncEnabled: false,
				methodOrder: ["remote", "soft"],
				routeReaders: () => [model],
				heldFallback: () => held,
				buildLiveProviderContext: context.build,
				guardedSideStreamFn: async (policy, requestModel, _context, options) => {
					await options?.beforeDispatch?.();
					if (heldAfterDispatch) held = getBundledModel("openai", "gpt-5") as Model;
					let made = 0;
					try {
						// A failed attempt is tried once more, unless it refused to send.
						await fetchWithRetry("https://side-transport.invalid/v1/messages", {
							maxAttempts: 2,
							defaultDelayMs: 0,
							fetch: async () => {
								made++;
								policy.admit();
								sent.push(requestModel.id);
								return new Response("{}");
							},
						});
					} finally {
						attempts.push(made);
					}
					const message: AssistantMessage = {
						...assistantMessage("native summary", requestModel),
						stopDetails: { type: "compaction" },
						providerPayload: {
							type: "anthropicCompaction",
							provider: requestModel.provider,
							content: "native summary",
							signature: "signature",
						},
					};
					return finishedStream(message);
				},
			});
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, ...rest) =>
				preparation.settings.remoteEnabled === true ? realCompact(preparation, ...rest) : softAnswer(preparation),
			);
			const pass = runThreshold();
			await context.building;
			if (heldWhileBuilding) held = getBundledModel("openai", "gpt-5") as Model;
			context.release();
			await pass;
			return { attempts, sent };
		}

		it("a threshold pass sends no Claude native request once the session is held while it is built", async () => {
			// The request's one HTTP attempt is refused by its send policy, and is not tried again.
			expect(await claudeThroughSideTransport(true)).toEqual({ attempts: [1], sent: [] });
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		it("control: with the session not held, the side transport sends Claude's native request and it commits", async () => {
			const run = await claudeThroughSideTransport(false);
			expect([run.attempts, run.sent.length]).toEqual([[1], 1]);
			expect(lastCompaction()).toMatchObject({ method: "remote" });
		});

		it("a Claude native request is refused at its HTTP attempt once the session is held after its dispatch hook", async () => {
			const run = await claudeThroughSideTransport(false, true);
			expect(run.sent).toEqual([]);
			// Each side request made one HTTP attempt: the transport did not try the refused one again.
			expect(Math.max(...run.attempts)).toBe(1);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
			expect(lastCompaction()?.method).not.toBe("remote");
		});

		// The pass walks the routes for its order, and each remote request walks them again as it goes out (its send
		// policy, which the stub asks after the dispatch hold, as a transport does): a retry with soft alone left walks
		// none. A walk asks canReplayRemoteCompactionFrom of each reader, the live model and its one route here, about
		// the result of the model that makes it: the live model, then each other remote candidate. Other code that reads
		// the routes (a window sized over them) does not ask it.
		it("a threshold pass walks the routes for its order and at each remote request, and not for soft after", async () => {
			maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote", "soft"], routeReaders });
			const readerChecks = vi.spyOn(compactionModule, "canReplayRemoteCompactionFrom");
			const checksAtRequest: number[] = [];
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
					await options?.beforeDispatch?.();
					options?.attempt?.policy.admit();
					checksAtRequest.push(readerChecks.mock.calls.length);
					if (preparation.settings.remoteEnabled === true) throw new Error("compaction failed");
					return softAnswer(preparation);
				});
			await runThreshold();
			const requests = remoteRequests(compactSpy);
			const remote = requests.filter(Boolean).length;
			expect(remote).toBeGreaterThan(0);
			expect(requests).toEqual([...Array<boolean>(remote).fill(true), false]);
			// Each remote request follows more walks than the one before; the soft request follows no more than the last.
			const remoteChecks = checksAtRequest.slice(0, remote);
			expect(remoteChecks[0]).toBeGreaterThan(1);
			expect(remoteChecks.every((count, index) => index === 0 || count > remoteChecks[index - 1])).toBe(true);
			expect(checksAtRequest.at(-1)).toBe(remoteChecks.at(-1));
			expect(readerChecks.mock.calls.every(([, reader]) => reader === model)).toBe(true);
			expect(readerChecks.mock.calls[0]?.[0]).toBe(model);
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});
		// The reader check keeps its first refusal: a later request of the same call (its V1 request after V2, say) is
		// refused too, even once the route that could not read the result has left again.
		it("a remote call sends nothing after its first refusal, even once the route leaves again; a fresh call sends", async () => {
			maintenance = createMaintenance({ methodOrder: ["remote", "soft"], routeReaders });
			const steps: string[] = [];
			let remoteCalls = 0;
			vi.spyOn(compactionModule, "compact").mockImplementation(
				async (preparation, _model, _key, _instructions, _signal, options) => {
					const remote = preparation.settings.remoteEnabled === true;
					if (remote && remoteCalls++ === 0) {
						joinClaude();
						for (const request of ["V2", "V1"]) {
							try {
								await options?.beforeDispatch?.();
								options?.attempt?.policy.admit();
								steps.push(`${request} sent`);
							} catch {
								steps.push(`${request} refused`);
							}
							// Claude leaves after the first request's refusal.
							authStorage.keys.removeRuntime("anthropic");
						}
						throw new compactionModule.NativeCompactionError(new Error("remote compaction refused"));
					}
					await options?.beforeDispatch?.();
					options?.attempt?.policy.admit();
					steps.push(remote ? "fresh call sent" : "soft sent");
					return { ...softAnswer(preparation), ...(remote ? remotePayload() : {}) };
				},
			);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(steps).toEqual(["V2 refused", "V1 refused"]);
			expect(maintenance.speculationState).toBe("idle");
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(steps).toEqual(["V2 refused", "V1 refused", "fresh call sent"]);
			expect(maintenance.speculationState).toBe("armed");
		});

		/**
		 * A threshold pass with `order` whose summary call sends one side request of its own (a local summary) through
		 * the session's side transport: the real stream over a loopback OpenAI Responses server that refuses sockets.
		 * Under a remote attempt that is the guarded side transport, whose policy the token sentinel counts; with no
		 * attempt, the request's own HTTP attempt hook is the sentinel's check. `atSide` runs as the side request starts.
		 * The fetch (the global one, which a guarded request's owned transport calls) spends the sentinel's token.
		 */
		async function sideRequestUnderCall(order: CompactionMethod[], atSide: () => void = () => {}) {
			const counts = { upgrades: 0, posts: 0 };
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: request => {
					if (request.headers.get("upgrade")) {
						counts.upgrades++;
						return new Response("upgrade not supported", { status: 426 });
					}
					counts.posts++;
					return Response.json({ error: { message: "rejected by the test server" } }, { status: 400 });
				},
			});
			const sentinel = tokenSentinel();
			const realFetch = globalThis.fetch;
			const primitive = asGlobalFetch((input, init) => {
				sentinel.spend();
				return realFetch(input, init);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(primitive);
			const seen: (boolean | undefined)[] = [];
			const side: Model = {
				...getBundledModel("openai", "gpt-5")!,
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
				preferWebsockets: true,
			};
			try {
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: order,
					routeReaders,
					sideStreamFn: async (requestModel, context, options) => {
						seen.push(options?.preferWebsockets);
						return streamSimple(requestModel, context, { ...options, fetch: primitive });
					},
					guardedSideStreamFn: async (policy, requestModel, context, options) => {
						seen.push(options?.preferWebsockets);
						return streamSimpleWithPolicy(sentinel.wrap(policy), requestModel, context, options);
					},
				});
				vi.spyOn(compactionModule, "compact").mockImplementation(
					async (preparation, _model, _key, _instructions, _signal, options) => {
						atSide();
						const sideOptions = { apiKey: "test-key", preferWebsockets: true };
						const complete = options?.attempt?.complete;
						await (
							complete
								? complete(side, { messages: [] }, sideOptions)
								: options?.completeImpl?.(
										side,
										{ messages: [] },
										{ ...sideOptions, beforeHttpAttempt: sentinel.check },
									)
						)?.catch(() => undefined);
						const remote = preparation.settings.remoteEnabled === true;
						return { ...softAnswer(preparation), ...(remote ? remotePayload() : {}) };
					},
				);
				await runThreshold();
				const { checks, unchecked } = sentinel.counts;
				return { seen, counts: { ...counts, checks, unchecked } };
			} finally {
				await server.stop(true);
			}
		}

		it("under a remote attempt, a side request goes over the owned HTTP transport, admitted in the step it is sent", async () => {
			const run = await sideRequestUnderCall(["remote"]);
			// The request still asks for the socket: under the send policy the provider sends it over its owned HTTP.
			expect(run.seen).toEqual([true]);
			expect(run.counts).toEqual({ upgrades: 0, posts: 1, checks: 1, unchecked: 0 });
		});

		it("a side request of a remote attempt is refused once a route that cannot read the result joins", async () => {
			const run = await sideRequestUnderCall(["remote"], joinClaude);
			expect(run.counts).toMatchObject({ upgrades: 0, posts: 0, unchecked: 0 });
		});

		it("control: a side request with no remote attempt keeps the request's socket preference", async () => {
			const run = await sideRequestUnderCall(["soft"]);
			expect(run.seen).toEqual([true]);
			expect(run.counts).toMatchObject({ unchecked: 0 });
		});

		/**
		 * Claude's native compaction through the session's guarded side transport as it really is: the real stream
		 * under the attempt's send policy, over the default Anthropic transport, to a loopback server that rejects each
		 * request. Once the request's dispatch hold let it go, `held` holds the session on an OpenAI fallback, and
		 * `paused` pauses the process until the request settles. With `endpoint`, `compaction.remoteEndpoint` is the
		 * server's `/summary`, which answers a summary. The Claude model is the one model available, so no candidate's
		 * request leaves the loopback server, and the summarized history ends on a whole turn. Returns the paths the
		 * server got and the error text of each side request that failed.
		 */
		async function claudeThroughRealTransport(afterHold?: "held" | "paused", { endpoint = false } = {}) {
			const hits: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: request => {
					const path = new URL(request.url).pathname;
					hits.push(path);
					if (path === "/summary") return Response.json({ summary: "endpoint summary" });
					return Response.json(
						{ type: "error", error: { type: "invalid_request_error", message: "rejected by the test server" } },
						{ status: 400 },
					);
				},
			});
			const errors: (string | undefined)[] = [];
			try {
				model = {
					...getBundledModel("anthropic", "claude-sonnet-4-6")!,
					contextWindow: CONTEXT_WINDOW,
					baseUrl: `http://127.0.0.1:${server.port}`,
					// A gateway outside the known deployments declares that it serves the compaction protocol.
					remoteCompaction: { api: "anthropic-messages", enabled: true },
				};
				authStorage.keys.setRuntime("anthropic", "test-key");
				vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
				let held: Model | undefined;
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: ["remote", "soft"],
					routeReaders: () => [model],
					heldFallback: () => held,
					buildLiveProviderContext: async (summarized, retained) => ({
						systemPrompt: ["Test"],
						messages: convertToLlm([...summarized, ...retained]),
						tools: [],
					}),
					guardedSideStreamFn: async (policy, requestModel, context, options) => {
						const stream = streamSimpleWithPolicy(policy, requestModel, context, {
							...options,
							beforeDispatch: async () => {
								await options?.beforeDispatch?.();
								if (afterHold === "held") held = getBundledModel("openai", "gpt-5") as Model;
								if (afterHold === "paused") agentPauseGate.pause();
							},
						});
						void stream.result().then(message => {
							agentPauseGate.resume();
							if (message.stopReason === "error") errors.push(message.errorMessage);
						});
						return stream;
					},
				});
				if (endpoint) {
					cfgCompactionRemoteEndpoint.override(maintenanceSettings, `http://127.0.0.1:${server.port}/summary`);
				}
				vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, ...rest) => {
					if (preparation.settings.remoteEnabled !== true) return softAnswer(preparation);
					return realCompact({ ...preparation, isSplitTurn: false, turnPrefixMessages: [] }, ...rest);
				});
				await runThreshold();
				return { hits, errors };
			} finally {
				agentPauseGate.resume();
				await server.stop(true);
			}
		}

		it("the real Anthropic transport sends no Claude native request once the session is held after its hold", async () => {
			const run = await claudeThroughRealTransport("held");
			const refused = expect.stringContaining("cannot read a remote compaction");
			expect(run).toMatchObject({ hits: [], errors: [refused] });
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		// The guarded transport asks the attempt's send policy as its attempt's last step, the pause included.
		it("the real Anthropic transport sends no Claude native request once the process pauses after its hold", async () => {
			const run = await claudeThroughRealTransport("paused");
			const paused = expect.stringContaining("the process was paused as a remote compaction request went out");
			expect(run).toMatchObject({ hits: [], errors: [paused] });
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		// The refused native request ends the candidate's attempt: compact() sends nothing to the endpoint in its place.
		it("a Claude native request the process paused after its hold sends nothing to a configured endpoint", async () => {
			const run = await claudeThroughRealTransport("paused", { endpoint: true });
			const paused = expect.stringContaining("the process was paused as a remote compaction request went out");
			expect(run).toMatchObject({ hits: [], errors: [paused] });
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		it("control: with an endpoint, a rejected Claude native request goes on to the endpoint's summary", async () => {
			const run = await claudeThroughRealTransport(undefined, { endpoint: true });
			// The endpoint makes the summary, then the short summary.
			expect(run.hits).toEqual(["/v1/messages", "/summary", "/summary"]);
			expect(lastCompaction()).toMatchObject({ method: "remote" });
			expect(lastCompaction()?.summary).toContain("endpoint summary");
		});

		it("control: with the session not held, the real Anthropic transport sends Claude's native request", async () => {
			const run = await claudeThroughRealTransport();
			// The loopback server rejects it: the pass goes on with soft.
			const rejected = expect.stringContaining("rejected by the test server");
			expect(run).toMatchObject({ hits: ["/v1/messages"], errors: [rejected] });
			expect(lastCompaction()).toMatchObject({ summary: "soft summary" });
		});

		/**
		 * compact() spied so the first summary call on `candidate` is the real one over a split turn with no history
		 * before it (compaction.ts:2798-2825): its one side request is the turn prefix's summary, and a remote call sends
		 * its short summary to the configured endpoint. That call's failure lands in `errors` and fails the candidate;
		 * every other call returns the soft summary.
		 */
		function splitTurnCompact(candidate: Model, errors: string[]) {
			let first = true;
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, summarizer, ...rest) => {
				if (!first || summarizer.provider !== candidate.provider || summarizer.id !== candidate.id) {
					return softAnswer(preparation);
				}
				first = false;
				const splitTurn: compactionModule.CompactionPreparation = {
					...preparation,
					messagesToSummarize: [],
					isSplitTurn: true,
					turnPrefixMessages: [userMessage("turn prefix"), assistantMessage("partial answer", candidate)],
					// No provider-native request: the side request is the call's first.
					settings: { ...preparation.settings, remoteStreamingV2Enabled: false },
				};
				return realCompact(splitTurn, summarizer, ...rest).catch((error: unknown) => {
					errors.push(error instanceof Error ? error.message : String(error));
					throw error;
				});
			});
		}

		/** A ChatGPT token with the account id the Codex transport reads from it. */
		function codexToken(): string {
			const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } };
			return `aaa.${Buffer.from(JSON.stringify(claims)).toBase64()}.bbb`;
		}

		/**
		 * A threshold pass with `order` on a Codex live model, over a loopback server that refuses socket upgrades and
		 * rejects each other request, with PI_CODEX_WEBSOCKET on and the remote endpoint on that server: its summary call
		 * is the real split-turn one (`splitTurnCompact`) through the real stream. Under a remote attempt the side request
		 * takes the guarded side transport, whose policy the token sentinel counts (each socket open and frame, each HTTP
		 * attempt); with no attempt, the request's HTTP attempt hook is the sentinel's check. `atSide` runs at each
		 * admission before it is asked, after every ask of the dispatch hold: a route that joins in the request's last
		 * await. The fetch (the global one, which a guarded request's owned transport calls) spends the sentinel's token.
		 */
		async function codexSplitTurn(order: CompactionMethod[], atSide: () => void = () => {}) {
			const counts = { upgrades: 0, posts: 0, endpoint: 0 };
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: request => {
					if (request.headers.get("upgrade")) {
						counts.upgrades++;
						return new Response("upgrade not supported", { status: 426 });
					}
					if (new URL(request.url).pathname === "/summary") counts.endpoint++;
					else counts.posts++;
					return Response.json({ error: { message: "rejected by the test server" } }, { status: 400 });
				},
			});
			const sentinel = tokenSentinel();
			const realFetch = globalThis.fetch;
			const primitive = asGlobalFetch((input, init) => {
				sentinel.spend();
				return realFetch(input, init);
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(primitive);
			const errors: string[] = [];
			const savedOverride = process.env.PI_CODEX_WEBSOCKET;
			process.env.PI_CODEX_WEBSOCKET = "1";
			try {
				model = buildModel({
					id: "gpt-6-sol",
					name: "GPT-6 Sol",
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: `http://127.0.0.1:${server.port}`,
					reasoning: true,
					preferWebsockets: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: CONTEXT_WINDOW,
					maxTokens: 16_000,
				});
				authStorage.keys.setRuntime("openai-codex", codexToken());
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: order,
					routeReaders,
					sideStreamFn: async (requestModel, context, options) =>
						streamSimple(requestModel, context, { ...options, fetch: primitive }),
					guardedSideStreamFn: async (policy, requestModel, context, options) =>
						streamSimpleWithPolicy(sentinel.wrap(policy, atSide), requestModel, context, options),
				});
				cfgCompactionRemoteEndpoint.override(maintenanceSettings, `http://127.0.0.1:${server.port}/summary`);
				splitTurnCompact(model, errors);
				await runThreshold();
				return { counts: { ...counts, ...sentinel.counts }, errors };
			} finally {
				if (savedOverride === undefined) delete process.env.PI_CODEX_WEBSOCKET;
				else process.env.PI_CODEX_WEBSOCKET = savedOverride;
				authStorage.keys.removeRuntime("openai-codex");
				await server.stop(true);
			}
		}

		// The socket is an owned primitive: its open is admitted in the step it is constructed. The server refuses the
		// upgrade, so nothing went on it, and the request goes over SSE, admitted again as it is sent.
		it("under a remote attempt, a split turn's Codex side request admits the override's socket and its HTTP replay", async () => {
			const run = await codexSplitTurn(["remote", "soft"]);
			expect(run.counts).toEqual({ upgrades: 1, posts: 1, endpoint: 0, checks: 2, refused: 0, unchecked: 0 });
		});

		// The Codex model has no provider-native lane here, so its summaries are portable: a route that cannot read a
		// provider-bound result joining at the first admission constrains nothing, and the request goes out as in the
		// control above (the server rejects it).
		it("a split turn's portable Codex side request is admitted as before once a route that cannot read joins", async () => {
			const run = await codexSplitTurn(["remote", "soft"], joinClaude);
			expect(run.counts).toEqual({ upgrades: 1, posts: 1, endpoint: 0, checks: 2, refused: 0, unchecked: 0 });
			expect(run.errors).toEqual(["Turn prefix summarization failed: rejected by the test server"]);
		});

		it("control: a split turn's Codex side request with no remote attempt opens the override's socket", async () => {
			const run = await codexSplitTurn(["soft"]);
			expect(run.counts.upgrades).toBeGreaterThan(0);
		});

		/**
		 * A threshold pass with `order` on a Cursor live model, whose transport sends over its own HTTP/2 session, with
		 * the remote endpoint configured: its summary call is the real split-turn one (`splitTurnCompact`). The plain
		 * side transport records the api of each request it is given, and fails it at once: nothing goes out. The guarded
		 * side transport is the real guarded stream.
		 */
		async function cursorSplitTurn(order: CompactionMethod[]) {
			const sideCalls: string[] = [];
			const errors: string[] = [];
			try {
				model = buildModel({
					id: "cursor-test",
					name: "Cursor Test",
					api: "cursor-agent",
					provider: "cursor",
					baseUrl: "http://127.0.0.1:9",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: CONTEXT_WINDOW,
					maxTokens: 16_000,
				});
				authStorage.keys.setRuntime("cursor", "test-key");
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: order,
					routeReaders,
					sideStreamFn: async requestModel => {
						sideCalls.push(requestModel.api);
						const message: AssistantMessage = {
							...assistantMessage("", requestModel),
							stopReason: "error",
							errorMessage: "not sent by the test",
						};
						return finishedStream(message);
					},
					guardedSideStreamFn: async (policy, requestModel, context, options) =>
						streamSimpleWithPolicy(policy, requestModel, context, options),
				});
				cfgCompactionRemoteEndpoint.override(maintenanceSettings, "http://127.0.0.1:9/summary");
				splitTurnCompact(model, errors);
				await runThreshold();
				return { sideCalls, errors };
			} finally {
				authStorage.keys.removeRuntime("cursor");
			}
		}

		it("under a remote attempt, a split turn's Cursor side request is refused before it reaches the transport", async () => {
			const run = await cursorSplitTurn(["remote", "soft"]);
			const refused = expect.stringContaining("a guarded request cannot use Cursor's own transport");
			expect(run).toEqual({ sideCalls: [], errors: [refused] });
		});

		it("control: a split turn's Cursor side request with no remote attempt reaches the transport", async () => {
			const run = await cursorSplitTurn(["soft"]);
			expect(run.sideCalls).toEqual(["cursor-agent"]);
		});

		/**
		 * A threshold pass with `order` on GitLab Duo's Codex model, which prefers the socket, with the remote endpoint
		 * configured: its summary call is the real split-turn one (`splitTurnCompact`) through the real stream. GitLab
		 * Duo maps the request's options to its Responses transport by name and drops the request's socket options; a
		 * runtime rule lets GitLab Duo's Responses models take the socket. The fetch (the global one, which a guarded
		 * request's owned transport calls) answers the direct-access token request and rejects each other request; each
		 * socket is closed in the step it is constructed. Under a remote attempt the side request takes the guarded side
		 * transport, whose policy the token sentinel counts, as in `codexSplitTurn`.
		 */
		async function gitLabDuoSplitTurn(order: CompactionMethod[]) {
			const counts = { sockets: 0, directAccess: 0, posts: 0 };
			const sentinel = tokenSentinel();
			const primitive = asGlobalFetch(input => {
				const url = input instanceof Request ? input.url : input.toString();
				if (url.endsWith("/third_party_agents/direct_access")) {
					counts.directAccess++;
					return Response.json({ token: "direct-access-token", headers: {} });
				}
				counts.posts++;
				sentinel.spend();
				return Response.json({ error: { message: "rejected by the test" } }, { status: 400 });
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(primitive);
			const errors: string[] = [];
			observeSocketOpensForTesting(socket => {
				counts.sockets++;
				socket.close();
			});
			setRuntimeProviderRule("gitlab-duo", { "supports-websockets": true });
			try {
				const duoCodex = getGitLabDuoModels().find(candidate => candidate.id === "duo-chat-gpt-5-codex")!;
				model = { ...duoCodex, contextWindow: CONTEXT_WINDOW, preferWebsockets: true };
				authStorage.keys.setRuntime("gitlab-duo", "glpat-test");
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: order,
					routeReaders,
					sideStreamFn: async (requestModel, context, options) =>
						streamSimple(requestModel, context, { ...options, fetch: primitive }),
					guardedSideStreamFn: async (policy, requestModel, context, options) =>
						streamSimpleWithPolicy(sentinel.wrap(policy), requestModel, context, options),
				});
				cfgCompactionRemoteEndpoint.override(maintenanceSettings, "http://127.0.0.1:9/summary");
				splitTurnCompact(model, errors);
				await runThreshold();
				const { checks, unchecked } = sentinel.counts;
				return { counts: { ...counts, checks, unchecked }, errors };
			} finally {
				observeSocketOpensForTesting(undefined);
				setRuntimeProviderRule("gitlab-duo", undefined);
				authStorage.keys.removeRuntime("gitlab-duo");
				clearGitLabDuoDirectAccessCache();
			}
		}

		it("under a remote attempt, a split turn's GitLab Duo side request goes over the owned HTTP transport, with no socket", async () => {
			const run = await gitLabDuoSplitTurn(["remote", "soft"]);
			// The direct-access token request carries no history and is not admitted as an inference send.
			expect(run.counts).toEqual({ sockets: 0, directAccess: 1, posts: 1, checks: 1, unchecked: 0 });
			expect(run.errors).toEqual([expect.stringContaining("rejected by the test")]);
		});

		it("control: a split turn's GitLab Duo side request with no remote attempt opens the socket", async () => {
			const run = await gitLabDuoSplitTurn(["soft"]);
			expect(run.counts.sockets).toBeGreaterThan(0);
		});

		/**
		 * A threshold pass with `order` on the OpenAI model, whose compaction model is Apple's on-device model, with the
		 * remote endpoint on a loopback server that answers each summary: the Apple model's summary call is the real
		 * split-turn one (`splitTurnCompact`). Its turn prefix goes to the guarded side transport, which runs the
		 * on-device model in this process and sends nothing; its short summary goes to the endpoint, a request whose
		 * failure compact() logs and skips
		 * (compaction.ts:1502-1503, 1539-1545): `skipped` lists those failures. `atSide` runs as the side request starts,
		 * `atEndpoint` as the endpoint answers.
		 */
		async function appleSplitTurn(
			order: CompactionMethod[],
			{ atSide = () => {}, atEndpoint = () => {} }: { atSide?: () => void; atEndpoint?: () => void } = {},
		) {
			const sideCalls: string[] = [];
			const errors: string[] = [];
			const warn = vi.spyOn(logger, "warn");
			let endpoint = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => {
					endpoint++;
					atEndpoint();
					return Response.json({ summary: "endpoint short summary" });
				},
			});
			const apple = buildModel({
				id: "apple-on-device",
				name: "Apple On-Device",
				api: "apple-foundation-models",
				provider: "apple",
				baseUrl: "local://apple-foundation-models",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: CONTEXT_WINDOW,
				maxTokens: 4_096,
			});
			// The registry lists Apple's on-device models only on an Apple silicon Mac.
			const registry = new Proxy(modelRegistry, {
				get: (target, key) => {
					if (key === "getAvailable") return () => [apple, ...target.getAvailable()];
					const value: unknown = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			try {
				model = { ...model, compactionModel: `${apple.provider}/${apple.id}` };
				authStorage.keys.setRuntime("apple", "on-device");
				maintenance = createMaintenance({
					asyncEnabled: false,
					methodOrder: order,
					routeReaders,
					modelRegistry: registry,
					guardedSideStreamFn: async (_policy, requestModel) => {
						sideCalls.push(requestModel.api);
						atSide();
						const message = assistantMessage("on-device prefix summary", requestModel);
						return finishedStream(message);
					},
				});
				cfgCompactionRemoteEndpoint.override(maintenanceSettings, `http://127.0.0.1:${server.port}/summary`);
				splitTurnCompact(apple, errors);
				await runThreshold();
				const skipped = warn.mock.calls
					.filter(([message]) => message === "Compaction short summary skipped")
					.map(([, context]) => context?.error);
				return { sideCalls, endpoint, errors, skipped };
			} finally {
				authStorage.keys.removeRuntime("apple");
				await server.stop(true);
			}
		}

		it("under a remote attempt, an on-device Apple model summarizes a split turn's prefix, and the remote result commits", async () => {
			const run = await appleSplitTurn(["remote", "soft"]);
			expect(run).toEqual({ sideCalls: ["apple-foundation-models"], endpoint: 1, errors: [], skipped: [] });
			expect(lastCompaction()).toMatchObject({ method: "remote" });
			expect(lastCompaction()?.summary).toContain("on-device prefix summary");
		});

		// The split turn's summaries are portable: every model reads them, so a route that joins constrains neither the
		// endpoint's request nor the commit.
		it("a portable Apple and endpoint summary is sent and committed when a route that cannot read provider-bound results joins at the side request", async () => {
			const run = await appleSplitTurn(["remote", "soft"], { atSide: joinClaude });
			expect(run).toEqual({ sideCalls: ["apple-foundation-models"], endpoint: 1, errors: [], skipped: [] });
			expect(lastCompaction()).toMatchObject({ method: "remote" });
			expect(lastCompaction()?.summary).toContain("on-device prefix summary");
		});

		it("a portable Apple and endpoint summary is committed when a route that cannot read provider-bound results joins as the endpoint answers", async () => {
			const run = await appleSplitTurn(["remote", "soft"], { atEndpoint: joinClaude });
			expect(run).toEqual({ sideCalls: ["apple-foundation-models"], endpoint: 1, errors: [], skipped: [] });
			expect(lastCompaction()).toMatchObject({ method: "remote" });
		});

		/**
		 * A threshold pass with remote, then soft, whose preparation for the remote candidate sends one request under the
		 * attempt's send policy: an image description through the attempt's guarded completion (`vision`), or the memory
		 * recall (`memory`), which the remote compact() asks for as a summary does. `atPreparation` runs just before that
		 * request. Returns the notices, the remote compact() calls and the committed method.
		 */
		async function preparationUnderPolicy(what: "vision" | "memory", atPreparation: () => void) {
			const notices: string[] = [];
			maintenance = createMaintenance({
				asyncEnabled: false,
				methodOrder: ["remote", "soft"],
				routeReaders,
				emitNotice: (_level, message) => void notices.push(message),
				...(what === "vision" && {
					imageDescriptionModel: () => model,
					prepareImageDescriptions: async (_messages, describeFor, _signal, guard) => {
						atPreparation();
						await guard?.complete(describeFor, { messages: [] }, {});
					},
					guardedSideStreamFn: async (policy, requestModel) => {
						policy.admit();
						const message = assistantMessage("an image description", requestModel);
						return finishedStream(message);
					},
				}),
			});
			if (what === "memory") {
				cfgMemoryBackend.override(maintenanceSettings, "hindsight");
				vi.spyOn(hindsightBackend, "preCompactionContext").mockImplementation(
					async (_messages, _settings, _session, _signal, policy) => {
						atPreparation();
						policy?.admit();
						return "fresh memory";
					},
				);
			}
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _model, _key, _instructions, _signal, options) => {
					if (preparation.settings.remoteEnabled !== true) return softAnswer(preparation);
					await options?.loadExtraContext?.();
					return { ...softAnswer(preparation), summary: "remote summary", ...remotePayload() };
				});
			await runThreshold();
			return {
				notices,
				remote: remoteRequests(compactSpy).filter(Boolean).length,
				method: lastCompaction()?.method,
			};
		}

		const IMAGE_REFUSED = "Image descriptions for the remote compaction were not sent: ";
		const MEMORY_REFUSED = "Memory recall for the remote compaction was not sent: ";
		const refusedNotice = (lead: string) =>
			expect.stringMatching(new RegExp(`^${lead}.*cannot read a remote compaction made by `));
		const refusalNotices = (notices: string[]) =>
			notices.filter(notice => notice.startsWith(IMAGE_REFUSED) || notice.startsWith(MEMORY_REFUSED));

		it("a refused image description ends the remote attempt with a notice the user sees, and soft commits", async () => {
			const run = await preparationUnderPolicy("vision", joinClaude);
			expect(run.notices).toContainEqual(refusedNotice(IMAGE_REFUSED));
			// The refusal came before compact(): no remote summary was asked, of this candidate or another.
			expect({ remote: run.remote, method: run.method }).toEqual({ remote: 0, method: "soft" });
		});

		it("control: an admitted image description lets the remote attempt go on, and its result commits", async () => {
			const run = await preparationUnderPolicy("vision", () => {});
			expect(refusalNotices(run.notices)).toEqual([]);
			expect({ remote: run.remote, method: run.method }).toEqual({ remote: 1, method: "remote" });
		});

		it("a refused memory recall ends the remote attempt with a notice the user sees, and soft commits", async () => {
			const run = await preparationUnderPolicy("memory", joinClaude);
			expect(run.notices).toContainEqual(refusedNotice(MEMORY_REFUSED));
			// One remote compact() asked for the recall; the recorded refusal ended the method there.
			expect({ remote: run.remote, method: run.method }).toEqual({ remote: 1, method: "soft" });
		});

		it("control: an admitted memory recall lets the remote attempt go on, and its result commits", async () => {
			const run = await preparationUnderPolicy("memory", () => {});
			expect(refusalNotices(run.notices)).toEqual([]);
			expect({ remote: run.remote, method: run.method }).toEqual({ remote: 1, method: "remote" });
		});
	});

	it.each([
		[
			"a reset boundary",
			THRESHOLD,
			undefined,
			() => {
				sessionManager.appendResetBoundary();
				appendSummarizableConversation();
			},
		],
		[
			"post-snapshot branch growth prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Pushes projected tokens above the recovery band (40k).
				sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));
			},
		],
		[
			"a persisted custom message prevents recovery headroom",
			THRESHOLD + 40_000,
			undefined,
			() => {
				// Custom messages participate in the rebuilt model context like an assistant turn.
				sessionManager.appendCustomMessageEntry(
					"skill-prompt",
					"large-custom-token ".repeat(45_000),
					true,
					undefined,
					"user",
				);
			},
		],
		[
			"a pending prompt exhausts recovery headroom",
			THRESHOLD + 45_000,
			45_000,
			() => {
				sessionManager.appendMessage(userMessage("post-snapshot request"));
			},
		],
	] as const)("discards an armed summary after %s and re-summarizes", async (_label, trigger, pending, change) => {
		const compactSpy = stubCompact();
		await arm();
		change();
		await runThreshold(trigger, pending);
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(lastCompaction()?.summary).toBe("summary 2");
	});

	it.each<[string, HostOptions]>([
		["async compaction is disabled", { asyncEnabled: false }],
		// Snapcompact is local and effectively instant: no summarization latency to hide.
		["snapcompact leads the configured methods", { methodOrder: ["snapcompact", "soft"] }],
	])("neither speculates nor defers when %s", (_label, options) => {
		maintenance = createMaintenance(options);
		const compactSpy = vi.spyOn(compactionModule, "compact");
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(defer(THRESHOLD + 1)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("discards an armed summary when the real pass resolves to snapcompact", async () => {
		const compactSpy = stubCompact();
		const snapSpy = stubSnapcompact();
		await arm();
		// Method order changed after arming: the stale LLM summary must not override the local method.
		cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

		await runThreshold();
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(lastCompaction()?.summary).toBe("snapcompact archive");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("clears an armed speculation when manual compaction starts, re-issuing the agent's effective system prompt", async () => {
		// A per-turn `before_agent_start` override lives only on the agent; provider-native compaction
		// re-issues the live request, so it must carry that prompt to share the cached prefix.
		const compactSpy = stubCompact();
		agent.setSystemPrompt(["per-turn override"]);
		await arm();
		await maintenance.compact();

		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).toHaveBeenCalledTimes(2);
		for (const call of compactSpy.mock.calls) expect(call[5]?.remoteSystemPrompt).toEqual(["per-turn override"]);
		// Speculative background compaction isolates its transport socket; blocking manual compaction shares it.
		expect(compactSpy.mock.calls[0]?.[5]?.isolateCompactionTransport).toBe(true);
		expect(compactSpy.mock.calls[1]?.[5]?.isolateCompactionTransport).toBeUndefined();
	});

	it("defers a threshold pass that jumped past the band, then commits the armed result for free", async () => {
		const compactSpy = stubCompact();
		// One large turn skipped the pre-threshold band: deferral starts the speculation itself.
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_500)).toBe(true);
		await waitForState("armed");

		// Armed: deferral ends so the real pass splices the result in immediately.
		expect(defer(THRESHOLD + 2_000)).toBe(false);
		await runThreshold(THRESHOLD + 2_000);
		expect(lastCompaction()?.summary).toBe("summary 1");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(expect.arrayContaining(["auto_compaction_start", "auto_compaction_end"]));
	});

	it("stops deferring at the grace cap so the blocking pass reclaims context", () => {
		const compactSpy = vi.spyOn(compactionModule, "compact");
		// Lead floor (8192) bounds the band for a 50K threshold.
		expect(defer(THRESHOLD + 8_192)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("falls back without re-sending a native speculation that failed for good", async () => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		// Ran out of output tokens: the same request fails the same way at every later boundary.
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(LENGTH_FAILURE());
		const snapSpy = stubSnapcompact();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(defer(THRESHOLD + 1_000)).toBe(false);

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()?.method).toBe("snapcompact");
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The committed compaction starts a new cycle with a fresh native attempt.
		appendSummarizableConversation();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		["an output-limit failure", LENGTH_FAILURE],
		["a transport failure the provider already retried", RETRIED_TRANSPORT_FAILURE],
	])("speculates the next configured method after %s", async (_label, failure) => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
		const compactSpy = stubCompact();
		compactSpy.mockRejectedValueOnce(failure());

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The failed native method is skipped; soft still runs in the background.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await waitForState("armed");

		await runThreshold(THRESHOLD + 1_000);
		expect(lastCompaction()).toMatchObject({ method: "soft", summary: "summary 1" });
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it.each([
		[
			"keeps speculating natively after a failure a retry can clear",
			() =>
				new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("Anthropic compaction failed: Overloaded", 529),
				),
			async () => {},
		],
		[
			"gives a new session a fresh native speculation",
			LENGTH_FAILURE,
			async () => {
				await sessionManager.newSession();
				appendSummarizableConversation();
			},
		],
	])("%s", async (_label, failure, between) => {
		useModel("anthropic", "claude-sonnet-4-6", ["remote", "snapcompact"]);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(failure());
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		await between();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion();
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	const REMOTE_ENDPOINT = "https://compaction.example.test/openai/v1/chat/completions";

	/** Remote endpoint answers `status`; returns the endpoint request count and the handoff spy. */
	function useRejectingRemoteEndpoint(status: number) {
		const generateHandoffDocument = vi.fn(async () => "## Goal\nContinue from the handoff.\n");
		maintenance = createMaintenance({ methodOrder: ["remote", "handoff"], generateHandoffDocument });
		cfgCompactionRemoteEndpoint.override(maintenanceSettings, REMOTE_ENDPOINT);
		// End on a turn start: a split turn summarizes its prefix through the side stream, which this host rejects.
		sessionManager.appendMessage(userMessage("Continue the task."));
		// Speculation passes no fetch override, so requestRemoteCompaction uses the global fetch.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				if (String(input) !== REMOTE_ENDPOINT) throw new Error(`Unexpected request to ${String(input)}`);
				return Response.json({ error: { message: "rejected" } }, { status });
			}),
		);
		return { endpointCalls: () => fetchSpy.mock.calls.length, generateHandoffDocument };
	}

	it.each([404, 400, 403])(
		"drops the remote method for the cycle after the endpoint rejects it with %d",
		async status => {
			const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(status);
			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			const rejected = endpointCalls();
			expect(rejected).toBeGreaterThan(0);
			expect(maintenance.speculationState).toBe("idle");

			// The next deferral speculates the next configured method instead of re-sending the request.
			expect(defer(THRESHOLD + 2_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(maintenance.speculationState).toBe("armed");

			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.summary).toContain("Continue from the handoff.");
			expect(endpointCalls()).toBe(rejected);
		},
	);

	it("keeps the remote method after a retriable endpoint rejection", async () => {
		const { endpointCalls, generateHandoffDocument } = useRejectingRemoteEndpoint(429);
		expect(defer(THRESHOLD + 1_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(1);

		// A rate limit clears with time, so the next deferral sends the remote request again.
		expect(defer(THRESHOLD + 2_000)).toBe(true);
		await maintenance.speculationCompletion();
		expect(endpointCalls()).toBe(2);
		expect(generateHandoffDocument).not.toHaveBeenCalled();
	});

	describe("handoff speculation", () => {
		let generateHandoffDocument: Mock<() => Promise<string>>;

		beforeEach(() => {
			let call = 0;
			generateHandoffDocument = vi.fn(async () => `handoff plan ${++call}`);
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
		});

		it("discards an armed handoff summary when post-snapshot branch growth prevents recovery headroom", async () => {
			await arm();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));

			await runThreshold(THRESHOLD + 40_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
		});

		it("reuses an armed handoff across a lead band wider than the kept tail budget", async () => {
			const contextWindow = 392_000;
			model = { ...model, contextWindow };
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });
			cfgCompactionKeepRecentTokens.override(maintenanceSettings, 20_000);

			maintenance.maybeStartSpeculativeCompaction(172_388, contextWindow);
			await waitForState("armed");
			const addedUser = userMessage(`post-snapshot request ${"growth ".repeat(21_000)}`);
			sessionManager.appendMessage(addedUser);
			sessionManager.appendMessage(assistantMessage("post-snapshot reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(193_613, contextWindow);
			await maintenance.speculationCompletion();

			await runThreshold(196_000);
			// Claimed without paying for another LLM generation.
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("handoff plan 1");
			expect(agent.state.messages).toContainEqual(addedUser);
			expect(lastCompaction()?.tokensAfter).toBe(
				agent.tokenizer.countMessages(convertToLlm(agent.state.messages), { excludeEncryptedReasoning: true }),
			);
		});

		it("re-summarizes a rewritten branch inside the lead band before reaching threshold", async () => {
			await arm();
			rewindLastReply();
			sessionManager.appendMessage(assistantMessage("rewritten reply", model));
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);

			await runThreshold();
			expect(lastCompaction()?.summary).toContain("handoff plan 2");
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		});

		it("awaits an in-flight speculative handoff at the grace cap instead of restarting it", async () => {
			const held = gate();
			let call = 0;
			generateHandoffDocument = vi.fn(async () => {
				const n = ++call;
				if (n === 1) await held.hold();
				return `handoff plan ${n}`;
			});
			maintenance = createMaintenance({ methodOrder: ["handoff"], generateHandoffDocument });

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const added = userMessage("post-snapshot follow-up");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toContain("handoff plan 1");
			expect(agent.state.messages).toContainEqual(added);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it.each([
			["an unusable document", async () => undefined],
			["a generation timeout", () => Promise.reject(new HandoffTimeoutError(60))],
		])("falls back without re-sending the handoff after %s", async (_label, generate) => {
			const failing = vi.fn<() => Promise<string | undefined>>(generate);
			maintenance = createMaintenance({
				methodOrder: ["handoff", "snapcompact"],
				generateHandoffDocument: failing,
			});
			stubSnapcompact();

			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(defer(THRESHOLD + 2_000)).toBe(false);
			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.method).toBe("snapcompact");
			expect(failing).toHaveBeenCalledTimes(1);

			// The committed compaction starts a new cycle with a fresh handoff attempt.
			appendSummarizableConversation();
			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(failing).toHaveBeenCalledTimes(2);
		});

		it.each([
			["an unusable document", undefined, 1, "snapcompact"],
			["a generation timeout", new HandoffTimeoutError(60), 1, "snapcompact"],
			["a failure a retry can clear", new AIError.ProviderHttpError("Overloaded", 529), 2, "handoff"],
		] as const)("settles an awaited handoff that ends in %s", async (_label, failure, requests, method) => {
			const held = gate();
			let call = 0;
			generateHandoffDocument = vi.fn(async () => {
				if (++call > 1) return `handoff plan ${call}`;
				await held.hold();
				if (failure) throw failure;
				return "";
			});
			maintenance = createMaintenance({ methodOrder: ["handoff", "snapcompact"], generateHandoffDocument });
			stubSnapcompact();

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			held.release();
			await pendingThreshold;
			expect(generateHandoffDocument).toHaveBeenCalledTimes(requests);
			expect(lastCompaction()?.method).toBe(method);
		});

		it("speculates the handoff again after a failure a retry can clear", async () => {
			generateHandoffDocument.mockRejectedValueOnce(new AIError.ProviderHttpError("Overloaded", 529));
			maintenance = createMaintenance({ methodOrder: ["handoff", "snapcompact"], generateHandoffDocument });

			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(defer(THRESHOLD + 2_000)).toBe(true);
			await waitForState("armed");
			await runThreshold(THRESHOLD + 2_000);
			expect(lastCompaction()?.method).toBe("handoff");
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		});

		it("sends a handoff that failed for good again once the context grew well past the failure", async () => {
			generateHandoffDocument.mockRejectedValueOnce(
				new Error("Handoff generation failed: model output ended incomplete (stopReason: length)"),
			);
			const shake = shakeFreeingALittle();
			maintenance = createMaintenance({ methodOrder: ["handoff", "shake"], generateHandoffDocument, shake });

			expect(defer(THRESHOLD + 1_000)).toBe(true);
			await maintenance.speculationCompletion();
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			// Close to the failure, the threshold pass skips the handoff for shake, which frees nothing.
			await runThreshold(THRESHOLD + 2_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
			expect(shake).toHaveBeenCalled();
			// A quarter of the ceiling past the failure, the handoff gets another try and commits.
			await runThreshold(THRESHOLD + 1_000 + THRESHOLD / 4 + 1_000);
			expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.method).toBe("handoff");
		});
	});

	describe("awaiting in-flight speculation at the threshold wall", () => {
		async function holdOrAbort(held: { hold: () => Promise<void> }, signal: AbortSignal | undefined): Promise<void> {
			const settled = Promise.withResolvers<void>();
			const onAbort = () => settled.resolve();
			signal?.addEventListener("abort", onAbort, { once: true });
			void held.hold().then(() => settled.resolve());
			try {
				await settled.promise;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			if (signal?.aborted) throw new Error("aborted");
		}

		it("awaits an in-flight soft speculation at the grace cap and commits it without restarting", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await held.hold();
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const added = userMessage("post-snapshot request");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);
			expect(signals[0]?.aborted).toBe(false);
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(events).toEqual(["auto_compaction_start"]);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("summary 1");
			expect(agent.state.messages).toContainEqual(added);
			expect(maintenance.speculationState).toBe("idle");
			expect(maintenance.isCompacting).toBe(false);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it("awaits an in-flight native Codex remote speculation at the grace cap and replays post-snapshot turns", async () => {
			useModel("openai-codex", "gpt-5.6-sol", ["remote"]);
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await held.hold();
					return {
						summary: `native summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
						preserveData: {
							openaiRemoteCompaction: {
								version: "v2",
								provider: model.provider,
								replacementHistory: [{ type: "compaction_summary", summary: `snapshot ${n}` }],
								usedTokens: 1_000,
							},
						},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
			const added = userMessage("post-snapshot codex turn");
			sessionManager.appendMessage(added);
			expect(defer(THRESHOLD + 8_192)).toBe(false);

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(signals[0]?.aborted).toBe(false);
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.method).toBe("remote");
			expect(lastCompaction()?.providerReplayThroughEntryId).toBe(snapshotLeafId);
			expect(agent.state.messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
			expect(agent.state.messages[1]).toEqual(added);
		});

		it("awaits an in-flight speculation at pre-prompt when the stored branch did not grow", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) await held.hold();
				return {
					summary: `summary ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			// Huge pending prompt jumps past grace cap while the branch itself is unchanged:
			// a fresh blocking pass would summarize the identical branch.
			const pendingThreshold = runThreshold(THRESHOLD + 45_000, 45_000);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("summary 1");
		});

		it("aborts immediately instead of waiting when post-snapshot growth already exceeds recovery headroom", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await holdOrAbort(held, signal);
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			// Giant post-snapshot reply pushes even an empty-summary splice above the 40k recovery band.
			sessionManager.appendMessage(assistantMessage("large-tail-token ".repeat(45_000), model));

			// Completes without releasing `held`: the doomed speculation is aborted up front.
			await runThreshold(THRESHOLD + 40_000);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			held.release();
		});

		it.each([
			[
				"branch rewind",
				() => {
					rewindLastReply();
					sessionManager.appendMessage(assistantMessage("rewritten branch", model));
				},
			],
			[
				"reset boundary",
				() => {
					sessionManager.appendResetBoundary();
					appendSummarizableConversation();
				},
			],
		] as const)("aborts immediately instead of waiting after %s", async (_label, mutateBranch) => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			let call = 0;
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					const n = ++call;
					signals.push(signal);
					if (n === 1) await holdOrAbort(held, signal);
					return {
						summary: `summary ${n}`,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			mutateBranch();

			await runThreshold(THRESHOLD + 8_192);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			held.release();
		});

		it("aborts immediately instead of waiting when method order switched to snapcompact", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockImplementation(async (preparation, _m, _k, _c, signal) => {
					signals.push(signal);
					await holdOrAbort(held, signal);
					return {
						summary: "summary 1",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				});
			const snapSpy = stubSnapcompact();

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

			await runThreshold(THRESHOLD + 8_192);
			expect(signals[0]?.aborted).toBe(true);
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(snapSpy).toHaveBeenCalledTimes(1);
			expect(lastCompaction()?.summary).toBe("snapcompact archive");
			held.release();
		});

		it("advances directly to the next method when an awaited remote speculation fails permanently", async () => {
			useModel("anthropic", "claude-sonnet-4-6", ["remote", "soft"]);
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					throw LENGTH_FAILURE();
				}
				return {
					summary: `soft fallback ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			// Did not re-send the failed remote method; went straight to soft.
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()).toMatchObject({ method: "soft", summary: "soft fallback 2" });
		});

		it("falls back to blocking compaction when an awaited speculation fails transiently", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					throw new Error("transient network error");
				}
				return {
					summary: `summary ${n}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("summary 2");
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
		});

		it("falls back to blocking compaction when an awaited speculation arms with an oversized summary", async () => {
			const held = gate();
			let call = 0;
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
				const n = ++call;
				if (n === 1) {
					await held.hold();
					return {
						summary: "oversized summary ".repeat(45_000),
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					};
				}
				return {
					summary: "compact fallback summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;
			sessionManager.appendMessage(userMessage("small post-snapshot turn"));

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(compactSpy).toHaveBeenCalledTimes(1);

			held.release();
			await pendingThreshold;
			expect(compactSpy).toHaveBeenCalledTimes(2);
			expect(lastCompaction()?.summary).toBe("compact fallback summary");
		});

		it("stops waiting cleanly on abortCompaction and aborts the background speculation", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, _m, _k, _c, signal) => {
				signals.push(signal);
				await holdOrAbort(held, signal);
				return {
					summary: "summary 1",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			maintenance.abortCompaction();
			await pendingThreshold;
			expect(signals[0]?.aborted).toBe(true);
			expect(maintenance.isCompacting).toBe(false);
			expect(maintenance.speculationState).toBe("idle");
			expect(compactions()).toHaveLength(0);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);
			held.release();
		});

		it("stops waiting cleanly on abortAutomaticCompaction without killing the background speculation", async () => {
			const held = gate();
			const signals: Array<AbortSignal | undefined> = [];
			vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, _m, _k, _c, signal) => {
				signals.push(signal);
				await held.hold();
				return {
					summary: "summary 1",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			});

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await held.started;

			const pendingThreshold = runThreshold(THRESHOLD + 8_192);
			for (let i = 0; i < 10 && !maintenance.isCompacting; i++) await Promise.resolve();
			expect(maintenance.isCompacting).toBe(true);

			maintenance.abortAutomaticCompaction();
			await pendingThreshold;
			expect(signals[0]?.aborted).toBe(false);
			expect(maintenance.isCompacting).toBe(false);
			expect(maintenance.speculationState).toBe("running");
			expect(compactions()).toHaveLength(0);
			expect(events).toEqual(["auto_compaction_start", "auto_compaction_end"]);

			// Background speculation finishes arming on its own afterwards.
			held.release();
			await waitForState("armed");
		});
	});
});

describe("resolveSpeculationMethod", () => {
	it("prepares a handoff in the background under the upstream order when a vision model has no server compaction", () => {
		const settings = cfgCompaction.get(
			Settings.isolated({
				"compaction.methodOrder": ["remote", "handoff", "snapcompact", "spotlight", "shake", "smolscan", "soft"],
			}),
		);
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-6"), settings)).toBe("remote");
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBe("handoff");
	});

	it("speculates past snapcompact when the model's wire strips image input", () => {
		const settings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }));
		// Same declared input; only the second drops images on the wire.
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBeUndefined();
		expect(resolveSpeculationMethod(getBundledModel("fireworks", "deepseek-v4-flash"), settings)).toBe("soft");
	});
});
