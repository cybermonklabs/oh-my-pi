/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) rows of request identity and durable receipts, through the real
 * store: each row on SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one) unless it names
 * fewer. The fault fixture (`sql-lost-reply-fault.ts`) loses a `COMMIT`'s answer after it ran (on SQLite too:
 * `sqliteAfterCommit`), sends `ROLLBACK` in its place (`rollBack`), and blocks, holds or loses a settle.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
	type SessionStorageReadTitle,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	type JournalOutcome,
	type JournalRevision,
	type JournalWriteBase,
	NO_JOURNAL_TAG,
	type RequestSettle,
} from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import {
	pgReceiptDeleteText,
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type SessionWriteAnswer,
	SessionWriteConflictError,
	SessionWriteHandleForeignError,
	SessionWriteHandleMismatchError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type Answer,
	answerOf,
	controlLine,
	count,
	droppingTag,
	faulted,
	indexSize,
	journalWrite,
	journalWrites,
	line,
	PART_BYTES,
	partSizes,
	RELEASED_DELETE,
	receipts,
	releasedDeletes,
	requestIds,
	seed,
	session,
	setPacket,
	settledYet,
	type TagDrop,
} from "./sql-chain9-fixture";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { openTestSqlClient } from "../helpers/sql-session-storage";
import { type LostReply, lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, type LeaseServer, openLeaseDb, STILL } from "./sql-session-lease-fixture";

/** The store's read of a row's size and tag (its lock read, or the read without a lock). */
const REVISION_READ = /^SELECT byte_len, (?:CAST\(xmin AS text\)|write_id) AS tag FROM \S+ WHERE path = /;

/**
 * `client`, whose reads of `file`'s size and tag answer one byte more while `lie.on`: the size a write tells is then
 * not its payload's byte length.
 */
