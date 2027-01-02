/**
 * `SqlSessionStorage` session claims at the storage level: who may claim a
 * session, the database fence on every content write, the heartbeat that
 * keeps a claim and the self-fence that pauses writes when it cannot be
 * confirmed. PostgreSQL and MySQL claim with a lease row in the lease table;
 * a SQLite file database with an OS lock the kernel drops when its process
 * dies. Each runs against SQLite always and against PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	isSessionStoreOutage,
	SessionLeaseFenceTimeoutError,
	SessionLeaseLostError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { PG_CONDITIONAL_PARAMETERS, pgOpening } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import {
	postgresWriteIdleCapMs,
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	SESSION_OPEN_CLAIM_WAIT_MS,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	HELD_LEASE,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	type LeaseProcessConfig,
	cliDatabase,
	MYSQL57_URL,
	MYSQL_ROT_URL,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	ROW_GUARD_MS,
	ROW_LEASE_BACKENDS,
	rejection,
	reserveWrapped,
	STILL,
	TcpProxy,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires and a heartbeat
// runs on the database clock and the store's own interval timer, across
// processes, which no fake timer reaches. The timings below keep each wait short.

const ID = "01a1f000-0000-7000-8000-000000000001";
const OTHER_ID = "01a1f000-0000-7000-8000-000000000002";
/** Short timings so a test sees a heartbeat and an expiry in seconds. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/** Aging leaves a full row guard before expiry, so only a heartbeat or explicit aging changes freshness. */
const BEATING = { expiryMs: HELD_LEASE.expiryMs, heartbeatMs: SHORT.heartbeatMs };
const JUST_UNDER = BEATING.expiryMs - ROW_GUARD_MS;
const PAST_EXPIRY = BEATING.expiryMs + 60_000;
/** How far past its wait a claim behind a stalled lock may answer: the lock bound and a little room. */
const LOCK_SLACK_MS = 3500;

/** What a {@link LeaseKeyShape} may need of the PostgreSQL server beyond a table of its own. */
type ShapeNeed = "icu" | "superuser" | "pg18";

/** Why the PostgreSQL server cannot give each {@link ShapeNeed}, or `undefined` for one it can. */
async function shapeSkipReasons(): Promise<Record<ShapeNeed, string | undefined>> {
	const url = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;
	if (!url) {
		const unset = "OMP_TEST_SQL_POSTGRES_URL is not set";
		return { icu: unset, superuser: unset, pg18: unset };
	}
	await using admin = new SQL(url, { max: 1 });
	const icu = await admin.unsafe("SELECT 1 FROM pg_catalog.pg_collation WHERE collprovider = 'i' LIMIT 1");
	const [role] = await admin.unsafe(
		"SELECT rolsuper, pg_catalog.current_setting('server_version_num')::int AS version FROM pg_catalog.pg_roles " +
			"WHERE rolname = current_user",
	);
	return {
		icu: icu.length === 0 ? "the server has no ICU collations" : undefined,
		superuser: role?.rolsuper === true ? undefined : "the test login is not a superuser",
		pg18:
			Number(role?.version) >= 180000
				? undefined
				: "the server is older than PostgreSQL 18, which has no NOT VALID NOT NULL",
	};
}

const SHAPE_SKIP = await shapeSkipReasons();

/** The names a {@link LeaseKeyShape} builds its statements from. */
interface ShapeNames {
	/** The fixture's lease table, unqualified. */
	table: string;
	/** The fixture's session table, unqualified: the other tables' names are it and a suffix. */
	session: string;
	/** The index the case makes. */
	index: string;
	/** A case-insensitive collation; a name with a space, so the refusal must name it whole, as an identifier. */
	collation: string;
	/** The lease table's primary key constraint, quoted. */
	key: string;
}

/** A statement of a {@link LeaseKeyShape}, or one that must fail with the SQLSTATE `fails`. */
type ShapeStep = string | { sql: string; fails: string };

/** A PostgreSQL lease table shape the store refuses at start-up (PG_LEASE_KEY_SHAPE), and the control it differs from. */
interface LeaseKeyShape {
	what: string;
	control: string;
	/** Which of the store's tables the shape is on, for the case's name: the lease table when unset. */
	on?: string;
	/** Open the store with `createTable` on, which a shape that table creation would hide needs. */
	createTable?: true;
	needs?: ShapeNeed;
	/** The statements that make the shape on the store's own table. */
	make: (names: ShapeNames) => ShapeStep[];
	/** The statements that turn it into the control. */
	fix: (names: ShapeNames) => ShapeStep[];
	/** The statements that remove what the case made beside the table, run whether or not it passed. */
	cleanup?: (names: ShapeNames) => string[];
	/** What the refusal says of it. */
	named: (names: ShapeNames) => RegExp;
}

/** `text` as a pattern of itself. */
function literally(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A refusal's words around the names of an index and then a class, each of which the server may qualify with its
 * schema off the store's search_path.
 */
function aboutIndex(before: string, index: string, after = "", object?: string, rest = ""): RegExp {
	const named = object === undefined ? "" : `(?:\\S+\\.)?${literally(object)}${literally(rest)}`;
	return new RegExp(`${literally(before)}(?:\\S+\\.)?${literally(index)}${literally(after)}${named}`);
}

const UNIQUE_KEY = " keyed on other than the column session_id alone";
const UNIQUE_STATE = " that is not valid and ready";
const KEY_CLASS = " that compares session_id by operator class ";
const CASE_INSENSITIVE = "(provider = icu, locale = 'und-u-ks-level2', deterministic = false)";
const LEASE_KEY_SHAPES: readonly LeaseKeyShape[] = [
	{
		what: "a unique index with a key column other than session_id",
		control: "that column only INCLUDEd",
		make: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id, heartbeat_at)`],
		fix: n => [
			`DROP INDEX ${n.index}`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id) INCLUDE (heartbeat_at)`,
		],
		named: n => aboutIndex("unique index ", n.index, UNIQUE_KEY),
	},
	{
		what: "a unique index on holder",
		control: "holder only INCLUDEd in one on session_id",
		make: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (holder)`],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id) INCLUDE (holder)`],
		named: n => aboutIndex("unique index ", n.index, UNIQUE_KEY),
	},
	{
		what: "a partial unique index on session_id",
		control: "it without its predicate",
		make: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id) WHERE holder <> ''`],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id)`],
		named: n => aboutIndex("unique index ", n.index, UNIQUE_KEY),
	},
	{
		// Round 3 of the review: ON CONFLICT infers no invalid index, so a table whose only index on session_id is this
		// one started, then failed every claim with 42P10.
		what: "a unique index on session_id that a failed CREATE INDEX CONCURRENTLY left invalid",
		control: "it rebuilt by REINDEX",
		make: n => [
			`ALTER TABLE ${n.table} DROP CONSTRAINT ${n.key}`,
			`INSERT INTO ${n.table} VALUES ('same', 'a', 'h', 1, 1, 1), ('same', 'b', 'h', 2, 2, 2)`,
			{ sql: `CREATE UNIQUE INDEX CONCURRENTLY ${n.index} ON ${n.table} (session_id)`, fails: "23505" },
			`DELETE FROM ${n.table}`,
		],
		fix: n => [`REINDEX INDEX ${n.index}`],
		named: n => aboutIndex("unique index ", n.index, UNIQUE_STATE),
	},
	{
		// A concurrent build that fails after it marked the index ready, in its validation, leaves this state; no
		// statement makes it on demand, so the case writes it into the catalog, which needs a superuser.
		what: "a unique index on session_id that is ready but not valid, beside the primary key",
		control: "it rebuilt by REINDEX",
		needs: "superuser",
		make: n => [
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id)`,
			`UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = '${n.index}'::pg_catalog.regclass`,
		],
		fix: n => [`REINDEX INDEX ${n.index}`],
		named: n => aboutIndex("unique index ", n.index, UNIQUE_STATE),
	},
	{
		what: "a deferrable unique constraint on session_id",
		control: "it not deferrable",
		make: n => [`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} UNIQUE (session_id) DEFERRABLE`],
		fix: n => [
			`ALTER TABLE ${n.table} DROP CONSTRAINT ${n.index}`,
			`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} UNIQUE (session_id)`,
		],
		named: n => aboutIndex("deferrable unique index ", n.index),
	},
	{
		what: "an exclusion constraint on session_id",
		control: "a unique constraint in its place",
		make: n => [`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} EXCLUDE USING btree (session_id WITH =)`],
		fix: n => [
			`ALTER TABLE ${n.table} DROP CONSTRAINT ${n.index}`,
			`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} UNIQUE (session_id)`,
		],
		named: n => aboutIndex("index ", n.index, " of an exclusion constraint"),
	},
	{
		what: "a unique index that compares session_id by bpchar_ops, which ignores trailing spaces",
		control: "text_pattern_ops, which compares as text does",
		make: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id bpchar_ops)`],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id text_pattern_ops)`],
		named: n => aboutIndex("unique index ", n.index, KEY_CLASS, "bpchar_ops"),
	},
	{
		// Round 3 of the review: a check of the family's equality operator passed this class, whose family names text's
		// = while its comparison function is bpcharcmp, and a claim under another spelling took the row over.
		what: "a unique index on a class of bpchar input whose family also names text's =",
		control: "varchar_ops",
		needs: "superuser",
		make: n => [
			`CREATE OPERATOR FAMILY ${n.table}_mixed USING btree`,
			`CREATE OPERATOR CLASS ${n.table}_mixed FOR TYPE pg_catalog.bpchar USING btree FAMILY ${n.table}_mixed AS ` +
				"OPERATOR 1 pg_catalog.< (pg_catalog.bpchar, pg_catalog.bpchar), " +
				"OPERATOR 2 pg_catalog.<= (pg_catalog.bpchar, pg_catalog.bpchar), " +
				"OPERATOR 3 pg_catalog.= (pg_catalog.bpchar, pg_catalog.bpchar), " +
				"OPERATOR 4 pg_catalog.>= (pg_catalog.bpchar, pg_catalog.bpchar), " +
				"OPERATOR 5 pg_catalog.> (pg_catalog.bpchar, pg_catalog.bpchar), " +
				"FUNCTION 1 pg_catalog.bpcharcmp(pg_catalog.bpchar, pg_catalog.bpchar)",
			`ALTER OPERATOR FAMILY ${n.table}_mixed USING btree ADD OPERATOR 3 pg_catalog.= (pg_catalog.text, pg_catalog.text)`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id COLLATE "C" ${n.table}_mixed)`,
		],
		fix: n => [
			`DROP INDEX ${n.index}`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id COLLATE "C" varchar_ops)`,
		],
		cleanup: n => [`DROP OPERATOR FAMILY IF EXISTS ${n.table}_mixed USING btree CASCADE`],
		named: n => aboutIndex("unique index ", n.index, KEY_CLASS, `${n.table}_mixed`),
	},
	{
		what: "a unique index on session_id in a nondeterministic collation of the index's own",
		control: 'the index in "C", by varchar_pattern_ops',
		needs: "icu",
		make: n => [
			`CREATE COLLATION ${n.collation} ${CASE_INSENSITIVE}`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id COLLATE ${n.collation})`,
		],
		fix: n => [
			`DROP INDEX ${n.index}`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id COLLATE "C" varchar_pattern_ops)`,
		],
		cleanup: n => [`DROP COLLATION IF EXISTS ${n.collation} CASCADE`],
		named: n =>
			aboutIndex(
				"unique index ",
				n.index,
				` that compares session_id in the nondeterministic collation ${n.collation}`,
			),
	},
	...(["session_id", "holder"] as const).map((column): LeaseKeyShape => ({
		what: `a column ${column} in a nondeterministic collation`,
		control: 'the column in "C"',
		needs: "icu",
		make: n => [
			`CREATE COLLATION ${n.collation} ${CASE_INSENSITIVE}`,
			`ALTER TABLE ${n.table} ALTER COLUMN ${column} TYPE text COLLATE ${n.collation}`,
		],
		fix: n => [`ALTER TABLE ${n.table} ALTER COLUMN ${column} TYPE text COLLATE "C"`],
		cleanup: n => [`DROP COLLATION IF EXISTS ${n.collation} CASCADE`],
		named: n => new RegExp(literally(`a nondeterministic collation ${n.collation} on column ${column}`)),
	})),
	{
		what: "a column holder of type varchar",
		control: "it text",
		make: n => [`ALTER TABLE ${n.table} ALTER COLUMN holder TYPE varchar`],
		fix: n => [`ALTER TABLE ${n.table} ALTER COLUMN holder TYPE text`],
		named: () => new RegExp(literally("column holder of type character varying, not text")),
	},
	// A null host or pid also gives a refused claim the wrong holder to name.
	...(["holder", "host", "pid", "acquired_at", "heartbeat_at"] as const).map((column): LeaseKeyShape => ({
		what: `a column ${column} without NOT NULL`,
		control: "it NOT NULL",
		make: n => [`ALTER TABLE ${n.table} ALTER COLUMN ${column} DROP NOT NULL`],
		fix: n => [`ALTER TABLE ${n.table} ALTER COLUMN ${column} SET NOT NULL`],
		named: () => new RegExp(literally(`column ${column} without a validated NOT NULL`)),
	})),
	{
		// PostgreSQL 18 sets attnotnull for a NOT NULL constraint added NOT VALID, which leaves the rows already there
		// unchecked: the review stored a null heartbeat_at under one, and no other holder could take the row over.
		what: "a NOT NULL constraint on heartbeat_at added NOT VALID",
		control: "it validated",
		needs: "pg18",
		make: n => [
			`ALTER TABLE ${n.table} ALTER COLUMN heartbeat_at DROP NOT NULL`,
			`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} NOT NULL heartbeat_at NOT VALID`,
		],
		fix: n => [`ALTER TABLE ${n.table} VALIDATE CONSTRAINT ${n.index}`],
		named: () => new RegExp(literally("column heartbeat_at without a validated NOT NULL")),
	},
	{
		what: "a column session_id without NOT NULL, under a unique constraint",
		control: "it NOT NULL",
		make: n => [
			`ALTER TABLE ${n.table} DROP CONSTRAINT ${n.key}`,
			`ALTER TABLE ${n.table} ADD CONSTRAINT ${n.index} UNIQUE (session_id)`,
			`ALTER TABLE ${n.table} ALTER COLUMN session_id DROP NOT NULL`,
		],
		fix: n => [`ALTER TABLE ${n.table} ALTER COLUMN session_id SET NOT NULL`],
		named: () => new RegExp(literally("column session_id without a validated NOT NULL")),
	},
	{
		// Round 4 of the review: an index with session_id 32 times refused every claim and write of a 128-character id
		// (54000, an index row over B-tree's 2,704 bytes); one copy of each column keeps an index row inside it.
		what: "an index that names session_id twice",
		control: "one on session_id and holder",
		make: n => [`CREATE INDEX ${n.index} ON ${n.table} (session_id, session_id)`],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE INDEX ${n.index} ON ${n.table} (session_id, holder)`],
		named: n => aboutIndex("index ", n.index, " that names column session_id more than once"),
	},
	{
		// Round 5 of the review: this index, by a built-in class, failed every claim (XX000: a bloom filter of 35,944
		// bytes, over the 8 KiB page); no built-in B-tree class takes such a parameter.
		what: "a BRIN index on pid by int8_bloom_ops with 30000 distinct values a range",
		control: "a B-tree index on pid",
		make: n => [
			`CREATE INDEX ${n.index} ON ${n.table} USING brin (pid int8_bloom_ops (n_distinct_per_range = 30000))`,
		],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE INDEX ${n.index} ON ${n.table} (pid)`],
		named: n => aboutIndex("index ", n.index, " by access method brin, not btree"),
	},
	{
		what: "an index on holder by an operator class that is not built in",
		control: "the index by text_pattern_ops",
		needs: "superuser",
		make: n => [
			`CREATE OPERATOR CLASS ${n.table}_ops FOR TYPE pg_catalog.text USING btree AS ` +
				"OPERATOR 1 pg_catalog.< (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 2 pg_catalog.<= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 3 pg_catalog.= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 4 pg_catalog.>= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 5 pg_catalog.> (pg_catalog.text, pg_catalog.text), " +
				"FUNCTION 1 pg_catalog.bttextcmp(pg_catalog.text, pg_catalog.text)",
			`CREATE INDEX ${n.index} ON ${n.table} (holder ${n.table}_ops)`,
		],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE INDEX ${n.index} ON ${n.table} (holder text_pattern_ops)`],
		cleanup: n => [`DROP OPERATOR FAMILY IF EXISTS ${n.table}_ops USING btree CASCADE`],
		named: n => aboutIndex("index ", n.index, " on operator class ", `${n.table}_ops`, ", which is not built in"),
	},
	{
		what: "the table stored by an access method other than heap",
		control: "it moved back to heap",
		needs: "superuser",
		make: n => [
			`CREATE ACCESS METHOD ${n.table}_am TYPE TABLE HANDLER pg_catalog.heap_tableam_handler`,
			`ALTER TABLE ${n.table} SET ACCESS METHOD ${n.table}_am`,
		],
		fix: n => [`ALTER TABLE ${n.table} SET ACCESS METHOD heap`],
		cleanup: n => [`DROP ACCESS METHOD IF EXISTS ${n.table}_am CASCADE`],
		named: n => new RegExp(literally(`table access method ${n.table}_am, not heap`)),
	},
	{
		what: "no unique index on session_id alone",
		control: "one that also INCLUDEs holder",
		make: n => [`ALTER TABLE ${n.table} DROP CONSTRAINT ${n.key}`],
		fix: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.table} (session_id) INCLUDE (holder)`],
		named: () => new RegExp(literally("no unique index on session_id alone")),
	},
	// The outside check of the allow-list: a column whose name an object's prototype has passed a check of the declared
	// columns by `in`, and a claim then failed for the column it leaves out (23502, as NOT NULL here).
	...(["constructor", "__proto__"] as const).map((column): LeaseKeyShape => ({
		what: `a column named ${column}, as an object's prototype has a key`,
		control: "the column dropped",
		make: n => [`ALTER TABLE ${n.table} ADD COLUMN ${column} text NOT NULL`],
		fix: n => [`ALTER TABLE ${n.table} DROP COLUMN ${column}`],
		named: () => new RegExp(literally(`column ${column}, which the store does not declare`)),
	})),
	...(
		[
			["the lease table", (n: ShapeNames) => n.table],
			["the parts table", (n: ShapeNames) => `${n.session}_parts`],
		] as const
	).map(([on, table]): LeaseKeyShape => ({
		what: "UNLOGGED storage, whose rows a crash loses",
		control: "it LOGGED",
		on,
		make: n => [`ALTER TABLE ${table(n)} SET UNLOGGED`],
		fix: n => [`ALTER TABLE ${table(n)} SET LOGGED`],
		named: n => new RegExp(`${literally(table(n))} has .*${literally("unlogged storage, not permanent")}`),
	})),
	{
		what: "an access method other than heap",
		control: "it moved back to heap",
		on: "the blob table",
		needs: "superuser",
		make: n => [
			`CREATE ACCESS METHOD ${n.session}_am TYPE TABLE HANDLER pg_catalog.heap_tableam_handler`,
			`ALTER TABLE ${n.session}_blobs SET ACCESS METHOD ${n.session}_am`,
		],
		fix: n => [`ALTER TABLE ${n.session}_blobs SET ACCESS METHOD heap`],
		cleanup: n => [`DROP ACCESS METHOD IF EXISTS ${n.session}_am CASCADE`],
		named: n => new RegExp(literally(`table access method ${n.session}_am, not heap`)),
	},
	{
		// The outside check of the allow-list: a table with no column skipped the whole check, and the first insert
		// into it failed. Table creation leaves a table that is there, so the case opens with it on.
		what: "no column",
		control: "the table the store makes",
		on: "the parts table",
		createTable: true,
		make: n => [`DROP TABLE ${n.session}_parts`, `CREATE TABLE ${n.session}_parts ()`],
		fix: n => [`DROP TABLE ${n.session}_parts`],
		named: n => new RegExp(`${literally(`${n.session}_parts`)} has no column path, no column start_offset`),
	},
	{
		what: "the column path in a nondeterministic collation",
		control: "the column in the database's default",
		on: "the session table",
		needs: "icu",
		make: n => [
			`CREATE COLLATION ${n.collation} ${CASE_INSENSITIVE}`,
			`ALTER TABLE ${n.session} ALTER COLUMN path TYPE text COLLATE ${n.collation}`,
		],
		fix: n => [`ALTER TABLE ${n.session} ALTER COLUMN path TYPE text COLLATE "default"`],
		cleanup: n => [`DROP COLLATION IF EXISTS ${n.collation} CASCADE`],
		named: n => new RegExp(literally(`a nondeterministic collation ${n.collation} on column path`)),
	},
	{
		// ON CONFLICT (path) infers a unique index in any collation, so this one would find two paths that differ in
		// case to be one row, and a write of one would update the other.
		what: "a unique index that compares path in a nondeterministic collation",
		control: 'the index in "C"',
		on: "the session table",
		needs: "icu",
		make: n => [
			`CREATE COLLATION ${n.collation} ${CASE_INSENSITIVE}`,
			`CREATE UNIQUE INDEX ${n.index} ON ${n.session} (path COLLATE ${n.collation})`,
		],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE UNIQUE INDEX ${n.index} ON ${n.session} (path COLLATE "C")`],
		cleanup: n => [`DROP COLLATION IF EXISTS ${n.collation} CASCADE`],
		named: n =>
			aboutIndex("index ", n.index, ` that compares a key in the nondeterministic collation ${n.collation}`),
	},
	{
		// The outside check of the allow-list: two implicit collations other than the default that differ refuse
		// the store's comparison of the parts' path with the session's (42P22). PostgreSQL combines the default with
		// one other, and the store compares the parts' and the references' paths only with the session's, which the
		// control shows the check allows.
		what: 'the column path in "C" in the parts table and in "POSIX" in the session table',
		control: 'path in "C" in the parts table, "POSIX" in the reference table and the default in the session table',
		on: "the store's tables",
		make: n => [
			`ALTER TABLE ${n.session}_parts ALTER COLUMN path TYPE text COLLATE "C"`,
			`ALTER TABLE ${n.session} ALTER COLUMN path TYPE text COLLATE "POSIX"`,
		],
		fix: n => [
			`ALTER TABLE ${n.session} ALTER COLUMN path TYPE text COLLATE "default"`,
			`ALTER TABLE ${n.session}_refs ALTER COLUMN path TYPE text COLLATE "POSIX"`,
		],
		named: n =>
			new RegExp(
				`column path of table \\S*${literally(`${n.session}_parts`)} in collation "C" and of table ` +
					`\\S*${literally(n.session)} in collation "POSIX", which the store compares`,
			),
	},
	{
		// The review's seventh round: ON CONFLICT (path) infers a unique index whatever its class, and bpchar_ops
		// ignores trailing spaces, so a write of a path that differs from another only in those stored nothing.
		what: "a unique index that compares path by bpchar_ops",
		control: "the index by text_ops",
		on: "the session table",
		make: n => [`CREATE UNIQUE INDEX ${n.index} ON ${n.session} (path pg_catalog.bpchar_ops)`],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE UNIQUE INDEX ${n.index} ON ${n.session} (path pg_catalog.text_ops)`],
		named: n =>
			aboutIndex("unique index ", n.index, " that compares path by operator class pg_catalog.bpchar_ops, not by"),
	},
	{
		what: "an index on path by an operator class that is not built in",
		control: "the index by text_pattern_ops",
		on: "the reference table",
		needs: "superuser",
		make: n => [
			`CREATE OPERATOR CLASS ${n.table}_ops FOR TYPE pg_catalog.text USING btree AS ` +
				"OPERATOR 1 pg_catalog.< (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 2 pg_catalog.<= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 3 pg_catalog.= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 4 pg_catalog.>= (pg_catalog.text, pg_catalog.text), " +
				"OPERATOR 5 pg_catalog.> (pg_catalog.text, pg_catalog.text), " +
				"FUNCTION 1 pg_catalog.bttextcmp(pg_catalog.text, pg_catalog.text)",
			`CREATE INDEX ${n.index} ON ${n.session}_refs (path ${n.table}_ops)`,
		],
		fix: n => [`DROP INDEX ${n.index}`, `CREATE INDEX ${n.index} ON ${n.session}_refs (path text_pattern_ops)`],
		cleanup: n => [`DROP OPERATOR FAMILY IF EXISTS ${n.table}_ops USING btree CASCADE`],
		named: n => aboutIndex("index ", n.index, " on operator class ", `${n.table}_ops`, ", which is not built in"),
	},
];

