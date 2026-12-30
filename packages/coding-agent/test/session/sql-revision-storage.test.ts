/**
 * SQLREV unit S, the storage rows (unit-s.md section 9): ST1, ST2 (with its E9 arms, ST2e9), ST3 (and ST3e9), ST4,
 * ST6 and R0.
 *
 * Each case names its row, its arm, its engine and whether the stores claim sessions, and asserts the database state
 * directly: the session row's bytes, `byte_len` and title, and its tag as the database holds it (`write_id` on MySQL
 * and SQLite, `xmin` on PostgreSQL), read through the fixture's own connection, never through the store under test.
 * Races use wrapper barriers (`gatedClient`, a start-up barrier) and `until`; no case sleeps.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { SessionStorageFullRead } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import {
	type SessionStorageWriter,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { type CountingProxy, type StatementRecord, startCountingProxy } from "../helpers/postgres-counting-proxy";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
// `SQLREV_CLAIMS=off` runs the claims-off cells only, as on MySQL 5.7, where the store claims no session.
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];

/** A tag a write of unit S leaves: `x:<xmin>` on PostgreSQL, `w:` and a 22-character base64url id elsewhere. */
const FRESH_TAG: Record<SqlSessionStorageAdapter, RegExp> = {
	postgres: /^x:\d+$/,
	mysql: /^w:[A-Za-z0-9_-]{22}$/,
	sqlite: /^w:[A-Za-z0-9_-]{22}$/,
};

const TITLE_B: SessionTitleUpdate = {
	title: "the second store's title",
	source: "user",
	updatedAt: "2026-12-28T00:00:01.000Z",
};
const TITLE_A: SessionTitleUpdate = {
	title: "the first store's title",
	source: "user",
	updatedAt: "2026-12-28T00:00:02.000Z",
};

let serial = 0;
/** A session id of its own for each case. */
function nextId(): string {
	serial += 1;
	return `01a1f600-5000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** The session file of `id` in `db`'s directory; `stamp` makes another file of the same session. */
function fileOf(db: LeaseDb, id: string, stamp = "00"): string {
	return path.join(db.dir.path(), "sessions", "-sqlrev-", `2026-12-28T00-00-${stamp}-000Z_${id}.jsonl`);
}

/** Session `id`'s transcript whose turn reads `revision <word>`: every `word` of one length gives one byte length. */
function body(id: string, word: string): string {
	return transcript(id, `revision ${word}`);
}

/** An appended line, `n` its marker. */
function line(n: number): string {
	return `${JSON.stringify({ type: "custom", customType: "sqlrev-storage", id: `l${n}`, data: { n } })}\n`;
}

/** `path`'s revision as the database holds it, read on the fixture's own connection: `byte_len` and the tag column. */
async function rowRevision(db: LeaseDb, file: string): Promise<JournalRevision> {
	const tag = db.adapter === "postgres" ? "CAST(xmin AS text)" : "write_id";
	const [row] = await db.sql(`SELECT byte_len, ${tag} AS tag FROM ${db.table} WHERE path = @1`, [file]);
	if (!row) return "absent";
	const raw = row.tag === null || row.tag === undefined ? null : String(row.tag);
	const text = db.adapter === "postgres" ? `x:${raw}` : raw === null ? "w:-" : `w:${raw}`;
	return { size: Number(row.byte_len), tag: text };
}

/** A revision with its tag judged: `fresh` when it has the form a write of unit S leaves, else the tag itself. */
function judged(db: LeaseDb, revision: JournalRevision | undefined): unknown {
	if (revision === undefined || revision === "absent") return revision;
	return { size: revision.size, tag: FRESH_TAG[db.adapter].test(revision.tag) ? "fresh" : revision.tag };
}

function needStored(storage: SqlSessionStorage): (path: string) => Promise<JournalRevision> {
	if (!storage.readStoredRevision) throw new Error("the SQL store has no readStoredRevision: it compares no tags");
	return storage.readStoredRevision;
}

function needPin(storage: SqlSessionStorage): NonNullable<SqlSessionStorage["pinRevision"]> {
	if (!storage.pinRevision) throw new Error("the SQL store has no pinRevision: it compares no tags");
	return storage.pinRevision;
}

/** The revision of a whole read's statement (`readText(path, "stored")`). */
async function wholeReadRevision(storage: SqlSessionStorage, file: string): Promise<JournalRevision | undefined> {
	const read = (await storage.readText(file, "stored")) as SessionStorageFullRead;
	return read.journalRevision;
}

/** The revision a streamed read's start record carries (`readChunks(path, 0, "stored")`), read to its end. */
async function chunkStartRevision(
	storage: SqlSessionStorage,
	file: string,
): Promise<JournalRevision | undefined | null> {
	let revision: JournalRevision | undefined | null = null;
	for await (const item of storage.readChunks(file, 0, "stored")) {
		if (!(item instanceof Uint8Array) && revision === null) revision = item.journalRevision;
	}
	return revision;
}

/**
 * `file`'s revision four ways: the row as the database holds it, `readStoredRevision`, a whole read's and a streamed
 * read's. Asserts that the store's three equal the row's, and returns the row's.
 */
async function agreed(storage: SqlSessionStorage, db: LeaseDb, file: string): Promise<JournalRevision> {
	const row = await rowRevision(db, file);
	const reads = {
		stored: await needStored(storage)(file),
		whole: row === "absent" ? "absent" : await wholeReadRevision(storage, file),
		chunk: row === "absent" ? "absent" : await chunkStartRevision(storage, file),
	};
	expect(reads).toEqual({ stored: row, whole: row, chunk: row });
	return row;
}

/** Write `file` whole through `storage` and wait for it to land. */
async function seed(storage: SqlSessionStorage, file: string, text: string): Promise<void> {
	await storage.writeTextAtomic(file, text);
	await storage.drain();
}

/** Append `lines` as a writer sends lines queued in one tick: one batch. */
async function queueTogether(writer: SessionStorageWriter, lines: readonly string[]): Promise<void> {
	if (!writer.appendSync) throw new Error("the SQL store's writer appends synchronously");
	for (const text of lines) writer.appendSync(text);
	await writer.flush();
}

/** Whether a table named `name` exists in `db`. */
async function tableExists(db: LeaseDb, name: string): Promise<boolean> {
	const [present] = await db.sql(
		{
			postgres: `SELECT to_regclass('public.${name}') IS NOT NULL AS present`,
			mysql: `SELECT COUNT(*) > 0 AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${name}'`,
			sqlite: `SELECT COUNT(*) > 0 AS present FROM sqlite_master WHERE type = 'table' AND name = '${name}'`,
		}[db.adapter],
	);
	return present?.present === true || Number(present?.present) === 1;
}

