/**
 * Four rows, each with its control, on request identity: each call is a request with a handle, and an attempt whose
 * answer is lost goes to its settle. The retry rows pass request handles: the original for the lost request, new ones
 * for new lines.
 *
 * The store replays no content (a resend that finds its lines stored, by the revision a lost append told): it settles
 * a lost answer by the request's id, so the rows of that replay are gone.
 *
 * - A delete while the owner puts an older pin back, as the store settles an unknown append: the delete is refused,
 *   and the other store's turn and the owner's pin stay. Control: no restore; the delete removes the session.
 * - The same with an append and then the owner's whole write: the other store's turn stays. Control: the whole write
 *   lands with the appended line in its body; the append itself is refused before it is sent, as it depends on the
 *   unknown append its settle-first voids (an append fails `not sent` when an earlier append of its path, still
 *   pending when its frame was built, ends `void`).
 * - Two appends whose answers are lost, each settled once: their retries with the original handles answer `replayed`
 *   and write nothing, and a new line is a new request: each line once. One arm lets the store settle and release
 *   them and run its next write first (the retry answers from the handle's cached outcome, with no statement; the
 *   receipts go on SQLite, where the returned call proves each attempt finished, and stay elsewhere, where an attempt
 *   whose reply was lost keeps its receipt for the life of the table); its control retries at once.
 * - Separate requests `[A, A, B]`, `B`'s answer lost: the retries with the original handles write nothing, and a new
 *   line is a new request: each sent line once. Control: distinct lines `[A, B]`.
 */
