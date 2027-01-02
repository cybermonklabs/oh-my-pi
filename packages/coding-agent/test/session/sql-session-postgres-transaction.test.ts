/**
 * How `SqlSessionStorage` runs its statements on PostgreSQL. Every case but
 * the last two runs without a server: a fake client hands out reserved
 * connections that record every message, `release()` and `close()`, and
 * answer by a script in the shapes Bun 1.4.4 gives: a simple query answers
 * one result per statement, each with its `command`; a server error has
 * `name` `PostgresError` and the SQLSTATE in `errno`; a lost connection has
 * the code `ERR_POSTGRES_CONNECTION_CLOSED` and no `errno`. The client's own
 * `unsafe()` and `transaction()` refuse and record the call: on PostgreSQL the
 * store sends nothing there. It holds:
 * - the transaction runner's state table, one test per row;
 * - the open (the probe, the openings its answer builds, the schema
 *   statements), the lease's claim, heartbeat, release and fence, and the
 *   client's `reserve()`;
 * - for every operation of the store, that each connection it reserved began
 *   with the opening and ended with COMMIT or ROLLBACK;
 * - on a real server, that a `transaction_timeout` another client left on the
 *   store's connection does not decide when a store transaction ends: a left
 *   value shorter than a positive default for the login ends none, and with a
 *   longer one the default still ends it. Both run only when
 *   `OMP_TEST_SQL_POSTGRES_URL` (the store's database, on PostgreSQL directly)
 *   is set. `OMP_TEST_SQL_POSTGRES_ADMIN_URL`, when set, is the same database
 *   as a login that may alter the defaults of the store's login there (a
 *   superuser); without it the store's own login alters its own. The file
 *   then reads the store's server once, when it loads, since Bun skips a case
 *   only on what it knows then. Both are skipped,
 *   and the file logs why once, when the store's URL does not reach PostgreSQL
 *   directly (through a pooler such as PgBouncer a new connection can get a
 *   server connection that started with another default, and the store's
 *   reservation another server connection than the test's `SET`) or the
 *   server is older than PostgreSQL 17. A read no server answers fails these
 *   two cases with its error, and every other case of the file still runs.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionStorageBackend } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	isSessionStoreOutage,
	SessionLeaseLostError,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { PG_CONDITIONAL_PARAMETERS, pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import {
	postgresWriteIdleCapMs,
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageOptions,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { reachesPostgresDirectly } from "./postgres-left-settings-harness";
import { type LeaseDb, openLeaseDb, rejection, until } from "./sql-session-lease-fixture";

const STORE_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;

/** `name` as a quoted identifier. */
function quoted(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

const ID = "01a1f400-0000-7000-8000-000000000001";
const OTHER_ID = "01a1f400-0000-7000-8000-000000000002";
const FILE = `/sessions/p/2026-11-20T00-00-00-000Z_${ID}.jsonl`;
const OTHER_FILE = `/sessions/p/2026-11-20T00-00-00-000Z_${OTHER_ID}.jsonl`;
const MOVED = `/sessions/p/2026-11-20T00-00-00-000Z_${ID}-moved.jsonl`;
const CREATED = `/sessions/p/2026-11-20T00-00-00-000Z_${ID}-created.jsonl`;
/** A subagent's transcript in the artifacts directory of {@link FILE}'s session. */
const ARTIFACT = `/sessions/p/2026-11-20T00-00-00-000Z_${ID}/subagent.jsonl`;
/** A path whose session row is gone while a reference of it is left. */
const GONE = "/sessions/p/2026-11-19T00-00-00-000Z_01a1f400-0000-7000-8000-000000000003.jsonl";
const HEADER = `{"type":"session","id":"${ID}"}\n`;
const TITLE = { title: "title", source: "user", updatedAt: "2026-11-20" } as const;

/** The SHA-256 of `data` in hex: a blob's key. */
function sha256Hex(data: Uint8Array): string {
	return new Bun.SHA256().update(data).digest("hex");
}

/** An image longer than 256 bytes, so a store whose rows hold 128 stores it as three parts or more. */
const IMAGE = Buffer.from("the bytes of a session image, kept as three parts or more; ".repeat(5));
const IMAGE_HASH = sha256Hex(IMAGE);
const IMAGE_LINE = `{"type":"message","image":"blob:sha256:${IMAGE_HASH}"}\n`;
/** An image of at most 128 bytes, stored whole. */
const ICON = Buffer.from("an icon");
const ICON_HASH = sha256Hex(ICON);

const REFS_COMPLETE = { path: "#omp-refs-complete-2", sha256: "0".repeat(64) };

const SESSIONS = '"public".omp_session_files';
const BLOBS = '"public".omp_session_files_blobs';
const REFS = '"public".omp_session_files_refs';
const LEASES = '"public".omp_session_leases';

const READ_ONLY_SETTINGS = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
/**
 * An append's read-only check, in its first round trip before its fence: on a read-only default the session keeps
 * it casts its mark to an integer, which fails with SQLSTATE 22P02 and a message that quotes the mark.
 */
const READ_ONLY_MARK = "omp_read_only_default";
const READ_ONLY_CHECK =
	"SELECT CAST(CASE WHEN setting = 'on' AND reset_val = 'on' " +
	`THEN '${READ_ONLY_MARK}' ELSE '0' END AS integer) FROM pg_catalog.pg_settings ` +
	"WHERE name = 'default_transaction_read_only'";
const READ_ONLY_REFUSAL = "keeps a read-only default";
const START_UP_LOCK = "SELECT pg_advisory_xact_lock(8029197265931694963)";
const CONNECTION_CLOSED = "ERR_POSTGRES_CONNECTION_CLOSED";
const REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
/**
 * The store's retry rule, stated here and not read from the store: an
 * operation that meets connections it cannot repair runs again on at most
 * three more of them, four attempts in all. Cases 12 and 13 count from this
 * literal, not from `PG_REPAIR_RETRIES`: a count taken from the constant
 * passes whatever value the constant takes.
 */
const REPAIRLESS_RETRIES = 3;
const NO_RESERVE =
	"SqlSessionStorage: a PostgreSQL client must provide reserve(), which Bun.SQL does: the store runs each transaction on one reserved connection";

const PROBE = /^SELECT name FROM pg_catalog\.pg_settings WHERE name\b/;
const LOOK = /^SELECT pg_catalog\.to_regclass\(\$1\) IS NOT NULL AS session, /;
const TITLE_UPDATE = /^UPDATE "public"\.omp_session_files SET title = /;
/** The index load: every session row's path, time and size. */
const INDEX_LOAD = /^SELECT path, mtime_ms, byte_len FROM "public"\.omp_session_files$/;
/** A whole read: the session row's content, then its parts. */
const FULL_READ = /^SELECT 0 AS kind, 0 AS start_offset, content\b/;
const SLICES = /^SELECT 0 AS kind, 0 AS start_offset, CASE /;
/** A window read: the session row with its size, then the parts the window covers. */
const WINDOW_READ = /^SELECT 0 AS kind, 0 AS start_offset, byte_len, /;
/** An append or a batch of appends: one statement, every value bound (its size check, row, parts and references). */
const APPEND = /^WITH size AS MATERIALIZED \(SELECT byte_len FROM "public"\.omp_session_files /;
/** A full write's upsert, which names its target `target` (a session table may be named `excluded`). */
const UPSERT =
	/^INSERT INTO "public"\.omp_session_files AS target \(path, content, .* ON CONFLICT \(path\) DO UPDATE SET /;
const LOCK_SIZE = /^SELECT byte_len FROM "public"\.omp_session_files WHERE path = \$1 FOR UPDATE$/;
const DELETE_PARTS = /^DELETE FROM "public"\.omp_session_files_parts WHERE path = \$1$/;
const SELECT_SIZES = /^SELECT sha256, byte_len FROM "public"\.omp_session_files_blobs /;
const LOCK_BLOBS_SHARED = /^SELECT sha256 FROM "public"\.omp_session_files_blobs WHERE .* FOR SHARE$/;
const LOCK_BLOBS_EXCLUSIVE = /^SELECT sha256 FROM "public"\.omp_session_files_blobs WHERE .* FOR UPDATE$/;
const OLD_BLOBS = /^SELECT sha256 FROM "public"\.omp_session_files_blobs WHERE .* AND created_ms < /;
const INSERT_REF = /^INSERT INTO "public"\.omp_session_files_refs /;
const REFERENCED = /^SELECT (?:DISTINCT )?sha256 FROM "public"\.omp_session_files_refs WHERE sha256 IN /;
const REFS_OF = /^SELECT sha256, path FROM "public"\.omp_session_files_refs WHERE path IN /;
const REFERENCE_ROOTS =
	/^SELECT DISTINCT r\.sha256 AS sha256 FROM "public"\.omp_session_files_refs AS r JOIN "public"\.omp_session_files AS f ON f\.path = r\.path$/;
const CLAIM_BOUND = /^SET LOCAL lock_timeout = \d+$/;
const CLAIM_LOCK = /^SELECT pg_catalog\.pg_try_advisory_xact_lock\(\d+, .* AS locked$/;
const CLAIM = /^INSERT INTO "public"\.omp_session_leases .* RETURNING holder$/;
const FENCE_BOUND = "SET LOCAL lock_timeout = 2000";
const FENCE_RESET = "SET LOCAL lock_timeout TO DEFAULT";
/**
 * A fence's statements, each with the session id and the holder token written in: the session's advisory lock
 * (shared for a claimed session, exclusive for any other), then, in a statement of its own, a claimed session's held
 * row read `FOR KEY SHARE`, or another holder's fresh row of any other session. A claimed session here is {@link ID};
 * another session's id is any plain id a file names, such as {@link CREATED}'s.
 */
const CLAIMED_ID = "[0-9a-f-]{36}";
const PLAIN_ID = String.raw`[\w.:@+=-]+`;
const fenceLockLiteral = (id: string, lock = "pg_advisory_xact_lock_shared"): RegExp =>
	new RegExp(
		String.raw`^SELECT pg_catalog\.${lock}\(\d+, ` +
			String.raw`pg_catalog\.hashtext\(pg_catalog\.textcat\('[^']*:', '${id}'\)\)\)$`,
	);
const FENCE_LOCK_LITERAL = fenceLockLiteral(CLAIMED_ID);
const HELD_LITERAL =
	/^SELECT holder FROM "public"\.omp_session_leases WHERE session_id = '[0-9a-f-]{36}' AND holder = '[0-9a-f]{32}' FOR KEY SHARE$/;
const FOREIGN_LITERAL = new RegExp(
	String.raw`^SELECT holder FROM "public"\.omp_session_leases WHERE session_id = '${PLAIN_ID}' ` +
		String.raw`AND holder <> '[0-9a-f]{32}' AND NOT `,
);
/** A fence as a write other than an append sends it: one simple query of its two statements, in one round trip. */
const HELD_FENCE = new RegExp(`${FENCE_LOCK_LITERAL.source.slice(0, -1)}; ${HELD_LITERAL.source.slice(1)}`);
const FOREIGN_FENCE = new RegExp(
	`${fenceLockLiteral(PLAIN_ID, "pg_advisory_xact_lock").source.slice(0, -1)}; ${FOREIGN_LITERAL.source.slice(1)}`,
);
/** The release's statement bound: 2 s, or the login's own `statement_timeout` (its `reset_val`) when that is lower. */
const RELEASE_BOUND =
	"SELECT pg_catalog.set_config('statement_timeout', CAST(CASE " +
	"WHEN d.ms OPERATOR(pg_catalog.>) 0 AND d.ms OPERATOR(pg_catalog.<) 2000 THEN d.ms ELSE 2000 " +
	"END AS pg_catalog.text), true) FROM (SELECT CAST(s.reset_val AS pg_catalog.int8) AS ms " +
	"FROM pg_catalog.pg_settings s WHERE s.name OPERATOR(pg_catalog.=) 'statement_timeout') d";
const RELEASE = /^DELETE FROM "public"\.omp_session_leases WHERE session_id = \$1 AND holder = \$2$/;
/** The heartbeat's own bounds, after the opening and the read-only check, in one message. */
/** The heartbeat's lock bound, inside its one query; it sets no idle-in-transaction bound of its own. */
const HEARTBEAT_BOUNDS = "SET LOCAL lock_timeout = 500";
/** The heartbeat's UPDATE, wherever it sits: on its own, or inside the one query that carries the whole transaction. */
const HEARTBEAT = /UPDATE "public"\.omp_session_leases SET heartbeat_at = .* RETURNING session_id/;
/**
 * The whole heartbeat transaction as one simple query: the write opening, the read-only check, the lock bound,
 * the update of the rows this holder still has (`FOR NO KEY UPDATE SKIP LOCKED`), the read of the rows it holds,
 * and `COMMIT`. Nothing of it waits for the client, so the server can never end it for idleness.
 */
const HEARTBEAT_ONE_SHOT =
	/^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;[\s\S]*SET LOCAL lock_timeout = 500; UPDATE "public"\.omp_session_leases SET heartbeat_at = [\s\S]*FOR NO KEY UPDATE SKIP LOCKED\)[\s\S]* RETURNING session_id; SELECT session_id FROM "public"\.omp_session_leases WHERE holder = '[0-9a-f]{32}' AND session_id IN \([^)]*\); COMMIT$/;
const INSERT_PART = /^INSERT INTO "public"\.omp_session_files_parts \(path, start_offset, content\) VALUES /;
const DELETE_STAGING = /^DELETE FROM "public"\.omp_session_files_parts WHERE path >= \$1 AND path < \$2 AND /;
const STAGED_BYTES =
	/^SELECT octet_length\(content\) AS len FROM "public"\.omp_session_files_parts WHERE path = \$1 FOR UPDATE$/;
const RENAME_PARTS = /^UPDATE "public"\.omp_session_files_parts SET path = /;
const CHUNKS_START = /^SELECT byte_len, octet_length\(convert_to\(content, 'UTF8'\)\) AS content_len, /;
/** A page of parts: the parts from `next`, kept while the running count of the bytes the page returns is in its bound. */
const CHUNKS_PAGE =
	/^SELECT start_offset, content, path FROM \(SELECT start_offset, content, path, sum\(.+ FROM "public"\.omp_session_files_parts WHERE path = \$1 AND start_offset >= /;

/** The statements that make the store's tables, exactly as buildQueries gives them. */
const SCHEMA = [
	'CREATE TABLE IF NOT EXISTS "public".omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)',
	'CREATE INDEX IF NOT EXISTS omp_session_files_cpath ON "public".omp_session_files (path COLLATE "C")',
	'CREATE TABLE IF NOT EXISTS "public".omp_session_files_parts (path TEXT NOT NULL, start_offset BIGINT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, start_offset))',
	'CREATE INDEX IF NOT EXISTS omp_session_files_ppath ON "public".omp_session_files_parts (path COLLATE "C")',
	'CREATE TABLE IF NOT EXISTS "public".omp_session_files_blobs (sha256 TEXT PRIMARY KEY, content BYTEA NOT NULL, byte_len BIGINT NOT NULL, mime_type TEXT, created_ms BIGINT NOT NULL)',
	'CREATE TABLE IF NOT EXISTS "public".omp_session_files_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))',
	'CREATE INDEX IF NOT EXISTS omp_session_files_rhash ON "public".omp_session_files_refs (sha256)',
	'CREATE TABLE IF NOT EXISTS "public".omp_session_leases (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL, host TEXT NOT NULL, pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, heartbeat_at BIGINT NOT NULL)',
	'CREATE INDEX IF NOT EXISTS omp_session_leases_holder ON "public".omp_session_leases (holder)',
].join("; ");

/** The columns of the store's tables and their declared types. */
const DECLARED: Record<string, Record<string, "text" | "bigint" | "bytea">> = {
	omp_session_files: {
		path: "text",
		content: "text",
		mtime_ms: "bigint",
		title: "text",
		title_source: "text",
		title_updated_at: "text",
		byte_len: "bigint",
	},
	omp_session_files_parts: { path: "text", start_offset: "bigint", content: "text" },
	omp_session_files_blobs: {
		sha256: "text",
		content: "bytea",
		byte_len: "bigint",
		mime_type: "text",
		created_ms: "bigint",
	},
	omp_session_files_refs: { path: "text", sha256: "text" },
	omp_session_files_ids: { path: "text", session_id: "text" },
	omp_session_leases: {
		session_id: "text",
		holder: "text",
		host: "text",
		pid: "bigint",
		acquired_at: "bigint",
		heartbeat_at: "bigint",
	},
};
/** The OID PostgreSQL gives each declared type. */
const TYPE_OIDS = { text: "25", bigint: "20", bytea: "17" } as const;
/** The primary key of the blob, reference and id tables. */
const KEYS: Record<string, readonly string[]> = {
	omp_session_files_blobs: ["sha256"],
	omp_session_files_refs: ["path", "sha256"],
	omp_session_files_ids: ["path"],
};

/** A message a reserved connection received. */
interface Sent {
	readonly sql: string;
	readonly values: unknown[] | undefined;
}

/** A reserved connection, as the fake saw it. */
interface Connection {
	/** Numbered from 1, in `reserve()` order. */
	readonly number: number;
	readonly messages: Sent[];
	releases: number;
	closes: number;
}

/** How one reserved connection fails; one with no script answers everything. */
interface ConnectionScript {
	/** `reserve()` rejects with this error, and reserves nothing. */
	readonly refuseReserve?: Error;
	/** The opening is refused with a server error of this SQLSTATE, or the connection ends before or after its answer. */
	readonly opening?: { readonly sqlstate: string } | "ends before its answer" | "ends after its answer";
	/** The first later statement `match` matches is refused with a server error of `sqlstate`. */
	readonly statement?: { readonly match: RegExp; readonly sqlstate: string };
	/** `COMMIT` answers that the transaction rolled back, or the connection ends while it runs. */
	readonly commit?: "answers ROLLBACK" | "ends";
	/** The connection ends while `ROLLBACK` runs. */
	readonly rollbackFails?: true;
}

/** A message whose answer a pooler or the wire replaces with a nonfatal error (see {@link FakeServer.garbles}). */
interface Garble {
	readonly match: RegExp;
	readonly sqlstate: string;
	readonly delayMs?: number;
	readonly commitEnds?: true;
	readonly closeRejects?: string;
	readonly ends?: "with no answer" | "with a FATAL";
	readonly rollsBack?: true;
	readonly error?: Error;
	readonly releaseRejects?: true;
	readonly nextReserveRejects?: Error;
}

/** What the fake server holds. */
interface FakeServer {
	/** The conditional parameters `pg_settings` has, as the probe reads them. */
	parameters: string[];
	/** Whether the store's tables exist; the store's `CREATE TABLE` makes them. */
	tables: boolean;
	/** Whether the lease table has its holder index; the store's `CREATE INDEX` makes it. */
	holderIndex: boolean;
	/** Whether the id table exists, with its index on `session_id`; the store, which may not make it here, keeps it then. */
	ids: boolean;
	/** A session table from before the added columns, with rows that lack `byte_len`. */
	legacy: boolean;
	/** `setting` and `reset_val` of `default_transaction_read_only`. */
	readOnly: { setting: string; reset_val: string };
	/** Session rows: each path with its `byte_len`. */
	sessions: Map<string, number>;
	/** Sessions whose lease this store's claim statement took. */
	claimed: Set<string>;
	/** How many exclusive try-locks the fake refuses before granting one. */
	busyClaims: number;
	/** Sessions whose lease another holder keeps fresh. */
	foreign: Set<string>;
	/** Whether the heartbeat's UPDATE finds the lease rows it refreshes. */
	heartbeatFinds: boolean;
	/**
	 * Sessions whose lease row another transaction locks: the heartbeat's UPDATE that skips locked rows passes them
	 * over.
	 */
	lockedRows: Set<string>;
	/** Blob rows: each hash with its bytes, `byte_len` and `created_ms`. */
	blobs: Map<string, { content: Uint8Array; byteLen: number; createdMs: number }>;
	/** Reference rows. */
	refs: Array<{ path: string; sha256: string }>;
	/**
	 * The UTF-8 bytes of the parts a part insert put under each path (a streamed full write's staging parts, an
	 * append batch's), moved by a parts rename: what a streamed full write's swap reads back. A session's own
	 * bytes are its `byte_len` in {@link sessions}, which a chunked read answers as one part of that many bytes.
	 */
	partBytes: Map<string, number>;
	/**
	 * Statements every connection refuses with a server error of the SQLSTATE; a `fatal` one also ends the connection,
	 * and a `once` one refuses only the first statement it matches.
	 */
	refuse: Array<{ match: RegExp; sqlstate: string; fatal?: true; once?: true }>;
	/** Statements at which the server ends the connection (a FATAL), each once, on whichever connection runs it first. */
	ends: RegExp[];
	/**
	 * Messages the server runs to the end, `COMMIT` included, whose answer a pooler or the wire then replaces with a
	 * nonfatal error of the SQLSTATE (08007, `transaction_resolution_unknown`, say), each once: the connection stays
	 * open with no block. With `delayMs`, the error arrives that long after the server ran the message; with
	 * `commitEnds`, that connection then ends at the store's cleanup `COMMIT`; with `closeRejects`, its `close()`
	 * then rejects with a server error of that SQLSTATE. With `ends`, the connection ends instead: with no answer
	 * (the SQLSTATE unused), or with a `FATAL` of the SQLSTATE. With `rollsBack`, the server does not run the message
	 * to the end: it stops at its lock, as a lock_timeout does, so nothing of it commits and the block its `BEGIN`
	 * opened is left aborted, and the store's cleanup `COMMIT` answers `ROLLBACK`. With `error`, the answer is that
	 * very object, not a new error, as a client's wrapper may hand one object back for two answers. With
	 * `releaseRejects`, that connection's `release()` then rejects with an error of no SQLSTATE, after it gave the
	 * connection back. With `nextReserveRejects`, the next `reserve()` rejects with that error and reserves nothing.
	 */
	garbles: Garble[];
	/** How many heartbeat updates the server ran: in a one-shot each is committed with its message. */
	renewals: number;
	/**
	 * Messages the server runs to the end, `COMMIT` included, whose answer then lacks one result, each once: the one
	 * `drop` counts from the end (-1, the last, when not given). With `hole`, the reply keeps its length and that
	 * result's slot is left empty, as a client that deleted it would.
	 */
	truncates: Array<{ readonly match: RegExp; readonly drop?: number; readonly hole?: true }>;
}

interface FakePostgres {
	readonly client: SqlSessionStorageClient;
	readonly server: FakeServer;
	readonly connections: Connection[];
	/** Exact write openings of the stores this test opens on this fake. */
	readonly writeOpenings: Set<string>;
	/** Each `reserve()` call: the connection it reserved, or `"refused"`. */
	readonly reserves: Array<number | "refused">;
	/** Each call of the client's own `unsafe()` or `transaction()`. */
	readonly bare: string[];
	/** Script the next reservations, one script each, in order. */
	script(...scripts: ConnectionScript[]): void;
	/** Resolve once every reserved connection was released or closed. */
	settled(): Promise<void>;
}

function serverMessage(sqlstate: string, connection: number): string {
	return `the fake server refused with ${sqlstate} on connection ${connection}`;
}

/**
 * What a repair warning says of a client error: the error's codes alone. The client's own text, which here names the
 * connection (as a server's names the table and the role), reaches no warning.
 */
function heldMessage(sqlstate: string): string {
	return sqlstate === CONNECTION_CLOSED
		? `SQL client error ${CONNECTION_CLOSED}`
		: `SQL client error ERR_POSTGRES_SERVER_ERROR ${sqlstate}`;
}

/** A server's error, as Bun reports it. */
function serverError(sqlstate: string, connection: number): Error {
	return Object.assign(new Error(serverMessage(sqlstate, connection)), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: sqlstate,
		severity: "ERROR",
	});
}

/** A connection that ended, as Bun reports it: no `errno`. */
function connectionClosed(): Error {
	return Object.assign(new Error("Connection closed"), { name: "PostgresError", code: CONNECTION_CLOSED });
}

/** One statement's result as Bun gives it: its rows, with the command tag. */
function result(rows: unknown[], command: string): SqlSessionStorageResult {
	return Object.assign(rows, { command, count: rows.length });
}

/** The fake server's answer to one statement. */
function answer(
	server: FakeServer,
	sql: string,
	values: unknown[] | undefined,
	connection: number,
): SqlSessionStorageResult {
	const refusal = server.refuse.find(({ match }) => match.test(sql));
	if (refusal) {
		if (refusal.once) server.refuse.splice(server.refuse.indexOf(refusal), 1);
		const error = serverError(refusal.sqlstate, connection);
		throw refusal.fatal ? Object.assign(error, { severity: "FATAL" }) : error;
	}
	const bound = values ?? [];
	const first = String(bound[0]);
	const strings = bound.filter((value): value is string => typeof value === "string");
	const table = first.slice(first.lastIndexOf(".") + 1);
	const command = (sql.split(" ", 1)[0] ?? "").toUpperCase();
	const reply = (rows: unknown[]): SqlSessionStorageResult => result(rows, command);
	const session = strings.find(value => server.sessions.has(value));
	const stored = strings.flatMap(hash => {
		const blob = server.blobs.get(hash);
		return blob ? [{ sha256: hash, blob }] : [];
	});

	if (PROBE.test(sql)) {
		return reply(
			bound
				.flat()
				.filter(name => server.parameters.includes(String(name)))
				.map(name => ({ name: String(name) })),
		);
	}
	if (sql === READ_ONLY_SETTINGS) return reply([{ ...server.readOnly }]);
	// This fake has PostgreSQL's zero idle timeout default and its signed 32-bit millisecond maximum.
	const cap = sql.startsWith("SELECT pg_catalog.set_config('idle_in_transaction_session_timeout',")
		? /ELSE (\d+) END AS cap FROM /.exec(sql)?.[1]
		: undefined;
	if (cap !== undefined) return reply([{ set_config: String(Math.min(Number(cap), 2_147_483_647)) }]);
	if (sql === READ_ONLY_CHECK) {
		if (server.readOnly.setting === "on" && server.readOnly.reset_val === "on") {
			throw Object.assign(new Error(`invalid input syntax for type integer: "${READ_ONLY_MARK}"`), {
				name: "PostgresError",
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "22P02",
				severity: "ERROR",
			});
		}
		return reply([{ int4: 0 }]);
	}
	if (LOOK.test(sql)) {
		const there = server.tables;
		return reply([
			{
				session: there,
				parts: there,
				lease: there,
				blobs: there,
				refs: there,
				ids: server.ids,
				read_only_setting: server.readOnly.setting,
				read_only_reset_val: server.readOnly.reset_val,
				in_recovery: false,
			},
		]);
	}
	if (sql.startsWith("CREATE TABLE ")) server.tables = true;
	if (sql.startsWith("CREATE INDEX IF NOT EXISTS omp_session_leases_holder ")) server.holderIndex = true;
	if (sql.startsWith("SELECT attname AS column_name ")) {
		const columns =
			(server.legacy && table === "omp_session_files") || (table === "omp_session_files_ids" && !server.ids)
				? {}
				: (DECLARED[table] ?? {});
		return reply(Object.keys(columns).map(column_name => ({ column_name })));
	}
	if (sql.startsWith("SELECT i.indexrelid::text AS oid ")) {
		if (!sql.endsWith("a.attname = 'holder'")) return reply([{ oid: "2" }]);
		return reply(server.holderIndex ? [{ oid: "1" }] : []);
	}
	if (sql.startsWith("SELECT c.oid::text AS oid, c.relkind::text AS kind, ")) {
		return reply(
			server.holderIndex
				? [{ oid: "1", kind: "i", name: "public.omp_session_leases_holder", on_table: "public.omp_session_leases" }]
				: [],
		);
	}
	if (sql.startsWith("SELECT a.attname AS name, ")) {
		return reply(
			Object.entries(DECLARED[table] ?? {}).map(([name, type]) => ({
				name,
				type_oid: TYPE_OIDS[type],
				type_mod: -1,
				type,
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
			})),
		);
	}
	if (sql.startsWith("SELECT 'trigger' AS kind, ")) return reply([]);
	if (sql.startsWith("SELECT a.attname::text AS name FROM pg_catalog.pg_index ")) {
		return reply((KEYS[table] ?? []).map(name => ({ name })));
	}
	if (sql.startsWith("SELECT pg_catalog.has_table_privilege(")) return reply([{ can: true }]);
	// The store's look at the id table before it would make it: this login may make nothing there.
	if (sql.startsWith("SELECT pg_catalog.has_schema_privilege(")) {
		return reply([{ can_create: false, owns: false, indexed: server.ids }]);
	}

	// The index load: each session's path, time and size.
	if (INDEX_LOAD.test(sql)) {
		return reply([...server.sessions].map(([path, size]) => ({ path, mtime_ms: 1, byte_len: size })));
	}
	// A scoped load: the rows of the paths it names, or of the paths under the directory it names (its value that
	// ends with the separator).
	if (sql.startsWith(`SELECT path, mtime_ms, byte_len FROM ${SESSIONS} WHERE `)) {
		const dir = strings.find(value => value.endsWith("/"));
		const named = sql.includes(" WHERE path IN (");
		return reply(
			[...server.sessions]
				.filter(([path]) => (named ? strings.includes(path) : dir !== undefined && path.startsWith(dir)))
				.map(([path, size]) => ({ path, mtime_ms: 1, byte_len: size })),
		);
	}
	// The session row of a whole read, of a head and tail read, and of a window read, each with its title columns.
	const untitled = { title: null, title_source: null, title_updated_at: null };
	if (FULL_READ.test(sql)) {
		// The session's bytes are one part at offset 0, none in the row: the row's own size comes with it, the rows
		// hold that many bytes between them, and each says the path it is stored under.
		if (session === undefined) return reply([]);
		const size = server.sessions.get(session) ?? 0;
		return reply([
			{ kind: 0, start_offset: 0, content: "", byte_len: size, ...untitled, path: session },
			...(size > 0
				? [{ kind: 1, start_offset: 0, content: "x".repeat(size), byte_len: null, ...untitled, path: session }]
				: []),
		]);
	}
	if (SLICES.test(sql)) {
		return reply(
			session === undefined
				? []
				: [
						{
							kind: 0,
							start_offset: 0,
							head: new Uint8Array(),
							tail: new Uint8Array(),
							// The row holds none of either window, as its empty projections say, of a file of its size.
							head_want: 0,
							tail_want: 0,
							byte_len: server.sessions.get(session) ?? 0,
							...untitled,
							path: session,
						},
					],
		);
	}
	if (WINDOW_READ.test(sql)) {
		return reply(
			session === undefined
				? []
				: [
						{
							kind: 0,
							start_offset: 0,
							byte_len: server.sessions.get(session),
							bytes: new Uint8Array(),
							// The row holds none of the window, as its empty projection says.
							want: 0,
							...untitled,
							path: session,
						},
					],
		);
	}
	// A row lock: the rows of the paths it names and, with a directory's range, every row under that directory (its
	// value that ends with the separator), as the scoped load above. A directory delete names no path under it.
	if (
		sql.startsWith(`SELECT path FROM ${SESSIONS} WHERE path IN (`) ||
		sql.startsWith(`SELECT path FROM ${SESSIONS} WHERE (`)
	) {
		const dir = sql.includes(' COLLATE "C" >= ') ? strings.find(value => value.endsWith("/")) : undefined;
		return reply(
			[...server.sessions.keys()]
				.filter(path => strings.includes(path) || (dir !== undefined && path.startsWith(dir)))
				.sort()
				.map(path => ({ path })),
		);
	}
	if (sql.startsWith(`SELECT path FROM ${SESSIONS} WHERE path = `)) {
		return reply(session === undefined ? [] : [{ path: session }]);
	}
	if (sql.startsWith(`SELECT byte_len FROM ${SESSIONS} `)) {
		const size = server.sessions.get(first);
		return reply(size === undefined ? [] : [{ byte_len: size }]);
	}
	if (CHUNKS_START.test(sql)) {
		// A chunked read's first query: the session's bytes are one part at offset 0, none in the row. Its row, and
		// beside it its first part's, each with its kind and its path, as the statement projects them.
		if (session === undefined) return reply([]);
		const size = server.sessions.get(session) ?? 0;
		return reply([
			{
				byte_len: size,
				content_len: 0,
				head: new Uint8Array(),
				first_part: size > 0 ? 0 : -1,
				first_id: size > 0 ? "1" : null,
				kind: 0,
				path: session,
			},
			...(size > 0 ? [{ kind: 1, path: session }] : []),
		]);
	}
	if (CHUNKS_PAGE.test(sql)) {
		// A page from `next` (the second value): the session's one part when the page starts at it.
		const size = server.sessions.get(first) ?? 0;
		return reply(
			size > 0 && Number(bound[1]) === 0 ? [{ start_offset: 0, content: "x".repeat(size), path: first }] : [],
		);
	}
	if (INSERT_PART.test(sql)) {
		// Values path, offset, content.
		server.partBytes.set(first, (server.partBytes.get(first) ?? 0) + Buffer.byteLength(String(bound[2])));
		return reply([]);
	}
	if (STAGED_BYTES.test(sql)) {
		const staged = server.partBytes.get(first);
		return reply(staged === undefined ? [] : [{ len: staged }]);
	}
	if (RENAME_PARTS.test(sql)) {
		// Values destination, source.
		const moved = server.partBytes.get(String(bound[1]));
		if (moved !== undefined) {
			server.partBytes.delete(String(bound[1]));
			server.partBytes.set(first, moved);
		}
		return reply([]);
	}
	if (sql.startsWith(`INSERT INTO ${SESSIONS} (path, content, `) || UPSERT.test(sql)) {
		// A full write's row: values path, mtime, title, title source, title time, byte_len.
		const onlyIfMissing = sql.endsWith(" RETURNING path");
		if (onlyIfMissing && server.sessions.has(first)) return reply([]);
		server.sessions.set(first, Number(bound[5]));
		return reply(onlyIfMissing ? [{ path: first }] : []);
	}
	if (APPEND.test(sql)) {
		// An append or a batch: values path, the expected size (null for no check), mtime, the bytes' length, each
		// part's offset and text, the id row's session id when the statement sets it, and last the hashes the bytes name.
		const size = server.sessions.get(first);
		const expected = bound[1] === null ? undefined : Number(bound[1]);
		if (expected !== undefined && (size ?? 0) !== expected) {
			return reply([{ size: size ?? null, byte_len: null, locked: null }]);
		}
		const grown = (size ?? 0) + Number(bound[3]);
		server.sessions.set(first, grown);
		const named = bound.at(-1);
		const hashes = Array.isArray(named) ? named.map(String) : [];
		const locked = hashes.filter(hash => server.blobs.has(hash));
		for (const sha256 of hashes) {
			if (!server.refs.some(ref => ref.path === first && ref.sha256 === sha256))
				server.refs.push({ path: first, sha256 });
		}
		return reply([
			{
				size: expected === undefined ? null : (size ?? null),
				byte_len: grown,
				locked: locked.length > 0 ? locked : null,
			},
		]);
	}
	if (sql.startsWith(`DELETE FROM ${SESSIONS} WHERE path = `)) {
		server.sessions.delete(first);
		return reply([]);
	}
	if (sql.startsWith(`WITH gone AS (DELETE FROM ${SESSIONS} `)) {
		for (const path of strings) {
			server.sessions.delete(path);
			server.partBytes.delete(path);
		}
		return reply([]);
	}
	if (sql.startsWith(`UPDATE ${SESSIONS} SET path = `)) {
		// A rename: values destination, mtime, source.
		const size = server.sessions.get(String(bound[2]));
		if (size === undefined) return reply([]);
		server.sessions.delete(String(bound[2]));
		server.sessions.set(first, size);
		return reply([{ path: first }]);
	}
	if (TITLE_UPDATE.test(sql)) {
		// A title update: values title, title source, title time, mtime, path; it answers the row it updated.
		const path = String(bound[4]);
		return reply(server.sessions.has(path) ? [{ path }] : []);
	}

	if (CLAIM_LOCK.test(sql)) {
		const locked = server.busyClaims === 0;
		if (!locked) server.busyClaims--;
		return reply([{ locked }]);
	}
	if (sql.startsWith(`INSERT INTO ${LEASES} `)) {
		if (server.foreign.has(first)) return reply([]);
		server.claimed.add(first);
		return reply([{ holder: String(bound[1]) }]);
	}
	if (sql.startsWith(`SELECT holder FROM ${LEASES} `)) {
		// A fence is a simple query, its session id and holder written in (bound only for an id no literal can hold).
		const [sid, holder] = values === undefined ? [...sql.matchAll(/'([^']*)'/g)].map(match => match[1]) : bound;
		if (/ AND holder = \S+ FOR KEY SHARE$/.test(sql)) {
			return reply(server.claimed.has(String(sid)) ? [{ holder: String(holder) }] : []);
		}
		return reply(server.foreign.has(String(sid)) ? [{ holder: "another holder" }] : []);
	}
	if (sql.startsWith("SELECT host, pid, CASE ")) {
		return reply(server.foreign.has(first) ? [{ host: "elsewhere", pid: 1, stale: 0 }] : []);
	}
	if (sql.startsWith(`DELETE FROM ${LEASES} `)) {
		server.claimed.delete(first);
		return reply([]);
	}
	if (sql.startsWith(`UPDATE ${LEASES} SET heartbeat_at = `)) {
		if (!server.heartbeatFinds) return reply([]);
		server.renewals++;
		const refreshed = [...server.claimed].filter(id => sql.includes(id) || strings.includes(id));
		const skipping = sql.includes(" SKIP LOCKED) ");
		return reply(refreshed.filter(id => !skipping || !server.lockedRows.has(id)).map(session_id => ({ session_id })));
	}
	// The heartbeat's read beside its update: which of the ids it named this holder still has. A row the update
	// skipped is still held, so only this read decides a lost claim.
	if (sql.startsWith(`SELECT session_id FROM ${LEASES} `)) {
		if (!server.heartbeatFinds) return reply([]);
		const named = values === undefined ? [...sql.matchAll(/'([^']*)'/g)].map(match => match[1]) : strings;
		return reply([...server.claimed].filter(id => named.includes(id)).map(session_id => ({ session_id })));
	}

	if (sql.startsWith(`INSERT INTO ${BLOBS} `)) {
		// Values hash, bytes, byte_len, MIME type; the creation time is the server's clock, as the statement reads it.
		if (server.blobs.has(first)) return reply([]);
		const content = bound[1] instanceof Uint8Array ? bound[1] : new Uint8Array();
		server.blobs.set(first, { content, byteLen: Number(bound[2]), createdMs: Date.now() });
		return reply([{ sha256: first }]);
	}
	if (sql.startsWith(`SELECT sha256, byte_len FROM ${BLOBS} `)) {
		return reply(stored.map(({ sha256, blob }) => ({ sha256, byte_len: blob.byteLen })));
	}
	if (sql.startsWith(`SELECT sha256, content, byte_len FROM ${BLOBS} `)) {
		return reply(stored.map(({ sha256, blob }) => ({ sha256, content: blob.content, byte_len: blob.byteLen })));
	}
	if (sql.startsWith("SELECT sha256, encode(sha256(content), 'hex') AS digest ")) {
		return reply(
			stored
				.filter(({ blob }) => blob.content.byteLength === blob.byteLen)
				.map(({ sha256, blob }) => ({ sha256, digest: sha256Hex(blob.content) })),
		);
	}
	if (OLD_BLOBS.test(sql)) {
		// The grace is the last value; the age is judged by the server's clock.
		const before = Date.now() - Number(bound.at(-1));
		return reply(stored.filter(({ blob }) => blob.createdMs < before).map(({ sha256 }) => ({ sha256 })));
	}
	if (sql.startsWith(`SELECT sha256 FROM ${BLOBS} `)) return reply(stored.map(({ sha256 }) => ({ sha256 })));
	if (sql.startsWith(`UPDATE ${BLOBS} SET content = `)) {
		// Values bytes, byte_len, hash.
		const content = bound[0] instanceof Uint8Array ? bound[0] : new Uint8Array();
		const blob = server.blobs.get(String(bound[2]));
		if (blob) {
			blob.content = content;
			blob.byteLen = Number(bound[1]);
		}
		return reply([]);
	}
	if (sql.startsWith(`DELETE FROM ${BLOBS} `)) {
		for (const hash of strings) server.blobs.delete(hash);
		return reply([]);
	}
	if (sql.startsWith("SELECT b.sha256 AS sha256, b.byte_len AS byte_len ")) {
		return reply(
			[...server.blobs]
				.filter(
					([hash, blob]) =>
						blob.createdMs < Date.now() - Number(bound[0]) && !server.refs.some(ref => ref.sha256 === hash),
				)
				.map(([sha256, blob]) => ({ sha256, byte_len: blob.byteLen })),
		);
	}

	if (sql.startsWith(`INSERT INTO ${REFS} `)) {
		for (const sha256 of strings.slice(1)) {
			if (!server.refs.some(ref => ref.path === first && ref.sha256 === sha256))
				server.refs.push({ path: first, sha256 });
		}
		return reply([]);
	}
	if (sql.startsWith(`SELECT sha256, path FROM ${REFS} WHERE path IN `)) {
		return reply(server.refs.filter(ref => strings.includes(ref.path)).map(ref => ({ ...ref })));
	}
	if (REFERENCED.test(sql)) {
		return reply(server.refs.filter(ref => strings.includes(ref.sha256)).map(ref => ({ sha256: ref.sha256 })));
	}
	if (REFERENCE_ROOTS.test(sql)) {
		const hashes = new Set(server.refs.filter(ref => server.sessions.has(ref.path)).map(ref => ref.sha256));
		return reply([...hashes].map(sha256 => ({ sha256 })));
	}
	if (sql.startsWith(`DELETE FROM ${REFS} `)) {
		const sha256 = String(bound[1]);
		const at = server.refs.findIndex(ref => ref.path === first && ref.sha256 === sha256);
		// A dangling reference goes only while its path has no session row.
		const kept = sql.includes(" NOT EXISTS ") && server.sessions.has(first);
		if (at >= 0 && !kept) server.refs.splice(at, 1);
		return reply([]);
	}
	if (sql.startsWith("SELECT r.path AS path, r.sha256 AS sha256 ")) {
		return reply(
			server.refs
				.filter(ref => !ref.path.startsWith("blob:sha256:") && !server.sessions.has(ref.path))
				.map(ref => ({ ...ref })),
		);
	}
	return reply([]);
}

/**
 * The fake server's transaction block on one connection, as PostgreSQL keeps it: `BEGIN` opens it, an error in it
 * aborts it, and `COMMIT` or `ROLLBACK` ends it.
 */
interface Block {
	state: "none" | "open" | "aborted";
}

/** The fake server's answer to one message: a simple query of several statements answers one result each. */
function answerMessage(
	server: FakeServer,
	sql: string,
	values: unknown[] | undefined,
	connection: number,
	block: Block,
): SqlSessionStorageResult {
	const single = values !== undefined || !sql.includes("; ");
	const answers = (single ? [sql] : sql.split("; ")).map(statement => {
		let answered: SqlSessionStorageResult;
		try {
			answered = answer(server, statement, single ? values : undefined, connection);
		} catch (err) {
			if (block.state === "open") block.state = "aborted";
			throw err;
		}
		if (statement.startsWith("BEGIN ")) block.state = "open";
		else if (statement === "COMMIT" || statement === "ROLLBACK") block.state = "none";
		return answered;
	});
	return single ? (answers[0] ?? result([], "")) : answers;
}

/**
 * How long, and how often, a test polls for a state the store reaches on its
 * own: the lease heartbeat runs on the store's interval timer (20 ms here),
 * and each beat is a chain of promises through the fake connection, which a
 * fake clock would not run.
 */
const STATE_WAIT_MS = 3000;
const STATE_POLL_MS = 5;

/** A fake PostgreSQL client; `reserve: false` makes one without `reserve()`. */
function fakePostgres(server: Partial<FakeServer> = {}, { reserve = true } = {}): FakePostgres {
	const state: FakeServer = {
		parameters: [...PG_CONDITIONAL_PARAMETERS],
		tables: true,
		holderIndex: true,
		ids: false,
		legacy: false,
		readOnly: { setting: "off", reset_val: "off" },
		sessions: new Map(),
		claimed: new Set(),
		busyClaims: 0,
		foreign: new Set(),
		heartbeatFinds: true,
		lockedRows: new Set(),
		blobs: new Map(),
		refs: [],
		partBytes: new Map(),
		refuse: [],
		ends: [],
		garbles: [],
		renewals: 0,
		truncates: [],
		...server,
	};
	const connections: Connection[] = [];
	const reserves: Array<number | "refused"> = [];
	const bare: string[] = [];
	const scripts: ConnectionScript[] = [];
	// The error the next reserve() rejects with, which a garble left.
	let reserveRejection: Error | undefined;

	const connect = (script: ConnectionScript): SqlSessionStorageReservedConnection => {
		const connection: Connection = { number: connections.length + 1, messages: [], releases: 0, closes: 0 };
		connections.push(connection);
		reserves.push(connection.number);
		// The server ended the connection, or the store gave it back: every later message fails.
		let ended = false;
		let statementRefused = false;
		// What a garble that fired on this connection left for later: its cleanup COMMIT ends it, its close()
		// rejects with that SQLSTATE, or its release() rejects.
		let commitEnds = false;
		let closeRejects: string | undefined;
		let releaseRejects = false;
		const block: Block = { state: "none" };
		/** The answer of the garble at `at`, taken from the server's list: its error, or the connection's end. */
		const garbleAnswer = async (at: number): Promise<never> => {
			const [garble] = state.garbles.splice(at, 1);
			if (garble?.delayMs) await Bun.sleep(garble.delayMs);
			commitEnds = garble?.commitEnds === true;
			closeRejects = garble?.closeRejects;
			releaseRejects = garble?.releaseRejects === true;
			if (garble?.nextReserveRejects) reserveRejection = garble.nextReserveRejects;
			if (garble?.ends === "with no answer") {
				ended = true;
				throw connectionClosed();
			}
			const error = garble?.error ?? serverError(garble?.sqlstate ?? "08007", connection.number);
			throw garble?.ends === "with a FATAL" ? Object.assign(error, { severity: "FATAL" }) : error;
		};
		return {
			async unsafe(sql, values) {
				const opening = connection.messages.length === 0;
				connection.messages.push({ sql, values });
				if (ended) throw connectionClosed();
				if (opening && script.opening === "ends before its answer") {
					ended = true;
					throw connectionClosed();
				}
				if (opening && typeof script.opening === "object") {
					throw serverError(script.opening.sqlstate, connection.number);
				}
				if (opening && script.opening === "ends after its answer") ended = true;
				if (sql === "COMMIT" && (script.commit === "ends" || commitEnds)) {
					ended = true;
					throw connectionClosed();
				}
				if (sql === "COMMIT" && script.commit === "answers ROLLBACK") return result([], "ROLLBACK");
				// COMMIT of a block an error aborted ends it, and PostgreSQL answers ROLLBACK.
				if (sql === "COMMIT" && block.state === "aborted") {
					block.state = "none";
					return result([], "ROLLBACK");
				}
				if (sql === "ROLLBACK" && script.rollbackFails) {
					ended = true;
					throw connectionClosed();
				}
				// A one-shot's query is its own opening, so an end matches there too; `script.opening` covers the rest.
				const end = state.ends.findIndex(match => match.test(sql));
				if (end >= 0) {
					state.ends.splice(end, 1);
					ended = true;
					throw connectionClosed();
				}
				if (!opening && !statementRefused && script.statement?.match.test(sql)) {
					statementRefused = true;
					if (block.state === "open") block.state = "aborted";
					throw serverError(script.statement.sqlstate, connection.number);
				}
				try {
					const garbled = state.garbles.findIndex(({ match }) => match.test(sql));
					const garble = state.garbles[garbled];
					// One that rolls back stops the message at its lock: nothing of it runs past its BEGIN, whose
					// block is left aborted.
					if (garble?.rollsBack) {
						block.state = "aborted";
						await garbleAnswer(garbled);
					}
					const answered = answerMessage(state, sql, values, connection.number, block);
					if (garble) await garbleAnswer(garbled);
					const truncated = state.truncates.findIndex(({ match }) => match.test(sql));
					if (truncated >= 0) {
						const [truncate] = state.truncates.splice(truncated, 1);
						const results = [...(answered as unknown as SqlSessionStorageResult[])];
						const at = results.length + (truncate?.drop ?? -1);
						if (truncate?.hole) delete results[at];
						else results.splice(at, 1);
						return results as unknown as SqlSessionStorageResult;
					}
					return answered;
				} catch (err) {
					// A FATAL ends the connection after its answer.
					if (err instanceof Error && "severity" in err && err.severity === "FATAL") ended = true;
					throw err;
				}
			},
			async release() {
				connection.releases++;
				ended = true;
				if (releaseRejects) throw new Error("the fake client gave the connection back, then rejected release()");
			},
			async close() {
				connection.closes++;
				ended = true;
				if (closeRejects) throw serverError(closeRejects, connection.number);
			},
		};
	};

	const client: SqlSessionStorageClient = {
		options: { adapter: "postgres" },
		async unsafe(sql) {
			bare.push(sql);
			throw new Error(`the store sent a statement on the PostgreSQL client itself: ${sql}`);
		},
		async transaction() {
			bare.push("transaction()");
			throw new Error("the store opened a transaction on the PostgreSQL client itself");
		},
	};
	if (reserve) {
		client.reserve = async () => {
			if (reserveRejection) {
				const rejection = reserveRejection;
				reserveRejection = undefined;
				reserves.push("refused");
				throw rejection;
			}
			const script = scripts.shift() ?? {};
			if (script.refuseReserve) {
				reserves.push("refused");
				throw script.refuseReserve;
			}
			return connect(script);
		};
	}
	return {
		client,
		server: state,
		connections,
		writeOpenings: new Set(),
		reserves,
		bare,
		script: (...next) => {
			scripts.push(...next);
		},
		settled: () =>
			until(() => connections.every(finished), STATE_WAIT_MS, {
				what: "every reserved connection to be released or closed",
				pollMs: STATE_POLL_MS,
			}),
	};
}

/** Whether the store gave `connection` back or closed it. */
function finished(connection: Connection | undefined): boolean {
	return connection !== undefined && connection.releases + connection.closes > 0;
}

/** The texts `connection` received, in order. */
function sqls(connection: Connection | undefined): string[] {
	return connection?.messages.map(message => message.sql) ?? [];
}

/** How often a connection was given back and closed. */
interface Ends {
	releases: number | undefined;
	closes: number | undefined;
}

/** How often `connection` was given back and closed. */
function ends(connection: Connection | undefined): Ends {
	return { releases: connection?.releases, closes: connection?.closes };
}

/** The first connection that received a message `sql` matches. */
function connectionWith(fake: FakePostgres, sql: RegExp): Connection | undefined {
	return fake.connections.find(connection => connection.messages.some(message => sql.test(message.sql)));
}

/** Spy on the store's warnings; the function returned reads the context of each repair warning so far. */
function watchRepairs(): () => unknown[] {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	return () => warn.mock.calls.filter(([message]) => message === REPAIR_WARNING).map(([, context]) => context);
}

/** Whether an argument of `calls` (a string, an error's message, or a value of an object) holds `text`. */
function mentions(calls: unknown[][], text: string): boolean {
	const holds = (value: unknown): boolean => {
		if (typeof value === "string") return value.includes(text);
		if (value instanceof Error) return value.message.includes(text);
		if (value !== null && typeof value === "object") return Object.values(value).some(holds);
		return false;
	};
	return calls.some(args => args.some(holds));
}

const PRESENT: ReadonlySet<string> = new Set(PG_CONDITIONAL_PARAMETERS);
const WRITE_OPENING = pgOpening("write", PRESENT);
const DEFAULT_CAP = postgresWriteIdleCapMs({
	expiryMs: SESSION_LEASE_EXPIRY_MS,
	heartbeatMs: SESSION_LEASE_HEARTBEAT_MS,
});
const CLAIM_WRITE_OPENING = pgOpening("write", PRESENT, DEFAULT_CAP);
const FAST_LEASE = { expiryMs: 2000, heartbeatMs: 20 };
const HEARTBEAT_OPENING = pgOpening("write", PRESENT, postgresWriteIdleCapMs(FAST_LEASE));
const READ_OPENING = pgOpening("read", PRESENT);
const PROBE_OPENING = pgOpening("read", new Set());
/** A title update's transaction. */
const TITLE_TRANSACTION = [WRITE_OPENING, READ_ONLY_SETTINGS, expect.stringMatching(TITLE_UPDATE), "COMMIT"];

/** Stores the tests opened; each test's end gives back their claims. */
const opened: SqlSessionStorage[] = [];

async function openStore(
	fake: FakePostgres,
	options: Partial<SqlSessionStorageOptions> = {},
): Promise<SqlSessionStorage> {
	const cap = options.claims ? (options.lease ? postgresWriteIdleCapMs(options.lease) : DEFAULT_CAP) : undefined;
	fake.writeOpenings.add(pgOpening("write", new Set(fake.server.parameters), cap));
	const storage = await SqlSessionStorage.create({ ...options, client: fake.client });
	// A store loads no row when it opens; the cases drive paths the index load gives, as a store that loaded every
	// row when it opened did.
	await storage.refresh();
	opened.push(storage);
	return storage;
}

/** A store that claims sessions, opened on `fake`. */
function claiming(fake: FakePostgres, options: Partial<SqlSessionStorageOptions> = {}): Promise<SqlSessionStorage> {
	return openStore(fake, { claims: true, ...options });
}

/** A store opened on a fake server that holds the session at {@link FILE}; `from` is its first connection after the open. */
async function openOnFake(server: Partial<FakeServer> = {}, options: Partial<SqlSessionStorageOptions> = {}) {
	const fake = fakePostgres({ sessions: new Map([[FILE, 0]]), ...server });
	const storage = await openStore(fake, options);
	return { fake, storage, from: fake.connections.length };
}

/**
 * A title update whose first connection fails as `script` says: that
 * connection received `sent` and was closed, with no ROLLBACK; one warning
 * names the failure as `sqlstate`, by its codes alone ({@link heldMessage}); a
 * second connection ran the update.
 */
async function expectOneRepair(script: ConnectionScript, sent: string[], sqlstate: string): Promise<void> {
	const repairs = watchRepairs();
	const { fake, storage, from } = await openOnFake();
	fake.script(script);
	await storage.updateSessionTitle(FILE, TITLE);
	const [repairless, next, ...more] = fake.connections.slice(from);
	expect(more).toEqual([]);
	expect(sqls(repairless)).toEqual(sent);
	expect(ends(repairless)).toEqual({ releases: 0, closes: 1 });
	expect(repairs()).toEqual([
		{ operation: "updateSessionTitle", sqlstate, message: heldMessage(sqlstate), attempt: 1 },
	]);
	expect(sqls(next)).toEqual(TITLE_TRANSACTION);
	expect(ends(next)).toEqual({ releases: 1, closes: 0 });
}

/** A store that claims sessions and beats every 20 ms, holding the claim of {@link ID} at {@link FILE}. */
async function beating(server: Partial<FakeServer> = {}) {
	const { fake, storage } = await openOnFake(server, { claims: true, lease: FAST_LEASE });
	const release = await storage.acquireSessionClaim?.(ID, FILE);
	expect(release).toBeFunction();
	return { fake, storage, release };
}

/** The connections reserved after the one that claimed the session. */
function afterClaim(fake: FakePostgres): Connection[] {
	const claimed = fake.connections.findIndex(connection => connection.messages.some(({ sql }) => CLAIM.test(sql)));
	return claimed < 0 ? [] : fake.connections.slice(claimed + 1);
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const storage of opened.splice(0)) await storage.releaseHeldClaims?.();
});

describe("the transaction runner's state table", () => {
	it("1. committing, COMMIT answers COMMIT: one release(), and the operation resolves", async () => {
		const { fake, storage, from } = await openOnFake();
		await storage.updateSessionTitle(FILE, TITLE);
		const [committed, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(committed)).toEqual(TITLE_TRANSACTION);
		expect(ends(committed)).toEqual({ releases: 1, closes: 0 });
	});

	it("2. opening, the opening is refused with any SQLSTATE: no ROLLBACK, close(), one warning, a new reserve()", () =>
		expectOneRepair({ opening: { sqlstate: "42704" } }, [WRITE_OPENING], "42704"));

	it("3. opening, the connection ends before the opening's answer: close(), one warning, a new reserve()", () =>
		expectOneRepair({ opening: "ends before its answer" }, [WRITE_OPENING], CONNECTION_CLOSED));

	it("4. working, a statement answers 25006: no ROLLBACK, close(), one warning, a new reserve()", () =>
		expectOneRepair(
			{ statement: { match: TITLE_UPDATE, sqlstate: "25006" } },
			[WRITE_OPENING, READ_ONLY_SETTINGS, expect.stringMatching(TITLE_UPDATE)],
			"25006",
		));

	it("5. working, a statement answers 42501: no ROLLBACK, close(), one warning, a new reserve()", () =>
		expectOneRepair(
			{ statement: { match: TITLE_UPDATE, sqlstate: "42501" } },
			[WRITE_OPENING, READ_ONLY_SETTINGS, expect.stringMatching(TITLE_UPDATE)],
			"42501",
		));

	it("6. working, a statement answers another SQLSTATE: ROLLBACK, release(), the error thrown to the loop outside", async () => {
		const repairs = watchRepairs();
		const unique = await openOnFake();
		unique.fake.script({ statement: { match: TITLE_UPDATE, sqlstate: "23505" } });
		await expect(unique.storage.updateSessionTitle(FILE, TITLE)).rejects.toMatchObject({ errno: "23505" });
		const [failed, ...more] = unique.fake.connections.slice(unique.from);
		expect(more).toEqual([]);
		expect(sqls(failed)).toEqual([
			WRITE_OPENING,
			READ_ONLY_SETTINGS,
			expect.stringMatching(TITLE_UPDATE),
			"ROLLBACK",
		]);
		expect(ends(failed)).toEqual({ releases: 1, closes: 0 });
		// A deadlock victim: the store's deadlock retry, outside the runner, runs the update again.
		const deadlock = await openOnFake();
		deadlock.fake.script({ statement: { match: TITLE_UPDATE, sqlstate: "40P01" } });
		await deadlock.storage.updateSessionTitle(FILE, TITLE);
		const [victim, again, ...rest] = deadlock.fake.connections.slice(deadlock.from);
		expect(rest).toEqual([]);
		expect(sqls(victim)).toEqual([
			WRITE_OPENING,
			READ_ONLY_SETTINGS,
			expect.stringMatching(TITLE_UPDATE),
			"ROLLBACK",
		]);
		expect(ends(victim)).toEqual({ releases: 1, closes: 0 });
		expect(sqls(again)).toEqual(TITLE_TRANSACTION);
		expect(repairs()).toEqual([]);
	});

	it("7. working, the work throws (READ_ONLY_REFUSAL, SessionWriteConflictError): ROLLBACK, release(), no close(), the error thrown", async () => {
		const refused = await openOnFake();
		refused.fake.server.readOnly = { setting: "on", reset_val: "on" };
		await expect(refused.storage.updateSessionTitle(FILE, TITLE)).rejects.toThrow(READ_ONLY_REFUSAL);
		const [readOnly, ...more] = refused.fake.connections.slice(refused.from);
		expect(more).toEqual([]);
		expect(sqls(readOnly)).toEqual([WRITE_OPENING, READ_ONLY_SETTINGS, "ROLLBACK"]);
		expect(ends(readOnly)).toEqual({ releases: 1, closes: 0 });
		// Another writer grew the session after this store read its size.
		const conflict = await openOnFake({ sessions: new Map([[FILE, 5]]) });
		conflict.fake.server.sessions.set(FILE, 9);
		await expect(conflict.storage.writeTextAtomic(FILE, "12345", { expectedSize: 5 })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
		const [write] = conflict.fake.connections.slice(conflict.from);
		expect(sqls(write)).toEqual([WRITE_OPENING, READ_ONLY_SETTINGS, expect.stringMatching(LOCK_SIZE), "ROLLBACK"]);
		expect(ends(write)).toEqual({ releases: 1, closes: 0 });
	});

	it("8. committing, COMMIT answers ROLLBACK: release(), an error naming the operation thrown", async () => {
		const { fake, storage, from } = await openOnFake();
		fake.script({ commit: "answers ROLLBACK" });
		const error = await rejection(storage.updateSessionTitle(FILE, TITLE));
		expect(error).toBeInstanceOf(Error);
		const { message } = error as Error;
		expect(message).toContain("updateSessionTitle");
		expect(message).toMatch(/rolled back/i);
		const [committed, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(committed)).toEqual(TITLE_TRANSACTION);
		expect(ends(committed)).toEqual({ releases: 1, closes: 0 });
	});

	it("9. working, the connection ends after the opening's answer: close(), the error thrown, no retry, no warning", async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		fake.script({ opening: "ends after its answer" });
		await expect(storage.updateSessionTitle(FILE, TITLE)).rejects.toMatchObject({ code: CONNECTION_CLOSED });
		const [ended, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended)).toEqual([WRITE_OPENING, READ_ONLY_SETTINGS]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(repairs()).toEqual([]);
	});

	it("10. committing, the connection ends during COMMIT: close(), the error thrown, no retry", async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		fake.script({ commit: "ends" });
		await expect(storage.updateSessionTitle(FILE, TITLE)).rejects.toMatchObject({ code: CONNECTION_CLOSED });
		const [ended, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended)).toEqual(TITLE_TRANSACTION);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(repairs()).toEqual([]);
	});

	it("11. rolling back, ROLLBACK fails: close(), the first error thrown", async () => {
		const { fake, storage, from } = await openOnFake();
		fake.script({ statement: { match: TITLE_UPDATE, sqlstate: "23505" }, rollbackFails: true });
		const error = await rejection(storage.updateSessionTitle(FILE, TITLE));
		const [failed, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ errno: "23505", message: serverMessage("23505", failed?.number ?? 0) });
		expect(sqls(failed)).toEqual([
			WRITE_OPENING,
			READ_ONLY_SETTINGS,
			expect.stringMatching(TITLE_UPDATE),
			"ROLLBACK",
		]);
		expect(ends(failed)).toEqual({ releases: 0, closes: 1 });
	});

	it(`12. any repairless, all ${REPAIRLESS_RETRIES + 1} attempts (REPAIRLESS_RETRIES + 1): a close() and a warning for each attempt, the last attempt's error thrown`, async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		const attempts = REPAIRLESS_RETRIES + 1;
		fake.script(
			...Array.from({ length: attempts }, () => ({ statement: { match: TITLE_UPDATE, sqlstate: "42501" } })),
		);
		const error = await rejection(storage.updateSessionTitle(FILE, TITLE));
		const tried = fake.connections.slice(from);
		expect(tried).toHaveLength(attempts);
		expect(tried.map(ends)).toEqual(tried.map(() => ({ releases: 0, closes: 1 })));
		expect(repairs()).toEqual(
			tried.map((connection, index) => ({
				operation: "updateSessionTitle",
				sqlstate: "42501",
				message: heldMessage("42501"),
				attempt: index + 1,
			})),
		);
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ errno: "42501", message: serverMessage("42501", tried.at(-1)?.number ?? 0) });
	});

	it("12, for a blob land: on repairless connections alone, each land reserves and closes REPAIRLESS_RETRIES + 1 connections, no more; a store() and the reference after it are two lands, and the reference rejects with an Error whose cause is the last attempt's error; the image stays queued, and lands once the connections are clean", async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		const attempts = REPAIRLESS_RETRIES + 1;
		// From now on every opening is refused, as on connections left with `cloudsql_session_read_only = locked`.
		fake.server.refuse.push({ match: /^BEGIN /, sqlstate: "25006" });
		// The land `store()` starts, then the land the reference waits for.
		storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
		const error = await rejection(storage.blobTier.reference(FILE, [IMAGE_HASH]));
		const tried = fake.connections.slice(from);
		const closes = tried.reduce((sum, connection) => sum + connection.closes, 0);
		expect({ reserved: tried.length, closes }).toEqual({ reserved: 2 * attempts, closes: 2 * attempts });
		expect(tried.map(ends)).toEqual(tried.map(() => ({ releases: 0, closes: 1 })));
		expect(tried.map(sqls)).toEqual(tried.map(() => [WRITE_OPENING]));
		expect(repairs()).toEqual(
			tried.map((connection, index) => ({
				operation: "blob.insert",
				sqlstate: "25006",
				message: heldMessage("25006"),
				attempt: (index % attempts) + 1,
			})),
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toMatchObject({
			errno: "25006",
			message: serverMessage("25006", tried.at(-1)?.number ?? 0),
		});
		// Clean connections again: a drain lands the image, so it was still queued.
		fake.server.refuse.length = 0;
		await storage.drain();
		expect(fake.connections.slice(from + 2 * attempts).map(ends)).toEqual([{ releases: 1, closes: 0 }]);
		expect([...fake.server.blobs.keys()]).toEqual([IMAGE_HASH]);
		expect(repairs()).toHaveLength(2 * attempts);
	});

	it("12, for a write naming two new images: each land stops at its first blob write whose repairs are spent, so the append meets three lands and closes at most 3 × (REPAIRLESS_RETRIES + 1) connections, a drain one land more; both images stay queued, and land once the connections are clean", async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		const attempts = REPAIRLESS_RETRIES + 1;
		const tried = () => fake.connections.slice(from);
		const closes = () => tried().reduce((sum, connection) => sum + connection.closes, 0);
		fake.server.refuse.push({ match: /^BEGIN /, sqlstate: "25006" });
		// Each store() starts a land, and the append a third; every pass tries the image first, since it was queued first.
		storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
		storage.blobTier.store(ICON_HASH, ICON, "image/png");
		const writer = storage.openWriter(FILE);
		// The line names the icon first, which no pass tries: the append rejects for a named blob, with the image's
		// last error as its cause.
		const line = `{"type":"message","images":["blob:sha256:${ICON_HASH}","blob:sha256:${IMAGE_HASH}"]}\n`;
		const error = await rejection(writer.append(line));
		expect({ reserved: tried().length, closes: closes() }).toEqual({ reserved: 3 * attempts, closes: 3 * attempts });
		expect(tried().map(ends)).toEqual(tried().map(() => ({ releases: 0, closes: 1 })));
		expect(repairs()).toEqual(
			tried().map((connection, index) => ({
				operation: "blob.insert",
				sqlstate: "25006",
				message: heldMessage("25006"),
				attempt: (index % attempts) + 1,
			})),
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toMatchObject({
			errno: "25006",
			message: serverMessage("25006", tried().at(-1)?.number ?? 0),
		});
		// A drain first reports a failed write it waited for: this one rejects with the append's failure and lands nothing.
		expect(await rejection(storage.drain())).toBe(error);
		expect(closes()).toBe(3 * attempts);
		// The next is one land, whose pass stops at the image: the icon stays queued with it.
		await storage.drain();
		expect({ reserved: tried().length, closes: closes() }).toEqual({ reserved: 4 * attempts, closes: 4 * attempts });
		expect(repairs()).toHaveLength(4 * attempts);
		expect(fake.server.blobs.size).toBe(0);
		// Clean connections again: the next drain lands both, so both were still queued.
		fake.server.refuse.length = 0;
		await storage.drain();
		const landed = tried().slice(4 * attempts);
		expect(landed.map(ends)).toEqual([
			{ releases: 1, closes: 0 },
			{ releases: 1, closes: 0 },
		]);
		expect(new Set(fake.server.blobs.keys())).toEqual(new Set([IMAGE_HASH, ICON_HASH]));
		expect(repairs()).toHaveLength(4 * attempts);
	});

	it("12, for a session open that writes two images back: the open meets three lands (one per image it queues, and its reference's), so it closes 3 × (REPAIRLESS_RETRIES + 1) connections, each with a warning, and still opens with this machine's images", async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		const attempts = REPAIRLESS_RETRIES + 1;
		using dir = TempDir.createSync("@sql-session-open-blobs-");
		// This machine's blob store holds both images; the table holds neither.
		const blobs = new BlobStore(dir.path(), storage.blobTier);
		const images = [IMAGE, ICON].map(data => ({
			type: "image" as const,
			data: blobs.putSync(data).ref,
			mimeType: "image/png",
		}));
		const entry: SessionMessageEntry = {
			type: "message",
			id: "images",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: {
				role: "toolResult",
				toolCallId: "image-read",
				toolName: "read",
				content: images,
				isError: false,
				timestamp: 0,
			},
		};
		// The read of the blobs' sizes answers; from the first land on, every write's opening is refused.
		fake.server.refuse.push({ match: /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/, sqlstate: "25006" });
		await resolveBlobRefsInEntries([entry], blobs, FILE);
		const [sizes, ...lands] = fake.connections.slice(from);
		expect(sqls(sizes)).toEqual([READ_OPENING, expect.stringMatching(SELECT_SIZES), "COMMIT"]);
		expect(ends(sizes)).toEqual({ releases: 1, closes: 0 });
		const closes = lands.reduce((sum, connection) => sum + connection.closes, 0);
		expect({ reserved: lands.length, closes }).toEqual({ reserved: 3 * attempts, closes: 3 * attempts });
		expect(lands.map(ends)).toEqual(lands.map(() => ({ releases: 0, closes: 1 })));
		expect(repairs()).toEqual(
			lands.map((connection, index) => ({
				operation: "blob.insert",
				sqlstate: "25006",
				message: heldMessage("25006"),
				attempt: (index % attempts) + 1,
			})),
		);
		// The open did not throw, and resolved both references from this machine's bytes.
		expect(images.map(image => Buffer.from(image.data, "base64"))).toEqual([IMAGE, ICON]);
		// Clean connections again: a drain lands both, so both stayed queued.
		fake.server.refuse.length = 0;
		await storage.drain();
		expect(new Set(fake.server.blobs.keys())).toEqual(new Set([IMAGE_HASH, ICON_HASH]));
	});

	it(`13. any repairless, ${REPAIRLESS_RETRIES} repairless attempts (REPAIRLESS_RETRIES) then a clean one: ${REPAIRLESS_RETRIES} close() calls, the operation resolves on reservation ${REPAIRLESS_RETRIES + 1}`, async () => {
		const repairs = watchRepairs();
		const { fake, storage, from } = await openOnFake();
		const repairless: ConnectionScript[] = [
			{ opening: { sqlstate: "42704" } },
			{ opening: "ends before its answer" },
			{ statement: { match: TITLE_UPDATE, sqlstate: "25006" } },
		];
		fake.script(
			...Array.from({ length: REPAIRLESS_RETRIES }, (_, index) => repairless[index % repairless.length] ?? {}),
		);
		await storage.updateSessionTitle(FILE, TITLE);
		const tried = fake.connections.slice(from);
		expect(tried.map(ends)).toEqual([
			...Array.from({ length: REPAIRLESS_RETRIES }, () => ({ releases: 0, closes: 1 })),
			{ releases: 1, closes: 0 },
		]);
		expect(sqls(tried.at(-1))).toEqual(TITLE_TRANSACTION);
		expect(repairs()).toEqual(
			Array.from({ length: REPAIRLESS_RETRIES }, (_, index) =>
				expect.objectContaining({ operation: "updateSessionTitle", attempt: index + 1 }),
			),
		);
	});

	it("14. probing: a probe whose opening is refused, or whose connection ends before the opening's answer, is repairless; one that ends after it is not", async () => {
		const repairs = watchRepairs();
		const repaired: Array<[ConnectionScript, string, string]> = [
			[{ opening: { sqlstate: "42704" } }, "42704", heldMessage("42704")],
			[{ opening: "ends before its answer" }, CONNECTION_CLOSED, heldMessage(CONNECTION_CLOSED)],
		];
		for (const [script, sqlstate, message] of repaired) {
			const fake = fakePostgres();
			fake.script(script);
			await openStore(fake);
			const [probe, again] = fake.connections;
			expect(sqls(probe)).toEqual([PROBE_OPENING]);
			expect(ends(probe)).toEqual({ releases: 0, closes: 1 });
			expect(sqls(again)).toEqual([PROBE_OPENING, expect.stringMatching(PROBE), "COMMIT"]);
			expect(repairs().at(-1)).toEqual({ operation: "open", sqlstate, message, attempt: 1 });
		}
		expect(repairs()).toHaveLength(2);
		const ended = fakePostgres();
		ended.script({ opening: "ends after its answer" });
		await expect(openStore(ended)).rejects.toMatchObject({ code: CONNECTION_CLOSED });
		expect(ended.connections.map(sqls)).toEqual([[PROBE_OPENING, expect.stringMatching(PROBE)]]);
		expect(ended.connections.map(ends)).toEqual([{ releases: 0, closes: 1 }]);
		expect(repairs()).toHaveLength(2);
	});

	it("15. reserving, reserve() rejects: the error thrown as it is, nothing closed or released", async () => {
		const { fake, storage, from } = await openOnFake();
		const reserved = fake.reserves.length;
		const refusal = new Error("the pool is closed");
		fake.script({ refuseReserve: refusal });
		await expect(storage.updateSessionTitle(FILE, TITLE)).rejects.toBe(refusal);
		expect(fake.reserves.slice(reserved)).toEqual(["refused"]);
		expect(fake.connections.slice(from)).toEqual([]);
		expect(fake.connections.map(ends)).toEqual(fake.connections.map(() => ({ releases: 1, closes: 0 })));
	});

	it("16. heartbeat: the whole transaction in one query, opening, read-only check, lock bound, update and held read with the values written in, and COMMIT, then release(); the refreshed sessions are the update's rows", async () => {
		const { fake, storage, release } = await beating();
		await until(() => finished(afterClaim(fake)[0]), STATE_WAIT_MS, {
			what: "the first heartbeat",
			pollMs: STATE_POLL_MS,
		});
		const [beat] = afterClaim(fake);
		expect(sqls(beat)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		// One round trip: the opening, the read-only check, the bound, the update, the held read and COMMIT.
		expect(beat?.messages).toHaveLength(1);
		// The holder token and the session ids are written in, so the query carries no bound value.
		expect(beat?.messages[0]?.values ?? []).toEqual([]);
		expect(beat?.messages[0]?.sql).toContain(ID);
		expect(beat?.messages[0]?.sql).toContain(HEARTBEAT_OPENING);
		expect(beat?.messages[0]?.sql).toContain(HEARTBEAT_BOUNDS);
		expect(beat?.messages[0]?.sql).not.toContain("SET LOCAL idle_in_transaction_session_timeout = ");
		expect(ends(beat)).toEqual({ releases: 1, closes: 0 });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect(fake.bare).toEqual([]);
		release?.();
		// A beat whose read finds no row of this holder: the claim is lost. A row the update merely skipped is not.
		const lost = await beating({ heartbeatFinds: false });
		await until(() => lost.storage.sessionClaimLost?.(ID) === true, STATE_WAIT_MS, {
			what: "the claim to be lost",
			pollMs: STATE_POLL_MS,
		});
		lost.release?.();
	});

	it("17. heartbeat, a heartbeat where setting and reset_val of default_transaction_read_only are both on is refused: the check inside its one query, the COMMIT that ends the aborted block, release(), no close(), nothing refreshed", async () => {
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const { fake, release } = await beating();
		fake.server.readOnly = { setting: "on", reset_val: "on" };
		const from = fake.connections.length;
		await until(() => finished(fake.connections[from]), STATE_WAIT_MS, {
			what: "a heartbeat on the read-only default",
			pollMs: STATE_POLL_MS,
		});
		const beat = fake.connections[from];
		// The check refused inside the one query, so its UPDATE never ran; the store's COMMIT ends the aborted block.
		expect(sqls(beat)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT), "COMMIT"]);
		expect(ends(beat)).toEqual({ releases: 1, closes: 0 });
		expect(mentions(debug.mock.calls, READ_ONLY_REFUSAL)).toBe(true);
		fake.server.readOnly = { setting: "off", reset_val: "off" };
		release?.();
	});
});

