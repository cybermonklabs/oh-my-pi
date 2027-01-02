/**
 * A live MySQL lease stays held, and unswept, through the hour that New York's clocks repeat on 2024-11-03, whichever
 * build wrote its heartbeat and whichever reads it. MySQL's `UNIX_TIMESTAMP(NOW())` stores a time in that hour as the
 * epoch of one of its two passes (with a named zone, the first: a heartbeat in the second pass is stored an hour
 * early), and earlier builds write and read lease times with it.
 *
 * - This build's heartbeat at 01:59:50.5 EST is not expired to this build at 02:00:05.5 EST, so it cannot take the
 *   lease (an earlier build read it as an hour old).
 * - An earlier build's heartbeat at 01:30:00.5 EST is not expired to this build fifteen seconds later.
 * - A heartbeat written at 01:30:00.5 EDT but stored as the epoch of 01:30:00.5 EST, as MySQL's `SYSTEM` zone can
 *   store it, is not expired to this build fifteen seconds later.
 * - This build's heartbeat at 01:30:00.5 EST is not expired to an earlier build's check fifteen seconds later.
 * - A lease with a 24-hour expiry whose heartbeat fell at 01:30:00.5 EST is not swept 23.5 hours later.
 * - The lease row read for a report, of a heartbeat at 01:30:00.5 EDT read at 01:30:15.5 EST, gives the read's UTC
 *   time and the first millisecond at which this build takes the lease: a window past 01:30:00.5 EST.
 * - A release of that lease whose delete gave up stays listed until then: about an hour and a window.
 *
 * Controls: the same instants in UTC (the lease stays held, the report reads it as expired a window after the
 * heartbeat, the release is listed for a window), and reads past the expiry (this build takes the lease, the earlier
 * build's check reads it as stale, the sweep deletes it). A test server need not have loaded its zone tables, so each
 * case writes a zone with New York's 2024 rules to them. MySQL only, when `OMP_TEST_SQL_MYSQL_URL` names a throwaway
 * database.
 */
import { describe, expect, test } from "bun:test";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	until,
} from "./sql-session-lease-fixture";

const ID = ["01a1f000", "0000", "7000", "8000", "00000000dc71"].join("-");
/** Unix seconds of 01:59:50.5 EST on 2024-11-03 in America/New_York: the second pass of the hour that repeats. */
const HEARTBEAT_S = 1730617190.5;
/** Fifteen seconds later, 02:00:05.5 EST, an hour that happens once. */
const SOON_S = HEARTBEAT_S + 15;
/** Past the lease's expiry. */
const EXPIRED_S = HEARTBEAT_S + STILL.expiryMs / 1000 + 100;
/** Unix seconds of 01:30:00.5 EST on 2024-11-03, mid-way through the hour's second pass. */
const SECOND_PASS_S = 1730615400.5;
/** Unix seconds of 01:30:00.5 EDT on 2024-11-03, the same local time in the hour's first pass. */
const FIRST_PASS_S = SECOND_PASS_S - 3600;
/** The clock earlier builds write and read lease times with on MySQL. */
const EARLIER_CLOCK = "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)";
const HOUR_S = 3600;
/** A lease whose expiry is the sweep's 24 hours, and whose heartbeat does not run in a test. */
const DAY_LEASE = { expiryMs: 24 * HOUR_S * 1000, heartbeatMs: 12 * HOUR_S * 1000 };

/**
 * A time zone on `db`'s MySQL server with America/New_York's 2024 rules: EDT (four hours behind UTC) from 2024-03-10 07:00 UTC, EST
 * (five hours behind UTC) from 2024-11-03 06:00 UTC. A test server need not have loaded its zone tables, so the zone is written to
 * them under a name of its own, and taken out of them when disposed.
 */
