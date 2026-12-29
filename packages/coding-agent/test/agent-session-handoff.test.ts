import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ExtensionRunner,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { HandoffResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { SessionHandoff, type SessionHandoffHost } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

import {
	cfgCompactionEnabled,
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionAsyncEnabled,
	cfgCompactionThresholdPercent,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

const HANDOFF_SECRET = "HANDOFF_SECRET_TOKEN_12345";
const UNRENDERABLE_SNAPCOMPACT_TEXT = "\uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009";

describe("AgentSession handoff", () => {
	// Immutable across the whole file: the model registry's synchronous bundled-model
	// load dominates per-test setup (~100ms each), and the auth store + bundled model
	// never change. Build them once. Per-test mutable state (session, session file,
	// emitted events) is rebuilt in beforeEach.
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let events: AgentSessionEvent[];
	let obfuscator: SecretObfuscator;

	/** Drain post-turn maintenance deterministically for negative tests (those proving
	 *  maintenance did NOT run, where there is no positive signal to poll on). Post-turn
	 *  work is scheduled fire-and-forget: a single event-loop turn lets the handler run to
	 *  its decision and register any compaction pass as a tracked post-prompt task, then
	 *  `waitForIdle()` drains that task to completion. */
	async function drainMaintenance(): Promise<void> {
		await Bun.sleep(0);
		await session.waitForIdle();
	}

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-handoff-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);

		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) {
			throw new Error("Expected built-in anthropic model to exist");
		}
		model = bundled;
	});

	afterAll(async () => {
		authStorage.close();
		try {
			await sharedDir.remove();
		} catch {}
	});

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-handoff-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
		obfuscator = new SecretObfuscator([{ type: "plain", content: HANDOFF_SECRET }]);

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			convertToLlm: compactionModule.defaultConvertToLlm,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry,
			obfuscator,
		});

		session.subscribe(event => {
			events.push(event);
		});

		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("commits a handoff document as an in-place compaction", async () => {
		const handoffText = "## Goal\nContinue from here";
		const previousSessionFile = session.sessionFile;
		const previousSessionId = session.sessionId;
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue(handoffText);

		const result = await session.handoff();
		await drainMaintenance();

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.document).toBe(handoffText);
		expect(session.sessionFile).toBe(previousSessionFile);
		expect(session.sessionId).toBe(previousSessionId);
		const compaction = sessionManager.getBranch().at(-1);
		expect(compaction).toMatchObject({ type: "compaction" });
		if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
		expect(compaction.summary).toContain(handoffText);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("dispatches a prompt only after manual handoff commits its compaction", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const mock = createMockModel({ responses: [{ content: ["post-handoff answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		const enteredAdmission = Promise.withResolvers<void>();
		let admissionSettled = false;
		const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
			function (this: SessionMaintenance) {
				const waiting = waitForCleanup.call(this);
				enteredAdmission.resolve();
				void waiting.then(() => {
					admissionSettled = true;
				});
				return waiting;
			},
		);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			started.resolve();
			return finish.promise;
		});

		const handoff = session.handoff();
		expect(session.isCompacting).toBe(true);
		await started.promise;
		const prompt = session.prompt("next task");
		await enteredAdmission.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(admissionSettled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(mock.calls).toHaveLength(0);

		finish.resolve("## Goal\nContinue from handoff");
		await handoff;
		await prompt;
		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]?.context)).toContain("Continue from handoff");
	});

	it("releases a waiting prompt when manual handoff fails", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const mock = createMockModel({ responses: [{ content: ["resumed answer"] }] });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			started.resolve();
			return finish.promise;
		});

		const handoff = session.handoff();
		await started.promise;
		const prompt = session.prompt("continue after failure");
		finish.reject(new Error("summary request failed"));
		await expect(handoff).rejects.toThrow("summary request failed");
		await prompt;

		expect(session.isCompacting).toBe(false);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(mock.calls).toHaveLength(1);
	});

	it("runs handoff generation through the configured side stream function", async () => {
		const handoffText = "## Goal\nContinue via side stream";
		let sideStreamCalls = 0;
		let capturedSideSessionId: string | undefined;
		const sideStreamFn: StreamFn = (requestModel, _context, options) => {
			sideStreamCalls++;
			capturedSideSessionId = options?.sessionId;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: handoffText }],
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: Date.now(),
				};
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		await session.dispose();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		sessionManager = await SessionManager.open(sessionFile, tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry,
			obfuscator,
			sideStreamFn,
		});
		const preHandoffSessionId = session.sessionId;

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation(async (context, requestModel, options) => {
				expect(options.completeImpl).toBeDefined();
				const message = await options.completeImpl!(requestModel, context, options.streamOptions);
				return message.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n");
			});

		const result = await session.handoff();

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.document).toBe(handoffText);
		expect(sideStreamCalls).toBe(1);
		expect(capturedSideSessionId).toStartWith(`${preHandoffSessionId}:side:`);
	});

	it("obfuscates custom instructions before generating a handoff", async () => {
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue(`## Goal\nKeep ${placeholder}`);

		const result = await session.handoff(`preserve ${HANDOFF_SECRET}`);

		const handoffCall = generateHandoffSpy.mock.calls[0];
		if (!handoffCall) throw new Error("Expected generateHandoffFromContext call");
		// Custom instructions are obfuscated, rendered into the handoff prompt, and
		// appended as the trailing context message — the raw secret never reaches
		// the provider.
		const trailing = handoffCall[0].messages.at(-1);
		const trailingText =
			typeof trailing?.content === "string"
				? trailing.content
				: (trailing?.content ?? []).map(block => (block.type === "text" ? block.text : "")).join("");
		expect(trailingText).toContain(`preserve ${placeholder}`);
		expect(trailingText).not.toContain(HANDOFF_SECRET);
		expect(result?.document).toContain(HANDOFF_SECRET);
		expect(result?.document).not.toContain(placeholder);
	});

	it("obfuscates the previous compaction summary but preserves opaque replay data", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			previousSummary: `summary ${HANDOFF_SECRET}`,
			previousPreserveData: {
				openaiRemoteCompaction: {
					replacementHistory: [{ role: "user", content: `history ${HANDOFF_SECRET}` }],
				},
			},
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: compactionModule.DEFAULT_COMPACTION_SETTINGS,
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);

		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "new summary",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.compact();

		const call = compactSpy.mock.calls[0];
		if (!call) throw new Error("Expected compact call");
		expect(call[0].previousSummary).toBe(`summary ${placeholder}`);
		expect(call[0].previousSummary).not.toContain(HANDOFF_SECRET);
		// Opaque provider-replay state (encrypted_content / replacementHistory) must pass through
		// byte-identical — rewriting it would corrupt OpenAI remote-compaction replay.
		expect(call[0].previousPreserveData).toBe(fixedPreparation.previousPreserveData);
	});

	it("obfuscates migrated snapcompact archive text but preserves opaque replay data", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const replaySlot = {
			replacementHistory: [{ role: "user", content: `history ${HANDOFF_SECRET}` }],
		};
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			previousPreserveData: {
				openaiRemoteCompaction: replaySlot,
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: 32,
					truncatedChars: 0,
					text: `archived ${HANDOFF_SECRET}`,
					textHead: `head ${HANDOFF_SECRET}`,
					withoutThinking: {
						summary: `variant summary ${HANDOFF_SECRET}`,
						archive: { frames: [], totalChars: 16, truncatedChars: 0, text: `variant ${HANDOFF_SECRET}` },
					},
				},
			},
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: compactionModule.DEFAULT_COMPACTION_SETTINGS,
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "new summary",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.compact();

		const call = compactSpy.mock.calls[0];
		if (!call) throw new Error("Expected compact call");
		const preserve = call[0].previousPreserveData;
		if (!preserve) throw new Error("Expected previousPreserveData");
		// The archive plaintext that compact() migrates into the summary prompt is
		// redacted, so the raw secret never reaches the provider.
		const archive = snapcompact.getPreservedArchive(preserve)!;
		expect(archive.text).toBe(`archived ${placeholder}`);
		expect(archive.textHead).toBe(`head ${placeholder}`);
		// So is the no-reasoning variant a Claude summarizer reads instead.
		expect(archive.withoutThinking?.summary).toBe(`variant summary ${placeholder}`);
		expect(archive.withoutThinking?.archive.text).toBe(`variant ${placeholder}`);
		expect(JSON.stringify(preserve[snapcompact.PRESERVE_KEY])).not.toContain(HANDOFF_SECRET);
		// Opaque provider-replay state stays byte-identical (same reference) — only the
		// snapcompact slot's text is rewritten.
		expect(preserve.openaiRemoteCompaction).toBe(replaySlot);
	});

	it("does not call the LLM summarizer when manual snapcompact preflight fails", async () => {
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [
				{
					role: "user",
					content: [{ type: "text", text: UNRENDERABLE_SNAPCOMPACT_TEXT.repeat(100) }],
					timestamp: 1,
				},
			],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "snapcompact" },
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("429 quota exhausted"));

		await expect(session.compact(undefined, { mode: "snapcompact" })).rejects.toThrow(
			"snapcompact cannot render this conversation",
		);

		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("advances from auto snapcompact to soft compaction when local preflight rejects the transcript", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["snapcompact", "soft"]);
		const entries = sessionManager.getBranch();
		const lastEntryId = entries[entries.length - 1]?.id;
		if (!lastEntryId) throw new Error("Expected a seeded entry id");
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId: lastEntryId,
			messagesToSummarize: [
				{
					role: "user",
					content: [{ type: "text", text: UNRENDERABLE_SNAPCOMPACT_TEXT.repeat(100) }],
					timestamp: 1,
				},
			],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "snapcompact" },
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "compacted",
			shortSummary: undefined,
			firstKeptEntryId: lastEntryId,
			tokensBefore: 100,
			details: {},
		});

		await session.runIdleCompaction();

		const endEvent = events.find(
			(event): event is Extract<AgentSessionEvent, { type: "auto_compaction_end" }> =>
				event.type === "auto_compaction_end" && event.action === "context-full",
		);
		expect(compactSpy).toHaveBeenCalled();
		expect(events).toContainEqual({ type: "auto_compaction_start", reason: "idle", action: "snapcompact" });
		expect(endEvent).toMatchObject({
			type: "auto_compaction_end",
			action: "context-full",
		});
		expect(endEvent?.errorMessage).toBeUndefined();
		const downgradeNotice = events.find(
			(event): event is Extract<AgentSessionEvent, { type: "notice" }> =>
				event.type === "notice" &&
				event.source === "compaction" &&
				event.message.startsWith("snapcompact disabled: unsupported characters for selected snapcompact font"),
		);
		expect(downgradeNotice?.message).toContain("trying the next preferred compaction method.");
	});

	it("strips hook-supplied snapcompact data when persisting context-full compaction", async () => {
		const localTempDir = TempDir.createSync("@pi-context-full-preserve-data-");
		const localSessionManager = SessionManager.inMemory(localTempDir.path());
		const firstKeptEntryId = localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept" }],
			timestamp: Date.now(),
		});
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" },
		};
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session.compacting"),
			emit: vi.fn(async (event: { type: string }) =>
				event.type === "session.compacting"
					? {
							preserveData: {
								otherState: "keep-me",
								[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 0, truncatedChars: 0 },
							},
						}
					: undefined,
			),
			clearManagedTimers: vi.fn(),
		} as unknown as ExtensionRunner;
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "context-full summary",
			shortSummary: undefined,
			firstKeptEntryId,
			tokensBefore: 100,
			details: {},
			preserveData: { resultState: "keep-result" },
		});
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			await localSession.compact();
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual({
				otherState: "keep-me",
				resultState: "keep-result",
			});
			expect(compactionEntry.preserveData).not.toHaveProperty(snapcompact.PRESERVE_KEY);
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
		}
	});

	it("strips hook-supplied snapcompact data when persisting auto context-full compaction", async () => {
		const localTempDir = TempDir.createSync("@pi-auto-context-full-preserve-data-");
		const localSessionManager = SessionManager.inMemory(localTempDir.path());
		const firstKeptEntryId = localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept" }],
			timestamp: Date.now(),
		});
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" },
		};
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session.compacting"),
			emit: vi.fn(async (event: { type: string }) =>
				event.type === "session.compacting"
					? {
							preserveData: {
								otherState: "keep-me",
								[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 0, truncatedChars: 0 },
							},
						}
					: undefined,
			),
			clearManagedTimers: vi.fn(),
		} as unknown as ExtensionRunner;
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "auto context-full summary",
			shortSummary: undefined,
			firstKeptEntryId,
			tokensBefore: 100,
			details: {},
			preserveData: { resultState: "keep-result" },
		});
		const promptCacheKey = "inherited-parent-cache";
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			promptCacheKey,
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			await localSession.runIdleCompaction();
			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(compactSpy.mock.calls[0]?.[5]?.promptCacheKey).toBe(promptCacheKey);
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual({
				otherState: "keep-me",
				resultState: "keep-result",
			});
			expect(compactionEntry.preserveData).not.toHaveProperty(snapcompact.PRESERVE_KEY);
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
		}
	});
	it("keeps pre-prompt context-full checks aligned with provider-anchored usage", async () => {
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [
				{
					content: ["ok"],
					stopReason: "stop",
					usage: {
						input: 1_005,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1_025,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			],
		});
		const seedUser: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		};
		const seedAssistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "short reasoning",
					thinkingSignature: JSON.stringify({
						id: "rs_repro",
						type: "reasoning",
						content: [],
						encrypted_content: "blob ".repeat(30_000),
						summary: [],
					}),
				},
				{ type: "text", text: "done" },
			],
			api: mock.api,
			provider: "openai",
			model: mock.id,
			stopReason: "stop",
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		};
		sessionManager.appendMessage(seedUser);
		sessionManager.appendMessage(seedAssistant);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mock,
				systemPrompt: ["Test"],
				tools: [],
				messages: [seedUser, seedAssistant],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 8_000,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// The provider's prompt, and the answer at the output it reported for it: the
		// opaque reasoning payload is not charged at its byte size.
		const anchoredTokens = 1_000 + seedAssistant.usage.output;
		expect(session.getContextUsage({ contextWindow: 10_000 })).toMatchObject({
			tokens: anchoredTokens,
			contextWindow: 10_000,
			percent: (anchoredTokens / 10_000) * 100,
		});

		await session.prompt("small pending prompt");

		expect(compactSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);
	});
	it("floors pre-prompt context-full checks by the stored conversation when provider usage is deflated", async () => {
		// Mirror of the provider-anchored test, but the large payload is real, on-wire-
		// compressible text (what a before_provider_request hook like Headroom shrinks),
		// NOT encrypted reasoning. The provider reports a deflated 1k prompt tokens, yet
		// the stored conversation is ~20k tokens — compaction MUST still fire.
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [{ content: ["ok"], stopReason: "stop" }],
		});
		const seedUser: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		};
		// ~20k tokens of plain text in a normal text block — counted by the floor.
		const bulkText = "alpha beta gamma delta epsilon ".repeat(3_000);
		const seedAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: bulkText }],
			api: mock.api,
			provider: "openai",
			model: mock.id,
			stopReason: "stop",
			// Deflated: a before_provider_request compressor shrank the request, so the
			// provider only billed ~1k prompt tokens for a ~20k-token conversation.
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		};
		sessionManager.appendMessage(seedUser);
		sessionManager.appendMessage(seedAssistant);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [seedUser, seedAssistant] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 8_000,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// Display still shows the provider-anchored (deflated) usage, the answer
		// counted at the output the provider reported for it — only the compaction
		// decision takes the local floor.
		expect(session.getContextUsage({ contextWindow: 10_000 })?.tokens).toBe(1_000 + seedAssistant.usage.output);

		await session.prompt("small pending prompt");

		// The floor (~20k from the stored text) exceeds the 8k threshold, so the
		// deflated 1k provider count no longer suppresses compaction.
		expect(compactSpy).toHaveBeenCalled();
	});
	it("does not double-count unchanged non-message tokens in provider-anchored pre-prompt checks", async () => {
		await session.dispose();
		authStorage.keys.setRuntime("openai", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];

		const mock = createMockModel({
			id: "gpt-5.5",
			provider: "openai",
			contextWindow: 10_000,
			responses: [
				{
					content: ["seed response"],
					stopReason: "stop",
					usage: {
						input: 8_500,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 8_510,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
				{ content: ["ok"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mock,
				systemPrompt: ["expanded system prompt ".repeat(30_000)],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 9_500,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});

		await session.prompt("seed prompt");
		expect(mock.calls).toHaveLength(1);
		cfgCompactionEnabled.set(session.settings, true);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "pre-prompt compacted",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		await session.prompt("small pending prompt");
		await drainMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(mock.calls).toHaveLength(2);
	});
	it("does not run auto maintenance after final yield", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["handoff", "soft"]);
		cfgCompactionThresholdPercent.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const yieldCall: ToolCall = {
			type: "toolCall",
			id: "call_yield_done",
			name: "yield",
			arguments: { data: { done: true } },
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [yieldCall],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "toolUse",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue({ document: "handoff document" });
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId: yieldCall.id,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { done: true } },
			},
			isError: false,
		});
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await drainMaintenance();

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("persists the handoff compaction in the current session", async () => {
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Expected current session file");

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(handoffText);

		const result = await session.handoff();
		const entries = sessionManager.getBranch();
		const compaction = entries.at(-1);

		expect(result?.document).toBe(handoffText);
		expect(session.sessionFile).toBe(sessionFile);
		expect(compaction).toMatchObject({ type: "compaction" });
		if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
		expect(compaction.summary).toContain(handoffText);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
		const persistedSessionText = await Bun.file(sessionFile).text();
		expect(persistedSessionText).toContain(JSON.stringify(handoffText));
	});

	it("does not run auto maintenance when strategy is off", async () => {
		cfgCompactionMethodOrder.set(session.settings, []);
		cfgCompactionThresholdPercent.set(session.settings, 1);
		cfgContextPromotionEnabled.set(session.settings, false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "maintenance trigger" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff");
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await drainMaintenance();

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("restores default methods when enabling auto-compaction from an empty order", () => {
		cfgCompactionEnabled.set(session.settings, true);
		cfgCompactionMethodOrder.set(session.settings, []);

		expect(session.autoCompactionEnabled).toBe(false);
		session.setAutoCompactionEnabled(true);
		expect(cfgCompactionMethodOrder.get(session.settings)).toEqual([
			"remote",
			"snapcompact",
			"handoff",
			"shake",
			"soft",
		]);
		expect(session.autoCompactionEnabled).toBe(true);
	});

	/** Rebuild the session so one terminal text turn crosses a 1% threshold with a `handoff` method order. */
	async function createThresholdHandoffSession(autoContinue: boolean) {
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "text", text: "maintenance trigger" }],
					stopReason: "stop",
					usage: {
						input: 190_000,
						output: 1_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 191_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			],
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const agentEndWillContinue: Array<boolean | undefined> = [];
		const extensionsResult = await loadExtensions([], tempDir.path());
		const captureAgentEnd = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_end", event => {
					agentEndWillContinue.push(event.willContinue);
				});
			},
			tempDir.path(),
			new EventBus(),
			extensionsResult.runtime,
			"capture-agent-end",
		);
		const extensionRunner = new ExtensionRunner(
			[captureAgentEnd],
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": autoContinue,
				"compaction.methodOrder": ["handoff", "soft"],
				"compaction.thresholdPercent": 1,
				"contextPromotion.enabled": false,
			}),
			extensionRunner,
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from here");
		return { mock, agentEndWillContinue, generateHandoffSpy };
	}

	it("completes threshold-triggered auto-handoff while the original prompt is still unwinding", async () => {
		const { mock, agentEndWillContinue, generateHandoffSpy } = await createThresholdHandoffSession(false);
		await session.prompt("Trigger threshold handoff");

		expect(mock.calls).toHaveLength(1);
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(agentEndWillContinue).toEqual([undefined]);
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({ type: "auto_compaction_end", action: "handoff", aborted: false });
		expect(endEvents[0]).not.toMatchObject({ errorMessage: expect.any(String) });
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("yields the run when a threshold auto-handoff after a final answer schedules no continuation", async () => {
		// Auto-continue is enabled, but a terminal text answer never auto-continues
		// after compaction. The settle must say so: a non-yielded agent_end here
		// promises a run that never starts, so RPC hosts wait forever for the
		// prompt's `prompt_result`.
		const { mock, agentEndWillContinue, generateHandoffSpy } = await createThresholdHandoffSession(true);
		await session.prompt("Trigger threshold handoff");

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(mock.calls).toHaveLength(1);
		expect(agentEndWillContinue).toEqual([undefined]);
		expect(events.filter(event => event.type === "agent_end")).toEqual([
			expect.objectContaining({ type: "agent_end", isTerminal: true, yielded: true }),
		]);
	});
	it("sends the handoff with the system prompt of the run before it, so it reads that run's cache", async () => {
		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());

		const extensionsResult = await loadExtensions([], tempDir.path());
		const extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		const emitBeforeAgentStart = vi.spyOn(extensionRunner, "emitBeforeAgentStart").mockResolvedValueOnce({
			systemPrompt: ["Hook override"],
		});
		vi.spyOn(extensionRunner, "emit").mockResolvedValue(undefined);

		const mock = createMockModel({
			responses: [{ content: ["normal response"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			modelRegistry,
			extensionRunner,
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		await session.prompt("hello from user");
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from here");
		await session.handoff();

		expect(emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(mock.calls.map(c => c.context.systemPrompt?.join("\n\n") ?? "")).toEqual(["Hook override"]);
		const handoffCall = generateHandoffSpy.mock.calls[0];
		if (!handoffCall) throw new Error("Expected generateHandoffFromContext call");
		expect(handoffCall[0].systemPrompt).toEqual(["Hook override"]);
	});

	it("forwards the agent's provider prompt-cache key to the handoff request", async () => {
		// Cache parity: the live loop routes on the agent's promptCacheKey
		// (providerPromptCacheKey), so handoff must reuse it rather than this.sessionId
		// — otherwise sessions built with a distinct key still cold-miss the cache.
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			promptCacheKey: "shared-cache-key",
			sessionId: "provider-session-id",
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			modelRegistry,
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue");

		await session.handoff();

		const call = generateHandoffSpy.mock.calls[0];
		if (!call) throw new Error("Expected generateHandoffFromContext call");
		const streamOptions = call[2].streamOptions;
		expect(streamOptions.promptCacheKey).toBe("shared-cache-key");
		// Side-request lineage stays unique so append-only provider state never mixes.
		expect(streamOptions.sessionId).toContain(":side:");
		expect(streamOptions.sessionId).not.toBe("shared-cache-key");
	});

	it("warns about an empty terminal handoff without a selected model", async () => {
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: { model: undefined, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm: compactionModule.defaultConvertToLlm,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true }),
			modelRegistry,
		});
		expect(session.model).toBeUndefined();
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
		const showWarning = vi.fn();
		const showError = vi.fn();
		const ctx = {
			session,
			sessionManager,
			statusContainer: { children: [], addChild: vi.fn(), disposeChildren: vi.fn() },
			showWarning,
			showError,
			keybindings: { getKeys: () => ["escape"] },
			ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
			flushCompactionQueue: vi.fn(async () => undefined),
		} as unknown as InteractiveModeContext;

		await new CommandController(ctx).handleHandoffCommand();

		expect(showWarning).toHaveBeenCalledWith("Nothing to hand off (no messages yet)");
		expect(showError).not.toHaveBeenCalled();
	});

	it("saves an enabled auto-handoff file after the compaction entry is published", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);
		const firstDocument = "## Goal\nContinue from here";
		const secondDocument = "## Goal\nContinue the next turn";
		vi.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValueOnce(firstDocument)
			.mockResolvedValueOnce(secondDocument);
		const assistant = sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (assistant?.type !== "message" || assistant.message.role !== "assistant")
			throw new Error("Expected a seed assistant message");
		const started = Promise.withResolvers<string>();
		const releaseWrite = Promise.withResolvers<void>();
		const write = Bun.write.bind(Bun);
		const entriesAtSave: number[] = [];
		let firstWrite: Promise<number> | undefined;
		vi.spyOn(Bun, "write").mockImplementation((...args) => {
			const [target] = args;
			if (typeof target !== "string" || !path.basename(target).startsWith("handoff-"))
				return Reflect.apply(write, Bun, args);
			entriesAtSave.push(sessionManager.getEntries().filter(entry => entry.type === "compaction").length);
			if (firstWrite) return Reflect.apply(write, Bun, args);
			firstWrite = releaseWrite.promise.then(() => Reflect.apply(write, Bun, args));
			started.resolve(target);
			return firstWrite;
		});

		setSystemTime(new Date());
		const source = new AbortController();
		const first = session.handoff(undefined, { autoTriggered: true, signal: source.signal });
		try {
			const firstPath = await withTimeout(started.promise, 1500, "first Markdown write did not start");
			source.abort();
			expect(await withTimeout(first, 1500, "first handoff waited for Markdown")).toEqual({
				document: firstDocument,
				savedPath: undefined,
			});

			sessionManager.appendMessage({ role: "user", content: "next turn", timestamp: Date.now() });
			sessionManager.appendMessage({ ...assistant.message, timestamp: Date.now() });
			const second = await session.handoff(undefined, { autoTriggered: true });
			if (!second?.savedPath) throw new Error("Expected second handoff document path");
			expect(second.document).toBe(secondDocument);
			expect(await Bun.file(second.savedPath).text()).toBe(`${secondDocument}\n`);

			releaseWrite.resolve();
			await firstWrite;
			expect(entriesAtSave).toEqual([1, 2]);
			expect(await Bun.file(second.savedPath).text()).toBe(`${secondDocument}\n`);
			expect(second.savedPath).not.toBe(firstPath);
			expect(await Bun.file(firstPath).text()).toBe(`${firstDocument}\n`);
		} finally {
			releaseWrite.resolve();
			await Promise.allSettled([first, firstWrite]);
			setSystemTime();
		}
	});

	it("leaves no optional handoff file when cancellation prevents publication", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);
		const artifactsDir = sessionManager.getArtifactsDir();
		if (!artifactsDir) throw new Error("Expected an artifact directory");
		await Bun.write(path.join(artifactsDir, "unrelated.txt"), "unrelated artifact");
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from here");
		const source = new AbortController();
		const append = sessionManager.appendCompaction.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCompaction").mockImplementation((...args) => {
			source.abort(new Error("Cancelled before publication"));
			return append(...args);
		});

		const outcome = await session.handoff(undefined, { autoTriggered: true, signal: source.signal }).then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);

		expect([...new Bun.Glob("handoff-*.md").scanSync(artifactsDir)]).toEqual([]);
		expect(outcome).toBe("Cancelled before publication");
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it("does not save manual handoff document when save setting is enabled", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);

		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nManual handoff");

		const result = await session.handoff();
		expect(result?.savedPath).toBeUndefined();
	});

	it("does not start handoff prompt when provided signal is already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();

		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext");

		await expect(session.handoff(undefined, { signal: controller.signal })).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).not.toHaveBeenCalled();
	});

	it("aborts handoff generation when provided signal is cancelled", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<string>();
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation((_context, _model, options) => {
				started.resolve();
				const signal = options.streamOptions.signal;
				const onAbort = () => {
					const error = new Error("aborted");
					error.name = "AbortError";
					cancelled.reject(error);
				};
				if (signal?.aborted) {
					onAbort();
				} else {
					signal?.addEventListener("abort", onAbort, { once: true });
				}
				return cancelled.promise;
			});

		const handoffPromise = session.handoff(undefined, { signal: controller.signal });
		await started.promise;
		controller.abort();

		await expect(handoffPromise).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(generateHandoffSpy.mock.calls[0]?.[2]?.streamOptions?.signal?.aborted).toBe(true);
	});

	it("surfaces the reason when the harness aborts an in-flight handoff", async () => {
		const started = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation((_context, _model, options) => {
			started.resolve();
			options.streamOptions.signal?.addEventListener("abort", () => cancelled.reject(new Error("request aborted")), {
				once: true,
			});
			return cancelled.promise;
		});

		const handoffPromise = session.handoff();
		await started.promise;
		await session.abort({ reason: "Harness stopped the session" });

		await expect(handoffPromise).rejects.toThrow("Harness stopped the session");
	});

	it("surfaces the real error when generation fails without a user abort", async () => {
		// Providers throw name==="AbortError" errors on non-user conditions (stalls,
		// nested resolution failures). The handoff signal is never aborted here, so the
		// failure must surface verbatim instead of being masked as "Handoff cancelled".
		const providerError = new Error("Deepseek stream stalled");
		providerError.name = "AbortError";
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockRejectedValue(providerError);

		await expect(session.handoff()).rejects.toThrow("Deepseek stream stalled");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(session.isGeneratingHandoff).toBe(false);
	});

	it("surfaces empty handoff generation as a failure, not a false cancel", async () => {
		// Regression for #7993: the #7904 fix stopped masking provider errors as
		// "Handoff cancelled", but an empty/whitespace-only generation still returned
		// undefined, which the /handoff caller reported as "Handoff cancelled" with no
		// detail. Empty output is a real failure and must surface as one.
		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("   \n  ");

		await expect(session.handoff()).rejects.toThrow("Handoff generation produced no content");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(session.isGeneratingHandoff).toBe(false);
	});

	it("auto-triggered handoff returns undefined on empty generation for context-full fallback", async () => {
		// Auto-handoff is best-effort: an empty document must NOT throw so maintenance
		// can fall back to context-full compaction (see runAutoCompaction).
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result).toBeUndefined();
	});

	it("reports the cancellation, not the read that failed after it", async () => {
		const generate = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await release.promise;
			throw new Error("history read failed");
		});

		const outcome = session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		await reading.promise;
		// Esc stops what this reports: the handoff holds the handoff state from its call on, through the read.
		expect(session.isGeneratingHandoff).toBe(true);
		session.abortHandoff();
		release.resolve();

		expect(await outcome).toBe("Handoff cancelled");
		expect(generate).not.toHaveBeenCalled();
	});

	it("releases the handoff claim on Esc while the shared history read is still held", async () => {
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await release.promise;
		});
		const generate = vi.spyOn(compactionModule, "generateHandoffFromContext");
		const result = session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		try {
			await reading.promise;
			expect(session.isCompacting).toBe(true);
			session.abortHandoff();
			expect(await withTimeout(result, 1500, "Handoff stayed busy during the held history read")).toBe(
				"Handoff cancelled",
			);
			expect(session.isCompacting).toBe(false);
			expect(session.isBusyForSnapshot).toBe(false);
			expect(generate).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
		} finally {
			release.resolve();
			await result;
		}
	});

	it("settles on Esc during stored-prompt restore without entering maintenance", async () => {
		const applying = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(session, "applyPendingPrompt").mockImplementationOnce(async () => {
			applying.resolve();
			await release.promise;
		});
		const maintenance = vi.spyOn(SessionMaintenance.prototype, "handoff");
		const descriptor = Object.getOwnPropertyDescriptor(SessionTools.prototype, "hasPendingPromptApply");
		if (!descriptor) throw new Error("Expected the stored prompt admission getter");
		Object.defineProperty(SessionTools.prototype, "hasPendingPromptApply", { ...descriptor, get: () => true });
		const result = session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		Object.defineProperty(SessionTools.prototype, "hasPendingPromptApply", descriptor);
		try {
			await applying.promise;
			expect(session.isBusyForSnapshot).toBe(true);
			session.abortHandoff();
			expect(await withTimeout(result, 1500, "Handoff stayed busy during the held prompt restore")).toBe(
				"Handoff cancelled",
			);
			expect(session.isBusyForSnapshot).toBe(false);
		} finally {
			release.resolve();
			await result;
		}
		expect(maintenance).not.toHaveBeenCalled();
	});

	it("cancels a manual handoff through abortCompaction while it reads history", async () => {
		const generate = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await release.promise;
		});

		const outcome = session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		try {
			await reading.promise;
			session.abortCompaction();
			expect(await withTimeout(outcome, 1500, "Handoff stayed active after abortCompaction")).toBe(
				"Handoff cancelled",
			);
		} finally {
			release.resolve();
			await outcome;
		}
		expect(generate).not.toHaveBeenCalled();
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction" && entry.method === "handoff")).toBe(
			false,
		);
	});

	it("refuses a second handoff and still cancels the first while it reads history", async () => {
		const generate = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from handoff");
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const secondRead = Promise.withResolvers<string>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		const loadHistory = vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			if (loadHistory.mock.calls.length === 1) reading.resolve();
			else secondRead.resolve("the second handoff reached the history read");
			await release.promise;
		});
		const report = (handoff: Promise<unknown>) =>
			handoff.then(
				() => "the handoff committed",
				(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
			);

		const first = report(session.handoff());
		await reading.promise;
		const second = report(session.handoff());
		try {
			expect(await Promise.race([second, secondRead.promise])).toBe("Compaction already in progress");
		} finally {
			session.abortHandoff();
			release.resolve();
			await Promise.all([first, second]);
		}

		expect(await first).toBe("Handoff cancelled");
		expect(loadHistory).toHaveBeenCalledTimes(1);
		expect(generate).not.toHaveBeenCalled();
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it("appends nothing when it is cancelled after the document and before the append", async () => {
		const document = "## Goal\nContinue from handoff";
		// Esc arrives while the document is delivered: the generation resolves, and the pass is cancelled before
		// the append it would have made.
		const generate = vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			session.abortHandoff();
			return document;
		});

		const outcome = await session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);

		expect(generate).toHaveBeenCalledTimes(1);
		expect(outcome).toBe("Handoff cancelled");
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction" && entry.method === "handoff")).toBe(
			false,
		);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(false);
	});

	it("publishes nothing when a carry rule cancels the handoff during resume-record preparation", async () => {
		const source = new AbortController();
		const reason = new Error("Cancelled during resume-record preparation");
		const kind = "handoff-cancel-during-resume-record-test";
		let documentGenerated = false;
		let entriesAtAbort: number | undefined;
		registerCarryRule(kind, {
			rule: "newest",
			key: () => {
				if (documentGenerated && !source.signal.aborted) {
					entriesAtAbort = sessionManager.getBranch().filter(entry => entry.type === "compaction").length;
					source.abort(reason);
				}
				return "test";
			},
		});
		try {
			sessionManager.appendCustomEntry(kind, { tracked: true });
			const messages = sessionManager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message)
				.filter(message => message.role === "user" || message.role === "assistant");
			for (let repeat = 0; repeat < 4; repeat++) {
				for (const message of messages) sessionManager.appendMessage(message);
			}
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
				documentGenerated = true;
				return "## Goal\nContinue from handoff";
			});
			const outcome = await session.handoff(undefined, { signal: source.signal }).catch((error: unknown) => error);

			expect(entriesAtAbort).toBe(0);
			expect(outcome).toBe(reason);
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
		} finally {
			registerCarryRule(kind, "newest");
		}
	});

	async function installCompactionHook(onCompaction: (entryId: string) => void | Promise<void>) {
		const extensionsResult = await loadExtensions([], tempDir.path());
		const blocking = await loadExtensionFromFactory(
			pi => {
				pi.on("session_compact", event => onCompaction(event.compactionEntry.id));
			},
			tempDir.path(),
			new EventBus(),
			extensionsResult.runtime,
			"blocking-session-compact",
		);
		const extensionRunner = new ExtensionRunner(
			[blocking],
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: compactionModule.defaultConvertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.keepRecentTokens": 1 }),
			extensionRunner,
			modelRegistry,
			obfuscator,
		});
	}

	it.each(["cancel", "abort", "dispose"] as const)(
		"returns a committed handoff on %s while session_compact is held",
		async action => {
			const document = "## Goal\nContinue from handoff";
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(document);
			const hookRunning = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			await installCompactionHook(async () => {
				hookRunning.resolve();
				await releaseHook.promise;
			});

			const outcome = session.handoff();
			let teardown: Promise<void> | undefined;
			try {
				await withTimeout(hookRunning.promise, 1500, "session_compact did not run");
				expect(
					sessionManager.getEntries().filter(entry => entry.type === "compaction" && entry.method === "handoff"),
				).toHaveLength(1);
				if (action === "cancel") session.abortCompaction();
				else teardown = action === "abort" ? session.abort() : session.dispose();

				expect(await withTimeout(outcome, 1500, "handoff waited for session_compact")).toEqual({
					document,
					savedPath: undefined,
				});
				if (teardown) await withTimeout(teardown, 1500, `${action} waited for session_compact`);
			} finally {
				releaseHook.resolve();
				await Promise.allSettled([outcome, teardown]);
			}
		},
	);

	it("reports what failed after the append, not a cancellation that landed with it", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from handoff");
		const notified: string[] = [];
		const releaseHook = Promise.withResolvers<void>();
		await installCompactionHook(async entryId => {
			notified.push(entryId);
			await releaseHook.promise;
		});
		const append = sessionManager.appendCompaction.bind(sessionManager);
		let published: string | undefined;
		vi.spyOn(sessionManager, "appendCompaction").mockImplementation((...args) => {
			published = append(...args);
			return published;
		});
		const failure = new Error("post-commit bookkeeping failed");
		const buildContext = session.buildDisplaySessionContext.bind(session);
		vi.spyOn(session, "buildDisplaySessionContext").mockImplementation((...args) => {
			if (!published) return buildContext(...args);
			session.abortHandoff();
			throw failure;
		});

		const outcome = session.handoff();
		try {
			await expect(withTimeout(outcome, 1500, "handoff waited for the failed commit's notification")).rejects.toBe(
				failure,
			);
			if (!published) throw new Error("Expected a published compaction entry");
			const entries = sessionManager.getEntries().filter(entry => entry.type === "compaction");
			expect(entries.map(entry => entry.id)).toEqual([published]);
			expect(notified).toEqual([published]);
		} finally {
			releaseHook.resolve();
			await Promise.allSettled([outcome]);
		}
	});

	it("runs post-turn maintenance after a cancelled handoff releases the history read", async () => {
		const { mock, generateHandoffSpy } = await createThresholdHandoffSession(false);
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reading.resolve();
			await release.promise;
		});
		const enteredAdmission = Promise.withResolvers<void>();
		const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
			function (this: SessionMaintenance) {
				const waiting = waitForCleanup.call(this);
				enteredAdmission.resolve();
				return waiting;
			},
		);

		const parked = session.handoff().then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		await reading.promise;
		const turn = session.prompt("Trigger threshold handoff");
		try {
			await enteredAdmission.promise;
			expect(mock.calls).toHaveLength(0);
			expect(generateHandoffSpy).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
		} finally {
			session.abortHandoff();
			release.resolve();
			await Promise.all([parked, turn]);
		}
		await drainMaintenance();

		expect(await parked).toBe("Handoff cancelled");
		expect(mock.calls).toHaveLength(1);
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(1);
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "compaction" && entry.method === "handoff"),
		).toHaveLength(1);
	});

	it("refuses a handoff that a speculation's abort listener calls back", async () => {
		// `cancelSpeculation()` fires the speculative side request's abort signal on the handoff's own stack. A
		// listener on that signal can call `session.handoff()` back in. The claim is stored before the
		// cancellation, so the reentrant call is refused: it generates nothing, commits nothing, and leaves the
		// outer handoff's claim in place for the prompt that follows.
		const originalPrePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let maintenance: SessionMaintenance | undefined;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			messages: Parameters<typeof originalPrePrompt>[0],
		) {
			maintenance = this;
			await originalPrePrompt.call(this, messages);
		});
		const mainStream = createMockModel({
			responses: [{ content: ["seeded speculation"] }, { content: ["ordinary reply"] }],
		});
		const speculationStarted = Promise.withResolvers<void>();
		const outerGenerating = Promise.withResolvers<void>();
		const outerFinish = Promise.withResolvers<string>();
		const generated: string[] = [];
		let inner: Promise<unknown> | undefined;
		let aborts = 0;
		const sideStream = createMockModel({
			handler: async (context, options) => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("reentrant-inner")) {
					generated.push("inner");
					return { content: ["## Goal\ninner summary"] };
				}
				if (last.includes("reentrant-outer")) {
					generated.push("outer");
					outerGenerating.resolve();
					return { content: [await outerFinish.promise] };
				}
				generated.push("speculation");
				const signal = options?.signal;
				if (!signal) throw new Error("Expected the speculation's signal");
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						aborts += 1;
						inner = session.handoff("reentrant-inner").then(
							result => result?.document ?? "the inner handoff returned nothing",
							(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
						);
						aborted.resolve();
					},
					{ once: true },
				);
				speculationStarted.resolve();
				await aborted.promise;
				return { content: ["discarded speculation"] };
			},
		});
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await session.dispose();
		sessionManager = await SessionManager.open(sessionFile, tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mainStream.stream,
				getApiKey: () => "test-key",
				convertToLlm: compactionModule.defaultConvertToLlm,
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 50_000,
				"compaction.modelThresholdsEnabled": false,
				"compaction.methodOrder": ["handoff"],
			}),
			modelRegistry,
			obfuscator,
			sideStreamFn: sideStream.stream,
		});
		let outer: Promise<HandoffResult | undefined> | undefined;
		try {
			await session.prompt("arm background handoff");
			await drainMaintenance();
			if (!maintenance) throw new Error("The prompt did not reach pre-prompt maintenance");
			maintenance.maybeStartSpeculativeCompaction(49_000, 100_000);
			expect(session.compactionSpeculation).toBe("running");
			const speculationCompletion = maintenance.speculationCompletion;
			if (!speculationCompletion) throw new Error("Expected a speculative completion");
			await Promise.race([
				speculationStarted.promise,
				speculationCompletion.then(() => {
					throw new Error("The speculation ended before it installed its abort listener");
				}),
			]);

			outer = session.handoff("reentrant-outer");
			void outer.catch(() => {});
			await Promise.race([
				outerGenerating.promise,
				outer.then(() => {
					throw new Error("The outer handoff never reached its generation");
				}),
			]);
			expect(aborts).toBe(1);
			if (!inner) throw new Error("The abort listener did not call the inner handoff");

			expect(await inner).toBe("Compaction already in progress");
			expect(generated).toEqual(["speculation", "outer"]);
			// The outer handoff still owns the session while it generates.
			expect(session.isCompacting).toBe(true);
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);

			outerFinish.resolve("## Goal\nouter summary");
			expect((await outer)?.document).toContain("outer summary");
			expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		} finally {
			outerFinish.resolve("## Goal\nouter summary");
			await outer?.catch(() => {});
			await inner;
		}
	}, 15_000);

	it("commits nothing against a branch a speculation's abort listener discarded", async () => {
		// The same listener can rewrite the branch instead of calling back. The cancellation stays ahead of the
		// history read and the preparation, so the handoff sees the branch the listener left: here that branch
		// holds no messages, so it refuses. Reading the branch before cancelling would snapshot entries the
		// listener then discards and commit a handoff whose kept entry is not on the session any more.
		const originalPrePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let maintenance: SessionMaintenance | undefined;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			messages: Parameters<typeof originalPrePrompt>[0],
		) {
			maintenance = this;
			await originalPrePrompt.call(this, messages);
		});
		const mainStream = createMockModel({ responses: [{ content: ["seeded speculation"] }] });
		const speculationStarted = Promise.withResolvers<void>();
		const generated: string[] = [];
		let aborts = 0;
		const sideStream = createMockModel({
			handler: async (context, options) => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("reset-outer")) {
					generated.push("handoff");
					return { content: ["## Goal\nsummary of a discarded branch"] };
				}
				generated.push("speculation");
				const signal = options?.signal;
				if (!signal) throw new Error("Expected the speculation's signal");
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						aborts += 1;
						sessionManager.resetLeaf();
						aborted.resolve();
					},
					{ once: true },
				);
				speculationStarted.resolve();
				await aborted.promise;
				return { content: ["discarded speculation"] };
			},
		});
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await session.dispose();
		sessionManager = await SessionManager.open(sessionFile, tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mainStream.stream,
				getApiKey: () => "test-key",
				convertToLlm: compactionModule.defaultConvertToLlm,
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 50_000,
				"compaction.modelThresholdsEnabled": false,
				"compaction.methodOrder": ["handoff"],
			}),
			modelRegistry,
			obfuscator,
			sideStreamFn: sideStream.stream,
		});
		await session.prompt("arm background handoff");
		await drainMaintenance();
		if (!maintenance) throw new Error("The prompt did not reach pre-prompt maintenance");
		maintenance.maybeStartSpeculativeCompaction(49_000, 100_000);
		expect(session.compactionSpeculation).toBe("running");
		const speculationCompletion = maintenance.speculationCompletion;
		if (!speculationCompletion) throw new Error("Expected a speculative completion");
		await Promise.race([
			speculationStarted.promise,
			speculationCompletion.then(() => {
				throw new Error("The speculation ended before it installed its abort listener");
			}),
		]);

		const outcome = await session.handoff("reset-outer").then(
			result => result?.document ?? "the handoff returned nothing",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);

		expect(aborts).toBe(1);
		expect(outcome).toBe("Nothing to hand off (no messages yet)");
		expect(generated).toEqual(["speculation"]);
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expect(session.isCompacting).toBe(false);
	}, 15_000);

	// Written as a literal so the regression rows also run on the parent revisions.
	const MANUAL_WRITER_OUTCOME = { continuationScheduled: false, manualWriterOwnsSession: true } as const;

	it("yields the session to a handoff that the speculation claim's abort listener starts", async () => {
		const originalPrePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let maintenance: SessionMaintenance | undefined;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			messages: Parameters<typeof originalPrePrompt>[0],
		) {
			maintenance = this;
			await originalPrePrompt.call(this, messages);
		});
		const mainStream = createMockModel({
			responses: [{ content: ["seeded speculation"] }, { content: ["ordinary reply"] }],
		});
		const speculationStarted = Promise.withResolvers<void>();
		const generated: string[] = [];
		let manual: Promise<string> | undefined;
		let aborts = 0;
		let speculationRan = false;
		const sideStream = createMockModel({
			handler: async (context, options) => {
				const last = JSON.stringify(context.messages.at(-1));
				if (last.includes("spec-race-manual")) {
					generated.push("manual");
					return { content: ["## Goal\nmanual writer summary"] };
				}
				if (speculationRan) {
					generated.push("automatic");
					return { content: ["## Goal\nautomatic pass summary"] };
				}
				speculationRan = true;
				generated.push("speculation");
				const signal = options?.signal;
				if (!signal) throw new Error("Expected the speculation's signal");
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						aborts += 1;
						manual = session.handoff("spec-race-manual").then(
							result => result?.document ?? "the handoff returned nothing",
							(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
						);
						aborted.resolve();
					},
					{ once: true },
				);
				speculationStarted.resolve();
				await aborted.promise;
				return { content: ["discarded speculation"] };
			},
		});
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await session.dispose();
		sessionManager = await SessionManager.open(sessionFile, tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mainStream.stream,
				getApiKey: () => "test-key",
				convertToLlm: compactionModule.defaultConvertToLlm,
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.thresholdTokens": 50_000,
				"compaction.modelThresholdsEnabled": false,
				"compaction.methodOrder": ["handoff"],
			}),
			modelRegistry,
			obfuscator,
			sideStreamFn: sideStream.stream,
		});
		try {
			await session.prompt("arm background handoff");
			await drainMaintenance();
			if (!maintenance) throw new Error("The prompt did not reach pre-prompt maintenance");
			maintenance.maybeStartSpeculativeCompaction(49_000, 100_000);
			expect(session.compactionSpeculation).toBe("running");
			const speculationCompletion = maintenance.speculationCompletion;
			if (!speculationCompletion) throw new Error("Expected a speculative completion");
			await Promise.race([
				speculationStarted.promise,
				speculationCompletion.then(() => {
					throw new Error("The speculation ended before it installed its abort listener");
				}),
			]);

			const automatic = await maintenance.runAutoCompaction("threshold", false, {
				triggerContextTokens: 60_000,
			});

			expect(aborts).toBe(1);
			if (!manual) throw new Error("The abort listener did not start the manual handoff");
			expect(await manual).toBe("## Goal\nmanual writer summary");
			expect(generated).toEqual(["speculation", "manual"]);
			const compactions = sessionManager.getEntries().filter(entry => entry.type === "compaction");
			expect(compactions).toHaveLength(1);
			const kept = compactions[0];
			expect(kept?.type === "compaction" ? kept.summary : undefined).toContain("manual writer summary");
			expect(automatic).toEqual(MANUAL_WRITER_OUTCOME);
		} finally {
			await manual;
		}
	}, 15_000);

	async function createWriterRaceSession(
		responses: MockResponse[],
		{
			autoCompact = true,
			route,
			startingModel = model,
		}: { autoCompact?: boolean; route?: Model; startingModel?: Model } = {},
	) {
		const seed = sessionManager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		if (seed?.type !== "message" || seed.message.role !== "assistant") throw new Error("Missing seed reply");
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		for (let index = 0; index < 8; index += 1) {
			const text = `earlier exchange ${index} ${"history to compact ".repeat(route ? 1200 : 30)}`;
			sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
			sessionManager.appendMessage({ ...seed.message, content: [{ type: "text", text }], timestamp: Date.now() });
		}
		const mock = createMockModel({ id: model.id, provider: model.provider, responses });
		const requests: Model[] = [];
		const agent = new Agent({
			initialState: { model: startingModel, systemPrompt: ["Test"], tools: [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm: compactionModule.defaultConvertToLlm,
			streamFn: (serving, context, options) => {
				requests.push(serving);
				return mock.stream(serving, context, options);
			},
		});
		if (route) {
			const setRouteHook = agent.setRouteHook.bind(agent);
			vi.spyOn(agent, "setRouteHook").mockImplementation((choose, install) =>
				setRouteHook(choose && (async () => ({ model: route })), install),
			);
		}
		session = new AgentSession({
			agent,
			sessionManager,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": autoCompact,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 50_000,
				"compaction.modelThresholdsEnabled": false,
				"contextPromotion.enabled": false,
			}),
		});
		events = [];
		session.subscribe(event => {
			events.push(event);
		});
		agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return { mock, requests };
	}

	function holdManualWriter() {
		const generating = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			generating.resolve();
			return finish.promise;
		});
		return { generating: generating.promise, finish };
	}

	function stubAutomaticSummary(summary: string) {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
	}

	function observeOverflowPass() {
		const finished = Promise.withResolvers<void>();
		const runAutoCompaction = SessionMaintenance.prototype.runAutoCompaction;
		vi.spyOn(SessionMaintenance.prototype, "runAutoCompaction").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			const result = await runAutoCompaction.apply(this, args);
			if (args[0] === "overflow") finished.resolve();
			return result;
		});
		return finished.promise;
	}

	function summaries(): string[] {
		return sessionManager.getEntries().flatMap(entry => (entry.type === "compaction" ? [entry.summary] : []));
	}

	it("retries the overflowed prompt after cancellation during its published summary notification", async () => {
		const { mock } = await createWriterRaceSession([
			{ stopReason: "error", errorMessage: "context_length_exceeded: Your input exceeds the context window." },
			{ content: ["Recovered"] },
		]);
		stubAutomaticSummary("automatic overflow summary");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(async event => {
			if (event.type !== "auto_compaction_end" || !event.result) return;
			entered.resolve();
			await release.promise;
		});
		const turn = session.prompt("Retry after the summary is published");
		try {
			await withTimeout(entered.promise, 3000, "Expected overflow recovery to publish");
			session.abortCompaction();
			release.resolve();
			await turn;
			await drainMaintenance();
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("automatic overflow summary");
		} finally {
			release.resolve();
			unsubscribe();
			await turn;
		}
	});

	it("retries a below-window length stop after compaction cancellation during failed-turn cleanup", async () => {
		const { mock } = await createWriterRaceSession([
			{ stopReason: "length", content: [] },
			{ content: ["Recovered"] },
		]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const drop = TurnRecovery.prototype.dropPersistedAssistantTurn;
		vi.spyOn(TurnRecovery.prototype, "dropPersistedAssistantTurn").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args
		) {
			entered.resolve();
			await release.promise;
			return await drop.apply(this, args);
		});
		const turn = session.prompt("Retry the empty length stop");
		try {
			await withTimeout(entered.promise, 3000, "Expected cleanup of the incomplete turn");
			session.abortCompaction();
			release.resolve();
			await turn;
			await drainMaintenance();
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("Retry the empty length stop");
		} finally {
			release.resolve();
			await turn;
		}
	});

	it.each([
		{
			name: "overflow",
			failed: {
				stopReason: "error",
				errorMessage: "context_length_exceeded: Your input exceeds the context window.",
			},
		},
		{ name: "incomplete", failed: { stopReason: "length", content: [] } },
	] satisfies { name: string; failed: MockResponse }[])(
		"keeps the $name promotion retry after compaction cancellation",
		async ({ failed }) => {
			const { requests } = await createWriterRaceSession([failed, { content: ["Recovered"] }]);
			cfgContextPromotionEnabled.override(session.settings, true);
			const target = { ...model, id: "promotion-target", contextWindow: (model.contextWindow ?? 16_000) * 2 };
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(SessionMaintenance.prototype, "resolveContextPromotionTarget").mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				return target;
			});
			const turn = session.prompt("Retry on the larger model");
			try {
				await withTimeout(entered.promise, 3000, "Expected context promotion");
				session.abortCompaction();
				release.resolve();
				await turn;
				await drainMaintenance();
				expect(requests.map(request => request.id)).toEqual([model.id, target.id]);
			} finally {
				release.resolve();
				await turn;
			}
		},
	);

	it.each(["first", "successor"] as const)(
		"preserves the base request count when the %s of two overlapping agent ends failed",
		async failed => {
			const failure: MockResponse = { stopReason: "error", errorMessage: "503 Service Unavailable" };
			const success: MockResponse = { content: ["Successful turn"] };
			const { requests } = await createWriterRaceSession(
				failed === "first" ? [failure, success, success] : [success, failure, success],
			);
			const firstEntered = Promise.withResolvers<void>();
			const secondEntered = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const releaseSecond = Promise.withResolvers<void>();
			const onEnd = GoalRuntime.prototype.onAgentEnd;
			vi.spyOn(GoalRuntime.prototype, "onAgentEnd")
				.mockImplementationOnce(async function (this: GoalRuntime, ...args) {
					firstEntered.resolve();
					await releaseFirst.promise;
					return onEnd.apply(this, args);
				})
				.mockImplementationOnce(async function (this: GoalRuntime, ...args) {
					secondEntered.resolve();
					await releaseSecond.promise;
					return onEnd.apply(this, args);
				});
			const first = session.agent.prompt({ role: "user", content: "First", timestamp: Date.now() });
			let second: Promise<void> | undefined;
			try {
				await withTimeout(firstEntered.promise, 3000, "Expected the first goal callback");
				await first;
				second = session.agent.prompt({ role: "user", content: "Second", timestamp: Date.now() });
				await withTimeout(secondEntered.promise, 3000, "Expected the second goal callback");
				await second;
				releaseFirst.resolve();
				const yieldToFirst = Promise.withResolvers<void>();
				setImmediate(yieldToFirst.resolve);
				await yieldToFirst.promise;
				releaseSecond.resolve();
				await drainMaintenance();
				expect(requests).toHaveLength(2);
			} finally {
				releaseFirst.resolve();
				releaseSecond.resolve();
				await Promise.allSettled([first, second]);
			}
		},
	);

	it("sends the fitted route request after cancellation during its published summary notification", async () => {
		const route = { ...model, id: "small-route", contextWindow: 16_000, maxTokens: 2_000 };
		const { requests, mock } = await createWriterRaceSession([{ content: ["Answer on smaller route"] }], {
			autoCompact: false,
			route,
		});
		stubAutomaticSummary("route-fit summary");
		const unsubscribe = session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.result) session.abortCompaction();
		});
		try {
			await session.prompt("Send through the fitted route");
			await drainMaintenance();
			expect(requests.map(request => request.id)).toEqual([route.id]);
			expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("route-fit summary");
		} finally {
			unsubscribe();
		}
	});

	it.each([
		{
			name: "installs a route with Auto-Compact off after the manual handoff makes its context fit",
			interrupt: false,
		},
		{ name: "cancels route fitting without waiting for the handoff to finish", interrupt: true },
	])(
		"$name",
		async ({ interrupt }) => {
			const route = { ...model, id: "small-route", contextWindow: 16_000, maxTokens: 2_000 };
			const { mock, requests } = await createWriterRaceSession([{ content: ["answer on small route"] }], {
				autoCompact: false,
				route,
			});
			const writer = holdManualWriter();
			const checked = observeOverflowPass();
			const fit = SessionMaintenance.prototype.fitContextToRoute;
			const fitted = Promise.withResolvers<boolean>();
			let manual: Promise<HandoffResult | undefined> | undefined;
			vi.spyOn(SessionMaintenance.prototype, "fitContextToRoute").mockImplementation(
				async function (this: SessionMaintenance, target, signal) {
					manual = session.handoff("manual route winner");
					void manual.catch(() => {});
					await writer.generating;
					expect(this.contextFitsModel(target)).toBe(false);
					const result = await fit.call(this, target, signal);
					fitted.resolve(result);
					return result;
				},
			);
			stubAutomaticSummary("automatic route summary");
			const turn = session.prompt("Answer using the smaller route");
			try {
				await Promise.race([
					checked,
					turn.then(() => {
						throw new Error("The turn skipped route fitting");
					}),
				]);
				if (interrupt) {
					const abort = session.abort();
					// Once queued promise reactions have drained, the writer is still held.
					const drained = Promise.withResolvers<void>();
					setImmediate(drained.resolve);
					const result = await Promise.race([fitted.promise, drained.promise]);
					writer.finish.resolve("## Goal\nmanual route summary");
					await Promise.all([abort, turn]);
					expect(result).toBe(false);
					expect(session.lastRouteStop).toBeUndefined();
					expect(requests).toEqual([]);
					expect(summaries()).toEqual([]);
					return;
				}
				writer.finish.resolve("## Goal\nmanual route summary");
				await turn;
				await drainMaintenance();
				expect(session.lastRouteStop).toBeUndefined();
				expect(requests.map(request => request.id)).toEqual([route.id]);
				expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("manual route summary");
				expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("Answer using the smaller route");
				expect(summaries()).toEqual(["## Goal\nmanual route summary"]);
				expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
			} finally {
				writer.finish.resolve("## Goal\nmanual route summary");
				await Promise.allSettled([turn, manual]);
			}
		},
		15_000,
	);

	it.each([
		{ name: "retries the overflowed prompt once the manual handoff makes it fit", interrupt: false },
		{ name: "stops overflow recovery when the user interrupts the wait for a manual writer", interrupt: true },
	])(
		"$name",
		async ({ interrupt }) => {
			const errorMessage = "context_length_exceeded: Your input exceeds the context window of this model.";
			const { mock } = await createWriterRaceSession([
				{ stopReason: "error", errorMessage, content: [{ type: "thinking", thinking: "failed overflow turn" }] },
				{ content: ["answer after manual handoff"] },
			]);
			const writer = holdManualWriter();
			const checked = observeOverflowPass();
			stubAutomaticSummary("automatic overflow summary");
			const recover = TurnRecovery.prototype.runRecoveryCompactionWithRollback;
			let manual: Promise<HandoffResult | undefined> | undefined;
			vi.spyOn(TurnRecovery.prototype, "runRecoveryCompactionWithRollback").mockImplementation(async function (
				this: TurnRecovery,
				...args
			) {
				manual = session.handoff("manual overflow winner");
				void manual.catch(() => {});
				await writer.generating;
				return recover.apply(this, args);
			});

			const turn = session.prompt("Retry this same prompt");
			try {
				await Promise.race([
					checked,
					turn.then(() => {
						throw new Error("The turn skipped overflow recovery");
					}),
				]);
				const hasFailedTurn = sessionManager
					.getBranch()
					.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.errorMessage === errorMessage,
					);
				const abort = interrupt ? session.abort() : undefined;
				writer.finish.resolve("## Goal\nmanual overflow summary");
				await turn;
				await abort;
				await drainMaintenance();
				if (interrupt) {
					expect(summaries()).toEqual([]);
					expect(mock.calls).toHaveLength(1);
					return;
				}
				expect(hasFailedTurn).toBe(true);
				expect(summaries()).toEqual(["## Goal\nmanual overflow summary"]);
				expect(mock.calls).toHaveLength(2);
				const retry = JSON.stringify(mock.calls[1]?.context.messages);
				expect(retry).toContain("manual overflow summary");
				expect(retry).toContain("Retry this same prompt");
				expect(retry).not.toContain("failed overflow turn");
				expect(JSON.stringify(session.messages.at(-1))).toContain("answer after manual handoff");
			} finally {
				writer.finish.resolve("## Goal\nmanual overflow summary");
				await Promise.allSettled([turn, manual]);
			}
		},
		15_000,
	);

	it("keeps the automatic writer claimed when overflow recovery copies a journal entry", async () => {
		const errorMessage = "context_length_exceeded: Your input exceeds the context window of this model.";
		const { mock } = await createWriterRaceSession([
			{ stopReason: "error", errorMessage, content: [{ type: "thinking", thinking: "failed overflow turn" }] },
			{ content: ["answer after compaction"] },
		]);
		const writer = holdManualWriter();
		const checked = observeOverflowPass();
		const summary = "automatic summary after copying the journal tail";
		stubAutomaticSummary(summary);
		const marker = "journal entry after the failed turn";
		const recover = TurnRecovery.prototype.runRecoveryCompactionWithRollback;
		const appended = sessionManager.onEntryAppended;
		let manual: Promise<HandoffResult | undefined | Error> | undefined;
		let compactingAtCopy: boolean | undefined;
		vi.spyOn(TurnRecovery.prototype, "runRecoveryCompactionWithRollback").mockImplementation(function (
			this: TurnRecovery,
			...args
		) {
			sessionManager.appendCustomEntry(marker);
			sessionManager.onEntryAppended = entry => {
				appended?.(entry);
				if (entry.type !== "custom" || entry.customType !== marker || !entry.copyOf) return;
				compactingAtCopy = session.isCompacting;
				manual = session.handoff("handoff inside journal append").catch((error: Error) => error);
			};
			return recover.apply(this, args);
		});

		const turn = session.prompt("Retry with a journal entry behind the failed answer");
		try {
			await Promise.race([
				checked,
				turn.then(() => {
					throw new Error("The turn skipped overflow recovery");
				}),
			]);
			writer.finish.resolve("## Goal\nmanual summary from the journal callback");
			await turn;
			const outcome = await manual;
			await drainMaintenance();
			expect(summaries()).toEqual([summary]);
			expect(compactingAtCopy).toBe(true);
			expect(outcome).toEqual(new Error("Compaction already in progress"));
			expect(mock.calls).toHaveLength(2);
		} finally {
			writer.finish.resolve("");
			sessionManager.onEntryAppended = appended;
			await Promise.allSettled([turn, manual]);
		}
	}, 15_000);

	it("sends a single copy of the overflow prompt retained by a manual handoff", async () => {
		for (const kind of ["custom", "user"] as const) {
			const errorMessage = "context_length_exceeded: Your input exceeds the context window of this model.";
			const { mock } = await createWriterRaceSession([
				{ stopReason: "error", errorMessage, content: [{ type: "thinking", thinking: "failed overflow turn" }] },
				{ content: ["answer after manual handoff"] },
			]);
			cfgCompactionKeepRecentTokens.override(session.settings, 384);
			const writer = holdManualWriter();
			const checked = observeOverflowPass();
			const recover = TurnRecovery.prototype.runRecoveryCompactionWithRollback;
			let manual: Promise<HandoffResult | undefined> | undefined;
			vi.spyOn(TurnRecovery.prototype, "runRecoveryCompactionWithRollback").mockImplementation(async function (
				this: TurnRecovery,
				...args
			) {
				manual = session.handoff("handoff with a retained tail");
				void manual.catch(() => {});
				await writer.generating;
				return recover.apply(this, args);
			});

			const request = "Retry this request retained in the journal";
			const turn =
				kind === "custom"
					? session.promptCustomMessage({
							customType: "operator-request",
							content: request,
							display: true,
							attribution: "user",
						})
					: session.prompt(request);
			try {
				await checked;
				writer.finish.resolve("## Goal\nmanual summary with a retained tail");
				await turn;
				await drainMaintenance();
				expect(mock.calls).toHaveLength(2);
				const retry = mock.calls[1]?.context.messages ?? [];
				expect(JSON.stringify(retry)).toContain("manual summary with a retained tail");
				expect(retry.filter(message => JSON.stringify(message.content).includes(request))).toHaveLength(1);
			} finally {
				writer.finish.resolve("");
				await Promise.allSettled([turn, manual]);
				vi.restoreAllMocks();
			}
		}
	}, 15_000);

	it("writes the post-turn threshold summary after the competing manual handoff is cancelled", async () => {
		await createWriterRaceSession([{ content: ["ordinary reply"], usage: { contextTokens: 250_000 } }], {
			startingModel: { ...model, contextWindow: 1_000_000 },
		});
		const writer = holdManualWriter();
		stubAutomaticSummary("automatic threshold summary");
		const checking = Promise.withResolvers<{
			automaticParked: Promise<void>;
			bothParked: Promise<void>;
			release: () => void;
		}>();
		const checkCompaction = SessionMaintenance.prototype.checkCompaction;
		let releaseHistory: (() => void) | undefined;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			const read = parkWritersOnOneRead();
			releaseHistory = read.release;
			checking.resolve(read);
			return checkCompaction.apply(this, args);
		});
		const cancel = new AbortController();
		const turn = session.prompt("Finish before crossing the threshold");
		let manual: Promise<string> | undefined;
		try {
			const postTurnRead = await Promise.race([
				checking.promise,
				turn.then(() => {
					throw new Error("The turn skipped threshold maintenance");
				}),
			]);
			await postTurnRead.automaticParked;
			manual = session.handoff("cancelled threshold writer", { signal: cancel.signal }).then(
				() => "manual handoff completed",
				(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
			);
			await postTurnRead.bothParked;
			postTurnRead.release();
			await Promise.race([writer.generating, manual]);
			const beforeCancellation = summaries();
			cancel.abort();
			writer.finish.resolve("## Goal\ncancelled threshold summary");
			await turn;
			await drainMaintenance();
			expect(await manual).toBe("Handoff cancelled");
			expect(beforeCancellation).toEqual([]);
			expect(summaries()).toEqual(["automatic threshold summary"]);
			expect(events.filter(event => event.type === "auto_compaction_start")).toMatchObject([
				{ reason: "threshold" },
			]);
		} finally {
			releaseHistory?.();
			cancel.abort();
			writer.finish.resolve("## Goal\ncancelled threshold summary");
			await Promise.allSettled([turn, manual]);
		}
	}, 15_000);

	it.each([
		{
			name: "commits the handoff when an automatic pass that shared its history read loses admission",
			explicitRollover: false,
		},
		{ name: "reports the manual writer before selecting an automatic method", explicitRollover: true },
	])(
		"$name",
		async ({ explicitRollover }) => {
			await createWriterRaceSession([]);
			cfgCompactionMethodOrder.set(session.settings, ["handoff"]);
			const generateHandoffSpy = vi
				.spyOn(compactionModule, "generateHandoffFromContext")
				.mockResolvedValue("## Goal\nContinue from here");
			let maintenance: SessionMaintenance | undefined;
			const capture = vi
				.spyOn(SessionMaintenance.prototype, "runIdleCompaction")
				.mockImplementation(async function (this: SessionMaintenance) {
					maintenance = this;
				});
			await session.runIdleCompaction();
			capture.mockRestore();
			if (!maintenance) throw new Error("Expected the session's maintenance");
			const reading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
			vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
				reading.resolve();
				await release.promise;
			});

			// With no rollover tools, an explicit request exits before the speculation claim.
			const automatic = maintenance.runAutoCompaction(explicitRollover ? "threshold" : "idle", false, {
				explicitNewContextRequest: explicitRollover,
			});
			await reading.promise;
			const handoff = session.handoff().then(
				result => result?.document ?? "the handoff returned nothing",
				(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
			);
			release.resolve();
			const automaticResult = await automatic;

			const document = await handoff;
			expect(automaticResult).toEqual(MANUAL_WRITER_OUTCOME);
			expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
			expect(document).toBe("## Goal\nContinue from here");
			expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
			const compactions = sessionManager.getEntries().filter(entry => entry.type === "compaction");
			expect(compactions).toHaveLength(1);
			const kept = compactions[0];
			expect(kept?.type === "compaction" ? kept.method : undefined).toBe("handoff");
			expect(kept?.type === "compaction" ? kept.summary : undefined).toBe(document);
		},
		15_000,
	);

	/**
	 * Park the post-turn threshold pass and a manual handoff on one `loadHistory()`.
	 * `automaticParked` resolves when the first pass is in the read, `bothParked` when
	 * the second one joins it, and `release` lets both resume from that one read.
	 */
	function parkWritersOnOneRead(): {
		automaticParked: Promise<void>;
		bothParked: Promise<void>;
		release: () => void;
		parkedReads: () => number;
	} {
		let parkedReads = 0;
		let released = false;
		const automaticParked = Promise.withResolvers<void>();
		const bothParked = Promise.withResolvers<void>();
		const read = Promise.withResolvers<void>();
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			if (!released) {
				parkedReads += 1;
				if (parkedReads === 1) automaticParked.resolve();
				if (parkedReads === 2) bothParked.resolve();
			}
			await read.promise;
		});
		return {
			automaticParked: automaticParked.promise,
			bothParked: bothParked.promise,
			release: () => {
				released = true;
				read.resolve();
			},
			parkedReads: () => parkedReads,
		};
	}

	it("commits one handoff when a threshold pass and a manual handoff share one history read", async () => {
		// The threshold pass reads the history before it owns anything, so a manual handoff
		// that starts while it is parked in that read passes its own ownership check and
		// claims the session. Both resume from the one read: without writer admission the
		// threshold pass generates a second document and commits a second entry, and one
		// handed-off session gets two handoff compaction entries.
		const { generateHandoffSpy } = await createThresholdHandoffSession(false);
		// A background speculation reads the history too; this row is about the two writers.
		cfgCompactionAsyncEnabled.set(session.settings, false);
		const read = parkWritersOnOneRead();

		const turn = session.prompt("Trigger threshold handoff");
		await read.automaticParked;
		const manual = session.handoff();
		await read.bothParked;
		read.release();
		const document = await manual;
		await turn;
		await drainMaintenance();

		// The instrument saw both writers in the one read, so one admitted writer is a
		// decision and not a pass that never started.
		expect(read.parkedReads()).toBe(2);
		const compactions = sessionManager.getEntries().filter(entry => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({ method: "handoff" });
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(document?.document).toContain("Continue from here");
	});

	it("commits nothing when both passes sharing one history read are cancelled", async () => {
		// Control for the row above, and it holds without the admission check too: admitting
		// one writer must not turn a cancelled pair into a commit.
		await createThresholdHandoffSession(false);
		cfgCompactionAsyncEnabled.set(session.settings, false);
		const read = parkWritersOnOneRead();
		const generating = Promise.withResolvers<void>();
		const finishGeneration = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => {
			generating.resolve();
			return finishGeneration.promise;
		});
		const cancelManual = new AbortController();

		const turn = session.prompt("Trigger threshold handoff");
		await read.automaticParked;
		const manual = session.handoff(undefined, { signal: cancelManual.signal }).then(
			() => "the handoff committed",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		await read.bothParked;
		read.release();
		await generating.promise;
		// Esc reaches both writers: the manual handoff through the signal its caller holds,
		// the automatic pass through its own abort.
		cancelManual.abort();
		session.abortCompaction();
		finishGeneration.resolve("## Goal\nContinue from here");

		// With writer admission the handoff holds the session and the cancellation is what it
		// reports; without it the automatic pass claims first and the handoff is refused after
		// its read instead. Either way the cancelled pair commits nothing, which is what this
		// control holds fixed.
		expect(["Handoff cancelled", "Compaction already in progress"]).toContain(await manual);
		await turn;
		await drainMaintenance();
		expect(read.parkedReads()).toBe(2);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it("commits a handoff that had to read the history first", async () => {
		// The handoff claims the session before it reads, so an admission check repeated
		// after that read would read the handoff's own claim and refuse every handoff that
		// starts on an unread history.
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockResolvedValue("## Goal\nContinue from here");
		let reads = 0;
		vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValue(false);
		vi.spyOn(sessionManager, "loadHistory").mockImplementation(async () => {
			reads += 1;
		});

		const result = await session.handoff();

		expect(reads).toBe(1);
		expect(result?.document).toContain("Continue from here");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});
});

// A speculation the handoff cancelled can still reach generateDocument() after its history read, with its signal
// already aborted. That call owns no handoff state: the generation that runs keeps it.
describe("SessionHandoff refused generation", () => {
	let refusedModel: Model;

	beforeAll(() => {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		refusedModel = bundled;
	});

	it("leaves a running generation's abort state in place", async () => {
		const route = Promise.withResolvers<Model>();
		const host = {
			setSkipPostTurnMaintenance: vi.fn(),
			model: () => refusedModel,
			chooseSideRoute: () => route.promise,
		};
		const handoff = new SessionHandoff(host as unknown as SessionHandoffHost);
		const outcome = handoff.generateDocument().then(
			() => "the generation returned",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		await Promise.resolve();
		await Promise.resolve();
		expect(handoff.hasActivePass).toBe(true);

		const cancelled = new AbortController();
		cancelled.abort();
		await expect(handoff.generateDocument(undefined, { signal: cancelled.signal })).rejects.toThrow(
			"Handoff cancelled",
		);

		// The refused call owned no state: Esc still reaches the generation that runs.
		expect(handoff.hasActivePass).toBe(true);
		handoff.abortHandoff(new Error("Handoff cancelled"));
		route.resolve(refusedModel);
		expect(await outcome).toBe("Handoff cancelled");
	});
});