/**
 * Run `steps` on the fixture's own client, then open a store on its tables, with `createTable` off unless asked:
 * `started`, or why it refused.
 */
async function startsAfter(db: LeaseDb, steps: readonly ShapeStep[], createTable = false): Promise<string> {
	for (const step of steps) {
		if (typeof step === "string") {
			await db.sql(step);
			continue;
		}
		const error = await rejection(db.sql(step.sql));
		const state = typeof error === "object" && error !== null && "errno" in error ? error.errno : undefined;
		if (state !== step.fails) throw new Error(`${step.sql}: expected SQLSTATE ${step.fails}, got ${String(error)}`);
	}
	return db.open({ createTable }).then(
		async store => {
			await store.drain();
			return "started";
		},
		(err: unknown) => String(err),
	);
}

/**
 * Session {@link ID} claimed by a store whose next write stalls inside its
 * transaction, right after its fence locked the lease row, until
 * `holdMs` passed or `finish()` runs; with `stale`, the lease was aged past
 * its expiry first, so the holder looks dead to the database clock.
 */
async function stallHolderInsideAWrite(
	db: LeaseDb,
	options: { stale: boolean; holdMs: number },
): Promise<{ inside(): boolean; finish(): Promise<void> }> {
	let gate: GatedClient | undefined;
	const fence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `);
	const holder = await db.open({
		lease: STILL,
		wrap: client => {
			gate = gatedClient(client, fence);
			return gate.client;
		},
	});
	if (!gate) throw new Error("the holder's client was not gated");
	const file = sessionFile(db);
	const release = await holder.acquireSessionClaim?.(ID, file);
	await holder.writeText(file, transcript(ID, "before"));
	await holder.drain();
	if (options.stale) await db.ageLease(ID, STILL.expiryMs + 60_000);
	gate.close();
	const started = performance.now();
	const written = holder.writeText(file, transcript(ID, "in flight")).catch((err: unknown) => err);
	await gate.paused();
	const timer = setTimeout(() => gate?.open(), options.holdMs);
	return {
		inside: () => performance.now() - started < options.holdMs,
		async finish() {
			clearTimeout(timer);
			gate?.open();
			await written;
			release?.();
			await holder.drain().catch(() => undefined);
		},
	};
}

function sessionFile(db: LeaseDb, id = ID): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** A store client whose holder lookup waits at a gate (see {@link pausedLookup}). */
interface PausedLookup {
	readonly client: SqlSessionStorageClient;
	/** Resolves once the lookup waits at the gate. */
	readonly reached: Promise<void>;
	/** Let the lookup go. */
	go(): void;
}

/**
 * `client`, whose first read of the holder of a lease in `leaseTable` (an acquire's holder lookup, on any engine and
 * in any of its forms) waits before it is sent until `go()` runs.
 */
function pausedLookup(client: SqlSessionStorageClient, leaseTable: string): PausedLookup {
	const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let held = false;
	const hold = async (query: string): Promise<void> => {
		if (held || !lookup.test(query)) return;
		held = true;
		reached.resolve();
		await gate.promise;
	};
	const gated = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hold(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: async (query, values) => {
				await hold(query);
				return client.unsafe(query, values);
			},
			transaction: callback => client.transaction(transaction => callback(gated(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, gated),
		},
		reached: reached.promise,
		go: () => gate.resolve(),
	};
}

/** A store client of a one-connection pool whose connection another holder takes (see {@link poolTakenAfterRefusal}). */
interface PoolTakenAfterRefusal {
	readonly client: SqlSessionStorageClient;
	/** When each holder lookup was sent, on the `performance.now()` clock. */
	readonly lookups: number[];
	/** Resolves with the server's id of the pool's connection once the other holder has it. */
	readonly taken: Promise<number>;
	/** Give the pool's connection back. */
	free(): void;
}

/**
 * `client`, a pool of one connection: as the store's first claim ends (on MySQL its transaction, which read the
 * lease row; on PostgreSQL its reserved connection, which sent the claim's advisory lock, going back), another
 * holder asks the pool for its connection at once, ahead of anything the store asks for next, and keeps it until
 * `free()`. A claim refused by a fresh lease ends that way, so the acquire's holder lookup that follows waits for
 * that connection, on any engine and in any of its forms.
 */
function poolTakenAfterRefusal(
	client: SqlSessionStorageClient,
	leaseTable: string,
	adapter: string,
): PoolTakenAfterRefusal {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("UNKNOWN: the store's client has no reserve(), so the row cannot hold its pool");
	const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const claimRead = new RegExp(`SELECT holder, CASE WHEN .* FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id`);
	const lookups: number[] = [];
	const taken = Promise.withResolvers<number>();
	const freed = Promise.withResolvers<void>();
	let took = false;
	const take = async (): Promise<void> => {
		if (took) return;
		took = true;
		const connection = await reserve();
		try {
			const [row] = (await connection.unsafe(
				adapter === "postgres" ? "SELECT pg_catalog.pg_backend_pid() AS id" : "SELECT CONNECTION_ID() AS id",
			)) as Array<{ id: unknown }>;
			taken.resolve(Number(row?.id));
			await freed.promise;
		} finally {
			await connection.release();
		}
	};
	const seen = (executor: SqlSessionStorageTransaction, claimed: () => void): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (lookup.test(query)) lookups.push(performance.now());
			if (claimRead.test(query) || query.includes("pg_try_advisory_xact_lock(")) claimed();
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => seen(client, () => undefined).unsafe(query, values),
			async transaction(callback) {
				let claim = false;
				await client.transaction(transaction =>
					callback(
						seen(transaction, () => {
							claim = true;
						}),
					),
				);
				if (claim) void take().catch(taken.reject);
			},
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await reserve();
				let claim = false;
				return {
					unsafe: seen(connection, () => {
						claim = true;
					}).unsafe,
					close: () => connection.close(),
					async release() {
						await connection.release();
						if (claim) void take().catch(taken.reject);
					},
				};
			},
		},
		lookups,
		taken: taken.promise,
		free: () => freed.resolve(),
	};
}

function processConfig(db: LeaseDb, lease = STILL): LeaseProcessConfig {
	return { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease, durable: db.durable };
}

/**
 * `client`, which answers the store's own fence statement with a held row
 * while `forging()` holds, as if that write's fence were gone: a write that
 * then lands proves its fence, not an earlier check, is what refuses it. On
 * PostgreSQL an append sends its fence in its first round trip, one simple
 * query with its opening, which answers one result per statement: the
 * query runs, and the fence's result is forged.
 */
function forgingFence(
	client: SqlSessionStorageClient,
	leaseTable: string,
	forging: () => boolean,
): SqlSessionStorageClient {
	const fence = new RegExp(`^SELECT holder FROM (?:"[^"]+"\\.)?${leaseTable} WHERE session_id = .* AND holder = `);
	const forged = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (!forging()) return executor.unsafe(query, values);
			if (fence.test(query)) return [{ holder: "forged" }];
			const statements = values === undefined ? query.split("; ") : [];
			if (!statements.some(statement => fence.test(statement))) return executor.unsafe(query, values);
			const results = await executor.unsafe(query, values);
			return statements.map((statement, index) => (fence.test(statement) ? [{ holder: "forged" }] : results[index]));
		},
	});
	return {
		options: client.options,
		unsafe: forged(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(forged(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, forged),
	};
}

/** One backend write method, run on the claimed path `file`; `other` is the unclaimed path a rename uses. */
interface FencedWrite {
	name: string;
	/** Whether `other` must hold a session first (a rename onto the claimed path). */
	otherSession?: true;
	/** The path the refusal names, when it is not `file` (a write under the session's artifacts directory). */
	refused?(file: string): string;
	run(storage: SqlSessionStorage, file: string, other: string): Promise<unknown>;
}

const FENCED_WRITES: readonly FencedWrite[] = [
	{
		name: "append",
		async run(storage, file) {
			const writer = storage.openWriter(file);
			try {
				await writer.append('{"type":"late"}\n');
			} finally {
				await writer.close().catch(() => undefined);
			}
		},
	},
	{ name: "writeFull", run: (storage, file) => storage.writeText(file, "replaced\n") },
	{
		name: "truncate",
		async run(storage, file) {
			const writer = storage.openWriter(file, { flags: "w" });
			try {
				await writer.flush();
			} finally {
				await writer.close().catch(() => undefined);
			}
		},
	},
	{
		name: "updateSessionTitle",
		run: (storage, file) =>
			storage.updateSessionTitle(file, { title: "renamed", source: "user", updatedAt: "2026-11-17" }),
	},
	{ name: "remove", run: (storage, file) => storage.unlink(file) },
	{ name: "move (source)", run: (storage, file, other) => storage.rename(file, other) },
	{ name: "move (destination)", otherSession: true, run: (storage, file, other) => storage.rename(other, file) },
	{
		name: "a marker write (the draft-only marker in the session's artifacts directory)",
		refused: markerOf,
		run: (storage, file) => storage.writeText(markerOf(file), ""),
	},
];

/** The draft-only session marker `SessionManager` writes under `file`'s artifacts directory. */
function markerOf(file: string): string {
	return path.join(file.slice(0, -".jsonl".length), ".draft-only-session");
}

/** The stored rows a fenced write may change: the session, the other session a rename uses, and the marker. */
async function watchedRows(db: LeaseDb, file: string, other: string) {
	return [await db.row(file), await db.row(other), await db.row(markerOf(file))];
}

/**
 * A transcript of session {@link ID} past 16 MiB, each later line padded with
 * `fill`: a staged full write of it stores more than 16 parts of 1 MiB, so it
 * takes more than one staging batch (16 parts per transaction).
 */
function stagedLines(fill: string): string[] {
	const pad = fill.repeat(1024 * 1024);
	return [
		transcript(ID, "staged"),
		...Array.from(
			{ length: 18 },
			(_, n) =>
				`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp: "2026-11-17T00:00:00.000Z", data: pad })}\n`,
		),
	];
}

/** The staging paths that hold parts (`<path>#staging-…`): a staged full write's parts not yet swapped in. */
async function stagingPaths(db: LeaseDb): Promise<string[]> {
	const rows = await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts`);
	return rows.map(row => String(row.path)).filter(stored => stored.includes("#staging-"));
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage session claims (${adapter})`, () => {
		it("claims only when asked to, and never on an in-memory SQLite database", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const claiming = await db.open();
			expect([typeof claiming.claimSession, typeof claiming.acquireSessionClaim]).toEqual(["function", "function"]);
			// An SDK caller's store, which passes no `claims`, claims nothing, as before.
			const plain = await db.open({ claims: false });
			expect([plain.claimSession, plain.acquireSessionClaim, plain.sessionClaimLost]).toEqual([
				undefined,
				undefined,
				undefined,
			]);
			if (adapter === "sqlite") {
				const client = new SQL("sqlite::memory:");
				try {
					const memory = await SqlSessionStorage.create({ client, claims: true });
					expect([memory.claimSession, memory.acquireSessionClaim]).toEqual([undefined, undefined]);
				} finally {
					await client.end();
				}
			}
		});

		it(
			"refuses a session another process holds, and gives it up when released",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const file = sessionFile(db);
				await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
				expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);

				expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
				await other.run({ op: "release", sessionId: ID });
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				release?.();
			},
			ROW_GUARD_MS,
		);

		it("does not claim a session at a path that now holds another session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await storage.writeText(file, transcript(OTHER_ID, "another session moved here"));

			expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
			const release = await storage.acquireSessionClaim?.(OTHER_ID, file);
			expect(release).toBeFunction();
			release?.();
		});

		it(
			"counts the claims of one store: the session stays held until the last release",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const file = sessionFile(db);
				await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
				const first = await storage.acquireSessionClaim?.(ID, file);
				const second = await storage.acquireSessionClaim?.(ID, file);
				expect([first, second].map(release => typeof release)).toEqual(["function", "function"]);

				first?.();
				await storage.drain();
				expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(false);
				second?.();
				await storage.drain();
				if (adapter !== "sqlite") expect(await db.leases(ID)).toEqual([]);
				expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
			},
			ROW_GUARD_MS,
		);

		it(
			"refuses a claim while the holder lives, and after it is killed only once its lease expired",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "", { durable: true });
				// MySQL autocommit heartbeats can finish after the client dies. Its server connections must end before
				// aging. PostgreSQL's UPDATE precedes its COMMIT, so aging waits for that transaction and applies last.
				const proxy = adapter === "mysql" ? TcpProxy.for(url ?? "") : undefined;
				try {
					const storage = await db.open({ lease: BEATING });
					const file = sessionFile(db);
					const config = processConfig(db, BEATING);
					const holder = await LeaseProcess.start(
						proxy ? { ...config, dsn: proxy.urlFor(url ?? "") } : config,
						db.dir.join("home"),
					);
					await using _holder = holder;
					expect((await holder.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
					if (adapter !== "sqlite") {
						await db.ageLease(ID, JUST_UNDER);
						await until(async () => ((await db.leases(ID))[0]?.ageMs ?? JUST_UNDER) < JUST_UNDER, ROW_GUARD_MS, {
							what: "the live holder's heartbeat to renew its lease row",
						});
					}
					expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
					// Port matching proves connection closure only when the route preserves the proxy's client ports.
					if (proxy) expect(await db.connectedPorts(proxy.upstreamPorts())).not.toEqual([]);

					await holder.kill();
					if (adapter === "sqlite") {
						// The kernel dropped the dead holder's lock.
						const release = await storage.acquireSessionClaim?.(ID, file);
						expect(release).toBeFunction();
						release?.();
						return;
					}
					if (proxy) {
						let connected = proxy.upstreamPorts();
						await until(async () => (connected = await db.connectedPorts(connected)).length === 0, ROW_GUARD_MS, {
							what: "the server to end the dead holder's connections",
						});
					}
					await db.ageLease(ID, JUST_UNDER);
					const [aged] = await db.leases(ID);
					expect({ pid: aged?.pid, justUnder: (aged?.ageMs ?? 0) >= JUST_UNDER }).toEqual({
						pid: holder.pid,
						justUnder: true,
					});
					expect(await storage.acquireSessionClaim?.(ID, file)).toBeNull();
					await db.ageLease(ID, PAST_EXPIRY - JUST_UNDER);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					expect((await db.leases(ID))[0]?.pid).toBe(process.pid);
					release?.();
				} finally {
					proxy?.stop();
				}
			},
			ROW_GUARD_MS,
		);

		it("lets the holder's staged full write land, and refuses one once another process holds the session, changing and staging nothing", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "before"));

			// The holder's own staged write, of more than one staging batch, lands whole.
			const held = stagedLines("h");
			await storage.writeLinesAtomic(file, held, { expectedSize: storage.statSync(file).size });
			const landed = await db.row(file);
			const [parts] = await db.sql(`SELECT count(*) AS n FROM ${db.table}_parts WHERE path = @1`, [file]);
			expect({
				landed: landed?.content === held.join(""),
				moreThanOneBatch: Number(parts?.n) > 16,
				staging: await stagingPaths(db),
			}).toEqual({ landed: true, moreThanOneBatch: true, staging: [] });
			if (adapter === "sqlite") {
				// A live process's OS lock keeps every other process from taking the session.
				release?.();
				return;
			}

			// The holder looks dead to the database clock, and another process takes the session over.
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			await using other = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
			expect((await other.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
			const before = await db.row(file);
			expect(storage.sessionClaimLost?.(ID)).toBe(false);

			const refused = await rejection(
				storage.writeLinesAtomic(file, stagedLines("r"), { expectedSize: storage.statSync(file).size }),
			);
			expect(refused).toBeInstanceOf(SessionLeaseLostError);
			expect(refused).toMatchObject({ path: file, sessionId: ID });
			// The stored row and parts read back byte for byte as before. No staging part is left: the
			// delete of a failed write's own staging parts is fenced too, and refused under a lost lease,
			// so a staging part here would mean a staging batch landed before the fence refused.
			expect({
				lost: storage.sessionClaimLost?.(ID),
				unchanged: Bun.deepEquals(await db.row(file), before),
				staging: await stagingPaths(db),
			}).toEqual({ lost: true, unchanged: true, staging: [] });
			release?.();
		}, 120_000);

		it.skipIf(adapter !== "sqlite")(
			"refuses a claim through another spelling of the database file while another process holds the session",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				await using holder = await LeaseProcess.start(processConfig(db), db.dir.join("home"));
				expect((await holder.run({ op: "claim", sessionId: ID, path: file })).held).toBe(true);
				const alias = db.dir.join("alias.db");
				fs.symlinkSync(db.dir.join("sessions.db"), alias);
				const throughAlias = await db.open({ dsn: `sqlite://${alias}` });

				expect(await throughAlias.acquireSessionClaim?.(ID, file)).toBeNull();
			},
			ROW_GUARD_MS,
		);

		it.skipIf(adapter !== "sqlite")(
			"lets two stores of one process that reach one new database through two spellings take turns",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// A database file that does not exist yet, opened first through a symlink to it.
				const target = db.dir.join("fresh.db");
				const alias = db.dir.join("fresh-alias.db");
				fs.symlinkSync(target, alias);
				const transactions: Array<"begin" | "commit"> = [];
				const observeWrites = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
					options: client.options,
					async unsafe(query, values) {
						if (query === "BEGIN IMMEDIATE") transactions.push("begin");
						const result = await client.unsafe(query, values);
						if (query === "COMMIT") transactions.push("commit");
						return result;
					},
					transaction: callback => client.transaction(callback),
					end: () => client.end?.() ?? Promise.resolve(),
				});
				const throughAlias = await db.open({ dsn: `sqlite://${alias}`, claims: false, wrap: observeWrites });
				const direct = await db.open({ dsn: `sqlite://${target}`, claims: false, wrap: observeWrites });

				const writes: Promise<void>[] = [];
				for (let n = 0; n < 8; n++) {
					writes.push(throughAlias.writeText(db.dir.join(`alias-${n}.jsonl`), transcript(ID, `alias ${n}`)));
					writes.push(direct.writeText(db.dir.join(`direct-${n}.jsonl`), transcript(OTHER_ID, `direct ${n}`)));
				}
				const outcomes = await Promise.allSettled(writes);

				expect(outcomes.filter(outcome => outcome.status === "rejected")).toEqual([]);
				expect(transactions).toEqual(writes.flatMap(() => ["begin", "commit"]));
			},
			60_000,
		);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage lease rows (${adapter})`, () => {
		for (const write of FENCED_WRITES) {
			for (const forged of [false, true]) {
				it(
					forged
						? `lets ${write.name} land when only its own fence's answer is forged: its fence is what refuses it`
						: `refuses ${write.name} at its own fence once another holder took the session over, changing nothing`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						let forging = false;
						const storage = await db.open({
							lease: STILL,
							wrap: client => forgingFence(client, db.leaseTable, () => forging),
						});
						const file = sessionFile(db);
						const other = sessionFile(db, OTHER_ID);
						const release = await storage.acquireSessionClaim?.(ID, file);
						expect(release).toBeFunction();
						await storage.writeText(file, transcript(ID, "owner"));
						if (write.otherSession) await storage.writeText(other, transcript(OTHER_ID, "unclaimed"));
						await storage.drain();
						// The session changes hands behind this store's back: it still believes it holds it,
						// so this write, not an earlier one, is the first to meet the loss.
						await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
						const before = await watchedRows(db, file, other);
						expect(storage.sessionClaimLost?.(ID)).toBe(false);

						forging = forged;
						const outcome = await write.run(storage, file, other).then(
							() => undefined,
							(err: unknown) => err,
						);
						forging = false;
						const after = await watchedRows(db, file, other);
						if (forged) {
							expect({ outcome, changed: !Bun.deepEquals(after, before) }).toEqual({
								outcome: undefined,
								changed: true,
							});
						} else {
							expect(outcome).toBeInstanceOf(SessionLeaseLostError);
							expect(outcome).toMatchObject({ path: write.refused?.(file) ?? file, sessionId: ID });
							expect({ lost: storage.sessionClaimLost?.(ID), unchanged: Bun.deepEquals(after, before) }).toEqual(
								{
									lost: true,
									unchanged: true,
								},
							);
						}
						release?.();
					},
				);
			}
		}

		/**
		 * Hold the write before any fence lock so the taker can commit before the
		 * fence reads the new holder. The margin covers two store start-ups and
		 * fixture cleanup on a loaded test host.
		 */
		const TAKEOVER_MID_WRITE_TIMEOUT_MS = 16_000;
		for (const write of FENCED_WRITES) {
			it(
				`refuses ${write.name} when a takeover commits while the write is open, before its fence, and changes nothing`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					let gate: GatedClient | undefined;
					// The held fence locks the row with this read. A PostgreSQL append sends it in
					// the opening's simple query, so the gate stops that entire round trip. A PostgreSQL
					// write over two sessions takes both sessions' locks first, in one statement before
					// the reads, so the gate stops before that statement: the write holds no lock yet.
					const fence = new RegExp(
						`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = ` +
							"|^SELECT CASE WHEN l\\.shared THEN pg_catalog\\.pg_advisory_xact_lock_shared\\(",
					);
					const owner = await db.open({
						lease: STILL,
						wrap: client => {
							gate = gatedClient(client, fence, "before");
							return gate.client;
						},
					});
					if (!gate) throw new Error("expected a gated client");
					const file = sessionFile(db);
					const other = sessionFile(db, OTHER_ID);
					const release = await owner.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await owner.writeText(file, transcript(ID, "owner"));
					if (write.otherSession) await owner.writeText(other, transcript(OTHER_ID, "unclaimed"));
					await owner.drain();
					await db.ageLease(ID, STILL.expiryMs + 60_000);
					const before = await watchedRows(db, file, other);

					// The write's transaction is open and has not reached its fence.
					gate.close();
					const outcome = write.run(owner, file, other).then(
						() => undefined,
						(err: unknown) => err,
					);
					await gate.paused();
					// Another holder takes the session over, and commits, while the write waits.
					const taker = await db.open({ lease: STILL });
					const releaseTaker = await taker.acquireSessionClaim?.(ID, file);
					expect(releaseTaker).toBeFunction();
					gate.open();

					expect(await outcome).toBeInstanceOf(SessionLeaseLostError);
					expect(Bun.deepEquals(await watchedRows(db, file, other), before)).toBe(true);
					release?.();
					releaseTaker?.();
				},
				TAKEOVER_MID_WRITE_TIMEOUT_MS,
			);

			it(`makes a takeover wait for ${write.name} once its fence ran, so the new holder sees it`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				// On PostgreSQL an append's fence goes in its first round trip, with its opening.
				const fence = new RegExp(
					`(?:^|; )SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `,
				);
				const owner = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, fence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				const file = sessionFile(db);
				const other = sessionFile(db, OTHER_ID);
				const release = await owner.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await owner.writeText(file, transcript(ID, "owner"));
				if (write.otherSession) await owner.writeText(other, transcript(OTHER_ID, "unclaimed"));
				await owner.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);

				// The write checked its lease and holds its transaction open.
				gate.close();
				const written = write.run(owner, file, other).then(
					() => undefined,
					(err: unknown) => err,
				);
				await gate.paused();
				const taker = await db.open({ lease: STILL });
				let settled = false;
				const takeover = (taker.acquireSessionClaim?.(ID, file) ?? Promise.resolve(null)).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const takenBeforeCommit = settled;
				gate.open();
				const outcome = await written;
				const releaseTaker = await takeover;

				expect({ takenBeforeCommit, outcome, taken: typeof releaseTaker }).toEqual({
					takenBeforeCommit: false,
					outcome: undefined,
					taken: "function",
				});
				release?.();
				releaseTaker?.();
			}, 30_000);
		}

		it(
			"makes a takeover wait for a fenced write in flight, so the new holder sees that write",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				const fence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = `);
				const owner = await db.open({
					lease: HELD_LEASE,
					wrap: client => {
						gate = gatedClient(client, fence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				const file = sessionFile(db);
				const release = await owner.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await owner.writeText(file, transcript(ID, "before"));
				await db.ageLease(ID, HELD_LEASE.expiryMs + 60_000);
				await using next = await LeaseProcess.start(processConfig(db, HELD_LEASE), db.dir.join("home"));

				// The owner's write has checked its lease and holds its transaction open.
				gate.close();
				const written = owner.writeText(file, `${transcript(ID, "before")}{"type":"from-owner"}\n`);
				await gate.paused();
				let settled = false;
				// Without a wait of its own the claim gives up 5 s behind the write, and only this process opens the gate.
				const takeover = next
					.run({ op: "claim", sessionId: ID, path: file, read: true, waitMs: ROW_GUARD_MS })
					.finally(() => {
						settled = true;
					});
				await Bun.sleep(1500);
				const takenBeforeCommit = settled;
				gate.open();
				await written;

				const taken = await takeover;
				expect({
					takenBeforeCommit,
					held: taken.held,
					sawOwnersWrite: taken.content?.includes("from-owner"),
				}).toEqual({
					takenBeforeCommit: false,
					held: true,
					sawOwnersWrite: true,
				});
				release?.();
			},
			ROW_GUARD_MS,
		);

		it("ends a claim's validity at its heartbeat's send time plus the self-fence, however late the answer", async () => {
			// A beat's validity lasts the self-fence, expiry - heartbeat, from the moment the store reads its clock
			// to send the beat. The row holds back every beat's answer after a reference beat's. A write a lapse
			// poll before the reference's validity ends must go out at once (on PostgreSQL the store may then refuse
			// it, as it must once a slow database answers its lease check past that end). A write a poll after it
			// must wait its whole bound, one expiry, and no more: it asks for no lapse poll at or past that bound,
			// and goes to the database in the turn its last poll wakes. The first held beat's answer goes back once
			// the validity of its own send has ended; once the store has taken it (that beat's transaction ended
			// cleanly and its next beat began), a third write on a claim it renewed must still wait its bound. So
			// the row fails a fence more than a poll shorter or longer than the self-fence, a wait past its bound,
			// and a validity counted from the answer. Real timers: the subject is the store's clock against its own
			// bounds.
			const lease = { expiryMs: 4000, heartbeatMs: 1000 };
			const validityMs = lease.expiryMs - lease.heartbeatMs;
			/** The store's lapse poll (`LAPSE_POLL_MS`): a write that waits for a lapsed claim looks again this often. */
			const pollMs = 50;
			/** How many cases the row sets up before it gives up on its own schedule (see `missed`). */
			const cases = 2;
			const sleepUntil = async (at: number): Promise<void> => {
				while (performance.now() < at) await Bun.sleep(at - performance.now());
			};
			/** A lapse poll: when the store asked for it, when it woke, and when the event loop next came round. */
			type Poll = { askedAt: number; wokeAt?: number; turnEndedAt?: number };
			/**
			 * A write under watch: when the row started it, when the event loop next came round after that (the
			 * store starts the write's bound and checks its claim in the promise jobs that run before it), the lapse
			 * polls it asked for before it first asked the client for the database, and when it did; when the row gave
			 * the store the answer of its lease check (`FOR SHARE`); and, for a confirmation of its claim (PostgreSQL)
			 * that was answered, when the store asked for it (it read its clock to send it just before) and when the row
			 * gave it the answer.
			 */
			type Probe = {
				startedAt: number;
				loopAt?: number;
				enteredAt?: number;
				first?: string;
				polls: Poll[];
				checkedAt?: number;
				confirmSentAt?: number;
				confirmedAt?: number;
			};
			const probes = new AsyncLocalStorage<Probe>();
			// A watched write's lapse polls are the store's own timers, seen as the write asks for them.
			const sleep = Bun.sleep;
			const pollSpy = spyOn(Bun, "sleep").mockImplementation((ms: number | Date) => {
				const probe = probes.getStore();
				if (!probe || probe.enteredAt !== undefined || ms !== pollMs) return sleep(ms);
				const poll: Poll = { askedAt: performance.now() };
				probe.polls.push(poll);
				return sleep(ms).then(() => {
					poll.wokeAt = performance.now();
					setImmediate(() => {
						poll.turnEndedAt = performance.now();
					});
				});
			});
			/**
			 * One periodic beat: when it asked for its connection (PostgreSQL) or sent its update (MySQL, MariaDB);
			 * whether an attempt failed just before it, so that it may be that beat run again, which keeps its first
			 * attempt's send time; the claims it renewed, counted once the packet that renewed them ended cleanly; how
			 * many rows of the holder its PostgreSQL query skipped, for a second update in the same beat; when its
			 * statement had run and when the row gave the store its answer; and when its last packet ended cleanly (on
			 * PostgreSQL its connection went back after a COMMIT, on MySQL and MariaDB its readback was answered), or
			 * whether one failed. From a clean end the store counts the beat's validity in the promise jobs that follow,
			 * with no I/O between them: `countedAt` is when the event loop next came round.
			 */
			type Round = {
				startedAt: number;
				afterFailure: boolean;
				renewed: Set<unknown>;
				skipped: number;
				ranAt?: number;
				answeredAt?: number;
				endedAt?: number;
				countedAt?: number;
				failed?: boolean;
				ended: Promise<boolean>;
				end: (clean: boolean) => void;
			};
			/** The beat packets a PostgreSQL connection carried, counted once it goes back. */
			type Carried = { packets: { round: Round; rows: unknown; main: boolean }[]; failed: boolean };
			const r = (ms: number | undefined) => (ms === undefined ? undefined : Math.round(ms * 10) / 10);

			const runCase = async (caseNo: number) => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				const heldBy = new RegExp(`SELECT session_id FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE holder = `);
				const leaseCheck = new RegExp(
					`SELECT holder FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = [^;]* FOR SHARE`,
				);
				// A beat's packets. On PostgreSQL its one query, which also commits, locks the rows it refreshes `SKIP
				// LOCKED`; the rows a write held get a second query of their own in the same beat, without `SKIP
				// LOCKED`, which the beat awaits before it counts any validity. A claim's confirmation is its own
				// update, with no `COMMIT` in its query. On MySQL and MariaDB a beat is its update, then its read of
				// the rows it holds. One beat ends before the next begins.
				const pgBeat = (query: string) => heartbeat.test(query) && /\bCOMMIT\b/.test(query);
				const opens = (query: string) =>
					adapter === "postgres" ? pgBeat(query) && /\bSKIP LOCKED\b/.test(query) : heartbeat.test(query);
				const finishes = (query: string) =>
					adapter === "postgres" ? pgBeat(query) && !/\bSKIP LOCKED\b/.test(query) : heldBy.test(query);
				const ids = (rows: unknown): unknown[] =>
					Array.isArray(rows) ? rows.map(row => (row as { session_id?: unknown }).session_id) : [];
				const renewsBoth = (round: Round) => round.renewed.has(ID) && round.renewed.has(OTHER_ID);
				const rounds: Round[] = [];
				/** When each beat began, its attempts that failed included. */
				const beatStarts: number[] = [];
				let onBeat: ((at: number) => void) | undefined;
				let lastFailed = false;
				/** When the row starts to look for the round it judges from: after its own first writes. */
				let seekingFrom = Number.POSITIVE_INFINITY;
				/** The round the claims' validity is judged from. */
				const reference = Promise.withResolvers<Round>();
				/** From the reference's end on, the store gets each beat's answer only when the row lets it. */
				let holding = false;
				let firstHeld: Round | undefined;
				const heldFirst = Promise.withResolvers<Round>();
				const releaseFirst = Promise.withResolvers<void>();
				const releaseRest = Promise.withResolvers<void>();
				// On PostgreSQL every transaction of the store waits for a connection at the pool's gate, which holds one
				// back only while every connection of the pool is reserved. When none has been since the row began to
				// look for its reference, a request for a connection is made when the row sees it.
				let reserved = 0;
				let poolFilled = false;
				const newRound = (startedAt: number): Round => {
					const { promise, resolve } = Promise.withResolvers<boolean>();
					return {
						startedAt,
						afterFailure: lastFailed,
						renewed: new Set(),
						skipped: 0,
						ended: promise,
						end: resolve,
					};
				};
				/**
				 * The round's last packet ended, cleanly or not. The reference is the first round since the row's writes
				 * that renewed both claims and ended cleanly, with no failed attempt just before it and no wait at the
				 * gate, in time for the early write.
				 */
				const end = (round: Round, clean: boolean) => {
					if (round.endedAt !== undefined || round.failed) return;
					round.end(clean);
					if (!clean) {
						round.failed = true;
						return;
					}
					round.endedAt = performance.now();
					setImmediate(() => {
						round.countedAt = performance.now();
					});
					if (holding || round.startedAt < seekingFrom || !renewsBoth(round) || round.afterFailure || poolFilled)
						return;
					if (round.endedAt >= round.startedAt + validityMs - pollMs) return;
					holding = true;
					reference.resolve(round);
				};
				/** A PostgreSQL connection went back: the claims its packets renewed count only after a clean COMMIT. */
				const settle = (carried: Carried) => {
					for (const { round, rows, main } of carried.packets.splice(0)) {
						if (carried.failed) {
							end(round, false);
							continue;
						}
						for (const id of ids(rows)) round.renewed.add(id);
						if (!main || round.skipped === 0) end(round, true);
					}
				};
				const enter = () => {
					const probe = probes.getStore();
					if (probe && probe.enteredAt === undefined) probe.enteredAt = performance.now();
				};
				const watch = (
					executor: SqlSessionStorageTransaction,
					reservedAt?: number,
					carried?: Carried,
				): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const calledAt = performance.now();
						if (reservedAt === undefined) enter();
						const probe = probes.getStore();
						if (probe && probe.first === undefined) probe.first = query.slice(0, 80);
						if (carried && /^\s*ROLLBACK\b/i.test(query)) carried.failed = true;
						const startedAt = reservedAt ?? calledAt;
						const round = opens(query) ? newRound(startedAt) : undefined;
						if (round) {
							beatStarts.push(startedAt);
							onBeat?.(startedAt);
						}
						// The beat whose second update (PostgreSQL) or readback (MySQL, MariaDB) this is.
						const last = finishes(query) ? rounds.at(-1) : undefined;
						const open = last && last.endedAt === undefined && !last.failed ? last : undefined;
						const beat = round ?? open;
						const packet =
							carried && beat ? { round: beat, rows: undefined as unknown, main: beat === round } : undefined;
						if (packet) carried?.packets.push(packet);
						const result = await executor.unsafe(query, values).catch((err: unknown) => {
							// A failed attempt can run again within its beat; a failed readback or second update ends it.
							if (round) lastFailed = true;
							if (carried) carried.failed = true;
							else if (open) end(open, false);
							throw err;
						});
						if (round) {
							lastFailed = false;
							round.ranAt = performance.now();
							rounds.push(round);
						}
						if (packet && carried) {
							// PostgreSQL: the rows the update renewed, the rows of the holder, and the COMMIT's answer.
							const answers = result as unknown as { command?: string }[];
							packet.rows = answers.at(-3);
							const renewed = new Set(ids(answers.at(-3)));
							if (round) round.skipped = ids(answers.at(-2)).filter(id => !renewed.has(id)).length;
							if (answers.at(-1)?.command === "ROLLBACK") carried.failed = true;
						}
						// The statement has run, and on PostgreSQL committed; only its answer waits.
						if (round && holding) {
							if (firstHeld === undefined) {
								firstHeld = round;
								heldFirst.resolve(round);
								await releaseFirst.promise;
							} else await releaseRest.promise;
						}
						if (round) round.answeredAt = performance.now();
						if (open && !carried) {
							// MySQL, MariaDB: the readback is the beat's last answer.
							for (const id of ids(result)) open.renewed.add(id);
							end(open, true);
						}
						if (probe && leaseCheck.test(query)) probe.checkedAt = performance.now();
						// A claim's confirmation: its update, with no COMMIT in its query.
						if (probe && heartbeat.test(query) && !/\bCOMMIT\b/.test(query)) {
							probe.confirmSentAt = calledAt;
							probe.confirmedAt = performance.now();
						}
						return result;
					},
				});
				const storage = await db.open({
					lease,
					// On this form the held beat and each of the row's three writes keep a connection reserved while the row
					// holds the beat's answer, so the store gets one connection for each; on the deployed two the pool fills
					// and the row cannot run its schedule.
					poolMax: 4,
					wrap: client => {
						const slotsOf =
							typeof client.options.max === "number" ? client.options.max : Number.POSITIVE_INFINITY;
						const reserve = client.reserve?.bind(client);
						return {
							options: client.options,
							unsafe: watch(client).unsafe,
							transaction: callback => {
								enter();
								return client.transaction(transaction => callback(watch(transaction, performance.now())));
							},
							end: () => client.end?.() ?? Promise.resolve(),
							...(reserve && {
								async reserve() {
									enter();
									const reservedAt = performance.now();
									if (++reserved >= slotsOf && performance.now() >= seekingFrom) poolFilled = true;
									const connection = await reserve().catch((err: unknown) => {
										reserved--;
										throw err;
									});
									let given = false;
									const giveBack = () => {
										if (!given) reserved--;
										given = true;
									};
									const carried: Carried = { packets: [], failed: false };
									return {
										unsafe: watch(connection, reservedAt, carried).unsafe,
										release: async () => {
											try {
												await connection.release();
											} catch (err) {
												carried.failed = true;
												throw err;
											} finally {
												giveBack();
												settle(carried);
											}
										},
										close: async () => {
											carried.failed = true;
											try {
												await connection.close();
											} finally {
												giveBack();
												settle(carried);
											}
										},
									};
								},
							}),
						};
					},
				});
				const first = sessionFile(db);
				const second = sessionFile(db, OTHER_ID);
				const releases = [
					await storage.acquireSessionClaim?.(ID, first),
					await storage.acquireSessionClaim?.(OTHER_ID, second),
				];
				const probe = (): Probe => ({ startedAt: performance.now(), polls: [] });
				/** Start a watched write, and note when the event loop next comes round. */
				const start = (watched: Probe, write: () => Promise<void>) => {
					const done = probes.run(watched, write).then(
						() => undefined,
						(err: unknown) => err,
					);
					setImmediate(() => {
						watched.loopAt = performance.now();
					});
					return done;
				};
				/** When the first beat after `after` began, or undefined if none did by `by`. */
				const beatAfter = (after: number, by: number): Promise<number | undefined> => {
					const { promise, resolve } = Promise.withResolvers<number | undefined>();
					const seen = beatStarts.find(at => at > after);
					if (seen !== undefined) resolve(seen);
					onBeat = at => {
						if (at > after) resolve(at);
					};
					void sleepUntil(by).then(() => resolve(undefined));
					return promise;
				};
				try {
					await storage.writeText(first, transcript(ID, "one"));
					await storage.writeText(second, transcript(OTHER_ID, "two"));
					seekingFrom = performance.now();
					const ref = await Promise.race([reference.promise, Bun.sleep(lease.expiryMs).then(() => undefined)]);
					if (!ref)
						return {
							missed: ["no beat renewed both claims and ended cleanly within its self-fence, in an expiry"],
						};

					// A poll before the reference's validity ends, a write goes out at once.
					await sleepUntil(ref.startedAt + validityMs - pollMs);
					const early = probe();
					const earlyDone = start(early, () => storage.writeText(first, transcript(ID, "early")));
					// A poll after it, well before the expiry from the same send, a write waits its bound.
					await sleepUntil(ref.startedAt + validityMs + pollMs);
					const late = probe();
					const lateDone = start(late, () => storage.writeText(second, transcript(OTHER_ID, "late")));
					// The first held beat's answer goes to the store once the validity of that beat's own send has ended.
					// Once the store has taken it, a write on a claim it renewed must still wait its bound: a validity
					// counted from the answer would let it go.
					const heldRound = await Promise.race([heldFirst.promise, lateDone.then(() => undefined)]);
					const takenBy = ref.startedAt + 2 * lease.expiryMs + lease.heartbeatMs;
					let releasedAt: number | undefined;
					let heldEnded: boolean | undefined;
					let takenAt: number | undefined;
					let third: Probe | undefined;
					let thirdDone: Promise<unknown> = Promise.resolve();
					if (heldRound) {
						await sleepUntil(heldRound.startedAt + validityMs);
						releasedAt = performance.now();
						releaseFirst.resolve();
						// The store has taken the answer once that beat's transaction ended cleanly and its next beat began.
						heldEnded = await Promise.race([heldRound.ended, sleepUntil(takenBy).then(() => undefined)]);
						if (heldEnded) takenAt = await beatAfter(heldRound.endedAt ?? takenBy, takenBy);
						// On the early write's path once that write has returned, the third write waits behind no other. A
						// confirmation of the early write's claim (PostgreSQL, a claim once lapsed) gave it a validity of its
						// own, from the store's send, which came just before the row saw it asked for: the third write starts
						// once that has ended too.
						await earlyDone;
						if (takenAt !== undefined) {
							await sleepUntil((early.confirmSentAt ?? Number.NEGATIVE_INFINITY) + validityMs);
							third = probe();
							thirdDone = start(third, () => storage.writeText(first, transcript(ID, "third")));
							// Every later answer stays held until both writes have run, or their bounds and a beat have passed.
							await Promise.race([
								Promise.all([lateDone, thirdDone]),
								sleepUntil(third.startedAt + lease.expiryMs + lease.heartbeatMs),
							]);
						}
					}
					releaseFirst.resolve();
					releaseRest.resolve();
					const lateError = await lateDone;
					const thirdError = await thirdDone;
					const earlyError = await earlyDone;
					// On PostgreSQL the store refuses a write whose lease check was answered after its claim's validity ended,
					// a refusal the session sends again: the early write goes out at the end of the validity, and a slow
					// database can answer its check past it. That refusal is the store's to give once due (see `missed`); any
					// other fails the row.
					const earlyRefused =
						earlyError instanceof SessionLeaseFenceTimeoutError &&
						earlyError.cause instanceof Error &&
						earlyError.cause.message === "the claim lapsed before its lease check was answered";
					if (earlyError && !earlyRefused) throw earlyError;
					if (lateError) throw lateError;
					if (thirdError) throw thirdError;
					const rel = (ms: number | undefined) => r(ms === undefined ? undefined : ms - ref.startedAt);
					const loopOf = (watched: Probe) =>
						Math.max(watched.startedAt, watched.loopAt ?? Number.POSITIVE_INFINITY);
					const entered = (watched: Probe | undefined) => watched?.enteredAt ?? Number.NEGATIVE_INFINITY;
					const lastPoll = late.polls.at(-1);
					// The store starts the late write's bound no later than its first lapse poll, and than the loop turn after
					// the row started it.
					const lateBoundFrom = Math.min(loopOf(late), late.polls[0]?.askedAt ?? Number.POSITIVE_INFINITY);
					// The third write checked its claim when it asked for its first lapse poll, or, had it none, before it
					// went to the database.
					const thirdChecked = third && (third.polls[0]?.askedAt ?? third.enteredAt);
					// The early write's claim was valid until the reference's validity ended, or, once the write confirmed it,
					// the confirmation's, whichever ends later.
					const earlyValidUntil =
						Math.max(ref.startedAt, early.confirmSentAt ?? Number.NEGATIVE_INFINITY) + validityMs;
					const named = (id: unknown) => (id === ID ? "first" : id === OTHER_ID ? "second" : id);
					// What the row's own schedule missed: a write that reached the store past its window or while the pool
					// was full, a reference or held beat the store was not seen to have counted, a held beat that did not
					// renew the third write's claim, or a third write that checked its claim after any validity counted from
					// the held answer would have ended.
					const missed = [
						loopOf(early) >= ref.startedAt + validityMs
							? `the early write started at ${rel(early.startedAt)} ms, its loop came round at ${rel(early.loopAt)} ms`
							: "",
						ref.countedAt === undefined || ref.countedAt >= early.startedAt
							? `the store had counted the reference's validity by ${rel(ref.countedAt)} ms, not before the early write`
							: "",
						loopOf(late) >= ref.startedAt + validityMs + 2 * pollMs
							? `the late write started at ${rel(late.startedAt)} ms, its loop came round at ${rel(late.loopAt)} ms`
							: "",
						poolFilled ? "every connection of the pool was reserved at once after the row's first writes" : "",
						heldRound === undefined ? "no beat was held before the late write ended" : "",
						heldRound && heldEnded !== true
							? `the held beat's transaction ${heldEnded === false ? "failed" : "had not ended"} by ${rel(takenBy)} ms`
							: "",
						heldEnded && takenAt === undefined ? "no beat began after the held one in time" : "",
						heldRound && heldEnded && !heldRound.renewed.has(ID)
							? `the held beat renewed ${JSON.stringify([...heldRound.renewed].map(named))}, not the third write's claim`
							: "",
						third &&
						heldRound?.endedAt !== undefined &&
						(thirdChecked ?? Number.POSITIVE_INFINITY) >= heldRound.endedAt + validityMs
							? `the third write checked its claim at ${rel(thirdChecked)} ms, past a validity from the held answer`
							: "",
						// The early write's refusal is due only once its lease check was answered after its claim's validity
						// ended. The store's sends precede the row's records of them, so one answered before that end as the
						// row saw it cannot be judged either way.
						earlyRefused && (early.checkedAt ?? Number.NEGATIVE_INFINITY) < earlyValidUntil
							? `the store refused the early write, its lease check answered at ${rel(early.checkedAt)} ms, its claim valid until ${rel(earlyValidUntil)} ms`
							: "",
					].filter(Boolean);
					console.log(
						JSON.stringify({
							row: "selffence",
							adapter,
							case: caseNo,
							reference: {
								started: 0,
								ran: rel(ref.ranAt),
								answered: rel(ref.answeredAt),
								ended: rel(ref.endedAt),
								counted: rel(ref.countedAt),
							},
							early: {
								started: rel(early.startedAt),
								loop: rel(early.loopAt),
								entered: rel(early.enteredAt),
								checked: rel(early.checkedAt),
								confirmSent: rel(early.confirmSentAt),
								confirmed: rel(early.confirmedAt),
								refused: earlyRefused,
							},
							late: {
								started: rel(late.startedAt),
								loop: rel(late.loopAt),
								entered: rel(late.enteredAt),
								polls: late.polls.length,
								lastPoll: lastPoll && {
									asked: rel(lastPoll.askedAt),
									woke: rel(lastPoll.wokeAt),
									turn: rel(lastPoll.turnEndedAt),
								},
							},
							held: heldRound && {
								started: rel(heldRound.startedAt),
								afterFailure: heldRound.afterFailure,
								ran: rel(heldRound.ranAt),
								released: rel(releasedAt),
								answered: rel(heldRound.answeredAt),
								skipped: heldRound.skipped,
								ended: heldEnded === false ? "failed" : rel(heldRound.endedAt),
								renewed: [...heldRound.renewed].map(named),
								taken: rel(takenAt),
							},
							third: third && {
								started: rel(third.startedAt),
								loop: rel(third.loopAt),
								checked: rel(thirdChecked),
								entered: rel(third.enteredAt),
								polls: third.polls.length,
							},
							beats: beatStarts.filter(at => at >= seekingFrom).map(rel),
							missed,
						}),
					);
					if (missed.length > 0 || !third) return { missed };
					return {
						missed,
						verdict: {
							// Inside the reference's validity the write went out before that validity ended.
							earlyWentOut: (early.enteredAt ?? Number.POSITIVE_INFINITY) < ref.startedAt + validityMs,
							// Past it, the write waited one expiry from its start: the store's own bound ended the wait.
							lateWaited: entered(late) - late.startedAt >= lease.expiryMs,
							// And no longer: it asked for no lapse poll at or past that bound from the store's start of it, and
							// went to the database in the turn of the event loop its last poll woke in.
							lateWithinBound:
								late.polls.every(poll => poll.askedAt < lateBoundFrom + lease.expiryMs) &&
								entered(late) < (lastPoll?.turnEndedAt ?? Number.POSITIVE_INFINITY),
							// Once the store had taken the held answer, a write on a claim it renewed still waited one expiry.
							thirdWaited: entered(third) - third.startedAt >= lease.expiryMs,
							stored: [(await db.row(first))?.content, (await db.row(second))?.content].map(
								(content, index) => content?.includes(index === 0 ? "third" : "late") ?? false,
							),
						},
					};
				} finally {
					releaseFirst.resolve();
					releaseRest.resolve();
					for (const release of releases) release?.();
				}
			};

			try {
				const missed: string[] = [];
				for (let caseNo = 1; ; caseNo++) {
					const outcome = await runCase(caseNo);
					// The store is judged once, in the first case whose own schedule held; a case is set up again only
					// when the row measured that its own schedule missed.
					if (outcome.verdict) {
						expect(outcome.verdict).toEqual({
							earlyWentOut: true,
							lateWaited: true,
							lateWithinBound: true,
							thirdWaited: true,
							stored: [true, true],
						});
						return;
					}
					missed.push(...outcome.missed);
					if (caseNo >= cases) {
						throw new Error(`UNKNOWN: the row could not run its schedule in any case: ${missed.join("; ")}`);
					}
				}
			} finally {
				pollSpy.mockRestore();
			}
		}, 60_000);

		it("keeps its claim when its own heartbeat's answer is slow: on PostgreSQL the heartbeat committed in its one query before the answer left; on MySQL the heartbeat runs outside a transaction and holds no lock", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const lease = { expiryMs: 20_000, heartbeatMs: 500 };
			const answerDelayMs = 4000;
			let delaying = false;
			const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
			// Each heartbeat reaches the database at once; its answer comes back 4 s later, as on a slow network.
			// On PostgreSQL the heartbeat's one query carries its own COMMIT, so the row lock is gone before the
			// answer leaves the server, and the delay is network-only. On MySQL the heartbeat is two autocommit statements, so the row
			// lock is freed at once and the delay is network-only.
			const slowAnswers = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
				const slow = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const delay = delaying && heartbeat.test(query);
						const result = await executor.unsafe(query, values);
						if (delay) await Bun.sleep(answerDelayMs);
						return result;
					},
				});
				return {
					options: client.options,
					unsafe: slow(client).unsafe,
					transaction: callback => client.transaction(transaction => callback(slow(transaction))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, slow),
				};
			};
			const storage = await db.open({ lease, wrap: slowAnswers });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			delaying = true;
			// A heartbeat is out, its answer still on the way back.
			await Bun.sleep(lease.heartbeatMs * 2);
			const outcome = await storage.writeText(file, transcript(ID, "during the slow answer")).then(
				() => "written",
				(err: unknown) => String(err),
			);
			delaying = false;
			expect({ outcome, lost: storage.sessionClaimLost?.(ID) }).toEqual({ outcome: "written", lost: false });
			expect((await db.row(file))?.content).toBe(transcript(ID, "during the slow answer"));
			release?.();
		}, 30_000);
		it.skipIf(adapter !== "postgres")(
			"holds no lease row lock while its process is stalled: its transaction committed in its one round trip",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 300 };
				let gate: GatedClient | undefined;
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				const storage = await db.open({
					lease,
					wrap: client => {
						gate = gatedClient(client, heartbeat);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated heartbeat client");
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();

				// This pauses the process right after the heartbeat's one query, which carried its own COMMIT, so the
				// lease row's lock is already gone. Real timers: the fence's lock timeout is the behaviour under test.
				gate.close();
				await gate.paused();
				const started = performance.now();
				let outcome: string;
				try {
					outcome = await storage.writeText(file, transcript(ID, "while the heartbeat cannot commit")).then(
						() => "written",
						(error: unknown) => String(error),
					);
				} finally {
					gate.open();
				}
				const elapsedMs = performance.now() - started;

				expect({
					outcome: outcome!,
					finishedInsideFence: elapsedMs < 2000,
					lost: storage.sessionClaimLost?.(ID),
				}).toEqual({ outcome: "written", finishedInsideFence: true, lost: false });
				release?.();
				await storage.drain();
			},
			30_000,
		);
		it.skipIf(adapter !== "postgres")(
			"is not ended for idleness however long its process stalls: the beat lands, the claim is held, and a fenced write lands",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 1000 };
				const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
				let idleEnds = 0;
				let stalls = 0;
				let stalling = false;
				// Each heartbeat's query is followed by a stall far longer than the 500 ms bound the beat used to
				// set for itself. Its transaction is already committed, so the server has nothing to end.
				const trace = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						let result: SqlSessionStorageResult;
						try {
							result = await executor.unsafe(query, values);
						} catch (err) {
							if (typeof err === "object" && err !== null && "errno" in err && err.errno === "25P03") {
								idleEnds++;
							}
							throw err;
						}
						if (stalling && heartbeat.test(query)) {
							stalls++;
							const end = performance.now() + 1500;
							while (performance.now() < end) {}
						}
						return result;
					},
				});
				const storage = await db.open({
					lease,
					wrap: client => ({
						options: client.options,
						unsafe: trace(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(trace(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, trace),
					}),
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const heartbeatAt = async () =>
					Number(
						(await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]))[0]
							?.heartbeat_at,
					);
				const before = await heartbeatAt();

				stalling = true;
				await until(async () => stalls >= 2 && (await heartbeatAt()) > before, lease.heartbeatMs * 10, {
					what: "two stalled beats to land",
				});
				stalling = false;
				await storage.writeText(file, transcript(ID, "after the stalled beats"));

				expect({
					idleEnds,
					lost: storage.sessionClaimLost?.(ID),
					beatLanded: (await heartbeatAt()) > before,
					fencedWriteLanded: (await db.row(file))?.content === transcript(ID, "after the stalled beats"),
				}).toEqual({ idleEnds: 0, lost: false, beatLanded: true, fencedWriteLanded: true });
				release?.();
				await storage.drain();
			},
			ROW_GUARD_MS,
		);
		it.skipIf(adapter !== "postgres")(
			"sends a heartbeat as one message on one connection: the opening, the read-only check, the lock bound, the update, the held read and COMMIT in one simple query",
			async () => {
				const proxy = TcpProxy.for(url ?? "");
				const wire = proxy.recordPostgres();
				try {
					await using db = await openLeaseDb(adapter, proxy.urlFor(url ?? ""));
					// The conditional parameters this server has, read as the store's probe reads them.
					const placeholders = PG_CONDITIONAL_PARAMETERS.map((_name, index) => `@${index + 1}`).join(", ");
					const rows = await db.sql(`SELECT name FROM pg_catalog.pg_settings WHERE name IN (${placeholders})`, [
						...PG_CONDITIONAL_PARAMETERS,
					]);
					const present = new Set(rows.map(row => String(row.name)));
					const heartbeat = new RegExp(
						`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = .* RETURNING session_id`,
					);
					const lease = { expiryMs: 20_000, heartbeatMs: 500 };
					// A recording proxy sees every connection; the deployed two would interleave this beat's
					// statements with another connection's on the wire. Not a case about the pool width.
					const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease, poolMax: 8 });
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					await storage.writeText(file, transcript(ID, "before"));
					await storage.drain();
					const beforeCount = wire.statements.length;
					// Real timer: the heartbeat fires on the store's interval and the wire records the actual protocol.
					await Bun.sleep(lease.heartbeatMs * 2);
					release?.();
					await storage.drain();
					// The heartbeat's whole transaction is one statement message; nothing of it waits for the client.
					const afterSetup = wire.statements.slice(beforeCount);
					const beat = afterSetup.find(s => heartbeat.test(s.sql));
					if (!beat) throw new Error("no heartbeat UPDATE found on the wire");
					const connStmts = afterSetup.filter(s => s.connection === beat.connection);
					expect(connStmts.map(({ protocol }) => protocol)).toEqual(["query"]);
					expect(beat.protocol).toBe("query");
					expect(beat.sql.startsWith(pgOpening("write", present, postgresWriteIdleCapMs(lease)))).toBe(true);
					expect(beat.sql).toContain("; SET LOCAL lock_timeout = 500; ");
					expect(beat.sql).not.toContain("SET LOCAL idle_in_transaction_session_timeout = ");
					expect(beat.sql.endsWith("; COMMIT")).toBe(true);
				} finally {
					proxy.stop();
				}
			},
			30_000,
		);

		// Direct connection only: its premise is a session-level SET on its one connection that the store's later
		// transactions meet, which a transaction pooler does not keep, and the SET would stay on a pooled connection.
		it.skipIf(adapter !== "postgres" || POSTGRES_TRANSACTION_POOLER)(
			"refreshes through a pooled read-only connection without a refused heartbeat statement",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lease = { expiryMs: 20_000, heartbeatMs: 300 };
				// One connection, so the session-level setting below is the one every statement meets.
				const single = new SQL(db.dsn, { max: 1 });
				let refusedStatements = 0;
				const observe = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						try {
							return await executor.unsafe(query, values);
						} catch (error) {
							if (error instanceof Error && "errno" in error && error.errno === "25006") refusedStatements++;
							throw error;
						}
					},
				});
				const observed: SqlSessionStorageClient = {
					options: single.options,
					unsafe: observe(single as unknown as SqlSessionStorageTransaction).unsafe,
					transaction: callback => single.transaction(transaction => callback(observe(transaction))),
					end: () => single.end(),
					...reserveWrapped(single, observe),
				};
				const storage = await db.open({
					lease,
					wrap: client => {
						void client.end?.();
						return observed;
					},
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// As a pooled server connection another client set read-only and never reset.
				await single.unsafe("SET default_transaction_read_only = on");
				await Bun.sleep(lease.heartbeatMs * 5);
				const [refreshed] = await db.leases(ID);
				expect({
					refreshedWithin: (refreshed?.ageMs ?? Number.POSITIVE_INFINITY) < lease.heartbeatMs * 3,
					lost: storage.sessionClaimLost?.(ID),
					refusedStatements,
				}).toEqual({ refreshedWithin: true, lost: false, refusedStatements: 0 });
				release?.();
				await storage.drain();
				await single.end();
			},
			30_000,
		);

		// Direct connection only: its premise is the connection's own start parameter, which a transaction pooler
		// does not pass on.
		it.skipIf(adapter !== "postgres" || POSTGRES_TRANSACTION_POOLER)(
			"keeps the connection's own lock_timeout for the rest of a write after its fence",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// One connection whose own lock_timeout is 1 s, as an SDK caller may set it: a start parameter, the value
				// each store transaction's opening keeps (`SET LOCAL lock_timeout TO DEFAULT`).
				const single = new SQL(db.dsn, { max: 1, connection: { lock_timeout: "1s" } });
				const storage = await db.open({
					lease: STILL,
					wrap: client => {
						void client.end?.();
						return single as unknown as SqlSessionStorageClient;
					},
				});
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				// Another client holds the session's row for 8 s; the write's fence passes, then its update waits.
				const locker = new SQL(db.dsn, { max: 1 });
				const { promise: locked, resolve: lockTaken } = Promise.withResolvers<void>();
				const { promise: unlock, resolve: letGo } = Promise.withResolvers<void>();
				const holding = locker.begin(async transaction => {
					await transaction.unsafe(`SELECT path FROM ${db.table} WHERE path = $1 FOR UPDATE`, [file]);
					lockTaken();
					await unlock;
				});
				await locked;
				const timer = setTimeout(letGo, 8000);
				const started = performance.now();
				const outcome = await storage.writeText(file, transcript(ID, "while the row is locked")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				const elapsedMs = performance.now() - started;
				clearTimeout(timer);
				letGo();
				await holding;
				expect({ outcome, withinTheConnectionsTimeout: elapsedMs < 4000 }).toEqual({
					outcome: expect.stringContaining("lock timeout"),
					withinTheConnectionsTimeout: true,
				});
				release?.();
				await storage.drain().catch(() => undefined);
				await locker.end();
				await single.end();
			},
			30_000,
		);

		it("refuses a write to a session this store holds no claim on while another holder's lease of it is fresh", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: STILL });
			const file = sessionFile(db);
			// A subagent's transcript under the session's artifacts directory falls under its lease too.
			const artifact = path.join(path.dirname(file), path.basename(file, ".jsonl"), "agent-1.jsonl");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "held"));
			await holder.drain();
			const before = await db.row(file);
			const other = await db.open({ lease: STILL });

			const refused = await Promise.all(
				[() => other.writeText(file, transcript(ID, "unclaimed")), () => other.writeText(artifact, "{}\n")].map(
					write => rejection(write()),
				),
			);
			expect(refused.map(err => err instanceof SessionLeaseLostError)).toEqual([true, true]);
			expect([await db.row(file), await db.row(artifact)]).toEqual([before, undefined]);
			release?.();
			await holder.drain();
			// Once the holder let go, the same write lands.
			await other.writeText(file, transcript(ID, "unclaimed"));
			expect((await db.row(file))?.content).toContain("unclaimed");
		});

		it(
			"counts a lease row that is gone as lost, and writes nothing more under it",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: SHORT });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await storage.writeText(file, transcript(ID, "held"));
				await storage.drain();
				const before = await db.row(file);
				// Another holder came, wrote and released: only a release deletes a row.
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
				await until(() => storage.sessionClaimLost?.(ID) === true, ROW_GUARD_MS);

				expect(await rejection(storage.writeText(file, transcript(ID, "after")))).toBeInstanceOf(
					SessionLeaseLostError,
				);
				expect(await db.row(file)).toEqual(before);
				release?.();
			},
			ROW_GUARD_MS,
		);

		it("refuses createTable: false without the lease table when it claims, and needs none when it does not", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await db.open();
			await db.sql(`DROP TABLE ${db.leaseTable}`);
			const client = new SQL(db.dsn);
			try {
				const options = { client, table: db.table, leaseTable: db.leaseTable, createTable: false };
				const error = await rejection(SqlSessionStorage.create({ ...options, claims: true }));
				expect(String(error)).toContain(`no table ${db.leaseTable}`);
				expect(await SqlSessionStorage.create(options)).toBeInstanceOf(SqlSessionStorage);
			} finally {
				await client.end();
			}
		});

		it("gives up a release the database cannot finish within 2 s, and leaves the lease to expire", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await storage.writeText(file, transcript(ID, "owner"));
			await storage.drain();
			const unlock = await db.lockLeaseRow(ID);
			let outcome: { drained: boolean; elapsedMs: number };
			try {
				const started = performance.now();
				release?.();
				const drained = await Promise.race([storage.drain().then(() => true), Bun.sleep(6000).then(() => false)]);
				outcome = { drained, elapsedMs: performance.now() - started };
			} finally {
				await unlock();
			}
			expect({ drained: outcome.drained, withinBound: outcome.elapsedMs < 3000 }).toEqual({
				drained: true,
				withinBound: true,
			});
			// The delete the database could not run was rolled back; the unrefreshed row expires on its own.
			expect((await db.leases(ID)).map(lease => lease.pid)).toEqual([process.pid]);
		}, 30_000);

		it(
			"lets a released row whose delete gave up expire while the store holds another session, so another store claims it",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: BEATING });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				const kept = await storage.acquireSessionClaim?.(OTHER_ID, sessionFile(db, OTHER_ID));
				await storage.writeText(file, transcript(ID, "owner"));
				await storage.drain();
				const unlock = await db.lockLeaseRow(ID);
				try {
					release?.();
					await storage.drain();
					// The store stops waiting shortly after the database's 2 s bound; hold the lock until that delete surely gave up.
					await Bun.sleep(1500);
				} finally {
					await unlock();
				}
				// Renewal of the kept row must precede the claim: a heartbeat that still renewed the released row
				// would make that row fresh too, refusing the claim.
				await db.ageLease(ID, PAST_EXPIRY);
				await db.ageLease(OTHER_ID, JUST_UNDER);
				await until(async () => ((await db.leases(OTHER_ID))[0]?.ageMs ?? JUST_UNDER) < JUST_UNDER, ROW_GUARD_MS, {
					what: "the store's heartbeat to renew the row of the session it kept",
				});
				const next = await db.open({ lease: BEATING });
				const taken = await next.acquireSessionClaim?.(ID, file);
				expect(taken).toBeFunction();
				taken?.();
				kept?.();
			},
			ROW_GUARD_MS,
		);

		for (const stale of [false, true]) {
			it(`refuses an acquire behind a holder stalled inside a write (its lease ${stale ? "stale" : "fresh"}) once the wait ends, never later and never as held`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stalled = await stallHolderInsideAWrite(db, { stale, holdMs: 12_000 });
				try {
					const other = await db.open({ lease: STILL });
					const started = performance.now();
					const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
					const elapsedMs = performance.now() - started;
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < 3000 + LOCK_SLACK_MS,
						holderStillInsideItsWrite: stalled.inside(),
					}).toEqual({ taken: null, withinWait: true, holderStillInsideItsWrite: true });
				} finally {
					await stalled.finish();
				}
			}, 60_000);
		}

		// A claim's lock wait counts from the claim's start, its read of the session's header included, and the acquire
		// waits for that read no longer than its wait. On MySQL and MariaDB the claim started its lock-retry clock again
		// once that read answered, so a read that answered at the end of the wait added the whole wait to the acquire:
		// here 8 s of refused lock reads after a read that took 9 s. With the clock fixed, the acquire still waited for
		// the read (a full pool holds it the same way) and refused only after it answered, 9 s in against an 8 s wait.
		it("refuses an acquire behind a holder stalled inside a write at the end of its wait while its claim's read of the session's header has not answered", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const stalled = await stallHolderInsideAWrite(db, { stale: false, holdMs: 30_000 });
			const waitMs = 8000;
			const header = /SELECT 0 AS kind, 0 AS start_offset/;
			let armed = false;
			let sentAt: number | undefined;
			let answeredAt: number | undefined;
			// The first header read after `armed` answers 9 s late, past the 8 s wait.
			const slow = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					const reading = armed && header.test(query);
					if (reading) {
						armed = false;
						sentAt = performance.now();
					}
					const result = await executor.unsafe(query, values);
					if (reading) {
						// A real wait: the read's answer comes after the acquire's wall-clock deadline.
						await Bun.sleep(waitMs + 1000);
						answeredAt = performance.now();
					}
					return result;
				},
			});
			try {
				const other = await db.open({
					lease: STILL,
					wrap: client => ({
						options: client.options,
						unsafe: slow(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(slow(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, slow),
					}),
				});
				armed = true;
				const started = performance.now();
				const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
				const ended = performance.now();
				if (sentAt === undefined) {
					throw new Error(
						"UNKNOWN: the claim sent no read of the session's header, so this row says nothing about one",
					);
				}
				console.log(
					`acquire whose claim's header read answers ${waitMs + 1000} ms in: refused after ${Math.round(ended - started)} ms, ${answeredAt === undefined ? "before" : "after"} that answer`,
				);
				expect({
					taken: taken ?? null,
					withinWait: ended - started < waitMs + LOCK_SLACK_MS,
					beforeTheReadAnswered: answeredAt === undefined,
					holderStillInsideItsWrite: stalled.inside(),
				}).toEqual({ taken: null, withinWait: true, beforeTheReadAnswered: true, holderStillInsideItsWrite: true });
			} finally {
				await stalled.finish();
			}
		}, 60_000);

		// The holder lookup after a refused claim is part of the acquire's wait. A claim behind a holder stalled inside
		// a write runs out the wait in its lock bound; a lock of the lease table queued behind the holder's (PostgreSQL's
		// ACCESS EXCLUSIVE, MySQL's and MariaDB's LOCK TABLES WRITE) then held the lookup that followed for as long as it
		// stayed queued, past the wait (8,007 ms against 3 s on PostgreSQL). On MySQL it held the claim too: NOWAIT
		// refuses a row lock at once, not a wait for the table's metadata lock (8,026 ms against 3 s, MySQL 8.4).
		for (const queued of [false, true]) {
			it(`refuses an acquire behind a holder stalled inside a write within its wait, ${queued ? "with" : "without"} a lock of the lease table queued behind the holder`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const postgres = adapter === "postgres";
				const outside = new SQL(url ?? "", { max: 2 });
				const waiter = await outside.reserve();
				const [identity] = (await waiter.unsafe(
					postgres ? "SELECT pg_catalog.pg_backend_pid() AS pid" : "SELECT CONNECTION_ID() AS pid",
				)) as Array<{ pid: number }>;
				// Opened first: the store's open reads the lease table, which the queued lock would hold.
				const other = await db.open({ lease: STILL });
				const stalled = await stallHolderInsideAWrite(db, { stale: false, holdMs: 20_000 });
				let lock: Promise<unknown> = Promise.resolve();
				// The queued lock is let go 8 s in, so the row ends where a lookup outside the wait would wait for it.
				let letGo: Timer | undefined;
				const cancel = () =>
					postgres
						? outside.unsafe("SELECT pg_catalog.pg_cancel_backend($1)", [identity?.pid])
						: outside.unsafe(`KILL QUERY ${Number(identity?.pid)}`);
				try {
					if (queued) {
						if (postgres) {
							await waiter.unsafe("BEGIN");
							lock = waiter.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`).catch(error => error);
						} else {
							lock = waiter.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`).catch(error => error);
						}
						await until(
							async () =>
								(
									await outside.unsafe(
										postgres
											? "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'"
											: "SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ? AND STATE = 'Waiting for table metadata lock'",
										[identity?.pid],
									)
								).length === 1,
							3000,
							{ what: "the lock of the lease table to queue behind the holder" },
						);
						letGo = setTimeout(() => void cancel().catch(() => undefined), 8000);
					}
					const started = performance.now();
					const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
					const elapsedMs = performance.now() - started;
					console.log(
						`acquire behind a stalled holder, lock queued ${queued}: refused after ${Math.round(elapsedMs)} ms`,
					);
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < 3000 + LOCK_SLACK_MS,
						holderStillInsideItsWrite: stalled.inside(),
					}).toEqual({ taken: null, withinWait: true, holderStillInsideItsWrite: true });
				} finally {
					clearTimeout(letGo);
					if (queued) await cancel().catch(() => undefined);
					await lock;
					await waiter.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES").catch(() => undefined);
					await outside.close({ timeout: 0 });
					await stalled.finish();
				}
			}, 60_000);
		}

		// The acquire's claim waits for a connection of the store's pool inside its wait too, or the second its own round
		// trips get. Its read of the session's header waited for one past the wait: 455 to 483 ms against 100 ms with the
		// pool's one connection held for a moment, and here until the connection comes back 8 s in.
		it("refuses an acquire within its wait while its claim waits for a connection of a full pool", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let raw: SqlSessionStorageClient | undefined;
			const store = await db.open({
				lease: STILL,
				poolMax: 1,
				wrap: client => {
					raw = client;
					return client;
				},
			});
			const reserve = raw?.reserve?.bind(raw);
			if (!reserve) throw new Error("UNKNOWN: the store's client has no reserve(), so the row cannot hold its pool");
			const connection = await reserve();
			let freed = false;
			const free = async (): Promise<void> => {
				if (freed) return;
				freed = true;
				await connection.release();
			};
			const letGo = setTimeout(() => void free().catch(() => undefined), 8000);
			try {
				const waitMs = 100;
				const started = performance.now();
				const taken = await store.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
				const elapsedMs = performance.now() - started;
				console.log(
					`acquire whose claim waits for a connection of a full pool: answered after ${Math.round(elapsedMs)} ms`,
				);
				expect({ taken: taken ?? null, withinWait: elapsedMs < waitMs + LOCK_SLACK_MS }).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				clearTimeout(letGo);
				await free();
				await store.drain();
			}
		}, 30_000);

		// An acquire's claim sends nothing once the acquire's wait is over, or the second its own round trips get, and so
		// writes no lease row then. When a statement of the claim answered later, the claim still sent the next one and
		// at last its write, and the acquire took the session: behind PostgreSQL's try of the session's advisory lock or
		// MySQL's and MariaDB's lock read of the row, at 431 ms against a 150 ms wait; behind PostgreSQL's SET LOCAL
		// lock_timeout, at 1,501 ms against a 300 ms wait. MySQL's claim runs on a connection of its own, whose START
		// TRANSACTION can answer late too. Here each answers 1.8 s in against a 300 ms wait.
		for (const slow of [
			{
				what: "lock",
				only: undefined,
				name: "writes no lease row after the wait when an acquire's claim's lock answers late",
			},
			{
				what: "lock_timeout setting",
				only: "postgres",
				name: "sends no claim statement after the wait when an acquire's claim's lock_timeout setting answers late",
			},
			{
				what: "START TRANSACTION",
				only: "mysql",
				name: "sends no claim statement after the wait when an acquire's claim's START TRANSACTION answers late",
			},
		] as const) {
			it.skipIf(slow.only !== undefined && adapter !== slow.only)(
				slow.name,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const waitMs = 300;
					// Past the wait and past the second a claim's own round trips get (LEASE_CLAIM_SEND_FLOOR_MS).
					const lateMs = 1800;
					const ownMs = 1000;
					const lock = new RegExp(
						`pg_try_advisory_xact_lock\\(|^SELECT holder, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id = \\? FOR UPDATE`,
					);
					const write = new RegExp(`^(?:SET STATEMENT .* FOR )?(?:INSERT INTO|UPDATE) \\S*${db.leaseTable}\\b`);
					const answersLate =
						slow.what === "lock"
							? lock
							: slow.what === "lock_timeout setting"
								? /^SET LOCAL lock_timeout\b/
								: /^START TRANSACTION\b/;
					// When each of the claim's statements (its lock and its write) was sent, from the acquire's start on.
					const sent: number[] = [];
					let writes = 0;
					let armed = false;
					let delayed = false;
					const late = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							if (armed && (lock.test(query) || write.test(query))) sent.push(performance.now());
							if (armed && write.test(query)) writes++;
							const result = await executor.unsafe(query, values);
							if (armed && !delayed && answersLate.test(query)) {
								delayed = true;
								await Bun.sleep(lateMs);
							}
							return result;
						},
					});
					const store = await db.open({
						lease: STILL,
						wrap: client => ({
							options: client.options,
							unsafe: late(client).unsafe,
							transaction: callback => client.transaction(transaction => callback(late(transaction))),
							end: () => client.end?.() ?? Promise.resolve(),
							...reserveWrapped(client, late),
						}),
					});
					let taken: (() => void) | null | undefined;
					try {
						const started = performance.now();
						armed = true;
						taken = await store.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
						const elapsedMs = performance.now() - started;
						const sentAfter = sent.filter(at => at > started + Math.max(waitMs, ownMs) + 250).length;
						if (slow.what === "START TRANSACTION" && db.server === "mariadb") {
							// MariaDB's claim runs in transaction(), which sends no START TRANSACTION of its own, so the
							// acquire takes the free session.
							console.log(
								`MariaDB acquire with no START TRANSACTION of its claim's own: answered after ${Math.round(elapsedMs)} ms`,
							);
							expect({ delayed, taken: typeof taken }).toEqual({ delayed: false, taken: "function" });
							return;
						}
						if (!delayed) {
							throw new Error(
								`UNKNOWN: the claim sent no ${slow.what} statement, so this row says nothing about one`,
							);
						}
						console.log(
							`acquire whose claim's ${slow.what} answers ${lateMs} ms late: answered after ${Math.round(elapsedMs)} ms, ${sentAfter} claim statement(s) sent after the wait, ${writes} lease write(s)`,
						);
						expect({
							taken: taken ?? null,
							withinWait: elapsedMs < waitMs + LOCK_SLACK_MS,
							sentAfterTheWait: sentAfter,
							leaseRows: (await db.leases(ID)).length,
						}).toEqual({ taken: null, withinWait: true, sentAfterTheWait: 0, leaseRows: 0 });
					} finally {
						taken?.();
						await store.drain();
					}
				},
				30_000,
			);
		}

		// An acquire that joins a claim this store already has (another caller's, its statement not answered) waits for
		// that claim's answer no longer than its own wait, or the second a claim of its own would get. The statement was
		// the other caller's, so the acquire's deadline never reached it: a 100 ms acquire answered held at 462 ms, and
		// here when the claim answered 8 s in. When that caller let the claim go first, the refused acquire's release
		// was the last and waited for the claim's answer: refused at 1,981 ms, and here 8 s in. The release goes on
		// after the refusal, and drain() waits for it to delete a row the claim took.
		for (const letsGo of [false, true]) {
			it(`refuses an acquire within its wait while it joins a claim of the store's that has not answered${letsGo ? ", after the caller that started the claim let it go" : ""}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				const lock = new RegExp(
					`pg_try_advisory_xact_lock\\(|^SELECT holder, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id = \\? FOR UPDATE`,
				);
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				let heldUp = false;
				const slow = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const result = await executor.unsafe(query, values);
						if (!heldUp && lock.test(query)) {
							heldUp = true;
							reached.resolve();
							await gate.promise;
						}
						return result;
					},
				});
				const store = await db.open({
					lease: STILL,
					wrap: client => ({
						options: client.options,
						unsafe: slow(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(slow(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, slow),
					}),
				});
				// The first claim's lock answers 8 s in.
				const letGo = setTimeout(() => gate.resolve(), 8000);
				let first: (() => void) | null | undefined;
				let taken: (() => void) | null | undefined;
				try {
					first = store.claimSession?.(ID, file);
					if (!first) throw new Error("UNKNOWN: the store claims no session");
					if ((await Promise.race([reached.promise.then(() => "reached"), Bun.sleep(5000)])) !== "reached") {
						throw new Error(
							"UNKNOWN: the first claim sent no lock statement, so this row says nothing about one",
						);
					}
					const waitMs = 100;
					const started = performance.now();
					const acquiring = store.acquireSessionClaim?.(ID, file, { waitMs });
					if (letsGo) {
						await Bun.sleep(50);
						first();
						first = undefined;
					}
					taken = await acquiring;
					const elapsedMs = performance.now() - started;
					const held = typeof taken === "function";
					console.log(
						`acquire that joins an unanswered claim${letsGo ? " its caller let go" : ""}: answered after ${Math.round(elapsedMs)} ms`,
					);
					// The claim answers now, and the store's last release deletes a row it took.
					gate.resolve();
					taken?.();
					taken = undefined;
					first?.();
					first = undefined;
					await store.drain();
					expect({
						held,
						withinWait: elapsedMs < waitMs + LOCK_SLACK_MS,
						leaseRows: (await db.leases(ID)).length,
					}).toEqual({ held: false, withinWait: true, leaseRows: 0 });
				} finally {
					clearTimeout(letGo);
					gate.resolve();
					taken?.();
					first?.();
					await store.drain();
				}
			}, 30_000);
		}

		// A claim's NOWAIT lock read that another transaction's row lock refused is tried again, and a try that starts
		// after the claim's sends are over (its connection or its transaction's start came late) ends as the refusal
		// before it, so the caller still hears of the lock contention. Without that, the acquire refused as a plain cut
		// and onLockedOut stayed silent. Here the try after the refusal starts 1.5 s in, past the wait and the second a
		// claim's own round trips get; a lock of another holder's row stands the whole time.
		it.skipIf(adapter !== "mysql")(
			"reports lock contention when an acquire's retry of its refused lock read starts after its wait",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				const holderStore = await db.open({ lease: STILL });
				const held = await holderStore.acquireSessionClaim?.(ID, file);
				if (typeof held !== "function") throw new Error("UNKNOWN: the other store could not hold the session");
				const lock = new RegExp(
					`^SELECT holder, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id = \\? FOR UPDATE`,
				);
				const retryLateMs = 1500;
				let armed = false;
				let refused = false;
				let retriedLate = false;
				const late = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						try {
							return await executor.unsafe(query, values);
						} catch (err) {
							if (armed && lock.test(query)) refused = true;
							throw err;
						}
					},
				});
				// The try after the refusal starts late: on MySQL its reserved connection comes late, on MariaDB the
				// work of its transaction starts late.
				const startsLate = async (): Promise<void> => {
					if (!armed || !refused || retriedLate) return;
					retriedLate = true;
					await Bun.sleep(retryLateMs);
				};
				const store = await db.open({
					lease: STILL,
					wrap: client => {
						const reserving = reserveWrapped(client, late).reserve;
						return {
							options: client.options,
							unsafe: late(client).unsafe,
							transaction: callback =>
								client.transaction(async transaction => {
									await startsLate();
									return callback(late(transaction));
								}),
							end: () => client.end?.() ?? Promise.resolve(),
							...(reserving
								? {
										reserve: async () => {
											await startsLate();
											return reserving();
										},
									}
								: {}),
						};
					},
				});
				const unlock = await db.lockLeaseRow(ID);
				let taken: (() => void) | null | undefined;
				try {
					let lockedOut = false;
					const waitMs = 150;
					armed = true;
					const started = performance.now();
					taken = await store.acquireSessionClaim?.(ID, file, {
						waitMs,
						onLockedOut: () => {
							lockedOut = true;
						},
					});
					const elapsedMs = performance.now() - started;
					if (!retriedLate) {
						throw new Error(
							"UNKNOWN: the claim tried its refused lock read no second time, so this row says nothing",
						);
					}
					console.log(
						`acquire whose retry of a refused lock read starts ${retryLateMs} ms in: answered after ${Math.round(elapsedMs)} ms, locked out ${lockedOut}`,
					);
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < waitMs + LOCK_SLACK_MS,
						lockedOut,
					}).toEqual({ taken: null, withinWait: true, lockedOut: true });
				} finally {
					await unlock();
					taken?.();
					held();
					await store.drain();
					await holderStore.drain();
				}
			},
			30_000,
		);

		// A holder lookup that the deadline cut gives its connection up at once. An answer the network or the server held
		// back kept the store's only connection from its pool past the wait: on MariaDB still 400 ms after a 500 ms wait,
		// and here until the answer came 8 s in. PostgreSQL's lookup runs in `#postgres`, a stated limit.
		it.skipIf(adapter !== "mysql")(
			"gives the pool its connection back at the end of the wait while the holder lookup's answer is held back",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id`);
				const gate = Promise.withResolvers<void>();
				let withheld = false;
				const holdBack = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const result = await executor.unsafe(query, values);
						if (!withheld && lookup.test(query)) {
							withheld = true;
							await gate.promise;
						}
						return result;
					},
				});
				let raw: SqlSessionStorageClient | undefined;
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => {
						raw = client;
						return {
							options: client.options,
							unsafe: holdBack(client).unsafe,
							transaction: callback => client.transaction(transaction => callback(holdBack(transaction))),
							end: () => client.end?.() ?? Promise.resolve(),
							...reserveWrapped(client, holdBack),
						};
					},
				});
				if (!raw) throw new Error("UNKNOWN: the store's client was not wrapped");
				// The lookup's answer reaches the store 8 s in.
				const letGo = setTimeout(() => gate.resolve(), 8000);
				try {
					const waitMs = 500;
					const started = performance.now();
					const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
					if (!withheld) {
						throw new Error("UNKNOWN: the acquire sent no holder lookup, so this row says nothing about one");
					}
					// The pool's one connection serves the next statement.
					await raw.unsafe("SELECT 1 AS one");
					const servedMs = performance.now() - started;
					console.log(`pool after a lookup whose answer is held back: served ${Math.round(servedMs)} ms in`);
					expect({ taken: taken ?? null, servedWithinWait: servedMs < waitMs + LOCK_SLACK_MS }).toEqual({
						taken: null,
						servedWithinWait: true,
					});
				} finally {
					clearTimeout(letGo);
					gate.resolve();
					release?.();
					await holder.drain();
				}
			},
			30_000,
		);

		// A holder lookup sends nothing once the wait is over: the store reads the deadline again after the answer to
		// the statement that sets the lookup's bound (PostgreSQL's set_config, MySQL's and MariaDB's SET SESSION). A
		// late answer to that statement sent the lookup after the wait.
		it("sends no holder lookup after the wait when the statement that bounds the lookup answers late", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
			const waitMs = 1000;
			const lookup = new RegExp(`host, pid, CASE WHEN .* FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id`);
			const bound = /set_config\('statement_timeout'|^SET SESSION max_(?:execution|statement)_time/;
			const lookups: number[] = [];
			let delayed = false;
			const late = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					if (lookup.test(query)) lookups.push(performance.now());
					const result = await executor.unsafe(query, values);
					// The lookup's bound is a time left (positive); a claim's SET keeps the session's own run limit (0).
					if (!delayed && bound.test(query) && Number(values?.[0]) > 0) {
						delayed = true;
						await Bun.sleep(waitMs + 300);
					}
					return result;
				},
			});
			try {
				const other = await db.open({
					lease: STILL,
					wrap: client => ({
						options: client.options,
						unsafe: late(client).unsafe,
						transaction: callback => client.transaction(transaction => callback(late(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, late),
					}),
				});
				const started = performance.now();
				const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
				const elapsedMs = performance.now() - started;
				if (!delayed) {
					throw new Error(
						"UNKNOWN: the acquire set no bound for a holder lookup, so this row says nothing about one",
					);
				}
				// The late answer may come after the acquire answered: a lookup it lets go out comes soon after.
				await Bun.sleep(Math.max(0, 2 * waitMs + 1000 - (performance.now() - started)));
				await other.drain();
				const after = lookups.filter(sentAt => sentAt > started + waitMs).length;
				console.log(
					`acquire whose lookup's bound answers ${waitMs + 300} ms late: answered after ${Math.round(elapsedMs)} ms, ${after} lookup(s) sent after the wait`,
				);
				expect({
					taken: taken ?? null,
					withinWait: elapsedMs < waitMs + LOCK_SLACK_MS,
					lookupsAfterTheWait: after,
				}).toEqual({ taken: null, withinWait: true, lookupsAfterTheWait: 0 });
			} finally {
				release?.();
				await holder.drain();
			}
		}, 30_000);

		// A lookup's session bounds are set back to the values the session had, not to the server's defaults, and a
		// client without reserve() sets none: the pool's connection keeps the run limit its owner set (875 ms; MariaDB
		// 0.875 s). The lookup set it back to DEFAULT (0), and without reserve() a set-back that failed left the
		// lookup's own bound on the pool's connection.
		for (const reserving of [true, false]) {
			it.skipIf(adapter !== "mysql")(
				`keeps the run limit a pooled connection had across an acquire's holder lookup, ${reserving ? "on a reserved connection" : "on a client without reserve()"}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
					// A statement that sets a bound back to the server's default fails.
					const failingDefault = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							if (query.trim().endsWith("= DEFAULT")) throw new Error("the set-back to DEFAULT failed");
							return executor.unsafe(query, values);
						},
					});
					let raw: SqlSessionStorageClient | undefined;
					const other = await db.open({
						lease: STILL,
						poolMax: 1,
						wrap: client => {
							raw = client;
							if (reserving) return client;
							return {
								options: client.options,
								unsafe: failingDefault(client).unsafe,
								transaction: callback =>
									client.transaction(transaction => callback(failingDefault(transaction))),
								end: () => client.end?.() ?? Promise.resolve(),
							};
						},
					});
					if (!raw) throw new Error("UNKNOWN: the store's client was not wrapped");
					const limit = db.server === "mariadb" ? "max_statement_time" : "max_execution_time";
					const set = db.server === "mariadb" ? 0.875 : 875;
					try {
						await raw.unsafe(`SET SESSION ${limit} = ${set}`);
						const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 500 });
						const [row] = (await raw.unsafe(`SELECT @@SESSION.${limit} AS run_limit`)) as Array<{
							run_limit: unknown;
						}>;
						expect({ taken: taken ?? null, runLimit: Number(row?.run_limit) }).toEqual({
							taken: null,
							runLimit: set,
						});
					} finally {
						release?.();
						await holder.drain();
					}
				},
				30_000,
			);
		}

		// A claim another caller of this store shares stays unanswered, not lost, when a refused acquire's wait cuts its
		// statement. Behind a lock of the lease table, the claim's read of the store's own lease row (the lookup after a
		// lock wait that ran out) ended at the acquire's wait, and the acquire marked the shared claim lost.
		it("keeps a claim another caller of the store shares when an acquire's wait cuts the claim's read of the store's own lease row", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const postgres = adapter === "postgres";
			const file = sessionFile(db);
			const store = await db.open({ lease: STILL });
			const first = await store.acquireSessionClaim?.(ID, file);
			if (!first) throw new Error("UNKNOWN: the store took no claim, so this row says nothing about one");
			const [row] = await db.sql(
				`SELECT session_id, holder, host, pid, acquired_at, heartbeat_at FROM ${db.leaseTable}`,
			);
			first();
			await store.drain();
			if (!row || (await db.leases(ID)).length !== 0) {
				throw new Error(
					"UNKNOWN: the store's release left its lease row, so this row says nothing about one put back",
				);
			}
			// The store's own row is back, as a release that never ran leaves it.
			await db.sql(
				`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) VALUES (@1, @2, @3, @4, @5, @6)`,
				Object.values(row),
			);
			const outside = new SQL(url ?? "", { max: 1 });
			const locker = await outside.reserve();
			let locked = false;
			const unlock = async (): Promise<void> => {
				if (!locked) return;
				locked = false;
				await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
			};
			let letGo: Timer | undefined;
			let sibling: (() => void) | null | undefined;
			try {
				if (postgres) {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
				} else {
					await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
				}
				locked = true;
				letGo = setTimeout(() => void unlock().catch(() => undefined), 8000);
				let lockedOut = false;
				let sharedLost = false;
				const waitMs = 150;
				const started = performance.now();
				const acquiring = store.acquireSessionClaim?.(ID, file, {
					waitMs,
					onLockedOut: () => {
						lockedOut = true;
					},
				});
				sibling = store.claimSession?.(ID, file, {
					onLost: () => {
						sharedLost = true;
					},
				});
				if (!acquiring || !sibling) throw new Error("UNKNOWN: the acquire's claim was not shared");
				const taken = await acquiring;
				const elapsedMs = performance.now() - started;
				const lostAtTheAnswer = sharedLost;
				await unlock();
				console.log(
					`acquire behind a lock of the lease table, its claim shared: answered after ${Math.round(elapsedMs)} ms, locked out ${lockedOut}`,
				);
				// The lock held the session for the whole wait: the caller hears that the refusal was lock contention.
				expect({
					taken: taken ?? null,
					withinWait: elapsedMs < waitMs + LOCK_SLACK_MS,
					lockedOut,
					sharedLost: lostAtTheAnswer,
				}).toEqual({ taken: null, withinWait: true, lockedOut: true, sharedLost: false });
			} finally {
				clearTimeout(letGo);
				await unlock().catch(() => undefined);
				sibling?.();
				await store.drain().catch(() => undefined);
				await locker.release();
				await outside.close({ timeout: 0 });
			}
		}, 30_000);

		// A lookup that starts while DDL holds the lease table's exclusive metadata lock (a RENAME TABLE of it and of a
		// table another session locked) waits in its preparation, where no bound of the statement's own applies: MySQL's
		// max_execution_time counts from its execution, and an optimizer hint's lock_wait_timeout applies after its
		// preparation. The lookup sets the session's lock_wait_timeout before it is sent; it waited behind the RENAME
		// until the RENAME was ended 8 s in, against a 3 s wait.
		it.skipIf(adapter !== "mysql")(
			"refuses an acquire within its wait while its holder lookup waits behind DDL that holds the lease table",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				let paused: PausedLookup | undefined;
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => {
						paused = pausedLookup(client, db.leaseTable);
						return paused.client;
					},
				});
				if (!paused) throw new Error("UNKNOWN: the store's client was not wrapped");
				const outside = new SQL(url ?? "", { max: 3 });
				const keeper = await outside.reserve();
				const ddl = await outside.reserve();
				const [session] = (await ddl.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: unknown }>;
				const ddlId = Number(session?.id);
				const blocker = `z_${db.leaseTable}`;
				const renamed = `a_${db.leaseTable}`;
				const blockerRenamed = `zz_${db.leaseTable}`;
				let renaming: Promise<unknown> | undefined;
				const endRename = async (): Promise<void> => {
					if (!renaming) return;
					const ending = renaming;
					renaming = undefined;
					await outside.unsafe(`KILL QUERY ${ddlId}`);
					await ending;
				};
				let letGo: Timer | undefined;
				try {
					await outside.unsafe(`CREATE TABLE ${blocker} (n INTEGER)`);
					await keeper.unsafe(`LOCK TABLES ${blocker} WRITE`);
					const started = performance.now();
					const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
					if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
					if (
						(await Promise.race([paused.reached.then(() => "paused"), acquiring.then(() => "ended")])) !==
						"paused"
					) {
						throw new Error(
							"UNKNOWN: the acquire ended before its holder lookup, so this row says nothing about it",
						);
					}
					// The RENAME takes the lease table's exclusive metadata lock, then waits for the locked table's.
					renaming = ddl
						.unsafe(`RENAME TABLE ${db.leaseTable} TO ${renamed}, ${blocker} TO ${blockerRenamed}`)
						.then(
							() => undefined,
							(err: unknown) => err,
						);
					await until(
						async () =>
							(
								await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ? AND STATE LIKE '%metadata lock%'",
									[ddlId],
								)
							).length === 1,
						2000,
						{ what: "the RENAME to hold the lease table and wait for the locked table" },
					);
					letGo = setTimeout(
						() => void endRename().catch(() => undefined),
						Math.max(0, 8000 - (performance.now() - started)),
					);
					paused.go();
					// The lookup is seen waiting behind the RENAME: else this row says nothing about a lookup that waits.
					await until(
						async () =>
							(
								await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' AND INFO LIKE '%host, pid, CASE WHEN%'",
								)
							).length === 1,
						2000,
						{ what: "the holder lookup to wait behind the RENAME" },
					);
					const taken = await acquiring;
					const elapsedMs = performance.now() - started;
					console.log(`acquire whose holder lookup waits behind DDL: answered after ${Math.round(elapsedMs)} ms`);
					expect({ taken: taken ?? null, withinWait: elapsedMs < 3000 + LOCK_SLACK_MS }).toEqual({
						taken: null,
						withinWait: true,
					});
				} finally {
					clearTimeout(letGo);
					paused.go();
					await endRename().catch(() => undefined);
					await keeper.unsafe("UNLOCK TABLES").catch(() => undefined);
					await outside
						.unsafe(`DROP TABLE IF EXISTS ${blocker}, ${renamed}, ${blockerRenamed}`)
						.catch(() => undefined);
					await ddl.release();
					await keeper.release();
					await outside.close({ timeout: 0 });
					release?.();
					await holder.drain();
				}
			},
			60_000,
		);

		// A lookup that starts with time left and then waits for a lock on the lease table: the server ends it when the
		// wait runs out (PostgreSQL's statement_timeout, MySQL's max_execution_time, MariaDB's max_statement_time).
		it("refuses an acquire within its wait while its holder lookup waits for a lock on the lease table", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const postgres = adapter === "postgres";
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
			let paused: PausedLookup | undefined;
			const other = await db.open({
				lease: STILL,
				wrap: client => {
					paused = pausedLookup(client, db.leaseTable);
					return paused.client;
				},
			});
			if (!paused) throw new Error("UNKNOWN: the store's client was not wrapped");
			const outside = new SQL(url ?? "", { max: 2 });
			const locker = await outside.reserve();
			let locked = false;
			const unlock = async (): Promise<void> => {
				if (!locked) return;
				locked = false;
				await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
			};
			// The lock is let go 8 s in, so the row ends where a lookup outside the wait would wait for it.
			let letGo: Timer | undefined;
			try {
				const started = performance.now();
				const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
				if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
				if (
					(await Promise.race([paused.reached.then(() => "paused"), acquiring.then(() => "ended")])) !== "paused"
				) {
					throw new Error(
						"UNKNOWN: the acquire ended before its holder lookup, so this row says nothing about it",
					);
				}
				if (postgres) {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
				} else {
					await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
				}
				locked = true;
				letGo = setTimeout(
					() => void unlock().catch(() => undefined),
					Math.max(0, 8000 - (performance.now() - started)),
				);
				paused.go();
				// The lookup is seen waiting for the lock: else this row says nothing about a lookup that waits.
				await until(
					async () =>
						(postgres
							? await outside.unsafe(
									"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%host, pid, CASE WHEN%'",
								)
							: await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' AND INFO LIKE '%host, pid, CASE WHEN%'",
								)
						).length === 1,
					2000,
					{ what: "the holder lookup to wait for the lock on the lease table" },
				);
				const taken = await acquiring;
				const elapsedMs = performance.now() - started;
				console.log(`acquire whose holder lookup waits for a lock: refused after ${Math.round(elapsedMs)} ms`);
				expect({ taken: taken ?? null, withinWait: elapsedMs < 3000 + LOCK_SLACK_MS }).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				clearTimeout(letGo);
				paused.go();
				await unlock().catch(() => undefined);
				await outside.close({ timeout: 0 });
				release?.();
				await holder.drain();
			}
		}, 60_000);

		// The wait for a connection of the store's pool is part of the acquire's wait too, and a connection that comes
		// after it goes back to the pool, nothing sent on it. With the pool's one connection held 2.4 s from the
		// refused claim, and a 1 s wait, the lookup's bound was counted from after that wait: PostgreSQL sent the lookup
		// at 2,408 ms and answered at 2,409 ms, MySQL and MariaDB answered at 2,403 ms.
		for (const past of [false, true]) {
			it(`refuses an acquire within its wait while its holder lookup waits for the store's one pool connection, ${past ? "held past" : "given back inside"} the wait`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				if (!release) throw new Error("UNKNOWN: the holder did not take the session");
				let pool: PoolTakenAfterRefusal | undefined;
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => {
						pool = poolTakenAfterRefusal(client, db.leaseTable, adapter);
						return pool.client;
					},
				});
				if (!pool) throw new Error("UNKNOWN: the store's client was not wrapped");
				const waitMs = 1000;
				try {
					const started = performance.now();
					let answeredAt = 0;
					const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs });
					if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
					const answered = acquiring.then(taken => {
						answeredAt = performance.now();
						return taken;
					});
					if (
						(await Promise.race([pool.taken.then(() => "taken"), Bun.sleep(850).then(() => "not")])) !== "taken"
					) {
						throw new Error(
							"UNKNOWN: no claim ended with the pool's connection taken, so this row says nothing about a lookup that waits for it",
						);
					}
					await Bun.sleep(past ? 2400 : 25);
					pool.free();
					const taken = await answered;
					taken?.();
					// A lookup sent late, after the answer, is still seen.
					await Bun.sleep(150);
					const elapsedMs = answeredAt - started;
					const sentMs = pool.lookups.map(at => Math.round(at - started));
					console.log(
						`acquire whose holder lookup waits for the pool, ${past ? "held past" : "given back inside"} its wait: refused after ${Math.round(elapsedMs)} ms; lookups sent at ${JSON.stringify(sentMs)} ms`,
					);
					if (!past && sentMs.length === 0) {
						throw new Error("UNKNOWN: the pool was given back inside the wait and no holder lookup was sent");
					}
					// Given back inside the wait, the lookup finds the holder and the acquire claims once more when the
					// wait ends, a round of statements that no lock wait bounds: on a busy node that round took 1.9 s
					// (refused at 2,949 ms, the lookup sent at 30 ms), so that case has the file's lock slack. Held past
					// the wait, nothing is sent after it.
					expect({
						taken: taken ?? null,
						withinWait: elapsedMs < waitMs + (past ? 750 : LOCK_SLACK_MS),
						sentPastWait: sentMs.some(at => at > waitMs + 750),
					}).toEqual({ taken: null, withinWait: true, sentPastWait: false });
				} finally {
					pool.free();
					release();
					await holder.drain();
				}
			}, 30_000);
		}

		// The same, the lease table locked as the pool's connection comes back 2 s into a 3 s wait: the lookup then
		// waits for the lock, and the server ends it when what was left of the wait runs out. With the bound counted
		// from before the wait for the pool, MySQL answered at 5,005 ms and MariaDB at 5,002 ms.
		it("refuses an acquire within its wait while its holder lookup waits for the store's one pool connection, then for a lock on the lease table", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const postgres = adapter === "postgres";
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
			if (!release) throw new Error("UNKNOWN: the holder did not take the session");
			let pool: PoolTakenAfterRefusal | undefined;
			const other = await db.open({
				lease: STILL,
				poolMax: 1,
				wrap: client => {
					pool = poolTakenAfterRefusal(client, db.leaseTable, adapter);
					return pool.client;
				},
			});
			if (!pool) throw new Error("UNKNOWN: the store's client was not wrapped");
			const outside = new SQL(url ?? "", { max: 2 });
			const locker = await outside.reserve();
			let locked = false;
			const unlock = async (): Promise<void> => {
				if (!locked) return;
				locked = false;
				await locker.unsafe(postgres ? "ROLLBACK" : "UNLOCK TABLES");
			};
			// The lock is let go 9 s in, so the row ends where a lookup bounded from before the pool's wait would end.
			let letGo: Timer | undefined;
			try {
				const started = performance.now();
				const acquiring = other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 3000 });
				if (!acquiring) throw new Error("UNKNOWN: the store claims no session");
				if ((await Promise.race([pool.taken.then(() => "taken"), acquiring.then(() => "ended")])) !== "taken") {
					throw new Error("UNKNOWN: the acquire ended before the pool's connection was taken");
				}
				if (postgres) {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`LOCK TABLE ${db.leaseTable} IN ACCESS EXCLUSIVE MODE`);
				} else {
					await locker.unsafe(`LOCK TABLES ${db.leaseTable} WRITE`);
				}
				locked = true;
				letGo = setTimeout(
					() => void unlock().catch(() => undefined),
					Math.max(0, 9000 - (performance.now() - started)),
				);
				await Bun.sleep(Math.max(0, 2000 - (performance.now() - started)));
				pool.free();
				// The lookup is seen waiting for the lock: else this row says nothing about a lookup that waits.
				const waited = await until(
					async () =>
						(postgres
							? await outside.unsafe(
									"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%host, pid, CASE WHEN%'",
								)
							: await outside.unsafe(
									"SELECT 1 FROM information_schema.PROCESSLIST WHERE STATE LIKE '%metadata lock%' AND INFO LIKE '%host, pid, CASE WHEN%'",
								)
						).length === 1,
					2000,
					{ what: "the holder lookup to wait for the lock on the lease table", pollMs: 10 },
				).then(
					() => true,
					() => false,
				);
				const taken = await acquiring;
				const elapsedMs = performance.now() - started;
				console.log(
					`acquire whose holder lookup waits for the pool, then for a lock: refused after ${Math.round(elapsedMs)} ms; lookup seen waiting for the lock: ${waited}`,
				);
				if (!waited)
					throw new Error("UNKNOWN: the holder lookup was never seen waiting for the lock on the lease table");
				expect({ taken: taken ?? null, withinWait: elapsedMs < 3000 + 750 }).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				clearTimeout(letGo);
				pool.free();
				await unlock().catch(() => undefined);
				await outside.close({ timeout: 0 });
				release();
				await holder.drain();
			}
		}, 60_000);

		// Each holder lookup sends its bound as a value, on one text. A server keeps a prepared statement for each text
		// a connection sent, as long as the connection lives, and `max_prepared_stmt_count` counts every connection's:
		// with the bound in the text, 41 lookups of 41 texts took the server's count from 5 to 48.
		it.skipIf(adapter !== "mysql")(
			"keeps the server's prepared statements flat over holder lookups with different time left",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(ID, sessionFile(db));
				if (!release) throw new Error("UNKNOWN: the holder did not take the session");
				const lookup = new RegExp(`host, pid, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id`);
				let lookups = 0;
				const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe(query, values) {
						if (lookup.test(query)) lookups++;
						return executor.unsafe(query, values);
					},
				});
				const other = await db.open({
					lease: STILL,
					poolMax: 1,
					wrap: client => ({
						options: client.options,
						unsafe: (query, values) => counted(client).unsafe(query, values),
						transaction: callback => client.transaction(transaction => callback(counted(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, counted),
					}),
				});
				const outside = new SQL(url ?? "", { max: 1 });
				const count = async (): Promise<number> =>
					Number(
						(
							(await outside.unsafe("SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'")) as Array<{
								Value: unknown;
							}>
						)[0]?.Value,
					);
				try {
					// One acquire first, so each text the claim and the lookup send is prepared once before the count.
					if (await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 300 })) {
						throw new Error("UNKNOWN: an acquire took a session another store holds");
					}
					lookups = 0;
					const before = await count();
					for (let i = 0; i < 40; i++) {
						if (await other.acquireSessionClaim?.(ID, sessionFile(db), { waitMs: 40 + 17 * i })) {
							throw new Error("UNKNOWN: an acquire took a session another store holds");
						}
					}
					const after = await count();
					// The controls, on a connection of their own: 40 texts add about 40, one text sent 40 times about 1.
					const probe = new SQL(url ?? "", { max: 1 });
					let texts = 0;
					let oneText = 0;
					try {
						const p0 = await count();
						for (let i = 0; i < 40; i++) await probe.unsafe(`SELECT /* t${5000 + i} */ ? AS x`, [i]);
						const p1 = await count();
						for (let i = 0; i < 40; i++) await probe.unsafe("SELECT ? AS y", [i]);
						texts = p1 - p0;
						oneText = (await count()) - p1;
					} finally {
						await probe.close({ timeout: 0 });
					}
					console.log(
						`prepared statements over ${lookups} holder lookups: ${before} -> ${after}; 40 texts added ${texts}, one text 40 times added ${oneText}`,
					);
					if (texts < 35)
						throw new Error(`UNKNOWN: 40 texts on one connection moved the server's count by ${texts}`);
					if (oneText > 2)
						throw new Error(`UNKNOWN: one text sent 40 times moved the server's count by ${oneText}`);
					if (lookups < 20) throw new Error(`UNKNOWN: the 40 acquires sent only ${lookups} holder lookups`);
					expect({ added: after - before <= 2 }).toEqual({ added: true });
				} finally {
					await outside.close({ timeout: 0 });
					release();
					await holder.drain();
				}
			},
			120_000,
		);

		it("keeps an open's 35 s wait behind a holder stalled inside a write", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const stalled = await stallHolderInsideAWrite(db, {
				stale: false,
				holdMs: SESSION_OPEN_CLAIM_WAIT_MS + 10_000,
			});
			try {
				const other = await db.open({ lease: STILL });
				const started = performance.now();
				const taken = await other.acquireSessionClaim?.(ID, sessionFile(db), {
					waitMs: SESSION_OPEN_CLAIM_WAIT_MS,
				});
				const elapsedMs = performance.now() - started;
				expect({
					taken: taken ?? null,
					withinWait: elapsedMs < SESSION_OPEN_CLAIM_WAIT_MS + LOCK_SLACK_MS,
				}).toEqual({
					taken: null,
					withinWait: true,
				});
			} finally {
				await stalled.finish();
			}
		}, 90_000);

		it("makes a claim wait for a write in flight from a store that holds no claim on the session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const foreignFence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `);
			const writer = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, foreignFence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the writer's client was not gated");
			const file = sessionFile(db);
			gate.close();
			const written = writer.writeText(file, transcript(ID, "a write without a claim"));
			// The write found no fresh lease of the session and is still open; it is let go in 3 s.
			await gate.paused();
			let letGoAt = Number.POSITIVE_INFINITY;
			setTimeout(() => {
				letGoAt = performance.now();
				gate?.open();
			}, 3000);
			const claimer = await db.open({ lease: STILL });
			const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
			const claimedAt = performance.now();
			await written;
			// The claim waits for the write: it can answer only once the write may commit.
			expect({ held: typeof release, claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt }).toEqual({
				held: "function",
				claimedAfterTheWriteWasLetGo: true,
			});
			release?.();
		}, 30_000);

		it("keeps two lease tables apart: a write in flight under one table's lease makes no claim of the same session id under another wait", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// Another session and lease table on the same database, as a second deployment would have.
			await using elsewhere = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			const foreignFence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `);
			const writer = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, foreignFence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the writer's client was not gated");
			gate.close();
			const written = writer.writeText(sessionFile(db), transcript(ID, "a write without a claim"));
			// The write found no fresh lease of the session in its table and holds its transaction open for 4 s.
			await gate.paused();
			let letGoAt = Number.POSITIVE_INFINITY;
			setTimeout(() => {
				letGoAt = performance.now();
				gate?.open();
			}, 4000);
			const claimer = await elsewhere.open({ lease: STILL });
			const release = await claimer.acquireSessionClaim?.(ID, sessionFile(elsewhere), { waitMs: 3000 });
			const claimedAt = performance.now();
			await written;
			// The same session id under the other table is another lease: the claim neither waits nor is refused.
			expect({
				held: release === null ? "refused" : typeof release,
				claimedBeforeTheWriteWasLetGo: claimedAt < letGoAt,
			}).toEqual({
				held: "function",
				claimedBeforeTheWriteWasLetGo: true,
			});
			release?.();
		}, 30_000);

		// PostgreSQL folds an unquoted name to lower case, so `omp_x` and `OMP_X` are one table. On MySQL and MariaDB the
		// server's lower_case_table_names decides, and the claim and the fence lock the lease row itself.
		for (const spelling of ["the same", "upper case"] as const) {
			it.skipIf(adapter !== "postgres")(
				`makes a claim wait for a write in flight from a store that names the same lease table, spelled in ${spelling}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const leaseTable = spelling === "upper case" ? db.leaseTable.toUpperCase() : db.leaseTable;
					let gate: GatedClient | undefined;
					const foreignFence = new RegExp(
						`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `,
					);
					const writer = await db.open({
						lease: STILL,
						wrap: client => {
							gate = gatedClient(client, foreignFence);
							return gate.client;
						},
					});
					if (!gate) throw new Error("the writer's client was not gated");
					const claimer = await db.open({ lease: STILL, leaseTable });
					const [{ tables }] = (await db.sql(
						"SELECT count(*)::int AS tables FROM pg_catalog.pg_class WHERE relname IN (@1, @2) AND relkind = 'r'",
						[db.leaseTable, leaseTable],
					)) as Array<{ tables: number }>;
					const file = sessionFile(db);
					gate.close();
					const written = writer.writeText(file, transcript(ID, "a write without a claim"));
					// The write found no fresh lease of the session and is still open; it is let go in 3 s.
					await gate.paused();
					let letGoAt = Number.POSITIVE_INFINITY;
					setTimeout(() => {
						letGoAt = performance.now();
						gate?.open();
					}, 3000);
					const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
					const claimedAt = performance.now();
					await written;
					// Both stores use one physical table, and the claim waits for the write as it would under one spelling.
					expect({
						physicalLeaseTables: tables,
						held: release === null ? "refused" : typeof release,
						claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt,
					}).toEqual({
						physicalLeaseTables: 1,
						held: "function",
						claimedAfterTheWriteWasLetGo: true,
					});
					release?.();
				},
				30_000,
			);
		}

		// Start-up's table check picks out the lease table among the store's tables; the pick must not depend on how the
		// name is spelled, or a lease table that names the session table is checked for the lease's index twice.
		for (const spelling of ["the same", "upper case"] as const) {
			it.skipIf(adapter !== "postgres")(
				`refuses to start on a lease table that names the session table, spelled in ${spelling}, naming its missing holder index once`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					const leaseTable = spelling === "upper case" ? db.table.toUpperCase() : db.table;
					const refused = String(await rejection(db.open({ leaseTable, createTable: false })));
					expect({
						byTheTableCheck: refused.includes("The store starts only on tables as"),
						holderIndexProblems: refused.split("no index on column holder").length - 1,
					}).toEqual({ byTheTableCheck: true, holderIndexProblems: 1 });
				},
			);
		}

		// The claim's ON CONFLICT (session_id) and a write's lease check, which reads its row FOR KEY SHARE after the
		// session's shared advisory lock, hold only on the one lease table shape the store allows (PG_LEASE_KEY_SHAPE):
		// every unique index valid, ready, immediate and keyed on session_id alone by a built-in text class in a
		// deterministic collation, no exclusion constraint, every index a B-tree on built-in classes naming each column once,
		// session_id and holder text in deterministic collations, and every column NOT NULL by a validated constraint.
		// And every table of the store has the columns it declares and no other (by its own keys), is permanent and on
		// heap, and compares its paths and digests in deterministic collations, one in every table. Each case leaves
		// that shape one way and its control differs from it only in that. A refusal that does not name the case shows
		// in the failure whole.
		for (const shape of LEASE_KEY_SHAPES) {
			const skip = shape.needs === undefined ? undefined : SHAPE_SKIP[shape.needs];
			it.skipIf(adapter !== "postgres" || skip !== undefined)(
				`refuses to start on ${shape.on ?? "a lease table"} with ${shape.what}, and starts with ${shape.control}${skip ? ` (skipped: ${skip})` : ""}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					const table = db.leaseTable;
					const [key] = await db.sql(
						`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = '${table}'::pg_catalog.regclass AND contype = 'p'`,
					);
					const names = {
						table,
						session: db.table,
						index: `${table}_shape`,
						collation: `"${table} ci"`,
						key: `"${key?.conname}"`,
					};
					try {
						const refused = await startsAfter(db, shape.make(names), shape.createTable);
						const control = await startsAfter(db, shape.fix(names), shape.createTable);
						expect({
							byTheTableCheck: refused.includes("The store starts only on tables as"),
							named: shape.named(names).test(refused) || refused,
							control,
						}).toEqual({ byTheTableCheck: true, named: true, control: "started" });
					} finally {
						for (const statement of shape.cleanup?.(names) ?? []) await db.sql(statement);
					}
				},
			);
		}

		// The review's seventh round: a start built a missing holder index, or the missing session_id index of an id
		// table that was there, before it checked the tables, and the build ran the comparison function of the
		// column type's default operator class, another login's, on the table's rows; the check refused the table only
		// after that. The check now goes first.
		for (const target of [
			{
				what: "the lease table's holder",
				table: (db: LeaseDb) => db.leaseTable,
				column: "holder",
				index: (db: LeaseDb) => `${db.leaseTable}_holder`,
				rows: (db: LeaseDb) =>
					`INSERT INTO ${db.leaseTable} VALUES ('first', 'a', 'host', 1, 1, 1), ('second', 'b', 'host', 1, 1, 1)`,
			},
			{
				what: "the id table's session_id",
				table: (db: LeaseDb) => `${db.table}_ids`,
				column: "session_id",
				index: (db: LeaseDb) => `${db.table}_sid`,
				rows: (db: LeaseDb) => `INSERT INTO ${db.table}_ids VALUES ('/first', 'a'), ('/second', 'b')`,
			},
		]) {
			it.skipIf(adapter !== "postgres" || SHAPE_SKIP.superuser !== undefined)(
				`refuses ${target.what} of a type that compares by another login's function before it builds its index, and runs none of it${SHAPE_SKIP.superuser ? ` (skipped: ${SHAPE_SKIP.superuser})` : ""}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					const table = target.table(db);
					const index = target.index(db);
					const schema = `${db.table}_planted`;
					const owner = `${db.table}_planter`;
					const value = `${schema}.key_value`;
					await db.sql(`CREATE ROLE ${owner}`);
					try {
						await db.sql(`CREATE SCHEMA ${schema} AUTHORIZATION ${owner}`);
						// Counts the function's calls.
						await db.sql(`CREATE SEQUENCE ${schema}.calls`);
						await db.sql(`DROP INDEX ${index}`);
						await db.sql(`CREATE TYPE ${value} AS ENUM ('a', 'b')`);
						await db.sql(
							`CREATE FUNCTION ${schema}.compare(${value}, ${value}) RETURNS integer LANGUAGE plpgsql AS ` +
								`$$ BEGIN PERFORM pg_catalog.nextval('${schema}.calls'); RETURN pg_catalog.enum_cmp($1, $2); END $$`,
						);
						await db.sql(`ALTER FUNCTION ${schema}.compare(${value}, ${value}) OWNER TO ${owner}`);
						await db.sql(
							`CREATE OPERATOR CLASS ${schema}.key_order DEFAULT FOR TYPE ${value} USING btree AS ` +
								`FUNCTION 1 ${schema}.compare(${value}, ${value})`,
						);
						await db.sql(
							`ALTER TABLE ${table} ALTER COLUMN ${target.column} TYPE ${value} USING ${target.column}::${value}`,
						);
						await db.sql(target.rows(db));
						const outcome = await db.open({ createTable: true }).then(
							async store => {
								await store.drain();
								return "started";
							},
							(err: unknown) => String(err),
						);
						const [calls] = await db.sql(`SELECT is_called FROM ${schema}.calls`);
						const [built] = await db.sql(`SELECT pg_catalog.to_regclass('${index}') IS NOT NULL AS built`);
						expect({
							refused: outcome.includes("The store starts only on tables as") || outcome,
							called: calls?.is_called,
							built: built?.built,
						}).toEqual({ refused: true, called: false, built: false });
					} finally {
						await db.sql(`DROP TABLE IF EXISTS ${table}`);
						await db.sql(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
						await db.sql(`DROP ROLE IF EXISTS ${owner}`);
					}
				},
				30_000,
			);
		}

		// The outside check of the allow-list: `excluded`, a table name the store accepts, made the name `excluded` in its
		// upserts' updates ambiguous (42P09), so every claim, write and sweep there failed. The upserts now name their
		// target by an alias.
		it.skipIf(adapter !== "postgres")(
			"claims, writes, appends, sweeps and releases with a lease table or a session table named excluded",
			async () => {
				const expected = `${transcript(ID, "written")}appended\n`;
				const outcomes: Record<string, string> = {};
				for (const [name, tables] of [
					["lease table", { leaseTable: "excluded" }],
					["session table", { table: "excluded", leaseTable: "excluded_leases" }],
				] as const) {
					// A database of its own for each: the names are fixed, and no other case's or arm's table may hold them.
					await using database = await cliDatabase(adapter, url ?? "");
					await using db = await openLeaseDb(adapter, database.dsn);
					const file = sessionFile(db);
					outcomes[name] = await (async () => {
						const store = await db.open(tables);
						const release = await store.acquireSessionClaim?.(ID, file);
						if (typeof release !== "function") return "not claimed";
						await store.writeText(file, transcript(ID, "written"));
						const writer = store.openWriter(file);
						await writer.append("appended\n");
						await writer.close();
						await store.drain();
						await store.sweepExpiredLeases();
						release();
						await store.drain();
						const text = await store.readText(file);
						return text === expected ? "landed" : `read ${JSON.stringify(text)}`;
					})().catch((err: unknown) => String(err));
				}
				expect(outcomes).toEqual({ "lease table": "landed", "session table": "landed" });
			},
		);

		// MySQL lets no statement bound its INSERT's lock wait (SET_VAR refuses innodb_lock_wait_timeout); an acquire's
		// claim sets it on a connection it holds alone. At ffc66337 the claim's insert waited for the write's gap lock,
		// past the wait, and then claimed.
		it("bounds a claim behind a stalled write from a store that holds no claim by its wait", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holdMs = 10_000;
			const waitMs = 3000;
			let gate: GatedClient | undefined;
			const foreignFence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `);
			const writer = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, foreignFence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the writer's client was not gated");
			const file = sessionFile(db);
			gate.close();
			const written = writer.writeText(file, transcript(ID, "a write without a claim"));
			// The write found no fresh lease of the session and stays open for 10 s.
			await gate.paused();
			const stalledAt = performance.now();
			let letGoAt = Number.POSITIVE_INFINITY;
			setTimeout(() => {
				letGoAt = performance.now();
				gate?.open();
			}, holdMs);
			const claimer = await db.open({ lease: STILL });
			const release = await claimer.acquireSessionClaim?.(ID, file, { waitMs });
			const answeredAt = performance.now();
			await written;
			const outcome = {
				held: release === null ? "refused" : typeof release,
				answeredWithinWait: answeredAt - stalledAt < waitMs + LOCK_SLACK_MS,
				answeredAfterTheWriteWasLetGo: answeredAt >= letGoAt,
			};
			// Refused once the wait ends, the session held by the other process.
			expect(outcome).toEqual({
				held: "refused",
				answeredWithinWait: true,
				answeredAfterTheWriteWasLetGo: false,
			});
			release?.();
		}, 60_000);

		it(`refuses a write past the fence's lock bound and ${adapter === "postgres" ? "keeps" : "loses"} the claim`, async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const unlock = await db.lockLeaseRow(ID);
			let outcome: unknown;
			let elapsedMs = 0;
			try {
				const started = performance.now();
				outcome = await Promise.race([
					storage.writeText(file, transcript(ID, "while the row is locked")).then(
						() => "written",
						(err: unknown) => err,
					),
					Bun.sleep(10_000).then(() => "still waiting"),
				]);
				elapsedMs = performance.now() - started;
			} finally {
				await unlock();
			}
			expect({
				refused: adapter === "postgres" ? isSessionStoreOutage(outcome) : outcome instanceof SessionLeaseLostError,
				withinBound: elapsedMs < LOCK_SLACK_MS,
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({ refused: true, withinBound: true, lost: adapter !== "postgres" });
			if (adapter === "postgres") expect(outcome).toMatchObject({ cause: { errno: "55P03" } });
			await storage.drain().catch(() => undefined);
			expect((await db.row(file))?.content).toBe(transcript(ID, "before"));
			release?.();
		}, 30_000);

		it.skipIf(adapter !== "postgres")(
			"refuses an append past the fence's lock bound while keeping the claim and writing nothing",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				const release = await storage.acquireSessionClaim?.(ID, file);
				const warm = '{"type":"late","id":"l0"}\n';
				await storage.writeText(file, transcript(ID, "before"));
				const writer = storage.openWriter(file);
				await writer.append(warm);
				const stored = transcript(ID, "before") + warm;
				const unlock = await db.lockLeaseRow(ID);
				const started = performance.now();
				let error: unknown;
				try {
					error = await rejection(writer.append('{"type":"late","id":"l1"}\n'));
				} finally {
					await unlock();
				}
				const waitedMs = performance.now() - started;
				expect(isSessionStoreOutage(error)).toBe(true);
				expect(error).toMatchObject({ cause: { errno: "55P03" } });
				expect({ withinTheFenceBound: waitedMs >= 1900 && waitedMs < 4500 }).toEqual({ withinTheFenceBound: true });
				expect(storage.sessionClaimLost?.(ID)).toBe(false);
				await writer.close().catch(() => undefined);
				expect((await db.row(file))?.content).toBe(stored);
				release?.();
			},
			30_000,
		);

		it.skipIf(adapter !== "postgres")(
			"opens, claims, heartbeats, writes and releases as a login that owns none of the tables",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const role = `lease_agent_${process.pid}`;
				const parts = `${db.table}_parts`;
				const blobs = `${db.table}_blobs`;
				const refs = `${db.table}_refs`;
				// The owner makes the tables and the indexes from docs/session.md; the agent login
				// gets CREATE on the schema and row DML on the five tables, nothing more.
				for (const statement of [
					`CREATE TABLE ${db.table} (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms BIGINT NOT NULL, ` +
						"title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)",
					`CREATE TABLE ${parts} (path TEXT NOT NULL, start_offset BIGINT NOT NULL, content TEXT NOT NULL, ` +
						"PRIMARY KEY (path, start_offset))",
					`CREATE TABLE ${blobs} (sha256 TEXT PRIMARY KEY, content BYTEA NOT NULL, byte_len BIGINT NOT NULL, ` +
						"mime_type TEXT, created_ms BIGINT NOT NULL)",
					`CREATE TABLE ${refs} (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
					`CREATE INDEX ${db.table}_rhash ON ${refs} (sha256)`,
					`CREATE TABLE ${db.leaseTable} (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL, host TEXT NOT NULL, ` +
						"pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, heartbeat_at BIGINT NOT NULL)",
					`CREATE INDEX ${db.leaseTable}_holder ON ${db.leaseTable} (holder)`,
					`CREATE ROLE ${role} LOGIN`,
					`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`,
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${db.table}, ${parts}, ${blobs}, ${refs}, ${db.leaseTable} TO ${role}`,
				]) {
					await db.sql(statement);
				}
				const agentUrl = new URL(db.dsn);
				agentUrl.username = role;
				const client = new SQL(agentUrl.toString());
				try {
					const storage = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
						lease: SHORT,
					});
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await storage.writeText(file, transcript(ID, "written by the agent login"));
					await storage.drain();
					expect((await db.row(file))?.content).toContain("written by the agent login");
					await db.ageLease(ID, SHORT.expiryMs);
					await until(
						async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
						ROW_GUARD_MS,
					);
					release?.();
					await storage.drain();
					expect(await db.leases(ID)).toEqual([]);
				} finally {
					await client.end();
					await dropSessionStoreTables({ unsafe: query => db.sql(query) }, db.table, db.leaseTable);
					await db.sql(`REVOKE ALL ON SCHEMA public FROM ${role}`);
					await db.sql(`DROP ROLE IF EXISTS ${role}`);
				}
			},
			ROW_GUARD_MS,
		);

		it.skipIf(adapter !== "mysql")(
			"opens with the id table, claims, heartbeats, writes, finds the session by id and releases as a MySQL user with row access and CREATE on the six tables and no ALTER or INDEX",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const user = `lease_agent_${process.pid}`;
				// The user is made for the host the server sees for this client (USER()'s host part), not '%': an
				// account at a more specific host, such as MariaDB's anonymous ''@'localhost' that mariadb-install-db
				// makes, outranks 'user'@'%' (MySQL manual, "Access Control, Stage 1: Connection Verification").
				const [seen] = (await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{ host: string }>;
				const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
				// A fresh secret per run, so no fixed credential sits in the test.
				const secret = Bun.randomUUIDv7();
				const parts = `${db.table}_parts`;
				const blobs = `${db.table}_blobs`;
				const refs = `${db.table}_refs`;
				const ids = `${db.table}_ids`;
				const options = " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
				// Another user makes the six tables and their indexes from docs/session.md, the id table with its
				// session_id index among them; this user gets row access and CREATE on each, which
				// `CREATE TABLE IF NOT EXISTS` needs even on a table that exists, and neither ALTER nor INDEX, so the
				// server refuses any statement that needs one.
				for (const statement of [
					`CREATE TABLE ${db.table} (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, ` +
						"mtime_ms BIGINT NOT NULL, title TEXT NULL, title_source VARCHAR(16) NULL, " +
						"title_updated_at VARCHAR(64) NULL, byte_len BIGINT NULL, " +
						`write_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL)${options}`,
					`CREATE TABLE ${parts} (path VARCHAR(512) NOT NULL, start_offset BIGINT NOT NULL, ` +
						`content LONGTEXT NOT NULL, PRIMARY KEY (path, start_offset))${options}`,
					`CREATE TABLE ${blobs} (sha256 CHAR(64) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL, ` +
						`byte_len BIGINT NOT NULL, mime_type VARCHAR(127) NULL, created_ms BIGINT NOT NULL)${options}`,
					`CREATE TABLE ${refs} (path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, ` +
						`PRIMARY KEY (path, sha256), INDEX ${db.table}_rhash (sha256))${options}`,
					`CREATE TABLE ${ids} (path VARCHAR(512) NOT NULL PRIMARY KEY, session_id VARCHAR(255) NOT NULL, ` +
						`INDEX ${db.table}_sid (session_id))${options}`,
					`CREATE TABLE ${db.leaseTable} (session_id VARCHAR(512) NOT NULL PRIMARY KEY, holder VARCHAR(64) NOT NULL, ` +
						"host VARCHAR(255) NOT NULL, pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, " +
						`heartbeat_at BIGINT NOT NULL, INDEX ${db.leaseTable}_holder (holder))${options}`,
					`CREATE USER ${account} IDENTIFIED BY '${secret}'`,
					...[db.table, parts, blobs, refs, ids, db.leaseTable].map(
						table => `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON ${table} TO ${account}`,
					),
				]) {
					await db.sql(statement);
				}
				const agentUrl = new URL(db.dsn);
				agentUrl.username = user;
				agentUrl.password = secret;
				const client = new SQL(agentUrl.toString());
				try {
					const storage = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: true,
						lease: SHORT,
					});
					const file = sessionFile(db);
					const release = await storage.acquireSessionClaim?.(ID, file);
					expect(release).toBeFunction();
					await storage.writeText(file, transcript(ID, "written by the agent user"));
					await storage.drain();
					expect((await db.row(file))?.content).toContain("written by the agent user");
					// The id read finds the written session: a store that fell back to no-ids mode at start-up answers
					// undefined here.
					expect((await storage.findPathsById(ID))?.map(entry => entry.path)).toEqual([file]);
					await db.ageLease(ID, SHORT.expiryMs);
					await until(
						async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
						ROW_GUARD_MS,
					);
					release?.();
					await storage.drain();
					expect(await db.leases(ID)).toEqual([]);
				} finally {
					await client.end();
					await dropSessionStoreTables({ unsafe: query => db.sql(query) }, db.table, db.leaseTable);
					await db.sql(`DROP USER IF EXISTS ${account}`);
				}
			},
			ROW_GUARD_MS,
		);
	});
}

