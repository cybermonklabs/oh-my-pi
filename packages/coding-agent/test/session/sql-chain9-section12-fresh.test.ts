/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) section 12 rows from the fresh design review and the r4 reviews,
 * through the real store: each row on SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where the MySQL URL names one)
 * unless it names fewer, and then a comment says why. The fault fixture (`sql-lost-reply-fault.ts`) loses a
 * `COMMIT`'s answer after it ran (on SQLite too: `sqliteAfterCommit`), sends `ROLLBACK` in its place (`rollBack`), and
 * blocks, holds or loses a settle. A row whose setup did not reach the state it needs throws an error that starts with
 * "UNKNOWN:", which is never a pass.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import * as journalRevision from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { deletePathsDigest } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionIndexUnconfirmedError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	type SessionDeleteOutcome,
	type SessionStorage,
	SessionWriteConflictError,
	type SessionWriteAnswer,
	type SessionWriteHandle,
	SessionWriteHandleMismatchError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageOptions,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type ReservedSQL, SQL } from "bun";
import {
	type Answer,
	answerOf,
	count,
	indexSize,
	journalWrite,
	journalWrites,
	line,
	receipts,
	requestIds,
	seed,
	session,
	settledYet,
} from "./sql-chain9-fixture";
import { type LostReply, lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript, until, userTurn } from "./sql-session-lease-fixture";

/**
 * A store of `db` whose client carries a lost-reply fault on the journal writes of any of `files`; `inner` wraps the
 * client under the fault's recorder, so the recorder sees every statement the store sends. `poolMax` widens the store's
 * pool for a row that holds connections of it for its own purpose (held reads); `dsn` reaches the database another
 * way (a pool in front of it).
 */
async function faultedOn(
	db: LeaseDb,
	adapter: SqlSessionStorageAdapter,
	files: readonly string[],
	inner?: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
	poolMax?: number,
	dsn?: string,
) {
	const matches = files.map(file => journalWrite(file));
	const fault = lostReplyFault(adapter, (query, values) => matches.some(match => match(query, values)), {
		sqliteAfterCommit: true,
	});
	const store = await db.open({
		claims: false,
		wrap: client => lostReplyClient(inner ? inner(client) : client, adapter, fault),
		...(poolMax ? { poolMax } : {}),
		...(dsn ? { dsn } : {}),
	});
	return { store, fault };
}

/**
 * A peer store of `db`, as a store in another process is: on SQLite its client hides the file's name, so the store
 * gets a call queue of its own (sql-session-storage.ts `sqliteQueue`) and can write while this process's queue for
 * the file waits on it (between two attempts of another store's request, when no transaction is open).
 */
