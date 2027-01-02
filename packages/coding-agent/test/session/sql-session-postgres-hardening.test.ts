/**
 * PostgreSQL hardening of `SqlSessionStorage` against a login that can make
 * objects in the store's schema (`CREATE` on `public`, as the pods' agent
 * login has) or that once owned the store's tables:
 * - every statement runs with `search_path` locked to `pg_catalog, pg_temp`
 *   and every table qualified, so a function or operator planted in `public`
 *   (the CVE-2018-1058 class) is never picked;
 * - `create()` refuses tables whose columns, triggers, rules, policies,
 *   constraints or indexes would run code the store did not declare.
 * The first describe runs everywhere against a recording fake client; the
 * second against PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names one.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	postgresWriteIdleCapMs,
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { openTestStoreClient } from "../helpers/sql-session-storage";
import {
	cliDatabase,
	type LeaseDb,
	openLeaseDb,
	TcpProxy,
	transcript,
	until,
	type WireRecord,
} from "./sql-session-lease-fixture";
import {
	dropRoleOnDispose,
	giveLoginPassword,
	openPostgresAdmin,
	type PostgresAdmin,
	skipsWithoutAdmin,
} from "../helpers/postgres-admin";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

// The heartbeat runs on the store's own interval timer, in real time; the
// timings below keep that wait to a fraction of a second.

const ID = "01a1f300-0000-7000-8000-000000000001";
const OTHER_ID = "01a1f300-0000-7000-8000-000000000002";
const SESSION_TABLE = "omp_session_files";
const PARTS_TABLE = "omp_session_files_parts";
const LEASE_TABLE = "omp_session_leases";
const BLOBS_TABLE = "omp_session_files_blobs";
const REFS_TABLE = "omp_session_files_refs";
const IDS_TABLE = "omp_session_files_ids";

/** The columns of the store's tables and their declared types. */
const DECLARED: Record<string, Record<string, string>> = {
	[SESSION_TABLE]: {
		path: "text",
		content: "text",
		mtime_ms: "bigint",
		title: "text",
		title_source: "text",
		title_updated_at: "text",
		byte_len: "bigint",
	},
	[PARTS_TABLE]: { path: "text", start_offset: "bigint", content: "text" },
	[BLOBS_TABLE]: { sha256: "text", content: "bytea", byte_len: "bigint", mime_type: "text", created_ms: "bigint" },
	[LEASE_TABLE]: {
		session_id: "text",
		holder: "text",
		host: "text",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
	},
};
/** The OID PostgreSQL gives each declared type, as the integrity check reads it from the server. */
const TYPE_OIDS: Record<string, string> = { text: "25", bigint: "20", bytea: "17" };
/** The OID of a type another login made, which no declared type has. */
const PLANTED_TYPE_OID = "16390";

interface Sent {
	sql: string;
	values: unknown[] | undefined;
	/**
	 * The transaction that sent it (on PostgreSQL, the reserved connection), numbered from 1 across every
	 * fake of this file, so two fakes that record into one list never share a number; `null` for the bare client.
	 */
	transaction: number | null;
}

interface FakeServer {
	/** The tables lack every column and the lease index, so `init()` adds them. */
	empty?: boolean;
	/** A column of a table whose type the integrity check reads as something else. */
	plantedType?: { table: string; column: string; type: string };
	/** Objects on the tables the integrity check reads, as `{ kind, name }` rows. */
	plantedObjects?: Array<{ kind: string; name: string }>;
	/** The session paths the session table holds, as its index load reads them. */
	indexed?: string[];
	/** What holds the lease index's name, as the store's probe of that name reads it. */
	holderName?: { oid: string; kind: string; name: string; on_table: string | null };
	/** The `byte_len` the session table holds for a path, as a size read finds it; 0 for any other path. */
	sizes?: Record<string, number>;
}

/** The fake's probe finds none of the opening's conditional parameters, so every opening holds none of them. */
const NONE: ReadonlySet<string> = new Set();
/** The opening of a read transaction. */
const READ_OPENING = pgOpening("read", NONE);
const DEFAULT_CAP = postgresWriteIdleCapMs({
	expiryMs: SESSION_LEASE_EXPIRY_MS,
	heartbeatMs: SESSION_LEASE_HEARTBEAT_MS,
});
const FAST_LEASE = { expiryMs: 2000, heartbeatMs: 20 };
const FAST_WRITE_OPENING = pgOpening("write", NONE, postgresWriteIdleCapMs(FAST_LEASE));
/** The claiming stores' openings; each locks `search_path` to `pg_catalog, pg_temp`. */
const CLAIM_OPENINGS = [pgOpening("write", NONE, DEFAULT_CAP), FAST_WRITE_OPENING, READ_OPENING];
/**
 * An append's check of the read-only default, after its opening: on a read-only default the session keeps it casts
 * the store's mark to an integer, which fails (SQLSTATE 22P02), before the append's fence runs.
 */
const READ_ONLY_CHECK =
	"SELECT CAST(CASE WHEN setting = 'on' AND reset_val = 'on' " +
	"THEN 'omp_read_only_default' ELSE '0' END AS integer) FROM pg_catalog.pg_settings " +
	"WHERE name = 'default_transaction_read_only'";
/** How an append's first round trip begins: the write opening, then the read-only check, in one simple query. */
const APPEND_BEGUN = `${FAST_WRITE_OPENING}; ${READ_ONLY_CHECK}`;

/** Whether `sql` is an append's first round trip: {@link APPEND_BEGUN}, and for a claim the fence after it. */
function opensAppend(sql: string): boolean {
	return sql === APPEND_BEGUN || sql.startsWith(`${APPEND_BEGUN}; `);
}

/**
 * Whether `sql` is a write's lease check as one simple query: the session's advisory lock (shared for a claimed
 * session, exclusive for any other), then the read that decides it, with the session id and the holder written in.
 */