/**
 * A client of a database where another login made every table, column and
 * index the store needs: the catalog probes say so, and every statement the
 * store sends, on the client, in a transaction or on a reserved connection,
 * is recorded in `sent`.
 */
function ownerMadeSchemaClient(adapter: "postgres" | "mysql", sent: string[]): SqlSessionStorageClient {
	// The session table's columns as docs/session.md gives them; MySQL's has write_id, PostgreSQL's tag is xmin.
	const columns = [
		"path",
		"content",
		"mtime_ms",
		"title",
		"title_source",
		"title_updated_at",
		"byte_len",
		...(adapter === "mysql" ? ["write_id"] : []),
	].map(column_name => ({ column_name }));
	const idColumns = ["path", "session_id"].map(column_name => ({ column_name }));
	const answer = (sql: string, values?: unknown[]): SqlSessionStorageResult => {
		if (sql.includes(" AS column_name FROM ")) return String(values?.[0]).endsWith("_ids") ? idColumns : columns;
		// Every table is there, so PostgreSQL's start-up makes none.
		if (sql.startsWith("SELECT pg_catalog.to_regclass("))
			return [{ session: true, parts: true, lease: true, blobs: true, refs: true, ids: true }];
		if (sql === "SELECT VERSION() AS version") return [{ version: "8.4.13" }];
		// MySQL: the blob, reference and id tables' keys, and the id table's index, as docs/session.md gives them.
		if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
			const table = String(values?.[0]);
			if (table.endsWith("_ids")) return [{ name: "path" }];
			return table.endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }];
		}
		if (sql.includes("information_schema.STATISTICS")) return [{ name: "omp_session_files_sid" }];
		// The lease table's holder index exists, under the name the store gives it.
		if (sql.startsWith("SELECT i.indexrelid::text AS oid FROM pg_catalog.pg_index i")) return [{ oid: "1" }];
		if (sql.startsWith("SELECT c.oid::text AS oid, c.relkind::text AS kind")) {
			return [
				{ oid: "1", kind: "i", name: "public.omp_session_leases_holder", on_table: "public.omp_session_leases" },
			];
		}
		return [];
	};
	const executor: SqlSessionStorageTransaction = {
		async unsafe(sql, values): Promise<SqlSessionStorageResult> {
			sent.push(sql);
			return answer(sql, values);
		},
	};
	return {
		options: { adapter },
		unsafe: executor.unsafe,
		transaction: callback => callback(executor),
		async reserve() {
			return { ...executor, release() {}, async close() {} };
		},
	};
}

