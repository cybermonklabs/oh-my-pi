/**
 * The cover check of a SQL-stored session (`readStoredCover`), which a load runs to tell whether the store still
 * holds what it read:
 *
 * - No statement of it returns more than 12 MiB of the session, whatever length a part has. A line appended alone is
 *   one part of its own length; SQLite, whose client digests the parts, reads one that runs past a page's end, or is
 *   longer than a page, in slices. PostgreSQL and MySQL answer with the server's digests alone.
 * - No page of SQLite's check returns more than 12 MiB and 4 KiB in all, every column of every row counted (its
 *   bytes, the path it is stored under and its start), whatever length the path has and however many parts the page
 *   spans: a page stops at that bound, and the next one starts where it stopped. Nor does a slice of a session row's
 *   own content, which a row an older store wrote can hold more than a page of: the check reads it in slices that
 *   stay within that bound with the path.
 * - The digest of a part SQLite reads in slices is the one a chunked read computes of the whole part, also where a
 *   slice ends inside a character or inside bytes that are not UTF-8, so the check holds for the read that covered
 *   the session while the store holds what that read read.
 * - No statement of PostgreSQL's or MySQL's check returns more than 12 MiB and 4 KiB in all either, every column of
 *   every row counted, however many parts the session has: its first statement holds as many items (a row each, with
 *   the part's digest and the path) as fit beside the session row, none beside a title too long to leave room for
 *   them, and the rest come in pages, each past the last item the check has and read in one snapshot with that
 *   statement. A write another connection commits between them is not in the check's answer, and a client's page
 *   that answers an item again is refused.
 * - No statement of a chunked read (`readChunks`) returns more than 12 MiB of the session either, on any of the three
 *   databases: its pages hold whole parts, leave a part that would run past 12 MiB to the next page and cut only a
 *   part longer than a page, and the read still gives the session's bytes as stored, with one digest of each part
 *   whole.
 * - On SQLite its pages read one state of the session: a write another connection commits between two of them is
 *   not in its answer, or waits for the check to end.
 *
 * Runs on SQLite always, and on PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL`
 * name a throwaway database.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionReadCover } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { sessionSnapshotHolds } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { Longest, recordClient } from "../helpers/longest-value";
import { appendLines, paddedTranscript } from "./chunked-read-race";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const MiB = 1024 * 1024;
const KiB = 1024;
/** A page of the session's bytes: the most of them one statement of the cover check may return. */
const PAGE_BYTES = 12 * MiB;
const TIMESTAMP = "2026-11-01T00:00:00.000Z";
const TIMEOUT = 180_000;

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-sql-cover-pages-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function sessionHeader(id: string, cwd = "/project"): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd })}\n`;
}

/** A custom entry of `data`, with no parent, as one line. */
function customLine(id: string, data: string): string {
	const entry = { type: "custom", customType: "cover", id, parentId: null, timestamp: TIMESTAMP, data };
	return `${JSON.stringify(entry)}\n`;
}

/** Session `id`'s header and `count` custom entries of `bytes` copies of `fill`. */
function entries(id: string, fill: string, count: number, bytes: number): string[] {
	return [
		sessionHeader(id),
		...Array.from({ length: count }, (_, n) => customLine(`${fill}${n}`, fill.repeat(bytes))),
	];
}

/** What a chunked read of `file` from byte `from`, with its first `head` bytes, covered, read to its end. */
async function readCovered(
	storage: SqlSessionStorage,
	file: string,
	from: number,
	head: number,
): Promise<SessionReadCover> {
	let cover: SessionReadCover | undefined;
	for await (const item of storage.readChunksWithHead!(file, from, head)) {
		if (!(item instanceof Uint8Array)) cover ??= item.cover;
	}
	if (!cover?.complete) throw new Error(`the read of ${file} gave no complete cover`);
	return cover;
}

/** Where each stored part of `file` starts, and its length in bytes, in order. */
async function storedParts(db: LeaseDb, file: string): Promise<Array<{ at: number; len: number }>> {
	const len = {
		sqlite: "length(cast(content AS blob))",
		postgres: "octet_length(content)",
		mysql: "length(content)",
	}[db.adapter];
	const rows = await db.sql(
		`SELECT start_offset AS at, ${len} AS len FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
		[file],
	);
	return rows.map(row => ({ at: Number(row.at), len: Number(row.len) }));
}

/**
 * The most bytes one answer among `rows` returns, every column of every row counted: a string's UTF-8 bytes, a
 * buffer's bytes, and an integer as the most it takes as decimal text (20 bytes, a sign and 19 digits), which a
 * driver may answer it as. A query of several statements answers one result each.
 */
function answerBytes(rows: SqlSessionStorageResult): number {
	const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows];
	let most = 0;
	for (const result of results) {
		let bytes = 0;
		for (const row of result as Array<Record<string, unknown>>) {
			for (const value of Object.values(row)) {
				if (typeof value === "string") bytes += Buffer.byteLength(value);
				else if (value instanceof Uint8Array) bytes += value.byteLength;
				else if (typeof value === "number" || typeof value === "bigint") bytes += 20;
			}
		}
		most = Math.max(most, bytes);
	}
	return most;
}

