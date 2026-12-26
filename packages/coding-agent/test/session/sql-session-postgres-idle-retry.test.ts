/**
 * A PostgreSQL store transaction the server ended for idleness (SQLSTATE 25P03) runs once more on a new connection
 * (INFRA-9126). The server ends a transaction only while it sits idle before its `COMMIT`, so nothing of it
 * committed, and the store runs it again from its opening; a second such end is thrown.
 *
 * The store's connections start with `idle_in_transaction_session_timeout = 300` ms (the server default its write
 * cap honours), and the event loop blocks for longer than that once the answer to a write transaction's opening
 * arrives, so the server ends that transaction before the store's next statement. PostgreSQL only, when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database.
 *
 * A start-up's table check is one such transaction: what the ended attempt found of the tables goes with it, so
 * the store refuses the start-up, or keeps spend summaries, by what the attempt that ran again read alone, and
 * names each problem once.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isSessionStoreOutage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { openLeaseDb, rejection, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A transaction-mode pooler may not pass the `options` startup parameter the real idle cases set (see the lease fixture). */
const POOLED = Boolean(process.env.OMP_TEST_SQL_POSTGRES_POOLER);
const SERVER_IDLE_MS = 300;
const STALL_MS = 800;
const WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;
const ID = "01a2a555-9126-7000-8000-0000000000c1";
/** The session whose spend summary the spend table's case reads back. */
const SPEND_ID = "01a2a555-9126-7000-8000-0000000000c2";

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
	armed: boolean;
}

function stallingClient(client: SqlSessionStorageClient, stalls: Stalls): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		if (stalls.armed) stalls.connections++;
		return {
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				let answer: SqlSessionStorageResult;
				try {
					answer = await connection.unsafe(query, values);
				} catch (err) {
					if ((err as { errno?: unknown }).errno === "25P03") stalls.idleEnds++;
					throw err;
				}
				if (stalls.armed && stalls.left > 0 && WRITE_OPENING.test(query)) {
					stalls.left--;
					block(STALL_MS);
				}
				return answer;
			},
		};
	};
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

describe.skipIf(!URL_ENV || POOLED)("a PostgreSQL store transaction the server ended for idleness", () => {
	async function stalled(count: number) {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const stalls: Stalls = { left: 0, connections: 0, idleEnds: 0, armed: false };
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
		// The write's transaction twice, the run again on a connection of its own.
		expect(stalls.connections).toBe(2);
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
});

/** A PostgreSQL error as Bun.SQL reports the server's end of an idle transaction. */
function idleEnd(): Error {
	return Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25P03",
		severity: "FATAL",
	});
}

describe.skipIf(!URL_ENV)("an append that ran again after an idle end, whose fence then waits past its bound", () => {
	it("is refused as the fence's lock timeout (an outage), as on its first attempt", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const plan = { armed: false, ended: false, locked: undefined as undefined | (() => Promise<void>) };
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
							// The first attempt ran its fence and statements; the server ends it before its COMMIT.
							plan.ended = true;
							throw idleEnd();
						}
						if (plan.armed && plan.ended && !plan.locked && WRITE_OPENING.test(query)) {
							// The run-again's fence meets a lease row another transaction holds past the bound.
							plan.locked = await db.lockLeaseRow(ID);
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
			await plan.locked?.();
		}
		expect({ ended: plan.ended, locked: plan.locked !== undefined }).toEqual({ ended: true, locked: true });
		expect(isSessionStoreOutage(error)).toBe(true);
		expect(error).toMatchObject({ cause: { errno: "55P03" } });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		await writer.close().catch(() => undefined);
		release?.();
	}, 60_000);
});

/** The lease timings every store of the table-check cases opens with: no heartbeat runs while one is checked. */
const CHECK_LEASE = { expiryMs: 120_000, heartbeatMs: 40_000 };
/** The table check's first statement: whether the session table's path is indexed. */
const CHECK_FIRST = "a.attname = 'path' AND m.amname = 'btree'";

/**
 * A `wrap` whose store has its table check ended for idleness once: the check's first statement arms it,
 * `between` runs once that attempt has read every table, and the attempt's `COMMIT` is answered with the
 * server's end, so the whole check runs again on a new connection.
 */
function endsTableCheck(
	plan: { inCheck: boolean; ended: boolean },
	between: () => Promise<unknown>,
): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	return client => ({
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => ({
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				if (query.includes(CHECK_FIRST)) plan.inCheck = true;
				if (plan.inCheck && !plan.ended && /^COMMIT$/.test(query.trim())) {
					plan.ended = true;
					await between();
					throw idleEnd();
				}
				return connection.unsafe(query, values);
			},
		})),
	});
}

describe.skipIf(!URL_ENV)("start-up whose table check the server ended for idleness", () => {
	it("judges the tables by the attempt that ran again, not by the ended one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: CHECK_LEASE });
		await first.drain();
		// A column the store does not declare: start-up refuses the table while it is there.
		await db.sql(`ALTER TABLE ${db.table} ADD COLUMN extra_col text`);
		const plan = { inCheck: false, ended: false };
		// The first attempt read the extra column; the operator drops it; the server ends the attempt.
		await db.open({
			lease: CHECK_LEASE,
			wrap: endsTableCheck(plan, () => db.sql(`ALTER TABLE ${db.table} DROP COLUMN extra_col`)),
		});
		expect(plan).toEqual({ inCheck: true, ended: true });
	}, 60_000);

	it("keeps spend summaries the attempt that ran again found nothing against", async () => {
		// If this regresses, what the ended attempt found of the spend table outlives it, and the store keeps
		// no summaries on a table the attempt that decided read as the store's own.
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: CHECK_LEASE });
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${SPEND_ID}.jsonl`);
		await first.writeTextAtomic(file, transcript(SPEND_ID, "spend"), { spendCost: 0.25 });
		await first.drain();
		// A column the store does not declare, on the spend table alone: it refuses no start-up, it leaves the
		// store without summaries while it is there.
		await db.sql(`ALTER TABLE ${db.table}_spend ADD COLUMN extra_col text`);
		const plan = { inCheck: false, ended: false };
		const second = await db.open({
			lease: CHECK_LEASE,
			wrap: endsTableCheck(plan, () => db.sql(`ALTER TABLE ${db.table}_spend DROP COLUMN extra_col`)),
		});
		const read = await second.readSpend?.([file]);
		expect({ ...plan, spend: read?.get(file) }).toEqual({ inCheck: true, ended: true, spend: 0.25 });
	}, 60_000);

	it("names what both attempts found of the spend table once, not once an attempt", async () => {
		// If this regresses, the reason the store gives for keeping no summaries holds every problem the
		// ended attempt found, once an attempt.
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: CHECK_LEASE });
		await first.drain();
		await db.sql(`ALTER TABLE ${db.table}_spend ADD COLUMN extra_col text`);
		const plan = { inCheck: false, ended: false };
		const reasons: string[] = [];
		const debug = spyOn(logger, "debug").mockImplementation((message, context) => {
			if (message === "SqlSessionStorage keeps no spend summaries") reasons.push(String(context?.reason));
		});
		try {
			// Nothing changes between the attempts: both read the extra column, and the store names it once.
			await db.open({ lease: CHECK_LEASE, wrap: endsTableCheck(plan, () => Promise.resolve()) });
		} finally {
			debug.mockRestore();
		}
		const named = (reasons[0] ?? "").split("extra_col").length - 1;
		expect({ ...plan, reasons: reasons.length, named }).toEqual({
			inCheck: true,
			ended: true,
			reasons: 1,
			named: 1,
		});
	}, 60_000);
});