/**
 * The openings of the store's PostgreSQL transactions where the probe finds none of the conditional parameters, as
 * the fake's does: `BEGIN` and `SET LOCAL` of session settings, which any login may run.
 */
const NON_OWNER_OPENINGS: ReadonlySet<string> = new Set([
	pgOpening(
		"write",
		new Set(),
		postgresWriteIdleCapMs({ expiryMs: SESSION_LEASE_EXPIRY_MS, heartbeatMs: SESSION_LEASE_HEARTBEAT_MS }),
	),
	pgOpening("read", new Set()),
]);

/** What a login that owns none of the tables may run at start-up: no-op creates, reads, and transaction settings. */
const NON_OWNER_STARTUP: readonly RegExp[] = [
	/^CREATE TABLE IF NOT EXISTS /,
	/^COMMIT$/,
	// PostgreSQL: the probe of the opening's conditional parameters.
	/^SELECT name FROM pg_catalog\.pg_settings WHERE name IN \(/,
	/^SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'$/,
	/^SELECT pg_advisory_xact_lock\(\d+\)$/,
	/^SELECT (attname|column_name) AS column_name FROM /,
	/^SELECT pg_catalog\.to_regclass\((\$1| \$omp\$)/,
	/^SELECT i\.indexrelid::text AS oid FROM pg_catalog\.pg_index i /,
	/^SELECT c\.oid::text AS oid, c\.relkind::text AS kind, /,
	// The index load: plain columns of every session row, whichever columns it lists, and nothing after the table.
	/^SELECT path(?:, [a-z_]+)* FROM \S+$/,
	/^SELECT a\.attname AS name, a\.atttypid::text AS type_oid, /,
	/^SELECT 'trigger' AS kind, /,
	// PostgreSQL: the collation the parts' path column compares with, and the database's: one read-only
	// pg_catalog SELECT, matched whole so that nothing else rides under it.
	/^SELECT pg_catalog\.to_jsonb\(c\)::pg_catalog\.text AS collation, pg_catalog\.to_jsonb\(d\)::pg_catalog\.text AS database FROM pg_catalog\.pg_attribute a JOIN pg_catalog\.pg_collation c ON c\.oid = a\.attcollation JOIN pg_catalog\.pg_database d ON d\.datname = pg_catalog\.current_database\(\) WHERE a\.attrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND a\.attname = 'path' AND NOT a\.attisdropped$/,
	/^SELECT a\.attname::text AS name FROM pg_catalog\.pg_index i /,
	/^SELECT pg_catalog\.has_table_privilege\(/,
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam JOIN pg_catalog\.pg_opclass o ON o\.oid = i\.indclass\[0\] WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND o\.opcdefault AND i\.indcollation\[0\] = 'pg_catalog\."C"'::pg_catalog\.regcollation\) AS indexed$/,
	// PostgreSQL: whether the session table has an index on `path` in the C collation, for directory loads: one
	// read-only pg_catalog SELECT, matched whole.
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND i\.indcollation\[0\] IN \('pg_catalog\."C"'::pg_catalog\.regcollation, 'pg_catalog\."POSIX"'::pg_catalog\.regcollation\)\) AS indexed$/,
	/^SELECT EXISTS \(SELECT FROM pg_catalog\.pg_index i JOIN pg_catalog\.pg_attribute a ON a\.attrelid = i\.indrelid AND a\.attnum = i\.indkey\[0\] JOIN pg_catalog\.pg_class c ON c\.oid = i\.indexrelid JOIN pg_catalog\.pg_am m ON m\.oid = c\.relam JOIN pg_catalog\.pg_opclass o ON o\.oid = i\.indclass\[0\] WHERE i\.indrelid = pg_catalog\.to_regclass\((\$1| \$omp\$[^$]*\$omp\$ )\) AND i\.indexprs IS NULL AND i\.indpred IS NULL AND i\.indisvalid AND a\.attname = 'path' AND m\.amname = 'btree' AND o\.opcdefault AND i\.indcollation\[0\] = 'pg_catalog\."C"'::pg_catalog\.regcollation\) AS indexed$/,
	// PostgreSQL: what this login may make of the id table, read before it would make any.
	/^SELECT pg_catalog\.has_schema_privilege\(\$1, 'CREATE'\) AS can_create, /,
	// MySQL: the blob and reference tables' keys, and statements that change no row and need one privilege each.
	/^SELECT COLUMN_NAME AS name FROM information_schema\.KEY_COLUMN_USAGE /,
	// MySQL: the id table's indexes led by session_id.
	/^SELECT INDEX_NAME AS name FROM information_schema\.STATISTICS /,
	/^INSERT INTO \S+ \([a-z0-9_, ]+\) SELECT [a-z0-9_, ]+ FROM \S+ WHERE 1 = 0$/,
	/^DELETE FROM \S+ WHERE 1 = 0$/,
	/^UPDATE \S+ SET (path = path|sha256 = sha256) WHERE 1 = 0$/,
	// MySQL: whether the server has NOWAIT locking reads.
	/^SELECT VERSION\(\) AS version$/,
	// MySQL and MariaDB: the lock form the version picked, once, matching no row (a read a row grant allows).
	/^SELECT holder FROM \S+ WHERE session_id = \? AND holder = \? (FOR SHARE NOWAIT|LOCK IN SHARE MODE NOWAIT)$/,
	/^SET STATEMENT innodb_lock_wait_timeout = 1 FOR SELECT holder FROM \S+ WHERE false$/,
];

describe("SqlSessionStorage start-up on tables another login made", () => {
	for (const adapter of ["postgres", "mysql"] as const) {
		it(`sends no statement on ${adapter} that only the tables' owner may run`, async () => {
			const sent: string[] = [];
			await SqlSessionStorage.create({ client: ownerMadeSchemaClient(adapter, sent), claims: true });

			expect(
				sent.filter(sql => !NON_OWNER_OPENINGS.has(sql) && !NON_OWNER_STARTUP.some(allowed => allowed.test(sql))),
			).toEqual([]);
			// PostgreSQL looks first and makes nothing that is there; MySQL runs its no-op creates: the five tables, as
			// before, and the id table.
			expect(sent.filter(sql => sql.startsWith("CREATE TABLE IF NOT EXISTS "))).toHaveLength(
				adapter === "postgres" ? 0 : 6,
			);
		});
	}
});

describe.skipIf(!MYSQL57_URL)("SqlSessionStorage on MySQL 5.7", () => {
	it("refuses to claim sessions at start-up, naming the server version, since it can bound no lock wait", async () => {
		await using db = await openLeaseDb("mysql", MYSQL57_URL ?? "");
		const refused = await rejection(db.open());
		expect(String(refused)).toMatch(
			/SqlSessionStorage: claiming sessions needs MySQL 8\.0 or later, or MariaDB 10\.3 or later; this server is 5\.7\.\d+/,
		);
	}, 60_000);

	it("opens, writes and reads a session without claims, as before", async () => {
		await using db = await openLeaseDb("mysql", MYSQL57_URL ?? "");
		const storage = await db.open({ claims: false });
		const file = sessionFile(db);
		await storage.writeText(file, transcript(ID, "on 5.7"));
		await storage.drain();
		expect([storage.acquireSessionClaim, await storage.readText(file)]).toEqual([
			undefined,
			transcript(ID, "on 5.7"),
		]);
	}, 60_000);
});

/**
 * The MySQL-family servers the lock-refusal rows run on, with the
 * `innodb_rollback_on_timeout` each must have. With it ON a lock wait timeout
 * (error 1205, MariaDB's answer to a refused `NOWAIT` read too) rolls back the
 * whole transaction, not only the statement: nothing the store sends after it
 * in that transaction would be in a transaction, or hold a lock, any more.
 */
const ROLLBACK_ON_TIMEOUT_SERVERS = [
	{ setting: "OFF", url: LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url },
	{ setting: "ON", url: MYSQL_ROT_URL },
] as const;

for (const { setting, url } of ROLLBACK_ON_TIMEOUT_SERVERS) {
	describe.skipIf(!url)(
		`SqlSessionStorage lock reads that first meet another transaction's lock (MySQL family, innodb_rollback_on_timeout ${setting})`,
		() => {
			/** Fail unless `db`'s server has the setting these rows are for: a row on the wrong server proves nothing. */
			async function expectSetting(db: LeaseDb): Promise<void> {
				const [row] = await db.sql("SELECT @@GLOBAL.innodb_rollback_on_timeout AS rot");
				expect(Number(row?.rot)).toBe(setting === "ON" ? 1 : 0);
			}

			it("keeps a fence's share lock after its lock read met another transaction's lock, so a takeover waits for the write", async () => {
				await using db = await openLeaseDb("mysql", url ?? "");
				await expectSetting(db);
				let gate: GatedClient | undefined;
				const fence = new RegExp(
					`FROM ${db.leaseTable} WHERE session_id = \\? AND holder = \\? (FOR SHARE|LOCK IN SHARE MODE)`,
				);
				const owner = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, fence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				const file = sessionFile(db);
				const release = await owner.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				await owner.writeText(file, transcript(ID, "before"));
				await owner.drain();
				// The owner looks dead to the database clock, so a taker nothing makes wait takes the session at once.
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				// Another transaction holds the lease row for 300 ms, so the write's fence meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const written = owner.writeText(file, transcript(ID, "the owner's write")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The write is past its fence and holds its transaction open.
				const taker = await db.open({ lease: STILL });
				let settled = false;
				const takeover = (
					taker.acquireSessionClaim?.(ID, file, { waitMs: 10_000 }) ?? Promise.resolve(null)
				).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const takenWhileTheWriteWasOpen = settled;
				gate.open();
				const outcome = await written;
				const releaseTaker = await takeover;

				expect({ takenWhileTheWriteWasOpen, outcome, taken: typeof releaseTaker }).toEqual({
					takenWhileTheWriteWasOpen: false,
					outcome: "written",
					taken: "function",
				});
				release?.();
				releaseTaker?.();
			}, 30_000);

			it("keeps a claim's row lock after its lock read met another transaction's lock, so one claimant holds the session", async () => {
				await using db = await openLeaseDb("mysql", url ?? "");
				await expectSetting(db);
				const file = sessionFile(db);
				// A holder that died: its lease is stale on the database clock.
				const dead = await db.open({ lease: STILL });
				expect(await dead.acquireSessionClaim?.(ID, file)).toBeFunction();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				let gate: GatedClient | undefined;
				const lockRead = new RegExp(
					`^SELECT holder, CASE WHEN .* FROM ${db.leaseTable} WHERE session_id = \\? FOR UPDATE`,
				);
				const first = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, lockRead);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				// Another transaction holds the lease row for 300 ms, so the first claim's lock read meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const firstClaim = first.acquireSessionClaim?.(ID, file, { waitMs: 10_000 }) ?? Promise.resolve(null);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The first claimant read the stale lease and holds its transaction open, before it takes the row over.
				const second = await db.open({ lease: STILL });
				let settled = false;
				const secondClaim = (
					second.acquireSessionClaim?.(ID, file, { waitMs: 3000 }) ?? Promise.resolve(null)
				).finally(() => {
					settled = true;
				});
				await Bun.sleep(1500);
				const secondAnsweredWhileTheFirstHeldTheRow = settled;
				gate.open();
				const firstRelease = await firstClaim;
				const secondRelease = await secondClaim;

				expect({
					secondAnsweredWhileTheFirstHeldTheRow,
					first: typeof firstRelease,
					second: secondRelease === null ? "refused" : typeof secondRelease,
				}).toEqual({ secondAnsweredWhileTheFirstHeldTheRow: false, first: "function", second: "refused" });
				firstRelease?.();
				secondRelease?.();
			}, 30_000);

			it("keeps the share lock of a write to a session its store holds no claim on after its lock read met another transaction's lock, so a claim waits for the write", async () => {
				await using db = await openLeaseDb("mysql", url ?? "");
				await expectSetting(db);
				const file = sessionFile(db);
				// A holder that died: its lease row is there, and stale on the database clock.
				const dead = await db.open({ lease: STILL });
				expect(await dead.acquireSessionClaim?.(ID, file)).toBeFunction();
				await dead.writeText(file, transcript(ID, "before"));
				await dead.drain();
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				let gate: GatedClient | undefined;
				const foreignFence = new RegExp(`FROM ${db.leaseTable} WHERE session_id = \\? AND holder <> `);
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, foreignFence);
						return gate.client;
					},
				});
				if (!gate) throw new Error("expected a gated client");
				// Another transaction holds the lease row for 300 ms, so the write's fence meets its lock first.
				const unlock = await db.lockLeaseRow(ID);
				gate.close();
				const written = writer.writeText(file, transcript(ID, "a write without a claim")).then(
					() => "written",
					(err: unknown) => String(err),
				);
				setTimeout(() => void unlock(), 300);
				await gate.paused();

				// The write is past its fence and holds its transaction open; it is let go in 1.5 s.
				let letGoAt = Number.POSITIVE_INFINITY;
				setTimeout(() => {
					letGoAt = performance.now();
					gate?.open();
				}, 1500);
				const claimer = await db.open({ lease: STILL });
				const releaseClaim = await claimer.acquireSessionClaim?.(ID, file, { waitMs: 10_000 });
				const claimedAt = performance.now();
				const outcome = await written;

				expect({ held: typeof releaseClaim, claimedAfterTheWriteWasLetGo: claimedAt >= letGoAt, outcome }).toEqual({
					held: "function",
					claimedAfterTheWriteWasLetGo: true,
					outcome: "written",
				});
				releaseClaim?.();
			}, 30_000);
		},
	);
}

