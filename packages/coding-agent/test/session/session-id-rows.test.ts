/**
 * The id rows of SQL and Redis session storage: SQL's `<table>_ids` (`path`,
 * `session_id`) with its index `<table>_sid`, Redis's hash `<prefix>ids`, its
 * sets `<prefix>id:<id>` and its id order `<prefix>id:`. Each holds one row per
 * stored file whose session header (past a title slot) names an id, holding
 * that id in lower case, kept in step by every write that sets a file's bytes
 * from offset 0, every move and every delete, and read by `findPathsById` and
 * `findPathsByIdPrefix`. SQLite always; PostgreSQL, MySQL and Redis when
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name throwaway ones. The case of a PostgreSQL login that
 * may not make the id table needs `OMP_TEST_SQL_POSTGRES_ADMIN_URL` too, a
 * login of the same database that may make roles.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SessionStorageIndexEntry } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const POSTGRES_ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

const ID_A = "01a1f600-0000-7000-8000-00000000000a";
const ID_B = "01a1f600-0000-7000-8000-00000000000b";
const ID_C = "02000000-0000-7000-8000-00000000000c";
const ID_F = "ffffffff-ffff-7fff-bfff-fffffffffff0";
const ID_G = "01a1f700-0000-7000-8000-00000000000d";
const ID_S = "01a1f600-0000-7000-8000-00000000005a";
const ID_T = "01a1f69a-0000-7000-8000-000000000007";
const SUB = "01a1f601-0000-7000-8000-0000000000c1";
const SUB2 = "01a1f601-0000-7000-8000-0000000000c2";
const SUB3 = "01a1f601-0000-7000-8000-0000000000c3";

const DIR = "/sessions/--project--";
/** Session `id`'s file in {@link DIR}, written at `ms` past the minute. */
const sessionPath = (ms: number, id: string): string =>
	`${DIR}/2026-12-05T00-00-00-${String(ms).padStart(3, "0")}Z_${id}.jsonl`;
const A = sessionPath(1, ID_A);
const STEM_A = A.slice(0, -".jsonl".length);
const SUBAGENT = `${STEM_A}/Worker.jsonl`;
const HELPER = `${STEM_A}/Helper.jsonl`;
const DRAFT = `${STEM_A}/draft.txt`;
const B = sessionPath(2, ID_B);
const T = sessionPath(3, ID_T);
const F = sessionPath(4, ID_F);
const CURRENT = `${DIR}/current.jsonl`;

/** A session header naming `id`, as its line. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/project" })}\n`;
}

/** A user turn, as its line. */
function turn(text: string): string {
	const timestamp = "2026-12-05T00:00:01.000Z";
	return `${JSON.stringify({ type: "message", id: text.slice(0, 8), parentId: null, timestamp, message: { role: "user", content: text, timestamp: 1 } })}\n`;
}

/** A session of `id` whose first line is the title slot. */
function titled(id: string, text: string): string {
	return `${serializeTitleSlot({ title: "Titled", source: "user", updatedAt: "2026-12-05T00:00:02.000Z" })}${header(id)}${turn(text)}`;
}

/**
 * The id the header of `text` names, in lower case, read without the store's
 * code: the first line, or the second when the first is a title slot, parsed
 * as a session header.
 */
function headerId(text: string): string | undefined {
	const lines = text.split("\n");
	const parsed = (line: string | undefined): unknown => {
		try {
			return JSON.parse(line ?? "");
		} catch {
			return undefined;
		}
	};
	const first = parsed(lines[0]);
	const at = first && typeof first === "object" && "type" in first && first.type === "title" ? 1 : 0;
	if (lines.length <= at + 1) return undefined;
	const entry = parsed(lines[at]);
	if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "session") return undefined;
	return "id" in entry && typeof entry.id === "string" && entry.id ? entry.id.toLowerCase() : undefined;
}

type Row = readonly [path: string, id: string];

const byPath = (a: Row, b: Row): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** One store on a backend, and the id rows as the backend holds them. */
interface Harness extends AsyncDisposable {
	readonly storage: SqlSessionStorage | RedisSessionStorage;
	/** Every id row, by path. On Redis also checks that the sets and the id order agree with the hash. */
	rows(): Promise<Row[]>;
	/** Another store on the same backend, as another process opens one, that claims no session. */
	another(): Promise<SqlSessionStorage | RedisSessionStorage>;
}

/** The rows the store's files call for: one per stored file whose header names an id, read from each file. */
async function rowsOfFiles(storage: SessionStorage): Promise<Row[]> {
	await storage.refresh?.();
	const rows: Row[] = [];
	for (const path of storage.listAllSync?.() ?? []) {
		const id = headerId(await storage.readText(path));
		if (id !== undefined) rows.push([path, id]);
	}
	return rows.sort(byPath);
}

/** The id rows after the store's writes landed: those `expected` names, and those the files call for. */
async function expectRows(harness: Harness, expected: Row[]): Promise<void> {
	await harness.storage.drain();
	const rows = await harness.rows();
	expect(rows).toEqual([...expected].sort(byPath));
	expect(rows).toEqual(await rowsOfFiles(harness.storage));
}

