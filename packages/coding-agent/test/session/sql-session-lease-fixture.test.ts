/**
 * The names the SQL lease fixture gives its tables and databases, which several test processes make on one shared
 * server. Two processes in different PID namespaces (a container and its host, or two containers) can hold one pid
 * in one millisecond; each process here pins its pid and clock to the same values, as such a pair would have them,
 * and the names it prints must still differ, or one process drops the other's tables. Every name, with the longest
 * suffix a store adds to it, fits PostgreSQL's 63-byte identifier limit, past which the server cuts a name without an
 * error.
 *
 * Each process opens the fixture on a SQL client that runs no statement, so no case needs a server, and a process
 * stopped part way (by its timeout) leaves no database or table behind. The CLI tests that open a `cliDatabase` make
 * and drop real ones.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "sql-session-lease-fixture.ts");

/** A pid and a millisecond that two processes in different PID namespaces can share. */
const SHARED = { pid: 4242, now: Date.UTC(2026, 11, 30) };
/**
 * The longest pid and clock a name can carry: Linux's pid limit (`PID_MAX_LIMIT`; every pid is below it) and the
 * latest time a JavaScript `Date` holds, 8.64e15 ms (the year 275760), 11 characters in base 36.
 */
const LONGEST = { pid: 4_194_304, now: 8.64e15 };
/** PostgreSQL's identifier limit, in bytes. */
const PG_IDENTIFIER_BYTES = 63;
/** The longest suffix a store adds to a fixture's table name: `<table>_leases`, then its holder index `_holder`. */
const LONGEST_TABLE_SUFFIX = "_leases_holder";
/**
 * The servers a database case's fixture names. No host has a name under `.invalid` (RFC 2606), so a client that
 * missed the stub fails its case and reaches no server.
 */
const SERVERS = [
	{ adapter: "postgres", url: "postgres://omp@server.invalid:5432/omp_test" },
	{ adapter: "mysql", url: "mysql://root@server.invalid:3306/omp_test" },
];

/**
 * A module that makes Bun's SQL client, in the child that loads it, one that runs no statement. A module that imports
 * `SQL` from `bun` gets the class `Bun.SQL` held when that module loaded, so the child loads this one before the
 * fixture: every client the fixture opens is this one, the fixture names its tables and its database as it does on
 * a server, and makes neither. The client has what the fixture and its helpers use of one: `options`, whose
 * `adapter` a helper may read (this client names none), `unsafe` and `end`.
 */
const STUB_SQL = `Bun.SQL = class {
	options = {};
	unsafe() {
		return Promise.resolve([]);
	}
	end() {
		return Promise.resolve();
	}
};
`;

/** A child's program: load the stub and then the fixture, pin the pid and the clock, open one fixture, print its names. */
function childProgram(stubSql: string): string {
	return `import ${JSON.stringify(stubSql)};
import { cliDatabase, openLeaseDb } from ${JSON.stringify(FIXTURE)};
const { origin, kind, adapter, url } = JSON.parse(process.env.LEASE_FIXTURE_NAMES);
Object.defineProperty(process, "pid", { value: origin.pid });
Date.now = () => origin.now;
if (kind === "lease") {
	await using db = await openLeaseDb(adapter, url);
	console.log(JSON.stringify({ table: db.table, leaseTable: db.leaseTable }));
} else {
	await using db = await cliDatabase(adapter, url);
	console.log(JSON.stringify({ database: new URL(db.dsn).pathname.slice(1) }));
}
`;
}

/** The names one fixture of `kind` makes in a process of its own whose pid and clock read `origin`. */
async function namesIn(
	origin: { pid: number; now: number },
	kind: "lease" | "cli",
	adapter: string,
	url: string,
): Promise<Record<string, string>> {
	// The child's temporary directory, which holds the stub and what the fixture makes on disk, goes however the
	// child ends.
	await using dir = TempDir.createSync("@omp-lease-fixture-names-");
	const stubSql = dir.join("stub-sql.js");
	await Bun.write(stubSql, STUB_SQL);
	const child = Bun.spawn([process.execPath, "-e", childProgram(stubSql)], {
		env: { ...process.env, TMPDIR: dir.path(), LEASE_FIXTURE_NAMES: JSON.stringify({ origin, kind, adapter, url }) },
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(60_000),
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`the naming process exited ${exitCode}: ${stderr}`);
	return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
}

/**
 * The names `pending` give, once every child has exited and its directory is gone. `Promise.all` would end a case at
 * the first child that fails, and the run could end before the other children's directories go.
 */
async function allExited(pending: Array<Promise<Record<string, string>>>): Promise<Array<Record<string, string>>> {
	const names: Array<Record<string, string>> = [];
	for (const result of await Promise.allSettled(pending)) {
		if (result.status === "rejected") throw result.reason;
		names.push(result.value);
	}
	return names;
}

describe("the SQL lease fixture's names", () => {
	it("differ between two processes with one pid in one millisecond (tables)", async () => {
		const [first, second] = await allExited([
			namesIn(SHARED, "lease", "sqlite", "sqlite"),
			namesIn(SHARED, "lease", "sqlite", "sqlite"),
		]);
		expect(first.table).not.toBe(second.table);
		expect(first.leaseTable).not.toBe(second.leaseTable);
	}, 120_000);

	it("fit PostgreSQL's identifier limit with the longest pid, clock and suffix (tables)", async () => {
		const { table, leaseTable } = await namesIn(LONGEST, "lease", "sqlite", "sqlite");
		expect(leaseTable.startsWith(table)).toBe(true);
		expect(Buffer.byteLength(`${table}${LONGEST_TABLE_SUFFIX}`)).toBeLessThanOrEqual(PG_IDENTIFIER_BYTES);
	}, 120_000);

	for (const { adapter, url } of SERVERS) {
		it(`differ between two processes with one pid in one millisecond, and fit the limit (${adapter} databases)`, async () => {
			const [first, second, longest] = await allExited([
				namesIn(SHARED, "cli", adapter, url),
				namesIn(SHARED, "cli", adapter, url),
				namesIn(LONGEST, "cli", adapter, url),
			]);
			expect(first.database).not.toBe(second.database);
			expect(Buffer.byteLength(longest.database)).toBeLessThanOrEqual(PG_IDENTIFIER_BYTES);
		}, 120_000);
	}
});
