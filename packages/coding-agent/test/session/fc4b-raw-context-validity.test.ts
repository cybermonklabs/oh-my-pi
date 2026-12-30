import { describe, expect, it } from "bun:test";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { BACKENDS, fixture, rows, thinkingModel, user, witness } from "./fc4b-independent-fixture";

const covered = "SYNTHETIC_COVERED_INPUT_RAW_CONTEXT";
const kept = "SYNTHETIC_KEPT_INPUT_RAW_CONTEXT";
const quoted = "SYNTHETIC_INVALID_SUMMARY_RAW_CONTEXT";

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`raw context validity on ${backend.adapter}`, () => {
		it("expands an invalidated compaction in a direct context read of the journal", async () => {
			await using resources = new AsyncDisposableStack();
			const setup = await fixture(backend, resources);
			const manager = setup.seed;
			manager.appendMessage(user(covered));
			const cut = manager.appendMessage(user(kept));
			const compaction = manager.appendCompaction(quoted, undefined, cut, 1000, { method: "soft" });
			manager.branch(cut);
			const marker = manager.appendCustomEntry("compaction_invalidated", { compactionIds: [compaction] });
			await manager.ensureOnDisk();
			await manager.flush();
			const journal = rows(await setup.read()).filter(entry => entry.type !== "session");
			witness(
				journal.find(entry => entry.id === marker),
				"the off-branch marker was not stored",
			);
			const render = (entries: typeof journal) =>
				JSON.stringify(buildSessionContext(entries, compaction, undefined, { model: thinkingModel }).messages);
			const control = render(journal.filter(entry => entry.id !== marker));
			expect(control).toContain(quoted);
			expect(control).toContain(kept);
			expect(control).not.toContain(covered);
			const request = render(journal);
			expect(request).toContain(covered);
			expect(request).toContain(kept);
			expect(request).not.toContain(quoted);
		}, 60_000);
	});
}
