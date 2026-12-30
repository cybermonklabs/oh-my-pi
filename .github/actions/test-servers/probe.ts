/**
 * The control for the test servers start.sh starts: the clients the tests use reach every server at
 * the URL the job exports, and each server answers with the setting the tests read it for.
 *
 * Each check here stands for a way the environment can be wrong while every server is up, and each
 * one costs a block of failing rows hours later if it is not caught now: a store login that is a
 * superuser tests something other than what postgres-left-settings.test.ts documents; a connection
 * ceiling left at the image default turns into "too many clients" inside unrelated suites; a server
 * whose port differs from its URL's silently moves that file onto its pooled leg; a database made
 * with the wrong encoding or collation passes its own case and fails another's; a MariaDB with the
 * wrong innodb_rollback_on_timeout fails the arm that asserts it.
 *
 * It writes one line for each check and ends 1 on the first that did not hold, so a job stops at the
 * environment rather than inside the suite.
 */
import { RedisClient, SQL } from "bun";

const failures: string[] = [];

function want(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`${name} is not set: start.sh writes it, and the suite needs it`);
	}
	return value;
}

/** The first column of a result's first row, read without assuming the driver's row shape. */
function cell(rows: unknown): unknown {
	if (!Array.isArray(rows) || rows.length === 0) throw new Error("the server answered with no row");
	const row: unknown = rows[0];
	if (typeof row !== "object" || row === null) throw new Error(`the row is ${typeof row}, not an object`);
	const values = Object.values(row);
	if (values.length === 0) throw new Error("the row has no column");
	return values[0];
}

async function check(what: string, read: () => Promise<unknown>, expected?: unknown): Promise<unknown> {
	try {
		const got = await read();
		const held = expected === undefined || String(got) === String(expected);
		console.log(`${held ? "ok  " : "FAIL"} ${what}: ${String(got)}${held ? "" : ` (wanted ${String(expected)})`}`);
		if (!held) failures.push(`${what}: ${String(got)}, wanted ${String(expected)}`);
		return got;
	} catch (error) {
		console.log(`FAIL ${what}: ${error}`);
		failures.push(`${what}: ${error}`);
		return undefined;
	}
}

async function withSql<T>(url: string, use: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL(url);
	try {
		return await use(sql);
	} finally {
		await sql.close();
	}
}

const one = (url: string, query: string) => () => withSql(url, async sql => cell(await sql.unsafe(query)));

const store = want("OMP_TEST_SQL_POSTGRES_URL");
const admin = want("OMP_TEST_SQL_POSTGRES_ADMIN_URL");
const mysql = want("OMP_TEST_SQL_MYSQL_URL");
const mysqlRot = want("OMP_TEST_SQL_MYSQL_ROT_URL");
const standby = want("OMP_TEST_SQL_POSTGRES_STANDBY_URL");
const bouncer = want("OMP_TEST_PGBOUNCER_DSN");
const redisUrl = want("OMP_TEST_REDIS_URL");
const redisServerBin = want("OMP_TEST_REDIS_SERVER_BIN");

await check("postgres primary version", one(store, "SELECT VERSION() AS v"));
// The major version the suite was measured against: an older server has other settings and other
// catalogue columns, and would fail far from here.
await check(
	"postgres major version",
	one(store, "SELECT current_setting('server_version_num')::int / 10000 AS major"),
	17,
);
// A URL that reaches the right server but another database passes every setting check above and then
// writes the store's tables where another file's case expects none. The database is named here, not
// read back out of the URL: a URL may carry no path, an encoded name or a `dbname`/`database` query
// that the connection honours and a path comparison would miss. The store and the admin URL are the
// same database by the census, which is what makes the admin URL able to read what the store wrote.
for (const [name, url, database] of [
	["the store URL", store, "omp_test"],
	["the admin URL", admin, "omp_test"],
	["the C-collation URL", want("OMP_TEST_SQL_POSTGRES_C_URL"), "omp_test_c"],
	["the pool DSN", want("OMP_TEST_POSTGRES_DSN"), "omp_pool"],
	["the pgbouncer DSN", bouncer, "omp_pgbouncer"],
	["the no-plpgsql URL", want("OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL"), "omp_no_plpgsql"],
	["the SQL_ASCII URL", want("OMP_TEST_SQL_POSTGRES_ASCII_URL"), "omp_ascii"],
	["the LATIN1 URL", want("OMP_TEST_SQL_POSTGRES_LATIN1_URL"), "omp_latin1"],
	["the standby URL", standby, "omp_test"],
] as const) {
	await check(`${name} reaches ${database}`, one(url, "SELECT current_database() AS d"), database);
}
await check("postgres max_connections", one(store, "SHOW max_connections"), 1000);
// The port the server reports must be the port the URL carries: postgres-left-settings.test.ts reads
// its leg from inet_server_port(), and a mismatch moves the whole file onto its pooled leg.
await check(
	"postgres port as the URL names it",
	one(store, "SELECT inet_server_port() AS p"),
	new URL(store).port || "5432",
);
// Reversed roles are the fault the census exists to stop.
await check(
	"store login is no superuser",
	one(store, "SELECT usesuper FROM pg_user WHERE usename = current_user"),
	false,
);
await check(
	"admin login is a superuser",
	one(admin, "SELECT usesuper FROM pg_user WHERE usename = current_user"),
	true,
);
await check(
	"store login may create databases",
	one(store, "SELECT usecreatedb FROM pg_user WHERE usename = current_user"),
	true,
);
await check(
	"store login owns its database",
	one(
		store,
		"SELECT pg_get_userbyid(datdba) = current_user AS owns FROM pg_database WHERE datname = current_database()",
	),
	true,
);
// The logging rule the last direct-leg row of postgres-left-settings.test.ts reads back, proved
// before the suite starts rather than discovered by a failing row.
await check("log_statement", one(admin, "SHOW log_statement"), "all");
await check("log_parameter_max_length", one(admin, "SHOW log_parameter_max_length"), "0");
await check("log_line_prefix", one(admin, "SHOW log_line_prefix"), "%m pid=%p app=%a code=%e ");
await check("the server log the test reads", one(admin, "SELECT (pg_stat_file('log/server.log')).size AS size"));
await check("pg_stat_statements is loaded", one(store, "SELECT count(*) >= 0 AS ok FROM pg_stat_statements"), true);

