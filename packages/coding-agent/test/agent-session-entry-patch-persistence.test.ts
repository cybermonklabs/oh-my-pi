import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantRetryRecovery, ImageContent, Usage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { applyEntryPatches } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import type { FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { goneOnByATurn, storedPatches, writeSessionCopy } from "./helpers/session-copy";
import { archiveResult } from "./helpers/t-agent-session-6";

/**
 * File storage that counts the bytes the session layer hands it, and how many
 * of its writes published the whole file.
 */
class InstrumentedFileSessionStorage extends FileSessionStorage {
	bytesWritten = 0;
	fullWrites = 0;

	override writeTextSync(filePath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.fullWrites++;
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		super.writeTextSync(filePath, content, options);
	}

	override writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.fullWrites++;
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		return super.writeTextAtomic(filePath, content, options);
	}

	override openWriter(
		filePath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(filePath, options);
		const count = (line: string): void => {
			this.bytesWritten += Buffer.byteLength(line, "utf8");
		};
		return {
			append: line => {
				count(line);
				return writer.append(line);
			},
			appendSync: line => {
				count(line);
				if (!writer.appendSync) throw new Error("file writer lost appendSync");
				writer.appendSync(line);
			},
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}

	/** Start counting a new write window. */
	resetCounts(): void {
		this.bytesWritten = 0;
		this.fullWrites = 0;
	}
}

const RETRIABLE_SERVER_ERROR = "503 service unavailable: overloaded_error";
/** Several MiB of history: a whole-file rewrite would write at least this much. */
const LONG_HISTORY = Array.from({ length: 6 }, (_, turn) => `history line ${turn}\n`.repeat(30_000));
const SHORT_HISTORY = ["history line\n"];

function usageWith(input: number): Usage {
	return {
		input,
		output: 8,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 8,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: usageWith(16),
		timestamp: Date.now(),
		...overrides,
	};
}

function messagesOf(entries: readonly SessionEntry[]): AgentMessage[] {
	return entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

function messageOf(manager: SessionManager, id: string): AgentMessage {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`Expected message entry ${id}`);
	return entry.message;
}

/** The retry markers in `messages`, keyed by the message they mark. */
function retryMarks(
	messages: readonly AgentMessage[],
): Array<{ timestamp: number; retryRecovery: AssistantRetryRecovery }> {
	return messages.flatMap(message =>
		message.role === "assistant" && message.retryRecovery
			? [{ timestamp: message.timestamp, retryRecovery: message.retryRecovery }]
			: [],
	);
}

/** The error text of each failed turn in `messages`, in order. */
function failureTexts(messages: readonly AgentMessage[]): (string | undefined)[] {
	return messages.flatMap(message =>
		message.role === "assistant" && message.stopReason === "error" ? [message.errorMessage] : [],
	);
}

function shownFailureTexts(messages: readonly AgentMessage[]): (string | undefined)[] {
	return messages.flatMap(message =>
		message.role === "assistant" && message.stopReason === "error" ? [message.errorDisplayMessage] : [],
	);
}

/** The display metadata of the latest compaction, as an entry or as its summary message carries it. */
function compactionStamp(source: { entries?: readonly SessionEntry[]; messages?: readonly AgentMessage[] }): {
	warning: string | undefined;
	tokensAfter: number | undefined;
} {
	if (source.entries) {
		const entry = source.entries.findLast(candidate => candidate.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
		return { warning: entry.warning, tokensAfter: entry.tokensAfter };
	}
	const summary = source.messages?.findLast(message => message.role === "compactionSummary");
	if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary message");
	return { warning: summary.warning, tokensAfter: summary.tokensAfter };
}

/** `value` with every object and array inside it frozen, as a store's read-back hands it over. */
function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** Write `text` into the first block of a tool result in place, as an elide pass writes into `content`. */
function writeFirstTextInPlace(message: AgentMessage, text: string): void {
	const block = message.role === "toolResult" ? message.content[0] : undefined;
	if (block?.type !== "text") throw new Error("Expected a tool result whose first block is text");
	block.text = text;
}

interface WholeFileReads<T> {
	resume: T;
	fork: T;
	readOnly: T;
	htmlExport: T;
}

describe("AgentSession entry patch persistence", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const tempDirs: TempDir[] = [];
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	function model() {
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		// Pinned so catalog regeneration cannot move the compaction threshold.
		return { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
	}

	/** A persisted session whose file already holds `history` (one user turn each), counting bytes from here on. */
	async function persistedManager(history: readonly string[]): Promise<{
		dir: string;
		storage: InstrumentedFileSessionStorage;
		manager: SessionManager;
	}> {
		const tempDir = TempDir.createSync("@pi-entry-patch-");
		tempDirs.push(tempDir);
		const storage = new InstrumentedFileSessionStorage();
		const manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
		for (const text of history) {
			manager.appendMessage({ role: "user", content: text, timestamp: Date.now() - 1_000 });
			manager.appendMessage(assistant([{ type: "text", text: "Noted." }], { timestamp: Date.now() - 999 }));
		}
		await manager.flush();
		storage.resetCounts();
		return { dir: tempDir.path(), storage, manager };
	}

	function sessionFileOf(manager: SessionManager): string {
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		return sessionFile;
	}

	/**
	 * What each reader that loads the whole session file rebuilds: resume,
	 * `/fork`, `history://` for a parked agent, and the HTML export of the same
	 * file as a subagent transcript.
	 */
	async function readWholeFile<T>(
		manager: SessionManager,
		dir: string,
		fromEntries: (entries: readonly SessionEntry[]) => T,
		fromMessages: (messages: readonly AgentMessage[]) => T,
	): Promise<WholeFileReads<T>> {
		const sessionFile = sessionFileOf(manager);
		const resumed = await SessionManager.open(sessionFile, dir);
		const forked = await SessionManager.forkFrom(sessionFile, dir, path.join(dir, "fork"), undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
		});
		const parentFile = path.join(dir, "export", "parent.jsonl");
		fs.mkdirSync(path.join(dir, "export", "parent"), { recursive: true });
		fs.copyFileSync(sessionFile, path.join(dir, "export", "parent", "Helper.jsonl"));
		const exported = (await collectSubSessions(parentFile)).Helper;
		if (!exported) throw new Error("Expected the copied session as an exported subagent transcript");
		try {
			return {
				resume: fromEntries(resumed.getEntries()),
				fork: fromEntries(forked.getEntries()),
				readOnly: fromMessages(await loadSessionMessagesReadOnly(sessionFile)),
				htmlExport: fromEntries(exported.entries),
			};
		} finally {
			await resumed.close();
			await forked.close();
		}
	}

	/** One prompt on a session that already holds `history`, answered with `responses` and at most one retry. */
	async function promptWithOneRetry(history: readonly string[], responses: MockResponse[]) {
		const { dir, storage, manager } = await persistedManager(history);
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry,
		});
		sessions.push(session);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const transcriptBytes = fs.statSync(sessionFileOf(manager)).size;
		storage.resetCounts();

		await session.prompt("Recover from the transient failure.");
		await session.waitForIdle();
		await manager.flush();
		return { dir, manager, transcriptBytes, bytesWritten: storage.bytesWritten, fullWrites: storage.fullWrites };
	}

	describe("a recovered retry", () => {
		const recoverRetry = (history: readonly string[]) =>
			promptWithOneRetry(history, [
				{ throw: RETRIABLE_SERVER_ERROR },
				{ content: ["Recovered after retry."], stopReason: "stop" },
			]);

		it("marks the same entries for every whole-file reader in bytes that do not grow with the transcript", async () => {
			mockSchedulerWaitWithClock();
			const short = await recoverRetry(SHORT_HISTORY);
			const long = await recoverRetry(LONG_HISTORY);
			expect(long.transcriptBytes - short.transcriptBytes).toBeGreaterThan(2 * 1024 * 1024);

			// Marking the recovered attempt never rewrites the whole session file:
			// the turn writes its own entries and one small record, so a recovered
			// retry on a long session does not write the transcript again.
			expect([short.fullWrites, long.fullWrites]).toEqual([0, 0]);
			expect(Math.abs(long.bytesWritten - short.bytesWritten)).toBeLessThan(1024);

			const live = retryMarks(messagesOf(long.manager.getEntries()));
			expect(live.map(mark => mark.retryRecovery.status)).toEqual(["recovered"]);
			// A reader that loses the marker shows the superseded error as a live failure.
			expect(
				await readWholeFile(long.manager, long.dir, entries => retryMarks(messagesOf(entries)), retryMarks),
			).toEqual({
				resume: live,
				fork: live,
				readOnly: live,
				htmlExport: live,
			});
		});
	});

	describe("a spent retry budget", () => {
		// The reply was stored with the provider's text when it ended; the end of the retries then rewords it.
		it("stores the reworded failure of a reply that had written something, without a full write", async () => {
			mockSchedulerWaitWithClock();
			const cutOff: MockResponse = {
				content: [{ type: "thinking", thinking: "partial plan for the edit" }],
				stopReason: "error",
				errorMessage: RETRIABLE_SERVER_ERROR,
			};
			const { dir, manager, fullWrites } = await promptWithOneRetry(SHORT_HISTORY, [cutOff, cutOff]);

			const live = failureTexts(messagesOf(manager.getEntries()));
			expect(live).toEqual([
				RETRIABLE_SERVER_ERROR,
				`Retry budget exhausted after 1 retry: ${RETRIABLE_SERVER_ERROR}`,
			]);
			expect(fullWrites).toBe(0);
			expect(await readWholeFile(manager, dir, entries => failureTexts(messagesOf(entries)), failureTexts)).toEqual({
				resume: live,
				fork: live,
				readOnly: live,
				htmlExport: live,
			});
		});

		it("stores how the reworded failure is shown, so no reader shows its first wording", async () => {
			mockSchedulerWaitWithClock();
			const shown = `${RETRIABLE_SERVER_ERROR}\nraw-http-request=/tmp/omp-dumps/rejected-request.json`;
			const cutOff: MockResponse = {
				content: [{ type: "thinking", thinking: "partial plan for the edit" }],
				stopReason: "error",
				errorMessage: RETRIABLE_SERVER_ERROR,
				errorDisplayMessage: shown,
			};
			const { dir, manager, fullWrites } = await promptWithOneRetry(SHORT_HISTORY, [cutOff, cutOff]);

			const live = shownFailureTexts(messagesOf(manager.getEntries()));
			expect(live).toEqual([shown, `Retry budget exhausted after 1 retry: ${shown}`]);
			expect(fullWrites).toBe(0);
			expect(
				await readWholeFile(manager, dir, entries => shownFailureTexts(messagesOf(entries)), shownFailureTexts),
			).toEqual({ resume: live, fork: live, readOnly: live, htmlExport: live });
		});

		it("masks a secret in the reworded failure before it reaches the store", async () => {
			const secret = "zq9-synthetic-service-4821";
			const { dir, manager } = await persistedManager(SHORT_HISTORY);
			vi.spyOn(storeMask, "processSessionStoreMasker").mockReturnValue(
				new storeMask.SessionStoreMasker({
					env: () => ({ SERVICE_API_KEY: secret }),
					agentDir: path.join(dir, "agent"),
				}),
			);
			manager.setStoreMasking({ enabled: () => true, agentDir: path.join(dir, "agent") });
			const failedId = manager.appendMessage(
				assistant([{ type: "text", text: "partial" }], {
					stopReason: "error",
					errorMessage: RETRIABLE_SERVER_ERROR,
				}),
			);
			const errorMessage = `Retry budget exhausted after 1 retry: key ${secret} was refused`;
			await manager.patchEntries([{ entryId: failedId, message: { errorMessage } }]);
			await manager.flush();

			const stored = await Bun.file(sessionFileOf(manager)).text();
			expect({ secret: stored.includes(secret), live: failureTexts(messagesOf(manager.getEntries())) }).toEqual({
				secret: false,
				live: [errorMessage],
			});
			expect(failureTexts(await loadSessionMessagesReadOnly(sessionFileOf(manager)))).toEqual([
				"Retry budget exhausted after 1 retry: key [REDACTED:env:SERVICE_API_KEY] was refused",
			]);
		});
	});

	describe("a compaction dead-end stamp", () => {
		async function stampDeadEnd(history: readonly string[]) {
			const { dir, storage, manager } = await persistedManager(history);
			// The hook supplies the summary, so the pass needs no model; the guard
			// then finds no headroom and stamps the dead-end on the entry.
			const extensionRunner = {
				initialize: () => {},
				onError: () => {},
				hasHandlers: (type: string) => type === "session_before_compact",
				emit: async (event: { type: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
					if (event.type !== "session_before_compact" || !event.preparation) return undefined;
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				},
				emitBeforeAgentStart: async () => undefined,
			};
			const session = new AgentSession({
				agent: new Agent({ initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.autoContinue": true }),
				modelRegistry,
				extensionRunner: extensionRunner as never,
			});
			sessions.push(session);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190_000, contextWindow: 200_000, percent: 95 });
			// The oversized tail holds nothing a rescue can elide.
			vi.spyOn(session, "shake").mockResolvedValue({
				mode: "elide",
				toolResultsDropped: 0,
				blocksDropped: 0,
				tokensFreed: 0,
			});
			const compactionDone = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") compactionDone.resolve();
			});
			const transcriptBytes = fs.statSync(sessionFileOf(manager)).size;
			storage.resetCounts();

			const turn = assistant([{ type: "text", text: "Done." }], { usage: usageWith(190_000) });
			session.agent.emitExternalEvent({ type: "message_end", message: turn });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [turn] });
			await compactionDone.promise;
			await session.waitForIdle();
			await manager.flush();
			return { dir, manager, transcriptBytes, bytesWritten: storage.bytesWritten, fullWrites: storage.fullWrites };
		}

		it("lands the warning on every whole-file reader in bytes that do not grow with the transcript", async () => {
			const short = await stampDeadEnd(SHORT_HISTORY);
			const long = await stampDeadEnd(LONG_HISTORY);
			expect(long.transcriptBytes - short.transcriptBytes).toBeGreaterThan(2 * 1024 * 1024);

			// The stamp never rewrites the whole session file, so a compaction that
			// dead-ends does not write the transcript again.
			expect([short.fullWrites, long.fullWrites]).toEqual([0, 0]);
			expect(Math.abs(long.bytesWritten - short.bytesWritten)).toBeLessThan(1024);

			const live = compactionStamp({ entries: long.manager.getEntries() });
			expect(live.warning).toContain("Compaction freed too little context");
			// The divider badges the pause from this stamp; a reader without it
			// shows the paused session as healthy.
			expect(
				await readWholeFile(
					long.manager,
					long.dir,
					entries => compactionStamp({ entries }),
					messages => compactionStamp({ messages }),
				),
			).toEqual({ resume: live, fork: live, readOnly: live, htmlExport: live });
		});

		// A switch cancels a pass that runs before a prompt but does not wait for it, so the pass can reach its stamp
		// with another session open. A copy of the session holds its compaction under the same id: a stamp found by id,
		// or on the newest compaction, badges the copy as paused and counts tokens it does not have.
		it.each([
			{ pass: "that commits its summary", archive: false },
			{ pass: "that only rebuilds the archive", archive: true },
		])("leaves a copy the session switched to during a pass $pass as it was", async ({ archive }) => {
			// With an archive as its last entry the session has nothing to summarize; the pending prompt trips the pass.
			const task = "history line\n".repeat(20_000);
			const { dir, manager } = await persistedManager(archive ? ["first task"] : [task, task, "last task"]);
			if (archive) {
				const kept = manager.appendMessage({ role: "user", content: "Kept.", timestamp: Date.now() });
				const { summary, preserveData } = archiveResult(kept, 40);
				manager.appendCompaction(summary, "stale", kept, 150_000, {
					method: "snapcompact",
					preserveData: {
						snapcompact: { ...preserveData.snapcompact, text: "¶user: turn\n¶ai: reply\n".repeat(40) },
					},
				});
				vi.spyOn(snapcompact, "compact").mockResolvedValue(archiveResult(kept, 4));
			}
			const extensionRunner = {
				initialize: () => {},
				onError: () => {},
				hasHandlers: (type: string) => type === "session_before_compact",
				emit: async (event: { type: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
					if (event.type !== "session_before_compact" || !event.preparation) return undefined;
					const { firstKeptEntryId, tokensBefore } = event.preparation;
					return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
				},
				emitBeforeAgentStart: async () => undefined,
			};
			const session = new AgentSession({
				agent: new Agent({ initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.thresholdTokens": 60_000,
					"compaction.methodOrder": ["snapcompact", "soft"],
				}),
				modelRegistry,
				extensionRunner: extensionRunner as never,
			});
			sessions.push(session);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190_000, contextWindow: 200_000, percent: 95 });
			let copy: { id: string; file: string; stamp: ReturnType<typeof compactionStamp> } | undefined;
			// The user opens the copy while the pass tries to free more context.
			vi.spyOn(session, "shake").mockImplementation(async () => {
				if (!copy) {
					const stamp = compactionStamp({ entries: manager.getEntries() });
					copy = { ...(await writeSessionCopy(manager, dir, goneOnByATurn)), stamp };
					await session.switchSession(copy.file);
				}
				return { mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
			});
			const notices: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
			});

			await session.prompt(archive ? "Go on. ".repeat(40_000) : "Go on.");
			await session.waitForIdle();
			await manager.flush();

			if (!copy) throw new Error("Expected the pass to look for more context to free");
			expect(manager.getSessionId()).toBe(copy.id);
			// The pass did reach its dead end after the switch.
			expect(notices.join()).toContain("Compaction freed too little context");
			expect({
				live: compactionStamp({ entries: manager.getEntries() }),
				stored: await storedPatches(copy.file),
			}).toEqual({ live: copy.stamp, stored: [] });
		});
	});

	describe("an elide pass", () => {
		const IMAGE: ImageContent = { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", mimeType: "image/png" };

		/** A session with a heavy tool result, a fenced block in a reply, and a usage anchor after both. */
		async function elidableSession(history: readonly string[]) {
			const persisted = await persistedManager(history);
			const { manager } = persisted;
			const callId = "call_heavy";
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "do it" }], timestamp: Date.now() });
			manager.appendMessage(
				assistant([{ type: "toolCall", id: callId, name: "bash", arguments: { command: "ls" } }], {
					stopReason: "toolUse",
				}),
			);
			const toolResultId = manager.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: "X".repeat(20_000) }, IMAGE],
				isError: false,
				timestamp: Date.now(),
			});
			const fence = `\`\`\`ts\n${"const value = compute(a, b, c, d, e);\n".repeat(200)}\`\`\``;
			const fencedReplyId = manager.appendMessage(
				assistant([{ type: "text", text: `Here it is:\n${fence}\nDone.` }]),
			);
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `newer context\n${"tail ".repeat(4_000)}` }],
				timestamp: Date.now(),
			});
			const anchorId = manager.appendMessage(
				assistant([{ type: "text", text: "Latest reply." }], { usage: usageWith(20_000) }),
			);
			const session = new AgentSession({
				agent: new Agent({ initialState: { model: model(), systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false }),
				modelRegistry,
			});
			sessions.push(session);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			await manager.flush();
			return { ...persisted, session, elidedIds: [toolResultId, fencedReplyId, anchorId] };
		}

		/** The messages `ids` name, as the model reads them: an elide pass changes the branch's view, not its entries. */
		function modelMessages(manager: SessionManager, ids: readonly string[]): AgentMessage[] {
			const branch = manager.getModelBranch();
			return ids.map(id => {
				const entry = branch.find(candidate => candidate.id === id);
				if (entry?.type !== "message") throw new Error(`Expected message entry ${id}`);
				return structuredClone(entry.message);
			});
		}

		async function resumedMessages(manager: SessionManager, dir: string, ids: readonly string[]) {
			const resumed = await SessionManager.open(sessionFileOf(manager), dir);
			try {
				return modelMessages(resumed, ids);
			} finally {
				await resumed.close();
			}
		}

		it("resumes each elided entry as the live session sends it, in bytes that do not grow with the transcript", async () => {
			const runs = [];
			for (const history of [SHORT_HISTORY, LONG_HISTORY]) {
				const run = await elidableSession(history);
				const transcriptBytes = fs.statSync(sessionFileOf(run.manager)).size;
				run.storage.resetCounts();
				const result = await run.session.shake("elide");
				await run.manager.flush();
				expect(result.toolResultsDropped + result.blocksDropped).toBe(2);
				runs.push({
					...run,
					transcriptBytes,
					bytesWritten: run.storage.bytesWritten,
					fullWrites: run.storage.fullWrites,
				});
			}
			const [short, long] = runs;
			expect(long.transcriptBytes - short.transcriptBytes).toBeGreaterThan(2 * 1024 * 1024);

			// An elide pass, which runs on its own after compactions, never rewrites
			// the whole session file.
			expect([short.fullWrites, long.fullWrites]).toEqual([0, 0]);
			expect(Math.abs(long.bytesWritten - short.bytesWritten)).toBeLessThan(1024);

			const live = modelMessages(long.manager, long.elidedIds);
			const [toolResult, fencedReply, anchor] = live;
			// The pass shortened the result and the reply, and credited the removed
			// tokens to the usage anchor; a resume that drops any of it re-sends the
			// elided text or misreports the context meter.
			expect(toolResult.role === "toolResult" ? toolResult.prunedAt : undefined).toBeGreaterThan(0);
			expect(fencedReply.role === "assistant" ? fencedReply.elidedOutputTokens : undefined).toBeGreaterThan(0);
			expect(
				anchor.role === "assistant" ? anchor.contextSnapshot?.historyRewriteTokensRemoved : undefined,
			).toBeGreaterThan(0);
			expect(await resumedMessages(long.manager, long.dir, long.elidedIds)).toEqual(live);
		});

		it("keeps images a later image drop removed from an elided result out of the resumed session", async () => {
			const { dir, manager, session, elidedIds } = await elidableSession(SHORT_HISTORY);
			const [toolResultId] = elidedIds;
			await session.shake("elide");
			expect(modelMessages(manager, [toolResultId])).toMatchObject([{ content: [{ type: "text" }, IMAGE] }]);
			expect((await session.shake("images")).imagesDropped).toBe(1);
			await manager.flush();

			const live = modelMessages(manager, [toolResultId]);
			expect(live).toMatchObject([{ content: [{ type: "text" }] }]);
			// Replaying the elide record's older content would put the dropped image
			// back into every resumed request.
			expect(await resumedMessages(manager, dir, [toolResultId])).toEqual(live);
		});
	});

	// Every reader skips a record whose data fails its check, valid patches included. `NaN` is a TypeScript
	// `number`, but the record's line holds it as `null`: written, the live session would show the warning beside
	// it, and a resume would lose that warning too.
	it("rejects patches whose record its line cannot hold, before changing the file or any entry", async () => {
		const { dir, manager } = await persistedManager(SHORT_HISTORY);
		const firstKept = manager.getEntries().at(-1);
		if (!firstKept) throw new Error("Expected the history's entries");
		const compactionId = manager.appendCompaction("summary", undefined, firstKept.id, 100);
		await manager.flush();
		const file = sessionFileOf(manager);
		const fileBefore = await Bun.file(file).text();
		const entriesBefore = JSON.stringify(manager.getEntries());
		const warning = "Compaction freed too little context";

		await expect(
			manager.patchEntries([
				{ entryId: compactionId, entry: { warning } },
				{ entryId: compactionId, entry: { tokensAfter: Number.NaN } },
			]),
		).rejects.toThrow("Entry patch holds a value its session line cannot hold");
		await manager.flush();
		expect({
			fileUnchanged: (await Bun.file(file).text()) === fileBefore,
			entriesUnchanged: JSON.stringify(manager.getEntries()) === entriesBefore,
		}).toEqual({ fileUnchanged: true, entriesUnchanged: true });

		// Control: the valid patch alone lands, live and on resume.
		await manager.patchEntries([{ entryId: compactionId, entry: { warning } }]);
		const resumed = await SessionManager.open(file, dir);
		try {
			expect({
				live: compactionStamp({ entries: manager.getEntries() }),
				resumed: compactionStamp({ entries: resumed.getEntries() }),
			}).toEqual({
				live: { warning, tokensAfter: undefined },
				resumed: { warning, tokensAfter: undefined },
			});
		} finally {
			await resumed.close();
		}
	});

	it("loads a session past a malformed entry patch record and still applies the valid ones", async () => {
		const { dir, manager } = await persistedManager(SHORT_HISTORY);
		const errorId = manager.appendMessage(
			assistant([{ type: "text", text: "partial" }], {
				stopReason: "error",
				errorMessage: RETRIABLE_SERVER_ERROR,
				usage: usageWith(0),
			}),
		);
		manager.appendCustomEntry("entry_patch", { patches: "not a list" });
		const retryRecovery: AssistantRetryRecovery = {
			kind: "auto-retry",
			status: "superseded",
			attempt: 1,
			recovery: "plain",
			note: "error; retried",
		};
		await manager.patchEntries([{ entryId: errorId, message: { retryRecovery } }]);
		await manager.flush();
		const warn = vi.spyOn(logger, "warn");

		const resumed = await SessionManager.open(sessionFileOf(manager), dir);
		try {
			expect(warn).toHaveBeenCalledWith("Skipping malformed entry patch record", expect.anything());
			expect(retryMarks(messagesOf(resumed.getEntries()))).toEqual([
				{ timestamp: messageOf(resumed, errorId).timestamp, retryRecovery },
			]);
		} finally {
			await resumed.close();
		}
		expect(retryMarks(await loadSessionMessagesReadOnly(sessionFileOf(manager)))).toHaveLength(1);
	});

	// A record's values must not be shared with the entry they patch: a later
	// in-place write to the entry (an elide or prune pass) would otherwise change
	// the record too, or throw when the record's data was read back frozen.
	it("gives each patched entry its own copy of the record's values", async () => {
		const placeholder = () => [{ type: "text" as const, text: "[elided: see artifact://1]" }];
		const { manager } = await persistedManager(SHORT_HISTORY);
		manager.appendMessage(
			assistant([{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }], {
				stopReason: "toolUse",
			}),
		);
		const resultId = manager.appendMessage({
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			content: [{ type: "text", text: "listing" }],
			isError: false,
			timestamp: Date.now(),
		});
		await manager.patchEntries([{ entryId: resultId, message: { content: placeholder() } }]);
		writeFirstTextInPlace(messageOf(manager, resultId), "written in place");
		const record = manager
			.getEntries()
			.findLast(entry => entry.type === "custom" && entry.customType === "entry_patch");
		expect(record?.type === "custom" ? record.data : undefined).toEqual({
			patches: [{ entryId: resultId, message: { content: placeholder() } }],
		});

		// The same kind of record with frozen data, applied as a load applies it.
		const loaded: FileEntry[] = [
			{
				type: "message",
				id: "t1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "bash",
					content: [{ type: "text", text: "listing" }],
					isError: false,
					timestamp: Date.now(),
				},
			},
			deepFreeze({
				type: "custom",
				customType: "entry_patch",
				id: "p1",
				parentId: "t1",
				timestamp: new Date().toISOString(),
				data: { patches: [{ entryId: "t1", message: { content: placeholder() } }] },
			}),
		];
		applyEntryPatches(loaded);
		const [target] = loaded;
		if (target?.type !== "message") throw new Error("Expected the tool result entry");
		writeFirstTextInPlace(target.message, "written in place");
		expect(target.message).toMatchObject({ content: [{ type: "text", text: "written in place" }] });
	});
});
