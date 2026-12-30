/**
 * A run's end reads where the stored branch ends once the run's own messages are stored (`AgentSession`
 * `#appendEndFailure` compares it before it writes the run's failed turn). That read throws on a session read from its
 * newest compaction on once its resume record no longer holds, and on a storage failure (`SessionManager.readReducer`
 * raises, and `storedLastMessage` reads through the reducer whenever `isHistoryLoaded()` is false). The end of a run
 * with no failed turn never awaits it.
 *
 * When the read throws for the whole prompt, the end leaves the run's failed turn unwritten, since nothing then says
 * where it would land, and names it to the user in a notice; the read does not reject, so the end settles (bun fails a
 * row on a rejection no handler takes). The control is the same run with the reads answered.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import {
	MESSAGE_START_FRAME,
	OVERLOADED_FRAME,
	type PrimaryAnswer,
	useKeptTurnSessions,
} from "./helpers/kept-turn-session";

/** What the refused read of the stored branch says. */
const READ_REFUSED = "The stored branch could not be read";

/** The text of `error`. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Makes `sessionManager` refuse each read of the stored branch's end while `armed()` holds, as a session read from its
 * newest compaction on refuses it once its records no longer hold: it reports its history unloaded, and its reducer
 * read of the last message throws. Other reducer reads answer as they do. The count is of refused reads.
 */
function refuseBranchEndReads(sessionManager: SessionManager, armed: () => boolean): { throws: number } {
	const isHistoryLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
	const readReducer = sessionManager.readReducer.bind(sessionManager);
	const refused = { throws: 0 };
	vi.spyOn(sessionManager, "isHistoryLoaded").mockImplementation(() => (armed() ? false : isHistoryLoaded()));
	vi.spyOn(sessionManager, "readReducer").mockImplementation((...args: Parameters<typeof readReducer>) => {
		if (!armed() || args[0] !== lastMessageReducer) return readReducer(...args);
		refused.throws++;
		throw new Error(READ_REFUSED);
	});
	return refused;
}

/** Lets `turns` turns of the event loop go by: reactions queued until then run, and a rejection left is reported. */
async function settleTurns(turns = 5): Promise<void> {
	for (let turn = 0; turn < turns; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

describe("a run's end whose read of the stored branch throws", () => {
	const sessions = useKeptTurnSessions();

	/** One prompt on a new session whose primary answers `answers`, with the branch-end reads refused if `refused`. */
	async function run(refused: boolean, answers: PrimaryAnswer[], settings?: Record<string, unknown>) {
		const sessionManager = sessions.createSessionManager();
		sessions.answers = answers;
		const session: AgentSession = await sessions.startSession(sessionManager, { settings });
		const notices: Extract<AgentSessionEvent, { type: "notice" }>[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event);
		});
		let armed = false;
		const reads = refuseBranchEndReads(sessionManager, () => armed);
		const outcome: string[] = [];
		armed = refused;
		try {
			await session.prompt("Answer").then(
				() => outcome.push("prompt done"),
				error => outcome.push(`prompt threw: ${messageOf(error)}`),
			);
			await session.waitForIdle();
			outcome.push("idle");
			// Still refused while the end's reactions run: the read of the branch end lands on the persistence tail.
			await settleTurns();
		} finally {
			armed = false;
		}
		const storedFailures = sessionManager
			.getEntries()
			.filter(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
			);
		return { session, notices, reads, outcome, storedFailures };
	}

	it.each([{ refused: true }, { refused: false }])(
		"a failed turn the end cannot place is not written, and a notice names it (refused: $refused)",
		async ({ refused }) => {
			const result = await run(refused, [{ stream: MESSAGE_START_FRAME + OVERLOADED_FRAME }], {
				"retry.enabled": false,
			});
			const failed = sessions.drawnTurns(result.session).find(turn => turn.stopReason === "error");
			if (!failed) throw new Error("UNKNOWN: the run left no failed turn");
			expect(result.outcome.at(-1)).toBe("idle");
			const warned = result.notices
				.filter(notice => notice.source === "retry")
				.map(({ level, message }) => ({ level, message }));
			if (refused) {
				expect(result.reads.throws).toBeGreaterThan(0);
				expect(result.storedFailures).toEqual([]);
				expect(warned).toEqual([
					{
						level: "warning",
						message: `The run ended, but the session could not read the end of its saved conversation (${READ_REFUSED}). So it did not save the failed turn (${failed.errorMessage || "no error text"}).`,
					},
				]);
			} else {
				expect(result.reads.throws).toBe(0);
				expect(result.storedFailures).toHaveLength(1);
				expect(warned).toEqual([]);
			}
		},
	);
});
