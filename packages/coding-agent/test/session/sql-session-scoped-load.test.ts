/**
 * Scoped loads of SQL and Redis session storage: a store loads no row when it
 * opens, `refresh(scope)` and `load(scope)` read a directory with everything
 * under it in one read (on PostgreSQL by a range of `path COLLATE "C"`, which
 * the index `<table>_cpath` serves; on MySQL and SQLite by the primary key's
 * range; on Redis by one `SCAN` of the directory's file keys) and each path by
 * its key, and a synchronous call on a path or directory not loaded throws
 * `SessionIndexScopeError` naming it instead of answering that it is absent.
 * The roster scan and the listing of artifacts directories read their own scope.
 * SQLite always; PostgreSQL, MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones (the
 * PostgreSQL database collated `en_US.UTF-8`, where `'a/b' < 'a0'` is false).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
	transcriptFiles,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { listSessions, recoverOrphanedBackups } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, type TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

const ROOT = "/sessions";
const DIR = `${ROOT}/--role--`;
const OTHER = `${ROOT}/--other--`;
const ID = "01a1f600-0000-7000-8000-0000000000a1";
/** Paths under {@link DIR}, at any depth, the one whose name starts below the space included. */
const UNDER = [
	`${DIR}/2026-12-05T00-00-00-001Z_${ID}.jsonl`,
	`${DIR}/current.jsonl`,
	`${DIR}/2026-12-05T00-00-00-001Z_${ID}/Worker.jsonl`,
	`${DIR}/2026-12-05T00-00-00-001Z_${ID}/Worker/Nested.jsonl`,
	`${DIR}/\tleading-tab.jsonl`,
];
/**
 * Paths next to {@link DIR} that a directory load must not read: the same stem
 * followed by a space, a "0", a hyphen, a "!" (below "/"), an upper-case
 * spelling, the session file the directory belongs to, and another directory.
 * Under `en_US.UTF-8` several of them sort inside the plain key range of
 * `<dir>/` to `<dir>0`.
 */
const BESIDE = [
	`${DIR} x/a.jsonl`,
	`${DIR}0/a.jsonl`,
	`${DIR}-y/a.jsonl`,
	`${DIR}!/a.jsonl`,
	`${ROOT}/--ROLE--/a.jsonl`,
	`${DIR}.jsonl`,
	`${OTHER}/b.jsonl`,
];

/** A statement that loads index rows, the values it bound, and the paths it returned, sorted. */
interface IndexLoad {
	sql: string;
	values: unknown[];
	paths: string[];
}

/** `client`, recording each statement that loads index rows (path, `mtime_ms`, `byte_len`) in `loads`. */
function recordingLoads(client: SqlSessionStorageClient, loads: IndexLoad[]): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			if (query.startsWith("SELECT path, mtime_ms, byte_len FROM ")) {
				const rows = result as unknown as Array<{ path: unknown }>;
				loads.push({ sql: query, values: [...(values ?? [])], paths: rows.map(row => String(row.path)).sort() });
			}
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

/** Write each of `paths` through a store that loaded every path, and let the writes land. */
async function seed(storage: SqlSessionStorage | RedisSessionStorage, paths: readonly string[]): Promise<void> {
	await storage.refresh();
	for (const file of paths) await storage.writeText(file, transcript(ID, file));
	await storage.drain();
}

/** The error a synchronous call throws, or `undefined` when it returns. */
function thrown(call: () => unknown): unknown {
	try {
		call();
		return undefined;
	} catch (error) {
		return error;
	}
}

/** Expect `call` to refuse a path not loaded, naming `path`. */
function expectRefused(call: () => unknown, path: string | undefined): void {
	const error = thrown(call);
	expect(error).toBeInstanceOf(SessionIndexScopeError);
	expect((error as SessionIndexScopeError).path).toBe(path);
}

