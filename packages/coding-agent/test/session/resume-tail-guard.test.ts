/**
 * `c-resume-guard`: after a resume that read a session from its newest compaction on, each feature that reads the
 * older entries reads them first and gives the result it gives after a resume that read the session whole; a full
 * rewrite, a tree, a branch copy and a replication snapshot without them fail with the fence's error and change
 * nothing; after a full rewrite that patched an entry before the cut, the next resume reads the session whole; a
 * collab host sends its guests no record copy of an entry it does not replicate; appends, a compaction and a close
 * after the partial resume write the entries, ids and order the same steps write after a full one; a write that
 * recovers another writer's append reads the older entries first and keeps every entry, and one that meets a file
 * another writer holds or replaced, when the older entries no longer read, keeps its id, file and entry and writes
 * nothing; and a new entry id never equals an older entry's. Ids and the clock are fixed, and each open starts from
 * the same bytes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { formatPersistenceFailure } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { selectRpcEntries } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { fsError, installFullDisk, nextTurn } from "../helpers/refusing-session-stores";
import type { ResumeHistoryObservation } from "./resume-tail-observer";
import { semanticSessionValue, watchFullHistoryReads } from "./reducer-readers";
import {
	assistant,
	damageOlderLines,
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	type OpenedSession,
	openAgentSession,
	openFullReference,
	pathSince,
	REOPEN_IDS,
	recordsWithOffsets,
	rewriteCompaction,
	shapeOf,
	user,
} from "./resume-tail-fixture";

/** A tree as ids, children in order. */
function treeShape(nodes: readonly SessionTreeNode[]): unknown[] {
	return nodes.map(node => [node.entry.id, node.label ?? null, treeShape(node.children)]);
}

interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
	olderRequest: string;
}

async function fixture(dir: string): Promise<Fixture> {
	const undo = deterministic();
	const { file, olderRequest } = await generateEveryKindSession(dir);
	undo();
	return { dir, file, bytes: await Bun.file(file).bytes(), olderRequest };
}

/** Open the fixture's bytes by `storage` as a plain manager, ids and clock fixed; asserts the path it took. */
async function openManager(f: Fixture, storage: SessionStorage, expected: "partial" | "full"): Promise<SessionManager> {
	await Bun.write(f.file, f.bytes);
	const before = { ...SessionManager.transcriptLoads };
	const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
	expect(pathSince(before)).toBe(expected);
	return manager;
}

/** `feature` on an `AgentSession` over the fixture, once after a partial resume and once after a full one. */
async function onBothPaths<T>(f: Fixture, feature: (opened: OpenedSession) => Promise<T>): Promise<[T, T]> {
	const results: T[] = [];
	const identities: string[] = [];
	const leaves: (string | null)[] = [];
	for (const [storage, expected] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager =
			expected === "full"
				? await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true })
				: undefined;
		const semantic = manager ? watchFullHistoryReads(manager) : undefined;
		const opened = await openAgentSession(f.file, f.dir, storage, manager ? { sessionManager: manager } : {});
		try {
			expect(opened.path).toBe(expected);
			expect(opened.manager.isHistoryLoaded()).toBe(expected === "full");
			identities.push(JSON.stringify({ id: opened.manager.getSessionId(), header: opened.manager.getHeader() }));
			results.push(await feature(opened));
			semantic?.check();
			if (manager) {
				await manager.flush();
				const file = manager.getSessionFile()!;
				const oracle = await openFullReference(file, f.dir, await Bun.file(file).text());
				try {
					const leaf = manager.getLeafId();
					if (leaf === null) oracle.resetLeaf();
					else oracle.branch(leaf);
					expect(semanticSessionValue(manager.getTree())).toEqual(semanticSessionValue(oracle.getTree()));
					expect(semanticSessionValue(manager.getBranch())).toEqual(semanticSessionValue(oracle.getBranch()));
					expect(semanticSessionValue(manager.snapshotForReplication().entries)).toEqual(
						semanticSessionValue(oracle.snapshotForReplication().entries),
					);
					expect(manager.buildSessionContext({ transcript: true })).toEqual(
						oracle.buildSessionContext({ transcript: true }),
					);
				} finally {
					await oracle.close();
				}
				semantic?.check();
			}
			leaves.push(opened.manager.getLeafId());
		} finally {
			semantic?.restore();
			await opened.close();
			undo();
		}
	}
	expect(identities[0]).toBe(identities[1]);
	expect(leaves[0]).toBe(leaves[1]);
	return [results[0]!, results[1]!];
}

/** The entries `manager` holds, bodies included, as the file would write them. */
function entriesJson(manager: SessionManager): string {
	return JSON.stringify(manager.getEntries());
}

/** Intercept only the full recovery snapshot, not the normal capped prefix or any startup window. */
class RecoveryReadStorage extends FileSessionStorage {
	constructor(readonly recoveryEnd: number) {
		super();
	}
	recoveryReads = 0;
	readRecovery: ((chunks: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>) | undefined;

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		const chunks =
			view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
		if (view !== "stored" || fromByte !== 0 || maxBytes !== this.recoveryEnd) return chunks;
		this.recoveryReads++;
		return this.readRecovery?.(chunks) ?? chunks;
	}

	/** Hold only after the snapshot's bytes and native end-of-read checks have completed. */
	holdRecoverySnapshot() {
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		this.readRecovery = async function* (chunks) {
			yield* chunks;
			held.resolve();
			await release.promise;
		};
		return { held, release };
	}
}

/** A real file append whose acknowledgement is held after the bytes land, like a slow indexed backend. */
class PendingRecoveryStorage extends RecoveryReadStorage {
	readonly defersSyncPublish = true;
	readonly appended = Promise.withResolvers<void>();
	readonly confirmation = Promise.withResolvers<void>();
	holdNext = true;

