/**
 * `SessionManager` confirmations on real storage. On files, a write that returned is not yet safe from a power loss: a
 * receipt waits for the sync of the transcript itself, and names one journal across restarts, moves and conflicts.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { buildSessionContext, modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionDurabilityUnsupportedError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { readStoredSession } from "../helpers/sql-session-storage";

/** File storage whose sync waits for `gate`, then fails while `failure` is set. */
class ScriptedSyncStorage extends FileSessionStorage {
	gate: Promise<void> | undefined;
	failure: Error | undefined;
	readonly synced: string[] = [];
	readonly entered = Promise.withResolvers<void>();

	override async syncDurable(fpath: string): Promise<void> {
		this.entered.resolve();
		await this.gate;
		if (this.failure) throw this.failure;
		await super.syncDurable(fpath);
		this.synced.push(fpath);
	}
}

describe("confirmed entries", () => {
	let dir: TempDir;
	let managers: SessionManager[];

	beforeEach(() => {
		dir = TempDir.createSync("@omp-confirmed-entries-");
		managers = [];
	});

	afterEach(async () => {
		for (const manager of managers) await manager.close().catch(() => {});
		await dir.remove();
	});

	function create(storage: FileSessionStorage): SessionManager {
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		managers.push(manager);
		return manager;
	}

	async function open(file: string): Promise<SessionManager> {
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage());
		managers.push(manager);
		return manager;
	}

	function storedRecords(file: string): FileEntry[] {
		return parseSessionContent(fs.readFileSync(file, "utf8")).entries;
	}

	it.skipIf(process.platform === "win32")("syncs the transcript and the directory that publishes it", async () => {
		const file = dir.join("transcript.jsonl");
		await Bun.write(file, "row\n");
		const probe = await fsp.open(file, "r");
		const sync = spyOn(Object.getPrototypeOf(probe), "sync");
		try {
			await probe.close();
			await new FileSessionStorage().syncDurable(file);
			expect(sync).toHaveBeenCalledTimes(2);
			await expect(new FileSessionStorage().syncDurable(dir.join("absent.jsonl"))).rejects.toThrow("ENOENT");
		} finally {
			sync.mockRestore();
		}
	});

	it("creates the file of an unwritten session and resolves only after its sync", async () => {
		const storage = new ScriptedSyncStorage();
		const gate = Promise.withResolvers<void>();
		storage.gate = gate.promise;
		const manager = create(storage);
		const file = manager.getSessionFile()!;
		expect(fs.existsSync(file)).toBe(false);

		const pending = manager.appendEntryConfirmed(manager.getJournalBinding(), "effect", { id: "42" });
		await storage.entered.promise;
		// The row has reached the file, and nothing has made it durable yet.
		expect(storedRecords(file).at(-1)).toMatchObject({ type: "custom", customType: "effect", data: { id: "42" } });
		expect(Bun.peek.status(pending)).toBe("pending");
		gate.resolve();
		const receipt = await pending;
		expect(storage.synced).toEqual([file]);
		expect(storedRecords(file).at(-1)?.id).toBe(receipt.entryId);
	});

	it("rejects when the sync fails, and confirms the same row once the store works", async () => {
		const storage = new ScriptedSyncStorage();
		storage.failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const manager = create(storage);
		const binding = manager.getJournalBinding();
		await expect(manager.appendEntryConfirmed(binding, "effect")).rejects.toThrow("EIO");

		storage.failure = undefined;
		const rows = manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "effect");
		expect(rows).toHaveLength(1);
		const receipt = await manager.confirmEntry(manager.getEntryReference(binding, rows[0]!.id));
		expect(receipt.entryId).toBe(rows[0]!.id);
		const stored = storedRecords(manager.getSessionFile()!);
		expect(stored.filter(record => record.type === "custom")).toHaveLength(1);
	});

	it("keeps the journal's id across a restart and a move, and not across a fork", async () => {
		const manager = create(new FileSessionStorage());
		const { journalId } = manager.getJournalBinding();
		const receipt = await manager.appendEntryConfirmed(manager.getJournalBinding(), "effect");
		const file = manager.getSessionFile()!;
		await manager.close();

		const reopened = await open(file);
		const binding = reopened.getJournalBinding();
		expect(binding.journalId).toBe(journalId);
		const target = dir.join("elsewhere");
		await fsp.mkdir(target);
		await reopened.moveTo(target, dir.join("moved-sessions"));
		expect(reopened.getSessionFile()).not.toBe(file);
		// The binding taken before the move still names the journal, and so confirms its row at the new path.
		const moved = await reopened.confirmEntry(reopened.getEntryReference(binding, receipt.entryId));
		expect(moved.binding.journalId).toBe(journalId);
		expect(storedRecords(reopened.getSessionFile()!)[0]).toMatchObject({ type: "session", journalId });

		await reopened.fork();
		expect(reopened.getJournalBinding().journalId).not.toBe(journalId);
		await expect(reopened.appendEntryConfirmed(binding, "late")).rejects.toThrow("no longer written here");
	});

	it("gives a journal without an id one that the first confirmation stores", async () => {
		const file = dir.join("older.jsonl");
		const timestamp = new Date().toISOString();
		const header = {
			type: "session",
			version: 3,
			id: "0197f3a0-0000-7000-8000-000000000001",
			timestamp,
			cwd: dir.path(),
		};
		const row = {
			type: "custom",
			id: "aaaaaaaa",
			parentId: null,
			timestamp,
			customType: "effect",
			data: { id: "42" },
		};
		await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(row)}\n`);

		const manager = await open(file);
		const binding = manager.getJournalBinding();
		await manager.confirmEntry(manager.getEntryReference(binding, row.id));
		const stored = storedRecords(file);
		expect(stored[0]).toMatchObject({ id: header.id, journalId: binding.journalId });
		expect(stored.slice(1)).toMatchObject([{ id: row.id, data: row.data }]);
		await manager.close();
		expect((await open(file)).getJournalBinding().journalId).toBe(binding.journalId);
	});

	it("stores the id a binding names when the journal is reloaded before its first confirmation", async () => {
		const manager = create(new FileSessionStorage());
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		const binding = manager.getJournalBinding();
		await manager.setSessionFile(file);

		await manager.appendEntryConfirmed(binding, "effect");
		expect(storedRecords(file)[0]).toMatchObject({ type: "session", journalId: binding.journalId });
		expect(manager.getJournalBinding().journalId).toBe(binding.journalId);
	});

	it("rejects a row that a conflict recovery stored in a sibling instead", async () => {
		const manager = create(new FileSessionStorage());
		const binding = manager.getJournalBinding();
		const seed = await manager.appendEntryConfirmed(binding, "seed");
		const seedReference = manager.getEntryReference(binding, seed.entryId);
		const file = manager.getSessionFile()!;
		const foreign = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "0197f3a0-0000-7000-8000-00000000000f",
			timestamp: new Date().toISOString(),
			cwd: dir.path(),
		})}\n`;
		await Bun.write(file, foreign);

		await expect(manager.appendEntryConfirmed(binding, "effect")).rejects.toThrow("no longer written here");
		await expect(manager.confirmEntry(seedReference)).rejects.toThrow("no longer written here");
		await manager.flush();
		expect(fs.readFileSync(file, "utf8")).toBe(foreign);
		const sibling = storedRecords(manager.getSessionFile()!);
		expect(sibling[0]?.id).not.toBe(binding.sessionId);
		expect(sibling.filter(record => record.type === "custom")).toMatchObject([
			{ customType: "seed" },
			{ customType: "effect" },
		]);

		// The session goes on, so the row it kept can be confirmed where it is now.
		const next = manager.getJournalBinding();
		const kept = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "effect");
		if (!kept) throw new Error("Expected the sibling to keep the row");
		expect((await manager.confirmEntry(manager.getEntryReference(next, kept.id))).binding).toBe(next);
	});

	it("refuses confirmations on a store that cannot say what is durable", async () => {
		const storage = new FileSessionStorage();
		Object.assign(storage, { syncDurable: undefined });
		const manager = create(storage);
		expect(manager.confirmsRows).toBe(false);
		const binding = manager.getJournalBinding();
		await expect(manager.appendEntryConfirmed(binding, "effect")).rejects.toBeInstanceOf(
			SessionDurabilityUnsupportedError,
		);
	});

	it("resolves on SQL storage once the row is committed", async () => {
		const client = new SQL(`sqlite:${dir.join("sessions.db")}`);
		try {
			const storage = await SqlSessionStorage.create({ client });
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			const receipt = await manager.appendEntryConfirmed(manager.getJournalBinding(), "effect", { id: "42" });
			const stored = await readStoredSession(client, "omp_session_files", manager.getSessionFile()!);
			expect(parseSessionContent(stored ?? "").entries.at(-1)).toMatchObject({
				id: receipt.entryId,
				customType: "effect",
				data: { id: "42" },
			});
			await manager.close();
		} finally {
			await client.end();
		}
	});

	it("refuses confirmations on a SQLite database that lives in memory", async () => {
		const client = new SQL("sqlite::memory:");
		try {
			const storage: SessionStorage = await SqlSessionStorage.create({ client });
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			expect(storage.volatile).toBe(true);
			expect(manager.confirmsRows).toBe(false);
			await expect(manager.appendEntryConfirmed(manager.getJournalBinding(), "effect")).rejects.toBeInstanceOf(
				SessionDurabilityUnsupportedError,
			);
			await manager.close();
		} finally {
			await client.end();
		}
	});

	it("writes no journalId until a caller asks for a binding", async () => {
		const manager = create(new FileSessionStorage());
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		expect("journalId" in storedRecords(file)[0]!).toBe(false);

		const binding = manager.getJournalBinding();
		await manager.appendEntryConfirmed(binding, "effect");
		expect(storedRecords(file)[0]).toMatchObject({ type: "session", journalId: binding.journalId });
	});

	it("keeps a withheld parent assignment out of rollover state and releases one copy across restart", async () => {
		const manager = create(new FileSessionStorage());
		manager.appendMessage({ role: "user", content: "the current assignment", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("work in progress"));
		const binding = manager.getJournalBinding();
		const reference = manager.appendWithheldMessage(
			binding,
			{
				role: "custom",
				customType: "irc:incoming",
				content: "the assignment still awaiting confirmation",
				display: true,
				details: { from: "Parent", fromParent: true },
				attribution: "agent",
				timestamp: Date.now(),
			},
			true,
			() => {},
		);
		const firstKept = manager.appendMessage(createAssistantMessage("finishing the current assignment"));
		const compactionId = manager.appendCompaction("rollover notes", undefined, firstKept, 100, {
			details: { kind: "experimental-context-rollover", version: 1 },
		});

		const live = JSON.stringify(manager.buildSessionContext().messages);
		expect(live).toContain("the current assignment");
		expect(live).not.toContain("the assignment still awaiting confirmation");
		const compaction = manager.getEntry(compactionId);
		if (compaction?.type !== "compaction" || !compaction.resume) throw new Error("Expected a stored resume record");
		const state = decodeReducerState(compaction.resume.reducers, modelContextReducer.id);
		if (!modelContextReducer.validate(state)) throw new Error("Expected valid model-context state");
		for (const entry of manager.getBranch().filter(entry => entry.id === firstKept || entry.id === compactionId)) {
			modelContextReducer.step(state, entry, { onPath: true });
		}
		const stored = JSON.stringify(modelContextReducer.read(state, Date.now(), undefined).messages);
		expect(stored).toContain("the current assignment");
		expect(stored).not.toContain("the assignment still awaiting confirmation");
		await manager.confirmEntry(reference);
		expect(manager.releaseWithheldRow(reference.entryId)).toBe(true);
		const released = JSON.stringify(buildSessionContext(manager.getEntries()).messages);
		expect(released.split("the assignment still awaiting confirmation")).toHaveLength(2);
		await manager.flush();
		const resumed = await open(manager.getSessionFile()!);
		const replay = JSON.stringify(resumed.buildSessionContext().messages);
		expect(replay.split("the assignment still awaiting confirmation")).toHaveLength(2);
		const complete = JSON.stringify(buildSessionContext(resumed.getEntries()).messages);
		expect(complete.split("the assignment still awaiting confirmation")).toHaveLength(2);
	});

	it("copies a withheld row only when the new compaction context omits it and deduplicates transcript replay after restart", async () => {
		const manager = create(new FileSessionStorage());
		const firstUser = manager.appendMessage({ role: "user", content: "first question", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("first answer"));
		const binding = manager.getJournalBinding();
		const reference = manager.appendWithheldMessage(
			binding,
			{
				role: "custom",
				customType: "confirmed-probe",
				content: "single withheld card",
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			},
			false,
			() => {},
		);
		manager.appendMessage({ role: "user", content: "second question", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("second answer"));

		manager.appendCompaction("early summary", undefined, firstUser, 50);
		expect(manager.getEntries().filter(entry => entry.copyOf === reference.entryId)).toHaveLength(0);

		manager.appendCompaction("native summary", undefined, firstUser, 100, {
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					model: "gpt-5",
					replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
				},
			},
		});
		const copies = manager.getEntries().filter(entry => entry.copyOf === reference.entryId);
		expect(copies).toHaveLength(1);
		expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain("single withheld card");

		await manager.confirmEntry(reference);
		expect(manager.releaseWithheldRow(reference.entryId)).toBe(true);
		await manager.flush();

		const resumed = await open(manager.getSessionFile()!);
		const modelContext = JSON.stringify(resumed.buildSessionContext().messages);
		const fullTranscript = JSON.stringify(resumed.buildSessionContext({ transcript: true }).messages);
		expect(modelContext.split("single withheld card")).toHaveLength(2);
		expect(fullTranscript.split("single withheld card")).toHaveLength(2);
	});
});
