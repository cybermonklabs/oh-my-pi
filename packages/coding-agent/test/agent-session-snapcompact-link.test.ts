/**
 * The reader of a compaction summary's snapcompact archive finds the summary's own compaction entry, in the journal
 * this session holds: not one with the same text and time, not the same id in another journal or in a copy of this
 * one, and through every copy the package makes of a summary. Cases of 33d69e72 (the E line's
 * agent-session-snapcompact-reader.test.ts), ported to M3. Not ported: a resumed session's history bound (M3 reads no
 * partial history) and the two cases of the copy that puts a summary's secrets back (M3 puts secrets back inside the
 * provider request).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, isReplyLeftOut, setLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	compactionArchiveKey,
	copyCompactionSummaryEntry,
} from "@oh-my-pi/pi-coding-agent/session/compaction-summary-entry";
import { cfgCompactionV2RetainedMessageBudget } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { RETAINED_PROMPT_BUDGET_KEY } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";

const REASONING = "PRIVATE-REASONING";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");
// Takes no image input.
const deepseek = bundled("deepseek", "deepseek-v4-flash");

function assistant(model: Model, content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** Archived turns long enough to image the middle even without their reasoning; `tag` marks each reply. */
function archivedTurns(tag = ""): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		assistant(gpt, [
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${tag}${filler}` },
		]),
	]).flat();
}

/** Every text block and image payload the request's user turns carry. */
function requestContent(messages: readonly Message[] | undefined): { text: string; images: string[] } {
	const texts: string[] = [];
	const images: string[] = [];
	for (const message of messages ?? []) {
		if (message.role !== "user" || typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type === "text") texts.push(block.text);
			else images.push(block.data);
		}
	}
	return { text: texts.join("\n"), images };
}

function latestCompaction(sessionManager: SessionManager): CompactionEntry {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return entry;
}

describe("snapcompact archive of a summary's own compaction", () => {
	const originalAgentDir = getAgentDir();
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-snapcompact-reader-"));
		setAgentDir(path.join(tempDir, "agent"));
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("deepseek", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	afterAll(async () => {
		authStorage.close();
		setAgentDir(originalAgentDir);
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** An archive of {@link archivedTurns} rendered under GPT, reasoning included, that keeps `keptId` on. */
	async function renderArchive(keptId: string, tag?: string): Promise<snapcompact.CompactionResult> {
		const rendered = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: archivedTurns(tag),
				turnPrefixMessages: [],
				tokensBefore: 100_000,
				fileOps: snapcompact.createFileOps(),
			},
			{ model: gpt },
		);
		expect(snapcompact.getPreservedArchive(rendered.preserveData)?.frames.length).toBeGreaterThan(0);
		expect(rendered.summary).toContain("¶think:");
		return rendered;
	}

	/** Appends an archive rendered under GPT (reasoning included) and a kept reply; `withoutMethod`
	 *  records it as a legacy or extension-provided entry would, with no method, and `summary`
	 *  stands in for one an extension wrote over the archive. */
	async function seedArchive(
		sessionManager: SessionManager,
		{ withoutMethod = false, summary }: { withoutMethod?: boolean; summary?: string } = {},
	): Promise<snapcompact.CompactionResult> {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = summary === undefined ? rendered : { ...rendered, summary };
		sessionManager.appendCompaction(archive.summary, archive.shortSummary, keptId, archive.tokensBefore, {
			details: archive.details,
			preserveData: archive.preserveData,
			...(withoutMethod ? {} : { method: "snapcompact" }),
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		return archive;
	}

	/** A session on `model` whose requests the returned mock answers, stamped as `replyAs` when given ("mock" else). */
	function startSession(
		sessionManager: SessionManager,
		model: Model,
		options: { settings?: Settings; maxFrameDataBytes?: number; replyAs?: Model } = {},
	): { session: AgentSession; mock: MockModel } {
		const { replyAs } = options;
		const mock = createMockModel({
			handler: { content: ["ok"] },
			...(replyAs ? { id: replyAs.id, provider: replyAs.provider } : {}),
		});
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionManager.buildSessionContext({ maxFrameDataBytes: options.maxFrameDataBytes }).messages,
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: options.settings ?? Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		sessions.push(session);
		return { session, mock };
	}

	// An extension or custom template may write its own summary over a snapcompact archive, without
	// the `¶think:` legend, while the archive's kept source still carries GPT's reasoning. The fact it
	// alone holds must survive the swap.
	const EXTENSION_FACT = "deployment is paused";
	const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;

	it("gives Claude the no-reasoning view of an archive a patch adds after a request found none", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		const before = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(before.text).toContain(EXTENSION_FACT);
		expect(before.images).toEqual([]);

		// The patch changes the entry in place: the branch keeps its array, and the summary message stays the same.
		const branch = sessionManager.getBranchView();
		const rendered = await renderArchive(keptId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		expect(sessionManager.getBranchView()).toBe(branch);
		const after = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(after.text).toContain(EXTENSION_FACT);
		expect(after.text).not.toContain(REASONING);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)!.withoutThinking!;
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).toEqual(variant.archive.frames.map(frame => frame.data));
	});

	// Compactions written in the same millisecond with the same text: the reader goes by the summary's own entry.
	const SAME_MILLISECOND = new Date("2026-12-25T00:00:00.000Z");

	it("reads a summary and a copy of it alike after a compaction with its text, its time and an archive follows", async () => {
		setSystemTime(SAME_MILLISECOND);
		try {
			const sessionManager = SessionManager.inMemory();
			const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			const { session } = startSession(sessionManager, gpt);
			const summary = session.messages[0]!;
			expect(summary.role).toBe("compactionSummary");
			const first = requestContent(await session.convertMessagesToLlm([summary], undefined, claude));
			expect(first.images).toEqual([]);

			// Appended in place: the branch keeps its array and the body revision, so the first answer still holds.
			const branch = sessionManager.getBranchView();
			const bodyRevision = sessionManager.bodyRevision;
			const rendered = await renderArchive(keptId);
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
				preserveData: rendered.preserveData,
			});
			expect(sessionManager.getBranchView()).toBe(branch);
			expect(sessionManager.bodyRevision).toBe(bodyRevision);
			const cached = requestContent(await session.convertMessagesToLlm([summary], undefined, claude));
			const copy = requestContent(await session.convertMessagesToLlm([{ ...summary }], undefined, claude));
			expect(cached).toEqual(first);
			expect(copy).toEqual(cached);
		} finally {
			setSystemTime();
		}
	});

	it("reads no older compaction's body back from the store to find that a summary has no archive", async () => {
		const dir = path.join(tempDir, "cold");
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, "session.jsonl");
		// Larger than any value a cold entry keeps in memory.
		const body = "x".repeat(4096);
		const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
		const turn = (id: string, parentId: string | null, second: number) => ({
			type: "message",
			id,
			parentId,
			timestamp: at(second),
			message: { role: "user", content: `${id} ${body}`, timestamp: second },
		});
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "cold-session",
			timestamp: at(0),
			cwd: dir,
		};
		// c0 lies before c1's cut (u2), so its body goes to the cold store; c1, the summary's own, holds no archive.
		const entries = [
			turn("u1", null, 1),
			{
				type: "compaction",
				id: "c0",
				parentId: "u1",
				timestamp: at(2),
				summary: `${EXTENSION_SUMMARY} ${body}`,
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			},
			turn("u2", "c0", 3),
			{
				type: "compaction",
				id: "c1",
				parentId: "u2",
				timestamp: at(4),
				summary: EXTENSION_SUMMARY,
				firstKeptEntryId: "u2",
				tokensBefore: 1000,
			},
			turn("u3", "c1", 5),
		];
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		expect(manager.coldStoreStats().coldEntries).toBeGreaterThan(0);
		const { session } = startSession(manager, gpt);
		const before = manager.coldStoreStats();

		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(sent.text).toContain(EXTENSION_FACT);
		const after = manager.coldStoreStats();
		expect([after.materializations, after.hydrations]).toEqual([before.materializations, before.hydrations]);
		// The control: c0's summary is read back from the store, and the count shows it.
		expect((manager.getEntry("c0") as CompactionEntry).summary).toContain(EXTENSION_FACT);
		expect(manager.coldStoreStats().materializations).toBeGreaterThan(after.materializations);
	});

	it("sends Claude no blocks of a copied summary that lost which compaction made it, as they may hold reasoning", async () => {
		const sessionManager = SessionManager.inMemory();
		const original = await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		// A structured copy (a caller's snapshot) keeps the summary's text, time and blocks, but not its compaction.
		const detached = structuredClone(session.messages);

		const { text, images } = requestContent(await session.convertMessagesToLlm(detached, undefined, claude));
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain(REASONING);
		const frames = snapcompact.getPreservedArchive(original.preserveData)!.frames.map(frame => frame.data);
		expect(images.filter(image => frames.includes(image))).toEqual([]);
	});

	/**
	 * A failed turn the compaction keeps first, so the rebuild carries it on the summary (`getLeftOutTurns`). With
	 * `archive: false` the compaction holds none, and its summary no blocks, until {@link expectPatchedArchiveSent}.
	 */
	async function seedCompactionAfterFailedTurn(
		sessionManager: SessionManager,
		{ archive = true }: { archive?: boolean } = {},
	): Promise<{ failedId: string; compactionId: string }> {
		const failed: AssistantMessage = { ...assistant(gpt, []), stopReason: "error", errorMessage: "overloaded" };
		const failedId = sessionManager.appendMessage(failed);
		if (!archive) {
			const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", failedId, 100);
			return { failedId, compactionId };
		}
		const rendered = await renderArchive(failedId);
		const compactionId = sessionManager.appendCompaction(
			EXTENSION_SUMMARY,
			rendered.shortSummary,
			failedId,
			rendered.tokensBefore,
			{ details: rendered.details, preserveData: rendered.preserveData, method: "snapcompact" },
		);
		return { failedId, compactionId };
	}

	/** Claude's view of `messages`: the summary's own text and the no-reasoning frames of its compaction's archive. */
	function expectVariantFrames(sessionManager: SessionManager, messages: Message[] | undefined): void {
		const { text, images } = requestContent(messages);
		expect(text).toContain(EXTENSION_FACT);
		expect(text).not.toContain(REASONING);
		const variant = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)!.withoutThinking!;
		expect(images.length).toBeGreaterThan(0);
		expect(images).toEqual(variant.archive.frames.map(frame => frame.data));
	}

	/**
	 * Patches an archive into a compaction that had none (as an extension can), then expects Claude to get its frames
	 * for the live messages. A summary copy with no blocks is known by nothing but the compaction it names, so this
	 * fails for a copy that lost it.
	 */
	async function expectPatchedArchiveSent(
		sessionManager: SessionManager,
		session: AgentSession,
		{ failedId, compactionId }: { failedId: string; compactionId: string },
	): Promise<void> {
		const before = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(before.images).toEqual([]);
		const rendered = await renderArchive(failedId);
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	}

	/**
	 * Retries, under Claude, the empty failed turn the summary carries, and has the retried request cut off before any
	 * text. The rebuild marks the summary for that failed turn, and Retry hands it out again without the mark; the
	 * turn's check then drops the cut-off reply and marks the summary, which the request ended with, on a new copy.
	 * The session needs `replyAs: claude`: the length-stop path passes over a reply from another model, and the mock
	 * stamps its replies "mock/mock-model" otherwise.
	 */
	async function retryIntoCutOffReply(session: AgentSession, mock: MockModel): Promise<void> {
		await session.setModel(claude);
		expect(isReplyLeftOut(session.messages[0]!)).toBe(true);
		let markedAtRequest: boolean | undefined;
		mock.push(() => {
			markedAtRequest = isReplyLeftOut(session.messages[0]!);
			return { content: [], stopReason: "length" };
		});
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(markedAtRequest).toBe(false);
		// The cut-off reply left the context, and the summary it answered is marked again, without the failed turn.
		expect(session.messages.map(message => message.role)).toEqual(["compactionSummary"]);
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();
		expect(isReplyLeftOut(session.messages[0]!)).toBe(true);
	}

	it("finds the archive of a summary that carries a turn the rebuild left out right after it", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		const { session } = startSession(sessionManager, gpt);
		// The failed turn rides on the summary, which the rebuild hands out as a copy.
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("finds an archive patched in later behind a blockless summary the rebuild carries a left-out turn on", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		const { session } = startSession(sessionManager, gpt);
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("still sends Claude the no-reasoning frames after a Retry drops the failed turn the summary carries", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt);
		// The switch puts the no-reasoning copy of the summary in the live context, the failed turn riding on it.
		await session.setModel(claude);
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);

		// Retry drops that turn from a new copy of the summary, then asks again.
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();
		expectVariantFrames(sessionManager, mock.calls.at(-1)?.context.messages);
	});

	it("finds an archive patched in later behind a blockless summary whose carried turn a Retry dropped", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		const { session } = startSession(sessionManager, gpt);
		await session.setModel(claude);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(getLeftOutTurns(session.messages[0])).toBeUndefined();

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("still sends Claude the no-reasoning frames after the context drops a cut-off reply to the summary", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedCompactionAfterFailedTurn(sessionManager);
		const { session, mock } = startSession(sessionManager, gpt, { replyAs: claude });
		await retryIntoCutOffReply(session, mock);

		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("finds an archive patched in later behind a blockless summary marked for a cut-off reply", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		const { session, mock } = startSession(sessionManager, gpt, { replyAs: claude });
		await retryIntoCutOffReply(session, mock);

		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("reads a spread copy of an archived summary, which keeps its blocks, as the summary itself", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		const [summary, ...rest] = session.messages;

		const copy = { ...summary! };
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm([copy, ...rest], undefined, claude));
	});

	/** A journal another process wrote: a kept turn and a compaction under `compactionId`, with no archive. */
	async function writeJournal(
		file: string,
		sessionId: string,
		compactionId: string,
		summary: string,
		second: number,
	): Promise<void> {
		const at = (offset: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second + offset)).toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: sessionId,
			timestamp: at(0),
			cwd: path.dirname(file),
		};
		const entries = [
			{
				type: "message",
				id: "kept",
				parentId: null,
				timestamp: at(1),
				message: { role: "user", content: "Kept turn.", timestamp: 1 },
			},
			{
				type: "compaction",
				id: compactionId,
				parentId: "kept",
				timestamp: at(2),
				summary,
				firstKeptEntryId: "kept",
				tokensBefore: 1000,
			},
		];
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	}

	function openJournal(file: string): Promise<SessionManager> {
		return SessionManager.open(file, path.dirname(file), new FileSessionStorage(), { suppressBreadcrumb: true });
	}

	function summaryOf(sessionManager: SessionManager): AgentMessage {
		return sessionManager.buildSessionContext().messages.find(message => message.role === "compactionSummary")!;
	}

	it("gives a summary held from before a fork none of the archive the fork's copy of its compaction takes", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-held"));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Parent turn.", timestamp: Date.now() });
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Parent reply." }]));
		await sessionManager.flush();
		const parentSessionId = sessionManager.getSessionId();
		const held = summaryOf(sessionManager);
		const rendered = await renderArchive(keptId);

		// The fork holds the entries under the same ids; its copy of the compaction then takes other text and an archive.
		expect(await sessionManager.fork()).toBeDefined();
		expect(sessionManager.getSessionId()).not.toBe(parentSessionId);
		const forked = latestCompaction(sessionManager);
		expect(forked.id).toBe(compactionId);
		forked.summary = "The fork's own summary.";
		forked.preserveData = rendered.preserveData;
		await sessionManager.rewriteEntries();
		const { session } = startSession(sessionManager, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const fromParent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(fromParent.images).toEqual([]);
		expect(fromParent.text).toContain(EXTENSION_FACT);
	});

	it("gives a summary none of the archive another journal keeps under its compaction's id", async () => {
		const other = SessionManager.inMemory();
		await seedArchive(other, { summary: EXTENSION_SUMMARY });
		const reusedId = latestCompaction(other).id;
		// Other text and another time under the same id.
		const file = path.join(tempDir, "reused-id", "session.jsonl");
		await writeJournal(file, "reused-id-session", reusedId, "Another journal's summary: the build is green.", 10);
		const held = summaryOf(await openJournal(file));
		const { session } = startSession(other, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const sent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(sent.images).toEqual([]);
		expect(sent.text).toContain("the build is green");
	});

	it("gives a summary none of the archive a copy of its journal under the same header id takes", async () => {
		const file = path.join(tempDir, "same-id", "session.jsonl");
		await writeJournal(file, "same-id-session", "c-same", EXTENSION_SUMMARY, 20);
		const copyFile = path.join(tempDir, "same-id-copy", "session.jsonl");
		await fs.mkdir(path.dirname(copyFile), { recursive: true });
		await fs.copyFile(file, copyFile);
		const journal = await openJournal(file);
		const held = summaryOf(journal);
		const copy = await openJournal(copyFile);
		expect(copy.getSessionId()).toBe(journal.getSessionId());
		const rendered = await renderArchive("kept");
		await copy.patchEntries([{ entryId: "c-same", entry: { preserveData: rendered.preserveData } }]);
		const { session } = startSession(copy, gpt);

		const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(own.images.length).toBeGreaterThan(0);
		const sent = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(sent.images).toEqual([]);
		expect(sent.text).toContain(EXTENSION_FACT);
	});

	it("still finds a summary's archive after its journal moves to another directory", async () => {
		const cwdA = path.join(tempDir, "move-a");
		const cwdB = path.join(tempDir, "move-b");
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		const sessionManager = SessionManager.create(cwdA, path.join(tempDir, "move-sessions-a"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		// Built before the move.
		const { session } = startSession(sessionManager, gpt);
		await sessionManager.ensureOnDisk();
		const before = sessionManager.getSessionFile();
		const sessionId = sessionManager.getSessionId();

		await sessionManager.moveTo(cwdB, path.join(tempDir, "move-sessions-b"));
		expect(sessionManager.getSessionFile()).not.toBe(before);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("keeps the live conversation's archive through a fork, and none for a copy of its summary held from before", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-live"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const { session } = startSession(sessionManager, gpt);
		await sessionManager.ensureOnDisk();
		// A copy that shares the summary's blocks, as an extension could keep one.
		const held = { ...session.messages[0]! };
		expect(held.role).toBe("compactionSummary");
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm([held], undefined, claude));
		const sessionId = sessionManager.getSessionId();

		expect(await session.fork()).toBe(true);
		expect(sessionManager.getSessionId()).not.toBe(sessionId);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
		const fromBefore = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
		expect(fromBefore.images).toEqual([]);
		expect(fromBefore.text).toContain(EXTENSION_FACT);
		expect(fromBefore.text).not.toContain(REASONING);
	});

	it("writes no variant into a journal the session took up while it rendered one for another", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "render-switch"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const file = sessionManager.getSessionFile()!;
		// A copy of the journal: the same entries under the same ids, no variant yet.
		const copyFile = path.join(tempDir, "render-switch-copy", path.basename(file));
		await fs.mkdir(path.dirname(copyFile), { recursive: true });
		await fs.copyFile(file, copyFile);
		const { session } = startSession(sessionManager, gpt);
		const compact = snapcompact.compact;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			started.resolve();
			await release.promise;
			return compact(...args);
		});

		const converting = session.convertMessagesToLlm(session.messages, undefined, claude);
		await started.promise;
		await sessionManager.setSessionFile(copyFile);
		release.resolve();
		await converting;
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData);
		expect(stored?.frames.length).toBeGreaterThan(0);
		expect(stored?.withoutThinking).toBeUndefined();
	});

	it("keeps the frames through a tool turn its journal is copied in, and after it", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-mid-turn"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, claude);
		const sessionId = sessionManager.getSessionId();
		// The first request forks the journal under the running turn, which nothing tells the session of.
		mock.push(async () => {
			await sessionManager.fork();
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(sessionManager.getSessionId()).not.toBe(sessionId);
		expect(mock.calls.length).toBeGreaterThanOrEqual(2);

		expectVariantFrames(sessionManager, mock.calls[1]?.context.messages);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	/**
	 * A session on `sessionManager` whose persistence listeners `notify` calls as a subagent transcript's follow of its
	 * parent's copy does: a notice that names no moved-off session, from `from` to the manager's file now.
	 */
	function startNotifiedSession(sessionManager: SessionManager): {
		session: AgentSession;
		notify: (from: string) => void;
	} {
		const listeners: ((notice: SessionPersistenceNotice) => void)[] = [];
		const subscribe = sessionManager.onPersistenceNotice.bind(sessionManager);
		vi.spyOn(sessionManager, "onPersistenceNotice").mockImplementation(listener => {
			listeners.push(listener);
			return subscribe(listener);
		});
		const { session } = startSession(sessionManager, gpt);
		expect(listeners.length).toBeGreaterThan(0);
		const notify = (from: string) => {
			const notice: SessionPersistenceNotice = {
				reason: "open-elsewhere",
				from,
				to: sessionManager.getSessionFile()!,
			};
			expect(sessionManager.movedOffSessionId(notice)).toBeUndefined();
			for (const listener of listeners) listener(notice);
		};
		return { session, notify };
	}

	it("follows a copy a persistence notice names no moved-off session for, before the next model call", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "follow-notice"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, notify } = startNotifiedSession(sessionManager);
		const file = sessionManager.getSessionFile()!;
		// The transcript goes on in a copy of its journal, and the notice names no session moved off.
		await sessionManager.fork();
		notify(file);

		// A side request before the next model call.
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("follows a copy again into messages installed after it with summaries linked to the journal left", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "follow-installed"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, notify } = startNotifiedSession(sessionManager);
		// A context built before the copy, as a session switch builds one before it installs it.
		const builtBefore = session.agent.state.messages.slice();
		expect(builtBefore[0]?.role).toBe("compactionSummary");
		const file = sessionManager.getSessionFile()!;
		await sessionManager.fork();
		notify(file);
		expect(session.agent.state.messages[0]).not.toBe(builtBefore[0]);

		// Installed after the follow, its summary still names the journal left behind; the next notice moves it too.
		session.agent.replaceMessages(builtBefore);
		expect(session.agent.state.messages[0]).toBe(builtBefore[0]);
		notify(file);
		expect(session.agent.state.messages[0]).not.toBe(builtBefore[0]);
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));

		// The control: an append grows the same array, and nothing is followed again.
		const live = session.agent.state.messages;
		const replace = vi.spyOn(session.agent, "replaceMessages");
		session.agent.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		notify(file);
		expect(replace).not.toHaveBeenCalled();
		expect(session.agent.state.messages).toBe(live);
	});

	/** Weak references to the session's live message array, its compaction summary, and that summary's blocks. */
	function weakRefsToLiveHistory(session: AgentSession): {
		messages: WeakRef<object>;
		summary: WeakRef<object>;
		blocks: WeakRef<object>;
	} {
		const messages = session.agent.state.messages;
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary" || !summary.blocks) throw new Error("Expected a summary with blocks");
		return { messages: new WeakRef(messages), summary: new WeakRef(summary), blocks: new WeakRef(summary.blocks) };
	}

	/** A weak reference to an object nothing else holds: the control that a full collection runs. */
	function weakRefToUnattached(): WeakRef<object> {
		return new WeakRef({ unattached: true });
	}

	it("keeps none of the history a manual snapcompact replaced alive after a model call followed it", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention"));
		await seedArchive(sessionManager);
		for (const message of archivedTurns()) sessionManager.appendMessage(message);
		const { session, mock } = startSession(sessionManager, gpt, {
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
		});
		// One model call: the reader marks the live message array it followed the journal in.
		await session.prompt("Continue.");
		await session.waitForIdle();
		// The mock keeps each request's context, which holds the history; nothing here reads it.
		mock.calls.splice(0);
		const before = session.agent.state.messages.length;
		const history = weakRefsToLiveHistory(session);
		const control = weakRefToUnattached();

		await session.compact(undefined, { mode: "snapcompact" });
		await sessionManager.flush();
		expect(before).toBeGreaterThan(80);
		expect(session.agent.state.messages.length).toBeLessThan(5);
		Bun.gc(true);
		expect(control.deref()).toBeUndefined();
		expect(history.messages.deref()).toBeUndefined();
		expect(history.summary.deref()).toBeUndefined();
		expect(history.blocks.deref()).toBeUndefined();
	});

	/** Weak references to the manager's branch view, its first entry, and the body of the message entry `keptId`. */
	function weakRefsToLoadedBranch(
		sessionManager: SessionManager,
		keptId: string,
	): { branch: WeakRef<object>; first: WeakRef<object>; keptBody: WeakRef<object> } {
		const branch = sessionManager.getBranchView();
		const kept = branch.find(entry => entry.id === keptId);
		if (kept?.type !== "message" || !branch[0]) throw new Error("Expected the kept turn on the branch");
		return { branch: new WeakRef(branch), first: new WeakRef(branch[0]), keptBody: new WeakRef(kept.message) };
	}

	it("keeps none of the branch /new left alive after a text-only request looked for a summary's archive", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-new"));
		for (const message of archivedTurns()) sessionManager.appendMessage(message);
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		// A legacy compaction: no method and no archive, so a reader without image input looks for one and finds none.
		sessionManager.appendCompaction("Earlier work.", "Earlier work.", keptId, 100);
		sessionManager.appendMessage(assistant(deepseek, [{ type: "text", text: "Kept reply." }]));
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, deepseek);
		await session.prompt("Continue.");
		await session.waitForIdle();
		// The mock keeps each request's context, which holds the history; nothing here reads it.
		mock.calls.splice(0);
		const left = weakRefsToLoadedBranch(sessionManager, keptId);
		const control = weakRefToUnattached();

		// /new empties the live message array in place and leaves the branch.
		expect(await session.newSession()).toBe(true);
		expect(session.agent.state.messages).toEqual([]);
		Bun.gc(true);
		expect(control.deref()).toBeUndefined();
		expect(left.branch.deref()).toBeUndefined();
		expect(left.first.deref()).toBeUndefined();
		expect(left.keptBody.deref()).toBeUndefined();
	});

	it("keeps the frames of a run's first request when its journal is copied while its route is chosen", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-route"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session, mock } = startSession(sessionManager, claude);
		const sessionId = sessionManager.getSessionId();
		// The run holds its own copy of the messages while its route is chosen; the journal is forked meanwhile.
		session.agent.setRouteHook(async request => {
			await sessionManager.fork();
			return { model: request.model };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(sessionManager.getSessionId()).not.toBe(sessionId);

		expectVariantFrames(sessionManager, mock.calls[0]?.context.messages);
	});

	it("gives a summary held from before a move off its file none of the archive the sibling's compaction takes", async () => {
		const file = path.join(tempDir, "move-off", "session.jsonl");
		await writeJournal(file, "move-off-session", "c-move", EXTENSION_SUMMARY, 30);
		// Another manager in this process writes the journal first.
		const owner = await openJournal(file);
		owner.appendMessage({ role: "user", content: "Owner turn.", timestamp: Date.now() });
		await owner.flush();
		try {
			const second = await openJournal(file);
			// Built while the second manager still names the file the first one writes.
			expect(second.getSessionFile()).toBe(file);
			const held = summaryOf(second);
			const sessionId = second.getSessionId();
			second.appendMessage({ role: "user", content: "Second turn.", timestamp: Date.now() });
			await second.flush();
			// Moved off to a sibling under a new id; the sibling's compaction then takes an archive.
			expect(second.getSessionFile()).not.toBe(file);
			expect(second.getSessionId()).not.toBe(sessionId);
			const rendered = await renderArchive("kept");
			await second.patchEntries([{ entryId: "c-move", entry: { preserveData: rendered.preserveData } }]);
			const { session } = startSession(second, gpt);

			const own = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(own.images.length).toBeGreaterThan(0);
			const fromBefore = requestContent(await session.convertMessagesToLlm([held], undefined, claude));
			expect(fromBefore.images).toEqual([]);
			expect(fromBefore.text).toContain(EXTENSION_FACT);
		} finally {
			await owner.close();
		}
	});

	// The journal identity the links name, as the manager keeps it: the same through a reload of its own file, shared
	// with a clone it hands the session to and taken back from it, and a copy for a branch of the session.
	it("keeps its journal through a reload of its own file, and names it from a branch of the session", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "journal-identity"));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		await sessionManager.ensureOnDisk();
		const journal = sessionManager.getJournal();
		await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
		expect(sessionManager.getJournal()).toBe(journal);

		sessionManager.createBranchedSession(keptId);
		expect(sessionManager.getJournal()).not.toBe(journal);
		expect(sessionManager.getJournal().copiedFrom).toBe(journal);
	});

	it("shares its journal with a clone it hands the session to, and takes it back from that clone", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "journal-clone"));
		sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const file = sessionManager.getSessionFile()!;
		const clone = sessionManager.cloneCurrentSession();
		expect(clone.getJournal()).toBe(sessionManager.getJournal());

		// The manager moves to a new session while the clone keeps writing this one, then comes back to it.
		await sessionManager.newSession();
		const other = sessionManager.getJournal();
		expect(other).not.toBe(clone.getJournal());
		await sessionManager.setSessionFile(file);
		expect(sessionManager.getJournal()).toBe(clone.getJournal());
		await clone.close();
	});

	it("takes back the journal a clone held when that clone leaves the file while it loads", async () => {
		// The file the reclaim loads, and whether the load has read it yet.
		const load: { target?: string; reading: boolean } = { reading: false };
		let pause: (() => Promise<void>) | undefined;
		/** Pauses the reclaim once the load has read the target file: the switch drains what it leaves before adopting. */
		class PausingStorage extends FileSessionStorage {
			override statSync(file: string) {
				if (load.target !== undefined && path.resolve(file) === load.target) load.reading = true;
				return super.statSync(file);
			}
			override async drain(): Promise<void> {
				if (load.reading && pause) {
					const paused = pause;
					pause = undefined;
					await paused();
				}
				return super.drain();
			}
		}
		const sessionManager = SessionManager.create(
			tempDir,
			path.join(tempDir, "journal-clone-race"),
			new PausingStorage(),
		);
		sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const file = path.resolve(sessionManager.getSessionFile()!);
		const clone = sessionManager.cloneCurrentSession();
		const handed = clone.getJournal();
		expect(handed).toBe(sessionManager.getJournal());

		await sessionManager.newSession();
		load.target = file;
		// While the reclaim loads the file, the clone moves on to a new session of its own.
		pause = async () => {
			await clone.newSession();
		};
		await sessionManager.setSessionFile(file);
		expect(pause).toBeUndefined();
		expect(clone.getJournal()).not.toBe(handed);
		expect(sessionManager.getJournal()).toBe(handed);
		await clone.close();
	});

	it("counts locally the archive a second patch puts in place of the one a model call refreshed its summary to", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const messages = sessionManager.buildSessionContext().messages;
		const agent = new Agent({ initialState: { model: gpt, systemPrompt: [], tools: [], messages } });
		const host = {
			agent,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: () => gpt,
			messages: () => agent.state.messages,
			nonMessageTokenSource: () => ({}),
			sessionManager,
			buildDisplaySessionContext: (model: Model = gpt) => sessionManager.buildSessionContext({ model }),
			getContextUsage: () => undefined,
			getContextAnswer: () => undefined,
		} as unknown as SessionMaintenanceHost;
		const maintenance = new SessionMaintenance(host);
		const counted: AgentMessage[] = [];
		const countMessages = Tokenizer.prototype.countMessages;
		vi.spyOn(Tokenizer.prototype, "countMessages").mockImplementation(function (this: Tokenizer, ...args) {
			counted.push(...args[0]);
			return countMessages.apply(this, args);
		});
		// The summary a local count of GPT's request reads.
		const countedSummary = () => {
			counted.length = 0;
			maintenance.contextFitsModel(gpt);
			return JSON.stringify(counted.find(message => message.role === "compactionSummary"));
		};
		const textArchive = (marker: string) => {
			const text = `¶ai: ${marker}`;
			const archive: snapcompact.Archive = {
				frames: [],
				totalChars: text.length,
				truncatedChars: 0,
				text,
				textHead: text,
			};
			return { [snapcompact.PRESERVE_KEY]: archive };
		};

		// A model call after the first patch puts the summary as it reads now in the live messages.
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: textArchive("FIRST-PATCH") } },
		]);
		await maintenance.renderArchiveForModel();
		expect(JSON.stringify(agent.state.messages)).toContain("FIRST-PATCH");
		expect(countedSummary()).toContain("FIRST-PATCH");

		// A second patch before the next call: the local count reads the archive now in place.
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: textArchive("SECOND-PATCH") } },
		]);
		const summary = countedSummary();
		expect(summary).toContain("SECOND-PATCH");
		expect(summary).not.toContain("FIRST-PATCH");
	});

	const RETAINED = "keep the deploy paused until the audit ends";

	/** A compaction after an earlier prompt it retains beside an archive, appended with that archive when `withArchive`. */
	async function seedRetainedPrompt(sessionManager: SessionManager, withArchive: boolean) {
		const promptId = sessionManager.appendMessage({
			role: "user",
			content: `Earlier prompt: ${RETAINED}.`,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Earlier reply." }]));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const compactionId = sessionManager.appendCompaction(
			EXTENSION_SUMMARY,
			"Earlier work.",
			keptId,
			100,
			withArchive ? { preserveData: rendered.preserveData } : undefined,
		);
		return { compactionId, rendered, promptId };
	}

	it("gives a summary the retained prompts a fresh build gives it once a patch adds or removes its archive", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId, rendered } = await seedRetainedPrompt(sessionManager, false);
		const { session } = startSession(sessionManager, gpt);
		const fresh = () => {
			const built = sessionManager
				.buildSessionContext()
				.messages.find(message => message.role === "compactionSummary");
			return built?.role === "compactionSummary" ? built.retainedPrompts : undefined;
		};
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, claude, deepseek];
		expect(fresh()).toBeUndefined();
		for (const reader of readers) expect(await request(reader)).not.toContain(RETAINED);

		// A patch adds the archive: a fresh build retains the earlier prompt, and so does every reader's view of the
		// summary the session holds (the original for GPT, the no-reasoning view for Claude, the text for DeepSeek).
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: rendered.preserveData } }]);
		expect(JSON.stringify(fresh())).toContain(RETAINED);
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// A patch removes it: none does.
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: {} } }]);
		expect(fresh()).toBeUndefined();
		for (const reader of readers) expect(await request(reader)).not.toContain(RETAINED);
	});

	it("gives no reader the retained prompts of a summary built with an archive a patch then removes", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId } = await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, claude, deepseek];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// Claude now reads a scrubbed view of the summary as built; GPT and DeepSeek read it rebuilt without the archive.
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: {} } }]);
		for (const reader of readers) expect(await request(reader)).not.toContain(RETAINED);
	});

	it("moves only the summaries of a journal its own was copied from when the conversation follows a copy", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "follow-foreign"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const reusedId = latestCompaction(sessionManager).id;
		const file = path.join(tempDir, "follow-foreign-other", "session.jsonl");
		await writeJournal(file, "follow-foreign-other", reusedId, "Another journal's summary: the build is green.", 40);
		const held = summaryOf(await openJournal(file));
		const { session } = startSession(sessionManager, gpt);
		// The live messages hold a summary of another journal under this journal's compaction id.
		session.agent.replaceMessages([held, ...session.messages.slice(1)]);

		expect(await session.fork()).toBe(true);
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(sent.text).toContain("the build is green");
		expect(sent.images).toEqual([]);
	});

	it("finds an archive patched in later behind a blockless summary that carries a failed turn with text the rebuild drops", async () => {
		const sessionManager = SessionManager.inMemory();
		// A turn that failed after it wrote some text: the rebuild drops it and carries it on the summary before it.
		const failed: AssistantMessage = {
			...assistant(gpt, [{ type: "text", text: "partial answer" }]),
			stopReason: "error",
			errorMessage: "overloaded",
		};
		const failedId = sessionManager.appendMessage(failed);
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", failedId, 100);
		const { session } = startSession(sessionManager, gpt);
		expect(getLeftOutTurns(session.messages[0])).toHaveLength(1);
		await expectPatchedArchiveSent(sessionManager, session, { failedId, compactionId });
	});

	it("finds an archive patched in later behind a blockless summary that still carries a turn after a Retry drops another", async () => {
		const sessionManager = SessionManager.inMemory();
		const ids = await seedCompactionAfterFailedTurn(sessionManager, { archive: false });
		const { session } = startSession(sessionManager, gpt);
		const [summary, ...rest] = session.messages;
		if (summary?.role !== "compactionSummary") throw new Error("Expected the compaction summary");
		// The summary carries an earlier failed turn before the one Retry drops, which Retry leaves on it.
		const earlier: AssistantMessage = {
			...assistant(gpt, []),
			stopReason: "error",
			errorMessage: "an earlier failure",
			timestamp: 1,
		};
		const carrier: CompactionSummaryMessage = { ...summary };
		copyCompactionSummaryEntry(carrier, summary);
		setLeftOutTurns(carrier, [earlier, ...(getLeftOutTurns(summary) ?? [])]);
		session.agent.replaceMessages([carrier, ...rest]);
		await session.setModel(claude);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(getLeftOutTurns(session.messages[0])).toEqual([earlier]);
		await expectPatchedArchiveSent(sessionManager, session, ids);
	});

	it("follows the copy a fork took up even when the fork's file fails to publish", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "fork-fails"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const { session } = startSession(sessionManager, gpt);
		const fork = sessionManager.fork.bind(sessionManager);
		vi.spyOn(sessionManager, "fork").mockImplementation(async (...args) => {
			await fork(...args);
			throw new Error("the fork's file did not publish");
		});
		const parentJournal = sessionManager.getJournal();
		await expect(session.fork()).rejects.toThrow("did not publish");
		expect(sessionManager.getJournal().copiedFrom).toBe(parentJournal);
		// A side request before the next model call reads the live summary linked to the copy.
		expectVariantFrames(sessionManager, await session.convertMessagesToLlm(session.messages, undefined, claude));
	});

	it("keeps the retained prompts of a summary whose compaction the branch no longer holds", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId } = await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		// A run's own copy of the messages, taken while the compaction was on the branch.
		const held = [...session.messages];
		const request = async (reader: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(held, undefined, reader));
		for (const reader of [gpt, claude]) expect(await request(reader)).toContain(RETAINED);

		// The branch moves back before the compaction: there is no compaction on it to read the prompts from, so the
		// summary keeps the ones its build retained.
		const compaction = sessionManager.getEntry(compactionId);
		expect(compaction?.type).toBe("compaction");
		sessionManager.branch(compaction?.type === "compaction" ? compaction.firstKeptEntryId : "");
		expect(sessionManager.getBranchView().some(entry => entry.id === compactionId)).toBe(false);
		for (const reader of [gpt, claude]) expect(await request(reader)).toContain(RETAINED);
	});

	it("keeps the retained prompts of a copied summary that lost which compaction made it", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		// A structured copy keeps the summary's text and its retained prompts, but not its compaction: a reader that
		// refuses reasoning gets the summary without its blocks, with the prompts the build retained beside them.
		const detached = structuredClone(session.messages);
		const sent = JSON.stringify(await session.convertMessagesToLlm(detached, undefined, claude));
		expect(sent).toContain(EXTENSION_FACT);
		expect(sent).toContain(RETAINED);
		expect(sent).not.toContain(REASONING);
	});

	it("drops the retained prompts a patch to the compaction's saved budget leaves no room for, from every reader", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId } = await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		// GPT reads the summary as built, DeepSeek its text copy, Claude its no-reasoning copy: each warm.
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// A patch sets the saved budget to nothing and keeps the archive: a fresh build retains no prompt.
		const compaction = latestCompaction(sessionManager);
		await sessionManager.patchEntries([
			{
				entryId: compactionId,
				entry: { preserveData: { ...compaction.preserveData, [RETAINED_PROMPT_BUDGET_KEY]: 0 } },
			},
		]);
		const built = sessionManager.buildSessionContext().messages.find(message => message.role === "compactionSummary");
		expect(built?.role === "compactionSummary" && built.retainedPrompts).toBeFalsy();
		for (const reader of readers) expect(await request(reader)).not.toContain(RETAINED);
	});

	it("drops the retained prompts the configured retained-prompt budget leaves no room for, from every reader", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// The setting changes, no entry does: a build retains no prompt, and no reader keeps one.
		cfgCompactionV2RetainedMessageBudget.set(session.settings, 0);
		for (const reader of readers) expect(await request(reader)).not.toContain(RETAINED);
	});

	it("drops from the next main-loop request the retained prompts a configured budget change leaves no room for", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedRetainedPrompt(sessionManager, true);
		const { session, mock } = startSession(sessionManager, gpt);
		// Claude's first request stores its variant, which bumps the body revision; GPT's requests after it are warm.
		expect(JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, claude))).toContain(
			RETAINED,
		);
		expect(JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, gpt))).toContain(RETAINED);
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(RETAINED);

		// The setting changes; the branch and the body revision do not.
		const revision = sessionManager.bodyRevision;
		cfgCompactionV2RetainedMessageBudget.set(session.settings, 0);
		await session.prompt("Again.");
		await session.waitForIdle();
		expect(sessionManager.bodyRevision).toBe(revision);
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).not.toContain(RETAINED);
	});

	it("sends every reader the text a patch gives a retained prompt, not the text it replaced", async () => {
		const sessionManager = SessionManager.inMemory();
		const { promptId } = await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		const EDITED = "resume the deploy once the audit signs off";
		await sessionManager.patchEntries([{ entryId: promptId, message: { content: `Earlier prompt: ${EDITED}.` } }]);
		for (const reader of readers) {
			const sent = await request(reader);
			expect(sent).toContain(EDITED);
			expect(sent).not.toContain(RETAINED);
		}
	});

	it("reads no retained prompt from the branch again after a patch elsewhere, a prune of tool output", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId } = await seedRetainedPrompt(sessionManager, true);
		// A tool turn after the compaction, whose output a prune later blanks.
		sessionManager.appendMessage(
			assistant(gpt, [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "notes.md" } }]),
		);
		const resultId = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "a long file the prune blanks" }],
			isError: false,
			timestamp: Date.now(),
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		for (const reader of [gpt, deepseek, claude]) expect(await request(reader)).toContain(RETAINED);
		const branch = sessionManager.getBranchView();
		const spanReads = [vi.spyOn(branch, "findIndex"), vi.spyOn(branch, "reduce")];

		// Patches that leave the archive, its saved budget and the prompts as they are bump the body revision: a
		// compaction's own field, and a prune that blanks a tool result's content.
		const revision = sessionManager.bodyRevision;
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { tokensAfter: 123 } }]);
		await sessionManager.patchEntries([
			{ entryId: resultId, message: { content: [{ type: "text", text: "[pruned]" }], prunedAt: 5 } },
		]);
		expect(sessionManager.bodyRevision).toBeGreaterThan(revision);
		expect(sessionManager.getBranchView()).toBe(branch);
		for (const reader of [gpt, deepseek, claude]) expect(await request(reader)).toContain(RETAINED);
		for (const reads of spanReads) expect(reads).not.toHaveBeenCalled();
	});

	it("sends every reader the text a patch gives a retained guest prompt", async () => {
		const sessionManager = SessionManager.inMemory();
		// A collab guest's prompt, which counts as one the user wrote.
		const promptId = sessionManager.appendCustomMessageEntry(
			COLLAB_PROMPT_MESSAGE_TYPE,
			`Earlier prompt: ${RETAINED}.`,
			true,
			{ from: "web" },
			"user",
		);
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Earlier reply." }]));
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			preserveData: rendered.preserveData,
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		const EDITED = "resume the deploy once the audit signs off";
		await sessionManager.patchEntries([{ entryId: promptId, entry: { content: `Earlier prompt: ${EDITED}.` } }]);
		for (const reader of readers) {
			const sent = await request(reader);
			expect(sent).toContain(EDITED);
			expect(sent).not.toContain(RETAINED);
		}
	});

	it("sends every reader the text a retained prompt holds after an in-place edit the session rewrites", async () => {
		const sessionManager = SessionManager.inMemory();
		const { promptId } = await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// An edit no patch names: the message's content changes in place and the session rewrites its entries.
		const EDITED = "resume the deploy once the audit signs off";
		const entry = sessionManager.getEntry(promptId);
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the retained prompt");
		entry.message.content = `Earlier prompt: ${EDITED}.`;
		await sessionManager.rewriteEntries();
		for (const reader of readers) {
			const sent = await request(reader);
			expect(sent).toContain(EDITED);
			expect(sent).not.toContain(RETAINED);
		}
	});

	it("sends every reader the text a patch record another writer appended gives a retained prompt", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "foreign-prompt-patch"));
		const { promptId } = await seedRetainedPrompt(sessionManager, true);
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		const readers = [gpt, deepseek, claude];
		for (const reader of readers) expect(await request(reader)).toContain(RETAINED);

		// Another writer of the journal appends a patch record; this manager's next append adopts it.
		const EDITED = "resume the deploy once the audit signs off";
		const record = {
			type: "custom",
			customType: "entry_patch",
			id: "otherwriter",
			parentId: sessionManager.getLeafId(),
			timestamp: new Date().toISOString(),
			data: { patches: [{ entryId: promptId, message: { content: `Earlier prompt: ${EDITED}.` } }] },
		};
		await fs.appendFile(sessionManager.getSessionFile()!, `${JSON.stringify(record)}\n`);
		const promptRevision = sessionManager.promptRevision;
		sessionManager.appendMessage({ role: "user", content: "Next turn.", timestamp: Date.now() });
		await sessionManager.flush();
		// The replayed record can set a user's text: the counter of such changes moves.
		expect(sessionManager.promptRevision).toBeGreaterThan(promptRevision);
		const patched = sessionManager.getEntry(promptId);
		if (patched?.type !== "message" || patched.message.role !== "user")
			throw new Error("Expected the retained prompt");
		expect(JSON.stringify(patched.message.content)).toContain(EDITED);
		for (const reader of readers) {
			const sent = await request(reader);
			expect(sent).toContain(EDITED);
			expect(sent).not.toContain(RETAINED);
		}
	});

	it("gives an older summary a run still holds the retained prompts of the archive a patch adds or removes", async () => {
		const sessionManager = SessionManager.inMemory();
		const { compactionId: olderId, rendered } = await seedRetainedPrompt(sessionManager, false);
		const { session } = startSession(sessionManager, gpt);
		// A run's own copy holds the older summary, built without an archive.
		const held = session.messages[0]!;
		const request = async () => JSON.stringify(await session.convertMessagesToLlm([held], undefined, gpt));
		expect(await request()).not.toContain(RETAINED);

		// A newer compaction follows: a build of the branch shows its summary, not the older one.
		const laterId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
		sessionManager.appendCompaction("Later work.", "Later work.", laterId, 100);
		await sessionManager.patchEntries([{ entryId: olderId, entry: { preserveData: rendered.preserveData } }]);
		expect(await request()).toContain(RETAINED);

		await sessionManager.patchEntries([{ entryId: olderId, entry: { preserveData: {} } }]);
		const sent = await request();
		expect(sent).toContain(EXTENSION_FACT);
		expect(sent).not.toContain(RETAINED);
	});

	/** A no-reasoning variant of `marker` as text, as another writer may store one beside an archive. */
	function textVariant(marker: string): { summary: string; archive: snapcompact.Archive } {
		const text = `¶ai: ${marker}`;
		return {
			summary: EXTENSION_SUMMARY,
			archive: { frames: [], totalChars: text.length, truncatedChars: 0, text, textHead: text },
		};
	}

	/** `compaction`'s preserveData with `variant` stored beside its archive, which stays as it is. */
	function withVariant(compaction: CompactionEntry, variant: unknown): Record<string, unknown> {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY];
		return {
			...compaction.preserveData,
			[snapcompact.PRESERVE_KEY]: { ...(slot as object), withoutThinking: variant },
		};
	}

	// Claude stores its variant drawn in its own shape; a Claude configured to read another re-renders that variant.
	const reshapedClaude: Model = { ...claude, snapcompactShape: { variant: "8x8u-bw", frameSize: 1536 } };

	it("reads the archive a patch writes into the objects the entry already holds", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		const IN_PLACE = "IN-PLACE-ARCHIVE ";
		const before = await request(gpt);
		expect(before.images.length).toBeGreaterThan(0);
		expect((await request(deepseek)).text).not.toContain(IN_PLACE);

		// Another archive's fields written into the slot the entry holds, and that object passed back: a patch keeps an
		// object the entry already holds.
		const rendered = await renderArchive(compaction.firstKeptEntryId, IN_PLACE);
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
		for (const field of Object.keys(slot)) delete slot[field];
		Object.assign(slot, rendered.preserveData?.[snapcompact.PRESERVE_KEY]);
		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: compaction.preserveData } }]);
		expect(compaction.preserveData?.[snapcompact.PRESERVE_KEY]).toBe(slot);
		expect((await request(deepseek)).text).toContain(`reply 39: ${IN_PLACE}`);
		const after = await request(gpt);
		expect(after.images.length).toBeGreaterThan(0);
		expect(after.images).not.toEqual(before.images);
	});

	it("reads the archive an in-place update of the compaction's body writes, and one a rewrite after an in-place edit does", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, deepseek));
		/** Writes `tag`'s archive's fields into the slot the compaction holds, keeping that object. */
		const writeInto = async (tag: string) => {
			const rendered = await renderArchive(compaction.firstKeptEntryId, tag);
			return (entry: SessionEntry) => {
				if (entry.type !== "compaction") throw new Error("Expected the compaction");
				const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
				for (const field of Object.keys(slot)) delete slot[field];
				Object.assign(slot, rendered.preserveData?.[snapcompact.PRESERVE_KEY]);
			};
		};
		expect((await request()).text).not.toContain("UPDATED-");

		const UPDATED = "UPDATED-BODY ";
		sessionManager.updateEntryBody(compaction.id, await writeInto(UPDATED));
		expect((await request()).text).toContain(`reply 39: ${UPDATED}`);

		const REWRITTEN = "UPDATED-REWRITE ";
		(await writeInto(REWRITTEN))(compaction);
		await sessionManager.rewriteEntries();
		expect((await request()).text).toContain(`reply 39: ${REWRITTEN}`);
	});

	it("gives GPT the image a patch writes in place of a frame reference the store could not read", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		// A first frame of bytes no store holds, named by a reference to their blob, then written inline.
		const first = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]).toString("base64");
		const hash = new Bun.SHA256().update(Buffer.from(first, "base64")).digest("hex");
		const withFirst = (data: string) => ({
			[snapcompact.PRESERVE_KEY]: {
				...archive,
				frames: archive.frames.map((frame, index) => (index === 0 ? { ...frame, data } : frame)),
			},
		});
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: withFirst(`blob:sha256:${hash}`),
			method: "snapcompact",
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		const before = await request();
		expect(before.images.length).toBeGreaterThan(0);
		expect(before.images).not.toContain(first);

		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: withFirst(first) } }]);
		expect((await request()).images).toContain(first);
	});

	it("gives GPT the image a frame reference names once the blob it names is stored, the entry unchanged", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		// The first frame named by a reference to a blob no store holds when the summary is built.
		const bytes = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					...archive,
					frames: archive.frames.map((frame, index) =>
						index === 0 ? { ...frame, data: `blob:sha256:${hash}` } : frame,
					),
				},
			},
			method: "snapcompact",
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		const before = await request();
		expect(before.images).not.toContain(bytes.toString("base64"));

		// The bytes are stored: no patch, no entry of its own, and nothing the body revision counts.
		const entry = sessionManager.getEntry(compactionId);
		const revision = sessionManager.bodyRevision;
		sessionManager.putBlobSync(bytes);
		expect(sessionManager.getEntry(compactionId)).toBe(entry);
		expect(sessionManager.bodyRevision).toBe(revision);
		expect((await request()).images).toContain(bytes.toString("base64"));
	});

	it("gives a frames-only archive's reader the image a frame reference names once its blob is stored", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		const bytes = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		// No full source beside the frames: no shaped view can be rendered, so every reader reads the summary itself.
		const { text, textHead, ...framesOnly } = archive as snapcompact.Archive & { textHead?: string };
		void text;
		void textHead;
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					...framesOnly,
					frames: archive.frames.map((frame, index) =>
						index === 0 ? { ...frame, data: `blob:sha256:${hash}` } : frame,
					),
				},
			},
			method: "snapcompact",
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images).not.toContain(bytes.toString("base64"));

		const entry = sessionManager.getEntry(compactionId);
		const revision = sessionManager.bodyRevision;
		sessionManager.putBlobSync(bytes);
		expect(sessionManager.getEntry(compactionId)).toBe(entry);
		expect(sessionManager.bodyRevision).toBe(revision);
		expect((await request()).images).toContain(bytes.toString("base64"));
	});

	it("sends the next request of a tool loop the image a frame reference names once its blob is stored", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		const bytes = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					...archive,
					frames: archive.frames.map((frame, index) =>
						index === 0 ? { ...frame, data: `blob:sha256:${hash}` } : frame,
					),
				},
			},
			method: "snapcompact",
		});
		const { session, mock } = startSession(sessionManager, gpt);
		// The loop's first request sends no frame for the reference; its tool turn then stores the blob the reference
		// names, with no patch and nothing the body revision counts.
		const revision = sessionManager.bodyRevision;
		mock.push(() => {
			sessionManager.putBlobSync(bytes);
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }] };
		});
		await session.prompt("Continue.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sessionManager.bodyRevision).toBe(revision);
		const [first, second] = mock.calls.map(call => JSON.stringify(call.context.messages));
		expect(first).not.toContain(bytes.toString("base64"));
		expect(second).toContain(bytes.toString("base64"));
	});

	it("drops from a held summary the prompts a reset boundary puts behind it", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedRetainedPrompt(sessionManager, true);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect(await request()).toContain(RETAINED);
		const branch = sessionManager.getBranchView();
		const revision = sessionManager.bodyRevision;

		// `/clear` appends its boundary: the branch array is extended in place, and no patch is made.
		sessionManager.appendResetBoundary();
		expect(sessionManager.getBranchView()).toBe(branch);
		expect(sessionManager.bodyRevision).toBe(revision);
		expect(await request()).not.toContain(RETAINED);
	});

	it("gives GPT the image a patch writes in place of a frame reference another patch wrote that the store could not read", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = rendered.preserveData?.[snapcompact.PRESERVE_KEY] as snapcompact.Archive;
		const first = Buffer.concat([
			Buffer.from(archive.frames[0]!.data, "base64"),
			crypto.getRandomValues(new Uint8Array(64)),
		]).toString("base64");
		const hash = new Bun.SHA256().update(Buffer.from(first, "base64")).digest("hex");
		const withFirst = (data: string) => ({
			[snapcompact.PRESERVE_KEY]: {
				...archive,
				frames: archive.frames.map((frame, index) => (index === 0 ? { ...frame, data } : frame)),
			},
		});
		const compactionId = sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100, {
			details: rendered.details,
			preserveData: rendered.preserveData,
			method: "snapcompact",
		});
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);

		// A patch names the first frame by a reference to a blob no store holds: the reader, not a build, keys it first.
		await sessionManager.patchEntries([
			{ entryId: compactionId, entry: { preserveData: withFirst(`blob:sha256:${hash}`) } },
		]);
		expect((await request()).images).not.toContain(first);
		// Another writes the blob's bytes in its place.
		await sessionManager.patchEntries([{ entryId: compactionId, entry: { preserveData: withFirst(first) } }]);
		expect((await request()).images).toContain(first);
	});

	it("gives each of two compactions that hold one archive object the view of its own summary, and of what is written into it", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const FIRST = "first compaction: the deployment is paused";
		const SECOND = "second compaction: the deployment resumed";
		const compact = (summary: string, kept: string) =>
			sessionManager.appendCompaction(`Earlier work, summarized by an extension: ${summary}.`, summary, kept, 100, {
				details: rendered.details,
				preserveData: rendered.preserveData,
				method: "snapcompact",
			});
		compact(FIRST, keptId);
		const first = latestCompaction(sessionManager);
		// No variant is stored beside the archive, so both compactions keep the one object.
		const refuse = vi.spyOn(sessionManager, "patchEntries").mockRejectedValue(new Error("store refused"));
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		for (const model of [deepseek, claude, reshapedClaude]) expect((await request(model)).text).toContain(FIRST);

		// A later compaction holds the same preserveData object under a summary of its own.
		compact(SECOND, sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() }));
		expect(latestCompaction(sessionManager)).not.toBe(first);
		expect(latestCompaction(sessionManager).preserveData).toBe(first.preserveData);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const forText = await request(deepseek);
		const forClaude = await request(claude);
		const forReshaped = await request(reshapedClaude);
		for (const sent of [forText, forClaude, forReshaped]) {
			expect(sent.text).toContain(SECOND);
			expect(sent.text).not.toContain(FIRST);
		}
		// DeepSeek reads the archive's reasoning; Claude reads none.
		expect(forClaude.text).not.toContain(REASONING);
		expect(forReshaped.text).not.toContain(REASONING);

		// Another archive's fields written into the shared slot and passed back through the first compaction (a patch
		// keeps an object the entry holds): the second, which holds the same object, reads them too.
		refuse.mockRestore();
		const IN_PLACE = "IN-PLACE-ARCHIVE ";
		const other = await renderArchive(keptId, IN_PLACE);
		const slot = first.preserveData?.[snapcompact.PRESERVE_KEY] as Record<string, unknown>;
		for (const field of Object.keys(slot)) delete slot[field];
		Object.assign(slot, other.preserveData?.[snapcompact.PRESERVE_KEY]);
		await sessionManager.patchEntries([{ entryId: first.id, entry: { preserveData: first.preserveData } }]);
		const written = await request(deepseek);
		expect(written.text).toContain(SECOND);
		expect(written.text).toContain(`reply 39: ${IN_PLACE}`);
	});

	it("stores a valid no-reasoning variant in place of a malformed one beside the archive", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		// A variant with no summary, which the archive reads past: a reader renders one.
		const malformed = { ...textVariant("malformed variant"), summary: "" };
		await sessionManager.patchEntries([
			{ entryId: compaction.id, entry: { preserveData: withVariant(compaction, malformed) } },
		]);
		expect(snapcompact.getPreservedArchive(compaction.preserveData)?.withoutThinking).toBeUndefined();
		const { session } = startSession(sessionManager, gpt);
		const compact = snapcompact.compact;
		const render = vi.spyOn(snapcompact, "compact");
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		expect(sent.text).not.toContain(REASONING);
		expect(render).toHaveBeenCalledTimes(1);
		const stored = snapcompact.getPreservedArchive(latestCompaction(sessionManager).preserveData)?.withoutThinking;
		expect(stored?.summary).toContain(EXTENSION_FACT);
		expect(sent.images.length).toBeGreaterThan(0);
		expect(sent.images).toEqual(stored?.archive.frames.map(frame => frame.data) ?? []);

		// Another session reads the variant stored in its place without rendering one.
		const other = startSession(sessionManager, gpt);
		const again = requestContent(await other.session.convertMessagesToLlm(other.session.messages, undefined, claude));
		expect(again.images).toEqual(sent.images);
		expect(render).toHaveBeenCalledTimes(1);

		// Another writer repairs a malformed variant in place, in the object the entry holds, while this session renders
		// one: its repair stays.
		const repaired = SessionManager.inMemory();
		await seedArchive(repaired, { summary: EXTENSION_SUMMARY });
		const target = latestCompaction(repaired);
		render.mockClear();
		await repaired.patchEntries([
			{ entryId: target.id, entry: { preserveData: withVariant(target, { ...malformed }) } },
		]);
		const REPAIRED = "variant-only marker: repaired in place";
		render.mockImplementationOnce(async (...args) => {
			const slot = target.preserveData?.[snapcompact.PRESERVE_KEY] as { withoutThinking: object };
			Object.assign(slot.withoutThinking, textVariant(REPAIRED));
			await repaired.patchEntries([{ entryId: target.id, entry: { preserveData: target.preserveData } }]);
			return compact(...args);
		});
		const writer = startSession(repaired, gpt);
		const read = requestContent(
			await writer.session.convertMessagesToLlm(writer.session.messages, undefined, claude),
		);
		expect(read.text).not.toContain(REASONING);
		expect(render).toHaveBeenCalledTimes(1);
		const kept = snapcompact.getPreservedArchive(latestCompaction(repaired).preserveData)?.withoutThinking;
		expect(kept?.archive.text).toContain(REPAIRED);
		// The request that saw it reads the summary again and sends that variant, as the next request does.
		expect(read.text).toContain(REPAIRED);
		const next = requestContent(
			await writer.session.convertMessagesToLlm(writer.session.messages, undefined, claude),
		);
		expect(next.text).toContain(REPAIRED);
		expect(render).toHaveBeenCalledTimes(1);
	});

	it("reads a summary again only a few times while patches keep replacing its archive under the render, then as one without", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		/** A small archive that keeps reasoning, so a Claude reader renders its variant, marked `index`. */
		const replacement = (index: number) => {
			const text = `¶user: what changed?\n¶think: ${REASONING} ${index}\n¶ai: REPLACEMENT-${index}`;
			const archive: snapcompact.Archive = {
				frames: [],
				totalChars: text.length,
				truncatedChars: 0,
				text,
				textHead: text,
			};
			return { [snapcompact.PRESERVE_KEY]: archive };
		};
		const compact = snapcompact.compact;
		let renders = 0;
		// Renders 1-6 each see another archive put in place, render 7 sees it removed, and none after.
		vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
			renders++;
			const preserveData = renders <= 6 ? replacement(renders) : renders === 7 ? {} : undefined;
			if (preserveData) await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData } }]);
			return compact(...args);
		});
		const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
		// The first read and four more; then it reads as a summary no archive backs, not as the view it just found stale.
		expect(renders).toBe(5);
		expect(sent.text).toContain(EXTENSION_FACT);
		expect(sent.text).not.toContain(REASONING);
		expect(sent.text).not.toContain("REPLACEMENT-");
		expect(sent.images).toEqual([]);
	});

	/** A full collection once the current job ends, so the weak references made in it keep none of their targets. */
	async function collectGarbage(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		Bun.gc(true);
	}

	/** Weak references to the archive slot `compaction` holds now and to that archive's key. */
	function weakRefsToArchive(compaction: CompactionEntry): { slot: WeakRef<object>; key: WeakRef<object> } {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY];
		const key = compactionArchiveKey(compaction);
		if (typeof slot !== "object" || slot === null || !key) throw new Error("Expected an archive slot and its key");
		return { slot: new WeakRef(slot), key: new WeakRef(key) };
	}

	/** A weak reference to the no-reasoning variant stored beside `compaction`'s archive. */
	function weakRefToStoredVariant(compaction: CompactionEntry): WeakRef<object> {
		const slot = compaction.preserveData?.[snapcompact.PRESERVE_KEY] as { withoutThinking?: unknown } | undefined;
		const variant = slot?.withoutThinking;
		if (typeof variant !== "object" || variant === null) throw new Error("Expected a stored variant");
		return new WeakRef(variant);
	}

	/** A newer compaction, kept from a turn appended now, that the session's context is built from again. */
	function compactAgain(sessionManager: SessionManager, session: AgentSession): void {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Later work.", keptId, 100);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
	}

	it("keeps none of an archive a patch removes alive, nor its key once a newer compaction follows", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		const compaction = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(compaction);

		await sessionManager.patchEntries([{ entryId: compaction.id, entry: { preserveData: {} } }]);
		expect((await request()).images).toEqual([]);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(archive.slot.deref()).toBeUndefined();

		// The summary built with the archive gives way to a newer one: nothing derived from the removed archive is kept
		// for the compaction that held it.
		compactAgain(sessionManager, session);
		expect((await request()).text).toContain(EXTENSION_FACT);
		const laterControl = weakRefToUnattached();
		await collectGarbage();
		expect(laterControl.deref()).toBeUndefined();
		expect(archive.key.deref()).toBeUndefined();
	});

	it("keeps none of an older compaction's archive alive once its body goes to the cold store", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-cold"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async () => requestContent(await session.convertMessagesToLlm(session.messages, undefined, gpt));
		expect((await request()).images.length).toBeGreaterThan(0);
		const archive = weakRefsToArchive(older);
		const inline = (slot: unknown) =>
			(slot as snapcompact.Archive).frames.every(frame => !frame.data.startsWith("blob:"));
		expect(inline(older.preserveData?.[snapcompact.PRESERVE_KEY])).toBe(true);

		// The newer compaction's cut lies past the older one, whose body the context build sends to the cold store.
		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		expect((await request()).text).toContain(EXTENSION_FACT);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(archive.slot.deref()).toBeUndefined();
		// Read back from the store, its frames name blobs in place of their data: the same archive, under the same key.
		expect(inline(older.preserveData?.[snapcompact.PRESERVE_KEY])).toBe(false);
		expect(compactionArchiveKey(older)).toBe(archive.key.deref());
	});

	it("keeps none of the variant Claude stored beside an archive alive once its compaction's body goes cold", async () => {
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "retention-variant"));
		await seedArchive(sessionManager, { summary: EXTENSION_SUMMARY });
		await sessionManager.ensureOnDisk();
		const older = latestCompaction(sessionManager);
		const { session } = startSession(sessionManager, gpt);
		const request = async (model: Model) =>
			requestContent(await session.convertMessagesToLlm(session.messages, undefined, model));
		// The first request renders the variant and stores it; the second reads it as the session's own; the Claude that
		// reads another shape re-renders it and keeps that re-render for its local counts.
		expect((await request(claude)).images.length).toBeGreaterThan(0);
		expect((await request(claude)).text).not.toContain(REASONING);
		expect((await request(reshapedClaude)).text).not.toContain(REASONING);
		const variant = weakRefToStoredVariant(older);

		compactAgain(sessionManager, session);
		expect(Object.getOwnPropertyDescriptor(older, "preserveData")?.get).toBeDefined();
		for (const model of [claude, reshapedClaude]) expect((await request(model)).text).toContain(EXTENSION_FACT);
		const control = weakRefToUnattached();
		await collectGarbage();
		expect(control.deref()).toBeUndefined();
		expect(variant.deref()).toBeUndefined();
	});

	it("keeps the retained prompts it read through a per-turn prune of tool output", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedRetainedPrompt(sessionManager, true);
		// A tool turn after the compaction whose result the per-turn pass drops as useless.
		sessionManager.appendMessage(
			assistant(gpt, [{ type: "toolCall", id: "call-big", name: "grep", arguments: { pattern: "TODO" } }]),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-big",
			toolName: "grep",
			content: [{ type: "text", text: "match line\n".repeat(20000) }],
			isError: false,
			useless: true,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Nothing relevant found; moving on." }]));
		const settings = Settings.isolated({ "compaction.enabled": false, "compaction.dropUseless": true });
		const { session } = startSession(sessionManager, gpt, { settings });
		const request = async (model: Model) =>
			JSON.stringify(await session.convertMessagesToLlm(session.messages, undefined, model));
		for (const reader of [gpt, deepseek, claude]) expect(await request(reader)).toContain(RETAINED);

		// A turn ends: the per-turn pass prunes the useless result.
		const bodyRevision = sessionManager.bodyRevision;
		const promptRevision = sessionManager.promptRevision;
		const said = assistant(gpt, [{ type: "text", text: "Continuing." }]);
		session.agent.emitExternalEvent({ type: "message_end", message: said });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [said] });
		await session.waitForIdle();
		expect(sessionManager.bodyRevision).toBeGreaterThan(bodyRevision);
		expect(sessionManager.promptRevision).toBe(promptRevision);
		const branch = sessionManager.getBranchView();
		const spanReads = [vi.spyOn(branch, "findIndex"), vi.spyOn(branch, "reduce")];
		for (const reader of [gpt, deepseek, claude]) expect(await request(reader)).toContain(RETAINED);
		for (const reads of spanReads) expect(reads).not.toHaveBeenCalled();
	});
});
