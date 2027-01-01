/**
 * The revision an append of unknown outcome told before its commit (`JournalPin.landed`): a write takes it as its base
 * only when it sends that append's text again first, and then pins the bytes the row holds. On SQLite, PostgreSQL and
 * MySQL (MariaDB where the run's MySQL URL names one), with the answer to one COMMIT taken away after the commit ran.
 *
 * - LR1: a resend batch of the lost append's line and a new line: each line once, and the index and the pin's digest
 *   are the row's. LR1s (one line sent again) and LR1u (no owner, no pin) are its controls.
 * - LR1m: a manager's resend after a lost append, then another store stores the same bytes again: the whole write
 *   stays in place (the pin's digest is the row's).
 * - LR2r: a manager restored to a snapshot from before a lost append: its next append does not extend the row that
 *   append left; it goes to a sibling, and the journal keeps what the store holds.
 * - LR2b: an atomic batch whose COMMIT answer is lost with an error no adapter names, whose read back and repair are
 *   refused: the next append keeps none of the batch on the session's path.
 * - LR3: two lost answers, then an append of a fresh line alone: it is refused, and the row keeps each line once.
 * - LR2p: another store changes the row after the lost append: the next append leaves that change as it is.
 * - LR4: after a lost append, a resend that fails before it begins leaves the owner's pin as the lost append left it:
 *   an append of a fresh line alone is still refused. With no resend, it is refused too; after a resend that lands, it
 *   lands (the control).
 * - LR4b: a resend that tells a revision and does not commit, a refused fresh line, a resend whose answer is lost, a
 *   refused fresh line again, then a resend with one line more: each line once, the index and the pin's digest are
 *   the row's.
 * - LR5: a resend after this store let go of the lost append's receipt stores its line once; LR5 control keeps it.
 * - LR5b: the same where the lost batch found one of its lines stored before another line, and sent only the other.
 * - LR6: a pin the owner takes of a move's destination while the move runs stays; LR6 control: the move pins the
 *   revision it left there.
 * - LR8: the owner puts an older pin back while the store reads the row to settle an unknown append: a delete is
 *   refused, and the other store's turn and the owner's pin stay. LR8a: the same with an append and then the
 *   owner's whole write: the other store's turn stays. Each has a control with the pin as it was.
 * - LR9: two unknown appends told the same revision, the shorter batch first; a resend of a longer batch after this
 *   store let go of the receipts stores each line once. LR9 control keeps the receipts.
 * - LR10: a resend of a lost batch that holds one line twice stores each line once; LR10 control: distinct lines.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { writeIdTag } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-landed-revision-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

const SEED_TURN = "the seed turn";
/** The seed turn changed by another store, of the same byte length. */
const PEER_TURN = "the peer turn";

/** A session of one turn at `<sessions>/project/active.jsonl`, written through `writer`. */
async function seed(db: LeaseDb, writer: SqlSessionStorage): Promise<string> {
	const file = path.join(db.dir.join("sessions", "project"), "active.jsonl");
	await writer.writeText(file, transcript(Bun.randomUUIDv7(), SEED_TURN, db.dir.path()));
	await writer.drain();
	return file;
}

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** A statement that writes rows: on PostgreSQL an append's rows come from one `WITH ... INSERT`. */
const WRITE_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b|^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b/i;
const READ_STATEMENT = /^\s*SELECT\b/i;
/** A transaction's opening; on PostgreSQL the store sends its opening's statements as one query. */
const OPENS = /^\s*(?:BEGIN|START TRANSACTION)\b/i;
const COMMITS = /^\s*(?:COMMIT|END)\b/i;
/**
 * Where a write of `file` starts, before it tells any revision: SQLite's `BEGIN IMMEDIATE`; on PostgreSQL and MySQL
 * the lock of the row `FOR UPDATE`, which the store reads to find what an earlier append stored.
 */
const WRITE_START = /^\s*BEGIN IMMEDIATE\b|^\s*SELECT\b[\s\S]*\bFOR UPDATE\b/i;

/**
 * A store that claims nothing, whose next commit of a write of `file` (once `fault.armed`) runs and then throws: the
 * server took it, and its answer did not come. `generic` throws an error no adapter names; `blockReadBack` fails each
 * read of `file` while a lost answer is counted. `rollbackCommit` rolls that transaction back in place of its COMMIT
 * and throws: the write does not commit, and its answer is an error no adapter names. `refuseResendBegin` refuses the
 * next write of `file` where it starts (see {@link WRITE_START}), as a busy database does. `beforeCommit`, with
 * `after`, runs once before the first COMMIT after a statement that names `after` and is not a read. `loseNoopAnswer`
 * loses the answer of the next COMMIT of a transaction that locked `file` for a write and wrote nothing to it (an
 * append that found every line stored). Each holds on every path a store runs a statement on: the client itself
 * (SQLite, a statement outside a transaction), a transaction of the client's `transaction()` (a MySQL write), and a
 * reserved connection (every PostgreSQL transaction, a MySQL read snapshot or a write whose packet needs one).
 */