/**
 * The cover check of `file` on a store of `db` whose every statement `longest` measures, for the chunked read from
 * byte `from` with its first `head` bytes made right before it: whether it holds, the items the read covered, the
 * most bytes one of the check's statements returned in its strings and buffers, and the most one returned in all
 * ({@link answerBytes}), with whether each stays within {@link READ_PAGE_BYTES}.
 */
async function measuredCheck(
	db: LeaseDb,
	file: string,
	from: number,
	head: number,
): Promise<{
	holds: boolean;
	items: number;
	largest: string;
	bytes: number;
	bounded: boolean;
	answer: number;
	whole: boolean;
}> {
	const longest = new Longest();
	let measuring = false;
	let answer = 0;
	const reader = await db.open({
		claims: false,
		wrap: client =>
			recordClient(client, longest, undefined, (_query, rows) => {
				if (measuring) answer = Math.max(answer, answerBytes(rows));
			}),
	});
	const cover = await readCovered(reader, file, from, head);
	longest.reset();
	measuring = true;
	const holds = await sessionSnapshotHolds(file, reader, { kind: "cover", cover });
	measuring = false;
	return {
		holds,
		items: cover.items.length,
		largest: longest.what,
		bytes: longest.bytes,
		bounded: longest.bytes <= READ_PAGE_BYTES,
		answer,
		whole: answer <= READ_PAGE_BYTES,
	};
}

/** The SHA-256 in hex of `at` in decimal, ":" and `bytes`: the digest of a part at `at`, as a read covers it. */
function partDigestHex(at: number, bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(`${at}:`).update(bytes).digest("hex");
}

/**
 * Most bytes one statement of a chunked read or of the cover check may return: a page of the session's bytes, and
 * each row's start and length, which a driver may give as text, and the path it is stored under, which every row of
 * those reads says. A page of the SQLite cover check stops at this bound with every column of every row counted
 * ({@link answerBytes}), however long the path and however many parts the page spans.
 */
const READ_PAGE_BYTES = PAGE_BYTES + 4 * KiB;

/**
 * A chunked read of `file` from byte `from` on `storage`: the bytes it gave and, with no `limit`, what it covered;
 * with `limit`, at most that many bytes.
 */
async function chunkedRead(
	storage: SqlSessionStorage,
	file: string,
	from: number,
	limit?: number,
): Promise<{ bytes: Buffer; cover?: SessionReadCover }> {
	const chunks: Uint8Array[] = [];
	if (limit !== undefined) {
		for await (const item of storage.readChunks(file, from, "stored", limit)) {
			if (item instanceof Uint8Array) chunks.push(item);
		}
		return { bytes: Buffer.concat(chunks) };
	}
	let cover: SessionReadCover | undefined;
	for await (const item of storage.readChunksWithHead!(file, from, 0)) {
		if (item instanceof Uint8Array) chunks.push(item);
		else cover ??= item.cover;
	}
	return { bytes: Buffer.concat(chunks), cover };
}