/** One SQL backend's fixture, with a store whose index loads are recorded. */
interface SqlBackend {
	db: LeaseDb;
	loads: IndexLoad[];
	open(options?: { createTable?: boolean }): Promise<SqlSessionStorage>;
}

async function sqlBackend(adapter: SqlSessionStorageAdapter, url: string): Promise<SqlBackend> {
	const db = await openLeaseDb(adapter, url);
	const loads: IndexLoad[] = [];
	return {
		db,
		loads,
		open: options =>
			db.open({ claims: false, load: false, ...options, wrap: client => recordingLoads(client, loads) }),
	};
}

describe("scoped loads of SQL session storage", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`loads no row at open, a directory with everything under it in one read, and a path by its key, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const writer = await backend.open();
				await seed(writer, [...UNDER, ...BESIDE]);
				backend.loads.length = 0;

				const reader = await backend.open();
				expect(backend.loads, "the open loads no row").toEqual([]);
				expectRefused(() => reader.statSync(UNDER[0]), UNDER[0]);

				await reader.refresh({ dirs: [DIR] });
				expect(backend.loads, "one read of the directory").toHaveLength(1);
				expect(backend.loads[0].paths).toEqual([...UNDER].sort());
				expect(reader.listFilesSync(DIR, "*.jsonl").sort()).toEqual(
					UNDER.filter(file => file.split("/").length === 4).sort(),
				);
				expect(reader.listDirsSync(DIR)).toEqual([`2026-12-05T00-00-00-001Z_${ID}`]);
				expect(reader.existsSync(UNDER[3])).toBe(true);
				for (const file of BESIDE) expectRefused(() => reader.existsSync(file), file);

				backend.loads.length = 0;
				const missing = `${OTHER}/missing.jsonl`;
				await reader.refresh({ paths: [BESIDE[6], missing] });
				expect(backend.loads, "one keyed read of both paths").toHaveLength(1);
				expect(backend.loads[0].sql).toContain(" IN (");
				expect(backend.loads[0].paths).toEqual([BESIDE[6]]);
				expect(reader.existsSync(BESIDE[6])).toBe(true);
				expect(reader.existsSync(missing), "a path loaded by key answers that it is absent").toBe(false);
				expectRefused(() => reader.listFilesSync(OTHER, "*.jsonl"), OTHER);

				backend.loads.length = 0;
				await reader.load({ dirs: [DIR, `${DIR}/2026-12-05T00-00-00-001Z_${ID}`], paths: [UNDER[1]] });
				expect(backend.loads, "load reads nothing already loaded").toEqual([]);
			},
		);
	}

	it.skipIf(!POSTGRES_URL)(
		"makes <table>_cpath with the session table, reads a directory by its range, and its table checks accept the index, on PostgreSQL",
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			await seed(writer, [...UNDER, ...BESIDE]);
			const [index] = await backend.db.sql(
				`SELECT c.relname AS name, l.collname AS collation, i.indexprs IS NULL AS plain, i.indpred IS NULL AS whole ` +
					`FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_collation l ON l.oid = i.indcollation[0] ` +
					`WHERE i.indrelid = '${backend.db.table}'::regclass AND c.relname = '${backend.db.table}_cpath'`,
			);
			expect(index).toEqual({ name: `${backend.db.table}_cpath`, collation: "C", plain: true, whole: true });
			// A store that makes no table checks the tables, the index among them, and opens.
			const checked = await backend.open({ createTable: false });
			backend.loads.length = 0;
			await checked.refresh({ dirs: [DIR] });
			expect(backend.loads[0].paths).toEqual([...UNDER].sort());
			expect(backend.loads[0].sql).toContain('path COLLATE "C" >= $');
			// The read the store sent goes by the index, with sequential scans off so a small table cannot hide it.
			const explain = new SQL({ url: POSTGRES_URL!, max: 1 });
			try {
				await explain.transaction(async transaction => {
					await transaction.unsafe("SET LOCAL enable_seqscan = off");
					const plan = (await transaction.unsafe(
						`EXPLAIN ${backend.loads[0].sql}`,
						backend.loads[0].values,
					)) as Array<Record<string, string>>;
					expect(plan.map(row => Object.values(row)[0]).join("\n")).toContain(`${backend.db.table}_cpath`);
				});
			} finally {
				await explain.end();
			}
		},
	);

	it.skipIf(!POSTGRES_URL)(
		'without an index on path COLLATE "C" says so once at open, loads every row at its first directory load and only the directory\'s rows after, on PostgreSQL',
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			await seed(writer, [...UNDER, ...BESIDE]);
			await backend.db.sql(`DROP INDEX ${backend.db.table}_cpath`);
			const warn = spyOn(logger, "warn");
			try {
				const reader = await backend.open();
				const said = warn.mock.calls.filter(([message]) =>
					String(message).includes('no index on path COLLATE "C"'),
				);
				expect(said, "said once at open").toHaveLength(1);
				backend.loads.length = 0;
				await reader.refresh({ dirs: [DIR] });
				expect(backend.loads).toHaveLength(1);
				expect(backend.loads[0].paths, "every row").toEqual([...UNDER, ...BESIDE].sort());
				expect(reader.listAllSync().sort()).toEqual([...UNDER, ...BESIDE].sort());
				backend.loads.length = 0;
				await reader.refresh({ dirs: [DIR] });
				expect(backend.loads).toHaveLength(1);
				expect(backend.loads[0].paths, "the directory's rows").toEqual([...UNDER].sort());
				expect(backend.loads[0].sql).not.toContain('COLLATE "C" >=');
				expect(
					warn.mock.calls.filter(([message]) => String(message).includes('no index on path COLLATE "C"')),
				).toHaveLength(1);
			} finally {
				warn.mockRestore();
			}
		},
	);

	for (const variant of ["posix", "pattern"] as const) {
		it.skipIf(!POSTGRES_URL)(`a ${variant} path index cannot hide the whole-load fallback warning`, async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			await seed(writer, [...UNDER, ...BESIDE]);
			backend.loads.length = 0;
			await writer.refresh({ dirs: [DIR] });
			const range = backend.loads[0];
			await backend.db.sql(`DROP INDEX ${backend.db.table}_cpath`);
			const key = variant === "posix" ? 'path COLLATE "POSIX"' : 'path COLLATE "C" text_pattern_ops';
			await backend.db.sql(`CREATE INDEX ${backend.db.table}_wrong ON ${backend.db.table} (${key})`);
			const warn = spyOn(logger, "warn");
			try {
				const reader = await backend.open({ createTable: false });
				expect(
					warn.mock.calls.filter(([message]) => String(message).includes('no index on path COLLATE "C"')),
				).toHaveLength(1);
				backend.loads.length = 0;
				await reader.load({ dirs: [DIR] });
				expect(backend.loads.map(load => load.paths)).toEqual([[...UNDER, ...BESIDE].sort()]);
				const explain = new SQL(POSTGRES_URL!);
				try {
					await explain.transaction(async transaction => {
						await transaction.unsafe("SET LOCAL enable_seqscan = off");
						const plan = (await transaction.unsafe(`EXPLAIN ${range.sql}`, range.values)) as Array<
							Record<string, string>
						>;
						expect(plan.map(row => Object.values(row)[0]).join("\n")).not.toContain("Index Cond");
					});
				} finally {
					await explain.end();
				}
			} finally {
				warn.mockRestore();
			}
		});
	}

	it.skipIf(!REDIS_URL)(
		"loads no key at open, a directory by its file keys and a path by its key, on Redis",
		async () => {
			const prefix = `omp-test:scoped:${crypto.randomUUID()}:`;
			const client = new RedisClient(REDIS_URL!);
			try {
				const writer = await RedisSessionStorage.create({ client, prefix });
				await seed(writer, [...UNDER, ...BESIDE]);
				const reader = await RedisSessionStorage.create({ client, prefix });
				expectRefused(() => reader.existsSync(UNDER[0]), UNDER[0]);
				await reader.refresh({ dirs: [DIR] });
				expect(reader.listFilesSync(DIR, "*.jsonl").sort()).toEqual(
					UNDER.filter(file => file.split("/").length === 4).sort(),
				);
				expect(reader.existsSync(UNDER[3])).toBe(true);
				for (const file of BESIDE) expectRefused(() => reader.existsSync(file), file);
				await reader.refresh({ paths: [BESIDE[6], `${OTHER}/missing.jsonl`] });
				expect(reader.statSync(BESIDE[6]).size).toBe(Buffer.byteLength(transcript(ID, BESIDE[6])));
				expect(reader.existsSync(`${OTHER}/missing.jsonl`)).toBe(false);
			} finally {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
				client.close();
			}
		},
	);
});

/** The measurement counter a listing reports the keys it visits to. */
const COUNTERS = Symbol.for("omp.session-store-harness");

describe("the synchronous view of a scoped store, on PostgreSQL", () => {
	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[COUNTERS];
	});

	it.skipIf(!POSTGRES_URL)(
		"refuses every synchronous call on a path or directory not loaded, naming it, and reads one by its key on an asynchronous call",
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			await seed(writer, UNDER);
			const reader = await backend.open();
			const file = UNDER[0];
			expectRefused(() => reader.existsSync(file), file);
			expectRefused(() => reader.existsConfirmedSync(file), file);
			expectRefused(() => reader.statSync(file), file);
			expectRefused(() => reader.listFilesSync(DIR, "*.jsonl"), DIR);
			expectRefused(() => reader.listDirsSync(DIR), DIR);
			expectRefused(() => reader.writeTextSync(file, "x\n"), file);
			expectRefused(() => reader.writeLinesSync(file, ["x\n"]), file);
			expectRefused(() => reader.openWriter(file), file);
			expectRefused(() => reader.listAllSync(), undefined);

			// An asynchronous call loads the path by its key first, and the synchronous calls then answer for it.
			expect(await reader.exists(file)).toBe(true);
			expect(reader.statSync(file).size).toBe(Buffer.byteLength(transcript(ID, file)));
			expect(await reader.readText(UNDER[1])).toBe(transcript(ID, UNDER[1]));
			expect(reader.existsSync(UNDER[1])).toBe(true);
			expectRefused(() => reader.existsSync(UNDER[2]), UNDER[2]);
			await reader.refresh();
			expect(reader.listAllSync().sort()).toEqual([...UNDER].sort());
		},
	);

	it.skipIf(!POSTGRES_URL)(
		"drops on a scoped refresh only the paths of its scope another store deleted, and raises the next write's time past the rows it loaded",
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			const inDir = `${DIR}/gone.jsonl`;
			const outside = `${OTHER}/gone.jsonl`;
			await seed(writer, [inDir, outside, UNDER[0]]);
			const reader = await backend.open();
			await reader.refresh({ dirs: [DIR, OTHER] });
			await writer.unlink(inDir);
			await writer.unlink(outside);
			await reader.refresh({ dirs: [DIR] });
			expect(reader.existsSync(inDir)).toBe(false);
			expect(reader.existsSync(outside), "a path outside the scope keeps its entry until its own load").toBe(true);
			await reader.refresh({ dirs: [OTHER] });
			expect(reader.existsSync(outside)).toBe(false);

			const future = Date.now() + 3_600_000;
			await backend.db.sql(`UPDATE ${backend.db.table} SET mtime_ms = @1 WHERE path = @2`, [future, UNDER[0]]);
			await reader.refresh({ dirs: [DIR] });
			reader.writeTextSync(`${DIR}/next.jsonl`, transcript(ID, "next"));
			expect(reader.statSync(`${DIR}/next.jsonl`).mtimeMs).toBeGreaterThan(future);
			await reader.drain();
		},
	);

	it.skipIf(!POSTGRES_URL)(
		"lists only the entries of the directory it lists, however many others are loaded",
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			const many = Array.from({ length: 60 }, (_unused, n) => `${OTHER}/f${n}.jsonl`);
			const small = [
				`${DIR}/a.jsonl`,
				`${DIR}/b.jsonl`,
				`${DIR}/c.jsonl`,
				`${DIR}/sub/d.jsonl`,
				`${DIR}/sub2/e.jsonl`,
			];
			await seed(writer, [...many, ...small]);
			const reader = await backend.open();
			await reader.refresh({ dirs: [DIR, OTHER] });
			let visited = 0;
			(globalThis as Record<symbol, unknown>)[COUNTERS] = { visitKeys: (n: number) => (visited += n) };
			expect(reader.listFilesSync(DIR, "*.jsonl").sort()).toEqual(small.slice(0, 3));
			expect(visited, "the directory's three files").toBe(3);
			visited = 0;
			expect(reader.listDirsSync(DIR).sort()).toEqual(["sub", "sub2"]);
			expect(visited, "its two child directories").toBe(2);
			visited = 0;
			expect(reader.listFilesSync(DIR, "*/*.jsonl").sort()).toEqual(small.slice(3));
			expect(visited, "two child directories and one file in each").toBe(4);
		},
	);

	it.skipIf(!POSTGRES_URL)(
		"restores an orphaned backup in a directory a listing loads, and never overwrites a primary it has not loaded",
		async () => {
			const backend = await sqlBackend("postgres", POSTGRES_URL!);
			await using _db = backend.db;
			const writer = await backend.open();
			const orphan = `${DIR}/2026-12-05T00-00-00-002Z_${ID}.jsonl`;
			const backup = `${orphan}.7000000000000000001.bak`;
			const primary = `${OTHER}/2026-12-05T00-00-00-003Z_${ID}.jsonl`;
			const primaryBackup = `${primary}.7000000000000000002.bak`;
			await seed(writer, [backup, primary, primaryBackup]);

			// A listing loads its directory first, and its restore then finds the orphaned backup and promotes it.
			const lister = await backend.open();
			const listed = await listSessions(DIR, lister);
			expect(listed.map(session => session.path)).toEqual([orphan]);
			expect(await lister.readText(orphan)).toBe(transcript(ID, backup));
			expect(await backend.db.paths()).toContain(orphan);
			expect(await backend.db.paths()).not.toContain(backup);

			// A store that loaded the backup alone: the restore cannot list the directory, so it changes nothing.
			const partial = await backend.open();
			await partial.refresh({ paths: [primaryBackup] });
			await recoverOrphanedBackups(OTHER, partial);
			await partial.drain();
			expect(await partial.readText(primary)).toBe(transcript(ID, primary));
			expect(await backend.db.paths()).toContain(primaryBackup);
		},
	);
});

/** Paths under `dir`: a session with its subagents, another artifacts directory, and a session outside both. */
function subagentTrees(dir: TempDir) {
	return {
		root: dir.join("a", "main.jsonl"),
		artifactsDir: dir.join("a", "main"),
		worker: dir.join("a", "main", "Worker.jsonl"),
		nested: dir.join("a", "main", "Worker", "Nested.jsonl"),
		otherArtifactsDir: dir.join("c", "main"),
		helper: dir.join("c", "main", "Helper.jsonl"),
		unrelated: dir.join("b", "other.jsonl"),
	};
}

describe("subagent transcripts read through a scoped store", () => {
	const reset = () => {
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	};
	beforeEach(reset);
	afterEach(reset);

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`a roster scan reads only the rows of its session and that session's subagents, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const { root, worker, nested, unrelated } = subagentTrees(backend.db.dir);
				await seed(await backend.open(), [root, worker, nested, unrelated]);
				const reader = await backend.open();
				backend.loads.length = 0;
				const registry = new AgentRegistry();

				await registerPersistedSubagents(registry, root, { storage: reader });

				expect(registry.get("Worker")).toMatchObject({ status: "parked", sessionFile: worker });
				expect(registry.get("Nested")).toMatchObject({ parentId: "Worker", sessionFile: nested });
				const read = new Set(backend.loads.flatMap(load => load.paths));
				expect([...read].sort()).toEqual([root, worker, nested]);
				expectRefused(() => reader.statSync(unrelated), unrelated);
			},
		);

		it.skipIf(!url)(
			`a roster scan of a store that can load but not refresh restores its subagents and loads no other session, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const { root, worker, nested, unrelated } = subagentTrees(backend.db.dir);
				await seed(await backend.open(), [root, worker, nested, unrelated]);
				const reader = await backend.open();
				const loadOnly = new Proxy(reader, {
					get(target, property) {
						if (property === "refresh") return undefined;
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const registry = new AgentRegistry();

				await registerPersistedSubagents(registry, root, { storage: loadOnly });

				expect(registry.get("Nested")).toMatchObject({ parentId: "Worker", sessionFile: nested });
				expectRefused(() => reader.statSync(unrelated), unrelated);
			},
		);

		it.skipIf(!url)(
			`a listing of a session's transcripts, and of a registered artifacts directory, reads it once and no other row, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const { root, worker, nested, otherArtifactsDir, helper, unrelated } = subagentTrees(backend.db.dir);
				await seed(await backend.open(), [worker, nested, helper, unrelated]);
				registerArtifactsDir(otherArtifactsDir);
				const reader = await backend.open();
				backend.loads.length = 0;

				expect(Object.fromEntries(await transcriptFiles(root, reader))).toEqual({ Worker: worker, Nested: nested });
				// A caller without a session file has its children in the directory registered for them.
				expect(Object.fromEntries(await transcriptFiles(undefined, reader))).toEqual({ Helper: helper });

				// The empty reads are the ranges of the same two directories as their paths from the cwd spell them.
				expect(backend.loads.map(load => load.paths)).toEqual([[], [worker, nested], [], [helper]]);
				expectRefused(() => reader.statSync(unrelated), unrelated);
			},
		);

		it.skipIf(!url)(
			`a roster scan restores a session another store wrote after this one read it as absent, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const { root, artifactsDir, worker } = subagentTrees(backend.db.dir);
				const reader = await backend.open();
				await reader.load({ dirs: [artifactsDir], paths: [root] });
				await seed(await backend.open(), [root, worker]);
				expect([reader.existsSync(root), reader.existsSync(worker)]).toEqual([false, false]);
				const registry = new AgentRegistry();

				await registerPersistedSubagents(registry, root, { storage: reader });

				expect(registry.get("Worker")).toMatchObject({ sessionFile: worker, history: { rootSessionId: ID } });
			},
		);

		it.skipIf(!url)(
			`a listing of a session's transcripts, and of a registered artifacts directory, finds what another store wrote after this one listed it, on ${adapter}`,
			async () => {
				const backend = await sqlBackend(adapter, url!);
				await using _db = backend.db;
				const { root, worker, otherArtifactsDir, helper } = subagentTrees(backend.db.dir);
				registerArtifactsDir(otherArtifactsDir);
				const reader = await backend.open();
				for (const caller of [root, undefined]) expect(await transcriptFiles(caller, reader)).toEqual(new Map());
				await seed(await backend.open(), [worker, helper]);

				expect(Object.fromEntries(await transcriptFiles(root, reader))).toEqual({ Worker: worker });
				expect(Object.fromEntries(await transcriptFiles(undefined, reader))).toEqual({ Helper: helper });
			},
		);
	}
});
