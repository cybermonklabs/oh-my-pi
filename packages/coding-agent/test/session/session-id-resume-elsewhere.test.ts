/**
 * Spec R1, check `c-replaced`: another project's directory holds a replaced file named for X (it holds Y now), a copy
 * that continues X (it holds W) and a `current.jsonl` of another session; a third project's directory holds an
 * unrelated session. `--resume X` and `--resume <first 8 characters of X>`, each with `OMP_SESSION_EXCLUSIVE` unset and
 * `1`, answer not found and write nothing. Each reads the id table once, by its index: an equality on `session_id` for
 * the whole id, a range for the prefix. The predicate is read in the statements the store sends and, on PostgreSQL, in
 * the server's `pg_stat_statements`. Each PostgreSQL reader uses a fresh login role, granted only the fixture's tables,
 * so only its own statements count even when another client uses the same database, and its cleanup touches no
 * other client's table. A role belongs to the whole server. A login with CREATEROLE may create one, but PostgreSQL 16
 * and later grant the creator only `ADMIN TRUE, INHERIT FALSE, SET FALSE` on it, which holds none of the role's
 * privileges, so the creator's `DROP OWNED BY` is refused (42501). The role is therefore made and removed through
 * `OMP_TEST_SQL_POSTGRES_ADMIN_URL`, a superuser, and the grants and the extension, which belong to one database,
 * go to the database the store writes in.
 * If the server evicts statistics while the lookup runs,
 * only the server-side count is unavailable; the client recorder still asserts the predicate and count.
 * No header or slice outside the role's own directory is read: the table names none for the requested key.
 * SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database on a server that preloads
 * `pg_stat_statements` (`shared_preload_libraries`; the test makes the extension in its database) and
 * `OMP_TEST_SQL_POSTGRES_ADMIN_URL` names a superuser on that same database; without the admin URL the PostgreSQL
 * leg skips with its reason.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const X = "0a1b2c3d-6666-7000-8000-0000000000a1";
const Y = "0e2f3a4b-7777-7000-8000-0000000000b2";
const W = "0c5d6e7f-8888-7000-8000-0000000000c3";
const V = "0d4e5f60-9999-7000-8000-0000000000d4";
const Z = "0f6a7b8c-aaaa-7000-8000-0000000000e5";

/** A statement on an id table: its text names a relation `<table>_ids`. */
const ID_TABLE_STATEMENT = /\w_ids\b/;

/** A statement the server ran, as `pg_stat_statements` records it, and how many times it ran. */
interface ServerStatement {
	query: string;
	calls: number;
}

/**
 * The statements on an id table in the store's database (PostgreSQL), by `queryid`, from `pg_stat_statements`,
 * read through `stats`. `pg_stat_statements` shows another role's statement text only to a superuser or a member of
 * `pg_read_all_stats`, and the store's login is neither, so this reads with the admin URL's superuser; the rows
 * are still only the reader role's, by its oid.
 */
async function idTableStatements(stats: SQL, role: string): Promise<Map<string, ServerStatement>> {
	const rows = (await stats.unsafe(
		"SELECT queryid::text AS id, query, calls FROM pg_stat_statements " +
			"WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
			"AND userid = (SELECT oid FROM pg_roles WHERE rolname = $1)",
		[role],
	)) as Array<{ id: string; query: string; calls: number }>;
	const statements = new Map<string, ServerStatement>();
	for (const row of rows) {
		const query = String(row.query);
		if (!ID_TABLE_STATEMENT.test(query)) continue;
		const id = String(row.id);
		statements.set(id, { query, calls: (statements.get(id)?.calls ?? 0) + Number(row.calls) });
	}
	return statements;
}

/** How many times `pg_stat_statements` evicted entries to make room, from `pg_stat_statements_info`. */
async function deallocations(stats: SQL): Promise<number> {
	const [row] = (await stats.unsafe("SELECT dealloc FROM pg_stat_statements_info")) as Array<{ dealloc: number }>;
	return Number(row?.dealloc);
}

