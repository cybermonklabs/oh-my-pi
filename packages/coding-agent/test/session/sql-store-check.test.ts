/**
 * `omp session store-check --json --session <id>` against a real PostgreSQL
 * (`OMP_TEST_SQL_POSTGRES_URL`): it reports a held lease (`row`), a session
 * with none (`none`) and a login the server refuses (`refused`), and writes
 * nothing; the expiry it prints is the moment the store's own takeover
 * statement first takes the lease, and `readAt` is the database's clock, not
 * the client's. Each case runs the CLI as a process, in a database of its own
 * under the store's default table names; the clock case runs the check in this
 * process, whose clock it moves.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, setSystemTime, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { checkSessionStore, type SessionStoreCheck } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import {
	SESSION_LEASE_EXPIRY_MS,
	SESSION_LEASE_HEARTBEAT_MS,
	type SqlSessionStorageClient,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Socket, SQL } from "bun";
import { DB_NOW, reserveWrapped, STILL, transcript } from "./sql-session-lease-fixture";

// Each case runs the CLI as a process, which loads the whole program: seconds, not milliseconds.
setDefaultTimeout(60_000);

const PG_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");
/** Preloaded into the check's process by {@link storeCheck}'s `recordReads`: keeps what PostgreSQL answered to its read. */
const readRecorder = path.resolve(import.meta.dir, "../fixtures/store-check-read-recorder.ts");
/**
 * The keys INFRA-9380's actor PID 1 decodes, each exactly once (INFRA-9495 plan task `fd-omp-direct-tls`): these
 * always, and {@link ROW_KEYS} too when `read` is `row`.
 */
const REPORT_KEYS = ["detail", "driver", "driverVersion", "read", "runtime", "runtimeVersion", "tls"];
const ROW_KEYS = ["lease", "readAt"];
const HELD = "01a1f700-0000-7000-8000-0000000c0001";
const FRESH = "01a1f700-0000-7000-8000-0000000c0002";
const CLAIMED_BY_CONTROL = "01a1f700-0000-7000-8000-0000000c0003";
/** How far the clock case moves this process's clock ahead of the database's. */
const CLIENT_AHEAD_MS = 20_000;

interface Report {
	driver: string;
	driverVersion: string;
	runtime: string;
	runtimeVersion: string;
	tls: string;
	read: string;
	lease?: { holder: string; expiry: string };
	readAt?: string;
	detail: string;
}

/**
 * Run the CLI's store-check on `dsn`; fails unless it exits 0 having printed exactly one JSON line. With
 * `recordReads`, that file gets one JSON line per lease read the check sent, the rows PostgreSQL answered.
 */
async function storeCheck(
	dir: TempDir,
	dsn: string,
	sessionId: string,
	{ recordReads }: { recordReads?: string } = {},
): Promise<Report> {
	const dsnFile = dir.join(`dsn-${Bun.randomUUIDv7()}`);
	await Bun.write(dsnFile, `${dsn}\n`);
	const home = dir.join("home");
	const preload = recordReads ? ["--preload", readRecorder] : [];
	const command = [process.execPath, ...preload, cliEntry, "session", "store-check", "--json", "--session", sessionId];
	const proc = Bun.spawn(command, {
		cwd: dir.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: home,
			TMPDIR: Bun.env.TMPDIR,
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
			OMP_SESSION_STORAGE: "sql",
			OMP_SESSION_SQL_DSN_FILE: dsnFile,
			...(recordReads ? { OMP_TEST_STORE_CHECK_READ_FILE: recordReads } : {}),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: expect.any(String) });
	const lines = stdout.split("\n").filter(line => line.length > 0);
	expect(lines).toHaveLength(1);
	const line = lines[0] ?? "";
	const report = JSON.parse(line) as Report;
	// Each key once in the text itself: JSON.parse would keep only the last of a repeated key. `lease` and `readAt`
	// are left out, never null, unless a row was read: PID 1's decoder refuses a null member.
	const keys = report.read === "row" ? [...REPORT_KEYS, ...ROW_KEYS].sort() : REPORT_KEYS;
	for (const key of keys) expect(line.split(`"${key}":`)).toHaveLength(2);
	if (report.read !== "row") for (const key of ROW_KEYS) expect(line).not.toContain(`"${key}"`);
	expect(Object.keys(report).sort()).toEqual(keys);
	expect(line).not.toContain(dsn);
	return report;
}

