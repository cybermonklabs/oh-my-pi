import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type JournalGuard, journalPlace, RecoveryJournal } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

/** A failed turn with no content, as a provider error leaves it. */
function failedTurn(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	} as never;
}

/** A session holding one input, and the journal that writes to it. */
function journalOnInput(): { sessionManager: SessionManager; journal: RecoveryJournal } {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "First task.", timestamp: Date.now() });
	const journal = new RecoveryJournal(
		{
			appendSessionMessage: message => {
				sessionManager.appendMessage(message);
			},
			withBashBranchTransition: operation => operation(),
		},
		sessionManager,
	);
	return { sessionManager, journal };
}

/** The failure text of each failed turn on the stored branch, in order. */
function storedFailures(sessionManager: SessionManager): (string | undefined)[] {
	const failures: (string | undefined)[] = [];
	for (const entry of sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "assistant") failures.push(entry.message.errorMessage);
	}
	return failures;
}

/** Each row on the stored branch, in order: a message by its role, any other entry by its type. */
function storedRows(sessionManager: SessionManager): string[] {
	return sessionManager.getBranch().map(entry => (entry.type === "message" ? entry.message.role : entry.type));
}

/** A hidden message as recovery writes one: the empty-stop retry's reminder. */
function hiddenReminder(): Message {
	return {
		role: "developer",
		content: [{ type: "text", text: "Reminder." }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}

/** A custom message as recovery sends one: a hidden redirect or reminder. */
function hiddenCustomMessage(text: string): CustomMessage {
	return {
		role: "custom",
		customType: "test.recovery",
		content: text,
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	};
}

/** A failed turn's entry from another session, as a recovery compaction's restore copies one. */
function failedTurnEntry(): SessionEntry {
	const other = SessionManager.inMemory();
	other.appendMessage(failedTurn("Restored error"));
	return other.getBranch().at(-1)!;
}

/** A write of a row the journal checks against its guard, and the row it stores. */
type RowWrite = [write: string, row: string, append: (journal: RecoveryJournal, guard: JournalGuard) => boolean];

const ROW_WRITES: RowWrite[] = [
	["appendTurn", "assistant", (journal, guard) => journal.appendTurn(guard, failedTurn("Old error"))],
	["appendMessage", "developer", (journal, guard) => journal.appendMessage(guard, hiddenReminder())],
	["appendEntryCopies", "assistant", (journal, guard) => journal.appendEntryCopies(guard, [failedTurnEntry()])],
	[
		"appendCustomMessage",
		"custom_message",
		(journal, guard) => journal.appendCustomMessage(guard, hiddenCustomMessage("Redirect.")),
	],
	[
		"appendCustomMessageEntry",
		"custom_message",
		(journal, guard) => journal.appendCustomMessageEntry(guard, hiddenCustomMessage("Continue.")),
	],
];

describe("RecoveryJournal", () => {
	it("appends a row only while its writer still owns the decision", () => {
		const { sessionManager, journal } = journalOnInput();
		let owns = false;
		const guard: JournalGuard = { owns: () => owns, place: journal.here() };
		expect(journal.appendTurn(guard, failedTurn("written after the decision was lost"))).toBe(false);
		owns = true;
		expect(journal.appendTurn(guard, failedTurn("written by the owner"))).toBe(true);
		expect(storedFailures(sessionManager)).toEqual(["written by the owner"]);
	});

	it("appends a row only while the stored branch ends at the decision's place", () => {
		const { sessionManager, journal } = journalOnInput();
		const guard: JournalGuard = { owns: () => true, place: journal.here() };
		sessionManager.appendMessage({ role: "user", content: "Newer input.", timestamp: Date.now() });
		expect(journal.appendTurn(guard, failedTurn("written after the newer input"))).toBe(false);
		expect(storedFailures(sessionManager)).toEqual([]);
	});

	it("checks each row of a write against the place its own earlier rows left", () => {
		const { sessionManager, journal } = journalOnInput();
		const guard: JournalGuard = { owns: () => true, place: journal.here() };
		expect(journal.appendTurn(guard, failedTurn("the failed attempt"))).toBe(true);
		expect(journal.appendTurn(guard, failedTurn("the record after it"))).toBe(true);
		sessionManager.appendMessage({ role: "user", content: "Newer input.", timestamp: Date.now() });
		expect(journal.appendTurn(guard, failedTurn("written after the newer input"))).toBe(false);
		expect(storedFailures(sessionManager)).toEqual(["the failed attempt", "the record after it"]);
	});

	it("appends again where the place began once the decision's own row is taken out", () => {
		const { sessionManager, journal } = journalOnInput();
		const input = journal.branchEnd();
		const guard: JournalGuard = { owns: () => true, place: journal.here() };
		expect(journal.appendTurn(guard, failedTurn("the failed turn"))).toBe(true);
		// The decision's own recovery takes its row out: the branch ends at the input once more.
		sessionManager.branch(input!);
		expect(journal.appendTurn(guard, failedTurn("the failed turn, written again"))).toBe(true);
		sessionManager.appendMessage({ role: "user", content: "Newer input.", timestamp: Date.now() });
		expect(journal.appendTurn(guard, failedTurn("written after the newer input"))).toBe(false);
		expect(storedFailures(sessionManager)).toEqual(["the failed turn, written again"]);
	});

	it("appends nothing while the decision's place is still being read", async () => {
		const { sessionManager, journal } = journalOnInput();
		const read = Promise.withResolvers<string | undefined>();
		const guard: JournalGuard = { owns: () => true, place: journalPlace(read.promise) };
		expect(journal.appendTurn(guard, failedTurn("written before the place was read"))).toBe(false);
		read.resolve(journal.branchEnd());
		await journal.settle(guard.place);
		expect(journal.appendTurn(guard, failedTurn("written at the place"))).toBe(true);
		expect(storedFailures(sessionManager)).toEqual(["written at the place"]);
	});

	// A row the guard admits is on the branch when its write returns: nothing is awaited between the check and the
	// append, so no write queued meanwhile (a newer turn's input) goes ahead of it and makes it that turn's outcome.
	it.each(ROW_WRITES)(
		"stores the row of %s in the step its guard admits it, before a newer input queued then",
		async (_write, row, append) => {
			const { sessionManager, journal } = journalOnInput();
			const guard: JournalGuard = { owns: () => true, place: journal.here() };
			const input = Promise.withResolvers<void>();
			queueMicrotask(() => {
				sessionManager.appendMessage({ role: "user", content: "New prompt.", timestamp: Date.now() });
				input.resolve();
			});
			const admitted = append(journal, guard);
			const atReturn = storedRows(sessionManager);
			await input.promise;
			expect({ admitted, atReturn, after: storedRows(sessionManager) }).toEqual({
				admitted: true,
				atReturn: ["user", row],
				after: ["user", row, "user"],
			});
		},
	);

	it("moves the branch's leaf only for a writer that still owns the decision", () => {
		const { sessionManager, journal } = journalOnInput();
		const input = journal.branchEnd()!;
		expect(journal.appendTurn({ owns: () => true, place: journal.here() }, failedTurn("the failed turn"))).toBe(true);
		expect(journal.moveLeaf({ owns: () => false, place: journal.here() }, input, true)).toBe(false);
		expect(storedRows(sessionManager)).toEqual(["user", "assistant"]);
		expect(journal.moveLeaf({ owns: () => true, place: journal.here() }, input, true)).toBe(true);
		expect(storedRows(sessionManager)).toEqual(["user"]);
		expect(journal.moveLeaf({ owns: () => true, place: journal.here() }, null, true)).toBe(true);
		expect(storedRows(sessionManager)).toEqual([]);
	});

	// A leaf move takes out the rows its decision read, the branch ending at the decision's place. A newer turn's input
	// stored past that place since is no row of the decision's: it is copied back after the move, or nothing moves.
	const PAST_PLACE = [
		["keeps", true, ["user", "user"]],
		["refuses", false, ["user", "assistant", "user"]],
	] as const;
	it.each(PAST_PLACE)("%s a newer input stored past the decision's place", (_name, keepLater, rows) => {
		const { sessionManager, journal } = journalOnInput();
		const input = journal.branchEnd()!;
		expect(journal.appendTurn({ owns: () => true, place: journal.here() }, failedTurn("the failed turn"))).toBe(true);
		// The decision read the branch ending at the failed turn; the newer input is stored after that read.
		const decided: JournalGuard = { owns: () => true, place: journal.here() };
		sessionManager.appendMessage({ role: "user", content: "New prompt.", timestamp: Date.now() });
		expect(journal.moveLeaf(decided, input, keepLater)).toBe(keepLater);
		expect(storedRows(sessionManager)).toEqual([...rows]);
		const last = sessionManager.getBranch().at(-1);
		const content = last?.type === "message" && last.message.role === "user" ? last.message.content : undefined;
		expect(content).toBe("New prompt.");
	});
});
