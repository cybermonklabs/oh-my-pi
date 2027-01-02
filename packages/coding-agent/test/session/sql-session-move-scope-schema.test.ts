/**
 * The host scope column of SQL project moves, `move_scope`, at start-up:
 *
 * - S1: a table this build makes has the column, with the type each engine's DDL gives it.
 * - S2: SQLite with `createTable` on adds it to an older table at start-up and leaves the rows written before as they
 *   were, with no scope; while another connection holds the database, the start goes on without it, with no error.
 * - S3a: a store on a table without it (`createTable` off, and on a server engine on as well) opens, adds no column,
 *   and names `move_scope` in none of its reads or writes, each of which works.
 * - S4: after the operator's DDL, a store opens with either `createTable` and adds nothing.
 *
 * Each case asserts the database's own catalog and rows, read on the fixture's connection, and the statements the
 * store sent, recorded by a wrapper of its client.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;

let serial = 0;
/** A session id of its own for each case. */
function nextId(): string {
	serial += 1;
	return `01a1f700-6000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory. */
function fileOf(db: LeaseDb, id: string, stamp = "00"): string {
	return path.join(db.dir.path(), "sessions", "-mvscope-", `2027-01-02T00-00-${stamp}-000Z_${id}.jsonl`);
}

/** The DDL an operator runs for the column on each engine. */
function moveScopeDdl(db: LeaseDb): string {
	return db.adapter === "mysql"
		? `ALTER TABLE ${db.table} ADD COLUMN move_scope VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL`
		: `ALTER TABLE ${db.table} ADD COLUMN move_scope TEXT`;
}

/** The session table's `move_scope` column, as each catalog describes it; empty when the table has none. */
async function moveScopeColumn(db: LeaseDb): Promise<Array<Record<string, unknown>>> {
	const rows = await db.sql(
		{
			postgres:
				"SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt " +
				`FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${db.table}' ` +
				"AND column_name = 'move_scope'",
			mysql:
				"SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, " +
				"IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt FROM information_schema.COLUMNS " +
				`WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${db.table}' AND COLUMN_NAME = 'move_scope'`,
			sqlite: `SELECT name, type, "notnull" AS not_null, dflt_value AS dflt FROM pragma_table_info('${db.table}') WHERE name = 'move_scope'`,
		}[db.adapter],
	);
	return rows.map(row =>
		Object.fromEntries(
			Object.entries(row).map(([key, value]) => {
				if (typeof value === "bigint") return [key, Number(value)];
				// MariaDB spells a column with no default as the text NULL.
				if (key === "dflt" && value === "NULL") return [key, null];
				return [key, value ?? null];
			}),
		),
	);
}

/** The column as section 2's DDL makes it, as each catalog describes it. */
const MOVE_SCOPE_COLUMN: Record<SqlSessionStorageAdapter, Array<Record<string, unknown>>> = {
	postgres: [{ name: "move_scope", type: "text", nullable: "YES", dflt: null }],
	mysql: [
		{ name: "move_scope", type: "varchar(32)", charset: "ascii", collation: "ascii_bin", nullable: "YES", dflt: null },
	],
	sqlite: [{ name: "move_scope", type: "TEXT", not_null: 0, dflt: null }],
};

/**
 * Make `db`'s tables as a build before the column leaves them: this build's tables, made by one store, with
 * `move_scope` dropped. `before` runs on that store first (rows written before the column went).
 */
async function olderTables(db: LeaseDb, before?: (storage: SqlSessionStorage) => Promise<void>): Promise<void> {
	const maker = await db.open({ claims: false });
	await before?.(maker);
	await maker.drain();
	// A build before the column made none, so there is nothing to drop.
	if ((await moveScopeColumn(db)).length > 0) await db.sql(`ALTER TABLE ${db.table} DROP COLUMN move_scope`);
	expect(await moveScopeColumn(db)).toEqual([]);
}

/** A wrapper of a store's client that records every statement it sends, on the client, a transaction or a reserved connection. */
function recording(log: string[]): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	return client => {
		const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				log.push(query);
				return executor.unsafe(query, values);
			},
		});
		return {
			options: client.options,
			unsafe(query, values) {
				log.push(query);
				return client.unsafe(query, values);
			},
			transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, wrap),
		};
	};
}

