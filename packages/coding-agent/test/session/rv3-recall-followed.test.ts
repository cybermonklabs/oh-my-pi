/**
 * Round 3 review: the recall a resume restores in the one case the scope and text keys do not cover: two recalls of
 * one scope with the same text, the newer followed by no message, and a compaction that keeps no entry. The reader
 * over the whole session against its reducer read from the record plus the entries from the cut on.
 */
import { expect, it } from "bun:test";
import {
	findPersistedRecall,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readFromRecord } from "./reducer-readers";

it("gives findPersistedRecall the older recall a turn followed, behind a newer one of the same text", () => {
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m1", text: "one" }] });
	s.appendMessage({ role: "user", content: "q", timestamp: Date.now() });
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m2", text: "two" }] });
	const c = s.appendCompaction("all", undefined, "", 100, {
		preserveData: { anthropicCompaction: { provider: "anthropic", content: "s", exactTail: true } },
	});
	const branch = s.getBranch();
	expect(findPersistedRecall({ getBranch: () => [...branch] }, "bank")?.memories).toEqual([{ id: "m1", text: "one" }]);
	expect(readFromRecord(s, c, recallReducer, { scope: "bank", texts: [] }).persisted).toEqual(
		findPersistedRecall({ getBranch: () => [...branch] }, "bank"),
	);
});