	override openWriter(file: string, options?: { flags?: "a" | "w"; onError?: (error: Error) => void }) {
		const writer = super.openWriter(file, options);
		const flush = writer.flush.bind(writer);
		writer.flush = async () => {
			await flush();
			if (!this.holdNext) return;
			this.holdNext = false;
			this.appended.resolve();
			await this.confirmation.promise;
		};
		return writer;
	}

	// Full file publishes have already landed synchronously; only the selected append acknowledgement is held.
	confirmWrites(): Promise<void> {
		return Promise.resolve();
	}

	existsConfirmedSync(file: string): boolean {
		return this.existsSync(file);
	}
}

describe("c-resume-guard: features after a partial resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["inserted junk", "overwritten record"] as const)(
		"recovers %s on the first history read with full-open entries, leaf, identity and next-write repair",
		async damage => {
			using dir = TempDir.createSync("@omp-resume-history-recovery-");
			const f = await fixture(dir.path());
			f.bytes = await damageOlderLines(f.file, damage);
			const reset = deterministic(REOPEN_IDS);
			let manager: SessionManager | undefined;
			let full: SessionManager | undefined;
			try {
				full = await openManager(f, new FullReadStorage(), "full");
				const expected = entriesJson(full);
				const header = JSON.stringify(full.getHeader());
				const leaf = full.getLeafId();
				expect(full.loadedMalformedRecords).toBe(1);
				await full.close();
				full = undefined;
				const before = { ...SessionManager.transcriptLoads };
				manager = await openManager(f, new FileSessionStorage(), "partial");
				const identity = manager.getSessionId();
				const events: string[] = [];
				manager.onEntryAppended = entry => events.push(entry.id);
				expect(manager.loadedMalformedRecords).toBe(0);
				expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(0);
				await Promise.all([manager.loadHistory(), manager.loadHistory()]);
				expect(manager.isHistoryLoaded()).toBe(true);
				expect(entriesJson(manager)).toBe(expected);
				expect(manager.getLeafId()).toBe(leaf);
				expect(JSON.stringify(manager.getHeader())).toBe(header);
				expect(manager.getSessionId()).toBe(identity);
				expect(manager.loadedMalformedRecords).toBe(1);
				expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(1);
				expect(SessionManager.transcriptLoads.history - before.history).toBe(1);
				await manager.loadHistory();
				expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(1);
				expect(events).toEqual([]);
				expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
				const appended = manager.appendMessage(user("the first write repairs the damaged older line"));
				expect(events).toEqual([appended]);
				const repaired = entriesJson(manager);
				expect(manager.getEntries().filter(entry => entry.id === appended)).toHaveLength(1);
				await manager.close();
				manager = undefined;
				full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
				expect(full.loadedMalformedRecords).toBe(0);
				expect(full.getSessionId()).toBe(identity);
				expect(full.getLeafId()).toBe(appended);
				expect(entriesJson(full)).toBe(repaired);
			} finally {
				await manager?.close();
				await full?.close();
				reset();
			}
		},
		120_000,
	);

	it("takes the full parser's current older entries when older bytes change but the proven window stays identical", async () => {
		using dir = TempDir.createSync("@omp-resume-current-prefix-");
		const f = await fixture(dir.path());
		f.bytes = await damageOlderLines(f.file, "inserted junk");
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		let full: SessionManager | undefined;
		try {
			const text = await Bun.file(f.file).text();
			const changed = text.replace('"content":"request 1"', '"content":"REQUEST 1"');
			expect(changed).not.toBe(text);
			expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(text));
			await Bun.write(f.file, changed);
			full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
			await manager.loadHistory();
			expect(entriesJson(manager)).toBe(entriesJson(full));
			expect(manager.getEntry(f.olderRequest)).toEqual(full.getEntry(f.olderRequest));
			expect(manager.getLeafId()).toBe(full.getLeafId());
			expect(manager.getHeader()).toEqual(full.getHeader());
			expect(await Bun.file(f.file).text()).toBe(changed);
		} finally {
			await full?.close();
			await manager.close();
		}
	}, 120_000);

	it.each([
		"peer rewrite",
		"same-size suffix",
		"same-size compaction",
		"same-size cwd",
		"same-size link",
		"truncation",
	] as const)(
		"rejects recovery after %s and leaves the stored bytes and live identity unchanged",
		async change => {
			using dir = TempDir.createSync("@omp-resume-recovery-proof-");
			const f = await fixture(dir.path());
			if (change === "same-size link") {
				const [first] = await recordsWithOffsets(f.file);
				if (!first || first.entry.type !== "session") throw new Error("Expected the fixture's header");
				await Bun.write(
					f.file,
					(await Bun.file(f.file).text()).replace(
						first.line,
						JSON.stringify({ ...first.entry, parentSession: "parent-a" }),
					),
				);
			}
			f.bytes = await damageOlderLines(f.file, "inserted junk");
			const manager = await openManager(f, new FileSessionStorage(), "partial");
			const identity = manager.getSessionId();
			const header = JSON.stringify(manager.getHeader());
			const leaf = manager.getLeafId();
			try {
				if (change === "peer rewrite") {
					const peer = await SessionManager.open(f.file, f.dir, new FullReadStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						const note = peer
							.getEntries()
							.find(entry => entry.type === "custom_message" && entry.content === "note 1");
						if (!note) throw new Error("Expected the older note");
						await peer.patchEntries([{ entryId: note.id, entry: { content: "note changed by a peer" } }]);
						await peer.rewriteEntries();
					} finally {
						await peer.close();
					}
				} else if (change === "same-size compaction") {
					const newest = (await recordsWithOffsets(f.file)).findLast(record => record.entry.type === "compaction");
					if (!newest) throw new Error("Expected a compaction");
					await rewriteCompaction(f.file, newest.entry.id, entry => {
						entry.summary = "SUMMARY TWO";
					});
				} else if (change === "truncation") {
					await Bun.write(f.file, f.bytes.subarray(0, f.bytes.length - 32));
				} else {
					const text = await Bun.file(f.file).text();
					const changed =
						change === "same-size suffix"
							? text.replace("the last answer", "THE LAST ANSWER")
							: change === "same-size link"
								? text.replace('"parentSession":"parent-a"', '"parentSession":"parent-b"')
								: text.replace(
										JSON.stringify(f.dir),
										JSON.stringify(`${f.dir.slice(0, -1)}${f.dir.endsWith("x") ? "y" : "x"}`),
									);
					expect(changed).not.toBe(text);
					expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(text));
					await Bun.write(f.file, changed);
				}
				const stored = await Bun.file(f.file).bytes();
				if (change.startsWith("same-size")) expect(stored.length).toBe(f.bytes.length);
				for (let attempt = 0; attempt < 2; attempt++) {
					await expect(manager.loadHistory()).rejects.toThrow(
						`The entries before the newest compaction's cut of ${f.file} do not match its resume record: the session was rewritten since it was read.`,
					);
					expect(manager.isHistoryLoaded()).toBe(false);
					expect(manager.getSessionId()).toBe(identity);
					expect(manager.getLeafId()).toBe(leaf);
					expect(JSON.stringify(manager.getHeader())).toBe(header);
					expect(await Bun.file(f.file).bytes()).toEqual(stored);
				}
			} finally {
				await manager.close();
			}
		},
		120_000,
	);

	// If this regresses, a write of a session read from its newest compaction's cut on that another writer holds moves
	// the session to a sibling under a new id before the entries before the cut are read, and that read then fails: the
	// manager names a session no file holds, and its entry is in no file.
	it("keeps its id, file and entry when a holder rewrote the entries before the cut it would move off with", async () => {
		using dir = TempDir.createSync("@omp-resume-held-rewritten-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		const identity = manager.getSessionId();
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		// A holder with complete history rewrites an entry before the cut, and keeps the session's writer slot.
		const holder = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
		try {
			const note = holder.getEntries().find(entry => entry.type === "custom_message" && entry.content === "note 1");
			if (!note) throw new Error("Expected the older note");
			await holder.patchEntries([{ entryId: note.id, entry: { content: "note changed by the holder" } }]);
			await holder.rewriteEntries();
			const stored = await Bun.file(f.file).bytes();
			const names = (await fs.readdir(f.dir)).sort();
			const appended = manager.appendMessage(user("a request while the holder holds the session"));
			const rewritten = `The entries before the newest compaction's cut of ${f.file} do not match its resume record: the session was rewritten since it was read.`;
			for (const write of [() => manager.flush(), () => manager.close()]) {
				await expect(write()).rejects.toThrow(rewritten);
				expect(manager.isHistoryLoaded()).toBe(false);
				expect(manager.getSessionId()).toBe(identity);
				expect(manager.getSessionFile()).toBe(f.file);
				expect(manager.getLeafId()).toBe(appended);
				expect(notices).toEqual([]);
				expect(await Bun.file(f.file).bytes()).toEqual(stored);
				expect((await fs.readdir(f.dir)).sort()).toEqual(names);
			}
		} finally {
			await holder.close();
			await manager.close().catch(() => undefined);
		}
	}, 120_000);

	// If this regresses, a session read from its newest compaction's cut on cannot keep an entry another writer appended
	// without the session's lease: that entry's parent lies before the cut, so the whole rewrite that keeps it meets the
	// history fence, and flush rejects with the session's own next entry in no file.
	it("keeps an entry a writer without the lease appended, and its own next one, reading the older entries first", async () => {
		using dir = TempDir.createSync("@omp-resume-contested-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		const identity = manager.getSessionId();
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		const records = await recordsWithOffsets(f.file);
		const last = records.at(-1)!.entry as SessionEntry;
		// An older build, which claims nothing, appends a turn on a branch from a request before the cut.
		const foreign = {
			type: "message",
			id: "f0e1d2c3",
			parentId: f.olderRequest,
			timestamp: last.timestamp,
			message: user("a turn a writer without the lease appended"),
		};
		await fs.appendFile(f.file, `${JSON.stringify(foreign)}\n`);
		try {
			const appended = manager.appendMessage(user("the next request after the other writer's"));
			await manager.flush();
			expect(notices).toEqual([]);
			expect(manager.getSessionId()).toBe(identity);
			expect(manager.getSessionFile()).toBe(f.file);
			expect(manager.isHistoryLoaded()).toBe(true);
			const full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
			try {
				expect(full.getEntries().map(entry => entry.id)).toEqual([
					...records.slice(1).map(record => (record.entry as SessionEntry).id),
					foreign.id,
					appended,
				]);
				expect(full.getLeafId()).toBe(appended);
				expect(entriesJson(full)).toBe(entriesJson(manager));
			} finally {
				await full.close();
			}
		} finally {
			await manager.close();
		}
	}, 120_000);

	// If this regresses, a session read from its newest compaction's cut on whose file another session now holds moves
	// to a sibling under a new id before it reads the entries before the cut, which that file no longer holds: the
	// manager names a sibling nothing was written to, and flush reports the fence instead of the replacement.
	it("keeps its id, file and entry, and the other session's bytes, when another session replaced its file", async () => {
		using dir = TempDir.createSync("@omp-resume-replaced-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		const identity = manager.getSessionId();
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		const otherHeader = {
			type: "session",
			version: 3,
			id: "01a2f000-0000-7000-8000-0000000000aa",
			timestamp: "2026-11-01T00:00:00.000Z",
			cwd: f.dir,
		};
		const other = `${JSON.stringify(otherHeader)}\n`;
		await Bun.write(f.file, other);
		const names = (await fs.readdir(f.dir)).sort();
		try {
			const appended = manager.appendMessage(user("a request after another session took the file"));
			const replaced = `The entries before the newest compaction's cut of ${f.file} do not match its resume record: the session was rewritten since it was read.`;
			for (const write of [() => manager.flush(), () => manager.close()]) {
				await expect(write()).rejects.toThrow(replaced);
				expect(manager.isHistoryLoaded()).toBe(false);
				expect(manager.getSessionId()).toBe(identity);
				expect(manager.getSessionFile()).toBe(f.file);
				expect(manager.getLeafId()).toBe(appended);
				expect(notices).toEqual([]);
				expect(await Bun.file(f.file).text()).toBe(other);
				expect((await fs.readdir(f.dir)).sort()).toEqual(names);
			}
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 120_000);

	it("allows a title-slot change and a retained title append without treating either as a header rewrite", async () => {
		using dir = TempDir.createSync("@omp-resume-recovery-title-");
		const f = await fixture(dir.path());
		f.bytes = await damageOlderLines(f.file, "inserted junk");
		const reset = deterministic(REOPEN_IDS);
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		let full: SessionManager | undefined;
		try {
			const identity = manager.getSessionId();
			await manager.setSessionName("A title changed after partial open", "user");
			const leaf = manager.getLeafId();
			const bytes = await Bun.file(f.file).bytes();
			full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
			await manager.loadHistory();
			expect(entriesJson(manager)).toBe(entriesJson(full));
			expect(manager.getSessionId()).toBe(identity);
			expect(manager.getLeafId()).toBe(leaf);
			expect(manager.getHeader()).toEqual(full.getHeader());
			expect(manager.getSessionName()).toBe("A title changed after partial open");
			expect(await Bun.file(f.file).bytes()).toEqual(bytes);
		} finally {
			await full?.close();
			await manager.close();
			reset();
		}
	}, 120_000);

	it("waits for pending confirmations during recovery and preserves appends before and after the proven window exactly once", async () => {
		using dir = TempDir.createSync("@omp-resume-recovery-pending-");
		const f = await fixture(dir.path());
		f.bytes = await damageOlderLines(f.file, "inserted junk");
		const storage = new PendingRecoveryStorage(f.bytes.length);
		const { held, release } = storage.holdRecoverySnapshot();
		const reset = deterministic(REOPEN_IDS);
		const manager = await openManager(f, storage, "partial");
		let full: SessionManager | undefined;
		let loading: Promise<void> | undefined;
		try {
			const identity = manager.getSessionId();
			const events: string[] = [];
			manager.onEntryAppended = entry => events.push(entry.id);
			const first = manager.appendMessage(user("an append with a pending confirmation before the read"));
			await storage.appended.promise;
			const second = manager.appendMessage(user("an append confirmed ahead of it"));
			let complete = false;
			loading = manager.loadHistory().then(() => {
				complete = true;
			});
			await held.promise;
			const third = manager.appendMessage(user("an append while the recovery snapshot is held"));
			release.resolve();
			await nextTurn();
			expect(complete).toBe(false);
			expect(manager.isHistoryLoaded()).toBe(false);
			storage.confirmation.resolve();
			await loading;
			expect(manager.getSessionId()).toBe(identity);
			expect(manager.getLeafId()).toBe(third);
			expect(events).toEqual([first, second, third]);
			const expected = entriesJson(manager);
			for (const id of events) expect(manager.getEntries().filter(entry => entry.id === id)).toHaveLength(1);
			expect(storage.recoveryReads).toBe(1);
			// The basis ends at open, not at an append's durable or issued frontier.
			full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
			expect(entriesJson(full)).toBe(expected);
			await full.close();
			full = undefined;
			const last = manager.appendMessage(user("a write after recovery repairs the malformed prefix"));
			await manager.flush();
			const repaired = entriesJson(manager);
			full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
			expect(full.loadedMalformedRecords).toBe(0);
			expect(full.getSessionId()).toBe(identity);
			expect(full.getLeafId()).toBe(last);
			expect(entriesJson(full)).toBe(repaired);
		} finally {
			release.resolve();
			storage.confirmation.resolve();
			await loading;
			await full?.close();
			await manager.close();
			reset();
		}
	}, 120_000);

	it.each(["refused", "torn"] as const)(
		"retains a %s append made during recovery and repairs it with every entry exactly once on the next write",
		async failure => {
			using dir = TempDir.createSync("@omp-resume-recovery-refused-");
			const f = await fixture(dir.path());
			f.bytes = await damageOlderLines(f.file, "inserted junk");
			const storage = new RecoveryReadStorage(f.bytes.length);
			const { held, release } = storage.holdRecoverySnapshot();
			const reset = deterministic(REOPEN_IDS);
			const manager = await openManager(f, storage, "partial");
			const disk = installFullDisk(file => file.startsWith(f.dir), false);
			const openWriter = storage.openWriter.bind(storage);
			let tearNext = failure === "torn";
			if (tearNext) {
				vi.spyOn(storage, "openWriter").mockImplementation((file, options): SessionStorageWriter => {
					const writer = openWriter(file, options);
					const appendSync = writer.appendSync!.bind(writer);
					writer.appendSync = line => {
						if (!tearNext) return appendSync(line);
						tearNext = false;
						appendSync(line.slice(0, Math.floor(line.length / 2)));
						throw fsError("ENOSPC", "An append stopped halfway through its record");
					};
					return writer;
				});
			}
			let loading: Promise<void> | undefined;
			let full: SessionManager | undefined;
			try {
				const identity = manager.getSessionId();
				const events: string[] = [];
				manager.onEntryAppended = entry => events.push(entry.id);
				loading = manager.loadHistory();
				await held.promise;
				disk.full = failure === "refused";
				const retained = manager.appendMessage(user("the entry retained after a failed append"));
				expect(await Bun.file(f.file).text()).not.toContain('"content":"the entry retained after a failed append"');
				release.resolve();
				await loading;
				expect(manager.getEntry(retained)?.parentId).not.toBeUndefined();
				expect(manager.getLeafId()).toBe(retained);
				expect(events).toEqual([retained]);
				disk.full = false;
				const next = manager.appendMessage(user("the next write heals the retained append and malformed prefix"));
				await manager.flush();
				const expected = entriesJson(manager);
				for (const id of [retained, next]) {
					expect(manager.getEntries().filter(entry => entry.id === id)).toHaveLength(1);
				}
				expect(events).toEqual([retained, next]);
				expect(manager.getSessionId()).toBe(identity);
				full = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
				expect(full.loadedMalformedRecords).toBe(0);
				expect(full.getSessionId()).toBe(identity);
				expect(full.getLeafId()).toBe(next);
				expect(entriesJson(full)).toBe(expected);
			} finally {
				disk.full = false;
				release.resolve();
				await loading;
				await full?.close();
				await manager.close();
				reset();
			}
		},
		120_000,
	);

	it("does not splice an old recovery into a session switched while the proof read is held", async () => {
		using dir = TempDir.createSync("@omp-resume-recovery-switch-");
		const f = await fixture(dir.path());
		const other = await fixture(dir.join("other"));
		f.bytes = await damageOlderLines(f.file, "inserted junk");
		const storage = new RecoveryReadStorage(f.bytes.length);
		const { held, release } = storage.holdRecoverySnapshot();
		const manager = await openManager(f, storage, "partial");
		const before = { ...SessionManager.transcriptLoads };
		let loading: Promise<void> | undefined;
		try {
			loading = manager.loadHistory();
			await held.promise;
			await manager.setSessionFile(other.file);
			await manager.loadHistory();
			const switched = JSON.stringify({
				file: manager.getSessionFile(),
				header: manager.getHeader(),
				leaf: manager.getLeafId(),
				entries: manager.getEntries(),
			});
			const historyLoads = SessionManager.transcriptLoads.history;
			release.resolve();
			await loading;
			expect(
				JSON.stringify({
					file: manager.getSessionFile(),
					header: manager.getHeader(),
					leaf: manager.getLeafId(),
					entries: manager.getEntries(),
				}),
			).toBe(switched);
			expect(SessionManager.transcriptLoads.history).toBe(historyLoads);
			expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(1);
			expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
			expect(await Bun.file(other.file).bytes()).toEqual(other.bytes);
		} finally {
			release.resolve();
			await loading;
			await manager.close();
		}
	}, 120_000);

	it("rejects truncation during the recovery snapshot instead of publishing its parsed prefix", async () => {
		using dir = TempDir.createSync("@omp-resume-recovery-truncated-");
		const f = await fixture(dir.path());
		f.bytes = await damageOlderLines(f.file, "inserted junk");
		const storage = new RecoveryReadStorage(f.bytes.length);
		storage.readRecovery = async function* (chunks) {
			let truncated = false;
			for await (const chunk of chunks) {
				yield chunk;
				if (truncated) continue;
				truncated = true;
				await fs.truncate(f.file, Math.floor(chunk.byteLength / 2));
			}
		};
		const manager = await openManager(f, storage, "partial");
		try {
			await expect(manager.loadHistory()).rejects.toThrow("do not match its resume record");
			expect(manager.isHistoryLoaded()).toBe(false);
			const stored = await Bun.file(f.file).bytes();
			expect(stored).toEqual(f.bytes.subarray(0, stored.length));
			expect(stored.length).toBeLessThan(f.bytes.length);
			await manager.close();
			expect(await Bun.file(f.file).bytes()).toEqual(stored);
		} finally {
			await manager.close();
		}
	}, 120_000);

	it.each(["ENOENT", "EISDIR"] as const)(
		"preserves the recovery reader's native %s error without replacing it with a record disagreement",
		async code => {
			using dir = TempDir.createSync("@omp-resume-recovery-read-error-");
			const f = await fixture(dir.path());
			f.bytes = await damageOlderLines(f.file, "inserted junk");
			const storage = new RecoveryReadStorage(f.bytes.length);
			const saved = `${f.file}.saved`;
			let nativeError: unknown;
			storage.readRecovery = async function* (chunks) {
				// Both failures come from the native recovery read opening/reading the actual session path.
				// A directory exercises generic I/O propagation even when the test process can bypass permissions.
				await fs.rename(f.file, saved);
				try {
					if (code === "EISDIR") await fs.mkdir(f.file);
					yield* chunks;
				} catch (error) {
					nativeError = error;
					throw error;
				} finally {
					if (code === "EISDIR") await fs.rmdir(f.file);
					await fs.rename(saved, f.file);
				}
			};
			const manager = await openManager(f, storage, "partial");
			try {
				const loading = manager.loadHistory();
				await expect(loading).rejects.toMatchObject({ code });
				await expect(loading).rejects.toBe(nativeError);
				expect(manager.isHistoryLoaded()).toBe(false);
				expect(storage.recoveryReads).toBe(1);
				expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
				storage.readRecovery = undefined;
				await manager.loadHistory();
				expect(manager.getEntries().some(entry => entry.id === f.olderRequest)).toBe(true);
			} finally {
				await manager.close();
			}
		},
		120_000,
	);

	// If this regresses, a batch whose repair began and then failed at its read of the older entries reads as a
	// batch no repair was attempted for, in the error flush() and close() report and in the notice.
	it("reports a batch whose repair failed reading the older entries as a repair that failed", async () => {
		using dir = TempDir.createSync("@omp-resume-batch-history-unread-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		try {
			const heard: string[] = [];
			manager.onPersistenceError((error, batch) => heard.push(formatPersistenceFailure(error, batch)));
			const unread = new Error("older entries unreadable");
			const leaf = manager.getLeafId();
			// The batch's publish reads the older entries first, and so does the repair after it.
			const load = vi.spyOn(manager, "loadHistory").mockRejectedValue(unread);
			const failure = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry("batch-over-unread-history", {}))
				.catch((error: unknown) => error);
			load.mockRestore();

			expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
			const indeterminate = failure as SessionPersistenceIndeterminateError;
			expect(indeterminate.operationError).toBe(unread);
			expect(indeterminate.recoveryErrors).toHaveLength(1);
			expect(indeterminate.recoveryErrors[0]).toBe(unread);
			expect({ repairAttempted: indeterminate.repairAttempted, message: indeterminate.message }).toEqual({
				repairAttempted: true,
				message:
					'Session persistence is indeterminate after "older entries unreadable" and authoritative repair failed.',
			});
			// What the notice says happened: the batch is rolled back out of memory, and its repair failed.
			expect(manager.getLeafId()).toBe(leaf);
			expect(heard).toEqual([
				"Session persistence failed: a batch of session entries was not kept. It was removed from memory, and no write retries it. Authoritative repair failed: the session store may not match memory. older entries unreadable",
			]);
			await manager.recoverPersistenceFromCurrentState();
			expect(manager.getPersistenceFailure()).toBeUndefined();
		} finally {
			await manager.close();
		}
	}, 120_000);

	it.each(["intact", "inserted junk", "overwritten record"] as const)(
		"give the results of a full resume: tree, branch switch, rewind, fork, export, --restore, replication (%s)",
		async damage => {
			using dir = TempDir.createSync("@omp-resume-tail-guard-");
			const f = await fixture(dir.path());
			if (damage !== "intact") f.bytes = await damageOlderLines(f.file, damage);

			// A branch switch onto an entry before the cut (`/tree`, an RPC or extension navigation).
			const [navPartial, navFull] = await onBothPaths(f, async ({ session, manager }) => {
				const result = await session.navigateTree(f.olderRequest);
				return JSON.stringify({ result, leaf: manager.getLeafId(), messages: session.messages });
			});
			expect(navPartial).toBe(navFull);

			// The tree views and the RPC `get_tree` read the whole tree.
			const [treePartial, treeFull] = await onBothPaths(f, async ({ manager }) => {
				await manager.loadHistory();
				return JSON.stringify(treeShape(manager.getTree()));
			});
			expect(treePartial).toBe(treeFull);

			// Rewind to an older request (the user message selector): a new session with the path up to it.
			const [rewindPartial, rewindFull] = await onBothPaths(f, async ({ session, manager }) => {
				const result = await session.branch(f.olderRequest);
				return JSON.stringify({ result, entries: manager.getEntries(), leaf: manager.getLeafId() });
			});
			expect(rewindPartial).toBe(rewindFull);

			// Fork: a new session file with every entry.
			const [forkPartial, forkFull] = await onBothPaths(f, async ({ session, manager }) => {
				expect(await session.fork()).toBe(true);
				return entriesJson(manager);
			});
			expect(forkPartial).toBe(forkFull);

			// HTML export, which share uploads.
			const [htmlPartial, htmlFull] = await onBothPaths(f, async ({ session }) => {
				const out = path.join(f.dir, "export.html");
				await session.exportToHtml(out);
				return Bun.file(out).text();
			});
			expect(htmlPartial).toBe(htmlFull);

			// `--restore` reads the branch and the spawn records anywhere in the session.
			const [restorePartial, restoreFull] = await onBothPaths(f, async ({ session, manager }) => {
				const outcome = await restoreSession(session, { storage: manager.getStorage() });
				return JSON.stringify({ outcome, loaded: manager.isHistoryLoaded() });
			});
			expect(restorePartial).toBe(restoreFull);

			// Replication (a collab guest's join): the snapshot holds every entry.
			const [replicaPartial, replicaFull] = await onBothPaths(f, async ({ manager }) => {
				await manager.loadHistory();
				const snapshot = manager.snapshotForReplication();
				return JSON.stringify(snapshot.entries);
			});
			expect(replicaPartial).toBe(replicaFull);
		},
		300_000,
	);

	it.each(["intact", "inserted junk", "overwritten record"] as const)(
		"give the RPC entry listings of a full resume (%s)",
		async damage => {
			using dir = TempDir.createSync("@omp-resume-tail-rpc-");
			const f = await fixture(dir.path());
			const preparedOutput = dir.join("rpc-prepared.jsonl");
			const preparer = await startRpc(f.file, f.dir, preparedOutput, true);
			await preparer.stop();
			const preparations = Bun.JSONL.parse(await Bun.file(preparedOutput).text()) as ResumeHistoryObservation[];
			const prepared = preparations.find(observation => observation.phase === "prepared");
			if (!prepared?.recordDigest)
				throw new Error("The actual RPC child must build a record under its own declarations");
			f.bytes = damage === "intact" ? await Bun.file(f.file).bytes() : await damageOlderLines(f.file, damage);
			const undo = deterministic(REOPEN_IDS);
			const full = await openManager(f, new FullReadStorage(), "full");
			const expected = {
				entries: shapeOf(selectRpcEntries(full.getEntries(), full.getLeafId()).entries),
				tree: treeShape(full.getTree()),
				// `get_branch_messages` lists every request the session holds, in file order, on any branch.
				branchRequests: full
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
							? [entry.message.content]
							: [],
					),
			};
			await full.close();
			undo();
			await Bun.write(f.file, f.bytes);

			const output = dir.join("rpc-observed.jsonl");
			const rpc = await startRpc(f.file, f.dir, output);
			try {
				const observations = Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHistoryObservation[];
				const startup = observations.filter(observation => observation.phase === "session_start");
				expect(startup).toHaveLength(1);
				expect(startup[0]).toMatchObject({
					loaded: false,
					loads: { partial: 1, full: 0, history: 0 },
					fences: 0,
					recordDigest: prepared.recordDigest,
				});
				// startRpc awaited this local command after every startup hook, without issuing a model request.
				expect(observations.at(-1)).toMatchObject({
					phase: "status",
					loaded: false,
					loads: { partial: 1, full: 0, history: 0 },
					fences: 0,
					recordDigest: prepared.recordDigest,
				});
				const listed = await rpc.getEntries();
				const { tree } = await rpc.getTree();
				const branch = await rpc.getBranchMessages();
				expect(shapeOf(listed.entries).slice(0, expected.entries.length)).toEqual(expected.entries);
				const fileIds = new Set(listed.entries.slice(0, expected.entries.length).map(entry => entry.id));
				expect(treeShape(within(tree, fileIds))).toEqual(expected.tree);
				expect(branch.map(message => message.text).slice(0, expected.branchRequests.length)).toEqual(
					expected.branchRequests,
				);
				await rpc.promptAndWait("/resume-reader-status");
				const after = (Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHistoryObservation[]).at(-1)!;
				expect(after).toMatchObject({
					phase: "status",
					loaded: true,
					loads: { partial: 1, full: 0, history: 1 },
					fences: 0,
				});
				expect(after.loads.recovery).toBe(damage === "intact" ? 0 : 1);
			} finally {
				await rpc.stop();
			}
		},
		120_000,
	);

	it("refuse a full rewrite, a tree, a branch copy and a replication snapshot without the older entries, writing nothing", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-refuse-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		const fenceHits = SessionManager.historyFenceHits.total;
		// An on-demand load that does nothing: every full rewrite then meets the guard.
		vi.spyOn(manager, "loadHistory").mockResolvedValue(undefined);
		await expect(manager.rewriteEntries()).rejects.toBeInstanceOf(SessionHistoryNotLoadedError);
		expect(() => manager.getTree()).toThrow(SessionHistoryNotLoadedError);
		expect(() => manager.snapshotForReplication()).toThrow(SessionHistoryNotLoadedError);
		expect(() => manager.createBranchedSession(manager.getLeafId()!)).toThrow(SessionHistoryNotLoadedError);
		expect(SessionManager.historyFenceHits.total - fenceHits).toBe(4);
		expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
		vi.restoreAllMocks();
		await manager.close();
		expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
	}, 60_000);

	it.each(["intact", "inserted junk", "overwritten record"] as const)(
		"rewrite the file as a full resume rewrites it (%s)",
		async damage => {
			using dir = TempDir.createSync("@omp-resume-tail-rewrite-");
			const f = await fixture(dir.path());
			if (damage !== "intact") f.bytes = await damageOlderLines(f.file, damage);
			const written: Uint8Array[] = [];
			for (const [storage, expected] of [
				[new FileSessionStorage(), "partial"],
				[new FullReadStorage(), "full"],
			] as const) {
				const undo = deterministic(REOPEN_IDS);
				const manager = await openManager(f, storage, expected);
				await manager.rewriteEntries();
				await manager.close();
				undo();
				written.push(await Bun.file(f.file).bytes());
			}
			expect(Buffer.from(written[0]!).equals(Buffer.from(written[1]!))).toBe(true);
		},
		60_000,
	);

	it("append turns, compact and close as after a full resume: a full open reads the same entries, ids and order", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-append-");
		const f = await fixture(dir.path());
		const written: string[] = [];
		const recorded: boolean[] = [];
		for (const [storage, expected] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			const manager = await openManager(f, storage, expected);
			// Ids count from the first append: the two loads draw differently from the generator before it.
			const undo = deterministic(REOPEN_IDS);
			manager.appendMessage(user("after the resume"));
			const kept = manager.appendMessage(assistant("answer after the resume", "anthropic"));
			manager.appendMessage(user("one more"));
			const compactionId = manager.appendCompaction("summary three", undefined, kept, 1000);
			manager.appendMessage(user("after the new compaction"));
			await manager.close();
			const reread = await openManager(
				{ ...f, bytes: await Bun.file(f.file).bytes() },
				new FullReadStorage(),
				"full",
			);
			// The entries, ids and order, the new compaction's resume record aside.
			const entries = reread.getEntries().map(entry => {
				if (entry.id !== compactionId || entry.type !== "compaction") return entry;
				recorded.push(entry.resume !== undefined);
				const { resume: _resume, ...rest } = entry;
				return rest;
			});
			written.push(JSON.stringify(entries));
			await reread.close();
			undo();
		}
		expect(written[0]).toBe(written[1]);
		// The next compaction composes the prior states with the intervening entries on both paths.
		expect(recorded).toEqual([true, true]);
		const reopened = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		expect(reopened.isHistoryLoaded()).toBe(false);
		await reopened.close();
	}, 120_000);

	it("mints another id when the generator first gives an older entry's id", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-ids-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		// The id set may hold the older request's id: its entry is fenced until the older entries are read.
		expect(() => manager.getEntry(f.olderRequest)).toThrow(SessionHistoryNotLoadedError);
		const fresh = "0000aaaa";
		const uuids = [`00000000-0000-4000-8000-0000${f.olderRequest}`, `00000000-0000-4000-8000-0000${fresh}`];
		vi.spyOn(crypto, "randomUUID").mockImplementation(
			() => uuids.shift() as `${string}-${string}-${string}-${string}-${string}`,
		);
		const id = manager.appendMessage(user("a new request"));
		expect(id).not.toBe(f.olderRequest);
		expect(id).toBe(fresh);
		vi.restoreAllMocks();
		await manager.close();
	}, 60_000);

	it("reads the session whole after a full rewrite that patched an entry before the cut, and gives the patched content", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-patched-");
		const f = await fixture(dir.path());
		const whole = await openManager(f, new FullReadStorage(), "full");
		// The first round's note, an extension's message on the path before the cut, which the records carry.
		const note = whole
			.getEntries()
			.find(
				entry =>
					entry.type === "custom_message" &&
					entry.customType === "test.resume-tail.note" &&
					entry.content === "note 1",
			);
		if (!note) throw new Error("Expected the first round's note");
		await whole.patchEntries([{ entryId: note.id, entry: { content: "note 1, patched" } }]);
		// A full rewrite writes the patch into the entry's line and leaves out the record of each compaction after it,
		// which describes the entry as it was.
		await whole.rewriteEntries();
		await whole.close();
		const rewritten = { ...f, bytes: await Bun.file(f.file).bytes() };
		const contentOf = (manager: SessionManager) => {
			const entry = manager.getEntries().find(candidate => candidate.id === note.id);
			return entry?.type === "custom_message" ? entry.content : undefined;
		};

		const reopened = await openManager(rewritten, new FileSessionStorage(), "full");
		const reopenedContent = contentOf(reopened);
		await reopened.close();
		const full = await openManager(rewritten, new FullReadStorage(), "full");
		const fullContent = contentOf(full);
		await full.close();

		expect(fullContent).toBe("note 1, patched");
		expect(reopenedContent).toBe(fullContent);
	}, 120_000);

	it.each(["intact", "inserted junk", "overwritten record"] as const)(
		"sends a collab guest no record copy of an entry the host does not replicate, as after a full resume (%s)",
		async damage => {
			using dir = TempDir.createSync("@omp-resume-tail-collab-");
			const f = await fixture(dir.path());
			if (damage !== "intact") f.bytes = await damageOlderLines(f.file, damage);
			const welcomes: string[] = [];
			installInMemoryRelay();
			try {
				for (const [storage, expected] of [
					[new FileSessionStorage(), "partial"],
					[new FullReadStorage(), "full"],
				] as const) {
					const manager = await openManager(f, storage, expected);
					const host = new CollabHost(hostContext(manager));
					await host.start("ws://localhost:8788");
					try {
						welcomes.push(JSON.stringify(await joinedSnapshot(host.link)));
						expect(manager.isHistoryLoaded()).toBe(true);
					} finally {
						await host.stop("test done");
						await manager.close();
					}
				}
			} finally {
				uninstallInMemoryRelay();
			}
			expect(welcomes[0]).toBe(welcomes[1]);
			// The host sends no extension state and no credential pin, and no compaction's record, which copies them.
			for (const unsent of ['"resume":', "test.resume-tail.ext-state", "openai-pin", "anthropic-pin"]) {
				expect(welcomes[0]).not.toContain(unsent);
			}
			expect(welcomes[0]).toContain("the last answer");
		},
		120_000,
	);
});

