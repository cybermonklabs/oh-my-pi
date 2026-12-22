import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	AppendOnlySystemPrompt,
	SYSTEM_PROMPT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function bundledModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic/claude-sonnet-4-5");
	return model;
}

function createSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
}

/** Records an append-only prompt, keeping only a weak reference to the stored entry's own blocks. */
function appendOnlyStoredPrompt(prompt: AppendOnlySystemPrompt, manager: SessionManager, model: Model) {
	const blocks = [`append-only prompt ${BODY}`];
	prompt.record(model, blocks, blocks);
	const entry = manager
		.getBranchView()
		.findLast(item => item.type === "custom" && item.customType === SYSTEM_PROMPT_CUSTOM_TYPE);
	if (!entry || entry.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.blocks)) {
		throw new Error("Expected the recorded append-only prompt blocks");
	}
	return { id: entry.id, blocks: new WeakRef(entry.data.blocks) };
}

describe("append-only system prompt scan", () => {
	it("a warm append-only prompt scan serves its record's stored blocks and finds a changed section, then the next epoch's record in place of the earlier one", async () => {
		using dir = TempDir.createSync("@omp-append-only-prompt-epochs-");
		const manager = createSession(dir);
		try {
			const model = bundledModel();
			const prompt = new AppendOnlySystemPrompt(manager);
			const built = ["# Rules\nRun the parser tests.\n\n# Review\nCheck output text."];
			const changed = ["# Rules\nRun the renderer tests.\n\n# Review\nCheck output text."];
			// A payload hook edited the items the accepted request sent: the record keeps them and the build before the hook.
			const sent = [`${built[0]}\n\nHook edit.`];
			prompt.record(model, [...sent], [...built]);
			const record = manager
				.getBranch()
				.findLast(entry => entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE);
			if (record?.type !== "custom" || !isRecord(record.data)) throw new Error("Expected the append-only record");
			expect(record.data.blocks).toEqual(sent);
			// The scan serves the record's own stored array, read from its entry.
			expect(record.data.blocks).toBe(prompt.leading(model));
			// Changes compare with the build before the hook: the hook's edit is no change, a changed section is one.
			expect(prompt.change(model, built, [])).toBeUndefined();
			expect(prompt.change(model, changed, [])?.details?.changes).toEqual([
				{ kind: "heading", name: "Rules", ordinal: 1, change: "changed", text: "# Rules\nRun the renderer tests." },
			]);
			manager.appendMessage(assistant("first answer"));
			const keep = manager.appendMessage(user("keep the newest request"));
			const compaction = manager.appendCompaction("summary of the first epoch", undefined, keep, 1000);
			// The first request of the new epoch sends the current build and records it.
			prompt.record(model, [...changed], [...changed]);
			expect(prompt.epoch).toBe(compaction);
			expect(prompt.leading(model)).toEqual(changed);
			// Later changes compare with the new epoch's record, not with the earlier epoch's build.
			expect(prompt.change(model, changed, [])).toBeUndefined();
			expect(prompt.change(model, built, [])?.details?.changes).toEqual([
				{ kind: "heading", name: "Rules", ordinal: 1, change: "changed", text: "# Rules\nRun the parser tests." },
			]);
		} finally {
			await manager.close();
		}
	});

	it("a warmed append-only prompt scan's blocks leave memory once a compaction makes its record cold, with nothing reading the scan", async () => {
		using dir = TempDir.createSync("@omp-append-only-prompt-cold-");
		const manager = createSession(dir);
		try {
			const model = bundledModel();
			manager.appendMessage(user(`first request ${BODY}`));
			manager.appendMessage(assistant(`first answer ${BODY}`));
			const kept = manager.appendMessage(user("keep the second request"));
			const earlier = manager.appendCompaction("summary of the first epoch", undefined, kept, 1000);
			const prompt = new AppendOnlySystemPrompt(manager);
			const stored = appendOnlyStoredPrompt(prompt, manager, model);
			// The view stays the scan's current one throughout: the blocks leave with the cold entry, not with a new view.
			const branch = manager.getBranchView();
			const reads = manager.coldStoreStats().materializations;
			// After leaving the append-only model, prunes read only the epoch and prompt membership.
			expect(prompt.epoch).toBe(earlier);
			expect(prompt.keepsPrompt()).toBe(true);
			expect(manager.coldStoreStats().materializations).toBe(reads);
			// The last request on the append-only model warms the scan with the record.
			expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
			manager.appendMessage(assistant("answer before the compaction"));
			const keep = manager.appendMessage(user("keep the newest request"));
			const compaction = manager.appendCompaction("summary after switching models", undefined, keep, 1000);
			manager.appendMessage(assistant("answer after the compaction"));
			// Rebuilding the context applies the new cut and makes the earlier prompt record cold.
			manager.buildSessionContext();
			await manager.flush();
			expect(manager.getBranchView()).toBe(branch);
			expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
			// Nothing reads the scan before collection: the cold entry alone lets go.
			expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
			// Read only now, the scan owner stayed live until collection settled.
			expect(prompt.epoch).toBe(compaction);
			expect(prompt.keepsPrompt()).toBe(false);
			expect(manager.coldStoreStats().materializations).toBe(reads);
			expect(prompt.leading(model)).toBeUndefined();
		} finally {
			await manager.close();
		}
	}, 60_000);

	it("a warmed append-only prompt scan's blocks leave memory once a tree move makes its record cold, with nothing reading the scan", async () => {
		using dir = TempDir.createSync("@omp-append-only-prompt-moved-");
		const manager = createSession(dir);
		try {
			const model = bundledModel();
			manager.appendMessage(user(`first request ${BODY}`));
			manager.appendMessage(assistant(`first answer ${BODY}`));
			const prompt = new AppendOnlySystemPrompt(manager);
			const fork = manager.getLeafId();
			if (!fork) throw new Error("Expected the session's leaf");
			const stored = appendOnlyStoredPrompt(prompt, manager, model);
			// A request on the append-only model warms the scan with the record.
			expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
			const reads = manager.coldStoreStats().materializations;
			// Back to the entry before the record, then a new message: the record is off the branch.
			manager.branch(fork);
			manager.appendMessage(user("ask again on another branch"));
			// The context build for the new leaf makes every entry off its branch cold.
			manager.buildSessionContext();
			await manager.flush();
			expect(isColdEntry(manager.getEntry(stored.id)!)).toBe(true);
			// Nothing reads the scan before collection: the cold entry alone lets go of the blocks.
			expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
			// Read only now, the scan owner stayed live until collection settled; the new branch holds no record.
			expect(prompt.leading(model)).toBeUndefined();
			expect(manager.coldStoreStats().materializations).toBe(reads);
		} finally {
			await manager.close();
		}
	}, 60_000);

	it("a warmed append-only prompt scan's blocks leave memory once a branch into a new session leaves its record behind, with nothing reading the scan", async () => {
		using dir = TempDir.createSync("@omp-append-only-prompt-branched-");
		const manager = createSession(dir);
		try {
			const model = bundledModel();
			manager.appendMessage(user(`first request ${BODY}`));
			manager.appendMessage(assistant(`first answer ${BODY}`));
			const prompt = new AppendOnlySystemPrompt(manager);
			const fork = manager.getLeafId();
			if (!fork) throw new Error("Expected the session's leaf");
			const stored = appendOnlyStoredPrompt(prompt, manager, model);
			// A request on the append-only model warms the scan with the record.
			expect(prompt.leading(model)).toEqual([`append-only prompt ${BODY}`]);
			// As a session does, write the entries before the branch copies them.
			await manager.flush();
			// The new session holds the path to the entry before the record: its entry set leaves the record out.
			manager.createBranchedSession(fork);
			expect(manager.getEntries().map(entry => entry.id)).not.toContain(stored.id);
			// Nothing reads the scan before collection: the replaced entry set alone lets go of the blocks.
			expect(await collected(stored.blocks, COLLECT_DEADLINE_MS)).toBe(true);
			// Read only now, the scan owner stayed live until collection settled; the new session holds no record.
			expect(prompt.leading(model)).toBeUndefined();
		} finally {
			await manager.close();
		}
	}, 60_000);

	it("reads a reasoning boundary changed in place once rewriteEntries announces the edit", async () => {
		// If this regresses, a re-anchored request after a rewrite keeps the old cutoff and epoch, so it replays or drops
		// reasoning by a boundary the session no longer records.
		const manager = SessionManager.inMemory();
		const prompt = new AppendOnlySystemPrompt(manager);
		const model = bundledModel();
		prompt.record(model, ["policy"], ["policy"], { through: 1, epoch: "epoch-a" });
		expect(prompt.reasoningBoundary(model)).toEqual({ through: 1, epoch: "epoch-a" });
		const recorded = manager
			.getBranchView()
			.findLast(entry => entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE);
		const entry = recorded && manager.getEntry(recorded.id);
		if (entry?.type !== "custom" || !isRecord(entry.data)) throw new Error("Expected the recorded prompt entry");
		const branch = manager.getBranchView();
		entry.data.reasoningBoundary = { through: 2, epoch: "epoch-b" };
		await manager.rewriteEntries();
		// Precondition: the rewrite leaves the branch view in place.
		expect(manager.getBranchView()).toBe(branch);
		expect(prompt.reasoningBoundary(model)).toEqual({ through: 2, epoch: "epoch-b" });
	});
});
