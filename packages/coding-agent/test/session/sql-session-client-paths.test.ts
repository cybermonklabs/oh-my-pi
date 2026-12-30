import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

/**
 * A client's rows that belong to another file, or that leave a file's session row out: a part of one session moved
 * into another session's read, with the very offset and length that read's own part has, and a read whose parts
 * arrive without their session row. A count of bytes and a tiling of them pass both, since the moved part tiles the
 * window exactly as the file's own would and a dropped session row reads as a file the store does not hold. So
 * every row of a one-file read says the path it is stored under, each read refuses a row of another path, and an
 * answer that holds a part of a file without that file's session row is refused rather than read as an absent file.
 *
 * The worst of the two is an append's: the header rule reads the bytes before the append, and a prefix part from
 * another session would write THAT session's id onto this file's row, under which later reads find the wrong
 * transcript.
 */

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e71";
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e72";
const file = `/sessions/paths/${id}.jsonl`;
const otherFile = `/sessions/paths/${otherId}.jsonl`;
const base = transcript(id, "journal one");
const otherBase = transcript(otherId, "journal two");
const line = (lineId: string, content: string) =>
	`${JSON.stringify({ type: "message", id: lineId, message: { role: "user", content } })}\n`;
const first = line("aa", "alpha");
// The other file's line at the same offset, of the same length: a row of it fits where `first`'s row goes.
const otherFirst = line("bb", "bravo");
const sizeOfBase = Buffer.byteLength(base);
const sizeOfPart = Buffer.byteLength(first);
const body = base + first;
const otherBody = otherBase + otherFirst;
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

