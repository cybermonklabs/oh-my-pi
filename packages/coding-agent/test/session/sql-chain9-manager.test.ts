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
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SESSION_TAIL_APPEND_CHUNK_BYTES, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import {
	SessionLeaseLostError,
	SessionWriteConflictError,
	type SessionWriteHandle,
	SessionWriteNotSentError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type Answer,
	answerOf,
	count,
	droppingTag,
	faulted,
	journalWrite,
	PART_BYTES,
	PART_REFUSED,
	type PartRefusal,
	partSizes,
	receipts,
	refusingParts,
	requestIds,
	seed,
	session,
	setPacket,
	type TagDrop,
} from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault, WRITES } from "./sql-lost-reply-fault";
import {
	LEASE_BACKENDS,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	rejection,
	STILL,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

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
						// The load's answer is read, not awaited bare: a load that rejects fails the row's own assertion.
						const loading = await load().then(
							(opened): SessionManager | Error => opened,
							(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
						);
						const loaded = loading instanceof SessionManager ? loading : undefined;
						const entries = loaded
							? loaded.getEntries().filter(entry => JSON.stringify(entry).includes(X)).length
							: "not loaded";
						// The load settles the request; a load that failed leaves it open, so its outcome is not waited for.
						const outcome = !handle
							? "no handle"
							: loaded
								? (await answerOf(handle.outcome)).answer
								: "not read: the load failed";
						// Read at the open, as the row states it. The owner's failed close holds its transcript (its held
						// publication), which after the `void` is a successor the owner may send (r6 section 8), pinned by its
						// create (r6 section 7 as amended 01:43Z): that later write is the owner's, not the load's.
						const row = await db.row(file);
						await loaded?.close().catch(() => undefined);
						expect({
							closed: closed instanceof Error ? closed.name : String(closed),
							loaded: loading instanceof Error ? loading.name : "ok",
							handle: handle !== undefined,
							whileBlocked,
							entries,
							stored: count(row?.content, X),
							outcome,
						}).toEqual({
							closed: SessionWriteOutcomeUnknownError.name,
							loaded: "ok",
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
		 * The manager's lost replies of the deleted content-replay rows (r6 section 13, 08:48Z): on a store that claims
		 * none, the commit of the session's next write lands and its reply is lost, and the settle at once answers
		 * replayed (r6 section 4). After another writer's line, the pinned refusal is read back; the read proves the other
		 * writer only appended to the bytes and title the pin held, so the write goes again in place, after that line
		 * (the pin-proof member; before it, the refusal moved the session to a sibling, r6 section 7).
		 */
		for (const before of ["no other writer", "another writer first"] as const) {
			it(`Manager lost reply (r6 section 13, 08:48Z), ${before}: the flush resolves, every turn is stored once in all the files, ${before === "another writer first" ? "the other writer's line stays in the file, which the session goes on in, " : ""}and the next turn lands once`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { store, fault } = await faulted(db, adapter, "");
				const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, OPTIONS);
				owner.appendMessage(userTurn("the owner's first turn"));
				await owner.ensureOnDisk();
				await owner.flush();
				const file = owner.getSessionFile()!;
				const dir = path.dirname(file);
				const OTHER = "another writer's line, which the session does not know";
				if (before === "another writer first") {
					const peer = await db.open({ claims: false });
					await peer.refresh({ paths: [file] });
					await peer
						.openWriter(file)
						.append(
							`${JSON.stringify({ type: "custom", id: "feedface", parentId: null, customType: "another-writer", data: OTHER })}\n`,
						);
					await peer.drain(file);
				}
				// The session's next committed journal write, in its file or in a sibling beside it, loses its reply.
				fault.match = (query, values) =>
					WRITES.test(query) &&
					!query.includes("_reqs") &&
					values.some(
						value => typeof value === "string" && path.dirname(value) === dir && value.endsWith(".jsonl"),
					);
				fault.armed = true;
				const TURN = "the turn whose write's reply is lost";
				owner.appendMessage(userTurn(TURN));
				const flushed = await nameOf(owner.flush());
				const at = owner.getSessionFile()!;
				const everywhere = async (text: string): Promise<number> => {
					let found = 0;
					for (const each of await db.paths()) found += count((await db.row(each))?.content, text);
					return found;
				};
				const stored = await everywhere(TURN);
				const NEXT = "the next turn";
				owner.appendMessage(userTurn(NEXT));
				const next = await nameOf(owner.flush());
				const result = {
					lost: fault.lost,
					flushed,
					movedOff: at !== file,
					stored,
					next,
					nextStored: await everywhere(NEXT),
					other: count((await db.row(file))?.content, OTHER),
				};
				await owner.close().catch(() => undefined);
				expect(result).toEqual({
					lost: 1,
					flushed: "ok",
					movedOff: false,
					stored: 1,
					next: "ok",
					nextStored: 1,
					other: before === "another writer first" ? 1 : 0,
				});
			}, 60_000);
		}

		/**
		 * The manager's whole write whose reply is lost (r6 section 13, 08:48Z): a rewrite, and an authoritative repair,
		 * whose `COMMIT` ran with its reply lost. The settle answers replayed (r6 section 4): the write counts as stored,
		 * no failure latches, and the next turn lands once.
		 */
		for (const kind of ["rewrite", "authoritative repair"] as const) {
			it(`Manager lost reply, whole write (r6 section 13, 08:48Z), ${kind}: the write counts as stored, nothing latches, and the next turn lands once`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { store, fault } = await faulted(db, adapter, "");
				const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, OPTIONS);
				const FIRST = "the owner's first turn";
				owner.appendMessage(userTurn(FIRST));
				await owner.ensureOnDisk();
				await owner.flush();
				const file = owner.getSessionFile()!;
				const failures: string[] = [];
				const stop = owner.onPersistenceError(error => failures.push(error.name));
				// The whole write's transaction, the one that changes the session's row, loses its reply.
				fault.match = (query, values) =>
					WRITES.test(query) && !query.includes("_reqs") && values.some(value => value === file);
				fault.armed = true;
				const wrote = await nameOf(
					kind === "rewrite" ? owner.rewriteEntries() : owner.recoverPersistenceFromCurrentState(),
				);
				const NEXT = "the next turn";
				owner.appendMessage(userTurn(NEXT));
				const next = await nameOf(owner.flush());
				stop();
				const content = (await db.row(file))?.content ?? "";
				const result = {
					lost: fault.lost,
					wrote,
					next,
					failures,
					stayed: owner.getSessionFile() === file,
					first: count(content, FIRST),
					nextStored: count(content, NEXT),
					inOrder: content.indexOf(FIRST) < content.indexOf(NEXT),
				};
				await owner.close().catch(() => undefined);
				expect(result).toEqual({
					lost: 1,
					wrote: "ok",
					next: "ok",
					failures: [],
					stayed: true,
					first: 1,
					nextStored: 1,
					inOrder: true,
				});
			}, 60_000);
		}

		/**
		 * The manager's lost reply with turns queued behind it (r6 section 13, 08:48Z): two turns are appended, each its
		 * own request, the second queued on the first (r6 section 8); the first's write loses its reply, and a third turn
		 * is appended while its settle runs. The settle answers replayed (r6 section 4), so each turn is stored once, in
		 * order. On a store that claims none, and on one that claims sessions.
		 */
		for (const claims of [false, true] as const) {
			it(`Manager lost reply, several turns (r6 section 13, 08:48Z), ${claims ? "a store that claims sessions" : "a store that claims none"}: the first of two turns loses its write's reply, a third is appended while its settle runs, and each is stored once, in order`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const fault = lostReplyFault(adapter, () => false, { sqliteAfterCommit: true });
				const store = await db.open({
					claims,
					lease: STILL,
					wrap: client => lostReplyClient(client, adapter, fault),
				});
				const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, OPTIONS);
				owner.appendMessage(userTurn("the owner's first turn"));
				await owner.ensureOnDisk();
				await owner.flush();
				const file = owner.getSessionFile()!;
				const ONE = "the turn whose write's reply is lost";
				const TWO = "the turn queued behind it";
				const THREE = "the turn appended while the settle runs";
				// The first turn's write loses its reply.
				fault.match = (query, values) =>
					WRITES.test(query) && values.some(value => typeof value === "string" && value.includes(ONE));
				fault.armed = true;
				fault.holdSettle = async () => {
					fault.holdSettle = undefined;
					owner.appendMessage(userTurn(THREE));
				};
				owner.appendMessage(userTurn(ONE));
				owner.appendMessage(userTurn(TWO));
				const flushed = await nameOf(owner.flush());
				const thirdFlushed = await nameOf(owner.flush());
				const content = (await db.row(owner.getSessionFile()!))?.content ?? "";
				const result = {
					lost: fault.lost,
					settles: fault.settles,
					flushed,
					thirdFlushed,
					stayed: owner.getSessionFile() === file,
					one: count(content, ONE),
					two: count(content, TWO),
					three: count(content, THREE),
					inOrder: content.indexOf(ONE) < content.indexOf(TWO) && content.indexOf(TWO) < content.indexOf(THREE),
				};
				await owner.close().catch(() => undefined);
				expect(result).toEqual({
					lost: 1,
					settles: 1,
					flushed: "ok",
					thirdFlushed: "ok",
					stayed: true,
					one: 1,
					two: 1,
					three: 1,
					inOrder: true,
				});
			}, 60_000);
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

		/**
		 * An append behind one that ended not sent: the engine refuses the first append before its `COMMIT`. The second
		 * line, recorded while the first is in flight, waits in the manager and is not sent once the first is refused; a
		 * request of its own that held it would fail `SessionWriteNotSentError` with that refusal as its cause and send
		 * nothing. The manager keeps both lines in memory, and its flush rejects. The refusal per engine: on MySQL and
		 * MariaDB the store's own, before anything is
		 * sent, of a line the server's `max_allowed_packet` cannot hold (`SessionWriteTooLargeError`); on PostgreSQL and
		 * SQLite a trigger the test installs, which refuses the part that carries the first line. PostgreSQL's own refusal
		 * of a line (22021, a NUL) cannot come through the manager, which writes JSON, whose NUL is escaped; SQLite refuses
		 * no line short of its 10^9-byte length limit.
		 */
		it("Append behind a not-sent append (r6 section 13, 02:44Z): the engine refuses the first append before its COMMIT, the second is not sent, both lines stay in the manager's memory, and its flush rejects", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const REFUSED = "the first append, which the engine refuses";
			const LATER = "the second append, queued behind it";
			let restore: (() => Promise<unknown>) | undefined;
			if (adapter === "mysql") {
				const [row] = await db.sql("SELECT @@GLOBAL.max_allowed_packet AS size");
				const size = Number(row?.size);
				// The store's connections open after this, so they take it.
				await db.sql(`SET GLOBAL max_allowed_packet = ${256 * 1024}`);
				restore = () => db.sql(`SET GLOBAL max_allowed_packet = ${size}`);
			}
			try {
				const store = await db.open({ lease: STILL });
				const s = session(54);
				await seed(db, s.file, s.id);
				// After every store opened: a store refuses to start on a table that carries a trigger.
				if (adapter === "postgres") {
					await db.sql(
						`CREATE FUNCTION ${db.table}_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.content LIKE '%${REFUSED}%' THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $$`,
					);
					restore = () => db.sql(`DROP FUNCTION IF EXISTS ${db.table}_refuse() CASCADE`);
					await db.sql(
						`CREATE TRIGGER ${db.table}_refuse BEFORE INSERT OR UPDATE ON ${db.table}_parts FOR EACH ROW EXECUTE FUNCTION ${db.table}_refuse()`,
					);
				} else if (adapter === "sqlite") {
					await db.sql(
						`CREATE TRIGGER ${db.table}_refuse BEFORE INSERT ON ${db.table}_parts WHEN NEW.content LIKE '%${REFUSED}%' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
					);
				}
				const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
				await manager.claimOpenedSession({});
				await manager.flush();
				const appends = spyAppends(store);
				// The first line past the packet on MySQL and MariaDB; the trigger's marker elsewhere.
				manager.appendMessage(userTurn(adapter === "mysql" ? `${"x".repeat(300_000)} ${REFUSED}` : REFUSED));
				manager.appendMessage(userTurn(LATER));
				// Read before any flush: a flush sends the lines past the frontier again, in a call of their own.
				await until(() => appends[0]?.answer !== undefined, 30_000, { what: "the first append's answer" });
				await store.drain(s.file).catch(() => undefined);
				await until(() => appends.every(append => append.answer !== undefined), 30_000, {
					what: "every append's answer",
				});
				const first = appends[0]!;
				const refusal = first.answer?.error instanceof Error ? first.answer.error : undefined;
				// Each request that held the second line: none, or one the store answered not sent, with the refusal as cause.
				const later = appends.filter(append => append.line.includes(LATER)).map(append => append.answer?.error);
				const flushed = await nameOf(manager.flush());
				const held = manager.getEntries().map(entry => JSON.stringify(entry));
				const row = await db.row(s.file);
				await manager.close().catch(() => undefined);
				expect({
					refusedByEngine:
						adapter === "mysql"
							? refusal?.name === "SessionWriteTooLargeError"
							: (refusal?.message.includes("refused by the test") ?? false),
					firstCarries: [count(first.line, REFUSED), count(first.line, LATER)],
					laterSent: later.some(error => !(error instanceof SessionWriteNotSentError && error.cause === refusal)),
					held: [
						held.filter(text => text.includes(REFUSED)).length,
						held.filter(text => text.includes(LATER)).length,
					],
					stored: [count(row?.content, REFUSED), count(row?.content, LATER)],
					flushed: flushed === "ok" ? "resolved" : "rejected",
				}).toEqual({
					refusedByEngine: true,
					firstCarries: [1, 0],
					laterSent: false,
					held: [1, 1],
					stored: [0, 0],
					flushed: "rejected",
				});
			} finally {
				await restore?.();
			}
		}, 60_000);
	});
}

/** How often the store read `file` back whole and wrote it whole, as a manager's conflict recovery does. */
interface FileCalls {
	readBacks: number;
	wholeWrites: number;
}

/** Count `store`'s whole reads and whole writes of `file` from now on. */
function countFileCalls(store: SqlSessionStorage, file: string): FileCalls {
	const calls: FileCalls = { readBacks: 0, wholeWrites: 0 };
	const readChunks = store.readChunks?.bind(store);
	if (readChunks) {
		Object.defineProperty(store, "readChunks", {
			configurable: true,
			value: (...args: Parameters<typeof readChunks>) => {
				if (args[0] === file) calls.readBacks++;
				return readChunks(...args);
			},
		});
	}
	const readText = store.readText.bind(store);
	Object.defineProperty(store, "readText", {
		configurable: true,
		value: (...args: Parameters<typeof readText>) => {
			if (args[0] === file) calls.readBacks++;
			return readText(...args);
		},
	});
	const writeLinesAtomic = store.writeLinesAtomic.bind(store);
	Object.defineProperty(store, "writeLinesAtomic", {
		configurable: true,
		value: (...args: Parameters<typeof writeLinesAtomic>) => {
			if (args[0] === file) calls.wholeWrites++;
			return writeLinesAtomic(...args);
		},
	});
	const writeTextAtomic = store.writeTextAtomic.bind(store);
	Object.defineProperty(store, "writeTextAtomic", {
		configurable: true,
		value: (...args: Parameters<typeof writeTextAtomic>) => {
			if (args[0] === file) calls.wholeWrites++;
			return writeTextAtomic(...args);
		},
	});
	const writeText = store.writeText.bind(store);
	Object.defineProperty(store, "writeText", {
		configurable: true,
		value: (...args: Parameters<typeof writeText>) => {
			if (args[0] === file) calls.wholeWrites++;
			return writeText(...args);
		},
	});
	return calls;
}

/**
 * The cost of the tagless rule (r6 section 7 as amended, 02:42Z and 03:01Z): with a client that drops
 * every append's tag on PostgreSQL, the append after a tagless one is refused once, as its pin names no revision. The
 * pin kept the bytes the owner's held pin proved, so the manager's conflict recovery reads the row back, matches them,
 * and writes the whole body again in place; that write answers a tag, so the append after it is not refused. The twin:
 * another writer changes the row at the same length after the tagless append, so the byte match fails and the session
 * leaves for a sibling file, as at d74, with the other writer's row unchanged.
 */
const POSTGRES_URL = LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;
describe.skipIf(!POSTGRES_URL)("CHAIN9 tagless results through the manager (postgres)", () => {
	for (const arm of ["alone", "another writer's same-length change"] as const) {
		it(
			arm === "alone"
				? "Tagless append cost (r6 section 7, 02:42Z and 03:01Z): the append after a tagless one is refused once, read back once and written whole once in place; the next append is not refused, and each line is stored once, in order"
				: "Tagless append cost, twin (r6 section 7, 03:01Z): another writer's same-length change after the tagless append: the byte match fails, the session leaves for a sibling file, and the other writer's row stays",
			async () => {
				await using db = await openLeaseDb("postgres", POSTGRES_URL!);
				const drop: TagDrop = { on: false, refused: 0 };
				const store = await db.open({ lease: STILL, wrap: client => droppingTag(client, drop) });
				const s = session(arm === "alone" ? 98 : 99);
				await seed(db, s.file, s.id);
				const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
				await manager.claimOpenedSession({});
				await manager.flush();
				const calls = countFileCalls(store, s.file);
				drop.on = true;
				const turns = ["the first tagless turn", "the second turn", "the third turn"];
				// Per turn: the refusals, read-backs and whole writes of the original file its write took.
				const costs: Array<{ refused: number; readBacks: number; wholeWrites: number }> = [];
				let changed: string | undefined;
				for (const [i, turn] of turns.entries()) {
					if (i === 1 && arm !== "alone") {
						// The same bytes but for one turn's text in upper case: the same length, another revision.
						const held = (await db.row(s.file))!.content;
						changed = held.replace(turns[0]!, turns[0]!.toUpperCase());
						const peer = await db.open({ claims: false });
						await peer.writeText(s.file, changed);
						await peer.drain();
					}
					const before = { refused: drop.refused, ...calls };
					manager.appendMessage(userTurn(turn));
					await until(
						async () => {
							await manager.flush().catch(() => undefined);
							return count((await db.row(manager.getSessionFile()!))?.content, turn) > 0;
						},
						30_000,
						{ what: `the write of "${turn}"` },
					);
					costs.push({
						refused: drop.refused - before.refused,
						readBacks: calls.readBacks - before.readBacks,
						wholeWrites: calls.wholeWrites - before.wholeWrites,
					});
				}
				drop.on = false;
				const target = manager.getSessionFile()!;
				const content = (await db.row(target))?.content ?? "";
				const original = (await db.row(s.file))?.content;
				await manager.close().catch(() => undefined);
				const at = turns.map(turn => content.indexOf(turn));
				expect({
					moved: target !== s.file,
					stored: turns.map(turn => count(content, turn)),
					inOrder: at.every((position, i) => position >= 0 && (i === 0 || position > at[i - 1]!)),
					costs,
					originalKept: arm === "alone" ? "not compared" : original === changed,
				}).toEqual({
					moved: arm !== "alone",
					stored: [1, 1, 1],
					inOrder: true,
					costs: [
						{ refused: 0, readBacks: 0, wholeWrites: 0 },
						// The second turn's refusal and its recovery: one read of the row; in place, one whole write of it;
						// after a failed byte match, the session's whole write goes to the sibling, none to the original.
						{ refused: 1, readBacks: 1, wholeWrites: arm === "alone" ? 1 : 0 },
						{ refused: 0, readBacks: 0, wholeWrites: 0 },
					],
					originalKept: arm === "alone" ? "not compared" : true,
				});
			},
			60_000,
		);
	}
});

/** The first line of a subagent transcript the task tool writes under its parent's stem. */
function subagentHeader(): string {
	return `${JSON.stringify({ type: "session", version: 3, id: "Worker", timestamp: new Date().toISOString(), cwd: "/w" })}\n`;
}

/**
 * The parent-move follow pins what it read (r6 section 13, 02:58Z). A subagent transcript whose parent
 * session's lease another process took over follows the parent to the sibling it goes on in (`#runParentMoveFollow`):
 * once the parent's copy of the transcript landed there, the follow reads that copy's revision, pins it for the
 * transcript's manager (tag only), and publishes the whole transcript over it. A change another store makes to the copy
 * after that read, at the same length, refuses the publish: the other store's row stays, the manager reads the row
 * back, finds other bytes, and leaves for a sibling of its own ("replaced"), with every entry of the transcript. The
 * control: no other write, and the publish lands with the pin it left. The parent moves first, and the subagent writes
 * only after the follow, so the follow always reads a copy. On PostgreSQL, MySQL and MariaDB only: a SQLite
 * claim is the process's OS lock (docs/session.md, SQL storage), which no store of a live process loses, so a parent
 * there never moves off for a lost lease and no subagent transcript follows it.
 */
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 parent-move follow (${adapter})`, () => {
		for (const arm of ["another store's same-length change", "alone"] as const) {
			it(
				arm === "alone"
					? "Follow pin, control (r6 section 13, 02:58Z): with no other write, the follow's publish lands over the parent's copy, and the pin after it is the revision the publish left"
					: "Follow pin (r6 section 13, 02:58Z): another store's same-length change to the parent's copy after the follow read it refuses the follow's publish; that row stays, and the transcript leaves for a sibling with every entry",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const store = await db.open({ lease: STILL });
					const parent = SessionManager.create(
						db.dir.join("project"),
						db.dir.join("sessions", "-project-"),
						store,
						OPTIONS,
					);
					parent.appendMessage(userTurn("the parent's first turn"));
					parent.appendMessage(createAssistantMessage("the parent's reply"));
					await parent.flush();
					const file = parent.getSessionFile()!;
					const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
					await store.writeText(child, subagentHeader());
					await store.drain();
					const subagent = await SessionManager.open(child, undefined, store, OPTIONS);
					const FIRST = "the subagent's first turn";
					const LATE = "the subagent's late turn";
					subagent.appendMessage(userTurn(FIRST));
					await subagent.flush();
					const notices: string[] = [];
					subagent.onPersistenceNotice(notice => notices.push(notice.reason));
					// The follow's one read of the parent's copy: in the changed arm another store rewrites that copy at the
					// same length right after the read, before the follow publishes over it.
					let target: string | undefined;
					let changed: string | undefined;
					// The revision the follow read: the parent's copy, which has landed by then.
					let read: JournalRevision | undefined;
					const readRevision = store.readStoredRevision!.bind(store);
					Object.defineProperty(store, "readStoredRevision", {
						configurable: true,
						value: async (at: string) => {
							const revision = await readRevision(at);
							if (target === undefined && at !== child && path.basename(at) === "Worker.jsonl") {
								target = at;
								read = revision;
								// Only a copy that is there is changed: an absent one fails the row on `read` below.
								const held = (await db.row(at))?.content;
								if (arm !== "alone" && held !== undefined) {
									changed = held.replace(FIRST, FIRST.toUpperCase());
									const peer = await db.open({ claims: false });
									await peer.writeText(at, changed);
									await peer.drain();
								}
							}
							return revision;
						},
					});
					// The parent's holder looks dead to the database: another process takes the lease over.
					await db.ageLease(parent.getSessionId(), STILL.expiryMs + 30_000);
					const taker = await SessionManager.open(file, undefined, await db.open({ lease: STILL }), OPTIONS);
					try {
						taker.appendMessage(userTurn("the taker's turn"));
						await taker.flush();
						// The parent writes first, learns of the loss, moves to a sibling and copies its artifacts there, the
						// subagent's transcript with them; the subagent, whose claim is the parent's lease, follows it there once
						// that copy has landed. The subagent writes nothing until the follow is over: a subagent write the lost
						// lease refuses while the copy reads the transcript fails the copy (the read waits for that write and
						// throws its refusal), and one it refuses after the follow starts a second follow of the new path.
						parent.appendMessage(userTurn("the parent's turn after the takeover"));
						await parent.flush().catch(() => undefined);
						let copyPath: string | undefined;
						await until(
							async () => {
								const moved = parent.getSessionFile();
								if (moved === file) return false;
								copyPath = path.join(moved!.slice(0, -".jsonl".length), "Worker.jsonl");
								return subagent.getSessionFile() !== child;
							},
							30_000,
							{ what: "the parent's move and the subagent's follow" },
						);
						// The subagent's next turn lands where the follow left it.
						subagent.appendMessage(userTurn(LATE));
						await until(
							async () => {
								await subagent.flush().catch(() => undefined);
								return count((await db.row(subagent.getSessionFile()!))?.content, LATE) > 0;
							},
							30_000,
							{ what: "the subagent's turn after the follow" },
						);
						const landed = subagent.getSessionFile()!;
						const content = (await db.row(landed))?.content ?? "";
						const copy = target === undefined ? undefined : (await db.row(target))?.content;
						const pin = target === undefined ? undefined : store.pinnedRevision?.(target, subagent);
						const left = target === undefined ? undefined : await readRevision(target);
						expect({
							followed: target !== undefined,
							// The follow read the parent's copy, not an absent row.
							read:
								read === undefined || read === "absent"
									? String(read)
									: target === copyPath
										? "the copy"
										: "elsewhere",
							at: landed === target ? "the parent's copy" : "a sibling of its own",
							copyKept: arm === "alone" ? "not compared" : copy === changed,
							entries: [count(content, FIRST), count(content, LATE)],
							notices,
							pin:
								arm === "alone"
									? left !== undefined && left !== "absent" && pin?.size === left.size && pin.tag === left.tag
									: "not compared",
						}).toEqual({
							followed: true,
							read: "the copy",
							at: arm === "alone" ? "the parent's copy" : "a sibling of its own",
							copyKept: arm === "alone" ? "not compared" : true,
							entries: [1, 1],
							notices: arm === "alone" ? ["open-elsewhere"] : ["open-elsewhere", "replaced"],
							pin: arm === "alone" ? true : "not compared",
						});
					} finally {
						await subagent.close().catch(() => undefined);
						await parent.close().catch(() => undefined);
						await taker.close().catch(() => undefined);
					}
				},
				60_000,
			);
		}
	});
}

/**
 * An append longer than one statement carries, through the manager (r6 section 13, 03:57Z): the
 * backend's appendBatch is deleted, and the single append stores its line in parts of at most 1 MiB on MySQL, MariaDB
 * and SQLite, each part a statement of its own, all in the append's one transaction with its one receipt.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 an append past one statement, through the manager (${adapter})`, () => {
		/**
		 * The manager's backlog path (`#appendTailPastFrontier`): an entry whose append failed before its `COMMIT` (a
		 * forced error on its first part) stays past the frontier, so the next entry's append carries both, one chunk of
		 * exactly SESSION_TAIL_APPEND_CHUNK_BYTES, on a server whose `max_allowed_packet` is that chunk's length. Before,
		 * the single append refused the chunk by name there (`SessionWriteTooLargeError`: 4,194,304 bytes and the
		 * 8,192-byte headroom do not fit a 4 MiB packet). MySQL and MariaDB only: the packet is theirs.
		 */
		it.skipIf(adapter !== "mysql")(
			"Part split, 4 MiB chunk (r6 section 13, 03:57Z): the manager's backlog of two entries, one append of 4,194,304 bytes, lands in one request on a 4 MiB max_allowed_packet, in parts of at most 1 MiB",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const restore = await setPacket(db, SESSION_TAIL_APPEND_CHUNK_BYTES);
				try {
					const FIRST = "the first entry, whose append fails before its COMMIT";
					const SECOND = "the second entry, which carries the first";
					const refusal: PartRefusal = { marker: FIRST, remaining: 1, refused: 0 };
					const store = await db.open({ lease: STILL, wrap: client => refusingParts(client, refusal) });
					const s = session(62);
					const seeded = await seed(db, s.file, s.id);
					const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
					await manager.claimOpenedSession({});
					await manager.flush();
					const appends = spyAppends(store);
					// Five strings of one entry: each under the 500,000 characters a persisted string keeps.
					const strings = (marker: string, total: number): string[] => {
						const each = Math.floor(total / 5);
						const sizes = [total - 4 * each, each, each, each, each];
						return sizes.map((size, n) =>
							n === 0 ? `${marker} ${"a".repeat(size - marker.length - 1)}` : "b".repeat(size),
						);
					};
					const firstPayload = 2_000_000;
					manager.appendCustomEntry("part-split", { parts: strings(FIRST, firstPayload) });
					await until(() => appends.length >= 1 && appends[0]!.answer !== undefined, 30_000, {
						what: "the first entry's append",
					});
					const first = appends[0]!;
					const [, entryA] = manager.getEntries().slice(-2);
					const a = Buffer.byteLength(first.line);
					// The second entry has the first's shape: its line differs by its payload and by its parent's id (the
					// first entry's) in place of the first's parent id.
					const overhead = a - firstPayload - (entryA?.parentId?.length ?? 0) + (entryA?.id.length ?? 0);
					const secondPayload = SESSION_TAIL_APPEND_CHUNK_BYTES - a - overhead;
					manager.appendCustomEntry("part-split", { parts: strings(SECOND, secondPayload) });
					await until(
						async () => {
							await manager.flush().catch(() => undefined);
							return count((await db.row(s.file))?.content, SECOND) > 0;
						},
						60_000,
						{ what: "the chunk's write" },
					);
					const chunk = appends[1];
					const row = await db.row(s.file);
					const start = Buffer.byteLength(seeded);
					const parts = (await partSizes(db, s.file)).filter(part => part.offset >= start);
					await manager.close().catch(() => undefined);
					expect({
						refused: refusal.refused,
						first: first.answer?.error instanceof Error ? first.answer.error.message : first.answer?.answer,
						requests: appends.length,
						chunk: chunk ? Buffer.byteLength(chunk.line) : 0,
						carries: [count(chunk?.line, FIRST), count(chunk?.line, SECOND)],
						answer: chunk?.answer?.answer,
						exact: row?.content === seeded + (chunk?.line ?? ""),
						parts: parts.map(part => part.bytes),
					}).toEqual({
						refused: 1,
						first: PART_REFUSED,
						requests: 2,
						chunk: SESSION_TAIL_APPEND_CHUNK_BYTES,
						carries: [1, 1],
						answer: "written",
						exact: true,
						// The chunk is ASCII: four parts of 1 MiB.
						parts: [PART_BYTES, PART_BYTES, PART_BYTES, PART_BYTES],
					});
				} finally {
					await restore();
				}
			},
			120_000,
		);

		/**
		 * A forced error on the last part of a line that spans three parts: the append's transaction rolls back whole.
		 * Not on PostgreSQL, which binds the line in one statement and has no later part.
		 */
		it.skipIf(adapter === "postgres")(
			"Part split, failed part (r6 section 13, 03:57Z): a forced error on the line's last part rolls the whole request back: the row does not grow, no part row, no receipt; the entry stays in the manager's memory, and the next flush stores it once",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const LAST = "the end of the entry, in its last part";
				const refusal: PartRefusal = { marker: LAST, remaining: 1, refused: 0 };
				const store = await db.open({ lease: STILL, wrap: client => refusingParts(client, refusal) });
				const s = session(63);
				const seeded = await seed(db, s.file, s.id);
				const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
				await manager.claimOpenedSession({});
				await manager.flush();
				const partsBefore = await partSizes(db, s.file);
				const receiptsBefore = await receipts(db);
				const appends = spyAppends(store);
				// About 2.4 MB: three parts, the marker at the end of the last.
				const strings = ["c", "d", "e", "f", "g"].map(fill => fill.repeat(480_000));
				strings.push(`${"h".repeat(100)} ${LAST}`);
				manager.appendCustomEntry("part-split", { parts: strings });
				await until(() => appends.length >= 1 && appends[0]!.answer !== undefined, 30_000, {
					what: "the entry's append",
				});
				// Read before any flush: a flush sends the entries past the frontier again (`#healMissingEntries`).
				const failed = appends[0]!;
				const row = await db.row(s.file);
				const partsAfter = await partSizes(db, s.file);
				const receiptsAfter = await receipts(db);
				const held = manager.getEntries().filter(entry => JSON.stringify(entry).includes(LAST)).length;
				const lineBytes = Buffer.byteLength(failed.line);
				expect({
					parts: Math.ceil(lineBytes / PART_BYTES),
					refused: refusal.refused,
					answer: failed.answer?.error instanceof Error ? failed.answer.error.message : failed.answer?.answer,
					row: { content: row?.content === seeded, byteLen: row?.byteLen },
					partRows: partsAfter.length - partsBefore.length,
					receipts: [...receiptsAfter.keys()].filter(id => !receiptsBefore.has(id)).length,
					held,
				}).toEqual({
					parts: 3,
					refused: 1,
					answer: PART_REFUSED,
					row: { content: true, byteLen: Buffer.byteLength(seeded) },
					partRows: 0,
					receipts: 0,
					held: 1,
				});
				await until(
					async () => {
						await manager.flush().catch(() => undefined);
						return count((await db.row(s.file))?.content, LAST) > 0;
					},
					60_000,
					{ what: "the next flush's write" },
				);
				const later = await db.row(s.file);
				await manager.close().catch(() => undefined);
				expect({ later: count(later?.content, LAST), exact: later?.content.startsWith(seeded) }).toEqual({
					later: 1,
					exact: true,
				});
			},
			120_000,
		);
	});
}

/** Each append request `store` queues from now on: its line, and its answer once it settles. */
function spyAppends(store: SqlSessionStorage): Array<{ line: string; answer?: Answer }> {
	const appends: Array<{ line: string; answer?: Answer }> = [];
	const queue = store._queueAppend.bind(store);
	Object.defineProperty(store, "_queueAppend", {
		configurable: true,
		value: (...args: Parameters<typeof store._queueAppend>) => {
			const queued = queue(...args);
			const append: { line: string; answer?: Answer } = { line: args[1] };
			appends.push(append);
			void answerOf(queued.settled).then(answer => {
				append.answer = answer;
			});
			return queued;
		},
	});
	return appends;
}