function sessionText(id: string, cwd: string, continuationOf?: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${[
		{ type: "session", version: 3, id, cwd, timestamp, ...(continuationOf ? { continuationOf } : {}) },
		{ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
	]
		.map(line => JSON.stringify(line))
		.join("\n")}\n`;
}

/** `client`, with every statement it sends, inside a transaction or not, pushed to `statements`. */
function recording(client: SqlSessionStorageClient, statements: string[]): SqlSessionStorageClient {
	const record = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			statements.push(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe(query, values) {
			statements.push(query);
			return client.unsafe(query, values);
		},
		transaction: callback => client.transaction(transaction => callback(record(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, record),
	};
}

/** The superuser on the store's database: this leg makes and drops a login role of its own. */
const PG_ADMIN = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL ?? "";

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
] as const;

for (const backend of backends) {
	// A leg with a server but no admin URL skips, and says so: a role this leg cannot remove would stay on a shared
	// server, and a run that silently dropped the PostgreSQL leg would report the same pass as a run that made it.
	const noAdmin = backend.kind === "postgres" && !!backend.url && !PG_ADMIN;
	if (noAdmin) {
		console.log(
			"RESUME_ELSEWHERE postgres skipped: set OMP_TEST_SQL_POSTGRES_ADMIN_URL, a superuser on the database " +
				"OMP_TEST_SQL_POSTGRES_URL names, which makes and drops this leg's reader login",
		);
	}
	const title = `--resume of a replaced file in another project's directory (${backend.kind})`;
	describe.skipIf(!backend.url || noAdmin)(title, () => {
		let cleanup: AsyncDisposableStack;
		let temp: TempDir;
		beforeEach(() => {
			cleanup = new AsyncDisposableStack();
			const previousStorage = defaultSessionStorage();
			const previousExclusive = process.env.OMP_SESSION_EXCLUSIVE;
			cleanup.defer(() => {
				setDefaultSessionStorage(previousStorage);
				if (previousExclusive === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
				else process.env.OMP_SESSION_EXCLUSIVE = previousExclusive;
			});
			temp = TempDir.createSync("@omp-resume-elsewhere-");
			useAgentDir(cleanup, temp.join("agent"));
		});
		afterEach(async () => {
			await cleanup.disposeAsync();
			temp.removeSync();
		});

		for (const key of ["whole", "prefix"] as const) {
			for (const exclusive of [undefined, "1"] as const) {
				it(`answers not found for the ${key} id with OMP_SESSION_EXCLUSIVE=${exclusive ?? "unset"}`, async () => {
					const db = await openLeaseDb(backend.kind, backend.url ?? "");
					const role = `m2b_statement_${crypto.randomUUID().replaceAll("-", "")}`;
					let madeRole = false;
					// The superuser that makes and drops `role` and reads its statistics. It is made inside the `try`,
					// so a URL it cannot parse still reaches the fixture's disposal below.
					let admin: SQL | undefined;
					try {
						if (db.adapter === "postgres") admin = new SQL(PG_ADMIN, { max: 1 });
						const writer = await db.open({ claims: false });
						let readerDsn: string | undefined;
						if (admin) {
							// Nothing privileged runs until the admin login is shown to be a superuser on the store's own
							// database, writable. A name check alone passes for two servers that hold databases of one
							// name; the fixture's own table, made through the store's connection a moment ago, must be
							// visible; and a physical standby, which replays that table too, is read-only.
							const [who] = (await admin.unsafe(
								"SELECT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) AS super, " +
									"to_regclass($1) IS NOT NULL AS seen, " +
									"current_setting('transaction_read_only') = 'off' AS writable",
								[`public.${db.table}`],
							)) as Array<{ super: boolean; seen: boolean; writable: boolean }>;
							expect(who?.super).toBe(true);
							expect(who?.seen).toBe(true);
							expect(who?.writable).toBe(true);
							// `pg_stat_statements` is no trusted extension: only a superuser may make it.
							await admin.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
							const secret = crypto.randomUUID();
							await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`);
							madeRole = true;
							// The fixture's tables only. A grant on every table of a schema other test processes share,
							// and the cleanup's DROP OWNED BY that revokes it, rewrite the catalog rows of tables they
							// drop meanwhile, which PostgreSQL refuses ("tuple concurrently deleted").
							const tables = await db.sql(
								"SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables " +
									"WHERE schemaname = 'public' AND (tablename = @1 OR starts_with(tablename, @2))",
								[db.table, `${db.table}_`],
							);
							await db.sql(`GRANT ALL ON ${tables.map(table => String(table.name)).join(", ")} TO ${role}`);
							const readerUrl = new URL(db.dsn);
							readerUrl.username = role;
							readerUrl.password = secret;
							readerDsn = readerUrl.toString();
						}
						const statements: string[] = [];
						const storage = await db.open({
							dsn: readerDsn,
							claims: false,
							load: false,
							wrap: client => recording(client, statements),
						});
						setDefaultSessionStorage(storage);
						const roleCwd = temp.join("role-project");
						const otherCwd = temp.join("other-project");
						const thirdCwd = temp.join("third-project");
						for (const cwd of [roleCwd, otherCwd, thirdCwd]) fs.mkdirSync(cwd, { recursive: true });
						const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, storage);
						const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, storage);
						const thirdDir = SessionManager.getDefaultSessionDir(thirdCwd, undefined, storage);
						const stored = [
							[path.join(otherDir, `2026-12-05T00-00-00-001Z_${X}.jsonl`), sessionText(Y, otherCwd)],
							[path.join(otherDir, `2026-12-05T00-00-00-005Z_${W}.jsonl`), sessionText(W, otherCwd, X)],
							[path.join(otherDir, "current.jsonl"), sessionText(V, otherCwd)],
							[path.join(thirdDir, `2026-12-05T00-00-00-002Z_${Z}.jsonl`), sessionText(Z, thirdCwd)],
						] as const;
						for (const [file, text] of stored) await writer.writeText(file, text);
						await writer.drain();
						// As the CLI opens it: the launch loads the role's own session directory.
						await storage.load?.({ dirs: [roleDir] });
						const reads = new Map<string, number>();
						const store = storage as unknown as Record<string, unknown>;
						for (const method of ["readTextSlices", "readText", "readChunks"]) {
							const original = store[method];
							if (typeof original !== "function") continue;
							store[method] = function (this: unknown, ...args: unknown[]) {
								const file = String(args[0]);
								reads.set(file, (reads.get(file) ?? 0) + 1);
								return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
							};
						}
						statements.length = 0;
						// `dealloc` is read before the first read of the statements and after the second, so it counts
						// every eviction between them.
						const deallocBefore = admin ? await deallocations(admin) : undefined;
						const serverBefore = admin ? await idTableStatements(admin, role) : undefined;
						if (exclusive) process.env.OMP_SESSION_EXCLUSIVE = exclusive;
						else delete process.env.OMP_SESSION_EXCLUSIVE;
						const arg = key === "whole" ? X : X.slice(0, 8);
						const outcome = await createSessionManager(
							parseArgs(["--resume", arg]),
							roleCwd,
							Settings.isolated({ "marketplace.autoUpdate": "off" }),
						).then(
							manager => `opened ${manager?.getSessionFile()}`,
							(error: unknown) => String(error),
						);
						const idStatements = statements.filter(query => query.includes(`${db.table}_ids`));
						const serverAfter = admin === undefined ? undefined : await idTableStatements(admin, role);
						const deallocAfter = admin === undefined ? undefined : await deallocations(admin);
						const evicted = deallocAfter !== deallocBefore;
						// What ran on the server between the two reads of `pg_stat_statements`, when no eviction came
						// between them.
						const serverRan =
							serverBefore === undefined || serverAfter === undefined || evicted
								? undefined
								: [...serverAfter].flatMap(([id, { query, calls }]) => {
										const ran = calls - (serverBefore.get(id)?.calls ?? 0);
										return ran > 0 ? [{ query, calls: ran }] : [];
									});
						const outside = [...reads.entries()].filter(([file]) => !file.startsWith(`${roleDir}${path.sep}`));
						console.log(
							"RESUME_ELSEWHERE",
							backend.kind,
							key,
							exclusive ?? "unset",
							JSON.stringify({
								outcome,
								idStatements,
								serverRan,
								dealloc: [deallocBefore, deallocAfter],
								reads: Object.fromEntries(reads),
							}),
						);
						if (evicted) {
							console.log(
								"RESUME_ELSEWHERE",
								backend.kind,
								key,
								exclusive ?? "unset",
								`server-side count not measured: pg_stat_statements evicted entries (dealloc ${deallocBefore} to ${deallocAfter})`,
							);
						}
						expect(outcome).toContain("not found");
						if (serverRan) {
							expect(serverRan.map(statement => statement.calls)).toEqual([1]);
							expect(serverRan[0].query).toMatch(
								key === "whole" ? /\bsession_id = / : /\bsession_id >= [\s\S]*\bsession_id < /,
							);
						}
						expect(idStatements).toHaveLength(1);
						expect(idStatements[0]).toMatch(
							key === "whole" ? /\bsession_id = / : /\bsession_id >= [\s\S]*\bsession_id < /,
						);
						expect(outside).toEqual([]);
						expect((await db.paths()).sort()).toEqual(stored.map(([file]) => file).sort());
					} finally {
						try {
							await db[Symbol.asyncDispose]();
						} finally {
							if (admin) {
								try {
									// The role owns nothing, but it holds the grants above in this database, which
									// `DROP ROLE` alone refuses to leave behind. Neither statement is swallowed, and
									// both run even where the fixture's own disposal threw: a login left on a shared
									// server is the leak this cleanup exists to prevent.
									if (madeRole) {
										await admin.unsafe(`DROP OWNED BY ${role}`);
										await admin.unsafe(`DROP ROLE ${role}`);
									}
								} finally {
									await admin.close({ timeout: 0 });
								}
							}
						}
					}
				});
			}
		}
	});
}
