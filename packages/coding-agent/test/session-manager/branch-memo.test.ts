import { describe, expect, it, vi } from "bun:test";
import {
	coldCutPathIndex,
	compactionRolloverRequests,
	entriesKeptWholeOnPath,
	readCompactions,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	type CompactionEntry,
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

function turns(session: SessionManager, count: number, from = 0): void {
	for (let turn = from; turn < from + count; turn++) {
		session.appendMessage(userMsg(`prompt ${turn}`));
		session.appendMessage(assistantMsg(`reply ${turn}`));
	}
}

/** Pseudo-random numbers in [0, 1) from `seed` (mulberry32): a failing sequence replays from its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function usageOf(session: SessionManager, parentId: string, preserveActiveLeaf: boolean): string | undefined {
	const { api, provider, model, usage, stopReason } = assistantMsg("side call");
	return session.appendModelUsage(
		{ purpose: "side", api, provider, model, usage, stopReason },
		{ sessionId: session.getSessionId(), parentId },
		{ preserveActiveLeaf },
	);
}

/** A new index over the session's entries, at its leaf: what a walk from scratch gives. */
function freshIndex(session: SessionManager): SessionEntryIndex {
	const index = new SessionEntryIndex();
	index.rebuild(session.getEntries());
	index.setLeaf(session.getLeafId());
	return index;
}

const ids = (entries: readonly SessionEntry[]): string[] => entries.map(entry => entry.id);

describe("SessionEntryIndex branch memo", () => {
	it("keeps the branch when an append leaves the leaf where it was", () => {
		const session = SessionManager.inMemory();
		turns(session, 50);
		const view = session.getBranchView();
		const leaf = session.getLeafId();
		session.appendMessageToBranch(assistantMsg("side reply"), view[10]!.id);
		session.appendMessageToBranch(userMsg("side prompt"), view[30]!.id);
		expect(usageOf(session, view[20]!.id, true)).toBeDefined();

		expect(session.getLeafId()).toBe(leaf);
		expect(session.getBranchView()).toBe(view);
		expect(ids(view)).toEqual(ids(freshIndex(session).branchView()));
	});

	it("reads the tree position after a rebuild without scanning back to the fork", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt 1"));
		const reply = session.appendMessage(assistantMsg("reply 1"));
		session.appendMessage(userMsg("prompt 2"));
		session.branch(reply);
		session.appendMessage(userMsg("prompt 2, asked again"));
		turns(session, 500, 3);

		const visited = new Set<string>();
		let counting = false;
		const index = new SessionEntryIndex();
		index.rebuild(
			session.getEntries().map(
				entry =>
					new Proxy(entry, {
						get(target, key, receiver) {
							if (counting) visited.add(target.id);
							return Reflect.get(target, key, receiver);
						},
					}),
			),
		);
		// A load builds the branch for its first readers before the status line asks.
		index.branchView();
		counting = true;
		const position = index.treePosition();
		counting = false;
		expect(position).toEqual({ branch: { index: 2, count: 2 }, ahead: 0 });
		expect(visited.size).toBeLessThanOrEqual(4);
	});

	it("keeps the tree position independent of when a branch with a duplicate ID is first read", () => {
		const custom = (id: string, parentId: string | null, day: number): SessionEntry => ({
			type: "custom",
			customType: "test",
			id,
			parentId,
			timestamp: new Date(Date.UTC(2026, 0, day)).toISOString(),
		});
		for (const readBeforeAppend of [true, false]) {
			const index = new SessionEntryIndex();
			index.rebuild([
				custom("root", null, 1),
				custom("fork", "root", 2),
				custom("fork", "root", 3),
				custom("leaf", "fork", 4),
			]);
			index.branchView();
			if (readBeforeAppend) expect(index.treePosition()).toBeUndefined();
			index.insert({
				type: "message",
				id: "prompt",
				parentId: "leaf",
				activeLeafId: "leaf",
				timestamp: new Date(Date.UTC(2026, 0, 5)).toISOString(),
				message: userMsg("off-branch request"),
			});
			expect(index.treePosition()).toEqual({ ahead: 1 });
		}
	});

	it("gives the branch, the cut, the compaction count and the tree position a walk gives after generated changes", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const rand = random(seed);
			const session = SessionManager.inMemory();
			turns(session, 2);
			// A long-lived index fed each new entry, as a worker-homed session's main-thread view is.
			const mirror = new SessionEntryIndex();
			let mirrored = 0;
			for (let step = 0; step < 120; step++) {
				const branch = session.getBranchView();
				const entries = session.getEntries();
				const onPath = branch[Math.floor(rand() * branch.length)];
				const anywhere = entries[Math.floor(rand() * entries.length)];
				const roll = rand();
				if (roll < 0.3) session.appendMessage(userMsg(`prompt ${step}`));
				else if (roll < 0.55) session.appendMessage(assistantMsg(`reply ${step}`));
				else if (roll < 0.62 && onPath) session.appendCompaction(`summary ${step}`, undefined, onPath.id, 1000);
				else if (roll < 0.68 && anywhere) session.branch(anywhere.id);
				else if (roll < 0.76 && anywhere) {
					const message = rand() < 0.5 ? userMsg(`side prompt ${step}`) : assistantMsg(`side reply ${step}`);
					session.appendMessageToBranch(message, anywhere.id);
				} else if (roll < 0.84 && anywhere) usageOf(session, anywhere.id, rand() < 0.5);
				else if (roll < 0.88) session.branchWithSummary(anywhere?.id ?? null, `left ${step}`);
				else if (roll < 0.9) session.resetLeaf();
				else session.appendMessage(userMsg(`prompt ${step}`));

				const all = session.getEntries();
				for (; mirrored < all.length; mirrored++) mirror.insert(all[mirrored]!);
				mirror.setLeaf(session.getLeafId());
				const fresh = freshIndex(session);
				const walked = fresh.branchView();
				const compactions = walked.filter(entry => entry.type === "compaction").length;
				const expected = {
					seed,
					step,
					branch: ids(walked),
					cut: ids(walked.slice(coldCutPathIndex(walked, readCompactions(walked, undefined)))),
					count: compactions,
					position: fresh.treePosition(),
					mirror: { branch: ids(walked), count: compactions, position: fresh.treePosition() },
				};
				expect({
					seed,
					step,
					branch: ids(session.getBranchView()),
					cut: ids(session.getBranchFromCut()),
					count: session.getCompactionCount(),
					position: session.getTreePosition(),
					mirror: {
						branch: ids(mirror.branchView()),
						count: mirror.compactionCount(),
						position: mirror.treePosition(),
					},
				}).toEqual(expected);
			}
		}
	});

	it("finds the cut without walking the branch when a compaction keeps an entry the session does not hold", () => {
		const session = SessionManager.inMemory();
		turns(session, 1000);
		session.appendCompaction("Summary of the first thousand requests", undefined, "absent-kept-entry", 40_000);
		turns(session, 5, 1000);
		const branch = session.getBranchView() as SessionEntry[];
		const expected = ids(branch.slice(coldCutPathIndex(branch, readCompactions(branch, undefined))));
		let reads = 0;
		for (let index = 0; index < branch.length; index++) {
			const entry = branch[index]!;
			Object.defineProperty(branch, index, {
				get() {
					reads++;
					return entry;
				},
				configurable: true,
				enumerable: true,
			});
		}
		const cut = session.getBranchFromCut();
		expect(reads).toBeLessThan(50);
		expect(ids(cut)).toEqual(expected);
	});

	it("gives the kept-whole entries, the cut and the rollover request a scan gives over generated sessions", () => {
		for (let seed = 1; seed <= 40; seed++) {
			const rand = random(seed);
			const session = SessionManager.inMemory();
			turns(session, 2);
			const mirror = new SessionEntryIndex();
			let mirrored = 0;
			for (let step = 0; step < 150; step++) {
				const branch = session.getBranchView();
				const anywhere = session.getEntries()[Math.floor(rand() * session.getEntries().length)];
				const onPath = branch[Math.floor(rand() * branch.length)];
				const roll = rand();
				if (roll < 0.25) session.appendMessage(userMsg(`prompt ${step}`));
				else if (roll < 0.4) session.appendMessage(assistantMsg(`reply ${step}`));
				else if (roll < 0.45) session.appendModeChange(rand() < 0.5 ? "plan" : "default");
				else if (roll < 0.5) session.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, { dismissed: rand() < 0.5 });
				else if (roll < 0.55) session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
				else if (roll < 0.6) {
					const valid = rand() < 0.6;
					session.appendCustomEntry(
						CONTEXT_NOTES_ENTRY_TYPE,
						valid ? { version: 1, text: `notes ${step}` } : { version: 2, text: `draft ${step}` },
					);
				} else if (roll < 0.63) session.appendResetBoundary();
				else if (roll < 0.66) session.appendSessionInit({ systemPrompt: [`prompt ${step}`], task: "t", tools: [] });
				else if (roll < 0.74 && onPath) {
					const rollover = rand() < 0.5;
					session.appendCompaction(`summary ${step}`, undefined, onPath.id, 1000, {
						details: rollover ? { kind: "experimental-context-rollover" } : undefined,
					});
				} else if (roll < 0.78 && anywhere) session.branch(anywhere.id);
				else if (roll < 0.82 && anywhere) session.appendMessageToBranch(userMsg(`side ${step}`), anywhere.id);
				else session.appendMessage(userMsg(`prompt ${step}`));

				const all = session.getEntries();
				for (; mirrored < all.length; mirrored++) mirror.insert(all[mirrored]!);
				mirror.setLeaf(session.getLeafId());
				const path = mirror.branchView();
				const facts = mirror.branchFacts();
				const scanned = readCompactions(path, undefined);
				const fromFacts = readCompactions(path, undefined, facts);
				const rollovers = (compactions: typeof scanned, withFacts: boolean) =>
					compactions.distinct.map(at =>
						at
							? compactionRolloverRequests(
									path,
									at.entry as CompactionEntry,
									at.index,
									withFacts ? facts : undefined,
								)
							: [],
					);
				expect({
					seed,
					step,
					kept: ids([...entriesKeptWholeOnPath(path, fromFacts, facts)].sort((a, b) => (a.id < b.id ? -1 : 1))),
					cut: coldCutPathIndex(path, fromFacts, facts),
					rollover: rollovers(fromFacts, true),
				}).toEqual({
					seed,
					step,
					kept: ids([...entriesKeptWholeOnPath(path, scanned)].sort((a, b) => (a.id < b.id ? -1 : 1))),
					cut: coldCutPathIndex(path, scanned),
					rollover: rollovers(scanned, false),
				});
			}
		}
	});

	it("keeps the branch facts across patches that change no input of theirs", async () => {
		const session = SessionManager.inMemory();
		turns(session, 3);
		const reply = session.getBranchView().at(-1)!.id;
		const compaction = session.appendCompaction("Summary", undefined, reply, 1_000);
		turns(session, 2, 3);
		session.getBranchFromCut();
		const rebuilds = vi.spyOn(SessionEntryIndex.prototype, "refreshBranchFacts");
		await session.patchEntries([{ entryId: reply, message: { continued: true } }]);
		await session.patchEntries([
			{ entryId: compaction, entry: { preserveData: { archive: "kept" }, tokensAfter: 12 } },
		]);
		expect(rebuilds).not.toHaveBeenCalled();
		rebuilds.mockRestore();
	});

	it("rebuilds the branch when an inserted entry is the parent its first entry lacks", () => {
		const session = SessionManager.inMemory();
		turns(session, 4);
		const entries = session.getEntries();
		// An index over the entries from the third on: the branch's first entry lacks its parent.
		const index = new SessionEntryIndex();
		index.rebuild(entries.slice(2));
		const leaf = index.leafId();
		expect(index.branchView().map(entry => entry.id)).toEqual(entries.slice(2).map(entry => entry.id));

		const parent = { ...entries[1]!, activeLeafId: leaf } as SessionEntry;
		index.insert(parent);
		expect(index.leafId()).toBe(leaf);
		expect(index.branchView().map(entry => entry.id)).toEqual(entries.slice(1).map(entry => entry.id));
		expect(index.branchFacts().positions.get(entries[1]!.id)).toBe(0);
	});

	// updateEntryBody hands its callback the entry itself, so a change can make it another kind of entry.
	it.each([
		{
			change: "the newest notebook entry becomes an ordinary custom entry",
			append: (session: SessionManager) =>
				session.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "newer notes" }),
			update: (entry: SessionEntry) => Object.assign(entry, { customType: "test.ordinary" }),
		},
		{
			change: "the newest /clear boundary becomes a custom entry",
			append: (session: SessionManager) => session.appendResetBoundary(),
			update: (entry: SessionEntry) => Object.assign(entry, { type: "custom", customType: "test.ordinary" }),
		},
		{
			change: "a custom entry becomes a /clear boundary",
			append: (session: SessionManager) => session.appendCustomEntry("test.ordinary", {}),
			update: (entry: SessionEntry) => Object.assign(entry, { type: "reset_boundary" }),
		},
		{
			change: "a compaction becomes a custom entry",
			append: (session: SessionManager) =>
				session.appendCompaction("Summary", undefined, session.getBranchView()[2]!.id, 1_000),
			update: (entry: SessionEntry) => Object.assign(entry, { type: "custom", customType: "test.ordinary" }),
		},
		{
			change: "a custom entry becomes a compaction",
			append: (session: SessionManager) => session.appendCustomEntry("test.ordinary", {}),
			update: (entry: SessionEntry) =>
				Object.assign(entry, {
					type: "compaction",
					summary: "Summary",
					firstKeptEntryId: entry.parentId,
					tokensBefore: 1_000,
				}),
		},
	])("finds the branch facts again when $change in place", ({ append, update }) => {
		const session = SessionManager.inMemory();
		turns(session, 2);
		session.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "notes" });
		session.appendResetBoundary();
		turns(session, 2, 2);
		const changed = append(session);
		turns(session, 2, 4);
		const index = freshIndex(session);
		index.branchFacts();

		const entry = session.getEntry(changed)!;
		update(entry);
		// What updateEntryBody announces once its callback returns.
		index.recheckBranchFacts([entry]);
		const { compactions, newestKept, newestReset, notes, requests } = index.branchFacts();
		const fresh = freshIndex(session).branchFacts();
		expect({ compactions, newestKept, newestReset, notes, requests }).toEqual({
			compactions: fresh.compactions,
			newestKept: fresh.newestKept,
			newestReset: fresh.newestReset,
			notes: fresh.notes,
			requests: fresh.requests,
		});
	});
});
