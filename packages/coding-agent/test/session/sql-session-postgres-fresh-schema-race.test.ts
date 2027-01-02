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
const SETUP_LOCK = BigInt("0x6f6d705f73657373").toString();
const ID_TABLE_GATE = 118742301;
const UNKNOWN_ID = "01a1f600-0000-7000-8000-000000000000";

function pgState(error: unknown): unknown {
	return typeof error === "object" && error !== null && "errno" in error ? error.errno : undefined;
}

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

function countingSetupLocks(
	client: PostgresStoreClient,
	counted: { locks: number },
	after?: (query: string, error: unknown) => Promise<void>,
): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		...reserveWrapped(client, connection => ({
			unsafe: async (query, values) => {
				if (query.startsWith("SELECT pg_advisory_xact_lock(")) counted.locks++;
				try {
					const result = await connection.unsafe(query, values);
					await after?.(query, undefined);
					return result;
				} catch (err) {
					await after?.(query, err);
					throw err;
				}
			},
		})),
	};
}

async function restrictedLogin(
	roles: { unsafe(query: string): Promise<unknown> },
	drops: AsyncDisposableStack,
	db: { dsn: string; sql: { unsafe(query: string): Promise<unknown> } },
): Promise<{ role: string; url: string }> {
	const role = `omp_fresh_${process.pid}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
	const password = Bun.randomUUIDv7();
	await roles.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
	dropRoleOnDispose(drops, roles, role);
	await db.sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
	const url = new URL(db.dsn);
	url.username = role;
	url.password = password;
	return { role, url: url.href };
}

async function openPastIdTableMadeLate(
	column: "int" | "text",
	sessionIndex = true,
): Promise<{ refused?: unknown; lookup?: unknown }> {
	await using roles = openPostgresAdmin();
	await using drops = new AsyncDisposableStack();
	await using db = await cliDatabase("postgres", URL_ENV ?? "");
	const { role, url } = await restrictedLogin(roles, drops, db);
	await using admin = openPostgresAdmin(new URL(db.dsn).pathname.slice(1));
	await admin.unsafe(`
		CREATE SEQUENCE public.gate_store_creates;
		GRANT USAGE ON SEQUENCE public.gate_store_creates TO ${role};
		CREATE FUNCTION public.gate_store_tables() RETURNS event_trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF current_user = '${role}' THEN
				IF pg_catalog.nextval('public.gate_store_creates'::pg_catalog.regclass) = 2 THEN
					PERFORM pg_catalog.pg_advisory_xact_lock(${ID_TABLE_GATE});
				END IF;
			END IF;
		END $$;
		CREATE EVENT TRIGGER gate_store_tables ON ddl_command_start WHEN TAG IN ('CREATE TABLE')
			EXECUTE FUNCTION public.gate_store_tables();
	`);
	const gate = await admin.reserve();
	const owner = await db.sql.reserve();
	const client = newClient(url);
	try {
		const [{ pid }] = (await gate.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
		await gate.unsafe("BEGIN");
		await gate.unsafe(`SELECT pg_advisory_xact_lock(${ID_TABLE_GATE})`);
		await owner.unsafe("BEGIN");
		await owner.unsafe(`${SESSION_TABLE_DDL}; GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files TO ${role}`);
		const settled = SqlSessionStorage.create({ client, claims: true, createTable: true }).then(
			async store => {
				try {
					return { lookup: await store.findPathsById(UNKNOWN_ID) };
				} finally {
					await store.drain();
				}
			},
			(refused: unknown) => ({ refused }),
		);
		await until(async () => (await db.sql.unsafe(WAITS_ON_TRANSACTION)).length > 0, 20_000);
		await owner.unsafe("COMMIT");
		await until(
			async () =>
				(
					await db.sql.unsafe(
						"SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%omp_session_files_parts%'",
						[pid],
					)
				).length > 0,
			20_000,
		);
		await owner.unsafe(`
			CREATE TABLE omp_session_files_ids (path text PRIMARY KEY, session_id ${column} NOT NULL);
			${sessionIndex ? "CREATE INDEX omp_session_files_sid ON omp_session_files_ids (session_id);" : ""}
			CREATE INDEX omp_session_files_ids_cpath ON omp_session_files_ids (path COLLATE "C");
			GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files_ids TO ${role};
		`);
		await gate.unsafe("COMMIT");
		return await settled;
	} finally {
		gate.release();
		owner.release();
		await client.end();
	}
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

	it.skipIf(skipsWithoutAdmin("fresh-schema race, the id table another owner makes during the retry's lock wait"))(
		"checks an id table another owner makes while the rerun waits for the start-up lock",
		async () => {
			await using roles = openPostgresAdmin();
			await using drops = new AsyncDisposableStack();
			await using db = await cliDatabase("postgres", URL_ENV ?? "");
			const { role, url } = await restrictedLogin(roles, drops, db);
			const owner = await db.sql.reserve();
			const holder = await db.sql.reserve();
			const client = newClient(url);
			try {
				await owner.unsafe("BEGIN");
				await owner.unsafe(
					`${SESSION_TABLE_DDL}; GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files TO ${role}`,
				);
				const settled = rejection(SqlSessionStorage.create({ client, claims: true, createTable: true }));
				await until(async () => (await db.sql.unsafe(WAITS_ON_TRANSACTION)).length > 0, 20_000);
				const [{ pid }] = (await holder.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
				await holder.unsafe("BEGIN");
				const locked = Promise.resolve(holder.unsafe(`SELECT pg_advisory_xact_lock(${SETUP_LOCK})`));
				await until(
					async () =>
						(
							await db.sql.unsafe("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'advisory'", [
								pid,
							])
						).length > 0,
					20_000,
				);
				await owner.unsafe("COMMIT");
				await locked;
				await until(
					async () =>
						(await db.sql.unsafe("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]))
							.length > 0,
					20_000,
				);
				await owner.unsafe(`
					CREATE TABLE omp_session_files_ids (path text PRIMARY KEY, session_id int NOT NULL);
					CREATE INDEX omp_session_files_sid ON omp_session_files_ids (session_id);
					CREATE INDEX omp_session_files_ids_cpath ON omp_session_files_ids (path COLLATE "C");
					GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files_ids TO ${role};
				`);
				await holder.unsafe("COMMIT");
				expect(String(((await settled) as Error | undefined)?.message)).toContain("session_id");
			} finally {
				owner.release();
				holder.release();
				await client.end();
			}
		},
		60_000,
	);

	it.skipIf(skipsWithoutAdmin("fresh-schema race, a privilege lost after a collision"))(
		"refuses at once a collision whose only change since is a lost privilege",
		async () => {
			await using roles = openPostgresAdmin();
			await using drops = new AsyncDisposableStack();
			await using db = await cliDatabase("postgres", URL_ENV ?? "");
			const setup = newClient(db.dsn);
			try {
				await (await SqlSessionStorage.create({ client: setup, claims: true, createTable: true })).drain();
			} finally {
				await setup.end();
			}
			const { role, url } = await restrictedLogin(roles, drops, db);
			await db.sql.unsafe(`
				DROP TABLE omp_session_files_ids;
				CREATE TYPE omp_session_files_ids AS ENUM ('value');
				GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
			`);
			const client = newClient(url);
			const counted = { locks: 0 };
			let collided = false;
			let revoked = false;
			try {
				const store = countingSetupLocks(client, counted, async (query, error) => {
					if (pgState(error) === "42710") collided = true;
					if (query === "ROLLBACK" && collided && !revoked) {
						revoked = true;
						await db.sql.unsafe(`REVOKE CREATE ON SCHEMA public FROM ${role}`);
					}
				});
				const refused = await rejection(
					SqlSessionStorage.create({ client: store, claims: true, createTable: true }),
				);
				expect({ state: pgState(refused), revoked, locks: counted.locks }).toEqual({
					state: "42710",
					revoked: true,
					locks: 1,
				});
			} finally {
				await client.end();
			}
		},
		60_000,
	);

	it.skipIf(skipsWithoutAdmin("fresh-schema race, a malformed id table another owner makes after the locked reads"))(
		"checks an id table another owner makes after the rerun's locked reads and before its id table statements",
		async () => {
			const { refused } = await openPastIdTableMadeLate("int");
			expect(String((refused as Error | undefined)?.message)).toContain("session_id");
		},
		60_000,
	);

	it.skipIf(skipsWithoutAdmin("fresh-schema race, a valid id table another owner makes after the locked reads"))(
		"keeps id lookup on a valid id table another owner makes after the rerun's locked reads",
		async () => {
			expect(await openPastIdTableMadeLate("text")).toEqual({ lookup: [] });
		},
		60_000,
	);

	it.skipIf(skipsWithoutAdmin("fresh-schema race, an id table without its index another owner makes late"))(
		"refuses an id table without a session_id index another owner makes after the rerun's locked reads",
		async () => {
			for (const column of ["int", "text"] as const) {
				const { refused } = await openPastIdTableMadeLate(column, false);
				expect({ column, refused: String((refused as Error | undefined)?.message) }).toEqual({
					column,
					refused: expect.stringContaining("omp_session_files_ids has no index led by session_id"),
				});
			}
		},
		60_000,
	);
});