function tellingMore(client: SqlSessionStorageClient, file: string, lie: { on: boolean }): SqlSessionStorageClient {
	const told = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const rows = await executor.unsafe(query, values);
			if (!lie.on || !REVISION_READ.test(query) || !(values ?? []).includes(file)) return rows;
			const more: SqlSessionStorageResult = rows.map(row =>
				typeof row === "object" && row !== null && "byte_len" in row
					? { ...row, byte_len: Number(row.byte_len) + 1 }
					: row,
			);
			return more;
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: told(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(told(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: told(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/**
 * What a statement the store sent is, for the warm-append count: the receipt statements by their part (r6 section 4),
 * the delete of released receipts (section 4b), else the statement's first word.
 */
function statementKind(query: string): string {
	const receipt = query.includes("_reqs");
	if (/^\s*BEGIN\b/i.test(query)) {
		return receipt && RELEASED_DELETE.test(query) ? "BEGIN, receipt gate, released delete" : "BEGIN";
	}
	if (receipt && /^\s*DELETE\b/i.test(query)) return "released delete";
	if (receipt && /^\s*INSERT IGNORE\b/i.test(query)) return "receipt gate";
	if (receipt && /^\s*SELECT\b/i.test(query)) return "receipt gate";
	if (receipt && /^\s*(?:INSERT|UPDATE)\b/i.test(query)) return "receipt result";
	return (/^\s*(\S+)/.exec(query)?.[1] ?? "").toUpperCase();
}

/**
 * A warm append on each server (02:19Z, condition 3): its round trips are the statements the store
 * sends, one each (PostgreSQL's opening carries the read-only check, the receipt gate and the delete in one simple
 * query). CHAIN9 adds the receipt's gate and result to each (r6 section 4), and the delete of the released receipt
 * (section 4b) where one waits: a statement of its own, except in PostgreSQL's opening.
 */
const WARM_APPEND: Record<LeaseServer, { roundTrips: number; statements: string[] }> = {
	postgres: {
		roundTrips: 4,
		statements: ["BEGIN, receipt gate, released delete", "WITH", "receipt result", "COMMIT"],
	},
	// No network: each statement is one call into SQLite, under `BEGIN IMMEDIATE`: the row's growth, the part, the
	// receipt's result. The result's `{size, tag}` (r6 section 3) needs no read: the growth returns the size and sets
	// the tag.
	sqlite: {
		roundTrips: 7,
		statements: ["BEGIN", "receipt gate", "released delete", "INSERT", "INSERT", "receipt result", "COMMIT"],
	},
	// A store that claims nothing, so no size check before the append: the row's growth and the part (two INSERTs);
	// then the size under the row lock (`#appendedAt`: MySQL returns no row from a write) and the end of the stored
	// bytes that size is checked against (`#checkLanded`). The result's `{size, tag}` (r6 section 3) is that size and
	// the `write_id` the growth set, under the same lock, with no statement more.
	mysql: {
		roundTrips: 9,
		statements: [
			"START",
			"receipt gate",
			"released delete",
			"INSERT",
			"INSERT",
			"SELECT",
			"SELECT",
			"receipt result",
			"COMMIT",
		],
	},
	mariadb: {
		roundTrips: 9,
		statements: [
			"START",
			"receipt gate",
			"released delete",
			"INSERT",
			"INSERT",
			"SELECT",
			"SELECT",
			"receipt result",
			"COMMIT",
		],
	},
};

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 receipts (${adapter})`, () => {
		/**
		 * A no-replace move onto a row a peer wrote, which this store's view lacks (r6 section 13, 2027-01-01,
		 * (a)): the destination's frozen expectation says `absent`, and the row found under the lock refuses the move
		 * with EEXIST naming the destination, as the primary key's refusal did, with nothing sent. A replacing move
		 * whose destination expectation the peer's write breaks stays a conflict (`SessionWriteConflictError`), so the
		 * branch covers only the no-replace move: a replacing move compares its destination only through its owner's
		 * pin (r6 section 3), so that arm's owner pins the peer's first revision, and the peer writes again. The
		 * unpinned arm states r6 section 3 as it stands: an unpinned replacing move captures the row
		 * its first attempt locks and replaces the peer's row with no error, as `rename` does; a change to section 3
		 * shows here.
		 */
		for (const kind of ["no-replace", "replacing, pinned", "replacing, unpinned"] as const) {
			const answers = {
				"no-replace": "EEXIST naming the destination, both rows unchanged",
				"replacing, pinned": "SessionWriteConflictError, both rows unchanged",
				"replacing, unpinned": "replaces the peer's row with no error",
			} as const;
			it(`Move onto a peer's row (r6 section 13, 01:10Z, (a)), ${kind}: ${answers[kind]}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const src = session(70);
				const dst = session(71);
				const store = await db.open({ claims: false });
				await store.writeText(src.file, line("s", "the source"));
				await store.drain();
				// The store's view holds the directory without the destination.
				await store.refresh();
				const peer = await db.open({ claims: false });
				await peer.writeText(dst.file, line("d", "the peer's destination"));
				await peer.drain();
				const owner = {};
				if (kind === "replacing, pinned") {
					const pinned = await store.readStoredRevision!(dst.file);
					if (pinned === "absent") throw new Error("the peer's destination has no row");
					store.pinRevision!(dst.file, pinned, owner);
					await peer.writeText(dst.file, line("d2", "the peer's destination, written again"));
					await peer.drain();
				}
				const before = { src: await db.row(src.file), dst: await db.row(dst.file) };
				const moved = await (
					kind === "no-replace"
						? store.renameNoReplace!(src.file, dst.file)
						: store.rename(src.file, dst.file, kind === "replacing, pinned" ? { pinOwner: owner } : undefined)
				).then(
					() => "moved",
					(error: unknown) =>
						error instanceof Error
							? `${error.name}${"code" in error ? ` ${String(error.code)}` : ""}${"path" in error ? ` ${String(error.path)}` : ""}`
							: String(error),
				);
				expect({
					moved,
					src: await db.row(src.file),
					dst: await db.row(dst.file),
				}).toEqual(
					kind === "replacing, unpinned"
						? { moved: "moved", src: undefined, dst: before.src }
						: {
								moved:
									kind === "no-replace"
										? `Error EEXIST ${dst.file}`
										: `${SessionWriteConflictError.name} ${dst.file}`,
								...before,
							},
				);
			}, 60_000);
		}

		/**
		 * A create's pin (r6 section 7 as amended at r6:340, section 13 01:43Z): a whole write whose
		 * frozen expectation of the path was "absent" and whose told size is its payload's byte length installs a pin of
		 * its payload, on `written` and on `replayed`. The owner's next whole write then compares that revision, so
		 * another writer's change of the same length refuses it (the size alone would pass). A told size that differs
		 * installs a pin that names no revision ({@link NO_JOURNAL_TAG}), which refuses the owner's next write the same
		 * way (r6 section 13, 01:51Z, option 2).
		 */
		for (const arm of ["written", "replayed", "control", "told size differs"] as const) {
			const answers = {
				written:
					"a first publish, another writer's change of the same length, then the owner's whole write: refused on the pin, the other writer's row stays",
				replayed:
					"the first publish's answer lost, its settle answers done (replayed): the same refusal, the other writer's row stays",
				control: "no other writer: the owner's whole write lands in place",
				"told size differs":
					"a pin that names no revision; another writer's change of the same length, a refresh, then the owner's whole write: refused on the pin, the other writer's row stays",
			} as const;
			it(`Create pin (r6 section 7, 01:43Z), ${arm}: ${answers[arm]}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(80);
				const body = line("c1", "the created session");
				const changed = line("c1", "THE CREATED SESSION");
				const next = line("c1", "the owner's whole write");
				expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(body));
				const lie = { on: false };
				const lost = arm === "replayed" ? await faulted(db, adapter, s.file) : undefined;
				const store =
					lost?.store ??
					(await db.open({
						claims: false,
						...(arm === "told size differs" && { wrap: client => tellingMore(client, s.file, lie) }),
					}));
				const owner = {};
				if (lost) lost.fault.armed = true;
				lie.on = true;
				const first = await answerOf(store.writeTextAtomic(s.file, body, { expectedSize: null, pinOwner: owner }));
				lie.on = false;
				const pin = store.pinnedRevision!(s.file, owner);
				if (arm !== "control") {
					const peer = await db.open({ claims: false });
					await peer.writeText(s.file, changed);
					await peer.drain();
				}
				const whole = await answerOf(
					store.writeTextAtomic(s.file, next, { expectedSize: Buffer.byteLength(body), pinOwner: owner }),
				);
				// The told size differs: the index holds the told size, so the first whole write is refused by the index's
				// own check. Once a refresh reads the row's real size into the index, the pin (no revision) refuses the same
				// write, so the other writer's row stays (r6 section 13, 01:51Z, option 2).
				let refreshed: string | undefined;
				if (arm === "told size differs") {
					await store.refresh();
					refreshed = (
						await answerOf(
							store.writeTextAtomic(s.file, next, { expectedSize: Buffer.byteLength(body), pinOwner: owner }),
						)
					).answer;
				}
				const row = (await db.row(s.file))?.content;
				expect({
					first: first.answer,
					lost: lost?.fault.lost ?? 0,
					pin: pin ? (pin.tag === NO_JOURNAL_TAG ? `${pin.size}, no revision` : pin.size) : "none",
					whole: whole.answer,
					...(refreshed !== undefined && { refreshed }),
					row:
						row === next
							? "the owner's"
							: row === changed
								? "the other writer's"
								: row === body
									? "the first"
									: row,
				}).toEqual({
					first: arm === "replayed" ? "replayed" : "written",
					lost: arm === "replayed" ? 1 : 0,
					pin:
						arm === "told size differs" ? `${Buffer.byteLength(body) + 1}, no revision` : Buffer.byteLength(body),
					...(arm === "control"
						? { whole: "written", row: "the owner's" }
						: arm === "told size differs"
							? {
									whole: SessionWriteConflictError.name,
									refreshed: SessionWriteConflictError.name,
									row: "the other writer's",
								}
							: { whole: SessionWriteConflictError.name, row: "the other writer's" }),
				});
			}, 60_000);
		}

		it("Ambiguous ids are settlement only: a rolled-back attempt with its answer lost and its settle blocked; the retry runs the settle (void), never a second attempt; a new call writes once", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(1);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const X = line("x1", "the rolled-back append");
			const writer = store.openWriter(s.file);
			fault.armed = true;
			fault.rollBack = true;
			fault.blockSettle = true;
			const first = await answerOf(writer.append(X));
			fault.blockSettle = false;
			const [id] = requestIds(fault);
			const beforeRetry = fault.sent.length;
			const retry = await answerOf(writer.append(X, { retry: first.handle }));
			const retryWrites = journalWrites(fault, s.file, beforeRetry);
			const afterRetry = await db.row(s.file);
			// `void` marks the path: unconfirmed until a read started after the mark (section 5).
			const sizeAfterRetry = indexSize(store, s.file);
			await store.reconcile?.([s.file]);
			const reconciled = indexSize(store, s.file);
			// A late copy of the first attempt: its receipt gate, read as the attempt reads it, finds `void`.
			const late =
				id === undefined ? [] : await db.sql(`SELECT state FROM ${db.table}_reqs WHERE request_id = @1`, [id]);
			const fresh = await answerOf(writer.append(X));
			await writer.close().catch(() => undefined);
			await store.drain(s.file).catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				lost: fault.lost,
				first: first.answer,
				firstHandle: first.handle !== undefined,
				blocked: fault.blocked > 0,
				retry: retry.answer,
				retryWrites,
				afterRetry: afterRetry?.content === seeded,
				sizeAfterRetry,
				reconciled,
				late: late.map(row => String(row.state)),
				fresh: fresh.answer,
				once: count(row?.content, X),
				index: indexSize(store, s.file),
			}).toEqual({
				lost: 1,
				first: SessionWriteOutcomeUnknownError.name,
				firstHandle: true,
				blocked: true,
				retry: SessionWriteVoidError.name,
				retryWrites: 0,
				afterRetry: true,
				sizeAfterRetry: "SessionIndexUnconfirmedError",
				reconciled: Buffer.byteLength(seeded),
				late: ["void"],
				fresh: "written",
				once: 1,
				index: row?.byteLen ?? "no row",
			});
		}, 60_000);

		it("A settle whose own reply is lost: unknown with its handle; quarantined; the next settle answers what the first wrote; the receipt is still there", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(2);
			await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const writer = store.openWriter(s.file);
			for (const arm of ["void", "done"] as const) {
				const X = line(`x-${arm}`, `the ${arm} arm`);
				fault.armed = true;
				fault.rollBack = arm === "void";
				fault.loseSettleReply = true;
				const from = fault.sent.length;
				const first = await answerOf(writer.append(X));
				const [id] = requestIds(fault, from);
				// Quarantined: its terminal promise is still pending, and its receipt holds what the first settle wrote.
				const outcome = first.handle ? await settledYet(first.handle.outcome) : "no handle";
				const stored = id === undefined ? undefined : (await receipts(db)).get(id);
				const retry = await answerOf(writer.append(X, { retry: first.handle }));
				expect({ arm, first: first.answer, outcome, stored, retry: retry.answer }).toEqual({
					arm,
					first: SessionWriteOutcomeUnknownError.name,
					outcome: "pending",
					stored: arm,
					retry: arm === "void" ? SessionWriteVoidError.name : "replayed",
				});
			}
			await writer.close().catch(() => undefined);
		}, 60_000);

		it("Retry through the public API: commit X, lose the reply and the first settle; the retry with the handle answers replayed and writes nothing; a new call with the same bytes appends again, and so does a new call with other bytes of the same entry", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(3);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const X = line("x3", "the committed append");
			const writer = store.openWriter(s.file);
			fault.armed = true;
			fault.blockSettle = true;
			const first = await answerOf(writer.append(X));
			fault.blockSettle = false;
			const beforeRetry = fault.sent.length;
			const retry = await answerOf(writer.append(X, { retry: first.handle }));
			const retryWrites = journalWrites(fault, s.file, beforeRetry);
			const afterRetry = await db.row(s.file);
			const again = await answerOf(writer.append(X));
			// Nothing of a call with no handle is compared with what landed, its entry id included (r6 section 6; section
			// 13, 08:48Z): other bytes under the entry id of X are a new write too.
			const OTHER = line("x3", "other bytes of the same entry");
			const sameEntry = await answerOf(writer.append(OTHER));
			await writer.close().catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				first: first.answer,
				retry: retry.answer,
				retryWrites,
				afterRetry: count(afterRetry?.content, X),
				again: again.answer,
				sameEntry: sameEntry.answer,
				twice: count(row?.content, X),
				exact: row?.content === seeded + X + X + OTHER,
			}).toEqual({
				first: SessionWriteOutcomeUnknownError.name,
				retry: "replayed",
				retryWrites: 0,
				afterRetry: 1,
				again: "written",
				sameEntry: "written",
				twice: 2,
				exact: true,
			});
		}, 60_000);

		it("Handles: an old handle after its receipt was released answers its cached outcome with no SQL; another payload, kind or path is a mismatch with no SQL; a closed store's handle is foreign with no SQL", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(4);
			const other = session(5);
			await seed(db, s.file, s.id);
			await seed(db, other.file, other.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const writer = store.openWriter(s.file);
			const X = line("x4", "a written append");
			const written = await answerOf(writer.append(X));
			// The next writes delete the released receipt.
			await answerOf(writer.append(line("y4", "a later line")));
			await answerOf(writer.append(line("z4", "another later line")));
			const from = fault.sent.length;
			const cached = await answerOf(writer.append(X, { retry: written.handle }));
			const cachedSql = fault.sent.length - from;
			const otherPayload = await answerOf(writer.append(line("w4", "other bytes"), { retry: written.handle }));
			const otherKind = await answerOf(store.unlink(s.file, { retry: written.handle }));
			const otherWriter = store.openWriter(other.file);
			const otherPath = await answerOf(otherWriter.append(X, { retry: written.handle }));
			const mismatchSql = fault.sent.length - from;
			await writer.close().catch(() => undefined);
			await otherWriter.close().catch(() => undefined);
			// A handle of a closed store.
			const closing = await db.open({ claims: false });
			const closingWriter = closing.openWriter(other.file);
			const minted = await answerOf(closingWriter.append(line("v4", "from a store that closes")));
			await closingWriter.close();
			closing.close();
			const foreignFrom = fault.sent.length;
			const foreign = await answerOf(
				store.openWriter(other.file).append(line("v4", "from a store that closes"), { retry: minted.handle }),
			);
			expect({
				written: written.answer,
				cached: cached.answer,
				cachedSql,
				otherPayload: otherPayload.answer,
				otherKind: otherKind.answer,
				otherPath: otherPath.answer,
				mismatchSql,
				foreign: foreign.answer,
				foreignSql: fault.sent.length - foreignFrom,
			}).toEqual({
				written: "written",
				// r6 section 2: a conclusive handle answers `written` or `replayed` as `replayed`.
				cached: "replayed",
				cachedSql: 0,
				otherPayload: SessionWriteHandleMismatchError.name,
				otherKind: SessionWriteHandleMismatchError.name,
				otherPath: SessionWriteHandleMismatchError.name,
				mismatchSql: 0,
				foreign: SessionWriteHandleForeignError.name,
				foreignSql: 0,
			});
		}, 60_000);

		/**
		 * An append of a new line whose answer is lost and whose immediate settle is blocked, so its call rejects
		 * `unknown`; with `rollBack` the attempt never commits (the settle answers `void`), else it commits (`done`).
		 * With `guarded` off, a call that ends otherwise is returned (`first`) for the row to assert, not reported as
		 * a setup that did not hold.
		 */
		async function undecidedAppend(db: LeaseDb, n: number, rollBack: boolean, { guarded = true } = {}) {
			const s = session(n);
			await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const X = line(`drain-${n}`, "the append whose answer is lost");
			const writer = store.openWriter(s.file);
			fault.armed = true;
			fault.rollBack = rollBack;
			fault.blockSettle = true;
			const first = await answerOf(writer.append(X));
			await writer.close().catch(() => undefined);
			if (guarded && (first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle)) {
				throw new Error(`UNKNOWN: the append did not end unknown with a handle (${first.answer})`);
			}
			return { file: s.file, store, fault, X, first, handle: first.handle! };
		}

		// Drain (r6 section 13, 23:23Z): each request's outcome as it is at drain time; one still undecided stays
		// and is reported each time; a decided one leaves when a drain reports it, `done` silently, `void` once.
		for (const settled of ["done", "void"] as const) {
			it(`Drain ${settled === "done" ? "row 1" : "row 2"}: an append's answer is lost and the settle answers ${settled} before the drain: drain ${settled === "done" ? "resolves, and the line is stored once" : "rejects with SessionWriteVoidError"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const lost = await undecidedAppend(db, settled === "done" ? 21 : 22, settled === "void");
				lost.fault.blockSettle = false;
				await lost.store.settleRequests!([lost.file]).catch(() => undefined);
				const outcome = await settledYet(lost.handle.outcome);
				const drained = await answerOf(lost.store.drain(lost.file));
				const row = await db.row(lost.file);
				expect({ outcome, drained: drained.answer, stored: count(row?.content, lost.X) }).toEqual({
					outcome: "settled",
					drained: settled === "done" ? "ok" : SessionWriteVoidError.name,
					stored: settled === "done" ? 1 : 0,
				});
			}, 60_000);
		}

		it("Drain row 3: settlement blocked: drain rejects with SessionWriteOutcomeUnknownError carrying the handle", async () => {
			await using db = await openLeaseDb(adapter, url!);
			// Settlement blocked is what this row tests: the append's own answer is asserted, not guarded.
			const lost = await undecidedAppend(db, 23, false, { guarded: false });
			const drained = await answerOf(lost.store.drain(lost.file));
			expect({
				appended: lost.first.answer,
				appendHandle: lost.first.handle !== undefined,
				drained: drained.answer,
				handle: drained.handle !== undefined && drained.handle === lost.first.handle,
			}).toEqual({
				appended: SessionWriteOutcomeUnknownError.name,
				appendHandle: true,
				drained: SessionWriteOutcomeUnknownError.name,
				handle: true,
			});
		}, 60_000);

		for (const settled of ["done", "void"] as const) {
			it(
				settled === "done"
					? "Drain row 4: undecided at drain 1 (rejects unknown, with the handle); the settle answers done: drain 2 resolves"
					: "Drain row 5: undecided at drain 1; the settle answers void: drain 2 rejects with SessionWriteVoidError, and drain 3 resolves",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const lost = await undecidedAppend(db, settled === "done" ? 24 : 25, settled === "void");
					const drain1 = await answerOf(lost.store.drain(lost.file));
					// Drain does not settle: the request stays undecided, and a second drain says so again.
					const again = await answerOf(lost.store.drain(lost.file));
					lost.fault.blockSettle = false;
					await lost.store.settleRequests!([lost.file]).catch(() => undefined);
					const drain2 = await answerOf(lost.store.drain(lost.file));
					const drain3 = await answerOf(lost.store.drain(lost.file));
					const row = await db.row(lost.file);
					expect({
						drain1: drain1.answer,
						handle: drain1.handle === lost.handle,
						again: again.answer,
						drain2: drain2.answer,
						drain3: drain3.answer,
						stored: count(row?.content, lost.X),
					}).toEqual({
						drain1: SessionWriteOutcomeUnknownError.name,
						handle: true,
						again: SessionWriteOutcomeUnknownError.name,
						drain2: settled === "done" ? "ok" : SessionWriteVoidError.name,
						drain3: "ok",
						stored: settled === "done" ? 1 : 0,
					});
				},
				60_000,
			);
		}

		// U5 (r6 section 13, 21:42Z and 21:44Z): the receipt table is `<table>_reqs`, and every name the receipt work
		// derives from the table name fits in 63 bytes beside a 57-character table name, the longest the store allows.
		// PostgreSQL chooses the implicit names of the receipt table's primary key and check constraint itself, so the
		// row checks that both exist on that table.
		it("U5: a store whose table name has 57 characters writes a receipt and settles a lost answer by it, in <table>_reqs", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const table = `${db.table}_${"r".repeat(56 - db.table.length)}`;
			const s = session(96);
			const fault = lostReplyFault(adapter, journalWrite(s.file), { sqliteAfterCommit: true });
			const client = openTestSqlClient(db.dsn);
			const drop = async () => {
				for (const suffix of ["_reqs", "_ids", "_refs", "_blobs", "_parts", ""]) {
					await db.sql(`DROP TABLE IF EXISTS ${table}${suffix}`).catch(() => undefined);
				}
			};
			try {
				// The start's answer is read, not awaited bare: a start that rejects fails the row's own assertion.
				const starting = await SqlSessionStorage.create({
					client: lostReplyClient(client, adapter, fault),
					table,
					leaseTable: db.leaseTable,
					claims: false,
				}).then(
					(created): SqlSessionStorage | Error => created,
					(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
				);
				const store = starting instanceof SqlSessionStorage ? starting : undefined;
				const X = line("u5", "the append whose answer is lost");
				let appended = "not started";
				let content = "";
				if (store) {
					await store.refresh();
					// A receipt write: the first write's request leaves its `done` receipt.
					const first = line(s.id, "the first line");
					await store.writeText(s.file, first);
					await store.drain();
					// A settle: the append's COMMIT lands and its answer is lost; the settle at once finds its receipt.
					fault.armed = true;
					const writer = store.openWriter(s.file);
					appended = (await answerOf(writer.append(X))).answer;
					await writer.close().catch(() => undefined);
					const row = await db.sql(`SELECT content FROM ${table} WHERE path = @1`, [s.file]);
					const parts = await db.sql(`SELECT content FROM ${table}_parts WHERE path = @1 ORDER BY start_offset`, [
						s.file,
					]);
					content = String(row[0]?.content ?? "") + parts.map(part => String(part.content)).join("");
				}
				// The receipts are read from <table>_reqs by that name: a store that keeps them under another name
				// leaves no such table, which the row reports instead of throwing.
				const states = await db.sql(`SELECT state FROM ${table}_reqs`).then(
					rows => rows.map(entry => String(entry.state)),
					() => undefined,
				);
				const postgres =
					adapter === "postgres"
						? {
								named: (await db.sql("SELECT relname FROM pg_class WHERE relname = @1", [`${table}_reqs`]))
									.length,
								constraints: (
									await db.sql("SELECT contype FROM pg_constraint WHERE conrelid = to_regclass(@1)", [
										`${table}_reqs`,
									])
								)
									.map(entry => String(entry.contype))
									.sort(),
							}
						: "not PostgreSQL";
				expect({
					started: starting instanceof Error ? starting.name : "ok",
					length: table.length,
					fired: fault.lost,
					appended,
					settles: fault.settles > 0,
					stored: count(content, X),
					done: states ? states.includes("done") : "no <table>_reqs table",
					postgres,
				}).toEqual({
					started: "ok",
					length: 57,
					fired: 1,
					// The settle found the attempt's `done` receipt (r6 section 4).
					appended: "replayed",
					settles: true,
					stored: 1,
					done: true,
					postgres: adapter === "postgres" ? { named: 1, constraints: ["c", "p"] } : "not PostgreSQL",
				});
			} finally {
				await drop();
				await client.end?.();
			}
		}, 60_000);

		// Released receipts (r6 section 4b; r6 section 13, 02:19Z: inside the next journal write's transaction). A
		// released id leaves the store's queue only when the write that deletes it gets the commit proof (section 4).
		it("Released receipts, committed: the next journal write deletes the released receipt inside its own transaction", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(90);
			const { store, fault } = await faulted(db, adapter, s.file);
			const A = line("a", "the first write");
			const first = await answerOf(store.writeText(s.file, A));
			const [a] = requestIds(fault);
			const afterA = a === undefined ? undefined : (await receipts(db)).get(a);
			const from = fault.sent.length;
			const writer = store.openWriter(s.file);
			const B = line("b", "the next write");
			const second = await answerOf(writer.append(B));
			const [b] = requestIds(fault, from);
			const deletes = releasedDeletes(fault, s.file, from);
			const held = await receipts(db);
			await writer.close();
			expect({
				first: first.answer,
				afterA,
				second: second.answer,
				deletes,
				a: a === undefined ? "no id" : (held.get(a) ?? "deleted"),
				b: b === undefined ? "no id" : (held.get(b) ?? "deleted"),
				row: (await db.row(s.file))?.content,
			}).toEqual({
				first: "written",
				afterA: "done",
				second: "written",
				deletes: [{ ids: [a], withWrite: true, end: "COMMIT" }],
				a: "deleted",
				b: "done",
				row: A + B,
			});
		}, 60_000);

		it("Released receipts, the write rolls back: the ids stay queued, and the next write deletes them", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const src = session(91);
			const dst = session(92);
			const { store, fault } = await faulted(db, adapter, src.file);
			const A = line("a", "the source");
			const first = await answerOf(store.writeText(src.file, A));
			const [a] = requestIds(fault);
			// A no-replace move onto a row a peer wrote after this store's view was read: refused under the row lock,
			// after the delete ran, so its transaction rolls back (r6 section 13, the move onto a peer's row).
			await store.refresh();
			const peer = await db.open({ claims: false });
			await peer.writeText(dst.file, line("d", "the peer's destination"));
			await peer.drain();
			const fromMove = fault.sent.length;
			const moved = await answerOf(store.renameNoReplace!(src.file, dst.file));
			const moveDeletes = releasedDeletes(fault, dst.file, fromMove);
			const afterMove = a === undefined ? undefined : (await receipts(db)).get(a);
			const fromNext = fault.sent.length;
			const writer = store.openWriter(src.file);
			const B = line("b", "the next write");
			const next = await answerOf(writer.append(B));
			const nextDeletes = releasedDeletes(fault, src.file, fromNext);
			const afterNext = a === undefined ? undefined : (await receipts(db)).get(a);
			await writer.close();
			expect({
				first: first.answer,
				moved: moved.answer,
				moveDeletes,
				afterMove,
				next: next.answer,
				nextDeletes,
				afterNext: afterNext ?? "deleted",
				row: (await db.row(src.file))?.content,
			}).toEqual({
				first: "written",
				moved: "Error",
				moveDeletes: [{ ids: [a], withWrite: false, end: "ROLLBACK" }],
				afterMove: "done",
				next: "written",
				nextDeletes: [{ ids: [a], withWrite: true, end: "COMMIT" }],
				afterNext: "deleted",
				row: A + B,
			});
		}, 60_000);

		it("Warm append statements (r6 section 13, 02:19Z, condition 3): one transaction, the delete of the released receipt inside it", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(94);
			const { store, fault } = await faulted(db, adapter, s.file);
			// A session past the header window (64 KiB), as most are: no append reads its head for the id row rule.
			await store.writeText(s.file, line("a", `the first write ${"x".repeat(70_000)}`));
			const writer = store.openWriter(s.file);
			// The first append prepares the statements and releases its receipt; the second is the warm one counted.
			await writer.append(line("b", "the warm-up append"));
			const from = fault.sent.length;
			const appended = await answerOf(writer.append(line("c", "the counted append")));
			const statements = fault.sent.slice(from).map(({ query }) => statementKind(query));
			await writer.close();
			console.log("WARM_APPEND", JSON.stringify({ server: db.server, roundTrips: statements.length, statements }));
			expect({ appended: appended.answer, roundTrips: statements.length, statements }).toEqual({
				appended: "written",
				...WARM_APPEND[db.server],
			});
		}, 60_000);

		it("Append result (r6 section 3): the revision an append's result names, which its owner's pin takes, is the row a fresh read finds after it; the next append through that pin is written", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(95);
			const store = await db.open();
			await store.writeText(s.file, line("a", "the first write"));
			await store.drain();
			const owner = {};
			const before = await store.readStoredRevision!(s.file);
			if (before === "absent") throw new Error("the first write left no row");
			store.pinRevision!(s.file, before, owner);
			const writer = store.openWriter(s.file, { pinOwner: owner });
			const first = await answerOf(writer.append(line("b", "the first append")));
			const pinned = store.pinnedRevision!(s.file, owner);
			const fresh = await store.readStoredRevision!(s.file);
			if (fresh === "absent") throw new Error("the append left no row");
			const second = await answerOf(writer.append(line("c", "the second append")));
			// The second append's answer is in the assertion; a close that rejects with it must not skip the assertion.
			await writer.close().catch(() => undefined);
			expect({
				first: first.answer,
				pin: pinned && { size: pinned.size, tag: pinned.tag },
				second: second.answer,
				row: (await db.row(s.file))?.content,
			}).toEqual({
				first: "written",
				pin: { size: fresh.size, tag: fresh.tag },
				second: "written",
				row: line("a", "the first write") + line("b", "the first append") + line("c", "the second append"),
			});
		}, 60_000);

		for (const arm of ["committed", "rolled back"] as const) {
			it(`Released receipts, the COMMIT gives no commit proof (${arm}, its answer lost): the ids stay queued, and the next write deletes them again${arm === "committed" ? ", with no effect" : ""}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(93);
				const { store, fault } = await faulted(db, adapter, s.file);
				const A = line("a", "the first write");
				const first = await answerOf(store.writeText(s.file, A));
				const [a] = requestIds(fault);
				const writer = store.openWriter(s.file);
				const B = line("b", "the write whose answer is lost");
				fault.armed = true;
				fault.rollBack = arm === "rolled back";
				const fromLost = fault.sent.length;
				const lost = await answerOf(writer.append(B));
				const [b] = requestIds(fault, fromLost);
				const lostDeletes = releasedDeletes(fault, s.file, fromLost);
				const afterLost = a === undefined ? undefined : (await receipts(db)).get(a);
				const fromNext = fault.sent.length;
				const C = line("c", "the next write");
				const next = await answerOf(writer.append(C));
				const nextDeletes = releasedDeletes(fault, s.file, fromNext);
				const held = await receipts(db);
				// The writer's close reports the earlier failed append.
				await writer.close().catch(() => undefined);
				// SQLite: the attempt's call returned, which proves it finished (r6 section 4b, item 2), so the lost
				// answer's own receipt is released and deleted with A's. Elsewhere it stays for the life of the table.
				const bFinished = adapter === "sqlite";
				expect({
					first: first.answer,
					lost: lost.answer,
					lostDeletes: lostDeletes.map(({ ids }) => ids),
					afterLost: afterLost ?? "deleted",
					next: next.answer,
					nextDeletes,
					a: a === undefined ? "no id" : (held.get(a) ?? "deleted"),
					b: b === undefined ? "no id" : (held.get(b) ?? "deleted"),
					row: (await db.row(s.file))?.content,
				}).toEqual({
					first: "written",
					lost: arm === "committed" ? "replayed" : SessionWriteVoidError.name,
					lostDeletes: [[a]],
					afterLost: arm === "committed" ? "deleted" : "done",
					next: "written",
					nextDeletes: [{ ids: bFinished ? [a, b] : [a], withWrite: true, end: "COMMIT" }],
					a: "deleted",
					b: bFinished ? "deleted" : arm === "committed" ? "done" : "void",
					row: arm === "committed" ? A + B + C : A + C,
				});
			}, 60_000);
		}
	});
}

const POSTGRES_URL = LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;

/** A pin as a row names it: its size, and whether it names a revision. */
function pinName(pin: { size: number; tag: string } | undefined): string {
	if (!pin) return "none";
	return pin.tag === NO_JOURNAL_TAG ? `${pin.size}, no revision` : `${pin.size}, tagged`;
}

/**
 * A conclusive result that names no revision (r6 section 7 as amended, section 13 02:42Z): the slot
 * takes `{ size, tag: NO_JOURNAL_TAG }`, so the owner's next whole write is a pinned refusal. The owner creates the
 * file (its create pin, section 7 A2), appends a line through a client that drops the append statement's `left_tag`,
 * another writer makes a change of the same length, the owner's store refreshes, and the owner writes the whole file
 * at the size it expects. Before the rule the append dropped the pin, and that write replaced the other writer's row.
 */
describe.skipIf(!POSTGRES_URL)("CHAIN9 tagless results (postgres)", () => {
	for (const arm of ["tag dropped", "tag kept", "tag dropped, replayed"] as const) {
		it(`Tagless result (r6 section 7, 02:42Z), ${arm}: the owner's next whole write is refused, and the other writer's row stays`, async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL!);
			const s = session(arm === "tag dropped" ? 95 : arm === "tag kept" ? 96 : 97);
			const drop: TagDrop = { on: false, refused: 0 };
			const fault = lostReplyFault("postgres", journalWrite(s.file));
			const store = await db.open({
				claims: false,
				wrap: client => droppingTag(lostReplyClient(client, "postgres", fault), drop),
			});
			const owner = {};
			const body = line("t1", "the created session");
			await store.writeTextAtomic(s.file, body, { expectedSize: null, pinOwner: owner });
			const created = pinName(store.pinnedRevision!(s.file, owner));
			const appended = line("t2", "an appended turn");
			drop.on = arm !== "tag kept";
			// The replayed twin: the append commits, its answer is lost, and its settle answers `done` from the receipt,
			// whose result names no revision either.
			fault.armed = arm === "tag dropped, replayed";
			const writer = store.openWriter(s.file, { flags: "a", pinOwner: owner });
			const append = await answerOf(writer.append(appended));
			drop.on = false;
			const afterAppend = pinName(store.pinnedRevision!(s.file, owner));
			const peer = await db.open({ claims: false });
			const changed = (body + appended).toUpperCase();
			await peer.writeText(s.file, changed);
			await peer.drain();
			await store.refresh();
			const next = line("t1", "the owner's whole write, a new body");
			const whole = await answerOf(
				store.writeTextAtomic(s.file, next, { expectedSize: Buffer.byteLength(body + appended), pinOwner: owner }),
			);
			const row = (await db.row(s.file))?.content;
			await writer.close().catch(() => undefined);
			const size = Buffer.byteLength(body + appended);
			expect({
				sameLength: Buffer.byteLength(changed) === size,
				created,
				append: append.answer,
				lost: fault.lost,
				afterAppend,
				whole: whole.answer,
				row: row === next ? "the owner's" : row === changed ? "the other writer's" : row,
			}).toEqual({
				sameLength: true,
				created: `${Buffer.byteLength(body)}, tagged`,
				append: arm === "tag dropped, replayed" ? "replayed" : "written",
				lost: arm === "tag dropped, replayed" ? 1 : 0,
				afterAppend: arm === "tag kept" ? `${size}, tagged` : `${size}, no revision`,
				whole: SessionWriteConflictError.name,
				row: "the other writer's",
			});
		}, 60_000);
	}
});

/**
 * A backend that takes receipts and compares tags, whose appends answer a conclusive result that names no revision
 * (as a PostgreSQL client that drops the append's tag), and whose whole writes compare a stated tag.
 */
class TaglessAppendBackend implements SessionStorageBackend {
	readonly takesReceipts = true;
	readonly comparesTags = true;
	readonly #memory = new MemoryBackend();
	readonly #tags = new Map<string, number>();

	/** Each session's stored text. */
	get sessions(): Map<string, string> {
		return this.#memory.sessions;
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		return this.#memory.readFull(path);
	}

	readSlices(): Promise<[prefix: string, suffix: string, title: SessionStorageReadTitle]> {
		return this.#memory.readSlices();
	}

	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}

	truncate(path: string): Promise<void> {
		return this.#memory.truncate(path);
	}

	remove(paths: string[]): Promise<void> {
		return this.#memory.remove(paths);
	}

	move(src: string, dst: string): Promise<void> {
		return this.#memory.move(src, dst);
	}

	#revision(path: string): JournalRevision {
		const text = this.sessions.get(path);
		return text === undefined ? "absent" : { size: Buffer.byteLength(text), tag: `w:${this.#tags.get(path) ?? 0}` };
	}

	#check(path: string, base: JournalWriteBase | undefined): void {
		if (base?.expectedTag === undefined) return;
		const now = this.#revision(path);
		if (now !== "absent" && now.size === base.expectedSize && now.tag === base.expectedTag) return;
		throw new SessionWriteConflictError(path, base.expectedSize ?? null, now === "absent" ? null : now.size);
	}

	#grew(path: string, text: string): number {
		this.sessions.set(path, text);
		const tag = (this.#tags.get(path) ?? 0) + 1;
		this.#tags.set(path, tag);
		return tag;
	}

	readStoredRevision(path: string): Promise<JournalRevision> {
		return Promise.resolve(this.#revision(path));
	}

	settleRequest(): Promise<RequestSettle> {
		return Promise.resolve({ state: "void" });
	}

	releaseRequests(): void {}

	writeFull(
		path: string,
		content: string,
		_mtimeMs?: number,
		_title?: unknown,
		_expectedSize?: number | null,
		base?: JournalWriteBase,
	): Promise<JournalOutcome> {
		try {
			this.#check(path, base);
		} catch (error) {
			return Promise.reject(error);
		}
		const tag = this.#grew(path, content);
		return Promise.resolve({ outcome: "written", result: { size: Buffer.byteLength(content), tag: `w:${tag}` } });
	}

	append(
		path: string,
		line: string,
		_mtimeMs?: number,
		_expectedSize?: number,
		base?: JournalWriteBase,
	): Promise<JournalOutcome> {
		try {
			this.#check(path, base);
		} catch (error) {
			return Promise.reject(error);
		}
		const before = this.sessions.get(path) ?? "";
		this.#grew(path, before + line);
		const at = Buffer.byteLength(before);
		const bytes = Buffer.byteLength(line);
		// No tag: the result names no revision.
		return Promise.resolve({ outcome: "written", result: { size: at + bytes, at, bytes } });
	}
}

describe("CHAIN9 tagless results on an unpinned slot (r6 section 7 as amended, 02:42Z)", () => {
	it("a conclusive tagless append on an unpinned slot leaves the slot { size, NO_JOURNAL_TAG }, and the owner's next whole write is a pinned refusal", async () => {
		const backend = new TaglessAppendBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/--tagless--/tagless.jsonl";
		const seedText = line("s", "the seed, written with no owner");
		await storage.writeText(file, seedText);
		const owner = {};
		const before = pinName(storage.pinnedRevision!(file, owner));
		const appended = line("a", "the owner's append");
		const writer = storage.openWriter(file, { flags: "a", pinOwner: owner });
		const append = await answerOf(writer.append(appended));
		const afterAppend = pinName(storage.pinnedRevision!(file, owner));
		const size = Buffer.byteLength(seedText + appended);
		const whole = await answerOf(
			storage.writeTextAtomic(file, line("w", "the owner's whole write"), { expectedSize: size, pinOwner: owner }),
		);
		await writer.close().catch(() => undefined);
		expect({
			before,
			append: append.answer,
			afterAppend,
			whole: whole.answer,
			stored: backend.sessions.get(file),
		}).toEqual({
			before: "none",
			append: "written",
			afterAppend: `${size}, no revision`,
			whole: SessionWriteConflictError.name,
			stored: seedText + appended,
		});
	});
});

describe("Released receipt delete text (r6 section 13, 02:19Z, condition 1)", () => {
	it("writes in ids that are 32 lower-case hex digits, and throws on any other id, building nothing", () => {
		const good = ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"];
		const built = pgReceiptDeleteText('"public".t_reqs', good);
		const refused = ["0123456789ABCDEF0123456789ABCDEF", "x' OR '1'='1", `${good[0]}'); DROP TABLE t; --`, ""].map(
			id => {
				try {
					return pgReceiptDeleteText('"public".t_reqs', [good[0] ?? "", id]);
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
		);
		expect({ built, refused }).toEqual({
			built: `DELETE FROM "public".t_reqs WHERE request_id IN ('${good[0]}', '${good[1]}')`,
			refused: [
				'SqlSessionStorage: a released receipt id must be 32 lower-case hex digits (got "0123456789ABCDEF0123456789ABCDEF")',
				`SqlSessionStorage: a released receipt id must be 32 lower-case hex digits (got "x' OR '1'='1")`,
				`SqlSessionStorage: a released receipt id must be 32 lower-case hex digits (got ${JSON.stringify(`${good[0]}'); DROP TABLE t; --`)})`,
				'SqlSessionStorage: a released receipt id must be 32 lower-case hex digits (got "")',
			],
		});
	});
});

/**
 * A request that ended `not sent` leaves the store nothing to keep (CHAIN9 sections 4b and 8): none of its attempts
 * handed a `COMMIT` over, so no receipt of it can exist, and its owner sends it no more. The store forgets it once
 * nothing of it runs, and queues no delete for it. Before, its entry stayed in the store's request map for the store's
 * life: its owner never releases a request that ended `not sent` (only `written`, `replayed` and `void` results are
 * released, r6 section 4b).
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 requests that ended not sent (${adapter})`, () => {
		it("Not-sent request forgotten (r6 sections 4b and 8): three pinned refusals in the server's transaction leave the store tracking no request; the one receipt delete queued is the create's", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ claims: false });
			const s = session(61);
			const owner = {};
			const body = line("t1", "the owner's created session");
			await store.writeTextAtomic(s.file, body, { expectedSize: null, pinOwner: owner });
			const afterCreate = store._trackedRequests();
			// Another writer changes the row, so each whole write of the owner at its pin is refused in the transaction.
			const peer = await db.open({ claims: false });
			await peer.writeText(s.file, line("t1", "another writer's session"));
			await peer.drain();
			const refusals: string[] = [];
			for (const n of [1, 2, 3]) {
				const answer = await answerOf(
					store.writeTextAtomic(s.file, line("w", `the owner's whole write ${n}`), {
						expectedSize: Buffer.byteLength(body),
						pinOwner: owner,
					}),
				);
				refusals.push(answer.answer);
			}
			await store.drain().catch(() => undefined);
			expect({
				afterCreate,
				refusals,
				tracked: store._trackedRequests(),
				queuedDeletes: store._queuedReceiptDeletes(),
			}).toEqual({
				afterCreate: 0,
				refusals: [SessionWriteConflictError.name, SessionWriteConflictError.name, SessionWriteConflictError.name],
				tracked: 0,
				// The create's receipt, released after it was written (r6 section 4b); the refusals left none to delete.
				queuedDeletes: 1,
			});
		}, 60_000);
	});
}

/**
 * An append longer than one statement carries (r6 section 13, 03:57Z): the backend's appendBatch is
 * deleted, and the single append stores its line in parts of at most 1 MiB on MySQL, MariaDB and SQLite, each part a
 * statement of its own, all in the append's one transaction with its one receipt; PostgreSQL binds the line in one
 * statement, one part. The line here is a tool result of six strings of 500,000 ESC characters, about 18 MB, past
 * MariaDB's default `max_allowed_packet` of 16 MiB, which this row sets on MySQL and MariaDB both. Before, the single
 * append refused it by name there (`SessionWriteTooLargeError`).
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 an append past one statement (${adapter})`, () => {
		it("Part split, 18 MB line (r6 section 13, 03:57Z): the line lands in one request on a 16 MiB max_allowed_packet, in parts of at most 1 MiB (one part on PostgreSQL); its reply lost, the retry with its handle answers replayed from the receipt and writes nothing", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const restore = adapter === "mysql" ? await setPacket(db, 16 * 1024 * 1024) : undefined;
			try {
				const s = session(64);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const X = controlLine("x64");
				const bytes = Buffer.byteLength(X);
				const writer = store.openWriter(s.file);
				fault.armed = true;
				fault.blockSettle = true;
				const first = await answerOf(writer.append(X));
				fault.blockSettle = false;
				const ids = requestIds(fault);
				const beforeRetry = fault.sent.length;
				const retry = await answerOf(writer.append(X, { retry: first.handle }));
				const retryWrites = journalWrites(fault, s.file, beforeRetry);
				await writer.close().catch(() => undefined);
				const row = await db.row(s.file);
				const parts = (await partSizes(db, s.file)).filter(part => part.offset >= Buffer.byteLength(seeded));
				expect({
					pastPacket: bytes > 16 * 1024 * 1024,
					first: first.answer,
					requests: ids.length,
					lost: fault.lost,
					retry: retry.answer,
					retryWrites,
					exact: row?.content === seeded + X,
					parts: parts.length,
					largest: Math.max(...parts.map(part => part.bytes)),
				}).toEqual({
					pastPacket: true,
					first: SessionWriteOutcomeUnknownError.name,
					requests: 1,
					lost: 1,
					retry: "replayed",
					retryWrites: 0,
					exact: true,
					// The line is ASCII (JSON writes each ESC as six ASCII bytes), so every part but the last is 1 MiB.
					parts: adapter === "postgres" ? 1 : Math.ceil(bytes / PART_BYTES),
					largest: adapter === "postgres" ? bytes : PART_BYTES,
				});
			} finally {
				await restore?.();
			}
		}, 120_000);
	});
}

/**
 * A store of `db` that claims sessions or not, whose client carries a lost-reply fault on the journal writes of any of
 * `files`.
 */
async function faultedOn(
	db: LeaseDb,
	adapter: SqlSessionStorageAdapter,
	files: readonly string[],
	claims: boolean,
	ahead: AheadOfSettle = {},
) {
	const matches = files.map(file => journalWrite(file));
	const fault = lostReplyFault(adapter, (query, values) => matches.some(match => match(query, values)), {
		sqliteAfterCommit: true,
	});
	const store = await db.open({
		claims,
		lease: STILL,
		wrap: client => lostReplyClient(aheadOfSettle(client, fault, ahead), adapter, fault),
	});
	return { store, fault };
}

/** Work to run once, after the fault fired and before the next transaction opens: the settle at once's. */
interface AheadOfSettle {
	run?: () => Promise<void>;
}

/**
 * `client`, which runs `ahead.run` once before the first transaction it opens after `fault` fired. Another writer's
 * work then lands between the lost `COMMIT` and the settle at once, also on SQLite, where the settle's `BEGIN
 * IMMEDIATE` holds the write lock until it ends.
 */
function aheadOfSettle(
	client: SqlSessionStorageClient,
	fault: LostReply,
	ahead: AheadOfSettle,
): SqlSessionStorageClient {
	const opening = /^\s*(?:BEGIN|START TRANSACTION)\b/i;
	const before = async (query?: string): Promise<void> => {
		const run = ahead.run;
		if (!run || fault.lost === 0 || (query !== undefined && !opening.test(query))) return;
		ahead.run = undefined;
		await run();
	};
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: async (query, values) => {
			await before(query);
			return client.unsafe(query, values);
		},
		transaction: async callback => {
			await before();
			return client.transaction(callback);
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: async (query: string, values?: unknown[]) => {
						await before(query);
						return connection.unsafe(query, values);
					},
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/**
 * `call`, whose journal write's reply is lost and whose settle at once fails, as on a connection that ended (r6
 * section 4): it answers unknown with its handle. A settle of an earlier request before its attempt (r6 section 8)
 * still runs.
 */
async function lostUnsettled(fault: LostReply, call: () => Promise<SessionWriteAnswer | void>): Promise<Answer> {
	const before = fault.lost;
	fault.armed = true;
	fault.holdSettle = async () => {
		fault.blockSettle = fault.lost > before;
	};
	try {
		return await answerOf(call());
	} finally {
		fault.holdSettle = undefined;
		fault.blockSettle = false;
		fault.armed = false;
	}
}

/** The path `file` moves to in the retry rows. */
function movedPath(file: string): string {
	return file.replace(/\.jsonl$/, "-moved.jsonl");
}

/** What another writer or store does to the file between the lost reply and the retry, in the retry rows. */
const RETRY_CHANGES = [
	"untouched",
	"moved by this store",
	"moved by another store",
	"moved by this store, and a copy put back where it was",
	"appended to by another writer",
	"rewritten by another writer, which moved the line",
	"rewritten by another writer, which kept the line and dropped the one after it",
	"rewritten by another writer, which put other bytes of the same entry where the line was",
	"rewritten by another writer, which ran the line on from the one before it",
] as const;

/** The lines of several requests, in the rows of several lost replies. */
const SEVERAL_ARMS = [
	"two appends lost one after the other, after a long request lost on another file",
	"two appends lost one after the other, nothing on another file (the control)",
	"an append lost, then a long request and a line lost on another file",
	"an append lost, nothing on another file (the control)",
	"the same bytes lost on another file too",
	"the same bytes appended to another file after",
	"the same bytes in two files, no reply lost (the control)",
] as const;

/**
 * Rows of the content-replay rows' losses, which r6 section 13 (08:48Z) deleted with that code: a request whose reply
 * is lost is retried with its handle (r6 section 2), and a call with no handle is a new write. Each row runs on SQLite,
 * PostgreSQL, MySQL and MariaDB.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 retries with the handle (${adapter})`, () => {
		for (const change of RETRY_CHANGES) {
			for (const claims of [false, true] as const) {
				it(`Retry after a change (r6 section 13, 08:48Z), the file ${change} (${claims ? "a store that claims sessions" : "a store that claims none"}): an append's reply is lost and its first settle fails; the retry with its handle on the path it named answers replayed and sends no journal write; the line is stored once, and the next append is written`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(120 + RETRY_CHANGES.indexOf(change) * 2 + (claims ? 1 : 0));
					const moved = movedPath(s.file);
					const seeded = await seed(db, s.file, s.id);
					const { store, fault } = await faultedOn(db, adapter, [s.file, moved], claims);
					const peer = await db.open({ claims: false });
					const X = line("x120", "the append whose reply is lost");
					const Y = line("y120", "the line after it, in the same append");
					const PEER = line("p120", "another writer's line");
					const sameEntry = line("x120", "OTHER BYTES OF THE SAME ENTRY");
					const ranOn = `${seeded.slice(0, -1)} `;
					const dropped =
						change === "rewritten by another writer, which kept the line and dropped the one after it";
					const payload = dropped ? X + Y : X;
					const rewrites: Partial<Record<(typeof RETRY_CHANGES)[number], string>> = {
						"rewritten by another writer, which moved the line": PEER + X,
						"rewritten by another writer, which kept the line and dropped the one after it": seeded + X,
						"rewritten by another writer, which put other bytes of the same entry where the line was":
							seeded + sameEntry,
						"rewritten by another writer, which ran the line on from the one before it": ranOn + X,
					};
					const writer = store.openWriter(s.file);
					const first = await lostUnsettled(fault, () => writer.append(payload));
					let live = s.file;
					const rewrite = rewrites[change];
					if (
						change === "moved by this store" ||
						change === "moved by this store, and a copy put back where it was"
					) {
						await store.rename(s.file, moved);
						live = moved;
						if (change === "moved by this store, and a copy put back where it was") {
							await peer.writeText(s.file, (await db.row(moved))?.content ?? "");
							await peer.drain(s.file);
						}
					} else if (change === "moved by another store") {
						await peer.refresh({ paths: [s.file] });
						await peer.rename(s.file, moved);
						await peer.drain();
						live = moved;
					} else if (change === "appended to by another writer") {
						await peer.refresh({ paths: [s.file] });
						await peer.openWriter(s.file).append(PEER);
						await peer.drain(s.file);
					} else if (rewrite !== undefined) {
						await peer.refresh({ paths: [s.file] });
						await peer.writeText(s.file, rewrite);
						await peer.drain(s.file);
					}
					const beforeRetry = fault.sent.length;
					const retry = await answerOf(writer.append(payload, { retry: first.handle }));
					const retryWrites = journalWrites(fault, s.file, beforeRetry) + journalWrites(fault, moved, beforeRetry);
					const afterRetry = (await db.row(live))?.content;
					const left = live === moved ? ((await db.row(s.file))?.content ?? "no row") : "the file";
					// The next append is a new write: after another store's change it goes from a read of the file, as in the
					// deleted rows (their refresh before the send).
					if (change !== "untouched" && change !== "moved by this store") await store.refresh({ paths: [live] });
					const Z = line("z120", "the next append");
					const next = await answerOf(store.openWriter(live).append(Z));
					const stored = await db.row(live);
					await writer.close().catch(() => undefined);
					expect({
						lost: fault.lost,
						first: first.answer,
						retry: retry.answer,
						retryWrites,
						afterRetry,
						left,
						next: next.answer,
						indexedIsStored: indexSize(store, live) === stored?.byteLen,
						once: count(stored?.content, X),
					}).toEqual({
						lost: 1,
						first: SessionWriteOutcomeUnknownError.name,
						retry: "replayed",
						retryWrites: 0,
						// The retry answers from the receipt and sends nothing: the file keeps what the other writer left
						// (a line the rewrite dropped is not put back).
						afterRetry: rewrite ?? (change === "appended to by another writer" ? seeded + X + PEER : seeded + X),
						left:
							live !== moved
								? "the file"
								: change === "moved by this store, and a copy put back where it was"
									? seeded + X
									: "no row",
						next: "written",
						indexedIsStored: true,
						// The rewrite that put other bytes of the same entry where the line was holds no copy of it.
						once:
							change ===
							"rewritten by another writer, which put other bytes of the same entry where the line was"
								? 0
								: 1,
					});
				}, 60_000);
			}
		}

		for (const claims of [false, true] as const) {
			it(`Retry after a change, control (r6 section 13, 08:48Z) (${claims ? "a store that claims sessions" : "a store that claims none"}): no reply lost; after another writer kept the line and dropped the one after it, a new call with the same bytes appends them again`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(140 + (claims ? 1 : 0));
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faultedOn(db, adapter, [s.file], claims);
				const peer = await db.open({ claims: false });
				const X = line("x140", "an append whose reply comes");
				const Y = line("y140", "the line after it, in the same append");
				const writer = store.openWriter(s.file);
				const first = await answerOf(writer.append(X + Y));
				await peer.refresh({ paths: [s.file] });
				await peer.writeText(s.file, seeded + X);
				await peer.drain(s.file);
				// The new call goes from a read of the file, as in the deleted control (its refresh before the send).
				await store.refresh({ paths: [s.file] });
				const again = await answerOf(writer.append(X + Y));
				await writer.close().catch(() => undefined);
				expect({
					lost: fault.lost,
					first: first.answer,
					again: again.answer,
					content: (await db.row(s.file))?.content,
				}).toEqual({
					lost: 0,
					first: "written",
					// A call with no handle is a new write (r6 section 6): its bytes go again.
					again: "written",
					content: seeded + X + X + Y,
				});
			}, 60_000);
		}

		for (const arm of [
			"untouched",
			"appended to by another writer before the settle",
			"moved by this store while the settle runs",
			"no reply lost (the control)",
		] as const) {
			// On SQLite every store of one process runs its backend calls in one queue (SqlSessionStorage's
			// #exclusive): another store of this process cannot land between the lost COMMIT and the settle at once.
			if (adapter === "sqlite" && arm === "appended to by another writer before the settle") continue;
			it(`Replayed append, index (r6 section 5), ${arm}: an append's reply is lost and the settle at once answers replayed; the index holds no size from the attempt, a reconcile reads the stored size, and the next append is written`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(
					arm === "untouched"
						? 142
						: arm === "appended to by another writer before the settle"
							? 143
							: arm === "moved by this store while the settle runs"
								? 144
								: 145,
				);
				const moved = movedPath(s.file);
				await seed(db, s.file, s.id);
				const ahead: AheadOfSettle = {};
				const { store, fault } = await faultedOn(db, adapter, [s.file, moved], true, ahead);
				const peer = await db.open({ claims: false });
				const X = line("x142", "the append whose reply is lost");
				const PEER = line("p142", "another writer's line, appended before the settle");
				const writer = store.openWriter(s.file);
				let renaming: Promise<unknown> | undefined;
				if (arm !== "no reply lost (the control)") {
					fault.armed = true;
					if (arm === "appended to by another writer before the settle") {
						ahead.run = async () => {
							await peer.refresh({ paths: [s.file] });
							await peer.openWriter(s.file).append(PEER);
							await peer.drain(s.file);
						};
					} else if (arm === "moved by this store while the settle runs") {
						let once = true;
						fault.holdSettle = async () => {
							if (!once) return;
							once = false;
							// Queued behind the append on its path: it runs once the append has its outcome.
							renaming = store.rename(s.file, moved);
						};
					}
				}
				const first = await answerOf(writer.append(X));
				fault.holdSettle = undefined;
				await renaming;
				const live = arm === "moved by this store while the settle runs" ? moved : s.file;
				const before = indexSize(store, live);
				await store.reconcile?.([live]);
				const reconciled = indexSize(store, live);
				const storedBefore = (await db.row(live))?.byteLen;
				const Z = line("z142", "the next append");
				const next = await answerOf(store.openWriter(live).append(Z));
				const stored = await db.row(live);
				await writer.close().catch(() => undefined);
				expect({
					lost: fault.lost,
					first: first.answer,
					before: typeof before === "number" ? (before === storedBefore ? "the stored size" : before) : before,
					reconciled: reconciled === storedBefore,
					next: next.answer,
					indexedIsStored: indexSize(store, live) === stored?.byteLen,
					once: [count(stored?.content, X), count(stored?.content, Z)],
					peer: count(stored?.content, PEER),
				}).toEqual({
					lost: arm === "no reply lost (the control)" ? 0 : 1,
					first: arm === "no reply lost (the control)" ? "written" : "replayed",
					// A replayed outcome marks the path unconfirmed (r6 section 5); a move's destination takes the
					// move's own result, and a written append its own.
					before:
						arm === "untouched" || arm === "appended to by another writer before the settle"
							? "SessionIndexUnconfirmedError"
							: "the stored size",
					reconciled: true,
					next: "written",
					indexedIsStored: true,
					once: [1, 1],
					peer: arm === "appended to by another writer before the settle" ? 1 : 0,
				});
			}, 60_000);
		}

		for (const arm of SEVERAL_ARMS) {
			it(`Retry of several lost replies (r6 section 13, 08:48Z), ${arm}: each request is retried with its handle and answers as the server settled it, with no journal write; every line is stored once in each file`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const n = 146 + SEVERAL_ARMS.indexOf(arm) * 2;
				const s = session(n);
				const o = session(n + 1);
				const seeded = await seed(db, s.file, s.id);
				const seededOther = await seed(db, o.file, o.id);
				const { store, fault } = await faultedOn(db, adapter, [s.file, o.file], false);
				const writer = store.openWriter(s.file);
				const otherWriter = store.openWriter(o.file);
				const A = line("a146", "the first append");
				const A2 = line("b146", "the second append");
				const M = line("m146", "a later line on the other file");
				const LONG = Array.from({ length: 9 }, (_, i) => line(`l14${i}`, String(i).repeat(1_000_000))).join("");
				const lost: Array<{ writer: typeof writer; payload: string; handle: Answer["handle"]; answer: string }> =
					[];
				const lose = async (on: typeof writer, payload: string): Promise<void> => {
					const answered = await lostUnsettled(fault, () => on.append(payload));
					lost.push({ writer: on, payload, handle: answered.handle, answer: answered.answer });
				};
				const answered: string[] = [];
				const wanted = { file: seeded, other: seededOther };
				switch (arm) {
					case "two appends lost one after the other, after a long request lost on another file":
						await lose(otherWriter, LONG);
						await lose(writer, A);
						await lose(writer, A2);
						wanted.other += LONG;
						wanted.file += A + A2;
						break;
					case "two appends lost one after the other, nothing on another file (the control)":
						await lose(writer, A);
						await lose(writer, A2);
						wanted.file += A + A2;
						break;
					case "an append lost, then a long request and a line lost on another file":
						await lose(writer, A);
						await lose(otherWriter, LONG);
						await lose(otherWriter, M);
						wanted.file += A;
						wanted.other += LONG + M;
						break;
					case "an append lost, nothing on another file (the control)":
						await lose(writer, A);
						wanted.file += A;
						break;
					case "the same bytes lost on another file too":
						await lose(writer, A);
						await lose(otherWriter, A);
						wanted.file += A;
						wanted.other += A;
						break;
					case "the same bytes appended to another file after":
						await lose(writer, A);
						answered.push((await answerOf(otherWriter.append(A))).answer);
						wanted.file += A;
						wanted.other += A;
						break;
					case "the same bytes in two files, no reply lost (the control)":
						answered.push(
							(await answerOf(writer.append(A))).answer,
							(await answerOf(otherWriter.append(A))).answer,
						);
						// A call with no handle is a new write (r6 section 6): its bytes go again.
						answered.push((await answerOf(writer.append(A))).answer);
						wanted.file += A + A;
						wanted.other += A;
						break;
				}
				const beforeRetry = fault.sent.length;
				const retries: string[] = [];
				for (const request of lost) {
					retries.push((await answerOf(request.writer.append(request.payload, { retry: request.handle }))).answer);
				}
				const retryWrites = journalWrites(fault, s.file, beforeRetry) + journalWrites(fault, o.file, beforeRetry);
				await writer.close().catch(() => undefined);
				await otherWriter.close().catch(() => undefined);
				const file = (await db.row(s.file))?.content;
				const other = (await db.row(o.file))?.content;
				expect({
					lost: lost.map(request => request.answer),
					answered,
					retries,
					retryWrites,
					file: file === wanted.file ? "as wanted" : file?.slice(0, 2_000),
					other: other === wanted.other ? "as wanted" : other?.slice(0, 2_000),
				}).toEqual({
					lost: lost.map(() => SessionWriteOutcomeUnknownError.name),
					answered:
						arm === "the same bytes appended to another file after"
							? ["written"]
							: arm === "the same bytes in two files, no reply lost (the control)"
								? ["written", "written", "written"]
								: [],
					// Every receipt stays until its owner consumed the outcome (r6 section 4b): no budget lets an older one
					// go, so each retry answers from the receipt or its handle's cached outcome.
					retries: lost.map(() => "replayed"),
					retryWrites: 0,
					file: "as wanted",
					other: "as wanted",
				});
			}, 120_000);
		}
	});
}
