/**
 * A compaction's resume record folds each entry before its cut as the session
 * file's line holds it, so a resume that starts from the record reads the same
 * state as a full read of the file. The primary model's requests run the real
 * `anthropic-messages` provider; only its HTTP client is replaced, so no
 * request leaves the process.
 */
import { describe, expect, it, vi } from "bun:test";
import {
	type MemoryTranscriptState,
	memoryTranscriptReducer,
	memoryTranscriptBodyDigest,
	readMemoryTranscript,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { RawFileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	addStoredLineTerm,
	hashedStoredLine,
	storedLineHash,
	storedLineTerm,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { decodeReducerState, fullReadSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { answer, FRESH_TEXT, useKeptTurnSessions } from "./helpers/kept-turn-session";

/** The records the session file of `sessionManager` stores, each as its line holds it. */
async function storedRecords(sessionManager: SessionManager): Promise<RawFileEntry[]> {
	await sessionManager.flush();
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("Expected the session to persist a file");
	return Bun.JSONL.parse(await Bun.file(sessionFile).text()) as RawFileEntry[];
}

/** The proof of the stored lines of `bytes` from byte `from` to byte `to`, as a record seals it. */
function proofOf(bytes: Uint8Array, from: number, to: number): number {
	let proof = 0;
	for (let start = 0; start < to;) {
		const newline = bytes.indexOf(0x0a, start);
		const end = newline === -1 ? bytes.length : newline + 1;
		if (start >= from) {
			const hash = storedLineHash(hashedStoredLine(start, end - start, bytes.subarray(start, end - 1)))!;
			proof = addStoredLineTerm(proof, storedLineTerm(start, end - start, hash));
		}
		start = end;
	}
	return proof;
}

describe("a completed reply before a compaction's cut", () => {
	const sessions = useKeptTurnSessions();

	// Regression: the record folded the reply with `errorId: 0`, which its
	// stored line does not hold, so a resume from the record and a full read
	// of the file read different memory transcripts.
	it("is folded into the compaction's resume record as the session file stores it", async () => {
		// The earlier answer is long and the kept-recent budget small, so the cut
		// falls on the later prompt and the earlier reply lies before it.
		sessions.answers = [{ stream: answer("An earlier answer. ".repeat(1_500)) }, { stream: answer(FRESH_TEXT) }];
		const sessionManager = sessions.createSessionManager();
		// Unrelated, non-carried bytes make this a real admitted partial open without changing the provider prompt.
		registerCarryRule("test.completed-reply-record.padding", "none");
		for (let index = 0; index < 4; index++) {
			sessionManager.appendCustomEntry("test.completed-reply-record.padding", { payload: "x".repeat(400_000) });
		}
		const session = await sessions.startSession(sessionManager, {
			settings: { "compaction.keepRecentTokens": 2_000 },
			compactionSummary: "The earlier question was answered.",
		});
		await session.prompt("An earlier question");
		await session.waitForIdle();
		// The file as the settled turn left it, before anything else can write the entries again.
		const storedMessages = new Map(
			(await storedRecords(sessionManager)).flatMap(record =>
				record.type === "message" ? [[record.id, record] as const] : [],
			),
		);
		await session.prompt("A later question");
		await session.waitForIdle();
		await session.compact();

		const compaction = (await storedRecords(sessionManager)).findLast(record => record.type === "compaction");
		if (compaction?.type !== "compaction" || !compaction.resume) {
			throw new Error("Expected the compaction to store its resume record");
		}
		const state = decodeReducerState(compaction.resume.reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
		const storedEarlier = [...storedMessages.values()].find(entry => entry.message.role === "assistant");
		if (!storedEarlier || typeof storedEarlier.id !== "string" || storedEarlier.message.role !== "assistant") {
			throw new Error("Expected the independently persisted earlier assistant reply");
		}
		const earlierId = storedEarlier.id;
		const earlier = storedEarlier as SessionEntry;
		expect(storedEarlier.message).toMatchObject({ stopReason: "stop" });
		// The record holds no message body: the reply is where a recall's stream starts, held by its stored line and
		// the proof of the stored lines from it to the cut, against which the stream checks each line it reads.
		const item = state.items[earlierId];
		if (!item?.line) throw new Error("Expected the record to hold the earlier reply's stored line");
		const bytes = await Bun.file(sessionManager.getSessionFile()!).bytes();
		expect(item.proof).toBe(proofOf(bytes, item.line.start, state.proofEnd!));
		// This is the original wrong live-only value: the canonical contract must not erase the control.
		const transient = { ...earlier, message: { ...storedEarlier.message, errorId: 0 } } as SessionEntry;
		expect(memoryTranscriptBodyDigest(transient)).not.toBe(memoryTranscriptBodyDigest(earlier));
		const stored = await storedRecords(sessionManager);
		// The title slot line has no id.
		const earlierAt = stored.findIndex(entry => "id" in entry && entry.id === earlierId);
		const cutAt = stored.findIndex(entry => "id" in entry && entry.id === compaction.resume!.cutEntryId);
		expect(earlierAt).toBeGreaterThanOrEqual(0);
		expect(cutAt).toBeGreaterThanOrEqual(0);
		expect(earlierAt).toBeLessThan(cutAt);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a stored transcript");
		await session.dispose();

		const partialStorage = new FileSessionStorage();
		const partial = await SessionManager.open(file, undefined, partialStorage, { suppressBreadcrumb: true });
		const full = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
		await full.loadHistory();
		expect(partial.isHistoryLoaded()).toBe(false);
		const warn = vi.spyOn(logger, "warn");
		const chunks = vi.spyOn(partialStorage, "readChunks");
		try {
			const query = { recallTurns: 2 };
			const expected = fullReadSessionReducer(
				memoryTranscriptReducer,
				full.getEntries(),
				full.getBranch(),
				Date.now(),
				query,
			);
			const answer = await readMemoryTranscript(partial, query, undefined, "caller");
			expect(answer.recallMessages).toEqual(expected.recallMessages);
			expect(answer.recallMessages).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					content: expect.stringContaining("An earlier answer."),
				}),
			);
			// It streams the stored lines from the reply's turn on, never the file from its first byte.
			expect(chunks.mock.calls.length).toBeGreaterThan(0);
			expect(chunks.mock.calls.filter(([, from]) => (from ?? 0) === 0)).toEqual([]);
			expect(
				warn.mock.calls.filter(([, detail]) => isRecord(detail) && detail.reducer === memoryTranscriptReducer.id),
			).toEqual([]);
			expect(partial.isHistoryLoaded()).toBe(false);
		} finally {
			warn.mockRestore();
			chunks.mockRestore();
			await partial.close();
			await full.close();
		}
	});
});