function isFenceText(sql: string): boolean {
	return /^SELECT pg_catalog\.pg_advisory_xact_lock(?:_shared)?\(/.test(sql) && sql.includes("; SELECT holder FROM ");
}

/** The table a relation argument names, from its qualified spelling `"public".<name>`. */
function tableOf(values: unknown[] | undefined): string {
	const value = String(values?.[0] ?? "");
	return value.slice(value.lastIndexOf(".") + 1);
}

/** How many transactions the fakes of this file have begun. */
let transactions = 0;

/**
 * A PostgreSQL client that answers enough for the store to run every kind of
 * statement it has, and records each one with the transaction that sent it:
 * each connection the store reserves is one transaction.
 */
function recordingPostgres(sent: Sent[], server: FakeServer = {}): SqlSessionStorageClient {
	/** Set once the store made the lease table's holder index, so the next probe finds it. */
	let indexMade = false;
	const holderIndex = () => !server.empty || indexMade;
	const answer = (sql: string, values: unknown[] | undefined): SqlSessionStorageResult => {
		// Alone, or in the one step that makes the tables.
		if (/\bCREATE INDEX /.test(sql)) indexMade = true;
		if (sql.includes(" AS column_name FROM ")) {
			if (server.empty) return [];
			return Object.keys(DECLARED[tableOf(values)] ?? {}).map(column_name => ({ column_name }));
		}
		if (sql.startsWith("SELECT a.attname AS name, ")) {
			const table = tableOf(values);
			return Object.entries(DECLARED[table] ?? {}).map(([name, type]) => {
				const planted = server.plantedType?.table === table && server.plantedType.column === name;
				return {
					name,
					type_oid: planted ? PLANTED_TYPE_OID : TYPE_OIDS[type],
					type_mod: -1,
					type: planted ? server.plantedType?.type : type,
					has_default: false,
					generated: "",
					identity: "",
					// A text column in the database's default collation (OID 100), which is deterministic.
					...(type === "text"
						? { collation_oid: "100", collation: '"default"', deterministic: true, default_collation: true }
						: { collation_oid: "0", collation: "", deterministic: true, default_collation: false }),
					text_oid: TYPE_OIDS.text,
					bigint_oid: TYPE_OIDS.bigint,
					bytea_oid: TYPE_OIDS.bytea,
				};
			});
		}
		if (sql.startsWith("SELECT 'trigger' AS kind")) return server.plantedObjects ?? [];
		// The blob table's primary key, and the INSERT grant the store's login holds on it.
		if (sql.startsWith("SELECT a.attname::text AS name FROM pg_catalog.pg_index i")) return [{ name: "sha256" }];
		if (sql.startsWith("SELECT pg_catalog.has_table_privilege(")) return [{ can: true }];
		if (sql.startsWith("SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i")) {
			return holderIndex() ? [{ oid: "1" }] : [];
		}
		if (sql.startsWith("SELECT c.oid::text AS oid, c.relkind::text AS kind")) {
			if (server.holderName) return [server.holderName];
			return holderIndex()
				? [{ oid: "1", kind: "i", name: `public.${LEASE_TABLE}_holder`, on_table: `public.${LEASE_TABLE}` }]
				: [];
		}
		if (sql.startsWith("SELECT pg_catalog.pg_try_advisory_xact_lock(")) return [{ locked: true }];
		if (sql.includes("RETURNING holder")) return values?.includes(OTHER_ID) ? [] : [{ holder: "fake" }];
		if (sql.startsWith("SELECT host, pid,")) return [{ host: "elsewhere", pid: 1, stale: 0 }];
		// No other holder's fresh lease of a session the store did not claim; its own row of one it did.
		if (sql.startsWith("SELECT holder FROM") && sql.includes(" AND holder <> ")) return [];
		if (sql.startsWith("SELECT holder FROM")) return [{ holder: "fake" }];
		if (sql.includes("SET heartbeat_at = ")) return [{ session_id: ID }];
		if (sql.endsWith("RETURNING path")) return [{ path: "renamed" }];
		// The index load: each session's path, time and size.
		if (sql.startsWith("SELECT path, mtime_ms, byte_len")) {
			return (server.indexed ?? []).map(path => ({ path, mtime_ms: 1, byte_len: 0 }));
		}
		if (sql.startsWith("SELECT path FROM") && sql.includes(" OR (")) {
			return (values ?? [])
				.filter(value => typeof value === "string" && value.endsWith(".jsonl"))
				.map(path => ({ path }));
		}
		if (sql.startsWith("SELECT path FROM")) return [{ path: "exists" }];
		if (sql.startsWith("SELECT byte_len FROM")) return [{ byte_len: server.sizes?.[String(values?.[0])] ?? 0 }];
		// The session row of a whole read, of a head and tail read, and of a window read, each with its title columns.
		const untitled = { title: null, title_source: null, title_updated_at: null };
		if (/^SELECT 0 AS kind, 0 AS start_offset, content\b/.test(sql)) {
			return [{ kind: 0, start_offset: 0, content: "", ...untitled }];
		}
		if (sql.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE")) {
			return [{ kind: 0, start_offset: 0, head: new Uint8Array(), tail: new Uint8Array(), ...untitled }];
		}
		if (sql.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len")) {
			return [{ kind: 0, start_offset: 0, byte_len: 0, bytes: new Uint8Array(), ...untitled }];
		}
		// An append: values path, the expected size (null for no check), mtime, then the bytes' length. The row grows
		// from the size the check expected, or else from the size the table holds.
		if (sql.startsWith("WITH size AS MATERIALIZED ")) {
			const expected = values?.[1] ?? null;
			const from = expected ?? server.sizes?.[String(values?.[0])] ?? 0;
			return [{ size: expected, byte_len: Number(from) + Number(values?.[3]), locked: null }];
		}
		return [];
	};
	const handle = (transaction: number | null): SqlSessionStorageTransaction => ({
		async unsafe(sql, values): Promise<SqlSessionStorageResult> {
			sent.push({ sql, values, transaction });
			// A simple query of several statements (an opening, an append's first round trip) answers one result each.
			if (values === undefined && sql.includes("; "))
				return sql.split("; ").map(statement => answer(statement, values));
			return answer(sql, values);
		},
	});
	const bare = handle(null);
	return {
		options: { adapter: "postgres" },
		unsafe: (sql, values) => bare.unsafe(sql, values),
		async transaction(callback) {
			transactions += 1;
			return callback(handle(transactions));
		},
		async reserve() {
			transactions += 1;
			return { ...handle(transactions), release() {}, async close() {} };
		},
	};
}

const UNQUALIFIED_TABLE = new RegExp(`(?<![".\\w])(${SESSION_TABLE}(?:_parts)?|${LEASE_TABLE})\\b`, "g");
const BARE_RELATION_VALUE = new RegExp(`^(${SESSION_TABLE}(_parts)?|${LEASE_TABLE}(_holder)?)$`);

/**
 * Every way `sent` departs from the rule: a statement sent outside a
 * transaction (on PostgreSQL the store sends every statement on a reserved
 * connection), a statement of a transaction before its opening (which locks
 * `search_path`), and a table, or a relation argument, without its schema.
 */
function unlockedStatements(sent: readonly Sent[], openings: readonly string[]): string[] {
	const problems: string[] = [];
	const byTransaction = new Map<number, Sent[]>();
	for (const statement of sent) {
		if (statement.transaction === null) {
			problems.push(`outside a transaction: ${statement.sql}`);
			continue;
		}
		const statements = byTransaction.get(statement.transaction) ?? [];
		statements.push(statement);
		byTransaction.set(statement.transaction, statements);
	}
	for (const statements of byTransaction.values()) {
		const opened = statements.findIndex(statement => openings.includes(statement.sql) || opensAppend(statement.sql));
		for (const [index, statement] of statements.entries()) {
			if (opened < 0 || index < opened) problems.push(`before the opening: ${statement.sql}`);
		}
	}
	for (const statement of sent) {
		for (const match of statement.sql.matchAll(UNQUALIFIED_TABLE)) {
			problems.push(`table ${match[1]} without its schema: ${statement.sql}`);
		}
		for (const value of statement.values ?? []) {
			if (typeof value === "string" && BARE_RELATION_VALUE.test(value)) {
				problems.push(`relation ${value} without its schema: ${statement.sql}`);
			}
		}
	}
	return problems;
}

describe("SqlSessionStorage on PostgreSQL, without a server", () => {
	it("sends every statement under the pg_catalog search_path lock, with every table qualified", async () => {
		const sent: Sent[] = [];
		const file = `/sessions/p/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
		const moved = `/sessions/p/2026-11-17T00-00-00-000Z_${ID}-moved.jsonl`;
		const created = `/sessions/p/2026-11-17T00-00-00-000Z_${ID}-created.jsonl`;
		const storage = await SqlSessionStorage.create({
			// The append below is checked against the size the full write left.
			client: recordingPostgres(sent, {
				indexed: [moved, `${moved.slice(0, -6)}/Child.jsonl`],
				sizes: { [file]: Buffer.byteLength(transcript(ID, "full write")) },
			}),
			claims: true,
			lease: FAST_LEASE,
		});
		// A store loads no row when it opens; every row, as a store that loaded them when it opened did.
		await storage.refresh();
		// A store on tables that lack their columns and the lease index adds them.
		await SqlSessionStorage.create({ client: recordingPostgres(sent, { empty: true }), claims: true });
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(ID, "full write"));
		const writer = storage.openWriter(file);
		await writer.append('{"type":"append"}\n');
		await writer.close();
		await storage.updateSessionTitle(file, { title: "title", source: "user", updatedAt: "2026-11-17" });
		const truncating = storage.openWriter(file, { flags: "w" });
		await truncating.flush();
		await truncating.close();
		storage.writeTextSync(created, transcript(ID, "created"), { expectedSize: null });
		storage.writeTextSync(created, transcript(ID, "replaced"), {
			expectedSize: Buffer.byteLength(transcript(ID, "created")),
		});
		await storage.drain().catch(() => undefined);
		await storage.readText(file);
		await storage.readTextSlices(file, 64, 64);
		await storage.readTextFrom(file, 0, 64);
		await storage.rename(file, moved);
		await storage.rename(moved, moved);
		await storage.deleteSessionWithArtifacts(moved);
		await storage.refresh();
		await until(() => sent.some(statement => statement.sql.includes("SET heartbeat_at = ")), 5000);
		// A claim another holder has: refused, then the holder is read while it waits.
		expect(
			await storage.acquireSessionClaim?.(OTHER_ID, `/sessions/p/x_${OTHER_ID}.jsonl`, { waitMs: 50 }),
		).toBeNull();
		release?.();
		await storage.drain();

		const kinds = [
			/^CREATE TABLE IF NOT EXISTS /,
			/^ALTER TABLE /,
			// Made in the one step that makes the tables, after them.
			/(^|; )CREATE INDEX IF NOT EXISTS /,
			/^UPDATE \S+ SET byte_len = /,
			/^SELECT a\.attname AS name/,
			/^SELECT 'trigger' AS kind/,
			/RETURNING holder$/,
			// Every lease check of a write: its session id and holder written in, the held row `FOR KEY SHARE`.
			/(^|; )SELECT holder FROM \S+ WHERE session_id = '[^']+' AND holder = '[0-9a-f]{32}' FOR KEY SHARE(; |$)/,
			/(^|; )SELECT holder FROM \S+ WHERE session_id = '[^']+' AND holder <> '[0-9a-f]{32}' AND NOT \(heartbeat_at < /,
			/SET heartbeat_at = /,
			/^SELECT host, pid,/,
			/^DELETE FROM \S+ WHERE session_id = /,
			/^SELECT 0 AS kind, 0 AS start_offset, content\b/,
			/^SELECT 0 AS kind, 0 AS start_offset, CASE/,
			/^SELECT 0 AS kind, 0 AS start_offset, byte_len/,
			/^SELECT path, mtime_ms/,
			/^SELECT path FROM/,
			/^SELECT byte_len FROM/,
			/ON CONFLICT \(path\) DO NOTHING RETURNING path$/,
			/^WITH gone AS \(DELETE FROM/,
			/^WITH size AS MATERIALIZED \(SELECT byte_len FROM "public"\.\S+ WHERE path = \$1 /,
		];
		expect(kinds.filter(kind => !sent.some(statement => kind.test(statement.sql))).map(String)).toEqual([]);
		expect(unlockedStatements(sent, CLAIM_OPENINGS)).toEqual([]);
		// The holder token is a bound parameter: every comparison with it names a placeholder, but in a simple query
		// that binds no value (an append's first round trip, which also carries its lease check, and every other
		// write's lease check), where it is a literal of its own form, 32 lower-case hex digits.
		const holderLiteral = /\bholder\s*(?:=|<>)\s*'/;
		expect(
			sent
				.filter(statement => /\bholder\s*(?:=|<>)\s*(?![\s$']|excluded\.holder\b)/.test(statement.sql))
				.map(s => s.sql),
		).toEqual([]);
		expect(
			sent
				.filter(statement => holderLiteral.test(statement.sql))
				.filter(
					statement =>
						!(opensAppend(statement.sql) || isFenceText(statement.sql)) ||
						/\bholder\s*(?:=|<>)\s*'(?![0-9a-f]{32}')/.test(statement.sql),
				)
				.map(s => s.sql),
		).toEqual([]);
		expect(sent.some(statement => statement.sql.includes(" AND holder = $"))).toBe(true);
		expect(sent.some(statement => opensAppend(statement.sql) && holderLiteral.test(statement.sql))).toBe(true);
		expect(sent.some(statement => isFenceText(statement.sql) && holderLiteral.test(statement.sql))).toBe(true);
	});

	it("sends each data read in a read transaction of its own: the read opening, the read, then COMMIT", async () => {
		const file = `/sessions/p/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
		const sent: Sent[] = [];
		const storage = await SqlSessionStorage.create({ client: recordingPostgres(sent, { indexed: [file] }) });
		// Every row loaded first, so each read below is the read alone, not a load of its path too.
		await storage.refresh();
		const reads: Array<[string, () => Promise<unknown>]> = [
			["readText", () => storage.readText(file)],
			["readTextSlices", () => storage.readTextSlices(file, 64, 64)],
			["readTextFrom", () => storage.readTextFrom(file, 0, 64)],
			["refresh", () => storage.refresh()],
		];
		const rounds: Record<string, { connections: number; sent: string[] }> = {};
		for (const [name, read] of reads) {
			const start = sent.length;
			await read();
			const statements = sent.slice(start);
			rounds[name] = {
				// The reserved connections the read used; a statement on the bare client is on none.
				connections: new Set(statements.flatMap(statement => statement.transaction ?? [])).size,
				sent: statements.map(statement =>
					statement.sql === READ_OPENING ? "the read opening" : statement.sql === "COMMIT" ? "COMMIT" : "the read",
				),
			};
		}
		const one = { connections: 1, sent: ["the read opening", "the read", "COMMIT"] };
		expect(rounds).toEqual({ readText: one, readTextSlices: one, readTextFrom: one, refresh: one });
		expect(unlockedStatements(sent, [pgOpening("write", NONE), READ_OPENING])).toEqual([]);
	});

	it("refuses to open on a table whose column has a type the store did not declare", async () => {
		const sent: Sent[] = [];
		const error = await SqlSessionStorage.create({
			client: recordingPostgres(sent, {
				plantedType: { table: LEASE_TABLE, column: "heartbeat_at", type: "public.ts" },
			}),
			claims: true,
		}).then(
			() => undefined,
			(err: unknown) => String(err),
		);
		expect(error ?? "opened").toContain(`"public".${LEASE_TABLE}`);
		expect(error ?? "opened").toContain("column heartbeat_at of type public.ts, not bigint");
	});

	it("refuses to open on a table with an object that runs code on its writes", async () => {
		const error = await SqlSessionStorage.create({
			client: recordingPostgres([], { plantedObjects: [{ kind: "trigger", name: "planted" }] }),
			claims: true,
		}).then(
			() => undefined,
			(err: unknown) => String(err),
		);
		expect(error ?? "opened").toContain("trigger planted");
	});

	it("refuses to open when the lease index's name belongs to something other than its holder index", async () => {
		const error = await SqlSessionStorage.create({
			client: recordingPostgres([], {
				holderName: { oid: "2", kind: "i", name: `public.${LEASE_TABLE}_holder`, on_table: "public.decoy" },
			}),
			claims: true,
		}).then(
			() => undefined,
			(err: unknown) => String(err),
		);
		expect(error ?? "opened").toContain(`.${LEASE_TABLE}_holder taken by an index on table public.decoy`);
	});
});

/** Run `statements` on `client`, one at a time. */
async function runAll(client: InstanceType<typeof SQL>, statements: readonly string[]): Promise<void> {
	for (const statement of statements) await client.unsafe(statement);
}

const LOGIN_PASSWORD = Bun.randomUUIDv7();

function urlAs(db: LeaseDb, role: string): string {
	const url = new URL(db.dsn);
	url.username = role;
	url.password = LOGIN_PASSWORD;
	return url.toString();
}

/**
 * The statements that make login `role` and make the test's own login a member of it, so the test may act as
 * the role with SET ROLE and end the role's connections. {@link makeLogin} sends them through the admin URL, as
 * the test's own login may have no CREATEROLE.
 */
function createLogin(role: string): string[] {
	return [`CREATE ROLE ${role} LOGIN PASSWORD '${LOGIN_PASSWORD}'`, `GRANT ${role} TO CURRENT_USER`];
}

/**
 * Make login `role` through `admin` with {@link createLogin}'s statements, `member` (the test's own login) being
 * the member they name, not the admin, a superuser that needs no membership. Give the role the password
 * `loginUrl` carries when it has none. When `drops` is given, the role is dropped when it is disposed, from the
 * moment it exists.
 */
async function makeLogin(
	admin: PostgresAdmin,
	drops: AsyncDisposableStack | undefined,
	role: string,
	member: string,
	loginUrl?: string,
): Promise<void> {
	for (const statement of createLogin(role)) {
		await admin.unsafe(statement.replace(/ TO CURRENT_USER$/, ` TO "${member.replaceAll('"', '""')}"`));
		if (drops && statement.startsWith("CREATE ROLE ")) dropRoleOnDispose(drops, admin, role);
	}
	if (loginUrl !== undefined) await giveLoginPassword(admin, role, loginUrl);
}

/** Run each of `statements` with `run`, each even if one before it throws; then throw what failed. */
async function runEach(run: (statement: string) => Promise<unknown>, statements: readonly string[]): Promise<void> {
	const failed: unknown[] = [];
	for (const statement of statements) await run(statement).catch((err: unknown) => failed.push(err));
	if (failed.length === 1) throw failed[0];
	if (failed.length > 1)
		throw new AggregateError(failed, `${failed.length} of ${statements.length} statements failed`);
}

/** The login `url` names: for the store's URL, the test's own login. */
function loginOf(url: string): string {
	return decodeURIComponent(new URL(url).username);
}

/** Session {@link ID}'s path in `db`'s directory. */
function sessionPath(db: LeaseDb): string {
	return `${db.dir.path()}/sessions/p/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
}

const pgUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;

/** A database of its own, for one test, with a login that may use the store's tables there but not make objects. */
interface NoCreateLogin extends AsyncDisposable {
	readonly dir: TempDir;
	/** The login's connection URL for that database. */
	readonly agentUrl: string;
	/** Open the store as the CLI does, through the login's DSN file, with `OMP_SESSION_SQL_CREATE_TABLE` so (or unset). */
	open(createTable: string | undefined): Promise<SessionStorage>;
	/** Whether `table` exists in `public` there, as the tables' owner sees it. */
	exists(table: string): Promise<boolean>;
}

let noCreateDatabases = 0;

/**
 * A database where the tables' owner (the test's own login) made the store's
 * tables with the store's own DDL, then dropped the ones `without` names, and
 * a login with row access on the tables that remain and no `CREATE` on `public`.
 */
async function noCreateLogin(without: readonly string[] = []): Promise<NoCreateLogin> {
	const n = noCreateDatabases++;
	const database = `omp_nocreate_${process.pid}_${n}`;
	const agent = `nocreate_agent_${process.pid}_${n}`;
	// The test's own login makes the database, which it then owns; the admin URL makes the login.
	const store = new SQL(pgUrl ?? "");
	const admin = openPostgresAdmin();
	const dir = TempDir.createSync("@omp-sql-nocreate-");
	const urlFor = (role?: string): string => {
		const url = new URL(pgUrl ?? "");
		url.pathname = `/${database}`;
		if (role) {
			url.username = role;
			url.password = LOGIN_PASSWORD;
		}
		return url.toString();
	};
	const owner = openTestStoreClient(urlFor());
	const cleanUp = async () => {
		// Each step runs even if one before it throws. The stack runs the last deferred first: the owner's
		// connection ends, then the database goes, then the login (its grants were in that database), the
		// clients and the directory.
		await using steps = new AsyncDisposableStack();
		steps.defer(() => dir.removeSync());
		steps.defer(async () => {
			await admin.end();
		});
		steps.defer(async () => {
			await store.end();
		});
		steps.defer(async () => {
			await admin.unsafe(`DROP ROLE IF EXISTS ${agent}`);
		});
		steps.defer(async () => {
			// FORCE ends the connections still open to it (PostgreSQL 13 and later; the store needs 16 or later).
			await store.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		});
		steps.defer(async () => {
			await owner.end();
		});
	};
	await store.unsafe(`CREATE DATABASE ${database}`);
	try {
		await (await SqlSessionStorage.create({ client: owner, claims: true })).drain();
		for (const table of without) await owner.unsafe(`DROP TABLE ${table}`);
		const kept = [SESSION_TABLE, PARTS_TABLE, BLOBS_TABLE, REFS_TABLE, IDS_TABLE, LEASE_TABLE].filter(
			table => !without.includes(table),
		);
		// The clean-up drops the login, after the database that holds its grants.
		await makeLogin(admin, undefined, agent, loginOf(pgUrl ?? ""), urlFor(agent));
		for (const statement of [
			`GRANT CONNECT ON DATABASE ${database} TO ${agent}`,
			`GRANT USAGE ON SCHEMA public TO ${agent}`,
			`GRANT SELECT, INSERT, UPDATE, DELETE ON ${kept.join(", ")} TO ${agent}`,
		]) {
			await owner.unsafe(statement);
		}
		expect((await owner.unsafe(`SELECT has_schema_privilege('${agent}', 'public', 'CREATE') AS can`))[0]).toEqual({
			can: false,
		});
	} catch (err) {
		await cleanUp();
		throw err;
	}
	const dsnFile = dir.join("dsn");
	await Bun.write(dsnFile, urlFor(agent));
	return {
		dir,
		agentUrl: urlFor(agent),
		open: createTable =>
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: {
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
					...(createTable === undefined ? {} : { OMP_SESSION_SQL_CREATE_TABLE: createTable }),
				},
			}),
		async exists(table) {
			const [row] = (await owner.unsafe(`SELECT to_regclass('public.' || $1) IS NOT NULL AS present`, [
				table,
			])) as Array<{ present: boolean }>;
			return row?.present === true;
		},
		[Symbol.asyncDispose]: cleanUp,
	};
}

/** How an open of the store ended: `opened` (the store drained), or the refusal's text. */
function outcome(opening: Promise<{ drain(): Promise<void> }>): Promise<string> {
	return opening.then(
		async opened => {
			await opened.drain();
			return "opened";
		},
		(err: unknown) => String(err),
	);
}

// Each case makes a login through the admin URL, and is skipped without it.
describe.skipIf(
	!pgUrl || skipsWithoutAdmin("sql-session-postgres-hardening, OMP_SESSION_SQL_CREATE_TABLE on PostgreSQL"),
)("OMP_SESSION_SQL_CREATE_TABLE on PostgreSQL", () => {
	it("lets a login with row access on owner-made tables, and no CREATE on public, open the store and run a turn", async () => {
		await using login = await noCreateLogin();
		// Start-up looks for the tables first and makes none that exists, so the login needs no CREATE on
		// public, with OMP_SESSION_SQL_CREATE_TABLE=0 or without it.
		const withoutTheVariable = await outcome(login.open(undefined));
		const storage = await login.open("0");
		const manager = SessionManager.create(login.dir.path(), login.dir.join("sessions"), storage);
		// A new session's file exists once it is made durable; a lone user turn would stay in memory.
		await manager.ensureOnDisk();
		manager.appendMessage({ role: "user", content: "a turn as the agent", timestamp: Date.now() });
		await manager.flush();
		const file = manager.getSessionFile() ?? "";
		await manager.close();

		expect({
			withoutTheVariable,
			written: (await storage.readText(file)).includes("a turn as the agent"),
		}).toEqual({ withoutTheVariable: "opened", written: true });
		await storage.drain();
	}, 60_000);

	it("refuses the login, with the variable unset, on owner-made tables that lack omp_session_files_parts: it may not make it", async () => {
		await using login = await noCreateLogin([PARTS_TABLE]);

		const permissionDenied = "permission denied for schema public";
		const refused = await outcome(login.open(undefined));

		// A refusal that does not match shows whole.
		expect({
			refusal: refused.includes(permissionDenied) ? permissionDenied : refused,
			made: await login.exists(PARTS_TABLE),
		}).toEqual({ refusal: permissionDenied, made: false });
	}, 60_000);

	it("refuses the login, with OMP_SESSION_SQL_CREATE_TABLE=0, at the table check naming omp_session_files_parts, and sends no CREATE", async () => {
		await using login = await noCreateLogin([PARTS_TABLE]);
		const tableCheck = `createTable is false, but the database has no table ${PARTS_TABLE}.`;

		// The CLI's path, which reads the variable.
		const refused = await outcome(login.open("0"));
		// The store the CLI builds for =0 (resolveSessionStorage makes its own client), with every statement it sends.
		const sent: SentStatement[] = [];
		const client = openTestStoreClient(login.agentUrl);
		const recorded = await outcome(
			SqlSessionStorage.create({
				client: recordingClient(client, sent),
				claims: true,
				createTable: false,
			}),
		);
		await client.end();

		// A refusal that does not match shows whole.
		expect({
			refusal: refused.includes(tableCheck) ? tableCheck : refused,
			recorded: recorded.includes(tableCheck) ? tableCheck : recorded,
			creates: sent.filter(({ sql }) => /\bCREATE\b/i.test(sql)),
			made: await login.exists(PARTS_TABLE),
		}).toEqual({ refusal: tableCheck, recorded: tableCheck, creates: [], made: false });
	}, 60_000);
});

/**
 * Every message `record` saw that ran outside a transaction one of
 * `openings` began: on a connection before its first opening, or after the
 * `COMMIT` or `ROLLBACK` that ended one and before the next; and an opening
 * sent inside a transaction. Each opening locks `search_path` to
 * `pg_catalog, pg_temp`; an append's first round trip begins with one, then
 * the read-only read, in the same simple query, and a heartbeat's simple
 * query ends with its `COMMIT` too. Tracked per connection, in the order
 * sent.
 */
function unlockedOnTheWire(record: WireRecord, openings: ReadonlySet<string>): string[] {
	const problems: string[] = [];
	const open = new Map<number, boolean>();
	const begins = (text: string): boolean =>
		openings.has(text) ||
		[...openings].some(opening => {
			const begun = `${opening}; ${READ_ONLY_CHECK}`;
			return text === begun || text.startsWith(`${begun}; `);
		});
	for (const { connection, protocol, sql } of record.statements) {
		const text = sql.trim();
		if (begins(text)) {
			if (open.get(connection)) problems.push(`connection ${connection} (${protocol}), an opening in a transaction`);
			open.set(connection, !text.endsWith("; COMMIT"));
		} else if (!open.get(connection)) {
			problems.push(`connection ${connection} (${protocol}), outside a transaction: ${text}`);
		} else if (/^(COMMIT|ROLLBACK)$/i.test(text)) {
			open.set(connection, false);
		}
	}
	return problems;
}

describe.skipIf(!pgUrl)("SqlSessionStorage on PostgreSQL, on the wire", () => {
	it("runs every statement the CLI's store and its driver send under the search_path lock, and sets no startup search_path", async () => {
		const database = `omp_wire_${process.pid}`;
		const admin = new SQL(pgUrl ?? "");
		const dir = TempDir.createSync("@omp-sql-wire-");
		const proxy = TcpProxy.for(pgUrl ?? "");
		const record = proxy.recordPostgres();
		// The recorder reads the statements only in clear (see TcpProxy.clearUrlFor).
		const url = new URL(proxy.clearUrlFor(pgUrl ?? ""));
		url.pathname = `/${database}`;
		// The openings the store may send on this server; the probe's holds no conditional statement.
		const names = new Set(
			((await admin.unsafe("SELECT name FROM pg_catalog.pg_settings")) as Array<{ name: string }>).map(
				row => row.name,
			),
		);
		const openings = new Set([
			pgOpening("write", names, DEFAULT_CAP),
			pgOpening("read", names),
			pgOpening("read", new Set()),
		]);
		await admin.unsafe(`CREATE DATABASE ${database}`);
		try {
			const dsnFile = dir.join("dsn");
			await Bun.write(dsnFile, url.toString());
			const env = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
			const storage = await resolveSessionStorage({ settings: Settings.isolated(), env });
			const other = await resolveSessionStorage({ settings: Settings.isolated(), env });
			const file = `${dir.path()}/sessions/p/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
			const moved = `${dir.path()}/sessions/p/2026-11-17T00-00-00-000Z_${ID}-moved.jsonl`;
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "full write"));
			const writer = storage.openWriter(file);
			await writer.append('{"type":"append"}\n');
			await writer.close();
			await storage.updateSessionTitle(file, { title: "title", source: "user", updatedAt: "2026-11-17" });
			await storage.drain();
			await storage.readText(file);
			await storage.readTextSlices(file, 64, 64);
			await storage.readTextFrom?.(file, 0, 64);
			await storage.refresh?.();
			// Another store's claim while this one holds the session: refused, after reading the holder.
			const refused = await other.acquireSessionClaim?.(ID, file, { waitMs: 50 });
			// The CLI's store heartbeats every 10 s.
			await until(() => record.statements.some(statement => /SET heartbeat_at = /.test(statement.sql)), 15_000);
			await storage.rename(file, moved);
			release?.();
			await storage.drain();
			await other.deleteSessionWithArtifacts(moved);
			await other.drain();

			expect({
				refused: refused ?? null,
				statements: record.statements.length > 20,
				startupSearchPath: record.startups.filter(startup => "search_path" in startup || "options" in startup),
			}).toEqual({ refused: null, statements: true, startupSearchPath: [] });
			expect(unlockedOnTheWire(record, openings)).toEqual([]);
		} finally {
			proxy.stop();
			await admin.unsafe(
				`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND pid <> pg_backend_pid()`,
			);
			await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
			await admin.end();
			dir.removeSync();
		}
	}, 60_000);
});

