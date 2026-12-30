/**
 * What a read answers when the client between the store and the database answers a statement with rows of its
 * own: a row short of the bytes its own count projects, a count that is no count (dropped, negative, text that
 * only begins with digits, beside bytes that are all there), a row left out of a window, a row answered past its
 * own substring, and a whole read whose part is empty, short, one character long or `NULL`; a size, a start or a
 * kind the client drops, answers with junk or moves, a row answered twice, and the same of the chunked read a
 * session load takes; and an append whose read of the header before it is short, drops its count or its kind, or
 * loses the row that holds that header.
 * Every row here first reads the same bytes through the same client unarmed, so a case that stopped reaching the
 * store would fail rather than pass quietly, and each arming is counted: a probe that changed no row is a probe
 * that proved nothing.
 */

import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e49";
const file = `/sessions/ic/${id}.jsonl`;
const base = transcript(id, "reader probe for eight bytes in the first part");
const extra = `${JSON.stringify({ type: "message", id: "more", message: { role: "user", content: "a second stored part" } })}\n`;
const body = Buffer.from(base + extra, "utf8");

/** The window shapes a client can answer with, as the reader's probe arms them. */
type Shape =
	| "null-zero"
	| "null-positive"
	| "short-intact"
	| "short-omitted"
	| "short-negative"
	| "short-junk"
	| "count-only-junk"
	| "range-overlong"
	| "lost-part";

/** The whole-read shapes: a part row answered empty or short, and the session row's own content answered `NULL`. */
type FullShape = "part-empty" | "part-short" | "row-null" | "part-overlong";

/** The store's refusals the rows below name; each message goes on with the read and the column it found. */
const NOT_A_COUNT = "a client's row holds no whole count of bytes where the statement projects one";
const NOT_A_KIND = "a client's row holds no row kind the statement projects";
const OVERLAP = "a client's rows overlap in the window the statement read";
const SHORT_OF_WINDOW = "a client's rows hold fewer bytes than the window the statement read";
const SHORT_OF_BYTES = "a client's row holds fewer bytes than its own count of them";
const PAST_ITS_BYTES = "a client's row holds more bytes than its own count of them";
const WITHOUT_TEXT = "a client's row has no text in a column the statement reads as text";

type Row = Record<string, unknown>;
const baseLen = Buffer.byteLength(base);

const READ_FULL = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, content,");
const READ_FROM = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE");
const READ_HEADS = (query: string) => query.startsWith("SELECT 0 AS kind, path, 0 AS start_offset, CASE");
const READ_SLICES = (query: string) =>
	query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN") && query.includes("AS tail_want");
// The range statement before this round projected neither a kind nor a start; both shapes are read, so a row here
// reaches the range read at either.
const READ_RANGE = (query: string) =>
	query.startsWith("SELECT kind, start_offset, want, bytes, size, path FROM (") ||
	query.startsWith("SELECT want, bytes, size FROM (");
// The start of a chunked read leads with the session's first bytes on the cut's page model (`lead_at`).
const CHUNKS_START = (query: string) =>
	(query.startsWith("SELECT byte_len, ") || query.startsWith("SELECT 0 AS lead_at, byte_len, ")) &&
	query.includes("AS content_len");
const CHUNKS_PAGE = (query: string) => query.startsWith("SELECT start_offset, ");

/** A store that holds `base`, then `extra` appended: two parts, at 0 and at `baseLen`, none in the row. */
async function seeded(adapter: (typeof LEASE_BACKENDS)[number]["adapter"], url: string) {
	const db = await openLeaseDb(adapter, url);
	const writer = await db.open({ claims: false });
	await writer.writeText(file, base);
	const append = writer.openWriter(file);
	await append.append(extra);
	await append.close();
	await writer.drain();
	const parts = await db.sql(`SELECT start_offset FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`, [
		file,
	]);
	expect(parts.map(row => Number(row.start_offset))).toEqual([0, baseLen]);
	return db;
}