/** The statements of `log` that add the column. */
function addsColumn(log: readonly string[]): string[] {
	return log.filter(query => /ADD COLUMN move_scope/i.test(query));
}

/**
 * The statements of `log` that name the column, a start's `CREATE TABLE IF NOT EXISTS` left out: on a table that
 * exists it makes nothing.
 */
function namesColumn(log: readonly string[]): string[] {
	return log.filter(query => /move_scope/i.test(query) && !/^\s*CREATE TABLE IF NOT EXISTS/i.test(query));
}

/** Open `db` with `options`, and say how it went: `opened`, or the error's message. */
async function opening(
	db: LeaseDb,
	options: Parameters<LeaseDb["open"]>[0],
): Promise<{ outcome: string; storage: SqlSessionStorage | undefined }> {
	try {
		const storage = await db.open(options);
		return { outcome: "opened", storage };
	} catch (error) {
		return { outcome: error instanceof Error ? error.message : String(error), storage: undefined };
	}
}

/**
 * Every kind of read and write through `storage` on a new session: a whole write, an append, a title, a rename, reads
 * of each, and a delete. Returns what each read found.
 */
async function everyReadAndWrite(db: LeaseDb, storage: SqlSessionStorage): Promise<Record<string, unknown>> {
	const id = nextId();
	const file = fileOf(db, id);
	const renamed = fileOf(db, id, "01");
	const first = transcript(id, "before the column");
	await storage.writeTextAtomic(file, first, { expectedSize: null });
	await storage.drain();
	const line = `${JSON.stringify({ type: "custom", customType: "mvscope", id: "l1", data: { n: 1 } })}\n`;
	const writer = storage.openWriter(file);
	if (!writer.appendSync) throw new Error("the SQL store's writer appends synchronously");
	writer.appendSync(line);
	await writer.flush();
	await writer.close();
	const afterAppend = await storage.readText(file);
	// A title lands in the session's title slot, which a read then shows before the transcript.
	await storage.updateSessionTitle(file, { title: "a title", source: "user", updatedAt: "2027-01-02T00:00:00.000Z" });
	await storage.drain();
	const beforeRename = await storage.readText(file);
	await storage.rename(file, renamed);
	await storage.drain();
	const afterRename = await storage.readText(renamed);
	const row = await db.row(renamed);
	await storage.unlink(renamed);
	await storage.drain();
	return {
		afterAppend: afterAppend === first + line,
		afterRename: afterRename === beforeRename && afterRename.endsWith(line),
		title: row?.title,
		gone: (await db.row(renamed)) === undefined && (await db.row(file)) === undefined,
	};
}

const EVERY_READ_AND_WRITE = { afterAppend: true, afterRename: true, title: "a title", gone: true };

