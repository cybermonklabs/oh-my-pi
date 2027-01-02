/**
 * The MySQL and MariaDB start-up table check (`SqlSessionStorageBackend.#checkMysqlTables`): start-up refuses each
 * table shape, and each connection setting, on which the store would act wrongly without an error, naming the table
 * and the problem; each row has a control that differs only in that shape, on which the store starts. Runs on the
 * server `OMP_TEST_SQL_MYSQL_URL` names (MySQL 8 or MariaDB), as root: each shape is made with root's DDL after a
 * store made the tables, and each login a row needs is made for the host the server sees for its client (see
 * `sql-session-lease-fixture.ts`) and dropped after.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, rejection, reserveWrapped, transcript } from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";

const URL = process.env.OMP_TEST_SQL_MYSQL_URL;

/**
 * What the rows need to know of the server `URL` names: its family, from its version, for the rows one family alone
 * has; whether it tells table names apart by case (`lower_case_table_names` 0); and whether MySQL's
 * `partial_revokes` is on.
 */
async function serverFacts(
	url: string,
): Promise<{ family: "mysql" | "mariadb"; exactNames: boolean; partialRevokes: boolean }> {
	const client = new SQL(url, { max: 1 });
	try {
		const [row] = (await client.unsafe("SELECT VERSION() AS version, @@lower_case_table_names AS lctn")) as Array<{
			version: unknown;
			lctn: unknown;
		}>;
		const revokes = (await client.unsafe("SHOW GLOBAL VARIABLES LIKE 'partial_revokes'")) as Array<{
			Value: unknown;
		}>;
		return {
			family: /mariadb/i.test(String(row?.version)) ? "mariadb" : "mysql",
			exactNames: String(row?.lctn) === "0",
			partialRevokes: /^(ON|1)$/i.test(String(revokes[0]?.Value ?? "")),
		};
	} finally {
		await client.end();
	}
}

const FACTS = URL ? await serverFacts(URL) : undefined;
const FAMILY = FACTS?.family;

/** The tables of one fixture, and a prefix for the extra objects a row makes. */
interface Names {
	session: string;
	parts: string;
	blobs: string;
	refs: string;
	ids: string;
	lease: string;
	x: string;
	/** The connection's database, as the catalog names it. */
	db: string;
}

/** What start-up reports for a shape: the whole list of problems, or a pattern of it. */
type Problems = string | RegExp;

interface ShapeRow {
	name: string;
	/** Root's statements that make the shape on the store's tables. */
	shape(n: Names): string[];
	/** Root's statements of the control: the same steps, ending on a shape the store accepts. */
	control(n: Names): string[];
	/** The problems start-up reports on the shape. */
	problems(n: Names): Problems;
	/** Root's statements that remove what the row made beside the store's tables, before they are dropped. */
	cleanup?(n: Names): string[];
	/** A statement run on the first connection the store reserves (the check's), for the shape and the control. */
	reserved?: { shape: string; control: string };
	/** The server family the row needs. */
	only?: "mariadb";
	/** The row needs a server that tells table names apart by case (`lower_case_table_names` 0). */
	exactNames?: true;
	/** The shape and the control each open a store that does not claim. */
	claims?: false;
}

/** The flags MariaDB 10.3 and 11.8 report for `ORACLE,STRICT_TRANS_TABLES`, but ORACLE itself. */
const ORACLE_FLAGS =
	"PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,STRICT_TRANS_TABLES," +
	"NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT";
/** What MariaDB 10.3 and 11.8 report for `ORACLE,STRICT_TRANS_TABLES`. */
const ORACLE_MODE = ORACLE_FLAGS.replace("IGNORE_SPACE,", "IGNORE_SPACE,ORACLE,");
const INNODB_NOTE = "which keeps the rows of a transaction that rolls back";
const AUTOCOMMIT_OFF =
	"the store's connection has autocommit OFF, so a statement the store runs outside its transactions opens one " +
	"that nothing commits";
/** A one-row upsert: the statement a client that counts rows found counts as changing the row it found. */
const UPSERT_ONE_ROW = /^INSERT INTO \S+ \([^)]*\) VALUES \([^)]*\) ON DUPLICATE KEY UPDATE /;
/** The refusal of a results set that converts nothing (`set`) beside `column` of `table` in `charset`. */
const unconverted = (set: string, table: string, column: string, charset: string, unlike: string): string =>
	`the store's connection has character_set_results ${set}, which sends each value in its column's set, and table ` +
	`${table} has column ${column} in character set ${charset}, ${unlike}, so ${READ_OTHER}`;
const NOT_UTF8 = "not utf8mb4, utf8mb3 or ascii";
const STORED_OTHER = "the bytes the server stores are not the UTF-8 the store sends and counts";
const READ_OTHER = "a read gets other characters than those stored";
const BINARY = "not a binary (_bin) one";
const CHILD_COLUMNS = "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL";
const NOT_WHOLE = "without each of its columns whole";
/** The database named as the connection's in capitals: another database where the server tells names apart by case. */
const capitalDb = (n: Names): string => `\`${n.db.toUpperCase()}\``;
/**
 * A table named as the session table in capitals, keyed as the session table, on MyISAM (its key within MyISAM's
 * 1,000 bytes).
 */
const capitalTwin = (n: Names): string =>
	`CREATE TABLE ${n.session.toUpperCase()} (path VARCHAR(100) ${CHILD_COLUMNS}, PRIMARY KEY (path)) ENGINE=MyISAM`;

/**
 * In the database named as the connection's in capitals: a table of the session table's name, and a table with a
 * cascading foreign key onto it (named apart from the row's other key: MariaDB's InnoDB keeps foreign key names
 * without case, so one name in both databases collides).
 */
const capitalDbTables = (n: Names): string[] => [
	`CREATE DATABASE ${capitalDb(n)}`,
	`CREATE TABLE ${capitalDb(n)}.${n.session} (path VARCHAR(512) ${CHILD_COLUMNS}, PRIMARY KEY (path)) ENGINE=InnoDB`,
	`CREATE TABLE ${capitalDb(n)}.${n.x}_child (p VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_twin_fk FOREIGN KEY (p) ` +
		`REFERENCES ${capitalDb(n)}.${n.session} (path) ON DELETE CASCADE ON UPDATE RESTRICT) ENGINE=InnoDB`,
];