/** Whether `rows` is a page of stored parts (`start_offset` and `content`): the rows of the check's pages. */
function isPartsPage(rows: SqlSessionStorageResult): boolean {
	return (
		Array.isArray(rows) &&
		rows.length > 0 &&
		rows.every(row => isRecord(row) && "start_offset" in row && "content" in row && !("k" in row))
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL session cover check (${adapter})`, () => {
		// A load of a long session must not cost a statement's answer past 16 MiB, whose limit a supported line of
		// 5 MiB, appended alone, would break at a page's end where pages bound only where parts start.
		it(
			"a 5 MiB line appended alone across the first page's end: no statement of the check returns more than 12 MiB, and the check holds",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const file = db.dir.join("sessions", "crossing.jsonl");
				const first = entries("cover-crossing", "a", 19, 635_000);
				const before = Buffer.byteLength(first.join(""));
				await writer.writeLinesAtomic(file, first, { expectedSize: null });
				const added = customLine("b0", "b".repeat(5 * MiB));
				const addedBytes = Buffer.byteLength(added);
				await appendLines(writer, file, [added]);
				const parts = await storedParts(db, file);

				const check = await measuredCheck(db, file, 500, 4096);
				// The appended line is one part of its own, from before the first page's end (12 MiB from the part at 0)
				// to past it.
				expect({
					last: parts.at(-1),
					crosses: before < PAGE_BYTES && before + addedBytes > PAGE_BYTES,
					...check,
				}).toMatchObject({ last: { at: before, len: addedBytes }, crosses: true, holds: true, bounded: true });
			},
			TIMEOUT,
		);
	});
}

describe("SQL session cover check pages, every byte counted (sqlite)", () => {
	// A header and 24 parts of 512 KiB: the first page spans 12 MiB over all 25 parts, and its answer says the path
	// 25 times. The two sessions differ only in the path they are stored under.
	it(
		"25 parts in one page under a 276-byte path: no statement of the check returns more than 12 MiB and 4 KiB in all, as under a 26-byte path, and the check holds",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const files = ["/cover-bound/control.jsonl", `/cover-bound/${"workdir/".repeat(31)}long-path.jsonl`];
			const part = `${"x".repeat(PAGE_BYTES / 24 - 1)}\n`;
			const observed: unknown[] = [];
			for (const file of files) {
				await writer.writeText(file, sessionHeader(`cover-bound-${observed.length}`));
				await appendLines(
					writer,
					file,
					Array.from({ length: 24 }, () => part),
				);
				const parts = await storedParts(db, file);
				const { holds, items, answer, whole } = await measuredCheck(db, file, 0, 0);
				observed.push({ pathBytes: Buffer.byteLength(file), parts: parts.length, items, holds, answer, whole });
			}
			expect(observed).toEqual(
				files.map(file => ({
					pathBytes: Buffer.byteLength(file),
					parts: 25,
					items: 25,
					holds: true,
					answer: expect.any(Number),
					whole: true,
				})),
			);
		},
		TIMEOUT,
	);

	// 600 parts of 32 KiB, 19 MB, under a path of over 2 KiB: a page of 12 MiB spans about 380 parts, whose paths
	// alone come to 800 KB. Each page stops at the bound, and the next one starts where it stopped.
	it(
		"600 parts of 32 KiB under a 2 KiB path: no statement of the check returns more than 12 MiB and 4 KiB in all, and the check holds",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const file = `/cover-bound/${"workdir/".repeat(256)}many-parts.jsonl`;
			await writer.writeText(file, sessionHeader("cover-bound-many"));
			await appendLines(
				writer,
				file,
				Array.from({ length: 600 }, (_, n) => `${String(n % 10).repeat(32 * KiB - 1)}\n`),
			);
			const parts = await storedParts(db, file);
			const { holds, items, answer, whole } = await measuredCheck(db, file, 0, 0);
			expect({ pathBytes: Buffer.byteLength(file), parts: parts.length, items, holds, answer, whole }).toEqual({
				pathBytes: Buffer.byteLength(file),
				parts: 601,
				items: 601,
				holds: true,
				answer: expect.any(Number),
				whole: true,
			});
		},
		TIMEOUT,
	);

	// A line of 13 MiB appended alone, one part longer than a page, under a path of over 8 KiB: a slice of 12 MiB
	// with that path is past the bound on its own, so a page spans less where the path is long.
	it(
		"a 13 MiB line appended alone under an 8 KiB path: no statement of the check returns more than 12 MiB and 4 KiB in all, and the check holds",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const file = `/cover-bound/${"workdir/".repeat(1024)}long-line.jsonl`;
			await writer.writeText(file, sessionHeader("cover-bound-line"));
			const line = customLine("long-line", "l".repeat(13 * MiB));
			await appendLines(writer, file, [line]);
			const parts = await storedParts(db, file);
			const { holds, items, answer, whole } = await measuredCheck(db, file, 0, 0);
			expect({
				pathBytes: Buffer.byteLength(file),
				last: parts.at(-1)?.len,
				items,
				holds,
				answer,
				whole,
			}).toEqual({
				pathBytes: Buffer.byteLength(file),
				last: Buffer.byteLength(line),
				items: 2,
				holds: true,
				answer: expect.any(Number),
				whole: true,
			});
		},
		TIMEOUT,
	);

	// A store older than parts kept a session's bytes in its row's own content, so such a row can hold more than a
	// page. The check reads that content in slices, each within the bound with the path, as it reads a long part.
	it(
		"a session row an older store wrote, 13 MiB of its own content under an 8 KiB path: no statement of the check returns more than 12 MiB and 4 KiB in all, as for the same bytes in parts, and the check holds",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const dir = `/cover-own/${"workdir/".repeat(1024)}`;
			const [inParts, inRow] = [`${dir}parts.jsonl`, `${dir}old-row.jsonl`];
			const [header, line] = [sessionHeader("cover-own"), customLine("own", "o".repeat(13 * MiB))];
			const size = Buffer.byteLength(header + line);
			// The control: this release's store, whose rows keep none of the session's bytes in their own content.
			await writer.writeText(inParts, header);
			await appendLines(writer, inParts, [line]);
			// The row an older store wrote: every byte of the session in its own content, and no part.
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
				inRow,
				header + line,
				1,
				size,
			]);
			const observed: unknown[] = [];
			for (const file of [inParts, inRow]) {
				const [row] = await db.sql(`SELECT length(cast(content AS blob)) AS own FROM ${db.table} WHERE path = @1`, [
					file,
				]);
				const parts = (await storedParts(db, file)).length;
				for (const [from, head] of [
					[0, 0],
					[500, 4096],
				] as const) {
					const { holds, answer, whole } = await measuredCheck(db, file, from, head);
					observed.push({ own: Number(row?.own), parts, from, holds, answer, whole });
				}
			}
			const held = { holds: true, answer: expect.any(Number), whole: true };
			expect(observed).toEqual([
				{ own: 0, parts: 2, from: 0, ...held },
				{ own: 0, parts: 2, from: 500, ...held },
				{ own: size, parts: 0, from: 0, ...held },
				{ own: size, parts: 0, from: 500, ...held },
			]);
		},
		TIMEOUT,
	);
});

/**
 * A path of 504 characters and 1,944 bytes in UTF-8 (four bytes a character between its ends): MySQL's `path` column
 * holds 512 characters, and this is about as long as a path there goes in bytes.
 */
const LONG_PATH = `/cover-items/${"𐍈".repeat(480)}/name.jsonl`;
/** Lines {@link storeItems} appends, each alone, so each is a part of its own. */
const ITEM_LINES = 6500;
/** How long a case that stores {@link ITEM_LINES} parts, one append each, may take. */
const ITEMS_TIMEOUT = 600_000;
/** Starts each statement of PostgreSQL's and MySQL's check that reads a page of its items past its first statement. */
const ITEMS_PAGE = "SELECT 'h' AS k, 0 AS o, ";
/** The first statement of PostgreSQL's and MySQL's check, and of SQLite's. */
const COVER_FIRST = "SELECT 's' AS k, ";
const OVERLAP = "a client's rows overlap in the window the statement read";

/** Line `n` of {@link storeItems}: 31 copies of its last digit and a newline, 32 bytes. */
function itemLine(n: number): string {
	return `${String(n % 10).repeat(31)}\n`;
}

/** Store `file` as session `id`'s header, then {@link ITEM_LINES} lines appended alone: as many parts and one more. */
async function storeItems(writer: SqlSessionStorage, file: string, id: string): Promise<void> {
	await writer.writeText(file, sessionHeader(id));
	await appendLines(
		writer,
		file,
		Array.from({ length: ITEM_LINES }, (_, n) => itemLine(n)),
	);
}

/**
 * `client` behind a wrapper whose answers `change` may replace: those of the client's own statements, its
 * transactions' and each connection's it reserves, where the store sends its PostgreSQL statements and runs MySQL's
 * read snapshots.
 */
function changingClient(
	client: SqlSessionStorageClient,
	change: (query: string, rows: SqlSessionStorageResult) => SqlSessionStorageResult,
): SqlSessionStorageClient {
	const exec = async (
		executor: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
	): Promise<SqlSessionStorageResult> => change(query, await executor.unsafe(query, values));
	const changing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => exec(executor, query, values),
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client, query, values),
		transaction: callback => client.transaction(transaction => callback(changing(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, changing),
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url || adapter === "sqlite")(
		`SQL session cover check statements, every byte counted (${adapter})`,
		() => {
			// 6,501 parts under a path of 1,944 bytes: a row per part, each with its digest and the path, comes to 13 MB.
			// The check's first statement stops at the bound, and the items past it come in pages.
			it(
				"6501 parts under a 1,944-byte path: no statement of the check returns more than 12 MiB and 4 KiB in all, as under a 26-byte path, and the check holds",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					const files = ["/cover-items/control.jsonl", LONG_PATH];
					const observed: unknown[] = [];
					for (const file of files) {
						await storeItems(writer, file, `cover-items-${observed.length}`);
						const parts = await storedParts(db, file);
						const { holds, items, answer, whole } = await measuredCheck(db, file, 0, 0);
						observed.push({
							pathBytes: Buffer.byteLength(file),
							parts: parts.length,
							items,
							holds,
							answer,
							whole,
						});
					}
					expect(observed).toEqual(
						[26, 1944].map(pathBytes => ({
							pathBytes,
							parts: ITEM_LINES + 1,
							items: ITEM_LINES + 1,
							holds: true,
							answer: expect.any(Number),
							whole: true,
						})),
					);
				},
				ITEMS_TIMEOUT,
			);

			// The pages read the state the first statement read, in one snapshot with it. Between the first statement
			// and the first page another connection puts the last part back as the read covered it and changes a part
			// the first statement read: a check whose statements each read on their own would find every item as the
			// read covered it.
			it(
				"a write committed between the check's first statement and its first page of items: the page reads the state the first statement read",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					await storeItems(writer, LONG_PATH, "cover-items-snapshot");
					const parts = await storedParts(db, LONG_PATH);
					const second = parts[1]!;
					const last = parts.at(-1)!;
					let race: (() => Promise<void>) | undefined;
					let pages = 0;
					const reader = await db.open({
						claims: false,
						wrap: client =>
							recordClient(client, new Longest(), async query => {
								if (!query.startsWith(ITEMS_PAGE)) return;
								pages++;
								const run = race;
								race = undefined;
								await run?.();
							}),
					});
					const setPart = (at: number, content: string) =>
						db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2 AND start_offset = @3`, [
							content,
							LONG_PATH,
							at,
						]);
					const proof = { kind: "cover" as const, cover: await readCovered(reader, LONG_PATH, 0, 0) };
					const holds = () => sessionSnapshotHolds(LONG_PATH, reader, proof);
					const before = await holds();
					const pagedBefore = pages > 0;
					// The last part changed: the store no longer holds what the read covered.
					await setPart(last.at, `${"y".repeat(31)}\n`);
					const changed = !(await holds());
					pages = 0;
					let raced = false;
					race = async () => {
						await setPart(last.at, itemLine(ITEM_LINES - 1));
						await setPart(second.at, `${"z".repeat(31)}\n`);
						raced = true;
					};
					const after = await holds();
					const pagedAfter = pages > 0;
					// Both parts back as the read covered them: the check holds again.
					await setPart(second.at, itemLine(0));
					const restored = await holds();
					expect({
						lens: [second.len, last.len],
						before,
						pagedBefore,
						changed,
						raced,
						pagedAfter,
						after,
						restored,
					}).toEqual({
						lens: [32, 32],
						before: true,
						pagedBefore: true,
						changed: true,
						raced: true,
						pagedAfter: true,
						after: false,
						restored: true,
					});
				},
				ITEMS_TIMEOUT,
			);

			// A title of 60,000 bytes leaves no room for items beside it in the first statement: that statement answers
			// the session row alone, and every item comes in pages.
			it(
				"a 60,000-byte title beside 6501 parts under a 1,944-byte path: no statement of the check returns more than 12 MiB and 4 KiB in all, and the check holds",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					await storeItems(writer, LONG_PATH, "cover-items-title");
					await db.sql(
						`UPDATE ${db.table} SET title = @1, title_source = @2, title_updated_at = @3 WHERE path = @4`,
						["t".repeat(60_000), "user", TIMESTAMP, LONG_PATH],
					);
					const stored = await db.row(LONG_PATH);
					const { holds, items, answer, whole } = await measuredCheck(db, LONG_PATH, 0, 0);
					expect({ title: stored?.title?.length, items, holds, answer, whole }).toEqual({
						title: 60_000,
						items: ITEM_LINES + 1,
						holds: true,
						answer: expect.any(Number),
						whole: true,
					});
				},
				ITEMS_TIMEOUT,
			);

			// Each page of items starts past the last item the check has, so the check reads every item once and ends: a
			// client's page that answers an item again is refused, not read as a session that holds it twice.
			it(
				"a client whose first page of items answers again the last item the first statement gave: the check is refused",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					await storeItems(writer, LONG_PATH, "cover-items-again");
					let armed = false;
					let repeated = 0;
					let lastItem: Record<string, unknown> | undefined;
					const reader = await db.open({
						claims: false,
						wrap: client =>
							changingClient(client, (query, rows) => {
								if (query.startsWith(COVER_FIRST) && rows.length > 0)
									lastItem = rows.at(-1) as Record<string, unknown>;
								if (!armed || !query.startsWith(ITEMS_PAGE) || !lastItem) return rows;
								armed = false;
								repeated++;
								return [lastItem, ...rows];
							}),
					});
					const control = await reader.readStoredCover!(LONG_PATH, 0, 0);
					armed = true;
					const refused = await reader.readStoredCover!(LONG_PATH, 0, 0).then(
						cover => `read ${cover?.items.length} items`,
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
					expect({ items: control?.items.length, repeated, refused }).toEqual({
						items: ITEM_LINES + 1,
						repeated: 1,
						refused: expect.stringContaining(`${OVERLAP}: readCoverItems.ord`),
					});
				},
				ITEMS_TIMEOUT,
			);
		},
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL session chunked read pages (${adapter})`, () => {
		// The pages of a chunked read reach 1, 2, 4 and 8 MiB past where the last one stopped, then 12 MiB. After a
		// header and 26 lines of 1 MiB, each a part of its own, a line appended alone at 26 MiB past the header starts
		// inside the fifth page, which runs from 15 to 27 MiB past it: where pages hold whole parts by where they start,
		// that page holds eleven parts of 1 MiB and the whole line, past 16 MiB for a line of 5 MiB.
		for (const lineBytes of [5 * MiB + 100, 6 * MiB]) {
			it(
				`a ${lineBytes}-byte line appended alone inside a page: no statement of a read returns more than 12 MiB, and the read gives the stored bytes and the digest of each part whole`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					const file = db.dir.join("sessions", "chunks-crossing.jsonl");
					const header = sessionHeader("chunks-crossing");
					const lines = [header, ...Array.from({ length: 26 }, () => `${"a".repeat(MiB - 1)}\n`)];
					await writer.writeLinesAtomic(file, lines, { expectedSize: null });
					const line = `${"b".repeat(lineBytes - 1)}\n`;
					await appendLines(writer, file, [line]);
					const stored = Buffer.from(lines.join("") + line, "utf8");
					const size = stored.byteLength;
					const lineAt = size - lineBytes;
					const parts = await storedParts(db, file);

					const longest = new Longest();
					const reader = await db.open({ claims: false, wrap: client => recordClient(client, longest) });
					const reads: unknown[] = [];
					let cover: SessionReadCover | undefined;
					// Whole, with what it covered; to 100 bytes short of the end; from inside the line.
					const ranges: Array<{ from: number; limit?: number }> = [
						{ from: 0 },
						{ from: 0, limit: size - 100 },
						{ from: lineAt + 3 * MiB },
					];
					for (const { from, limit } of ranges) {
						longest.reset();
						const read = await chunkedRead(reader, file, from, limit);
						cover ??= read.cover;
						const end = limit === undefined ? size : from + limit;
						reads.push({
							from,
							limit,
							same: read.bytes.equals(stored.subarray(from, end)),
							bounded: longest.bytes <= READ_PAGE_BYTES,
							largest: longest.what,
							bytes: longest.bytes,
						});
					}
					const digests = (cover?.items ?? []).map(item => ({
						kind: item.kind,
						at: item.at,
						digest: item.digest,
					}));
					expect({ last: parts.at(-1), reads, complete: cover?.complete, digests }).toMatchObject({
						last: { at: lineAt, len: lineBytes },
						reads: [
							{ from: 0, same: true, bounded: true },
							{ from: 0, limit: size - 100, same: true, bounded: true },
							{ from: lineAt + 3 * MiB, same: true, bounded: true },
						],
						complete: true,
						digests: parts.map(({ at, len }) => ({
							kind: "r",
							at,
							digest: partDigestHex(at, stored.subarray(at, at + len)),
						})),
					});
				},
				TIMEOUT,
			);
		}
	});
}

describe("SQLite session cover pages", () => {
	// A line appended alone is one part of its own length, whatever its length: past a page, its slices are what
	// keep each answer within the bound, and its digest must still be the one a chunked read computes of it whole.
	it(
		"a part longer than a page, cut inside a character at the page's end, comes back in slices of at most 12 MiB, digested whole",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const file = db.dir.join("sessions", "long-part.jsonl");
			// 13 MiB of four-byte characters, after a header whose length puts the first page's end inside one.
			const line = customLine("c0", "😀".repeat((13 * MiB) / 4));
			const encoded = Buffer.from(line, "utf8");
			const headers = [0, 1, 2, 3].map(pad => sessionHeader("cover-long-part", `/project${"p".repeat(pad)}`));
			const header = headers.find(text => (encoded[PAGE_BYTES - Buffer.byteLength(text)]! & 0xc0) === 0x80)!;
			await writer.writeLinesAtomic(file, [header], { expectedSize: null });
			await appendLines(writer, file, [line]);
			const parts = await storedParts(db, file);

			const check = await measuredCheck(db, file, 0, 0);
			expect({ parts, ...check }).toMatchObject({
				parts: [
					{ at: 0, len: Buffer.byteLength(header) },
					{ at: Buffer.byteLength(header), len: encoded.byteLength },
				],
				holds: true,
				bounded: true,
			});
		},
		TIMEOUT,
	);

	// Another writer can store bytes that are not UTF-8. A chunked read and the check both get a part in slices of
	// bytes, which can end inside them: the read must give the bytes as stored, as every other read of the store does,
	// and both must reach the digest of the part whole, or a load of such a session never finds the store holding
	// what it read.
	it(
		"a part holding bytes that are not UTF-8 across the page's end: a chunked read gives them as stored, and the check holds for the read that covered them",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const file = db.dir.join("sessions", "not-utf8.jsonl");
			const header = sessionHeader("cover-not-utf8");
			const at = Buffer.byteLength(header);
			const line = customLine("c0", "x".repeat(13 * MiB));
			await writer.writeLinesAtomic(file, [header], { expectedSize: null });
			await appendLines(writer, file, [line]);
			// In place of four of the line's bytes, two each side of the first page's end: a four-byte character's
			// first three bytes and an "A".
			const cut = PAGE_BYTES - at - 2;
			await db.sql(
				`UPDATE ${db.table}_parts SET content = cast(substr(cast(content AS blob), 1, @1) || x'f09f9841' || ` +
					"substr(cast(content AS blob), @2) AS text) WHERE path = @3 AND start_offset = @4",
				[cut, cut + 5, file, at],
			);
			const [stored] = await db.sql(
				`SELECT hex(substr(cast(content AS blob), @1, 4)) AS bytes FROM ${db.table}_parts ` +
					"WHERE path = @2 AND start_offset = @3",
				[cut + 1, file, at],
			);
			const parts = await storedParts(db, file);
			const read = await chunkedRead(await db.open({ claims: false }), file, 0);
			const given = read.bytes
				.subarray(at + cut, at + cut + 4)
				.toString("hex")
				.toUpperCase();

			const check = await measuredCheck(db, file, 0, 0);
			expect({ stored: stored?.bytes, given, parts, ...check }).toMatchObject({
				stored: "F09F9841",
				given: "F09F9841",
				parts: [
					{ at: 0, len: at },
					{ at, len: Buffer.byteLength(line) },
				],
				holds: true,
				bounded: true,
			});
		},
		TIMEOUT,
	);

	// The check's pages are statements of their own: without one read transaction around them, a write that lands
	// between two pages gives an answer that mixes two states, which matches neither.
	for (const snapshot of [true, false]) {
		it(
			snapshot
				? "a write committed between the check's pages: its pages read the state its first statement read"
				: "control: a check whose client drops its BEGIN and COMMIT reads a mix of the two states",
			async () => {
				using dir = TempDir.createSync("@omp-cover-snapshot-");
				const url = `sqlite:${dir.join("sessions.sqlite")}`;
				const readerSql = new SQL(url);
				const writerSql = new SQL(url);
				try {
					// WAL: the writer commits while the check's read transaction holds its snapshot, instead of waiting.
					const mode = (await readerSql.unsafe("PRAGMA journal_mode = WAL", [])) as SqlSessionStorageResult;
					expect(mode).toEqual([{ journal_mode: "wal" }]);
					const table = "omp_cover_snapshot";
					const file = "/sessions/snapshot.jsonl";
					// Every "a" of a run of 100 turned into a "b", in every part: as many bytes, other content.
					const rewrite = `UPDATE ${table}_parts SET content = replace(content, ?1, ?2) WHERE path = ?3`;
					const writer = await SqlSessionStorage.create({ client: writerSql, table, claims: false });
					await writer.writeText(file, sessionHeader("snapshot", dir.path()));
					await writer.drain();
					const handle = writer.openWriter(file);
					for (let n = 0; n < 30; n++) await handle.append(customLine(`p${n}`, "a".repeat(600_000)));
					await handle.close();
					await writer.drain();

					let interleave = false;
					const order: string[] = [];
					const tapped: SqlSessionStorageClient = {
						options: { adapter: "sqlite" },
						transaction: async () => {
							throw new Error("The SQLite store sends its transaction statements itself");
						},
						unsafe: async (query, values) => {
							if (interleave && !snapshot && /^(BEGIN|COMMIT)$/.test(query)) return [];
							const rows = (await readerSql.unsafe(query, values)) as SqlSessionStorageResult;
							if (interleave && isPartsPage(rows)) {
								order.push(`page ${order.filter(step => step.startsWith("page")).length + 1}`);
								if (order.length === 1) {
									await writerSql.unsafe(rewrite, ["a".repeat(100), "b".repeat(100), file]);
									order.push("committed");
								}
							}
							return rows;
						},
					};
					const reader = await SqlSessionStorage.create({ client: tapped, table, claims: false });
					const readCover = reader.readStoredCover!;
					const old = await readCover(file, 500, 4096);
					interleave = true;
					const raced = await readCover(file, 500, 4096);
					interleave = false;
					const now = await readCover(file, 500, 4096);
					// A part runs across the first page's end (12 MiB from the part the check starts at), so the write
					// lands while the check is inside it.
					const stored = (await readerSql.unsafe(
						`SELECT start_offset AS at, length(cast(content AS blob)) AS len FROM ${table}_parts ` +
							"WHERE path = ?1 ORDER BY start_offset",
						[file],
					)) as Array<{ at: number | bigint; len: number | bigint }>;
					const parts = stored.map(part => ({ at: Number(part.at), len: Number(part.len) }));
					const edge = Math.max(...parts.filter(part => part.at <= 500).map(part => part.at)) + PAGE_BYTES;
					const text = JSON.stringify(raced);
					const state = text === JSON.stringify(old) ? "old" : text === JSON.stringify(now) ? "new" : "mixed";
					const items = old?.items.length ?? 0;
					expect({
						order,
						crosses: parts.some(part => part.at < edge && part.at + part.len > edge),
						// Every answer has an item for each of the 30 appended parts, and the three have as many.
						items: [raced?.items.length, now?.items.length].map(count => count === items),
						many: items > 30,
						changed: JSON.stringify(now) !== JSON.stringify(old),
						state,
					}).toEqual({
						order: ["page 1", "committed", "page 2"],
						crosses: true,
						items: [true, true],
						many: true,
						changed: true,
						state: snapshot ? "old" : "mixed",
					});
				} finally {
					await readerSql.end();
					await writerSql.end();
				}
			},
			TIMEOUT,
		);
	}

	/**
	 * A client wrapper that runs `race` once, right after the first statement, once armed, whose rows are stored parts
	 * (`start_offset` and `content`): the first page of the check's parts.
	 */
	function pageRace() {
		let armed: (() => Promise<void>) | undefined;
		let ran = false;
		const exec = async (
			executor: SqlSessionStorageTransaction,
			query: string,
			values: unknown[] | undefined,
		): Promise<SqlSessionStorageResult> => {
			const result = await executor.unsafe(query, values);
			const race = armed;
			if (race && isPartsPage(result)) {
				armed = undefined;
				ran = true;
				await race();
			}
			return result;
		};
		return {
			get ran() {
				return ran;
			},
			wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: { ...client.options, filename: "" },
				unsafe: (query, values) => exec(client, query, values),
				transaction: callback =>
					client.transaction(transaction =>
						callback({ unsafe: (query, values) => exec(transaction, query, values) }),
					),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({ unsafe: (query, values) => exec(connection, query, values) })),
			}),
			arm(race: () => Promise<void>) {
				armed = race;
			},
		};
	}

	// In the store's own journal mode: a write another connection makes right after the check's first page, which
	// changes a part of that page and puts a part of a later page back as the read read it. A check whose pages read
	// one state sees the state before that write, where the later part differs, or the write waits for it; a check
	// that read each page on its own would find every part as the read read it.
	it(
		"a write after the check's first page that puts back what a later page reads: the check does not hold",
		async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			const writer = await db.open({ claims: false });
			const race = pageRace();
			const file = db.dir.join("sessions", "s-root.jsonl");
			// Parts of about 1.25 MiB, so a part starts before the 12 MiB page edge and ends after it.
			const lines = paddedTranscript("0aaa0000-0000-7000-8000-000000000002", "pages", "a", 15, 1.25 * MiB);
			await appendLines(writer, file, lines);
			const reader = await db.open({ claims: false, wrap: race.wrap });
			const raw = new Database(db.dsn.replace(/^sqlite:\/\//, ""));
			try {
				raw.exec("PRAGMA busy_timeout = 300");
				const partsTable = `${db.table}_parts`;
				const parts = raw
					.query<{ at: number; len: number }, [string]>(
						`SELECT start_offset AS at, length(CAST(content AS BLOB)) AS len FROM ${partsTable} ` +
							"WHERE path = ? ORDER BY start_offset",
					)
					.all(file);
				const own = raw
					.query<{ len: number }, [string]>(
						`SELECT length(CAST(content AS BLOB)) AS len FROM ${db.table} WHERE path = ?`,
					)
					.get(file);
				if (!own) throw new Error(`no session row for ${file}`);
				// The part a read from byte 0 starts at (DialectQueries.readCover's `o`), and the first page's end.
				const o = Math.max(-1, ...parts.filter(part => part.at <= own.len).map(part => part.at));
				const edge = Math.max(0, o) + PAGE_BYTES;
				const straddles = parts.some(part => part.at < edge && part.at + part.len > edge);
				const p1 = parts.find(part => part.at > Math.max(0, o) && part.at + part.len < edge && part.len > 64 * KiB);
				const p2 = parts.findLast(part => part.at >= edge && part.len > 64 * KiB);
				if (!p1 || !p2) throw new Error(`no parts to change: ${JSON.stringify({ o, edge, parts })}`);
				const contentOf = (at: number): string => {
					const part = raw
						.query<{ content: string }, [string, number]>(
							`SELECT content FROM ${partsTable} WHERE path = ? AND start_offset = ?`,
						)
						.get(file, at);
					if (!part) throw new Error(`no part at ${at}`);
					return part.content;
				};
				// One "a" in the second half of `text` turned into a "b": as many bytes, other content.
				const flipped = (text: string): string => {
					const index = text.indexOf("a".repeat(8), Math.floor(text.length / 2));
					if (index < 0) throw new Error("no run to flip");
					return `${text.slice(0, index + 4)}b${text.slice(index + 5)}`;
				};
				const p1a = contentOf(p1.at);
				const p2a = contentOf(p2.at);
				const update = raw.query<unknown, [string, string, number]>(
					`UPDATE ${partsTable} SET content = ? WHERE path = ? AND start_offset = ?`,
				);
				const setPart = (at: number, content: string) => update.run(content, file, at);
				// The read (state S1: both parts as written), and what it covered.
				const proof = { kind: "cover" as const, cover: await readCovered(reader, file, 0, 0) };
				const holdsNow = () => sessionSnapshotHolds(file, reader, proof);
				const control = { unchanged: await holdsNow(), p2Changed: false };
				// S0: the second page's part changed; the store no longer holds what was read.
				setPart(p2.at, flipped(p2a));
				control.p2Changed = !(await holdsNow());
				// Right after the check's first page: another connection writes S2 (the first page's part changed, the
				// second page's part back as read) in one transaction. A check whose pages read one state sees S0 or
				// S2, never S1.
				let raced = "not run";
				race.arm(async () => {
					try {
						raw.exec("BEGIN IMMEDIATE");
						setPart(p1.at, flipped(p1a));
						setPart(p2.at, p2a);
						raw.exec("COMMIT");
						raced = "committed";
					} catch (error) {
						raced = `refused: ${error instanceof Error ? error.message : String(error)}`;
						try {
							raw.exec("ROLLBACK");
						} catch {}
					}
				});
				const holdsAfterRace = await holdsNow();
				console.log(`check after a write between its pages: ${JSON.stringify({ raced, holdsAfterRace, o, edge })}`);
				expect({ straddles, control, raceRan: race.ran, holdsAfterRace }).toEqual({
					straddles: true,
					control: { unchanged: true, p2Changed: true },
					raceRan: true,
					holdsAfterRace: false,
				});
			} finally {
				raw.close();
			}
		},
		TIMEOUT,
	);
});
