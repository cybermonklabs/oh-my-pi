import { afterEach, expect, test } from "bun:test";
import {
	buildSessionContext,
	type ModelContextState,
	modelContextReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { generateSession } from "./resume-tail-fixture";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Counts the reads of each entry's `parentId` from now on: a walk from the leaf reads one per entry it passes. */
function countParentReads(entries: readonly SessionEntry[]): { reads: number } {
	const counter = { reads: 0 };
	for (const entry of entries) {
		const parentId = entry.parentId;
		Object.defineProperty(entry, "parentId", {
			configurable: true,
			enumerable: true,
			get() {
				counter.reads++;
				return parentId;
			},
		});
	}
	return counter;
}

/**
 * A transcript rebuild of a session with hundreds of thousands of entries walked the whole branch from the leaf on
 * every build, although the session manager held that branch already (its branch memo). The build reads a held branch
 * that ends at the leaf instead of walking it again, and keeps the fence check.
 */
function chain(count: number): { entries: SessionEntry[]; parentReads: () => number } {
	let reads = 0;
	const entries: SessionEntry[] = [];
	for (let index = 0; index < count; index++) {
		const parentId = index === 0 ? null : `e${index - 1}`;
		const entry = {
			type: "message",
			id: `e${index}`,
			timestamp: new Date(index).toISOString(),
			message:
				index % 2 === 0
					? { role: "user", content: `PROMPT_${index}`, timestamp: index }
					: {
							role: "custom",
							customType: "example.card",
							content: `CARD_${index}`,
							display: true,
							timestamp: index,
						},
		} as unknown as SessionEntry;
		Object.defineProperty(entry, "parentId", {
			enumerable: true,
			get: () => {
				reads++;
				return parentId;
			},
		});
		entries.push(entry);
	}
	return { entries, parentReads: () => reads };
}

test("a build given the branch it would walk reads it without walking the entries again", () => {
	using _cut = readFromCutInThisCase();
	const { entries, parentReads } = chain(2_000);
	const walked = buildSessionContext(entries, "e1999", undefined, { transcript: true });
	const readsByWalk = parentReads();
	expect(readsByWalk).toBeGreaterThanOrEqual(2_000);
	const held = buildSessionContext(entries, "e1999", undefined, { transcript: true, branch: entries });
	expect(parentReads() - readsByWalk).toBeLessThan(100);
	expect(held.messages).toEqual(walked.messages);
	expect(held.messages.length).toBe(2_000);
});

test("a held branch that does not end at the leaf is walked as before", () => {
	using _cut = readFromCutInThisCase();
	const { entries } = chain(10);
	const context = buildSessionContext(entries, "e4", undefined, { transcript: true, branch: entries });
	expect(context.messages.length).toBe(5);
});

test("a held branch keeps the fence at its first entry when the entries lack that entry's parent", () => {
	using _cut = readFromCutInThisCase();
	const { entries } = chain(10);
	const loaded = entries.slice(3);
	const byId = new Map(loaded.map(entry => [entry.id, entry]));
	const crossed: string[] = [];
	const fence = {
		crossed: (entry: SessionEntry): never => {
			crossed.push(entry.id);
			throw new Error("fence");
		},
	};
	expect(() => buildSessionContext(loaded, "e9", byId, { transcript: true, fence })).toThrow("fence");
	expect(() => buildSessionContext(loaded, "e9", byId, { transcript: true, fence, branch: loaded })).toThrow("fence");
	expect(crossed).toEqual(["e3", "e3"]);
});

test("a session's transcript build reads the branch memo instead of walking the entries on every build", () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	for (let index = 0; index < 1_000; index++) {
		manager.appendMessage({ role: "user", content: `PROMPT_${index}`, timestamp: index });
		manager.appendCustomMessageEntry("example.card", `CARD_${index}`, true, undefined, undefined, index);
	}
	const first = manager.buildSessionContext({ transcript: true });
	const counter = countParentReads(manager.getEntries());
	const second = manager.buildSessionContext({ transcript: true });
	expect(counter.reads).toBeLessThan(100);
	expect(second.messages).toEqual(first.messages);
	expect(second.messages).toHaveLength(2_000);
});