const ROWS: readonly ShapeRow[] = [
	// 1. Engine and table type.
	{
		name: "a blob table on MyISAM",
		shape: n => [`ALTER TABLE ${n.blobs} ENGINE=MyISAM`],
		control: n => [`ALTER TABLE ${n.blobs} ENGINE=InnoDB`],
		problems: n => `table ${n.blobs} has storage engine MyISAM, not InnoDB, ${INNODB_NOTE}`,
	},
	{
		name: "a parts table that is a view",
		shape: n => [`RENAME TABLE ${n.parts} TO ${n.x}_base`, `CREATE VIEW ${n.parts} AS SELECT * FROM ${n.x}_base`],
		control: n => [`CREATE VIEW ${n.x}_view AS SELECT * FROM ${n.parts}`],
		problems: n => `table ${n.parts} is a view, not a base table, so the check cannot see the table under it`,
		cleanup: n => [
			`DROP VIEW IF EXISTS ${n.x}_view`,
			`DROP VIEW IF EXISTS ${n.parts}`,
			`DROP TABLE IF EXISTS ${n.x}_base`,
		],
	},
	{
		name: "a system-versioned session table",
		only: "mariadb",
		shape: n => [`ALTER TABLE ${n.session} ADD SYSTEM VERSIONING`],
		control: n => [
			`ALTER TABLE ${n.session} ADD SYSTEM VERSIONING`,
			`ALTER TABLE ${n.session} DROP SYSTEM VERSIONING`,
		],
		problems: n =>
			`table ${n.session} has system versioning, whose history keeps every row the store deletes or changes`,
	},
	// The lease table is checked for a store that does not claim too: it writes no lease, but its readLease looks
	// one up by its session id, which a case-insensitive collation finds for another id.
	{
		name: "a case-insensitive lease session_id, for a store that does not claim",
		shape: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
		],
		claims: false,
		problems: n => `table ${n.lease} has column session_id in collation utf8mb4_general_ci, ${BINARY}`,
	},
	// 2. A temporary table that hides a store table on the store's connection.
	{
		name: "a temporary table named as the reference table on the store's connection",
		shape: () => [],
		control: () => [],
		reserved: {
			shape: "CREATE TEMPORARY TABLE {refs} (x INT)",
			control: "CREATE TEMPORARY TABLE {x}_tmp (x INT)",
		},
		// The check closes that connection rather than give it back, so no later statement meets the temporary table.
		problems: n => `table ${n.refs} is hidden by a temporary table of that name on the store's connection`,
	},
	// 3. Declared column types, and a declared column that is missing.
	{
		name: "a FLOAT mtime_ms",
		shape: n => [`ALTER TABLE ${n.session} MODIFY mtime_ms FLOAT NOT NULL`],
		control: n => [`ALTER TABLE ${n.session} MODIFY mtime_ms BIGINT NOT NULL`],
		problems: n => `table ${n.session} has column mtime_ms of type float, not bigint`,
	},
	{
		name: "a VARBINARY lease session_id",
		shape: n => [`ALTER TABLE ${n.lease} MODIFY session_id VARBINARY(512) NOT NULL`],
		control: n => [`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) NOT NULL`],
		problems: n => `table ${n.lease} has column session_id of type varbinary, not varchar`,
	},
	{
		name: "a session table without title_updated_at",
		shape: n => [`ALTER TABLE ${n.session} DROP COLUMN title_updated_at`],
		control: n => [
			`ALTER TABLE ${n.session} DROP COLUMN title_updated_at`,
			`ALTER TABLE ${n.session} ADD COLUMN title_updated_at VARCHAR(64) NULL`,
		],
		problems: n => `table ${n.session} has no column title_updated_at`,
	},
	// 3b. The character set of the columns whose bytes the store counts.
	{
		name: "a latin1 parts content",
		shape: n => [`ALTER TABLE ${n.parts} MODIFY content LONGTEXT CHARACTER SET latin1 NOT NULL`],
		// utf8 (utf8mb3, as MySQL 8.4 and MariaDB 11.8 name it) stores each character it has in its UTF-8 bytes.
		control: n => [`ALTER TABLE ${n.parts} MODIFY content LONGTEXT CHARACTER SET utf8 NOT NULL`],
		problems: n => `table ${n.parts} has column content in character set latin1, not utf8mb4, utf8mb3 or ascii`,
	},
	// A key the store compares byte for byte and whose bytes it counts: in latin1 a path such as `café` is stored in
	// other bytes than the UTF-8 the store counts, and a delete's range over the directory misses the rows under it.
	{
		name: "a latin1 session path in a binary collation",
		shape: n => [
			`ALTER TABLE ${n.session} MODIFY path VARCHAR(512) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.session} MODIFY path VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
		],
		problems: n => `table ${n.session} has column path in character set latin1, not utf8mb4, utf8mb3 or ascii`,
	},
	{
		name: "a latin1 id table session_id in a binary collation",
		shape: n => [
			`ALTER TABLE ${n.ids} MODIFY session_id VARCHAR(255) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.ids} MODIFY session_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
		],
		problems: n => `table ${n.ids} has column session_id in character set latin1, not utf8mb4, utf8mb3 or ascii`,
	},
	// 4. Binary collations on the compared columns.
	{
		name: "a case-insensitive session path",
		shape: n => [
			`ALTER TABLE ${n.session} MODIFY path VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.session} MODIFY path VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
		],
		problems: n => `table ${n.session} has column path in collation utf8mb4_general_ci, ${BINARY}`,
	},
	{
		name: "a case-insensitive lease session_id",
		shape: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
		],
		problems: n => `table ${n.lease} has column session_id in collation utf8mb4_general_ci, ${BINARY}`,
	},
	// 5. No default, and no generated value, on the title columns the session table's append leaves out.
	{
		name: "a default on title_source",
		shape: n => [`ALTER TABLE ${n.session} ALTER COLUMN title_source SET DEFAULT 'manual'`],
		// MariaDB reports DEFAULT NULL as the text NULL, MySQL as no value: both are no default.
		control: n => [`ALTER TABLE ${n.session} ALTER COLUMN title_source SET DEFAULT NULL`],
		problems: n => `table ${n.session} has a default on column title_source`,
	},
	{
		name: "a generated title",
		shape: n => [
			`ALTER TABLE ${n.session} DROP COLUMN title`,
			`ALTER TABLE ${n.session} ADD COLUMN title TEXT GENERATED ALWAYS AS ('invented') VIRTUAL`,
		],
		control: n => [
			`ALTER TABLE ${n.session} DROP COLUMN title`,
			`ALTER TABLE ${n.session} ADD COLUMN title TEXT NULL`,
		],
		problems: n => `table ${n.session} has a generated value on column title`,
	},
	// 6. The primary key, whole, as the one unique index, or beside another that holds each of its columns whole
	// (two rows such an index finds equal, the key finds equal first).
	{
		name: "a unique index on mtime_ms",
		shape: n => [`CREATE UNIQUE INDEX ${n.x}_um ON ${n.session} (mtime_ms)`],
		control: n => [`CREATE INDEX ${n.x}_um ON ${n.session} (mtime_ms)`],
		problems: n => `table ${n.session} has unique index ${n.x}_um besides the primary key, ${NOT_WHOLE}`,
	},
	{
		name: "a unique index on a prefix of path and mtime_ms",
		shape: n => [`CREATE UNIQUE INDEX ${n.x}_up ON ${n.session} (path(8), mtime_ms)`],
		control: n => [`CREATE UNIQUE INDEX ${n.x}_up ON ${n.session} (mtime_ms, path)`],
		problems: n => `table ${n.session} has unique index ${n.x}_up besides the primary key, ${NOT_WHOLE}`,
	},
	{
		name: "an id table keyed on a prefix of path",
		shape: n => [`ALTER TABLE ${n.ids} DROP PRIMARY KEY, ADD PRIMARY KEY (path(100))`],
		control: n => [`ALTER TABLE ${n.ids} DROP PRIMARY KEY, ADD PRIMARY KEY (path)`],
		problems: n => `table ${n.ids} has a primary key on a prefix of column path (100 characters)`,
	},
	{
		name: "a lease table keyed on session_id and holder",
		shape: n => [`ALTER TABLE ${n.lease} DROP PRIMARY KEY, ADD PRIMARY KEY (session_id, holder)`],
		control: n => [`ALTER TABLE ${n.lease} DROP PRIMARY KEY, ADD PRIMARY KEY (session_id)`],
		problems: n => `table ${n.lease} has primary key (session_id, holder), not (session_id)`,
	},
	{
		name: "a blob table without its primary key",
		shape: n => [`ALTER TABLE ${n.blobs} DROP PRIMARY KEY`],
		control: n => [`ALTER TABLE ${n.blobs} DROP PRIMARY KEY`, `ALTER TABLE ${n.blobs} ADD PRIMARY KEY (sha256)`],
		problems: n => `table ${n.blobs} has no primary key`,
	},
	// A catalog row is of the table of exactly its name where the server tells names apart by case: MariaDB's catalog
	// also answers `TABLE_NAME IN (…)` for a table whose name differs only in case. That table is on MyISAM, so a
	// check that took its rows for the session table's would refuse the control too.
	{
		name: "a session table without its primary key beside a table of its name in capitals that has one",
		exactNames: true,
		shape: n => [`ALTER TABLE ${n.session} DROP PRIMARY KEY`, capitalTwin(n)],
		control: n => [capitalTwin(n)],
		problems: n => `table ${n.session} has no primary key`,
		cleanup: n => [`DROP TABLE IF EXISTS ${n.session.toUpperCase()}`],
	},
	// 7. Foreign keys onto store tables.
	{
		name: "a foreign key onto the lease table",
		shape: n => [
			`CREATE TABLE ${n.x}_child (sid VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_fk FOREIGN KEY (sid) ` +
				`REFERENCES ${n.lease} (session_id) ON DELETE RESTRICT ON UPDATE RESTRICT) ENGINE=InnoDB`,
		],
		// The same key onto the session table, with the same rules, is a stated limit (1451 at the delete).
		control: n => [
			`CREATE TABLE ${n.x}_child (sid VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_fk FOREIGN KEY (sid) ` +
				`REFERENCES ${n.session} (path) ON DELETE RESTRICT ON UPDATE RESTRICT) ENGINE=InnoDB`,
		],
		problems: n => `table ${n.lease} has foreign key ${n.x}_fk of table ${n.db}.${n.x}_child referencing it`,
		cleanup: n => [`DROP TABLE IF EXISTS ${n.x}_child`],
	},
	{
		name: "a cascading foreign key onto the session table",
		shape: n => [
			`CREATE TABLE ${n.x}_child (p VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_fk FOREIGN KEY (p) ` +
				`REFERENCES ${n.session} (path) ON DELETE CASCADE ON UPDATE RESTRICT) ENGINE=InnoDB`,
		],
		control: n => [
			`CREATE TABLE ${n.x}_child (p VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_fk FOREIGN KEY (p) ` +
				`REFERENCES ${n.session} (path) ON DELETE RESTRICT ON UPDATE RESTRICT) ENGINE=InnoDB`,
		],
		problems: n =>
			`table ${n.session} has foreign key ${n.x}_fk of table ${n.db}.${n.x}_child referencing it ON DELETE CASCADE ON UPDATE RESTRICT`,
		cleanup: n => [`DROP TABLE IF EXISTS ${n.x}_child`],
	},
	// MariaDB's foreign key view also answers `UNIQUE_CONSTRAINT_SCHEMA = DATABASE()` for a database whose name differs
	// only in case: a key there onto a table of the session table's name references no store table.
	{
		name: "a cascading foreign key onto the session table beside one in a database of its name in capitals",
		exactNames: true,
		shape: n => [
			...capitalDbTables(n),
			`CREATE TABLE ${n.x}_child (p VARCHAR(512) ${CHILD_COLUMNS}, CONSTRAINT ${n.x}_fk FOREIGN KEY (p) ` +
				`REFERENCES ${n.session} (path) ON DELETE CASCADE ON UPDATE RESTRICT) ENGINE=InnoDB`,
		],
		control: n => capitalDbTables(n),
		problems: n =>
			`table ${n.session} has foreign key ${n.x}_fk of table ${n.db}.${n.x}_child referencing it ON DELETE CASCADE ON UPDATE RESTRICT`,
		cleanup: n => [`DROP TABLE IF EXISTS ${n.x}_child`, `DROP DATABASE IF EXISTS ${capitalDb(n)}`],
	},
	// 8. Triggers the login can see.
	{
		name: "a trigger on the reference table",
		shape: n => [
			`CREATE TRIGGER ${n.x}_trg BEFORE INSERT ON ${n.refs} FOR EACH ROW SET NEW.sha256 = LOWER(NEW.sha256)`,
		],
		control: n => [
			`CREATE TABLE ${n.x}_other (sha256 CHAR(64) NOT NULL) ENGINE=InnoDB`,
			`CREATE TRIGGER ${n.x}_trg BEFORE INSERT ON ${n.x}_other FOR EACH ROW SET NEW.sha256 = LOWER(NEW.sha256)`,
		],
		problems: n => `table ${n.refs} has trigger ${n.x}_trg`,
		cleanup: n => [`DROP TABLE IF EXISTS ${n.x}_other`],
	},
	// 10. The settings of the store's connection.
	{
		name: "sql_mode without strict mode",
		shape: () => [],
		control: () => [],
		reserved: {
			shape: "SET SESSION sql_mode = ''",
			control: "SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'",
		},
		problems: () =>
			"the store's connection has sql_mode '', without STRICT_TRANS_TABLES or STRICT_ALL_TABLES, so a value too " +
			"long for its column is cut short without an error",
	},
	// MariaDB's ORACLE mode makes length() count characters, where the store counts bytes. The control holds every
	// other flag ORACLE sets, under which length() counts bytes.
	{
		name: "sql_mode with ORACLE",
		only: "mariadb",
		shape: () => [],
		control: () => [],
		reserved: {
			shape: "SET SESSION sql_mode = 'ORACLE,STRICT_TRANS_TABLES'",
			control: `SET SESSION sql_mode = '${ORACLE_FLAGS}'`,
		},
		problems: () =>
			`the store's connection has sql_mode '${ORACLE_MODE}', with ORACLE, under which length() counts characters ` +
			"where the store counts bytes, so a read from an offset and the title search miss text without an error",
	},
	{
		name: "autocommit off",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET SESSION autocommit = 0", control: "SET SESSION autocommit = 1" },
		problems: () =>
			"the store's connection has autocommit OFF, so a statement the store runs outside its transactions opens " +
			"one that nothing commits",
	},
	// A SELECT with no LIMIT of its own returns at most sql_select_limit rows, without an error: at 128 the title
	// search returned 128 of 132 matching titles on MySQL 8.4 and MariaDB 11.8.
	{
		name: "sql_select_limit below its default",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET SESSION sql_select_limit = 128", control: "SET SESSION sql_select_limit = DEFAULT" },
		problems: () =>
			"the store's connection has sql_select_limit 128, so a read with no LIMIT of its own returns at most that " +
			"many rows without an error",
	},
	{
		name: "READ UNCOMMITTED",
		shape: () => [],
		control: () => [],
		reserved: {
			shape: "SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
			control: "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
		},
		problems: () =>
			"the store's connection has the isolation level READ-UNCOMMITTED, under which a read sees rows another " +
			"transaction has not committed",
	},
	// The character sets the server reads what the store sends in, and sends what it reads in.
	{
		name: "a connection in latin1",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET NAMES latin1", control: "SET NAMES utf8mb4" },
		problems: () =>
			[
				`the store's connection has character_set_client latin1, not utf8mb4, so ${STORED_OTHER}`,
				`the store's connection has character_set_connection latin1, not utf8mb4, so ${STORED_OTHER}`,
				`the store's connection has character_set_results latin1, not utf8mb4, so ${READ_OTHER}`,
			].join("; "),
	},
	{
		name: "a connection whose results are in latin1",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET character_set_results = latin1", control: "SET character_set_results = utf8mb4" },
		problems: () => `the store's connection has character_set_results latin1, not utf8mb4, so ${READ_OTHER}`,
	},
	{
		name: "a connection whose client set is latin1",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET character_set_client = latin1", control: "SET character_set_client = utf8mb4" },
		problems: () => `the store's connection has character_set_client latin1, not utf8mb4, so ${STORED_OTHER}`,
	},
	{
		name: "a connection that converts to latin1",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET character_set_connection = latin1", control: "SET character_set_connection = utf8mb4" },
		problems: () => `the store's connection has character_set_connection latin1, not utf8mb4, so ${STORED_OTHER}`,
	},
	// A results set of NULL converts nothing: each value a read returns comes in its column's set, which is UTF-8 on
	// the store's own tables, and not on a title column another set holds (the check leaves `title` in any set).
	{
		name: "a connection with no results set beside a latin1 title",
		shape: n => [`ALTER TABLE ${n.session} MODIFY title TEXT CHARACTER SET latin1 NULL`],
		control: n => [`ALTER TABLE ${n.session} MODIFY title TEXT CHARACTER SET utf8mb4 NULL`],
		reserved: { shape: "SET character_set_results = NULL", control: "SET character_set_results = NULL" },
		problems: n => unconverted("NULL", n.session, "title", "latin1", NOT_UTF8),
	},
	// Only a column a read returns counts: a latin1 lease host is refused, a latin1 blob mime_type, which no read
	// returns, is not.
	{
		name: "a connection with no results set beside a latin1 lease host",
		shape: n => [`ALTER TABLE ${n.lease} MODIFY host VARCHAR(255) CHARACTER SET latin1 NOT NULL`],
		control: n => [`ALTER TABLE ${n.blobs} MODIFY mime_type VARCHAR(127) CHARACTER SET latin1 NULL`],
		reserved: { shape: "SET character_set_results = NULL", control: "SET character_set_results = NULL" },
		problems: n => unconverted("NULL", n.lease, "host", "latin1", NOT_UTF8),
	},
	// A digest holds hex digits alone, which every set but the wide ones stores as ASCII does: a blob table in
	// latin1 reads back the digests it stored, one whose sha256 is in utf16 does not.
	{
		name: "a connection with no results set beside a utf16 blob digest",
		shape: n => [`ALTER TABLE ${n.blobs} MODIFY sha256 CHAR(64) CHARACTER SET utf16 COLLATE utf16_bin NOT NULL`],
		control: n => [
			`ALTER TABLE ${n.blobs} MODIFY sha256 CHAR(64) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL, ` +
				"MODIFY mime_type VARCHAR(127) CHARACTER SET latin1 NULL",
		],
		reserved: { shape: "SET character_set_results = NULL", control: "SET character_set_results = NULL" },
		problems: n => unconverted("NULL", n.blobs, "sha256", "utf16", "which stores a hex digit in more than one byte"),
	},
	// Binary results convert nothing either, but mark each value of a binary collation, every key among them, as
	// bytes: the client returns a `Buffer` where the store reads a path.
	{
		name: "a connection with binary results",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET character_set_results = binary", control: "SET character_set_results = utf8mb4" },
		problems: () =>
			"the store's connection has character_set_results binary, not utf8mb4, so a read gets each value of a " +
			"binary collation, every key among them, as bytes",
	},
];

