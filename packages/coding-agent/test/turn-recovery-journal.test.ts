import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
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
	const journal = new RecoveryJournal({
		sessionManager,
		appendSessionMessage: message => {
			sessionManager.appendMessage(message);
		},
	});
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
});
