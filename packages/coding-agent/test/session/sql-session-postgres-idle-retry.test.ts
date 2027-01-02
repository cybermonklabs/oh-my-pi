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

/**
 * A storage whose append attempts the server ends for idleness once, at the statement `at` matches; `meanwhile` runs
 * before the next transaction opening after that end, with the ended attempt's connection closed and its row locks gone.
 */
async function endedOnce(db: Awaited<ReturnType<typeof openLeaseDb>>, at: RegExp, meanwhile: () => Promise<void>) {
	const plan = { armed: false, ended: false, meanwhile: false };
	const storage = await db.open({
		lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
		wrap: client => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => ({
				async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
					if (plan.armed && !plan.ended && at.test(query.trim())) {
						plan.ended = true;
						throw idleEnd();
					}
					if (plan.armed && plan.ended && !plan.meanwhile && WRITE_OPENING.test(query)) {
						plan.meanwhile = true;
						await meanwhile();
					}
					return connection.unsafe(query, values);
				},
			})),
		}),
	});
	return { plan, storage };
}

/** The append's own statement on PostgreSQL: it runs after the fence and before the COMMIT hand-off. */
const APPEND_STATEMENT = /^WITH size AS MATERIALIZED /;
const COMMIT_STATEMENT = /^COMMIT$/;
const line = (id: string): string => `${JSON.stringify({ type: "custom", id })}\n`;

describe.skipIf(!URL_ENV)("an append whose attempt the server ended for idleness before its COMMIT", () => {
	// An error answer to a statement before the COMMIT hand-off proves the attempt wrote nothing (`not sent`), so the
	// store runs the same request again, its fence included.
	it("runs its fence again too: a lease another holder took meanwhile refuses the write", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const { plan, storage } = await endedOnce(db, APPEND_STATEMENT, async () => {
			await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, ["another-holder", ID]);
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(ID, "fenced"));
		const writer = storage.openWriter(file);
		await writer.append(line("w0"));
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(line("w1")));
		} finally {
			plan.armed = false;
		}
		expect({ ended: plan.ended, tookOver: plan.meanwhile }).toEqual({ ended: true, tookOver: true });
		expect(error).toBeInstanceOf(SessionLeaseLostError);
		expect(storage.sessionClaimLost?.(ID)).toBe(true);
		// Neither attempt of the refused append landed: the first never reached its COMMIT, the second was fenced off.
		expect((await db.row(file))?.content).toBe(`${transcript(ID, "fenced")}${line("w0")}`);
		await writer.close().catch(() => undefined);
		release?.();
	}, 60_000);

	it("reports a retry's fence timeout as a store outage without losing the claim or appending bytes", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const lock: { unlock?: () => Promise<void> } = {};
		const { plan, storage } = await endedOnce(db, APPEND_STATEMENT, async () => {
			// The prior connection is closed, so its share lock no longer prevents this competing lock.
			lock.unlock = await db.lockLeaseRow(ID);
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		const before = transcript(ID, "fenced");
		await storage.writeText(file, before);
		const writer = storage.openWriter(file);
		await writer.append(line("warm"));
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(line("refused")));
		} finally {
			plan.armed = false;
			await lock.unlock?.();
			await writer.close().catch(() => undefined);
		}
		expect(plan).toEqual({ armed: false, ended: true, meanwhile: true });
		expect(error).toBeInstanceOf(SessionLeaseFenceTimeoutError);
		expect(error).toMatchObject({ cause: { errno: "55P03" } });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect((await db.row(file))?.content).toBe(before + line("warm"));
		release?.();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("an append whose COMMIT the server answered with its end for idleness", () => {
	// A COMMIT handed over whose answer is not the commit proof is settled at once, never run again:
	// nothing committed, so the settle answers `void`. Only a new request (a new call) runs the fence again.
	it("settles void: nothing lands, and a new append runs its fence: a lease another holder took refuses it", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const { plan, storage } = await endedOnce(db, COMMIT_STATEMENT, async () => {
			await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, ["another-holder", ID]);
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(ID, "fenced"));
		const writer = storage.openWriter(file);
		await writer.append(line("w0"));
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(line("w1")));
		} finally {
			plan.armed = false;
		}
		expect(plan.ended).toBe(true);
		// The settle's answer, not a second attempt's fence.
		expect(error).toMatchObject({ name: "SessionWriteVoidError", cause: { errno: "25P03" } });
		await expect((error as { handle: { outcome: Promise<unknown> } }).handle.outcome).rejects.toMatchObject({
			name: "SessionWriteVoidError",
		});
		expect((await db.row(file))?.content).toBe(`${transcript(ID, "fenced")}${line("w0")}`);
		// A new call is a new request: it runs its fence, which refuses it, and the claim is lost.
		const next = await rejection(writer.append(line("w2")));
		expect(next).toBeInstanceOf(SessionLeaseLostError);
		expect(storage.sessionClaimLost?.(ID)).toBe(true);
		expect((await db.row(file))?.content).toBe(`${transcript(ID, "fenced")}${line("w0")}`);
		await writer.close().catch(() => undefined);
		release?.();
	}, 60_000);

	it("settles void, and a new append's fence timeout is a store outage that keeps the claim and appends nothing", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const { plan, storage } = await endedOnce(db, COMMIT_STATEMENT, async () => {});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		const before = transcript(ID, "fenced");
		await storage.writeText(file, before);
		const writer = storage.openWriter(file);
		await writer.append(line("warm"));
		plan.armed = true;
		let error: unknown;
		let next: unknown;
		let unlock: (() => Promise<void>) | undefined;
		try {
			error = await rejection(writer.append(line("refused")));
			plan.armed = false;
			expect(error).toMatchObject({ name: "SessionWriteVoidError", cause: { errno: "25P03" } });
			unlock = await db.lockLeaseRow(ID);
			next = await rejection(writer.append(line("refused again")));
		} finally {
			plan.armed = false;
			await unlock?.();
			await writer.close().catch(() => undefined);
		}
		expect(plan.ended).toBe(true);
		expect(next).toBeInstanceOf(SessionLeaseFenceTimeoutError);
		expect(next).toMatchObject({ cause: { errno: "55P03" } });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect((await db.row(file))?.content).toBe(before + line("warm"));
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