for (const [name, variable, encoding, collate] of [
	["the store database", "OMP_TEST_SQL_POSTGRES_URL", "UTF8", "en_US.UTF-8"],
	["the C-collation database", "OMP_TEST_SQL_POSTGRES_C_URL", "UTF8", "C"],
	["the pool DSN's database", "OMP_TEST_POSTGRES_DSN", "UTF8", "en_US.UTF-8"],
	["the SQL_ASCII database", "OMP_TEST_SQL_POSTGRES_ASCII_URL", "SQL_ASCII", "C"],
	["the LATIN1 database", "OMP_TEST_SQL_POSTGRES_LATIN1_URL", "LATIN1", "C"],
] as const) {
	const url = want(variable);
	await check(`${name}: encoding`, one(url, "SHOW server_encoding"), encoding);
	// PostgreSQL 16 dropped the lc_collate setting, so the catalogue is where the database's own
	// collation is readable.
	await check(
		`${name}: collation`,
		one(url, "SELECT datcollate FROM pg_database WHERE datname = current_database()"),
		collate,
	);
}
await check(
	"plpgsql revoked from PUBLIC in its database",
	one(
		want("OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL"),
		"SELECT has_language_privilege(current_user, 'plpgsql', 'USAGE') AS may",
	),
	false,
);

