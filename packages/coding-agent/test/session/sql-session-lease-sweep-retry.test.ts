/** A sweep that exhausts real MariaDB snapshot conflicts rejects without deleting leases or taking the hourly marker. */
import { expect, it } from "bun:test";
import { SQL } from "bun";
import { DB_NOW, openLeaseDb, rejection, STILL, transcript } from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";

const mysqlUrl = process.env.OMP_TEST_SQL_MYSQL_URL;
let snapshotIsolation = false;
if (mysqlUrl) {
	const client = new SQL(mysqlUrl);
	try {
		const [version] = (await client.unsafe("SELECT VERSION() AS version")) as Array<{ version: string }>;
		if (/mariadb/i.test(version?.version ?? "")) {
			const [setting] = (await client.unsafe("SHOW VARIABLES LIKE 'innodb_snapshot_isolation'")) as Array<{
				Value: string;
			}>;
			snapshotIsolation = setting?.Value === "ON";
		}
	} finally {
		await client.end();
	}
}

it.skipIf(!snapshotIsolation)(
	"rejects the fifth MariaDB snapshot conflict, keeping the lease rows, claim and next sweep available",
	async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const id = "01a1f600-0000-7000-8000-d00000000001";
		const file = `/sessions/--sweep-retry--/2026-12-05T00-00-01-000Z_${id}.jsonl`;
		const now = DB_NOW.mysql;
		const dayMs = 24 * 60 * 60 * 1000;
		const writer = await db.open({ claims: false });
		await writer.writeText(file, transcript(id, "live"));
		await writer.drain();
		const holder = await db.open({ lease: STILL });
		const release = await holder.acquireSessionClaim?.(id, file);
		expect(release).toBeTruthy();
		try {
			await db.sql(
				`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
					`VALUES ('stale-2d', 'another holder', 'elsewhere', 1, ${now} - @1, ${now} - @2)`,
				[2 * dayMs, 2 * dayMs],
			);
			let armed = true;
			const conflicts: unknown[] = [];
			const sweeper = await db.open({
				lease: STILL,
				load: false,
				wrap: client => {
					const recorded = recordingClient(client, [], {
						before: (sql, values) => {
							if (!armed) return undefined;
							if (sql.startsWith(`SELECT session_id FROM ${db.leaseTable} WHERE `) && sql.endsWith("<> ?")) {
								// Each new read view sees the holder as stale, before its heartbeat commits.
								return db
									.sql(`UPDATE ${db.leaseTable} SET heartbeat_at = ${now} - @1 WHERE session_id = @2`, [
										2 * dayMs,
										id,
									])
									.then(() => undefined);
							}
							if (sql.endsWith(" FOR UPDATE SKIP LOCKED") && values.includes(id)) {
								// The real locking read, not this hook, raises ER_CHECKREAD on the changed row.
								return db
									.sql(`UPDATE ${db.leaseTable} SET heartbeat_at = ${now} WHERE session_id = @1`, [id])
									.then(() => undefined);
							}
							return undefined;
						},
					});
					return {
						...recorded,
						transaction: async work => {
							try {
								await recorded.transaction(work);
							} catch (error) {
								conflicts.push(error);
								throw error;
							}
						},
					};
				},
			});
			const error = await rejection(sweeper.sweepExpiredLeases());
			armed = false;
			expect(conflicts).toHaveLength(5);
			expect(error).toBe(conflicts[4]);
			for (const conflict of conflicts) {
				expect(conflict).toBeInstanceOf(Error);
				expect(conflict).toHaveProperty("errno", 1020);
			}
			const rows = await db.sql(`SELECT session_id FROM ${db.leaseTable}`);
			expect(rows.map(row => String(row.session_id)).sort()).toEqual([id, "stale-2d"]);
			expect(holder.sessionClaimLost?.(id)).toBe(false);
			await holder.writeText(file, transcript(id, "still held after five conflicts"));
			await holder.drain();
			expect((await db.row(file))?.content).toContain("still held after five conflicts");
			// Every aborted marker insert rolled back: the next sweep may win immediately.
			expect(await sweeper.sweepExpiredLeases()).toEqual(["stale-2d"]);
			const sweptRows = await db.sql(`SELECT session_id FROM ${db.leaseTable}`);
			expect(sweptRows.map(row => String(row.session_id)).sort()).toEqual(["#omp-lease-sweep", id]);
		} finally {
			release?.();
		}
	},
);
