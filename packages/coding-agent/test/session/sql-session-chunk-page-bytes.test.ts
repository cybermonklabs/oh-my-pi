/**
 * The statements of a chunked read of a SQL-stored session (`readChunks`), every column of every row counted (the
 * session's bytes, the path each row says it is stored under, the title and the numbers beside them):
 *
 * - No page returns more than 12 MiB and 4 KiB, whatever length the path has and however many parts the page spans:
 *   a page of many parts under a long path stops at that bound, the next one starts where it stopped, and the read
 *   still gives the stored bytes, with a limit and from inside the session too.
 * - A session an older version of this store wrote into its row, longer than that bound, comes in as many statements
 *   as its bound needs: the first holds as much of the row's own content as the bound leaves room for beside its
 *   path, its title and its numbers, and each next one the next piece of it.
 * - A read that asks for the session's first bytes too (`readChunksWithHead`) counts them in its first statement's
 *   bound, with each of their parts' path and start: a read of those bytes that cannot fit (thousands of parts under
 *   a path of kilobytes) is refused by name rather than fetched past the bound.
 * - A part longer than a page under a path longer than the 4 KiB beside the page's bytes comes in slices that span
 *   that much less of the session, so the first slice of each page stays within the bound too.
 *
 * Runs on SQLite always, and on PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL`
 * name a throwaway database.
 */
import { describe, expect, it } from "bun:test";
import type { SqlSessionStorage, SqlSessionStorageResult } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { Longest, recordClient } from "../helpers/longest-value";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

const KiB = 1024;
const MiB = 1024 * KiB;
/** Most bytes one statement of a chunked read may return: a page of 12 MiB of the session, and 4 KiB beside it. */
const READ_PAGE_BYTES = 12 * MiB + 4 * KiB;
const TIMEOUT = 300_000;
/**
 * A path of 512 characters, MySQL's most, of 2,021 UTF-8 bytes: each row of a part says it, so a page of 6 KiB parts
 * that spans 12 MiB of the session says it 2,048 times.
 */
const LONG_PATH = `/s/${"😀".repeat(503)}.jsonl`;
const SHORT_PATH = "/sessions/page/short.jsonl";
/**
 * A path of 8 KiB, past what MySQL holds (512 characters): PostgreSQL and SQLite store it, and each row of a part says
 * it, twice the 4 KiB a statement keeps beside a page of the session's bytes.
 */
const HUGE_PATH = `/s/${"p".repeat(8 * KiB)}.jsonl`;
/** The session's first bytes the reads of a session's start ask for (`SESSION_HEADER_PROBE_BYTES`). */
const HEAD_BYTES = 4 * KiB;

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

/** One line of the session of exactly `bytes` bytes, newline included. */
function line(n: number, bytes: number): string {
	const head = `{"n":${n},"s":"`;
	return `${head}${"x".repeat(bytes - head.length - 3)}"}\n`;
}

/**
 * Store `file` as a session row of `rowContent` (its own content, as an older version wrote it) with `parts` after
 * it, each a part of its own, and `title` when given: straight into the tables, as many parts as a session of that
 * many appended lines holds. Its stored bytes.
 */
async function seed(
	db: LeaseDb,
	file: string,
	rowContent: string,
	parts: string[],
	title?: { title: string; source: string; updatedAt: string },
): Promise<Buffer> {
	// The store makes its tables.
	await db.open({ claims: false });
	const stored = Buffer.from(rowContent + parts.join(""), "utf8");
	await db.sql(
		`INSERT INTO ${db.table} (path, content, mtime_ms, title, title_source, title_updated_at, byte_len) ` +
			"VALUES (@1, @2, @3, @4, @5, @6, @7)",
		[file, rowContent, 1, title?.title ?? null, title?.source ?? null, title?.updatedAt ?? null, stored.length],
	);
	let at = Buffer.byteLength(rowContent);
	for (let first = 0; first < parts.length; first += 100) {
		const batch = parts.slice(first, first + 100);
		const values: unknown[] = [];
		for (const part of batch) {
			values.push(file, at, part);
			at += Buffer.byteLength(part);
		}
		await db.sql(
			`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES ` +
				batch.map((_, n) => `(@${3 * n + 1}, @${3 * n + 2}, @${3 * n + 3})`).join(", "),
			values,
		);
	}
	return stored;
}

/**
 * The chunked reads of `file` through a store of `db` whose every statement is measured: for each `from` and
 * `limit`, whether the read gave the stored bytes there, and the most bytes one of its statements returned
 * ({@link answerBytes}), with whether that stays within {@link READ_PAGE_BYTES}.
 */