test("a session read from its newest compaction on meets its fence at the first loaded entry without walking the branch", async () => {
	using _cut = readFromCutInThisCase();
	const dir = TempDir.createSync("@omp-held-branch-");
	cleanups.push(() => dir.removeSync());
	const generated = await generateSession(dir.path(), 1024 * 1024, { lastBefore: 300 * 1024 });
	const manager = await SessionManager.open(generated.file, dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	cleanups.push(() => manager.close());
	expect(manager.isHistoryLoaded()).toBe(false);
	const loaded = manager.getLoadedBranch();
	expect(loaded.length).toBeGreaterThan(20);
	const counter = countParentReads(loaded);
	// The branch reaches before the cut, whose entries are not loaded: the fence still stops both reads.
	expect(() => manager.getBranch()).toThrow(SessionHistoryNotLoadedError);
	expect(() => manager.buildSessionContext({ transcript: true })).toThrow(SessionHistoryNotLoadedError);
	expect(counter.reads).toBeLessThan(10);
}, 60_000);

function userEntry(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(1).toISOString(),
		message: { role: "user", content: id, timestamp: 1 },
	} as SessionEntry;
}

test("an explicit leaf the entries lack falls back to the replayed leaf, also when a held branch ends at its id", () => {
	using _cut = readFromCutInThisCase();
	const root = userEntry("root", null);
	const removed = userEntry("removed", "root");
	const tip = userEntry("tip", "root");
	const entries = [root, tip];
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const options = { transcript: true, includeTranscriptEntryIds: true };
	expect(
		buildSessionContext(entries, "removed", byId, { ...options, branch: [root, removed] }).messageEntryIds,
	).toEqual(["root", "tip"]);
	expect(
		buildSessionContext(entries, "removed", undefined, { ...options, branch: [root, removed] }).messageEntryIds,
	).toEqual(["root", "tip"]);
});

test("a branch the session manager grows while a transcript build runs is read as it was when the build began", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	const root = manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	manager.appendCompaction("summary", undefined, root, 100, {
		method: "snapcompact",
		preserveData: {
			snapcompact: {
				frames: [{ data: "ZmFrZQ==", mimeType: "image/png", cols: 64, rows: 40, chars: 4 }],
				totalChars: 4,
				truncatedChars: 0,
			},
		},
	});
	let appended: string | undefined;
	const context = manager.buildSessionContext({
		transcript: true,
		includeTranscriptEntryIds: true,
		resolveFrameData() {
			appended ??= manager.appendMessage({ role: "user", content: "during", timestamp: 2 });
			return undefined;
		},
	});
	expect(appended).toBeDefined();
	expect(manager.getLeafId()).toBe(appended!);
	expect(context.messageEntryIds).not.toContain(appended!);
});

test("the model context of an imported session with a duplicate entry id keeps the walk's answer after a compaction", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-held-branch-duplicate-");
	const file = dir.join("case.jsonl");
	const timestamp = new Date(1).toISOString();
	const id = "duplicate";
	const records = [
		{ type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd: dir.path() },
		{ type: "ttsr_injection", id, parentId: null, timestamp, injectedRules: ["superseded-rule"] },
		userEntry(id, null),
		userEntry("kept", id),
	];
	await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	cleanups.push(() => manager.close());
	expect(manager.getInjectedTtsrRules()).toEqual([]);
	const compaction = manager.getEntry(manager.appendCompaction("summary", undefined, "kept", 100)) as CompactionEntry;
	expect(compaction.resume).toBeDefined();
	const state = decodeReducerState(compaction.resume!.reducers, modelContextReducer.id) as ModelContextState;
	// The reducer's path holds both records of the id: the build walks it, and the walk keeps the later one.
	expect(state.path.map(entry => entry.id)).toEqual([id, id]);
	expect(manager.getInjectedTtsrRules()).toEqual([]);
});

test("a replicated entry with an empty id ends the branch memo as the walk ends there", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	manager.ingestReplicatedEntry(userEntry("root", null));
	expect(manager.getBranchView().map(entry => entry.id)).toEqual(["root"]);
	manager.ingestReplicatedEntry(userEntry("", "root"));
	manager.ingestReplicatedEntry(userEntry("tip", ""));
	expect(manager.getLeafId()).toBe("tip");
	// The walk from `tip` stops at its empty parent id, and so does the memo the build reads.
	expect(manager.getBranchView().map(entry => entry.id)).toEqual(["tip"]);
	expect(manager.buildSessionContext({ transcript: true, includeTranscriptEntryIds: true }).messageEntryIds).toEqual([
		"tip",
	]);
});

/** Storage whose next atomic write waits for `resume` and then fails. */
class FailingAtomicStorage extends MemorySessionStorage {
	readonly started = Promise.withResolvers<void>();
	readonly resume = Promise.withResolvers<void>();
	failNext = false;

