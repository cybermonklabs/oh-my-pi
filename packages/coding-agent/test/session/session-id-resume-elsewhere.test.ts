/**
 * Spec R1, check `c-replaced`: another project's directory holds a replaced file named for X (it holds Y now), a copy
 * that continues X (it holds W) and a `current.jsonl` of another session; a third project's directory holds an
 * unrelated session. `--resume X` and `--resume <first 8 characters of X>`, each with `OMP_SESSION_EXCLUSIVE` unset and
 * `1`, answer not found and write nothing. Each reads the id table once, by its index: an equality on `session_id` for
 * the whole id, a range for the prefix. The predicate is read in the statements the store sends and, on PostgreSQL
 * when `OMP_TEST_SQL_POSTGRES_ADMIN_URL` is set and its server preloads `pg_stat_statements`, in the server's
 * `pg_stat_statements`. There each reader uses a fresh login role, which the admin makes, so only its own statements
 * count even when another client uses the same database. Without that admin URL or preload, or if the server evicts
 * statistics while the lookup runs, only the server-side count is unavailable; the client recorder still asserts the
 * predicate and count.
 * No header or slice outside the role's own directory is read: the table names none for the requested key.
 * SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database.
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
import {
	dropRoleOnDispose,
	openPostgresAdmin,
	POSTGRES_ADMIN_URL,
	type PostgresAdmin,
} from "../helpers/postgres-admin";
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
 * The statements on an id table in `admin`'s database (PostgreSQL), by `queryid`, from `pg_stat_statements`: the
 * admin, a superuser, reads every login's.
 */
async function idTableStatements(admin: PostgresAdmin, role: string): Promise<Map<string, ServerStatement>> {
	const rows: Array<Record<string, unknown>> = await admin.unsafe(
		"SELECT queryid::text AS id, query, calls FROM pg_stat_statements " +
			"WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
			"AND userid = (SELECT oid FROM pg_roles WHERE rolname = $1)",
		[role],
	);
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
async function deallocations(admin: PostgresAdmin): Promise<number> {
	const [row] = await admin.unsafe("SELECT dealloc FROM pg_stat_statements_info");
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

const backends = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
] as const;

/**
 * A connection as `OMP_TEST_SQL_POSTGRES_ADMIN_URL`'s login, for PostgreSQL when that URL is set and its server
 * preloads `pg_stat_statements`: it makes the extension and the reader's role (the store's login may have no
 * CREATEROLE) and reads every login's statements. Otherwise undefined: the store's login reads, and only the client
 * recorder counts the statements. Asked in each case, so an unreachable admin server fails no SQLite case.
 */
async function statementStatsAdmin(kind: string): Promise<PostgresAdmin | undefined> {
	if (kind !== "postgres" || POSTGRES_ADMIN_URL === undefined) return undefined;
	const admin = openPostgresAdmin();
	let preloaded = false;
	try {
		const [row] = await admin.unsafe("SELECT pg_catalog.current_setting('shared_preload_libraries') AS libraries");
		preloaded = String(row?.libraries)
			.split(",")
			.some(library => library.trim() === "pg_stat_statements");
	} finally {
		if (!preloaded) await admin.end();
	}
	return preloaded ? admin : undefined;
}

for (const backend of backends) {
	describe.skipIf(!backend.url)(`--resume of a replaced file in another project's directory (${backend.kind})`, () => {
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
					await using admin = await statementStatsAdmin(backend.kind);
					// Disposed before the admin's connection ends: it drops the reader's role, even if the store's
					// dispose in the finally throws.
					await using drops = new AsyncDisposableStack();
					const db = await openLeaseDb(backend.kind, backend.url ?? "");
					const role = `m2b_statement_${crypto.randomUUID().replaceAll("-", "")}`;
					try {
						await admin?.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
						const writer = await db.open({ claims: false });
						let readerDsn: string | undefined;
						if (admin) {
							const secret = crypto.randomUUID();
							await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`);
							dropRoleOnDispose(drops, admin, role);
							await db.sql(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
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
						const serverAfter =
							admin === undefined || serverBefore === undefined
								? undefined
								: await idTableStatements(admin, role);
						const deallocAfter =
							admin === undefined || serverBefore === undefined ? undefined : await deallocations(admin);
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
						if (db.adapter === "postgres" && admin === undefined) {
							console.log(
								"RESUME_ELSEWHERE",
								backend.kind,
								key,
								exclusive ?? "unset",
								"server-side count not measured: no admin URL, or its server does not preload pg_stat_statements",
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
						await db[Symbol.asyncDispose]();
					}
				});
			}
		}
	});
}
