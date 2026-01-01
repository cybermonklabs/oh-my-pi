/**
 * Init-from-cut round 21: a claim's read again neither drops the entries this session changed in place nor merges a
 * replaced session into the journal.
 *
 * A manager adopts a read of a session, a second store commits other bytes over it, and the manager then changes a
 * loaded entry in place and calls `rewriteEntries()`, or only appends. The claim's check reads the session again
 * (`#readAgainUnderClaim`), which replaces the loaded entries: rounds 19 and 20 dropped the change, and the rewrite
 * returned `ok` with the change in no row and no notice; an append alone was merged after the peer's leaf. Both must
 * leave the journal as `replaced`, the change and the turn in the sibling and the journal as the peer left it, as
 * they do with claims off (the owner's decision of 2026-12-29). With no peer, the journal takes the change.
 *
 * On SQLite, PostgreSQL 16 and MySQL 8.4 (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`). Every row reads the
 * stored rows directly. No sleep and no timer: the peer's commit is ordered by awaits alone.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-claim-reread-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

interface Line {
	type?: string;
	id?: string;
	parentId?: string | null;
}

function lines(text: string): Line[] {
	const rows: Line[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row: unknown = JSON.parse(line);
			if (isRecord(row)) rows.push(row as Line);
		} catch {}
	}
	return rows;
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A whole-read session (a few KiB, no compaction) with a title slot, written through `writer`. */
async function seed(writer: SqlSessionStorage, cwd: string, sessionDir: string) {
	const manager = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("the first request"));
	await manager.setSessionName("the seeded title", "user");
	manager.appendMessage(userTurn("the last request"));
	const leaf = manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await writer.drain();
	return { file, leaf };
}

/** B: `text` with its leaf renamed and its last answer changed, of the same byte length or of another one. */
function replacement(text: string, leafA: string, size: "same" | "other") {
	const leafB = "f".repeat(leafA.length) === leafA ? "e".repeat(leafA.length) : "f".repeat(leafA.length);
	const changed = text
		.replaceAll(leafA, leafB)
		.replace("the last answer", size === "same" ? "the next answer" : "the next answer, from another writer");
	expect(changed).not.toBe(text);
	if (size === "same") expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(text));
	else expect(Buffer.byteLength(changed)).not.toBe(Buffer.byteLength(text));
	return { leafB, text: changed };
}

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

const EDIT = "the text this session wrote over its own answer";

/**
 * What a session that changed a loaded entry in place leaves behind once a peer committed over its read: the change in
 * a `replaced` sibling with the turn appended after it, and the journal as the peer left it.
 */
const MOVED = {
	rewrite: "ok",
	flush: "ok",
	close: "ok",
	movedOff: true,
	editInSession: true,
	addedInSession: true,
	journalIsPeers: true,
	notices: ["replaced"],
};

/** With no peer, the journal itself takes the change and the turn. */
const KEPT = {
	rewrite: "ok",
	flush: "ok",
	close: "ok",
	movedOff: false,
	editInSession: true,
	addedInSession: true,
	journalIsPeers: false,
	notices: [] as string[],
};

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a claim's read again keeps entries changed in place (${adapter})`, () => {
		// Claims on, and no claim taken at the open: the first write takes it, and the check it owes runs then, after
		// the peer's commit (round 19: "a write that takes the claim on a read adopted with no claim held").
		const open = async (db: LeaseDb, size: "same" | "other", peer: boolean) => {
			const writer = await db.open({ claims: false });
			const cwd = db.dir.join("project");
			fs.mkdirSync(cwd, { recursive: true });
			const sessionDir = db.dir.join("sessions", "project");
			const { file, leaf: leafA } = await seed(writer, cwd, sessionDir);
			const a = (await db.row(file))!;
			const store = await db.open({ lease: STILL });
			const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));
			expect(manager.getLeafId()).toBe(leafA);
			// The load's read returned; now a second store publishes B over it.
			const b = replacement(a.content, leafA, size);
			if (peer) {
				await writer.writeText(file, b.text);
				await writer.drain();
				expect((await db.row(file))!.content).toBe(b.text);
			}
			return { file, leafA, b, store, manager, notices };
		};

		for (const size of ["same", "other"] as const) {
			for (const peer of [true, false] as const) {
				const name = `B=${size} ${peer ? "a peer commits over the read" : "no peer: the journal takes the change"}`;
				it(`rewriteEntries after an in-place change, ${name}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { file, leafA, b, store, manager, notices } = await open(db, size, peer);
					// The change this session makes to an entry it loaded: only a whole rewrite carries it.
					const entry = manager.getEntry(leafA);
					if (!entry || entry.type !== "message" || entry.message.role !== "assistant") {
						throw new Error("UNKNOWN: the row did not find the loaded answer to change");
					}
					entry.message.content = [{ type: "text", text: EDIT }];
					const rewrite = await outcome(manager.rewriteEntries());
					const added = manager.appendMessage(userTurn("mine: a turn written after the change"));
					const flush = await outcome(manager.flush());
					const target = manager.getSessionFile()!;
					const close = await outcome(manager.close());
					await store.drain().catch(() => undefined);
					const journal = (await db.row(file))?.content ?? "";
					const session = target === file ? journal : ((await db.row(target))?.content ?? "");
					const result = {
						rewrite,
						flush,
						close,
						movedOff: target !== file,
						editInSession: session.includes(EDIT),
						addedInSession: lines(session).some(row => row.id === added),
						journalIsPeers: journal === b.text,
						notices: notices.map(notice => String(notice.reason)),
					};
					console.log("CLAIM-REREAD", JSON.stringify({ adapter, size, peer, result }));
					expect(result).toEqual(peer ? MOVED : KEPT);
				}, 120_000);
			}

			// The control: an append with nothing changed in place. The owner's decision (2026-12-29, on the Anthropic
			// reader's F1) is that a replaced session stays `replaced` with its notice, with claims as without, and
			// that nothing of it is merged: so this append goes to the sibling too, and the journal stays the peer's.
			it(`an append after a peer's commit leaves the journal as replaced, B=${size}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, store, manager, notices } = await open(db, size, true);
				const added = manager.appendMessage(userTurn("mine: a turn written after the peer"));
				const flush = await outcome(manager.flush());
				const target = manager.getSessionFile()!;
				const close = await outcome(manager.close());
				await store.drain().catch(() => undefined);
				const journal = (await db.row(file))?.content ?? "";
				const session = target === file ? journal : ((await db.row(target))?.content ?? "");
				const result = {
					flush,
					close,
					movedOff: target !== file,
					addedInSession: lines(session).some(row => row.id === added),
					addedInJournal: lines(journal).some(row => row.id === added),
					journalIsPeers: journal === b.text,
					notices: notices.map(notice => String(notice.reason)),
				};
				console.log("CLAIM-REREAD-APPEND", JSON.stringify({ adapter, size, result }));
				expect(result).toEqual({
					flush: "ok",
					close: "ok",
					movedOff: true,
					addedInSession: true,
					addedInJournal: false,
					journalIsPeers: true,
					notices: ["replaced"],
				});
			}, 120_000);
		}
	});
}