for (const backend of LEASE_BACKENDS) {
	const { adapter } = backend;
	describe.skipIf(!backend.url)(`move_scope at start-up (${adapter})`, () => {
		it(
			`S1 a table this build makes has move_scope with its engine's type (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const storage = await db.open({ claims: false });
				expect({ column: await moveScopeColumn(db), read: storage.moveScopeColumn }).toEqual({
					column: MOVE_SCOPE_COLUMN[adapter],
					read: true,
				});
			},
			TIMEOUT,
		);

		it.skipIf(adapter !== "sqlite")(
			`S2 SQLite with createTable adds move_scope to an older table; rows written before keep their bytes and no scope (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const id = nextId();
				const file = fileOf(db, id);
				const text = transcript(id, "written before the column");
				await olderTables(db, async maker => {
					await maker.writeTextAtomic(file, text, { expectedSize: null });
				});
				const log: string[] = [];
				const { outcome, storage } = await opening(db, { claims: false, wrap: recording(log) });
				const column = await moveScopeColumn(db);
				// With no column there is no scope to read: the row then says so, and the assertion below fails on it.
				const [row] =
					column.length > 0
						? await db.sql(`SELECT move_scope FROM ${db.table} WHERE path = @1`, [file])
						: [{ move_scope: "no column" }];
				expect({
					outcome,
					read: storage?.moveScopeColumn,
					added: addsColumn(log).length,
					column,
					bytes: (await db.row(file))?.content === text,
					scope: row?.move_scope ?? null,
				}).toEqual({
					outcome: "opened",
					read: true,
					added: 1,
					column: MOVE_SCOPE_COLUMN.sqlite,
					bytes: true,
					scope: null,
				});
			},
			TIMEOUT,
		);

		it.skipIf(adapter !== "sqlite")(
			`S2 SQLite start-up goes on without move_scope while another connection holds the database, and adds it at a later start (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				await olderTables(db);
				const file = db.dsn.replace(/^sqlite:\/\//, "");
				const holder = new Database(file);
				const warn = spyOn(logger, "warn");
				let held: { outcome: string; storage: SqlSessionStorage | undefined };
				const log: string[] = [];
				try {
					holder.exec("BEGIN IMMEDIATE");
					held = await opening(db, { claims: false, wrap: recording(log) });
				} finally {
					holder.exec("COMMIT");
					holder.close();
				}
				const warnings = warn.mock.calls.map(([message]) => String(message));
				warn.mockRestore();
				const whileHeld = {
					outcome: held.outcome,
					read: held.storage?.moveScopeColumn,
					tried: addsColumn(log).length,
					column: await moveScopeColumn(db),
					warnings: warnings.filter(message => message.includes("move_scope")).length,
				};
				// The store that started without it works as any store on an older table.
				const works = held.storage ? await everyReadAndWrite(db, held.storage) : undefined;
				const later = await opening(db, { claims: false });
				const observed = {
					whileHeld,
					works,
					later: { outcome: later.outcome, read: later.storage?.moveScopeColumn, column: await moveScopeColumn(db) },
				};
				expect(observed).toEqual({
					whileHeld: { outcome: "opened", read: false, tried: 1, column: [], warnings: 1 },
					works: EVERY_READ_AND_WRITE,
					later: { outcome: "opened", read: true, column: MOVE_SCOPE_COLUMN.sqlite },
				});
			},
			TIMEOUT,
		);

		// SQLite with createTable on adds the column (S2); every engine with it off, and each server engine with it on,
		// leaves the table as it is.
		const createTables = adapter === "sqlite" ? [false] : [false, true];
		for (const createTable of createTables) {
			it(
				`S3a a store on a table without move_scope opens with createTable ${createTable ? "on" : "off"}, adds nothing, and reads and writes without naming it (${adapter})`,
				async () => {
					await using db = await openLeaseDb(adapter, backend.url ?? "");
					await olderTables(db);
					const log: string[] = [];
					const { outcome, storage } = await opening(db, { claims: false, createTable, wrap: recording(log) });
					const works = storage ? await everyReadAndWrite(db, storage) : undefined;
					expect({
						outcome,
						read: storage?.moveScopeColumn,
						added: addsColumn(log),
						named: namesColumn(log),
						column: await moveScopeColumn(db),
						works,
					}).toEqual({
						outcome: "opened",
						read: false,
						added: [],
						named: [],
						column: [],
						works: EVERY_READ_AND_WRITE,
					});
				},
				TIMEOUT,
			);
		}

		it(
			`S4 after the operator's DDL a store opens with either createTable and adds nothing (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				await olderTables(db);
				await db.sql(moveScopeDdl(db));
				const results: Record<string, unknown> = {};
				for (const createTable of [true, false]) {
					const log: string[] = [];
					const { outcome, storage } = await opening(db, { claims: false, createTable, wrap: recording(log) });
					results[`createTable ${createTable ? "on" : "off"}`] = {
						outcome,
						read: storage?.moveScopeColumn,
						added: addsColumn(log),
					};
				}
				expect({ results, column: await moveScopeColumn(db) }).toEqual({
					results: {
						"createTable on": { outcome: "opened", read: true, added: [] },
						"createTable off": { outcome: "opened", read: true, added: [] },
					},
					column: MOVE_SCOPE_COLUMN[adapter],
				});
			},
			TIMEOUT,
		);
	});
}
