import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	registerSessionEntryIndex,
	type SessionEntryIndexHooks,
} from "@oh-my-pi/pi-coding-agent/session/session-entry-indexes";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

class RecordingIndex implements SessionEntryIndexHooks {
	readonly notes: [string, number][] = [];
	readonly changes: string[] = [];
	unknownChanges = 0;

	note(entry: SessionEntry, position: number): void {
		this.notes.push([entry.id, position]);
	}

	changed(entry: SessionEntry): void {
		this.changes.push(entry.id);
	}

	unknownChange(): void {
		this.unknownChanges++;
	}
}

const recording = { id: "test.recording-index", create: () => new RecordingIndex() };
registerSessionEntryIndex(recording);

/** An index that keeps every entry it is told of, as an index of entry facts may. */
class HoldingIndex implements SessionEntryIndexHooks {
	readonly held: SessionEntry[] = [];

	note(entry: SessionEntry): void {
		this.held.push(entry);
	}
}

const holding = { id: "test.holding-index", create: () => new HoldingIndex() };
registerSessionEntryIndex(holding);

/** An index that keeps values derived from entries, as a reader answers from: each patch record's patch count, and
 * each compaction's resume record as JSON. */
class DerivedValues implements SessionEntryIndexHooks {
	readonly patchCounts = new Map<string, number>();
	readonly resumes = new Map<string, string | undefined>();

	note(entry: SessionEntry): void {
		if (entry.type === "custom" && isRecord(entry.data) && Array.isArray(entry.data.patches)) {
			this.patchCounts.set(entry.id, entry.data.patches.length);
		}
		if (entry.type === "compaction") this.resumes.set(entry.id, JSON.stringify(entry.resume));
	}

	changed(entry: SessionEntry): void {
		this.note(entry);
	}
}

const derived = { id: "test.derived-values-index", create: () => new DerivedValues() };
registerSessionEntryIndex(derived);

function filePositions(session: SessionManager): [string, number][] {
	return session.getEntries().map((entry, position) => [entry.id, position]);
}

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

