import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { computeNonMessageTokens } from "@oh-my-pi/pi-tui/status-line/context-usage";
import { getProjectAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { SLOW_TYPE, slowKeyHook } from "./session/resume-record-yield-fixture";
import { assistant, FullReadStorage, MiB, user } from "./session/resume-tail-fixture";

describe("AgentSession snapcompact frame dead-end rescue", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("deepseek", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	const NOTICE_SOURCE = "compaction";
	const NO_PROGRESS_FRAGMENT = "Compaction freed too little context to make progress";
	const IMAGE_REMEDY_FRAGMENT = "reduce archived image frames (";
	const SEEDED_FRAME_COUNT = 16;

	function makeFrames(count: number): Record<string, unknown>[] {
		return Array.from({ length: count }, (_, i) => ({
			data: btoa(`stale-frame-${i}`),
			mimeType: "image/png",
			cols: 4,
			rows: 2,
			chars: 8,
		}));
	}

	function makeArchivePreserveData(frameCount: number): Record<string, unknown> {
		return {
			snapcompact: {
				frames: makeFrames(frameCount),
				text: `HEAD sentinel. ${"Archived history line. ".repeat(200)}TAIL sentinel.`,
				totalChars: 4600,
				truncatedChars: 0,
			},
		};
	}

	async function createSession(options: {
		frameCount: number;
		visionModel?: boolean;
		/** Seed no compaction entry; instead a hook supplies one carrying this
		 *  many frames — exercising the POST-PASS dead-end (a completed pass
		 *  whose just-written archive is itself the over-budget cost). */
		hookArchiveFrames?: number;
		/** Seed a kept-recent entry between firstKeptEntryId and the archive —
		 *  re-emitted by buildSessionContext, so the rescue budget must charge it. */
		preArchiveKeptText?: string;
		/** Bundled model to run on instead of Claude Sonnet 4.5. */
		model?: Model;
		slowMessages?: number;
		/** Run on this manager, which already holds the archived branch (as a resume opens it), seeding nothing. */
		sessionManager?: SessionManager;
	}): Promise<void> {
		tempDir = TempDir.createSync("@pi-snapcompact-frame-dead-end-");
		sessionManager = options.sessionManager ?? SessionManager.inMemory(tempDir.path());

		let extensionRunner: ExtensionRunner | undefined;
		if (options.hookArchiveFrames !== undefined) {
			// Short-circuit the summarization LLM call with a hook-supplied
			// compaction whose archive carries the oversized frame payload —
			// mirrors agent-session-auto-compaction-progress-guard.test.ts.
			const extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
			fs.mkdirSync(extensionsDir, { recursive: true });
			const extensionPath = path.join(extensionsDir, "compaction-short-circuit.ts");
			fs.writeFileSync(
				extensionPath,
				[
					"export default function(pi) {",
					'\tpi.on("session_before_compact", async (event) => {',
					"\t\treturn {",
					"\t\t\tcompaction: {",
					'\t\t\t\tsummary: "compacted",',
					"\t\t\t\tshortSummary: undefined,",
					"\t\t\t\tfirstKeptEntryId: event.preparation.firstKeptEntryId,",
					"\t\t\t\ttokensBefore: event.preparation.tokensBefore,",
					"\t\t\t\tdetails: {},",
					`\t\t\t\tpreserveData: ${JSON.stringify(makeArchivePreserveData(options.hookArchiveFrames))},`,
					"\t\t\t},",
					"\t\t};",
					"\t});",
					"}",
				].join("\n"),
			);
			const extensionsResult = await loadExtensions([{ path: extensionPath, scope: "explicit" }], tempDir.path());
			extensionRunner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				tempDir.path(),
				sessionManager,
				modelRegistry,
			);
		}

		const bundled = options.model ?? getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) {
			throw new Error("Expected built-in anthropic model to exist");
		}
		// Pin the window: threshold/band math below is tuned to 200k.
		const model = {
			...bundled,
			contextWindow: 200_000,
			maxTokens: 64_000,
			...(options.visionModel === false ? { input: ["text" as const] } : {}),
		};

		if (!options.sessionManager) {
			for (let index = 0; index < (options.slowMessages ?? 0); index++) {
				sessionManager.appendCustomMessageEntry(SLOW_TYPE, `slow note ${index}`, false);
			}
			const userEntryId = sessionManager.appendMessage({
				role: "user",
				content: "hello",
				timestamp: Date.now(),
			});
			if (options.preArchiveKeptText !== undefined && options.hookArchiveFrames === undefined) {
				// A kept-recent entry BETWEEN firstKeptEntryId and the archive:
				// buildSessionContext re-emits it before the compaction entry, so
				// the rescue budget must charge it too.
				sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: "call-kept",
					toolName: "bash",
					content: [{ type: "text", text: options.preArchiveKeptText }],
					isError: false,
					timestamp: Date.now(),
				});
			}
			if (options.hookArchiveFrames === undefined) {
				sessionManager.appendCompaction(
					"Archived history onto stale snapcompact frames.",
					"stale snapcompact archive",
					userEntryId,
					150_000,
					{
						details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
						preserveData: makeArchivePreserveData(options.frameCount),
					},
				);
			}
		}

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.autoContinue": true,
				"compaction.methodOrder": ["snapcompact", "soft"],
				// Fixed trigger so the rescue's threshold-derived frame budget is
				// deterministic: band 0.8 × 60k = 48k minus base/edge reserves
				// yields well under 16 frames — the rebuild must shrink.
				"compaction.thresholdTokens": 60_000,
			}),
			modelRegistry,
			extensionRunner,
		});
	}

	afterEach(async () => {
		try {
			slowKeyHook.once = undefined;
			await session?.dispose();
		} finally {
			await tempDir?.remove();
			vi.restoreAllMocks();
		}
	});

	afterAll(() => {
		authStorage.close();
	});

	function collectNotices() {
		const notices: { level: string; message: string; source?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") {
				notices.push({ level: event.level, message: event.message, source: event.source });
			}
		});
		return notices;
	}

	/** Threshold-tripping assistant turn against the 60k trigger. */
	function highUsageAssistant() {
		return {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "Done." }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "stop" as const,
			usage: {
				input: 190000,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 191000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	async function triggerMaintenance(options: { appendAssistant?: boolean } = {}): Promise<void> {
		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});
		const assistantMsg = highUsageAssistant();
		// Resume maintenance without extending the archived branch. Appending an
		// assistant would make the retained user turn legitimately compactable.
		if (options.appendAssistant) session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
		await compactionDone;
		await session.waitForIdle();
	}

	async function createFullBuildRescue(): Promise<CompactionEntry> {
		await createSession({ frameCount: SEEDED_FRAME_COUNT, slowMessages: 300 });
		const stale = sessionManager
			.getBranch()
			.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
		if (!stale) throw new Error("Expected a stale compaction");
		// Without a reusable record the rescue must visit the slow entries before the kept boundary.
		delete stale.resume;
		session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);
		vi.spyOn(session.agent, "prompt").mockResolvedValue();
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			sessionManager.getEntries().some(entry => entry.type === "compaction" && entry.id !== stale.id)
				? { tokens: 30_000, contextWindow: 200_000, percent: 15 }
				: { tokens: 190_000, contextWindow: 200_000, percent: 95 },
		);
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		vi.spyOn(snapcompact, "compact").mockResolvedValue({
			summary: "Rebuilt archive at a smaller frame budget.",
			shortSummary: "rebuilt snapcompact archive",
			firstKeptEntryId: stale.firstKeptEntryId,
			tokensBefore: 150_000,
			details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
			preserveData: makeArchivePreserveData(4),
		});
		return stale;
	}

	/**
	 * A session file of about 1.1 MiB, written through `SessionManager`, that a resume reads from its stale snapcompact
	 * archive's cut on: padding, the kept user turn, then the archive. Answers the file and the kept turn, the entry
	 * the resume cuts at.
	 */
	async function archivedTranscript(dir: string): Promise<{ file: string; kept: string }> {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange("anthropic/claude-sonnet-4-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const stat = new FileSessionStorage();
		for (let n = 0; stat.statSync(file).size < 1.1 * MiB; n++) {
			manager.appendMessage(
				n % 2 === 0 ? user("x".repeat(3800)) : assistant("y".repeat(3700), "anthropic", "claude-sonnet-4-5"),
			);
		}
		const kept = manager.appendMessage(user("hello"));
		manager.appendCompaction(
			"Archived history onto stale snapcompact frames.",
			"stale snapcompact archive",
			kept,
			150_000,
			{
				details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
				preserveData: makeArchivePreserveData(SEEDED_FRAME_COUNT),
			},
		);
		await manager.close();
		return { file, kept };
	}

	it("waits for the full resume build before applying a frame rescue and retains ordinary appends", async () => {
		const stale = await createFullBuildRescue();
		const before = JSON.stringify(session.agent.state.messages);
		const timer = Promise.withResolvers<void>();
		let compactionsAtTimer: string[] = [];
		let messagesAtTimer: string | undefined;
		let appendedId: string | undefined;
		// Fake time cannot prove that the full build gives a real timer a turn before committing.
		slowKeyHook.once = () => {
			setTimeout(() => {
				compactionsAtTimer = sessionManager
					.getEntries()
					.filter(entry => entry.type === "compaction")
					.map(entry => entry.id);
				messagesAtTimer = JSON.stringify(session.agent.state.messages);
				appendedId = sessionManager.appendMessage({
					role: "user",
					content: "RESCUE_BUILD_APPEND",
					timestamp: Date.now(),
				});
				timer.resolve();
			}, 0);
		};
		const notices = collectNotices();
		const results: (compactionModule.CompactionResult | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") results.push(event.result);
		});

		await triggerMaintenance();
		await withTimeout(timer.promise, 2_000, "Frame rescue did not build a full resume record");

		expect(compactionsAtTimer).toEqual([stale.id]);
		expect(messagesAtTimer).toBe(before);
		const entries = sessionManager.getEntries();
		const compactions = entries.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(compactions).toHaveLength(2);
		const rebuilt = compactions[1]!;
		const ids = entries.map(entry => entry.id);
		expect(ids.indexOf(appendedId!)).toBeGreaterThan(-1);
		expect(ids.indexOf(appendedId!)).toBeLessThan(ids.indexOf(rebuilt.id));
		expect(session.agent.state.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "compactionSummary",
					summary: "Rebuilt archive at a smaller frame budget.",
				}),
				expect.objectContaining({ role: "user", content: "RESCUE_BUILD_APPEND" }),
			]),
		);
		expect(rebuilt.resume?.entryCount).toBe(300);
		expect(rebuilt.resume?.cutEntryId).toBe(stale.firstKeptEntryId);
		expect(JSON.stringify(rebuilt.resume)).not.toContain("RESCUE_BUILD_APPEND");
		expect(stale.summary).toBe("Archived history onto stale snapcompact frames.");
		expect(snapcompact.getPreservedArchive(stale.preserveData)?.frames).toHaveLength(SEEDED_FRAME_COUNT);
		expect(snapcompact.getPreservedArchive(rebuilt.preserveData)?.frames).toHaveLength(4);
		expect(results).toEqual([
			expect.objectContaining({ summary: "Rebuilt archive at a smaller frame budget.", preserveData: undefined }),
		]);
		expect(notices.filter(notice => notice.message.includes(NO_PROGRESS_FRAGMENT))).toEqual([]);
		expect(notices.filter(notice => notice.message.includes("rebuilt the trailing snapcompact archive"))).toEqual([
			expect.objectContaining({ level: "info", source: NOTICE_SOURCE }),
		]);
	});

	it("leaves live context unchanged when a frame rescue is cancelled during its resume build", async () => {
		const stale = await createFullBuildRescue();
		const timer = Promise.withResolvers<void>();
		let messagesAtAbort = "";
		// Fake time cannot prove that cancellation can arrive between the real build's slices.
		slowKeyHook.once = () => {
			setTimeout(() => {
				session.agent.state.messages.push({
					role: "user",
					content: "RESCUE_BUILD_LIVE_ONLY",
					timestamp: Date.now(),
				});
				messagesAtAbort = JSON.stringify(session.agent.state.messages);
				void session.abortCompaction("cancel frame rescue resume build");
				timer.resolve();
			}, 0);
		};
		const notices = collectNotices();

		await triggerMaintenance();
		await withTimeout(timer.promise, 2_000, "Frame rescue did not build a full resume record");

		expect(JSON.stringify(session.agent.state.messages)).toBe(messagesAtAbort);
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "compaction")
				.map(entry => entry.id),
		).toEqual([stale.id]);
		expect(notices.filter(notice => notice.message.includes("rebuilt the trailing snapcompact archive"))).toEqual([]);
	});

	it("rebuilds a stale trailing snapcompact archive and skips the no-progress warning", async () => {
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Over the band until the rescue rebuilds the archive, then well under —
		// the rescue only counts as complete when it creates real headroom.
		let rebuiltArchiveApplied = false;
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			rebuiltArchiveApplied
				? { tokens: 30000, contextWindow: 200000, percent: 15 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact").mockImplementation(async () => {
			rebuiltArchiveApplied = true;
			return {
				summary: "Rebuilt archive at a smaller frame budget.",
				shortSummary: "rebuilt snapcompact archive",
				firstKeptEntryId: (sessionManager.getBranch()[0] as { id: string }).id,
				tokensBefore: 150_000,
				details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
				preserveData: makeArchivePreserveData(4),
			};
		});

		const notices = collectNotices();
		const compactionEnds: { result?: compactionModule.CompactionResult; skipped?: boolean }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") {
				compactionEnds.push({ result: event.result, skipped: event.skipped });
			}
		});
		await triggerMaintenance();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		// The rescue rewrote history: the pass must surface a real result (TUI
		// rebuilds on it), not a skipped no-op.
		expect(compactionEnds.length).toBe(1);
		expect(compactionEnds[0].result).toBeTruthy();
		expect(compactionEnds[0].skipped).toBeFalsy();
		expect(compactionEnds[0].result?.preserveData).toBeUndefined();
		const [, compactOptions] = compactSpy.mock.calls[0] as [unknown, { maxFrames?: number }];
		expect(compactOptions.maxFrames).toBeDefined();
		expect(compactOptions.maxFrames as number).toBeLessThan(SEEDED_FRAME_COUNT);

		// The rebuilt entry supersedes the stale one in active context without
		// destroying the stale archive needed by a later rewind.
		const compactions = sessionManager
			.getBranch()
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(compactions.length).toBe(2);
		const [stale, rebuilt] = compactions;
		expect(stale.summary).toBe("Archived history onto stale snapcompact frames.");
		expect(snapcompact.getPreservedArchive(stale.preserveData)?.frames.length).toBe(SEEDED_FRAME_COUNT);
		const rebuiltArchive = snapcompact.getPreservedArchive(rebuilt.preserveData);
		expect(rebuiltArchive?.frames.length).toBe(4);

		// The frame rescue fired first: the elide/image tiers (provable no-ops
		// on a compaction tail) were skipped, and no misleading warning.
		expect(shakeSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(0);
		const recovery = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes("dead-end recovery"));
		expect(recovery.length).toBe(1);
		expect(recovery[0].level).toBe("info");
	});

	it("rebuilds the archive for a Claude reader without its reasoning", async () => {
		// The rescue re-renders for the active model, so it must apply that
		// model's reasoning policy: an Anthropic reader gets no `¶think:` scope.
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		const isCompaction = (entry: { type: string }): entry is CompactionEntry => entry.type === "compaction";
		const stale = sessionManager.getBranch().findLast(isCompaction)!;
		const text = Array.from(
			{ length: 40 },
			(_, i) => `¶user: turn ${i}\n¶think: private plan ${i}\n\nstill planning ${i}\n¶ai: reply ${i}`,
		).join("\n");
		stale.summary = "- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.";
		stale.preserveData = {
			snapcompact: { frames: makeFrames(SEEDED_FRAME_COUNT), text, totalChars: text.length, truncatedChars: 0 },
		};
		vi.spyOn(session.agent, "prompt").mockResolvedValue();
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			sessionManager.getBranch().filter(isCompaction).length > 1
				? { tokens: 30000, contextWindow: 200000, percent: 15 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});

		await triggerMaintenance();

		const rebuilt = sessionManager.getBranch().findLast(isCompaction)!;
		expect(rebuilt.id).not.toBe(stale.id);
		expect(rebuilt.summary).not.toContain("¶think:");
		const rebuiltText = snapcompact.archiveSourceText(snapcompact.getPreservedArchive(rebuilt.preserveData)!);
		expect(rebuiltText).toContain("reply 39");
		expect(rebuiltText).not.toContain("planning");
	});

	it("rebuilds at a billing-verified reader's own frame price", async () => {
		// gpt-5.5's rule is billing-verified, gpt-5.4's is not; both bill a 1568px frame alike.
		const verified = getBundledModel("openai", "gpt-5.5");
		const unverified = getBundledModel("openai", "gpt-5.4");
		if (!verified || !unverified) throw new Error("Expected bundled openai/gpt-5.5 and gpt-5.4");
		const price = snapcompact.resolveShape(verified).frameTokenEstimate;
		expect(snapcompact.resolveShape(unverified).frameTokenEstimate).toBe(price);
		expect(price).toBe(2882);

		const rebuildFrames = async (model: Model): Promise<{ frames: number; budget: number }> => {
			await createSession({ frameCount: SEEDED_FRAME_COUNT, model });
			const [firstEntry] = sessionManager.getBranch();
			if (firstEntry?.type !== "message") throw new Error("Expected the seeded user turn first");
			// The 80% recovery band of the 60k trigger, less the fixed context, the kept
			// user turn, the archive's text edges and the summary template.
			const budget =
				Math.floor(60_000 * 0.8) -
				computeNonMessageTokens(session, session.agent.tokenizer, session.settings.revision) -
				session.agent.tokenizer.countMessage(firstEntry.message) -
				Math.ceil((2 * snapcompact.geometry(snapcompact.resolveShape(model)).capacity * 1.15) / 4) -
				2000;
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			let rebuilt = false;
			vi.spyOn(session, "getContextUsage").mockImplementation(() =>
				rebuilt
					? { tokens: 30000, contextWindow: 200000, percent: 15 }
					: { tokens: 190000, contextWindow: 200000, percent: 95 },
			);
			const compactSpy = vi.spyOn(snapcompact, "compact").mockImplementation(async () => {
				rebuilt = true;
				return {
					summary: "Rebuilt archive at a smaller frame budget.",
					shortSummary: "rebuilt snapcompact archive",
					firstKeptEntryId: firstEntry.id,
					tokensBefore: 150_000,
					details: { readFiles: [], modifiedFiles: [] },
					preserveData: makeArchivePreserveData(4),
				};
			});
			await triggerMaintenance();
			return { frames: compactSpy.mock.calls[0]?.[1]?.maxFrames ?? 0, budget };
		};
		const atCeiling = await rebuildFrames(unverified);
		await session.dispose();
		await tempDir.remove();
		vi.restoreAllMocks();
		const atPrice = await rebuildFrames(verified);

		expect(atPrice.frames).toBe(Math.floor(atPrice.budget / price));
		expect(atCeiling.frames).toBe(Math.floor(atCeiling.budget / snapcompact.FRAME_TOKEN_ESTIMATE));
		expect(atPrice.frames).toBeGreaterThan(atCeiling.frames);
		expect(atPrice.frames).toBeLessThan(SEEDED_FRAME_COUNT);
	});
	it("rebuilds the just-written archive when a completed pass dead-ends on its own frames", async () => {
		// POST-PASS shape (observed live on 17.0.8): compaction ran and wrote a
		// frame archive, but the archive itself is the over-budget cost — each
		// pass re-renders the carried-forward text into MORE frames. The
		// elide/image tiers can't shrink it; tier 0 of the dead-end rescue must.
		await createSession({ frameCount: 0, hookArchiveFrames: SEEDED_FRAME_COUNT });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		let rebuiltArchiveApplied = false;
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			rebuiltArchiveApplied
				? { tokens: 30000, contextWindow: 200000, percent: 15 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact").mockImplementation(async () => {
			rebuiltArchiveApplied = true;
			return {
				summary: "Rebuilt archive at a smaller frame budget.",
				shortSummary: "rebuilt snapcompact archive",
				firstKeptEntryId: (sessionManager.getBranch()[0] as { id: string }).id,
				tokensBefore: 150_000,
				details: { readFiles: [], modifiedFiles: [] },
				preserveData: makeArchivePreserveData(4),
			};
		});

		const notices = collectNotices();
		const emitSpy = vi.spyOn(ExtensionRunner.prototype, "emit");
		await triggerMaintenance({ appendAssistant: true });

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const compactions = sessionManager
			.getBranch()
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(compactions.length).toBe(2);
		const [hookWritten, rebuilt] = compactions;
		expect(hookWritten.summary).toBe("compacted");
		expect(snapcompact.getPreservedArchive(hookWritten.preserveData)?.frames.length).toBe(SEEDED_FRAME_COUNT);
		expect(snapcompact.getPreservedArchive(rebuilt.preserveData)?.frames.length).toBe(4);
		// Extensions must be notified about the entry that is now active, not
		// only the hook-written one the rescue superseded.
		const compactEvents = emitSpy.mock.calls
			.map(c => c[0] as { type?: string; compactionEntry?: CompactionEntry })
			.filter(e => e.type === "session_compact");
		expect(compactEvents.some(e => e.compactionEntry?.id === rebuilt.id)).toBe(true);
		expect(shakeSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(0);
		const recovery = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes("dead-end recovery"));
		expect(recovery.length).toBe(1);
	});

	it("still runs the elide tiers and warns when the frame rebuild frees too little", async () => {
		// Codex review on #6362: the latest archive may not be the oversized
		// tail (e.g. a huge kept tool result sits after it). A frame-count
		// shrink alone must NOT count as success — the elide/image tiers still
		// get their shot at the real tail, and the no-progress warning stays.
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Usage stays over the band even after the rebuild.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		vi.spyOn(snapcompact, "compact").mockResolvedValue({
			summary: "Rebuilt archive at a smaller frame budget.",
			shortSummary: "rebuilt snapcompact archive",
			firstKeptEntryId: (sessionManager.getBranch()[0] as { id: string }).id,
			tokensBefore: 150_000,
			details: { readFiles: [], modifiedFiles: [] },
			preserveData: makeArchivePreserveData(4),
		});

		const notices = collectNotices();
		await triggerMaintenance();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));

		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
		expect(noProgress[0].level).toBe("warning");
		expect(noProgress[0].message).toContain(IMAGE_REMEDY_FRAGMENT);
		// The dead-end badge must live on the ACTIVE (rebuilt) entry — the
		// collapsed transcript only shows the latest compaction divider.
		const compactions = sessionManager
			.getBranch()
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		const active = compactions.at(-1);
		expect(snapcompact.getPreservedArchive(active?.preserveData)?.frames.length).toBe(4);
		expect(active?.warning).toContain(NO_PROGRESS_FRAGMENT);
		expect(active?.warning).toContain(IMAGE_REMEDY_FRAGMENT);
	});

	// Unmocked, this check never reads the whole branch before a load: the rebuild keeps the stale archive's first kept
	// entry (#rerenderSnapcompactArchive), where a resume cuts, so the held entries still hold the preparation's start;
	// and a rebuild that kept an entry from before the cut would meet the fence in its own append's projection, which
	// reads the history first (#appendCompactionAfterFence). So a mocked compactionStartsOnPath reports it gone.
	it("checks tier 0's progress on a session read from its newest compaction on as a full open does (held branch reported gone by a mocked compactionStartsOnPath)", async () => {
		using dir = TempDir.createSync("@pi-snapcompact-frame-partial-");
		const { file, kept } = await archivedTranscript(dir.path());
		const bytes = await Bun.file(file).bytes();
		const REBUILT_SUMMARY = "Rebuilt archive at a smaller frame budget.";
		const run = async (storage: FileSessionStorage) => {
			await Bun.write(file, bytes);
			const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			const partial = !manager.isHistoryLoaded();
			await createSession({ frameCount: SEEDED_FRAME_COUNT, sessionManager: manager });
			try {
				vi.spyOn(session.agent, "prompt").mockResolvedValue();
				vi.spyOn(session.agent, "continue").mockResolvedValue();
				vi.spyOn(session, "getContextUsage").mockReturnValue({
					tokens: 190000,
					contextWindow: 200000,
					percent: 95,
				});
				const shakeSpy = vi
					.spyOn(session, "shake")
					.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
				// The pass's own frame rescue fails to render, so the dead-end rescue's tier 0 rebuilds the archive.
				const compactSpy = vi
					.spyOn(snapcompact, "compact")
					.mockRejectedValueOnce(new Error("frame render failed"))
					.mockResolvedValueOnce({
						summary: REBUILT_SUMMARY,
						shortSummary: "rebuilt snapcompact archive",
						firstKeptEntryId: kept,
						tokensBefore: 150_000,
						details: { readFiles: [], modifiedFiles: [] },
						preserveData: makeArchivePreserveData(4),
					});
				const checks = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
				const notices = collectNotices();
				const ends: unknown[] = [];
				session.subscribe(event => {
					if (event.type === "auto_compaction_end") {
						ends.push({
							summary: event.result?.summary,
							skipped: event.skipped,
							errorMessage: event.errorMessage,
						});
					}
				});
				const startsOnPath = compactionModule.compactionStartsOnPath;
				let reportedGone = 0;
				vi.spyOn(compactionModule, "compactionStartsOnPath").mockImplementation((path, settings, model) => {
					if (!path.some(entry => entry.type === "compaction" && entry.summary === REBUILT_SUMMARY)) {
						return startsOnPath(path, settings, model);
					}
					reportedGone++;
					return false;
				});
				await triggerMaintenance();
				for (const check of checks.mock.results) await check.value;
				await manager.loadHistory();
				const compactions = manager
					.getBranch()
					.filter((entry): entry is CompactionEntry => entry.type === "compaction")
					.map(entry => ({
						summary: entry.summary,
						firstKeptEntryId: entry.firstKeptEntryId,
						frames: snapcompact.getPreservedArchive(entry.preserveData)?.frames.length,
						warning: entry.warning,
					}));
				const outcome = {
					compactions,
					notices,
					ends,
					compactCalls: compactSpy.mock.calls.length,
					shakeCalls: shakeSpy.mock.calls.length,
				};
				return { partial, reportedGone, outcome };
			} finally {
				await session.dispose();
				vi.restoreAllMocks();
			}
		};
		const full = await run(new FullReadStorage());
		await tempDir.remove();
		const resumed = await run(new FileSessionStorage());
		expect(full.partial).toBe(false);
		expect(resumed.partial).toBe(true);
		expect(resumed.reportedGone).toBeGreaterThan(0);
		expect(full.outcome.compactCalls).toBe(2);
		expect(resumed.outcome).toEqual(full.outcome);
	}, 120_000);

	it("does not continue for a next-run steer alone after a frame rescue that frees too little", async () => {
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		const firstKept = sessionManager.getBranch()[0];
		if (!firstKept) throw new Error("Expected a seeded branch");
		vi.spyOn(snapcompact, "compact").mockResolvedValue({
			summary: "Rebuilt archive at a smaller frame budget.",
			shortSummary: "rebuilt snapcompact archive",
			firstKeptEntryId: firstKept.id,
			tokensBefore: 150_000,
			details: { readFiles: [], modifiedFiles: [] },
			preserveData: makeArchivePreserveData(4),
		});
		await session.steer("Also check the README.", undefined, { holdUntilNextRun: true });

		await triggerMaintenance();

		// The steer waits for the session's next run; no queued-message continuation starts one for it.
		expect(continueSpy).not.toHaveBeenCalled();
		expect(session.removeQueuedMessage("Also check the README.", "steering")).toBe(true);
	});

	it("identifies irreducible fixed context instead of blaming tool output", async () => {
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		session.agent.setSystemPrompt(["fixed instructions ".repeat(40_000)]);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		const compactSpy = vi.spyOn(snapcompact, "compact");
		// The fixed-context gate blocks before any pass starts, so no
		// auto_compaction_end fires; wait for the warning itself.
		const { promise: warned, resolve: onWarned } = Promise.withResolvers<string>();
		session.subscribe(event => {
			if (event.type === "notice" && event.source === NOTICE_SOURCE && event.message.includes("fixed context")) {
				onWarned(event.message);
			}
		});
		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
		const warning = await warned;
		await session.waitForIdle();
		expect(warning).toContain("compaction.modelThresholds");
		expect(warning).not.toContain("clear large tool output");
		expect(compactSpy).not.toHaveBeenCalled();
	});

	it("bails when the kept tail plus fixed context leaves no frame budget", async () => {
		// Codex review on #6362 (round 5): a tail just under the recovery band
		// still cannot coexist with the fixed context + a minimum rebuilt
		// archive. The budget now charges the kept tail like
		// #compactionCreatedHeadroom does, so the rescue must bail instead of
		// appending a rebuild that can never create headroom.
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		// ~40k estimated tokens: under the 48k band, but over band − edges/template.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-mid",
			toolName: "bash",
			content: [{ type: "text", text: "y".repeat(160_000) }],
			isError: false,
			timestamp: Date.now(),
		});
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact");

		await triggerMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		expect(sessionManager.getBranch().at(-1)?.type).not.toBe("compaction");
	});

	it("bails when the kept region BEFORE the archive leaves no frame budget", async () => {
		// Codex review on #6362 (round 6): the rebuilt compaction preserves
		// firstKeptEntryId, and buildSessionContext re-emits the kept messages
		// that sit BEFORE the compaction entry — so a large pre-archive kept
		// region costs the rebuilt prompt exactly like a post-archive tail.
		// The budget must charge it, or the rescue appends a still-over-band
		// archive and the dead-end persists.
		await createSession({ frameCount: SEEDED_FRAME_COUNT, preArchiveKeptText: "y".repeat(160_000) });
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact");

		await triggerMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
	});

	it("leaves an oversized non-archive tail to the elide tiers instead of rescuing the archive", async () => {
		// Codex review on #6362 (round 4): with […, archive, HUGE kept tool
		// result], rebuilding the archive would append the replacement at the
		// leaf — making the branch tail a compaction entry that
		// prepareCompaction's last-entry guard can never summarize past, even
		// after elide shrinks the real culprit. The rescue must bail when the
		// post-archive tail alone exceeds the recovery band.
		await createSession({ frameCount: SEEDED_FRAME_COUNT });
		// Seed a kept tool-result tail far above the 0.8 × 60k band.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-huge",
			toolName: "bash",
			content: [{ type: "text", text: "x".repeat(400_000) }],
			isError: false,
			timestamp: Date.now(),
		});
		// Force the no-preparation dead-end (as in the #4786 guard tests): the
		// oversized turn leaves nothing summarizable, which is the shape where
		// a premature archive rebuild would wedge prepareCompaction.
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact");

		const notices = collectNotices();
		await triggerMaintenance();

		// The archive was NOT rebuilt; the elide tier got its shot at the tail.
		expect(compactSpy).not.toHaveBeenCalled();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		const lastEntry = sessionManager.getBranch().at(-1);
		expect(lastEntry?.type).not.toBe("compaction");
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("still warns once when the trailing archive is already at the minimum frame count", async () => {
		await createSession({ frameCount: 1 });
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		const compactSpy = vi.spyOn(snapcompact, "compact");

		const notices = collectNotices();
		await triggerMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
		expect(noProgress[0].level).toBe("warning");
	});

	it("skips the frame rescue when the active model is not vision-capable", async () => {
		await createSession({ frameCount: SEEDED_FRAME_COUNT, visionModel: false });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact");

		const notices = collectNotices();
		await triggerMaintenance();

		// Text-only model: no frame re-render; existing tiers still run and the
		// existing dead-end warning is preserved.
		expect(compactSpy).not.toHaveBeenCalled();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("skips the frame rescue when the active model's wire strips image input", async () => {
		// Declares image input, so only the wire predicate tells it apart from a vision model.
		await createSession({ frameCount: SEEDED_FRAME_COUNT, model: getBundledModel("deepseek", "deepseek-v4-flash") });
		vi.spyOn(session.agent, "prompt").mockResolvedValue();
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const compactSpy = vi.spyOn(snapcompact, "compact");

		const notices = collectNotices();
		await triggerMaintenance();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});
});
