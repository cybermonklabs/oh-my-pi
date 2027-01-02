import { describe, expect, it } from "bun:test";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { dropRoleOnDispose, openPostgresAdmin, skipsWithoutAdmin } from "../helpers/postgres-admin";
import { cliDatabase, rejection, reserveWrapped, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const STORES = 8;
const TABLES = [
	"omp_session_files",
	"omp_session_files_blobs",
	"omp_session_files_ids",
	"omp_session_files_parts",
	"omp_session_files_refs",
	"omp_session_leases",
];
const SESSION_TABLE_DDL =
	"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL, " +
	"title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)";
const WAITS_ON_TRANSACTION =
	"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'transactionid'";

function newClient(dsn: string): PostgresStoreClient {
	return new PostgresStoreClient(dsn, { max: 2, idleTimeoutSeconds: 60 });
}

function openStores(
	dsn: string,
	count = STORES,
): { clients: PostgresStoreClient[]; opens: Promise<SqlSessionStorage>[] } {
	const clients = Array.from({ length: count }, () => newClient(dsn));
	return {
		clients,
		opens: clients.map(client => SqlSessionStorage.create({ client, claims: true, createTable: true })),
	};
}

async function closeStores(clients: PostgresStoreClient[], opens: Promise<SqlSessionStorage>[]): Promise<void> {
	for (const opened of await Promise.allSettled(opens)) {
		if (opened.status === "fulfilled") await opened.value.drain();
	}
	await Promise.all(clients.map(client => client.end()));
}

function countingSetupLocks(client: PostgresStoreClient, counted: { locks: number }): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		...reserveWrapped(client, connection => ({
			unsafe: (query, values) => {
				if (query.startsWith("SELECT pg_advisory_xact_lock(")) counted.locks++;
				return connection.unsafe(query, values);
			},
		})),
	};
}

async function tableNames(db: { sql: { unsafe(query: string): Promise<unknown> } }): Promise<string[]> {
	const rows = (await db.sql.unsafe(
		"SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'omp\\_%' ORDER BY 1",
	)) as Array<{ tablename: string }>;
	return rows.map(row => row.tablename);
}

describe.skipIf(!URL_ENV)("SQL session stores opening at once on an empty PostgreSQL database", () => {
	it("all open, and make every table, when nothing else makes one", async () => {
		await using db = await cliDatabase("postgres", URL_ENV ?? "");
		const { clients, opens } = openStores(db.dsn);
		try {
			const opened = await Promise.allSettled(opens);
			expect(opened.filter(result => result.status === "rejected")).toEqual([]);
			expect(await tableNames(db)).toEqual(TABLES);
		} finally {
			await closeStores(clients, opens);
		}
	}, 60_000);

	it("all open when another client makes the session table in a transaction that commits while they make theirs", async () => {
		await using db = await cliDatabase("postgres", URL_ENV ?? "");
		const outside = await db.sql.reserve();
		let clients: PostgresStoreClient[] = [];
		let opens: Promise<SqlSessionStorage>[] = [];
		try {
			await outside.unsafe("BEGIN");
			await outside.unsafe(SESSION_TABLE_DDL);
			({ clients, opens } = openStores(db.dsn));
			await until(async () => (await db.sql.unsafe(WAITS_ON_TRANSACTION)).length > 0, 20_000);
			await outside.unsafe("COMMIT");
			const opened = await Promise.allSettled(opens);
			expect(
				opened.flatMap(result => (result.status === "rejected" ? [String(result.reason?.message)] : [])),
			).toEqual([]);
			expect(await tableNames(db)).toEqual(TABLES);
		} finally {
			outside.release();
			await closeStores(clients, opens);
		}
	}, 60_000);

	it("runs a failing byte_len backfill once", async () => {
		await using db = await cliDatabase("postgres", URL_ENV ?? "");
		await db.sql.unsafe(`
			CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL,
				title TEXT, title_source TEXT, title_updated_at TEXT);
			INSERT INTO omp_session_files VALUES ('legacy', 'sample', 1, NULL, NULL, NULL);
			CREATE SEQUENCE probe_ticks;
			CREATE TABLE probe_audit (id integer PRIMARY KEY);
			INSERT INTO probe_audit VALUES (1);
			CREATE FUNCTION probe_backfill() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				PERFORM nextval('public.probe_ticks'::regclass);
				INSERT INTO public.probe_audit VALUES (1);
				RETURN NEW;
			END $$;
			CREATE TRIGGER probe_backfill BEFORE UPDATE ON omp_session_files
				FOR EACH ROW EXECUTE FUNCTION probe_backfill();
		`);
		const client = newClient(db.dsn);
		try {
			const refused = await rejection(SqlSessionStorage.create({ client, claims: true, createTable: true }));
			expect(String((refused as Error).message)).toContain("probe_audit_pkey");
		} finally {
			await client.end();
		}
		const [ticks] = (await db.sql.unsafe("SELECT last_value, is_called FROM probe_ticks")) as Array<{
			last_value: string | number;
			is_called: boolean;
		}>;
		expect({ runs: Number(ticks?.last_value), called: ticks?.is_called }).toEqual({ runs: 1, called: true });
	}, 60_000);

	it("refuses at once a same-named type that is no table", async () => {
		await using db = await cliDatabase("postgres", URL_ENV ?? "");
		await db.sql.unsafe("CREATE TYPE omp_session_files AS ENUM ('value')");
		const client = newClient(db.dsn);
		const counted = { locks: 0 };
		try {
			const refused = await rejection(
				SqlSessionStorage.create({ client: countingSetupLocks(client, counted), claims: true, createTable: true }),
			);
			expect(refused).toBeInstanceOf(Error);
		} finally {
			await client.end();
		}
		expect(counted.locks).toBe(1);
	}, 60_000);

	it.skipIf(skipsWithoutAdmin("fresh-schema race, the id table another owner makes meanwhile"))(
		"checks an id table another owner makes while a login that does not own it makes its tables",
		async () => {
			await using roles = openPostgresAdmin();
			await using drops = new AsyncDisposableStack();
			await using db = await cliDatabase("postgres", URL_ENV ?? "");
			const role = `omp_fresh_ids_${process.pid}_${Date.now().toString(36)}`;
			const password = Bun.randomUUIDv7();
			await roles.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
			dropRoleOnDispose(drops, roles, role);
			await using admin = openPostgresAdmin(new URL(db.dsn).pathname.slice(1));
			await admin.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
			const url = new URL(db.dsn);
			url.username = role;
			url.password = password;
			const outside = await admin.reserve();
			const client = newClient(url.href);
			try {
				await outside.unsafe("BEGIN");
				await outside.unsafe(`
					CREATE TABLE omp_session_files_ids (path text PRIMARY KEY, session_id int NOT NULL);
					CREATE INDEX omp_session_files_sid ON omp_session_files_ids (session_id);
					CREATE INDEX omp_session_files_ids_cpath ON omp_session_files_ids (path COLLATE "C");
					GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files_ids TO ${role};
				`);
				const open = SqlSessionStorage.create({ client, claims: true, createTable: true });
				const settled = rejection(open);
				await until(async () => (await db.sql.unsafe(WAITS_ON_TRANSACTION)).length > 0, 20_000);
				await outside.unsafe("COMMIT");
				expect(String(((await settled) as Error | undefined)?.message)).toContain("session_id");
			} finally {
				outside.release();
				await client.end();
			}
		},
		60_000,
	);
});
