/**
 * The id rows of SQL session storage: `<table>_ids` (`path`, `session_id`)
 * with its index `<table>_sid`. It holds one row per stored file whose session
 * header (past a title slot) names an id, holding that id in lower case, kept
 * in step by every write that sets a file's bytes from offset 0, every move
 * and every delete, and read by `findPathsById` and `findPathsByIdPrefix`.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway ones. The case of a PostgreSQL login that
 * may not make the id table needs `OMP_TEST_SQL_POSTGRES_ADMIN_URL` too, a
 * login of the same database that may make roles.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SessionStorageIndexEntry } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { type SessionStorage, storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotLine, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type MySqlTestIsolation, openTestStoreClient } from "../helpers/sql-session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { SQL } from "bun";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";
import { dropRoleOnDispose, giveLoginPassword, skipsWithoutAdmin } from "../helpers/postgres-admin";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const POSTGRES_ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;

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

/** The title slot a titled session's first line holds. */
const TITLE_SLOT = serializeTitleSlot({ title: "Titled", source: "user", updatedAt: "2026-12-05T00:00:02.000Z" });

/** A session header naming `id`, with `fields` added or replaced, as its line. */
function headerWith(id: string, fields: Record<string, unknown>): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/project", ...fields })}\n`;
}

/** A header line naming `id`, padded with ASCII so that its newline is byte `end` of a file that starts with `before`. */
function headerEndingAt(id: string, before: string, end: number): string {
	return headerWith(id, { note: "x".repeat(end - Buffer.byteLength(before + headerWith(id, { note: "" }))) });
}

/** A session header line naming `id` with `fields`, written as raw JSON text (which `JSON.parse` may refuse). */
function rawHeader(id: string, fields: string): string {
	return `{"type":"session","version":3,"id":"${id}","cwd":"/project",${fields}}\n`;
}