/** Privileges a row grants its login on each store table. */
interface LoginGrants {
	/** On the session, parts, blob, reference and id tables. */
	store: string;
	/** On the lease table. */
	lease: string;
}

const DML = "SELECT, INSERT, UPDATE, DELETE";

interface LoginRow {
	name: string;
	shape: LoginGrants;
	control: LoginGrants;
	problems(n: Names): Problems;
}

const LEASE_COLUMNS = "session_id, holder, host, pid, acquired_at, heartbeat_at";

// 9. What the login may do on the lease table: each row's login holds TRIGGER, so no trigger warning interferes.
const LOGIN_ROWS: readonly LoginRow[] = [
	{
		name: "a login that cannot delete from the lease table",
		shape: { store: `${DML}, TRIGGER`, lease: "SELECT, INSERT, UPDATE, TRIGGER" },
		control: { store: `${DML}, TRIGGER`, lease: `${DML}, TRIGGER` },
		problems: n => new RegExp(`^the store's login cannot DELETE on table ${n.lease} \\(.+\\)$`),
	},
	{
		name: "a login that cannot insert into the lease table",
		shape: { store: `${DML}, TRIGGER`, lease: "SELECT, UPDATE, DELETE, TRIGGER" },
		control: { store: `${DML}, TRIGGER`, lease: `${DML}, TRIGGER` },
		problems: n => new RegExp(`^the store's login cannot INSERT on table ${n.lease} \\(.+\\)$`),
	},
	{
		name: "a login that may update every lease column but heartbeat_at",
		shape: {
			store: `${DML}, TRIGGER`,
			lease: "SELECT, INSERT, DELETE, TRIGGER, UPDATE (session_id, holder, host, pid, acquired_at)",
		},
		control: { store: `${DML}, TRIGGER`, lease: `SELECT, INSERT, DELETE, TRIGGER, UPDATE (${LEASE_COLUMNS})` },
		problems: n => new RegExp(`^the store's login cannot UPDATE on table ${n.lease} \\(.+\\)$`),
	},
	{
		name: "a login that may read every lease column but host",
		shape: {
			store: `${DML}, TRIGGER`,
			lease: "INSERT, UPDATE, DELETE, TRIGGER, SELECT (session_id, holder, pid, acquired_at, heartbeat_at)",
		},
		control: { store: `${DML}, TRIGGER`, lease: `INSERT, UPDATE, DELETE, TRIGGER, SELECT (${LEASE_COLUMNS})` },
		problems: n => new RegExp(`^the store's login cannot SELECT on table ${n.lease} \\(.+\\)$`),
	},
];