	override async writeTextAtomic(...args: Parameters<MemorySessionStorage["writeTextAtomic"]>): Promise<void> {
		if (!this.failNext) return super.writeTextAtomic(...args);
		this.failNext = false;
		this.started.resolve();
		await this.resume.promise;
		throw new Error("atomic write failed");
	}
}

test("a session clone's transcript follows the links a failed batch's rollback rewrites in the entries it shares", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-held-branch-clone-");
	const storage = new FailingAtomicStorage();
	const original = SessionManager.create(dir.path(), dir.path(), storage);
	cleanups.push(async () => {
		storage.resume.resolve();
		await original.close();
	});
	const root = original.appendMessage({ role: "user", content: "root", timestamp: 1 });
	await original.ensureOnDisk();
	storage.failNext = true;
	let staged = "";
	const commit = original.appendEntriesAtomically(() => {
		staged = original.appendMessage({ role: "user", content: "staged", timestamp: 2 });
	});
	await storage.started.promise;
	const tip = original.appendMessage({ role: "user", content: "kept", timestamp: 3 });
	const clone = original.cloneCurrentSession({ persist: false });
	cleanups.push(() => clone.close());
	expect(clone.getEntry(tip)).toBe(original.getEntry(tip));
	expect(clone.getBranchView().map(entry => entry.id)).toEqual([root, staged, tip]);
	storage.resume.resolve();
	await expect(commit).rejects.toThrow("atomic write failed");
	// The rollback relinked `tip` to `root` in place; the clone holds the same entry object.
	expect(clone.getEntry(tip)?.parentId).toBe(root);
	const transcript = { transcript: true, includeTranscriptEntryIds: true };
	expect(original.buildSessionContext(transcript).messageEntryIds).toEqual([root, tip]);
	expect(clone.buildSessionContext(transcript).messageEntryIds).toEqual([root, tip]);
	expect(clone.getBranchView().map(entry => entry.id)).toEqual([root, tip]);
});

test("a fenced session whose leaf has an empty id reads its loaded branch as the walk from that leaf does", async () => {
	using _cut = readFromCutInThisCase();
	using dir = TempDir.createSync("@omp-held-branch-empty-leaf-");
	const fixture = await generateSession(dir.path(), 1024 * 1024, { lastBefore: 300 * 1024 });
	const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	cleanups.push(() => manager.close());
	expect(manager.isHistoryLoaded()).toBe(false);
	expect(() => manager.getBranch()).toThrow(SessionHistoryNotLoadedError);
	const before = manager.getLoadedBranch().map(entry => entry.id);
	const previousLeaf = manager.getLeafId();
	expect(previousLeaf).toBe(before.at(-1) ?? null);
	manager.ingestReplicatedEntry(userEntry("", previousLeaf ?? null));
	expect(manager.getLeafId()).toBe("");
	expect(manager.getLoadedBranch().map(entry => entry.id)).toEqual([...before, ""]);
	// A walk starts at the leaf only when its id is not empty, so it meets no fence here.
	expect(manager.getBranch().map(entry => entry.id)).toEqual([...before, ""]);
}, 60_000);

/** Rolls back a failed batch in a session that shares no entry with the caller's, then runs `run`. */
async function afterUnrelatedRollback(run: () => void): Promise<void> {
	using dir = TempDir.createSync("@omp-held-branch-unrelated-");
	const storage = new FailingAtomicStorage();
	const unrelated = SessionManager.create(dir.path(), dir.path(), storage);
	cleanups.push(async () => {
		storage.resume.resolve();
		await unrelated.close();
	});
	const root = unrelated.appendMessage({ role: "user", content: "independent root", timestamp: 1 });
	await unrelated.ensureOnDisk();
	storage.failNext = true;
	let staged: string | undefined;
	const commit = unrelated.appendEntriesAtomically(() => {
		staged = unrelated.appendCustomEntry("staged");
	});
	await storage.started.promise;
	const kept = unrelated.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	expect(unrelated.getEntry(kept)?.parentId).toBe(staged!);
	storage.resume.resolve();
	await expect(commit).rejects.toThrow("atomic write failed");
	expect(unrelated.getEntry(kept)?.parentId).toBe(root);
	run();
}