describe("the open", () => {
	it("the first reservation is the probe: pgOpening('read', empty), then the pg_settings read of the conditional parameters", async () => {
		const fake = fakePostgres();
		await openStore(fake);
		const [probe] = fake.connections;
		expect(sqls(probe)).toEqual([PROBE_OPENING, expect.stringMatching(PROBE), "COMMIT"]);
		expect(probe?.messages[0]?.values).toBeUndefined();
		expect((probe?.messages[1]?.values ?? []).flat().map(String).sort()).toEqual(
			[...PG_CONDITIONAL_PARAMETERS].sort(),
		);
		expect(ends(probe)).toEqual({ releases: 1, closes: 0 });
	});

	const reports: Array<[string, string[]]> = [
		["no conditional parameter", []],
		["every conditional parameter", [...PG_CONDITIONAL_PARAMETERS]],
	];
	for (const [label, parameters] of reports) {
		it(`after the probe reports ${label}, every opening is pgOpening of what it reported`, async () => {
			const fake = fakePostgres({ parameters, sessions: new Map([[FILE, 0]]) });
			const storage = await openStore(fake);
			await storage.updateSessionTitle(FILE, TITLE);
			await storage.readText(FILE);
			const present = new Set(parameters);
			expect(new Set(fake.connections.slice(1).map(connection => connection.messages[0]?.sql))).toEqual(
				new Set([pgOpening("read", present), pgOpening("write", present)]),
			);
		});
	}

	it("on a server without tables, sends buildQueries' schema text unchanged, after the opening", async () => {
		const fake = fakePostgres({ tables: false, holderIndex: false });
		await openStore(fake, { claims: true });
		const made = fake.connections.filter(connection => connection.messages.some(({ sql }) => sql === SCHEMA));
		expect(made).toHaveLength(1);
		expect(sqls(made[0])).toEqual([
			CLAIM_WRITE_OPENING,
			READ_ONLY_SETTINGS,
			START_UP_LOCK,
			expect.stringMatching(LOOK),
			SCHEMA,
			"COMMIT",
		]);
		expect(made[0]?.messages[4]?.values ?? []).toEqual([]);
	});
});

