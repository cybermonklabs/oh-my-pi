/**
 * A read adopted with no claim held owes a check before any write lands on it: a claiming peer can replace the
 * journal with B, of A's byte size, meanwhile. Each row opens A that way and has a peer put B (or put nothing, the
 * control), then writes by one path, and reads what the journal holds:
 *
 * - the check compares the header too: a B that differs from A in its header alone is another journal;
 * - a flush that started before the turn heals nothing while the turn's check runs;
 * - a seal while a whole rewrite waits for the check leaves that rewrite to the close, which stores the edit;
 *   where the check or that publish fails, the close rejects (and the rewrite, where the check failed);
 * - a move checks the read before it moves the journal, under the claim it moves the journal with, so a peer
 *   cannot put B between the check and the move;
 * - a close the store refused, while the check failed, holds the transcript, and its later send checks first: a
 *   replaced journal sends it to a sibling;
 * - an atomic batch whose check failed repairs nothing over the journal.
 *
 * In each, B stays as the peer wrote it, and with nothing put the write lands as before. On SQLite, PostgreSQL 16 and
 * MySQL 8.4 (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`).
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "a1234567-1234-1234-1234-123456789abc";
const EDIT = "the text this session wrote over its own answer";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-claim-reread-paths-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function outcome(work: Promise<unknown>): Promise<string> {
	return work.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? error.name : String(error)),
	);
}

/** "settled" when `work` settles within `ms`, else "waiting". */
function within(work: Promise<unknown>, ms: number): Promise<"settled" | "waiting"> {
	return Promise.race([
		work.then(
			() => "settled" as const,
			() => "settled" as const,
		),
		Bun.sleep(ms).then(() => "waiting" as const),
	]);
}

/** The ids of the stored entries. */
function ids(text: string | undefined): string[] {
	const rows: string[] = [];
	for (const line of (text ?? "").split("\n")) {
		if (!line.trim()) continue;
		const row: unknown = JSON.parse(line);
		if (isRecord(row) && row.type !== "session" && typeof row.id === "string") rows.push(row.id);
	}
	return rows;
}

/** The `parentId` of the stored entry `id`; `undefined` when no stored entry has that id. */
function parentOf(text: string, id: string): string | null | undefined {
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const row: unknown = JSON.parse(line);
		if (isRecord(row) && row.id === id) return typeof row.parentId === "string" ? row.parentId : null;
	}
	return undefined;
}

/**
 * The whole stored reads of `file` (a claim's check reads the session whole): `hold` holds the first until `letGo`;
 * while `fail(true)` each one fails as a store that is out of space for now (an outage), also a held one once let
 * go. `holdAfter` holds the first once it has read everything, until `letGoAfter`.
 */
function gateWholeReads(reader: SqlSessionStorage, file: string) {
	const inScan = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const scanned = Promise.withResolvers<void>();
	const releasedAfter = Promise.withResolvers<void>();
	let holding = false;
	let held = false;
	let holdingAfter = false;
	let heldAfter = false;
	let failing = false;
	let failed = 0;
	const outage = () => {
		failed++;
		return Object.assign(new Error("the store is out of space for now"), { code: "ENOSPC" });
	};
	const readChunks = reader.readChunks.bind(reader) as (...args: unknown[]) => AsyncIterable<unknown>;
	const hooked = (...args: unknown[]): AsyncIterable<unknown> => {
		const [filePath, from, view, maxBytes] = args;
		const whole = filePath === file && (from ?? 0) === 0 && view === "stored" && maxBytes === undefined;
		return (async function* () {
			if (whole && failing) throw outage();
			if (whole && holding && !held) {
				held = true;
				inScan.resolve();
				await released.promise;
				if (failing) throw outage();
			}
			yield* readChunks(...args);
			if (whole && holdingAfter && !heldAfter) {
				heldAfter = true;
				scanned.resolve();
				await releasedAfter.promise;
			}
		})();
	};
	spyOn(reader, "readChunks").mockImplementation(hooked as unknown as SqlSessionStorage["readChunks"]);
	return {
		hold: () => {
			holding = true;
		},
		inScan: inScan.promise,
		letGo: () => released.resolve(),
		held: () => held,
		holdAfter: () => {
			holdingAfter = true;
		},
		scanned: scanned.promise,
		letGoAfter: () => releasedAfter.resolve(),
		fail: (on: boolean) => {
			failing = on;
		},
		failed: () => failed,
	};
}