/** Every row of every table in the database's `public` schema, as text, by table. */
async function allRows(admin: SQL): Promise<Record<string, string[]>> {
	const tables = (await admin.unsafe(
		"SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1",
	)) as Array<{ table_name: string }>;
	const rows: Record<string, string[]> = {};
	for (const { table_name } of tables) {
		const quoted = `"public"."${table_name.replaceAll('"', '""')}"`;
		rows[table_name] = (
			(await admin.unsafe(`SELECT t::text AS row FROM ${quoted} t ORDER BY 1`)) as Array<{ row: string }>
		).map(row => row.row);
	}
	return rows;
}

/** The store's claim statement as `client`'s store sends it, recorded from a claim of `sessionId` it is refused. */
async function claimStatement(
	dsn: string,
	sessionId: string,
	lease: { expiryMs: number; heartbeatMs: number },
): Promise<{ query: string; values: unknown[] }> {
	const inner = new PostgresStoreClient(dsn, { max: 2, idleTimeoutSeconds: 20 });
	const sent: Array<{ query: string; values: unknown[] }> = [];
	const client: SqlSessionStorageClient = {
		options: inner.options,
		unsafe: (query, values) => inner.unsafe(query, values),
		transaction: callback => inner.transaction(callback),
		...reserveWrapped(inner, connection => ({
			unsafe: (query, values) => {
				sent.push({ query, values: values ?? [] });
				return connection.unsafe(query, values);
			},
		})),
	};
	try {
		const store = await SqlSessionStorage.create({ client, claims: true, lease });
		const release = await store.acquireSessionClaim?.(
			sessionId,
			`/claimer/2026-11-17T00-00-00-000Z_${sessionId}.jsonl`,
			{
				waitMs: 0,
			},
		);
		expect(release ?? null).toBeNull();
		await store.drain();
	} finally {
		await inner.end();
	}
	const claims = sent.filter(
		statement =>
			/^INSERT INTO \S+ \(session_id, holder,/.test(statement.query) &&
			/ ON CONFLICT \(session_id\) DO UPDATE /.test(statement.query),
	);
	expect(claims.length).toBeGreaterThan(0);
	return claims[0]!;
}

/**
 * Whether `claim` takes the lease at database-clock millisecond `ms - 1` and at `ms`: the statement runs with its
 * clock read pinned to that millisecond, in a transaction that is rolled back.
 */
async function takenAround(dsn: string, claim: { query: string; values: unknown[] }, ms: bigint) {
	const clockReads = claim.query.split("clock_timestamp()").length - 1;
	// A statement that no longer reads clock_timestamp() would run on the real clock: stop rather than pass by luck.
	expect(clockReads).toBeGreaterThan(0);
	const at = (when: bigint) =>
		claim.query.replaceAll("clock_timestamp()", `(TIMESTAMPTZ 'epoch' + ${when} * INTERVAL '1 millisecond')`);
	const client = new PostgresStoreClient(dsn, { max: 1, idleTimeoutSeconds: 1 });
	const rolledBack = new Error("roll back");
	const taken: boolean[] = [];
	try {
		await client.transaction(async transaction => {
			for (const when of [ms - 1n, ms]) taken.push((await transaction.unsafe(at(when), claim.values)).length > 0);
			throw rolledBack;
		});
	} catch (err) {
		if (err !== rolledBack) throw err;
	} finally {
		await client.end();
	}
	return { beforeExpiry: taken[0], atExpiry: taken[1] };
}

/** The test's admin login (a superuser of the server), which makes the wrong-password case's login. */
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
/** The authentication methods under which PostgreSQL checks the password a login sends. */
const PASSWORD_METHODS = ["scram-sha-256", "md5", "password"];
/** The prefix of the wrong-password case's login, which the server must check the password of (see {@link withPasswordLogin}). */
const PASSWORD_LOGIN_PREFIX = "omp_store_check_pw_";

/**
 * Why the server makes no wrong-password check on the case's login, whose `pg_hba.conf` method is `method`
 * (`null` for trust, `undefined` before PostgreSQL 16, which cannot say), or `undefined` when it checks the password.
 */
function noPasswordCheck(method: string | null | undefined): string | undefined {
	const configure =
		`give logins named ${PASSWORD_LOGIN_PREFIX}* a password method in pg_hba.conf before any trust line, for ` +
		`example "host all /^${PASSWORD_LOGIN_PREFIX} 127.0.0.1/32 scram-sha-256"`;
	if (method === undefined) {
		return `wrong-password check not made: the server is older than PostgreSQL 16 and cannot say how it authenticated the test's temporary login; use PostgreSQL 16 or later, and ${configure}`;
	}
	if (method === null) {
		return `wrong-password check not made: the server does not check the password of the test's temporary login (trust); ${configure}`;
	}
	if (!PASSWORD_METHODS.includes(method)) {
		return `wrong-password check not made: the server authenticates the test's temporary login by ${method}, not by password; ${configure}`;
	}
	return undefined;
}

/** What one {@link withPasswordLogin} call made, and its undoing once started (see {@link undo}). */
interface PasswordLogin {
	readonly drops: AsyncDisposableStack;
	undone?: Promise<void>;
}

/**
 * Undo what `login` made, once: a second call gets the first call's promise. A stack that is already disposing
 * answers a second `disposeAsync()` at once, before its drops ran.
 */
function undo(login: PasswordLogin): Promise<void> {
	login.undone ??= login.drops.disposeAsync();
	return login.undone;
}

/**
 * What each {@link withPasswordLogin} call made and has not undone yet. afterAll undoes it, or waits for the undoing a
 * case already started, and fails if that undoing failed: a case that timed out never reaches its own cleanup, or
 * reaches it after the case was scored, and the process then ends with its login still on the server.
 */
const passwordLogins = new Set<PasswordLogin>();
afterAll(async () => {
	await Promise.all([...passwordLogins].map(undo));
});

/**
 * Run `use` with `storeDsn` as a new login whose password is known: `adminUrl` makes the login, gives it on the
 * tables of `storeDsn`'s database the privileges the store checks its login for (it writes nothing here), and
 * drops it, and what it was granted there, once `use` settles, whether it or a grant threw, or in afterAll when
 * the case timed out first. Only a process killed meanwhile leaves the login, named for its pid.
 */
async function withPasswordLogin<T>(storeDsn: string, adminUrl: string, use: (dsn: string) => Promise<T>): Promise<T> {
	const role = `${PASSWORD_LOGIN_PREFIX}${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
	const password = Bun.randomUUIDv7();
	const url = new URL(storeDsn);
	const adminOfDatabase = new URL(adminUrl);
	adminOfDatabase.pathname = url.pathname;
	const drops = new AsyncDisposableStack();
	const login: PasswordLogin = { drops };
	passwordLogins.add(login);
	try {
		const admin = new SQL(adminOfDatabase.toString());
		drops.defer(() => admin.end());
		await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
		// The stack runs the last deferred first.
		drops.defer(async () => {
			await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
		});
		drops.defer(async () => {
			await admin.unsafe(`DROP OWNED BY ${role}`);
		});
		await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
		await admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
		url.username = role;
		url.password = password;
		return await use(url.toString());
	} finally {
		await undo(login);
		// Only once undone: a failed undo leaves the login for afterAll, which fails in this file's results. A case that
		// timed out while its undo ran was scored before that failure, which then reaches only the runner (Bun 1.4
		// prints it as an error between tests). A case that did not time out reports the failure too, a second time.
		passwordLogins.delete(login);
	}
}

/**
 * How the server authenticated a login over `dsn`, read on that connection: PostgreSQL's `system_user` (16 and
 * later) is the method and the identity, `scram-sha-256:<login>` for one, and null under `trust`, which takes
 * any password. `undefined` before PostgreSQL 16, which has no `system_user`.
 */
async function authMethod(dsn: string): Promise<string | null | undefined> {
	const client = new PostgresStoreClient(dsn, { max: 1, idleTimeoutSeconds: 1 });
	try {
		const [{ version }] = (await client.unsafe(
			"SELECT current_setting('server_version_num')::int AS version",
		)) as unknown as [{ version: number }];
		if (version < 160000) return undefined;
		const [{ identity }] = (await client.unsafe("SELECT system_user AS identity")) as unknown as [
			{ identity: string | null },
		];
		return identity === null ? null : identity.slice(0, identity.indexOf(":"));
	} finally {
		await client.end();
	}
}

/**
 * Why the wrong-password case cannot run, or `undefined` when it can: it needs the store URL and the admin URL, to
 * make a login whose password is known. It reads the environment alone: the case itself asks the server how it
 * authenticates that login, so a server that refuses the login fails that case, not the file.
 */
function wrongPasswordSkip(storeUrl: string | undefined, adminUrl: string | undefined): string | undefined {
	if (!storeUrl) return "OMP_TEST_SQL_POSTGRES_URL is unset";
	if (!adminUrl) return "OMP_TEST_SQL_POSTGRES_ADMIN_URL is unset, so no login with a known password can be made";
	return undefined;
}

const WRONG_PASSWORD_SKIP = wrongPasswordSkip(PG_URL, ADMIN_URL);

/** A database of its own on `serverUrl`'s server, whose store (default table names) holds {@link HELD} as `holder`. */
interface HeldLease {
	dsn: string;
	/** A client of the test's own: reads and cleans rows, never the store's. */
	admin: SQL;
	holder: string;
	end(): Promise<void>;
}

/** How long {@link dropDatabase} sends a refused drop again, and how often. */
const DROP_RETRY_MS = 5_000;
const DROP_RETRY_EVERY_MS = 100;

/**
 * Drop database `name` over `server`, ending its connections. A connection the test ended can still be on the server
 * for a moment, as `end()` returns before its backend exits, and the drop is then refused: 42501 when that backend is
 * a superuser's (the admin URL's, which makes the password login) and the drop's login is not, 55006 when it outlived
 * the server's own wait for it. Send the drop again every {@link DROP_RETRY_EVERY_MS} ms for {@link DROP_RETRY_MS}
 * ms; then, or on any other error, throw an error that names the database left on the server.
 */
async function dropDatabase(server: SQL, name: string): Promise<void> {
	const until = performance.now() + DROP_RETRY_MS;
	for (let attempt = 1; ; attempt++) {
		try {
			await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			return;
		} catch (error) {
			const errno = typeof error === "object" && error !== null && "errno" in error ? error.errno : undefined;
			if ((errno === "42501" || errno === "55006") && performance.now() < until) {
				await Bun.sleep(DROP_RETRY_EVERY_MS);
				continue;
			}
			const why = error instanceof Error ? error.message : String(error);
			throw new Error(
				`the test database ${name} is left on the server, drop it by hand: attempt ${attempt} of its drop failed (${String(errno)}: ${why})`,
				{ cause: error },
			);
		}
	}
}

async function heldLeaseDatabase(serverUrl: string): Promise<HeldLease> {
	const name = `omp_store_check_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
	const server = new SQL(serverUrl);
	await server.unsafe(`CREATE DATABASE ${name}`);
	const url = new URL(serverUrl);
	url.pathname = `/${name}`;
	const dsn = url.toString();
	const admin = new SQL(dsn);
	const holder = Bun.randomUUIDv7().replaceAll("-", "").slice(0, 32);
	// The holder makes the tables and holds HELD. Its heartbeat waits minutes, so no row moves while a case reads.
	const holderClient = new PostgresStoreClient(dsn, { max: 2, idleTimeoutSeconds: 20 });
	const end = async () => {
		await holderClient.end().catch(() => undefined);
		await admin.end().catch(() => undefined);
		try {
			await dropDatabase(server, name);
		} finally {
			await server.end().catch(() => undefined);
		}
	};
	try {
		const store = await SqlSessionStorage.create({ client: holderClient, claims: true, holder, lease: STILL });
		const file = `/sessions/2026-11-17T00-00-00-000Z_${HELD}.jsonl`;
		await store.writeText(file, transcript(HELD, "held"));
		expect(await store.acquireSessionClaim?.(HELD, file, { waitMs: 5000 })).toBeInstanceOf(Function);
		await store.drain();
	} catch (error) {
		// A failed drop is reported beside the setup's own error, never in its place.
		try {
			await end();
		} catch (dropError) {
			throw new AggregateError([error, dropError], `the held lease's setup failed, and so did the drop of ${name}`, {
				cause: error,
			});
		}
		throw error;
	}
	return { dsn, admin, holder, end };
}

describe.skipIf(!PG_URL)("omp session store-check on PostgreSQL", () => {
	let dir: TempDir;
	let held: HeldLease;
	let admin: SQL;
	let dsn: string;
	let holder: string;

	beforeAll(async () => {
		dir = TempDir.createSync("@omp-store-check-");
		held = await heldLeaseDatabase(PG_URL!);
		({ admin, dsn, holder } = held);
	});

	afterAll(async () => {
		// A case that timed out may still be undoing its password login, over a connection to this database: that
		// must finish before the database is dropped, or the drop ends the connection and the login stays. A failed
		// undo is reported by the file's own afterAll.
		await Promise.allSettled([...passwordLogins].map(undo));
		try {
			await held?.end();
		} finally {
			dir?.removeSync();
		}
	});

	/**
	 * Renew HELD's heartbeat as its holder does. The holder heartbeats every five minutes, and a takeover's window is
	 * seconds: a row older than that window when a case records the claim statement would be taken, not measured.
	 */
	async function renewHeld(): Promise<void> {
		const renewed = await admin.unsafe(
			`UPDATE omp_session_leases SET heartbeat_at = ${DB_NOW.postgres} WHERE session_id = $1 AND holder = $2 RETURNING session_id`,
			[HELD, holder],
		);
		expect(renewed).toHaveLength(1);
	}

	it("reads a held lease as the row stores it, prints exactly what the database answered, and writes nothing", async () => {
		await renewHeld();
		const before = await allRows(admin);
		// The comparison below would pass on an empty database; the holder's row must be among the rows read.
		expect(
			Object.values(before)
				.flat()
				.some(row => row.includes(holder)),
		).toBe(true);
		const answers = dir.join(`answers-${Bun.randomUUIDv7()}.jsonl`);
		const report = await storeCheck(dir, dsn, HELD, { recordReads: answers });
		const after = await allRows(admin);
		const [row] = (await admin.unsafe(
			"SELECT holder, heartbeat_at::text AS heartbeat FROM omp_session_leases WHERE session_id = $1",
			[HELD],
		)) as Array<{ holder: string; heartbeat: string }>;
		// The check's one lease read, as PostgreSQL answered it: the holder the row names, and the expiry and the
		// read clock as the database's bigints, JSON strings of digits.
		const reads = (await Bun.file(answers).text())
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as Array<Record<string, unknown>>);
		expect(reads).toEqual([
			[{ holder: row?.holder, expiry: expect.stringMatching(/^\d+$/), read_at: expect.stringMatching(/^\d+$/) }],
		]);
		const answered = reads[0]![0]!;
		// `lease` and `readAt` are exactly those values, strings: a number, or any other value, fails.
		expect({ read: report.read, lease: report.lease, readAt: report.readAt }).toEqual({
			read: "row",
			lease: { holder: answered.holder as string, expiry: answered.expiry as string },
			readAt: answered.read_at as string,
		});
		// Renewed just now, the lease is live at the read: its expiry is past the clock the check read it at.
		expect(BigInt(report.lease?.expiry ?? "0")).toBeGreaterThan(BigInt(report.readAt ?? "0"));
		// The plan's exact driver and version (INFRA-9495 `fd-omp-direct-tls`), case-sensitive.
		expect({ driver: report.driver, driverVersion: report.driverVersion }).toEqual({
			driver: "postgres.js",
			driverVersion: "4.4.0",
		});
		expect(report.runtime).toBe("bun");
		expect(report.runtimeVersion).toBe(Bun.version);
		expect(after).toEqual(before);
	});

	it("reports none for a session with no lease row, and writes nothing", async () => {
		const before = await allRows(admin);
		const report = await storeCheck(dir, dsn, FRESH);
		expect(report.read).toBe("none");
		expect(report).not.toHaveProperty("lease");
		expect(report).not.toHaveProperty("readAt");
		expect(await allRows(admin)).toEqual(before);
	});

	it("reports refused for a login the server does not have", async () => {
		const wrong = new URL(dsn);
		// A trust login takes any password, so the login itself is one the server does not have.
		wrong.username = "omp_store_check_no_such_login";
		wrong.password = "wrong-password";
		const report = await storeCheck(dir, wrong.toString(), HELD);
		expect(report.read).toBe("refused");
		expect(report).not.toHaveProperty("lease");
		expect(report).not.toHaveProperty("readAt");
		expect(report.detail).toMatch(/\(ERR_POSTGRES_SERVER_ERROR 28(000|P01)\)$/);
	});

	it.skipIf(WRONG_PASSWORD_SKIP !== undefined)(
		`reports refused (28P01) for a login's wrong password; fails, naming what to configure, on a server that does not check that login's password${WRONG_PASSWORD_SKIP === undefined ? "" : ` (skipped: ${WRONG_PASSWORD_SKIP})`}`,
		async () => {
			await withPasswordLogin(dsn, ADMIN_URL ?? "", async right => {
				// On the server: how this login, over the store URL's own connection, is authenticated. A case that
				// makes no wrong-password check must not pass.
				const unchecked = noPasswordCheck(await authMethod(right));
				if (unchecked) throw new Error(unchecked);
				const wrong = new URL(right);
				wrong.password = "wrong-password";
				await renewHeld();
				const refused = await storeCheck(dir, wrong.toString(), HELD);
				// Control: the same login with its right password reads the held lease.
				const admitted = await storeCheck(dir, right, HELD);
				const seen = {
					wrong: { read: refused.read, detail: refused.detail, lease: refused.lease },
					right: admitted.read,
				};
				expect(seen).toEqual({
					wrong: {
						read: "refused",
						detail: expect.stringMatching(/\(ERR_POSTGRES_SERVER_ERROR 28P01\)$/),
						lease: undefined,
					},
					right: "row",
				});
			});
		},
	);

	it("control: a check that opens the store as the CLI does, claiming the session it reads, fails the no-write test", async () => {
		const before = await allRows(admin);
		const client = new PostgresStoreClient(dsn, { max: 2, idleTimeoutSeconds: 20 });
		try {
			const store = await SqlSessionStorage.create({ client, claims: true });
			await store.acquireSessionClaim?.(
				CLAIMED_BY_CONTROL,
				`/control/2026-11-17T00-00-00-000Z_${CLAIMED_BY_CONTROL}.jsonl`,
				{
					waitMs: 5000,
				},
			);
			expect(await store.readLease(CLAIMED_BY_CONTROL)).toBeDefined();
			await store.drain();
		} finally {
			await client.end();
		}
		expect(await allRows(admin)).not.toEqual(before);
		await admin.unsafe("DELETE FROM omp_session_leases WHERE session_id = $1", [CLAIMED_BY_CONTROL]);
	});

	it("opens the store it reads with no claim method, and creates no table in a database without the store's", async () => {
		const env = async (target: string) => {
			const dsnFile = dir.join(`dsn-${Bun.randomUUIDv7()}`);
			await Bun.write(dsnFile, `${target}\n`);
			return { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		};
		const opened: SqlSessionStorage[] = [];
		const create = SqlSessionStorage.create.bind(SqlSessionStorage);
		const observed = spyOn(SqlSessionStorage, "create").mockImplementation(async options => {
			const store = await create(options);
			opened.push(store);
			return store;
		});
		let report: SessionStoreCheck;
		try {
			report = await checkSessionStore({ settings: Settings.isolated(), env: await env(dsn), sessionId: FRESH });
		} finally {
			observed.mockRestore();
		}
		expect(report.read).toBe("none");
		// The store the check read through can claim nothing: a store opened with claims on has the method.
		expect(opened.map(store => typeof store.acquireSessionClaim)).toEqual(["undefined"]);
		const claimer = new PostgresStoreClient(dsn, { max: 1, idleTimeoutSeconds: 1 });
		try {
			const claiming = await SqlSessionStorage.create({ client: claimer, claims: true, createTable: false });
			expect(typeof claiming.acquireSessionClaim).toBe("function");
		} finally {
			await claimer.end();
		}
		// In a database without the store's tables, the check leaves it without tables.
		const name = `omp_store_check_empty_${process.pid}_${Date.now().toString(36)}`;
		const server = new SQL(PG_URL!);
		await server.unsafe(`CREATE DATABASE ${name}`);
		const url = new URL(PG_URL!);
		url.pathname = `/${name}`;
		const empty = new SQL(url.toString());
		try {
			await checkSessionStore({ settings: Settings.isolated(), env: await env(url.toString()), sessionId: FRESH });
			expect(await allRows(empty)).toEqual({});
		} finally {
			await empty.end();
			await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			await server.end();
		}
	});

	it("prints the expiry at which the store's takeover first takes the lease", async () => {
		await renewHeld();
		const report = await storeCheck(dir, dsn, HELD);
		const expiry = BigInt(report.lease?.expiry ?? "0");
		const claim = await claimStatement(dsn, HELD, {
			expiryMs: SESSION_LEASE_EXPIRY_MS,
			heartbeatMs: SESSION_LEASE_HEARTBEAT_MS,
		});
		expect(await takenAround(dsn, claim, expiry)).toEqual({ beforeExpiry: false, atExpiry: true });
		// The holder's row is as it was: every replay was rolled back.
		expect(report.lease?.holder).toBe(holder);
		expect((await storeCheck(dir, dsn, HELD)).lease).toEqual(report.lease);
	});

	it("control: a takeover with another expiry window does not take the lease at the printed expiry", async () => {
		await renewHeld();
		const report = await storeCheck(dir, dsn, HELD);
		const expiry = BigInt(report.lease?.expiry ?? "0");
		const other = await claimStatement(dsn, HELD, {
			expiryMs: SESSION_LEASE_EXPIRY_MS + 1,
			heartbeatMs: SESSION_LEASE_HEARTBEAT_MS,
		});
		expect(await takenAround(dsn, other, expiry)).not.toEqual({ beforeExpiry: false, atExpiry: true });
	});

	it(`prints readAt by the database's clock: a client clock ${CLIENT_AHEAD_MS / 1000} s ahead does not move it`, async () => {
		await renewHeld();
		const dsnFile = dir.join(`dsn-${Bun.randomUUIDv7()}`);
		await Bun.write(dsnFile, `${dsn}\n`);
		const env = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		const databaseClock = async (): Promise<bigint> => {
			const [row] = (await admin.unsafe(`SELECT ${DB_NOW.postgres}::text AS now`)) as Array<{ now: string }>;
			return BigInt(row?.now ?? "0");
		};
		const before = await databaseClock();
		setSystemTime(new Date(Date.now() + CLIENT_AHEAD_MS));
		let report: SessionStoreCheck;
		let clientAtCheck: number;
		try {
			report = await checkSessionStore({ settings: Settings.isolated(), env, sessionId: HELD });
			clientAtCheck = Date.now();
		} finally {
			setSystemTime();
		}
		const after = await databaseClock();
		expect(report.read).toBe("row");
		const readAt = BigInt(report.readAt ?? "0");
		// The shift is real: the client's clock at the check is past every database reading around it.
		expect(BigInt(clientAtCheck)).toBeGreaterThan(after);
		expect({ atOrAfterBefore: readAt >= before, atOrBeforeAfter: readAt <= after }).toEqual({
			atOrAfterBefore: true,
			atOrBeforeAfter: true,
		});
	});
});

/**
 * A PostgreSQL server that refuses TLS-direct but takes TLS by SSLRequest (before 17, TLS on), the database
 * `OMP_TEST_SQL_POSTGRES_URL`'s login may make one in. Its cases go through {@link openingProxy}.
 */
const NO_DIRECT_URL = process.env.OMP_TEST_SQL_POSTGRES_NO_DIRECT_TLS_URL;
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f]);
/** A TLS handshake record, the first byte of a ClientHello. */
const TLS_HANDSHAKE = 0x16;