/** Files at the edges of the id row rule (`storedSessionHeader`), each with the row it calls for. */
const HEADER_BODIES: Record<string, { body: string; id: string | undefined }> = {
	"a header line that ends at byte 65,536": { body: `${headerEndingAt(ID_A, "", 65_536)}${turn("t")}`, id: ID_A },
	"a header line that ends at byte 65,537": { body: `${headerEndingAt(ID_A, "", 65_537)}${turn("t")}`, id: undefined },
	"a title slot, then a header line that ends at byte 65,536": {
		body: `${TITLE_SLOT}${headerEndingAt(ID_B, TITLE_SLOT, 65_536)}${turn("t")}`,
		id: ID_B,
	},
	"a title slot, then a header line that ends at byte 65,537": {
		body: `${TITLE_SLOT}${headerEndingAt(ID_B, TITLE_SLOT, 65_537)}`,
		id: undefined,
	},
	"30,000 two-byte characters, ending within 64 KiB": {
		body: `${headerWith(ID_C, { note: "é".repeat(30_000) })}${turn("t")}`,
		id: ID_C,
	},
	"40,000 two-byte characters, ending past 64 KiB": {
		body: `${headerWith(ID_C, { note: "é".repeat(40_000) })}${turn("t")}`,
		id: undefined,
	},
	"a title slot whose title holds a lone surrogate": {
		body: `${serializeTitleSlot({ title: "cut \ud83d", source: "auto", updatedAt: "2026-12-05T00:00:02.000Z" })}${header(ID_F)}${turn("t")}`,
		id: ID_F,
	},
	"a header whose cwd holds a lone surrogate": {
		body: `${headerWith(ID_G, { cwd: "/project/\ud83d" })}${turn("t")}`,
		id: ID_G,
	},
	// A raw lone surrogate (not an escape) in the id: every store holds it as U+FFFD, and so the row names it.
	"a header whose id holds a raw lone surrogate": {
		body: `${rawHeader(`ab${String.fromCharCode(0xd800)}cd`, '"n":1')}${turn("t")}`,
		id: "ab\ufffdcd",
	},
	"an id of 127 astral characters": { body: header("😀".repeat(127)), id: "😀".repeat(127) },
	"an id of 128 astral characters": { body: header("😀".repeat(128)), id: undefined },
	// Words and numbers JSON allows, and text JSON.parse refuses.
	"numbers and words JSON allows": {
		body: `${rawHeader(ID_B, '"n":-0.5e+3,"m":[0,10,1E2,true,false,null]')}${turn("t")}`,
		id: ID_B,
	},
	"a header with NaN": { body: `${rawHeader(ID_A, '"n":NaN')}${turn("t")}`, id: undefined },
	"a header with Infinity": { body: `${rawHeader(ID_A, '"n":Infinity')}${turn("t")}`, id: undefined },
	"a header with -Infinity": { body: `${rawHeader(ID_A, '"n":-Infinity')}${turn("t")}`, id: undefined },
	"a header with a hex number": { body: `${rawHeader(ID_A, '"n":0x1F')}${turn("t")}`, id: undefined },
	"a header with 1.": { body: `${rawHeader(ID_A, '"n":1.')}${turn("t")}`, id: undefined },
	"a header with 01": { body: `${rawHeader(ID_A, '"n":01')}${turn("t")}`, id: undefined },
	"a header with +1": { body: `${rawHeader(ID_A, '"n":+1')}${turn("t")}`, id: undefined },
	"a header with a raw tab in a string": { body: `${rawHeader(ID_A, '"note":"a\tb"')}${turn("t")}`, id: undefined },
	// Bytes outside a string that JSON's grammar has no place for (not a NUL, which PostgreSQL's text cannot hold).
	"a vertical tab before the header": { body: `\v${rawHeader(ID_A, '"n":1')}${turn("t")}`, id: undefined },
	"a form feed after the header": { body: `${rawHeader(ID_A, '"n":1').slice(0, -1)}\f\n${turn("t")}`, id: undefined },
	"a no-break space before the header": { body: `\u00a0${rawHeader(ID_A, '"n":1')}${turn("t")}`, id: undefined },
	"a byte order mark before the header": { body: `\ufeff${rawHeader(ID_A, '"n":1')}${turn("t")}`, id: undefined },
	"a DEL after the header": { body: `${rawHeader(ID_A, '"n":1').slice(0, -1)}\x7f\n${turn("t")}`, id: undefined },
	"JSON's whitespace around the header": {
		body: ` \t${rawHeader(ID_B, '"n":1').slice(0, -1)} \r\n${turn("t")}`,
		id: ID_B,
	},
	// Nesting: a line nested more than 1,000 levels deep gets no row, and is no title slot either.
	"a header nested 1,000 levels deep": {
		body: `${rawHeader(ID_B, `"deep":${"[".repeat(999)}${"]".repeat(999)}`)}${turn("t")}`,
		id: ID_B,
	},
	"a header nested 1,001 levels deep": {
		body: `${rawHeader(ID_A, `"deep":${"[".repeat(1000)}${"]".repeat(1000)}`)}${turn("t")}`,
		id: undefined,
	},
	"a title slot nested 1,001 levels deep, then a header": {
		body: `{"type":"title","v":1,"title":"x","updatedAt":"u","pad":"","deep":${"[".repeat(1000)}${"]".repeat(1000)}}\n${header(ID_C)}${turn("t")}`,
		id: undefined,
	},
};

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
	readonly storage: SqlSessionStorage;
	/** Every id row, by path. */
	rows(): Promise<Row[]>;
	/** Another store on the same backend, as another process opens one, that claims no session. */
	another(): Promise<SqlSessionStorage>;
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

