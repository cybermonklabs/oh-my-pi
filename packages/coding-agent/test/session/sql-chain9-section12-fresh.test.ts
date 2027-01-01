/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) section 12 rows from the fresh design review and the r4 reviews,
 * through the real store: each row on SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one)
 * unless it names fewer, and then a comment says why. The fault fixture (`sql-lost-reply-fault.ts`) loses a
 * `COMMIT`'s answer after it ran (on SQLite too: `sqliteAfterCommit`), sends `ROLLBACK` in its place (`rollBack`), and
 * blocks, holds or loses a settle. A row whose setup did not reach the state it needs throws an error that starts with
 * "UNKNOWN:", which is never a pass.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexUnconfirmedError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	SessionWriteConflictError,
	type SessionWriteHandle,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	answerOf,
	indexSize,
	journalWrite,
	journalWrites,
	line,
	requestIds,
	seed,
	session,
} from "./sql-chain9-fixture";
import { type LostReply, lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

/**
 * A store of `db` whose client carries a lost-reply fault on the journal writes of any of `files`; `inner` wraps the
 * client under the fault's recorder, so the recorder sees every statement the store sends.
 */
async function faultedOn(
	db: LeaseDb,
	adapter: SqlSessionStorageAdapter,
	files: readonly string[],
	inner?: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
) {
	const matches = files.map(file => journalWrite(file));
	const fault = lostReplyFault(adapter, (query, values) => matches.some(match => match(query, values)), {
		sqliteAfterCommit: true,
	});
	const store = await db.open({
		claims: false,
		wrap: client => lostReplyClient(inner ? inner(client) : client, adapter, fault),
	});
	return { store, fault };
}

/**
 * A peer store of `db`, as a store in another process is: on SQLite its client hides the file's name, so the store
 * gets a call queue of its own (sql-session-storage.ts `sqliteQueue`) and can write while this process's queue for
 * the file waits on it (between two attempts of another store's request, when no transaction is open).
 */
function apartPeer(db: LeaseDb): Promise<SessionStorage> {
	return db.open({
		claims: false,
		wrap: client => {
			const reserve = client.reserve?.bind(client);
			return {
				options: { ...client.options, filename: undefined },
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...(reserve && { reserve }),
			};
		},
	});
}

/** A peer store of `db` that writes `text` at `file` whole and waits until it is stored. */
async function peerWrites(db: LeaseDb, file: string, text: string): Promise<void> {
	const peer = await apartPeer(db);
	await peer.writeText(file, text);
	await peer.drain();
}

/** A peer store of `db` that appends `text` to `file` and waits until it is stored. */
async function peerAppends(db: LeaseDb, file: string, text: string): Promise<void> {
	const peer = await apartPeer(db);
	await peer.refresh({ paths: [file] });
	const writer = peer.openWriter(file);
	await writer.append(text);
	await writer.close();
	await peer.drain(file);
}

/** An error as a row names it: its name, and its code when it has one (`Error EEXIST`). */
function errorName(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return "code" in error && error.code !== undefined ? `${error.name} ${String(error.code)}` : error.name;
}

/** The journal writes the recorder saw since `from` on any of `files`. */
function writesOn(fault: LostReply, files: readonly string[], from: number): number {
	return files.reduce((sum, file) => sum + journalWrites(fault, file, from), 0);
}

/**
 * A statement failure injected once at the client, in place of sending the statement, as the database answers it
 * (`error`): the attempt rolls back before its `COMMIT` hand-off, proved `not sent`.
 */
interface FailOnce {
	/** The statement to fail: the first one it accepts while `armed`. */
	readonly match: (query: string, values: readonly unknown[]) => boolean;
	armed: boolean;
	readonly error: () => Error;
	/** Run once after the failure, before the store opens its next transaction: another store's write. */
	readonly between: () => Promise<void>;
	/** Failures injected. */
	fired: number;
	/** Times `between` ran. */
	ranBetween: number;
}

/** `client` with `plan` on every path a store sends a statement on: the client, its transactions, reserved connections. */
function failingOnce(client: SqlSessionStorageClient, plan: FailOnce): SqlSessionStorageClient {
	const opening = /^\s*(?:BEGIN|START TRANSACTION)\b/i;
	let due = false;
	const before = async (query: string | undefined, values: readonly unknown[] | undefined): Promise<void> => {
		if (due && (query === undefined || opening.test(query))) {
			due = false;
			await plan.between();
			plan.ranBetween++;
		}
		if (query === undefined || !plan.armed || !plan.match(query, values ?? [])) return;
		plan.armed = false;
		plan.fired++;
		due = true;
		throw plan.error();
	};
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			await before(query, values);
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: on(client).unsafe,
		transaction: async callback => {
			await before(undefined, undefined);
			return client.transaction(transaction => callback(on(transaction)));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: on(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/** The error of a deadlock victim, which the store runs again (sql-session-storage.ts `isRetryableConflict`). */
function deadlock(adapter: SqlSessionStorageAdapter): Error {
	const error = new Error("deadlock detected (injected by the row)");
	return Object.assign(error, { errno: adapter === "postgres" ? "40P01" : 1213 });
}

/** A primary-key collision, which a move runs again under the same request (sql-session-storage.ts `move`). */
function keyCollision(adapter: SqlSessionStorageAdapter): Error {
	const error = new Error("duplicate key (injected by the row)");
	if (adapter === "sqlite") return Object.assign(error, { code: "SQLITE_CONSTRAINT_PRIMARYKEY" });
	return Object.assign(error, { errno: adapter === "postgres" ? "23505" : 1062 });
}

/**
 * `client`, which runs `hook.run` once at the `COMMIT` of the first transaction that ran a statement `match` accepts,
 * before that `COMMIT` is sent: after the attempt's admission (its `COMMIT` hand-off), before its answer.
 */
function atCommit(
	client: SqlSessionStorageClient,
	match: (query: string, values: readonly unknown[]) => boolean,
	hook: { run?: () => void },
): SqlSessionStorageClient {
	let wrote = false;
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			if (match(query, values ?? [])) wrote = true;
			else if (wrote && /^\s*COMMIT\b/i.test(query) && hook.run) {
				const run = hook.run;
				hook.run = undefined;
				run();
			}
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: on(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(on(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: on(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/** A read held once after it ran: the first statement `match` accepts while `armed` runs, then waits for `release`. */
interface HeldRead {
	readonly match: (query: string, values: readonly unknown[]) => boolean;
	armed: boolean;
	/** Resolves with the rows the held read returned, once it ran. */
	readonly reached: PromiseWithResolvers<SqlSessionStorageResult>;
	readonly release: PromiseWithResolvers<void>;
}

/** `client` with `plan` on every path a store sends a statement on: the client, its transactions, reserved connections. */
function holdingRead(client: SqlSessionStorageClient, plan: HeldRead): SqlSessionStorageClient {
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			const rows = await executor.unsafe(query, values);
			if (plan.armed && plan.match(query, values ?? [])) {
				plan.armed = false;
				plan.reached.resolve(rows);
				await plan.release.promise;
			}
			return rows;
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: on(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(on(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				const connection = await reserve();
				return {
					unsafe: on(connection).unsafe,
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	};
}

/** The store's read of `file`'s index row (a refresh's or a reconcile's, sql-session-storage.ts `loadPaths`). */
function indexReadOf(file: string): HeldRead["match"] {
	return (query, values) =>
		/^SELECT path, mtime_ms, byte_len FROM \S+ WHERE path IN \(/.test(query) && values.includes(file);
}

/** What `store`'s index answers for `file`: its size, or the error's name (`SessionIndexUnconfirmedError`). */
function statOf(store: SessionStorage, file: string): number | string {
	try {
		return store.statSync(file).size;
	} catch (error) {
		return errorName(error);
	}
}

/** The byte lengths a held index read returned. */
function sizesRead(rows: SqlSessionStorageResult): number[] {
	return rows.map(row => Number((row as { byte_len?: unknown }).byte_len));
}

/** The arms of the row "Both move slots". */
const SLOT_ARMS = ["destination pinned", "empty destination slot", "after admission"] as const;

/** The arms of the row "A peer changes the other row". */
const PEER_ARMS = ["replacing move", "delete with an artifact", "prefix delete", "unpinned whole write"] as const;

/** Whether `store`'s index holds `file`, or the error's name when it answers none. */
function indexHolds(store: SessionStorage, file: string): boolean | string {
	try {
		return store.existsSync(file);
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 section 12, fresh design rows (${adapter})`, () => {
		/**
		 * A written move confirms the transaction's sizes (r6 section 12; section 5: `written` takes each named path's
		 * size from the transaction's own result). The store's index holds the source at `n` from its load; another
		 * store appends `m` bytes; this store's unpinned move commits: the destination's size is `n + m`, the size the
		 * move read under its row lock, never the source entry the index held.
		 */
		it("Written move (r6 section 12): the index holds the source at n, another store appends m, an unpinned move commits: the destination's size in the index is n + m from the move's result, the size the row holds", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const src = session(300);
			const dst = session(301);
			const seeded = await seed(db, src.file, src.id);
			const store = await db.open({ claims: false });
			const before = indexSize(store, src.file);
			const M = line("m300", "another store's line, which this store's index does not hold");
			await peerAppends(db, src.file, M);
			const moved = await answerOf(store.rename(src.file, dst.file));
			const row = await db.row(dst.file);
			expect({
				before,
				moved: moved.answer,
				src: indexHolds(store, src.file),
				dst: indexSize(store, dst.file),
				stored: row?.byteLen,
			}).toEqual({
				before: Buffer.byteLength(seeded),
				moved: "written",
				src: false,
				dst: Buffer.byteLength(seeded) + Buffer.byteLength(M),
				stored: Buffer.byteLength(seeded) + Buffer.byteLength(M),
			});
		}, 60_000);

		/**
		 * A handle of a `void` request (r6 section 12; section 6: a handle of a `void` request returns that `void` again
		 * before any preflight). A no-replace move's attempt is rolled back by the server and its answer lost; the settle
		 * at once answers `void`. Another store then creates the destination. The retry with the handle answers the same
		 * SessionWriteVoidError and sends no statement; a new no-replace call (no handle) gets EEXIST, which shows the
		 * preflight the retry did not reach.
		 */
		it("Void handle (r6 section 12): a no-replace move settles void after a lost reply; another store creates the destination; the retry with the handle answers the same SessionWriteVoidError with no SQL, and a new no-replace call gets EEXIST", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const src = session(310);
			const dst = session(311);
			const seeded = await seed(db, src.file, src.id);
			const { store, fault } = await faultedOn(db, adapter, [src.file, dst.file]);
			fault.armed = true;
			fault.rollBack = true;
			const first = await answerOf(store.renameNoReplace!(src.file, dst.file));
			if (fault.lost !== 1 || !first.handle) {
				throw new Error(
					`UNKNOWN: the move's answer was not lost with a handle (lost ${fault.lost}, ${first.answer})`,
				);
			}
			const DST = line("d311", "another store's destination");
			await peerWrites(db, dst.file, DST);
			const from = fault.sent.length;
			const retry = await answerOf(store.renameNoReplace!(src.file, dst.file, { retry: first.handle }));
			const retrySql = fault.sent.length - from;
			const fresh = await answerOf(store.renameNoReplace!(src.file, dst.file));
			expect({
				first: first.answer,
				retry: errorName(retry.error ?? retry.answer),
				same: retry.error === first.error,
				retrySql,
				fresh: errorName(fresh.error),
				src: (await db.row(src.file))?.content === seeded,
				dst: (await db.row(dst.file))?.content === DST,
			}).toEqual({
				first: SessionWriteVoidError.name,
				retry: SessionWriteVoidError.name,
				same: true,
				retrySql: 0,
				fresh: "Error EEXIST",
				src: true,
				dst: true,
			});
		}, 60_000);

		/**
		 * Receipt before local refusal (r6 section 12; section 6: the recorded outcome is consulted before any preflight
		 * of a retry, and a delete's journal outcome is returned apart from its local cleanup). Each request commits, and
		 * its answer and its first settle are lost. Then the store refreshes (the source gone, the destination present) or
		 * the publish guard turns false; the retry with the handle answers `replayed` and sends no journal write. The
		 * delete arm with a cleanup error: the artifacts directory cannot be removed; the retry reports the journal
		 * outcome and the cleanup error apart.
		 */
		for (const arm of ["no-replace move", "delete", "delete, cleanup error", "guarded publish"] as const) {
			it(`Receipt before local refusal (r6 section 12), ${arm}: the request commits, its answer and its first settle are lost; after the refresh${arm === "guarded publish" ? " and with the guard false" : ""} the retry with its handle answers replayed with no journal write${arm === "delete, cleanup error" ? ", and reports the cleanup error apart" : ""}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const n = 320 + ["no-replace move", "delete", "delete, cleanup error", "guarded publish"].indexOf(arm) * 2;
				const s = session(n);
				const moved = session(n + 1);
				// The cleanup arm's session lives under the fixture's directory, so its artifacts directory is a local
				// directory this row can make unremovable (the store keys paths as they are).
				const file = arm === "delete, cleanup error" ? db.dir.join("sessions", path.basename(s.file)) : s.file;
				const artifacts = file.slice(0, -".jsonl".length);
				await seed(db, file, s.id);
				const { store, fault } = await faultedOn(db, adapter, [file, moved.file]);
				let guard = true;
				const call = (retry?: SessionWriteHandle) => {
					switch (arm) {
						case "no-replace move":
							return store.renameNoReplace!(file, moved.file, retry ? { retry } : undefined);
						case "delete":
						case "delete, cleanup error":
							return store.deleteSessionWithArtifacts(file, retry ? { retry } : undefined);
						case "guarded publish":
							return store.writeTextAtomic(file, line("w", "the guarded publish"), {
								commitGuard: () => guard,
								...(retry ? { retry } : {}),
							});
					}
				};
				let locked: string | undefined;
				if (arm === "delete, cleanup error") {
					// A file in a directory this process may not write: the recursive removal fails with EACCES.
					locked = path.join(artifacts, "kept");
					fs.mkdirSync(locked, { recursive: true });
					fs.writeFileSync(path.join(locked, "tool-output.txt"), "a saved tool output");
					fs.chmodSync(locked, 0o500);
				}
				try {
					fault.armed = true;
					fault.blockSettle = true;
					const first = await answerOf(call());
					fault.blockSettle = false;
					if (fault.lost !== 1 || first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle) {
						throw new Error(
							`UNKNOWN: the answer was not lost with a handle (lost ${fault.lost}, ${first.answer})`,
						);
					}
					await store.refresh();
					guard = false;
					const from = fault.sent.length;
					const retried = call(first.handle);
					const retry = await answerOf(retried);
					const answered = await retried.then(
						value => value,
						() => undefined,
					);
					const cleanup =
						answered && typeof answered === "object" && "journal" in answered
							? errorName(answered.cleanup ?? "none")
							: "none";
					const journal =
						answered && typeof answered === "object" && "journal" in answered
							? answered.journal.outcome
							: errorName(retry.error ?? retry.answer);
					expect({
						first: first.answer,
						journal,
						cleanup,
						writes: writesOn(fault, [file, moved.file], from),
						src: (await db.row(file)) === undefined ? "gone" : "there",
						dst: (await db.row(moved.file)) === undefined ? "absent" : "present",
					}).toEqual({
						first: SessionWriteOutcomeUnknownError.name,
						journal: "replayed",
						cleanup: arm === "delete, cleanup error" ? "Error EACCES" : "none",
						writes: 0,
						src: arm === "guarded publish" ? "there" : "gone",
						dst: arm === "no-replace move" ? "present" : "absent",
					});
				} finally {
					if (locked) fs.chmodSync(locked, 0o700);
				}
			}, 60_000);
		}

		/**
		 * A peer changes the other row (r6 section 12; section 3: each expectation is captured once, at the first attempt
		 * that reaches the row locks, and every later attempt of the request compares the same value; section 1: an
		 * attempt proved `not sent` runs again under the same id). The request's first attempt captures its expectations
		 * under its locks; its write statement then fails as a deadlock victim's (a move on SQLite: as a key collision), so
		 * it rolls back and the store runs it again; before that next attempt another store changes one row the request
		 * expects. The next attempt is refused, and the peer's row stays.
		 */
		for (const arm of PEER_ARMS) {
			// SQLite runs each transaction once (sql-session-storage.ts `#transaction`, its SQLite branch: no deadlock retry),
			// so only the move, which runs again after a key collision (`move`), has a second attempt there.
			it.skipIf(adapter === "sqlite" && arm !== "replacing move")(
				`A peer changes the other row (r6 section 12), ${arm}: the first attempt captures its expectations and rolls back; another store changes ${
					{
						"replacing move": "only the destination",
						"delete with an artifact": "the artifact",
						"prefix delete": "the prefix: it adds a path under it",
						"unpinned whole write": "the row, with the same size",
					}[arm]
				}; the next attempt of the request is refused, and ${arm === "prefix delete" ? "every original row and the peer's path stay" : "the peer's row stays"}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const n = 340 + PEER_ARMS.indexOf(arm) * 2;
					const s = session(n);
					const other = session(n + 1);
					const stem = s.file.slice(0, -".jsonl".length);
					const seeded = await seed(db, s.file, s.id);
					// The rows each arm reads at the end: what the request names, and the row the peer changes.
					const kept = new Map<string, string>([[s.file, seeded]]);
					let peerWrite: () => Promise<void>;
					switch (arm) {
						case "replacing move": {
							await seed(db, other.file, other.id);
							const D1 = line("d1", "another store's destination");
							kept.set(other.file, D1);
							peerWrite = () => peerWrites(db, other.file, D1);
							break;
						}
						case "delete with an artifact": {
							const artifact = `${stem}/sub.jsonl`;
							const A = line("a", "an artifact");
							await peerWrites(db, artifact, A);
							const A2 = line("a2", "another store's line of the artifact");
							kept.set(artifact, A + A2);
							peerWrite = () => peerAppends(db, artifact, A2);
							break;
						}
						case "prefix delete": {
							const A = line("a", "an artifact");
							await peerWrites(db, `${stem}/a.jsonl`, A);
							kept.set(`${stem}/a.jsonl`, A);
							const N = line("n", "another store's new path under the prefix");
							kept.set(`${stem}/new.jsonl`, N);
							peerWrite = () => peerWrites(db, `${stem}/new.jsonl`, N);
							break;
						}
						case "unpinned whole write": {
							const same = seeded.replace("the seed turn", "THE SEED TURN");
							if (Buffer.byteLength(same) !== Buffer.byteLength(seeded) || same === seeded) {
								throw new Error("UNKNOWN: the peer's replacement is not a same-size change");
							}
							kept.set(s.file, same);
							peerWrite = () => peerWrites(db, s.file, same);
							break;
						}
					}
					const plan: FailOnce = {
						match: journalWrite(s.file),
						armed: true,
						error: () =>
							arm === "replacing move" && adapter === "sqlite" ? keyCollision(adapter) : deadlock(adapter),
						between: peerWrite,
						fired: 0,
						ranBetween: 0,
					};
					const { store } = await faultedOn(db, adapter, [s.file], client => failingOnce(client, plan));
					const call = () => {
						switch (arm) {
							case "replacing move":
								return store.rename(s.file, other.file);
							case "delete with an artifact":
							case "prefix delete":
								return store.deleteSessionWithArtifacts(s.file);
							case "unpinned whole write":
								return store.writeTextAtomic(s.file, line("w", "this store's whole write"), {
									expectedSize: Buffer.byteLength(seeded),
								});
						}
					};
					const answered = await answerOf(call());
					if (plan.fired !== 1 || plan.ranBetween !== 1) {
						throw new Error(
							`UNKNOWN: the first attempt did not fail once with the peer's write before the next (failed ${plan.fired}, peer ${plan.ranBetween}, ${answered.answer})`,
						);
					}
					const rows: Record<string, boolean> = {};
					for (const [file, text] of kept) rows[file] = (await db.row(file))?.content === text;
					expect({ answer: answered.error === undefined ? "committed" : answered.answer, rows }).toEqual({
						answer: SessionWriteConflictError.name,
						rows: Object.fromEntries([...kept.keys()].map(file => [file, true])),
					});
				},
				60_000,
			);
		}

		/**
		 * Same id after `not sent` versus a successor after `void` (r6 section 12; section 1: an attempt proved `not sent`
		 * runs again under the same id; section 8: a successor of the same intent carries its predecessor's frozen
		 * expectations, and one on a new base needs an explicit adoption first). Arm (i): a replacing move's first attempt
		 * captures the destination at D0 and fails as a key collision before its `COMMIT` hand-off, which the move runs
		 * again (sql-session-storage.ts `move`); another store writes D1 before the next attempt, which, under the same
		 * id, is refused: D1 stays.
		 *
		 * Arm (ii) at the store level (decided 2027-01-01, r6 section 13): the expectation a successor carries is its owner's
		 * pin. The owner pins the destination at D0; its replacing move is rolled back with its answer lost and settles
		 * `void`; another store writes D1; the owner's new move of the same intent is refused by the pin and D1 stays;
		 * after the owner adopts a read of D1 (a new pin), the rebuilt move replaces D1.
		 *
		 * Arm (iii), a prefix delete's successor after `void`, has no code path, so no row: the manager has no successor
		 * for a `void` move or delete. Its session move is a no-replace move (session-manager.ts:9584-9585), and its deletes
		 * are store calls that form no successor (session-manager.ts:9383, :14082). The IDX forms no successor for a store
		 * call (r6:377-379), and a new delete after `void` is a new intent with its own target set (r6:378).
		 */
		it("Same id after not sent versus a successor after void (r6 section 12), (i): a replacing move's first attempt captures the destination at D0 and fails as a key collision before its COMMIT; another store writes D1; the next attempt, under the same id, is refused and D1 stays", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const src = session(350);
			const dst = session(351);
			const seeded = await seed(db, src.file, src.id);
			await seed(db, dst.file, dst.id);
			const D1 = line("d1", "another store's destination");
			const plan: FailOnce = {
				match: journalWrite(src.file),
				armed: true,
				error: () => keyCollision(adapter),
				between: () => peerWrites(db, dst.file, D1),
				fired: 0,
				ranBetween: 0,
			};
			const { store, fault } = await faultedOn(db, adapter, [src.file, dst.file], client =>
				failingOnce(client, plan),
			);
			const from = fault.sent.length;
			const moved = await answerOf(store.rename(src.file, dst.file));
			if (plan.fired !== 1 || plan.ranBetween !== 1) {
				throw new Error(
					`UNKNOWN: the first attempt did not fail once with the peer's write before the next (failed ${plan.fired}, peer ${plan.ranBetween}, ${moved.answer})`,
				);
			}
			expect({
				answer: moved.error === undefined ? "committed" : moved.answer,
				requestIds: requestIds(fault, from).length,
				src: (await db.row(src.file))?.content === seeded,
				dst: (await db.row(dst.file))?.content === D1,
			}).toEqual({
				answer: SessionWriteConflictError.name,
				requestIds: 1,
				src: true,
				dst: true,
			});
		}, 60_000);

		it("Same id after not sent versus a successor after void (r6 section 12), (ii): the owner pins the destination at D0; its replacing move is rolled back, its answer lost, and settles void; another store writes D1; the owner's new move of the same intent is refused by the pin and D1 stays; after the owner adopts a read, the rebuilt move replaces D1", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const src = session(352);
			const dst = session(353);
			const seeded = await seed(db, src.file, src.id);
			await seed(db, dst.file, dst.id);
			const { store, fault } = await faultedOn(db, adapter, [src.file, dst.file]);
			const owner = {};
			// The owner's adoption of a read of the destination: its pin of the destination names that revision.
			const adopt = async (): Promise<void> => {
				const revision = await store.readStoredRevision!(dst.file);
				if (revision === "absent") throw new Error("UNKNOWN: the destination has no row to pin");
				store.pinRevision!(dst.file, revision, owner);
			};
			await adopt();
			fault.armed = true;
			fault.rollBack = true;
			const first = await answerOf(store.rename(src.file, dst.file, { pinOwner: owner }));
			if (fault.lost !== 1 || first.answer !== SessionWriteVoidError.name) {
				throw new Error(
					`UNKNOWN: the move did not settle void after a lost answer (lost ${fault.lost}, ${first.answer})`,
				);
			}
			const D1 = line("d1", "another store's destination");
			await peerWrites(db, dst.file, D1);
			const successor = await answerOf(store.rename(src.file, dst.file, { pinOwner: owner }));
			const afterSuccessor = {
				src: (await db.row(src.file))?.content === seeded,
				dst: (await db.row(dst.file))?.content === D1,
			};
			await adopt();
			const rebuilt = await answerOf(store.rename(src.file, dst.file, { pinOwner: owner }));
			expect({
				successor: successor.error === undefined ? "committed" : successor.answer,
				afterSuccessor,
				rebuilt: rebuilt.answer,
				src: (await db.row(src.file)) === undefined ? "gone" : "there",
				dst: (await db.row(dst.file))?.content === seeded,
			}).toEqual({
				successor: SessionWriteConflictError.name,
				afterSuccessor: { src: true, dst: true },
				rebuilt: "written",
				src: "gone",
				dst: true,
			});
		}, 60_000);

		/**
		 * Both move slots (r6 section 12; section 7: a move freezes the tokens of the source's and the destination's slots,
		 * the destination's also when its slot is empty, and each pin update applies only while its slot's token is the
		 * one the request froze). The owner pins the source (and, in the first arm, the destination) and moves with
		 * `pinOwner`. Before admission (its journal statement held) a restore replaces only the destination's slot, with no
		 * SQL change: the move rolls back as a pinned refusal and the restored pin stays. After admission (at its
		 * `COMMIT`): the move commits, the restored destination pin stays, and the source's pin update applies.
		 */
		for (const arm of SLOT_ARMS) {
			it(`Both move slots (r6 section 12), ${arm}: a restore of ${arm === "empty destination slot" ? "a pin into the empty destination slot" : "only the destination pin"} ${arm === "after admission" ? "after the move's admission: the move commits, the restored destination pin stays and the source's pin is dropped" : "before the move's admission: the move is a pinned refusal, SQL unchanged, and the restored pin stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const n = 360 + SLOT_ARMS.indexOf(arm) * 2;
				const src = session(n);
				const dst = session(n + 1);
				const seeded = await seed(db, src.file, src.id);
				const D0 = await seed(db, dst.file, dst.id);
				const hook: { run?: () => void } = {};
				const { store, fault } = await faultedOn(db, adapter, [src.file, dst.file], client =>
					atCommit(client, journalWrite(src.file), hook),
				);
				const owner = {};
				const revisionOf = async (file: string) => {
					const revision = await store.readStoredRevision!(file);
					if (revision === "absent") throw new Error(`UNKNOWN: ${file} has no row to pin`);
					return revision;
				};
				store.pinRevision!(src.file, await revisionOf(src.file), owner);
				const dstRevision = await revisionOf(dst.file);
				if (arm !== "empty destination slot") store.pinRevision!(dst.file, dstRevision, owner);
				// The restore: the destination slot takes the pin of D0 again (a snapshot's), from outside the owner's
				// write path, so its token is replaced; no statement is sent.
				let restored: object | undefined;
				const restore = (): void => {
					store.pinRevision!(dst.file, dstRevision, owner);
					restored = store.pinToken!(dst.file, owner);
				};
				if (arm === "after admission") hook.run = restore;
				else {
					fault.holdWrite = async () => {
						restore();
					};
				}
				const moved = await answerOf(store.rename(src.file, dst.file, { pinOwner: owner }));
				if (!restored) throw new Error(`UNKNOWN: the restore did not run (${moved.answer})`);
				const pin = store.pinnedRevision!(dst.file, owner);
				expect({
					answer: moved.error === undefined ? moved.answer : errorName(moved.error),
					pinned: moved.error instanceof SessionWriteConflictError ? moved.error.pinned === true : "no refusal",
					restoredPinStays: store.pinToken!(dst.file, owner) === restored && pin?.tag === dstRevision.tag,
					sourcePin: store.holdsPin!(src.file, owner),
					src: (await db.row(src.file))?.content === seeded ? "kept" : "moved",
					dst: (await db.row(dst.file))?.content === D0 ? "D0" : "moved",
				}).toEqual(
					arm === "after admission"
						? {
								answer: "written",
								pinned: "no refusal",
								restoredPinStays: true,
								sourcePin: false,
								src: "moved",
								dst: "moved",
							}
						: {
								answer: SessionWriteConflictError.name,
								pinned: true,
								restoredPinStays: true,
								sourcePin: true,
								src: "kept",
								dst: "D0",
							},
				);
			}, 60_000);
		}

		/**
		 * Read fence (r6 section 12; section 5: a read takes a ticket as it starts, and installs its observation of a key
		 * only if it started after the key's last change and after the last read installed there). Arms (i), (iii) and
		 * (iv) hold a read of this store after it ran. SQLite runs them not: every statement of the stores of one file in
		 * this process goes through one queue (sql-session-storage.ts `#exclusive`, `sqliteQueue`), so a read held there
		 * holds every other statement of this store behind it, and no write or second read of it can run meanwhile.
		 */
		it.skipIf(adapter === "sqlite")(
			"Read fence (r6 section 12), (i) held refresh: a refresh reads size n and is held; an append commits and its answer is lost (n + 1, settled done, the path marked); the held refresh returns: the path stays unconfirmed",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(370);
				const seeded = await seed(db, s.file, s.id);
				const held: HeldRead = {
					match: indexReadOf(s.file),
					armed: false,
					reached: Promise.withResolvers(),
					release: Promise.withResolvers(),
				};
				const { store, fault } = await faultedOn(db, adapter, [s.file], client => holdingRead(client, held));
				held.armed = true;
				const refreshing = store.refresh({ paths: [s.file] });
				const read = sizesRead(await held.reached.promise);
				fault.armed = true;
				const X = line("x370", "the append whose answer is lost");
				const writer = store.openWriter(s.file);
				const appended = await answerOf(writer.append(X));
				held.release.resolve();
				await refreshing;
				if (fault.lost !== 1) throw new Error(`UNKNOWN: the append's answer was not lost (${appended.answer})`);
				expect({ read, appended: appended.answer, stat: statOf(store, s.file) }).toEqual({
					read: [Buffer.byteLength(seeded)],
					appended: "replayed",
					stat: SessionIndexUnconfirmedError.name,
				});
				await writer.close();
			},
			60_000,
		);

		it("Read fence (r6 section 12), (ii) isolated post-settle reconcile: an append's answer is lost and its settle answers done (the path marked); one reconcile started after the mark confirms n + 1", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(372);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faultedOn(db, adapter, [s.file]);
			fault.armed = true;
			const X = line("x372", "the append whose answer is lost");
			const writer = store.openWriter(s.file);
			const appended = await answerOf(writer.append(X));
			if (fault.lost !== 1) throw new Error(`UNKNOWN: the append's answer was not lost (${appended.answer})`);
			const marked = statOf(store, s.file);
			await store.reconcile!([s.file]);
			expect({ appended: appended.answer, marked, stat: statOf(store, s.file) }).toEqual({
				appended: "replayed",
				marked: SessionIndexUnconfirmedError.name,
				stat: Buffer.byteLength(seeded) + Buffer.byteLength(X),
			});
			await writer.close();
		}, 60_000);

		it.skipIf(adapter === "sqlite")(
			"Read fence (r6 section 12), (iii) reversed completion: read R1 reads n and is held; another store appends; read R2 starts later, reads n + 1 and is installed; R1 returns: n + 1 stays",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(374);
				const seeded = await seed(db, s.file, s.id);
				const held: HeldRead = {
					match: indexReadOf(s.file),
					armed: false,
					reached: Promise.withResolvers(),
					release: Promise.withResolvers(),
				};
				const { store } = await faultedOn(db, adapter, [s.file], client => holdingRead(client, held));
				held.armed = true;
				const first = store.refresh({ paths: [s.file] });
				const read = sizesRead(await held.reached.promise);
				const M = line("m374", "another store's line");
				await peerAppends(db, s.file, M);
				await store.refresh({ paths: [s.file] });
				const second = statOf(store, s.file);
				held.release.resolve();
				await first;
				const n = Buffer.byteLength(seeded);
				expect({ read, second, stat: statOf(store, s.file) }).toEqual({
					read: [n],
					second: n + Buffer.byteLength(M),
					stat: n + Buffer.byteLength(M),
				});
			},
			60_000,
		);

		it.skipIf(adapter === "sqlite")(
			"Read fence (r6 section 12), (iv) absence: a held read finds a key absent; a move whose answer is lost (settled done) creates it; the held read returns: the key stays unconfirmed for exists and statSync",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const src = session(376);
				const dst = session(377);
				await seed(db, src.file, src.id);
				const held: HeldRead = {
					match: indexReadOf(dst.file),
					armed: false,
					reached: Promise.withResolvers(),
					release: Promise.withResolvers(),
				};
				const { store, fault } = await faultedOn(db, adapter, [src.file, dst.file], client =>
					holdingRead(client, held),
				);
				held.armed = true;
				const refreshing = store.refresh({ paths: [dst.file] });
				const read = sizesRead(await held.reached.promise);
				fault.armed = true;
				const moved = await answerOf(store.rename(src.file, dst.file));
				held.release.resolve();
				await refreshing;
				if (fault.lost !== 1) throw new Error(`UNKNOWN: the move's answer was not lost (${moved.answer})`);
				expect({
					read,
					moved: moved.answer,
					exists: await store.exists(dst.file).then(String, errorName),
					stat: statOf(store, dst.file),
				}).toEqual({
					read: [],
					moved: "replayed",
					exists: SessionIndexUnconfirmedError.name,
					stat: SessionIndexUnconfirmedError.name,
				});
			},
			60_000,
		);
	});
}