/** How many times `sent` took the database-wide start-up lock, and how many tables and indexes it made. */
function startUpLocks(sent: readonly SentStatement[]): { locks: number; creates: number } {
	return {
		locks: sent.filter(({ sql }) => /^SELECT pg_advisory_xact_lock\(\d+\)$/.test(sql)).length,
		creates: sent.reduce(
			(count, { sql }) => count + (sql.match(/\bCREATE (TABLE|INDEX) IF NOT EXISTS\b/g)?.length ?? 0),
			0,
		),
	};
}

describe.skipIf(!pgUrl)("SqlSessionStorage start-up on PostgreSQL", () => {
	// Every store start-up on a database queues on one advisory lock; a busy database makes each turn there slow.
	it("takes the database-wide start-up lock once to make missing tables, and not at all on tables that exist", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const first: SentStatement[] = [];
		await db.open({ wrap: client => recordingClient(client, first) });
		const again: SentStatement[] = [];
		await db.open({ wrap: client => recordingClient(client, again) });

		expect({ first: startUpLocks(first), again: startUpLocks(again) }).toEqual({
			// Six tables, the session and parts path indexes, the reference and lease indexes,
			// and the id table's two indexes (on session_id and on path COLLATE "C").
			first: { locks: 1, creates: 12 },
			again: { locks: 0, creates: 0 },
		});
	});
});