const BACKENDS: ReadonlyArray<{ name: string; url: string | undefined; open: (url: string) => Promise<Harness> }> = [
	{ name: "sqlite", url: "sqlite", open: url => sqlHarness("sqlite", url) },
	{ name: "postgres", url: POSTGRES_URL, open: url => sqlHarness("postgres", url) },
	{ name: "mysql", url: MYSQL_URL, open: url => sqlHarness("mysql", url) },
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

/** A client from {@link hooked}, and the work to arm for its next matching statement. */
interface HookedClient {
	readonly client: SqlSessionStorageClient;
	arm(match: RegExp, run: () => Promise<void>): void;
}

/**
 * `client`, which runs what `arm` was given, once, before it sends the next
 * statement that matches, in a transaction or not: another store's write
 * then lands between two statements of a transaction.
 */
function hooked(client: SqlSessionStorageClient): HookedClient {
	let armed: { match: RegExp; run: () => Promise<void> } | undefined;
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (armed?.match.test(query)) {
				const { run } = armed;
				armed = undefined;
				await run();
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		arm(match, run) {
			armed = { match, run };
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
	let cleanup: AsyncDisposableStack;
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		cleanup = new AsyncDisposableStack();
		agentDir = TempDir.createSync("@omp-id-rows-");
		useAgentDir(cleanup, agentDir.path());
	});
	afterEach(async () => {
		await cleanup.disposeAsync();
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

	for (const backend of BACKENDS) {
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
					index: (await read(shape.index, ids)).sort((a, b) => ((a.name ?? "") < (b.name ?? "") ? -1 : 1)),
					foreign: await read(shape.foreign, ids, db.table),
					triggers: await read(shape.triggers, ids),
				}).toEqual({
					keys: [{ name: "path" }],
					columns: [
						{ name: "path", type: db.adapter === "mysql" ? "varchar(512)" : "text", not_null: undefined },
						{ name: "session_id", type: db.adapter === "mysql" ? "varchar(255)" : "text", not_null: true },
					],
					// On PostgreSQL also the index on path COLLATE "C" a directory delete takes its range by.
					index: [
						...(db.adapter === "postgres" ? [{ name: `${ids}_cpath`, column: "path" }] : []),
						{ name: `${db.table}_sid`, column: "session_id" },
					],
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

	it.skipIf(!POSTGRES_URL)(
		"refuses to start on PostgreSQL, with createTable on too, on an id table without its session_id index whose index name an index on path holds: the build of the index makes nothing there, so start-up looks for the index again",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const ids = `${db.table}_ids`;
			await db.open({ load: false });
			await db.sql(`DROP INDEX ${db.table}_sid`);
			await db.sql(`CREATE INDEX ${db.table}_sid ON ${ids} (path)`);
			const refusal = new RegExp(`${ids}\\S* has no index on column session_id`);
			// The control: a store that makes no tables refuses these tables.
			await expect(db.open({ createTable: false, load: false })).rejects.toThrow(refusal);
			// `CREATE INDEX IF NOT EXISTS ${db.table}_sid` does nothing where that name is taken.
			await expect(db.open({ createTable: true, load: false })).rejects.toThrow(refusal);
			const definitions = await db.sql("SELECT indexdef FROM pg_catalog.pg_indexes WHERE tablename = @1", [ids]);
			expect(definitions.some(row => /\(session_id\)/.test(String(row.indexdef)))).toBe(false);
		},
		60_000,
	);

	it.skipIf(!POSTGRES_URL)(
		"refuses to start on PostgreSQL, with createTable on too, on an id table whose only session_id index a failed CREATE INDEX CONCURRENTLY left not valid: no read uses it, and its name keeps the build from making one",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const ids = `${db.table}_ids`;
			await db.open({ load: false });
			await db.sql(`DROP INDEX ${db.table}_sid`);
			// Two paths of one session make a unique index on session_id fail; CONCURRENTLY leaves it behind.
			await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES ('/a.jsonl', 'dup'), ('/b.jsonl', 'dup')`);
			await expect(
				db.sql(`CREATE UNIQUE INDEX CONCURRENTLY ${db.table}_sid ON ${ids} (session_id)`),
			).rejects.toThrow();
			const left = await db.sql(
				"SELECT i.indisvalid AS valid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid " +
					"WHERE c.relname = @1",
				[`${db.table}_sid`],
			);
			expect(left.map(row => row.valid)).toEqual([false]);
			const refusal = new RegExp(`${ids}\\S* has no index on column session_id`);
			await expect(db.open({ createTable: false, load: false })).rejects.toThrow(refusal);
			await expect(db.open({ createTable: true, load: false })).rejects.toThrow(refusal);
			// The control: with that index dropped, the store builds its own and starts.
			await db.sql(`DROP INDEX ${db.table}_sid`);
			await (await db.open({ createTable: true, load: false })).drain();
			const built = await db.sql(
				"SELECT i.indisvalid AS valid FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid " +
					"WHERE c.relname = @1",
				[`${db.table}_sid`],
			);
			expect(built.map(row => row.valid)).toEqual([true]);
		},
		60_000,
	);

	it.skipIf(
		!POSTGRES_URL || skipsWithoutAdmin("session-id-rows, as a PostgreSQL login that may not make the id table"),
	)(
		"opens without the id table as a PostgreSQL login that may not make it, sending no statement it would refuse",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const ids = `${db.table}_ids`;
			await (await db.open({ claims: false })).drain();
			await db.sql(`DROP TABLE ${ids}`);
			const admin = new SQL(POSTGRES_ADMIN_URL ?? "");
			const role = `id_rows_agent_${process.pid}`;
			// A server that checks passwords (scram-sha-256) refuses a login without one (28P01).
			const password = crypto.randomUUID();
			const tables = [db.table, `${db.table}_parts`, `${db.table}_blobs`, `${db.table}_refs`, db.leaseTable];
			await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
			const url = new URL(db.dsn);
			url.username = role;
			url.password = password;
			const client = openTestStoreClient(url.toString());
			const sent: string[] = [];
			try {
				// A server that asks for a password (scram-sha-256 over TLS) asks the role for its URL's.
				await giveLoginPassword(admin, role, url.toString());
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
				// Each step runs even if one before it throws; the stack runs the last deferred first: the client's end,
				// then the role's objects and grants, the role, and the admin's connection.
				await using steps = new AsyncDisposableStack();
				steps.defer(async () => {
					await admin.end();
				});
				dropRoleOnDispose(steps, admin, role);
				steps.defer(async () => {
					await client.end();
				});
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

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`deletes the id rows under a deleted session's directory by a range or by key, never by a scan of the id table, on ${backend.name}`,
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
				// The id rows of files whose session rows are gone (deleted by a build that kept no id rows).
				const gone = [`${stem}/Gone.jsonl`, `${stem}/deep/Gone.jsonl`];
				// In code-point order, whatever the column's collation.
				const rows = async () => (await db.sql(`SELECT path FROM ${ids}`)).map(row => String(row.path)).sort();
				/** A delete with the artifacts directory: the id rows it leaves, and its statements on the id table. */
				const deleteWithArtifacts = async (): Promise<{ left: string[]; statements: string[] }> => {
					let wrapper: FailingClient | undefined;
					const storage = await db.open({
						wrap: client => {
							wrapper = failing(client);
							return wrapper.client;
						},
					});
					await storage.writeText(session, `${header(ID_S)}${turn("s")}`);
					await storage.writeText(`${stem}/One.jsonl`, `${header(SUB2)}${turn("one")}`);
					await storage.writeText(`${stem}/deep/Two.jsonl`, titled(SUB3, "two"));
					await storage.drain();
					for (const path of [...gone, ...neighbours]) {
						await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [path, SUB]);
					}
					const sent = wrapper?.sent ?? [];
					sent.length = 0;
					await storage.deleteSessionWithArtifacts(session);
					await storage.drain();
					const left = await rows();
					for (const path of left) await db.sql(`DELETE FROM ${ids} WHERE path = @1`, [path]);
					return { left, statements: sent.filter(query => query.includes(ids)) };
				};
				// Each statement on the id table finds its rows by a key or a range of an index (an insert, of a row the
				// delete put back, by its key); on PostgreSQL its plan, with sequential scans priced out, scans no
				// table: no `Seq Scan`, and no index scan without an `Index Cond` (a walk of a whole index, which
				// pricing sequential scans out may pick instead of a `Seq Scan`).
				interface PlanNode {
					"Node Type": string;
					"Relation Name"?: string;
					"Index Name"?: string;
					"Index Cond"?: string;
					Plans?: PlanNode[];
				}
				const scansOf = (node: PlanNode): string[] => [
					...(node["Node Type"] === "Seq Scan" ? [`Seq Scan on ${node["Relation Name"]}`] : []),
					...(/Index (Only )?Scan$/.test(node["Node Type"]) && node["Index Cond"] === undefined
						? [`${node["Node Type"]} using ${node["Index Name"]} with no Index Cond`]
						: []),
					...(node.Plans ?? []).flatMap(scansOf),
				];
				const expectNoScan = async (statements: string[]): Promise<void> => {
					expect(statements.length).toBeGreaterThan(0);
					for (const query of statements) {
						const keyed = /^INSERT INTO |WHERE (i\.)?path (= |>= |COLLATE "C" >= |IN \()/.test(query);
						expect({ query, keyed }).toEqual({ query, keyed: true });
					}
					if (db.adapter !== "postgres") return;
					const planner = new SQL({ url: db.dsn, max: 1 });
					try {
						for (const query of statements) {
							const [row] = await planner.transaction(async transaction => {
								await transaction.unsafe("SET LOCAL enable_seqscan = off");
								return (await transaction
									.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${query}`)
									.simple()) as Array<{ "QUERY PLAN": unknown }>;
							});
							const value = row?.["QUERY PLAN"];
							const [plan] = (typeof value === "string" ? JSON.parse(value) : value) as Array<{
								Plan: PlanNode;
							}>;
							expect({ query, scans: plan ? scansOf(plan.Plan) : ["no plan"] }).toEqual({ query, scans: [] });
						}
					} finally {
						await planner.end();
					}
				};
				// A store that makes its tables: on PostgreSQL with the index on path COLLATE "C", whose range takes the
				// rows under the directory, those whose file is gone too; on MySQL and SQLite by the primary key's range.
				const made = await deleteWithArtifacts();
				expect(made.left).toEqual([...neighbours].sort());
				await expectNoScan(made.statements);
				if (db.adapter !== "postgres") return;
				expect(made.statements.some(query => query.includes('path COLLATE "C" >= '))).toBe(true);
				// Without that index (an id table made before it, say) each row the delete found goes by its key: the
				// rows of files an older build deleted stay, and the id table is not scanned.
				await db.sql(`DROP INDEX ${`${ids}_cpath`.slice(0, 63)}`);
				const keyed = await deleteWithArtifacts();
				expect(keyed.left).toEqual([...gone, ...neighbours].sort());
				expect(keyed.statements.some(query => query.includes("COLLATE"))).toBe(false);
				await expectNoScan(keyed.statements);
				// An index on path in the C collation serves under any name, as an owner's migration may name it.
				await db.sql(`CREATE INDEX ${db.table}_owners ON ${ids} (path COLLATE "C")`);
				const named = await deleteWithArtifacts();
				expect(named.left).toEqual([...neighbours].sort());
				expect(named.statements.some(query => query.includes('path COLLATE "C" >= '))).toBe(true);
				await expectNoScan(named.statements);
				// An index on path in the C collation with another operator class (`text_pattern_ops`) cannot serve
				// the range: each row the delete found goes by its key again, and no plan walks a whole index.
				await db.sql(`DROP INDEX ${db.table}_owners`);
				await db.sql(`CREATE INDEX ${db.table}_pattern ON ${ids} (path COLLATE "C" text_pattern_ops)`);
				const pattern = await deleteWithArtifacts();
				await expectNoScan(pattern.statements);
				expect(pattern.statements.some(query => query.includes("COLLATE"))).toBe(false);
				expect(pattern.left).toEqual([...gone, ...neighbours].sort());
			},
			60_000,
		);
	}

	it.skipIf(!POSTGRES_URL)(
		"keeps the id row of a file another store writes under a directory while it is deleted, with the C index and without it, on postgres",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const ids = `${db.table}_ids`;
			const writer = await db.open({ claims: false });
			for (const withIndex of [true, false]) {
				if (!withIndex) await db.sql(`DROP INDEX ${`${ids}_cpath`.slice(0, 63)}`);
				let wrapper: HookedClient | undefined;
				const deleter = await db.open({
					wrap: client => {
						wrapper = hooked(client);
						return wrapper.client;
					},
				});
				const session = sessionPath(withIndex ? 1 : 2, ID_S);
				const stem = session.slice(0, -".jsonl".length);
				const late = `${stem}/Late.jsonl`;
				await deleter.writeText(session, `${header(ID_S)}${turn("s")}`);
				await deleter.writeText(`${stem}/One.jsonl`, `${header(SUB)}${turn("one")}`);
				await deleter.drain();
				// Another store writes a subagent's file under the directory after the delete's session statements,
				// before its first statement on the id table.
				let wrote = false;
				wrapper?.arm(new RegExp(`^DELETE FROM \\S*${ids}\\b`), async () => {
					await writer.writeText(late, `${header(SUB2)}${turn("late")}`);
					await writer.drain();
					wrote = true;
				});
				await deleter.deleteSessionWithArtifacts(session);
				await deleter.drain();
				const left = (await db.sql(`SELECT path, session_id FROM ${ids}`)).map(row => [
					String(row.path),
					String(row.session_id),
				]);
				expect({ withIndex, wrote, stored: await db.row(late).then(row => row?.content), left }).toEqual({
					withIndex,
					wrote: true,
					stored: `${header(SUB2)}${turn("late")}`,
					left: [[late, SUB2]],
				});
				await writer.refresh();
				await writer.unlink(late);
			}
		},
		60_000,
	);

	const OLDER_ROW_RACES: ReadonlyArray<{
		name: string;
		adapter: SqlSessionStorageAdapter;
		url: string | undefined;
		cIndex?: boolean;
		isolation?: MySqlTestIsolation;
	}> = [
		{ name: "postgres with the C index", adapter: "postgres", url: POSTGRES_URL, cIndex: true },
		{ name: "postgres without the C index", adapter: "postgres", url: POSTGRES_URL, cIndex: false },
		{ name: "mysql at READ COMMITTED", adapter: "mysql", url: MYSQL_URL, isolation: "READ COMMITTED" },
		{ name: "mysql at REPEATABLE READ", adapter: "mysql", url: MYSQL_URL, isolation: "REPEATABLE READ" },
	];
	const OLDER_ROW_DELETES = ["directory delete", "delete of the path"] as const;
	for (const { name, adapter, url, cIndex, isolation, kind } of OLDER_ROW_RACES.flatMap(race =>
		OLDER_ROW_DELETES.map(kind => ({ ...race, kind })),
	)) {
		it.skipIf(!url)(
			`keeps the id row of a file another store writes at the path of an older id row while a ${kind} waits for it, on ${name}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "", { isolation });
				const ids = `${db.table}_ids`;
				await (await db.open({ claims: false })).drain();
				if (adapter === "postgres" && !cIndex) await db.sql(`DROP INDEX ${`${ids}_cpath`.slice(0, 63)}`);
				let deleterHook: HookedClient | undefined;
				let writerHook: HookedClient | undefined;
				const deleter = await db.open({
					claims: false,
					wrap: client => {
						deleterHook = hooked(client);
						return deleterHook.client;
					},
				});
				const writer = await db.open({
					claims: false,
					wrap: client => {
						writerHook = hooked(client);
						return writerHook.client;
					},
				});
				const session = sessionPath(1, ID_S);
				const stem = session.slice(0, -".jsonl".length);
				const back = `${stem}/Back.jsonl`;
				const body = `${header(SUB2)}${turn("written again")}`;
				await deleter.writeText(session, `${header(ID_S)}${turn("s")}`);
				await deleter.writeText(`${stem}/One.jsonl`, `${header(SUB)}${turn("one")}`);
				if (kind === "delete of the path") await deleter.writeText(back, `${header(SUB3)}${turn("older")}`);
				await deleter.drain();
				// An older build deleted Back.jsonl: its session row and parts are gone, and its id row stays. (The
				// delete of the path is a store's that still lists it.)
				if (kind === "delete of the path") {
					await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [back]);
					await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [back]);
				} else {
					await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [back, SUB3]);
				}
				// A statement of this test's stores waits for a lock (another transaction's), until `settled` settles;
				// at most 10 s, as the server's state is read by polling it. MariaDB refreshes INNODB_TRX only when
				// it was not read for 0.1 s, so it is read at most every 0.15 s.
				const lockWait = async (settled: Promise<unknown>): Promise<void> => {
					let done = false;
					void settled.then(
						() => (done = true),
						() => (done = true),
					);
					const query =
						adapter === "postgres"
							? "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1"
							: "SELECT count(*) AS n FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE @1";
					for (const deadline = Date.now() + 10_000; !done && Date.now() < deadline;) {
						const [row] = await db.sql(query, [`%${db.table}%`]);
						if (Number(row?.n) > 0) return;
						await Bun.sleep(adapter === "postgres" ? 5 : 150);
					}
				};
				const holding = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const started = Promise.withResolvers<{ writing: Promise<void> }>();
				// The writer holds its transaction open after its id row's upsert, before its next statement.
				writerHook?.arm(new RegExp(`^INSERT INTO \\S*${ids}\\b`), async () => {
					writerHook?.arm(/./, async () => {
						holding.resolve();
						await release.promise;
					});
				});
				// The delete, after its statements on the session table, lets the writer write the file again first:
				// until it holds its id row, or waits for a lock of the delete's (a gap the delete holds).
				deleterHook?.arm(new RegExp(`\\b${ids}\\b`), async () => {
					const writing = writer.writeText(back, body);
					started.resolve({ writing });
					await Promise.race([holding.promise, lockWait(holding.promise)]);
				});
				const deleting =
					kind === "directory delete" ? deleter.deleteSessionWithArtifacts(session) : deleter.unlink(back);
				const { writing } = await started.promise;
				await Promise.race([holding.promise, deleting]);
				// Then the delete reaches the id row the writer holds, and waits for it; or it is done.
				await lockWait(deleting);
				release.resolve();
				await writing;
				await writer.drain();
				await deleting;
				await deleter.drain();
				const stored = (await db.row(back))?.content;
				const rows = (await db.sql(`SELECT path, session_id FROM ${ids} WHERE path = @1`, [back])).map(row => [
					String(row.path),
					String(row.session_id),
				]);
				console.log("OLDER_ROW_RACE", kind, name, JSON.stringify({ stored: stored !== undefined, rows }));
				// The file is stored with its row, or (a delete that waited for the writer's session row) gone with it.
				expect({ stored, rows }).toEqual(
					stored === undefined ? { stored, rows: [] } : { stored: body, rows: [[back, SUB2]] },
				);
			},
			60_000,
		);
	}

	// A delete takes the parts and references only of the paths whose session rows it locked. On MySQL a delete that
	// a write conflict runs again keeps its first look at which session rows there are, so a file another store wrote
	// meanwhile at a path whose row was missing keeps its bytes, its references and its id row. PostgreSQL locks the
	// rows of the paths as they are: there the same holds for a file written after the lock, before the delete's parts
	// statements.
	for (const { name, adapter, url } of [
		{ name: "mysql, run again after a write conflict", adapter: "mysql" as const, url: MYSQL_URL },
		{ name: "postgres", adapter: "postgres" as const, url: POSTGRES_URL },
	]) {
		it.skipIf(!url)(
			`a delete takes no part or reference of a path whose session row it did not lock, on ${name}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let wrapper: HookedClient | undefined;
				const deleter = await db.open({
					claims: false,
					wrap: client => {
						wrapper = hooked(client);
						return wrapper.client;
					},
				});
				const writer = await db.open({ claims: false });
				const path = sessionPath(1, ID_A);
				const body = `${header(ID_B)}${turn("written again")}`;
				const hash = "ab".repeat(32);
				await deleter.writeText(path, `${header(ID_A)}${turn("first")}`);
				await deleter.drain();
				await writer.refresh();
				await writer.unlink(path);
				// The delete's first parts statement after its locks: on MySQL its look at the path's staging set, or
				// at the path's own parts where it looks at them; on PostgreSQL its delete of either.
				const first =
					adapter === "mysql"
						? /^SELECT 1 AS found FROM \S*_parts WHERE path /
						: /^DELETE FROM \S*_parts WHERE path /;
				let fired = false;
				wrapper?.arm(first, async () => {
					fired = true;
					await writer.writeText(path, body);
					await writer.drain();
					await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [path, hash]);
					// On MySQL the attempt fails as a deadlock victim does, and the delete runs again.
					if (adapter === "mysql") {
						throw Object.assign(new Error("Deadlock found when trying to get lock"), { errno: 1213 });
					}
				});
				await deleter.unlink(path);
				await deleter.drain();
				const refs = (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [path])).map(row =>
					String(row.sha256),
				);
				const rows = (await db.sql(`SELECT path, session_id FROM ${db.table}_ids`)).map(row => [
					String(row.path),
					String(row.session_id),
				]);
				expect({ fired, stored: (await db.row(path))?.content, refs, rows }).toEqual({
					fired: true,
					stored: body,
					refs: [hash],
					rows: [[path, ID_B]],
				});
			},
			60_000,
		);
	}

	it.skipIf(!POSTGRES_URL)(
		"counts the newlines before a PostgreSQL append after the session row's lock, so a full write committed meanwhile cannot keep the header from its row",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const file = sessionPath(1, ID_A);
			const writer = await db.open({ claims: false });
			let wrapper: FailingClient | undefined;
			const appender = await db.open({
				claims: false,
				wrap: client => {
					wrapper = failing(client);
					return wrapper.client;
				},
			});
			// The statement that reads the newlines on its own, after the lock (IdQueries.newlinesBefore).
			const counts = () => (wrapper?.sent ?? []).filter(query => query.endsWith(" AS newlines")).length;
			// Unchallenged, the append statement counts them itself: no statement more, also for the header's append.
			const quiet = appender.openWriter(sessionPath(2, ID_B));
			await quiet.append(TITLE_SLOT);
			await quiet.append(header(ID_B));
			await quiet.append(turn("ordinary"));
			await quiet.close();
			await appender.drain();
			expect(counts()).toBe(0);
			await writer.writeText(file, `${TITLE_SLOT}${header(ID_A)}${turn("first")}`);
			await appender.refresh();
			// A third connection holds the session row, as a slow statement would.
			const locker = new SQL(db.dsn);
			const locked = Promise.withResolvers<void>();
			const unlock = Promise.withResolvers<void>();
			const held = locker.transaction(async transaction => {
				await transaction.unsafe(`SELECT path FROM ${db.table} WHERE path = $1 FOR UPDATE`, [file]);
				locked.resolve();
				await unlock.promise;
			});
			await locked.promise;
			const waiters = async (count: number): Promise<void> => {
				for (let i = 0; i < 500; i++) {
					const [row] = await db.sql(
						"SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1",
						[`%${db.table}%`],
					);
					if (Number(row?.n) >= count) return;
					await Bun.sleep(10);
				}
				throw new Error(`no ${count} statements wait for a lock`);
			};
			try {
				// Another store rewrites the file to a title slot alone, and waits; this one appends a header, and waits.
				const rewriting = writer.writeText(file, TITLE_SLOT);
				await waiters(1);
				const appending = appender.openWriter(file);
				const appended = appending.append(header(ID_B));
				await waiters(2);
				// The rewrite commits first; the append's statement then lands on bytes its snapshot does not hold.
				unlock.resolve();
				await held;
				await rewriting;
				await appended;
				await appending.close();
			} finally {
				unlock.resolve();
				await held.catch(() => undefined);
				await locker.end();
			}
			await writer.drain();
			await appender.drain();
			expect({
				text: (await db.row(file))?.content,
				row: (await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file]))[0]?.session_id,
				counted: counts(),
			}).toEqual({ text: `${TITLE_SLOT}${header(ID_B)}`, row: ID_B, counted: 1 });
		},
		60_000,
	);

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`stores a file whose header names an id no store can hold as it is, with no row, on ${backend.name}`,
			async () => {
				await using harness = await backend.open(backend.url ?? "");
				const { storage } = harness;
				const bodies: Array<[string, string]> = [
					[sessionPath(1, ID_A), `${header("a\u0000b")}${turn("a U+0000")}`],
					[sessionPath(2, ID_B), `${header("a\ud800b")}${turn("a lone surrogate")}`],
					[sessionPath(3, ID_C), `${TITLE_SLOT}${header("c\u0000d")}${turn("titled")}`],
				];
				for (const [path, body] of bodies) await storage.writeText(path, body);
				// The same ids completed by an append after a title slot.
				const appended = sessionPath(4, ID_F);
				const writer = storage.openWriter(appended);
				await writer.append(TITLE_SLOT);
				await writer.append(header("f\u0000"));
				await writer.close();
				await storage.drain();
				const other = await harness.another();
				const stored: Record<string, string> = {};
				for (const path of [...bodies.map(([path]) => path), appended]) stored[path] = await other.readText(path);
				expect(stored).toEqual(Object.fromEntries([...bodies, [appended, `${TITLE_SLOT}${header("f\u0000")}`]]));
				expect(await harness.rows()).toEqual([]);
				expect(await storage.findPathsById("a\u0000b")).toEqual([]);
				expect(await storage.findPathsById("a\ud800b")).toEqual([]);
			},
			60_000,
		);
	}

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`gives the row storedSessionHeader gives, by one window in bytes, whatever way the bytes are written, on ${backend.name}`,
			async () => {
				await using harness = await backend.open(backend.url ?? "");
				const { storage } = harness;
				const differ: unknown[] = [];
				let index = 0;
				for (const [name, { body, id }] of Object.entries(HEADER_BODIES)) {
					// The rule's own answer, and the one each body is built for.
					expect({ name, rule: storedSessionId(body) }).toEqual({ name, rule: id });
					const firstLine = body.indexOf("\n") + 1;
					// The header line's newline: the first line's, or the second's after a title slot.
					const headerEnd = parseTitleSlotLine(body.slice(0, firstLine - 1))
						? body.indexOf("\n", firstLine)
						: firstLine - 1;
					const ways: Record<string, number[] | "lines"> = {
						full: [],
						lines: "lines",
						"first line alone": [firstLine],
						"cut at 300": [300],
						"cut at 30000": [30_000],
						"cut before the header line's newline": [headerEnd],
					};
					for (const [way, cuts] of Object.entries(ways)) {
						const path = `${DIR}/window-${index++}.jsonl`;
						if (cuts === "lines") {
							await storage.writeLinesAtomic(path, body.split(/(?<=\n)/));
						} else if (cuts.length === 0) {
							await storage.writeText(path, body);
						} else {
							const writer = storage.openWriter(path);
							let from = 0;
							for (const cut of [...cuts, body.length]) {
								if (cut <= from) continue;
								await writer.append(body.slice(from, cut));
								from = cut;
							}
							await writer.close();
						}
						await storage.drain();
						const row = (await harness.rows()).find(([rowPath]) => rowPath === path)?.[1];
						if (row !== id) differ.push({ name, way, row, rule: id });
					}
				}
				expect(differ).toEqual([]);
			},
			120_000,
		);
	}
});

/** The size and time of a stat, as an id read gives them. */
function pick({ size, mtimeMs }: { size: number; mtimeMs: number }): { size: number; mtimeMs: number } {
	return { size, mtimeMs };
}
