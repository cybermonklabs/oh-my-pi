/**
 * SQLSTATE 25P03 proves the idle transaction never committed, so retrying cannot duplicate its writes.
 * The real idle cases require a direct PostgreSQL connection: a transaction-mode pooler may reject the
 * startup options used to set a low idle timeout.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	rejection,
	reserveWrapped,
	transcript,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const SERVER_IDLE_MS = 300;
const STALL_MS = 800;
const WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;
/** The first statement of the start-up table check: the columns of one of the store's tables, by its select list. */
const TABLE_COLUMNS = "SELECT a.attname AS name, a.atttypid::text AS type_oid, ";
const ID = "01a2a555-9126-7000-8000-0000000000c1";

function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

interface Stalls {
	/** Write openings still to stall after. */
	left: number;
	/** Reserved connections the store took while armed. */
	connections: number;
	/** Answers that were SQLSTATE 25P03. */
	idleEnds: number;
	/** Reservations the store closed while armed, and ones it handed back to the pool. */
	closed: number;
	released: number;
	armed: boolean;
}

function stallingClient(client: SqlSessionStorageClient, stalls: Stalls): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve === undefined
			? {}
			: {
					async reserve() {
						const connection = await reserve();
						if (stalls.armed) stalls.connections++;
						return {
							async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
								let answer: SqlSessionStorageResult;
								try {
									answer = await connection.unsafe(query, values);
								} catch (err) {
									if (typeof err === "object" && err !== null && "errno" in err && err.errno === "25P03")
										stalls.idleEnds++;
									throw err;
								}
								if (stalls.armed && stalls.left > 0 && WRITE_OPENING.test(query)) {
									stalls.left--;
									block(STALL_MS);
								}
								return answer;
							},
							release: () => {
								if (stalls.armed) stalls.released++;
								return connection.release();
							},
							close: () => {
								if (stalls.armed) stalls.closed++;
								return connection.close();
							},
						};
					},
				}),
	};
}

describe.skipIf(!URL_ENV || POSTGRES_TRANSACTION_POOLER)(
	"a PostgreSQL store transaction the server ended for idleness",
	() => {
		async function stalled(count: number) {
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			const stalls: Stalls = { left: 0, connections: 0, idleEnds: 0, closed: 0, released: 0, armed: false };
			const dsn = new URL(URL_ENV ?? "");
			dsn.searchParams.set("options", `-c idle_in_transaction_session_timeout=${SERVER_IDLE_MS}`);
			const storage = await db.open({
				dsn: dsn.toString(),
				wrap: client => stallingClient(client, stalls),
				lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			});
			const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
			stalls.left = count;
			stalls.armed = true;
			let error: unknown;
			try {
				await storage.writeText(file, transcript(ID, "after an idle end"));
				await storage.drain();
			} catch (err) {
				error = err;
			} finally {
				stalls.armed = false;
			}
			return { stalls, error, row: await db.row(file) };
		}

		it("runs once more on a new connection, and lands", async () => {
			const { stalls, error, row } = await stalled(1);
			expect({ error, idleEnds: stalls.idleEnds, stallsLeft: stalls.left }).toEqual({
				error: undefined,
				idleEnds: 1,
				stallsLeft: 0,
			});
			// The write's transaction twice, the run again on a connection of its own. The ended one is closed, never
			// handed back to the pool: nothing else may take a connection the server killed mid-transaction.
			expect({ connections: stalls.connections, closed: stalls.closed, released: stalls.released }).toEqual({
				connections: 2,
				closed: 1,
				released: 1,
			});
			expect(row?.content).toBe(transcript(ID, "after an idle end"));
		}, 60_000);

		it("runs once more only: a second idle end is thrown", async () => {
			const { stalls, error, row } = await stalled(2);
			// Two attempts, each on its own connection, each ended for idleness (a dead connection's later answers repeat it).
			expect({ connections: stalls.connections, idleEnded: stalls.idleEnds >= 2 }).toEqual({
				connections: 2,
				idleEnded: true,
			});
			expect(error).toMatchObject({ errno: "25P03" });
			expect(row).toBeUndefined();
		}, 60_000);
	},
);

/** A PostgreSQL error as Bun.SQL reports the server's end of an idle transaction. */
function idleEnd(): Error {
	return Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25P03",
		severity: "FATAL",
	});
}

