/**
 * Expired lease rows are deleted: a store that claims sessions deletes, each by its key, the lease rows
 * whose heartbeat is 24 hours or more old, in at most one sweep an hour across every store of the
 * database (the marker row `#omp-lease-sweep`), and the claim rules stay: a lease 31 s stale can be
 * taken over, a holder that heartbeats during the sweep keeps its row and its claim, and a lease lapsed
 * less than 24 hours stays. On MySQL and MariaDB the sweep reads the rows that old first and then locks
 * each by its key: a heartbeat committed between the two keeps its row. On PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway databases; on MariaDB also with
 * the version reported as 10.5, which has no `SKIP LOCKED`, so the store locks and deletes each row on its
 * own with `NOWAIT`.
 */
import { describe, expect, it } from "bun:test";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	DB_NOW,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const MARKER = "#omp-lease-sweep";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DIR = "/sessions/--leases--";

// Register the MariaDB-only lock form as skipped on MySQL, rather than returning from an unexercised test.
let rowByRowAvailable = false;
const mysqlUrl = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url;
if (mysqlUrl) {
	const client = new SQL(mysqlUrl);
	try {
		const [row] = (await client.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>;
		rowByRowAvailable = /mariadb/i.test(row?.version ?? "");
	} finally {
		await client.end();
	}
}

/** The `n`th test session id, canonical, and the file named for it. */
function session(n: number): { id: string; file: string } {
	const id = `01a1f600-0000-7000-8000-d${n.toString().padStart(11, "0")}`;
	return { id, file: `${DIR}/2026-12-05T00-00-${n.toString().padStart(2, "0")}-000Z_${id}.jsonl` };
}

/** A lease row of another holder for `sessionId`, its heartbeat `ageMs` old on the database clock. */
async function leaseRow(db: LeaseDb, sessionId: string, ageMs: number): Promise<void> {
	const now = DB_NOW[db.adapter];
	await db.sql(
		`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
			`VALUES (@1, 'another holder', 'elsewhere', 1, ${now} - @2, ${now} - @3)`,
		[sessionId, ageMs, ageMs],
	);
}

/** Every lease row's session id, sorted. */
async function leaseIds(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT session_id FROM ${db.leaseTable}`)).map(row => String(row.session_id)).sort();
}

/**
 * A heartbeat of `sessionId`'s row in flight on another connection: its update holds the row's lock until
 * the returned function commits it.
 */
async function heartbeatInFlight(db: LeaseDb, sessionId: string): Promise<() => Promise<void>> {
	const client = new SQL(db.dsn);
	const updated = Promise.withResolvers<void>();
	const commit = Promise.withResolvers<void>();
	const now = DB_NOW[db.adapter];
	const done = client.transaction(async transaction => {
		await transaction.unsafe(
			`UPDATE ${db.leaseTable} SET heartbeat_at = ${now} WHERE session_id = ${db.adapter === "postgres" ? "$1" : "?"}`,
			[sessionId],
		);
		updated.resolve();
		await commit.promise;
	});
	done.catch((err: unknown) => updated.reject(err));
	try {
		await updated.promise;
	} catch (error) {
		await client.end();
		throw error;
	}
	return async () => {
		commit.resolve();
		try {
			await done;
		} finally {
			await client.end();
		}
	};
}

/** A heartbeat of `sessionId`'s row, committed on another connection. */
async function heartbeatCommitted(db: LeaseDb, sessionId: string): Promise<void> {
	const client = new SQL(db.dsn);
	try {
		await client.unsafe(`UPDATE ${db.leaseTable} SET heartbeat_at = ${DB_NOW[db.adapter]} WHERE session_id = ?`, [
			sessionId,
		]);
	} finally {
		await client.end();
	}
}

/** The answer to the server version a store reads at start: a MariaDB before 10.6 for the row-by-row `form`. */
function asForm(form: "skip locked" | "row by row") {
	return (sql: string): unknown[] | undefined =>
		form === "row by row" && sql === "SELECT VERSION() AS version" ? [{ version: "10.5.99-MariaDB" }] : undefined;
}

/** The forms of the sweep a backend runs: MySQL-family servers also as a MariaDB before 10.6. */
function forms(adapter: SqlSessionStorageAdapter): Array<"skip locked" | "row by row"> {
	return adapter === "mysql" ? ["skip locked", "row by row"] : ["skip locked"];
}

