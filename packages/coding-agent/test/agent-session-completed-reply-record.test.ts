/**
 * A compaction's resume record folds each entry before its cut as the session
 * file's line holds it, so a resume that starts from the record reads the same
 * state as a full read of the file. The recovery checks that run after every
 * turn classified a completed reply as well, and classification wrote an
 * `errorId` onto the reply after its entry had been stored: the record then
 * folded a reply that the file does not hold. The primary model's requests run
 * the real `anthropic-messages` provider; only its HTTP client is replaced, so
 * no request leaves the process.
 */
import { describe, expect, it } from "bun:test";
import {
	type MemoryTranscriptState,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import type { RawFileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { answer, FRESH_TEXT, useKeptTurnSessions } from "./helpers/kept-turn-session";

/** The records the session file of `sessionManager` stores, each as its line holds it. */
async function storedRecords(sessionManager: SessionManager): Promise<RawFileEntry[]> {
	await sessionManager.flush();
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("Expected the session to persist a file");
	return Bun.JSONL.parse(await Bun.file(sessionFile).text()) as RawFileEntry[];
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
		const { journal } = decodeReducerState(
			compaction.resume.reducers,
			memoryTranscriptReducer.id,
		) as MemoryTranscriptState;
		const folded = journal.flatMap(entry => (entry.type === "message" ? [entry] : []));
		expect(folded.find(entry => entry.message.role === "assistant")?.message).toMatchObject({ stopReason: "stop" });
		expect(folded).toEqual(folded.map(entry => storedMessages.get(entry.id)!));
	});
});
