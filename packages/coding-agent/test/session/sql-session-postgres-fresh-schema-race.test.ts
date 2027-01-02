/**
 * Stores that open at the same moment on an empty PostgreSQL database, while
 * something that does not take the store's start-up lock makes the same
 * tables: the schema docs/session.md gives, applied by a deploy step, or
 * another client. PostgreSQL then refuses the store's `CREATE TABLE IF NOT
 * EXISTS` of a table the other transaction made and had not committed yet
 * (SQLSTATE 23505 on `pg_type_typname_nsp_index`, or 42P07), and before the
 * fix the agent exited at its first launch with "the session database could
 * not be opened". Runs when `OMP_TEST_SQL_POSTGRES_URL` names a database on a
 * server whose login may create databases.
 */
import { describe, expect, it } from "bun:test";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { cliDatabase, until } from "./sql-session-lease-fixture";

const URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const STORES = 8;
const TABLES = [
	"omp_session_files",
	"omp_session_files_blobs",
	"omp_session_files_ids",
	"omp_session_files_parts",
	"omp_session_files_refs",
	"omp_session_leases",
];

/** Open {@link STORES} stores as the CLI does, each on a client of its own, all at once. */
function openStores(dsn: string): { clients: PostgresStoreClient[]; opens: Promise<SqlSessionStorage>[] } {
	const clients = Array.from(
		{ length: STORES },
		() => new PostgresStoreClient(dsn, { max: 2, idleTimeoutSeconds: 60 }),
	);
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

describe.skipIf(!URL)("SQL session stores opening at once on an empty PostgreSQL database", () => {
	it("all open, and make every table, when nothing else makes one", async () => {
		await using db = await cliDatabase("postgres", URL ?? "");
		const { clients, opens } = openStores(db.dsn);
		try {
			const opened = await Promise.allSettled(opens);
			expect(opened.filter(result => result.status === "rejected")).toEqual([]);
			const rows = await db.sql.unsafe("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
			expect(rows.map((row: { tablename: string }) => row.tablename)).toEqual(TABLES);
		} finally {
			await closeStores(clients, opens);
		}
	}, 60_000);

	it("all open when another client makes the session table in a transaction that commits while they make theirs", async () => {
		// If this regresses, an agent whose first launch meets a schema being applied exits 1 with
		// "duplicate key value violates unique constraint pg_type_typname_nsp_index" (23505).
		await using db = await cliDatabase("postgres", URL ?? "");
		const outside = await db.sql.reserve();
		let clients: PostgresStoreClient[] = [];
		let opens: Promise<SqlSessionStorage>[] = [];
		try {
			await outside.unsafe("BEGIN");
			await outside.unsafe(
				"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL, " +
					"title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)",
			);
			({ clients, opens } = openStores(db.dsn));
			await until(
				async () =>
					(
						await db.sql.unsafe(
							"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'transactionid'",
						)
					).length > 0,
				20_000,
			);
			await outside.unsafe("COMMIT");
			const opened = await Promise.allSettled(opens);
			expect(
				opened.flatMap(result => (result.status === "rejected" ? [String(result.reason?.message)] : [])),
			).toEqual([]);
			const rows = await db.sql.unsafe("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
			expect(rows.map((row: { tablename: string }) => row.tablename)).toEqual(TABLES);
		} finally {
			outside.release();
			await closeStores(clients, opens);
		}
	}, 60_000);
});