async function measuredReads(
	db: LeaseDb,
	file: string,
	stored: Buffer,
	reads: Array<{ from: number; limit?: number }>,
): Promise<Array<{ from: number; limit?: number; same: boolean; answer: number; within: boolean }>> {
	let answer = 0;
	const reader: SqlSessionStorage = await db.open({
		claims: false,
		wrap: client =>
			recordClient(client, new Longest(), undefined, (_query, rows) => {
				answer = Math.max(answer, answerBytes(rows));
			}),
	});
	const measured = [];
	for (const { from, limit } of reads) {
		answer = 0;
		const chunks: Uint8Array[] = [];
		for await (const item of reader.readChunks(file, from, "stored", limit)) {
			if (item instanceof Uint8Array) chunks.push(item);
		}
		const end = limit === undefined ? stored.length : Math.min(stored.length, from + limit);
		const same = Buffer.concat(chunks).equals(stored.subarray(from, end));
		measured.push({ from, limit, same, answer, within: answer <= READ_PAGE_BYTES });
	}
	return measured;
}

/**
 * The chunked reads of `file` that ask for its first {@link HEAD_BYTES} bytes too (`readChunksWithHead`), through a
 * store of `db` whose every statement is measured: for each `from`, whether the read gave the stored bytes from there
 * and the stored first bytes, the most bytes one of its statements returned ({@link answerBytes}) with whether that
 * stays within {@link READ_PAGE_BYTES}, and the message of a read that failed.
 */