async function loseNextCommit(db: LeaseDb, file: string, adapter: SqlSessionStorageAdapter) {
	const fault = {
		armed: false,
		lost: 0,
		wrote: false,
		generic: false,
		blockReadBack: false,
		rollbackCommit: false,
		rolledBack: 0,
		refuseResendBegin: false,
		refused: 0,
		beforeCommit: undefined as { after: string; run: () => void; named?: boolean } | undefined,
		loseNoopAnswer: false,
		noopLost: 0,
	};
	// Whether the open transaction locked `file` for a write, and whether it wrote to it.
	let locked = false;
	let writing = false;
	const opened = (): void => {
		locked = writing = false;
	};
	const before = (query: string, values: unknown[] | undefined): void => {
		if (OPENS.test(query) || /^\s*ROLLBACK\b/i.test(query)) opened();
		if (
			fault.refuseResendBegin &&
			WRITE_START.test(query) &&
			(adapter === "sqlite" || values?.includes(file) === true)
		) {
			fault.refuseResendBegin = false;
			fault.refused++;
			throw Object.assign(
				new Error("the database is busy before the resend"),
				adapter === "sqlite" ? { code: "SQLITE_BUSY" } : {},
			);
		}
		if (WRITE_START.test(query) && (adapter === "sqlite" || values?.includes(file) === true)) locked = true;
		if (fault.blockReadBack && fault.lost > 0 && READ_STATEMENT.test(query) && values?.includes(file)) {
			throw new Error("the read back failed");
		}
	};
	const after = (query: string, values: unknown[] | undefined): void => {
		if (WRITE_STATEMENT.test(query) && values?.includes(file)) writing = true;
		if (fault.armed && WRITE_STATEMENT.test(query) && values?.includes(file)) fault.wrote = true;
		const hook = fault.beforeCommit;
		if (hook && !READ_STATEMENT.test(query) && values?.includes(hook.after)) hook.named = true;
	};
	/** Before a transaction's COMMIT: the hook, and whether the transaction rolls back in its place. */
	const atCommit = (): boolean => {
		const hook = fault.beforeCommit;
		if (hook?.named) {
			fault.beforeCommit = undefined;
			hook.run();
		}
		if (!(fault.rollbackCommit && fault.armed && fault.wrote)) return false;
		fault.rollbackCommit = fault.armed = fault.wrote = false;
		fault.rolledBack++;
		return true;
	};
	/** After a COMMIT that ran: its answer is lost. */
	const afterCommit = (): void => {
		const noop = locked && !writing;
		opened();
		if (fault.loseNoopAnswer && noop) {
			fault.loseNoopAnswer = false;
			fault.noopLost++;
			throw new Error("the answer of a COMMIT that wrote nothing was lost");
		}
		if (!(fault.armed && fault.wrote)) return;
		fault.armed = fault.wrote = false;
		fault.lost++;
		if (fault.generic) throw new Error("the COMMIT answer was lost, with no adapter code");
		throw Object.assign(new Error("the COMMIT answer was lost"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
	};
	const notCommitted = () => new Error("the resend did not commit");
	/** An executor whose transactions open and end in statements it sends itself. */
	const ending = (executor: SqlSessionStorageTransaction) => {
		let open = false;
		return async (query: string, values?: unknown[]) => {
			before(query, values);
			if (open && COMMITS.test(query)) {
				open = false;
				if (atCommit()) {
					await executor.unsafe("ROLLBACK");
					throw notCommitted();
				}
				const rows = await executor.unsafe(query, values);
				afterCommit();
				return rows;
			}
			const rows = await executor.unsafe(query, values);
			if (OPENS.test(query)) open = true;
			else if (/^\s*ROLLBACK\b/i.test(query)) open = false;
			after(query, values);
			return rows;
		};
	};
	const store = await db.open({
		claims: false,
		wrap: client => {
			const reserve = client.reserve?.bind(client);
			return {
				options: client.options,
				unsafe: ending(client),
				transaction: async callback => {
					await client.transaction(async transaction => {
						await callback({
							unsafe: async (query, values) => {
								before(query, values);
								const rows = await transaction.unsafe(query, values);
								after(query, values);
								return rows;
							},
						});
						if (atCommit()) throw notCommitted();
					});
					afterCommit();
				},
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve && {
					reserve: async () => {
						const connection = await reserve();
						return {
							unsafe: ending(connection),
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}),
			};
		},
	});
	return { store, fault };
}

/** A message line of the session, parented on its seed turn. */
function line(id: string, body: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: new Date().toISOString(), message: userTurn(body) })}\n`;
}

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

/**
 * `texts` appended to `file` through one writer of `store` for `owner` (none: no pin): one append, or one batch of
 * more than one. The outcome, once the store's queue of the path has drained.
 */
async function appendAll(
	store: SqlSessionStorage,
	file: string,
	owner: object | undefined,
	texts: readonly string[],
): Promise<string> {
	const writer = store.openWriter(file, { pinOwner: owner });
	let result: string;
	if (texts.length === 1) {
		result = await outcome(writer.append(texts[0]));
	} else {
		for (const text of texts) writer.appendSync!(text);
		result = await outcome(writer.flush());
	}
	await writer.close().catch(() => undefined);
	await store.drain(file).catch(() => undefined);
	return result;
}

/** "refused" for a pinned refusal's outcome; any other outcome as it is. */
function refusal(result: string): string {
	return result.startsWith("SessionWriteConflictError") ? "refused" : result;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`the revision a lost append told (${adapter})`, () => {
		for (const form of ["LR1s", "LR1", "LR1u", "LR3"] as const) {
			const what = {
				LR1s: "LR1s control: the lost append's line sent again alone is stored once, and the pin is the row's",
				LR1: "LR1: a batch of the lost append's line and a new line stores each once; the index and the pin's digest are the row's",
				LR1u: "LR1u control: the same batch with no owner stores each once, and the index is the row's",
				LR3: "LR3: after two lost answers, an append of a fresh line alone is refused, and the row keeps each line once",
			}[form];
			it(
				what,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const tagged = form !== "LR1u";
					const original = (await db.row(file))!;
					const revision = await store.readStoredRevision!(file);
					if (revision === "absent") throw new Error("UNKNOWN: the seed is absent");
					if (tagged) {
						store.pinRevision!(
							file,
							{
								...revision,
								stored: new Bun.CryptoHasher("sha256").update(original.content),
								title: { title: undefined },
							},
							owner,
						);
					}
					const A = line("lost-line", "the append whose answer was lost é🌍");
					const B = line("new-line", "the new line after the lost answer π🌎");
					const C = line("fresh-line", "a fresh line alone ε🌏");
					const open = () => store.openWriter(file, { pinOwner: tagged ? owner : undefined });
					const first = open();
					fault.armed = true;
					const failed = await outcome(first.append(A));
					await first.close().catch(() => undefined);
					await store.drain(file).catch(() => undefined);
					if (failed === "ok" || fault.lost !== 1 || (await db.row(file))?.content !== original.content + A) {
						throw new Error(
							`UNKNOWN: the first append did not land with its answer lost (${failed}, ${fault.lost})`,
						);
					}
					const later = open();
					let fresh: string | undefined;
					if (form === "LR1s") {
						expect(await outcome(later.append(A))).toBe("ok");
					} else {
						fault.armed = form === "LR3";
						later.appendSync!(A);
						later.appendSync!(B);
						const retry = await outcome(later.flush());
						if (form === "LR3") {
							if (retry === "ok" || (fault.lost as number) !== 2) {
								throw new Error(`UNKNOWN: the second answer was not lost (${retry})`);
							}
							await later.close().catch(() => undefined);
							await store.drain(file).catch(() => undefined);
							const third = open();
							fresh = await outcome(third.append(C));
							await third.close().catch(() => undefined);
							await store.drain(file).catch(() => undefined);
						} else {
							expect(retry).toBe("ok");
						}
					}
					await later.close().catch(() => undefined);
					await store.drain(file).catch(() => undefined);
					const row = (await db.row(file))!;
					const pin = store.pinnedRevision?.(file, owner);
					const result = {
						content: row.content === original.content + A + (form === "LR1s" ? "" : B),
						fresh: fresh?.startsWith("SessionWriteConflictError") ? "refused" : fresh,
						index: form === "LR3" ? "not compared" : store.statSync(file).size === row.byteLen,
						digest:
							tagged && form !== "LR3"
								? pin?.stored !== undefined && sha256(row.content) === pin.stored.copy().digest("hex")
								: "no pin",
					};
					expect(result).toEqual({
						content: true,
						fresh: form === "LR3" ? "refused" : undefined,
						index: form === "LR3" ? "not compared" : true,
						digest: tagged && form !== "LR3" ? true : "no pin",
					});
					if (form === "LR3") {
						// The store's own listing reads the row as it is.
						await store.refresh?.({ paths: [file] });
						expect(store.statSync(file).size).toBe(row.byteLen);
					}
				},
				60_000,
			);
		}

		for (const arm of ["LR1m", "LR2r", "LR2p"] as const) {
			const what = {
				LR1m: "LR1m: a manager's resend after a lost append, then another store's same bytes again: the whole write stays in place",
				LR2r: "LR2r: a manager restored to a snapshot from before a lost append goes to a sibling; the journal keeps what the store holds",
				LR2p: "LR2p control: another store's same-length change after the lost append stays as it is",
			}[arm];
			it(
				what,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					try {
						const snapshot = manager.captureState();
						const firstTurn = "the first append, whose answer was lost";
						const secondTurn = "the second append, which sends one line more";
						const failure = Promise.withResolvers<Error>();
						const stop = manager.onPersistenceError(error => failure.resolve(error));
						fault.armed = true;
						manager.appendMessage(userTurn(firstTurn));
						await failure.promise;
						await store.drain(file).catch(() => undefined);
						stop();
						const landed = (await db.row(file))!;
						if (fault.lost !== 1 || !landed.content.includes(firstTurn)) {
							throw new Error("UNKNOWN: the first append did not land with its answer lost");
						}
						let peerBody: string | undefined;
						if (arm === "LR2r") {
							manager.restoreState(snapshot);
							if (JSON.stringify(manager.getEntries()).includes(firstTurn)) {
								throw new Error("UNKNOWN: the restored manager still holds the first turn");
							}
						} else if (arm === "LR2p") {
							peerBody = landed.content.replace(SEED_TURN, PEER_TURN);
							await peer.writeText(file, peerBody);
							await peer.drain();
						}
						manager.appendMessage(userTurn(secondTurn));
						const flush = await outcome(manager.flush());
						const at = manager.getSessionFile()!;
						const journal = (await db.row(file))!;
						const written = (await db.row(at))!;
						const pin = store.pinnedRevision?.(at, manager);
						if (arm === "LR1m") {
							const before = manager.getSessionFile();
							const index = store.statSync(file).size === journal.byteLen;
							const digest =
								pin?.stored !== undefined && pin.stored.copy().digest("hex") === sha256(journal.content);
							await peer.writeText(file, journal.content);
							await peer.drain();
							const rewrite = await outcome(manager.rewriteEntries());
							expect({
								flush,
								stayed: at === file,
								firstOnce: journal.content.split(firstTurn).length - 1,
								secondOnce: journal.content.split(secondTurn).length - 1,
								index,
								digest,
								rewrite,
								samePath: manager.getSessionFile() === before,
							}).toEqual({
								flush: "ok",
								stayed: true,
								firstOnce: 1,
								secondOnce: 1,
								index: true,
								digest: true,
								rewrite: "ok",
								samePath: true,
							});
						} else {
							expect({
								flush,
								stayed: at === file,
								journalExact: journal.content === (peerBody ?? landed.content),
								secondInJournal: journal.content.includes(secondTurn),
								secondWritten: written.content.includes(secondTurn),
								firstWritten: written.content.includes(firstTurn),
								index: store.statSync(at).size === written.byteLen,
							}).toEqual({
								flush: "ok",
								stayed: false,
								journalExact: true,
								secondInJournal: false,
								secondWritten: true,
								// The restored manager took the first turn back; after the other store's change, it still holds it.
								firstWritten: arm === "LR2p",
								index: true,
							});
						}
					} finally {
						await manager.close().catch(() => undefined);
					}
				},
				60_000,
			);
		}

		it("LR2b: a batch whose COMMIT answer is lost with an unnamed error, whose read back and repair are refused, leaves none of its records on the session's path", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const peer = await db.open({ claims: false });
			const file = await seed(db, peer);
			const { store, fault } = await loseNextCommit(db, file, adapter);
			const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
			const batchTurn = "the atomic batch the rollback took out";
			const laterTurn = "the next append after the rollback";
			try {
				const write = store.writeLinesAtomic.bind(store);
				let refusedRepair = 0;
				store.writeLinesAtomic = async (at, lines, options) => {
					if (at === file && fault.lost > 0) {
						refusedRepair++;
						throw new Error("the repair was refused before it reached the store");
					}
					return write(at, lines, options);
				};
				fault.armed = true;
				fault.generic = true;
				fault.blockReadBack = true;
				const batch = await outcome(
					manager.appendEntriesAtomically(() => manager.appendMessage(userTurn(batchTurn))),
				);
				store.writeLinesAtomic = write;
				fault.blockReadBack = false;
				if (
					fault.lost !== 1 ||
					refusedRepair === 0 ||
					!batch.includes("SessionPersistenceIndeterminateError") ||
					JSON.stringify(manager.getEntries()).includes(batchTurn) ||
					!(await db.row(file))?.content.includes(batchTurn)
				) {
					throw new Error(
						`UNKNOWN: the batch did not land, roll back and refuse its repair (${batch}, ${refusedRepair})`,
					);
				}
				manager.appendMessage(userTurn(laterTurn));
				const flush = await outcome(manager.flush());
				const at = manager.getSessionFile()!;
				const written = (await db.row(at))!;
				expect({
					flush,
					batchOnPath: written.content.includes(batchTurn),
					laterOnPath: written.content.includes(laterTurn),
				}).toEqual({ flush: "ok", batchOnPath: false, laterOnPath: true });
			} finally {
				await manager.close().catch(() => undefined);
			}
		}, 60_000);

		for (const arm of ["no resend", "failed resend", "resend"] as const) {
			const what = {
				"no resend": "LR4: after a lost append and no resend, an append of a fresh line alone is refused",
				"failed resend":
					"LR4: after a lost append and a resend that fails before it begins, an append of a fresh line alone is refused",
				resend: "LR4 control: after a lost append and its resend, an append of a fresh line alone lands",
			}[arm];
			it(
				what,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const original = await pinRow(db, store, file, owner);
					const A = line("lost-line", "the append whose answer was lost");
					const C = line("fresh-line", "a fresh line alone");
					fault.armed = true;
					const lost = await appendAll(store, file, owner, [A]);
					if (lost === "ok" || fault.lost !== 1 || (await db.row(file))?.content !== original.content + A) {
						throw new Error(`UNKNOWN: the first append did not land with its answer lost (${lost})`);
					}
					let resend: string | undefined;
					if (arm !== "no resend") {
						fault.refuseResendBegin = arm === "failed resend";
						resend = await appendAll(store, file, owner, [A]);
						if (arm === "failed resend" && (fault.refused !== 1 || resend === "ok")) {
							throw new Error(`UNKNOWN: the resend did not fail before it began (${resend})`);
						}
					}
					const fresh = await appendAll(store, file, owner, [C]);
					const row = (await db.row(file))!;
					const lands = arm === "resend";
					expect({
						resend: arm === "resend" ? resend : "not compared",
						fresh: refusal(fresh),
						exact: row.content === original.content + A + (lands ? C : ""),
						index: lands ? store.statSync(file).size === row.byteLen : "not compared",
					}).toEqual({
						resend: arm === "resend" ? "ok" : "not compared",
						fresh: lands ? "ok" : "refused",
						exact: true,
						index: lands ? true : "not compared",
					});
				},
				60_000,
			);
		}

		it("LR4b: resends that do not commit or lose their answers, between refused fresh lines, then a resend with one line more: each line once", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const peer = await db.open({ claims: false });
			const file = await seed(db, peer);
			const { store, fault } = await loseNextCommit(db, file, adapter);
			const owner = {};
			const original = await pinRow(db, store, file, owner);
			const A = line("lost-line", "the append whose answer was lost");
			const B = line("second-line", "the line each resend adds");
			const C = line("fresh-line", "a fresh line alone");
			const D = line("third-line", "the line the last resend adds");
			const content = async () => (await db.row(file))?.content;
			fault.armed = true;
			const lost = await appendAll(store, file, owner, [A]);
			if (lost === "ok" || fault.lost !== 1 || (await content()) !== original.content + A) {
				throw new Error(`UNKNOWN: the first append did not land with its answer lost (${lost})`);
			}
			// The resend tells the revision it leaves, then does not commit.
			fault.armed = true;
			fault.rollbackCommit = true;
			const rolledBack = await appendAll(store, file, owner, [A, B]);
			if (fault.rolledBack !== 1 || (await content()) !== original.content + A) {
				throw new Error(`UNKNOWN: the first resend did not roll back at its COMMIT (${rolledBack})`);
			}
			const refusedFirst = await appendAll(store, file, owner, [C]);
			const afterFirst = (await content()) === original.content + A;
			// The resend commits, and its answer is lost.
			fault.armed = true;
			const lostAgain = await appendAll(store, file, owner, [A, B]);
			fault.armed = false;
			const afterSecond = (await content()) === original.content + A + B;
			const refusedSecond = await appendAll(store, file, owner, [C]);
			const last = await appendAll(store, file, owner, [A, B, D]);
			const row = (await db.row(file))!;
			const revision = await store.readStoredRevision!(file);
			const pin = store.pinnedRevision?.(file, owner);
			expect({
				refusedFirst: refusal(refusedFirst),
				afterFirst,
				secondResend: lostAgain.includes("the COMMIT answer was lost") ? "lost" : refusal(lostAgain),
				lost: fault.lost,
				afterSecond,
				refusedSecond: refusal(refusedSecond),
				last,
				exact: row.content === original.content + A + B + D,
				index: store.statSync(file).size === row.byteLen,
				pin:
					typeof revision === "object" &&
					pin?.tag === revision.tag &&
					pin.unknown === undefined &&
					pin.landed === undefined,
				digest: pin?.stored !== undefined && pin.stored.copy().digest("hex") === sha256(row.content),
			}).toEqual({
				refusedFirst: "refused",
				afterFirst: true,
				secondResend: "lost",
				lost: 2,
				afterSecond: true,
				refusedSecond: "refused",
				last: "ok",
				exact: true,
				index: true,
				pin: true,
				digest: true,
			});
		}, 60_000);

		for (const evict of [false, true]) {
			it(
				evict
					? "LR5: a resend after this store let go of the lost append's receipt stores its line once"
					: "LR5 control: a resend while this store keeps the lost append's receipt stores its line once",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const original = await pinRow(db, store, file, owner);
					// Longer than the receipts this store keeps past each path's last failed append.
					const marker = "the lost append, with a long turn";
					const A = line("long-line", marker + "X".repeat(8 * 1024 * 1024));
					const B = line("short-line", "an append with no owner that does not commit");
					fault.armed = true;
					const lost = await appendAll(store, file, owner, [A]);
					if (lost === "ok" || fault.lost !== 1 || (await db.row(file))?.content !== original.content + A) {
						throw new Error(`UNKNOWN: the first append did not land with its answer lost (${lost})`);
					}
					if (evict) {
						// A failed append of the path after it: A's line is no longer of the path's last failed append.
						fault.armed = true;
						fault.rollbackCommit = true;
						const other = await appendAll(store, file, undefined, [B]);
						if (fault.rolledBack !== 1 || (await db.row(file))?.content !== original.content + A) {
							throw new Error(`UNKNOWN: the append with no owner did not roll back (${other})`);
						}
					}
					const retried = await appendAll(store, file, owner, [A]);
					const row = (await db.row(file))!;
					const pin = store.pinnedRevision?.(file, owner);
					expect({
						retried,
						copies: row.content.split(marker).length - 1,
						exact: row.content === original.content + A,
						index: store.statSync(file).size === row.byteLen,
						digest: pin?.stored !== undefined && pin.stored.copy().digest("hex") === sha256(row.content),
					}).toEqual({ retried: "ok", copies: 1, exact: true, index: true, digest: true });
				},
				120_000,
			);
		}

		for (const evict of [false, true]) {
			it(
				evict
					? "LR5b: a lost batch that found one of its lines stored before another line, resent after this store let go of their receipts, sends only its new line"
					: "LR5b control: the same resend while this store keeps the receipts sends only its new line",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const original = await pinRow(db, store, file, owner);
					const H = line("held-line", "a line the row holds before another");
					const X = line("other-line", "the line after it");
					const A = line("lost-line", "the line whose answer was lost");
					const B = line("new-line", "the line the resend adds");
					const content = async () => (await db.row(file))?.content;
					// H lands with its answer lost, and its resend finds it stored: this store keeps H's receipt.
					fault.armed = true;
					const lostH = await appendAll(store, file, owner, [H]);
					if (fault.lost !== 1) throw new Error(`UNKNOWN: H's answer was not lost (${lostH})`);
					const resentH = await appendAll(store, file, owner, [H]);
					const addedX = await appendAll(store, file, owner, [X]);
					const afterX = (await content()) === original.content + H + X;
					// A does not commit: this store keeps A's receipt, and the row holds no A.
					const beforeA = await content();
					fault.armed = true;
					fault.rollbackCommit = true;
					const absentA = await appendAll(store, file, owner, [A]);
					fault.armed = fault.rollbackCommit = false;
					if (fault.rolledBack !== 1 || (await content()) !== beforeA) {
						throw new Error(`UNKNOWN: A did not roll back (${absentA})`);
					}
					// A batch of A and H: the row holds H, so A alone is sent; its answer is lost.
					fault.armed = true;
					const lostAH = await appendAll(store, file, owner, [A, H]);
					fault.armed = false;
					const afterAH = (await content()) === original.content + H + X + A;
					if (evict) {
						// Two appends with no owner that do not commit, the first longer than the receipts this store keeps
						// past each path's last failed append: the store lets go of the receipts of A and H.
						const Z = line("long-line", "Z".repeat(8 * 1024 * 1024 + 1));
						const W = line("short-line", "a short line that does not commit");
						const beforeEvict = await content();
						for (const text of [Z, W]) {
							fault.armed = true;
							fault.rollbackCommit = true;
							await appendAll(store, file, undefined, [text]);
							fault.armed = fault.rollbackCommit = false;
						}
						if ((fault.rolledBack as number) !== 3 || (await content()) !== beforeEvict) {
							throw new Error("UNKNOWN: the appends with no owner did not roll back");
						}
					}
					const retried = await appendAll(store, file, owner, [A, H, B]);
					const row = (await db.row(file))!;
					const revision = await store.readStoredRevision!(file);
					const pin = store.pinnedRevision?.(file, owner);
					expect({
						resentH,
						addedX,
						afterX,
						batch: lostAH.includes("the COMMIT answer was lost") ? "lost" : refusal(lostAH),
						lost: fault.lost,
						afterAH,
						retried,
						exact: row.content === original.content + H + X + A + B,
						index: store.statSync(file).size === row.byteLen,
						pin: typeof revision === "object" && pin?.tag === revision.tag && pin.unknown === undefined,
						// The write found a line its index counted already: the pin holds no bytes, or the row's.
						digest: pin?.stored === undefined || pin.stored.copy().digest("hex") === sha256(row.content),
					}).toEqual({
						resentH: "ok",
						addedX: "ok",
						afterX: true,
						batch: "lost",
						lost: 2,
						afterAH: true,
						retried: "ok",
						exact: true,
						index: true,
						pin: true,
						digest: true,
					});
				},
				120_000,
			);
		}

		for (const adopt of [false, true]) {
			it(
				adopt
					? "LR6: a pin the owner takes of a move's destination while the move runs stays"
					: "LR6 control: a move pins its destination at the revision it left there",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					await pinRow(db, store, file, owner);
					const dst = path.join(path.dirname(file), "moved.jsonl");
					const adopted = { size: 1, tag: writeIdTag("adopted-while-moving") };
					let ran = false;
					fault.beforeCommit = {
						after: dst,
						run: () => {
							ran = true;
							if (adopt) store.pinRevision!(dst, adopted, owner);
						},
					};
					const moved = await outcome(store.rename(file, dst, { pinOwner: owner }));
					if (moved !== "ok" || !ran)
						throw new Error(`UNKNOWN: the move did not commit after its hook (${moved})`);
					const revision = await store.readStoredRevision!(dst);
					const pin = store.pinnedRevision?.(dst, owner);
					expect({
						source: store.pinnedRevision?.(file, owner),
						tag: pin?.tag,
					}).toEqual({
						source: undefined,
						tag: adopt ? adopted.tag : typeof revision === "object" ? revision.tag : "UNKNOWN: no row",
					});
				},
				60_000,
			);
		}

		/**
		 * The owner's pin moves from R0 to R1 after another store's write of the same length, then an append whose
		 * outcome is unknown does not commit. With `restore`, the owner puts its pin back to R0 while the store reads
		 * the row to settle that append, as a manager that goes back to the text it held at R0. `write` runs then, with
		 * the text the owner holds (`view`: the seed turn after `restore`, else the other store's turn). Returns what
		 * `write` gave, the row, and the owner's pin after it.
		 */
		async function settleWhileRestored(
			restore: boolean,
			write: (store: SqlSessionStorage, file: string, owner: object, view: string) => Promise<string>,
		) {
			await using db = await openLeaseDb(adapter, url!);
			const peer = await db.open({ claims: false });
			const file = await seed(db, peer);
			const { store, fault } = await loseNextCommit(db, file, adapter);
			const owner = {};
			const first = await pinRow(db, store, file, owner);
			const saved = store.pinnedRevision!(file, owner)!;
			const peerBody = first.content.replace(SEED_TURN, PEER_TURN);
			await peer.writeText(file, peerBody);
			await peer.drain(file);
			const second = await pinRow(db, store, file, owner);
			const newer = store.pinnedRevision!(file, owner)!;
			if (newer.tag === saved.tag || second.byteLen !== first.byteLen || second.content !== peerBody) {
				throw new Error("UNKNOWN: the other store's write did not give a new revision of the same length");
			}
			fault.armed = true;
			fault.rollbackCommit = true;
			const rolled = await appendAll(store, file, owner, [line("rolled-a", "the append which does not commit")]);
			fault.armed = fault.rollbackCommit = false;
			if (fault.rolledBack !== 1 || store.pinnedRevision!(file, owner)?.unknown?.tag !== newer.tag) {
				throw new Error(`UNKNOWN: the append did not roll back with its outcome unknown (${rolled})`);
			}
			const read = store.readStoredRevision!.bind(store);
			let restored = 0;
			Object.defineProperty(store, "readStoredRevision", {
				configurable: true,
				value: async (p: string) => {
					const revision = await read(p);
					if (restore && p === file && restored === 0) {
						store.pinRevision!(file, saved, owner);
						restored++;
					}
					return revision;
				},
			});
			const result = await write(store, file, owner, restore ? first.content : peerBody);
			const row = await db.row(file);
			return {
				result: refusal(result),
				restored,
				row: row === undefined ? "absent" : row.content === peerBody ? "the other store's" : "changed",
				pin: store.pinnedRevision!(file, owner)?.tag === saved.tag ? "put back" : "other",
				content: row?.content,
				peerBody,
			};
		}

		for (const restore of [false, true]) {
			it(
				restore
					? "LR8: a delete while the owner puts its older pin back, as the store settles an unknown append, is refused: the other store's turn and the pin stay"
					: "LR8 control: a delete that settles an unknown append, with the owner's pin as it was, removes the session",
				async () => {
					const seen = await settleWhileRestored(restore, (store, file, owner) =>
						outcome(store.deleteSessionWithArtifacts(file, { pinOwner: owner })),
					);
					const removed = seen.result === "ok" ? "removed" : "not removed";
					expect({ removed, restored: seen.restored, row: seen.row, pin: seen.pin }).toEqual(
						restore
							? { removed: "not removed", restored: 1, row: "the other store's", pin: "put back" }
							: { removed: "removed", restored: 0, row: "absent", pin: "other" },
					);
				},
				60_000,
			);
		}

		for (const restore of [false, true]) {
			it(
				restore
					? "LR8a: an append while the owner puts its older pin back, as the store settles an unknown append, then the owner's whole write: the other store's turn stays"
					: "LR8a control: an append that settles an unknown append, with the owner's pin as it was, then the owner's whole write: both land",
				async () => {
					const B = line("fresh-b", "the append after the settle");
					const seen = await settleWhileRestored(restore, async (store, file, owner, view) => {
						const appended = refusal(await appendAll(store, file, owner, [B]));
						// The owner writes the whole text it holds, with the line it appended.
						const whole = refusal(
							await outcome(
								(async () => {
									const expectedSize = Buffer.byteLength(view + B, "utf8");
									await store.writeTextAtomic(file, `${view}${B}`, { expectedSize, pinOwner: owner });
									await store.drain();
								})(),
							),
						);
						return `${appended}, ${whole}`;
					});
					expect({
						restored: seen.restored,
						otherStoresTurn: seen.content?.includes(PEER_TURN) ?? false,
						seedTurnBack: seen.content?.includes(SEED_TURN) ?? false,
						...(!restore && { result: seen.result, exact: seen.content === seen.peerBody + B }),
					}).toEqual({
						restored: restore ? 1 : 0,
						otherStoresTurn: true,
						seedTurnBack: false,
						...(!restore && { result: "ok, ok", exact: true }),
					});
				},
				60_000,
			);
		}

		for (const evict of [false, true]) {
			it(
				evict
					? "LR9: a resend of a longer batch after this store let go of its receipts, when two unknown appends told the same revision, stores each line once"
					: "LR9 control: the same resend while this store keeps the receipts stores each line once",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const original = await pinRow(db, store, file, owner);
					const B = line("stored-b", "a line the row holds before the last lost append");
					const A = line("lost-a", "the append whose answer was lost");
					const C = line("fresh-c", "the line the resend adds");
					const content = async () => (await db.row(file))?.content;
					// B lands with its answer lost, and its resend finds it stored: this store keeps B's receipt.
					fault.armed = true;
					const lostB = await appendAll(store, file, owner, [B]);
					const resentB = await appendAll(store, file, owner, [B]);
					if (fault.lost !== 1 || resentB !== "ok" || (await content()) !== original.content + B) {
						throw new Error(`UNKNOWN: B did not land once with its answer lost (${lostB}, ${resentB})`);
					}
					// A lands with its answer lost.
					fault.armed = true;
					const lostA = await appendAll(store, file, owner, [A]);
					const afterA = await content();
					if (fault.lost !== 2 || afterA !== original.content + B + A) {
						throw new Error(`UNKNOWN: A did not land with its answer lost (${lostA})`);
					}
					// A batch of A and B finds both stored and writes nothing; the answer of its COMMIT is lost. Its
					// outcome is unknown at the same revision as A's.
					const tag = await store.readStoredRevision!(file);
					fault.loseNoopAnswer = true;
					const noop = await appendAll(store, file, owner, [A, B]);
					if (fault.noopLost !== 1 || (await content()) !== afterA) {
						throw new Error(
							`UNKNOWN: the batch of A and B did not commit nothing with its answer lost (${noop})`,
						);
					}
					if (JSON.stringify(await store.readStoredRevision!(file)) !== JSON.stringify(tag)) {
						throw new Error("UNKNOWN: the batch of A and B changed the revision");
					}
					if (evict) {
						// Two appends with no owner that do not commit, the first longer than the receipts this store keeps
						// past each path's last failed append: the store lets go of the receipts of A and B.
						const Z = line("long-line", "Z".repeat(8 * 1024 * 1024 + 1));
						const W = line("short-line", "a short line that does not commit");
						for (const text of [Z, W]) {
							fault.armed = true;
							fault.rollbackCommit = true;
							await appendAll(store, file, undefined, [text]);
							fault.armed = fault.rollbackCommit = false;
						}
						if ((fault.rolledBack as number) !== 2 || (await content()) !== afterA) {
							throw new Error("UNKNOWN: the appends with no owner did not roll back");
						}
					}
					const retried = await appendAll(store, file, owner, [A, B, C]);
					const row = (await db.row(file))!;
					expect({
						retried,
						copiesOfB: row.content.split(B).length - 1,
						exact: row.content === afterA + C,
						index: store.statSync(file).size === row.byteLen,
					}).toEqual({ retried: "ok", copiesOfB: 1, exact: true, index: true });
				},
				120_000,
			);
		}

		for (const repeat of [false, true]) {
			it(
				repeat
					? "LR10: a resend of a lost batch that holds one line twice stores each line once"
					: "LR10 control: a resend of a lost batch of distinct lines stores each line once",
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const file = await seed(db, peer);
					const { store, fault } = await loseNextCommit(db, file, adapter);
					const owner = {};
					const original = await pinRow(db, store, file, owner);
					const A = line("twice-a", "a line the batch may hold twice");
					const B = line("unique-b", "a line after it");
					const C = line("fresh-c", "the line the resend adds");
					const sent = repeat ? [A, A, B] : [A, B];
					const expected = original.content + sent.join("");
					fault.armed = true;
					const lost = await appendAll(store, file, owner, sent);
					if (fault.lost !== 1 || (await db.row(file))?.content !== expected) {
						throw new Error(`UNKNOWN: the batch did not land with its answer lost (${lost})`);
					}
					const retried = await appendAll(store, file, owner, [...sent, C]);
					const row = (await db.row(file))!;
					expect({
						retried,
						copiesOfB: row.content.split(B).length - 1,
						exact: row.content === expected + C,
						index: store.statSync(file).size === row.byteLen,
					}).toEqual({ retried: "ok", copiesOfB: 1, exact: true, index: true });
				},
				60_000,
			);
		}
	});
}
