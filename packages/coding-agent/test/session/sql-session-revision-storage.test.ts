/**
 * A SQL session store's revision tag beside the byte length: ST1 (every write moves the tag), ST2 (a second store's
 * change of equal length refuses each tagged write; its base-calls arm runs each write through the calls the base
 * store has), ST3 (PostgreSQL: a tagged append that waits for the row lock compares the row the lock finds), ST4
 * (PostgreSQL: a tagged append takes four round trips on CHAIN9, the receipt's `INSERT` the one more), ST6 (the
 * `write_id` column added to an older table) and the mixed-builds row (an older build's equal-length rewrite).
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
const CLAIMS: readonly boolean[] = [false, true];

/** A tag a write of this build leaves: `x:<xmin>` on PostgreSQL, `w:` and a 22-character base64url id elsewhere. */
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

/** A revision with its tag judged: `fresh` when it has the form a write of this build leaves, else the tag itself. */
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

/** The column this build adds, as each catalog describes it (PostgreSQL's tag is `xmin`: no column). */
const WRITE_ID_COLUMN: Record<SqlSessionStorageAdapter, Array<Record<string, unknown>>> = {
	postgres: [],
	mysql: [{ name: "write_id", type: "varchar(36)", charset: "ascii", collation: "ascii_bin", nullable: "YES" }],
	sqlite: [{ name: "write_id", type: "TEXT", not_null: 0 }],
};

/** The DDL this build names for its column. */
function writeIdDdl(db: LeaseDb): string {
	return db.adapter === "mysql"
		? `ALTER TABLE ${db.table} ADD COLUMN write_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL`
		: `ALTER TABLE ${db.table} ADD COLUMN write_id TEXT`;
}

/**
 * Make `db`'s tables as the base build leaves them: this build's tables, made by one store, with `write_id` dropped
 * (PostgreSQL's tag is `xmin`: nothing to drop). Every later store of the case starts on a table without the column.
 */
async function olderTables(db: LeaseDb): Promise<void> {
	await (await db.open({ claims: false })).drain();
	if (db.adapter !== "postgres") await db.sql(`ALTER TABLE ${db.table} DROP COLUMN write_id`);
	expect(await writeIdColumns(db)).toEqual([]);
}