describe("the lease", () => {
	it("ends a busy claim attempt without an upsert, then takes the lock and bounds the upsert on a new connection", async () => {
		const { fake, storage } = await openOnFake({ busyClaims: 1 }, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		expect(release).toBeFunction();
		const attempts = fake.connections.filter(connection =>
			connection.messages.some(({ sql }) => CLAIM_LOCK.test(sql)),
		);
		expect(attempts.map(sqls)).toEqual([
			[CLAIM_WRITE_OPENING, READ_ONLY_SETTINGS, expect.stringMatching(CLAIM_LOCK), "COMMIT"],
			[
				CLAIM_WRITE_OPENING,
				READ_ONLY_SETTINGS,
				expect.stringMatching(CLAIM_LOCK),
				expect.stringMatching(CLAIM_BOUND),
				expect.stringMatching(CLAIM),
				"COMMIT",
			],
		]);
		expect(attempts.map(ends)).toEqual([
			{ releases: 1, closes: 0 },
			{ releases: 1, closes: 0 },
		]);
		release?.();
	});

	it("a release sends the opening, then a 2 s statement_timeout that keeps the login's lower one", async () => {
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		release?.();
		await storage.drain();
		expect(sqls(connectionWith(fake, RELEASE))).toEqual([
			CLAIM_WRITE_OPENING,
			READ_ONLY_SETTINGS,
			RELEASE_BOUND,
			expect.stringMatching(RELEASE),
			"COMMIT",
		]);
	});

	it("a fenced write sends SET LOCAL lock_timeout = 2000 and SET LOCAL lock_timeout TO DEFAULT before its work", async () => {
		const sessions = new Map([
			[FILE, 0],
			[OTHER_FILE, 0],
		]);
		const { fake, storage } = await openOnFake({ sessions }, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		const claimed = fake.connections.length;
		await storage.updateSessionTitle(FILE, TITLE);
		expect(sqls(fake.connections[claimed])).toEqual([
			CLAIM_WRITE_OPENING,
			READ_ONLY_SETTINGS,
			FENCE_BOUND,
			expect.stringMatching(HELD_FENCE),
			FENCE_RESET,
			expect.stringMatching(TITLE_UPDATE),
			"COMMIT",
		]);
		// A session this store holds no claim on: its exclusive lock, then the other holders' leases.
		const unclaimed = fake.connections.length;
		await storage.updateSessionTitle(OTHER_FILE, TITLE);
		expect(sqls(fake.connections[unclaimed])).toEqual([
			CLAIM_WRITE_OPENING,
			READ_ONLY_SETTINGS,
			FENCE_BOUND,
			expect.stringMatching(FOREIGN_FENCE),
			FENCE_RESET,
			expect.stringMatching(TITLE_UPDATE),
			"COMMIT",
		]);
		release?.();
	});

	it("an append sends the opening, the read-only read and its fence (its session id and holder token written in) as one simple query, then one statement with every value bound, then COMMIT", async () => {
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		const from = fake.connections.length;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		await writer.close();
		const [append, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		const [first, ...rest] = sqls(append);
		const begun = `${CLAIM_WRITE_OPENING}; ${READ_ONLY_CHECK}; ${FENCE_BOUND}; `;
		expect(first?.startsWith(begun)).toBe(true);
		expect(first?.slice(begun.length).split("; ")).toEqual([
			expect.stringMatching(FENCE_LOCK_LITERAL),
			expect.stringMatching(HELD_LITERAL),
			FENCE_RESET,
		]);
		expect(first).toContain(`session_id = '${ID}'`);
		expect(rest).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(append?.messages[0]?.values).toBeUndefined();
		expect(append?.messages[1]?.values).toContain("line\n");
		expect(ends(append)).toEqual({ releases: 1, closes: 0 });
		release?.();
	});

	it("an append whose fence fails in its first round trip, after BEGIN, throws that error once: COMMIT, which ends the transaction the error aborted (answering ROLLBACK), release(), no close(), no warning", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		// The fence's statement fails, as on a lease table renamed away.
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "42P01" });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		fake.server.refuse.length = 0;
		expect(error).toMatchObject({ errno: "42P01" });
		const [failed, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(failed).slice(1)).toEqual(["COMMIT"]);
		expect(ends(failed)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("refuses an append on a first-round-trip fence timeout and keeps its claim: COMMIT, release(), no warning", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "55P03" });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		fake.server.refuse.length = 0;
		expect(isSessionStoreOutage(error)).toBe(true);
		expect(error).toMatchObject({ cause: { errno: "55P03" } });
		const [refused, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		const [first, ...rest] = sqls(refused);
		const begun = `${CLAIM_WRITE_OPENING}; ${READ_ONLY_CHECK}; ${FENCE_BOUND}; `;
		expect(first?.startsWith(begun)).toBe(true);
		expect(first?.slice(begun.length).split("; ")).toEqual([
			expect.stringMatching(FENCE_LOCK_LITERAL),
			expect.stringMatching(HELD_LITERAL),
			FENCE_RESET,
		]);
		expect(rest).toEqual(["COMMIT"]);
		expect(ends(refused)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("an append whose first round trip is refused before BEGIN runs, as a pooler's own refusal is, is a failed opening: COMMIT finds no transaction (answering COMMIT), close(), one warning, the append on a new connection", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		// The script refuses the whole first message before any statement of it runs.
		fake.script({ opening: { sqlstate: "08P01" } });
		const from = fake.connections.length;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		const [repairless, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(repairless).slice(1)).toEqual(["COMMIT"]);
		expect(ends(repairless)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(repairs()).toEqual([expect.objectContaining({ operation: "append", sqlstate: "08P01", attempt: 1 })]);
		expect(fake.server.sessions.get(FILE)).toBe(Buffer.byteLength("line\n"));
		await writer.close();
		release?.();
	});

	it(`an append whose first round trip answers 42501 is repairless wherever it comes from, as at the base: no COMMIT or ROLLBACK, close(), a warning, ${REPAIRLESS_RETRIES + 1} attempts`, async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "42501" });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		fake.server.refuse.length = 0;
		expect(error).toMatchObject({ errno: "42501" });
		const tried = fake.connections.slice(from);
		expect(tried.map(connection => sqls(connection).length)).toEqual(tried.map(() => 1));
		expect(tried.map(ends)).toEqual(
			Array.from({ length: REPAIRLESS_RETRIES + 1 }, () => ({ releases: 0, closes: 1 })),
		);
		expect(repairs()).toHaveLength(REPAIRLESS_RETRIES + 1);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("an append whose connection ends in its first round trip with no answer runs once more on a new connection: close(), no COMMIT on it, no warning, the line stored once", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		// No answer at all: the first round trip commits nothing, so nothing of the append is left behind.
		fake.script({ opening: "ends before its answer" });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE) ?? 0;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended)).toHaveLength(1);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(ends(again)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size + Buffer.byteLength("line\n"));
		await writer.close();
		release?.();
	});

	it("an append whose connection a FATAL of class 57P0 ends in its first round trip (57P01, a backend ended while its fence waits) runs once more on a new connection, which takes its fence again: no COMMIT on the ended one, no warning, the line stored once", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "57P01", fatal: true, once: true });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE) ?? 0;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended)).toHaveLength(1);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		const [fenced, ...rest] = sqls(again);
		expect(fenced?.split("; ")).toContainEqual(expect.stringMatching(HELD_LITERAL));
		expect(rest).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(ends(again)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size + Buffer.byteLength("line\n"));
		await writer.close();
		release?.();
	});

	it("an append whose connection ends in its first round trip a second time is not run again: both connections closed, the second's error thrown, no warning, nothing written", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "57P01", fatal: true });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		fake.server.refuse.length = 0;
		expect(error).toMatchObject({ errno: "57P01", message: serverMessage("57P01", from + 2) });
		const tried = fake.connections.slice(from);
		expect(tried.map(connection => sqls(connection).length)).toEqual([1, 1]);
		expect(tried.map(ends)).toEqual([
			{ releases: 0, closes: 1 },
			{ releases: 0, closes: 1 },
		]);
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("the attempt after an ended connection takes its fence again: a lease lost meanwhile refuses it with SessionLeaseLostError, nothing written, the claim lost", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.script({ opening: "ends before its answer" });
		// Another holder took the lease: the new connection's fence finds no row of this store's.
		fake.server.claimed.clear();
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		expect(error).toBeInstanceOf(SessionLeaseLostError);
		expect(error).toMatchObject({ path: FILE, sessionId: ID });
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual(["ROLLBACK"]);
		expect(ends(again)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(storage.sessionClaimLost?.(ID)).toBe(true);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("an append whose connection a pooler's FATAL ends in its first round trip (08P01, as PgBouncer's query_wait_timeout) runs once more on a new connection: no COMMIT on the ended one, no warning, the line stored once", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "08P01", fatal: true, once: true });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE) ?? 0;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended)).toHaveLength(1);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(ends(again)).toEqual({ releases: 1, closes: 0 });
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size + Buffer.byteLength("line\n"));
		await writer.close();
		release?.();
	});

	it("an append whose connection a pooler's FATAL ends in its first round trip, once the lease was lost meanwhile, is refused by the new connection's fence with SessionLeaseLostError, nothing written", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "08P01", fatal: true, once: true });
		// Another holder took the lease: the ended attempt's fence never ran, the new one's finds no row of this store's.
		fake.server.claimed.clear();
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE);
		const writer = storage.openWriter(FILE);
		const error = await rejection(writer.append("line\n"));
		expect(error).toBeInstanceOf(SessionLeaseLostError);
		expect(error).toMatchObject({ path: FILE, sessionId: ID });
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual(["ROLLBACK"]);
		expect(repairs()).toEqual([]);
		expect(storage.sessionClaimLost?.(ID)).toBe(true);
		expect(fake.server.sessions.get(FILE)).toBe(size);
		await writer.close().catch(() => undefined);
		release?.();
	});

	it("an append whose first round trip error leaves a connection that cannot run the COMMIT after it has ended too: close(), the append once more on a new connection, the line stored once", async () => {
		const repairs = watchRepairs();
		const { fake, storage } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		// An error the store cannot tell from a live connection's, then a connection that ends at the COMMIT.
		fake.server.refuse.push({ match: HELD_LITERAL, sqlstate: "XX000", once: true });
		fake.script({ commit: "ends" });
		const from = fake.connections.length;
		const size = fake.server.sessions.get(FILE) ?? 0;
		const writer = storage.openWriter(FILE);
		await writer.append("line\n");
		const [ended, again, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		expect(sqls(ended).slice(1)).toEqual(["COMMIT"]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(again).slice(1)).toEqual([expect.stringMatching(APPEND), "COMMIT"]);
		expect(repairs()).toEqual([]);
		expect(fake.server.sessions.get(FILE)).toBe(size + Buffer.byteLength("line\n"));
		await writer.close();
		release?.();
	});

	it("an append where the session keeps a read-only default refuses with the read-only error, before its fence runs, though the fence would refuse too", async () => {
		const { fake, storage, from } = await openOnFake({}, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		const claimed = fake.connections.length;
		fake.server.readOnly = { setting: "on", reset_val: "on" };
		// Another holder took the lease: the fence would refuse the append, and mark the claim lost.
		fake.server.claimed.clear();
		const writer = storage.openWriter(FILE);
		await expect(writer.append("line\n")).rejects.toThrow(READ_ONLY_REFUSAL);
		const [refused] = fake.connections.slice(Math.max(from, claimed));
		expect(sqls(refused).slice(1)).toEqual(["COMMIT"]);
		expect(ends(refused)).toEqual({ releases: 1, closes: 0 });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		await writer.close().catch(() => undefined);
		fake.server.readOnly = { setting: "off", reset_val: "off" };
		release?.();
	});

	it("a header read that fails with a server error rejects the claim with that error, and no claim statement is sent", async () => {
		const { fake, storage } = await openOnFake({ refuse: [{ match: SLICES, sqlstate: "57014" }] }, { claims: true });
		const release = storage.claimSession?.(ID, FILE);
		await expect(storage.updateSessionTitle(FILE, TITLE)).rejects.toMatchObject({ errno: "57014" });
		expect(sqls(connectionWith(fake, SLICES))).toEqual([READ_OPENING, expect.stringMatching(SLICES), "ROLLBACK"]);
		expect(
			fake.connections.filter(connection =>
				connection.messages.some(({ sql }) => CLAIM_LOCK.test(sql) || CLAIM.test(sql)),
			),
		).toEqual([]);
		release?.();
	});

	it("a header read that finds no row claims the session", async () => {
		const { fake, storage } = await openOnFake({ sessions: new Map() }, { claims: true });
		const release = await storage.acquireSessionClaim?.(ID, FILE);
		expect(sqls(connectionWith(fake, SLICES))).toEqual([READ_OPENING, expect.stringMatching(SLICES), "COMMIT"]);
		expect(sqls(connectionWith(fake, CLAIM)).at(-1)).toBe("COMMIT");
		expect(fake.server.claimed).toEqual(new Set([ID]));
		release?.();
	});

	it("a heartbeat whose connection ends in its one round trip is a failed beat: close(), no warning, nothing run again in that beat, the claim kept, the next beat on a new connection", async () => {
		const repairs = watchRepairs();
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const { fake, storage, release } = await beating();
		// The connection ends while the heartbeat's own query is in flight. That query carried its COMMIT, so
		// whether the rows were refreshed is unknown and the beat runs nothing again.
		fake.server.ends.push(HEARTBEAT);
		await until(() => fake.server.ends.length === 0, STATE_WAIT_MS, {
			what: "the server to end a heartbeat",
			pollMs: STATE_POLL_MS,
		});
		const ended = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(ended)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		const after = ended ? fake.connections.indexOf(ended) + 1 : fake.connections.length;
		await until(() => finished(fake.connections[after]), STATE_WAIT_MS, {
			what: "the next heartbeat",
			pollMs: STATE_POLL_MS,
		});
		// The next beat, on its own connection, on the store's own interval: not a run-again inside the failed one.
		expect(sqls(fake.connections[after])).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		expect(repairs()).toEqual([]);
		// Nothing was run again inside the failed beat: the runner's run-again line never names the heartbeat.
		expect(mentions(debug.mock.calls, "its connection ended in the first round trip")).toBe(false);
		debug.mockRestore();
		release?.();
	});

	it("a heartbeat whose one query a FATAL 42501 ends (a refusal under exit_on_error, or one a client put in place of a committed answer) is a failed beat: close(), no warning, not run again in that beat, the claim kept", async () => {
		const repairs = watchRepairs();
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
		const { fake, storage, release } = await beating();
		// A FATAL ends the connection, so no cleanup COMMIT can show that the refusal came from inside the block,
		// and a client may put one in place of the answer of a one-shot that committed: the beat is not run
		// again, as after any end of its connection, and the next beat renews.
		const refusal = { match: HEARTBEAT, sqlstate: "42501", fatal: true, once: true } as const;
		fake.server.refuse.push(refusal);
		await until(() => !fake.server.refuse.includes(refusal), STATE_WAIT_MS, {
			what: "the server to refuse a heartbeat",
			pollMs: STATE_POLL_MS,
		});
		const refused = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(refused)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(refused)).toEqual({ releases: 0, closes: 1 });
		const after = refused ? fake.connections.indexOf(refused) + 1 : fake.connections.length;
		await until(() => finished(fake.connections[after]), STATE_WAIT_MS, {
			what: "the next heartbeat",
			pollMs: STATE_POLL_MS,
		});
		expect(sqls(fake.connections[after])).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(repairs()).toEqual([]);
		expect(mentions(debug.mock.calls, "its connection ended in the first round trip")).toBe(false);
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		debug.mockRestore();
		release?.();
	});

	it("a heartbeat the server committed, whose answer the wire replaces with a nonfatal 08007, is a failed beat: the outcome is unknown with no cleanup COMMIT sent, close(), no warning, one renewal in that beat", async () => {
		const repairs = watchRepairs();
		const { fake, storage, release } = await beating();
		// The renewals the server ran from the moment the reply is garbled to the moment that beat ends: the
		// beat's own failure line, which only a beat that runs nothing again reaches with this error. Nothing
		// awaits between this count and the garble below, so no other beat's renewal falls between them.
		const from = fake.server.renewals;
		let renewalsInThatBeat: number | undefined;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const sqlstate = (context as { sqlstate?: unknown } | undefined)?.sqlstate;
			if (message === "SqlSessionStorage lease heartbeat failed" && sqlstate === "08007") {
				renewalsInThatBeat ??= fake.server.renewals - from;
			}
		});
		// The server runs the whole one-shot, its COMMIT included; only the answer is lost on the way back, and
		// the SQLSTATE says so. A cleanup COMMIT would find no block open, as it would for an error that
		// answered the BEGIN, so it tells nothing: the beat sends none and must not run again.
		fake.server.garbles.push({ match: HEARTBEAT, sqlstate: "08007" });
		await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
			what: "the garbled heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		const garbled = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
		expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		debug.mockRestore();
		release?.();
	});

	/** A beat's wait for one row its first pass passed over, in its one message, as the fake server sees it. */
	const WAIT_MESSAGE =
		/^BEGIN .*; SELECT pg_catalog\.set_config\('statement_timeout', .*; SET LOCAL lock_timeout = \d+; UPDATE .* RETURNING session_id; COMMIT$/;
	/** What the store throws for a reply that does not answer each statement of a query that carries its COMMIT. */
	const UNKNOWN_REPLY = "whether its COMMIT ran is unknown";
	/** The line a failed wait for one row writes. */
	const WAIT_FAILED = "SqlSessionStorage lease heartbeat could not wait for a row another writer held";
	/** The line a beat writes once its waits end. */
	const WAITS_ENDED = "SqlSessionStorage lease heartbeat met rows another transaction held";

	it("a heartbeat the server committed, whose answer lacks its COMMIT's result, is a failed beat: no result read as the COMMIT's, the claim kept, close(), one renewal in that beat", async () => {
		const repairs = watchRepairs();
		const { fake, storage, release } = await beating();
		// Read as the transaction's, the shifted results would put the held rows' read where the COMMIT's answer
		// goes, and an empty result where the held rows' read goes: a claim lost that the server still holds.
		const from = fake.server.renewals;
		let renewalsInThatBeat: number | undefined;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const error = String((context as { error?: unknown } | undefined)?.error);
			if (message === "SqlSessionStorage lease heartbeat failed" && error.includes(UNKNOWN_REPLY)) {
				renewalsInThatBeat ??= fake.server.renewals - from;
			}
		});
		fake.server.truncates.push({ match: HEARTBEAT });
		await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
			what: "the truncated heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		const closed = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(closed)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(closed)).toEqual({ releases: 0, closes: 1 });
		expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		debug.mockRestore();
		release?.();
	});

	it("a heartbeat the server committed, whose answer lacks the result of its read of the held rows though it ends with the COMMIT's, is a failed beat: no result read as another statement's, the claim kept, close()", async () => {
		const repairs = watchRepairs();
		// The first pass passes over the locked row, so only the read of the held rows keeps the claim. Read as the
		// transaction's, the results left would put the update's empty answer where that read goes: a claim lost
		// that the server still holds.
		const { fake, storage, release } = await beating({ lockedRows: new Set([ID]) });
		let failed = false;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const error = String((context as { error?: unknown } | undefined)?.error);
			if (message === "SqlSessionStorage lease heartbeat failed" && error.includes(UNKNOWN_REPLY)) failed = true;
		});
		fake.server.truncates.push({ match: HEARTBEAT_ONE_SHOT, drop: -2 });
		await until(() => failed || repairs().length > 0, STATE_WAIT_MS, {
			what: "the truncated heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		const closed = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(closed)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(closed)).toEqual({ releases: 0, closes: 1 });
		expect({ failed, repairs: repairs() }).toEqual({ failed: true, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		release?.();
	});

	it("a heartbeat the server committed, whose answer a pooler replaces with a nonfatal 25P03, on a connection whose cleanup COMMIT finds no block, is a failed beat: the outcome is unknown, not run again as an idle end, close(), one renewal in that beat", async () => {
		const repairs = watchRepairs();
		const { fake, storage, release } = await beating();
		const from = fake.server.renewals;
		let renewalsInThatBeat: number | undefined;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const sqlstate = (context as { sqlstate?: unknown } | undefined)?.sqlstate;
			if (message === "SqlSessionStorage lease heartbeat failed" && sqlstate === "25P03") {
				renewalsInThatBeat ??= fake.server.renewals - from;
			}
		});
		// A server that ends a transaction for idleness says so with a FATAL, which ends the connection, and the
		// beat runs once more. This error did not end the connection, and the cleanup COMMIT answers COMMIT: the
		// query may have committed, so it must not run again.
		fake.server.garbles.push({ match: HEARTBEAT_ONE_SHOT, sqlstate: "25P03" });
		await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
			what: "the garbled heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		const garbled = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT), "COMMIT"]);
		expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
		expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		release?.();
	});

	it("a heartbeat the server committed, whose reply keeps its length but leaves the slot of its read of the held rows empty, is a failed beat: no result read as that read's, the claim kept, close()", async () => {
		const repairs = watchRepairs();
		// A client that deleted that result and kept the array's length. An empty slot where a result goes must fail
		// the check as a missing result does, or the read of the held rows reads as none: a claim lost that the
		// server still holds.
		const { fake, storage, release } = await beating({ lockedRows: new Set([ID]) });
		let failed = false;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const error = String((context as { error?: unknown } | undefined)?.error);
			if (message === "SqlSessionStorage lease heartbeat failed" && error.includes(UNKNOWN_REPLY)) failed = true;
		});
		fake.server.truncates.push({ match: HEARTBEAT_ONE_SHOT, drop: -2, hole: true });
		await until(() => failed || repairs().length > 0, STATE_WAIT_MS, {
			what: "the spoiled heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		const closed = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(closed)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(closed)).toEqual({ releases: 0, closes: 1 });
		expect({ failed, repairs: repairs() }).toEqual({ failed: true, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		release?.();
	});

	it("a heartbeat the server committed, whose answer a pooler replaces with a nonfatal 25P03, on a connection that then cannot run the cleanup COMMIT, is a failed beat: the outcome is unknown, not run again, close(), one renewal in that beat", async () => {
		const repairs = watchRepairs();
		const { fake, storage, release } = await beating();
		const from = fake.server.renewals;
		let renewalsInThatBeat: number | undefined;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const sqlstate = (context as { sqlstate?: unknown } | undefined)?.sqlstate;
			if (message === "SqlSessionStorage lease heartbeat failed" && sqlstate === "25P03") {
				renewalsInThatBeat ??= fake.server.renewals - from;
			}
		});
		// The cleanup COMMIT cannot tell whether a block was open: the query may have committed, so it must not run
		// again, as an idle end or as a connection that ended.
		fake.server.garbles.push({ match: HEARTBEAT_ONE_SHOT, sqlstate: "25P03", commitEnds: true });
		await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
			what: "the garbled heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		const garbled = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT), "COMMIT"]);
		expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
		expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		release?.();
	});

	it("a heartbeat whose one query the server ends for idleness with a FATAL 25P03 runs once more in that beat: the store trusts that FATAL to be the server's own, close(), the idle warning, the claim kept", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const { fake, storage, release } = await beating();
		// The server ends a transaction for idleness only while it waits for the client, so before the query ran.
		const idle = { match: HEARTBEAT, sqlstate: "25P03", fatal: true, once: true } as const;
		fake.server.refuse.push(idle);
		await until(() => !fake.server.refuse.includes(idle), STATE_WAIT_MS, {
			what: "the server to end a heartbeat for idleness",
			pollMs: STATE_POLL_MS,
		});
		const ended = fake.connections.find(connection => connection.closes > 0);
		const after = ended ? fake.connections.indexOf(ended) + 1 : fake.connections.length;
		await until(() => finished(fake.connections[after]), STATE_WAIT_MS, {
			what: "the heartbeat run again",
			pollMs: STATE_POLL_MS,
		});
		expect(sqls(ended)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(ended)).toEqual({ releases: 0, closes: 1 });
		expect(sqls(fake.connections[after])).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(mentions(warn.mock.calls, "the server ended it for idleness")).toBe(true);
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		warn.mockRestore();
		release?.();
	});

	it("a heartbeat the server committed, whose answer a client replaces with a PANIC 25P03, is a failed beat: not run again as an idle end, close(), one renewal in that beat", async () => {
		const repairs = watchRepairs();
		const { fake, storage, release } = await beating();
		const from = fake.server.renewals;
		let renewalsInThatBeat: number | undefined;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			const sqlstate = (context as { sqlstate?: unknown } | undefined)?.sqlstate;
			if (message === "SqlSessionStorage lease heartbeat failed" && sqlstate === "25P03") {
				renewalsInThatBeat ??= fake.server.renewals - from;
			}
		});
		// The store trusts only a FATAL 25P03 to be the server's end of an idle transaction, which comes before the
		// query ran. A PANIC ends the connection as any other end does: the one-shot may have committed, so it must
		// not run again.
		const panic = Object.assign(serverError("25P03", 0), { severity: "PANIC" });
		fake.server.garbles.push({ match: HEARTBEAT_ONE_SHOT, sqlstate: "25P03", error: panic });
		await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
			what: "the garbled heartbeat's beat to end",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		const garbled = fake.connections.find(connection => connection.closes > 0);
		expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT)]);
		expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
		expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		release?.();
	});

	it.each(["25006", "42501"])(
		"a heartbeat the server committed, whose answer a client replaces with a nonfatal %s, on a connection whose cleanup COMMIT finds no block, is a failed beat: the outcome is unknown, not run again as a repair, close(), one renewal in that beat",
		async sqlstate => {
			const repairs = watchRepairs();
			const { fake, storage, release } = await beating();
			const from = fake.server.renewals;
			let renewalsInThatBeat: number | undefined;
			const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
				const [message, context] = args as unknown[];
				const code = (context as { sqlstate?: unknown } | undefined)?.sqlstate;
				if (message === "SqlSessionStorage lease heartbeat failed" && code === sqlstate) {
					renewalsInThatBeat ??= fake.server.renewals - from;
				}
			});
			// A refusal of a statement inside the one-shot's block leaves that block aborted, and the cleanup COMMIT
			// answers ROLLBACK. Here it answers COMMIT: the error may stand in for the answer of a query that
			// committed, so the store must not run it again on a new connection.
			fake.server.garbles.push({ match: HEARTBEAT_ONE_SHOT, sqlstate });
			await until(() => renewalsInThatBeat !== undefined || repairs().length > 0, STATE_WAIT_MS, {
				what: "the garbled heartbeat's beat to end",
				pollMs: STATE_POLL_MS,
			});
			debug.mockRestore();
			const garbled = fake.connections.find(connection => connection.closes > 0);
			expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT), "COMMIT"]);
			expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
			expect({ renewalsInThatBeat, repairs: repairs() }).toEqual({ renewalsInThatBeat: 1, repairs: [] });
			expect(storage.sessionClaimLost?.(ID)).toBe(false);
			release?.();
		},
	);

	it.each(["25006", "42501"])(
		"a heartbeat whose statement the server refuses with %s inside its block, so that the cleanup COMMIT answers ROLLBACK, is repaired: close(), a warning, and the beat runs again on a new connection",
		async sqlstate => {
			const repairs = watchRepairs();
			const { fake, release } = await beating();
			fake.server.garbles.push({ match: HEARTBEAT_ONE_SHOT, sqlstate, rollsBack: true });
			await until(() => repairs().length > 0, STATE_WAIT_MS, {
				what: "the refused heartbeat's repair",
				pollMs: STATE_POLL_MS,
			});
			const garbled = fake.connections.find(connection => connection.closes > 0);
			const closed = garbled?.number ?? 0;
			expect(sqls(garbled)).toEqual([expect.stringMatching(HEARTBEAT_ONE_SHOT), "COMMIT"]);
			expect(ends(garbled)).toEqual({ releases: 0, closes: 1 });
			expect(repairs()).toEqual([
				{ operation: "heartbeat", sqlstate, message: serverMessage(sqlstate, closed), attempt: 1 },
			]);
			await until(
				() =>
					fake.connections.some(
						connection =>
							connection.number > closed &&
							HEARTBEAT_ONE_SHOT.test(sqls(connection)[0] ?? "") &&
							connection.releases === 1,
					),
				STATE_WAIT_MS,
				{ what: "the beat to run again on a new connection", pollMs: STATE_POLL_MS },
			);
			release?.();
		},
	);

	it("a wait for a row the first pass passed over, whose renewal the server committed but whose answer lacks the update's result, fails: the outcome is unknown, no result read as the update's, close()", async () => {
		const { fake, release } = await beating({ lockedRows: new Set([ID]) });
		const failures: unknown[] = [];
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			const [message, context] = args as unknown[];
			if (message === WAIT_FAILED) failures.push((context as { error?: unknown } | undefined)?.error);
		});
		fake.server.truncates.push({ match: WAIT_MESSAGE, drop: -2 });
		await until(() => failures.length > 0, STATE_WAIT_MS, {
			what: "the spoiled wait to fail",
			pollMs: STATE_POLL_MS,
		});
		debug.mockRestore();
		expect(String(failures[0])).toContain(UNKNOWN_REPLY);
		const closed = fake.connections.filter(connection => connection.closes > 0);
		expect(closed.map(sqls)).toEqual([[expect.stringMatching(WAIT_MESSAGE)]]);
		expect(closed.map(ends)).toEqual([{ releases: 0, closes: 1 }]);
		release?.();
	});

	/**
	 * Two rows the first pass passes over, and `garble` on the first wait's message (each of `more` on the next
	 * wait's). At a 3 s interval the beat's waits share 1.5 s, and the first row's first attempt is bounded at 500 ms
	 * while the other row is queued. Gives the rows the beat's waits were for, in order, how the garbled wait's
	 * connection ended, and how each wait's connection ended.
	 */
	async function waitsOfTwoRows(
		garble: Garble,
		...more: Garble[]
	): Promise<{ rows: string[]; garbled: Ends; sent: string[]; waitEnds: Ends[] }> {
		const lease = { expiryMs: 30_000, heartbeatMs: 3_000 };
		const { fake, storage } = await openOnFake({ lockedRows: new Set([ID, OTHER_ID]) }, { claims: true, lease });
		const releases = [
			await storage.acquireSessionClaim?.(ID, FILE),
			await storage.acquireSessionClaim?.(OTHER_ID, OTHER_FILE),
		];
		expect(releases.map(release => typeof release)).toEqual(["function", "function"]);
		const from = fake.connections.length;
		let ended = false;
		const debug = vi.spyOn(logger, "debug").mockImplementation((...args: Parameters<typeof logger.debug>) => {
			if ((args as unknown[])[0] === WAITS_ENDED) ended = true;
		});
		fake.server.garbles.push(garble, ...more);
		await until(() => ended, 10_000, { what: "the beat's waits to end", pollMs: STATE_POLL_MS });
		debug.mockRestore();
		const waits = fake.connections.slice(from).filter(connection => WAIT_MESSAGE.test(sqls(connection)[0] ?? ""));
		for (const release of releases) release?.();
		return {
			rows: waits.map(connection => (sqls(connection)[0]?.includes(`'${ID}'`) ? ID : OTHER_ID)),
			garbled: ends(waits[0]),
			sent: waits[0] ? sqls(waits[0]).slice(1) : [],
			waitEnds: waits.map(ends),
		};
	}

	it("a beat whose wait for one of two rows the server committed, and whose answer a nonfatal 08007 replaces after that wait's bound, sends no second wait for that row in the beat: its renewal may have committed", async () => {
		// The 08007 arrives 800 ms after the message, past that wait's bound and inside the budget: a wait the
		// server stopped at its bound would go to the back of the queue for one more attempt. This one may have
		// committed, so it must not.
		const { rows, garbled, sent } = await waitsOfTwoRows({ match: WAIT_MESSAGE, sqlstate: "08007", delayMs: 800 });
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: [],
		});
	});

	it("a beat whose wait for one of two rows the server committed, and whose answer a nonfatal 57014 replaces after that wait's bound while its cleanup COMMIT finds no block, sends no second wait for that row: a statement timeout whose COMMIT did not answer ROLLBACK may have committed", async () => {
		// 57014 is also what a wait the server stopped at its bound answers, and that wait's COMMIT answers
		// ROLLBACK. Here the cleanup COMMIT answers COMMIT: the outcome is unknown, so nothing proves the attempt
		// rolled back, and the queue gives the row no second attempt.
		const { rows, garbled, sent } = await waitsOfTwoRows({ match: WAIT_MESSAGE, sqlstate: "57014", delayMs: 800 });
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: ["COMMIT"],
		});
	});

	it("a beat whose wait for one of two rows the server committed, whose answer a nonfatal 08007 replaces after that wait's bound, and whose connection's close() then rejects with 57014, sends no second wait for that row: the close's error does not stand in for the outcome", async () => {
		const { rows, garbled, sent } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "08007",
			delayMs: 800,
			closeRejects: "57014",
		});
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: [],
		});
	});

	it("a beat whose wait for one of two rows the server committed, whose answer a nonfatal 57014 replaces after that wait's bound, and whose connection then cannot run the cleanup COMMIT, sends no second wait for that row: its renewal may have committed", async () => {
		const { rows, garbled, sent } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "57014",
			delayMs: 800,
			commitEnds: true,
		});
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: ["COMMIT"],
		});
	});

	it("a beat whose wait for one of two rows the server committed, whose connection then ends with no answer after that wait's bound and whose close() rejects with 57014, sends no second wait for that row: the close's error is no timeout", async () => {
		// A one-shot whose connection ended may have committed, so the store runs it no more, and the close that
		// failed must not turn that end into a timeout the queue would try again.
		const { rows, garbled, sent } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "57014",
			delayMs: 800,
			ends: "with no answer",
			closeRejects: "57014",
		});
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: [],
		});
	});

	it("a beat whose wait for one of two rows the server committed, whose connection then ends with a FATAL 57014 after that wait's bound, sends no second wait for that row: only a proven ROLLBACK queues a row again", async () => {
		const { rows, garbled, sent } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "57014",
			delayMs: 800,
			ends: "with a FATAL",
		});
		expect({ rows, garbled, sent }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID],
			garbled: { releases: 0, closes: 1 },
			sent: [],
		});
	});

	it("a beat whose wait for one row the server stopped at its bound, and whose wait for the other the server committed though its answer is that same error object after that wait's bound, with a cleanup COMMIT that finds no block, attempts the first row again and sends no second wait for the other: a rollback is proven of an attempt, not of its error", async () => {
		// A client's wrapper may hand one error object back for two answers. The first wait's cleanup COMMIT
		// answered ROLLBACK and the second's COMMIT: only the first attempt is proven rolled back, whatever each threw.
		const timeout = serverError("55P03", 0);
		const { rows, waitEnds } = await waitsOfTwoRows(
			{ match: WAIT_MESSAGE, sqlstate: "55P03", delayMs: 550, rollsBack: true, error: timeout },
			{ match: WAIT_MESSAGE, sqlstate: "55P03", delayMs: 550, error: timeout },
		);
		expect({ rows, waitEnds }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID, rows[0]],
			waitEnds: [
				{ releases: 1, closes: 0 },
				{ releases: 0, closes: 1 },
				{ releases: 1, closes: 0 },
			],
		});
	});

	it("the same beat, where the second wait's answer is an error object of its own: the first row is attempted again, and the other gets no second wait", async () => {
		const { rows, waitEnds } = await waitsOfTwoRows(
			{ match: WAIT_MESSAGE, sqlstate: "55P03", delayMs: 550, rollsBack: true },
			{ match: WAIT_MESSAGE, sqlstate: "55P03", delayMs: 550 },
		);
		expect({ rows, waitEnds }).toEqual({
			rows: [rows[0], rows[0] === ID ? OTHER_ID : ID, rows[0]],
			waitEnds: [
				{ releases: 1, closes: 0 },
				{ releases: 0, closes: 1 },
				{ releases: 1, closes: 0 },
			],
		});
	});

	it("a beat whose wait for one of two rows ends its connection with no answer after that wait's bound, and whose other row's wait then meets a 55P03 that its cleanup COMMIT answers with ROLLBACK before that wait's own bound is spent, sends no second wait for either row: the wait that ended may have committed", async () => {
		// A one-shot whose connection ended may have committed, so the store runs it no more and the queue gives
		// it no second attempt. The second garble answers the other row's wait with 55P03, and that wait's
		// cleanup COMMIT answers ROLLBACK: its proof is its own. But that row, then the only one queued, has the
		// rest of the budget as its bound, and the 55P03 comes before that bound is spent, so the queue gives it
		// no second wait either.
		const { rows, waitEnds } = await waitsOfTwoRows(
			{ match: WAIT_MESSAGE, sqlstate: "57014", delayMs: 550, ends: "with no answer" },
			{ match: WAIT_MESSAGE, sqlstate: "55P03", delayMs: 550, rollsBack: true },
		);
		const other = rows[0] === ID ? OTHER_ID : ID;
		expect({ rows, waitEnds }).toEqual({
			rows: [rows[0], other],
			waitEnds: [
				{ releases: 0, closes: 1 },
				{ releases: 1, closes: 0 },
			],
		});
	});

	it("a beat whose wait for one of two rows the server stopped at its bound, whose cleanup COMMIT answered ROLLBACK, and whose connection's release() then rejects, attempts that row again: the release's error does not stand in for the server's", async () => {
		const { rows, waitEnds } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "55P03",
			delayMs: 550,
			rollsBack: true,
			releaseRejects: true,
		});
		const other = rows[0] === ID ? OTHER_ID : ID;
		expect({ rows, waitEnds }).toEqual({
			rows: [rows[0], other, rows[0]],
			waitEnds: [
				{ releases: 1, closes: 0 },
				{ releases: 1, closes: 0 },
				{ releases: 1, closes: 0 },
			],
		});
	});

	it("a beat whose wait for one of two rows the server answers with a nonfatal 25P03 after that wait's bound, whose cleanup COMMIT answers ROLLBACK, and whose run again cannot reserve a connection (57014), attempts that row no more: only an attempt the server stopped at its bound proves a rollback, and the refused reserve() sent nothing", async () => {
		const { rows, waitEnds } = await waitsOfTwoRows({
			match: WAIT_MESSAGE,
			sqlstate: "25P03",
			delayMs: 550,
			rollsBack: true,
			nextReserveRejects: serverError("57014", 0),
		});
		const other = rows[0] === ID ? OTHER_ID : ID;
		expect({ rows, waitEnds }).toEqual({
			rows: [rows[0], other],
			waitEnds: [
				{ releases: 0, closes: 1 },
				{ releases: 1, closes: 0 },
			],
		});
	});
});

