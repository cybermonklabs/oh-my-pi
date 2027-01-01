import { describe, expect, it } from "bun:test";
import {
	createSessionDateCwdReminderJournal,
	DATE_CWD_REMINDER_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

function placement(turn: string) {
	return { conversation: "c1", turn, reminder: `reminder for ${turn}`, placement: "prefix" as const };
}

function user(session: SessionManager, text: string, timestamp = Date.now()): string {
	return session.appendMessage({ role: "user", content: text, timestamp });
}

/** The journal as it reads without the manager's index: a walk of the whole branch. */
function walkingJournal(session: SessionManager) {
	return createSessionDateCwdReminderJournal({
		getBranchView: () => session.getBranchView(),
		appendCustomEntry: (customType, data) => session.appendCustomEntry(customType, data),
		getSessionId: () => session.getSessionId(),
		getLeafId: () => session.getLeafId(),
		getEntry: id => session.getEntry(id),
	});
}

function expectSameLoad(session: SessionManager, expectedTurns: string[]): void {
	const indexed = createSessionDateCwdReminderJournal(session).load();
	expect(indexed).toEqual(walkingJournal(session).load());
	expect(indexed.map(found => found.turn)).toEqual(expectedTurns);
}

describe("date/cwd reminder records index", () => {
	it("loads the records on the branch after its newest reset, in branch order", () => {
		const session = SessionManager.inMemory();
		expectSameLoad(session, []);
		user(session, "one");
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t1"));
		const fork = user(session, "two");
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t2"));
		// Not a placement: the journal passes over it.
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, { turn: "broken" });
		const tip = user(session, "three");
		expectSameLoad(session, ["t1", "t2"]);
		// Another branch from "two": t2 is not on it.
		session.branch(fork);
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t3"));
		expectSameLoad(session, ["t1", "t3"]);
		session.branch(tip);
		expectSameLoad(session, ["t1", "t2"]);
		session.appendResetBoundary();
		expectSameLoad(session, []);
		const after = session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t4"));
		expectSameLoad(session, ["t4"]);
		// A change in place that makes the record another entry, and one that names no entry.
		session.updateEntryBody(after, entry => {
			if (entry.type === "custom") entry.customType = "other-record";
		});
		expectSameLoad(session, []);
		const other = session.getEntry(after);
		if (other?.type === "custom") Object.assign(other, { customType: DATE_CWD_REMINDER_CUSTOM_TYPE });
		session.notifyBodyMutated();
		expectSameLoad(session, ["t4"]);
	});

	it("loads a record an entry became in place, in branch order", () => {
		const session = SessionManager.inMemory();
		user(session, "one");
		const early = session.appendCustomEntry("other-record", placement("t1"));
		user(session, "two");
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t2"));
		expectSameLoad(session, ["t2"]);
		// A change that names the entry: the index hears of it after the later record.
		session.updateEntryBody(early, entry => {
			if (entry.type === "custom") entry.customType = DATE_CWD_REMINDER_CUSTOM_TYPE;
		});
		expectSameLoad(session, ["t1", "t2"]);
	});

	it("loads the records of a session read back from its file", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		user(session, "one");
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t1"));
		user(session, "two");
		session.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, placement("t2"));
		// A session is written once it holds a reply.
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-responses",
			provider: "p",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		const reopened = await SessionManager.open(file, "/sessions", storage);
		try {
			expectSameLoad(reopened, ["t1", "t2"]);
		} finally {
			await reopened.close();
		}
	});
});
