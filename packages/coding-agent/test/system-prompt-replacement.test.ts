import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SYSTEM_PROMPT_REPLACED_ENTRY_TYPE,
	type SystemPromptReplacement,
	SystemPromptReplacementReader,
} from "@oh-my-pi/pi-coding-agent/session/system-prompt-replacement";

function user(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

function toolResult(session: SessionManager, id: string): string {
	return session.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: `output of ${id}` }],
		isError: false,
		timestamp: Date.now(),
	});
}

function record(session: SessionManager, data: { at?: number; promptHash: string | null }): string {
	return session.appendCustomEntry(SYSTEM_PROMPT_REPLACED_ENTRY_TYPE, data);
}

/**
 * A reader kept across the steps of a test, checked at each step against the expected record and against a new
 * reader, which reads the whole branch.
 */
function keptReader(session: SessionManager) {
	const reader = new SystemPromptReplacementReader();
	return (expected: SystemPromptReplacement | undefined) => {
		expect(reader.read(session)).toEqual(expected);
		expect(new SystemPromptReplacementReader().read(session)).toEqual(expected);
	};
}

describe("SystemPromptReplacementReader", () => {
	it("reads the records appended after its last read, and none from before a reset", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		user(session, "first");
		expectRead(undefined);
		record(session, { at: 1, promptHash: "a" });
		expectRead({ at: 1, promptHash: "a" });
		user(session, "second");
		expectRead({ at: 1, promptHash: "a" });
		record(session, { at: 1, promptHash: null });
		expectRead({ at: 1, promptHash: null });
		session.appendResetBoundary();
		expectRead(undefined);
		user(session, "third");
		expectRead(undefined);
		record(session, { promptHash: "b" });
		expectRead({ at: undefined, promptHash: "b" });
	});

	it("passes over a record whose fields are not a record's", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		record(session, { at: 2, promptHash: "a" });
		expectRead({ at: 2, promptHash: "a" });
		session.appendCustomEntry(SYSTEM_PROMPT_REPLACED_ENTRY_TYPE, { at: 3 });
		expectRead({ at: 2, promptHash: "a" });
	});

	it("keeps a record across a compaction", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		user(session, "before");
		record(session, { at: 4, promptHash: "a" });
		const kept = user(session, "kept");
		expectRead({ at: 4, promptHash: "a" });
		session.appendCompaction("summary", undefined, kept, 1000);
		expectRead({ at: 4, promptHash: "a" });
		user(session, "after");
		expectRead({ at: 4, promptHash: "a" });
	});

	it("follows a switch to another branch, a rewind and a switch back", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		const root = user(session, "root");
		record(session, { at: 5, promptHash: "a" });
		const tip = user(session, "tip");
		expectRead({ at: 5, promptHash: "a" });
		// A rewind to before the record: the branch holds none.
		session.branch(root);
		expectRead(undefined);
		user(session, "rewound");
		expectRead(undefined);
		record(session, { at: 6, promptHash: "b" });
		expectRead({ at: 6, promptHash: "b" });
		session.branch(tip);
		expectRead({ at: 5, promptHash: "a" });
	});

	it("reads a record changed in place", async () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		user(session, "first");
		const id = record(session, { at: 7, promptHash: "a" });
		const result = toolResult(session, "call-1");
		expectRead({ at: 7, promptHash: "a" });
		// A prune patches a later entry: the record before it still stands.
		await session.patchEntries([{ entryId: result, message: { prunedAt: 100 } }]);
		expectRead({ at: 7, promptHash: "a" });
		// A change that names the record.
		session.updateEntryBody(id, entry => {
			if (entry.type === "custom") entry.data = { at: 8, promptHash: "c" };
		});
		expectRead({ at: 8, promptHash: "c" });
		// A change that names no entry.
		const entry = session.getEntry(id);
		// An in-place write outside the manager, as a caller that announces it with the notice makes one.
		if (entry?.type === "custom") Object.assign(entry, { data: { at: 9, promptHash: "d" } });
		session.notifyBodyMutated();
		expectRead({ at: 9, promptHash: "d" });
	});

	it("reads a record that an in-place change made out of an entry after the last one found", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		record(session, { at: 1, promptHash: "a" });
		const later = session.appendCustomEntry("other-record", { note: true });
		user(session, "after");
		expectRead({ at: 1, promptHash: "a" });
		session.updateEntryBody(later, entry => {
			if (entry.type === "custom") {
				entry.customType = SYSTEM_PROMPT_REPLACED_ENTRY_TYPE;
				entry.data = { at: 2, promptHash: "b" };
			}
		});
		expectRead({ at: 2, promptHash: "b" });
	});

	it("reads the record before one that an in-place change made into another entry", () => {
		const session = SessionManager.inMemory();
		const expectRead = keptReader(session);
		record(session, { at: 1, promptHash: "a" });
		const newer = record(session, { at: 2, promptHash: "b" });
		user(session, "after");
		expectRead({ at: 2, promptHash: "b" });
		session.updateEntryBody(newer, entry => {
			if (entry.type === "custom") entry.customType = "other-record";
		});
		expectRead({ at: 1, promptHash: "a" });
	});
});