describe("a read-only default the session keeps", () => {
	it("a write (append) where setting and reset_val are both on is refused: the transaction ended (by COMMIT, after an error in an append's first round trip), release(), no close()", async () => {
		const { fake, storage, from } = await openOnFake();
		fake.server.readOnly = { setting: "on", reset_val: "on" };
		const writer = storage.openWriter(FILE);
		await expect(writer.append("line\n")).rejects.toThrow(READ_ONLY_REFUSAL);
		await expect(writer.close()).rejects.toThrow(READ_ONLY_REFUSAL);
		const [refused, ...more] = fake.connections.slice(from);
		expect(more).toEqual([]);
		// An append checks the setting in its first round trip, one simple query with its opening, before any fence;
		// the COMMIT after the check's error ends the transaction it aborted, answering ROLLBACK.
		expect(sqls(refused)).toEqual([`${WRITE_OPENING}; ${READ_ONLY_CHECK}`, "COMMIT"]);
		expect(ends(refused)).toEqual({ releases: 1, closes: 0 });
	});
});

describe("the client", () => {
	it("a PostgreSQL client without reserve() is refused at open, before any statement", async () => {
		const fake = fakePostgres({}, { reserve: false });
		await expect(SqlSessionStorage.create({ client: fake.client })).rejects.toMatchObject({ message: NO_RESERVE });
		expect(fake.bare).toEqual([]);
	});

	it("a MySQL client without reserve() opens", async () => {
		const sent: string[] = [];
		const client: SqlSessionStorageClient = {
			options: { adapter: "mysql" },
			async unsafe(sql, values = []) {
				sent.push(sql);
				// The blob, reference and id tables' keys, as docs/session.md gives them.
				if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
					const table = String(values[0]);
					if (table.endsWith("_ids")) return [{ name: "path" }];
					return table.endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }];
				}
				// The id table's columns and its index on session_id, which the store made.
				if (sql.includes("information_schema.columns") && String(values[0]).endsWith("_ids")) {
					return [{ column_name: "path" }, { column_name: "session_id" }];
				}
				if (sql.includes("information_schema.STATISTICS")) return [{ name: "omp_session_files_sid" }];
				return Object.assign([], { affectedRows: 0 });
			},
			async transaction(callback) {
				return callback(client);
			},
		};
		const storage = await SqlSessionStorage.create({ client });
		expect(storage.adapter).toBe("mysql");
		expect(sent).toContainEqual(expect.stringMatching(/^CREATE TABLE IF NOT EXISTS omp_session_files /));
	});
});