import { describe, expect, it } from "bun:test";
import {
	type SessionWriteHandle,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { answerOf, count, faulted, indexSize, line, receipts, requestIds, seed, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

/** The seed turn of {@link seed}. */
const SEED_TURN = "the seed turn";
/** The seed turn changed by another store, of the same byte length. */
const PEER_TURN = "the peer turn";

/** `owner` pins `file` at the revision the row holds, with its bytes; returns the row. */
async function pinRow(db: LeaseDb, store: SqlSessionStorage, file: string, owner: object) {
	const row = (await db.row(file))!;
	const revision = await store.readStoredRevision!(file);
	if (revision === "absent") throw new Error("UNKNOWN: the seed is absent");
	store.pinRevision!(
		file,
		{ ...revision, stored: new Bun.CryptoHasher("sha256").update(row.content), title: { title: undefined } },
		owner,
	);
	return row;
}

/** "ok", or the error's name with its cause's name: what a pinned refusal and every other outcome answer. */
function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => {
			const name = error instanceof Error ? error.name : String(error);
			const cause = error instanceof Error && error.cause instanceof Error ? `(${error.cause.name})` : "";
			return `${name}${cause}`;
		},
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`the revision a lost append told (${adapter})`, () => {
		/**
		 * The owner's pin moves from R0 to R1 after another store's write of the same length; then an append `A` rolls
		 * back with its answer lost and its immediate settle blocked, so `A` stays ambiguous. With `restore`, the owner
		 * puts its pin back to R0 while the settle runs (the fixture holds the settle's `void` insert), as a manager
		 * that goes back to the text it held at R0. `write` runs with the text the owner holds (`view`: the seed turn
		 * after `restore`, else the other store's turn); its settle-first settles `A`. Returns what `write` gave, the
		 * row, and the owner's pin after it.
		 */
		async function settleWhileRestored(
			restore: boolean,
			write: (store: SqlSessionStorage, file: string, owner: object, view: string) => Promise<string>,
		) {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(8);
			await seed(db, s.file, s.id);
			const peer = await db.open({ claims: false });
			const { store, fault } = await faulted(db, adapter, s.file);
			const owner = {};
			const first = await pinRow(db, store, s.file, owner);
			const saved = store.pinnedRevision!(s.file, owner)!;
			const peerBody = first.content.replace(SEED_TURN, PEER_TURN);
			await peer.writeText(s.file, peerBody);
			await peer.drain(s.file);
			const second = await pinRow(db, store, s.file, owner);
			const newer = store.pinnedRevision!(s.file, owner)!;
			if (newer.tag === saved.tag || second.byteLen !== first.byteLen || second.content !== peerBody) {
				throw new Error("UNKNOWN: the other store's write did not give a new revision of the same length");
			}
			const writer = store.openWriter(s.file, { pinOwner: owner });
			fault.armed = fault.rollBack = fault.blockSettle = true;
			const rolled = await answerOf(writer.append(line("rolled-a", "the append which does not commit")));
			fault.blockSettle = false;
			if (
				rolled.answer !== SessionWriteOutcomeUnknownError.name ||
				store.pinnedRevision!(s.file, owner)?.unknown?.tag !== newer.tag
			) {
				throw new Error(`UNKNOWN: the append did not stay ambiguous (${rolled.answer})`);
			}
			await writer.close().catch(() => undefined);
			let restored = 0;
			fault.holdSettle = async () => {
				if (!restore || restored > 0) return;
				store.pinRevision!(s.file, saved, owner);
				restored++;
			};
			const settlesBefore = fault.settles;
			const result = await write(store, s.file, owner, restore ? first.content : peerBody);
			fault.holdSettle = undefined;
			// Drain reports A by its state at drain time: `void`, once (a decided request leaves drain's set when a drain
			// reports it).
			const drains = [await outcome(store.drain(s.file)), await outcome(store.drain(s.file))];
			const row = await db.row(s.file);
			return {
				result,
				drains,
				restored,
				settled: fault.settles > settlesBefore,
				row: row === undefined ? "absent" : row.content === peerBody ? "the other store's" : "changed",
				pin: store.pinnedRevision!(s.file, owner)?.tag === saved.tag ? "put back" : "other",
				content: row?.content,
				peerBody,
			};
		}

		for (const restore of [false, true]) {
			it(
				restore
					? "a delete while the owner puts its older pin back, as the store settles an unknown append, is refused: the other store's turn and the pin stay"
					: "control: a delete that settles an unknown append, with the owner's pin as it was, removes the session",
				async () => {
					const seen = await settleWhileRestored(restore, (store, file, owner) =>
						outcome(store.deleteSessionWithArtifacts(file, { pinOwner: owner })),
					);
					expect({
						removed: seen.result === "ok" ? "removed" : "not removed",
						restored: seen.restored,
						settled: seen.settled,
						drains: seen.drains,
						row: seen.row,
						pin: seen.pin,
					}).toEqual({
						removed: restore ? "not removed" : "removed",
						restored: restore ? 1 : 0,
						settled: true,
						drains: [SessionWriteVoidError.name, "ok"],
						row: restore ? "the other store's" : "absent",
						pin: restore ? "put back" : "other",
					});
				},
				60_000,
			);
		}

		for (const restore of [false, true]) {
			it(
				restore
					? "an append while the owner puts its older pin back, as the store settles an unknown append, then the owner's whole write: the other store's turn stays"
					: "control: an append that settles an unknown append, with the owner's pin as it was, is refused as it depends on that append; the owner's whole write lands with its line",
				async () => {
					const B = line("fresh-b", "the append after the settle");
					const seen = await settleWhileRestored(restore, async (store, file, owner, view) => {
						const writer = store.openWriter(file, { pinOwner: owner });
						const appended = await outcome(writer.append(B));
						await writer.close().catch(() => undefined);
						// The owner writes the whole text it holds, with the line it appended.
						const expectedSize = Buffer.byteLength(view + B, "utf8");
						const whole = await outcome(
							store.writeTextAtomic(file, `${view}${B}`, { expectedSize, pinOwner: owner }),
						);
						return `${appended}, ${whole}`;
					});
					expect({
						restored: seen.restored,
						settled: seen.settled,
						drains: seen.drains,
						otherStoresTurn: seen.content?.includes(PEER_TURN) ?? false,
						seedTurnBack: seen.content?.includes(SEED_TURN) ?? false,
						result: seen.result,
						...(!restore && { exact: seen.content === seen.peerBody + B }),
					}).toEqual({
						restored: restore ? 1 : 0,
						settled: true,
						// A's `void` once, then B's refusal once. B depends on A, which was still pending when B's frame was
						// built: B's settle-first settles A `void`, so B fails `not sent` with that `void` as its cause and
						// sends nothing. The whole write carries B in its body.
						drains: [SessionWriteVoidError.name, "SessionWriteNotSentError(SessionWriteVoidError)"],
						otherStoresTurn: true,
						seedTurnBack: false,
						// With the restore, the owner's whole write is refused on its put-back pin;
						// without it, the whole write lands, B's line in it.
						result: `SessionWriteNotSentError(SessionWriteVoidError), ${restore ? "SessionWriteConflictError" : "ok"}`,
						...(!restore && { exact: true }),
					});
				},
				60_000,
			);
		}

		for (const evict of [false, true]) {
			it(
				evict
					? "retries with the original handles of two lost appends, after this store released and deleted their receipts, answer replayed with no statement; a new line lands once"
					: "control: the same retries while the receipts stay answer replayed; a new line lands once",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(9);
					await seed(db, s.file, s.id);
					const { store, fault } = await faulted(db, adapter, s.file);
					const owner = {};
					const original = await pinRow(db, store, s.file, owner);
					const B = line("stored-b", "a line the row holds before the last lost append");
					const A = line("lost-a", "the append whose answer was lost");
					const C = line("fresh-c", "the line the new request adds");
					const writer = store.openWriter(s.file, { pinOwner: owner });
					// B commits with its answer lost and its immediate settle blocked: ambiguous.
					fault.armed = fault.blockSettle = true;
					const lostB = await answerOf(writer.append(B));
					// A's settle-first settles B (`done`); A commits with its answer lost, and its own immediate settle,
					// the second settle, is blocked: A is ambiguous.
					let settle = 0;
					fault.blockSettle = false;
					fault.holdSettle = async () => {
						settle++;
						fault.blockSettle = settle >= 2;
					};
					fault.armed = true;
					const lostA = await answerOf(writer.append(A));
					fault.holdSettle = undefined;
					fault.blockSettle = false;
					const ids = requestIds(fault);
					const afterA = (await db.row(s.file))?.content;
					if (
						lostB.answer !== SessionWriteOutcomeUnknownError.name ||
						lostA.answer !== SessionWriteOutcomeUnknownError.name ||
						fault.lost !== 2 ||
						afterA !== original.content + B + A ||
						ids.length !== 2
					) {
						throw new Error(
							`UNKNOWN: B and A did not commit with their answers lost (${lostB.answer}, ${lostA.answer})`,
						);
					}
					let kept: number | "not compared" = "not compared";
					if (evict) {
						// A settles `done`; the store releases both receipts, and its next journal write, of another
						// session, deletes those whose attempts got a terminal answer on their own connection: on SQLite the
						// call returned, so both go; elsewhere an attempt whose reply was lost keeps its receipt for the life
						// of the table, as no reply proves that attempt finished. Either way the retry answers from the
						// handle, which keeps its request's outcome after the receipt is gone.
						await store.settleRequests!([s.file]);
						const other = session(10);
						await store.writeText(other.file, transcript(other.id, "another session", db.dir.path()));
						await store.drain(other.file);
						const left = await receipts(db);
						kept = ids.filter(id => left.has(id)).length;
					}
					const from = fault.sent.length;
					const retriedB = await answerOf(writer.append(B, { retry: lostB.handle }));
					const retriedA = await answerOf(writer.append(A, { retry: lostA.handle }));
					const retrySql = fault.sent.length - from;
					const fresh = await answerOf(writer.append(C));
					await writer.close().catch(() => undefined);
					// The lost requests settled `done`: drain reports nothing, as it reports a `done` request silently.
					const drained = await outcome(store.drain(s.file));
					await store.reconcile?.([s.file]);
					const row = (await db.row(s.file))!;
					expect({
						retriedB: retriedB.answer,
						retriedA: retriedA.answer,
						retrySql: evict ? retrySql : "not compared",
						kept,
						fresh: fresh.answer,
						drained,
						copies: [count(row.content, A), count(row.content, B), count(row.content, C)],
						exact: row.content === afterA + C,
						index: indexSize(store, s.file) === row.byteLen,
					}).toEqual({
						retriedB: "replayed",
						retriedA: "replayed",
						retrySql: evict ? 0 : "not compared",
						kept: evict ? (adapter === "sqlite" ? 0 : 2) : "not compared",
						fresh: "written",
						drained: "ok",
						copies: [1, 1, 1],
						exact: true,
						index: true,
					});
				},
				120_000,
			);
		}

		for (const repeat of [false, true]) {
			it(
				repeat
					? "separate requests that send one line twice, the last answer lost; the retries with the original handles write nothing, and each sent line is stored once"
					: "control: separate requests of distinct lines, the last answer lost; the retries write nothing, and each line is stored once",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(11);
					await seed(db, s.file, s.id);
					const { store, fault } = await faulted(db, adapter, s.file);
					const owner = {};
					const original = await pinRow(db, store, s.file, owner);
					const A = line("twice-a", "a line sent twice");
					const B = line("unique-b", "a line after it");
					const C = line("fresh-c", "the line a new request adds");
					const sent = repeat ? [A, A, B] : [A, B];
					const expected = original.content + sent.join("");
					const writer = store.openWriter(s.file, { pinOwner: owner });
					const handles: Array<SessionWriteHandle | undefined> = [];
					for (const [index, text] of sent.entries()) {
						const last = index === sent.length - 1;
						fault.armed = fault.blockSettle = last;
						const answer = await answerOf(writer.append(text));
						handles.push(answer.handle);
						if (answer.answer !== (last ? SessionWriteOutcomeUnknownError.name : "written")) {
							throw new Error(`UNKNOWN: line ${index} answered ${answer.answer}`);
						}
					}
					fault.blockSettle = false;
					if (fault.lost !== 1 || (await db.row(s.file))?.content !== expected) {
						throw new Error("UNKNOWN: the requests did not land with the last answer lost");
					}
					const retried: string[] = [];
					for (const [index, text] of sent.entries()) {
						retried.push((await answerOf(writer.append(text, { retry: handles[index] }))).answer);
					}
					const fresh = await answerOf(writer.append(C));
					await writer.close().catch(() => undefined);
					// The lost requests settled `done`: drain reports nothing, as it reports a `done` request silently.
					const drained = await outcome(store.drain(s.file));
					await store.reconcile?.([s.file]);
					const row = (await db.row(s.file))!;
					expect({
						retried,
						fresh: fresh.answer,
						drained,
						copiesOfA: count(row.content, A),
						copiesOfB: count(row.content, B),
						exact: row.content === expected + C,
						index: indexSize(store, s.file) === row.byteLen,
					}).toEqual({
						retried: sent.map(() => "replayed"),
						fresh: "written",
						drained: "ok",
						copiesOfA: repeat ? 2 : 1,
						copiesOfB: 1,
						exact: true,
						index: true,
					});
				},
				60_000,
			);
		}
	});
}