async function newYork2024(db: LeaseDb): Promise<AsyncDisposable & { name: string }> {
	const id = 900_000 + Math.floor(Math.random() * 90_000);
	const name = `omp_test_new_york_${id}`;
	const tables = ["time_zone_transition", "time_zone_transition_type", "time_zone_name", "time_zone"];
	await db.sql("INSERT INTO mysql.time_zone (Time_zone_id, Use_leap_seconds) VALUES (@1, 'N')", [id]);
	await db.sql("INSERT INTO mysql.time_zone_name (Name, Time_zone_id) VALUES (@1, @2)", [name, id]);
	await db.sql(
		"INSERT INTO mysql.time_zone_transition_type (Time_zone_id, Transition_type_id, `Offset`, Is_DST, Abbreviation) VALUES (@1, 0, -14400, 1, 'EDT'), (@2, 1, -18000, 0, 'EST')",
		[id, id],
	);
	await db.sql(
		"INSERT INTO mysql.time_zone_transition (Time_zone_id, Transition_time, Transition_type_id) VALUES (@1, 1710054000, 0), (@2, 1730613600, 1)",
		[id, id],
	);
	return {
		name,
		async [Symbol.asyncDispose]() {
			for (const table of tables) await db.sql(`DELETE FROM mysql.${table} WHERE Time_zone_id = @1`, [id]);
		},
	};
}

/**
 * `client` with MySQL's clock fixed for every statement the store sends: the connection each runs on first sets
 * `time_zone` to `zone` and `timestamp` to `seconds`, which `NOW()` and `UTC_TIMESTAMP()` then read, and sets both
 * back after.
 */