/** Callable members only; optional methods count, capability metadata does not. */
type MethodKeys<T> = {
	[K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof T];

/**
 * SQL backend operations, blob operations and claims. `claimsPath` reads only local claim state.
 * `loadIndexAndFindPathsById` is an optional Redis-only backend capability, not a SQL operation.
 */
type Operation =
	| Exclude<MethodKeys<SessionStorageBackend>, "claimsPath" | "loadIndexAndFindPathsById">
	| MethodKeys<SessionBlobTier>
	| "claim"
	| "acquire"
	| "heartbeat"
	| "release"
	| "sweepExpiredLeases";

/** How the inventory drives the store to one operation's send sites. */
interface Driver {
	drive(fake: FakePostgres): Promise<void>;
	/** A statement each send site sends, with whether its transaction reads or writes. */
	readonly sites: ReadonlyArray<readonly [RegExp, "read" | "write"]>;
}

/** Every operation of the store's backend and blob tier, and the lease's, each driven through the facade. */
const OPERATIONS = {
	init: {
		async drive(fake) {
			// Tables missing: one start-up transaction makes them.
			fake.server.tables = false;
			fake.server.holderIndex = false;
			await claiming(fake);
			// Tables from before the added columns, with rows lacking byte_len and no holder index: start-up adds each.
			fake.server.legacy = true;
			fake.server.holderIndex = false;
			await claiming(fake);
			// Tables an external migration owns: start-up only checks them.
			fake.server.legacy = false;
			await claiming(fake, { createTable: false });
		},
		sites: [
			[LOOK, "read"],
			[/^CREATE TABLE IF NOT EXISTS /, "write"],
			[/^SELECT pg_advisory_xact_lock\(\d+\)$/, "write"],
			[/^SELECT attname AS column_name FROM pg_attribute /, "read"],
			[/^SELECT i\.indexrelid::text AS oid FROM .* a\.attname = 'holder'$/, "read"],
			[/^SELECT c\.oid::text AS oid, c\.relkind::text AS kind, /, "read"],
			[/^ALTER TABLE "public"\.omp_session_files ADD COLUMN /, "write"],
			[/^UPDATE "public"\.omp_session_files SET byte_len = /, "write"],
			[/^CREATE INDEX IF NOT EXISTS omp_session_leases_holder ON /, "write"],
			[/^SELECT a\.attname AS name, /, "read"],
			[/^SELECT 'trigger' AS kind, /, "read"],
			[/^SELECT a\.attname::text AS name FROM pg_catalog\.pg_index /, "read"],
			[/^SELECT pg_catalog\.has_table_privilege\(/, "read"],
			[/^SELECT i\.indexrelid::text AS oid FROM .* a\.attname = 'sha256'$/, "read"],
		],
	},
	loadIndex: {
		async drive(fake) {
			await (await claiming(fake)).refresh();
		},
		sites: [[INDEX_LOAD, "read"]],
	},
	readFull: {
		async drive(fake) {
			await (await claiming(fake)).readText(FILE);
		},
		sites: [[FULL_READ, "read"]],
	},
	readSlices: {
		async drive(fake) {
			await (await claiming(fake)).readTextSlices(FILE, 64, 64);
		},
		sites: [[SLICES, "read"]],
	},
	readHeads: {
		async drive(fake) {
			await (await claiming(fake)).readTextHeads([FILE, OTHER_FILE], 64);
		},
		sites: [[/^SELECT 0 AS kind, path, 0 AS start_offset, /, "read"]],
	},
	readStoredHeads: {
		async drive(fake) {
			await (await claiming(fake)).readStoredHeads([FILE, OTHER_FILE], 64);
		},
		sites: [[/^SELECT 0 AS kind, path, 0 AS start_offset, /, "read"]],
	},
	readFrom: {
		async drive(fake) {
			await (await claiming(fake)).readTextFrom(FILE, 0, 64);
		},
		sites: [[WINDOW_READ, "read"]],
	},
	writeFull: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			await storage.writeText(FILE, `${HEADER}${IMAGE_LINE}`);
			// A rewrite at the size it had, naming the image no more.
			await storage.writeTextAtomic(FILE, HEADER, { expectedSize: Buffer.byteLength(`${HEADER}${IMAGE_LINE}`) });
			storage.writeTextSync(CREATED, HEADER, { expectedSize: null });
			await storage.drain();
			release?.();
			await storage.drain();
		},
		sites: [
			[UPSERT, "write"],
			[/^INSERT INTO "public"\.omp_session_files \(path, content, .* DO NOTHING RETURNING path$/, "write"],
			[LOCK_SIZE, "write"],
			[DELETE_PARTS, "write"],
			[INSERT_PART, "write"],
			[/^SELECT sha256, path FROM "public"\.omp_session_files_refs WHERE path IN /, "write"],
			[LOCK_BLOBS_SHARED, "write"],
			[INSERT_REF, "write"],
			[/^DELETE FROM "public"\.omp_session_files_refs WHERE path = \$1 AND sha256 = \$2$/, "write"],
			[HELD_FENCE, "write"],
			[FOREIGN_FENCE, "write"],
			[new RegExp(`^${FENCE_BOUND}$`), "write"],
			[new RegExp(`^${FENCE_RESET}$`), "write"],
		],
	},
	append: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			const writer = storage.openWriter(FILE);
			await writer.append(IMAGE_LINE);
			await writer.close();
			release?.();
			await storage.drain();
		},
		// The size check, the row's growth, the part and the references are one statement; the fence goes in the
		// first round trip.
		sites: [
			[APPEND, "write"],
			[new RegExp(`^${FENCE_BOUND}$`), "write"],
			[FENCE_LOCK_LITERAL, "write"],
			[HELD_LITERAL, "write"],
			[new RegExp(`^${FENCE_RESET}$`), "write"],
		],
	},
	appendBatch: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			const writer = storage.openWriter(FILE);
			// Lines queued together go to the database together: one size check, one row growth, their parts.
			await Promise.all([writer.append(HEADER), writer.append(IMAGE_LINE)]);
			await writer.close();
			release?.();
			await storage.drain();
			expect(fake.server.sessions.get(FILE)).toBe(Buffer.byteLength(`${HEADER}${IMAGE_LINE}`));
		},
		sites: [
			[APPEND, "write"],
			[new RegExp(`^${FENCE_BOUND}$`), "write"],
			[FENCE_LOCK_LITERAL, "write"],
			[HELD_LITERAL, "write"],
			[new RegExp(`^${FENCE_RESET}$`), "write"],
		],
	},
	readChunks: {
		async drive(fake) {
			// A session of two bytes: the first query reads its size and where its parts start, a page reads them.
			fake.server.sessions.set(FILE, 2);
			const storage = await claiming(fake);
			const chunks: Uint8Array[] = [];
			for await (const chunk of storage.readChunks(FILE)) chunks.push(chunk);
			expect(Buffer.concat(chunks).toString()).toBe("xx");
		},
		sites: [
			[CHUNKS_START, "read"],
			[CHUNKS_PAGE, "read"],
		],
	},
	writeFullStream: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			// A rewrite from lines publishes through the spool: its staged parts first, then the swap.
			await storage.writeLinesAtomic(FILE, [HEADER, IMAGE_LINE], { expectedSize: 0 });
			release?.();
			await storage.drain();
			expect(fake.server.sessions.get(FILE)).toBe(Buffer.byteLength(`${HEADER}${IMAGE_LINE}`));
		},
		sites: [
			[INSERT_PART, "write"],
			[LOCK_SIZE, "write"],
			[UPSERT, "write"],
			[DELETE_STAGING, "write"],
			[STAGED_BYTES, "write"],
			[DELETE_PARTS, "write"],
			[RENAME_PARTS, "write"],
			[LOCK_BLOBS_SHARED, "write"],
			[INSERT_REF, "write"],
		],
	},
	updateSessionTitle: {
		async drive(fake) {
			await (await claiming(fake)).updateSessionTitle(FILE, TITLE);
		},
		sites: [[TITLE_UPDATE, "write"]],
	},
	truncate: {
		async drive(fake) {
			const writer = (await claiming(fake)).openWriter(FILE, { flags: "w" });
			await writer.flush();
			await writer.close();
		},
		sites: [
			[UPSERT, "write"],
			[DELETE_PARTS, "write"],
		],
	},
	remove: {
		async drive(fake) {
			fake.server.sessions.set(OTHER_FILE, 0).set(ARTIFACT, 0);
			fake.server.blobs.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 });
			fake.server.refs.push({ path: OTHER_FILE, sha256: ICON_HASH });
			const storage = await claiming(fake);
			await storage.unlink(OTHER_FILE);
			await storage.deleteSessionWithArtifacts(FILE);
		},
		sites: [
			[/^SELECT path FROM "public"\.omp_session_files WHERE path IN \(\$1\) ORDER BY path FOR UPDATE$/, "write"],
			[/^SELECT path FROM "public"\.omp_session_files WHERE .* OR \(path COLLATE "C" >= /, "write"],
			[/^DELETE FROM "public"\.omp_session_files WHERE path = \$1$/, "write"],
			[/^WITH gone AS \(DELETE FROM "public"\.omp_session_files /, "write"],
			[/^SELECT sha256, path FROM "public"\.omp_session_files_refs WHERE path IN /, "write"],
			[LOCK_BLOBS_EXCLUSIVE, "write"],
			[OLD_BLOBS, "write"],
			[REFERENCED, "write"],
			[/^DELETE FROM "public"\.omp_session_files_blobs WHERE sha256 IN /, "write"],
		],
	},
	move: {
		async drive(fake) {
			// The session names an image: its reference moves with it.
			fake.server.blobs.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 });
			fake.server.refs.push({ path: FILE, sha256: ICON_HASH });
			const storage = await claiming(fake);
			await storage.rename(FILE, MOVED);
			await storage.rename(MOVED, MOVED);
			await storage.renameNoReplace(MOVED, FILE);
		},
		sites: [
			[
				/^UPDATE "public"\.omp_session_files SET path = \$1, mtime_ms = \$2 WHERE path = \$3 RETURNING path$/,
				"write",
			],
			[RENAME_PARTS, "write"],
			[/^DELETE FROM "public"\.omp_session_files WHERE path = \$1$/, "write"],
			[LOCK_BLOBS_SHARED, "write"],
			[/^DELETE FROM "public"\.omp_session_files_refs WHERE path = \$1 AND sha256 = \$2$/, "write"],
			[INSERT_REF, "write"],
			[/^SELECT path FROM "public"\.omp_session_files WHERE path = \$1$/, "read"],
		],
	},
	store: {
		async drive(fake) {
			const storage = await claiming(fake, { maxBlobBytes: 128 });
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			await storage.drain();
		},
		sites: [
			[/^INSERT INTO "public"\.omp_session_files_blobs \(sha256, content, /, "write"],
			[SELECT_SIZES, "write"],
			[INSERT_REF, "write"],
		],
	},
	sizes: {
		async drive(fake) {
			fake.server.blobs.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 });
			const sizes = await (await claiming(fake)).blobTier.sizes([ICON_HASH, IMAGE_HASH]);
			expect(sizes).toEqual(new Map([[ICON_HASH, ICON.byteLength]]));
		},
		sites: [[SELECT_SIZES, "read"]],
	},
	read: {
		async drive(fake) {
			const storage = await claiming(fake, { maxBlobBytes: 128 });
			storage.blobTier.store(IMAGE_HASH, IMAGE, "image/png");
			storage.blobTier.store(ICON_HASH, ICON, "image/png");
			await storage.drain();
			const read = new Map<string, Buffer>();
			await storage.blobTier.read([IMAGE_HASH, ICON_HASH], async (hash, data) => {
				read.set(hash, data);
			});
			expect(read).toEqual(
				new Map([
					[IMAGE_HASH, IMAGE],
					[ICON_HASH, ICON],
				]),
			);
		},
		sites: [
			[SELECT_SIZES, "read"],
			[/^SELECT sha256, content, byte_len FROM "public"\.omp_session_files_blobs /, "read"],
		],
	},
	repair: {
		async drive(fake) {
			// The row's bytes do not hash to its key.
			fake.server.blobs.set(ICON_HASH, { content: Buffer.from("an ic0n"), byteLen: ICON.byteLength, createdMs: 0 });
			const storage = await claiming(fake);
			expect(await storage.blobTier.repair([ICON_HASH], async () => ICON)).toBe(1);
		},
		sites: [
			[/^SELECT sha256, encode\(sha256\(content\), 'hex'\) AS digest FROM /, "read"],
			[/^UPDATE "public"\.omp_session_files_blobs SET content = /, "write"],
		],
	},
	reference: {
		async drive(fake) {
			fake.server.blobs.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 });
			await (await claiming(fake)).blobTier.reference(FILE, [ICON_HASH]);
		},
		sites: [
			[LOCK_BLOBS_SHARED, "write"],
			[INSERT_REF, "write"],
		],
	},
	backfillReferences: {
		async drive(fake) {
			fake.server.blobs.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 });
			fake.server.foreign.add(ID);
			const storage = await claiming(fake);
			fake.server.readOnly = { setting: "on", reset_val: "on" };
			await expect(storage.blobTier.backfillReferences!(FILE, [ICON_HASH])).rejects.toThrow(READ_ONLY_REFUSAL);
			expect(fake.server.refs).toEqual([]);
			fake.server.readOnly = { setting: "off", reset_val: "off" };
			await storage.blobTier.backfillReferences!(FILE, [ICON_HASH, IMAGE_HASH]);
			expect(fake.server.refs).toEqual([ICON_HASH, IMAGE_HASH].sort().map(sha256 => ({ path: FILE, sha256 })));
			expect(fake.server.claimed.has(ID)).toBe(false);
		},
		sites: [
			[LOCK_BLOBS_SHARED, "write"],
			[INSERT_REF, "write"],
		],
	},
	markReferencesComplete: {
		async drive(fake) {
			const storage = await claiming(fake);
			fake.server.readOnly = { setting: "on", reset_val: "on" };
			await expect(storage.blobTier.markReferencesComplete!()).rejects.toThrow(READ_ONLY_REFUSAL);
			expect(fake.server.refs).toEqual([]);
			fake.server.readOnly = { setting: "off", reset_val: "off" };
			await storage.blobTier.markReferencesComplete!();
			expect(fake.server.refs).toEqual([REFS_COMPLETE]);
		},
		sites: [[INSERT_REF, "write"]],
	},
	referencesComplete: {
		async drive(fake) {
			const storage = await claiming(fake);
			fake.server.readOnly = { setting: "on", reset_val: "on" };
			expect(await storage.blobTier.referencesComplete!()).toBe(false);
			fake.server.refs.push({ path: REFS_COMPLETE.path, sha256: ICON_HASH });
			expect(await storage.blobTier.referencesComplete!()).toBe(false);
			fake.server.refs.push(REFS_COMPLETE);
			expect(await storage.blobTier.referencesComplete!()).toBe(true);
		},
		sites: [[REFS_OF, "read"]],
	},
	referenced: {
		async drive(fake) {
			fake.server.refs.push({ path: FILE, sha256: ICON_HASH });
			const storage = await claiming(fake);
			fake.server.readOnly = { setting: "on", reset_val: "on" };
			expect(await storage.blobTier.referenced!([ICON_HASH, IMAGE_HASH])).toEqual(new Set([ICON_HASH]));
		},
		sites: [[REFERENCED, "read"]],
	},
	referenceRoots: {
		async drive(fake) {
			fake.server.refs.push(
				{ path: FILE, sha256: ICON_HASH },
				{ path: GONE, sha256: IMAGE_HASH },
				{ path: `blob:sha256:${ICON_HASH}`, sha256: IMAGE_HASH },
				REFS_COMPLETE,
			);
			const storage = await claiming(fake);
			fake.server.readOnly = { setting: "on", reset_val: "on" };
			expect(await storage.blobTier.referenceRoots!()).toEqual(new Set([ICON_HASH]));
		},
		sites: [[REFERENCE_ROOTS, "read"]],
	},
	sweep: {
		async drive(fake) {
			fake.server.blobs
				.set(ICON_HASH, { content: ICON, byteLen: ICON.byteLength, createdMs: 0 })
				.set(IMAGE_HASH, { content: IMAGE, byteLen: IMAGE.byteLength, createdMs: 0 });
			// A reference a session deleted without its references left, and an image nothing references.
			fake.server.refs.push({ path: GONE, sha256: ICON_HASH });
			const storage = await claiming(fake);
			expect(await storage.blobTier.sweep(new Set(), -60_000, true)).toEqual({
				candidates: 2,
				deleted: 2,
				bytes: ICON.byteLength + IMAGE.byteLength,
			});
		},
		sites: [
			[/^SELECT r\.path AS path, r\.sha256 AS sha256 FROM /, "read"],
			[LOCK_BLOBS_EXCLUSIVE, "write"],
			[/^DELETE FROM "public"\.omp_session_files_refs WHERE path = \$1 AND sha256 = \$2 AND NOT EXISTS /, "write"],
			[/^SELECT b\.sha256 AS sha256, b\.byte_len AS byte_len FROM /, "read"],
			[OLD_BLOBS, "write"],
			[/^DELETE FROM "public"\.omp_session_files_blobs WHERE sha256 IN /, "write"],
		],
	},
	blobParts: {
		async drive(fake) {
			// A parted blob of the icon, whose row lists one part, the image, whose row holds it whole.
			const list = new TextEncoder().encode(IMAGE_HASH);
			fake.server.blobs
				.set(ICON_HASH, { content: list, byteLen: list.byteLength + 1, createdMs: 0 })
				.set(IMAGE_HASH, { content: IMAGE, byteLen: IMAGE.byteLength, createdMs: 0 });
			expect(await (await claiming(fake)).blobTier.blobParts?.([ICON_HASH, IMAGE_HASH])).toEqual(
				new Map([[ICON_HASH, [IMAGE_HASH]]]),
			);
		},
		sites: [
			[
				/^SELECT sha256, content, byte_len FROM "public"\.omp_session_files_blobs WHERE sha256 IN .* AND byte_len <> /,
				"read",
			],
		],
	},
	claim: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = storage.claimSession?.(ID, FILE);
			// A write under the claim waits for its statement.
			await storage.updateSessionTitle(FILE, TITLE);
			release?.();
			await storage.drain();
		},
		sites: [
			[SLICES, "read"],
			[CLAIM_BOUND, "write"],
			[CLAIM_LOCK, "write"],
			[CLAIM, "write"],
		],
	},
	acquire: {
		async drive(fake) {
			fake.server.foreign.add(OTHER_ID);
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			expect(await storage.acquireSessionClaim?.(OTHER_ID, OTHER_FILE, { waitMs: 50 })).toBeNull();
			expect(await storage.sessionClaimHolder?.(OTHER_ID)).toEqual({ host: "elsewhere", pid: 1 });
			release?.();
			await storage.drain();
		},
		sites: [
			[CLAIM, "write"],
			[/^SELECT host, pid, CASE /, "read"],
		],
	},
	heartbeat: {
		async drive(fake) {
			const storage = await claiming(fake, { lease: FAST_LEASE });
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			await until(
				() =>
					fake.connections.some(
						connection => finished(connection) && connection.messages.some(({ sql }) => HEARTBEAT.test(sql)),
					),
				STATE_WAIT_MS,
				{ what: "a heartbeat", pollMs: STATE_POLL_MS },
			);
			release?.();
			await storage.drain();
		},
		sites: [[HEARTBEAT, "write"]],
	},
	release: {
		async drive(fake) {
			const storage = await claiming(fake);
			const release = await storage.acquireSessionClaim?.(ID, FILE);
			release?.();
			await storage.drain();
			// At exit: every claim the store still holds.
			await storage.acquireSessionClaim?.(ID, FILE);
			await storage.releaseHeldClaims?.();
		},
		sites: [
			[/^SELECT pg_catalog\.set_config\('statement_timeout', .* ELSE 2000 END .*'statement_timeout'\) d$/, "write"],
			[RELEASE, "write"],
		],
	},
	findPathsById: {
		async drive(fake) {
			fake.server.ids = true;
			expect(await (await claiming(fake)).findPathsById(ID)).toEqual([]);
		},
		sites: [[/^SELECT f\.path AS path, .* WHERE i\.session_id = \$1$/, "read"]],
	},
	findPathsNamedFor: {
		async drive(fake) {
			expect(await (await claiming(fake)).findPathsNamedFor(ID)).toEqual([]);
		},
		sites: [[/^SELECT path, .* WHERE path COLLATE "C" LIKE \$1 ESCAPE '!'$/, "read"]],
	},
	findPathsByIdPrefix: {
		async drive(fake) {
			fake.server.ids = true;
			const storage = await claiming(fake);
			expect(await storage.findPathsByIdPrefix(ID.slice(0, 8))).toEqual([]);
			// A prefix of f's alone has no upper bound.
			expect(await storage.findPathsByIdPrefix("ffff")).toEqual([]);
		},
		sites: [
			[/^SELECT f\.path AS path, .* WHERE i\.session_id >= \$1 AND i\.session_id < \$2 AND /, "read"],
			[/^SELECT f\.path AS path, .* WHERE i\.session_id >= \$1 AND substr\(/, "read"],
		],
	},
	readStoredRevision: {
		async drive(fake) {
			// The row's size and tag (`xmin`) from one read-only statement.
			await (await claiming(fake)).readStoredRevision?.(FILE);
		},
		sites: [
			[/^SELECT byte_len, CAST\(xmin AS text\) AS tag FROM "public"\.omp_session_files WHERE path = \$1$/, "read"],
		],
	},
	sweepExpiredLeases: {
		async drive(fake) {
			await (await claiming(fake)).sweepExpiredLeases();
		},
		sites: [
			[/^INSERT INTO "public"\.omp_session_leases .* - 3600000 OR /, "write"],
			[/^DELETE FROM "public"\.omp_session_leases WHERE session_id IN \(SELECT /, "write"],
		],
	},
} satisfies Record<Operation, Driver>;

/**
 * Whether `sql` is an append's first round trip (see `#appendTransaction`): one simple query of the write opening,
 * the read-only read and, for a claim, the fence.
 */
function opensAppend(sql: string, writeOpenings: ReadonlySet<string>): boolean {
	for (const opening of writeOpenings) {
		const begun = `${opening}; ${READ_ONLY_CHECK}`;
		if (sql === begun || sql.startsWith(`${begun}; `)) return true;
	}
	return false;
}

/** Each way a reserved connection of `fake` departs from the runner's shape. */
function transactionProblems(fake: FakePostgres): string[] {
	const readOpening = pgOpening("read", new Set(fake.server.parameters));
	const problems: string[] = [];
	for (const connection of fake.connections) {
		const [first, second] = connection.messages;
		const last = connection.messages.at(-1);
		const probe = second !== undefined && PROBE.test(second.sql);
		const opened = probe
			? first?.sql === PROBE_OPENING
			: first !== undefined &&
				(first.sql === readOpening ||
					fake.writeOpenings.has(first.sql) ||
					opensAppend(first.sql, fake.writeOpenings));
		if (!first || !opened || first.values !== undefined) {
			problems.push(`connection ${connection.number} opened with ${first?.sql}`);
		}
		// A one-shot (the heartbeat) carries its own COMMIT as the last statement of its one query.
		const ended =
			last !== undefined && (last.sql === "COMMIT" || last.sql === "ROLLBACK" || last.sql.endsWith("; COMMIT"));
		if (!ended) {
			problems.push(`connection ${connection.number} ended with ${last?.sql}`);
		}
		if (connection.releases + connection.closes !== 1) {
			problems.push(
				`connection ${connection.number} released ${connection.releases} and closed ${connection.closes} times`,
			);
		}
	}
	return problems;
}

/**
 * The sites no connection of `fake` opened in the site's mode carried. A site of an append's first round trip is
 * one statement of that simple query.
 */
function missingSites(fake: FakePostgres, sites: Driver["sites"]): string[] {
	const readOpening = pgOpening("read", new Set(fake.server.parameters));
	const carried = (connection: Connection, mode: "read" | "write"): string[] => {
		const [first, ...rest] = connection.messages;
		if (!first) return [];
		if (mode === "read" ? first.sql === readOpening : fake.writeOpenings.has(first.sql)) {
			return connection.messages.map(message => message.sql);
		}
		if (mode !== "write" || !opensAppend(first.sql, fake.writeOpenings)) return [];
		return [...first.sql.split("; "), ...rest.map(message => message.sql)];
	};
	return sites
		.filter(
			([sql, mode]) => !fake.connections.some(connection => carried(connection, mode).some(text => sql.test(text))),
		)
		.map(([sql, mode]) => `${mode} ${sql}`);
}

describe("every operation runs on reserved connections that begin with the opening and end with COMMIT or ROLLBACK, and the client itself receives nothing", () => {
	for (const [operation, driver] of Object.entries(OPERATIONS)) {
		it(operation, async () => {
			// A claim another holder has is reported lost.
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const fake = fakePostgres({ sessions: new Map([[FILE, 0]]) });
			await driver.drive(fake);
			await fake.settled();
			expect(fake.bare).toEqual([]);
			expect(transactionProblems(fake)).toEqual([]);
			expect(missingSites(fake, driver.sites)).toEqual([]);
		});
	}
});

describe("complete-reference operations repair a refused connection", () => {
	for (const [operation, site] of [
		["backfillReferences", LOCK_BLOBS_SHARED],
		["markReferencesComplete", INSERT_REF],
		["referencesComplete", REFS_OF],
		["referenced", REFERENCED],
		["referenceRoots", REFERENCE_ROOTS],
	] as const) {
		it(operation, async () => {
			const repairs = watchRepairs();
			const fake = fakePostgres({ sessions: new Map([[FILE, 0]]) });
			fake.server.refuse.push({ match: site, sqlstate: "25006", once: true });
			await OPERATIONS[operation].drive(fake);
			await fake.settled();
			expect(fake.bare).toEqual([]);
			expect(fake.connections.filter(connection => connection.closes > 0)).toHaveLength(1);
			expect(repairs()).toMatchObject([
				{ operation: operation === "backfillReferences" ? "blob.reference" : "blob.mark", sqlstate: "25006" },
			]);
			expect(missingSites(fake, OPERATIONS[operation].sites)).toEqual([]);
		});
	}
});

/** A connection a store reserved: how many times the store released it, and how many times it closed it. */
interface Reservation {
	releases: number;
	closes: number;
}

/** `client` for a store, recording in `reservations` each connection the store reserves, in order. */
function countingReservations(client: SQL): { client: SqlSessionStorageClient; reservations: Reservation[] } {
	const reservations: Reservation[] = [];
	return {
		reservations,
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			async reserve() {
				const connection = await client.reserve();
				const reservation: Reservation = { releases: 0, closes: 0 };
				reservations.push(reservation);
				return {
					unsafe: (query, values) => connection.unsafe(query, values),
					release() {
						reservation.releases++;
						connection.release();
					},
					close() {
						reservation.closes++;
						return connection.close();
					},
				};
			},
		},
	};
}