type Put = "nothing" | "B of A's size" | "B with another header";

/**
 * A opened through a claiming store that took no claim at the open, then `put` by a peer that holds the claim while
 * it writes: B (another turn, of A's size), or A with another working directory of the same length in its header.
 */
async function opened(db: LeaseDb, put: Put) {
	const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	const old = await db.open({ claims: false });
	const peer = await db.open({ claims: true, lease: STILL });
	const cwd = db.dir.path();
	const a = transcript(ID, "answer seen by A", cwd);
	const otherCwd = `${cwd.slice(0, -1)}${cwd.endsWith("x") ? "y" : "x"}`;
	const b =
		put === "B with another header"
			? transcript(ID, "answer seen by A", otherCwd)
			: transcript(ID, "replacement by B", cwd).replace('"id":"m1"', '"id":"m2"');
	await old.writeText(file, a);
	await old.drain();
	const reader = await db.open({ claims: true, lease: STILL });
	const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
	const notices: string[] = [];
	manager.onPersistenceNotice(notice => notices.push(String(notice.reason)));
	if (put !== "nothing") {
		const release = await peer.acquireSessionClaim!(ID, file);
		if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
		await peer.writeText(file, b);
		await peer.drain();
		release();
		await peer.drain();
	}
	const gate = gateWholeReads(reader, file);
	const stored = async (path: string | undefined) => (path ? (await db.row(path))?.content : undefined);
	return { file, b, reader, manager, notices, gate, stored, sameSize: Buffer.byteLength(a) === Buffer.byteLength(b) };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a write on a read adopted with no claim held checks it first (${adapter})`, () => {
		for (const put of ["B with another header", "nothing"] as const) {
			it(`a whole rewrite, ${put}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, reader, manager, notices, stored, sameSize } = await opened(db, put);
				const rewrite = await outcome(manager.rewriteEntries());
				const target = manager.getSessionFile();
				const close = await outcome(manager.close());
				await outcome(reader.drain());
				const journal = await stored(file);
				const seen = { sameSize, rewrite, close, movedOff: target !== file, untouched: journal === b, notices };
				expect(seen).toEqual(
					put === "nothing"
						? { sameSize: true, rewrite: "ok", close: "ok", movedOff: false, untouched: false, notices: [] }
						: {
								sameSize: true,
								rewrite: "ok",
								close: "ok",
								movedOff: true,
								untouched: true,
								notices: ["replaced"],
							},
				);
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			it(`a flush started before a turn heals nothing while the turn's check runs, ${put}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, reader, manager, notices, gate, stored, sameSize } = await opened(db, put);
				gate.hold();
				try {
					const flushing = outcome(manager.flush());
					// The flush passed its wait for a running check; the turn starts one.
					await Promise.resolve();
					const turn = manager.appendMessage(userTurn("a turn while the check runs"));
					await gate.inScan;
					// The flush reaches its heal while the check is held. Nothing signals that heal, and a flush may also wait
					// for the check: a bounded real wait lets it get there without holding the check forever.
					await Promise.race([flushing, Bun.sleep(500)]);
					gate.letGo();
					const flush = await flushing;
					// The close waits for the turn's check, which a flush of the entries it began with does not.
					const close = await outcome(manager.close());
					const target = manager.getSessionFile();
					await outcome(reader.drain());
					const journal = await stored(file);
					const session = target === file ? journal : await stored(target);
					const seen = {
						sameSize,
						scanned: gate.held(),
						flush,
						close,
						movedOff: target !== file,
						untouched: journal === b,
						turnInJournal: ids(journal).includes(turn),
						turnInSession: ids(session).includes(turn),
						notices,
					};
					expect(seen).toEqual({
						sameSize: true,
						scanned: true,
						flush: "ok",
						close: "ok",
						movedOff: put !== "nothing",
						untouched: put !== "nothing",
						turnInJournal: put === "nothing",
						turnInSession: true,
						notices: put === "nothing" ? [] : ["replaced"],
					});
				} finally {
					gate.letGo();
					await outcome(manager.close());
				}
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			for (const turnAt of ["before the flush's first wait", "after the flush's first wait"] as const) {
				it(`a flush of stored entries does not wait for the check a later turn starts, ${turnAt}, ${put}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { file, b, reader, manager, notices, gate, stored } = await opened(db, put);
					gate.hold();
					try {
						const flushing = outcome(manager.flush());
						if (turnAt === "after the flush's first wait") await Promise.resolve();
						const turn = manager.appendMessage(userTurn("a turn recorded after the flush began"));
						await gate.inScan;
						// Nothing signals that the flush reached a wait for the check: a bounded real wait tells a flush that
						// settles from one that waits while the check is held.
						const whileHeld = await within(flushing, 10_000);
						gate.letGo();
						const flush = await flushing;
						const close = await outcome(manager.close());
						const target = manager.getSessionFile();
						await outcome(reader.drain());
						const journal = await stored(file);
						const session = target === file ? journal : await stored(target);
						expect({
							whileHeld,
							flush,
							close,
							movedOff: target !== file,
							untouched: journal === b,
							turnInSession: ids(session).includes(turn),
							notices,
						}).toEqual({
							whileHeld: "settled",
							flush: "ok",
							close: "ok",
							movedOff: put !== "nothing",
							untouched: put !== "nothing",
							turnInSession: true,
							notices: put === "nothing" ? [] : ["replaced"],
						});
					} finally {
						gate.letGo();
						await outcome(manager.close());
					}
				}, 90_000);
			}
		}

		for (const flushOf of ["a turn recorded before it", "every write, untilIdle"] as const) {
			it(`a flush of ${flushOf} waits for the turn's check`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, manager, gate, stored } = await opened(db, "nothing");
				gate.hold();
				try {
					let turn = "";
					let flushing: Promise<string>;
					if (flushOf === "a turn recorded before it") {
						turn = manager.appendMessage(userTurn("a turn recorded before the flush"));
						flushing = outcome(manager.flush());
					} else {
						flushing = outcome(manager.flush({ untilIdle: true }));
						turn = manager.appendMessage(userTurn("a turn recorded after the flush began"));
					}
					await gate.inScan;
					// As above: a bounded real wait, long enough for a flush that waits for nothing to settle.
					const whileHeld = await within(flushing, 1_000);
					gate.letGo();
					const flush = await flushing;
					const turnStoredAtFlush = ids(await stored(file)).includes(turn);
					await outcome(manager.close());
					expect({ whileHeld, flush, turnStoredAtFlush }).toEqual({
						whileHeld: "waiting",
						flush: "ok",
						turnStoredAtFlush: true,
					});
				} finally {
					gate.letGo();
					await outcome(manager.close());
				}
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			it(`an explicit claim goes on from the journal it finds, and its next turn follows that journal's leaf, ${put}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, reader, manager, notices, stored, sameSize } = await opened(db, put);
				const claim = await outcome(manager.claimOpenedSession());
				const leaf = manager.getLeafId();
				const turn = manager.appendMessage(userTurn("a turn after the claim"));
				const flush = await outcome(manager.flush());
				const close = await outcome(manager.close());
				const target = manager.getSessionFile();
				await outcome(reader.drain());
				const journal = (await stored(file)) ?? "";
				expect({
					sameSize,
					claim,
					flush,
					close,
					movedOff: target !== file,
					leaf,
					storedIds: ids(journal),
					turnParent: parentOf(journal, turn),
					notices,
				}).toEqual({
					sameSize: true,
					claim: "ok",
					flush: "ok",
					close: "ok",
					movedOff: false,
					leaf: put === "nothing" ? "m1" : "m2",
					storedIds: [put === "nothing" ? "m1" : "m2", turn],
					turnParent: put === "nothing" ? "m1" : "m2",
					notices: [],
				});
			}, 90_000);
		}

		for (const seal of [true, false] as const) {
			it(`an in-place edit's whole rewrite ${seal ? "sealed while it waits for the check" : "with no seal"} is stored`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, reader, manager, gate, stored } = await opened(db, "nothing");
				const entry = manager.getEntry("m1");
				if (!entry || entry.type !== "message") throw new Error("UNKNOWN: the row did not find the loaded turn");
				// The message is read-only in its type; a loaded entry is changed in place here as an edit pass changes it.
				Object.assign(entry.message, { content: EDIT });
				gate.hold();
				try {
					const rewriting = outcome(manager.rewriteEntries());
					await gate.inScan;
					if (seal) manager.seal({ keepEntries: true });
					gate.letGo();
					const rewrite = await rewriting;
					const close = await outcome(manager.close());
					await outcome(reader.drain());
					const journal = await stored(file);
					expect({ scanned: gate.held(), rewrite, close, editStored: journal?.includes(EDIT) }).toEqual({
						scanned: true,
						rewrite: "ok",
						close: "ok",
						editStored: true,
					});
				} finally {
					gate.letGo();
					await outcome(manager.close());
				}
			}, 90_000);
		}

		for (const fails of ["its check", "its publish"] as const) {
			it(`an in-place edit's whole rewrite sealed while it waits for the check, where ${fails} fails, rejects its close`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, reader, manager, gate, stored } = await opened(db, "nothing");
				const entry = manager.getEntry("m1");
				if (!entry || entry.type !== "message") throw new Error("UNKNOWN: the row did not find the loaded turn");
				Object.assign(entry.message, { content: EDIT });
				let refusedPublishes = 0;
				if (fails === "its publish") {
					const writeLinesAtomic = reader.writeLinesAtomic.bind(reader);
					spyOn(reader, "writeLinesAtomic").mockImplementation(
						async (...args: Parameters<SqlSessionStorage["writeLinesAtomic"]>) => {
							if (args[0] !== file) return writeLinesAtomic(...args);
							refusedPublishes++;
							throw Object.assign(new Error("the store is out of space for now"), { code: "ENOSPC" });
						},
					);
				}
				gate.hold();
				try {
					const rewriting = outcome(manager.rewriteEntries());
					await gate.inScan;
					manager.seal({ keepEntries: true });
					if (fails === "its check") gate.fail(true);
					gate.letGo();
					const rewrite = await rewriting;
					const close = await outcome(manager.close());
					gate.fail(false);
					await outcome(reader.drain());
					const journal = await stored(file);
					expect({
						scanned: gate.held(),
						failed: fails === "its check" ? gate.failed() > 0 : refusedPublishes > 0,
						rewriteRejected: rewrite !== "ok",
						closeRejected: close !== "ok",
						editStored: journal?.includes(EDIT),
					}).toEqual({
						scanned: true,
						failed: true,
						rewriteRejected: fails === "its check",
						closeRejected: true,
						editStored: false,
					});
				} finally {
					gate.fail(false);
					gate.letGo();
					await outcome(manager.close());
				}
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			it(`a move, ${put}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, reader, manager, notices, stored, sameSize } = await opened(db, put);
				const elsewhere = db.dir.join("elsewhere");
				fs.mkdirSync(elsewhere, { recursive: true });
				const move = await outcome(manager.moveTo(elsewhere, db.dir.join("sessions-elsewhere")));
				const target = manager.getSessionFile();
				const close = await outcome(manager.close());
				await outcome(reader.drain());
				const journal = await stored(file);
				const seen = {
					sameSize,
					move,
					close,
					movedAway: target !== file,
					untouched: journal === b,
					sessionHoldsA: ids(await stored(target)).includes("m1"),
					notices,
				};
				expect(seen).toEqual({
					sameSize: true,
					move: "ok",
					close: "ok",
					movedAway: true,
					untouched: put !== "nothing",
					sessionHoldsA: true,
					notices: put === "nothing" ? [] : ["replaced"],
				});
			}, 90_000);
		}

		for (const peer of ["a peer that claims and puts B", "no peer"] as const) {
			// A SQLite claim is an OS lock, which another store in this process takes beside this one's: there the
			// peer would have to be another process. PostgreSQL and MySQL claims are leases, one holder each.
			if (adapter === "sqlite") continue;
			it(`a move with ${peer} after its check's read keeps what the peer put`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, reader, manager, gate, stored } = await opened(db, "nothing");
				const other = await db.open({ claims: true, lease: STILL });
				const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
				const elsewhere = db.dir.join("elsewhere");
				fs.mkdirSync(elsewhere, { recursive: true });
				gate.holdAfter();
				let peerPut = false;
				try {
					const moving = outcome(manager.moveTo(elsewhere, db.dir.join("sessions-elsewhere")));
					await gate.scanned;
					if (peer !== "no peer") {
						// No wait: a claim another holder has is refused at once.
						const release = await other.acquireSessionClaim!(ID, file);
						if (release) {
							await other.writeText(file, b);
							await other.drain();
							peerPut = true;
							release();
							await other.drain();
						}
					}
					gate.letGoAfter();
					const move = await moving;
					const target = manager.getSessionFile();
					const close = await outcome(manager.close());
					await outcome(reader.drain());
					const atFile = await stored(file);
					const atTarget = await stored(target);
					expect({
						move,
						close,
						movedAway: target !== file,
						putKept: !peerPut || ids(atFile).includes("m2") || ids(atTarget).includes("m2"),
						sessionHoldsA: ids(atTarget).includes("m1"),
					}).toEqual({ move: "ok", close: "ok", movedAway: true, putKept: true, sessionHoldsA: true });
				} finally {
					gate.letGoAfter();
					await outcome(manager.close());
				}
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			it(`a close refused while the check failed holds the transcript, and its send checks first, ${put}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, reader, manager, notices, gate, stored, sameSize } = await opened(db, put);
				gate.fail(true);
				const turn = manager.appendMessage(userTurn("a turn the store refused"));
				await outcome(manager.flush());
				await outcome(manager.close());
				const heldAfterClose = manager.holdsTranscript();
				gate.fail(false);
				// A write that lands on the same store sends what the close held.
				const other = SessionManager.create(db.dir.path(), db.dir.join("sessions"), reader, {
					suppressBreadcrumb: true,
				});
				try {
					other.appendMessage(userTurn("another session's turn"));
					await outcome(other.flush());
					await until(() => !manager.holdsTranscript(), 20_000, { what: "the held send" }).catch(() => undefined);
				} finally {
					await outcome(other.close());
				}
				await outcome(reader.drain());
				const journal = await stored(file);
				const target = manager.getSessionFile();
				expect({
					sameSize,
					failed: gate.failed() > 0,
					heldAfterClose,
					stillHeld: manager.holdsTranscript(),
					movedOff: target !== file,
					untouched: journal === b,
					turnInJournal: ids(journal).includes(turn),
					turnStored: ids(await stored(target)).includes(turn),
					notices,
				}).toEqual({
					sameSize: true,
					failed: true,
					heldAfterClose: true,
					stillHeld: false,
					movedOff: put !== "nothing",
					untouched: put !== "nothing",
					turnInJournal: put === "nothing",
					turnStored: true,
					notices: put === "nothing" ? [] : ["replaced"],
				});
			}, 90_000);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			it(`an atomic batch ${put === "nothing" ? "with nothing put lands" : "whose check failed repairs nothing over B"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { file, b, reader, manager, gate, stored, sameSize } = await opened(db, put);
				if (put !== "nothing") gate.fail(true);
				let turn = "";
				const batch = await outcome(
					manager.appendEntriesAtomically(() => {
						turn = manager.appendMessage(userTurn("a batched turn"));
					}),
				);
				gate.fail(false);
				await outcome(manager.close());
				await outcome(reader.drain());
				const journal = await stored(file);
				expect({
					sameSize,
					batch: batch === "ok" ? "ok" : "refused",
					failed: gate.failed() > 0,
					untouched: journal === b,
					turnInJournal: ids(journal).includes(turn),
				}).toEqual(
					put === "nothing"
						? { sameSize: true, batch: "ok", failed: false, untouched: false, turnInJournal: true }
						: { sameSize: true, batch: "refused", failed: true, untouched: true, turnInJournal: false },
				);
			}, 90_000);
		}
	});
}