describe.skipIf(!URL_ENV)("an append whose first attempt the server ended for idleness", () => {
	it("runs its fence again too: a lease another holder took meanwhile refuses the write", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const plan = { armed: false, ended: false, tookOver: false };
		const storage = await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						if (plan.armed && !plan.ended && /^COMMIT$/.test(query.trim())) {
							// The first attempt ran its fence and its statements; the server ends it before its COMMIT.
							plan.ended = true;
							throw idleEnd();
						}
						if (plan.armed && plan.ended && !plan.tookOver && WRITE_OPENING.test(query)) {
							// Before the run-again's opening, with the ended attempt's connection closed and its row
							// locks gone: another process takes the lease over.
							plan.tookOver = true;
							await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, [
								"another-holder",
								ID,
							]);
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(ID, "fenced"));
		const writer = storage.openWriter(file);
		await writer.append(`${JSON.stringify({ type: "custom", id: "w0" })}\n`);
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(`${JSON.stringify({ type: "custom", id: "w1" })}\n`));
		} finally {
			plan.armed = false;
		}
		expect({ ended: plan.ended, tookOver: plan.tookOver }).toEqual({ ended: true, tookOver: true });
		expect(error).toBeInstanceOf(SessionLeaseLostError);
		expect(storage.sessionClaimLost?.(ID)).toBe(true);
		// Neither attempt of the refused append landed: the first never committed, the second was fenced off.
		expect((await db.row(file))?.content).toBe(
			`${transcript(ID, "fenced")}${JSON.stringify({ type: "custom", id: "w0" })}\n`,
		);
		await writer.close().catch(() => undefined);
		release?.();
	}, 60_000);

	it("reports a retry's fence timeout as a store outage without losing the claim or appending bytes", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const plan = { armed: false, ended: false, blocked: false };
		const lock: { unlock?: () => Promise<void> } = {};
		const storage = await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						if (plan.armed && !plan.ended && /^COMMIT$/.test(query.trim())) {
							plan.ended = true;
							throw idleEnd();
						}
						if (plan.armed && plan.ended && !plan.blocked && WRITE_OPENING.test(query)) {
							// The prior connection is closed, so its share lock no longer prevents this competing lock.
							lock.unlock = await db.lockLeaseRow(ID);
							plan.blocked = true;
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		const before = transcript(ID, "fenced");
		await storage.writeText(file, before);
		const writer = storage.openWriter(file);
		const warm = `${JSON.stringify({ type: "custom", id: "warm" })}\n`;
		await writer.append(warm);
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(`${JSON.stringify({ type: "custom", id: "refused" })}\n`));
		} finally {
			plan.armed = false;
			await lock.unlock?.();
			await writer.close().catch(() => undefined);
		}
		expect(plan).toEqual({ armed: false, ended: true, blocked: true });
		expect(error).toBeInstanceOf(SessionLeaseFenceTimeoutError);
		expect(error).toMatchObject({ cause: { errno: "55P03" } });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect((await db.row(file))?.content).toBe(before + warm);
		release?.();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("start-up whose table check the server ended for idleness", () => {
	it("judges the tables by the attempt that ran again, not by the ended one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: { expiryMs: 120_000, heartbeatMs: 40_000 } });
		await first.drain();
		// A column the store does not declare: start-up refuses the table while it is there.
		await db.sql(`ALTER TABLE ${db.table} ADD COLUMN extra_col text`);
		const plan = { inCheck: false, ended: false };
		await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						// The table check's first statement: the columns of one of the store's tables.
						if (query.includes(TABLE_COLUMNS)) plan.inCheck = true;
						if (plan.inCheck && !plan.ended && /^COMMIT$/.test(query.trim())) {
							// The first attempt read the extra column; the operator drops it; the server ends the attempt.
							plan.ended = true;
							await db.sql(`ALTER TABLE ${db.table} DROP COLUMN extra_col`);
							throw idleEnd();
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		expect(plan).toEqual({ inCheck: true, ended: true });
	}, 60_000);
});

describe.skipIf(!URL_ENV)("start-up whose table creation the server ended for idleness", () => {
	it("makes the index the run-again found missing: the ended attempt's finding is not kept", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: { expiryMs: 120_000, heartbeatMs: 40_000 } });
		await first.drain();
		// Only the lease table is gone, so start-up makes it and its holder index in one start-up transaction.
		await db.sql(`DROP TABLE ${db.leaseTable}`);
		const plan = { ended: false, made: false, ddl: "" };
		await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						if (query.includes("CREATE TABLE") && query.includes(db.leaseTable)) plan.ddl = query;
						if (plan.ddl !== "" && !plan.ended && /^COMMIT$/.test(query.trim())) {
							// The server ends the attempt that made the table and its index: both roll back.
							plan.ended = true;
							throw idleEnd();
						}
						if (plan.ended && !plan.made && WRITE_OPENING.test(query)) {
							// Before the run-again's opening: another process makes the lease table, without its index.
							plan.made = true;
							const table = plan.ddl
								.split(";")
								.map(part => part.trim())
								.find(part => part.startsWith("CREATE TABLE"));
							await db.sql(table ?? "");
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		expect(plan.ended && plan.made).toBe(true);
		// The run-again made nothing, so the index is the caller's to make, and start-up accepted the tables.
		const indexes = await db.sql(`SELECT indexname FROM pg_indexes WHERE tablename = @1 AND indexname = @2`, [
			db.leaseTable,
			`${db.leaseTable}_holder`,
		]);
		expect(indexes).toHaveLength(1);
	}, 60_000);
});