/** The store's URL, as the server cases read it. */
interface StoreServer {
	/** The store's login in its database alone, as `ALTER ROLE` names it: the server may serve other databases. */
	readonly target: string;
	/** Why the server cases cannot use this URL, when they cannot: they are skipped. */
	readonly unfit?: string;
}

/**
 * Resets the `transaction_timeout` default of the store's login in its database (`target`) when one is set. The
 * server cases set that default and reset it in a `finally`, so a run stopped between the two leaves it, and every
 * later connection of that login there runs under it. Returns the value it reset. The admin URL's login resets it
 * when that URL is set, else the store's own: a login may alter its own defaults.
 */
async function resetLeftoverLoginDefault(sql: SQL, target: string): Promise<string | undefined> {
	const [left] = (await sql.unsafe(
		"SELECT setting FROM pg_catalog.pg_db_role_setting AS s, pg_catalog.unnest(s.setconfig) AS setting" +
			" WHERE s.setrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = session_user)" +
			" AND s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())" +
			" AND setting LIKE 'transaction\\_timeout=%'",
	)) as Array<{ setting: string }>;
	if (left === undefined) return undefined;
	const admin = ADMIN_URL ? new SQL(ADMIN_URL, { max: 1, connectionTimeout: 5 }) : sql;
	try {
		await admin.unsafe(`ALTER ROLE ${target} RESET transaction_timeout`);
	} finally {
		if (admin !== sql) await admin.close();
	}
	return left.setting.slice("transaction_timeout=".length);
}