const READ_FULL = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, content,");
// Each read's statement with its rows' `path` and without, so a fault lands on a store that reads none as well.
const READ_RANGE = (query: string) => /^SELECT kind, start_offset, want, bytes, size(, path)? FROM \(/.test(query);
const READ_SLICES = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN");
const READ_FROM = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE");
const READ_HEADS = (query: string) => query.startsWith("SELECT 0 AS kind, path, 0 AS start_offset,");
// A chunked read's start, its session row first (`lead_at` 0), and its pages (`readParts`), whole or up to a limit.
const READ_CHUNKS_START = (query: string) => query.startsWith("SELECT 0 AS lead_at, byte_len, ");
const READ_PARTS = (query: string) => /^SELECT start_offset, .+? AS len, /.test(query);

const outcome = <T>(run: Promise<T>) =>
	run.then(
		value => ({ value }),
		(error: unknown) => ({ refused: String(error) }),
	);

/** Whether `row` is one of `file`'s rows: a one-file read's row from a store that projects no `path` is. */
const ofFile = (row: Row) => row.path === undefined || row.path === file;

/** The rows of a part of `file`, as each read names its byte column. */
const partsOf = (rows: Row[], bytes: (row: Row) => unknown) =>
	rows.filter(row => Number(row.kind) === 1 && ofFile(row) && bytes(row) !== null);

interface Case {
	name: string;
	statement: (query: string) => boolean;
	/**
	 * The rows as a client that moved a part in from `otherFile`, or dropped the session row, answers them; `undefined`
	 * for an answer the change has no row to make in (a page that does not hold the part), which goes on unchanged.
	 */
	change: (rows: Row[]) => Row[] | undefined;
	read: (reader: SqlSessionStorage) => Promise<unknown>;
	intact: unknown;
	refusal: string;
}

/**
 * `file`'s part at `sizeOfBase` answered as `otherFile`'s row there: that file's path and its line, as long as
 * `first`, in the column's own type. The read asked for one file, and the row is the other's.
 */
const fromOtherFile = (rows: Row[], column: string, expected: string[]): Row[] => {
	const bytes = (row: Row) => (typeof row[column] === "string" ? Buffer.from(String(row[column])) : row[column]);
	const parts = partsOf(rows, bytes);
	expect(parts.map(row => textOf(bytes(row)))).toEqual(expected);
	const moved = parts.at(-1);
	expect(moved && textOf(bytes(moved))).toBe(first);
	return rows.map(row =>
		row === moved
			? {
					...row,
					path: otherFile,
					[column]: typeof row[column] === "string" ? otherFirst : Buffer.from(otherFirst),
				}
			: row,
	);
};

/** The session row (kind 0) answered as a part (kind 1), in the type the driver gave the column. */
const sessionRowAsPart = (rows: Row[]): Row[] => {
	const sessions = rows.filter(row => Number(row.kind) === 0 && ofFile(row));
	expect(sessions).toHaveLength(1);
	const asPart = (kind: unknown) => (typeof kind === "string" ? "1" : typeof kind === "bigint" ? 1n : 1);
	return rows.map(row => (row === sessions[0] ? { ...row, kind: asPart(row.kind) } : row));
};

/** The same rows with the session row (kind 0) dropped, its parts left as they are. */
const withoutSessionRow = (rows: Row[]): Row[] => {
	const sessions = rows.filter(row => Number(row.kind) === 0);
	expect(sessions).toHaveLength(1);
	return rows.filter(row => row !== sessions[0]);
};

const cases: Case[] = [
	{
		name: "a whole read with a part under another file's path",
		statement: READ_FULL,
		change: rows => fromOtherFile(rows, "content", [base, first]),
		read: reader => reader.readText(file),
		intact: body,
		refusal: `${FOREIGN}: readFull.path`,
	},
	{
		name: "a whole read whose session row is left out",
		statement: READ_FULL,
		change: withoutSessionRow,
		read: reader => reader.readText(file),
		intact: body,
		refusal: `${NO_SESSION}: readFull.kind`,
	},
	{
		name: "a head and tail read with a part under another file's path",
		statement: READ_SLICES,
		change: rows => fromOtherFile(rows, "head", [base, first]),
		read: async reader => (await reader.readTextSlices(file, bodySize, 0))[0],
		intact: body,
		refusal: `${FOREIGN}: readSlices.path`,
	},
	{
		name: "a head and tail read whose session row is left out",
		statement: READ_SLICES,
		change: withoutSessionRow,
		read: async reader => (await reader.readTextSlices(file, bodySize, 0))[0],
		intact: body,
		refusal: `${NO_SESSION}: readSlices.kind`,
	},
	{
		name: "a byte range with a part under another file's path",
		statement: READ_RANGE,
		change: rows => fromOtherFile(rows, "bytes", [first]),
		read: async reader => {
			if (!reader.readBytesRange) throw new Error("this store reads no byte range");
			return textOf(await reader.readBytesRange(file, sizeOfBase, sizeOfPart));
		},
		intact: first,
		refusal: `${FOREIGN}: readRange.path`,
	},
	{
		name: "a read from an offset with a part under another file's path",
		statement: READ_FROM,
		change: rows => fromOtherFile(rows, "bytes", [first]),
		read: reader => reader.readTextFrom(file, sizeOfBase),
		intact: { text: first, size: bodySize },
		refusal: `${FOREIGN}: readFrom.path`,
	},
	{
		name: "a read from an offset whose session row is left out",
		statement: READ_FROM,
		change: withoutSessionRow,
		read: reader => reader.readTextFrom(file, sizeOfBase),
		intact: { text: first, size: bodySize },
		refusal: `${NO_SESSION}: readFrom.kind`,
	},
	{
		name: "a batched head read whose session row is left out, its part left in",
		statement: READ_HEADS,
		change: rows => {
			const sessions = rows.filter(row => Number(row.kind) === 0 && ofFile(row));
			expect(sessions).toHaveLength(1);
			expect(partsOf(rows, row => row.head)).toHaveLength(2);
			return rows.filter(row => row !== sessions[0]);
		},
		read: async reader => Array.from(await reader.readTextHeads([file, otherFile], bodySize)).sort(),
		intact: [
			[file, body],
			[otherFile, otherBody],
		],
		refusal: `${NO_SESSION}: readHeads.kind`,
	},
];

// A session row answered as a part: a valid kind, wrong for the row. Each read then holds parts of the file and no
// session row, and refuses, rather than leave the file out of a head read or read it as not there.
const range = async (reader: SqlSessionStorage) => {
	if (!reader.readBytesRange) throw new Error("this store reads no byte range");
	return textOf(await reader.readBytesRange(file, sizeOfBase, sizeOfPart));
};
cases.push(
	{
		name: "a batched head read whose session row is answered as a part",
		statement: READ_HEADS,
		change: sessionRowAsPart,
		read: async reader => Array.from(await reader.readTextHeads([file], bodySize)).sort(),
		intact: [[file, body]],
		refusal: `${NO_SESSION}: readHeads.kind`,
	},
	{
		name: "a whole read whose session row is answered as a part",
		statement: READ_FULL,
		change: sessionRowAsPart,
		read: reader => reader.readText(file),
		intact: body,
		refusal: `${NO_SESSION}: readFull.kind`,
	},
	{
		name: "a read from an offset whose session row is answered as a part",
		statement: READ_FROM,
		change: sessionRowAsPart,
		read: reader => reader.readTextFrom(file, sizeOfBase),
		intact: { text: first, size: bodySize },
		refusal: `${NO_SESSION}: readFrom.kind`,
	},
	{
		name: "a byte range whose session row is answered as a part",
		statement: READ_RANGE,
		change: sessionRowAsPart,
		read: range,
		intact: first,
		refusal: `${NO_SESSION}: readRange.kind`,
	},
	{
		name: "a head and tail read whose session row is answered as a part",
		statement: READ_SLICES,
		change: sessionRowAsPart,
		read: reader => reader.readTextSlices(file, sizeOfBase, sizeOfPart),
		intact: [base, first],
		refusal: `${NO_SESSION}: readSlices.kind`,
	},
);

/** `file` as a chunked read (`readChunks`) with no head yields it: whole, or up to `limit` bytes. */
const chunks = async (reader: SqlSessionStorage, limit?: number) => {
	const out: Uint8Array[] = [];
	for await (const item of reader.readChunks(file, 0, "stored", limit)) if (item instanceof Uint8Array) out.push(item);
	return Buffer.concat(out).toString("utf8");
};

/** A column's text, whether the driver gave it as text or as bytes; `undefined` for anything else. */
const textIn = (value: unknown) =>
	typeof value === "string" ? value : ArrayBuffer.isView(value) ? textOf(value) : undefined;

/**
 * The page row of `file`'s part at `sizeOfBase` answered as `otherFile`'s row there: that file's path and its line,
 * as long as `first`, in the column's own type (PostgreSQL answers a part the page holds whole as its text, in
 * `content`; the others as bytes, in `bytes`). `undefined` for a page that does not hold the part.
 */
const pageFromOtherFile = (rows: Row[]): Row[] | undefined => {
	const column = (row: Row) => (row.content === null || row.content === undefined ? "bytes" : "content");
	const moved = rows.filter(row => ofFile(row) && textIn(row[column(row)]) === first);
	if (moved.length === 0) return undefined;
	expect(moved).toHaveLength(1);
	const swap = (value: unknown) => (typeof value === "string" ? otherFirst : Buffer.from(otherFirst));
	const at = column(moved[0]);
	return rows.map(row => (row === moved[0] ? { ...row, path: otherFile, [at]: swap(row[at]) } : row));
};

/**
 * The chunked read's session row, its `lead_at` 0 row, beside the row of the session's first part (`lead_at` 1 plus
 * its start, here 1): a read with no head reaches no part, so that row says only where the part starts and its path.
 */
const chunkSessionRow = (rows: Row[]): Row => {
	expect(rows.map(row => [Number(row.lead_at), row.path])).toEqual([
		[0, file],
		[1, file],
	]);
	return rows[0];
};

// The chunked read a session load takes (`readChunks`, with no head): its first statement, the session row and,
// beside it, the row of the session's first part; then its pages of parts. Each row says its path, and the part's
// row there means an answer that leaves the session row out holds a part of the file, which the read refuses rather
// than call the file not there.
cases.push(
	{
		name: "a chunked read with a part under another file's path",
		statement: READ_PARTS,
		change: pageFromOtherFile,
		read: reader => chunks(reader),
		intact: body,
		refusal: `${FOREIGN}: readParts.path`,
	},
	{
		name: "a chunked read with a limit with a part under another file's path",
		statement: READ_PARTS,
		change: pageFromOtherFile,
		read: reader => chunks(reader, bodySize),
		intact: body,
		refusal: `${FOREIGN}: readParts.path`,
	},
	{
		name: "a chunked read whose session row answers another file's path",
		statement: READ_CHUNKS_START,
		change: rows => {
			const session = chunkSessionRow(rows);
			return rows.map(row => (row === session ? { ...row, path: otherFile } : row));
		},
		read: reader => chunks(reader),
		intact: body,
		refusal: `${FOREIGN}: readChunksStart.path`,
	},
	{
		name: "a chunked read whose session row is left out",
		statement: READ_CHUNKS_START,
		change: rows => {
			const session = chunkSessionRow(rows);
			return rows.filter(row => row !== session);
		},
		read: reader => chunks(reader),
		intact: body,
		refusal: `${NO_SESSION}: readChunksStart.lead_at`,
	},
	{
		name: "a chunked read whose session row is answered as a part",
		statement: READ_CHUNKS_START,
		change: rows => {
			const session = chunkSessionRow(rows);
			// A part's `lead_at`, in the type the driver gave the column.
			const asPart = (at: unknown) => (typeof at === "string" ? "1" : typeof at === "bigint" ? 1n : 1);
			return rows.map(row => (row === session ? { ...row, lead_at: asPart(row.lead_at) } : row));
		},
		read: reader => chunks(reader),
		intact: body,
		refusal: `${NO_SESSION}: readChunksStart.lead_at`,
	},
	{
		name: "a chunked read whose first statement answers its first part's row twice",
		statement: READ_CHUNKS_START,
		change: rows => {
			chunkSessionRow(rows);
			return [...rows, rows[1]];
		},
		read: reader => chunks(reader),
		intact: body,
		refusal: "a client's rows overlap in the window the statement read: readChunksStart.lead_at",
	},
);

/**
 * Parts a delete left under a path with no session row, as the store's rows hold them (no client changes a row): each
 * read selects a part only beside its session row, so a file whose session row is gone reads as not there, and a head
 * read leaves it out, rather than refuse its leftover parts as a client's answer.
 */
const orphanReads: Array<{
	name: string;
	read: (reader: SqlSessionStorage) => Promise<unknown>;
	absent: { value: unknown } | { refused: string };
}> = [
	{
		name: "a batched head read",
		read: async reader => Array.from(await reader.readTextHeads([file, otherFile], bodySize)).sort(),
		absent: { value: [[otherFile, otherBase]] },
	},
	{
		name: "a whole read",
		read: reader => reader.readText(file),
		absent: { refused: expect.stringContaining("ENOENT") },
	},
	{
		name: "a head and tail read",
		read: reader => reader.readTextSlices(file, bodySize, sizeOfPart),
		absent: { refused: expect.stringContaining("ENOENT") },
	},
	{
		name: "a read from an offset",
		read: reader => reader.readTextFrom(file, sizeOfBase),
		absent: { refused: expect.stringContaining("ENOENT") },
	},
	{ name: "a byte range", read: range, absent: { refused: expect.stringContaining("ENOENT") } },
	{ name: "a chunked read", read: reader => chunks(reader), absent: { refused: expect.stringContaining("ENOENT") } },
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a client's rows from another file (${adapter})`, () => {
		for (const test of cases) {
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
								const out = test.change(rows);
								if (out === undefined) return rows;
								changed++;
								return out;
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
				await writer.writeText(otherFile, otherBase);
				await writer.drain();
				const reader = await db.open({ claims: false });
				// The control: the file reads whole while its session row is there; the reader's index now holds it.
				expect(await reader.readText(file)).toBe(body);
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [file]);
				const left = await db.sql(`SELECT start_offset FROM ${db.table}_parts WHERE path = @1`, [file]);
				expect(left.map(row => Number(row.start_offset)).sort((a, b) => a - b)).toEqual([0, sizeOfBase]);
				expect(await db.row(file)).toBeUndefined();
				const observed = await outcome(orphan.read(reader));
				expect(observed).toEqual(orphan.absent);
			}, 60_000);
		}

		// PostgreSQL's append statement applies the header rule itself on a UTF8 database; a LATIN1 one sends this
		// same ASCII header through the rule the store applies after it, the one the other databases run.
		const appendUrl = adapter === "postgres" ? process.env.OMP_TEST_SQL_POSTGRES_LATIN1_URL : url;
		describe.skipIf(!appendUrl)("an append through the store's own header rule", () => {
			it("refuses a prefix part that belongs to another session", async () => {
				await using db = await openLeaseDb(adapter, appendUrl ?? "");
				const writer = await db.open({ claims: false });
				// Two sessions whose headers are cut at the same byte, past each one's id and before its line ends: each
				// file's first part has the offset and the length of the other's, so only the path and the bytes (the
				// session id in them) tell them apart.
				const cut = 90;
				const head = base.slice(0, cut);
				const rest = base.slice(cut);
				const otherHead = otherBase.slice(0, cut);
				expect(Buffer.byteLength(head)).toBe(Buffer.byteLength(otherHead));
				expect([head.includes(id), otherHead.includes(otherId), head.includes("\n")]).toEqual([true, true, false]);
				await writer.writeText(file, head);
				await writer.writeText(otherFile, otherHead);
				await writer.drain();
				const [stolen] = await db.sql(`SELECT path, start_offset, content FROM ${db.table}_parts WHERE path = @1`, [
					otherFile,
				]);
				expect(stolen).toMatchObject({ path: otherFile, content: otherHead });
				const idsOf = async (path: string) =>
					(await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [path])).map(
						row => row.session_id,
					);
				expect(await idsOf(file)).toEqual([]);
				let armed = false;
				let prefixReads = 0;
				let changed = 0;
				const storage = await db.open({
					claims: false,
					wrap: client =>
						clientWithRows(client, (query, rows) => {
							if (!READ_SLICES(query) || !query.includes("AS head_want")) return rows;
							const parts = rows.filter(row => Number(row.kind) === 1);
							expect(parts).toHaveLength(1);
							expect(textOf(parts[0].head)).toBe(armed ? head : otherHead);
							prefixReads++;
							if (!armed) return rows;
							changed++;
							// The other session's part, as that file's row holds it: the same offset, the same
							// length, another path and another session id in its bytes.
							return rows.map(row =>
								row === parts[0]
									? {
											...row,
											path: stolen.path,
											start_offset: stolen.start_offset,
											head: Buffer.from(String(stolen.content)),
										}
									: row,
							);
						}),
				});
				// The control: the same append through the same client, before a row is changed.
				await appendText(storage, otherFile, otherBase.slice(cut));
				expect(await idsOf(otherFile)).toEqual([otherId]);
				expect((await db.row(otherFile))?.content).toBe(otherBase);
				armed = true;
				const appended = await outcome(appendText(storage, file, rest).then(() => "committed"));
				const persisted = await db.row(file);
				expect({
					appended,
					ids: await idsOf(file),
					stored: persisted?.content,
					prefixReads,
					changed,
				}).toEqual({
					appended: { refused: expect.stringContaining(`${FOREIGN}: readSlices.path`) },
					// The append rolls back with its id row: no session id, and the file's bytes as they were.
					ids: [],
					stored: head,
					prefixReads: 2,
					changed: 1,
				});
			}, 60_000);
		});
	});
}
