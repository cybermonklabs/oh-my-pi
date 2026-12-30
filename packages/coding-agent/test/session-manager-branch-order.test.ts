// Regression: a duplicated `branch.reverse()` once returned branches leaf→root, so getLastModelChangeRole()
// (which scans from the end) picked the OLDEST role and broke role cycling and model restore.
import { describe, expect, it } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function managerWithChanges(...roles: string[]) {
	const manager = SessionManager.inMemory();
	const ids = roles.map((role, i) => manager.appendModelChange(`m/${i}`, role));
	return { manager, ids };
}

describe("SessionManager branch ordering", () => {
	it("getBranch() returns entries root→leaf with each parent preceding its child", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const branch = manager.getBranch();
		expect(branch.map(entry => entry.id).slice(-2)).toEqual(ids);
		for (let i = 1; i < branch.length; i++) expect(branch[i].parentId).toBe(branch[i - 1].id);
	});

	it("getLastModelChangeRole() returns the newest model_change role on the branch", () => {
		const { manager } = managerWithChanges("default", "slow");
		expect(manager.getLastModelChangeRole()).toBe("slow");
		// A role distinct from both earlier ones keeps the check asymmetric under a reversed branch.
		manager.appendModelChange("m/2", "smol");
		expect(manager.getLastModelChangeRole()).toBe("smol");
	});

	it("miss-path results do not alias the branch cache", () => {
		const { manager } = managerWithChanges("default", "slow");
		const first = manager.getBranch();
		const ids = first.map(entry => entry.id);
		first.reverse();
		first.splice(0, 1);
		expect(manager.getBranch().map(entry => entry.id)).toEqual(ids);
	});

	it("stops a corrupt cyclic parent chain at the first repeated id", () => {
		const { manager, ids } = managerWithChanges("default", "slow", "smol");
		const leaf = ids[1];
		const leafEntry = manager.getBranch().find(entry => entry.id === leaf)!;
		const savedParent = leafEntry.parentId;
		leafEntry.parentId = leaf;
		try {
			expect(manager.getBranch(leaf).map(entry => entry.id)).toEqual([leaf]);
		} finally {
			leafEntry.parentId = savedParent;
		}
	});

	it("an append that keeps the current leaf leaves an issued branch view unchanged", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const view = manager.getBranchView();
		const viewIds = view.map(entry => entry.id);
		manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, ids[1]);

		expect(manager.getBranch().map(entry => entry.id)).toEqual(viewIds);
		expect(view.map(entry => entry.id)).toEqual(viewIds);
	});

	// Rebuilding the view walks the whole branch; a write that leaves the branch as it was keeps the same view.
	it("a write off the branch keeps the issued branch view itself", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const view = manager.getBranchView();
		const message = manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, ids[0]);
		expect(manager.getEntry(message)).toMatchObject({ type: "message", parentId: ids[0], activeLeafId: ids[1] });
		expect(manager.getBranchView()).toBe(view);

		const late = createAssistantMessage("late");
		const usage = manager.appendModelUsage(
			{
				purpose: "test",
				role: "assistant",
				api: late.api,
				provider: late.provider,
				model: late.model,
				usage: late.usage,
				stopReason: late.stopReason,
			},
			{ sessionId: manager.getSessionId(), parentId: ids[0] },
		);
		expect(usage).toBeDefined();
		expect(manager.getEntry(usage!)).toMatchObject({ type: "model_usage", parentId: ids[0], activeLeafId: ids[1] });
		expect(manager.getBranchView()).toBe(view);
		expect(view.map(entry => entry.id).slice(-2)).toEqual(ids);
	});

	// In-place edits followed by `rewriteEntries()` can change what the view was built from; a later write off the
	// branch must not carry the old view forward.
	it("a write off the branch after an in-place rewrite reads the rewritten branch", async () => {
		const manager = SessionManager.inMemory();
		const root = manager.appendCustomEntry("root");
		manager.appendCustomEntry("old-parent");
		const leaf = manager.appendCustomEntry("leaf");
		expect(manager.getBranchView()).toHaveLength(3);
		manager.getEntry(leaf)!.parentId = root;
		await manager.rewriteEntries();
		manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, root);

		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getBranch().map(entry => entry.id)).toEqual([root, leaf]);
	});

	it("a write off the branch after an in-place usage correction counts the corrected usage", async () => {
		const manager = SessionManager.inMemory();
		const reply = createAssistantMessage("reply");
		reply.usage = { ...reply.usage, input: 1, cacheRead: 0, cacheWrite: 0 };
		const root = manager.appendCustomEntry("root");
		const replyId = manager.appendMessage(reply);
		expect(manager.getAssistantCacheStatistics().input).toBe(1);
		const stored = manager.getEntry(replyId)!;
		if (stored.type !== "message" || stored.message.role !== "assistant") throw new Error("expected the reply");
		stored.message.usage = { ...stored.message.usage, input: 9 };
		await manager.rewriteEntries();
		manager.appendMessageToBranch({ role: "user", content: "background", timestamp: 0 }, root);

		expect(manager.getAssistantCacheStatistics().input).toBe(9);
	});

	it("a re-insert of a branch entry that restores the leaf reads the replaced entry", () => {
		const entry = (id: string, parentId: string | null, activeLeafId?: string): SessionEntry => ({
			type: "custom",
			customType: "test",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00.000Z",
			...(activeLeafId === undefined ? {} : { activeLeafId }),
		});
		const index = new SessionEntryIndex();
		index.insert(entry("root", null));
		index.insert(entry("middle", "root"));
		index.insert(entry("leaf", "middle"));
		expect(index.branchView().map(item => item.id)).toEqual(["root", "middle", "leaf"]);

		index.insert(entry("middle", null, "leaf"));
		expect(index.leafId()).toBe("leaf");
		expect(index.branchView().map(item => item.id)).toEqual(["middle", "leaf"]);
	});

	it("an append that becomes the leaf under the current leaf leaves an issued branch view unchanged", () => {
		const { manager, ids } = managerWithChanges("default", "slow");
		const view = manager.getBranchView();
		const viewIds = view.map(entry => entry.id);
		const added = manager.appendMessageToBranch({ role: "user", content: "again", timestamp: 0 }, ids[1], {
			preserveActiveLeaf: false,
		});

		expect(manager.getLeafId()).toBe(added);
		expect(view.map(entry => entry.id)).toEqual(viewIds);
		expect(manager.getBranch().map(entry => entry.id)).toEqual([...viewIds, added]);
	});

	it("an entry that restores the leaf but is the missing parent of the branch's first entry joins the branch", () => {
		const entry = (id: string, parentId: string | null, activeLeafId?: string): SessionEntry => ({
			type: "custom",
			customType: "test",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00.000Z",
			...(activeLeafId === undefined ? {} : { activeLeafId }),
		});
		const index = new SessionEntryIndex();
		index.insert(entry("child", "parent"));
		expect(index.branchView().map(item => item.id)).toEqual(["child"]);

		index.insert(entry("parent", null, "child"));
		expect(index.leafId()).toBe("child");
		expect(index.branchView().map(item => item.id)).toEqual(["parent", "child"]);
	});
});