/**
 * A reader over `db` whose first answer, once `state.armed`, to a statement `matches` picks goes through `change`,
 * which returns how many rows it changed. Only an answer it changed counts as the armed one, so `state` says
 * whether the case reached the store at all: a probe that changed no row proved nothing.
 */
async function armedReader(
	db: Awaited<ReturnType<typeof seeded>>,
	matches: (query: string) => boolean,
	change: (rows: Row[]) => number,
) {
	const state = { armed: false, statements: 0, changed: 0 };
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			if (!state.armed || state.statements > 0 || !matches(query)) return result;
			const changed = change(result as unknown as Row[]);
			if (changed > 0) {
				state.statements++;
				state.changed += changed;
			}
			return result;
		},
	});
	const reader = await db.open({ claims: false, wrap: client => clientWithReads(client, wrap) });
	return { state, reader };
}

const refusedOr = async <T>(read: () => Promise<T>) =>
	read().then(
		value => ({ value }),
		(err: unknown) => ({ refused: String(err) }),
	);

/** The rows of `rows` a statement projects for parts, and the session row, by kind. */
const partAt = (rows: Row[], start: number) =>
	rows.find(row => Number(row.kind) === 1 && Number(row.start_offset) === start);
const sessionRow = (rows: Row[]) => rows.find(row => Number(row.kind) === 0);