/** `client`, whose start-up read of the server's version answers `reported` instead. */
function reportingVersion(client: SqlSessionStorageClient, reported: string): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) =>
			query === "SELECT VERSION() AS version"
				? Promise.resolve([{ version: reported }])
				: client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

const MYSQL_URL = LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url;

describe.skipIf(!MYSQL_URL)(
	"SqlSessionStorage start-up on a MySQL-family server that reports another family's version",
	() => {
		it("refuses to claim sessions when the server rejects the lock syntax its reported version calls for, naming both", async () => {
			await using db = await openLeaseDb("mysql", MYSQL_URL ?? "");
			// MariaDB and MySQL 8 each reject the other's lock syntax; the check names the first form the server refuses.
			const reported = db.server === "mariadb" ? "8.0.36" : "10.11.6-MariaDB";
			const syntax = db.server === "mariadb" ? "FOR SHARE NOWAIT" : "LOCK IN SHARE MODE NOWAIT";

			const refused = String(
				await rejection(
					db.open({ wrap: client => reportingVersion(client as unknown as SqlSessionStorageClient, reported) }),
				),
			);
			// Control: the server's own version opens.
			const opened = await db.open();

			expect({
				namesTheVersion: refused.includes(`reports version ${reported}`),
				namesTheSyntax: refused.includes(syntax),
				opensUnderItsOwnVersion: typeof opened.acquireSessionClaim,
			}).toEqual({ namesTheVersion: true, namesTheSyntax: true, opensUnderItsOwnVersion: "function" });
		}, 60_000);
	},
);
