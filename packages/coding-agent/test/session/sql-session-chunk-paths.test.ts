import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

/**
 * A client's rows of a chunked read and of the cover check that belong to another file, or that leave the file's
 * session row out. A chunked read's first statement reads the session row with the parts of its first bytes, its
 * pages read the parts after them, and the cover check reads the session row with an item per part (on SQLite, its
 * parts in pages of their own). A part of another session moved into one of these answers, with the very offset and
 * length this file's part has, tiles the read as this file's would and hands the caller that session's bytes, or
 * their digest, as this file's; and an answer whose session row was dropped, or sent as a part, reads as a file the
 * store does not hold. So every row of these reads says the path it is stored under, each read refuses a row of
 * another path, and the first statement and the cover check refuse an answer that holds parts of a file without its
 * session row rather than read it as an absent file.
 */

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e71";
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e72";
const file = `/sessions/chunks/${id}.jsonl`;
const otherFile = `/sessions/chunks/${otherId}.jsonl`;
const base = transcript(id, "journal one");
const otherBase = transcript(otherId, "journal two");
const line = (lineId: string, content: string) =>
	`${JSON.stringify({ type: "message", id: lineId, message: { role: "user", content } })}\n`;
const first = line("aa", "alpha");
// The other file's line at the same offset, of the same length: a row of it fits where `first`'s row goes.
const otherFirst = line("bb", "bravo");
const sizeOfBase = Buffer.byteLength(base);
const body = base + first;
const bodySize = Buffer.byteLength(body);

const FOREIGN = "a client's row answers another path than the one the statement read";
const NO_SESSION = "a client's rows hold a part of a file without its session row";

type Row = Record<string, unknown>;

function clientWithRows(client: SqlSessionStorageClient, alter: (query: string, rows: Row[]) => Row[]) {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			return alter(query, result as unknown as Row[]) as unknown as typeof result;
		},
	});
	return {
		options: client.options,
		unsafe: wrap(client).unsafe,
		transaction: callback => client.transaction(handle => callback(wrap(handle))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	} satisfies SqlSessionStorageClient;
}

async function appendText(storage: SqlSessionStorage, path: string, text: string) {
	const writer = storage.openWriter(path);
	await writer.append(text);
	await writer.close();
	await storage.drain();
}

function textOf(value: unknown): string {
	if (!ArrayBuffer.isView(value)) throw new Error("the probe did not see a byte view");
	return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
}

/** An item's digest as the store takes it: the SHA-256 in hex of its offset in decimal, ":" and its bytes. */
const digestOf = (at: number, text: string) =>
	new Bun.CryptoHasher("sha256").update(`${at}:`).update(text).digest("hex");

