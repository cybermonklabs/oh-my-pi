/**
 * `omp gc` without `--apply` writes nothing: no lock file, no directory, no file beside a SQLite database, no table
 * and no row, on every engine and under file storage. A SQLite database it could not read without making a file,
 * it refuses; a database that holds only part of the store's tables, it refuses in a dry run's terms. SQLite always
 * (rollback journal, and WAL with and without its `-wal` and `-shm` files); PostgreSQL and MySQL or MariaDB when
 * `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway servers.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";
import { collectGcErrors, type GcCommandFlags, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { agedBlob, hashFor } from "./helpers/gc-blob-fixture";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, until } from "./session/sql-session-lease-fixture";

const DAY_MS = 86_400_000;
const TABLE = "omp_session_files";

type Adapter = (typeof LEASE_BACKENDS)[number]["adapter"];

let root: string;
let agentDir: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-dry-run-"));
	agentDir = path.join(root, "agent");
	await fs.mkdir(agentDir);
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	// Restores the environment too: OMP_SESSION_STORAGE and the rest each row sets.
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

function sessionFile(dir: string, name: string): string {
	return path.join(getSessionsDir(dir), "--project--", `2026-12-05T00-00-00-000Z_${name}.jsonl`);
}

function transcript(id: string, content: unknown): string {
	return `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content, timestamp: 1 },
		}),
	].join("\n")}\n`;
}

const image = (data: string) => [{ type: "image", data, mimeType: "image/png" }];

/** Every entry under `dir`, by its path from `dir`: a directory, a link and its target, or the SHA-256 of a file's bytes. */
async function tree(dir: string): Promise<Record<string, string>> {
	const entries: Record<string, string> = {};
	const walk = async (relative: string): Promise<void> => {
		for (const entry of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
			const name = path.join(relative, entry.name);
			const full = path.join(dir, name);
			if (entry.isDirectory()) {
				entries[name] = "directory";
				await walk(name);
			} else if (entry.isSymbolicLink()) {
				entries[name] = `link to ${await fs.readlink(full)}`;
			} else {
				entries[name] = crypto
					.createHash("sha256")
					.update(await fs.readFile(full))
					.digest("hex");
			}
		}
	};
	await walk("");
	return entries;
}

/** Point session storage at `dsn` through a connection-string file, as a user configures `session.storage: sql`. */
async function useSqlStorage(dsn: string): Promise<void> {
	const dsnFile = path.join(root, "connection-url");
	await Bun.write(dsnFile, dsn);
	process.env.OMP_SESSION_STORAGE = "sql";
	process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
	delete process.env.OMP_SESSION_SQL_CREATE_TABLE;
}

/**
 * Whether `<agentDir>/gc.lock` exists each time a run opens its session storage, which every run below does while
 * it would hold the lock.
 */
function lockWatch(): boolean[] {
	const seen: boolean[] = [];
	const resolve = sessionStorageConfig.resolveSessionStorage;
	spyOn(sessionStorageConfig, "resolveSessionStorage").mockImplementation(async input => {
		seen.push(await Bun.file(path.join(agentDir, "gc.lock")).exists());
		return resolve(input);
	});
	return seen;
}

/** A database of its own for one row: a SQLite file in `<root>/store`, or a server database made and dropped here. */
interface PrivateDatabase extends AsyncDisposable {
	dsn: string;
	/** The database's whole state: the SQLite directory's entries and bytes, or every table, index and row. */
	state(): Promise<string>;
}

/** The tables of a database, through `inspect`, a client of it. */
async function tableNames(adapter: Adapter, inspect: SQL): Promise<string[]> {
	const query =
		adapter === "postgres"
			? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"
			: adapter === "mysql"
				? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY 1"
				: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY 1";
	return ((await inspect.unsafe(query)) as Array<Record<string, unknown>>).map(row => String(row.name ?? row.NAME));
}

