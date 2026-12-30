import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ExtensionRunner,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { HandoffResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

import {
	cfgCompactionEnabled,
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionMethodOrder,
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

	it("routes a real handoff request to the live conversation at an Anthropic gateway", async () => {
		const requests: Array<{ headers: Headers; userId: string }> = [];
		const gateway = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = (await request.json()) as { metadata: { user_id: string } };
				requests.push({ headers: request.headers, userId: body.metadata.user_id });
				const text = requests.length === 1 ? "Ready" : "## Goal\nContinue from here";
				const frames = [
					{
						type: "message_start",
						message: { id: `msg_${requests.length}`, usage: { input_tokens: 16, output_tokens: 0 } },
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
					{ type: "message_stop" },
				];
				return new Response(
					frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		try {
			await session.dispose();
			sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
			session = new AgentSession({
				agent: new Agent({
					initialState: { model: { ...model, baseUrl: gateway.url.origin }, systemPrompt: ["Test"], tools: [] },
					convertToLlm: compactionModule.defaultConvertToLlm,
					streamFn: streamSimple,
					getApiKey: () => "test-key",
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
				sideStreamFn: streamSimple,
			});
			await session.prompt("Keep this conversation for the handoff.");
			await session.handoff();

			expect(requests).toHaveLength(2);
			const parent = requests[0].headers.get("x-claude-code-session-id");
			expect(parent).toBe(session.sessionId);
			expect(requests[1].headers.get("x-claude-code-session-id")).toBe(parent);
			expect(JSON.parse(requests[1].userId).session_id).toBe(parent);
		} finally {
			await gateway.stop(true);
		}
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

	it("saves auto-handoff document to disk when enabled", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(handoffText);

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result?.savedPath).toBeDefined();
		if (!result?.savedPath) throw new Error("Expected handoff document path");
		expect(result.savedPath.endsWith(".md")).toBe(true);
		const savedText = await Bun.file(result.savedPath).text();
		expect(savedText).toContain(handoffText);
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

	it("reports a commit that fails after an Esc as the commit's failure, not as a cancellation", async () => {
		// Once the handoff starts its commit, an Esc no longer decides its outcome: the commit may already have written
		// its entry, so its own failure surfaces. Guard for the `committing` flag: without it the handoff's claim pass
		// would report the Esc's "Handoff cancelled" in place of the commit's error.
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue");
		const appendFailure = new Error("compaction append failed");
		const append = vi.spyOn(sessionManager, "appendCompaction").mockImplementation(() => {
			void session.abortCompaction();
			throw appendFailure;
		});

		await expect(session.handoff()).rejects.toThrow("compaction append failed");
		expect(append).toHaveBeenCalledTimes(1);
		expect(session.isCompacting).toBe(false);
	});

	for (const kind of ["abort with a reason", "abort", "abortCompaction"] as const) {
		it(`cancels the handoff when ${kind} arrives after generation returned and before the commit`, async () => {
			// Generation's own controller is gone once it returns; the handoff's claim pass still decides until the
			// commit starts, so nothing is committed and the interrupt's reason is reported.
			const reason = "Harness stopped after the handoff generated";
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue");
			const generate = SessionHandoff.prototype.generateDocument;
			let stop: Promise<void> | undefined;
			vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(async function (
				this: SessionHandoff,
				...args: Parameters<typeof generate>
			) {
				const result = await generate.apply(this, args);
				if (kind === "abort with a reason") stop = session.abort({ reason });
				else if (kind === "abort") stop = session.abort();
				else void session.abortCompaction();
				return result;
			});
			const compactionsBefore = sessionManager.getEntries().filter(entry => entry.type === "compaction").length;

			const expected =
				kind === "abort with a reason"
					? reason
					: kind === "abort"
						? "Handoff aborted by session"
						: "Handoff cancelled";
			await expect(session.handoff()).rejects.toThrow(expected);
			await stop;
			expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(
				compactionsBefore,
			);
			expect(session.isCompacting).toBe(false);
		});
	}

	it("auto-triggered handoff returns undefined on empty generation for context-full fallback", async () => {
		// Auto-handoff is best-effort: an empty document must NOT throw so maintenance
		// can fall back to context-full compaction (see runAutoCompaction).
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("");

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result).toBeUndefined();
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

	it("refuses a handoff when a pass that shared its history read claims first", async () => {
		// The claim keeps another handoff and /compact out, but an automatic pass already waiting for the same
		// read installs its controller when the read returns, ahead of this handoff: it asked for admission
		// before the claim existed. So the handoff asks again after its read, for the other controllers and
		// never for its own claim, and loses. One pass rewrites the history, not two.
		await createThresholdHandoffSession(false);
		for (let index = 0; index < 4; index += 1) {
			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `shared read question ${index} ${"question ".repeat(400)}` }],
				timestamp: Date.now(),
			});
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `shared read answer ${index} ${"answer ".repeat(400)}` }],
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
				timestamp: Date.now(),
			});
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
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

		const automatic = maintenance.runAutoCompaction("idle", false);
		await reading.promise;
		const handoff = session.handoff().then(
			result => result?.document ?? "the handoff returned nothing",
			(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
		);
		release.resolve();
		await automatic;

		expect(await handoff).toBe("Compaction already in progress");
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
	}, 15_000);

	for (const kind of ["abortCompaction", "abort"] as const) {
		it(`cancels the handoff before its generation when a speculation's abort listener calls ${kind}()`, async () => {
			// The history is loaded, so the handoff reads nothing: between its claim and its generation only
			// `cancelSpeculation()` runs, and its abort listener runs on the handoff's stack. An interrupt sent from
			// there must reach the handoff's claim: no generation starts, nothing is committed, the claim is released.
			const listenerReason = "stopped from the speculation listener";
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
			let stop: Promise<void> | undefined;
			let aborts = 0;
			const sideStream = createMockModel({
				handler: async (context, options) => {
					const last = JSON.stringify(context.messages.at(-1));
					if (last.includes("listener-outer")) {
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
							if (kind === "abort") stop = session.abort({ reason: listenerReason });
							else void session.abortCompaction();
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
				const historyLoaded = sessionManager.isHistoryLoaded();

				outer = session.handoff("listener-outer");
				void outer.catch(() => {});
				const first = await Promise.race([
					outerGenerating.promise.then(() => "generation started"),
					outer.then(
						() => "resolved",
						() => "rejected",
					),
				]);
				outerFinish.resolve("## Goal\nouter summary");
				const outcome = await outer.then(
					result => ({ status: "resolved", document: result?.document }),
					(cause: unknown) => ({
						status: "rejected",
						message: cause instanceof Error ? cause.message : String(cause),
					}),
				);
				await stop;
				const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction").length;
				console.log(
					"handoff-claim listener",
					JSON.stringify({ kind, historyLoaded, aborts, first, outcome, generated, compactions }),
				);
				expect(historyLoaded).toBe(true);
				expect(aborts).toBe(1);
				expect(first).toBe("rejected");
				expect(outcome).toEqual({
					status: "rejected",
					message: kind === "abort" ? listenerReason : "Handoff cancelled",
				});
				expect(generated).toEqual(["speculation"]);
				expect(compactions).toBe(0);
				expect(session.isCompacting).toBe(false);
			} finally {
				outerFinish.resolve("## Goal\nouter summary");
				await outer?.catch(() => {});
				await stop;
			}
		}, 15_000);
	}
});
