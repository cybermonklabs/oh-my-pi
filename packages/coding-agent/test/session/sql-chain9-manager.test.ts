/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) rows through the session manager on a SQL store that takes
 * receipts.
 *
 * Load during an ambiguous request (r6 section 13, 2026-12-31 22:44Z): a session load settles first, in one place,
 * `statReconciled`, the loader's stat step. (i) The owner closes with an append unknown and settlement blocked: the
 * load fails with `SessionWriteOutcomeUnknownError`, not `SessionIndexUnconfirmedError`; once settlement is restored
 * the load succeeds and the append appears exactly once. (ii) The twin where the settle decides "not committed": the
 * load succeeds, the append is absent, and the owner's handle answers `void`. Each through `SessionManager.open` and
 * through `setSessionFile` (the manager's resume of a stored session).
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionLeaseLostError,
	SessionWriteConflictError,
	type SessionWriteHandle,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type Answer, answerOf, count, faulted, journalWrite, requestIds, seed, session } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, openLeaseDb, rejection, STILL, until, userTurn } from "./sql-session-lease-fixture";

const OPTIONS = { suppressBreadcrumb: true } as const;

/** The error's name, or "ok" when `promise` resolves. */
function nameOf(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? error.name : String(error)),
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 through the manager (${adapter})`, () => {
		for (const settled of ["done", "void"] as const) {
			for (const via of ["open", "setSessionFile"] as const) {
				it(
					settled === "done"
						? `Load row (i) through ${via}: closed with an append unknown and settlement blocked, the load fails with SessionWriteOutcomeUnknownError; once settlement is restored it succeeds and the append appears exactly once`
						: `Load row (ii) through ${via}: the settle decides not committed: the load succeeds, the append is absent, and the owner's handle answers void`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const { store, fault } = await faulted(db, adapter, "");
						const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, OPTIONS);
						owner.appendMessage(userTurn("the owner's first turn"));
						await owner.ensureOnDisk();
						await owner.flush();
						const file = owner.getSessionFile()!;
						const dir = owner.getSessionDir();
						fault.match = journalWrite(file);
						fault.armed = true;
						fault.rollBack = settled === "void";
						fault.blockSettle = true;
						const X = "the append whose answer is lost";
						owner.appendMessage(userTurn(X));
						await until(() => fault.lost === 1, 30_000, { what: "the append's lost answer" });
						const closed = await rejection(owner.close());
						const handle = closed instanceof SessionWriteOutcomeUnknownError ? closed.handle : undefined;
						const resumer =
							via === "setSessionFile"
								? SessionManager.create(db.dir.path(), db.dir.join("resumer"), store, OPTIONS)
								: undefined;
						const load = (): Promise<SessionManager> =>
							resumer
								? resumer.setSessionFile(file).then(() => resumer)
								: SessionManager.open(file, dir, store, OPTIONS);
						const whileBlocked = settled === "done" ? await nameOf(load()) : "not loaded";
						fault.blockSettle = false;
						const loaded = await load();
						const entries = loaded.getEntries().filter(entry => JSON.stringify(entry).includes(X)).length;
						const outcome = handle ? (await answerOf(handle.outcome)).answer : "no handle";
						await loaded.close().catch(() => undefined);
						const row = await db.row(file);
						expect({
							closed: closed instanceof Error ? closed.name : String(closed),
							handle: handle !== undefined,
							whileBlocked,
							entries,
							stored: count(row?.content, X),
							outcome,
						}).toEqual({
							closed: SessionWriteOutcomeUnknownError.name,
							handle: true,
							whileBlocked: settled === "done" ? SessionWriteOutcomeUnknownError.name : "not loaded",
							entries: settled === "done" ? 1 : 0,
							stored: settled === "done" ? 1 : 0,
							outcome: settled === "done" ? "replayed" : SessionWriteVoidError.name,
						});
					},
					60_000,
				);
			}
		}

		/**
		 * U2 (r6 section 13, 21:44Z): after a known refusal before the send of a manager's request, the manager forms a
		 * new request through its existing conflict recovery, which adopts a read before it writes again. One row per
		 * cause: the base changed (another store appended), the publish guard (`admit()`) answered false (the owner's slot
		 * token changed before the hand-off), and the lease was lost (another holder).
		 */
		for (const cause of ["base changed", "publish guard false", "lease lost"] as const) {
			// A row lease exists on PostgreSQL, MySQL and MariaDB only (the lease fixture's ROW_LEASE_BACKENDS).
			it.skipIf(cause === "lease lost" && adapter === "sqlite")(
				`U2 (${cause}): the refused request is not sent, and the manager's recovery writes the entry in a new request`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const fault = lostReplyFault(adapter, () => false);
					// A store that claims its sessions: there a pinned refusal is read back and merged in place; a store that
					// claims nothing leaves the journal on every pinned refusal (the manager's #recoverFromWriteConflict).
					const store = await db.open({ lease: STILL, wrap: client => lostReplyClient(client, adapter, fault) });
					const s = session(cause === "base changed" ? 51 : cause === "publish guard false" ? 52 : 53);
					const seeded = await seed(db, s.file, s.id);
					const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
					await manager.claimOpenedSession({});
					await manager.flush();
					fault.match = journalWrite(s.file);
					// Each append request the manager queues: its answer, its handle, and the request ids the recorder saw by then.
					const appends: Array<{ answer: Answer; handle?: SessionWriteHandle; idsBefore: string[] }> = [];
					const queue = store._queueAppend.bind(store);
					Object.defineProperty(store, "_queueAppend", {
						configurable: true,
						value: (...args: Parameters<typeof store._queueAppend>) => {
							const queued = queue(...args);
							void answerOf(queued.settled).then(answer =>
								appends.push({ answer, handle: queued.handle, idsBefore: requestIds(fault) }),
							);
							return queued;
						},
					});
					const PEER = "another manager's turn in the same session";
					if (cause === "base changed") {
						// Another manager of the same session, on another store, appends a turn of its own.
						const peer = await SessionManager.open(
							s.file,
							path.dirname(s.file),
							await db.open({ claims: false }),
							OPTIONS,
						);
						peer.appendMessage(userTurn(PEER));
						await peer.flush();
						await peer.close();
					} else if (cause === "publish guard false") {
						// The owner adopts the row again (its revision and bytes, read now) while its append is held before the
						// hand-off: the slot gets a new token, so the attempt's `admit()` answers false.
						const held = (await db.row(s.file))!;
						const revision = await store.readStoredRevision!(s.file);
						if (revision === "absent") throw new Error("UNKNOWN: the session is absent");
						const adoption = {
							...revision,
							stored: new Bun.CryptoHasher("sha256").update(held.content),
							title: { title: undefined },
						};
						fault.holdWrite = async () => store.pinRevision!(s.file, adoption, manager);
					} else {
						await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, [
							"another holder",
							s.id,
						]);
					}
					const Z = "the manager's turn after the refusal";
					manager.appendMessage(userTurn(Z));
					const target = () => manager.getSessionFile()!;
					await until(
						async () => {
							await manager.flush().catch(() => undefined);
							return count((await db.row(target()))?.content, Z) > 0;
						},
						30_000,
						{ what: "the recovery's write of the entry" },
					);
					const refused = appends[0];
					const after = requestIds(fault);
					const fresh = after.filter(id => !refused?.idsBefore.includes(id));
					const row = (await db.row(target()))!;
					const original = (await db.row(s.file))!;
					await manager.close().catch(() => undefined);
					const refusal = refused?.answer.error;
					expect({
						refused:
							refusal instanceof SessionWriteConflictError
								? "pinned conflict"
								: refusal instanceof SessionLeaseLostError
									? "lease lost"
									: (refused?.answer.answer ?? "none"),
						outcome: refused?.handle ? (await answerOf(refused.handle.outcome)).answer : "no handle",
						newRequest: fresh.length > 0,
						entry: count(row.content, Z),
						peer: cause === "base changed" ? count(row.content, PEER) : "not compared",
						moved: target() !== s.file,
						originalKept: cause === "lease lost" ? original.content === seeded : "not compared",
					}).toEqual({
						refused: cause === "lease lost" ? "lease lost" : "pinned conflict",
						outcome: refusal instanceof Error ? refusal.name : "no handle",
						newRequest: true,
						entry: 1,
						peer: cause === "base changed" ? 1 : "not compared",
						moved: cause === "lease lost",
						originalKept: cause === "lease lost" ? true : "not compared",
					});
				},
				60_000,
			);
		}
	});
}