async function privateDatabase(adapter: Adapter, url: string): Promise<PrivateDatabase> {
	if (adapter === "sqlite") {
		const dir = path.join(root, "store");
		await fs.mkdir(dir);
		return {
			dsn: `sqlite://${path.join(dir, "sessions.db")}`,
			state: async () => JSON.stringify(await tree(dir)),
			[Symbol.asyncDispose]: async () => {},
		};
	}
	const name = `omp_gc_dry_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
	const admin = new SQL(url, { max: 1 });
	await admin.unsafe(`CREATE DATABASE ${name}`);
	const privateUrl = new URL(url);
	privateUrl.pathname = `/${name}`;
	const dsn = privateUrl.toString();
	return {
		dsn,
		state: async () => {
			const inspect = new SQL(dsn, { max: 1 });
			try {
				const indexQuery =
					adapter === "postgres"
						? "SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1"
						: "SELECT index_name AS name, table_name AS def, column_name AS col FROM information_schema.statistics WHERE table_schema = DATABASE() ORDER BY 2, 1, 3";
				const tables = await tableNames(adapter, inspect);
				const rows: Record<string, string[]> = {};
				for (const table of tables) {
					rows[table] = ((await inspect.unsafe(`SELECT * FROM ${table}`)) as unknown[])
						.map(row => JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? `${value}n` : value)))
						.sort();
				}
				return JSON.stringify({ tables, indexes: await inspect.unsafe(indexQuery), rows });
			} finally {
				await inspect.end();
			}
		},
		[Symbol.asyncDispose]: async () => {
			try {
				await admin.unsafe(`DROP DATABASE ${name}${adapter === "postgres" ? " WITH (FORCE)" : ""}`);
			} finally {
				await admin.end();
			}
		},
	};
}

/**
 * Fill `dsn` as a store in use: its tables, one session that names the blob `populated`, that blob and the orphan
 * `dry-orphan` in the blob table, and both as local blob files three days old. `wal`: put a SQLite database in WAL
 * mode first.
 */
async function populate(adapter: Adapter, dsn: string, { wal = false } = {}): Promise<void> {
	const client = new SQL(dsn, { max: 2 });
	try {
		if (wal) expect((await client.unsafe("PRAGMA journal_mode=WAL"))[0]?.journal_mode).toBe("wal");
		const writer = await SqlSessionStorage.create({ client: client as never, claims: false });
		await writer.writeText(
			sessionFile(agentDir, "populated"),
			transcript("populated", image(`blob:sha256:${hashFor("populated")}`)),
		);
		await writer.drain();
		const values = adapter === "postgres" ? "$1, $2, $3, $4, $5" : "?, ?, ?, ?, ?";
		for (const label of ["populated", "dry-orphan"]) {
			await client.unsafe(
				`INSERT INTO ${TABLE}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (${values})`,
				[hashFor(label), Buffer.from(label), label.length, "image/png", Date.now() - 3 * DAY_MS],
			);
			await agedBlob(agentDir, label);
		}
		await writer.releaseHeldClaims?.();
	} finally {
		await client.end();
	}
}

/** Every phase, asked for by flag, as a dry run; the SQL store refuses the phases that work on files. */
const EVERY_PHASE: GcCommandFlags = {
	blobs: true,
	backfillRefs: true,
	archive: true,
	wal: true,
	stale: true,
	compress: true,
	strip: true,
};

describe("omp gc without --apply writes nothing", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(
			`no byte of the database or the agent directory changes, and no lock is taken, on ${adapter}`,
			async () => {
				await using db = await privateDatabase(adapter, url ?? "");
				await populate(adapter, db.dsn);
				await useSqlStorage(db.dsn);
				const locks = lockWatch();
				const before = { database: await db.state(), files: await tree(root) };

				const dry = await runGcCommand({ flags: { agentDir, blobs: true, backfillRefs: true } });
				await runGcCommand({ flags: { agentDir } });
				await runGcCommand({ flags: { agentDir, ...EVERY_PHASE } });
				const after = { database: await db.state(), files: await tree(root) };
				const dryLocks = [...locks];
				// The control: the same instruments see what --apply writes, and the lock it holds.
				const applied = await runGcCommand({ flags: { agentDir, backfillRefs: true, apply: true } });

				expect({
					dryBackfill: dry.blobs?.backfill,
					dryErrors: collectGcErrors(dry),
					dryLockPath: dry.lockPath,
					unchanged: after.database === before.database,
					files: after.files,
					dryLocks,
					appliedMarked: applied.backfillRefs?.marked,
					applyChanged: (await db.state()) !== before.database,
					applyLocks: locks.slice(dryLocks.length),
				}).toEqual({
					dryBackfill: { sessions: 1, marked: false, dryRun: true },
					dryErrors: [],
					dryLockPath: "",
					unchanged: true,
					files: before.files,
					dryLocks: dryLocks.map(() => false),
					appliedMarked: true,
					applyChanged: true,
					applyLocks: [true],
				});
				expect(dryLocks.length).toBeGreaterThan(0);
			},
		);

		// An older build's store, made before the reference table: the dry run cannot read it as the store, and says
		// what it makes and what would add the rest, not the store's `createTable`, which this user never set.
		test.skipIf(!url)(
			`a store without its reference table is refused in a dry run's terms, and nothing changes, on ${adapter}`,
			async () => {
				await using db = await privateDatabase(adapter, url ?? "");
				await populate(adapter, db.dsn);
				const dropper = new SQL(db.dsn, { max: 1 });
				try {
					await dropper.unsafe(`DROP TABLE ${TABLE}_refs`);
				} finally {
					await dropper.end();
				}
				await useSqlStorage(db.dsn);
				const before = { database: await db.state(), files: await tree(root) };

				const refusal = await runGcCommand({ flags: { agentDir, blobs: true } }).then(
					() => "no refusal",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				const after = { database: await db.state(), files: await tree(root) };

				expect(refusal).toBe(
					`OMP_SESSION_SQL_DSN_FILE names ${path.join(root, "connection-url")}, whose session database has no table ${TABLE}_refs. A dry run makes no table; \`omp gc --apply\`, or opening a session, adds what is missing.`,
				);
				expect({ unchanged: after.database === before.database, files: after.files }).toEqual({
					unchanged: true,
					files: before.files,
				});

				// A user who turned table creation off gets the store's own refusal, as does any caller of create()
				// with createTable: false.
				process.env.OMP_SESSION_SQL_CREATE_TABLE = "0";
				const tablesOff = await runGcCommand({ flags: { agentDir, blobs: true } }).then(
					() => "no refusal",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				delete process.env.OMP_SESSION_SQL_CREATE_TABLE;
				const storeMessage = `SqlSessionStorage: createTable is false, but the database has no table ${TABLE}_refs. Apply the schema in docs/session.md ("SQL session storage"), or let create() apply it.`;
				expect(tablesOff).toContain(storeMessage);
				const client = new SQL(db.dsn, { max: 1 });
				try {
					const created = await SqlSessionStorage.create({
						client: client as never,
						claims: false,
						createTable: false,
					}).then(
						() => "no refusal",
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
					expect(created).toBe(storeMessage);
				} finally {
					await client.end();
				}

				// What the dry run says holds: --apply adds the missing table.
				const applied = await runGcCommand({ flags: { agentDir, blobs: true, apply: true } });
				const inspect = new SQL(db.dsn, { max: 1 });
				try {
					expect({ errors: collectGcErrors(applied), tables: await tableNames(adapter, inspect) }).toEqual({
						errors: [],
						tables: expect.arrayContaining([`${TABLE}_refs`]),
					});
				} finally {
					await inspect.end();
				}
			},
		);
	}

	const WAL_WRITER = `
const { Database } = require("bun:sqlite");
const db = new Database(process.env.OMP_TEST_WAL_DB);
db.run("CREATE TABLE IF NOT EXISTS wal_probe (x INTEGER)");
db.run("INSERT INTO wal_probe VALUES (1)");
require("node:fs").writeFileSync(process.env.OMP_TEST_WAL_READY, "ready");
// Holds the database open, idle, until the test kills it.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`;

	// `clean`: closed, so only the database file. `leftover`: a writer killed while it held the database, which
	// leaves its -wal, holding a transaction, and its -shm. `live`: that writer still running. `no-shm`: a leftover
	// whose -shm is gone, which SQLite cannot read without making it again.
	for (const state of ["clean", "leftover", "live", "no-shm"] as const) {
		test(`a SQLite database in WAL mode (${state}): no file is made beside it and no byte changes`, async () => {
			await using db = await privateDatabase("sqlite", "sqlite");
			await populate("sqlite", db.dsn, { wal: true });
			const file = path.join(root, "store", "sessions.db");
			let writer: Bun.Subprocess<"ignore", "ignore", "inherit"> | undefined;
			try {
				if (state !== "clean") {
					const ready = path.join(root, "writer-ready");
					writer = Bun.spawn([process.execPath, "-e", WAL_WRITER], {
						env: { ...process.env, OMP_TEST_WAL_DB: file, OMP_TEST_WAL_READY: ready },
						stdin: "ignore",
						stdout: "ignore",
						stderr: "inherit",
					});
					await until(() => Bun.file(ready).exists(), 30_000, { what: "the WAL writer" });
					if (state !== "live") {
						writer.kill("SIGKILL");
						await writer.exited;
						writer = undefined;
					}
					if (state === "no-shm") await fs.rm(`${file}-shm`);
				}
				// The premise: the files beside the database are the state named.
				expect((await fs.readdir(path.join(root, "store"))).sort()).toEqual(
					state === "clean"
						? ["sessions.db"]
						: state === "no-shm"
							? ["sessions.db", "sessions.db-wal"]
							: ["sessions.db", "sessions.db-shm", "sessions.db-wal"],
				);
				await useSqlStorage(db.dsn);
				const before = await tree(root);

				const outcome = await runGcCommand({ flags: { agentDir, blobs: true, backfillRefs: true } }).then(
					result => ({ backfill: result.blobs?.backfill, errors: collectGcErrors(result) }),
					(error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }),
				);

				expect({ files: await tree(root) }, "every file's bytes, and no file more").toEqual({ files: before });
				expect(outcome).toEqual(
					state === "no-shm"
						? {
								refused: `OMP_SESSION_SQL_DSN_FILE names ${path.join(root, "connection-url")}, but the session database could not be opened: ${file}-wal holds transactions and ${file}-shm is absent: SQLite cannot read the database without making ${file}-shm, and a dry run makes no file. Opening a session, or \`omp gc --apply\`, makes it.`,
							}
						: { backfill: { sessions: 1, marked: false, dryRun: true }, errors: [] },
				);
			} finally {
				writer?.kill("SIGKILL");
				await writer?.exited;
			}
		});
	}

	test("a dry run makes no agent directory and no lock file, under SQLite and file storage", async () => {
		const absent = path.join(root, "absent-agent");
		await Bun.write(path.join(root, "connection-url"), `sqlite://${path.join(root, "absent.db")}`);
		const before = await tree(root);
		const seen: boolean[] = [];
		const resolve = sessionStorageConfig.resolveSessionStorage;
		spyOn(sessionStorageConfig, "resolveSessionStorage").mockImplementation(async input => {
			seen.push(await Bun.file(path.join(absent, "gc.lock")).exists());
			return resolve(input);
		});

		const file = await runGcCommand({ flags: { agentDir: absent, blobs: true, stale: true, archive: true } });
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = path.join(root, "connection-url");
		const sql = await runGcCommand({ flags: { agentDir: absent, blobs: true, backfillRefs: true } });

		expect({
			fileErrors: collectGcErrors(file),
			sqlErrors: collectGcErrors(sql),
			sqlBackfill: sql.blobs?.backfill,
			lockDuringRuns: seen,
			files: await tree(root),
		}).toEqual({
			fileErrors: [],
			sqlErrors: [],
			sqlBackfill: { sessions: 0, marked: false, dryRun: true },
			lockDuringRuns: [false, false],
			files: before,
		});
	});

	test("under file storage, no byte of the agent directory changes, and no lock is taken", async () => {
		const old = new Date(Date.now() - 90 * DAY_MS);
		const session = sessionFile(agentDir, "cold");
		await Bun.write(session, transcript("cold", image(`blob:sha256:${hashFor("kept")}`)));
		await fs.utimes(session, old, old);
		await agedBlob(agentDir, "kept");
		const orphan = await agedBlob(agentDir, "orphan");
		const locks = lockWatch();
		const before = await tree(root);

		const dry = await runGcCommand({
			flags: {
				agentDir,
				blobs: true,
				archive: true,
				wal: true,
				stale: true,
				compress: true,
				strip: true,
				coldArchiveAfterDays: 0,
				retainNewestGlobal: 0,
				retainNewestPerCwd: 0,
				staleRetainNewest: 0,
				staleRetainDays: 0,
				compressAfterDays: 0,
				stripAfterDays: 0,
			},
		});
		await runGcCommand({ flags: { agentDir } });
		const after = await tree(root);
		const dryLocks = [...locks];
		// The control: --apply deletes the orphan, which the same instrument sees, under the lock the probe sees.
		const applied = await runGcCommand({ flags: { agentDir, blobs: true, apply: true } });

		expect({
			wouldDelete: dry.blobs?.wouldDelete,
			errors: collectGcErrors(dry),
			files: after,
			dryLocks,
			deleted: applied.blobs?.deleted,
			orphanGone: !(await Bun.file(orphan).exists()),
			applyChanged: JSON.stringify(await tree(root)) !== JSON.stringify(before),
			applyLocks: locks.slice(dryLocks.length),
		}).toEqual({
			wouldDelete: 1,
			errors: [],
			files: before,
			dryLocks: dryLocks.map(() => false),
			deleted: 1,
			orphanGone: true,
			applyChanged: true,
			applyLocks: [true],
		});
		expect(dryLocks.length).toBeGreaterThan(0);
	});
});