const TRIGGER_WARNING = "triggers not checked; provisioning must check";

/** The names of `db`'s tables, and its database. */
async function names(db: LeaseDb): Promise<Names> {
	const [row] = await db.sql("SELECT DATABASE() AS db");
	return {
		session: db.table,
		parts: `${db.table}_parts`,
		blobs: `${db.table}_blobs`,
		refs: `${db.table}_refs`,
		ids: `${db.table}_ids`,
		lease: db.leaseTable,
		x: `${db.table}_x`,
		db: String(row?.db),
	};
}

/** `template` with `{role}` replaced by that table's name. */
function fill(template: string, n: Names): string {
	return template.replace(/\{(\w+)\}/g, (_match, key: keyof Names) => n[key]);
}

/** A call that ends a reserved connection: give it back (`release`) or close it. */
type ReservedEnd = "release" | "close";

/** A client wrapper from {@link firstReserved}, and what it saw of the first connection the store reserved. */
interface FirstReserved {
	wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
	/** The calls that ended that connection, in order. */
	ends: ReservedEnd[];
	/** The statements the store sent on it. */
	sent: string[];
	/** The statements the store sent elsewhere: through the client, in its transactions and on other reservations. */
	elsewhere: string[];
	/** The late close of the connection a close that failed left open. */
	closedLate?: Promise<void>;
	/** The calls the store made on the client after that close failed. */
	afterClose: string[];
}