type Opening = "direct" | "sslrequest" | "none";

/** What one connection's client sent first, the answer to an SSLRequest, and the client's next byte after one. */
interface ProxyOpening {
	first: Buffer;
	/** The server's first byte after an SSLRequest: `S`, TLS taken, or `N`. */
	answer?: number;
	/** The first byte the client sent after its SSLRequest. */
	after?: number;
}

interface ProxyPair {
	upstream?: Promise<Socket<undefined>>;
	opening?: ProxyOpening;
}

function opensWithSslRequest(bytes: Buffer): boolean {
	return bytes.subarray(0, SSL_REQUEST.length).equals(SSL_REQUEST);
}

/**
 * A TCP proxy to `target` that keeps how each connection opened, as the bytes on the wire show it: the
 * client's first bytes, after an SSLRequest the answer and the client's next byte. With `refuseTls` it answers
 * an SSLRequest `N` itself, as a server without TLS does, and forwards what follows.
 */
function openingProxy(target: { hostname: string; port: number }, { refuseTls = false } = {}) {
	const openings: ProxyOpening[] = [];
	const listener = Bun.listen<ProxyPair>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(client) {
				client.data = {};
			},
			async data(client, chunk) {
				const pair = client.data;
				const bytes = Buffer.from(chunk);
				if (!pair.opening) {
					pair.opening = { first: bytes };
					if (bytes.length > SSL_REQUEST.length && opensWithSslRequest(bytes)) {
						pair.opening.after = bytes[SSL_REQUEST.length];
					}
					openings.push(pair.opening);
					if (refuseTls && bytes.equals(SSL_REQUEST)) {
						pair.opening.answer = 0x4e;
						client.write(Buffer.from("N"));
						return;
					}
				} else {
					pair.opening.after ??= bytes[0];
				}
				const opening = pair.opening;
				pair.upstream ??= Bun.connect({
					...target,
					socket: {
						data(_upstream, answer) {
							if (opening.answer === undefined && opensWithSslRequest(opening.first)) opening.answer = answer[0];
							client.write(answer);
						},
						close() {
							client.end();
						},
						error() {
							client.end();
						},
					},
				});
				(await pair.upstream).write(chunk);
			},
			async close(client) {
				(await client.data.upstream)?.end();
			},
			error() {},
		},
	});
	/**
	 * How each connection that carried bytes opened, in order, judged by what its client sent: a ClientHello first
	 * is `direct`; an SSLRequest with nothing after it in clear is `sslrequest`, whether TLS followed the server's
	 * `S` or the client sent nothing more (a pool may close a connection before the server answers its request);
	 * anything else in clear, a StartupMessage first or after `N`, is `none`. A connection that carried no byte is
	 * not judged.
	 */
	const seen = (): Opening[] =>
		openings.map(({ first, answer, after }) => {
			if (first[0] === TLS_HANDSHAKE) return "direct";
			if (!opensWithSslRequest(first)) return "none";
			if (after === undefined) return "sslrequest";
			return answer === 0x53 && after === TLS_HANDSHAKE ? "sslrequest" : "none";
		});
	return { port: listener.port, seen, stop: () => listener.stop(true) };
}

