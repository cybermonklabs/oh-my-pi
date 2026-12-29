/**
 * What a read answers when the client between the store and the database answers a statement with rows of its
 * own: a row short of the bytes its own count projects, a count that is no count (dropped, negative, text that
 * only begins with digits), a row left out of a window, and a whole read whose part is empty, short or `NULL`.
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
	| "lost-part";

/** The whole-read shapes: a part row answered empty or short, and the session row's own content answered `NULL`. */
type FullShape = "part-empty" | "part-short" | "row-null";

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
						if (textRead && !query.startsWith("SELECT 0 AS kind, 0 AS start_offset, byte_len, CASE"))
							return result;
						if (!textRead && !query.startsWith("SELECT want, bytes, size FROM (")) return result;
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
						else {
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
				else expect(received).toEqual({ refused: expect.stringContaining("SqlSessionStorage") });
			},
			60_000,
		);

		it.each(["part-empty", "part-short", "row-null"] as const)(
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
						row.content = shape === "part-empty" ? "" : shape === "part-short" ? content.slice(0, 3) : null;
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

describe("an append that completes a header a client's row answers short", () => {
	it.each(["whole", "short-intact", "short-omitted"] as const)(
		"the split inline header read of an append, %s",
		async shape => {
			await using db = await openLeaseDb("sqlite", "sqlite://:memory:");
			const writer = await db.open({ claims: false });
			const prefix = base.slice(0, base.indexOf(id) + 4);
			const rest = base.slice(prefix.length);
			await writer.writeText(file, prefix);
			await writer.drain();
			await db.sql(`UPDATE ${db.table} SET content = @1, byte_len = @2 WHERE path = @3`, [
				prefix,
				Buffer.byteLength(prefix),
				file,
			]);
			await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [file]);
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
					const row = (result as unknown as Record<string, unknown>[]).find(row => Number(row.kind) === 0);
					if (!row || Number(row.head_want) !== Buffer.byteLength(prefix)) return result;
					seen++;
					if (shape !== "whole") row.head = (row.head as Uint8Array).subarray(0, 3);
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
			if (shape === "whole") {
				expect({ appended, indexed }).toEqual({ appended: { appended: true }, indexed: [{ session_id: id }] });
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