/** The session table's `write_id` columns, as the catalog describes each. */
async function writeIdColumns(db: LeaseDb): Promise<Array<Record<string, unknown>>> {
	const rows = await db.sql(
		{
			postgres: `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${db.table}' AND column_name = 'write_id'`,
			mysql:
				"SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, " +
				`IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${db.table}' ` +
				"AND COLUMN_NAME = 'write_id'",
			sqlite: `SELECT name, type, "notnull" AS not_null FROM pragma_table_info('${db.table}') WHERE name = 'write_id'`,
		}[db.adapter],
	);
	return rows.map(row =>
		Object.fromEntries(
			Object.entries(row).map(([key, value]) => [key, typeof value === "bigint" ? Number(value) : value]),
		),
	);
}

/** The column unit S adds, as each catalog describes it (PostgreSQL's tag is `xmin`: no column). */
const WRITE_ID_COLUMN: Record<SqlSessionStorageAdapter, Array<Record<string, unknown>>> = {
	postgres: [],
	mysql: [{ name: "write_id", type: "varchar(36)", charset: "ascii", collation: "ascii_bin", nullable: "YES" }],
	sqlite: [{ name: "write_id", type: "TEXT", not_null: 0 }],
};

/** The DDL unit S names for its column. */
function writeIdDdl(db: LeaseDb): string {
	return db.adapter === "mysql"
		? `ALTER TABLE ${db.table} ADD COLUMN write_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL`
		: `ALTER TABLE ${db.table} ADD COLUMN write_id TEXT`;
}

/**
 * Make `db`'s tables as E9 makes them, in E9's own DDL (f49d769f `sql-session-storage.ts`, the `CREATE TABLE`
 * statements at 3012-3043, 3263-3339, 3456-3571 and 3722-3740, at E9's full column set), on the fixture's own
 * connection, with E9's indexes: no store of the build under test runs first, so a store that adds no `write_id`
 * meets a table without one.
 */