async function measuredHeadReads(
	db: LeaseDb,
	file: string,
	stored: Buffer,
	froms: number[],
): Promise<Array<{ from: number; same: boolean; head: boolean; answer: number; within: boolean; refused?: string }>> {
	let answer = 0;
	const reader: SqlSessionStorage = await db.open({
		claims: false,
		wrap: client =>
			recordClient(client, new Longest(), undefined, (_query, rows) => {
				answer = Math.max(answer, answerBytes(rows));
			}),
	});
	const read = reader.readChunksWithHead;
	if (!read) throw new Error("the SQL store reads a session with its first bytes");
	const measured = [];
	for (const from of froms) {
		answer = 0;
		const chunks: Uint8Array[] = [];
		let head: Uint8Array | undefined;
		let refused: string | undefined;
		try {
			for await (const item of read(file, from, HEAD_BYTES)) {
				if (item instanceof Uint8Array) chunks.push(item);
				else head = item.head;
			}
		} catch (err) {
			refused = err instanceof Error ? err.message : String(err);
		}
		const first = stored.subarray(0, Math.min(stored.length, HEAD_BYTES));
		measured.push({
			from,
			same: refused === undefined && Buffer.concat(chunks).equals(stored.subarray(from)),
			head: head !== undefined && Buffer.from(head).equals(first),
			answer,
			within: answer <= READ_PAGE_BYTES,
			...(refused === undefined ? {} : { refused }),
		});
	}
	return measured;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL session chunked read statements, every byte counted (${adapter})`, () => {
		// A header and 6,000 lines of 6 KiB, each a part of its own, 36 MiB, under a path of 2 KiB: a page that spans
		// 12 MiB of the session holds 2,048 parts and says the path 2,048 times, 4 MiB past the session's bytes.
		it(
			"6,000 parts of 6 KiB under a 2 KiB path: no statement of a read returns more than 12 MiB and 4 KiB, and each read gives the stored bytes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lines = Array.from({ length: 6_000 }, (_, n) => line(n, 6 * KiB));
				const stored = await seed(db, LONG_PATH, "", [line(-1, 200), ...lines]);
				const reads = [
					{ from: 0 },
					{ from: 0, limit: stored.length - 100 },
					{ from: Math.floor(stored.length / 2) + 7 },
				];
				const measured = await measuredReads(db, LONG_PATH, stored, reads);
				expect(measured).toEqual(
					reads.map(read => ({ ...read, same: true, answer: expect.any(Number), within: true })),
				);
				// The control of the instrument: the whole read's pages came near the bound, so a page that passed it
				// would have been seen.
				expect(measured[0]!.answer).toBeGreaterThan(12 * MiB - 64 * KiB);
			},
			TIMEOUT,
		);

		// The control of the row above: 100 parts of 6 KiB under a short path, one page of 600 KiB, which every
		// version of the read returns within the bound; the instrument passes it, and the read gives the stored bytes.
		it(
			"100 parts of 6 KiB under a short path: one page within the bound, and the read gives the stored bytes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const lines = Array.from({ length: 100 }, (_, n) => line(n, 6 * KiB));
				const stored = await seed(db, SHORT_PATH, "", [line(-1, 200), ...lines]);
				const measured = await measuredReads(db, SHORT_PATH, stored, [{ from: 0 }]);
				expect(measured).toEqual([{ from: 0, same: true, answer: expect.any(Number), within: true }]);
				expect(measured[0]!.answer).toBeGreaterThan(100 * 6 * KiB);
			},
			TIMEOUT,
		);

		// A session an older version wrote into its row: 13 MiB of its own content under a 2 KiB path and a title of
		// characters past ASCII, then two parts appended after it. Its first statement holds what its bound leaves
		// room for beside the path, twice, the title and the numbers; the next one the rest of the row's content.
		it(
			"a row's own 13 MiB under a 2 KiB path and a title: no statement of a read returns more than 12 MiB and 4 KiB, and each read gives the stored bytes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const rowContent = Array.from({ length: 13 * 16 }, (_, n) => line(n, 64 * KiB)).join("");
				const title = { title: "Ünïcödé € title 😀", source: "user", updatedAt: "2026-12-30T00:00:00.000Z" };
				const stored = await seed(db, LONG_PATH, rowContent, [line(-2, 300), line(-3, 400)], title);
				const reads = [{ from: 0 }, { from: 300 }, { from: 5, limit: 12 * MiB + 9 }, { from: 13 * MiB - 11 }];
				const measured = await measuredReads(db, LONG_PATH, stored, reads);
				expect(measured).toEqual(
					reads.map(read => ({ ...read, same: true, answer: expect.any(Number), within: true })),
				);
				expect(measured[0]!.answer).toBeGreaterThan(12 * MiB - 64 * KiB);
			},
			TIMEOUT,
		);

		// The row above, read with the session's first 4 KiB too, as a session's start is read: they come in the first
		// statement beside its head, so that statement holds 4 KiB less of the row's own content, and the next ones the rest.
		it(
			"a row's own 13 MiB under a 2 KiB path, read with its first 4 KiB: the first statement counts them in its bound, and each read gives the stored bytes and the first ones",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const rowContent = Array.from({ length: 13 * 16 }, (_, n) => line(n, 64 * KiB)).join("");
				const title = { title: "Ünïcödé € title 😀", source: "user", updatedAt: "2026-12-30T00:00:00.000Z" };
				const stored = await seed(db, LONG_PATH, rowContent, [line(-2, 300), line(-3, 400)], title);
				const froms = [0, 300, 13 * MiB - 11];
				const measured = await measuredHeadReads(db, LONG_PATH, stored, froms);
				expect(measured).toEqual(
					froms.map(from => ({ from, same: true, head: true, answer: expect.any(Number), within: true })),
				);
				// The control of the instrument: the first statement came near the bound, so one that passed it would show.
				expect(measured[0]!.answer).toBeGreaterThan(12 * MiB - 64 * KiB);
			},
			TIMEOUT,
		);

		// The session's first 4 KiB in 2,001 parts (2,000 lines of 2 bytes and the start of the next one) under a path of
		// 8 KiB: each part's row says the path, 16 MiB in all, which no statement of the read may return. The read is
		// refused by name, and no statement returned more than the bound. MySQL holds no path that long.
		it.skipIf(adapter === "mysql")(
			"the first 4 KiB in 2,001 parts under an 8 KiB path: the read is refused by name, and no statement returns more than 12 MiB and 4 KiB",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const parts = [...Array.from({ length: 2_000 }, () => "x\n"), line(0, 64 * KiB)];
				const stored = await seed(db, HUGE_PATH, "", parts);
				const measured = await measuredHeadReads(db, HUGE_PATH, stored, [0]);
				expect(measured).toEqual([
					{
						from: 0,
						same: false,
						head: false,
						answer: expect.any(Number),
						within: true,
						refused:
							`SqlSessionStorage: the session's first ${HEAD_BYTES} bytes, in 2001 parts under a path of ` +
							`${Buffer.byteLength(HUGE_PATH)} bytes, do not fit in a read's statement of ${READ_PAGE_BYTES} bytes`,
					},
				]);
			},
			TIMEOUT,
		);

		// The control of the row above: the same 2,001 parts under a short path fit the first statement's bound, and the
		// read gives the stored bytes and the first ones.
		it(
			"the first 4 KiB in 2,001 parts under a short path: the read gives the stored bytes and the first ones",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const parts = [...Array.from({ length: 2_000 }, () => "x\n"), line(0, 64 * KiB)];
				const stored = await seed(db, SHORT_PATH, "", parts);
				const measured = await measuredHeadReads(db, SHORT_PATH, stored, [0, 1_001]);
				expect(measured).toEqual(
					[0, 1_001].map(from => ({ from, same: true, head: true, answer: expect.any(Number), within: true })),
				);
				expect(measured[0]!.answer).toBeGreaterThan(2_000 * (Buffer.byteLength(SHORT_PATH) + 2));
			},
			TIMEOUT,
		);

		// One appended line of 13 MiB, one part, under a path of 8 KiB: a page's first slice comes whatever its length, so
		// under that path each page spans 4 KiB and the path's bytes less of the session, and no statement returns more
		// than the bound. MySQL holds no path that long.
		it.skipIf(adapter === "mysql")(
			"one part of 13 MiB under an 8 KiB path: no statement of a read returns more than 12 MiB and 4 KiB, and each read gives the stored bytes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stored = await seed(db, HUGE_PATH, "", [line(-1, 200), line(0, 13 * MiB)]);
				const reads = [{ from: 0 }, { from: 5 * MiB + 3 }, { from: 7, limit: 12 * MiB + 9 }];
				const measured = await measuredReads(db, HUGE_PATH, stored, reads);
				expect(measured).toEqual(
					reads.map(read => ({ ...read, same: true, answer: expect.any(Number), within: true })),
				);
				expect(measured[0]!.answer).toBeGreaterThan(12 * MiB - 64 * KiB);
			},
			TIMEOUT,
		);
	});
}