// pg_stat_statements in each database the variables name, and in one the store login makes itself:
// the extension is untrusted, so a non-superuser cannot create it, and a database made from
// template0 inherits nothing. session-id-resume-elsewhere.test.ts reads the view on every case.
for (const variable of [
	"OMP_TEST_SQL_POSTGRES_URL",
	"OMP_TEST_SQL_POSTGRES_C_URL",
	"OMP_TEST_POSTGRES_DSN",
	"OMP_TEST_PGBOUNCER_DSN",
	"OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL",
	"OMP_TEST_SQL_POSTGRES_ASCII_URL",
	"OMP_TEST_SQL_POSTGRES_LATIN1_URL",
] as const) {
	await check(
		`pg_stat_statements in ${variable}'s database`,
		one(want(variable), "SELECT count(*) = 1 AS has FROM pg_extension WHERE extname = 'pg_stat_statements'"),
		true,
	);
}
const made = `omp_probe_db_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
await check(
	"a database the store login makes inherits it from template1",
	async () => {
		await withSql(store, sql => sql.unsafe(`CREATE DATABASE ${made}`));
		try {
			const url = new URL(store);
			url.pathname = `/${made}`;
			return await withSql(url.href, async sql =>
				cell(await sql.unsafe("SELECT count(*) = 1 AS has FROM pg_extension WHERE extname = 'pg_stat_statements'")),
			);
		} finally {
			await withSql(store, sql => sql.unsafe(`DROP DATABASE IF EXISTS ${made}`));
		}
	},
	true,
);

// The standby: in recovery, and streaming, so a table made on the primary arrives.
await check("standby is in recovery", one(standby, "SELECT pg_is_in_recovery() AS r"), true);
const marker = `omp_standby_probe_${crypto.randomUUID().replaceAll("-", "")}`;
await check(
	"a table made on the primary reaches the standby",
	async () => {
		await withSql(store, sql => sql.unsafe(`CREATE TABLE ${marker} (n int)`));
		try {
			for (let i = 0; i < 120; i++) {
				const seen = await withSql(standby, async sql =>
					cell(await sql.unsafe(`SELECT to_regclass('${marker}') IS NOT NULL AS seen`)),
				);
				if (String(seen) === "true") return true;
				await Bun.sleep(250);
			}
			return false;
		} finally {
			await withSql(store, sql => sql.unsafe(`DROP TABLE IF EXISTS ${marker}`));
		}
	},
	true,
);

// PgBouncer: a transaction through it answers, and the port it reports is the primary's, not its
// own — which is what makes it a pooler to the tests.
await check("pgbouncer answers", one(bouncer, "SELECT 1 AS one"), 1);
await check(
	"pgbouncer is in front of the primary",
	one(bouncer, "SELECT inet_server_port() AS p"),
	new URL(store).port || "5432",
);

await check("mariadb version", one(mysql, "SELECT VERSION() AS v"));
await check("mariadb max_connections", one(mysql, "SELECT @@max_connections AS n"), 2000);
await check(
	"mariadb innodb_rollback_on_timeout is off",
	one(mysql, "SELECT @@GLOBAL.innodb_rollback_on_timeout AS n"),
	0,
);
await check("the second mariadb has it on", one(mysqlRot, "SELECT @@GLOBAL.innodb_rollback_on_timeout AS n"), 1);

await check("redis answers and takes an ACL user", async () => {
	const client = new RedisClient(redisUrl);
	const user = `omp_probe_${crypto.randomUUID().replaceAll("-", "")}`;
	try {
		const pong = String(await client.send("PING", []));
		await client.send("ACL", ["SETUSER", user, "reset", "on", ">probe", "~omp_probe:*", "+get"]);
		await client.send("ACL", ["DELUSER", user]);
		return `${pong}, ACL SETUSER and DELUSER`;
	} finally {
		client.close();
	}
});

// The binary the rows with a server of their own start (redis-session-fixture.ts startPrivateRedis).
// That helper refuses a binary whose major version differs from the shared server's, and its rows then
// skip: the same comparison here makes that a failed environment instead. The binary then serves one
// PING on a port of its own and stops on SIGTERM, as the helper stops it.
const majorOf = (text: string): number | undefined => {
	const m = /(?:v=|redis_version:)(\d+)\./.exec(text);
	return m ? Number(m[1]) : undefined;
};
const sharedMajor = await check("the shared redis major version", async () => {
	const client = new RedisClient(redisUrl);
	try {
		return majorOf(String(await client.send("INFO", ["server"])));
	} finally {
		client.close();
	}
});
await check(
	"the private-server redis-server major version (OMP_TEST_REDIS_SERVER_BIN --version)",
	async () => {
		const probe = Bun.spawn([redisServerBin, "--version"], { stdout: "pipe", stderr: "pipe" });
		const out = await new Response(probe.stdout).text();
		const code = await probe.exited;
		if (code !== 0)
			throw new Error(`${redisServerBin} --version exited ${code}: ${await new Response(probe.stderr).text()}`);
		return majorOf(out);
	},
	sharedMajor ?? "the shared server's major",
);
await check(
	"the private-server redis-server serves a PING and stops on SIGTERM",
	async () => {
		const port = 30_000 + Math.floor(Math.random() * 10_000);
		const server = Bun.spawn([redisServerBin, "--bind", "127.0.0.1", "--port", String(port), "--save", ""], {
			stdout: "ignore",
			stderr: "ignore",
		});
		// Bounded three ways, so a binary that is not a server fails here in seconds rather than holding
		// the script's whole deadline: a process that has exited is an answer at once, each connection
		// attempt has a short timeout and does not reconnect, and the whole wait is 5 s of wall clock.
		const until = Date.now() + 5_000;
		try {
			while (Date.now() < until) {
				if (server.exitCode !== null)
					throw new Error(`${redisServerBin} exited ${server.exitCode} before it answered`);
				const client = new RedisClient(`redis://127.0.0.1:${port}`, {
					connectionTimeout: 500,
					autoReconnect: false,
				});
				try {
					// The race is the bound the client options cannot promise: a send that never settles.
					return String(
						await Promise.race([
							client.send("PING", []),
							Bun.sleep(1_000).then(() => {
								throw new Error("no reply in 1 s");
							}),
						]),
					);
				} catch {
					await Bun.sleep(50);
				} finally {
					client.close();
				}
			}
			throw new Error(`no answer on port ${port} in 5 s`);
		} finally {
			server.kill();
			await server.exited;
		}
	},
	"PONG",
);

if (failures.length > 0) {
	console.log(`::error::the test servers are not the environment the suite documents: ${failures.join("; ")}`);
	process.exit(1);
}
console.log(`the test servers are up and answer as the suite documents (${process.env.OMP_TEST_SQL_POSTGRES_URL})`);