function pinnedClock(client: SqlSessionStorageClient, seconds: number, zone: string): SqlSessionStorageClient {
	const pin = `SET time_zone = '${zone}', timestamp = ${seconds}`;
	const unpin = "SET time_zone = DEFAULT, timestamp = DEFAULT";
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("the MySQL client reserves a connection");
	return {
		options: client.options,
		async unsafe(query, values) {
			const connection = await reserve();
			try {
				await connection.unsafe(pin);
				return await connection.unsafe(query, values);
			} finally {
				await connection.unsafe(unpin);
				await connection.release();
			}
		},
		transaction: callback =>
			client.transaction(async transaction => {
				await transaction.unsafe(pin);
				try {
					await callback(transaction);
				} finally {
					await transaction.unsafe(unpin).catch(() => undefined);
				}
			}),
		async reserve() {
			const connection = await reserve();
			await connection.unsafe(pin);
			return {
				unsafe: (query, values) => connection.unsafe(query, values),
				release: async () => {
					await connection.unsafe(unpin);
					await connection.release();
				},
				close: () => connection.close(),
			};
		},
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

/**
 * Run `query` (`?` placeholders) as an earlier build's store would, on a connection whose clock is pinned at `seconds`
 * in `zone`.
 */
async function asEarlierBuild(
	db: LeaseDb,
	seconds: number,
	zone: string,
	query: string,
	values: unknown[],
): Promise<Array<Record<string, unknown>>> {
	let pinned: SqlSessionStorageClient | undefined;
	await db.open({ lease: STILL, load: false, wrap: client => (pinned = pinnedClock(client, seconds, zone)) });
	if (!pinned) throw new Error("the store opened without a client");
	return (await pinned.unsafe(query, values)) as unknown as Array<Record<string, unknown>>;
}

describe("a live MySQL lease stays held through the hour New York's clocks repeat, whichever build reads it", () => {
	const mysql = LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
	const expiry = STILL.expiryMs;
	// The expiry controls show that a taker can take the lease, and that an earlier build reads a heartbeat as stale.
	// `stored`, where a row has it, is what the lease row's heartbeat is set to after the holder's claim, as SQL.
	const takes: Array<{
		leg: string;
		newYork: boolean;
		heldAt: number;
		stored?: string;
		takerAt: number;
		taken: boolean;
	}> = [
		{
			leg: "this build's heartbeat at 01:59:50.5 EST, the hour's second pass, read by this build at 02:00:05.5 EST",
			newYork: true,
			heldAt: HEARTBEAT_S,
			takerAt: SOON_S,
			taken: false,
		},
		{
			leg: "an earlier build's heartbeat at 01:30:00.5 EST, the hour's second pass, read by this build 15 s later",
			newYork: true,
			heldAt: SECOND_PASS_S,
			stored: EARLIER_CLOCK,
			takerAt: SECOND_PASS_S + 15,
			taken: false,
		},
		{
			leg: "a heartbeat at 01:30:00.5 EDT stored as 01:30:00.5 EST's epoch (MySQL's SYSTEM zone), read 15 s later",
			newYork: true,
			heldAt: FIRST_PASS_S,
			stored: String(Math.round(SECOND_PASS_S * 1000)),
			takerAt: FIRST_PASS_S + 15,
			taken: false,
		},
		{
			leg: "control: this build's heartbeat and its reader at the first row's instants in UTC",
			newYork: false,
			heldAt: HEARTBEAT_S,
			takerAt: SOON_S,
			taken: false,
		},
		{
			leg: "control: this build's heartbeat at 01:59:50.5 EST, read by this build past the expiry",
			newYork: true,
			heldAt: HEARTBEAT_S,
			takerAt: EXPIRED_S,
			taken: true,
		},
	];
	for (const { leg, newYork, heldAt, stored, takerAt, taken } of takes) {
		test.skipIf(!mysql?.url)(`${leg}, on mysql`, async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			await using zone = await newYork2024(db);
			const zoneName = newYork ? zone.name : "+00:00";
			const file = db.dir.join("sessions", "lease-clock.jsonl");
			const holder = await db.open({ lease: STILL, wrap: client => pinnedClock(client, heldAt, zoneName) });
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			if (stored) {
				const heartbeat = `UPDATE ${db.leaseTable} SET heartbeat_at = ${stored} WHERE session_id = ?`;
				await asEarlierBuild(db, heldAt, zoneName, heartbeat, [ID]);
			}

			const taker = await db.open({ lease: STILL, wrap: client => pinnedClock(client, takerAt, zoneName) });
			const takerRelease = await taker.acquireSessionClaim?.(ID, file, { waitMs: 500 });

			expect({ taken: typeof takerRelease === "function" }).toEqual({ taken });
			takerRelease?.();
			release?.();
		});
	}

	const reads = [
		{
			leg: "this build's heartbeat at 01:30:00.5 EST, the hour's second pass, read by an earlier build 15 s later",
			newYork: true,
			readAt: SECOND_PASS_S + 15,
			stale: 0,
		},
		{
			leg: "control: this build's heartbeat and the earlier build's read at the same instants in UTC",
			newYork: false,
			readAt: SECOND_PASS_S + 15,
			stale: 0,
		},
		{
			leg: "control: this build's heartbeat at 01:30:00.5 EST, read by an earlier build past the expiry",
			newYork: true,
			readAt: SECOND_PASS_S + expiry / 1000 + 100,
			stale: 1,
		},
	];
	for (const { leg, newYork, readAt, stale } of reads) {
		test.skipIf(!mysql?.url)(`${leg}, on mysql`, async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			await using zone = await newYork2024(db);
			const zoneName = newYork ? zone.name : "+00:00";
			const file = db.dir.join("sessions", "lease-clock.jsonl");
			const holder = await db.open({ lease: STILL, wrap: client => pinnedClock(client, SECOND_PASS_S, zoneName) });
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();

			// An earlier build's claim reads a lease row as stale with this test.
			const check =
				`SELECT CASE WHEN (heartbeat_at < ${EARLIER_CLOCK} - ${expiry} ` +
				`OR heartbeat_at > ${EARLIER_CLOCK} + ${expiry}) THEN 1 ELSE 0 END AS stale ` +
				`FROM ${db.leaseTable} WHERE session_id = ?`;
			const [row] = await asEarlierBuild(db, readAt, zoneName, check, [ID]);

			expect({ stale: Number(row?.stale) }).toEqual({ stale });
			release?.();
		});
	}

	// The sweep deletes a lease whose heartbeat is at least 24 hours old: one with a 24-hour expiry is live until then.
	const sweeps = [
		{ leg: "is not swept 23.5 hours later", sweptAt: SECOND_PASS_S + 23.5 * HOUR_S, swept: false },
		{ leg: "control: is swept 25 hours later", sweptAt: SECOND_PASS_S + 25 * HOUR_S, swept: true },
	];
	for (const { leg, sweptAt, swept } of sweeps) {
		test.skipIf(!mysql?.url)(`a 24-hour lease's heartbeat at 01:30:00.5 EST ${leg}, on mysql`, async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			await using zone = await newYork2024(db);
			const file = db.dir.join("sessions", "lease-clock.jsonl");
			const holder = await db.open({
				lease: DAY_LEASE,
				wrap: client => pinnedClock(client, SECOND_PASS_S, zone.name),
			});
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();

			const sweeper = await db.open({
				lease: DAY_LEASE,
				load: false,
				wrap: client => pinnedClock(client, sweptAt, zone.name),
			});
			const deleted = await sweeper.sweepExpiredLeases();

			expect({ ran: deleted !== undefined, swept: deleted?.includes(ID) ?? false }).toEqual({ ran: true, swept });
			release?.();
		});
	}

	// The lease row read for a report gives the read's UTC time and the first millisecond at which this build takes the
	// lease: a taker one millisecond before it is refused, and one at it takes the lease. In the last two rows only the
	// clock the store writes keeps the heartbeat at the read, as it reads a time in the second pass as the same local
	// time in the first. Where that clock reads the UTC time instead (MariaDB 11.7 and later), the heartbeat is expired
	// at the read, and the takeover's first millisecond is `orUtc`.
	const reports: Array<{
		leg: string;
		newYork: boolean;
		lease: { expiryMs: number; heartbeatMs: number };
		heldAt: number;
		readAt: number;
		firstTaken: number;
		orUtc?: number;
	}> = [
		{
			leg: "a heartbeat at 01:30:00.5 EDT, the hour's first pass, read at 01:30:15.5 EST, in its second",
			newYork: true,
			lease: STILL,
			heldAt: FIRST_PASS_S,
			readAt: SECOND_PASS_S + 15,
			// This build keeps the heartbeat for a window past the same local time in the second pass.
			firstTaken: SECOND_PASS_S * 1000 + expiry + 1,
		},
		{
			leg: "control: a heartbeat and a read at the same instants in UTC, a window after which it expired",
			newYork: false,
			lease: STILL,
			heldAt: FIRST_PASS_S,
			readAt: SECOND_PASS_S + 15,
			firstTaken: FIRST_PASS_S * 1000 + expiry + 1,
		},
		{
			leg: "a heartbeat at 00:55:00.5 EDT, before the repeated hour, read at 01:02:00.5 EST, which the written clock reads as 01:02:00.5 EDT",
			newYork: true,
			lease: STILL,
			heldAt: FIRST_PASS_S - 2100,
			readAt: SECOND_PASS_S - 1680,
			// Kept until the written clock leaves the window, at 01:05:00.501 EST.
			firstTaken: (FIRST_PASS_S - 2100) * 1000 + expiry + 1 + HOUR_S * 1000,
			orUtc: (FIRST_PASS_S - 2100) * 1000 + expiry + 1,
		},
		{
			leg: "a 24-hour lease's heartbeat at 02:30:00.5 EDT the day before, read at 01:45:00.5 EST, which the written clock reads as 01:45:00.5 EDT",
			newYork: true,
			lease: DAY_LEASE,
			heldAt: SECOND_PASS_S - 24 * HOUR_S,
			readAt: SECOND_PASS_S + 900,
			// Kept until the written clock leaves the second pass, at 02:00:00.000 EST.
			firstTaken: (SECOND_PASS_S + 1799.5) * 1000,
			orUtc: SECOND_PASS_S * 1000 + 1,
		},
	];
	for (const { leg, newYork, lease: leaseOptions, heldAt, readAt, firstTaken, orUtc } of reports) {
		test.skipIf(!mysql?.url)(`the lease row read for a report: ${leg}, on mysql`, async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			await using zone = await newYork2024(db);
			const zoneName = newYork ? zone.name : "+00:00";
			const file = db.dir.join("sessions", "lease-clock.jsonl");
			const [clock] = await asEarlierBuild(db, SECOND_PASS_S, zone.name, `SELECT ${EARLIER_CLOCK} AS written`, []);
			const writesFirstPass = Number(clock?.written) === FIRST_PASS_S * 1000;
			const holder = await db.open({ lease: leaseOptions, wrap: client => pinnedClock(client, heldAt, zoneName) });
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();

			const reader = await db.open({
				lease: leaseOptions,
				load: false,
				wrap: client => pinnedClock(client, readAt, zoneName),
			});
			const lease = await reader.readLease(ID);
			const takenAt = async (ms: number): Promise<boolean> => {
				const taker = await db.open({
					lease: leaseOptions,
					wrap: client => pinnedClock(client, ms / 1000, zoneName),
				});
				const taken = await taker.acquireSessionClaim?.(ID, file, { waitMs: 500 });
				taken?.();
				return typeof taken === "function";
			};
			const reported = Number(lease?.expiry);

			expect({
				readAt: lease?.readAt,
				expiry: lease?.expiry,
				takenJustBefore: await takenAt(reported - 1),
				takenAt: await takenAt(reported),
			}).toEqual({
				readAt: String(readAt * 1000),
				expiry: String(writesFirstPass || orUtc === undefined ? firstTaken : orUtc),
				takenJustBefore: false,
				takenAt: true,
			});
			release?.();
		});
	}

	// A release whose delete gave up stays listed while this build's takeover keeps the row.
	const releases = [
		{
			leg: "a heartbeat at 01:30:00.5 EDT, the hour's first pass, stays listed for a window past the same local time in the second pass",
			newYork: true,
			listedMs: HOUR_S * 1000 + expiry,
		},
		{
			leg: "control: a heartbeat at the same instant in UTC is listed for a window",
			newYork: false,
			listedMs: expiry,
		},
	];
	for (const { leg, newYork, listedMs } of releases) {
		test.skipIf(!mysql?.url)(
			`a release whose delete gave up: ${leg}, on mysql`,
			async () => {
				await using db = await openLeaseDb("mysql", mysql?.url ?? "");
				await using zone = await newYork2024(db);
				const zoneName = newYork ? zone.name : "+00:00";
				const file = db.dir.join("sessions", "lease-clock.jsonl");
				const releaseDelete = new RegExp(`^DELETE FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = `);
				let gate: GatedClient | undefined;
				const holder = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(pinnedClock(client, FIRST_PASS_S, zoneName), releaseDelete, "before");
						return gate.client;
					},
				});
				if (!gate) throw new Error("the store's client was not gated");
				const release = await holder.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				gate.close();
				try {
					const releasedAt = Date.now();
					release?.();
					await holder.drain();
					const drainedAt = Date.now();
					// The release's delete waits at the gate, not yet sent, and the release stopped waiting for it.
					await gate.paused();
					const [report, ...more] = holder.unconfirmedReleases();
					const expiresBy = report?.expiresBy ?? 0;
					expect({
						more,
						reason: report?.reason,
						// Counted from when the store stopped waiting, as late as it kept the row then.
						listed: releasedAt + listedMs < expiresBy && expiresBy <= drainedAt + listedMs + 1,
					}).toEqual({ more: [], reason: "timeout", listed: true });

					gate.open();
					await until(() => holder.unconfirmedReleases().length === 0, 10_000, {
						what: "the held delete to land",
					});
				} finally {
					// A failed check lets the held delete go too, so the tables can be dropped.
					gate.open();
				}
			},
			30_000,
		);
	}
});
