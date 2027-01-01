/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) rows of request identity and durable receipts, through the real
 * store: each row on SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one) unless it names
 * fewer. The fault fixture (`sql-lost-reply-fault.ts`) loses a `COMMIT`'s answer after it ran (on SQLite too:
 * `sqliteAfterCommit`), sends `ROLLBACK` in its place (`rollBack`), and blocks, holds or loses a settle.
 */
import { describe, expect, it } from "bun:test";
import {
	SessionWriteConflictError,
	SessionWriteHandleForeignError,
	SessionWriteHandleMismatchError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	answerOf,
	count,
	faulted,
	indexSize,
	journalWrites,
	line,
	receipts,
	requestIds,
	seed,
	session,
	settledYet,
} from "./sql-chain9-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 receipts (${adapter})`, () => {
		/**
		 * A no-replace move onto a row a peer wrote, which this store's view lacks (Main, r6 section 13, 2027-01-01,
		 * (a)): the destination's frozen expectation says `absent`, and the row found under the lock refuses the move
		 * with EEXIST naming the destination, as the primary key's refusal did, with nothing sent. A replacing move
		 * whose destination expectation the peer's write breaks stays a conflict (`SessionWriteConflictError`), so the
		 * branch covers only the no-replace move. A replacing move compares its destination only through its owner's
		 * pin (r6 section 3; an unpinned one captures the row its first attempt locks and replaces it, as `rename`
		 * does): this arm's owner pins the peer's first revision, and the peer writes again.
		 */
		for (const kind of ["no-replace", "replacing"] as const) {
			it(`Move onto a peer's row (Main, r6 section 13, 2027-01-01, (a)), ${kind}: ${kind === "no-replace" ? "EEXIST naming the destination" : "SessionWriteConflictError"}, both rows unchanged`, async () => {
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
				if (kind === "replacing") {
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
						: store.rename(src.file, dst.file, { pinOwner: owner })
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
				}).toEqual({
					moved:
						kind === "no-replace" ? `Error EEXIST ${dst.file}` : `${SessionWriteConflictError.name} ${dst.file}`,
					...before,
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

		it("Retry through the public API: commit X, lose the reply and the first settle; the retry with the handle answers replayed and writes nothing; a new call with the same bytes appends again", async () => {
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
			await writer.close().catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				first: first.answer,
				retry: retry.answer,
				retryWrites,
				afterRetry: count(afterRetry?.content, X),
				again: again.answer,
				twice: count(row?.content, X),
				exact: row?.content === seeded + X + X,
			}).toEqual({
				first: SessionWriteOutcomeUnknownError.name,
				retry: "replayed",
				retryWrites: 0,
				afterRetry: 1,
				again: "written",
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
		 */
		async function undecidedAppend(db: LeaseDb, n: number, rollBack: boolean) {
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
			if (first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle) {
				throw new Error(`UNKNOWN: the append did not end unknown with a handle (${first.answer})`);
			}
			return { file: s.file, store, fault, X, handle: first.handle };
		}

		// Drain (Main, r6 section 13, 23:23Z): each request's outcome as it is at drain time; one still undecided stays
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
			const lost = await undecidedAppend(db, 23, false);
			const drained = await answerOf(lost.store.drain(lost.file));
			expect({ drained: drained.answer, handle: drained.handle === lost.handle }).toEqual({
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
	});
}