test("a branch view issued before another session's rollback still grows with the next append", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const view = manager.getBranchView();
	const fromCut = manager.getBranchFromCut();
	expect(view.map(entry => entry.id)).toEqual([root]);
	await afterUnrelatedRollback(() => {
		const reply = manager.appendMessage({ role: "user", content: "reply", timestamp: 2 });
		expect(manager.getBranch().map(entry => entry.id)).toEqual([root, reply]);
		expect(view.map(entry => entry.id)).toEqual([root, reply]);
		expect(fromCut.map(entry => entry.id)).toEqual([root, reply]);
	});
});

test("another session's rollback keeps the warmed branch of a leaf with an empty id", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	manager.getBranchView();
	manager.ingestReplicatedEntry(userEntry("", root));
	expect(manager.getBranch().map(entry => entry.id)).toEqual([root, ""]);
	await afterUnrelatedRollback(() => {
		expect(manager.getLeafId()).toBe("");
		expect(manager.getBranch().map(entry => entry.id)).toEqual([root, ""]);
	});
});

/** Rolls back a failed batch whose kept entry `tip` was relinked from the staged entry to `root`; `run` sees both. */
async function relinkedByRollback(
	run: (root: SessionEntry, tip: SessionEntry) => (() => void) | undefined,
): Promise<void> {
	using dir = TempDir.createSync("@omp-held-branch-relinked-");
	const storage = new FailingAtomicStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	cleanups.push(async () => {
		storage.resume.resolve();
		await manager.close();
	});
	const root = manager.appendMessage({ role: "user", content: "batch root", timestamp: 1 });
	await manager.ensureOnDisk();
	storage.failNext = true;
	let staged = "";
	const commit = manager.appendEntriesAtomically(() => {
		staged = manager.appendCustomEntry("staged");
	});
	await storage.started.promise;
	const tip = manager.getEntry(manager.appendMessage({ role: "user", content: "batch survivor", timestamp: 2 }))!;
	expect(tip.parentId).toBe(staged);
	const after = run(manager.getEntry(root)!, tip);
	storage.resume.resolve();
	await expect(commit).rejects.toThrow("atomic write failed");
	expect(tip.parentId).toBe(root);
	after?.();
}

test("a branch view issued before another session's rollback grows when an append supplies its missing parent", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	manager.ingestReplicatedEntry(userEntry("tip", "later"));
	const view = manager.getBranchView();
	const fromCut = manager.getBranchFromCut();
	expect(view.map(entry => entry.id)).toEqual(["tip"]);
	await relinkedByRollback(() => () => {
		// The walk from `later` stops at `tip`, whose parent it passed already.
		manager.ingestReplicatedEntry(userEntry("later", "tip"));
		expect(manager.getBranch().map(entry => entry.id)).toEqual(["tip", "later"]);
		expect(view.map(entry => entry.id)).toEqual(["tip", "later"]);
		expect(fromCut.map(entry => entry.id)).toEqual(["tip", "later"]);
	});
});

test("a session holding an entry a rollback relinks to a parent it holds walks to that parent", async () => {
	using _cut = readFromCutInThisCase();
	const replica = SessionManager.inMemory();
	cleanups.push(() => replica.close());
	await relinkedByRollback((root, tip) => {
		replica.ingestReplicatedEntry(root);
		replica.ingestReplicatedEntry(tip);
		expect(replica.getBranch().map(entry => entry.id)).toEqual([tip.id]);
		return () => {
			expect(replica.getEntry(tip.id)).toBe(tip);
			expect(replica.getBranch().map(entry => entry.id)).toEqual([root.id, tip.id]);
			expect(
				replica.buildSessionContext({ transcript: true, includeTranscriptEntryIds: true }).messageEntryIds,
			).toEqual([root.id, tip.id]);
		};
	});
});

test("a late usage entry after another session's rollback drops the branch memo without reading its links", async () => {
	using _cut = readFromCutInThisCase();
	const manager = SessionManager.inMemory();
	cleanups.push(() => manager.close());
	const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	for (let i = 1; i < 2_000; i++) manager.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i + 1 });
	const leaf = manager.getLeafId();
	const reads = countParentReads(manager.getBranchView());
	await afterUnrelatedRollback(() => {});
	expect(reads.reads).toBe(0);
	const usageId = manager.appendModelUsage(
		{
			purpose: "late usage",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
		{ sessionId: manager.getSessionId(), parentId: root },
	);
	expect(manager.getEntry(usageId!)?.activeLeafId).toBe(leaf);
	expect(manager.getLeafId()).toBe(leaf);
	// The usage entry does not extend the branch, so the memo's links are never read.
	expect(reads.reads).toBe(0);
});
