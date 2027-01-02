/**
 * A blob row's age is judged by the database's clock at both ends: the insert stamps `created_ms`, and `omp gc`'s
 * sweep and a session delete compare it with the database's time less their grace. A writer whose clock is seven
 * minutes behind, or a collector or deleter whose clock is seven minutes ahead, must not age a blob written seconds
 * ago past a five-minute grace. Controls: both clocks right (the blob stays), and a row ten minutes old by the
 * database's clock (it goes, so the sweep and the delete can delete). On MySQL the database's clock is the epoch
 * whatever the session's time zone: a row stamped in the hour a change to standard time repeats gets that instant's
 * epoch, not the hour's first pass. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { DB_NOW, LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./session/sql-session-lease-fixture";

/** How far the skewed clock is off: more than the five-minute grace of gc and of a session delete. */
const SKEW_MS = 7 * 60_000;
const LEGS = ["the writer's clock 7 minutes behind", "the judging clock 7 minutes ahead", "control: clocks right"];

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-sql-clock-"));
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	resolveSpy?.mockRestore();
	resolveSpy = undefined;
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

/** Run `body` with `Date.now` off by `offsetMs`, as a process whose clock is that far off reads it. */
async function withClockOff<T>(offsetMs: number, body: () => Promise<T>): Promise<T> {
	if (offsetMs === 0) return body();
	const realNow = Date.now.bind(Date);
	const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
	try {
		return await body();
	} finally {
		clock.mockRestore();
	}
}

/** Store `label`'s bytes as a blob through the store's own writer, its clock `offsetMs` off; answers the hash. */
async function storeBlob(store: SqlSessionStorage, label: string, offsetMs: number): Promise<string> {
	const bytes = Buffer.from(`blob clock ${label}`);
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	await withClockOff(offsetMs, async () => {
		store.blobTier.store(hash, bytes, "image/png");
		await store.drain();
	});
	return hash;
}

async function hasRow(db: LeaseDb, hash: string): Promise<boolean> {
	const [row] = await db.sql(`SELECT COUNT(*) AS n FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
	return Number(row?.n) === 1;
}

/** Make the blob row of `hash` ten minutes old by the database's clock. */
async function ageTenMinutes(db: LeaseDb, hash: string): Promise<void> {
	await db.sql(`UPDATE ${db.table}_blobs SET created_ms = ${DB_NOW[db.adapter]} - @1 WHERE sha256 = @2`, [
		10 * 60_000,
		hash,
	]);
}

/** Unix seconds of 01:30:00.5 EST on 2024-11-03 in America/New_York: the second pass of the hour that repeats. */
const REPEATED_HOUR_S = 1730615400.5;
/** Unix seconds of 07:00:00.5 EDT on 2024-11-02 in America/New_York, an hour that happens once. */
const ONCE_HOUR_S = 1730545200.5;

/**
 * A time zone on `db`'s MySQL server with America/New_York's 2024 rules: EDT (UTC-4) from 2024-03-10 07:00 UTC, EST
 * (UTC-5) from 2024-11-03 06:00 UTC. A test server need not have loaded its zone tables, so the zone is written to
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

describe("a blob row's age is the database's clock's", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const leg of [...LEGS, "control: the row ten minutes old by the database's clock"]) {
			test.skipIf(!url)(
				`omp gc --blobs and a blob no session names, stored seconds ago, ${leg}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					resolveSpy?.mockRestore();
					resolveSpy = spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
					const plain = path.join(getSessionsDir(root), "--project--", "2026-12-05T00-00-00-000Z_plain.jsonl");
					await store.writeText(plain, transcript("plain", "no blob"));
					await store.drain();
					const hash = await storeBlob(store, `gc ${leg}`, leg === LEGS[0] ? -SKEW_MS : 0);
					if (leg.includes("ten minutes")) await ageTenMinutes(db, hash);
					const skew = leg === LEGS[1] ? SKEW_MS : 0;
					// gc refuses to delete anything when it cannot identify the local blob directory.
					await fs.mkdir(path.join(root, "blobs"), { recursive: true });

					const gc = () => runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });
					const result = await withClockOff(skew, gc);

					const deletes = leg.includes("ten minutes");
					expect({
						errors: result.blobs?.errors,
						deleted: result.blobs?.table?.deleted,
						kept: await hasRow(db, hash),
					}).toEqual({ errors: [], deleted: deletes ? 1 : 0, kept: !deletes });
				},
			);

			test.skipIf(!url)(
				`a session delete and the blob only that session named, stored seconds ago, ${leg}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					const hash = await storeBlob(store, `delete ${leg}`, leg === LEGS[0] ? -SKEW_MS : 0);
					const file = db.dir.join("sessions", "named.jsonl");
					await store.writeText(file, transcript("named", `blob:sha256:${hash}`));
					await store.drain();
					// The premise: the session's reference row names the blob, so the delete judges the blob's row.
					const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]);
					expect(refs.map(row => String(row.sha256))).toEqual([hash]);
					if (leg.includes("ten minutes")) await ageTenMinutes(db, hash);

					await withClockOff(leg === LEGS[1] ? SKEW_MS : 0, () => store.unlink(file));

					expect(await db.row(file)).toBeUndefined();
					expect(await hasRow(db, hash)).toBe(!leg.includes("ten minutes"));
				},
			);
		}
	}
});

describe("the database's clock on MySQL is the epoch, whatever the session's time zone", () => {
	const mysql = LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
	const rows = [
		{
			leg: "01:30:00.5 EST on 2024-11-03 in New York's 2024 zone, the second pass of the hour that repeats",
			seconds: REPEATED_HOUR_S,
			newYork: true,
		},
		{
			leg: "control: 07:00:00.5 EDT on 2024-11-02 in New York's 2024 zone, an hour that happens once",
			seconds: ONCE_HOUR_S,
			newYork: true,
		},
		{ leg: "control: the repeated hour's instant in UTC", seconds: REPEATED_HOUR_S, newYork: false },
	];
	for (const { leg, seconds, newYork } of rows) {
		test.skipIf(!mysql?.url)(
			`a blob row stored at ${leg} is stamped with that instant's epoch, on mysql`,
			async () => {
				await using db = await openLeaseDb("mysql", mysql?.url ?? "");
				await using zone = await newYork2024(db);
				const zoneName = newYork ? zone.name : "+00:00";
				const store = await db.open({ claims: false, wrap: client => pinnedClock(client, seconds, zoneName) });
				const hash = await storeBlob(store, `pinned ${leg}`, 0);

				const [row] = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
				expect(Number(row?.created_ms)).toBe(Math.round(seconds * 1000));
			},
		);
	}
});