/**
 * How long after a close that fails and closes nothing the connection is closed: a stand-in for one that never is,
 * within which a store that asks the client for another connection, on a pool of one, waits.
 */
const CLOSED_LATE_MS = 2_000;

/**
 * A client whose first reserved connection, the start-up check's, runs `statement` before the store gets it; with
 * `fails`, that call on it fails: a release that fails gives nothing back; a close that fails closes the connection
 * first, and with `closeThrows` it throws at once rather than reject; `"close-unclosed"`, a close that rejects and
 * closes nothing then, closes the connection {@link CLOSED_LATE_MS} later (`closedLate`), and lists each call the
 * store makes on the client after it in `afterClose`. With `readFails`, the statement it matches on that connection
 * is refused.
 */
function firstReserved(
	options: { statement?: string; fails?: ReservedEnd | "close-unclosed"; closeThrows?: true; readFails?: RegExp } = {},
): FirstReserved {
	const seen: FirstReserved = { wrap: client => client, ends: [], sent: [], elsewhere: [], afterClose: [] };
	const asked = (call: string): void => {
		if (seen.closedLate) seen.afterClose.push(call);
	};
	const recorded = (list: string[], executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			list.push(query);
			return executor.unsafe(query, values);
		},
	});
	seen.wrap = client => {
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error("the fixture's MySQL client has no reserve()");
		let due = true;
		return {
			options: client.options,
			unsafe: (query, values) => {
				asked("unsafe");
				return recorded(seen.elsewhere, client).unsafe(query, values);
			},
			transaction: callback => {
				asked("transaction");
				return client.transaction(transaction => callback(recorded(seen.elsewhere, transaction)));
			},
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				asked("reserve");
				const connection = await reserve();
				if (!due) {
					return {
						unsafe: recorded(seen.elsewhere, connection).unsafe,
						release: () => connection.release(),
						close: () => connection.close(),
					};
				}
				due = false;
				if (options.statement) await connection.unsafe(options.statement);
				const onIt = recorded(seen.sent, connection);
				return {
					unsafe: (query, values) =>
						options.readFails?.test(query)
							? (onIt.unsafe(query, values), Promise.reject(new Error("read failed (injected)")))
							: onIt.unsafe(query, values),
					release: () => {
						seen.ends.push("release");
						if (options.fails === "release") return Promise.reject(new Error("release failed (injected)"));
						return connection.release();
					},
					close: () => {
						seen.ends.push("close");
						if (options.fails === "close-unclosed") {
							seen.closedLate = Bun.sleep(CLOSED_LATE_MS).then(() => connection.close());
							return Promise.reject(new Error("close failed (injected)"));
						}
						if (options.closeThrows) {
							void connection.close();
							throw new Error("close threw (injected)");
						}
						return connection.close().then(() => {
							if (options.fails === "close") throw new Error("close failed (injected)");
						});
					},
				};
			},
		};
	};
	return seen;
}

/** The problems a start-up error lists, between its prefix and the sentence that follows them. */
function listed(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const match = /^SqlSessionStorage: (.*)\. The store starts only on InnoDB tables as /s.exec(message);
	return match?.[1] ?? `(not the table check's refusal) ${message}`;
}

function expectProblems(error: unknown, problems: Problems): void {
	if (typeof problems === "string") expect(listed(error)).toBe(problems);
	else expect(listed(error)).toMatch(problems);
}

/** A fixture with the store's tables made, and `run` on it; `cleanup` statements run before the tables go. */
async function withTables(run: (db: LeaseDb, n: Names) => Promise<void>, cleanup: (n: Names) => string[] = () => []) {
	await using db = await openLeaseDb("mysql", URL ?? "");
	const n = await names(db);
	await (await db.open({ claims: false })).drain();
	try {
		await run(db, n);
	} finally {
		for (const statement of cleanup(n)) await db.sql(statement);
	}
}

/** The account `login` names, for the host the server sees for the fixture's client. */
async function loginUser(db: LeaseDb, login: string): Promise<string> {
	const [row] = await db.sql("SELECT USER() AS user");
	return `'${login}'@'${String(row?.user).split("@").at(-1)}'`;
}

/** A login on `db`'s tables with `grants`, made for the host the server sees for its client; its DSN. */
async function makeLogin(db: LeaseDb, n: Names, login: string, grants: LoginGrants): Promise<string> {
	const user = await loginUser(db, login);
	await db.sql(`DROP USER IF EXISTS ${user}`);
	await db.sql(`CREATE USER ${user}`);
	for (const table of [n.session, n.parts, n.blobs, n.refs, n.ids]) {
		await db.sql(`GRANT ${grants.store} ON ${table} TO ${user}`);
	}
	await db.sql(`GRANT ${grants.lease} ON ${n.lease} TO ${user}`);
	const url = new globalThis.URL(db.dsn);
	url.username = login;
	url.password = "";
	return url.toString();
}

