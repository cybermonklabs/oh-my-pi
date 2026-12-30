import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

/**
 * A client's rows that hold the right number of bytes in the wrong places: an equally long part answered twice,
 * in place of another; a head read's rows moved to another path of the batch, or added under a path nobody asked
 * for; an append's prefix with a part answered twice; and a count of the prefix's newlines a client answers apart
 * from its bytes. A count of bytes passes each of these, so each read holds its rows to the places the statement
 * read them from: every row of a window begins where the one before it ended, every head row answers the path at
 * its place in the batch, and an append's header rule reads the prefix's own bytes.
 */

const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e49";
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e50";
const file = `/sessions/spans/${id}.jsonl`;
const otherFile = `/sessions/spans/${otherId}.jsonl`;
const base = transcript(id, "journal one");
const otherBase = transcript(otherId, "journal two");
const line = (lineId: string, content: string) =>
	`${JSON.stringify({ type: "message", id: lineId, message: { role: "user", content } })}\n`;
const first = line("aa", "alpha");
const second = line("bb", "bravo");
const sizeOfBase = Buffer.byteLength(base);
const sizeOfPart = Buffer.byteLength(first);
const body = base + first + second;
const bodySize = Buffer.byteLength(body);

const OVERLAP = "a client's rows overlap in the window the statement read";
const NOT_ASKED = "a client's row answers a path the statement did not ask for";
const ELSEWHERE = "a client's row answers a path the statement asked for at another place";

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

/** `rows` with the last of those `take` picks answered as a copy of the first, its start included. */
function firstTwice(
	rows: Row[],
	take: (row: Row) => boolean,
	payload: (row: Row) => string,
	expected: [string, string],
) {
	const matches = rows.map((row, index) => ({ row, index })).filter(({ row }) => take(row));
	matches.sort((a, b) => Number(a.row.start_offset) - Number(b.row.start_offset));
	expect(matches.map(({ row }) => payload(row))).toEqual(expected);
	const [head, last] = matches;
	if (!head || !last) throw new Error("the probe did not see both rows");
	return rows.map((row, index) => (index === last.index ? { ...head.row } : row));
}

const READ_FULL = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, content,");
const READ_RANGE = (query: string) =>
	query.startsWith("SELECT kind, start_offset, want, bytes, size, path FROM (") ||
	query.startsWith("SELECT want, bytes, size FROM (");
const READ_SLICES = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN");
const READ_FROM = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE");
const READ_HEADS = (query: string) => query.startsWith("SELECT 0 AS kind, path, 0 AS start_offset,");

const range = async (reader: SqlSessionStorage) => {
	if (!reader.readBytesRange) throw new Error("this store reads no byte range");
	return textOf(await reader.readBytesRange(file, sizeOfBase, sizeOfPart * 2));
};
const outcome = <T>(run: Promise<T>) =>
	run.then(
		value => ({ value }),
		(error: unknown) => ({ refused: String(error) }),
	);

interface Case {
	name: string;
	statement: (query: string) => boolean;
	change: (rows: Row[]) => Row[];
	read: (reader: SqlSessionStorage) => Promise<unknown>;
	intact: unknown;
	refusal: string;
}