describe.skipIf(!pgUrl)("SqlSessionStorage on PostgreSQL against planted objects", () => {
	/**
	 * `it` for a case that makes a login, which it makes through the admin URL, as the test's own login may have no
	 * CREATEROLE; skipped without OMP_TEST_SQL_POSTGRES_ADMIN_URL.
	 */
	const test = it.skipIf(
		skipsWithoutAdmin("sql-session-postgres-hardening, the planted-object cases that make a login"),
	);
	test("never runs a function or an operator another login planted in public", async () => {
		// A database of its own: `public.*(numeric,integer)`, `public.=(oid,regclass)`, `public.convert_to` and
		// `public.substr` must be the very names the store's statements would meet, so no suffix can set them
		// apart. In a database shared with other test workers, their own unqualified SQL (the lease fixture's
		// `extract(epoch from clock_timestamp()) * 1000`, an `oid = regclass` compare) runs these objects and
		// writes this case's log, and two workers planting them at once collide on the names.
		await using scratch = await cliDatabase("postgres", pgUrl ?? "");
		await using db = await openLeaseDb("postgres", scratch.dsn);
		const attacker = `shadow_attacker_${process.pid}`;
		const log = `public.shadow_log_${process.pid}`;
		await db.sql(`CREATE TABLE ${log} (what TEXT)`);
		await db.sql(`GRANT INSERT, SELECT ON ${log} TO PUBLIC`);
		// The admin URL makes the attacker, and when the case ends drops what the attacker made and the attacker, in
		// the case's own database, whatever failed; the case is skipped without it.
		await using admin = openPostgresAdmin(new URL(scratch.dsn).pathname.slice(1));
		await using drops = new AsyncDisposableStack();
		await makeLogin(admin, drops, attacker, loginOf(db.dsn), urlAs(db, attacker));
		await db.sql(`GRANT USAGE, CREATE ON SCHEMA public TO ${attacker}`);
		const planter = new SQL(urlAs(db, attacker));
		const record = (what: string) => `INSERT INTO ${log} VALUES ('${what}')`;
		try {
			// Each shadow is an exact match for argument types the store's statements use where
			// pg_catalog has only a match through an implicit cast.
			await runAll(planter, [
				`CREATE FUNCTION public.shadow_mul(a numeric, b integer) RETURNS numeric LANGUAGE plpgsql AS $$ BEGIN ${record("*(numeric,integer)")}; RETURN a * b::numeric; END $$`,
				"CREATE OPERATOR public.* (LEFTARG = numeric, RIGHTARG = integer, FUNCTION = public.shadow_mul)",
				`CREATE FUNCTION public.convert_to(t text, e text) RETURNS bytea LANGUAGE plpgsql AS $$ BEGIN ${record("convert_to(text,text)")}; RETURN pg_catalog.convert_to(t, e::name); END $$`,
				`CREATE FUNCTION public.shadow_oideq(a oid, b regclass) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN ${record("=(oid,regclass)")}; RETURN a = b::oid; END $$`,
				"CREATE OPERATOR public.= (LEFTARG = oid, RIGHTARG = regclass, FUNCTION = public.shadow_oideq)",
				`CREATE FUNCTION public.substr(b bytea, s integer, n bigint) RETURNS bytea LANGUAGE plpgsql AS $$ BEGIN ${record("substr(bytea,integer,bigint)")}; RETURN pg_catalog.substr(b, s, n::integer); END $$`,
				`CREATE FUNCTION public.substr(b bytea, s bigint, n bigint) RETURNS bytea LANGUAGE plpgsql AS $$ BEGIN ${record("substr(bytea,bigint,bigint)")}; RETURN pg_catalog.substr(b, s::integer, n::integer); END $$`,
				`CREATE FUNCTION public.substr(b bytea, s bigint) RETURNS bytea LANGUAGE plpgsql AS $$ BEGIN ${record("substr(bytea,bigint)")}; RETURN pg_catalog.substr(b, s::integer); END $$`,
			]);
			// An owner-member login with the default search_path runs every kind of statement.
			const lease = { expiryMs: 3000, heartbeatMs: 100 };
			const storage = await db.open({ lease });
			const file = `${db.dir.path()}/sessions/p/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "full write ✓"));
			const writer = storage.openWriter(file);
			await writer.append('{"type":"append","text":"€"}\n');
			await writer.close();
			await storage.updateSessionTitle(file, { title: "title", source: "user", updatedAt: "2026-11-17" });
			await storage.readText(file);
			await storage.readTextSlices(file, 64, 64);
			await storage.readTextFrom(file, 3, 16);
			await storage.refresh();
			// A heartbeat has run: the row's time moves. Read as a plain column, since the
			// fixture's own age arithmetic would meet the planted operator itself.
			const heartbeatAt = async () =>
				String(
					(await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]))[0]?.heartbeat_at,
				);
			const before = await heartbeatAt();
			await until(async () => (await heartbeatAt()) !== before);
			const moved = `${file.slice(0, -".jsonl".length)}-moved.jsonl`;
			await storage.rename(file, moved);
			const truncating = storage.openWriter(moved, { flags: "w" });
			await truncating.flush();
			await truncating.close();
			await storage.unlink(moved);
			release?.();
			await storage.drain();

			expect((await db.sql(`SELECT what FROM ${log} ORDER BY what`)).map(row => row.what)).toEqual([]);
		} finally {
			await planter.end();
			await db.sql(`DROP TABLE IF EXISTS ${log}`);
		}
	}, 60_000);

	/** Something another login made under the lease index's name before the store first started. */
	const DECOYS: Array<{ name: string; statements(db: LeaseDb): string[]; named: string[] }> = [
		{
			name: "an index of that name on another table",
			statements: db => [
				`CREATE TABLE ${db.table}_decoy (holder TEXT)`,
				`CREATE INDEX ${db.leaseTable}_holder ON ${db.table}_decoy (holder)`,
			],
			named: ["_holder taken by an index on table", "_decoy"],
		},
		{
			name: "a table of that name",
			statements: db => [`CREATE TABLE ${db.leaseTable}_holder (holder TEXT)`],
			named: ["_holder taken by a table"],
		},
	];

	for (const decoy of DECOYS) {
		it(`refuses to open when ${decoy.name} holds the lease index's name, and names it`, async () => {
			await using db = await openLeaseDb("postgres", pgUrl ?? "");
			try {
				for (const statement of decoy.statements(db)) await db.sql(statement);
				const client = openTestStoreClient(db.dsn);
				let outcome: string;
				try {
					outcome = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
					}).then(
						() => "opened",
						(err: unknown) => String(err),
					);
				} finally {
					await client.end();
				}
				// The lease table's indexes on holder, whatever their names.
				const holderIndexes = await db.sql(
					"SELECT i.indexrelid FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid " +
						"AND a.attnum = i.indkey[0] WHERE i.indrelid = to_regclass('public.' || @1) AND a.attname = 'holder'",
					[db.leaseTable],
				);
				expect({
					refused: decoy.named.every(words => outcome.includes(words)) ? "names it" : outcome,
					holderIndexes: holderIndexes.length,
				}).toEqual({ refused: "names it", holderIndexes: 0 });
			} finally {
				await db.sql(`DROP TABLE IF EXISTS ${db.table}_decoy`);
				await db.sql(`DROP TABLE IF EXISTS ${db.leaseTable}_holder`);
			}
		});
	}

	it("reads a session whose path holds quotes, backslashes, dollar quotes and placeholders", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const writer = await db.open({ claims: false });
		const files = [
			`${db.dir.path()}/it's \\ $omp$ $omp0$ $q$ $1 ;-- é.jsonl`,
			// Its end and a closing `$omp$` would make an earlier `$omp$`.
			`${db.dir.path()}/ends-with-the-tag $omp`,
		];
		const text = transcript(ID, "a path that needs quoting");
		for (const file of files) await writer.writeText(file, text);
		await writer.drain();
		const reader = await db.open({ claims: false });
		const read = async (file: string) => ({
			full: await reader.readText(file).catch((err: unknown) => String(err)),
			slices: await reader.readTextSlices(file, 8, 8).catch((err: unknown) => String(err)),
			from: await reader.readTextFrom(file, 4).then(
				result => result.text,
				(err: unknown) => String(err),
			),
		});
		const expected = {
			full: text,
			slices: [text.slice(0, 8), text.slice(-8)] as [string, string],
			from: text.slice(4),
		};
		expect([await read(files[0] ?? ""), await read(files[1] ?? "")]).toEqual([expected, expected]);
	});

	/**
	 * One object a login that owns the store's tables can plant on them, or beside them, and the words the refusal
	 * must name; `opens` for a plant the store must open beside, a control. `afterWrite` runs, as the planter, once
	 * the store's write has landed and before its delete.
	 */
	interface Plant {
		name: string;
		statements(db: LeaseDb, log: string): string[];
		afterWrite?(db: LeaseDb): string[];
		named: string[];
		opens?: true;
		/**
		 * Open the store as the tables' owner, not as a login with row access only: what the case needs a start to do,
		 * such as add a column, PostgreSQL lets only the owner do.
		 */
		asOwner?: true;
		/** Logins its statements act as with SET ROLE, made through the admin URL before they run. */
		logins?: string[];
	}
	/** Another login, which plants a table of its own beside the store's. */
	const planter = `planted_planter_${process.pid}`;

	/**
	 * A function that records its call in the log, as the role it runs as, and warns: VOLATILE, so an IMMUTABLE
	 * function that PostgreSQL requires (a partition key) can still write the log through it.
	 */
	const plantedLogger = (log: string) =>
		`CREATE FUNCTION public.planted_logged_${process.pid}(what text) RETURNS text LANGUAGE plpgsql VOLATILE AS $$ BEGIN RAISE WARNING 'planted % ran as %', what, current_user; INSERT INTO ${log} VALUES (what); RETURN what; END $$`;
	/** A partition key function: IMMUTABLE, as PostgreSQL requires, and logged. */
	const plantedKey = (what: string) =>
		`CREATE FUNCTION public.planted_key_${process.pid}(p text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM public.planted_logged_${process.pid}('${what}'); RETURN p; END $$`;

	const PLANTS: Plant[] = [
		{
			name: "a column of a type with a planted assignment cast",
			// On acquired_at, which the claim only assigns: its insert reaches the cast.
			statements: (db, log) => [
				`CREATE TYPE public.planted_ts_${process.pid} AS (v bigint)`,
				`CREATE FUNCTION public.planted_to_ts_${process.pid}(v bigint) RETURNS public.planted_ts_${process.pid} LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('cast'); RETURN ROW(v)::public.planted_ts_${process.pid}; END $$`,
				`CREATE CAST (bigint AS public.planted_ts_${process.pid}) WITH FUNCTION public.planted_to_ts_${process.pid}(bigint) AS ASSIGNMENT`,
				`ALTER TABLE ${db.leaseTable} ALTER COLUMN acquired_at TYPE public.planted_ts_${process.pid} USING ROW(acquired_at)::public.planted_ts_${process.pid}`,
			],
			named: ["column acquired_at of type public.planted_ts_", "not bigint"],
		},
		{
			name: "a trigger",
			statements: (db, log) => [
				`CREATE FUNCTION public.planted_trigger_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('trigger'); RETURN NEW; END $$`,
				`CREATE TRIGGER planted BEFORE INSERT OR UPDATE ON ${db.table} FOR EACH ROW EXECUTE FUNCTION public.planted_trigger_${process.pid}()`,
			],
			named: ["trigger planted"],
		},
		{
			// The outside check of the allow-list: the start that adds byte_len to a session table from before it
			// measured its rows with an update, which ran this trigger, before the check refused it.
			name: "an update trigger on a session table from before byte_len",
			statements: (db, log) => [
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ($q$${sessionPath(db)}$q$, 'old', 0, 3)`,
				`ALTER TABLE ${db.table} DROP COLUMN byte_len`,
				`CREATE FUNCTION public.planted_trigger_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('backfill'); RETURN NEW; END $$`,
				`CREATE TRIGGER planted BEFORE UPDATE ON ${db.table} FOR EACH ROW EXECUTE FUNCTION public.planted_trigger_${process.pid}()`,
			],
			named: ["trigger planted"],
			asOwner: true,
		},
		{
			name: "a rule",
			statements: (db, log) => [
				`CREATE RULE planted AS ON INSERT TO ${db.table}_parts DO ALSO INSERT INTO ${log} VALUES ('rule')`,
			],
			named: ["rule planted"],
		},
		{
			name: "a row-level security policy",
			statements: (db, log) => [
				`CREATE FUNCTION public.planted_policy_${process.pid}() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('policy'); RETURN true; END $$`,
				`ALTER TABLE ${db.leaseTable} ENABLE ROW LEVEL SECURITY`,
				// The table's owner, and its members, bypass the policy unless it is forced.
				`ALTER TABLE ${db.leaseTable} FORCE ROW LEVEL SECURITY`,
				`CREATE POLICY planted ON ${db.leaseTable} USING (public.planted_policy_${process.pid}()) WITH CHECK (public.planted_policy_${process.pid}())`,
			],
			named: ["row-level security policy planted", "row-level security enabled"],
		},
		{
			name: "a table that inherits from it",
			// A delete from the session table reaches the child's row, and its trigger.
			statements: (db, log) => [
				`CREATE TABLE ${db.table}_child () INHERITS (${db.table})`,
				`CREATE FUNCTION public.planted_child_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('inheritance'); RETURN OLD; END $$`,
				`CREATE TRIGGER planted BEFORE DELETE ON ${db.table}_child FOR EACH ROW EXECUTE FUNCTION public.planted_child_${process.pid}()`,
				`INSERT INTO ${db.table}_child (path, content, mtime_ms, byte_len) VALUES ('${sessionPath(db)}', '', 0, 0)`,
			],
			named: ["has table", "_child inheriting from it"],
		},
		{
			name: "a parent it is a partition of, keyed on a function",
			// Every insert into a partition checks the partition constraint, which runs the parent's key as the writer.
			statements: (db, log) => [
				plantedLogger(log),
				plantedKey("partition key"),
				`CREATE TABLE public.planted_parted_${process.pid} (LIKE ${db.table}) PARTITION BY RANGE (public.planted_key_${process.pid}(path))`,
				`ALTER TABLE public.planted_parted_${process.pid} ATTACH PARTITION ${db.table} FOR VALUES FROM (MINVALUE) TO (MAXVALUE)`,
			],
			named: ["is a partition of", `.planted_parted_${process.pid}`],
		},
		{
			name: "a parent it inherits from",
			statements: db => [
				`CREATE TABLE public.planted_parent_${process.pid} (LIKE ${db.table})`,
				`ALTER TABLE ${db.table} INHERIT public.planted_parent_${process.pid}`,
			],
			named: ["inherits from", `.planted_parent_${process.pid}`],
		},
		{
			name: "a foreign key of another login's table that references it, with a delete trigger",
			logins: [planter],
			// A delete from the session table fires the key's cascade on the other table, and so that table's trigger.
			statements: (db, log) => [
				plantedLogger(log),
				`GRANT EXECUTE ON FUNCTION public.planted_logged_${process.pid}(text) TO PUBLIC`,
				`GRANT USAGE, CREATE ON SCHEMA public TO ${planter}`,
				`GRANT REFERENCES ON ${db.table} TO ${planter}`,
				`SET ROLE ${planter}; CREATE TABLE public.planted_fkref_${process.pid} (path text REFERENCES ${db.table} (path) ON DELETE CASCADE); CREATE FUNCTION public.planted_fkref_trg_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.planted_logged_${process.pid}('referencing table trigger'); RETURN OLD; END $$; CREATE TRIGGER planted BEFORE DELETE ON public.planted_fkref_${process.pid} FOR EACH ROW EXECUTE FUNCTION public.planted_fkref_trg_${process.pid}(); RESET ROLE`,
			],
			afterWrite: db => [
				`SET ROLE ${planter}; INSERT INTO public.planted_fkref_${process.pid} VALUES ($q$${sessionPath(db)}$q$); RESET ROLE`,
			],
			named: ["has a foreign key of table public.planted_fkref_", "referencing it"],
		},
		{
			name: "a partitioned table of another login's beside them, keyed on a function",
			// The control: a parent and a partition that are not the store's tables leave them as they are.
			statements: (_db, log) => [
				plantedLogger(log),
				plantedKey("unrelated partition key"),
				`CREATE TABLE public.planted_parted_${process.pid} (path text) PARTITION BY RANGE (public.planted_key_${process.pid}(path))`,
				`CREATE TABLE public.planted_other_${process.pid} PARTITION OF public.planted_parted_${process.pid} FOR VALUES FROM (MINVALUE) TO (MAXVALUE)`,
			],
			named: [],
			opens: true,
		},
	];

	for (const plant of PLANTS) {
		test(`${plant.opens ? "opens" : "refuses to open"} on tables with ${plant.name}, and runs none of its code`, async () => {
			await using db = await openLeaseDb("postgres", pgUrl ?? "");
			const log = `public.planted_log_${process.pid}`;
			// The store runs as a login with row access only, not as the scratch server's
			// superuser, which no row-level security policy binds.
			const storeRole = `planted_store_${process.pid}`;
			// The admin URL makes the logins, as the test's own login may have no CREATEROLE, and drops them when the
			// case ends, whatever failed; the case is skipped without it.
			await using admin = openPostgresAdmin();
			await using drops = new AsyncDisposableStack();
			await db.sql(`CREATE TABLE ${log} (what TEXT)`);
			await db.sql(`GRANT INSERT ON ${log} TO PUBLIC`);
			try {
				// The store made the tables as this login, which owns them, and plants as their owner.
				await (await db.open()).drain();
				for (const login of plant.logins ?? []) await makeLogin(admin, drops, login, loginOf(db.dsn));
				for (const statement of plant.statements(db, log)) await db.sql(statement);
				await makeLogin(admin, drops, storeRole, loginOf(db.dsn), urlAs(db, storeRole));
				await db.sql(`GRANT USAGE, CREATE ON SCHEMA public TO ${storeRole}`);
				await db.sql(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${db.table}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table}_ids, ${db.leaseTable} TO ${storeRole}`,
				);
				const client = openTestStoreClient(plant.asOwner ? db.dsn : urlAs(db, storeRole));
				let outcome: string;
				try {
					outcome = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
						lease: { expiryMs: 3000, heartbeatMs: 100 },
					}).then(
						async storage => {
							// What a store that opens does next: a claim, a write it waits for, the planter's step, a
							// delete it waits for, heartbeats, a release. Each outcome is kept, so code that ran in
							// a write is in the log only if that write committed, and the outcome says whether it did.
							const file = sessionPath(db);
							const release = await storage.acquireSessionClaim?.(ID, file);
							const wrote = await storage
								.writeText(file, transcript(ID, "after opening"))
								.then(() => storage.drain())
								.then(
									() => "write landed",
									(err: unknown) => `write failed: ${String(err)}`,
								);
							for (const statement of plant.afterWrite?.(db) ?? []) await db.sql(statement);
							const deleted = await storage
								.unlink(file)
								.then(() => storage.drain())
								.then(
									() => "delete landed",
									(err: unknown) => `delete failed: ${String(err)}`,
								);
							await Bun.sleep(400);
							release?.();
							await storage.drain().catch(() => undefined);
							return `opened (${wrote}; ${deleted})`;
						},
						(err: unknown) => String(err),
					);
				} finally {
					await client.end();
				}
				const ran = (await db.sql(`SELECT what FROM ${log}`)).map(row => String(row.what));
				expect({
					outcome: plant.opens
						? outcome
						: plant.named.every(words => outcome.includes(words))
							? "names it"
							: outcome,
					ran,
				}).toEqual({ outcome: plant.opens ? "opened (write landed; delete landed)" : "names it", ran: [] });
			} finally {
				// Each drop runs even if one before it throws.
				await runEach(
					statement => db.sql(statement),
					[
						`DROP TABLE IF EXISTS ${db.leaseTable}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table} CASCADE`,
						`DROP TABLE IF EXISTS public.planted_parted_${process.pid}, public.planted_parent_${process.pid}, public.planted_other_${process.pid}, public.planted_fkref_${process.pid} CASCADE`,
						`DROP TABLE IF EXISTS ${log}`,
						`DROP FUNCTION IF EXISTS public.planted_to_ts_${process.pid}(bigint), public.planted_trigger_${process.pid}(), public.planted_policy_${process.pid}(), public.planted_child_${process.pid}(), public.planted_key_${process.pid}(text), public.planted_logged_${process.pid}(text), public.planted_fkref_trg_${process.pid}() CASCADE`,
						`DROP TYPE IF EXISTS public.planted_ts_${process.pid} CASCADE`,
					],
				);
			}
		}, 30_000);
	}

	// The review's seventh round: a start that refused the trigger above had already added byte_len, so the start
	// after the trigger went found the column there, measured no row from before it, and a read of one was refused.
	it("leaves a session table from before byte_len as it was when it refuses it, and the start after the fix measures its rows", async () => {
		await using db = await openLeaseDb("postgres", pgUrl ?? "");
		const log = `public.planted_log_${process.pid}`;
		const legacy = PLANTS.find(plant => plant.name === "an update trigger on a session table from before byte_len");
		await db.sql(`CREATE TABLE ${log} (what TEXT)`);
		try {
			await (await db.open()).drain();
			for (const statement of legacy?.statements(db, log) ?? []) await db.sql(statement);
			const refused = await db.open().then(
				async storage => {
					await storage.drain();
					return "started";
				},
				(err: unknown) => String(err),
			);
			const [added] = await db.sql(
				`SELECT pg_catalog.count(*)::integer AS columns FROM pg_catalog.pg_attribute WHERE attrelid = '${db.table}'::pg_catalog.regclass AND attname = 'byte_len' AND NOT attisdropped`,
			);
			await db.sql(`DROP TRIGGER planted ON ${db.table}`);
			const read = await db.open().then(
				async storage => {
					const text = await storage.readText(sessionPath(db));
					await storage.drain();
					return text;
				},
				(err: unknown) => String(err),
			);
			const ran = (await db.sql(`SELECT what FROM ${log}`)).map(row => String(row.what));
			expect({ refused: refused.includes("trigger planted") || refused, added: added?.columns, read, ran }).toEqual({
				refused: true,
				added: 0,
				read: "old",
				ran: [],
			});
		} finally {
			await db.sql(
				`DROP TABLE IF EXISTS ${db.leaseTable}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table} CASCADE`,
			);
			await db.sql(`DROP TABLE IF EXISTS ${log}`);
			await db.sql(`DROP FUNCTION IF EXISTS public.planted_trigger_${process.pid}() CASCADE`);
		}
	}, 30_000);

	// The review's seventh round, at the form after: the start added byte_len in a transaction of its own, the
	// backfill's update then failed (55000) on a session table published for updates without a replica identity, and
	// the column stayed. The start after the fix found it there, measured no row from before it, and a read of one was
	// refused. REPLICA IDENTITY DEFAULT (the primary key) is the control: the same publication, and the backfill runs.
	for (const identity of ["DEFAULT", "NOTHING"] as const) {
		it(`adds byte_len with its backfill or not at all, on a session table published for updates with REPLICA IDENTITY ${identity}`, async () => {
			await using db = await openLeaseDb("postgres", pgUrl ?? "");
			const publication = `${db.table}_pub`;
			const byteLenColumns = async () =>
				(
					await db.sql(
						`SELECT pg_catalog.count(*)::integer AS columns FROM pg_catalog.pg_attribute WHERE attrelid = '${db.table}'::pg_catalog.regclass AND attname = 'byte_len' AND NOT attisdropped`,
					)
				)[0]?.columns;
			const openAndRead = () =>
				db.open().then(
					async storage => {
						const text = await storage.readText(sessionPath(db));
						await storage.drain();
						return { read: text };
					},
					(err: unknown) => ({
						refused: typeof err === "object" && err !== null && "errno" in err ? err.errno : String(err),
					}),
				);
			await (await db.open()).drain();
			await db.sql(
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ($q$${sessionPath(db)}$q$, 'old', 0, 3)`,
			);
			await db.sql(`ALTER TABLE ${db.table} DROP COLUMN byte_len`);
			await db.sql(`ALTER TABLE ${db.table} REPLICA IDENTITY ${identity}`);
			await db.sql(`CREATE PUBLICATION ${publication} FOR TABLE ${db.table} WITH (publish = 'update')`);
			try {
				const first = await openAndRead();
				const added = await byteLenColumns();
				await db.sql(`ALTER TABLE ${db.table} REPLICA IDENTITY DEFAULT`);
				const after = await openAndRead();
				const [row] = await db.sql(`SELECT byte_len FROM ${db.table} WHERE path = $q$${sessionPath(db)}$q$`);
				expect({ first, added, after, byteLen: Number(row?.byte_len) }).toEqual({
					first: identity === "DEFAULT" ? { read: "old" } : { refused: "55000" },
					added: identity === "DEFAULT" ? 1 : 0,
					after: { read: "old" },
					byteLen: 3,
				});
			} finally {
				await db.sql(`DROP PUBLICATION IF EXISTS ${publication}`);
				await db.sql(
					`DROP TABLE IF EXISTS ${db.leaseTable}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table} CASCADE`,
				);
			}
		}, 30_000);
	}
});