function apartPeer(db: LeaseDb, options?: Pick<SqlSessionStorageOptions, "maxBlobBytes">): Promise<SqlSessionStorage> {
	return db.open({
		...options,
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

/** The arms of the row "Large delete result". */
const LARGE_ARMS = ["300 paths", "encoding", "digest", "count control"] as const;

/**
 * How many unrelated writes the owner's store commits while a request waits for its settle (row "An active owner
 * outlives the old expiry"): more than any expiry by count would keep a request for.
 */
const UNRELATED_WRITES = 64;

/** The late-attempt arms of the row "Retention across stores and after a lost settle". */
const LATE_ARMS = [
	"owner closes, done",
	"owner closes, void",
	"behind PgBouncer",
	"connection ended by the server",
] as const;

/**
 * A PgBouncer entry of the PostgreSQL test database, in transaction mode with four server connections (the harness's
 * PgBouncer run sets it).
 */
const POOL4_URL = process.env.OMP_TEST_SQL_POSTGRES_POOL4_URL;

/**
 * `client`, in which the first transaction that runs a statement `match` accepts while `plan.armed` has its `COMMIT`
 * run, and then the server ends that connection (`end`, given the connection's id, read before the `COMMIT`): the
 * store gets the error of a closed connection in place of the `COMMIT`'s answer.
 */
function endedAtCommit(
	client: SqlSessionStorageClient,
	adapter: SqlSessionStorageAdapter,
	match: (query: string, values: readonly unknown[]) => boolean,
	plan: { armed: boolean },
	end: (pid: number) => Promise<void>,
): SqlSessionStorageClient {
	let wrote = false;
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: async (query, values) => {
			if (plan.armed && match(query, values ?? [])) wrote = true;
			else if (wrote && /^\s*COMMIT\b/i.test(query)) {
				wrote = false;
				plan.armed = false;
				const [row] = await executor.unsafe(
					adapter === "postgres" ? "SELECT pg_backend_pid() AS pid" : "SELECT CONNECTION_ID() AS pid",
				);
				const pid = Number((row as { pid?: unknown } | undefined)?.pid);
				await executor.unsafe(query, values);
				await end(pid);
				throw Object.assign(new Error("the server ended the connection after its COMMIT (injected by the row)"), {
					code: adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED",
				});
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

/** What {@link zeroRowTitle} does to the title `UPDATE`, and what it saw. */
interface ZeroRowTitle {
	/** Answer the title `UPDATE` with 0 affected rows, as the server would for a row it did not match, and send nothing. */
	readonly inject: boolean;
	/** Title updates answered so. */
	injected: number;
	/** The affected rows the server answered for a title `UPDATE` it got. */
	affected?: number;
	/** Each statement the store sent after a title `UPDATE`, in that transaction. */
	readonly after: string[];
}

/** `client`, whose title `UPDATE` (sql-session-storage.ts `updateTitle`) goes as `hook` says, on every path. */
function zeroRowTitle(client: SqlSessionStorageClient, hook: ZeroRowTitle): SqlSessionStorageClient {
	const update = /^\s*UPDATE \S+ SET title = /;
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let seen = false;
		return {
			unsafe: async (query, values) => {
				if (seen) {
					hook.after.push(query);
					if (/^\s*(?:COMMIT|ROLLBACK)\b/i.test(query)) seen = false;
				}
				if (!update.test(query)) return executor.unsafe(query, values);
				seen = true;
				if (hook.inject) {
					hook.injected++;
					return Object.assign([], { affectedRows: 0 }) as SqlSessionStorageResult;
				}
				const result = await executor.unsafe(query, values);
				hook.affected = result.affectedRows;
				return result;
			},
		};
	};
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

/** `client`, which refuses every call while `outage.down`, as a server that cannot be reached does. */
function refusing(client: SqlSessionStorageClient, outage: { down: boolean }): SqlSessionStorageClient {
	const refuse = (): void => {
		if (!outage.down) return;
		throw Object.assign(new Error("Failed to connect (injected by the row)"), {
			name: "PostgresError",
			code: "ERR_POSTGRES_CONNECTION_REFUSED",
		});
	};
	const on = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			refuse();
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: on(client).unsafe,
		transaction: callback => {
			refuse();
			return client.transaction(transaction => callback(on(transaction)));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve && {
			reserve: async () => {
				refuse();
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

/**
 * The next read of `file`'s stored transcript through `store` (`readChunks`, which a manager's reads of its row go
 * through), held at its end: every part is read, then the read waits for `release` before it ends.
 */
function heldTranscriptRead(store: SessionStorage, file: string) {
	const readChunks = store.readChunks?.bind(store) as
		| ((path: string, fromByte?: number, view?: "stored", maxBytes?: number) => AsyncIterable<SessionStorageChunk>)
		| undefined;
	if (!readChunks) throw new Error("UNKNOWN: the store reads no stored transcript in parts");
	const hold = { armed: true, reached: false, release: Promise.withResolvers<void>() };
	async function* held(path: string, fromByte?: number, view?: "stored", maxBytes?: number) {
		yield* readChunks!(path, fromByte, view, maxBytes);
		if (!hold.armed || path !== file) return;
		hold.armed = false;
		hold.reached = true;
		await hold.release.promise;
	}
	// The store's `readChunks` is a read-only field: the row replaces it on this store object only.
	Object.defineProperty(store, "readChunks", { value: held, configurable: true });
	return hold;
}

/** A call's answer as `answerOf` reads it: a delete answers its journal outcome with its handle, as a write does. */
async function asWriteAnswer(
	pending: Promise<void | SessionDeleteOutcome | SessionWriteAnswer>,
): Promise<void | SessionWriteAnswer> {
	const answered = await pending;
	return answered && "journal" in answered ? { ...answered.journal, handle: answered.handle } : answered;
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
					const first = await answerOf(asWriteAnswer(call()));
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
					const retry = await answerOf(asWriteAnswer(retried));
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
					const answered = await answerOf(asWriteAnswer(call()));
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

		/**
		 * Large delete result (r6 section 12; section 3: a delete's receipt stores the count and the digest of the paths
		 * it removed, never the paths, so its size is fixed; a replay gives `paths` from the request's frozen set only
		 * when the count and the digest match it, and a mismatch is a store fault, answered unknown). A prefix delete
		 * commits and its answer is lost.
		 * - 300 paths: the session path and 299 artifacts under its stem, each path 241 bytes (72,300 bytes, more than
		 *   64 KiB); the settle answers `done`: the answer lists all 300, and the receipt's result is under 200 bytes.
		 * - encoding: the set holds a path with a newline and a path with non-ASCII characters; the digest the attempt
		 *   wrote is the digest of the paths the replay returns, which come back through the driver as they went in.
		 * - digest: the settle is blocked, so the call answers unknown with its handle. The request's frozen set is the
		 *   store's own and out of a test's reach, so the receipt is changed in its place: its digest becomes the digest
		 *   of the set with one path replaced by another, the count unchanged. The replay compares the two the same way
		 *   (section 3), so this is the same mismatch. The retry with the handle answers unknown, a store fault, with no
		 *   paths.
		 * - count control: the receipt names the set with one path dropped (count and digest): the same store fault.
		 */
		for (const arm of LARGE_ARMS) {
			it(`Large delete result (r6 section 12), ${arm}: a prefix delete commits and its answer is lost; ${arm === "300 paths" ? "the settle answers done: all 300 paths of 241 bytes come back, and the receipt's result is under 200 bytes" : arm === "encoding" ? "a path with a newline and a path with non-ASCII characters come back as they went in, under the digest the attempt wrote" : arm === "digest" ? "the receipt's digest names another set of the same count: the retry with the handle is a store fault, unknown, with no paths" : "the receipt names one path fewer: the same store fault"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(390 + LARGE_ARMS.indexOf(arm));
				// The session path at 241 bytes: its directory name grows by 151 bytes, so its stem is 235 bytes and each
				// artifact `<stem>/<5 bytes>` is 241 bytes too.
				const file =
					arm === "300 paths" ? s.file.replace("/--chain9--/", `/--chain9-${"l".repeat(151)}--/`) : s.file;
				const stem = file.slice(0, -".jsonl".length);
				const names =
					arm === "300 paths"
						? Array.from({ length: 299 }, (_, at) => `${String(at).padStart(3, "0")}.t`)
						: arm === "encoding"
							? ["line\nbreak.txt", "naïve-日本語.txt", "plain.txt"]
							: ["a.txt", "b.txt", "c.txt"];
				const artifacts = names.map(name => `${stem}/${name}`);
				const expected = [file, ...artifacts].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
				if (arm === "300 paths" && expected.some(at => Buffer.byteLength(at) !== 241)) {
					throw new Error("UNKNOWN: the large arm's paths are not 241 bytes each");
				}
				await seed(db, file, s.id);
				const seeder = await db.open({ claims: false });
				for (let at = 0; at < artifacts.length; at += 25) {
					await Promise.all(
						artifacts.slice(at, at + 25).map(artifact => seeder.writeText(artifact, "an artifact\n")),
					);
				}
				await seeder.drain();
				const { store, fault } = await faultedOn(db, adapter, [file]);
				const tampered = arm === "digest" || arm === "count control";
				const call = (retry?: SessionWriteHandle) =>
					store.deleteSessionWithArtifacts(file, retry ? { retry } : undefined).then(
						value => value,
						(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
					);
				fault.armed = true;
				fault.blockSettle = tampered;
				const from = fault.sent.length;
				const first = await call();
				fault.blockSettle = false;
				const [id] = requestIds(fault, from);
				if (id === undefined) throw new Error("UNKNOWN: no receipt statement named the delete's request");
				const stored = async () =>
					String(
						(await db.sql(`SELECT result FROM ${db.table}_reqs WHERE request_id = @1`, [id]))[0]?.result ?? "",
					);
				const wrote = await stored();
				let answered = first;
				if (tampered) {
					const handle = first instanceof SessionWriteOutcomeUnknownError ? first.handle : undefined;
					if (fault.lost !== 1 || !handle || !wrote) {
						throw new Error(
							`UNKNOWN: the delete did not end unknown with a handle and a receipt (lost ${fault.lost}, ${errorName(first)})`,
						);
					}
					const named = arm === "digest" ? [...expected.slice(1), `${stem}/another.txt`] : expected.slice(1);
					const result = JSON.parse(wrote) as { count: number; paths_sha256: string };
					result.count = named.length;
					result.paths_sha256 = deletePathsDigest(named);
					await db.sql(`UPDATE ${db.table}_reqs SET result = @1 WHERE request_id = @2`, [
						JSON.stringify(result),
						id,
					]);
					answered = await call(handle);
				}
				const journal =
					answered && typeof answered === "object" && "journal" in answered ? answered.journal : undefined;
				const receipt = wrote ? (JSON.parse(wrote) as { count?: number; paths_sha256?: string }) : undefined;
				const left = (await db.paths()).filter(at => at === file || at.startsWith(`${stem}/`));
				expect({
					lost: fault.lost,
					answer: journal ? journal.outcome : errorName(answered),
					storeFault:
						answered instanceof Error && answered.cause instanceof Error
							? answered.cause.message.includes("receipt store fault")
							: "no cause",
					paths: journal?.result?.paths ? [...journal.result.paths].sort() : "none",
					wrote: receipt
						? { count: receipt.count, digest: receipt.paths_sha256 === deletePathsDigest(expected) }
						: "none",
					resultUnder200Bytes: Buffer.byteLength(wrote) < 200,
					left: left.length,
				}).toEqual({
					lost: 1,
					answer: tampered ? SessionWriteOutcomeUnknownError.name : "replayed",
					storeFault: tampered ? true : "no cause",
					paths: tampered ? "none" : expected,
					wrote: { count: expected.length, digest: true },
					resultUnder200Bytes: true,
					left: 0,
				});
			}, 180_000);
		}

		/**
		 * Zero-row title update (r6 section 12; section 4, decision 7: an update that matched no row is the request's own
		 * answer, a known refusal, and no read of the row's title answers success in its place). MySQL and MariaDB only:
		 * the count of changed rows is theirs (PostgreSQL and SQLite answer the updated row, `RETURNING path`). Another
		 * store set the very title this call sets, its fields and its time, so a read of the row would find them. The
		 * client answers the title `UPDATE` with 0 affected rows without sending it; the row records each statement the
		 * store sends after it in its transaction. Control: the client sends the `UPDATE`.
		 */
		for (const arm of ["zero rows", "control"] as const) {
			it.skipIf(adapter !== "mysql")(
				`Zero-row title update (r6 section 12), ${arm}: the row already holds the requested title; ${arm === "zero rows" ? "the title UPDATE answers 0 rows without being sent: a known refusal, no done receipt, the row unchanged, and no read after the UPDATE" : "the title UPDATE goes to the server: one row, written"}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(arm === "zero rows" ? 380 : 381);
					await seed(db, s.file, s.id);
					const TITLE = {
						title: "the title another store set",
						source: "user",
						updatedAt: "2026-12-31T00:00:05.000Z",
					} as const;
					const peer = await db.open({ claims: false });
					await peer.updateSessionTitle(s.file, TITLE);
					await peer.drain();
					const hook: ZeroRowTitle = { inject: arm === "zero rows", injected: 0, after: [] };
					const store = await db.open({ claims: false, wrap: client => zeroRowTitle(client, hook) });
					await store.refresh({ paths: [s.file] });
					const rowOf = async () =>
						JSON.stringify((await db.sql(`SELECT * FROM ${db.table} WHERE path = @1`, [s.file]))[0] ?? "no row");
					const before = await rowOf();
					if ((await db.row(s.file))?.title !== TITLE.title) {
						throw new Error("UNKNOWN: the row does not hold the title another store set");
					}
					const receiptsBefore = await receipts(db);
					const answered = await answerOf(store.updateSessionTitle(s.file, TITLE));
					const receiptsAfter = await receipts(db);
					const doneAfter = [...receiptsAfter].filter(
						([key, state]) => state === "done" && !receiptsBefore.has(key),
					).length;
					const reads = hook.after.filter(query => /^\s*SELECT\b/i.test(query)).length;
					expect({
						injected: hook.injected,
						affected: hook.affected ?? "not sent",
						answer: errorName(answered.error ?? answered.answer),
						doneReceipts: doneAfter,
						rowUnchanged: (await rowOf()) === before,
						readsAfterUpdate: arm === "zero rows" ? reads : "control",
						title: (await db.row(s.file))?.title,
					}).toEqual({
						injected: arm === "zero rows" ? 1 : 0,
						affected: arm === "zero rows" ? "not sent" : 1,
						answer: arm === "zero rows" ? "Error ENOENT" : "written",
						doneReceipts: arm === "zero rows" ? 0 : 1,
						rowUnchanged: arm === "zero rows",
						readsAfterUpdate: arm === "zero rows" ? 0 : "control",
						title: TITLE.title,
					});
				},
				60_000,
			);
		}

		/**
		 * Same-bytes recovery against the pre-read token (r6 section 12; section 7: a pin that changed while a recovery
		 * read ran is newer than the read, and the read's revision never replaces it). Another store writes the owner's
		 * bytes again, so the tag moves and the bytes stay. The owner's recovery reads the row, and the read is held at its
		 * end, before `pinSameBytes`. While it is held, another store writes the same bytes once more, and the owner's pin
		 * takes that newer revision (a restore of the pin with the newer tag). The read returns: `pinSameBytes` answers
		 * false, and the newer tag stays in the pin. Control: no second write and no restore: `pinSameBytes` answers true,
		 * and the pin takes the read's revision. One arm per caller: the manager's recovery of its pinned refusal
		 * (`#sameBytesAgain`), and the held publication's check of the row it left (`#storedAsLeft`), whose close an
		 * outage refused.
		 */
		for (const caller of ["pinned refusal", "held publication"] as const) {
			for (const arm of ["restore", "control"] as const) {
				it(`Same-bytes recovery (r6 section 12), ${caller}, ${arm}: another store writes the owner's bytes again; the recovery read is held before pinSameBytes${arm === "restore" ? ", and the owner's pin takes a newer revision of the same bytes meanwhile: pinSameBytes answers false and the newer tag stays" : ": pinSameBytes answers true, and the pin takes the read's revision"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const outage = { down: false };
					const store = await db.open({ claims: false, wrap: client => refusing(client, outage) });
					const writer = await apartPeer(db);
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const file = db.dir.join(
						"sessions",
						"project",
						`same-bytes-${caller === "pinned refusal" ? "a" : "b"}-${arm}.jsonl`,
					);
					await writer.writeText(file, transcript(Bun.randomUUIDv7(), "the seed turn", cwd));
					await writer.drain();
					const owner = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					owner.appendMessage(userTurn("the owner's own turn"));
					await owner.flush();
					const heldTurn = "the owner's turn after another store wrote its bytes again";
					if (caller === "held publication") {
						// The close meets an outage: it is refused, and the owner holds its transcript.
						outage.down = true;
						owner.appendMessage(userTurn(heldTurn));
						await store.drain().catch(() => undefined);
						owner.seal({});
						await owner.close().catch(() => undefined);
						outage.down = false;
						if (!owner.holdsTranscript()) throw new Error("UNKNOWN: the close was not refused into a hold");
					}
					if (store.pinnedRevision?.(file, owner)?.stored === undefined) {
						throw new Error("UNKNOWN: the owner's pin knows no bytes, so pinSameBytes cannot answer");
					}
					const republish = async (): Promise<string> => {
						const current = (await db.row(file))!;
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, current.content);
						await writer.drain();
						const revision = await writer.readStoredRevision!(file);
						if (revision === "absent")
							throw new Error("UNKNOWN: another store's write of the same bytes left no row");
						return revision.tag;
					};
					const readTag = await republish();
					const answers: Array<{ answer: boolean | undefined; tag: string | undefined }> = [];
					const pinSameBytes = store.pinSameBytes!;
					store.pinSameBytes = (...args) => {
						const answer = pinSameBytes(...args);
						answers.push({ answer, tag: store.pinnedRevision?.(file, owner)?.tag });
						return answer;
					};
					const hold = heldTranscriptRead(store, file);
					let newerTag: string | undefined;
					const recovery =
						caller === "pinned refusal"
							? (() => {
									owner.appendMessage(userTurn(heldTurn));
									return owner.flush().then(
										() => "ok",
										(error: unknown) => errorName(error),
									);
								})()
							: (() => {
									// Another session's write lands through the store and starts the held send.
									const other = SessionManager.create(cwd, db.dir.join("sessions", "other"), store, {
										suppressBreadcrumb: true,
									});
									other.appendMessage(userTurn("another session's write, which lands"));
									return other.close().then(
										() => "ok",
										(error: unknown) => errorName(error),
									);
								})();
					await until(() => hold.reached, 30_000, { what: "the recovery's read" }).catch(() => {
						throw new Error("UNKNOWN: the recovery never read the row");
					});
					if (arm === "restore") {
						newerTag = await republish();
						const pin = store.pinnedRevision!(file, owner)!;
						store.pinRevision!(file, { ...pin, tag: newerTag }, owner);
					}
					hold.release.resolve();
					const finished = await recovery;
					await store.drain().catch(() => undefined);
					if (answers.length === 0) throw new Error(`UNKNOWN: pinSameBytes was never called (${finished})`);
					const row = await db.row(file);
					const at = owner.getSessionFile();
					expect({
						answer: answers[0]!.answer,
						tag: answers[0]!.tag === newerTag ? "newer" : answers[0]!.tag === readTag ? "the read's" : "other",
						turn: row?.content.includes(heldTurn) ? "in the row" : at !== file ? "in a sibling" : "nowhere",
					}).toEqual({
						answer: arm === "control",
						tag: arm === "restore" ? "newer" : "the read's",
						turn: arm === "restore" ? "in a sibling" : "in the row",
					});
				}, 120_000);
			}
		}

		/**
		 * Index with an absent key and queued work (r6 section 12; section 5: a key marked unconfirmed is confirmed only by
		 * a read that started after its mark, and a marked key with frames queued takes the read's observation under
		 * them). Arm 1: the store holds a source and a destination; a move's answer is lost and its settle is held; an
		 * append of the destination is queued behind it. A refresh starts and reads the source absent and the destination
		 * at the moved size, and is held. Another store recreates the source and replaces the destination (another
		 * size). The settle answers `done`, so both keys are marked; the queued append's reconcile of the destination
		 * reads and is held. A later refresh reads both keys: it installs the new source and the new destination under
		 * the append's frame. The first refresh returns: neither its stale absence nor its stale size is answered as
		 * confirmed. The append lands on the new destination. SQLite skips arm 1: all stores of one file in one process
		 * share one call queue, so a held read stops every other statement of the store (sql-session-storage.ts
		 * `#exclusive`).
		 * Arm 2: an append commits while its settle stays blocked: the path stays unconfirmed, never the size before the
		 * write; once the settle runs, a reconcile confirms the written size.
		 */
		it.skipIf(adapter === "sqlite")(
			"Index with an absent key and queued work (r6 section 12), arm 1: a move's settle is held with an append queued behind it; another store recreates the source and replaces the destination; a refresh started before the mark neither installs the stale absence nor the stale size, a refresh after it installs both keys under the append's frame, and the append lands on the new destination",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const src = session(400);
				const dst = session(401);
				await seed(db, src.file, src.id);
				await seed(db, dst.file, dst.id);
				const early: HeldRead = {
					match: indexReadOf(src.file),
					armed: false,
					reached: Promise.withResolvers(),
					release: Promise.withResolvers(),
				};
				const reconcile: HeldRead = {
					match: (query, values) => indexReadOf(dst.file)(query, values) && !values.includes(src.file),
					armed: false,
					reached: Promise.withResolvers(),
					release: Promise.withResolvers(),
				};
				// Two held reads each keep a connection, so the later refresh needs a third: the pool is widened to 4 (the
				// row is about the index, not the pool's width).
				const { store, fault } = await faultedOn(
					db,
					adapter,
					[src.file, dst.file],
					client => holdingRead(holdingRead(client, early), reconcile),
					4,
				);
				await store.refresh({ paths: [src.file, dst.file] });
				const settle = Promise.withResolvers<void>();
				let settling = false;
				fault.holdSettle = async () => {
					settling = true;
					await settle.promise;
				};
				// The move's first write waits until the append is queued behind it, so the append is the later request.
				const writing = Promise.withResolvers<void>();
				const queued = Promise.withResolvers<void>();
				fault.holdWrite = async () => {
					writing.resolve();
					await queued.promise;
				};
				fault.armed = true;
				const moving = answerOf(store.rename(src.file, dst.file));
				await writing.promise;
				const Y = line("y400", "the append queued behind the move");
				const writer = store.openWriter(dst.file);
				const appending = answerOf(writer.append(Y));
				queued.resolve();
				await until(() => settling, 30_000, { what: "the move's held settle" }).catch(() => {
					throw new Error(`UNKNOWN: the move's answer was not lost with its settle held (lost ${fault.lost})`);
				});
				early.armed = true;
				const earlyRefresh = store.refresh({ paths: [src.file, dst.file] });
				const earlyRows = await early.reached.promise;
				const S1 = line("s400", "another store's new source");
				const D1 = `${line("d401", "another store's new destination, another size")}${line("d401b", "and a second line")}`;
				await peerWrites(db, src.file, S1);
				await peerWrites(db, dst.file, D1);
				reconcile.armed = true;
				settle.resolve();
				await reconcile.reached.promise;
				await store.refresh({ paths: [src.file, dst.file] });
				const afterLater = { src: statOf(store, src.file), dst: statOf(store, dst.file) };
				early.release.resolve();
				await earlyRefresh;
				const afterEarly = { src: statOf(store, src.file), dst: statOf(store, dst.file) };
				reconcile.release.resolve();
				const moved = await moving;
				const appended = await appending;
				await writer.close().catch(() => undefined);
				const stored = Buffer.byteLength(D1) + Buffer.byteLength(Y);
				expect({
					early: sizesRead(earlyRows).length,
					moved: moved.answer,
					afterLater,
					afterEarly,
					appended: appended.answer,
					end: { src: statOf(store, src.file), dst: statOf(store, dst.file) },
					rows: {
						src: (await db.row(src.file))?.content === S1,
						dst: (await db.row(dst.file))?.content === D1 + Y,
					},
				}).toEqual({
					// The early read found the destination only: the source was gone.
					early: 1,
					moved: "replayed",
					afterLater: { src: Buffer.byteLength(S1), dst: stored },
					afterEarly: { src: Buffer.byteLength(S1), dst: stored },
					appended: "written",
					end: { src: Buffer.byteLength(S1), dst: stored },
					rows: { src: true, dst: true },
				});
			},
			60_000,
		);

		it("Index with an absent key and queued work (r6 section 12), arm 2: an append commits while its settle stays blocked: the path stays unconfirmed, never the size before the write, through a refresh; once the settle runs, a reconcile confirms the written size", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(402);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faultedOn(db, adapter, [s.file]);
			await store.refresh({ paths: [s.file] });
			const before = statOf(store, s.file);
			const X = line("x402", "the append whose settle stays blocked");
			fault.armed = true;
			fault.blockSettle = true;
			const appended = await answerOf(store.openWriter(s.file).append(X));
			if (fault.lost !== 1 || appended.answer !== SessionWriteOutcomeUnknownError.name) {
				throw new Error(`UNKNOWN: the append did not end unknown with its settle blocked (${appended.answer})`);
			}
			const blocked = statOf(store, s.file);
			await store.refresh({ paths: [s.file] });
			const afterRefresh = statOf(store, s.file);
			fault.blockSettle = false;
			await store.settleRequests!([s.file]);
			await store.reconcile!([s.file]);
			expect({ before, blocked, afterRefresh, settled: statOf(store, s.file) }).toEqual({
				before: Buffer.byteLength(seeded),
				blocked: SessionIndexUnconfirmedError.name,
				afterRefresh: SessionIndexUnconfirmedError.name,
				settled: Buffer.byteLength(seeded) + Buffer.byteLength(X),
			});
		}, 60_000);

		/**
		 * A batch is one request (r6 section 12; section 2: one append call is one request, its lines together; r6 section
		 * 13, 03:57Z: the backend's appendBatch is gone, so a batch is one append of several lines). The server rolls the
		 * attempt back and its answer is lost; the settle answers `void` for the batch as a whole. No statement carried X
		 * without Y, and every receipt statement named one request. Store arm: a new append of the same lines writes them
		 * once. Manager arm: X's own request is refused before its journal statement is sent, so X stays past the
		 * manager's frontier and Y's append carries both, one chunk [X, Y]; after its `void` the manager's next write forms
		 * a new request with them (section 8), and each is stored once.
		 */
		for (const via of ["store", "manager"] as const) {
			it(`A batch is one request (r6 section 12), ${via}: one append of two lines [X, Y] is rolled back with its answer lost; the settle answers void for the whole batch; no statement carried X without Y, under one request id; ${via === "store" ? "a new append of the lines" : "the manager's new request after void"} stores each once`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const X = `the batch's first line (${via})`;
				const Y = `the batch's second line (${via})`;
				const Z = "the manager's next entry";
				let file: string;
				let store: SessionStorage;
				let fault: LostReply;
				let owner: SessionManager | undefined;
				if (via === "store") {
					const s = session(410);
					file = s.file;
					await seed(db, file, s.id);
					({ store, fault } = await faultedOn(db, adapter, [file]));
				} else {
					({ store, fault } = await faultedOn(db, adapter, []));
					owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, { suppressBreadcrumb: true });
					owner.appendMessage(userTurn("the owner's first turn"));
					await owner.ensureOnDisk();
					await owner.flush();
					file = owner.getSessionFile()!;
					fault.match = journalWrite(file);
				}
				let first = "not asked";
				if (owner) {
					// The manager's backlog path: X's own request is refused before its journal statement is sent (it
					// cannot commit), so X stays past the frontier and the next entry's append carries both, one request.
					// Y is appended only after the manager took X's refusal: an append queued behind X's pending request
					// fails with it, unsent.
					if (owner.hasPersistenceFailure()) throw new Error("UNKNOWN: the owner held a failure before X");
					const refused = Promise.withResolvers<void>();
					fault.holdWrite = async () => {
						refused.resolve();
						throw new Error("X's journal statement is refused before it is sent");
					};
					owner.appendMessage(userTurn(X));
					await refused.promise;
					await until(() => owner.hasPersistenceFailure(), 30_000, {
						what: "the owner's note of X's refusal",
					}).catch(() => {
						throw new Error("UNKNOWN: the owner did not take X's refusal");
					});
				}
				const lostBefore = fault.lost;
				fault.armed = true;
				fault.rollBack = true;
				const from = fault.sent.length;
				if (owner) owner.appendMessage(userTurn(Y));
				else first = (await answerOf(store.openWriter(file).append(line("x410", X) + line("y410", Y)))).answer;
				await until(() => fault.lost === lostBefore + 1, 30_000, { what: "the batch's lost answer" }).catch(() => {
					throw new Error(`UNKNOWN: the batch's answer was not lost (${first})`);
				});
				const carriers = (texts: readonly unknown[]) =>
					texts.filter((value): value is string => typeof value === "string").join("\n");
				// The batch's statements that carry either line's text (a multi-statement engine sends others too).
				const voidWrites = fault.sent
					.slice(from)
					.filter(({ query, values }) => journalWrite(file)(query, values))
					.map(({ values }) => carriers(values))
					.map(text => (text.includes(X) ? "X" : "") + (text.includes(Y) ? "Y" : ""))
					.filter(Boolean);
				const voidIds = requestIds(fault, from);
				const again = fault.sent.length;
				// After the void the manager still holds X and Y past its frontier; its next write forms the new requests.
				if (owner) owner.appendMessage(userTurn(Z));
				const flushed = owner
					? await owner.flush().then(
							() => "ok",
							(error: unknown) => errorName(error),
						)
					: (await answerOf(store.openWriter(file).append(line("x410", X) + line("y410", Y)))).answer;
				const newIds = requestIds(fault, again).filter(id => !voidIds.includes(id));
				const row = await db.row(file);
				await owner?.close().catch(() => undefined);
				expect({
					first,
					voidWrites,
					voidIds: voidIds.length,
					flushed,
					newRequest: newIds.length > 0,
					stored: [row?.content.split(X).length, row?.content.split(Y).length].map(parts => (parts ?? 1) - 1),
				}).toEqual({
					first: via === "store" ? SessionWriteVoidError.name : "not asked",
					voidWrites: voidWrites.length > 0 ? voidWrites.map(() => "XY") : ["XY"],
					voidIds: 1,
					flushed: via === "store" ? "written" : "ok",
					newRequest: true,
					stored: [1, 1],
				});
			}, 60_000);
		}

		/**
		 * Handles, terminal promise (r6 section 12; section 2: a handle's `outcome` settles once its request is conclusive,
		 * never on an `unknown`; section 8: the next write of the path settles the request by its id). Store arm:
		 * `appendSync` returns its handle; the attempt's answer is lost and the immediate settle cannot run: the writer's
		 * flush rejects unknown, and `handle.outcome` stays pending. The next append of the path settles the id `done`:
		 * `handle.outcome` resolves `replayed`. Then, with the receipt released and deleted by later writes, the same
		 * handle answers its cached outcome with no SQL, and the handle with other bytes is a mismatch with no SQL.
		 * Manager arm: the manager's append of an entry answers unknown with its handle; its frontier neither moves back nor
		 * forward while `handle.outcome` is pending (`holdsUnsavedChange()` reads the frontier: false); the next entry's
		 * write settles the id `done`, and each entry is stored once.
		 */
		it("Handles (r6 section 12), terminal promise, store: appendSync returns its handle; the answer is lost and the settle cannot run: flush rejects unknown and handle.outcome stays pending; the next append settles it done and handle.outcome resolves replayed; after the receipt is deleted the handle answers its cached outcome with no SQL, and with other bytes is a mismatch with no SQL", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(420);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faultedOn(db, adapter, [s.file]);
			const writer = store.openWriter(s.file);
			const X = line("x420", "the appendSync whose answer is lost");
			fault.armed = true;
			fault.blockSettle = true;
			const handle = writer.appendSync!(X);
			if (!handle) throw new Error("UNKNOWN: appendSync returned no handle");
			const flushed = await answerOf(writer.flush());
			if (fault.lost !== 1) throw new Error(`UNKNOWN: the append's answer was not lost (${flushed.answer})`);
			const whileUnknown = await settledYet(handle.outcome);
			fault.blockSettle = false;
			const next = await answerOf(writer.append(line("y420", "the next append, which settles the first")));
			const outcome = await answerOf(handle.outcome);
			// Two more writes: the released receipt is deleted inside the next journal write (section 4b).
			await answerOf(writer.append(line("z420", "a later append")));
			await answerOf(writer.append(line("w420", "another later append")));
			const from = fault.sent.length;
			const cached = await answerOf(writer.append(X, { retry: handle }));
			const cachedSql = fault.sent.length - from;
			const mismatch = await answerOf(writer.append(line("v420", "other bytes"), { retry: handle }));
			const mismatchSql = fault.sent.length - from - cachedSql;
			await writer.close().catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				flushed: flushed.answer,
				whileUnknown,
				next: next.answer,
				outcome: outcome.answer,
				cached: cached.answer,
				cachedSql,
				mismatch: mismatch.answer,
				mismatchSql,
				storedX: row?.content.split(X).length,
				otherBytes: row?.content.includes("other bytes"),
				startsWithSeed: row?.content.startsWith(seeded),
			}).toEqual({
				flushed: SessionWriteOutcomeUnknownError.name,
				whileUnknown: "pending",
				next: "written",
				outcome: "replayed",
				cached: "replayed",
				cachedSql: 0,
				mismatch: SessionWriteHandleMismatchError.name,
				mismatchSql: 0,
				storedX: 2,
				otherBytes: false,
				startsWithSeed: true,
			});
		}, 60_000);

		it("Handles (r6 section 12), terminal promise, manager: an entry's append answers unknown with its handle and its settle cannot run; the frontier stays over the entry while unknown (nothing unsaved); the next entry's write settles it done; the flush ends with nothing unsaved, and each entry is stored once", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const { store, fault } = await faultedOn(db, adapter, []);
			const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, { suppressBreadcrumb: true });
			owner.appendMessage(userTurn("the owner's first turn"));
			await owner.ensureOnDisk();
			await owner.flush();
			const file = owner.getSessionFile()!;
			fault.match = journalWrite(file);
			const X = "the entry whose answer is lost";
			const Y = "the next entry, whose write settles the first";
			fault.armed = true;
			fault.blockSettle = true;
			owner.appendMessage(userTurn(X));
			await until(() => fault.lost === 1 && fault.blocked > 0, 30_000, { what: "the entry's lost answer" }).catch(
				() => {
					throw new Error(`UNKNOWN: the entry's answer was not lost with its settle blocked (lost ${fault.lost})`);
				},
			);
			// The frontier neither moves nor rewinds while the outcome is unknown: every entry stays handed to storage.
			const whileUnknown = owner.holdsUnsavedChange();
			fault.blockSettle = false;
			owner.appendMessage(userTurn(Y));
			const flushed = await owner.flush().then(
				() => "ok",
				(error: unknown) => errorName(error),
			);
			const row = await db.row(file);
			const afterFlush = owner.holdsUnsavedChange();
			await owner.close().catch(() => undefined);
			expect({
				whileUnknown,
				flushed,
				afterFlush,
				stored: [row?.content.split(X).length, row?.content.split(Y).length].map(parts => (parts ?? 1) - 1),
			}).toEqual({
				whileUnknown: false,
				flushed: "ok",
				afterFlush: false,
				stored: [1, 1],
			});
		}, 60_000);

		/**
		 * An active owner outlives the old expiry (r6 section 12; section 4b, decision 1: no generation expiry for an
		 * unresolved write; section 8: the quarantine ends only on a conclusive outcome, nothing expires it). A live
		 * manager's entry X is sent; its answer is lost (`void` arm: the server rolled it back; `done` arm: it committed),
		 * and its settle cannot run. The next entry Z waits: its request cannot go before X's settle, so it is refused
		 * before it is sent (r6 section 13, U3). Then the owner's store commits many unrelated writes, and service comes
		 * back; the owner's next entry W is the next write of the path, which settles X (section 2). `void`: the manager
		 * forms one successor and X lands once; `done`: no successor, X is stored once. Either way Z, never sent across
		 * those writes, lands once.
		 */
		for (const arm of ["void", "done"] as const) {
			it(`An active owner outlives the old expiry (r6 section 12), ${arm}: a live manager's entry X loses its answer ${arm === "void" ? "after a rollback" : "after its commit"} and its settle cannot run; the next entry waits; the owner's store commits ${UNRELATED_WRITES} unrelated writes; service comes back and the owner writes again: X, the waiting entry and the new one are each stored once`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { store, fault } = await faultedOn(db, adapter, []);
				const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, {
					suppressBreadcrumb: true,
				});
				owner.appendMessage(userTurn("the owner's first turn"));
				await owner.ensureOnDisk();
				await owner.flush();
				const file = owner.getSessionFile()!;
				fault.match = journalWrite(file);
				const X = `the entry whose answer is lost (${arm})`;
				const Z = `the entry that waits behind it (${arm})`;
				const W = `the entry written after service came back (${arm})`;
				fault.armed = true;
				fault.rollBack = arm === "void";
				fault.blockSettle = true;
				owner.appendMessage(userTurn(X));
				await until(() => fault.lost === 1 && fault.blocked > 0, 30_000, { what: "X's lost answer" }).catch(() => {
					throw new Error(`UNKNOWN: X's answer was not lost with its settle blocked (lost ${fault.lost})`);
				});
				owner.appendMessage(userTurn(Z));
				const blockedBefore = fault.blocked;
				await until(() => fault.blocked > blockedBefore, 30_000, { what: "Z's settle-first" }).catch(() => {
					throw new Error("UNKNOWN: Z's request did not wait on X's settle");
				});
				const zSentEarly = fault.sent.some(({ values }) =>
					values.some(value => typeof value === "string" && value.includes(Z)),
				);
				for (let n = 0; n < UNRELATED_WRITES; n++) {
					const other = session(500 + n);
					await store.writeText(other.file, transcript(other.id, `unrelated write ${n}`, db.dir.path()));
				}
				fault.blockSettle = false;
				// The next write of the path settles X (r6 section 2: a settle runs by a retry or the next write of the path).
				owner.appendMessage(userTurn(W));
				// A flush reports X while it is undecided (as a drain does); a later one ends once the entries are stored.
				const flushes: string[] = [];
				await until(
					async () => {
						flushes.push(
							await owner.flush().then(
								() => "ok",
								(error: unknown) => errorName(error),
							),
						);
						return flushes.at(-1) === "ok";
					},
					30_000,
					{ what: "the owner's flush after service came back" },
				).catch(() => undefined);
				const row = await db.row(file);
				await owner.close().catch(() => undefined);
				expect({
					zSentEarly,
					flushed: flushes.at(-1),
					stored: [X, Z, W].map(text => (row?.content.split(text).length ?? 1) - 1),
				}).toEqual({ zSentEarly: false, flushed: "ok", stored: [1, 1, 1] });
			}, 120_000);
		}

		/**
		 * Retention across stores and after a lost settle (r6 section 12; section 4b: a receipt is deleted only when its
		 * owner released it and every attempt and settle of its id got a terminal answer on its own connection; no store
		 * deletes a receipt it does not own; nothing expires one). Two stores share a table. Store A's append X commits,
		 * its answer is lost and its settle cannot run; A writes other paths; store B writes on the same table, each of
		 * its released receipts going in its next write. Arm "B reopened": B is closed and opened again with another
		 * configuration (another blob bound; on MySQL and MariaDB a raised `max_allowed_packet`) between X's attempt and its
		 * settle. Then A settles: `done`, X stored once, and X's receipt stayed through all of it.
		 */
		for (const arm of ["two stores", "B reopened"] as const) {
			it(`Retention across stores and after a lost settle (r6 section 12), ${arm}: store A's append X commits, its answer is lost and its settle cannot run; A writes other paths; store B${arm === "B reopened" ? " is closed and opened again with another configuration and" : ""} writes on the same table; A's settle answers done, X's receipt stayed through B's writes, and X is stored once`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const n = arm === "two stores" ? 440 : 450;
				const s = session(n);
				await seed(db, s.file, s.id);
				const { store, fault } = await faultedOn(db, adapter, [s.file]);
				const writer = store.openWriter(s.file);
				const X = line(`x${n}`, `the append whose answer is lost (${arm})`);
				fault.armed = true;
				fault.blockSettle = true;
				const from = fault.sent.length;
				const first = await answerOf(writer.append(X));
				const [id] = requestIds(fault, from);
				if (fault.lost !== 1 || fault.blocked === 0 || id === undefined || !first.handle) {
					throw new Error(`UNKNOWN: X did not lose its answer with its settle blocked (${first.answer})`);
				}
				for (let k = 1; k <= 3; k++) {
					const other = session(n + k);
					await store.writeText(other.file, transcript(other.id, `store A's other write ${k}`, db.dir.path()));
				}
				let peer = await apartPeer(db);
				const peerWrites = async (at: number) => {
					for (let k = at; k < at + 3; k++) {
						const other = session(n + k);
						await peer.writeText(other.file, transcript(other.id, `store B's write ${k}`, db.dir.path()));
					}
					await peer.drain();
				};
				await peerWrites(4);
				if (arm === "B reopened") {
					await peer.close();
					// MySQL and MariaDB: B's new connections open with a raised max_allowed_packet; put back once B opened.
					const packet =
						adapter === "mysql"
							? Number((await db.sql("SELECT @@GLOBAL.max_allowed_packet AS packet"))[0]?.packet)
							: undefined;
					if (packet) await db.sql(`SET GLOBAL max_allowed_packet = ${Math.min(packet * 2, 1024 ** 3)}`);
					try {
						peer = await apartPeer(db, { maxBlobBytes: 4096 });
						await peerWrites(7);
					} finally {
						if (packet) await db.sql(`SET GLOBAL max_allowed_packet = ${packet}`);
					}
				}
				const afterPeer = (await receipts(db)).get(id);
				fault.blockSettle = false;
				await store.settleRequests!([s.file]);
				const settled = await answerOf(first.handle.outcome);
				await writer.close().catch(() => undefined);
				const row = await db.row(s.file);
				expect({ afterPeer, settled: settled.answer, stored: count(row?.content, X) }).toEqual({
					afterPeer: "done",
					settled: "replayed",
					stored: 1,
				});
			}, 60_000);
		}

		/**
		 * Retention, the late attempt (r6 section 12; section 4b condition 2: an attempt whose `COMMIT` got no answer never
		 * finished, so its receipt stays for the life of the table, also after its owner consumed `done` or `void`). A late
		 * attempt is the same request reaching the server after that: here a new call whose request carries the settled id
		 * (the id the store forms is set for that one call), through a store and its real statements. Its receipt gate
		 * reads the receipt, so it writes nothing and answers as the settle did. Not on SQLite, where every attempt ends
		 * with the call in the store's process (section 4b), so its released receipt goes in the next write.
		 * - "owner closes": store A's append X loses its answer (`done`: after its commit; `void`: after a rollback) and its
		 *   settle decides it; A writes another path (the write that would carry a released receipt's delete) and closes.
		 *   The late attempt comes through another store.
		 * - "behind PgBouncer" (PostgreSQL through PgBouncer in transaction mode; `OMP_TEST_SQL_POSTGRES_POOL4_URL`, a
		 *   PgBouncer entry of the test database with four server connections, which the harness's PgBouncer run sets):
		 *   A works through the pool; X's attempt rolls back with its answer lost and the settle answers `void`, which A
		 *   consumes; A writes another path. Then four clients hold the pool's four server connections in open
		 *   transactions, and the late attempt waits in PgBouncer until they end.
		 * - "connection ended by the server": X's `COMMIT` runs, the server ends the attempt's connection
		 *   (`pg_terminate_backend`, `KILL`) and the answer is lost; the settle answers `done`; A writes another path.
		 */
		for (const arm of LATE_ARMS) {
			const pooled = arm === "behind PgBouncer";
			// The pooled arm needs PostgreSQL behind a transaction-mode PgBouncer: no other engine has one, and without
			// the pool's URL there is none (the harness's PgBouncer run sets it).
			it.skipIf(adapter === "sqlite" || (pooled && (adapter !== "postgres" || !POOL4_URL)))(
				`Retention across stores and after a lost settle (r6 section 12), late attempt, ${arm}: X's answer is lost and the settle decides it; the owner consumed it and wrote again; X's receipt stays, and a late attempt of X's id reads it and writes nothing`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const n = 460 + LATE_ARMS.indexOf(arm) * 10;
					const s = session(n);
					const seeded = await seed(db, s.file, s.id);
					const ended: { armed: boolean; pid?: number; gone?: boolean } = { armed: false };
					const { store, fault } = await faultedOn(
						db,
						adapter,
						arm === "connection ended by the server" ? [] : [s.file],
						arm === "connection ended by the server"
							? client =>
									endedAtCommit(client, adapter, journalWrite(s.file), ended, async pid => {
										await db.sql(
											adapter === "postgres" ? `SELECT pg_terminate_backend(${pid})` : `KILL ${pid}`,
										);
										ended.gone = await until(
											async () =>
												(adapter === "postgres"
													? await db.sql(`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`)
													: await db.sql(`SELECT 1 FROM information_schema.processlist WHERE id = ${pid}`)
												).length === 0,
											10_000,
											{ what: "the end of the attempt's connection" },
										).then(
											() => true,
											() => false,
										);
									})
							: undefined,
						undefined,
						pooled ? POOL4_URL : undefined,
					);
					const writer = store.openWriter(s.file);
					const X = line(`x${n}`, `the append a late attempt sends again (${arm})`);
					const committed = arm !== "owner closes, void" && arm !== "behind PgBouncer";
					if (arm === "connection ended by the server") ended.armed = true;
					else {
						fault.armed = true;
						fault.rollBack = !committed;
					}
					const from = fault.sent.length;
					const first = await answerOf(writer.append(X));
					const [id] = requestIds(fault, from);
					const lost = arm === "connection ended by the server" ? ended.gone === true : fault.lost === 1;
					if (!lost || id === undefined) {
						throw new Error(`UNKNOWN: X did not lose its answer once with a request id (${first.answer})`);
					}
					const other = session(n + 1);
					await store.writeText(other.file, transcript(other.id, "the owner's next write", db.dir.path()));
					await writer.close().catch(() => undefined);
					if (arm === "owner closes, done" || arm === "owner closes, void") store.close();
					const kept = (await receipts(db)).get(id);
					const late =
						arm === "owner closes, done" || arm === "owner closes, void"
							? await faultedOn(db, adapter, [])
							: undefined;
					const sender = late?.store ?? store;
					const recorder = late?.fault ?? fault;
					const holders: Array<{ sql: SQL; connection: ReservedSQL }> = [];
					if (pooled) {
						for (let k = 0; k < 4; k++) {
							const sql = new SQL(POOL4_URL!, { max: 1 });
							const connection = await sql.reserve();
							await connection.unsafe("BEGIN");
							await connection.unsafe("SELECT 1");
							holders.push({ sql, connection });
						}
					}
					const beforeLate = recorder.sent.length;
					const formed = vi.spyOn(journalRevision, "newRequestId").mockReturnValueOnce(id);
					let lateAnswer: Answer;
					let queued: string = "not pooled";
					try {
						const lateWriter = sender.openWriter(s.file);
						const answering = answerOf(lateWriter.append(X));
						if (pooled) {
							await until(() => recorder.sent.length > beforeLate, 10_000, { what: "the late attempt's send" });
							queued = await settledYet(answering);
						}
						for (const { sql, connection } of holders) {
							await connection.unsafe("COMMIT");
							connection.release();
							await sql.end();
						}
						lateAnswer = await answering;
						await lateWriter.close().catch(() => undefined);
					} finally {
						formed.mockRestore();
						for (const { sql } of holders) await sql.end().catch(() => undefined);
					}
					const lateIds = requestIds(recorder, beforeLate);
					if (!lateIds.includes(id)) {
						throw new Error(`UNKNOWN: the late attempt did not carry X's id (${lateIds.join(", ")})`);
					}
					const row = await db.row(s.file);
					expect({
						first: first.answer,
						kept,
						queued,
						late: lateAnswer.answer,
						lateWrites: journalWrites(recorder, s.file, beforeLate),
						stored: count(row?.content, X),
						seedKept: row?.content.startsWith(seeded) ?? false,
					}).toEqual({
						first: committed ? "replayed" : SessionWriteVoidError.name,
						kept: committed ? "done" : "void",
						queued: pooled ? "pending" : "not pooled",
						late: committed ? "replayed" : SessionWriteVoidError.name,
						lateWrites: 0,
						stored: committed ? 1 : 0,
						seedKept: true,
					});
				},
				60_000,
			);
		}
	});
}
