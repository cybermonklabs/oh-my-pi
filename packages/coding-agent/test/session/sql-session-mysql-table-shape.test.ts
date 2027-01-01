/**
 * The MySQL and MariaDB start-up table check (`SqlSessionStorageBackend.#checkMysqlTables`): start-up refuses each
 * table shape, and each connection setting, on which the store would act wrongly without an error, naming the table
 * and the problem; each row has a control that differs only in that shape, on which the store starts. Runs on the
 * server `OMP_TEST_SQL_MYSQL_URL` names (MySQL 8 or MariaDB), as root: each shape is made with root's DDL after a
 * store made the tables, and each login a row needs is made for the host the server sees for its client (see
 * `sql-session-lease-fixture.ts`) and dropped after.
 */
import { describe, expect, it, vi } from "bun:test";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, rejection } from "./sql-session-lease-fixture";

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
	/** The control opens a store that does not claim, on the same shape. */
	controlClaims?: false;
}

const INNODB_NOTE = "which keeps the rows of a transaction that rolls back";
const BINARY = "not a binary (_bin) one";
const CHILD_COLUMNS = "CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL";
/**
 * A table named as the session table in capitals, keyed as the session table, on MyISAM (its key within MyISAM's
 * 1,000 bytes).
 */
const capitalTwin = (n: Names): string =>
	`CREATE TABLE ${n.session.toUpperCase()} (path VARCHAR(100) ${CHILD_COLUMNS}, PRIMARY KEY (path)) ENGINE=MyISAM`;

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
	// The lease table is checked for a store that claims: one that does not writes no lease.
	{
		name: "a case-insensitive lease session_id, for a store that claims",
		shape: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`,
		],
		control: n => [
			`ALTER TABLE ${n.lease} MODIFY session_id VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL`,
		],
		controlClaims: false,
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
		problems: n => `table ${n.parts} has column content in character set latin1, not utf8mb4 or utf8mb3`,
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
	// 6. The primary key, whole, as the one unique index.
	{
		name: "a unique index on mtime_ms",
		shape: n => [`CREATE UNIQUE INDEX ${n.x}_um ON ${n.session} (mtime_ms)`],
		control: n => [`CREATE INDEX ${n.x}_um ON ${n.session} (mtime_ms)`],
		problems: n => `table ${n.session} has unique index ${n.x}_um besides the primary key`,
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
	{
		name: "autocommit off",
		shape: () => [],
		control: () => [],
		reserved: { shape: "SET SESSION autocommit = 0", control: "SET SESSION autocommit = 1" },
		problems: () =>
			"the store's connection has autocommit OFF, so a statement the store runs outside its transactions opens " +
			"one that nothing commits",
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

/** How the first connection the store reserved ended: given back (`release`) or closed. */
type ReservedEnd = "release" | "close" | undefined;

/**
 * A client whose first reserved connection, the start-up check's, runs `statement` before the store gets it, and how
 * that connection ended.
 */
function firstReservedRuns(statement: string): {
	wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
	ended: () => ReservedEnd;
} {
	let ended: ReservedEnd;
	return {
		ended: () => ended,
		wrap: client => {
			const reserve = client.reserve?.bind(client);
			if (!reserve) throw new Error("the fixture's MySQL client has no reserve()");
			let due = true;
			return {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				async reserve() {
					const connection = await reserve();
					if (!due) return connection;
					due = false;
					await connection.unsafe(statement);
					return {
						unsafe: (query, values) => connection.unsafe(query, values),
						release: () => {
							ended = "release";
							return connection.release();
						},
						close: () => {
							ended = "close";
							return connection.close();
						},
					};
				},
			};
		},
	};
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
						const reserved = row.reserved ? firstReservedRuns(fill(row.reserved.shape, n)) : undefined;
						const refused = await rejection(
							db.open({ createTable: false, ...(reserved ? { wrap: reserved.wrap } : {}) }),
						);
						expectProblems(refused, row.problems(n));
						// The check's connection, found unfit, is closed rather than given back to the pool.
						if (reserved) expect(reserved.ended()).toBe("close");
					}, row.cleanup);
				},
				60_000,
			);

			it.skipIf(skipped)(
				"control: the same steps ending on a shape the store takes start",
				async () => {
					await withTables(async (db, n) => {
						for (const statement of row.control(n)) await db.sql(statement);
						const reserved = row.reserved ? firstReservedRuns(fill(row.reserved.control, n)) : undefined;
						const storage = await db.open({
							createTable: false,
							...(row.controlClaims === false ? { claims: false } : {}),
							...(reserved ? { wrap: reserved.wrap } : {}),
						});
						expect(storage.adapter).toBe("mysql");
						if (reserved) expect(reserved.ended()).toBe("release");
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