describe("SessionManager entry indexes", () => {
	it("notes each appended entry once, at its position in file order", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		const reply = session.appendMessage(assistantMsg("reply"));
		session.appendMessageToBranch(userMsg("another prompt"), reply, { preserveActiveLeaf: true });
		session.appendCustomEntry("test.custom", { n: 1 });
		expect(session.entryIndex(recording).notes).toEqual(filePositions(session));
	});

	it("notes every entry of a loaded session in its pass, and the entries its patch records change", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
			{ type: "message", id: "u0", parentId: null, timestamp: TIMESTAMP, message: userMsg("prompt") },
			{ type: "message", id: "a0", parentId: "u0", timestamp: TIMESTAMP, message: assistantMsg("reply") },
			{
				type: "custom",
				id: "r0",
				parentId: "a0",
				timestamp: TIMESTAMP,
				customType: "entry_patch",
				data: { patches: [{ entryId: "a0", message: { continued: true } }] },
			},
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const index = session.entryIndex(recording);
			expect(index.notes).toEqual(filePositions(session));
			expect(index.changes).toEqual(["a0"]);
		} finally {
			await session.close();
		}
	});

	it("tells the index about each entry a patch or a body update changes, also when the update throws", async () => {
		const session = SessionManager.inMemory();
		const prompt = session.appendMessage(userMsg("prompt"));
		const reply = session.appendMessage(assistantMsg("reply"));
		await session.patchEntries([{ entryId: reply, message: { continued: true } }]);
		session.updateEntryBody(prompt, () => undefined);
		expect(() =>
			session.updateEntryBody(reply, () => {
				throw new Error("midway");
			}),
		).toThrow("midway");
		expect(session.entryIndex(recording).changes).toEqual([reply, prompt, reply]);
	});

	it("notes every entry again on a fresh instance after a change that names no entry", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		session.appendMessage(assistantMsg("reply"));
		const before = session.entryIndex(recording);
		session.notifyBodyMutated();
		const after = session.entryIndex(recording);
		expect(after).not.toBe(before);
		expect(before.unknownChanges).toBe(1);
		expect(after.notes).toEqual(filePositions(session));
		expect(after.changes).toEqual([]);
		expect(after.unknownChanges).toBe(0);
	});

	it("replaces the instances without an unknown change when the list is replaced but no entry changed", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		session.appendMessage(assistantMsg("reply"));
		const before = session.entryIndex(recording);
		session.restoreState(session.captureState());
		const after = session.entryIndex(recording);
		expect(after).not.toBe(before);
		expect(before.unknownChanges).toBe(0);
		expect(after.notes).toEqual(filePositions(session));
	});

	it("tells the index about an entry a write made whole once the next re-cool takes it", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const body = "x".repeat(4096);
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
			{ type: "message", id: "u0", parentId: null, timestamp: TIMESTAMP, message: userMsg(`u0 ${body}`) },
			{ type: "message", id: "a0", parentId: "u0", timestamp: TIMESTAMP, message: assistantMsg(`a0 ${body}`) },
			{ type: "message", id: "u1", parentId: "a0", timestamp: TIMESTAMP, message: userMsg(`u1 ${body}`) },
			{
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp: TIMESTAMP,
				summary: `c1 ${body}`,
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			},
			{ type: "message", id: "a1", parentId: "c1", timestamp: TIMESTAMP, message: assistantMsg(`a1 ${body}`) },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const written = session.getEntry("u0");
			if (written?.type !== "message" || written.message.role !== "user") throw new Error("Expected the request");
			(written.message as UserMessage).content = `u0 written ${body}`;
			session.recoolEntries();
			expect(session.entryIndex(recording).changes).toEqual(["u0"]);
		} finally {
			await session.close();
		}
	});

	it("notes the tool results a fork adds to repair an interrupted tail", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const call = {
			...assistantMsg(""),
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
			stopReason: "toolUse",
		};
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
			{ type: "message", id: "u0", parentId: null, timestamp: TIMESTAMP, message: userMsg("prompt") },
			{ type: "message", id: "a0", parentId: "u0", timestamp: TIMESTAMP, message: call },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const fork = await SessionManager.forkFrom(file, dir.path(), dir.join("forks"), new FileSessionStorage(), {
			repairInterruptedTail: true,
			suppressBreadcrumb: true,
		});
		try {
			expect(fork.getEntries().length).toBeGreaterThan(2);
			expect(fork.entryIndex(recording).notes).toEqual(filePositions(fork));
		} finally {
			await fork.close();
		}
	});

	it("tells the index about the entries a replicated patch record changes and moves the body revision", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt"));
		const reply = session.appendMessage(assistantMsg("reply"));
		const compaction = session.appendCompaction("Summary", undefined, reply, 1_000);
		const index = session.entryIndex(recording);
		const revision = session.bodyRevision;
		const record = {
			type: "custom",
			id: "replicated-patch",
			parentId: session.getLeafId(),
			timestamp: TIMESTAMP,
			customType: "entry_patch",
			data: { patches: [{ entryId: compaction, entry: { preserveData: { archive: "replicated" } } }] },
		} as SessionEntry;
		session.ingestReplicatedEntry(record);
		expect(session.applyReplicatedPatches(record)).toBe(true);
		expect(session.bodyRevision).toBeGreaterThan(revision);
		expect(index.changes).toEqual([compaction]);
	});

	it("keeps none of the entries a loaded session's entry indexes held once the manager is released", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const lines: object[] = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
		];
		let parentId: string | null = null;
		for (let turn = 0; turn < 20; turn++) {
			lines.push({ type: "message", id: `u${turn}`, parentId, timestamp: TIMESTAMP, message: userMsg(`p${turn}`) });
			lines.push({
				type: "message",
				id: `a${turn}`,
				parentId: `u${turn}`,
				timestamp: TIMESTAMP,
				message: assistantMsg(`r${turn}`),
			});
			parentId = `a${turn}`;
		}
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const refs = session.entryIndex(holding).held.map(entry => new WeakRef(entry));
		await session.close();
		// A parked subagent's disposed session stays reachable after this release.
		session.releaseRetainedEntries();
		expect(refs).toHaveLength(40);
		// A `WeakRef` keeps its target until the task that made it ends, and the stack is scanned conservatively.
		for (let round = 0; round < 20 && refs.some(ref => ref.deref() !== undefined); round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		await Bun.sleep(0);
		expect(refs.filter(ref => ref.deref() !== undefined)).toHaveLength(0);
		expect(session.getEntries()).toHaveLength(0);
	});

	it("keeps the patch count an index derived current after a whole-file rewrite empties the record", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const session = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			session.appendMessage(userMsg("prompt"));
			const reply = session.appendMessage(assistantMsg("reply"));
			await session.ensureOnDisk();
			await session.patchEntries([{ entryId: reply, message: { continued: true } }]);
			const record = session.getEntries().at(-1)!;
			expect(session.entryIndex(derived).patchCounts.get(record.id)).toBe(1);

			await session.rewriteEntries();
			expect(record.type === "custom" ? record.data : undefined).toEqual({ patches: [] });
			expect(session.entryIndex(derived).patchCounts.get(record.id)).toBe(0);
		} finally {
			await session.close();
		}
	});

	it("tells the index about a compaction whose resume record a write sets", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const session = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			session.appendMessage(userMsg("prompt"));
			const reply = session.appendMessage(assistantMsg("reply"));
			await session.ensureOnDisk();
			const compaction = session.appendCompaction("Summary", undefined, reply, 1_000);
			await session.flush();
			expect(session.entryIndex(recording).changes).toContain(compaction);
			const held = session.getEntry(compaction) as { resume?: unknown };
			expect(session.entryIndex(derived).resumes.get(compaction)).toBe(JSON.stringify(held.resume));
		} finally {
			await session.close();
		}
	});

	// A persistent copy shares the store; a write to one manager's cold entry belongs to that manager alone.
	it("leaves a cold entry a write made whole to its manager when a copy sharing the store re-cools first", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const body = "x".repeat(4096);
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
			{ type: "message", id: "u0", parentId: null, timestamp: TIMESTAMP, message: userMsg(`u0 ${body}`) },
			{ type: "message", id: "a0", parentId: "u0", timestamp: TIMESTAMP, message: assistantMsg(`a0 ${body}`) },
			{
				type: "compaction",
				id: "c1",
				parentId: "a0",
				timestamp: TIMESTAMP,
				summary: "Summary",
				firstKeptEntryId: "a0",
				tokensBefore: 1_000,
			},
			{ type: "message", id: "a1", parentId: "c1", timestamp: TIMESTAMP, message: assistantMsg(`a1 ${body}`) },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const source = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
		const copy = await source.persistCopy(
			{ sessionDir: dir.join("copies"), suppressBreadcrumb: true },
			new FileSessionStorage(),
		);
		try {
			source.recoolEntries();
			copy.recoolEntries();
			const written = source.getEntry("u0");
			if (written?.type !== "message" || written.message.role !== "user") throw new Error("Expected the request");
			expect(isColdEntry(written)).toBe(true);
			(written.message as UserMessage).content = `u0 written ${body}`;
			expect(isColdEntry(written)).toBe(false);

			const copyIndex = copy.entryIndex(recording);
			copy.recoolEntries();
			expect(copyIndex.changes).not.toContain("u0");
			const sourceIndex = source.entryIndex(recording);
			source.recoolEntries();
			expect(sourceIndex.changes).toContain("u0");
			expect(isColdEntry(written)).toBe(true);
		} finally {
			await copy.close();
			await source.close();
		}
	});

	// The open itself makes whole the entries its cut keeps; that is no change for the first re-cool to announce.
	it("announces no change at the first re-cool for an entry the open made whole for its cut", async () => {
		using dir = TempDir.createSync("@omp-entry-indexes-");
		const file = path.join(dir.path(), "session.jsonl");
		const body = "x".repeat(4096);
		const lines = [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "entry-indexes",
				timestamp: TIMESTAMP,
				cwd: dir.path(),
			},
			{ type: "message", id: "u0", parentId: null, timestamp: TIMESTAMP, message: userMsg(`u0 ${body}`) },
			// The newest mode change, kept whole by position before the cut.
			{ type: "mode_change", id: "m0", parentId: "u0", timestamp: TIMESTAMP, mode: "plan", data: { plan: body } },
			{ type: "message", id: "a0", parentId: "m0", timestamp: TIMESTAMP, message: assistantMsg(`a0 ${body}`) },
			{ type: "message", id: "u1", parentId: "a0", timestamp: TIMESTAMP, message: userMsg(`u1 ${body}`) },
			{
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp: TIMESTAMP,
				summary: "Summary",
				firstKeptEntryId: "u1",
				tokensBefore: 1_000,
			},
			{ type: "message", id: "a1", parentId: "c1", timestamp: TIMESTAMP, message: assistantMsg(`a1 ${body}`) },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(isColdEntry(session.getEntry("m0")!)).toBe(false);
			const index = session.entryIndex(recording);
			session.recoolEntries();
			expect(index.changes).toEqual([]);
		} finally {
			await session.close();
		}
	});
});