describe("the sweep of expired lease rows", () => {
	for (const { adapter, url } of ROW_LEASE_BACKENDS) {
		for (const form of forms(adapter)) {
			it.skipIf(!url || (form === "row by row" && !rowByRowAvailable))(
				`deletes only the rows 24 hours stale, once an hour across the stores, keeping the claim rules, on ${adapter} (${form})`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const sweeps: SentStatement[] = [];
					const first = await db.open({
						lease: STILL,
						load: false,
						wrap: client => recordingClient(client, sweeps, { answer: asForm(form) }),
					});
					const second = await db.open({
						lease: STILL,
						load: false,
						wrap: client => recordingClient(client, [], { answer: asForm(form) }),
					});

					// A live holder of its own session, whose row has not been refreshed for two days.
					const live = session(1);
					const writer = await db.open({ claims: false });
					await writer.writeText(live.file, transcript(live.id, "live"));
					await writer.drain();
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(live.id, live.file);
					expect(release).toBeTruthy();
					let releaseTaker: (() => void) | null | undefined;
					try {
						await db.ageLease(live.id, 2 * DAY_MS);
						await leaseRow(db, "fresh", 0);
						await leaseRow(db, "stale-2h", 2 * HOUR_MS);
						await leaseRow(db, "stale-2d-a", 2 * DAY_MS);
						await leaseRow(db, "stale-2d-b", 2 * DAY_MS + 5000);

						// The holder's heartbeat is in flight while the first store sweeps.
						const commitHeartbeat = await heartbeatInFlight(db, live.id);
						let deleted: string[] | undefined;
						try {
							sweeps.length = 0;
							deleted = await first.sweepExpiredLeases();
						} finally {
							await commitHeartbeat();
						}
						expect(deleted?.sort()).toEqual(["stale-2d-a", "stale-2d-b"]);
						expect(await leaseIds(db)).toEqual([MARKER, live.id, "fresh", "stale-2h"].sort());
						// Each deleted by its key, in no statement that locks or deletes an IN-list range on MySQL.
						const deletes = sweeps.filter(statement => statement.sql.startsWith("DELETE FROM "));
						expect(deletes.length).toBe(adapter === "mysql" ? 2 : 1);
						if (adapter === "mysql") {
							const rowLocks = sweeps.filter(statement =>
								/ FOR UPDATE (SKIP LOCKED|NOWAIT)$/.test(statement.sql),
							);
							expect(rowLocks.every(statement => statement.sql.includes("WHERE session_id = ?"))).toBe(true);
							expect(deletes.every(statement => statement.sql.includes("WHERE session_id = ?"))).toBe(true);
						}
						// The holder keeps its row, refreshed, and its claim: its fenced write lands.
						expect((await db.leases(live.id))[0]?.ageMs).toBeLessThan(60_000);
						expect(holder.sessionClaimLost?.(live.id)).toBe(false);
						await holder.writeText(live.file, transcript(live.id, "still held"));
						await holder.drain();
						expect((await db.row(live.file))?.content).toContain("still held");

						// Another two-day row: the second store makes no sweep within the hour of the first's.
						await leaseRow(db, "stale-2d-c", 2 * DAY_MS);
						expect(await second.sweepExpiredLeases()).toBeUndefined();
						expect(await leaseIds(db)).toContain("stale-2d-c");

						// A lease 31 s stale is taken over, as before.
						const lapsed = session(2);
						await writer.writeText(lapsed.file, transcript(lapsed.id, "lapsed"));
						await writer.drain();
						await leaseRow(db, lapsed.id, 31_000);
						const taker = await db.open({ load: false });
						await taker.load({ paths: [lapsed.file] });
						releaseTaker = await taker.acquireSessionClaim?.(lapsed.id, lapsed.file);
						expect(releaseTaker).toBeTruthy();
						expect((await db.leases(lapsed.id))[0]?.holder).not.toBe("another holder");
					} finally {
						releaseTaker?.();
						release?.();
					}
				},
			);

			it.skipIf(!url || adapter !== "mysql" || (form === "row by row" && !rowByRowAvailable))(
				`keeps a row whose heartbeat commits between the sweep's read and its lock, on ${adapter} (${form})`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const live = session(4);
					const writer = await db.open({ claims: false });
					await writer.writeText(live.file, transcript(live.id, "live"));
					await writer.drain();
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(live.id, live.file);
					expect(release).toBeTruthy();
					try {
						await db.ageLease(live.id, 2 * DAY_MS);
						await leaseRow(db, "stale-2d", 2 * DAY_MS);

						// The sweep has read the live row as two days stale; its holder's heartbeat commits before the lock.
						let committed = false;
						const sweeper = await db.open({
							lease: STILL,
							load: false,
							wrap: client =>
								recordingClient(client, [], {
									answer: asForm(form),
									before: (sql, values) => {
										if (committed || !/ FOR UPDATE (SKIP LOCKED|NOWAIT)$/.test(sql)) return undefined;
										if (!values.includes(live.id)) return undefined;
										committed = true;
										return heartbeatCommitted(db, live.id);
									},
								}),
						});
						const deleted = await sweeper.sweepExpiredLeases();
						expect(committed).toBe(true);
						expect(deleted).toEqual(["stale-2d"]);
						expect(await leaseIds(db)).toEqual([MARKER, live.id].sort());
						// The holder keeps its claim, and its next fenced write lands.
						expect(holder.sessionClaimLost?.(live.id)).toBe(false);
						await holder.writeText(live.file, transcript(live.id, "still held"));
						await holder.drain();
						expect((await db.row(live.file))?.content).toContain("still held");
					} finally {
						release?.();
					}
				},
			);
		}

		it.skipIf(!url || adapter !== "mysql" || !rowByRowAvailable)(
			`runs the per-row stage again at its own fresh marker after the marker transaction's reply is lost, on ${adapter} (row by row)`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const live = session(6);
				const writer = await db.open({ claims: false });
				await writer.writeText(live.file, transcript(live.id, "live"));
				await writer.drain();
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(live.id, live.file);
				expect(release).toBeTruthy();
				try {
					await leaseRow(db, "stale-2d-a", 2 * DAY_MS);
					await leaseRow(db, "stale-2d-b", 2 * DAY_MS + 5000);
					// The marker transaction commits and its reply is lost: the store gets an error after the
					// server committed the marker, and its per-row stage never runs.
					const lost = new Error("the marker transaction's COMMIT reply was lost");
					let markerWritten = false;
					let armed = true;
					const sweeper = await db.open({
						lease: STILL,
						load: false,
						wrap: client => {
							const wrapped = recordingClient(
								client,
								statement => {
									if (/^(INSERT INTO|UPDATE) /.test(statement.sql) && statement.values.includes(MARKER))
										markerWritten = true;
								},
								{ answer: asForm("row by row") },
							);
							return {
								...wrapped,
								transaction: async callback => {
									const result = await wrapped.transaction(callback);
									if (armed && markerWritten) {
										armed = false;
										throw lost;
									}
									return result;
								},
							};
						},
					});
					const first = await sweeper.sweepExpiredLeases().then(
						deleted => ({ deleted }),
						(error: unknown) => ({ rejected: error === lost }),
					);
					expect(first).toEqual({ rejected: true });
					const all = [MARKER, live.id, "stale-2d-a", "stale-2d-b"].sort();
					expect(await leaseIds(db)).toEqual(all);
					// Another store meets the fresh marker within the hour: it sweeps nothing.
					const other = await db.open({
						lease: STILL,
						load: false,
						wrap: client => recordingClient(client, [], { answer: asForm("row by row") }),
					});
					expect(await other.sweepExpiredLeases()).toBeUndefined();
					expect(await leaseIds(db)).toEqual(all);
					// This store meets its own fresh marker: it runs the per-row stage again and answers that
					// pass's deletions; the live holder keeps its row and its claim.
					expect((await sweeper.sweepExpiredLeases())?.sort()).toEqual(["stale-2d-a", "stale-2d-b"]);
					expect(await leaseIds(db)).toEqual([MARKER, live.id].sort());
					expect(holder.sessionClaimLost?.(live.id)).toBe(false);
				} finally {
					release?.();
				}
			},
		);

		it.skipIf(!url)(
			`a store's heartbeat attempts no sweep within an hour of opening, counting its attempts, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sent: SentStatement[] = [];
				const beating = await db.open({
					lease: { expiryMs: 2000, heartbeatMs: 50 },
					wrap: client => recordingClient(client, sent),
				});
				const own = session(3);
				await beating.writeText(own.file, transcript(own.id, "own"));
				await beating.drain();
				const release = await beating.acquireSessionClaim?.(own.id, own.file);
				try {
					await leaseRow(db, "stale-2d", 2 * DAY_MS);
					const beats = () =>
						// The heartbeat update sits inside the one query that carries the whole beat, so this is not anchored.
						sent.filter(statement => /UPDATE \S+ SET heartbeat_at = /.test(statement.sql)).length;
					await until(() => beats() > 5, 10_000, { what: "six heartbeats" });
					const attempts = sent.filter(statement => statement.values.includes(MARKER)).length;
					expect(attempts).toBe(0);
					expect(await leaseIds(db)).toContain("stale-2d");
				} finally {
					release?.();
				}
			},
		);

		it.skipIf(!url)(
			`never deletes a still-valid lease whose custom expiry exceeds 24 hours, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const longLease = { expiryMs: 48 * HOUR_MS, heartbeatMs: 24 * HOUR_MS };
				const writer = await db.open({ claims: false });
				const live = session(5);
				await writer.writeText(live.file, transcript(live.id, "long-lease"));
				await writer.drain();
				const holder = await db.open({ lease: longLease });
				const sweeper = await db.open({ lease: longLease, load: false });
				const release = await holder.acquireSessionClaim?.(live.id, live.file);
				expect(release).toBeTruthy();
				try {
					await db.ageLease(live.id, 30 * HOUR_MS);
					await leaseRow(db, "still-valid-30h", 30 * HOUR_MS);
					await leaseRow(db, "expired-50h", 50 * HOUR_MS);

					const deleted = await sweeper.sweepExpiredLeases();
					expect(deleted).toEqual(["expired-50h"]);
					expect(await leaseIds(db)).toEqual([MARKER, live.id, "still-valid-30h"].sort());
					expect(holder.sessionClaimLost?.(live.id)).toBe(false);
					await holder.writeText(live.file, transcript(live.id, "still valid after 30h"));
					await holder.drain();
					expect((await db.row(live.file))?.content).toContain("still valid after 30h");
				} finally {
					release?.();
				}
			},
		);
	}
});