/** The interactive-mode context a collab host over `manager` reads; the TUI and the agent are stubbed. */
function hostContext(manager: SessionManager): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: manager,
		session: {
			isStreaming: false,
			isSessionTransitioning: false,
			queuedMessageCount: 0,
			sessionName: "resumed",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus: undefined,
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
		},
		ui: { requestRender: () => {} },
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

/** The entries of the welcome snapshot a guest that joins `link` receives, in order. */
async function joinedSnapshot(link: string): Promise<SessionEntry[]> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	try {
		const entries: SessionEntry[] = [];
		const done = Promise.withResolvers<void>();
		socket.onFrame = (frame: CollabFrame) => {
			if (frame.t === "error") done.reject(new Error(frame.message));
			if (frame.t !== "snapshot-chunk") return;
			entries.push(...frame.entries);
			if (frame.final) done.resolve();
		};
		socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "guest", writeToken });
		socket.connect();
		await done.promise;
		return entries;
	} finally {
		socket.close();
	}
}

/**
 * An RPC-mode CLI resuming `file` in a process of its own, with no store or home of this process, through the RPC
 * client (which negotiates the protocol that carries responses past one frame).
 */
async function startRpc(file: string, dir: string, observations: string, prepare = false): Promise<RpcClient> {
	const home = path.join(dir, "rpc-home");
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "..", "src", "cli.ts")],
		cwd: dir,
		env: {
			HOME: home,
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			XDG_CONFIG_HOME: path.join(home, "config"),
			XDG_DATA_HOME: path.join(home, "data"),
			XDG_CACHE_HOME: path.join(home, "cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			OMP_TEST_RESUME_OBSERVATIONS: observations,
			OMP_TEST_RESUME_PREPARE_RECORD: prepare ? "1" : "0",
		},
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		args: [
			"--session",
			file,
			"--no-extensions",
			"--no-skills",
			"--no-tools",
			"--extension",
			path.join(import.meta.dir, "resume-tail-observer.ts"),
		],
	});
	try {
		await client.start();
		await client.promptAndWait("/resume-reader-status");
		return client;
	} catch (error) {
		await client.stop();
		throw error;
	}
}

/** `nodes` with only the entries `keep` names: the entries the file held, without those a process added since. */
function within(nodes: readonly SessionTreeNode[], keep: ReadonlySet<string>): SessionTreeNode[] {
	return nodes
		.filter(node => keep.has(node.entry.id))
		.map(node => ({ ...node, children: within(node.children, keep) }));
}