// Each read's statement, with its rows' `path` and without, so a fault lands on a store that reads none as well.
const CHUNKS_START = (query: string) => query.startsWith("SELECT 0 AS lead_at, byte_len, ");
const CHUNKS_PAGE = (query: string) => /^SELECT start_offset, .+? AS len, /.test(query);
const COVER = (query: string) => query.startsWith("SELECT 's' AS k, ");
// SQLite's cover page, also as one that stops at its byte bound (the slices of its parts within a running sum).
const COVER_PAGE = (query: string) =>
	/^SELECT start_offset, (substr\(|content, path FROM \(SELECT )/.test(query) && !CHUNKS_PAGE(query);

const outcome = <T>(run: Promise<T>) =>
	run.then(
		value => ({ value }),
		(error: unknown) => ({ refused: String(error) }),
	);

/**
 * `file`'s row at `sizeOfBase` answered as `otherFile`'s row there, with that file's `value` in `column`. A row from a
 * store that projects no `path` is `file`'s.
 */
const moved = (rows: Row[], pick: (row: Row) => boolean, column: string, value: (like: unknown) => unknown) => {
	const at = rows.filter(row => (row.path === undefined || row.path === file) && pick(row));
	expect(at).toHaveLength(1);
	return rows.map(row => (row === at[0] ? { ...row, path: otherFile, [column]: value(row[column]) } : row));
};

/** A byte column's value of `text` in the type the driver gave the column: text where it gave text. */
const bytesLike = (text: string) => (like: unknown) => (typeof like === "string" ? text : Buffer.from(text));

/** A chunked read of `file` from byte 0 with its first `bodySize` bytes: the head it gave, then its bytes. */
async function chunked(reader: SqlSessionStorage): Promise<{ head: string | undefined; text: string }> {
	let head: string | undefined;
	const bytes: Uint8Array[] = [];
	for await (const item of reader.readChunksWithHead!(file, 0, bodySize)) {
		if (item instanceof Uint8Array) bytes.push(item);
		else head ??= item.head === undefined ? undefined : textOf(item.head);
	}
	return { head, text: Buffer.concat(bytes).toString("utf8") };
}

/** The cover check of `file` from byte 0 with no head: its size and items. */
async function covered(reader: SqlSessionStorage) {
	const cover = await reader.readStoredCover!(file, 0, 0);
	return cover && { size: cover.size, items: cover.items };
}

interface Case {
	name: string;
	/** Only on these databases, where the read sends this statement. */
	on?: SqlSessionStorageAdapter[];
	statement: (query: string) => boolean;
	/** The rows as a client that moved a part in from `otherFile`, or dropped the session row, answers them. */
	change: (rows: Row[]) => Row[];
	read: (reader: SqlSessionStorage) => Promise<unknown>;
	intact: unknown;
	refusal: string;
}

const chunkedIntact = { head: body, text: body };
const coverIntact = {
	size: bodySize,
	items: [
		{ kind: "r", at: 0, digest: digestOf(0, base) },
		{ kind: "r", at: sizeOfBase, digest: digestOf(sizeOfBase, first) },
	],
};
const leadAt = (row: Row) => Number(row.lead_at);

const cases: Case[] = [
	{
		name: "a chunked read's first statement with a part of its head under another file's path",
		statement: CHUNKS_START,
		change: rows => moved(rows, row => leadAt(row) === 1 + sizeOfBase, "lead_row", bytesLike(otherFirst)),
		read: chunked,
		intact: chunkedIntact,
		refusal: `${FOREIGN}: readChunksStart.path`,
	},
	{
		name: "a chunked read's first statement whose session row is left out, its head's parts left in",
		statement: CHUNKS_START,
		change: rows => {
			const sessions = rows.filter(row => leadAt(row) === 0);
			expect([sessions.length, rows.length]).toEqual([1, 3]);
			return rows.filter(row => row !== sessions[0]);
		},
		read: chunked,
		intact: chunkedIntact,
		refusal: `${NO_SESSION}: readChunksStart.lead_at`,
	},
	{
		name: "a chunked read's first statement whose session row is answered as a part",
		statement: CHUNKS_START,
		change: rows => {
			const sessions = rows.filter(row => leadAt(row) === 0);
			expect(sessions).toHaveLength(1);
			// A part's `lead_at`, in the type the driver gave the column.
			const asPart = (kind: unknown) => (typeof kind === "string" ? "1" : typeof kind === "bigint" ? 1n : 1);
			return rows.map(row => (row === sessions[0] ? { ...row, lead_at: asPart(row.lead_at) } : row));
		},
		read: chunked,
		intact: chunkedIntact,
		refusal: `${NO_SESSION}: readChunksStart.lead_at`,
	},
	{
		name: "a chunked read's page with a part under another file's path",
		statement: CHUNKS_PAGE,
		change: rows => {
			const at = rows.filter(row => Number(row.start_offset) === sizeOfBase);
			expect(at).toHaveLength(1);
			// PostgreSQL answers a part the page holds whole as its text, the others as bytes.
			const column = typeof at[0].content === "string" ? "content" : "bytes";
			return moved(rows, row => Number(row.start_offset) === sizeOfBase, column, bytesLike(otherFirst));
		},
		read: chunked,
		intact: chunkedIntact,
		refusal: `${FOREIGN}: readParts.path`,
	},
	{
		name: "a cover check with a part's item under another file's path",
		on: ["postgres", "mysql"],
		statement: COVER,
		change: rows =>
			moved(
				rows,
				row => row.k === "r" && Number(row.o) === sizeOfBase,
				"d",
				() => digestOf(sizeOfBase, otherFirst),
			),
		read: covered,
		intact: coverIntact,
		refusal: `${FOREIGN}: readCover.path`,
	},
	{
		name: "a cover check's page with a part under another file's path",
		on: ["sqlite"],
		statement: COVER_PAGE,
		change: rows => moved(rows, row => Number(row.start_offset) === sizeOfBase, "content", bytesLike(otherFirst)),
		read: covered,
		intact: coverIntact,
		refusal: `${FOREIGN}: readCoverParts.path`,
	},
	{
		name: "a cover check whose session row is left out, its items left in",
		on: ["postgres", "mysql"],
		statement: COVER,
		change: rows => {
			const sessions = rows.filter(row => row.k === "s");
			expect([sessions.length, rows.length]).toEqual([1, 3]);
			return rows.filter(row => row !== sessions[0]);
		},
		read: covered,
		intact: coverIntact,
		refusal: `${NO_SESSION}: readCover.k`,
	},
	{
		name: "a cover check whose session row is answered as an item",
		statement: COVER,
		change: rows => {
			const sessions = rows.filter(row => row.k === "s");
			expect(sessions).toHaveLength(1);
			return rows.map(row => (row === sessions[0] ? { ...row, k: "r" } : row));
		},
		read: covered,
		intact: coverIntact,
		refusal: `${NO_SESSION}: readCover.k`,
	},
];

/**
 * Parts a delete left under a path with no session row, as the store's rows hold them (no client changes a row): the
 * first statement and the cover check read a part only beside its session row, so a file whose session row is gone
 * reads as not there, rather than refuse its leftover parts as a client's answer.
 */
const orphanReads: Array<{
	name: string;
	read: (reader: SqlSessionStorage) => Promise<unknown>;
	absent: { value: unknown } | { refused: string };
}> = [
	{ name: "a chunked read with its head", read: chunked, absent: { refused: expect.stringContaining("ENOENT") } },
	{ name: "a cover check", read: covered, absent: { value: undefined } },
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a client's chunked and cover rows from another file (${adapter})`, () => {
		for (const test of cases) {
			if (test.on && !test.on.includes(adapter)) continue;
			it(
				test.name,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					await writer.writeText(file, base);
					await appendText(writer, file, first);
					await writer.writeText(otherFile, otherBase);
					await appendText(writer, otherFile, otherFirst);
					await writer.drain();
					const parts = await db.sql(
						`SELECT path, start_offset, content FROM ${db.table}_parts ORDER BY path, start_offset`,
						[],
					);
					expect(parts.map(row => [row.path, Number(row.start_offset), row.content])).toEqual([
						[file, 0, base],
						[file, sizeOfBase, first],
						[otherFile, 0, otherBase],
						[otherFile, sizeOfBase, otherFirst],
					]);
					let armed = false;
					let changed = 0;
					const reader = await db.open({
						claims: false,
						wrap: client =>
							clientWithRows(client, (query, rows) => {
								if (!armed || !test.statement(query)) return rows;
								changed++;
								return test.change(rows);
							}),
					});
					// The control: the same read through the same client, before a row is changed.
					expect(await test.read(reader)).toEqual(test.intact);
					armed = true;
					const observed = await outcome(test.read(reader));
					expect({ changed, observed }).toEqual({
						changed: 1,
						observed: { refused: expect.stringContaining(test.refusal) },
					});
				},
				60_000,
			);
		}

		for (const orphan of orphanReads) {
			it(`${orphan.name} of a file whose session row is gone and whose parts are left reads no file`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				await writer.writeText(file, base);
				await appendText(writer, file, first);
				await writer.drain();
				const reader = await db.open({ claims: false });
				// The control: the file reads whole while its session row is there; the reader's index now holds it.
				expect(await chunked(reader)).toEqual(chunkedIntact);
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [file]);
				const left = await db.sql(`SELECT start_offset FROM ${db.table}_parts WHERE path = @1`, [file]);
				expect(left.map(row => Number(row.start_offset)).sort((a, b) => a - b)).toEqual([0, sizeOfBase]);
				expect(await db.row(file)).toBeUndefined();
				expect(await outcome(orphan.read(reader))).toEqual(orphan.absent);
			}, 60_000);
		}
	});
}