async function readStoreServer(url: string): Promise<StoreServer> {
	// A server that never answers holds the file's load 5 s at most, well under the cases' 30 s.
	const sql = new SQL(url, { max: 1, connectionTimeout: 5 });
	try {
		const direct = await reachesPostgresDirectly(sql, url);
		const [where] = (await sql.unsafe(
			"SELECT pg_catalog.current_setting('server_version_num')::int AS version, session_user::text AS login, pg_catalog.current_database()::text AS database",
		)) as Array<Record<string, unknown>>;
		const target = `${quoted(String(where?.login))} IN DATABASE ${quoted(String(where?.database))}`;
		if (!direct) return { target, unfit: "OMP_TEST_SQL_POSTGRES_URL does not reach PostgreSQL directly" };
		const version = Number(where?.version);
		if (version < 170000) return { target, unfit: `server_version_num ${version} is older than PostgreSQL 17` };
		// Cleared before any case or other file of this run reads a connection of that login.
		const leftover = await resetLeftoverLoginDefault(sql, target);
		if (leftover !== undefined)
			console.log(`transaction_timeout cases reset a login default a stopped run left: ${leftover}`);
		return { target };
	} finally {
		await sql.close();
	}
}

/**
 * The store's server, read once when the file loads and only when the store's
 * URL is set. A read no server answers keeps its error, which fails the two
 * server cases alone: the file still loads and every other case runs.
 */