/** A SQL store on its own tables of `adapter`'s database, and their id rows; the fixture drops the tables. */
async function sqlHarness(adapter: SqlSessionStorageAdapter, url: string): Promise<Harness> {
	const db = await openLeaseDb(adapter, url);
	const storage = await db.open();
	return {
		storage,
		async rows() {
			const rows = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
			return rows.map((row): Row => [String(row.path), String(row.session_id)]).sort(byPath);
		},
		another: () => db.open({ claims: false }),
		[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
	};
}

/**
 * A Redis store under a key prefix of its own, and its id rows; `seed` writes keys under the prefix before the
 * store opens, as an older build or another client did.
 */
async function redisHarness(
	url: string,
	seed?: (client: RedisClient, prefix: string) => Promise<void>,
): Promise<Harness & { client: RedisClient; prefix: string }> {
	const prefix = `omp-test:id-rows:${crypto.randomUUID()}:`;
	const client = new RedisClient(url);
	await seed?.(client, prefix);
	const storage = await RedisSessionStorage.create({ client, prefix });
	const order = `${prefix}id:`;
	return {
		client,
		prefix,
		storage,
		another: () => RedisSessionStorage.create({ client, prefix }),
		async rows() {
			const rows = Object.entries(await client.hgetall(`${prefix}ids`))
				.map(([path, id]): Row => [path, id])
				.sort(byPath);
			const paths = new Map<string, string[]>();
			for (const [path, id] of rows) paths.set(id, [...(paths.get(id) ?? []), path]);
			const ids = [...paths.keys()].sort();
			// The id order holds each id that has a path, and no set is left without one.
			expect((await client.send("ZRANGE", [order, "0", "-1"])) as string[]).toEqual(ids);
			expect(((await client.send("KEYS", [`${order}*`])) as string[]).sort()).toEqual(
				ids.length === 0 ? [] : [order, ...ids.map(id => `${order}${id}`)].sort(),
			);
			for (const [id, members] of paths) {
				expect(((await client.send("SMEMBERS", [`${order}${id}`])) as string[]).sort()).toEqual(members.sort());
			}
			return rows;
		},
		async [Symbol.asyncDispose]() {
			try {
				await storage.drain();
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		},
	};
}

const BACKENDS: ReadonlyArray<{ name: string; url: string | undefined; open: (url: string) => Promise<Harness> }> = [
	{ name: "sqlite", url: "sqlite", open: url => sqlHarness("sqlite", url) },
	{ name: "postgres", url: POSTGRES_URL, open: url => sqlHarness("postgres", url) },
	{ name: "mysql", url: MYSQL_URL, open: url => sqlHarness("mysql", url) },
	{ name: "redis", url: REDIS_URL, open: url => redisHarness(url) },
];

/** `storage`'s index entry of each of `paths`, as an id read gives it, by path. */
function entriesOf(storage: SessionStorage, paths: readonly string[]): SessionStorageIndexEntry[] {
	return [...paths].sort().map(path => {
		const { size, mtimeMs } = storage.statSync(path);
		return { path, size, mtimeMs };
	});
}

/** An id read's answer, by path. */
function sorted(entries: SessionStorageIndexEntry[] | undefined): SessionStorageIndexEntry[] | undefined {
	return entries && [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A client from {@link failing}, the statements it sent, and the failure to arm for its next matching statement. */
interface FailingClient {
	readonly client: SqlSessionStorageClient;
	readonly sent: string[];
	arm(match: RegExp, error: Error): void;
}

/**
 * `client`, recording each statement it sends in `sent`, in a transaction or
 * not; the next statement that matches what `arm` was given fails with its
 * error, so a write fails there and its transaction rolls back.
 */
function failing(client: SqlSessionStorageClient): FailingClient {
	const sent: string[] = [];
	let armed: { match: RegExp; error: Error } | undefined;
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			sent.push(query);
			if (armed?.match.test(query)) {
				const { error } = armed;
				armed = undefined;
				return Promise.reject(error);
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		sent,
		arm(match, error) {
			armed = { match, error };
		},
		client: {
			options: client.options,
			unsafe: (query, values) => exec(client).unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(exec(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, exec),
		},
	};
}

describe("session id rows", () => {
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@omp-id-rows-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`keeps one row per stored file whose header names an id, through creates, rewrites, truncates, moves and deletes, and reads them on ${backend.name}`,
			async () => {
				await using harness = await backend.open(backend.url ?? "");
				const { storage } = harness;

				// Creates: a full write, a guarded create with a title slot, a write whose header names its id in
				// upper case, a subagent's appends one line at a time and a batch, a streamed write of a
				// current.jsonl that copies a session, and a file that names no id.
				await storage.writeText(A, `${header(ID_A)}${turn("first turn of a")}`);
				await storage.writeTextAtomic(T, titled(ID_T, "a titled session"), { expectedSize: null });
				storage.writeTextSync(B, `${header(ID_B.toUpperCase())}${turn("upper-case id")}`);
				await storage.writeText(F, `${header(ID_F)}${turn("all f")}`);
				const worker = storage.openWriter(SUBAGENT);
				await worker.append(header(SUB));
				await worker.append(turn("a subagent turn"));
				await worker.close();
				const helper = storage.openWriter(HELPER);
				await Promise.all([helper.append(header(SUB2)), helper.append(turn("a batch"))]);
				await helper.close();
				await storage.writeLinesAtomic?.(CURRENT, [header(ID_A), turn("a copy in current.jsonl")], {
					expectedSize: null,
				});
				await storage.writeText(DRAFT, "an unsent draft\n");
				await expectRows(harness, [
					[A, ID_A],
					[B, ID_B],
					[CURRENT, ID_A],
					[F, ID_F],
					[HELPER, SUB2],
					[SUBAGENT, SUB],
					[T, ID_T],
				]);

				// The whole-id read: every file whose row names the id, in any case of it, with its size and time.
				expect(sorted(await storage.findPathsById(ID_A))).toEqual(entriesOf(storage, [A, CURRENT]));
				expect(sorted(await storage.findPathsById(ID_A.toUpperCase()))).toEqual(entriesOf(storage, [A, CURRENT]));
				expect(sorted(await storage.findPathsById(ID_B))).toEqual(entriesOf(storage, [B]));
				expect(await storage.findPathsById("01a1f600-0000-7000-8000-000000000000")).toEqual([]);
				// The prefix read, from one character to a whole id, a prefix ending at a hyphen, one whose range
				// ends past a 9, and one of f's alone, whose range has no end.
				const prefixed: Array<[string, string[]]> = [
					["0", [A, B, CURRENT, HELPER, SUBAGENT, T]],
					["01a1f6", [A, B, CURRENT, HELPER, SUBAGENT, T]],
					["01a1f69", [T]],
					["01a1f60", [A, B, CURRENT, HELPER, SUBAGENT]],
					["01a1f600-", [A, B, CURRENT]],
					["01a1f601-0000-7000-8000-0000000000c", [HELPER, SUBAGENT]],
					[ID_A, [A, CURRENT]],
					["ffff", [F]],
					["fffffffe", []],
				];
				for (const [prefix, paths] of prefixed) {
					expect({ prefix, found: sorted(await storage.findPathsByIdPrefix(prefix)) }).toEqual({
						prefix,
						found: entriesOf(storage, paths),
					});
				}
				// Any other key is no prefix of a lower-case canonical id.
				for (const key of ["", "01A1F6", "01a1f6000", "xyz", "01a1f600-00000", `${ID_A}0`, " 01a1"]) {
					expect({ key, found: await storage.findPathsByIdPrefix(key) }).toEqual({ key, found: undefined });
				}

				// Full rewrites: the same id leaves the row, another id replaces it, a header that names no id
				// takes it away, and a streamed rewrite of a titled session keeps it.
				await storage.writeTextAtomic(A, `${header(ID_A)}${turn("first turn of a")}${turn("second turn")}`, {
					expectedSize: storage.statSync(A).size,
				});
				await storage.writeLinesAtomic?.(CURRENT, [header(ID_C), turn("current.jsonl holds c now")], {
					expectedSize: storage.statSync(CURRENT).size,
				});
				await storage.writeText(B, `${JSON.stringify({ type: "note", text: "no session here" })}\n`);
				await storage.writeLinesAtomic?.(
					T,
					titled(ID_T, "rewritten")
						.split(/(?<=\n)/)
						.concat(turn("more")),
					{ expectedSize: storage.statSync(T).size },
				);
				await expectRows(harness, [
					[A, ID_A],
					[CURRENT, ID_C],
					[F, ID_F],
					[HELPER, SUB2],
					[SUBAGENT, SUB],
					[T, ID_T],
				]);

				// A truncate takes the row away; the line that lands at offset 0 next names it again.
				const truncating = storage.openWriter(SUBAGENT, { flags: "w" });
				await truncating.flush();
				await expectRows(harness, [
					[A, ID_A],
					[CURRENT, ID_C],
					[F, ID_F],
					[HELPER, SUB2],
					[T, ID_T],
				]);
				await truncating.append(`${header(SUB3)}${turn("after the truncate")}`);
				await truncating.close();
				await expectRows(harness, [
					[A, ID_A],
					[CURRENT, ID_C],
					[F, ID_F],
					[HELPER, SUB2],
					[SUBAGENT, SUB3],
					[T, ID_T],
				]);

				// Moves: the row moves with its file; a replacing move takes the destination's row away first,
				// also when the source has none.
				const A2 = sessionPath(5, ID_A);
				const HELPER2 = `${STEM_A}/Helper2.jsonl`;
				const G = sessionPath(6, ID_G);
				await storage.rename(A, A2);
				await storage.rename(CURRENT, T);
				await storage.renameNoReplace?.(HELPER, HELPER2);
				await storage.writeText(G, `${header(ID_G)}${turn("g")}`);
				await storage.rename(B, G);
				await expectRows(harness, [
					[A2, ID_A],
					[F, ID_F],
					[HELPER2, SUB2],
					[SUBAGENT, SUB3],
					[T, ID_C],
				]);
				expect(sorted(await storage.findPathsById(ID_C))).toEqual(entriesOf(storage, [T]));
				expect(await storage.findPathsById(ID_T)).toEqual([]);

				// Deletes: one path, and a session with its artifacts directory, its subagents' rows included.
				const S = sessionPath(7, ID_S);
				const stemS = S.slice(0, -".jsonl".length);
				await storage.writeText(S, `${header(ID_S)}${turn("s")}`);
				await storage.writeText(`${stemS}/One.jsonl`, `${header(SUB)}${turn("one")}`);
				await storage.writeText(`${stemS}/nested/Two.jsonl`, titled(SUB2, "two"));
				await storage.writeText(`${stemS}/draft.txt`, "draft\n");
				await expectRows(harness, [
					[A2, ID_A],
					[F, ID_F],
					[HELPER2, SUB2],
					[S, ID_S],
					[`${stemS}/One.jsonl`, SUB],
					[`${stemS}/nested/Two.jsonl`, SUB2],
					[SUBAGENT, SUB3],
					[T, ID_C],
				]);
				await storage.unlink(A2);
				await storage.deleteSessionWithArtifacts(S);
				await expectRows(harness, [
					[F, ID_F],
					[HELPER2, SUB2],
					[SUBAGENT, SUB3],
					[T, ID_C],
				]);
				expect(sorted(await storage.findPathsByIdPrefix("01a1f601"))).toEqual(
					entriesOf(storage, [HELPER2, SUBAGENT]),
				);

				// What is left goes, and no row is left behind.
				for (const path of [F, T, DRAFT, SUBAGENT, HELPER2]) await storage.unlink(path);
				await expectRows(harness, []);
			},
			60_000,
		);
	}

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`writes the row of an append that lands at offset 0 after another store emptied the file, on ${backend.name}`,
			async () => {
				await using harness = await backend.open(backend.url ?? "");
				const file = sessionPath(1, ID_A);
				await harness.storage.writeText(file, `${header(ID_A)}${turn("before the truncate")}`);
				await expectRows(harness, [[file, ID_A]]);
				// Another store, which claims nothing, loads the file as it is now.
				const other = await harness.another();
				expect(other.statSync(file).size).toBeGreaterThan(0);
				// This store empties the file; the other, which still counts the old bytes, appends a header there.
				const truncating = harness.storage.openWriter(file, { flags: "w" });
				await truncating.flush();
				await truncating.close();
				await expectRows(harness, []);
				const appending = other.openWriter(file);
				await appending.append(`${header(ID_B)}${turn("after the truncate")}`);
				await appending.close();
				await other.drain();
				await expectRows(harness, [[file, ID_B]]);
			},
			60_000,
		);
	}

	for (const backend of BACKENDS.filter(({ name }) => name !== "redis")) {
		it.skipIf(!backend.url)(
			`makes the id table without a foreign key or a trigger, with its key and its session_id index, and a write that rolls back leaves no row, on ${backend.name}`,
			async () => {
				await using db = await openLeaseDb(backend.name as SqlSessionStorageAdapter, backend.url ?? "");
				const ids = `${db.table}_ids`;
				let wrapper: FailingClient | undefined;
				const storage = await db.open({
					wrap: client => {
						wrapper = failing(client);
						return wrapper.client;
					},
				});
				const shape = {
					postgres: {
						keys:
							"SELECT a.attname::text AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid " +
							"AND a.attnum = ANY (i.indkey) WHERE i.indrelid = to_regclass(@1) AND i.indisprimary",
						columns:
							"SELECT attname::text AS name, format_type(atttypid, atttypmod) AS type, attnotnull AS not_null " +
							"FROM pg_attribute WHERE attrelid = to_regclass(@1) AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
						index:
							"SELECT c.relname::text AS name, a.attname::text AS column FROM pg_index i " +
							"JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_attribute a ON a.attrelid = i.indrelid " +
							"AND a.attnum = i.indkey[0] WHERE i.indrelid = to_regclass(@1) AND NOT i.indisprimary",
						foreign:
							"SELECT conname::text AS name FROM pg_constraint WHERE contype = 'f' " +
							"AND (conrelid = to_regclass(@1) OR confrelid = to_regclass(@1) OR confrelid = to_regclass(@2))",
						triggers:
							"SELECT tgname::text AS name FROM pg_trigger WHERE tgrelid = to_regclass(@1) AND NOT tgisinternal",
					},
					mysql: {
						keys:
							"SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() " +
							"AND TABLE_NAME = @1 AND CONSTRAINT_NAME = 'PRIMARY'",
						columns:
							"SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE = 'NO' AS not_null " +
							"FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = @1 " +
							"ORDER BY ORDINAL_POSITION",
						index:
							"SELECT INDEX_NAME AS name, COLUMN_NAME AS `column` FROM information_schema.STATISTICS " +
							"WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = @1 AND INDEX_NAME <> 'PRIMARY' AND SEQ_IN_INDEX = 1",
						foreign:
							"SELECT CONSTRAINT_NAME AS name FROM information_schema.REFERENTIAL_CONSTRAINTS " +
							"WHERE CONSTRAINT_SCHEMA = DATABASE() AND (@1 IN (TABLE_NAME, REFERENCED_TABLE_NAME) " +
							"OR REFERENCED_TABLE_NAME = @2)",
						triggers:
							"SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS " +
							"WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = @1",
					},
					sqlite: {
						keys: "SELECT name FROM pragma_table_info(@1) WHERE pk > 0",
						columns: 'SELECT name, type, "notnull" AS not_null FROM pragma_table_info(@1) ORDER BY cid',
						index:
							"SELECT l.name AS name, c.name AS column FROM pragma_index_list(@1) AS l, pragma_index_info(l.name) AS c " +
							"WHERE l.origin = 'c' AND c.seqno = 0",
						foreign:
							"SELECT m.name AS name FROM sqlite_master AS m, pragma_foreign_key_list(m.name) AS f " +
							"WHERE m.type = 'table' AND (m.name = @1 OR f.\"table\" = @2)",
						triggers: "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = @1",
					},
				}[db.adapter];
				const read = async (query: string, ...values: unknown[]) =>
					(await db.sql(query, values)).map(row =>
						Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)])),
					);
				const notNull = { postgres: "true", mysql: "1", sqlite: "1" }[db.adapter];
				expect({
					keys: await read(shape.keys, ids),
					columns: (await read(shape.columns, ids)).map(({ name, type, not_null }) => ({
						name,
						type: type?.toLowerCase(),
						not_null: name === "session_id" ? not_null === notNull : undefined,
					})),
					index: await read(shape.index, ids),
					foreign: await read(shape.foreign, ids, db.table),
					triggers: await read(shape.triggers, ids),
				}).toEqual({
					keys: [{ name: "path" }],
					columns: [
						{ name: "path", type: db.adapter === "mysql" ? "varchar(512)" : "text", not_null: undefined },
						{ name: "session_id", type: db.adapter === "mysql" ? "varchar(255)" : "text", not_null: true },
					],
					index: [{ name: `${db.table}_sid`, column: "session_id" }],
					foreign: [],
					triggers: [],
				});

				const file = sessionPath(1, ID_A);
				const rows = async () => (await db.sql(`SELECT path, session_id FROM ${ids}`)).map(row => String(row.path));
				// Each write takes its session row first, then its id row, and only then the blob or reference
				// rows (docs/session.md, "Races"): its first statement on each table comes in that order.
				const firstOf = (sent: readonly string[], table: string): number =>
					sent.findIndex(query => new RegExp(`\\b${table}\\b`).test(query));
				const order: Record<string, number[]> = {};
				for (const [step, write] of [
					["create", () => storage.writeText(file, `${header(ID_A)}${turn("created")}`)],
					["rewrite", () => storage.writeText(file, `${header(ID_A)}${turn("rewritten")}`)],
					["move", () => storage.rename(file, sessionPath(2, ID_A))],
					["delete", () => storage.unlink(sessionPath(2, ID_A))],
				] as const) {
					const sent = wrapper?.sent ?? [];
					sent.length = 0;
					await write();
					await storage.drain();
					order[step] = [firstOf(sent, db.table), firstOf(sent, ids), firstOf(sent, `${db.table}_refs`)];
				}
				for (const [step, [session = -1, idRow = -1, refs = -1]] of Object.entries(order)) {
					expect({ step, ordered: session >= 0 && session < idRow && idRow < refs }).toEqual({
						step,
						ordered: true,
					});
				}
				expect(await rows()).toEqual([]);
				// A full write whose transaction fails after its id row: neither the session nor its row is there.
				wrapper?.arm(/_refs WHERE path IN \(/, new Error("the write fails after its id row"));
				await expect(storage.writeText(file, `${header(ID_A)}${turn("rolled back")}`)).rejects.toThrow(
					"the write fails after its id row",
				);
				await storage.drain().catch(() => undefined);
				expect({ row: await db.row(file), ids: await rows() }).toEqual({ row: undefined, ids: [] });
				// A move whose transaction fails after it moved the id row leaves the row at its source.
				await storage.writeText(file, `${header(ID_A)}${turn("kept")}`);
				await storage.drain();
				const moved = sessionPath(2, ID_A);
				wrapper?.arm(/_refs WHERE path IN \(/, new Error("the move fails after its id row"));
				await expect(storage.rename(file, moved)).rejects.toThrow("the move fails after its id row");
				expect(await rows()).toEqual([file]);
				// A delete whose transaction fails after its id row's delete leaves the row.
				wrapper?.arm(/_refs WHERE path IN \(/, new Error("the delete fails after its id row"));
				await expect(storage.unlink(file)).rejects.toThrow("the delete fails after its id row");
				expect(await rows()).toEqual([file]);
				await storage.unlink(file);
				expect(await rows()).toEqual([]);
			},
			60_000,
		);

		it.skipIf(!backend.url)(
			`opens without an id table it may not make, writing no row and answering no id read, and refuses an id table of the wrong shape, on ${backend.name}`,
			async () => {
				await using db = await openLeaseDb(backend.name as SqlSessionStorageAdapter, backend.url ?? "");
				const ids = `${db.table}_ids`;
				// The tables as a store makes them, then the id table dropped: a database an older migration made.
				await (await db.open({ claims: false })).drain();
				await db.sql(`DROP TABLE ${ids}`);
				const tablePresent = async (): Promise<boolean> =>
					(
						await db.sql(
							{
								postgres: "SELECT to_regclass(@1) IS NOT NULL AS present",
								mysql:
									"SELECT COUNT(*) > 0 AS present FROM information_schema.TABLES " +
									"WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = @1",
								sqlite: "SELECT COUNT(*) > 0 AS present FROM sqlite_master WHERE type = 'table' AND name = @1",
							}[db.adapter],
							[ids],
						)
					).some(row => row.present === true || Number(row.present) === 1);

				// A store that makes no tables finds none, opens, and runs without it.
				const storage = await db.open({ createTable: false });
				const file = sessionPath(1, ID_A);
				await storage.writeText(file, `${header(ID_A)}${turn("no id table")}`);
				const writer = storage.openWriter(`${file.slice(0, -".jsonl".length)}/Worker.jsonl`);
				await writer.append(header(SUB));
				await writer.close();
				await storage.rename(file, sessionPath(2, ID_A));
				await storage.drain();
				expect({
					byId: await storage.findPathsById(ID_A),
					byPrefix: await storage.findPathsByIdPrefix("01a1"),
					text: await storage.readText(sessionPath(2, ID_A)),
					table: await tablePresent(),
				}).toEqual({
					byId: undefined,
					byPrefix: undefined,
					text: `${header(ID_A)}${turn("no id table")}`,
					table: false,
				});
				await storage.unlink(sessionPath(2, ID_A));
				await storage.drain();
				expect(await tablePresent()).toBe(false);

				// A store that makes no tables refuses an id table without its session_id index.
				await db.sql(
					db.adapter === "mysql"
						? `CREATE TABLE ${ids} (path VARCHAR(512) NOT NULL PRIMARY KEY, session_id VARCHAR(255) NOT NULL) ` +
								"ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
						: `CREATE TABLE ${ids} (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)`,
				);
				await expect(db.open({ createTable: false })).rejects.toThrow(
					new RegExp(`${ids}\\S* has no index on column session_id`),
				);
				// With its index, the store opens on it and keeps its rows.
				await db.sql(`CREATE INDEX ${db.table}_sid ON ${ids} (session_id)`);
				const keeping = await db.open({ createTable: false });
				await keeping.writeText(file, `${header(ID_A)}${turn("with the id table")}`);
				await keeping.drain();
				expect(await keeping.findPathsById(ID_A)).toEqual([{ path: file, ...pick(keeping.statSync(file)) }]);
			},
			60_000,
		);
	}

	it.skipIf(!POSTGRES_URL || !POSTGRES_ADMIN_URL)(
		"opens without the id table as a PostgreSQL login that may not make it, sending no statement it would refuse",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const ids = `${db.table}_ids`;
			await (await db.open({ claims: false })).drain();
			await db.sql(`DROP TABLE ${ids}`);
			const admin = new SQL(POSTGRES_ADMIN_URL ?? "");
			const role = `id_rows_agent_${process.pid}`;
			const tables = [db.table, `${db.table}_parts`, `${db.table}_blobs`, `${db.table}_refs`, db.leaseTable];
			await admin.unsafe(`CREATE ROLE ${role} LOGIN`);
			const url = new URL(db.dsn);
			url.username = role;
			const client = new SQL(url.toString());
			const sent: string[] = [];
			try {
				await admin.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables.join(", ")} TO ${role}`);
				expect(
					(await admin.unsafe(`SELECT has_schema_privilege('${role}', 'public', 'CREATE') AS can`)) as unknown[],
				).toEqual([{ can: false }]);
				const recording: SqlSessionStorageClient = {
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(callback),
					...reserveWrapped(client, connection => ({
						unsafe(query, values) {
							sent.push(query);
							return connection.unsafe(query, values);
						},
					})),
				};
				const storage = await SqlSessionStorage.create({
					client: recording,
					table: db.table,
					leaseTable: db.leaseTable,
				});
				const file = sessionPath(1, ID_A);
				await storage.writeText(file, `${header(ID_A)}${turn("a login without CREATE")}`);
				await storage.drain();
				expect({
					byId: await storage.findPathsById(ID_A),
					made: sent.filter(query => query.includes(ids) && query.startsWith("CREATE ")),
					table: (await db.sql("SELECT to_regclass(@1) IS NOT NULL AS present", [ids]))[0],
					text: await storage.readText(file),
				}).toEqual({
					byId: undefined,
					made: [],
					table: { present: false },
					text: `${header(ID_A)}${turn("a login without CREATE")}`,
				});
			} finally {
				await client.end();
				await admin.unsafe(`DROP OWNED BY ${role}`);
				await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
				await admin.end();
			}
		},
		60_000,
	);

	it.skipIf(!MYSQL_URL)(
		"opens without the id table as a MySQL user that may not make it",
		async () => {
			await using db = await openLeaseDb("mysql", MYSQL_URL ?? "");
			const ids = `${db.table}_ids`;
			await (await db.open({ claims: false })).drain();
			await db.sql(`DROP TABLE ${ids}`);
			const user = `id_rows_agent_${process.pid}`;
			// For the host the server sees for this client: see sql-session-lease-fixture.ts.
			const [seen] = (await db.sql("SELECT SUBSTRING_INDEX(USER(), '@', -1) AS host")) as Array<{ host: string }>;
			const account = `'${user}'@'${String(seen?.host).replaceAll("'", "''")}'`;
			const secret = Bun.randomUUIDv7();
			const tables = [db.table, `${db.table}_parts`, `${db.table}_blobs`, `${db.table}_refs`, db.leaseTable];
			await db.sql(`CREATE USER ${account} IDENTIFIED BY '${secret}'`);
			const url = new URL(db.dsn);
			url.username = user;
			url.password = secret;
			const client = new SQL(url.toString());
			try {
				for (const table of tables)
					await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE ON ${table} TO ${account}`);
				const storage = await SqlSessionStorage.create({ client, table: db.table, leaseTable: db.leaseTable });
				const file = sessionPath(1, ID_A);
				await storage.writeText(file, `${header(ID_A)}${turn("a user without CREATE on the id table")}`);
				await storage.drain();
				expect({
					byId: await storage.findPathsById(ID_A),
					byPrefix: await storage.findPathsByIdPrefix("01a1"),
					tables: await db.sql(
						"SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = @1",
						[ids],
					),
				}).toEqual({ byId: undefined, byPrefix: undefined, tables: [] });
			} finally {
				await client.end();
				await db.sql(`DROP USER IF EXISTS ${account}`);
			}
		},
		60_000,
	);

	it.skipIf(!REDIS_URL)(
		"a Redis write that fails before its first write leaves no id row",
		async () => {
			await using harness = await redisHarness(REDIS_URL ?? "");
			const { storage, client, prefix } = harness;
			// The set of the id the write would add the path to holds another type: the script fails at its read.
			await client.set(`${prefix}id:${ID_A}`, "not a set");
			const file = sessionPath(1, ID_A);
			await expect(storage.writeText(file, `${header(ID_A)}${turn("fails")}`)).rejects.toThrow(/WRONGTYPE/);
			await storage.drain().catch(() => undefined);
			expect({
				file: await client.exists(`${prefix}file:${file}`),
				row: await client.hget(`${prefix}ids`, file),
			}).toEqual({ file: false, row: null });
			await client.del(`${prefix}id:${ID_A}`);
			await storage.writeText(file, `${header(ID_A)}${turn("lands")}`);
			await storage.drain();
			expect(await harness.rows()).toEqual([[file, ID_A]]);
			await storage.unlink(file);
			expect(await harness.rows()).toEqual([]);
		},
		60_000,
	);

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`gives the row to the append that completes the header line, wherever it starts, on ${backend.name}`,
			async () => {
				await using harness = await backend.open(backend.url ?? "");
				const { storage } = harness;
				const slot = serializeTitleSlot({ title: "Slot", source: "user", updatedAt: "2026-12-05T00:00:03.000Z" });
				// A title slot appended alone, then the header: the second append, at byte 256, completes it.
				const slotFirst = sessionPath(1, ID_A);
				const first = storage.openWriter(slotFirst);
				await first.append(slot);
				await expectRows(harness, []);
				await first.append(`${header(ID_A)}${turn("after the slot")}`);
				await first.close();
				await expectRows(harness, [[slotFirst, ID_A]]);
				// A header line cut across three appends after the slot: the piece that holds its newline names the row.
				const cut = sessionPath(2, ID_B);
				const line = header(ID_B.toUpperCase());
				const pieces = storage.openWriter(cut);
				await pieces.append(slot);
				await pieces.append(line.slice(0, 20));
				await pieces.append(line.slice(20, 45));
				await expectRows(harness, [[slotFirst, ID_A]]);
				await pieces.append(`${line.slice(45)}${turn("after the cut header")}`);
				// Later appends change nothing, an entry that names a session included.
				await pieces.append(header(ID_C));
				await pieces.close();
				await expectRows(harness, [
					[cut, ID_B],
					[slotFirst, ID_A],
				]);
				// The header's pieces queued together after the slot: on SQL storage one batch, from byte 256.
				const batched = sessionPath(3, ID_C);
				const batch = storage.openWriter(batched);
				await batch.append(slot);
				const header3 = header(ID_C);
				await Promise.all([batch.append(header3.slice(0, 30)), batch.append(header3.slice(30))]);
				await batch.close();
				// A header that completes naming no session: no row.
				const noSession = sessionPath(4, ID_F);
				const none = storage.openWriter(noSession);
				await none.append(slot);
				await none.append(`${JSON.stringify({ type: "note", id: ID_F })}\n`);
				await none.close();
				await expectRows(harness, [
					[batched, ID_C],
					[cut, ID_B],
					[slotFirst, ID_A],
				]);
			},
			60_000,
		);
	}

	for (const backend of BACKENDS.filter(({ name }) => name !== "redis")) {
		it.skipIf(!backend.url)(
			`deletes every id row under a deleted session's directory, those whose file is gone too, on ${backend.name}`,
			async () => {
				await using db = await openLeaseDb(backend.name as SqlSessionStorageAdapter, backend.url ?? "");
				const ids = `${db.table}_ids`;
				const session = sessionPath(1, ID_S);
				const stem = session.slice(0, -".jsonl".length);
				const neighbours = [
					`${stem} x/Kept.jsonl`,
					`${stem}0/Kept.jsonl`,
					`${stem}-a/Kept.jsonl`,
					`${stem}.jsonl.bak`,
				];
				// In code-point order, whatever the column's collation.
				const rows = async () => (await db.sql(`SELECT path FROM ${ids}`)).map(row => String(row.path)).sort();
				// The id rows of files whose session rows are gone (deleted by a build that kept no id rows), under the
				// session's directory and beside it.
				const orphans = async () => {
					for (const path of [`${stem}/Gone.jsonl`, `${stem}/deep/Gone.jsonl`, ...neighbours]) {
						await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [path, SUB]);
					}
				};
				const deleteWithArtifacts = async (storage: SqlSessionStorage) => {
					await storage.writeText(session, `${header(ID_S)}${turn("s")}`);
					await storage.writeText(`${stem}/One.jsonl`, `${header(SUB2)}${turn("one")}`);
					await storage.drain();
					await orphans();
					await storage.deleteSessionWithArtifacts(session);
					await storage.drain();
					expect(await rows()).toEqual([...neighbours].sort());
					for (const path of neighbours) await db.sql(`DELETE FROM ${ids} WHERE path = @1`, [path]);
				};
				await deleteWithArtifacts(await db.open());
				// PostgreSQL deletes them by a key range only where the id table's path collation keeps one (the
				// scratch database's en_US.UTF-8 does not, so the delete above compared the prefix alone).
				if (db.adapter === "postgres") {
					await db.sql(`ALTER TABLE ${ids} ALTER COLUMN path TYPE text COLLATE "C"`);
					await deleteWithArtifacts(await db.open());
				}
			},
			60_000,
		);
	}

	it.skipIf(!REDIS_URL)(
		"Redis scripts refuse before they change anything: a hash of another type, and a write or delete the user may not run",
		async () => {
			await using harness = await redisHarness(REDIS_URL ?? "");
			const { storage, client, prefix } = harness;
			const file = sessionPath(1, ID_A);
			const stored = () => client.exists(`${prefix}file:${file}`);
			// The meta hash holds a string: the first append fails at its read of it, before its APPEND.
			await client.set(`${prefix}meta`, "not a hash");
			const writer = storage.openWriter(file);
			await expect(writer.append(header(ID_A))).rejects.toThrow(/WRONGTYPE/);
			await writer.close().catch(() => undefined);
			await storage.drain().catch(() => undefined);
			expect({ stored: await stored(), rows: await harness.rows() }).toEqual({ stored: false, rows: [] });
			await client.del(`${prefix}meta`);
			await storage.writeText(file, `${header(ID_A)}${turn("kept")}`);
			await storage.drain();
			// A user that may not run SADD or HDEL: a write that would add the row, and a delete that would drop the
			// file's metadata, are refused whole.
			const user = `id_rows_${crypto.randomUUID().replaceAll("-", "")}`;
			const secret = Bun.randomUUIDv7();
			await client.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", "-sadd", "-hdel"]);
			const url = new URL(REDIS_URL ?? "");
			url.username = user;
			url.password = secret;
			const limited = new RedisClient(url.toString());
			try {
				const refused = await RedisSessionStorage.create({ client: limited, prefix });
				const other = sessionPath(2, ID_B);
				await expect(refused.writeText(other, header(ID_B))).rejects.toThrow(/NOPERM/);
				await expect(refused.unlink(file)).rejects.toThrow(/NOPERM/);
				await refused.drain().catch(() => undefined);
				expect({
					other: await client.exists(`${prefix}file:${other}`),
					stored: await stored(),
					rows: await harness.rows(),
				}).toEqual({ other: false, stored: true, rows: [[file, ID_A]] });
			} finally {
				limited.close();
				await client.send("ACL", ["DELUSER", user]);
			}
			await storage.unlink(file);
			expect({ stored: await stored(), rows: await harness.rows() }).toEqual({ stored: false, rows: [] });
		},
		60_000,
	);

	it.skipIf(!REDIS_URL)(
		"Redis fills the id rows of the files an older build wrote, once, so a whole id finds one in another directory",
		async () => {
			const elsewhere = `/sessions/--elsewhere--/2026-12-05T00-00-00-001Z_${ID_A}.jsonl`;
			const unnamed = `${DIR}/current.jsonl`;
			const plain = `${DIR}/notes.jsonl`;
			// As an older build writes: the file keys and their times, and no id row.
			const older = async (client: RedisClient, prefix: string, path: string, body: string) => {
				await client.set(`${prefix}file:${path}`, body);
				await client.hset(`${prefix}meta`, path, "1796462400000");
			};
			await using harness = await redisHarness(REDIS_URL ?? "", async (client, prefix) => {
				await older(client, prefix, elsewhere, `${header(ID_A)}${turn("in another project")}`);
				await older(client, prefix, unnamed, titled(ID_T.toUpperCase(), "a current.jsonl"));
				await older(client, prefix, plain, `${JSON.stringify({ type: "note" })}\n`);
			});
			const { storage, client, prefix } = harness;
			expect(await harness.rows()).toEqual([
				[elsewhere, ID_A],
				[unnamed, ID_T],
			]);
			expect((await storage.findPathsById(ID_A))?.map(entry => entry.path)).toEqual([elsewhere]);
			expect((await storage.findPathsByIdPrefix("01a1f69a"))?.map(entry => entry.path)).toEqual([unnamed]);
			// Once: a file an older build writes after the fill gets no row from a later open.
			const late = `/sessions/--elsewhere--/2026-12-05T00-00-00-002Z_${ID_B}.jsonl`;
			await older(client, prefix, late, `${header(ID_B)}${turn("late")}`);
			await RedisSessionStorage.create({ client, prefix });
			expect(await client.hget(`${prefix}ids`, late)).toBeNull();
		},
		60_000,
	);
});

/** The size and time of a stat, as an id read gives them. */
function pick({ size, mtimeMs }: { size: number; mtimeMs: number }): { size: number; mtimeMs: number } {
	return { size, mtimeMs };
}