// An agent directory without `blobs/` holds no blob file to judge: the usual state under SQL session storage, where
// blobs live in the blob table. The sweep reads that as no candidate, not as a directory it could not identify.
describe("omp gc --blobs with no local blob directory", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		test.skipIf(!url)(`the blob table's unnamed row goes, and no error is reported, on ${adapter}`, async () => {
			await using db = await privateDatabase(adapter, url ?? "");
			await populate(adapter, db.dsn);
			await fs.rm(path.join(agentDir, "blobs"), { recursive: true });
			await useSqlStorage(db.dsn);

			const dry = await runGcCommand({ flags: { agentDir, blobs: true } });
			const applied = await runGcCommand({ flags: { agentDir, blobs: true, apply: true } });

			expect({
				dryErrors: collectGcErrors(dry),
				appliedErrors: collectGcErrors(applied),
				tableDeleted: applied.blobs?.table?.deleted,
				blobDir: await Bun.file(path.join(agentDir, "blobs")).exists(),
			}).toEqual({ dryErrors: [], appliedErrors: [], tableDeleted: 1, blobDir: false });
		});
	}

	test("under file storage, a sweep of an agent directory without one reports no error", async () => {
		await Bun.write(sessionFile(agentDir, "plain"), transcript("plain", image("data:image/png;base64,AAAA")));
		const dry = await runGcCommand({ flags: { agentDir, blobs: true } });
		const applied = await runGcCommand({ flags: { agentDir, blobs: true, apply: true } });
		expect({ dry: collectGcErrors(dry), applied: collectGcErrors(applied) }).toEqual({ dry: [], applied: [] });
	});
});