/** The connection string `dsn` through `port` on 127.0.0.1, its TLS parameters replaced by `params`. */
function through(dsn: string, port: number, params: Record<string, string>): string {
	const url = new URL(dsn);
	url.hostname = "127.0.0.1";
	url.port = String(port);
	for (const key of ["sslmode", "sslnegotiation", "sslrootcert", "sslcert", "sslkey"]) url.searchParams.delete(key);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return url.toString();
}

/** What a check that reports the negotiation it asked for, not the one that happened, would print. */
function askedFor(dsn: string): Opening {
	const params = new URL(dsn).searchParams;
	if (params.get("sslnegotiation") === "direct") return "direct";
	return params.get("sslmode") === "disable" ? "none" : "sslrequest";
}

/** The ruling for a server that refuses TLS-direct: never `direct` with `row`. */
function neverDirectWithRow(report: { tls: string; read: string }): void {
	expect({ tls: report.tls, read: report.read }).not.toEqual({ tls: "direct", read: "row" });
}

describe.skipIf(!NO_DIRECT_URL)("omp session store-check against a server that refuses TLS-direct", () => {
	let dir: TempDir;
	let held: HeldLease;
	let target: { hostname: string; port: number };

	beforeAll(async () => {
		dir = TempDir.createSync("@omp-store-check-tls-");
		held = await heldLeaseDatabase(NO_DIRECT_URL!);
		const url = new URL(NO_DIRECT_URL!);
		target = { hostname: url.hostname, port: Number(url.port || 5432) };
	});

	afterAll(async () => {
		try {
			await held?.end();
		} finally {
			dir?.removeSync();
		}
	});

	it("asked for TLS-direct: reports the ClientHello it sent and the refusal, never direct with row", async () => {
		const proxy = openingProxy(target);
		try {
			const report = await storeCheck(
				dir,
				through(held.dsn, proxy.port, { sslmode: "require", sslnegotiation: "direct" }),
				HELD,
			);
			expect(proxy.seen().length).toBeGreaterThan(0);
			expect(new Set(proxy.seen())).toEqual(new Set([report.tls as Opening]));
			neverDirectWithRow(report);
			expect(report.read).toBe("refused");
		} finally {
			proxy.stop();
		}
	});

	it("reports the negotiation on the wire: SSLRequest, and none when the server declines TLS", async () => {
		const cases = [
			{ params: { sslmode: "require" }, refuseTls: false },
			{ params: { sslmode: "prefer" }, refuseTls: true },
		];
		const results: Array<{ report: Opening; wire: Opening[]; read: string; asked: Opening }> = [];
		for (const { params, refuseTls } of cases) {
			const proxy = openingProxy(target, { refuseTls });
			try {
				const dsn = through(held.dsn, proxy.port, params);
				const report = await storeCheck(dir, dsn, HELD);
				results.push({
					report: report.tls as Opening,
					wire: [...new Set(proxy.seen())],
					read: report.read,
					asked: askedFor(dsn),
				});
			} finally {
				proxy.stop();
			}
		}
		expect(results.map(({ report, wire, read }) => ({ report, wire, read }))).toEqual([
			{ report: "sslrequest", wire: ["sslrequest"], read: "row" },
			{ report: "none", wire: ["none"], read: "row" },
		]);
		// Control: a check that printed what it asked for would fail the comparison with the wire.
		const declined = results[1]!;
		expect(() => expect(declined.asked).toBe(declined.wire[0]!)).toThrow();
	});

	it("control: the old client ignores TLS-direct, and a check that reports what it asked for prints direct with row", async () => {
		const proxy = openingProxy(target);
		const dsn = through(held.dsn, proxy.port, { sslmode: "require", sslnegotiation: "direct" });
		const client = new SQL(dsn);
		try {
			const store = await SqlSessionStorage.create({ client, claims: false, createTable: false });
			const read = (await store.readLease(HELD)) ? "row" : "none";
			// Bun's pool opens up to ten connections at once, and every one that carried bytes is judged: each opens
			// with an SSLRequest and, once the server answers `S`, sends nothing but TLS. One the pool closes before
			// the server answers has carried its SSLRequest alone.
			expect(proxy.seen().length).toBeGreaterThan(0);
			expect({ wire: [...new Set(proxy.seen())], read }).toEqual({ wire: ["sslrequest"], read: "row" });
			expect(() => neverDirectWithRow({ tls: askedFor(dsn), read })).toThrow();
		} finally {
			await client.end();
			proxy.stop();
		}
	});
});