const cases: Case[] = [
	{
		name: "a whole read whose second part is answered as the first",
		statement: READ_FULL,
		change: rows =>
			firstTwice(
				rows,
				row => Number(row.kind) === 1 && Number(row.start_offset) >= sizeOfBase,
				row => String(row.content),
				[first, second],
			),
		read: reader => reader.readText(file),
		intact: body,
		refusal: `${OVERLAP}: readFull.content`,
	},
	{
		name: "a byte range whose second part is answered as the first",
		statement: READ_RANGE,
		change: rows =>
			firstTwice(
				rows,
				row => Number(row.want) === sizeOfPart,
				row => textOf(row.bytes),
				[first, second],
			),
		read: range,
		intact: first + second,
		refusal: `${OVERLAP}: readRange.bytes`,
	},
	{
		name: "a tail window whose second part is answered as the first",
		statement: READ_SLICES,
		change: rows =>
			firstTwice(
				rows,
				row => Number(row.kind) === 2,
				row => textOf(row.tail),
				[first, second],
			),
		read: async reader => (await reader.readTextSlices(file, 0, sizeOfPart * 2))[1],
		intact: first + second,
		refusal: `${OVERLAP}: readSlices.tail`,
	},
	{
		name: "an uncapped read from an offset whose second part is answered as the first",
		statement: READ_FROM,
		change: rows =>
			firstTwice(
				rows,
				row => Number(row.kind) === 1,
				row => textOf(row.bytes),
				[first, second],
			),
		read: reader => reader.readTextFrom(file, sizeOfBase),
		intact: { text: first + second, size: bodySize },
		refusal: `${OVERLAP}: readFrom.bytes`,
	},
	{
		name: "a batched head read whose header parts are answered under each other's path",
		statement: READ_HEADS,
		change: rows => {
			const headers = rows.filter(row => Number(row.kind) === 1 && Number(row.start_offset) === 0);
			expect(headers.map(row => [row.path, textOf(row.head)]).sort()).toEqual([
				[file, base],
				[otherFile, otherBase],
			]);
			return rows.map(row => (headers.includes(row) ? { ...row, path: row.path === file ? otherFile : file } : row));
		},
		read: async reader => Array.from(await reader.readTextHeads([file, otherFile], sizeOfBase)).sort(),
		intact: [
			[file, base],
			[otherFile, otherBase],
		],
		refusal: `${ELSEWHERE}: readHeads.path`,
	},
	{
		name: "a batched head read with a session's rows under a path it did not ask for",
		statement: READ_HEADS,
		change: rows => {
			expect(rows.map(row => row.path)).toEqual([file, file]);
			const foreign = rows.map(row =>
				Number(row.kind) === 1
					? { ...row, path: otherFile, head: Buffer.from(otherBase) }
					: { ...row, path: otherFile },
			);
			return [...rows, ...foreign];
		},
		read: async reader => Array.from(await reader.readTextHeads([file], sizeOfBase)).sort(),
		intact: [[file, base]],
		refusal: `${NOT_ASKED}: readHeads.path`,
	},
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a client's rows in the wrong places (${adapter})`, () => {
		for (const test of cases) {
			it(
				test.name,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					await writer.writeText(file, base);
					await appendText(writer, file, first);
					await appendText(writer, file, second);
					await writer.writeText(otherFile, otherBase);
					await writer.drain();
					expect(Buffer.byteLength(otherBase)).toBe(sizeOfBase);
					expect(Buffer.byteLength(second)).toBe(sizeOfPart);
					const parts = await db.sql(
						`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
						[file],
					);
					expect(parts.map(row => [Number(row.start_offset), row.content])).toEqual([
						[0, base],
						[sizeOfBase, first],
						[sizeOfBase + sizeOfPart, second],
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

		// PostgreSQL's append statement applies the header rule itself on a UTF8 database; a LATIN1 one sends this
		// same ASCII header through the rule the store applies after it, the one the other databases run.
		const appendUrl = adapter === "postgres" ? process.env.OMP_TEST_SQL_POSTGRES_LATIN1_URL : url;
		describe.skipIf(!appendUrl)("an append through the store's own header rule", () => {
			it.each(["a prefix part answered twice", "a newline count apart from the bytes"] as const)(
				"an append that completes a header split across two parts, with %s",
				async fault => {
					await using db = await openLeaseDb(adapter, appendUrl ?? "");
					const writer = await db.open({ claims: false });
					// First a session left intact, then one whose rows the client changes: each control in the same store.
					for (const [path, session, original, armed] of [
						[file, id, base, false],
						[otherFile, otherId, otherBase, true],
					] as const) {
						const a = original.slice(0, 22);
						const b = original.slice(22, 44);
						const rest = original.slice(44);
						await writer.writeText(path, a);
						await appendText(writer, path, b);
						const parts = await db.sql(
							`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
							[path],
						);
						expect(parts.map(row => [Number(row.start_offset), row.content])).toEqual([
							[0, a],
							[22, b],
						]);
						const ids = () => db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [path]);
						expect(await ids()).toEqual([]);
						let prefixReads = 0;
						let counts = 0;
						const storage = await db.open({
							claims: false,
							wrap: client =>
								clientWithRows(client, (query, rows) => {
									// A statement that counts the prefix's newlines on its own, answered as a header that is
									// already whole: the header rule must not take it for the bytes.
									if (
										armed &&
										fault === "a newline count apart from the bytes" &&
										query.endsWith(" AS newlines")
									) {
										counts++;
										return rows.map(row => ({ ...row, newlines: 2 }));
									}
									if (!READ_SLICES(query) || !query.includes("AS head_want")) return rows;
									const take = (row: Row) => Number(row.kind) === 1;
									expect(rows.filter(take).map(row => Number(row.head_want))).toEqual([22, 22]);
									prefixReads++;
									return armed && fault === "a prefix part answered twice"
										? firstTwice(rows, take, row => textOf(row.head), [a, b])
										: rows;
								}),
						});
						const appended = await outcome(appendText(storage, path, rest).then(() => "committed"));
						const persisted = await db.row(path);
						const observed = {
							appended,
							ids: await ids(),
							stored: persisted?.content,
							size: persisted?.byteLen,
							prefixReads,
							counts,
						};
						if (armed && fault === "a prefix part answered twice") {
							expect(observed).toEqual({
								appended: { refused: expect.stringContaining(`${OVERLAP}: readSlices.head`) },
								ids: [],
								stored: a + b,
								size: 44,
								prefixReads: 1,
								counts: 0,
							});
						} else {
							// The rule reads the prefix's own bytes, whatever count of them a client would answer, and the
							// header they complete names the row.
							expect(observed).toEqual({
								appended: { value: "committed" },
								ids: [{ session_id: session }],
								stored: original,
								size: Buffer.byteLength(original),
								prefixReads: 1,
								counts: 0,
							});
						}
					}
				},
				60_000,
			);
		});
	});
}