const storeServer: { readonly read: StoreServer } | { readonly failed: unknown } | undefined = STORE_URL
	? await readStoreServer(STORE_URL).then(
			read => ({ read }),
			(failed: unknown) => ({ failed }),
		)
	: undefined;
const unfit = storeServer && "read" in storeServer ? storeServer.read.unfit : undefined;
if (unfit) console.log(`transaction_timeout cases skipped: ${unfit}`);
/** The store's URL unset, or a server the cases cannot use. */
const skipServerCases = !storeServer || unfit !== undefined;

/** What a server case runs on: a store of {@link LeaseDb}'s tables that wrote {@link FILE}. */
interface LeftTimeout {
	readonly db: LeaseDb;
	/** The store's client: its one connection holds the left value. */
	readonly client: SQL;
	readonly storage: SqlSessionStorage;
	/** Each connection the store reserved, in order. */
	readonly reservations: readonly Reservation[];
	/** Lock {@link FILE}'s session row for `ms` in a transaction of the admin URL; resolves once it is locked. */
	lockRow(ms: number): Promise<{ ended: Promise<void> }>;
}

/**
 * Run `check` on a store whose login's default `transaction_timeout` in its
 * database is `loginDefault` and whose one connection holds `left`, set with
 * `SET` as another client of a pool leaves it. It takes the server the file
 * read when it loaded, and throws that read's error when no server answered.
 */
async function withLeftTimeout(
	loginDefault: string,
	left: string,
	check: (setup: LeftTimeout) => Promise<void>,
): Promise<void> {
	if (!storeServer) throw new Error("set OMP_TEST_SQL_POSTGRES_URL");
	if ("failed" in storeServer) throw storeServer.failed;
	const { target } = storeServer.read;
	const storeUrl = STORE_URL ?? "";
	await using db = await openLeaseDb("postgres", storeUrl);
	// The admin URL's login, else the store's own: a login may alter its own defaults.
	const admin = new SQL(ADMIN_URL ?? storeUrl, { max: 2 });
	let client: SQL | undefined;
	let storage: SqlSessionStorage | undefined;
	const held: Array<Promise<void>> = [];
	try {
		await admin.unsafe(`ALTER ROLE ${target} SET transaction_timeout = '${loginDefault}'`);
		// One connection, opened after that, so the store reserves the one this client leaves its setting on.
		client = new SQL(storeUrl, { max: 1 });
		const [fresh] = (await client.unsafe("SHOW transaction_timeout")) as Array<Record<string, unknown>>;
		expect(fresh?.transaction_timeout).toBe(loginDefault);
		await client.unsafe(`SET transaction_timeout = '${left}'`);
		const counted = countingReservations(client);
		storage = await SqlSessionStorage.create({ client: counted.client, table: db.table, leaseTable: db.leaseTable });
		await storage.writeText(FILE, HEADER);
		await check({
			db,
			client,
			storage,
			reservations: counted.reservations,
			async lockRow(ms) {
				const locked = Promise.withResolvers<void>();
				const ended = admin.transaction(async transaction => {
					// The admin URL may log in as the store's login, whose default this case sets: none ends this lock.
					await transaction.unsafe("SET LOCAL transaction_timeout = 0");
					await transaction.unsafe(`SELECT path FROM "public".${db.table} WHERE path = $1 FOR UPDATE`, [FILE]);
					locked.resolve();
					// A real wait: the server's transaction timer runs on the server's clock.
					await Bun.sleep(ms);
				});
				held.push(ended);
				ended.catch((err: unknown) => locked.reject(err));
				await locked.promise;
				return { ended };
			},
		});
	} finally {
		// The login's default stays on a shared server until this reset; every later step runs whatever it does.
		try {
			await admin.unsafe(`ALTER ROLE ${target} RESET transaction_timeout`);
		} finally {
			for (const lock of held) await lock.catch(() => undefined);
			await storage?.drain().catch(() => undefined);
			await client?.close();
			await admin.close();
		}
	}
}

describe("on a PostgreSQL server", () => {
	it.skipIf(skipServerCases)(
		"transaction_timeout: a left value shorter than a positive default ends no store transaction",
		() =>
			withLeftTimeout("10min", "1s", async ({ db, client, storage, lockRow }) => {
				const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
				const [before] = (await client.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{
					pid: number;
				}>;
				// The session's row, locked by another transaction for 2 s: longer than the 1 s left on the connection.
				const { ended } = await lockRow(2000);
				const content = `${HEADER}{"type":"message","id":"m1"}\n`;
				const started = Date.now();
				// A full write, which waits on the row's lock in its transaction; its error is read below.
				const written = storage.writeText(FILE, content).then(
					() => undefined,
					(err: unknown) => err,
				);
				await ended;
				expect(await written).toBeUndefined();
				expect(Date.now() - started).toBeGreaterThan(1000);
				expect((await db.row(FILE))?.content).toBe(content);
				const [after] = (await client.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid")) as Array<{
					pid: number;
				}>;
				expect(after?.pid).toBe(before?.pid);
				expect(mentions(warn.mock.calls, "25P04")).toBe(false);
			}),
		30_000,
	);

	it.skipIf(skipServerCases)(
		"transaction_timeout: a left value longer than a positive default leaves the default to end a store transaction",
		() =>
			withLeftTimeout("1s", "10min", async ({ db, storage, reservations, lockRow }) => {
				const stored = await db.row(FILE);
				// The session's row, locked by another transaction for 3 s: longer than the login's 1 s default.
				const { ended } = await lockRow(3000);
				const from = reservations.length;
				const refused = await rejection(storage.writeText(FILE, `${HEADER}{"type":"message","id":"m1"}\n`));
				await ended;
				expect(refused).toMatchObject({ errno: "25P04" });
				// The server ended the connection: the store closed it and ran nothing again, since whether a write
				// the server ended committed is unknown.
				expect(reservations.slice(from)).toEqual([{ releases: 0, closes: 1 }]);
				expect(await db.row(FILE)).toEqual(stored);
			}),
		30_000,
	);

	it.skipIf(skipServerCases)(
		"transaction_timeout: a login default a stopped run left is reset when the file loads",
		async () => {
			if (!storeServer || "failed" in storeServer) throw new Error("the store's server was not read");
			const { target } = storeServer.read;
			const storeUrl = STORE_URL ?? "";
			const admin = new SQL(ADMIN_URL ?? storeUrl, { max: 1 });
			const probe = new SQL(storeUrl, { max: 1 });
			/** `transaction_timeout` on a connection of the store's login opened now. */
			const shown = async (): Promise<unknown> => {
				const fresh = new SQL(storeUrl, { max: 1 });
				try {
					const [row] = (await fresh.unsafe("SHOW transaction_timeout")) as Array<Record<string, unknown>>;
					return row?.transaction_timeout;
				} finally {
					await fresh.close();
				}
			};
			try {
				// The server's own value, which its configuration or a database or role-wide default may set.
				const before = await shown();
				// What a run stopped between a case's ALTER ROLE … SET and its RESET leaves.
				await admin.unsafe(`ALTER ROLE ${target} SET transaction_timeout = '1s'`);
				expect(await shown()).toBe("1s");
				expect(await resetLeftoverLoginDefault(probe, target)).toBe("1s");
				expect(await resetLeftoverLoginDefault(probe, target)).toBeUndefined();
				expect(await shown()).toBe(before);
			} finally {
				await admin.unsafe(`ALTER ROLE ${target} RESET transaction_timeout`).catch(() => undefined);
				await probe.close();
				await admin.close();
			}
		},
		30_000,
	);
});
