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
import { describe, expect, it, spyOn } from "bun:test";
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

		// If this regresses, no heartbeat ever sweeps, or every store of a fleet deletes again each hour it counts itself.
		it.skipIf(!url)(
			`sweeps by one store's heartbeat an hour after the open, and by no other within the database's hour, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const now = performance.now.bind(performance);
				let skew = 0;
				const clock = spyOn(performance, "now").mockImplementation(() => now() + skew);
				const releases: Array<(() => void) | null | undefined> = [];
				try {
					const stores: Array<{ sent: SentStatement[]; lost(): boolean | undefined }> = [];
					for (const n of [11, 12]) {
						const sent: SentStatement[] = [];
						const store = await db.open({
							lease: { expiryMs: 600_000, heartbeatMs: 50 },
							wrap: client => recordingClient(client, sent),
						});
						const own = session(n);
						await store.writeText(own.file, transcript(own.id, "own"));
						await store.drain();
						releases.push(await store.acquireSessionClaim?.(own.id, own.file));
						stores.push({ sent, lost: () => store.sessionClaimLost?.(own.id) });
					}
					/** Six heartbeats more of each store: an attempt to sweep that one of them starts is then over. A heartbeat is
					 *  a statement of its own, or part of one query that holds its whole transaction. */
					const sixBeats = async () => {
						const beats = ({ sent }: { sent: SentStatement[] }) =>
							sent.filter(({ sql }) => /(?:^|; )UPDATE \S+ SET heartbeat_at = /.test(sql)).length;
						const before = stores.map(beats);
						await until(() => stores.every((each, n) => beats(each) >= before[n] + 6), 20_000, {
							what: "six heartbeats of each store",
						});
					};
					const attempts = () =>
						stores.map(({ sent }) => sent.filter(({ values }) => values.includes(MARKER)).length > 0);
					const deletes = () =>
						stores.flatMap(({ sent }) => sent.filter(({ sql }) => sql.startsWith("DELETE FROM "))).length;
					const forget = () => {
						for (const { sent } of stores) sent.length = 0;
					};

					await leaseRow(db, "stale-2d", 2 * DAY_MS);
					await leaseRow(db, "stale-23h59", DAY_MS - 60_000);
					await leaseRow(db, "stale-24h01", DAY_MS + 60_000);
					skew = HOUR_MS + 60_000;
					await until(async () => !(await leaseIds(db)).includes("stale-2d"), 20_000, {
						what: "a heartbeat's sweep",
					});
					await sixBeats();
					const kept = [session(11).id, session(12).id, MARKER, "stale-23h59"];
					expect(await leaseIds(db)).toEqual([...kept].sort());

					await leaseRow(db, "stale-later", 2 * DAY_MS);
					forget();
					await sixBeats();
					expect({ attempts: attempts(), deletes: deletes() }).toEqual({ attempts: [false, false], deletes: 0 });

					// Each store counts an hour again; the database's marker is minutes old.
					skew += HOUR_MS + 60_000;
					forget();
					await until(() => attempts().every(Boolean), 20_000, { what: "an attempt of each store" });
					await sixBeats();
					expect(deletes()).toBe(0);
					expect(await leaseIds(db)).toEqual([...kept, "stale-later"].sort());
					expect(stores.map(each => each.lost())).toEqual([false, false]);
				} finally {
					clock.mockRestore();
					for (const release of releases) release?.();
				}
			},
			90_000,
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