async function e9Tables(db: LeaseDb): Promise<void> {
	const mysql = db.adapter === "mysql";
	const int = db.adapter === "sqlite" ? "INTEGER" : "BIGINT";
	const end = mysql ? ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : ")";
	const t = db.table;
	const statements = mysql
		? [
				`CREATE TABLE ${t} (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, mtime_ms BIGINT NOT NULL, ` +
					`title TEXT NULL, title_source VARCHAR(16) NULL, title_updated_at VARCHAR(64) NULL, byte_len BIGINT NULL${end}`,
				`CREATE TABLE ${t}_parts (path VARCHAR(512) NOT NULL, start_offset BIGINT NOT NULL, content LONGTEXT NOT NULL, ` +
					`PRIMARY KEY (path, start_offset)${end}`,
				`CREATE TABLE ${t}_blobs (sha256 CHAR(64) NOT NULL PRIMARY KEY, content LONGBLOB NOT NULL, byte_len BIGINT NOT NULL, ` +
					`mime_type VARCHAR(127) NULL, created_ms BIGINT NOT NULL${end}`,
				`CREATE TABLE ${t}_refs (path VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, PRIMARY KEY (path, sha256), ` +
					`INDEX ${t}_rhash (sha256)${end}`,
				`CREATE TABLE ${t}_kept (sha256 CHAR(64) NOT NULL PRIMARY KEY, kept_ms BIGINT NOT NULL${end}`,
				`CREATE TABLE ${t}_ids (path VARCHAR(512) NOT NULL PRIMARY KEY, session_id VARCHAR(255) NOT NULL, ` +
					`INDEX ${t}_sid (session_id)${end}`,
				`CREATE TABLE ${t}_spend (path VARCHAR(512) NOT NULL PRIMARY KEY, summary TEXT NOT NULL, mtime BIGINT NOT NULL${end}`,
				`CREATE TABLE ${db.leaseTable} (session_id VARCHAR(512) NOT NULL PRIMARY KEY, holder VARCHAR(64) NOT NULL, ` +
					"host VARCHAR(255) NOT NULL, pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, heartbeat_at BIGINT NOT NULL, " +
					`INDEX ${db.leaseTable}_holder (holder)${end}`,
			]
		: [
				`CREATE TABLE ${t} (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms ${int} NOT NULL, title TEXT, ` +
					`title_source TEXT, title_updated_at TEXT, byte_len ${int})`,
				`CREATE TABLE ${t}_parts (path TEXT NOT NULL, start_offset ${int} NOT NULL, content TEXT NOT NULL, ` +
					"PRIMARY KEY (path, start_offset))",
				`CREATE TABLE ${t}_blobs (sha256 TEXT PRIMARY KEY, content ${db.adapter === "sqlite" ? "BLOB" : "BYTEA"} NOT NULL, ` +
					`byte_len ${int} NOT NULL, mime_type TEXT, created_ms ${int} NOT NULL)`,
				`CREATE TABLE ${t}_refs (path TEXT NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (path, sha256))`,
				`CREATE TABLE ${t}_kept (sha256 TEXT PRIMARY KEY, kept_ms ${int} NOT NULL)`,
				`CREATE TABLE ${t}_ids (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)`,
				`CREATE TABLE ${t}_spend (path TEXT PRIMARY KEY, summary TEXT NOT NULL, mtime ${int} NOT NULL)`,
				`CREATE TABLE ${db.leaseTable} (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL, host TEXT NOT NULL, ` +
					"pid BIGINT NOT NULL, acquired_at BIGINT NOT NULL, heartbeat_at BIGINT NOT NULL)",
				`CREATE INDEX ${t}_rhash ON ${t}_refs (sha256)`,
				`CREATE INDEX ${t}_sid ON ${t}_ids (session_id)`,
				`CREATE INDEX ${db.leaseTable}_holder ON ${db.leaseTable} (holder)`,
				...(db.adapter === "postgres"
					? [
							`CREATE INDEX ${t}_cpath ON ${t} (path COLLATE "C")`,
							`CREATE INDEX ${t}_ppath ON ${t}_parts (path COLLATE "C")`,
						]
					: []),
			];
	for (const statement of statements) await db.sql(statement);
}

/**
 * As an older build (E9) rewrites `file` whole to `text`, of the length it holds, in E9's statements (the fixture's
 * older-build pattern, `sql-session-lease-fixture.ts:326`, written out here as SQL): its upsert's update of the
 * session row sets the content, time, title columns and `byte_len`, never `write_id`; then its parts are replaced.
 */