async function dropLogin(db: LeaseDb, login: string): Promise<void> {
	await db.sql(`DROP USER IF EXISTS ${await loginUser(db, login)}`);
}

/** A login name of its own for one case: MySQL 8 takes at most 32 characters. */
function loginName(): string {
	return `shape_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

describe.skipIf(!URL)("SqlSessionStorage MySQL start-up table check", () => {
	// Root holds TRIGGER by a grant on all databases, which is no proof where MySQL's partial_revokes is on.
	it("starts on the tables it made, as root, warning of triggers only where partial_revokes is on", async () => {
		const warn = vi.spyOn(logger, "warn");
		try {
			await withTables(async (db, n) => {
				warn.mockClear();
				await db.open({ createTable: false });
				const warned = warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING));
				expect(warned.map(([, fields]) => fields)).toEqual(
					FACTS?.partialRevokes ? [{ tables: [n.session, n.parts, n.blobs, n.refs, n.lease, n.ids] }] : [],
				);
			});
		} finally {
			warn.mockRestore();
		}
	}, 60_000);

	for (const row of ROWS) {
		const skipped =
			(row.only !== undefined && row.only !== FAMILY) || (row.exactNames === true && FACTS?.exactNames !== true);
		describe(row.name, () => {
			it.skipIf(skipped)(
				"is refused at start-up, naming the table and the problem",
				async () => {
					await withTables(async (db, n) => {
						for (const statement of row.shape(n)) await db.sql(statement);
						const reserved = row.reserved ? firstReserved({ statement: fill(row.reserved.shape, n) }) : undefined;
						const refused = await rejection(
							db.open({
								createTable: false,
								...(row.claims === false ? { claims: false } : {}),
								...(reserved ? { wrap: reserved.wrap } : {}),
							}),
						);
						expectProblems(refused, row.problems(n));
						// The check's connection, found unfit, is closed rather than given back to the pool.
						if (reserved) expect(reserved.ends).toEqual(["close"]);
					}, row.cleanup);
				},
				60_000,
			);

			it.skipIf(skipped)(
				"control: the same steps ending on a shape the store takes start",
				async () => {
					await withTables(async (db, n) => {
						for (const statement of row.control(n)) await db.sql(statement);
						const reserved = row.reserved
							? firstReserved({ statement: fill(row.reserved.control, n) })
							: undefined;
						const storage = await db.open({
							createTable: false,
							...(row.claims === false ? { claims: false } : {}),
							...(reserved ? { wrap: reserved.wrap } : {}),
						});
						expect(storage.adapter).toBe("mysql");
						if (reserved) expect(reserved.ends).toEqual(["release"]);
					}, row.cleanup);
				},
				60_000,
			);
		});
	}

	for (const row of LOGIN_ROWS) {
		describe(row.name, () => {
			it("is refused at start-up, naming the lease table and the privilege", async () => {
				const login = loginName();
				await withTables(async (db, n) => {
					try {
						const dsn = await makeLogin(db, n, login, row.shape);
						expectProblems(await rejection(db.open({ createTable: false, dsn })), row.problems(n));
					} finally {
						await dropLogin(db, login);
					}
				});
			}, 60_000);

			it("control: a login with the privilege starts", async () => {
				const login = loginName();
				await withTables(async (db, n) => {
					try {
						const dsn = await makeLogin(db, n, login, row.control);
						const storage = await db.open({ createTable: false, dsn });
						expect(storage.adapter).toBe("mysql");
					} finally {
						await dropLogin(db, login);
					}
				});
			}, 60_000);
		});
	}

	describe("a login that cannot be shown to hold TRIGGER", () => {
		it("starts and warns once that provisioning must check the triggers, naming the tables", async () => {
			const login = loginName();
			const warn = vi.spyOn(logger, "warn");
			try {
				await withTables(async (db, n) => {
					try {
						const dsn = await makeLogin(db, n, login, { store: DML, lease: DML });
						warn.mockClear();
						await db.open({ createTable: false, dsn });
						const warned = warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING));
						expect(warned).toHaveLength(1);
						expect(warned[0]?.[1]).toEqual({ tables: [n.session, n.parts, n.blobs, n.refs, n.lease, n.ids] });
					} finally {
						await dropLogin(db, login);
					}
				});
			} finally {
				warn.mockRestore();
			}
		}, 60_000);

		it("control: a login that holds TRIGGER on every table starts with no warning", async () => {
			const login = loginName();
			const warn = vi.spyOn(logger, "warn");
			try {
				await withTables(async (db, n) => {
					try {
						const dsn = await makeLogin(db, n, login, { store: `${DML}, TRIGGER`, lease: `${DML}, TRIGGER` });
						warn.mockClear();
						await db.open({ createTable: false, dsn });
						expect(warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING))).toEqual([]);
					} finally {
						await dropLogin(db, login);
					}
				});
			} finally {
				warn.mockRestore();
			}
		}, 60_000);

		it("control: a login that holds TRIGGER on the store's database starts with no warning", async () => {
			const login = loginName();
			const warn = vi.spyOn(logger, "warn");
			try {
				await withTables(async (db, n) => {
					try {
						const dsn = await makeLogin(db, n, login, { store: DML, lease: DML });
						await db.sql(`GRANT TRIGGER ON \`${n.db}\`.* TO ${await loginUser(db, login)}`);
						warn.mockClear();
						await db.open({ createTable: false, dsn });
						expect(warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING))).toEqual([]);
					} finally {
						await dropLogin(db, login);
					}
				});
			} finally {
				warn.mockRestore();
			}
		}, 60_000);

		// A grant names a database by its exact name where the server tells names apart by case, though the privilege
		// view matches it without case: TRIGGER on the database named as the store's in capitals reaches no store table.
		it.skipIf(FACTS?.exactNames !== true)(
			"warns for a login that holds TRIGGER only on the database named as the store's in capitals",
			async () => {
				const login = loginName();
				const warn = vi.spyOn(logger, "warn");
				try {
					await withTables(async (db, n) => {
						try {
							const dsn = await makeLogin(db, n, login, { store: DML, lease: DML });
							await db.sql(`GRANT TRIGGER ON ${capitalDb(n)}.* TO ${await loginUser(db, login)}`);
							warn.mockClear();
							await db.open({ createTable: false, dsn });
							const warned = warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING));
							expect(warned.map(([, fields]) => fields)).toEqual([
								{ tables: [n.session, n.parts, n.blobs, n.refs, n.lease, n.ids] },
							]);
						} finally {
							await dropLogin(db, login);
						}
					});
				} finally {
					warn.mockRestore();
				}
			},
			60_000,
		);

		// MariaDB's trigger view also answers for a table whose name differs only in case. A trigger the login sees
		// there shows nothing of the store tables', so it neither refuses start-up nor stands in for the warning.
		it.skipIf(FACTS?.exactNames !== true)(
			"warns for a login that sees a trigger only on a table named as the session table in capitals",
			async () => {
				const login = loginName();
				const warn = vi.spyOn(logger, "warn");
				try {
					await withTables(
						async (db, n) => {
							try {
								await db.sql(capitalTwin(n));
								await db.sql(
									`CREATE TRIGGER ${n.x}_trg BEFORE INSERT ON ${n.session.toUpperCase()} FOR EACH ROW ` +
										"SET NEW.path = LOWER(NEW.path)",
								);
								const dsn = await makeLogin(db, n, login, { store: DML, lease: DML });
								await db.sql(`GRANT TRIGGER ON ${n.session.toUpperCase()} TO ${await loginUser(db, login)}`);
								warn.mockClear();
								await db.open({ createTable: false, dsn });
								const warned = warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING));
								expect(warned.map(([, fields]) => fields)).toEqual([
									{ tables: [n.session, n.parts, n.blobs, n.refs, n.lease, n.ids] },
								]);
							} finally {
								await dropLogin(db, login);
							}
						},
						n => [`DROP TABLE IF EXISTS ${n.session.toUpperCase()}`],
					);
				} finally {
					warn.mockRestore();
				}
			},
			60_000,
		);

		it.skipIf(FACTS?.exactNames !== true)(
			"control: the same login, holding TRIGGER on every store table too, starts with no warning",
			async () => {
				const login = loginName();
				const warn = vi.spyOn(logger, "warn");
				try {
					await withTables(
						async (db, n) => {
							try {
								await db.sql(capitalTwin(n));
								await db.sql(
									`CREATE TRIGGER ${n.x}_trg BEFORE INSERT ON ${n.session.toUpperCase()} FOR EACH ROW ` +
										"SET NEW.path = LOWER(NEW.path)",
								);
								const dsn = await makeLogin(db, n, login, {
									store: `${DML}, TRIGGER`,
									lease: `${DML}, TRIGGER`,
								});
								await db.sql(`GRANT TRIGGER ON ${n.session.toUpperCase()} TO ${await loginUser(db, login)}`);
								warn.mockClear();
								await db.open({ createTable: false, dsn });
								expect(
									warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING)),
								).toEqual([]);
							} finally {
								await dropLogin(db, login);
							}
						},
						n => [`DROP TABLE IF EXISTS ${n.session.toUpperCase()}`],
					);
				} finally {
					warn.mockRestore();
				}
			},
			60_000,
		);

		// Where MySQL's partial_revokes is on, a revoke on the store's database can take TRIGGER there from a grant on
		// all databases, in no view the login may read: that grant is no proof. Runs on a server where it is on.
		it.skipIf(!FACTS?.partialRevokes)(
			"warns for a login that holds TRIGGER on all databases, where a revoke on the store's database can take it",
			async () => {
				const login = loginName();
				const warn = vi.spyOn(logger, "warn");
				try {
					await withTables(async (db, n) => {
						try {
							const dsn = await makeLogin(db, n, login, { store: DML, lease: DML });
							const user = await loginUser(db, login);
							await db.sql(`GRANT TRIGGER ON *.* TO ${user}`);
							await db.sql(`REVOKE TRIGGER ON \`${n.db}\`.* FROM ${user}`);
							warn.mockClear();
							await db.open({ createTable: false, dsn });
							const warned = warn.mock.calls.filter(([message]) => String(message).includes(TRIGGER_WARNING));
							expect(warned.map(([, fields]) => fields)).toEqual([
								{ tables: [n.session, n.parts, n.blobs, n.refs, n.lease, n.ids] },
							]);
						} finally {
							await dropLogin(db, login);
						}
					});
				} finally {
					warn.mockRestore();
				}
			},
			60_000,
		);
	});

	// The check's connection always ends, given back or closed, and the first error is the one start-up reports.
	describe("the end of the check's connection", () => {
		it("a release that fails is followed by a close, and start-up fails with the release's error", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ fails: "release" });
				const refused = await rejection(db.open({ createTable: false, wrap: reserved.wrap }));
				expect({ message: (refused as Error).message, ends: reserved.ends }).toEqual({
					message: "release failed (injected)",
					ends: ["release", "close"],
				});
			});
		}, 60_000);

		it("control: a release that gives the connection back starts", async () => {
			await withTables(async db => {
				const reserved = firstReserved();
				const storage = await db.open({ createTable: false, wrap: reserved.wrap });
				expect({ adapter: storage.adapter, ends: reserved.ends }).toEqual({ adapter: "mysql", ends: ["release"] });
			});
		}, 60_000);

		it("a close of an unfit connection that fails is listed after what made it unfit", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ statement: "SET SESSION autocommit = 0", fails: "close" });
				const refused = await rejection(db.open({ createTable: false, wrap: reserved.wrap }));
				expectProblems(
					refused,
					`${AUTOCOMMIT_OFF}; the store's connection, found unfit, failed to close (close failed (injected))`,
				);
				expect(reserved.ends).toEqual(["close"]);
			});
		}, 60_000);

		// A close that fails may have closed nothing: the connection is still reserved, and on a pool of one every later
		// statement would wait for it, for ever if it is never closed. Start-up fails on what made the connection unfit,
		// and asks the client for nothing more.
		it("a close of an unfit connection that fails and closes nothing ends start-up with no more calls, on a pool of one", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ statement: "SET SESSION autocommit = 0", fails: "close-unclosed" });
				try {
					const refused = await rejection(db.open({ createTable: false, poolMax: 1, wrap: reserved.wrap }));
					expectProblems(
						refused,
						`${AUTOCOMMIT_OFF}; the store's connection, found unfit, failed to close (close failed (injected))`,
					);
					expect({ ends: reserved.ends, afterClose: reserved.afterClose }).toEqual({
						ends: ["close"],
						afterClose: [],
					});
				} finally {
					await reserved.closedLate;
				}
			});
		}, 60_000);

		// A call that throws at once is a failure as one that rejects is: the first error is still the one reported.
		it("a release that fails and a close that throws at once: start-up fails with the release's error", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ fails: "release", closeThrows: true });
				const refused = await rejection(db.open({ createTable: false, wrap: reserved.wrap }));
				expect({ message: (refused as Error).message, ends: reserved.ends }).toEqual({
					message: "release failed (injected)",
					ends: ["release", "close"],
				});
			});
		}, 60_000);

		it("a read of the check that fails and a close that throws at once: start-up fails with the read's error", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ readFails: /^SHOW SESSION VARIABLES /, closeThrows: true });
				const refused = await rejection(db.open({ createTable: false, wrap: reserved.wrap }));
				expect({ message: (refused as Error).message, ends: reserved.ends }).toEqual({
					message: "read failed (injected)",
					ends: ["close"],
				});
			});
		}, 60_000);

		it("control: a read of the check that fails and a close that closes: start-up fails with the read's error", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ readFails: /^SHOW SESSION VARIABLES / });
				const refused = await rejection(db.open({ createTable: false, wrap: reserved.wrap }));
				expect({ message: (refused as Error).message, ends: reserved.ends }).toEqual({
					message: "read failed (injected)",
					ends: ["close"],
				});
			});
		}, 60_000);

		it("control: a close of an unfit connection that closes lists what made it unfit alone", async () => {
			await withTables(async db => {
				const reserved = firstReserved({ statement: "SET SESSION autocommit = 0" });
				expectProblems(await rejection(db.open({ createTable: false, wrap: reserved.wrap })), AUTOCOMMIT_OFF);
				expect(reserved.ends).toEqual(["close"]);
			});
		}, 60_000);
	});

	// Every catalog read of the check, the id table's index led by session_id among them, is on the one connection
	// whose temporary tables and settings it read.
	it("reads the id table's index on the check's connection, with the rest of the catalog", async () => {
		await withTables(async (db, n) => {
			const reserved = firstReserved();
			await db.open({ createTable: false, wrap: reserved.wrap });
			const sidRead = (sql: string): boolean =>
				sql.includes("information_schema.STATISTICS") && sql.includes("'session_id'");
			expect({
				sidRead: reserved.sent.filter(sidRead).length,
				tablesRead: reserved.sent.filter(sql => sql.includes("FROM information_schema.TABLES")).length,
				elsewhere: reserved.elsewhere.filter(sidRead),
				idTable: n.ids,
			}).toEqual({ sidRead: 1, tablesRead: 1, elsewhere: [], idTable: n.ids });
		});
	}, 60_000);

	// A results set of NULL converts nothing: on tables whose columns a read returns are in UTF-8, a fresh store reads
	// back the characters another stored, by its id and by a slice read. A pool of one keeps each store's statements
	// on the connection whose results set the row sets.
	it("reads back what it stored on connections with no results set", async () => {
		await withTables(async db => {
			const clients: SqlSessionStorageClient[] = [];
			const open = async () => {
				const reserved = firstReserved({ statement: "SET character_set_results = NULL" });
				const storage = await db.open({
					createTable: false,
					poolMax: 1,
					wrap: client => {
						const wrapped = reserved.wrap(client);
						clients.push(wrapped);
						return wrapped;
					},
				});
				expect(reserved.ends).toEqual(["release"]);
				return storage;
			};
			const writer = await open();
			const id = crypto.randomUUID();
			const file = path.join(db.dir.path(), "sessions", "-é🌊-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
			await writer.writeText(file, transcript(id, "é🌊 stored"));
			await writer.updateSessionTitle(file, { title: "é🌊 title", source: "user", updatedAt: "t2" });
			await writer.drain();
			const reader = await open();
			const found = await reader.findPathsById(id);
			const [head, , title] = await reader.readStoredSlices(file, 1 << 16, 0);
			const results: unknown[] = [];
			for (const client of clients) {
				const [row] = (await client.unsafe("SELECT @@session.character_set_results AS r")) as Array<{ r: unknown }>;
				results.push(row?.r ?? null);
			}
			expect({
				found: found?.map(entry => entry.path),
				stored: head.includes("é🌊 stored"),
				title: title && { title: title.title, source: title.source, updatedAt: title.updatedAt },
				results,
			}).toEqual({
				found: [file],
				stored: true,
				title: { title: "é🌊 title", source: "user", updatedAt: "t2" },
				results: [null, null],
			});
		});
	}, 60_000);

	// A create is a plain insert, which a row there refuses with ER_DUP_ENTRY (1062) whatever the client counts: a
	// client that counts the rows an upsert finds (CLIENT_FOUND_ROWS) counts the one `ON DUPLICATE KEY UPDATE` leaves
	// as it was, which the store would take for its own.
	describe("a create that another store's create of the same path beats", () => {
		/** A client that counts as CLIENT_FOUND_ROWS does: a one-row upsert that found its row changed one. */
		const countingFound = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
			const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					const result = await executor.unsafe(query, values);
					if (UPSERT_ONE_ROW.test(query) && result.affectedRows === 0) result.affectedRows = 1;
					return result;
				},
			});
			return {
				options: client.options,
				unsafe: (query, values) => counted(client).unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(counted(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, counted),
			};
		};

		it("fails with a write conflict and leaves the other store's row, on a client that counts rows found", async () => {
			await using db = await openLeaseDb("mysql", URL ?? "");
			const other = await db.open({ claims: false });
			const file = path.join(db.dir.path(), "sessions", "-project-", "2026-11-17T00-00-00-000Z_raced.jsonl");
			let raced = false;
			const storage = await db.open({
				claims: false,
				wrap: client =>
					recordingClient(countingFound(client), () => {}, {
						before: (sql, values) => {
							if (raced || !sql.startsWith(`INSERT INTO ${db.table} (`) || !values.includes(file))
								return undefined;
							raced = true;
							return other.writeTextAtomic(file, "first", { expectedSize: null });
						},
					}),
			});
			const refused = await rejection(storage.writeTextAtomic(file, "second", { expectedSize: null }));
			expect({
				raced,
				conflict: refused instanceof SessionWriteConflictError,
				row: await db.row(file),
			}).toEqual({ raced: true, conflict: true, row: { content: "first", byteLen: 5, title: null } });
		}, 60_000);

		it("control: with no other create, the same client creates the row", async () => {
			await using db = await openLeaseDb("mysql", URL ?? "");
			const file = path.join(db.dir.path(), "sessions", "-project-", "2026-11-17T00-00-00-000Z_raced.jsonl");
			const storage = await db.open({ claims: false, wrap: countingFound });
			await storage.writeTextAtomic(file, "second", { expectedSize: null });
			expect(await db.row(file)).toEqual({ content: "second", byteLen: 6, title: null });
		}, 60_000);
	});

	// The check leaves a value too long for its column to strict mode's error (1406), which MySQL's INSERT IGNORE
	// would make a warning: the create's session insert is not one, so a path too long for the store's own column
	// fails there too, rather than being stored cut short.
	describe("a create of a path longer than the session table's column", () => {
		const longPath = (db: LeaseDb, length: number): string => {
			const dir = `${db.dir.path()}/`;
			return `${dir}${"a".repeat(length - dir.length - ".jsonl".length)}.jsonl`;
		};

		it("fails with the server's error, and stores nothing", async () => {
			await using db = await openLeaseDb("mysql", URL ?? "");
			const storage = await db.open({ claims: false });
			const refused = await rejection(storage.writeTextAtomic(longPath(db, 513), "", { expectedSize: null }));
			expect({ errno: (refused as { errno?: unknown }).errno, paths: await db.paths() }).toEqual({
				errno: 1406,
				paths: [],
			});
		}, 60_000);

		it("control: a path as long as the column is created whole", async () => {
			await using db = await openLeaseDb("mysql", URL ?? "");
			const storage = await db.open({ claims: false });
			const file = longPath(db, 512);
			await storage.writeTextAtomic(file, "", { expectedSize: null });
			expect(await db.paths()).toEqual([file]);
		}, 60_000);
	});
});