/** `client` with every read of a transaction and of `unsafe` passing through `wrap`. */
const clientWithReads = (
	client: SqlSessionStorageClient,
	wrap: (executor: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): SqlSessionStorageClient => ({
	options: client.options,
	unsafe: wrap(client).unsafe,
	transaction: callback => client.transaction(handle => callback(wrap(handle))),
	end: () => client.end?.() ?? Promise.resolve(),
	...reserveWrapped(client, wrap),
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a client's own rows (${adapter})`, () => {
		it.each([
			"null-zero",
			"null-positive",
			"short-intact",
			"short-omitted",
			"short-negative",
			"short-junk",
			"count-only-junk",
			"range-overlong",
			"lost-part",
		] as const)(
			"a window read of eight bytes whose rows are %s",
			async (shape: Shape) => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				await writer.writeText(file, base);
				const append = writer.openWriter(file);
				await append.append(extra);
				await append.close();
				await writer.drain();
				const parts = await db.sql(
					`SELECT start_offset FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
					[file],
				);
				expect(parts.map(row => Number(row.start_offset))).toEqual([0, Buffer.byteLength(base)]);

				let armed = false;
				let seen = 0;
				const textRead = shape === "null-zero" || shape === "null-positive";
				const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const result = await executor.unsafe(query, values);
						if (!armed) return result;
						if (textRead ? !READ_FROM(query) : !READ_RANGE(query)) return result;
						const rows = result as unknown as Record<string, unknown>[];
						const at = rows.findIndex(row =>
							textRead ? Number(row.kind) === 1 : Number(row.want) === (shape === "lost-part" ? 5 : 8),
						);
						if (at === -1) return result;
						const row = rows[at];
						if (row === undefined) return result;
						const bound = shape === "null-zero" ? 0 : shape === "lost-part" ? 5 : 8;
						if (Number(row.want) !== bound) throw new Error("the probe selected the wrong overlap");
						seen++;
						if (textRead) row.bytes = null;
						else if (shape === "lost-part") rows.splice(at, 1);
						else if (shape === "count-only-junk") row.want = "8 bytes";
						else if (shape === "range-overlong") {
							expect(ArrayBuffer.isView(row.bytes)).toBe(true);
							expect((row.bytes as Uint8Array).byteLength).toBe(8);
							row.bytes = Buffer.concat([row.bytes as Uint8Array, Buffer.from("!")]);
						} else {
							const bytes = row.bytes;
							if (!ArrayBuffer.isView(bytes) || bytes.byteLength !== 8) {
								throw new Error("the probe did not see eight bytes");
							}
							row.bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, 3);
							if (shape === "short-omitted") delete row.want;
							if (shape === "short-negative") row.want = -1;
							if (shape === "short-junk") row.want = "3 bytes";
						}
						return result;
					},
				});
				const reader = await db.open({ claims: false, wrap: client => clientWithReads(client, wrap) });
				const offset = shape === "lost-part" ? Buffer.byteLength(base) - 3 : 5;
				const size = shape === "null-zero" ? 0 : 8;
				const expected = body.subarray(offset, offset + size).toString("utf8");
				const readBytesRange = reader.readBytesRange?.bind(reader);
				if (!readBytesRange) throw new Error("this store reads no byte range");
				const read = async () =>
					textRead
						? (await reader.readTextFrom(file, offset, size)).text
						: Buffer.from(await readBytesRange(file, offset, size)).toString("utf8");
				// The control: the same read through the same client, before a row is changed.
				expect(await read()).toBe(expected);
				armed = true;
				const received = await read().then(
					text => ({ text, bytes: Buffer.byteLength(text) }),
					(err: unknown) => ({ refused: String(err) }),
				);
				expect(seen).toBe(1);
				// A window of no width projects no bytes, so a row with none of it is the statement's own empty
				// value; every other shape here hands the read fewer bytes than the window holds.
				if (shape === "null-zero") expect(received).toEqual({ text: "", bytes: 0 });
				else if (shape === "count-only-junk") {
					expect(received).toEqual({
						refused: expect.stringContaining(
							"holds no whole count of bytes where the statement projects one: readRange.bytes",
						),
					});
				} else expect(received).toEqual({ refused: expect.stringContaining("SqlSessionStorage") });
			},
			60_000,
		);

		it.each(["part-empty", "part-short", "row-null", "part-overlong"] as const)(
			"a whole read whose rows are %s",
			async (shape: FullShape) => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				await writer.writeText(file, base);
				const append = writer.openWriter(file);
				await append.append(extra);
				await append.close();
				await writer.drain();

				let armed = false;
				let seen = 0;
				const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const result = await executor.unsafe(query, values);
						if (!armed || !query.startsWith("SELECT 0 AS kind, 0 AS start_offset, content,")) return result;
						const rows = result as unknown as Record<string, unknown>[];
						const at = rows.findIndex(row =>
							shape === "row-null" ? Number(row.kind) === 0 : Number(row.kind) === 1,
						);
						if (at === -1) return result;
						const row = rows[at];
						if (row === undefined) return result;
						const content = row.content;
						// A part row must hold the text this case shortens; the session row of a session whose bytes
						// are all in parts holds the empty string its own column has, and `NULL` is not that.
						if (typeof content !== "string" || (shape !== "row-null" && content.length === 0)) {
							throw new Error("the probe did not see the row's text");
						}
						seen++;
						row.content =
							shape === "part-empty"
								? ""
								: shape === "part-short"
									? content.slice(0, 3)
									: shape === "part-overlong"
										? `${content}!`
										: null;
						return result;
					},
				});
				const reader = await db.open({ claims: false, wrap: client => clientWithReads(client, wrap) });
				// The control: the same whole read through the same client, before a row is changed.
				expect(await reader.readText(file)).toBe(body.toString("utf8"));
				armed = true;
				const received = await reader.readText(file).then(
					text => ({ text, bytes: Buffer.byteLength(text) }),
					(err: unknown) => ({ refused: String(err) }),
				);
				expect(seen).toBe(1);
				expect(received).toEqual({ refused: expect.stringContaining("SqlSessionStorage") });
			},
			60_000,
		);
	});
}

/**
 * The numbers a read takes from a client's row beside its bytes — the session's size, each part's start, each row's
 * kind — and the order it joins the rows in. Each case reads first through the same client unarmed (the control),
 * then arms one answer and counts the rows it changed, and names the refusal it expects, so a case that another
 * rule refuses for it, under another name, fails.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`the numbers, kinds and starts of a client's rows (${adapter})`, () => {
		it.each([
			["full-offset-negative", `${NOT_A_COUNT}: readFull.start_offset`],
			["full-kind-dropped", `${NOT_A_KIND}: readFull.kind`],
			["full-kind-unknown", `${NOT_A_KIND}: readFull.kind`],
			["full-size-dropped-part-empty", `${NOT_A_COUNT}: readFull.byte_len`],
			["full-offsets-swapped", ": readFull.content"],
			["full-part-twice", `${OVERLAP}: readFull.content`],
		] as const)(
			"a whole read whose rows are %s",
			async (shape, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const { state, reader } = await armedReader(db, READ_FULL, rows => {
					const first = partAt(rows, 0);
					const second = partAt(rows, baseLen);
					const session = sessionRow(rows);
					if (!first || !second || !session) return 0;
					switch (shape) {
						case "full-offset-negative":
							second.start_offset = -1;
							return 1;
						case "full-kind-dropped":
							delete session.kind;
							return 1;
						case "full-kind-unknown":
							second.kind = 3;
							return 1;
						case "full-size-dropped-part-empty":
							delete session.byte_len;
							second.content = "";
							return 2;
						case "full-offsets-swapped":
							first.start_offset = baseLen;
							second.start_offset = 0;
							return 2;
						case "full-part-twice":
							rows.push({ ...second });
							return 1;
					}
				});
				// The control: the same whole read through the same client, nothing armed.
				expect(await reader.readText(file)).toBe(body.toString("utf8"));
				state.armed = true;
				const received = await refusedOr(() => reader.readText(file));
				expect(state).toEqual({
					armed: true,
					statements: 1,
					changed: shape === "full-size-dropped-part-empty" || shape === "full-offsets-swapped" ? 2 : 1,
				});
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
				// Moved parts leave a gap after the shorter one, which now comes first: the rows do not tile the file.
				if (shape === "full-offsets-swapped" && "refused" in received) {
					expect(received.refused).toMatch(new RegExp(`(${OVERLAP}|${SHORT_OF_WINDOW}): readFull\\.content`));
				}
			},
			60_000,
		);

		it.each([
			["window-offset-negative", `${NOT_A_COUNT}: readFrom.start_offset`],
			["window-size-dropped", `${NOT_A_COUNT}: readFrom.byte_len`],
			["window-size-junk", `${NOT_A_COUNT}: readFrom.byte_len`],
			["window-kind-dropped", `${NOT_A_KIND}: readFrom.kind`],
			["window-lost-first-part", `${SHORT_OF_WINDOW}: readFrom.bytes`],
			["window-lost-second-part", `${SHORT_OF_WINDOW}: readFrom.bytes`],
		] as const)(
			"a capped text window of eight bytes whose rows are %s",
			async (shape, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const { state, reader } = await armedReader(db, READ_FROM, rows => {
					const session = sessionRow(rows);
					if (!session) return 0;
					switch (shape) {
						case "window-offset-negative": {
							const second = partAt(rows, baseLen);
							if (!second) return 0;
							second.start_offset = -1;
							return 1;
						}
						case "window-size-dropped":
							delete session.byte_len;
							return 1;
						case "window-size-junk":
							session.byte_len = "3 bytes";
							return 1;
						case "window-kind-dropped":
							delete session.kind;
							return 1;
						case "window-lost-first-part":
						case "window-lost-second-part": {
							const lost = partAt(rows, shape === "window-lost-first-part" ? 0 : baseLen);
							if (!lost) return 0;
							rows.splice(rows.indexOf(lost), 1);
							return 1;
						}
					}
				});
				// Three bytes before the second part, where the window holds bytes of both, for the cases that move or
				// lose a part; five bytes in otherwise.
				const offset =
					shape === "window-size-dropped" || shape === "window-size-junk" || shape === "window-kind-dropped"
						? 5
						: baseLen - 3;
				const expected = { text: body.subarray(offset, offset + 8).toString("utf8"), size: body.length };
				// The control: the same window through the same client, nothing armed.
				expect(await reader.readTextFrom(file, offset, 8)).toEqual(expected);
				state.armed = true;
				const received = await refusedOr(() => reader.readTextFrom(file, offset, 8));
				expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
			},
			60_000,
		);

		// A window from a negative offset takes the session row's bytes where the database's own `substr` places the
		// offset (none here: the row's own content is empty), then the parts, which must tile the file from where that
		// content ends: a part the client leaves out, or a row that drops where its content ends, is refused rather
		// than read as the window.
		it.each([
			["negative-lost-first-part", `${SHORT_OF_WINDOW}: readFrom.bytes`],
			["negative-lost-second-part", `${SHORT_OF_WINDOW}: readFrom.bytes`],
			["negative-content-len-dropped", `${NOT_A_COUNT}: readFrom.content_len`],
		] as const)(
			"a text window from a negative offset whose rows are %s",
			async (shape, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const { state, reader } = await armedReader(db, READ_FROM, rows => {
					const session = sessionRow(rows);
					if (!session) return 0;
					if (shape === "negative-content-len-dropped") {
						delete session.content_len;
						return 1;
					}
					const lost = partAt(rows, shape === "negative-lost-first-part" ? 0 : baseLen);
					if (!lost) return 0;
					rows.splice(rows.indexOf(lost), 1);
					return 1;
				});
				// The control: the same window through the same client, nothing armed.
				expect(await reader.readTextFrom(file, -4)).toEqual({ text: body.toString("utf8"), size: body.length });
				state.armed = true;
				const received = await refusedOr(() => reader.readTextFrom(file, -4));
				expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
			},
			60_000,
		);

		it.each([
			["heads-kind-dropped", `${NOT_A_KIND}: readHeads.kind`],
			["heads-offset-negative", `${NOT_A_COUNT}: readHeads.start_offset`],
		] as const)(
			"a batched head read whose rows are %s",
			async (shape, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const { state, reader } = await armedReader(db, READ_HEADS, rows => {
					const row =
						shape === "heads-kind-dropped"
							? rows.find(r => Number(r.kind) === 0 && r.path === file)
							: rows.find(r => Number(r.kind) === 1 && Number(r.start_offset) === baseLen);
					if (!row) return 0;
					if (shape === "heads-kind-dropped") delete row.kind;
					else row.start_offset = -1;
					return 1;
				});
				const expected: [string, string][] = [[file, body.toString("utf8")]];
				// The control: the same head read, nothing armed.
				expect([...(await reader.readTextHeads([file], body.length)).entries()]).toEqual(expected);
				state.armed = true;
				const received = await refusedOr(async () => [
					...(await reader.readTextHeads([file], body.length)).entries(),
				]);
				expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
			},
			60_000,
		);

		it("a head and tail read whose session row's kind is dropped", async () => {
			await using db = await seeded(adapter, url ?? "");
			const { state, reader } = await armedReader(db, READ_SLICES, rows => {
				const session = sessionRow(rows);
				if (!session) return 0;
				delete session.kind;
				return 1;
			});
			const read = async () => (await reader.readTextSlices(file, 8, 8)).slice(0, 2);
			// The control: the same read, nothing armed.
			expect(await read()).toEqual([
				body.subarray(0, 8).toString("utf8"),
				body.subarray(body.length - 8).toString("utf8"),
			]);
			state.armed = true;
			const received = await refusedOr(read);
			expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
			expect(received).toEqual({ refused: expect.stringContaining(`${NOT_A_KIND}: readSlices.kind`) });
		}, 60_000);

		it.each([
			["range-offset-negative", `${NOT_A_COUNT}: readRange.start_offset`],
			["range-kind-dropped", `${NOT_A_KIND}: readRange.kind`],
			["range-part-twice", `${OVERLAP}: readRange.bytes`],
		] as const)(
			"a byte range of eight bytes whose rows are %s",
			async (shape, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const { state, reader } = await armedReader(db, READ_RANGE, rows => {
					// The session row is the one that brings the file's size; the part the range ends in holds five of
					// its bytes.
					const session = rows.find(row => row.size !== null && row.size !== undefined);
					const second = rows.find(row => row.size === null && Number(row.want) === 5);
					if (!session || !second) return 0;
					if (shape === "range-offset-negative") second.start_offset = -1;
					else if (shape === "range-kind-dropped") delete session.kind;
					else rows.push({ ...second });
					return 1;
				});
				const readBytesRange = reader.readBytesRange?.bind(reader);
				if (!readBytesRange) throw new Error("this store reads no byte range");
				const offset = baseLen - 3;
				const read = async () => Buffer.from(await readBytesRange(file, offset, 8)).toString("utf8");
				// The control: the same range, nothing armed.
				expect(await read()).toBe(body.subarray(offset, offset + 8).toString("utf8"));
				state.armed = true;
				const received = await refusedOr(read);
				expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
			},
			60_000,
		);
	});
}

/**
 * The chunked whole read a session load takes on SQL storage (`readChunks`, its start row, then pages of parts):
 * the same numbers, the start row's own bytes, and the parts of one page, which are one statement's answer.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a chunked read of a client's rows (${adapter})`, () => {
		it.each([
			["size-dropped", "display", `${NOT_A_COUNT}: readChunksStart.byte_len`],
			["size-dropped", "stored", `${NOT_A_COUNT}: readChunksStart.byte_len`],
			["size-junk", "stored", `${NOT_A_COUNT}: readChunksStart.byte_len`],
			["first-part-junk", "stored", `${NOT_A_COUNT}: readChunksStart.first_part`],
			["content-len-dropped", "stored", `${NOT_A_COUNT}: readChunksStart.content_len`],
			["head-past", "stored", `${PAST_ITS_BYTES}: readChunksStart.head`],
			["part-not-text", "stored", `${WITHOUT_TEXT}: readParts.content`],
			["part-twice", "stored", `${OVERLAP}: readParts.start_offset`],
			["cut-short", "capped", `${SHORT_OF_BYTES}: readParts.bytes`],
		] as const)(
			"a chunked read whose rows are %s (%s view)",
			async (shape, view, refusal) => {
				await using db = await seeded(adapter, url ?? "");
				const onStart =
					shape === "size-dropped" ||
					shape === "size-junk" ||
					shape === "first-part-junk" ||
					shape === "content-len-dropped" ||
					shape === "head-past";
				const { state, reader } = await armedReader(db, onStart ? CHUNKS_START : CHUNKS_PAGE, rows => {
					if (onStart) {
						const [row] = rows;
						if (!row || Number(row.byte_len) !== body.length) return 0;
						if (shape === "size-dropped") delete row.byte_len;
						else if (shape === "size-junk") row.byte_len = "3 bytes";
						else if (shape === "first-part-junk") {
							if (Number(row.first_part) !== 0) return 0;
							row.first_part = "0 parts";
						} else if (shape === "content-len-dropped") delete row.content_len;
						else {
							// The row holds no bytes of its own (every byte is in a part), so its head is empty.
							if (Number(row.content_len) !== 0) return 0;
							row.head = Buffer.from("XYZ");
						}
						return 1;
					}
					const [first] = rows;
					if (!first) return 0;
					// A page's rows are slices of parts: PostgreSQL answers a part the page holds whole as its text, and every
					// other slice, and every slice elsewhere, as bytes.
					if (shape === "part-not-text") first.content = 42;
					else if (shape === "part-twice") rows.splice(1, 0, { ...first });
					else {
						const cutRow = rows.find(
							row => Number(row.start_offset) === baseLen && ArrayBuffer.isView(row.bytes),
						);
						if (!cutRow) return 0;
						const cut = cutRow.bytes as Uint8Array;
						if (cut.byteLength !== 5) throw new Error("the probe did not see the five bytes before the cut");
						cutRow.bytes = cut.subarray(0, 3);
					}
					return 1;
				});
				const limit = view === "capped" ? baseLen + 5 : undefined;
				const read = async () => {
					const chunks: Uint8Array[] = [];
					const source =
						view === "display" ? reader.readChunks(file) : reader.readChunks(file, 0, "stored", limit);
					for await (const chunk of source) if (chunk instanceof Uint8Array) chunks.push(chunk);
					return Buffer.concat(chunks).toString("utf8");
				};
				// The control: the same chunked read through the same client, nothing armed.
				expect(await read()).toBe(body.subarray(0, limit ?? body.length).toString("utf8"));
				state.armed = true;
				const received = await refusedOr(read);
				expect(state).toEqual({ armed: true, statements: 1, changed: 1 });
				expect(received).toEqual({ refused: expect.stringContaining(refusal) });
			},
			60_000,
		);
	});
}

describe("an append that completes a header a client's row answers short", () => {
	it.each([
		"whole",
		"short-intact",
		"short-omitted",
		"inline-row-omitted",
		"part-row-omitted",
		"part-whole",
		"kind-dropped",
	] as const)(
		"the split inline header read of an append, %s",
		async shape => {
			await using db = await openLeaseDb("sqlite", "sqlite://:memory:");
			const writer = await db.open({ claims: false });
			const prefix = base.slice(0, base.indexOf(id) + 4);
			const rest = base.slice(prefix.length);
			await writer.writeText(file, prefix);
			await writer.drain();
			if (shape === "part-row-omitted" || shape === "part-whole") {
				const parts = await db.sql(`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1`, [file]);
				expect(parts.map(row => [Number(row.start_offset), row.content])).toEqual([[0, prefix]]);
			} else {
				await db.sql(`UPDATE ${db.table} SET content = @1, byte_len = @2 WHERE path = @3`, [
					prefix,
					Buffer.byteLength(prefix),
					file,
				]);
				await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [file]);
			}
			// The control: no id row yet, so the one below is this append's own.
			expect(await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file])).toHaveLength(0);
			let seen = 0;
			const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					const result = await executor.unsafe(query, values);
					if (
						!query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN") ||
						!query.includes("AS head_want")
					) {
						return result;
					}
					const rows = result as unknown as Record<string, unknown>[];
					const kind = shape === "part-row-omitted" || shape === "part-whole" ? 1 : 0;
					const at = rows.findIndex(row => Number(row.kind) === kind);
					const row = rows[at];
					if (!row || Number(row.head_want) !== Buffer.byteLength(prefix)) return result;
					seen++;
					if (shape === "inline-row-omitted" || shape === "part-row-omitted") rows.splice(at, 1);
					else if (shape === "kind-dropped") delete row.kind;
					else if (shape !== "whole" && shape !== "part-whole") row.head = (row.head as Uint8Array).subarray(0, 3);
					if (shape === "short-omitted") delete row.head_want;
					return result;
				},
			});
			const storage = await db.open({ claims: false, wrap: client => clientWithReads(client, wrap) });
			const appended = await (async () => {
				const append = storage.openWriter(file);
				await append.append(rest);
				await append.close();
				await storage.drain();
			})().then(
				() => ({ appended: true }),
				(err: unknown) => ({ refused: String(err) }),
			);
			expect(seen).toBe(1);
			const indexed = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [file]);
			// A row that holds the whole header writes the id row; a row short of what its count says, and a row
			// that drops the count and answers short, refuse the append instead of indexing a header the file
			// does not hold.
			if (shape === "whole" || shape === "part-whole") {
				expect({ appended, indexed }).toEqual({ appended: { appended: true }, indexed: [{ session_id: id }] });
			} else if (shape === "kind-dropped") {
				// The session row the append grew is there, with every byte of the header; with no kind it is no row the
				// statement projects, and the append is refused rather than read without it.
				expect({ appended, indexed }).toEqual({
					appended: { refused: expect.stringContaining(`${NOT_A_KIND}: readSlices.kind`) },
					indexed: [],
				});
			} else if (shape === "inline-row-omitted" || shape === "part-row-omitted") {
				const [row] = await db.sql(`SELECT byte_len FROM ${db.table} WHERE path = @1`, [file]);
				expect({ appended, indexed, persistedBytes: Number(row?.byte_len) }).toEqual({
					appended: { refused: expect.stringContaining("readSlices.head") },
					indexed: [],
					persistedBytes: Buffer.byteLength(prefix),
				});
			} else {
				expect({ appended, indexed }).toEqual({
					appended: { refused: expect.stringContaining("readSlices.head") },
					indexed: [],
				});
			}
		},
		60_000,
	);
});