/**
 * As an older build rewrites `file` whole to `text`, of the length it holds (the fixture's older-build pattern,
 * `appendAsOlderBuild`, written out here as SQL): its upsert's update of the session row sets the content, time,
 * title columns and `byte_len`, never `write_id`; then its parts are replaced.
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
			let store: SqlSessionStorage;
			beforeAll(async () => {
				db = await openLeaseDb(backend.adapter, backend.url ?? "");
				store = await db.open({ claims, lease: STILL });
			}, TIMEOUT);
			afterAll(async () => {
				await db?.[Symbol.asyncDispose]();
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

			it(
				`ST1 title changes the tag (${arm})`,
				async () => {
					const id = nextId();
					const file = fileOf(db, id);
					await seed(store, file, body(id, "aaaa"));
					const before = await agreed(store, db, file);
					await store.updateSessionTitle(file, TITLE_A);
					await store.drain();
					const after = await agreed(store, db, file);
					expect({
						title: (await db.row(file))?.title,
						after: judged(db, after),
						changed: after !== "absent" && before !== "absent" && after.tag !== before.tag,
					}).toEqual({
						title: TITLE_A.title,
						after: { size: Buffer.byteLength(body(id, "aaaa")), tag: "fresh" },
						changed: true,
					});
				},
				TIMEOUT,
			);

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

			// The base-calls arms: the same stimulus and write through the calls the base store has. The write's base
			// comes from the whole read; the tag and the pin are passed where the build has them, so on the base the
			// write runs as the base runs it. Only the outcome and the database's rows are asserted: no revision field,
			// which the base lacks.
			for (const stimulus of STIMULI) {
				for (const kind of TAGGED_WRITES) {
					it(
						`ST2 base calls: ${stimulus} by a second store, then a ${kind}: refused, the row unchanged (${arm})`,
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
	for (const form of ["tagged", "base calls"] as const) {
		const arm = `postgres, claims ${claims ? "on" : "off"}`;
		// The base-calls arm: the same race through the calls the base store has; the pin is set where the build has
		// one, and only the outcome and the row are asserted, no revision field.
		const row = form === "tagged" ? "ST3" : "ST3 base calls";
		it.skipIf(!POSTGRES_URL)(
			`${row}: a peer holding the row lock commits a title update while a ${form === "tagged" ? "tagged" : "pinned (where the build pins)"} append waits: refused (${arm})`,
			async () => {
				await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
				const first = await db.open({ claims, lease: STILL });
				const id = nextId();
				const file = fileOf(db, id);
				await seed(first, file, body(id, "aaaa"));
				const read =
					form === "tagged"
						? await wholeReadRevision(first, file)
						: ((await first.readText(file, "stored")) as SessionStorageFullRead).journalRevision;
				if (form === "tagged" && (read === undefined || read === "absent"))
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
				if (form === "base calls") {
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
// ST4: PostgreSQL, a tagged append takes four round trips, and an untagged 5-line batch is five requests of four
// round trips each (CHAIN9 r6 sections 4 and 4b, U4).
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

/** A released receipt's delete, the ids written in (`pgReceiptDeleteText`). */
const RELEASED_DELETE = /DELETE FROM \S+_reqs WHERE request_id IN \('[0-9a-f]{32}'/;
/** The receipt's result, bound, the statement before `COMMIT` (CHAIN9 r6 section 4 step 4). */
const RECEIPT_INSERT = /^INSERT INTO \S+_reqs \(request_id, state, result\) VALUES \(\$1, 'done', \$2\)$/;

/** What each statement of a measured append is: its opening (and whether that deletes released receipts), and so on. */
function statementKinds(measured: Measured): string[] {
	return measured.statements.map(({ sql }) => {
		if (sql.startsWith("BEGIN "))
			return RELEASED_DELETE.test(sql) ? "opening, deleting released receipts" : "opening";
		if (sql.startsWith("WITH size AS MATERIALIZED (")) return "append";
		if (RECEIPT_INSERT.test(sql)) return "receipt";
		return sql;
	});
}

/** The shape of warm appends as numbers and the kind of each statement. */
function roundTripShape(measured: Measured): unknown {
	return {
		roundTrips: measured.roundTrips,
		parses: measured.parses,
		newConnections: measured.newConnections,
		statements: statementKinds(measured),
	};
}
/**
 * One warm append on CHAIN9: four round trips. r6 section 4 step 4 (S2SqlRoundTrips design 14.2 :721-724) puts the
 * receipt's result, bound, as the last statement before `COMMIT`: the one more than the three before. The receipt
 * lock, its read and the delete of the receipt the last append released (section 4b, Main 2027-01-01 02:19Z: inside
 * the next journal write's transaction) go in the opening's one simple query, so they take no round trip.
 */
const ONE_REQUEST = ["opening, deleting released receipts", "append", "receipt", "COMMIT"];
const FOUR_ROUND_TRIPS = { roundTrips: 4, parses: 0, newConnections: 0, statements: ONE_REQUEST };

for (const claims of CLAIMS) {
	const arm = `postgres, claims ${claims ? "on" : "off"}`;
	it.skipIf(!POSTGRES_URL)(
		`ST4 a tagged append takes four round trips, its tag compared in its one statement (${arm})`,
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
				shapes: [FOUR_ROUND_TRIPS],
				comparesTag: true,
				tagBound: true,
				content: body(rig.id, "aaaa") + line(0) + line(1) + line(2),
			});
		},
		TIMEOUT,
	);

	it.skipIf(!POSTGRES_URL)(
		`ST4 an untagged 5-line batch is five requests of four round trips, each one statement with no tag (${arm})`,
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
			// U4 (r6:691): one request per `appendSync` call, so the five lines are five requests, each in its own
			// transaction (S2SqlRoundTrips 14.2: no transaction joins several requests).
			expect({
				shape: roundTripShape(measured),
				tagged: measured.statements.some(({ sql }) => sql.startsWith("WITH size AS") && sql.includes("AS tag")),
				content: (await rig.db.row(rig.file))?.content,
			}).toEqual({
				shape: {
					roundTrips: 20,
					parses: 0,
					newConnections: 0,
					statements: Array.from({ length: 5 }, () => ONE_REQUEST).flat(),
				},
				tagged: false,
				content: body(rig.id, "aaaa") + line(0) + warm.join("") + lines.join(""),
			});
		},
		TIMEOUT,
	);
}

// ---------------------------------------------------------------------------------------------------------------
// ST6: the write_id column: added to an older table once, a racing start tolerated, a login without ALTER refused,
// createTable: false refused until the external ALTER.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`ST6 (${arm})`, () => {
			it(
				`ST6 a start on an older table adds write_id once, and its writes set it (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await olderTables(db);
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
				`ST6 two starts at once on an older table: both start, the column added once (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await olderTables(db);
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
				`ST6 a login without ALTER refuses to start on an older table with the server's error (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await olderTables(db);
					const user = `sqlrev_noalter_${process.pid}_${serial}`;
					// For the host the server sees for this client: see sql-session-lease-fixture.ts.
					const [seen] = (await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{
						host: string;
					}>;
					const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
					const secret = Bun.randomUUIDv7();
					// Every table the store opens, the receipt table `<table>_reqs` included (r6 section 2; decision U5, r6
					// section 13, 21:42Z): the one right this login lacks is ALTER.
					const tables = ["", "_parts", "_blobs", "_refs", "_ids", "_reqs"].map(suffix => `${db.table}${suffix}`);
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
				`ST6 createTable: false refuses an older table naming the DDL, and works after the external ALTER (${arm})`,
				async () => {
					await using db = await openLeaseDb(backend.adapter, backend.url ?? "");
					await olderTables(db);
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
// Mixed builds: an older build's equal-length rewrite after a read of this build is not detected on MySQL and SQLite
// (an older build sets no write_id); on PostgreSQL the server moves xmin for every writer, so it is.
// ---------------------------------------------------------------------------------------------------------------

for (const backend of LEASE_BACKENDS) {
	for (const claims of CLAIMS) {
		const arm = `${backend.adapter}, claims ${claims ? "on" : "off"}`;
		describe.skipIf(!backend.url)(`mixed builds (${arm})`, () => {
			it(
				`mixed builds: an older build's equal-length rewrite after a read; the tagged write ${backend.adapter === "postgres" ? "is refused" : "lands"} (${arm})`,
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
