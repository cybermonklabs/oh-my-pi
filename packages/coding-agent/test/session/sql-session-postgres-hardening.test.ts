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
import {
	cliDatabase,
	type LeaseDb,
	openLeaseDb,
	TcpProxy,
	transcript,
	until,
	type WireRecord,
} from "./sql-session-lease-fixture";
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
const RECEIPTS_TABLE = "omp_session_files_reqs";
/** The receipt table's own check constraint, as PostgreSQL names it and prints it (CHAIN9 r6 section 13, U5 names). */
const RECEIPT_STATE_CHECK = {
	name: `${RECEIPTS_TABLE}_state_check`,
	definition: "CHECK ((state = ANY (ARRAY['done'::text, 'void'::text])))",
};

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
	[RECEIPTS_TABLE]: { request_id: "text", state: "text", result: "text" },
	[LEASE_TABLE]: {
		session_id: "text",
		holder: "text",
		host: "text",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
		claim_token: "text",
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
	/** The session paths the session table holds, as its index load and a directory delete's row lock read them. */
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
	/**
	 * The size of each session row a whole write or an append of the store made. A written request's result holds
	 * the size and tag of the row it left, read under the row lock, and the index takes the path's size and presence
	 * from that result (CHAIN9 r6 sections 3 and 5), so the fake answers that read as a server would.
	 */
	const rowSizes = new Map<string, number>();
	const answer = (sql: string, values: unknown[] | undefined): SqlSessionStorageResult => {
		// A move takes the row to its destination; a delete of the session row by its path removes it.
		if (/^UPDATE \S+ SET path = \$1, mtime_ms = \$2 WHERE path = \$3 RETURNING path$/.test(sql)) {
			const size = rowSizes.get(String(values?.[2]));
			rowSizes.delete(String(values?.[2]));
			if (size !== undefined) rowSizes.set(String(values?.[0]), size);
			return [{ path: "renamed" }];
		}
		if (new RegExp(`^DELETE FROM \\S+\\.${SESSION_TABLE} WHERE path = \\$1$`).test(sql)) {
			rowSizes.delete(String(values?.[0]));
			return [];
		}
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
					text_oid: TYPE_OIDS.text,
					bigint_oid: TYPE_OIDS.bigint,
					bytea_oid: TYPE_OIDS.bytea,
				};
			});
		}
		// The receipt table carries its own check constraint, which the store made with it.
		const receipts = tableOf(values) === RECEIPTS_TABLE;
		if (sql.startsWith("SELECT 'trigger' AS kind")) {
			const own = receipts ? [{ kind: "constraint", name: RECEIPT_STATE_CHECK.name }] : [];
			return [...own, ...(server.plantedObjects ?? [])];
		}
		if (sql.startsWith("SELECT k.conname::text AS name, pg_catalog.pg_get_constraintdef(")) {
			return receipts ? [RECEIPT_STATE_CHECK] : [];
		}
		// The blob and receipt tables' primary keys, and the grants the store's login holds on them.
		if (sql.startsWith("SELECT a.attname::text AS name FROM pg_catalog.pg_index i")) {
			return [{ name: receipts ? "request_id" : "sha256" }];
		}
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
		// The heartbeat's read beside its update: the claimed session's row is still this store's.
		if (sql.startsWith("SELECT session_id FROM")) return [{ session_id: ID }];
		if (sql.endsWith("RETURNING path")) return [{ path: "renamed" }];
		// The index load: each session's path, time and size.
		if (sql.startsWith("SELECT path, mtime_ms, byte_len")) {
			return (server.indexed ?? []).map(path => ({ path, mtime_ms: 1, byte_len: 0 }));
		}
		// A row lock that reads a directory's range beside the paths it names: those paths, and every indexed path under
		// the directory (its value that ends with the separator), as the server's range read finds them. A directory
		// delete names no path under its directory, so only the range brings it the rows it deletes there.
		if (sql.startsWith("SELECT path FROM") && sql.includes(" OR (")) {
			const strings = (values ?? []).filter((value): value is string => typeof value === "string");
			const dir = sql.includes(' COLLATE "C" >= ') ? strings.find(value => value.endsWith("/")) : undefined;
			const under = dir === undefined ? [] : (server.indexed ?? []).filter(path => path.startsWith(dir));
			return [...new Set([...strings.filter(value => value.endsWith(".jsonl")), ...under])]
				.sort()
				.map(path => ({ path }));
		}
		if (sql.startsWith("SELECT path FROM")) return [{ path: "exists" }];
		if (sql.startsWith("SELECT byte_len FROM")) return [{ byte_len: server.sizes?.[String(values?.[0])] ?? 0 }];
		if (/^INSERT INTO \S+ \(path, content, mtime_ms, title, /.test(sql)) {
			rowSizes.set(String(values?.[0]), Number(values?.[5]));
			return [];
		}
		if (sql.startsWith("SELECT byte_len, CAST(xmin AS text) AS tag FROM")) {
			const size = rowSizes.get(String(values?.[0]));
			return size === undefined ? [] : [{ byte_len: size, tag: "1" }];
		}
		// The session row of a whole read, of a head and tail read, and of a window read, each with its title columns:
		// an empty session, whose row holds none of any window, as its size and its counts say.
		const untitled = { title: null, title_source: null, title_updated_at: null };
		// Each row also says the path it is stored under: the one text value the read binds.
		const path = (values ?? []).find(value => typeof value === "string");
		if (/^SELECT 0 AS kind, 0 AS start_offset, content\b/.test(sql)) {
			return [{ kind: 0, start_offset: 0, content: "", byte_len: 0, ...untitled, path }];
		}
		if (sql.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE")) {
			return [
				{
					kind: 0,
					start_offset: 0,
					head: new Uint8Array(),
					tail: new Uint8Array(),
					head_want: 0,
					tail_want: 0,
					byte_len: 0,
					...untitled,
					path,
				},
			];
		}
		if (sql.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len")) {
			return [{ kind: 0, start_offset: 0, byte_len: 0, bytes: new Uint8Array(), want: 0, ...untitled, path }];
		}
		// An append: values path, the expected size (null for no check), mtime, then the bytes' length. The row grows
		// from the size the check expected, or else from the size the table holds.
		if (sql.startsWith("WITH size AS MATERIALIZED ")) {
			const expected = values?.[1] ?? null;
			const from = expected ?? server.sizes?.[String(values?.[0])] ?? 0;
			rowSizes.set(String(values?.[0]), Number(from) + Number(values?.[3]));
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

// The receipt table `<table>_reqs` too (CHAIN9 r6 section 4 and U5).
const UNQUALIFIED_TABLE = new RegExp(`(?<![".\\w])(${SESSION_TABLE}(?:_parts|_reqs)?|${LEASE_TABLE})\\b`, "g");
const BARE_RELATION_VALUE = new RegExp(`^(${SESSION_TABLE}(_parts|_reqs)?|${LEASE_TABLE}(_holder)?)$`);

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
			/^SELECT holder FROM \S+ WHERE session_id = \$1 AND holder = \$2 FOR SHARE$/,
			/^SELECT holder FROM \S+ WHERE session_id = \$1 AND holder <> \$2 AND NOT \(heartbeat_at < .* OR heartbeat_at > /,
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
			// The directory delete's delete of the rows its lock found under the directory, with their parts, so that the
			// checks below see it: sent only when the fake answers that lock with a row under the directory.
			/^WITH gone AS \(DELETE FROM/,
			/^WITH size AS MATERIALIZED \(SELECT byte_len FROM "public"\.\S+ WHERE path = \$1 /,
			// The receipt gate's read and a request's result (CHAIN9 r6 section 4), and the receipt table's own check
			// constraint, read at start-up (r6 section 13, 00:42Z).
			/^SELECT state, result FROM "public"\.\S+_reqs WHERE request_id = \$1$/,
			/^INSERT INTO "public"\.\S+_reqs \(request_id, state, result\) VALUES \(\$1, 'done', \$2\)$/,
			/^SELECT k\.conname::text AS name, pg_catalog\.pg_get_constraintdef\(k\.oid\) AS definition /,
		];
		expect(kinds.filter(kind => !sent.some(statement => kind.test(statement.sql))).map(String)).toEqual([]);
		expect(unlockedStatements(sent, CLAIM_OPENINGS)).toEqual([]);
		// The holder token is a bound parameter: every comparison with it names a placeholder, but in an append's
		// first round trip, a simple query that binds no value, where it comes after the opening as a literal of its
		// own form, 32 lower-case hex digits.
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
						!opensAppend(statement.sql) || /\bholder\s*(?:=|<>)\s*'(?![0-9a-f]{32}')/.test(statement.sql),
				)
				.map(s => s.sql),
		).toEqual([]);
		expect(sent.some(statement => statement.sql.includes(" AND holder = $"))).toBe(true);
		expect(sent.some(statement => opensAppend(statement.sql) && holderLiteral.test(statement.sql))).toBe(true);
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

/** A PostgreSQL URL for `role` on `db`'s server (trust authentication over the scratch socket). */
function urlAs(db: LeaseDb, role: string): string {
	const url = new URL(db.dsn);
	url.username = role;
	return url.toString();
}

/**
 * The statements that make login `role` and make the test's own login a member of it, so the test may act as
 * the role with SET ROLE and the clean-up may end the role's connections and drop what it owns: a login with
 * CREATEROLE and no superuser holds only ADMIN OPTION on a role it makes (PostgreSQL 16 and later), and SET
 * ROLE, pg_terminate_backend and DROP OWNED BY need membership in the role.
 */
function createLogin(role: string): string[] {
	return [`CREATE ROLE ${role} LOGIN`, `GRANT ${role} TO CURRENT_USER`];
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
	const admin = new SQL(pgUrl ?? "");
	const dir = TempDir.createSync("@omp-sql-nocreate-");
	const urlFor = (role: string): string => {
		const url = new URL(pgUrl ?? "");
		url.pathname = `/${database}`;
		url.username = role;
		return url.toString();
	};
	const owner = new SQL(urlFor(new URL(pgUrl ?? "").username));
	const cleanUp = async () => {
		await owner.end();
		await admin.unsafe(
			`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND pid <> pg_backend_pid()`,
		);
		await admin.unsafe(`DROP DATABASE IF EXISTS ${database}`);
		await admin.unsafe(`DROP ROLE IF EXISTS ${agent}`);
		await admin.end();
		dir.removeSync();
	};
	await admin.unsafe(`CREATE DATABASE ${database}`);
	try {
		await (await SqlSessionStorage.create({ client: owner, claims: true })).drain();
		for (const table of without) await owner.unsafe(`DROP TABLE ${table}`);
		// The receipt table too: every journal write and settle writes it (CHAIN9 r6 section 4).
		const kept = [SESSION_TABLE, PARTS_TABLE, BLOBS_TABLE, REFS_TABLE, IDS_TABLE, RECEIPTS_TABLE, LEASE_TABLE].filter(
			table => !without.includes(table),
		);
		for (const statement of [
			...createLogin(agent),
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

describe.skipIf(!pgUrl)("OMP_SESSION_SQL_CREATE_TABLE on PostgreSQL", () => {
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
		const client = new SQL(login.agentUrl);
		const recorded = await outcome(
			SqlSessionStorage.create({
				client: recordingClient(client as unknown as SqlSessionStorageClient, sent),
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
 * the read-only read, in the same simple query. Tracked per connection, in
 * the order sent.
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
			// A one-shot (the lease heartbeat) carries its whole transaction, `COMMIT` included, in this one query.
			open.set(connection, !/; COMMIT$/i.test(text));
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
		const url = new URL(proxy.urlFor(pgUrl ?? ""));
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
			// Seven tables (the receipt table `<table>_reqs` among them, CHAIN9 r6 section 4 and U5), the session and
			// parts path indexes, the reference and lease indexes, and the id table's two indexes (on session_id and on
			// path COLLATE "C").
			first: { locks: 1, creates: 13 },
			again: { locks: 0, creates: 0 },
		});
	});
});

describe.skipIf(!pgUrl)("SqlSessionStorage on PostgreSQL against planted objects", () => {
	it("never runs a function or an operator another login planted in public", async () => {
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
		for (const statement of createLogin(attacker)) await db.sql(statement);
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
			await db.sql(`DROP OWNED BY ${attacker}`);
			await db.sql(`DROP ROLE ${attacker}`);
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
				const client = new SQL(db.dsn);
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
			// A delete from the session table fires the key's cascade on the other table, and so that table's trigger.
			statements: (db, log) => [
				plantedLogger(log),
				`GRANT EXECUTE ON FUNCTION public.planted_logged_${process.pid}(text) TO PUBLIC`,
				...createLogin(planter),
				`GRANT USAGE, CREATE ON SCHEMA public TO ${planter}`,
				`GRANT REFERENCES ON ${db.table} TO ${planter}`,
				`SET ROLE ${planter}; CREATE TABLE public.planted_fkref_${process.pid} (path text REFERENCES ${db.table} (path) ON DELETE CASCADE); CREATE FUNCTION public.planted_fkref_trg_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM public.planted_logged_${process.pid}('referencing table trigger'); RETURN OLD; END $$; CREATE TRIGGER planted BEFORE DELETE ON public.planted_fkref_${process.pid} FOR EACH ROW EXECUTE FUNCTION public.planted_fkref_trg_${process.pid}(); RESET ROLE`,
			],
			afterWrite: db => [
				`SET ROLE ${planter}; INSERT INTO public.planted_fkref_${process.pid} VALUES ($q$${sessionPath(db)}$q$); RESET ROLE`,
			],
			named: ["has a foreign key of table public.planted_fkref_", "referencing it"],
		},
		// The receipt table gets every check the other tables get (r6 section 13, 00:42Z): rows 3 and 4.
		{
			name: "a trigger on the receipt table",
			statements: (db, log) => [
				`CREATE FUNCTION public.planted_trigger_${process.pid}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${log} VALUES ('receipt trigger'); RETURN NEW; END $$`,
				`CREATE TRIGGER planted BEFORE INSERT OR UPDATE ON ${db.table}_reqs FOR EACH ROW EXECUTE FUNCTION public.planted_trigger_${process.pid}()`,
			],
			named: ["_reqs has trigger planted"],
		},
		{
			name: "a column default on the receipt table that calls a planted function",
			// A settle's insert of `void` names no result, so the default would run in it.
			statements: (db, log) => [
				plantedLogger(log),
				`ALTER TABLE ${db.table}_reqs ALTER COLUMN result SET DEFAULT public.planted_logged_${process.pid}('receipt default')`,
			],
			named: ["_reqs has a default on column result"],
		},
		{
			name: "a second check constraint on the receipt table, beside its own",
			// The table check accepts exactly one check constraint, the store's own, by its definition.
			statements: (db, log) => [
				plantedLogger(log),
				`ALTER TABLE ${db.table}_reqs ADD CONSTRAINT planted CHECK (public.planted_logged_${process.pid}(state) IS NOT NULL)`,
			],
			named: ["_reqs has constraint planted, not a primary key, unique or not-null constraint"],
		},
		{
			name: "the receipt table's check replaced by a planted one under the same name",
			// Matched by its definition, not by its name.
			statements: (db, log) => [
				plantedLogger(log),
				`ALTER TABLE ${db.table}_reqs DROP CONSTRAINT ${db.table}_reqs_state_check`,
				`ALTER TABLE ${db.table}_reqs ADD CONSTRAINT ${db.table}_reqs_state_check CHECK (public.planted_logged_${process.pid}(state) IS NOT NULL)`,
			],
			named: ["_reqs has constraint", "_reqs_state_check, not a primary key, unique or not-null constraint"],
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
		it(`${plant.opens ? "opens" : "refuses to open"} on tables with ${plant.name}, and runs none of its code`, async () => {
			await using db = await openLeaseDb("postgres", pgUrl ?? "");
			const log = `public.planted_log_${process.pid}`;
			// The store runs as a login with row access only, not as the scratch server's
			// superuser, which no row-level security policy binds.
			const storeRole = `planted_store_${process.pid}`;
			await db.sql(`CREATE TABLE ${log} (what TEXT)`);
			await db.sql(`GRANT INSERT ON ${log} TO PUBLIC`);
			try {
				// The store made the tables as this login, which owns them, and plants as their owner.
				await (await db.open()).drain();
				for (const statement of plant.statements(db, log)) await db.sql(statement);
				for (const statement of createLogin(storeRole)) await db.sql(statement);
				await db.sql(`GRANT USAGE, CREATE ON SCHEMA public TO ${storeRole}`);
				await db.sql(
					// The receipt table too: every journal write and settle writes it (CHAIN9 r6 section 4).
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${db.table}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table}_ids, ${db.table}_reqs, ${db.leaseTable} TO ${storeRole}`,
				);
				const client = new SQL(urlAs(db, storeRole));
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
				await db.sql(
					`DROP TABLE IF EXISTS ${db.leaseTable}, ${db.table}_parts, ${db.table}_blobs, ${db.table}_refs, ${db.table}_reqs, ${db.table} CASCADE`,
				);
				await db.sql(
					`DROP TABLE IF EXISTS public.planted_parted_${process.pid}, public.planted_parent_${process.pid}, public.planted_other_${process.pid}, public.planted_fkref_${process.pid} CASCADE`,
				);
				await db.sql(`DROP TABLE IF EXISTS ${log}`);
				await db.sql(
					`DROP FUNCTION IF EXISTS public.planted_to_ts_${process.pid}(bigint), public.planted_trigger_${process.pid}(), public.planted_policy_${process.pid}(), public.planted_child_${process.pid}(), public.planted_key_${process.pid}(text), public.planted_logged_${process.pid}(text), public.planted_fkref_trg_${process.pid}() CASCADE`,
				);
				await db.sql(`DROP TYPE IF EXISTS public.planted_ts_${process.pid} CASCADE`);
				for (const role of [storeRole, planter]) {
					await db.sql(`DROP OWNED BY ${role}`).catch(() => undefined);
					await db.sql(`DROP ROLE IF EXISTS ${role}`);
				}
			}
		}, 30_000);
	}
});

describe.skipIf(!pgUrl)("the receipt table's own check constraint (r6 section 13, 00:42Z)", () => {
	// Row 1: the table check accepts the check the store made, matched by `pg_get_constraintdef`, on the server the
	// run names; with `quote_all_identifiers` on, which quotes every name of the definition, too.
	for (const quoted of [false, true]) {
		it(`row 1: a store starts again on the receipt table it made, its check matched by its definition${quoted ? ", quote_all_identifiers on" : ""}`, async () => {
			await using db = await openLeaseDb("postgres", pgUrl ?? "");
			await (await db.open({ claims: false })).drain();
			const client = new SQL(pgUrl ?? "", quoted ? { connection: { quote_all_identifiers: "on" } } : {});
			try {
				const [check] = (await client.unsafe(
					"SELECT pg_catalog.current_setting('server_version') AS version, " +
						"pg_catalog.pg_get_constraintdef(k.oid) AS definition FROM pg_catalog.pg_constraint k " +
						`WHERE k.conrelid = '${db.table}_reqs'::regclass AND k.contype = 'c'`,
				)) as Array<{ version: string; definition: string }>;
				// The start's answer is read, not awaited bare: a start that rejects fails the row's own assertion.
				const starting = await SqlSessionStorage.create({ client, table: db.table, claims: false }).then(
					(created): SqlSessionStorage | Error => created,
					(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
				);
				const storage = starting instanceof SqlSessionStorage ? starting : undefined;
				const file = sessionPath(db);
				if (storage) {
					await storage.writeText(file, transcript(ID, "on the store's own receipt table"));
					await storage.drain();
				}
				console.log(`row 1 on PostgreSQL ${check?.version}: ${check?.definition}`);
				expect({
					started: starting instanceof Error ? starting.name : "ok",
					definition: check?.definition,
					stored: storage ? await storage.readText(file) : "not started",
				}).toEqual({
					started: "ok",
					definition: quoted
						? `CHECK (("state" = ANY (ARRAY['done'::"text", 'void'::"text"])))`
						: RECEIPT_STATE_CHECK.definition,
					stored: transcript(ID, "on the store's own receipt table"),
				});
			} finally {
				await client.end();
			}
		}, 30_000);
	}
});