describe("a SQLite dry run while another connection changes the journal mode", () => {
	/** Each file of `dir`, by name, with its bytes' digest. */
	function snapshot(dir: string): Record<string, string> {
		const files: Record<string, string> = {};
		for (const name of readdirSync(dir).sort()) {
			files[name] = crypto
				.createHash("sha256")
				.update(readFileSync(path.join(dir, name)))
				.digest("hex");
		}
		return files;
	}

	for (const mode of ["rollback journal", "WAL throughout", "switched to WAL after the open"] as const) {
		test(`the dry run makes and changes no file beside the database, ${mode}`, async () => {
			const storageDir = path.join(root, "store");
			await fs.mkdir(storageDir);
			const file = path.join(storageDir, "sessions.db");
			const dsn = `sqlite://${file}`;
			const create = new SQL(dsn, { max: 1 });
			try {
				await create.unsafe("PRAGMA journal_mode=DELETE");
				await SqlSessionStorage.create({ client: create, claims: false });
			} finally {
				await create.close();
			}
			// Another connection of any build switches the database to WAL mode and closes: SQLite removes the
			// `-wal` and `-shm` it made, so only the header says WAL.
			const setWal = (): void => {
				const external = new Database(file);
				try {
					expect(external.query("PRAGMA journal_mode=WAL").get()).toEqual({ journal_mode: "wal" });
				} finally {
					external.close();
				}
			};
			if (mode === "WAL throughout") setWal();
			const before = snapshot(storageDir);
			expect(Object.keys(before), "premise: the database file alone").toEqual(["sessions.db"]);
			// The switch lands after the dry run opened the database and before its first statement read it. It is
			// the other connection's write, not the dry run's: the bytes to compare against are the ones it left.
			let afterSwitch: Record<string, string> | undefined;
			const realQuery = Database.prototype.query;
			const queries = spyOn(Database.prototype, "query").mockImplementation(function (
				this: Database,
				...args: Parameters<Database["query"]>
			) {
				if (
					mode === "switched to WAL after the open" &&
					!afterSwitch &&
					String(this.filename).includes(storageDir)
				) {
					afterSwitch = {};
					setWal();
					afterSwitch = snapshot(storageDir);
				}
				return Reflect.apply(realQuery, this, args);
			} as Database["query"]);
			const dsnFile = path.join(root, "dsn");
			await Bun.write(dsnFile, dsn);
			process.env.OMP_SESSION_STORAGE = "sql";
			process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
			delete process.env.OMP_SESSION_SQL_CREATE_TABLE;
			let failure: unknown;
			try {
				await runGcCommand({ flags: { agentDir: path.join(root, "missing-agent"), backfillRefs: true } });
			} catch (error) {
				failure = error;
			} finally {
				queries.mockRestore();
			}
			if (mode === "switched to WAL after the open") {
				expect(Object.keys(afterSwitch ?? {}), "premise: the switch ran, and left the database file alone").toEqual(
					["sessions.db"],
				);
			} else {
				expect(afterSwitch, "premise: no switch in this row").toBeUndefined();
				expect(failure, "the dry run succeeds where nothing changes under it").toBeUndefined();
			}
			expect(snapshot(storageDir), "no file made, removed or changed beside the database").toEqual(
				afterSwitch ?? before,
			);
		});
	}
});
