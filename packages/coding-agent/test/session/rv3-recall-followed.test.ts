/**
 * Round 3 review: the record's "newest recall of each scope that a message follows" selection (`keepRecalls`), in the
 * one case the scope and text keys do not cover: two recalls of one scope with the same text, the newer followed by
 * no message, and a compaction that keeps no entry.
 */
import { expect, it } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import { findPersistedRecall, persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

it("gives findPersistedRecall the older recall a turn followed, behind a newer one of the same text", () => {
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m1", text: "one" }] });
	s.appendMessage({ role: "user", content: "q", timestamp: Date.now() });
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m2", text: "two" }] });
	const c = s.appendCompaction("all", undefined, "", 100, {
		preserveData: { anthropicCompaction: { provider: "anthropic", content: "s", exactTail: true } },
	});
	const all = s.getEntries();
	const branch = s.getBranch();
	const index = branch.findIndex(entry => entry.id === c);
	const record = readResumeRecord(branch[index] as CompactionEntry, s.getSessionId())!;
	const cut = compactionKeptStart(branch, branch[index] as CompactionEntry, index);
	const onPath = new Set([
		...record.carried.filter(item => item.onPath).map(item => item.entry.id),
		...branch.slice(cut).map(entry => entry.id),
	]);
	const resumed = [...record.carried.map(item => item.entry), ...all.slice(all.indexOf(branch[cut]!))];
	const resumedPath = resumed.filter(entry => onPath.has(entry.id));
	expect(findPersistedRecall({ getBranch: () => [...branch] }, "bank")?.memories).toEqual([{ id: "m1", text: "one" }]);
	expect(findPersistedRecall({ getBranch: () => [...resumedPath] }, "bank")).toEqual(
		findPersistedRecall({ getBranch: () => [...branch] }, "bank"),
	);
});
