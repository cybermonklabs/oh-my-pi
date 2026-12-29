/**
 * The recall a resume restores in the one case the scope and text keys do not cover: two recalls of one scope with the
 * same text, the newer followed by no message, and a compaction that keeps no entry.
 */
import { expect, it } from "bun:test";
import { findPersistedRecall, persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

it("gives findPersistedRecall the older recall a turn followed, behind a newer one of the same text", () => {
	const s = SessionManager.inMemory();
	s.appendModelChange("anthropic/claude-sonnet-4-5");
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m1", text: "one" }] });
	s.appendMessage({ role: "user", content: "q", timestamp: Date.now() });
	persistRecall(s, "bank", { text: "same text", memories: [{ id: "m2", text: "two" }] });
	s.appendCompaction("all", undefined, "", 100, {
		preserveData: { anthropicCompaction: { provider: "anthropic", content: "s", exactTail: true } },
	});
	expect(findPersistedRecall(s, "bank")?.memories).toEqual([{ id: "m1", text: "one" }]);
});