async function rewriteAsOlderBuild(db: LeaseDb, file: string, text: string, mtimeMs: number): Promise<void> {
	await db.sql(
		`UPDATE ${db.table} SET content = '', mtime_ms = @1, title = NULL, title_source = NULL, title_updated_at = NULL, ` +
			"byte_len = @2 WHERE path = @3",
		[mtimeMs, Buffer.byteLength(text), file],
	);
	await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [file]);
	await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, @2)`, [file, text]);
}

/**
 * A client whose statements matching `match` wait, before they run, at `barrier`. With `ownQueue` (SQLite), the
 * client hides its file name: the store queues every SQLite call of one file in this process on one queue
 * (`sqliteQueue`, so a second start would wait for the first's whole start), and queues per client object for a
 * client that hides it, as each of two processes queues its own calls.
 */
function barrierClient(
	client: SqlSessionStorageClient,
	match: RegExp,
	barrier: { arrive(): Promise<void> },
	ownQueue: boolean,
): SqlSessionStorageClient {
	const hold = async (query: string): Promise<void> => {
		if (match.test(query)) await barrier.arrive();
	};
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hold(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: ownQueue ? { ...client.options, filename: undefined } : client.options,
		async unsafe(query, values) {
			await hold(query);
			return client.unsafe(query, values);
		},
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** A barrier that lets every arrival go once `parties` arrived. */
function barrier(parties: number): { arrive(): Promise<void>; arrived(): number } {
	let count = 0;
	return {
		arrived: () => count,
		async arrive() {
			count += 1;
			await until(() => count >= parties, 20_000, { what: `${parties} starts at ADD COLUMN write_id` });
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------
// ST1: every write kind of an S store changes the tag; a read's journalRevision equals readStoredRevision.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`ST1 (${arm})`, () => {
			let db: LeaseDb;
			let spendOff: LeaseDb;
			let store: SqlSessionStorage;
			let storeOff: SqlSessionStorage;
			beforeAll(async () => {
				db = await openLeaseDb(backend.adapter, backend.url ?? "");
				store = await db.open({ claims, lease: STILL });
				// A store without spend summaries: an external migration made no spend table.
				spendOff = await openLeaseDb(backend.adapter, backend.url ?? "");
				await (await spendOff.open({ claims: false })).drain();
				await spendOff.sql(`DROP TABLE ${spendOff.table}_spend`);
				storeOff = await spendOff.open({ claims, lease: STILL, createTable: false });
			}, TIMEOUT);
			afterAll(async () => {
				await db?.[Symbol.asyncDispose]();
				await spendOff?.[Symbol.asyncDispose]();
			}, TIMEOUT);

			it(
				`ST1 insert of a new session leaves a fresh tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					const before = await agreed(store, db, file);
					await store.writeTextAtomic(file, body(id, "aaaa"), { expectedSize: null });
					await store.drain();
					const after = await agreed(store, db, file);
					expect({ before, after: judged(db, after) }).toEqual({
						before: "absent",
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
					});
				},
				TIMEOUT,
			);

			it(
				`ST1 append changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					const writer = store.openWriter(file);
					await writer.append(line(1));
					await writer.close();
					const after = await agreed(store, db, file);
					expect({
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						after: { size: Buffer.byteLength(body(id, "aaaa") + line(1)), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

			it(
				`ST1 batch changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					const writer = store.openWriter(file);
					await queueTogether(writer, [line(1), line(2), line(3)]);
					await writer.close();
					const after = await agreed(store, db, file);
					expect({
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						after: { size: Buffer.byteLength(body(id, "aaaa") + line(1) + line(2) + line(3)), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

			it(
				`ST1 whole write of an equal length changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					await seed(store, file, body(id, "bbbb"));
					const after = await agreed(store, db, file);
					expect({
						content: (await db.row(file))?.content,
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						content: body(id, "bbbb"),
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

			it(
				`ST1 streamed whole write of an equal length changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					const lines = body(id, "bbbb").split(/(?<=\n)/);
					await store.writeLinesAtomic(file, lines);
					await store.drain();
					const after = await agreed(store, db, file);
					expect({
						content: (await db.row(file))?.content,
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						content: body(id, "bbbb"),
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

			for (const spend of ["on", "off"] as const) {
				it(
					`ST1 title (spend ${spend}) changes the tag (${arm})`,
					async () => {
						const target = spend === "on" ? store : storeOff;
						const tdb = spend === "on" ? db : spendOff;
						const id = nextId();
						const file = fileOf(tdb, id);
						await seed(target, file, body(id, "aaaa"));
						const before = await agreed(target, tdb, file);
						await target.updateSessionTitle(file, TITLE_A);
						await target.drain();
						const after = await agreed(target, tdb, file);
						expect({
							spendTable: await tableExists(tdb, `${tdb.table}_spend`),
							title: (await tdb.row(file))?.title,
							after: judged(tdb, after),
							changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
						}).toEqual({
							spendTable: spend === "on",
							title: TITLE_A.title,
							after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
							changed: true,
						});
					},
					TIMEOUT,
				);
			}

			it(
				`ST1 move changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					const moved = fileOf(db, id, "01");
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					await store.rename(file, moved);
					await store.drain();
					const after = await agreed(store, db, moved);
					expect({
						source: await rowRevision(db, file),
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						source: "absent",
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

			it(
				`ST1 delete and re-create of the same bytes changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					await store.deleteSessionWithArtifacts(file);
					const gone = await rowRevision(db, file);
					// Re-created as a new session is: a whole write that expects no row, here streamed.
					await store.writeLinesAtomic(file, body(id, "aaaa").split(/(?<=\n)/), { expectedSize: null });
					await store.drain();
					const after = await agreed(store, db, file);
					expect({
						gone,
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						gone: "absent",
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// ST2: after a base read, a second store's change at an equal length refuses every tagged write kind.
// ---------------------------------------------------------------------------------------------------------------

const STIMULI = ["equal-length rewrite", "title update", "A→B→A move", "exact body"] as const;
const TAGGED_WRITES = ["append", "batch", "whole write", "title", "move", "delete"] as const;
/** Whether a kind's tag comes from the storage's pin: no option carries a tag for append, batch, title and move. */
const PINNED_WRITES: Record<(typeof TAGGED_WRITES)[number], boolean> = {
	append: true,
	batch: true,
	"whole write": false,
	title: true,
	move: true,
	delete: false,
};

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`ST2 (${arm})`, () => {
			let db: LeaseDb;
			let first: SqlSessionStorage;
			let second: SqlSessionStorage;
			beforeAll(async () => {
				db = await openLeaseDb(backend.adapter, backend.url ?? "");
				first = await db.open({ claims, lease: STILL });
				second = await db.open({ claims, lease: STILL });
			}, TIMEOUT);
			afterAll(async () => {
				await db?.[Symbol.asyncDispose]();
			}, TIMEOUT);

			for (const stimulus of STIMULI) {
				for (const kind of TAGGED_WRITES) {
					it(
						`ST2 ${stimulus} by a second store, then a tagged ${kind}: refused, the row unchanged (${arm})`,
						async () => {
							const id = nextId();
							const file = fileOf(db, id);
							const elsewhere = fileOf(db, id, "01");
							const seedText = body(id, "aaaa");
							// The whole write's body; the exact-body stimulus stores it first.
							const intended = body(id, "cccc");
							await seed(first, file, seedText);
							const read = await wholeReadRevision(first, file);
							if (read === undefined || read === "absent") throw new Error(`the base read returned ${read}`);

							await second.refresh();
							if (stimulus === "equal-length rewrite") await second.writeTextAtomic(file, body(id, "bbbb"));
							else if (stimulus === "title update") await second.updateSessionTitle(file, TITLE_B);
							else if (stimulus === "A→B→A move") {
								await second.rename(file, elsewhere);
								await second.rename(elsewhere, file);
							} else await second.writeTextAtomic(file, kind === "whole write" ? intended : seedText);
							await second.drain();
							const found = await rowRevision(db, file);
							const rowAfter = await db.row(file);

							const owner = {};
							if (PINNED_WRITES[kind]) needPin(first)(file, read, owner);
							let error: unknown;
							if (kind === "append") {
								const writer = first.openWriter(file, { pinOwner: owner });
								error = await rejection(writer.append(line(1)));
								await writer.close().catch(() => undefined);
							} else if (kind === "batch") {
								const writer = first.openWriter(file, { pinOwner: owner });
								error = await rejection(queueTogether(writer, [line(1), line(2)]));
								await writer.close().catch(() => undefined);
							} else if (kind === "whole write") {
								error = await rejection(
									first.writeTextAtomic(file, intended, { expectedSize: read.size, expectedTag: read.tag }),
								);
							} else if (kind === "title") {
								error = await rejection(first.updateSessionTitle(file, TITLE_A, { pinOwner: owner }));
							} else if (kind === "move")
								error = await rejection(first.rename(file, elsewhere, { pinOwner: owner }));
							else {
								error = await rejection(
									first.deleteSessionWithArtifacts(file, { expectedSize: read.size, expectedTag: read.tag }),
								);
							}
							first.unpinRevision?.(file, owner);
							await first.drain().catch(() => undefined);

							const conflict = error instanceof SessionWriteConflictError ? error : undefined;
							expect({
								stimulusMovedTheTag: found !== "absent" && found.tag !== read.tag && found.size === read.size,
								error: conflict
									? { tagged: conflict.tagged, pinned: conflict.pinned, foundRevision: conflict.foundRevision }
									: String(error),
								row: await db.row(file),
								revision: await rowRevision(db, file),
								elsewhere: await rowRevision(db, elsewhere),
							}).toEqual({
								stimulusMovedTheTag: true,
								error: { tagged: true, pinned: PINNED_WRITES[kind], foundRevision: found },
								row: rowAfter,
								revision: found,
								elsewhere: "absent",
							});
						},
						TIMEOUT,
					);
				}
			}

			// The E9 arms: the same stimulus and write through the calls E9 has (finding 6). The base comes from E9's
			// whole read; the tag and the pin are passed where the build has them, so on E9 the write runs as E9 runs
			// it. Only the outcome and the database's rows are asserted: no revision field, which E9 lacks.
			for (const stimulus of STIMULI) {
				for (const kind of TAGGED_WRITES) {
					it(
						`ST2e9 ${stimulus} by a second store, then a ${kind} through E9's calls: refused, the row unchanged (${arm})`,
						async () => {
							const id = nextId();
							const file = fileOf(db, id);
							const elsewhere = fileOf(db, id, "01");
							const seedText = body(id, "aaaa");
							const intended = body(id, "cccc");
							await seed(first, file, seedText);
							const read = (await first.readText(file, "stored")) as SessionStorageFullRead;
							expect(read.text).toBe(seedText);
							const size = Buffer.byteLength(read.text);
							const revision = read.journalRevision;
							const tag = revision === undefined || revision === "absent" ? undefined : revision.tag;

							await second.refresh();
							if (stimulus === "equal-length rewrite") await second.writeTextAtomic(file, body(id, "bbbb"));
							else if (stimulus === "title update") await second.updateSessionTitle(file, TITLE_B);
							else if (stimulus === "A→B→A move") {
								await second.rename(file, elsewhere);
								await second.rename(elsewhere, file);
							} else await second.writeTextAtomic(file, kind === "whole write" ? intended : seedText);
							await second.drain();
							const rowAfter = await db.row(file);

							const owner = {};
							if (PINNED_WRITES[kind] && revision !== undefined && revision !== "absent") {
								first.pinRevision?.(file, revision, owner);
							}
							let outcome: Promise<unknown>;
							if (kind === "append" || kind === "batch") {
								const writer = first.openWriter(file, { pinOwner: owner });
								outcome = (
									kind === "append" ? writer.append(line(1)) : queueTogether(writer, [line(1), line(2)])
								).finally(() => writer.close().catch(() => undefined));
							} else if (kind === "whole write") {
								outcome = first.writeTextAtomic(file, intended, { expectedSize: size, expectedTag: tag });
							} else if (kind === "title")
								outcome = first.updateSessionTitle(file, TITLE_A, { pinOwner: owner });
							else if (kind === "move") outcome = first.rename(file, elsewhere, { pinOwner: owner });
							else outcome = first.deleteSessionWithArtifacts(file, { expectedSize: size, expectedTag: tag });
							const write = await outcome.then(
								() => "committed",
								(error: unknown) => (error instanceof Error ? error.name : String(error)),
							);
							first.unpinRevision?.(file, owner);
							await first.drain().catch(() => undefined);
							expect({ write, row: await db.row(file), elsewhere: await db.row(elsewhere) }).toEqual({
								write: "SessionWriteConflictError",
								row: rowAfter,
								elsewhere: undefined,
							});
						},
						TIMEOUT,
					);
				}
			}
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// ST3: PostgreSQL, a tagged append that waits for the row lock compares the row as the lock finds it.
// ---------------------------------------------------------------------------------------------------------------

for (const claims of CLAIMS)
	for (const form of ["S", "E9"] as const) {
		const arm = `postgres, claims ${claims ? "on" : "off"}`;
		// The E9 arm (finding 6): the same race through the calls E9 has; the pin is set where the build has one, and
		// only the outcome and the row are asserted, no revision field.
		const row = form === "S" ? "ST3" : "ST3e9";
		it.skipIf(!POSTGRES_URL)(
			`${row} a peer holding the row lock commits a title update while a ${form === "S" ? "tagged" : "pinned (where the build pins)"} append waits: refused (${arm})`,
			async () => {
				await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
				const first = await db.open({ claims, lease: STILL });
				const id = nextId();
				const file = fileOf(db, id);
				await seed(first, file, body(id, "aaaa"));
				const read =
					form === "S"
						? await wholeReadRevision(first, file)
						: ((await first.readText(file, "stored")) as SessionStorageFullRead).journalRevision;
				if (form === "S" && (read === undefined || read === "absent"))
					throw new Error(`the base read returned ${read}`);
				let gate: GatedClient | undefined;
				const peer = await db.open({
					claims,
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, /^UPDATE \S+ SET title = /, "after");
						return gate.client;
					},
				});
				if (!gate) throw new Error("the peer's client was not wrapped");
				// The peer's title update runs and holds the row lock until the gate opens.
				gate.close();
				const titled = peer.updateSessionTitle(file, TITLE_B);
				await gate.paused();
				const owner = {};
				if (read !== undefined && read !== "absent") first.pinRevision?.(file, read, owner);
				const writer = first.openWriter(file, { pinOwner: owner });
				const appending = writer.append(line(1)).then(
					() => "committed",
					(error: unknown) => error,
				);
				try {
					// A statement of the append's on this session table waits for a lock: the peer's row lock.
					await until(
						async () =>
							(
								await db.sql(
									"SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND position(@1 in query) > 0",
									[db.table],
								)
							).length > 0,
						20_000,
						{ what: "the tagged append to wait for the row lock" },
					);
				} finally {
					gate.open();
				}
				await titled;
				const error = await appending;
				await writer.close().catch(() => undefined);
				first.unpinRevision?.(file, owner);
				const stored = {
					content: body(id, "aaaa"),
					byteLen: Buffer.byteLength(body(id, "aaaa")),
					title: TITLE_B.title ?? null,
				};
				if (form === "E9") {
					expect({ write: error instanceof Error ? error.name : String(error), row: await db.row(file) }).toEqual({
						write: "SessionWriteConflictError",
						row: stored,
					});
					return;
				}
				if (read === undefined || read === "absent") throw new Error(`the base read returned ${read}`);
				const found = await rowRevision(db, file);
				const conflict = error instanceof SessionWriteConflictError ? error : undefined;
				expect({
					error: conflict
						? { tagged: conflict.tagged, pinned: conflict.pinned, foundRevision: conflict.foundRevision }
						: String(error),
					row: await db.row(file),
					titleMovedTheTag: found !== "absent" && found.tag !== read.tag,
				}).toEqual({
					error: { tagged: true, pinned: true, foundRevision: found },
					row: stored,
					titleMovedTheTag: true,
				});
			},
			TIMEOUT,
		);
	}

// ---------------------------------------------------------------------------------------------------------------
// ST4: PostgreSQL, a tagged append and an untagged 5-line batch each take three round trips.
// ---------------------------------------------------------------------------------------------------------------

interface Measured {
	roundTrips: number;
	parses: number;
	newConnections: number;
	statements: StatementRecord[];
}

/** As `sql-session-postgres-append-round-trips.test.ts` opens its rig: a store on a one-connection pool, counted. */
async function openRig(url: string, claims: boolean) {
	const db = await openLeaseDb("postgres", url);
	const target = new URL(url);
	const proxy: CountingProxy = await startCountingProxy({
		upstreamHost: target.hostname,
		upstreamPort: Number(target.port || 5432),
	});
	const proxiedUrl = new URL(url);
	proxiedUrl.hostname = proxy.host;
	proxiedUrl.port = String(proxy.port);
	const client = new SQL(proxiedUrl.href, { max: 1, idleTimeout: 0 });
	const id = nextId();
	const storage = await SqlSessionStorage.create({
		client,
		table: db.table,
		leaseTable: db.leaseTable,
		claims,
		lease: STILL,
	});
	await storage.refresh();
	const file = path.join(db.dir.path(), "sessions", "-append-", `2026-12-28T00-00-00-000Z_${id}.jsonl`);
	const release = claims ? await storage.acquireSessionClaim?.(id, file) : undefined;
	if (claims && !release) throw new Error("the store did not claim the session");
	return {
		db,
		id,
		storage,
		file,
		async measure(run: () => Promise<unknown>): Promise<Measured> {
			proxy.reset();
			await run();
			const counts = proxy.counts();
			return {
				roundTrips: counts.total.readyForQuery,
				parses: counts.total.clientMessages.P ?? 0,
				newConnections: counts.total.newConnections,
				statements: counts.connections.flatMap(connection => connection.statements),
			};
		},
		async [Symbol.asyncDispose]() {
			try {
				release?.();
				await storage.drain().catch(() => undefined);
				await client.end();
				await proxy.close();
			} finally {
				await db[Symbol.asyncDispose]();
			}
		},
	};
}

/** E9's shape of one warm append (`expectThreeRoundTrips` of the round-trip test), as numbers and first words. */
function roundTripShape(measured: Measured): unknown {
	const [first, second, third, ...more] = measured.statements;
	return {
		roundTrips: measured.roundTrips,
		parses: measured.parses,
		newConnections: measured.newConnections,
		statements: [first?.sql.slice(0, 6), second?.sql.slice(0, 14), third?.sql, more.length],
	};
}
const THREE_ROUND_TRIPS = {
	roundTrips: 3,
	parses: 0,
	newConnections: 0,
	statements: ["BEGIN ", "WITH size AS M", "COMMIT", 0],
};

for (const claims of CLAIMS) {
	const arm = `postgres, claims ${claims ? "on" : "off"}`;
	it.skipIf(!POSTGRES_URL)(
		`ST4 a tagged append takes three round trips, its tag compared in its one statement (${arm})`,
		async () => {
			await using rig = await openRig(POSTGRES_URL ?? "", claims);
			await rig.storage.writeText(rig.file, body(rig.id, "aaaa"));
			const owner = {};
			const writer = rig.storage.openWriter(rig.file, { pinOwner: owner });
			await writer.append(line(0));
			const shapes: unknown[] = [];
			let tagBound: boolean | undefined;
			let comparesTag: boolean | undefined;
			// The first tagged append prepares its statement on the connection; the second is the warm one measured.
			for (const n of [1, 2]) {
				const revision = await needStored(rig.storage)(rig.file);
				if (revision === "absent") throw new Error("the session has no row");
				needPin(rig.storage)(rig.file, revision, owner);
				const measured = await rig.measure(() => writer.append(line(n)));
				if (n === 2) {
					shapes.push(roundTripShape(measured));
					const statement = measured.statements[1];
					comparesTag = statement?.sql.includes("(SELECT tag FROM size) = CAST(") ?? false;
					tagBound = statement?.params.includes(revision.tag.slice(2)) ?? false;
				}
			}
			await writer.close();
			expect({ shapes, comparesTag, tagBound, content: (await rig.db.row(rig.file))?.content }).toEqual({
				shapes: [THREE_ROUND_TRIPS],
				comparesTag: true,
				tagBound: true,
				content: body(rig.id, "aaaa") + line(0) + line(1) + line(2),
			});
		},
		TIMEOUT,
	);

	it.skipIf(!POSTGRES_URL)(
		`ST4 an untagged 5-line batch takes three round trips, as one statement with no tag (${arm})`,
		async () => {
			await using rig = await openRig(POSTGRES_URL ?? "", claims);
			await rig.storage.writeText(rig.file, body(rig.id, "aaaa"));
			const writer = rig.storage.openWriter(rig.file);
			await writer.append(line(0));
			let n = 1;
			const next = (): string[] => Array.from({ length: 5 }, () => line(n++));
			const warm = next();
			await queueTogether(writer, warm);
			const lines = next();
			const measured = await rig.measure(() => queueTogether(writer, lines));
			await writer.close();
			expect({
				shape: roundTripShape(measured),
				tagged: measured.statements[1]?.sql.includes("AS tag") ?? false,
				content: (await rig.db.row(rig.file))?.content,
			}).toEqual({
				shape: THREE_ROUND_TRIPS,
				tagged: false,
				content: body(rig.id, "aaaa") + line(0) + warm.join("") + lines.join(""),
			});
		},
		TIMEOUT,
	);
}

// ---------------------------------------------------------------------------------------------------------------
// ST6: the write_id column: added to an E9 table once, a racing start tolerated, a login without ALTER refused,
// createTable: false refused until the external ALTER.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`ST6 (${arm})`, () => {
			it(
				`ST6 a start on an E9 table adds write_id once, and its writes set it (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await e9Tables(db);
					const before = await writeIdColumns(db);
					const storage = await db.open({ claims, lease: STILL });
					// The column right after the store opens, before any write needs it.
					expect({ before, after: await writeIdColumns(db) }).toEqual({
						before: [],
						after: WRITE_ID_COLUMN[backend.adapter],
					});
					const id = nextId();
					const file = fileOf(db, id);
					await seed(storage, file, body(id, "aaaa"));
					expect(judged(db, await rowRevision(db, file))).toEqual({
						size: Buffer.byteLength(body(id, "aaaa")),
						tag: "fresh",
					});
				},
				TIMEOUT,
			);

			it(
				`ST6 two starts at once on an E9 table: both start, the column added once (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await e9Tables(db);
					// Both starts reach the ALTER before either runs it, so the second meets the first's column.
					const both = barrier(2);
					const racing = backend.adapter !== "postgres";
					const open = () =>
						db.open({
							claims,
							lease: STILL,
							wrap: racing
								? client => barrierClient(client, /ADD COLUMN write_id/, both, backend.adapter === "sqlite")
								: undefined,
						});
					const results = await Promise.allSettled([open(), open()]);
					const opened = results.map(result =>
						result.status === "fulfilled" ? "started" : String(result.reason),
					);
					// Both starts and the one column, before any write needs it.
					expect({ opened, arrivals: both.arrived(), columns: await writeIdColumns(db) }).toEqual({
						opened: ["started", "started"],
						arrivals: racing ? 2 : 0,
						columns: WRITE_ID_COLUMN[backend.adapter],
					});
					const tags: unknown[] = [];
					for (const result of results) {
						if (result.status !== "fulfilled") continue;
						const id = nextId();
						const file = fileOf(db, id);
						await seed(result.value, file, body(id, "aaaa"));
						tags.push(judged(db, await rowRevision(db, file)));
					}
					const fresh = { size: Buffer.byteLength(body(nextId(), "aaaa")), tag: "fresh" };
					expect(tags).toEqual([fresh, fresh]);
				},
				TIMEOUT,
			);

			it.skipIf(backend.adapter !== "mysql")(
				`ST6 a login without ALTER refuses to start on an E9 table with the server's error (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await e9Tables(db);
					const user = `sqlrev_noalter_${process.pid}_${serial}`;
					// For the host the server sees for this client: see sql-session-lease-fixture.ts.
					const [seen] = (await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{
						host: string;
					}>;
					const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
					const secret = Bun.randomUUIDv7();
					const tables = ["", "_parts", "_blobs", "_refs", "_ids", "_spend", "_kept"].map(
						suffix => `${db.table}${suffix}`,
					);
					await db.sql(`CREATE USER ${account} IDENTIFIED BY '${secret}'`);
					const url = new URL(db.dsn);
					url.username = user;
					url.password = secret;
					const client = new SQL(url.toString(), { max: 2 });
					try {
						for (const table of [...tables, db.leaseTable])
							await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON ${table} TO ${account}`);
						const error = await rejection(
							SqlSessionStorage.create({
								client,
								table: db.table,
								leaseTable: db.leaseTable,
								claims,
								lease: STILL,
							}),
						);
						expect({
							message: error instanceof Error ? error.message : String(error),
							columns: await writeIdColumns(db),
						}).toEqual({
							message: expect.stringMatching(/ALTER command denied to user/),
							columns: [],
						});
					} finally {
						await client.end();
						await db.sql(`DROP USER IF EXISTS ${account}`);
					}
				},
				TIMEOUT,
			);

			it(
				`ST6 createTable: false refuses an E9 table naming the DDL, and works after the external ALTER (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await e9Tables(db);
					const refused = await db.open({ claims, lease: STILL, createTable: false }).then(
						() => "started",
						(err: unknown) => (err instanceof Error ? err.message : String(err)),
					);
					expect(refused).toEqual(
						backend.adapter === "postgres"
							? "started"
							: expect.stringContaining(`no column ${db.table}.write_id (run: ${writeIdDdl(db)})`),
					);
					if (backend.adapter !== "postgres") await db.sql(writeIdDdl(db));
					const storage = await db.open({ claims, lease: STILL, createTable: false });
					const id = nextId();
					const file = fileOf(db, id);
					await seed(storage, file, body(id, "aaaa"));
					expect(judged(db, await rowRevision(db, file))).toEqual({
						size: Buffer.byteLength(body(id, "aaaa")),
						tag: "fresh",
					});
				},
				TIMEOUT,
			);
		});
	}
}

// ---------------------------------------------------------------------------------------------------------------
// R0: section 7's first line as a failing control (arm 1): an older build's equal-length rewrite after an S read is
// not detected on MySQL and SQLite; on PostgreSQL the server moves xmin, so it is.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`R0 (${arm})`, () => {
			it(
				`R0 arm 1: an older build's equal-length rewrite after an S read; the S tagged write ${backend.adapter === "postgres" ? "is refused" : "lands"} (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					const store = await db.open({ claims, lease: STILL });
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const read = await wholeReadRevision(store, file);
					if (read === undefined || read === "absent") throw new Error(`the base read returned ${read}`);
					const mtime = Number(
						(await db.sql(`SELECT mtime_ms FROM ${db.table} WHERE path = @1`, [file]))[0]?.mtime_ms,
					);
					await rewriteAsOlderBuild(db, file, body(id, "bbbb"), mtime + 1000);
					const afterOlder = await rowRevision(db, file);
					const outcome = await store
						.writeTextAtomic(file, body(id, "cccc"), { expectedSize: read.size, expectedTag: read.tag })
						.then(
							() => "landed",
							(err: unknown) =>
								err instanceof SessionWriteConflictError && err.tagged ? "refused" : `failed: ${String(err)}`,
						);
					await store.drain().catch(() => undefined);
					const postgres = backend.adapter === "postgres";
					expect({
						outcome,
						olderKeptTheRevision:
							afterOlder !== "absent" && afterOlder.tag === read.tag && afterOlder.size === read.size,
						content: (await db.row(file))?.content,
					}).toEqual({
						outcome: postgres ? "refused" : "landed",
						// An older build never sets write_id; PostgreSQL's server moves xmin for every writer.
						olderKeptTheRevision: !postgres,
						content: postgres ? body(id, "bbbb") : body(id, "cccc"),
					});
				},
				TIMEOUT,
			);
		});
	}
}
