import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, UserMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { type CompactionMethod, resolveSpeculationMethod } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptCacheModelKey } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import * as snapcompactModule from "@oh-my-pi/snapcompact";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FullReadStorage } from "./session/resume-tail-fixture";
import { captureHistoryFailureSink, macrotask } from "./helpers/history-failure";

import {
	cfgCompaction,
	cfgCompactionAsyncEnabled,
	cfgCompactionMethodOrder,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const VISIBLE_RESUME_PADDING = "test.visible-resume.padding";
registerCarryRule(VISIBLE_RESUME_PADDING, "none");

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;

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
	let agent: Agent;
	let events: string[];
	/** The automatic compaction end events the passes emitted, as emitted. */
	let compactionEnds: object[];

	function appendSummarizableConversation(): void {
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("response ".repeat(8_000), model));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage("final response", model));
	}

	let maintenanceSettings: Settings;

	function createMaintenance(
		options: {
			asyncEnabled?: boolean;
			methodOrder?: CompactionMethod[];
			experimental?: boolean;
			recoveryTools?: boolean;
			requiresVisibleCompaction?: () => boolean;
			abort?: SessionMaintenanceHost["abort"];
			obfuscateTextForProvider?: (text: string | undefined) => string | undefined;
			obfuscatePreparationForProvider?: <T>(preparation: T) => T;
			convertToLlmForSideRequest?: (messages: AgentMessage[]) => never;
			buildLiveProviderContext?: (summarized: AgentMessage[], retained: AgentMessage[]) => Promise<Context>;
			persistTurnMessagesForMidRunCompaction?: () => Promise<boolean>;
			generateHandoffDocument?: (
				focus: string,
				options?: { autoTriggered?: boolean; signal?: AbortSignal },
			) => Promise<{ document: string } | undefined>;
			settings?: Record<string, unknown>;
			host?: Partial<SessionMaintenanceHost>;
		} = {},
	): SessionMaintenance {
		agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": options.asyncEnabled ?? true,
			"compaction.methodOrder": options.methodOrder ?? ["soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": options.experimental ?? false,
			...options.settings,
		});
		maintenanceSettings = settings;
		const host = {
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("The compact seam should be used instead of the side stream");
			},
			providerSessionState: new Map(),
			requiresVisibleCompaction: options.requiresVisibleCompaction,
			buildVisibleCompactionContext: async () =>
				sessionManager.buildSessionContext({ model, allowOpenAiNativeCompactionReplay: false }),
			preferWebsockets: () => undefined,
			model: () => model,
			thinkingLevel: () => undefined,
			isDisposed: () => false,
			isStreaming: () => false,
			isGeneratingHandoff: () => false,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => options.recoveryTools ?? true,
			queueExperimentalContextNotesReminder: () => events.push("notes-reminder"),
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			goalModeState: () => undefined,
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			memoryBackendSession: () => undefined,
			emitSessionEvent: async (event: { type: string }) => {
				events.push(event.type);
				if (event.type === "auto_compaction_end") compactionEnds.push(event);
			},
			emitNotice: () => {},
			scheduleAgentContinue: () => {},
			scheduleCompactionContinuation: () => false,
			persistTurnMessagesForMidRunCompaction: options.persistTurnMessagesForMidRunCompaction ?? (async () => false),
			findLastAssistantMessage: () => undefined,
			disconnectFromAgent: () => {},
			reconnectToAgent: () => {},
			drainStrandedQueuedMessages: () => {},
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			persistEvalStateContext: () => {},
			convertToLlmForSideRequest:
				options.convertToLlmForSideRequest ?? ((messages: AgentMessage[]) => messages as never),
			buildLiveProviderContext:
				options.buildLiveProviderContext ?? (async (): Promise<Context> => ({ messages: [] })),
			obfuscateTextForProvider: options.obfuscateTextForProvider ?? ((text: string | undefined) => text),
			obfuscatePreparationForProvider:
				options.obfuscatePreparationForProvider ?? (<T>(preparation: T) => preparation),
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
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
			generateHandoffDocument: options.generateHandoffDocument ?? (async () => undefined),
			removeAssistantMessageFromActiveContext: () => {},
			dropPersistedAssistantTurn: async () => undefined,
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			parseRetryAfterMsFromError: () => undefined,
			setModelTemporary: async () => {},
			abort: options.abort ?? (async () => {}),
			abortHandoff: () => {},
			// No route cools here: a summary request's route is the first model it names that was not tried.
			chooseSideRoute: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
				models.find(model => !tried.has(formatModelStringWithRouting(model))),
			sideRouteServes: async (models: readonly Model[], _signal: AbortSignal, tried: ReadonlySet<string>) =>
				models.some(model => !tried.has(formatModelStringWithRouting(model))),
			...options.host,
		} as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	async function waitForState(state: "idle" | "running" | "armed"): Promise<void> {
		for (let microtask = 0; microtask < 100 && maintenance.speculationState !== state; microtask++) {
			await Promise.resolve();
		}
		if (maintenance.speculationState !== state) {
			throw new Error(`Speculation did not become ${state}`);
		}
	}

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		defaultModel = { ...bundled, contextWindow: CONTEXT_WINDOW };
		model = defaultModel;
	});

	beforeEach(() => {
		model = defaultModel;
		sessionManager = SessionManager.inMemory();
		events = [];
		compactionEnds = [];
		appendSummarizableConversation();
		maintenance = createMaintenance();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	it("reminds only near threshold once per experimental window, including the first and reset windows", async () => {
		maintenance = createMaintenance({ experimental: true });
		const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(events).not.toContain("notes-reminder");
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		maintenance.resetForNewPrompt();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 1, CONTEXT_WINDOW);
		expect(events.filter(event => event === "notes-reminder")).toHaveLength(1);
		expect(maintenance.speculationState).toBe("idle");

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});
		expect(sessionManager.getEntries().findLast(entry => entry.type === "compaction")?.details).toEqual({
			kind: "experimental-context-rollover",
			version: 1,
		});
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(events.filter(event => event === "notes-reminder")).toHaveLength(2);
		sessionManager.appendResetBoundary();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(events.filter(event => event === "notes-reminder")).toHaveLength(3);
		expect(network).not.toHaveBeenCalled();
	});

	/**
	 * Of a session resumed from its newest compaction, the requirement for visible-only compaction is read from what the
	 * open holds: the branch facts' record for a replacement's reasoning boundary from before the cut, and the prompt
	 * records from the cut on. Where that read meets the history fence, the entries before the cut are read once, and
	 * the requirement is read again. Either way a remote compaction the requirement rules out is not taken from an
	 * armed speculation and not sent, as after a full open.
	 */
	describe("in a session resumed from its newest compaction", () => {
		const VISIBLE_COMPACTION_CHECK =
			"check whether compaction must stay visible-only against the entries before the cut";
		const REFUSED = "Remote compaction cannot replay history across a system prompt replacement.";
		const tempDirs: TempDir[] = [];
		const opened: SessionManager[] = [];
		/** Whether a prepared run opts in to replacing the system prompt prefix. */
		let replacementPrepared = false;

		afterEach(async () => {
			replacementPrepared = false;
			for (const manager of opened.splice(0)) await manager.close().catch(() => undefined);
			await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
		});

		/** The record a provider-accepted system prompt replacement leaves: its leading blocks and reasoning boundary. */
		function appendReplacementRecord(manager: SessionManager): void {
			manager.appendCustomEntry(SYSTEM_PROMPT_CUSTOM_TYPE, {
				modelKey: promptCacheModelKey(model, undefined),
				digest: "replaced",
				blocks: ["replaced policy"],
				reasoningBoundary: { through: Date.now(), epoch: "replacement-epoch" },
			});
		}

		/**
		 * An OpenAI session on file storage whose resume reads it from its newest compaction on: a large conversation
		 * before the compaction's cut, a replacement's record there with `boundaryBeforeCut`, the compaction (an
		 * OpenAI-native one with `native`), and summarizable turns after it. Its bytes let each open start from them.
		 */
		async function writeSession(options: {
			boundaryBeforeCut?: boolean;
			native?: boolean;
		}): Promise<{ file: string; dir: string; bytes: Uint8Array }> {
			const bundled = getBundledModel("openai", "gpt-5");
			if (!bundled) throw new Error("Expected built-in OpenAI model");
			model = { ...bundled, contextWindow: CONTEXT_WINDOW };
			authStorage.keys.setRuntime("openai", "test-key");
			const root = TempDir.createSync("@pi-visible-resume-");
			tempDirs.push(root);
			const dir = path.join(root.path(), "sessions");
			const writer = SessionManager.create(root.path(), dir, new FileSessionStorage(), { suppressBreadcrumb: true });
			await writer.ensureOnDisk();
			// Uncarried padding puts the cut past the tail window, so the reopen reads from the compaction on.
			for (let index = 0; index < 4; index++) {
				writer.appendCustomEntry(VISIBLE_RESUME_PADDING, { value: "x".repeat(400_000) });
			}
			writer.appendMessage(userMessage("conversation"));
			writer.appendMessage(assistantMessage("response", model));
			if (options.boundaryBeforeCut) appendReplacementRecord(writer);
			const kept = writer.appendMessage(userMessage("kept request"));
			await writer.flush();
			const nativeItem = { type: "compaction", encrypted_content: "opaque" };
			writer.appendCompaction("earlier summary", undefined, kept, 10_000, {
				preserveData: options.native
					? {
							openaiRemoteCompaction: {
								provider: model.provider,
								replacementHistory: [nativeItem],
								compactionItem: nativeItem,
							},
						}
					: undefined,
			});
			writer.appendMessage(assistantMessage("after the cut ".repeat(200), model));
			writer.appendMessage(userMessage("next request ".repeat(200)));
			writer.appendMessage(assistantMessage("final response", model));
			await writer.close();
			const file = writer.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");
			return { file, dir, bytes: await Bun.file(file).bytes() };
		}

		/** What {@link SessionManager.historyFallbacks} counted since `before`, by reason. */
		function fallbacksSince(before: Record<string, number>): Record<string, number> {
			const counted: Record<string, number> = {};
			for (const [reason, count] of Object.entries(SessionManager.historyFallbacks)) {
				const moved = count - (before[reason] ?? 0);
				if (moved > 0) counted[reason] = moved;
			}
			return counted;
		}

		/**
		 * `run` on `session` opened from its newest compaction on, then on `session` opened whole
		 * ({@link FullReadStorage}), each from its stored bytes, with the history loads counted while it ran. The host's
		 * requirement is the append-only prompt's over the reopened session: the prompt records from the epoch on for a
		 * prepared replacement ({@link replacementPrepared}), and the branch facts for a replacement's reasoning boundary.
		 */
		async function onBothOpens<T>(
			session: { file: string; dir: string; bytes: Uint8Array },
			asyncEnabled: boolean,
			run: () => Promise<T>,
		): Promise<{ result: T; fallbacks: Record<string, number> }[]> {
			const runs: { result: T; fallbacks: Record<string, number> }[] = [];
			for (const full of [false, true]) {
				await Bun.write(session.file, session.bytes);
				sessionManager = await SessionManager.open(
					session.file,
					session.dir,
					full ? new FullReadStorage() : new FileSessionStorage(),
					{ suppressBreadcrumb: true },
				);
				opened.push(sessionManager);
				expect(sessionManager.isHistoryLoaded()).toBe(full);
				replacementPrepared = false;
				const prompt = new AppendOnlySystemPrompt(sessionManager);
				const priorTurns = [assistantMessage("earlier turn", model)];
				maintenance = createMaintenance({
					asyncEnabled,
					methodOrder: ["remote"],
					requiresVisibleCompaction: () =>
						prompt.replaces(model, ["replaced policy"], replacementPrepared, priorTurns) ||
						prompt.hasReasoningBoundary(model),
				});
				const before = { ...SessionManager.historyFallbacks };
				const result = await run();
				runs.push({ result, fallbacks: fallbacksSince(before) });
				vi.restoreAllMocks();
				await sessionManager.close();
			}
			return runs;
		}

		/**
		 * Builds the context for an Anthropic model, which cannot replay the newest, OpenAI-native compaction. Of a
		 * session read from that compaction on, the build meets the history fence, and the cut stays computed for that
		 * model, so a read of the entries from the cut on meets the fence too.
		 */
		function buildContextForAnthropic(): void {
			try {
				sessionManager.buildSessionContext({ model: defaultModel });
			} catch (error) {
				if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
			}
		}

		/** Whether a read of the entries from the cut on meets the history fence. */
		function fromCutFenced(): boolean {
			try {
				sessionManager.getBranchFromCut();
				return false;
			} catch (error) {
				if (error instanceof SessionHistoryNotLoadedError) return true;
				throw error;
			}
		}

		function latestCompaction(): { summary?: string; method?: string } {
			const entry = sessionManager.getLoadedBranch().findLast(item => item.type === "compaction");
			return entry?.type === "compaction" ? { summary: entry.summary, method: entry.method } : {};
		}

		// If this regresses, a resumed session compacts remotely across a provider-accepted replacement whose reasoning
		// boundary lies before the cut, where a full open compacts locally, or it reads the whole session to decide.
		it("decides from the cut, reading no history, that a reasoning boundary before it rules out remote compaction, as a full open does", async () => {
			const session = await writeSession({ boundaryBeforeCut: true });
			const runs = await onBothOpens(session, false, async () => {
				const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
					summary: "local summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				}));
				await maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				});
				return {
					remoteRequested: compactSpy.mock.calls.map(([preparation]) => preparation.settings.remoteEnabled),
					committed: latestCompaction(),
					historyLoaded: sessionManager.isHistoryLoaded(),
				};
			});

			const local = { remoteRequested: [false], committed: { summary: "local summary", method: "soft" } };
			expect(runs).toEqual([
				{ result: { ...local, historyLoaded: false }, fallbacks: {} },
				{ result: { ...local, historyLoaded: true }, fallbacks: {} },
			]);
		});

		// If this regresses, a resumed session's pass fails on the history fence, or decides without the entries before
		// the cut and applies a remote result across a prepared replacement, where a full open discards it.
		it("reads the history once where the pass's check meets the fence, then discards a remote result armed before a replacement, as a full open does", async () => {
			const session = await writeSession({ native: true });
			const runs = await onBothOpens(session, true, async () => {
				let invocation = 0;
				const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
					summary: `summary ${++invocation}`,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				}));
				maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
				await waitForState("armed");
				replacementPrepared = true;
				buildContextForAnthropic();
				const fenced = fromCutFenced();
				await maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				});
				return {
					fenced,
					remoteRequested: compactSpy.mock.calls.map(([preparation]) => preparation.settings.remoteEnabled),
					committed: latestCompaction(),
				};
			});

			const discarded = { remoteRequested: [true, false], committed: { summary: "summary 2", method: "soft" } };
			expect(runs).toEqual([
				{ result: { ...discarded, fenced: true }, fallbacks: { [VISIBLE_COMPACTION_CHECK]: 1 } },
				{ result: { ...discarded, fenced: false }, fallbacks: {} },
			]);
		});

		// If this regresses, a resumed session's remote request fails on the history fence, or goes out across a
		// replacement prepared while the pass built it, where a full open refuses it. The probe the transport reads at the
		// send reads closed on the fence, and the hold then reads the history.
		it("reads the history once where the dispatch check meets the fence, then refuses the remote request, as a full open does", async () => {
			const session = await writeSession({ native: true });
			const runs = await onBothOpens(session, false, async () => {
				const dispatches: { fenced: boolean; closed?: boolean; remote?: boolean; outcome: string }[] = [];
				vi.spyOn(compactionModule, "compact").mockImplementation(
					async (preparation, _model, _apiKey, _instructions, _signal, options) => {
						replacementPrepared = true;
						buildContextForAnthropic();
						const fenced = fromCutFenced();
						const closed = options?.beforeDispatch?.isClosed?.();
						const outcome = await Promise.resolve(options?.beforeDispatch?.()).then(
							() => "sent",
							(error: Error) => error.message,
						);
						dispatches.push({ fenced, closed, remote: preparation.settings.remoteEnabled, outcome });
						throw new Error("the test sends nothing");
					},
				);
				await maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				});
				return dispatches[0];
			});

			const refused = { closed: true, remote: true, outcome: REFUSED };
			expect(runs).toEqual([
				{ result: { ...refused, fenced: true }, fallbacks: { [VISIBLE_COMPACTION_CHECK]: 1 } },
				{ result: { ...refused, fenced: false }, fallbacks: {} },
			]);
		});

		// If this regresses, a speculation start or a threshold deferral that met the visible-only check's fence and so
		// left the decision to the threshold pass shows that fence as an error in a healthy resumed session, or the pass
		// no longer reads the history that answers it.
		it("leaves the speculation start's and the deferral's fence to the threshold pass, which answers them, reporting nothing", async () => {
			const session = await writeSession({ native: true });
			const sink = captureHistoryFailureSink();
			try {
				const runs = await onBothOpens(session, true, async () => {
					vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
						summary: "summary",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					}));
					replacementPrepared = true;
					buildContextForAnthropic();
					const fenced = fromCutFenced();
					// The test's own reads above swallow their fences, and earlier tests' sessions can still flush into this
					// sink: only the fences maintenance itself met count.
					const reported = () =>
						sink.reports.filter(report => report.error.stack?.includes("session-maintenance.ts") === true).length;
					maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
					maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
					// A turn ends before the threshold pass runs.
					sessionManager.reportUndeliveredHistoryFailures();
					await macrotask();
					const reportedBeforePass = reported();
					await maintenance.runAutoCompaction("threshold", false, {
						triggerContextTokens: THRESHOLD + 1_000,
						owner: "maintenance",
					});
					sessionManager.flushHistoryFailures();
					return { fenced, reportedBeforePass, reported: reported() };
				});

				expect(runs[0]).toEqual({
					result: { fenced: true, reportedBeforePass: 0, reported: 0 },
					fallbacks: { [VISIBLE_COMPACTION_CHECK]: 1 },
				});
				expect(runs[1]?.result).toEqual({ fenced: false, reportedBeforePass: 0, reported: 0 });
			} finally {
				sink.restore();
			}
		});

		// If this regresses, a session closed before the threshold pass ran shows the fence the speculation start left to
		// that pass as an error, though nothing was decided on it and nothing is lost.
		it("drops the speculation start's fence unreported where the session closes before the threshold pass", async () => {
			const session = await writeSession({ native: true });
			const sink = captureHistoryFailureSink();
			try {
				const runs = await onBothOpens(session, true, async () => {
					replacementPrepared = true;
					buildContextForAnthropic();
					const fenced = fromCutFenced();
					maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
					sessionManager.reportUndeliveredHistoryFailures();
					await macrotask();
					await sessionManager.close();
					return {
						fenced,
						reported: sink.reports.filter(
							report => report.error.stack?.includes("session-maintenance.ts") === true,
						).length,
					};
				});

				expect(runs.map(run => run.result)).toEqual([
					{ fenced: true, reported: 0 },
					{ fenced: false, reported: 0 },
				]);
			} finally {
				sink.restore();
			}
		});

		describe("where the check of an armed result meets the fence", () => {
			const ARMED_SPECULATION_CHECK = "check an armed speculation against the entries before the cut";

			/**
			 * Arms a speculation, then makes its check's projection meet the fence: the model-context record holds none of
			 * the loaded branch whole, so the branch's context cannot be built without the entries before the cut. Answers
			 * how many projections met it.
			 */
			async function armThenFence(): Promise<() => number> {
				vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
					summary: "summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				}));
				maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
				await waitForState("armed");
				const manager = sessionManager;
				const readReducer = manager.readReducer.bind(manager) as (...args: unknown[]) => unknown;
				let fenced = 0;
				vi.spyOn(manager, "readReducer").mockImplementation(((...args: unknown[]) => {
					const [reducer, query] = args as [{ id: string }, unknown];
					if (reducer.id !== "core.model-context" || !Array.isArray(query)) return readReducer(...args);
					fenced++;
					return undefined;
				}) as typeof manager.readReducer);
				return () => fenced;
			}

			// If this regresses, the grace-ready check of an armed result that met the fence shows it as an error at a
			// turn's end, or the claim no longer reads the history that answers it.
			it("holds the grace-ready check's fence for the threshold pass's claim, which answers it, reporting nothing", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = () =>
					sink.reports.filter(report => report.error.message.includes("before its first held entry")).length;
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = await armThenFence();
						const deferred = maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
						sessionManager.reportUndeliveredHistoryFailures();
						await macrotask();
						const reportedBeforePass = reported();
						await maintenance.runAutoCompaction("threshold", false, {
							triggerContextTokens: THRESHOLD + 1_000,
							owner: "maintenance",
						});
						sessionManager.flushHistoryFailures();
						return {
							deferred,
							fenced: fenced() > 0,
							reportedBeforePass,
							reported: reported(),
							committed: latestCompaction(),
						};
					});

					const committed = { summary: "summary", method: "remote" };
					expect(runs).toEqual([
						{
							result: { deferred: false, fenced: true, reportedBeforePass: 0, reported: 0, committed },
							fallbacks: { [ARMED_SPECULATION_CHECK]: 1 },
						},
						{
							result: { deferred: false, fenced: false, reportedBeforePass: 0, reported: 0, committed },
							fallbacks: {},
						},
					]);
				} finally {
					sink.restore();
				}
			});

			// If this regresses, a session closed before the threshold pass shows the grace-ready check's held fence as an
			// error, though the pass that would have decided on it never ran.
			it("drops the grace-ready check's fence unreported where the session closes before the threshold pass", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = await armThenFence();
						const deferred = maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
						await sessionManager.close();
						return {
							deferred,
							fenced: fenced() > 0,
							reported: sink.reports.filter(report =>
								report.error.message.includes("before its first held entry"),
							).length,
						};
					});

					expect(runs.map(run => run.result)).toEqual([
						{ deferred: false, fenced: true, reported: 0 },
						{ deferred: false, fenced: false, reported: 0 },
					]);
				} finally {
					sink.restore();
				}
			});

			// If this regresses, a claim whose read of the entries before the cut loads and whose check then throws leaves
			// the grace-ready check's fence pending, so no turn end reports it.
			it("reports the grace-ready check's fence where the claim's read loads and its check then throws", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = () =>
					sink.reports.filter(report => report.error.message.includes("before its first held entry")).length;
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = await armThenFence();
						maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
						const manager = sessionManager;
						const getBranchFromCut = manager.getBranchFromCut.bind(manager);
						vi.spyOn(manager, "getBranchFromCut").mockImplementation(() => {
							if (manager.isHistoryLoaded()) throw new Error("the branch cannot be read");
							return getBranchFromCut();
						});
						await maintenance
							.runAutoCompaction("threshold", false, {
								triggerContextTokens: THRESHOLD + 1_000,
								owner: "maintenance",
							})
							.catch(() => {});
						manager.reportUndeliveredHistoryFailures();
						await macrotask();
						return { fenced: fenced() > 0, reported: reported() };
					});

					expect(runs[0]?.result).toEqual({ fenced: true, reported: 1 });
				} finally {
					sink.restore();
				}
			});

			// If this regresses, a claim whose read resolved without the older entries checks once more, meets the fence
			// again and holds it for a later check that never comes.
			it("reads again where the claim's read left the older entries unread and its check meets the fence again", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = () =>
					sink.reports.filter(report => report.error.message.includes("before its first held entry")).length;
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = await armThenFence();
						maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
						const manager = sessionManager;
						const load = manager.loadHistory.bind(manager);
						let loads = 0;
						vi.spyOn(manager, "loadHistory").mockImplementation(async reason => {
							// The first read resolves without the older entries, as one a session switch overtook does.
							if (++loads === 1) return;
							return load(reason);
						});
						await maintenance.runAutoCompaction("threshold", false, {
							triggerContextTokens: THRESHOLD + 1_000,
							owner: "maintenance",
						});
						manager.reportUndeliveredHistoryFailures();
						await macrotask();
						return { fenced: fenced() > 0, loads, reported: reported() };
					});

					// The claim itself reads the older entries a second time and keeps the armed result.
					expect(runs[0]).toEqual({
						result: { fenced: true, loads: 2, reported: 0 },
						fallbacks: { [ARMED_SPECULATION_CHECK]: 1 },
					});
				} finally {
					sink.restore();
				}
			});

			// If this regresses, an armed check that meets a fence with the history loaded holds it as a decision left to
			// a later check, so no turn end reports a fence no load can answer.
			it("reports a fence the armed check meets with the history loaded", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = () =>
					sink.reports.filter(report => report.error.message.includes("read a branch the load left")).length;
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = await armThenFence();
						maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW);
						const manager = sessionManager;
						const getLoadedBranch = manager.getLoadedBranch.bind(manager);
						let thrown = false;
						// The armed check's projection, the first loaded-branch read once the claim's load has run.
						vi.spyOn(manager, "getLoadedBranch").mockImplementation(() => {
							if (!manager.isHistoryLoaded() || thrown) return getLoadedBranch();
							thrown = true;
							throw manager.heldHistoryNotLoaded("read a branch the load left");
						});
						await maintenance
							.runAutoCompaction("threshold", false, {
								triggerContextTokens: THRESHOLD + 1_000,
								owner: "maintenance",
							})
							.catch(() => {});
						manager.reportUndeliveredHistoryFailures();
						await macrotask();
						return { fenced: fenced() > 0, reported: reported() };
					});

					expect(runs[0]?.result).toEqual({ fenced: true, reported: 1 });
				} finally {
					sink.restore();
				}
			});
		});

		describe("where the threshold pass reads the entries before the cut for the visible-only check", () => {
			// The pass meets its fence ten frames below maintenance: only a longer stack tells it from the test's own reads.
			let stackTraceLimit: number;
			beforeAll(() => {
				stackTraceLimit = Error.stackTraceLimit;
				Error.stackTraceLimit = 50;
			});
			afterAll(() => {
				Error.stackTraceLimit = stackTraceLimit;
			});
			const reportedBy = (sink: ReturnType<typeof captureHistoryFailureSink>) => () =>
				sink.reports.filter(report => report.error.stack?.includes("session-maintenance.ts") === true).length;

			/** Leaves the visible-only check's fence to the threshold pass, as a speculation start does. */
			function deferVisibleFence(): boolean {
				replacementPrepared = true;
				buildContextForAnthropic();
				const fenced = fromCutFenced();
				maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
				return fenced;
			}

			// If this regresses, a pass whose read loads and whose check then throws leaves its fence pending, so no turn
			// end reports it.
			it("reports the fence where the read loads and the check then throws", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = reportedBy(sink);
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = deferVisibleFence();
						const manager = sessionManager;
						const replaces = AppendOnlySystemPrompt.prototype.replaces;
						vi.spyOn(AppendOnlySystemPrompt.prototype, "replaces").mockImplementation(function (
							this: AppendOnlySystemPrompt,
							...args: Parameters<AppendOnlySystemPrompt["replaces"]>
						) {
							if (manager.isHistoryLoaded()) throw new Error("the replacement's policy cannot be read");
							return replaces.apply(this, args);
						});
						await maintenance
							.runAutoCompaction("threshold", false, {
								triggerContextTokens: THRESHOLD + 1_000,
								owner: "maintenance",
							})
							.catch(() => {});
						manager.reportUndeliveredHistoryFailures();
						await macrotask();
						return { fenced, reported: reported() };
					});

					expect(runs[0]?.result).toEqual({ fenced: true, reported: 1 });
				} finally {
					sink.restore();
				}
			});

			// If this regresses, closing a healthy resumed session while its threshold pass reads the older entries
			// reports that pass's fence as an error, though the close ended the pass and nothing waited for its answer.
			it("drops the pass's fence unreported where the session closes during the read", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = reportedBy(sink);
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = deferVisibleFence();
						const manager = sessionManager;
						const gate = Promise.withResolvers<void>();
						const load = manager.loadHistory.bind(manager);
						const loading = Promise.withResolvers<void>();
						vi.spyOn(manager, "loadHistory").mockImplementation(async reason => {
							loading.resolve();
							await gate.promise;
							return load(reason);
						});
						const pass = maintenance
							.runAutoCompaction("threshold", false, {
								triggerContextTokens: THRESHOLD + 1_000,
								owner: "maintenance",
							})
							.catch(() => {});
						if (fenced) await loading.promise;
						await manager.close();
						const reportedAtClose = reported();
						gate.resolve();
						await pass;
						return { fenced, reportedAtClose };
					});

					expect(runs.map(run => run.result)).toEqual([
						{ fenced: true, reportedAtClose: 0 },
						{ fenced: false, reportedAtClose: 0 },
					]);
				} finally {
					sink.restore();
				}
			});

			// If this regresses, a pass whose load failed before the close loses its fence at the close.
			it("reports the pass's fence where its load failed before the close", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = reportedBy(sink);
				try {
					const runs = await onBothOpens(session, true, async () => {
						const fenced = deferVisibleFence();
						const manager = sessionManager;
						vi.spyOn(manager, "loadHistory").mockRejectedValue(new Error("the older entries cannot be read"));
						await maintenance
							.runAutoCompaction("threshold", false, {
								triggerContextTokens: THRESHOLD + 1_000,
								owner: "maintenance",
							})
							.catch(() => {});
						await manager.close();
						return { fenced, reported: reported() };
					});

					expect(runs[0]?.result).toEqual({ fenced: true, reported: 1 });
				} finally {
					sink.restore();
				}
			});

			// If this regresses, a manual /compact whose check after aborting the turn meets the fence runs that check as
			// the session's own maintenance, so a close during its load drops the fence the /compact caller awaits.
			it("reports the fence of a manual compaction's check after its abort where the session closes during the read", async () => {
				const session = await writeSession({ native: true });
				const sink = captureHistoryFailureSink();
				const reported = reportedBy(sink);
				await Bun.write(session.file, session.bytes);
				sessionManager = await SessionManager.open(session.file, session.dir, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const manager = sessionManager;
				try {
					replacementPrepared = false;
					const prompt = new AppendOnlySystemPrompt(manager);
					const priorTurns = [assistantMessage("earlier turn", model)];
					maintenance = createMaintenance({
						methodOrder: ["remote"],
						requiresVisibleCompaction: () =>
							prompt.replaces(model, ["replaced policy"], replacementPrepared, priorTurns) ||
							prompt.hasReasoningBoundary(model),
						// The abort leaves a replacement the check must read the older entries to judge.
						abort: async () => {
							replacementPrepared = true;
						},
					});
					const gate = Promise.withResolvers<void>();
					const loading = Promise.withResolvers<void>();
					const load = manager.loadHistory.bind(manager);
					vi.spyOn(manager, "loadHistory").mockImplementation(async reason => {
						loading.resolve();
						await gate.promise;
						return load(reason);
					});
					buildContextForAnthropic();
					const compacting = maintenance.compact().catch(() => {});
					await loading.promise;
					await manager.close();
					const reportedAtClose = reported();
					gate.resolve();
					await compacting;
					expect(reportedAtClose).toBe(1);
				} finally {
					vi.restoreAllMocks();
					sink.restore();
					await manager.close();
				}
			});
		});
	});

	it("rolls over past a native boundary when abort clears a pending system prompt replacement", async () => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		const lastUser = sessionManager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "user");
		if (!lastUser) throw new Error("Expected a retained user message");
		const nativeItem = { type: "compaction", encrypted_content: "old-opaque-state" };
		sessionManager.appendCompaction("Native placeholder", undefined, lastUser.id, THRESHOLD, {
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [nativeItem],
					compactionItem: nativeItem,
				},
			},
		});
		let pendingReplacement = false;
		maintenance = createMaintenance({
			experimental: true,
			methodOrder: ["remote"],
			requiresVisibleCompaction: () => pendingReplacement,
			abort: async () => {
				pendingReplacement = false;
			},
		});

		await expect(maintenance.compact()).rejects.toThrow("already rolled over");
		pendingReplacement = true;
		await maintenance.compact();

		expect(sessionManager.getEntries().findLast(entry => entry.type === "compaction")).toMatchObject({
			details: { kind: "experimental-context-rollover", version: 1 },
		});
		expect(JSON.stringify(agent.state.messages)).not.toContain("old-opaque-state");
	});

	it.each(["pre-prompt", "idle"])("measures visible history before %s compaction", async phase => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: 24_000 };
		authStorage.keys.setRuntime("openai", "test-key");
		const kept = sessionManager.appendMessage(userMessage("latest request"));
		const nativeItem = { type: "compaction", encrypted_content: "old-opaque-state" };
		sessionManager.appendCompaction("Native placeholder", undefined, kept, 0, {
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [
						{ role: "user", content: [{ type: "input_text", text: "cached fragment ".repeat(100) }] },
						nativeItem,
					],
					compactionItem: nativeItem,
				},
			},
		});
		maintenance = createMaintenance({ asyncEnabled: false, requiresVisibleCompaction: () => true });
		agent.replaceMessages(sessionManager.buildSessionContext({ model }).messages);
		const summary = "visible history summary ".repeat(300);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 0,
			details: {},
		}));

		if (phase === "pre-prompt") await maintenance.runPrePromptCompactionIfNeeded([userMessage("new request")]);
		else await maintenance.runAutoCompaction("idle", false, { owner: "maintenance" });

		expect(sessionManager.getEntries().findLast(entry => entry.type === "compaction")).toMatchObject({
			method: "soft",
			summary,
		});
	});

	it("keeps legacy speculation when experimental recovery tools are unavailable", async () => {
		maintenance = createMaintenance({ experimental: true, recoveryTools: false });
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "legacy summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).not.toContain("notes-reminder");
	});

	it("does not call the summarizer below the speculative band, then arms inside it", async () => {
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "speculative summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START - 1, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("does not recall unused memory while arming native Codex compaction", async () => {
		const bundled = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!bundled) throw new Error("Expected built-in Codex model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai-codex", "test-key");
		maintenance = createMaintenance({ methodOrder: ["remote"] });
		cfgMemoryBackend.override(maintenanceSettings, "hindsight");
		const recallSpy = vi.spyOn(hindsightBackend, "preCompactionContext").mockResolvedValue("fresh memory");
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "native summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
			preserveData: { openaiRemoteCompaction: { provider: model.provider, replacementHistory: [] } },
		}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");

		expect(recallSpy).not.toHaveBeenCalled();
	});

	it("commits an armed summary at threshold without paying for another summarizer call", async () => {
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "armed summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("armed summary");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(expect.arrayContaining(["auto_compaction_start", "auto_compaction_end"]));
	});

	it("applies an Anthropic snapshot after append-only growth without dropping its tail or new turns", async () => {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!bundled) throw new Error("Expected compaction-capable Anthropic model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		maintenance = createMaintenance({ methodOrder: ["remote"] });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			started.resolve();
			await release.promise;
			return {
				summary: "signed snapshot summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
				preserveData: {
					anthropicCompaction: {
						provider: "anthropic",
						content: "signed snapshot summary",
						signature: "snapshot-signature",
					},
				},
			};
		});

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await started.promise;
		const snapshotLeafId = sessionManager.getBranch().at(-1)?.id;
		// Growth beyond the recovery band does not change the signed snapshot.
		const addedUser = userMessage("post-snapshot request " + "growth ".repeat(45_000));
		const addedAssistant = assistantMessage("post-snapshot reply", model);
		sessionManager.appendMessage(addedUser);
		sessionManager.appendMessage(addedAssistant);
		release.resolve();
		await waitForState("armed");

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("Expected native compaction entry");
		expect(entry.providerReplayThroughEntryId).toBe(snapshotLeafId);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(agent.state.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"assistant",
			"user",
			"assistant",
		]);
		expect(
			agent.state.messages[0]?.role === "compactionSummary" ? agent.state.messages[0].providerPayload : undefined,
		).toMatchObject({ signature: "snapshot-signature" });
		expect(agent.state.messages.slice(-2)).toEqual([addedUser, addedAssistant]);
		const rebuilt = sessionManager.buildSessionContext().messages;
		expect(rebuilt.map(message => message.role)).toEqual(agent.state.messages.map(message => message.role));
		expect(rebuilt.slice(-2)).toEqual([addedUser, addedAssistant]);
		expect(rebuilt[0]?.role === "compactionSummary" ? rebuilt[0].providerPayload : undefined).toMatchObject({
			signature: "snapshot-signature",
		});
	});

	it("invalidates an Anthropic snapshot when its prefix is rewound", async () => {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!bundled) throw new Error("Expected compaction-capable Anthropic model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		maintenance = createMaintenance({ methodOrder: ["remote"] });
		let invocation = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `native summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
			preserveData: {
				anthropicCompaction: {
					provider: "anthropic",
					content: `native summary ${invocation}`,
					signature: `signature ${invocation}`,
				},
			},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		const branch = sessionManager.getBranch();
		sessionManager.branch(branch[branch.length - 2].id);
		sessionManager.appendMessage(assistantMessage("rewritten prefix", model));
		sessionManager.appendMessage(userMessage("new suffix"));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});
		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("native summary 2");
	});

	it("preserves an in-flight native interval through the next compaction", async () => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ methodOrder: ["remote"] });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			started.resolve();
			await release.promise;
			return {
				summary: "remote speculative summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
				preserveData: {
					openaiRemoteCompaction: {
						version: "v2",
						provider: model.provider,
						replacementHistory: [{ type: "compaction_summary", summary: "snapshot" }],
						usedTokens: 1_000,
					},
				},
			};
		});

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await started.promise;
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
		release.resolve();
		await waitForState("armed");

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		expect(agent.state.messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
		expect(agent.state.messages[1]).toEqual(
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: "post-snapshot request" }],
			}),
		);

		const replayedInterval = agent.state.messages.slice(1);
		// The journal still ends at the compaction record, but the payload does
		// not cover the user/tool exchange appended after its snapshot.
		const next = compactionModule.prepareCompaction(
			sessionManager.getBranch(),
			{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			model,
			agent.tokenizer,
		);
		if (!next) throw new Error("Expected the uncovered native interval to remain compactable");
		expect([...next.messagesToSummarize, ...next.turnPrefixMessages, ...next.recentMessages]).toEqual(
			replayedInterval,
		);
		expect(next.recentMessages.map(message => message.role)).toEqual(["user"]);

		const afterCommit = userMessage("request after native commit");
		sessionManager.appendMessage(afterCommit);
		const later = compactionModule.prepareCompaction(
			sessionManager.getBranch(),
			{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			model,
			agent.tokenizer,
		);
		if (!later) throw new Error("Expected compaction after the native commit");
		expect([...later.messagesToSummarize, ...later.turnPrefixMessages, ...later.recentMessages]).toEqual([
			...replayedInterval,
			afterCommit,
		]);
		expect(later.previousPreserveData).toEqual(next.previousPreserveData);

		sessionManager.appendResetBoundary();
		const fresh = userMessage("fresh history after clear");
		const kept = userMessage("fresh retained request");
		sessionManager.appendMessage(fresh);
		sessionManager.appendMessage(kept);
		const cleared = compactionModule.prepareCompaction(
			sessionManager.getBranch(),
			{ ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			model,
			agent.tokenizer,
		);
		if (!cleared) throw new Error("Expected fresh post-clear compaction");
		expect(cleared.previousPreserveData).toBeUndefined();
		expect([...cleared.messagesToSummarize, ...cleared.turnPrefixMessages, ...cleared.recentMessages]).toEqual([
			fresh,
			kept,
		]);
	});

	it("routes speculative compaction through the session secret boundary", async () => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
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
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "speculative summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);

		const [capturedPreparation, , , , , capturedOptions] = compactSpy.mock.calls[0] ?? [];
		expect(capturedPreparation?.previousSummary).toBe("MARKED PREVIOUS");
		const converted = capturedOptions?.convertToLlm?.([{ role: "user", content: "probe", timestamp: 1 }]);
		expect(converted?.[0]).toMatchObject({ role: "user", content: "MARKED:probe" });
	});

	it("discards stale remote speculation when visible native replacement history exceeds recovery headroom", async () => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ methodOrder: ["remote"] });
		let invocation = 0;
		const nativeCompactionItem = { type: "compaction", encrypted_content: "opaque-state" };
		const retainedNativeMessage = {
			role: "user",
			content: [{ type: "input_text", text: "native-history-token ".repeat(45_000) }],
		};
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `remote summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
			...(invocation === 1
				? {
						preserveData: {
							openaiRemoteCompaction: {
								provider: model.provider,
								replacementHistory: [retainedNativeMessage, nativeCompactionItem],
								compactionItem: nativeCompactionItem,
							},
						},
					}
				: {}),
		}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		sessionManager.appendMessage(userMessage("post-snapshot request"));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 1_000,
			owner: "maintenance",
		});

		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("remote summary 2");
	});

	it("keeps a shrinking native compaction even when its opaque ciphertext is large", async () => {
		const bundled = getBundledModel("openai", "gpt-5");
		if (!bundled) throw new Error("Expected built-in OpenAI model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		authStorage.keys.setRuntime("openai", "test-key");
		maintenance = createMaintenance({ asyncEnabled: false, methodOrder: ["remote"] });
		const nativeCompactionItem = {
			type: "compaction",
			encrypted_content: "opaque-native-state ".repeat(50_000),
		};
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "remote summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					replacementHistory: [nativeCompactionItem],
					compactionItem: nativeCompactionItem,
				},
			},
		}));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.method : undefined).toBe("remote");
		expect(entry?.type === "compaction" ? entry.tokensAfter : undefined).toBeLessThan(THRESHOLD);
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
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "expanding summary ".repeat(4_000),
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		const result = await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		expect(result.automaticContinuationBlocked).toBe(true);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(agent.state.messages[0]).toEqual(freshUser);
	});

	it("suppresses speculation at a dead-end cut point and re-arms when the cut point advances", async () => {
		sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(userMessage("earlier request ".repeat(400)));
		sessionManager.appendMessage(assistantMessage("earlier response ".repeat(400), model));
		sessionManager.appendMessage(userMessage("retained request"));
		const boundary = assistantMessage("tool boundary", model);
		boundary.usage.input = THRESHOLD + 1_000;
		boundary.usage.output = 0;
		boundary.usage.totalTokens = THRESHOLD + 1_000;
		sessionManager.appendMessage(boundary);
		maintenance = createMaintenance({
			asyncEnabled: false,
			persistTurnMessagesForMidRunCompaction: async () => true,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const activeMessages = agent.state.messages;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "expanding summary ".repeat(20_000),
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const context = { message: boundary, toolResults: [], willContinue: true };

		await maintenance.maintainContextMidRun(activeMessages, undefined, context);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		cfgCompactionAsyncEnabled.override(maintenanceSettings, true);
		await maintenance.maintainContextMidRun(activeMessages, undefined, context);
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);

		const nextRequest = userMessage("new request opens a cut point");
		sessionManager.appendMessage(nextRequest);
		activeMessages.push(nextRequest);
		await maintenance.maintainContextMidRun(activeMessages, undefined, context);
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("discards an armed summary after a reset boundary and re-summarizes the new branch", async () => {
		let invocation = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		sessionManager.appendResetBoundary();
		appendSummarizableConversation();

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("summary 2");
	});

	it("does not start speculative work when async compaction is disabled", () => {
		maintenance = createMaintenance({ asyncEnabled: false });
		const compactSpy = vi.spyOn(compactionModule, "compact");

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);

		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("does not speculate when snapcompact leads the configured methods", () => {
		// Snapcompact is local and effectively instant — there is no
		// summarization latency to hide, so no background run may start.
		const compactSpy = vi.spyOn(compactionModule, "compact");
		maintenance = createMaintenance({ methodOrder: ["snapcompact", "soft"] });

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);

		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("discards an armed summary when the real pass resolves to snapcompact", async () => {
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "armed summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const snapSpy = vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		// Method order changed after arming: the real pass now runs the instant
		// local method, and the stale LLM summary must not override it.
		cfgCompactionMethodOrder.override(maintenanceSettings, ["snapcompact"]);

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		expect(snapSpy).toHaveBeenCalledTimes(1);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("snapcompact archive");
		// Exactly the speculation's summarizer call — the pass never re-summarized.
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("clears an armed speculation when manual compaction starts", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "manual summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");

		await maintenance.compact();

		expect(maintenance.speculationState).toBe("idle");
	});

	it("re-issues the agent's effective system prompt, not the base, on every compaction path", async () => {
		// A per-turn `before_agent_start` override lives only on the agent
		// (`agent.state.systemPrompt`); provider-native compaction re-issues the
		// live request, so it must carry that prompt to share the cached prefix.
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		agent.setSystemPrompt(["per-turn override"]);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		await maintenance.compact();

		// The speculative pass and the manual pass both carried the agent's
		// prompt; the threshold auto-compaction pass reads the same source.
		expect(compactSpy).toHaveBeenCalledTimes(2);
		for (const call of compactSpy.mock.calls) {
			expect(call[5]?.remoteSystemPrompt).toEqual(["per-turn override"]);
		}
	});

	it("defers a threshold pass that jumped past the band, then commits the armed result for free", async () => {
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "grace summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// One large turn skipped the pre-threshold band entirely: deferral must
		// start the speculation itself and keep the pass non-blocking.
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW)).toBe(true);
		expect(maintenance.speculationState).toBe("running");
		// While the run is in flight, later boundaries inside the band keep deferring.
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_500, CONTEXT_WINDOW)).toBe(true);
		await waitForState("armed");

		// Armed: deferral ends so the real pass splices the result in immediately.
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 2_000, CONTEXT_WINDOW)).toBe(false);
		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 2_000,
			owner: "maintenance",
		});

		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("grace summary");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("stops deferring at the grace cap so the blocking pass reclaims context", () => {
		const compactSpy = vi.spyOn(compactionModule, "compact");

		// Lead floor (8192) bounds the band for a 50K threshold: at the cap the
		// blocking pass must own the recovery again.
		const graceCap = THRESHOLD + 8_192;
		expect(maintenance.deferThresholdCompactionToSpeculation(graceCap, CONTEXT_WINDOW)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("never defers when async compaction is disabled or a local method leads", () => {
		maintenance = createMaintenance({ asyncEnabled: false });
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1, CONTEXT_WINDOW)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");

		// Snapcompact is local and effectively instant — blocking on it is fine.
		maintenance = createMaintenance({ methodOrder: ["snapcompact", "soft"] });
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1, CONTEXT_WINDOW)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");
	});

	function useNativeCompactionModel(): void {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!bundled) throw new Error("Expected compaction-capable Anthropic model");
		model = { ...bundled, contextWindow: CONTEXT_WINDOW };
		maintenance = createMaintenance({ methodOrder: ["remote", "snapcompact"] });
	}

	it("falls back without re-sending a native speculation that failed for good", async () => {
		useNativeCompactionModel();
		// The on-demand compaction ran out of output tokens: the same request
		// fails the same way at every later boundary.
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(
				new compactionModule.NativeCompactionError(
					new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
				),
			);
		const snapSpy = vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
			summary: "snapcompact archive",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// Later boundaries neither re-send it nor hold the threshold pass for it.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("idle");
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW)).toBe(false);

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 1_000,
			owner: "maintenance",
		});
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.method : undefined).toBe("snapcompact");
		expect(snapSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The committed compaction starts a new cycle with a fresh native attempt.
		appendSummarizableConversation();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("speculates the next configured method after a native speculation failed for good", async () => {
		useNativeCompactionModel();
		maintenance = createMaintenance({ methodOrder: ["remote", "soft"] });
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValueOnce(
				new compactionModule.NativeCompactionError(
					new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
				),
			)
			.mockImplementation(async preparation => ({
				summary: "soft summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// The failed native method is skipped; soft still runs in the background
		// instead of on the blocking threshold pass.
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD + 1_000, CONTEXT_WINDOW)).toBe(true);
		await waitForState("armed");

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 1_000,
			owner: "maintenance",
		});
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.method : undefined).toBe("soft");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("soft summary");
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("keeps speculating natively after a failure a retry can clear", async () => {
		useNativeCompactionModel();
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(
				new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("Anthropic compaction failed: Overloaded", 529),
				),
			);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion;
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START + 500, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("gives a new session a fresh native speculation", async () => {
		useNativeCompactionModel();
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(
				new compactionModule.NativeCompactionError(
					new Error("Anthropic compaction response carried no compaction block (stop reason: length)"),
				),
			);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion;
		await sessionManager.newSession();
		appendSummarizableConversation();
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		expect(maintenance.speculationState).toBe("running");
		await maintenance.speculationCompletion;
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("discards an armed summary when post-snapshot branch growth prevents recovery headroom", async () => {
		let invocation = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// Post-snapshot branch growth pushes projected tokens above the recovery band (recoveryBand is 40k)
		const largeText = "large-tail-token ".repeat(45_000);
		sessionManager.appendMessage(assistantMessage(largeText, model));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 40_000,
			owner: "maintenance",
		});

		// Stale speculation was discarded and a fresh compaction was run on the new branch
		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("summary 2");
	});

	it("discards an armed summary when a persisted custom message prevents recovery headroom", async () => {
		let invocation = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(compactSpy).toHaveBeenCalledTimes(1);

		// Custom messages participate in the rebuilt model context and can be large
		// enough to invalidate the stale projection just like an assistant turn.
		sessionManager.appendCustomMessageEntry(
			"skill-prompt",
			"large-custom-token ".repeat(45_000),
			true,
			undefined,
			"user",
		);

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 40_000,
			owner: "maintenance",
		});

		// The custom-message growth is included in the projection, so stale
		// speculation is discarded and fresh compaction runs on the new branch.
		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("summary 2");
	});

	it("discards an armed summary when a pending prompt exhausts recovery headroom", async () => {
		let invocation = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: `summary ${++invocation}`,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		sessionManager.appendMessage(userMessage("post-snapshot request"));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 45_000,
			pendingContextTokens: 45_000,
			owner: "maintenance",
		});

		expect(compactSpy).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toBe("summary 2");
	});

	it("discards an armed handoff summary when post-snapshot branch growth prevents recovery headroom", async () => {
		let handoffInvocation = 0;
		const generateHandoffDocument = vi.fn(async () => ({
			document: `handoff plan ${++handoffInvocation}`,
		}));
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			generateHandoffDocument,
		});

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(generateHandoffDocument).toHaveBeenCalledTimes(1);

		// A massive turn is committed after snapshot, blowing past the recovery band
		const largeText = "large-tail-token ".repeat(45_000);
		sessionManager.appendMessage(assistantMessage(largeText, model));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD + 40_000,
			owner: "maintenance",
		});

		// Stale handoff speculation was discarded and fresh handoff compaction ran
		expect(generateHandoffDocument).toHaveBeenCalledTimes(2);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toContain("handoff plan 2");
	});

	it("retains and claims an armed handoff summary when post-snapshot growth fits comfortably within recovery band", async () => {
		let handoffInvocation = 0;
		const generateHandoffDocument = vi.fn(async () => ({
			document: `handoff plan ${++handoffInvocation}`,
		}));
		maintenance = createMaintenance({
			methodOrder: ["handoff"],
			generateHandoffDocument,
		});

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await waitForState("armed");
		expect(generateHandoffDocument).toHaveBeenCalledTimes(1);

		// A modest assistant turn is committed after the snapshot leaf
		sessionManager.appendMessage(assistantMessage("brief acknowledgment", model));

		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: THRESHOLD,
			owner: "maintenance",
		});

		// The armed handoff summary is claimed without paying for another LLM generation
		expect(generateHandoffDocument).toHaveBeenCalledTimes(1);
		const entry = sessionManager.getEntries().findLast(item => item.type === "compaction");
		expect(entry?.type === "compaction" ? entry.summary : undefined).toContain("handoff plan 1");
		expect(entry?.type === "compaction" ? entry.tokensAfter : undefined).toBe(
			agent.tokenizer.countMessages(convertToLlm(agent.state.messages), { excludeEncryptedReasoning: true }),
		);
	});

	// A read of the cut that met the fence outside its counted guard, or a read handed an ended guard, is a defect,
	// never an answer: the side-route choice of a compaction passes it on, and no catch on its way turns it into another
	// method, a fallback, a refused promotion or a debug log.
	describe.each([
		["a fence met outside its counted guard", () => new SessionHistoryNotLoadedError("choose a side route")],
		["an ended history guard", () => new HistoryGuardRevokedError("choose a side route")],
	] as const)("%s at the side-route boundary", (_name, failure) => {
		let error: Error;
		let notices: { level: string; message: string; source?: string }[];
		let sideRouteChoices: number;
		const emitNotice: SessionMaintenanceHost["emitNotice"] = (level, message, source) => {
			notices.push({ level, message, source });
		};
		const failingSideRoute: SessionMaintenanceHost["chooseSideRoute"] = async () => {
			sideRouteChoices++;
			throw error;
		};
		const spyOnSnapcompact = () =>
			vi.spyOn(snapcompactModule, "compact").mockImplementation(async preparation => ({
				summary: "snapcompact archive",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			}));

		beforeEach(() => {
			error = failure();
			notices = [];
			sideRouteChoices = 0;
		});

		// If this regresses, `/compact` reports the failure as the soft method's, runs snapcompact and returns its
		// archive as the compaction's success.
		it("fails a manual compaction with it, trying no other method", async () => {
			maintenance = createMaintenance({
				methodOrder: ["soft", "snapcompact"],
				host: { chooseSideRoute: failingSideRoute, emitNotice },
			});
			const snapcompact = spyOnSnapcompact();

			await expect(maintenance.compact()).rejects.toBe(error);
			expect(sideRouteChoices).toBe(1);
			expect(snapcompact).not.toHaveBeenCalled();
			expect(notices).toEqual([]);
		});

		// If this regresses, a threshold pass moves on to snapcompact and commits its archive; or its end event shows
		// the error its caller reports again ("Post-turn maintenance failed"), so the person sees it twice.
		it("fails an automatic compaction with it, trying no other method, and ends the pass without showing it", async () => {
			maintenance = createMaintenance({
				methodOrder: ["soft", "snapcompact"],
				host: { chooseSideRoute: failingSideRoute, emitNotice },
			});
			const snapcompact = spyOnSnapcompact();

			await expect(
				maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				}),
			).rejects.toBe(error);
			expect(sideRouteChoices).toBe(1);
			expect(snapcompact).not.toHaveBeenCalled();
			expect(compactionEnds).toHaveLength(1);
			expect(compactionEnds[0]).toMatchObject({ result: undefined, aborted: false, willRetry: false });
			expect("errorMessage" in compactionEnds[0]!).toBe(false);
		});

		// If this regresses, a pass aborted while its side-route choice fails ends as a cancelled pass with no result.
		it("fails an automatic compaction aborted at that failure with it", async () => {
			maintenance = createMaintenance({
				methodOrder: ["soft", "snapcompact"],
				host: {
					chooseSideRoute: async () => {
						maintenance.abortCompaction();
						throw error;
					},
					emitNotice,
				},
			});
			const snapcompact = spyOnSnapcompact();

			await expect(
				maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				}),
			).rejects.toBe(error);
			expect(snapcompact).not.toHaveBeenCalled();
		});

		// If this regresses, a threshold pass whose summary request meets it (the request's provider context reads the
		// journal under a counted guard) sends the summary to the next route and commits that route's summary.
		it("fails an automatic compaction whose summary request meets it, trying no other route", async () => {
			maintenance = createMaintenance({ host: { emitNotice } });
			const compactSpy = vi
				.spyOn(compactionModule, "compact")
				.mockRejectedValueOnce(error)
				.mockImplementation(async preparation => ({
					summary: "next route's summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				}));

			await expect(
				maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: THRESHOLD + 1_000,
					owner: "maintenance",
				}),
			).rejects.toBe(error);
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
		});

		// If this regresses, a promotion whose model selection fails logs a warning and the prompt compacts instead.
		it("fails a context promotion with it, compacting nothing", async () => {
			const target = modelRegistry
				.getAvailable()
				.find(
					candidate =>
						candidate.provider === "anthropic" &&
						candidate.id !== model.id &&
						(candidate.contextWindow ?? 0) > CONTEXT_WINDOW,
				);
			if (!target) throw new Error("Expected a built-in Anthropic model with a larger window");
			model = { ...model, contextPromotionTarget: `${target.provider}/${target.id}` };
			const setModelTemporary = vi.fn(async () => {
				throw error;
			});
			// The side route answers: what the promotion's failure leads to, a compaction, would succeed.
			maintenance = createMaintenance({
				settings: { "contextPromotion.enabled": true },
				host: { emitNotice, setModelTemporary },
			});
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "threshold summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			await expect(
				maintenance.runPrePromptCompactionIfNeeded([userMessage("pending ".repeat(40_000))]),
			).rejects.toBe(error);
			expect(setModelTemporary).toHaveBeenCalledTimes(1);
			expect(compactSpy).not.toHaveBeenCalled();
		});

		// If this regresses, a background speculation's failure reaches only a debug log.
		it("reports a speculative compaction's failure as an error notice", async () => {
			maintenance = createMaintenance({ host: { chooseSideRoute: failingSideRoute, emitNotice } });

			maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
			await maintenance.speculationCompletion;

			expect(sideRouteChoices).toBe(1);
			expect(maintenance.speculationState).toBe("idle");
			expect(notices).toEqual([
				{ level: "error", message: `Speculative compaction failed: ${error.message}`, source: "compaction" },
			]);
		});
	});
});

describe("resolveSpeculationMethod", () => {
	it("speculates past snapcompact when the model's wire strips image input", () => {
		const settings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }));
		// Same declared input; only the second drops images on the wire.
		expect(resolveSpeculationMethod(getBundledModel("anthropic", "claude-sonnet-4-5"), settings)).toBeUndefined();
		expect(resolveSpeculationMethod(getBundledModel("deepseek", "deepseek-v4-flash"), settings)).toBe("soft");
	});
});
