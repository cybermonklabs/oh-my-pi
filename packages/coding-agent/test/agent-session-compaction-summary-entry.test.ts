// A compaction summary finds its snapcompact archive by the compaction entry it was made from, in the journal that
// holds that entry: two compactions can share text and time, and a copy of a journal (a fork) holds its entries under
// the same ids and can rewrite them. A summary whose compaction is unknown gives a reader that refuses quoted reasoning
// (Claude, `reasoning_extraction`) its text without reasoning and no archive blocks, which may hold some.
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getLeftOutTurns, isReplyLeftOut } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type CompactionEntry,
	CURRENT_SESSION_VERSION,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useAgentDir } from "./helpers/settings-test-state";
import * as harness from "./helpers/t-agent-session-7";

const REASONING = "PRIVATE-REASONING";
// An extension may write its own summary over an archive, without the `¶think:` legend, while the archive's kept
// source still carries GPT's reasoning.
const EXTENSION_FACT = "deployment is paused";
const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;
const gpt = getBundledModel("openai", "gpt-5.4")!;
const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
const deepseek = getBundledModel("fireworks", "deepseek-v4-flash")!; // No image input.

function assistant(model: Model, content: AssistantMessage["content"]): AssistantMessage {
	return { ...createAssistantMessage(""), api: model.api, provider: model.provider, model: model.id, content };
}

/** Archived turns long enough to image the middle even without their reasoning. */
function archivedTurns(): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		assistant(gpt, [
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${filler}` },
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

describe("a compaction summary's archive, found by its entry", () => {
	let cleanup: AsyncDisposableStack;
	let tempDir: string;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		tempDir = harness.harnessDir().path();
		useAgentDir(cleanup, path.join(tempDir, "agent"));
	});
	afterEach(async () => {
		try {
			vi.restoreAllMocks();
			await harness.disposeTestSessions();
		} finally {
			await cleanup.disposeAsync();
		}
	});

	/** An archive of {@link archivedTurns} rendered under GPT, reasoning included, that keeps `keptId` on. */
	async function renderArchive(keptId: string): Promise<snapcompact.CompactionResult> {
		const rendered = await snapcompact.compact(
			{
				firstKeptEntryId: keptId,
				messagesToSummarize: archivedTurns(),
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

	/** Appends an archive rendered under GPT (reasoning included) and a kept reply; `summary` replaces the archive's
	 *  own, as an extension may. */
	async function seedArchive(sessionManager: SessionManager, summary?: string): Promise<snapcompact.CompactionResult> {
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		const rendered = await renderArchive(keptId);
		const archive = summary === undefined ? rendered : { ...rendered, summary };
		sessionManager.appendCompaction(archive.summary, archive.shortSummary, keptId, archive.tokensBefore, {
			details: archive.details,
			preserveData: archive.preserveData,
			method: "snapcompact",
		});
		sessionManager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
		return archive;
	}

	/** A session on `model` whose requests the returned mock answers, stamped as `replyAs` when given ("mock" else). */
	function startSession(
		sessionManager: SessionManager,
		model: Model,
		{ replyAs, settings }: { replyAs?: Model; settings?: Record<string, unknown> } = {},
	): harness.TestSession {
		const registry = harness.createTestRegistry();
		for (const provider of ["openai", "fireworks"]) registry.authStorage.keys.setRuntime(provider, "test-key");
		const mock = {
			handler: { content: ["ok"] },
			...(replyAs ? { id: replyAs.id, provider: replyAs.provider } : {}),
		};
		return harness.createTestSession({ model, sessionManager, registry, mock, settings, agent: { convertToLlm } });
	}

	// Compactions written in the same millisecond with the same text: the reader goes by the summary's own entry.
	const SAME_MILLISECOND = new Date("2026-12-25T00:00:00.000Z");

	it("gives a summary its own compaction's archive only, not an older one's with the same text and time", async () => {
		setSystemTime(SAME_MILLISECOND);
		try {
			const sessionManager = SessionManager.inMemory();
			await seedArchive(sessionManager, EXTENSION_SUMMARY);
			const keptId = sessionManager.appendMessage({ role: "user", content: "Later turn.", timestamp: Date.now() });
			sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
			const [older, newer] = sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(newer!.timestamp).toBe(older!.timestamp);
			const { session } = startSession(sessionManager, gpt);

			const sent = requestContent(await session.convertMessagesToLlm(session.messages, undefined, claude));
			expect(sent.text).toContain(EXTENSION_FACT);
			expect(sent.images).toEqual([]);
		} finally {
			setSystemTime();
		}
	});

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
		const original = await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(other, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
		const { session, mock } = startSession(sessionManager, gpt, { settings: { "compaction.keepRecentTokens": 1 } });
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

	/** Weak references to the manager's loaded branch, its first entry, and the body of the message entry `keptId`. */
	function weakRefsToLoadedBranch(
		sessionManager: SessionManager,
		keptId: string,
	): { branch: WeakRef<object>; first: WeakRef<object>; keptBody: WeakRef<object> } {
		const branch = sessionManager.getLoadedBranch();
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
		await seedArchive(sessionManager, EXTENSION_SUMMARY);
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
});
