/**
 * The shapes a stored session reaches this version in, read on every engine the store runs on.
 *
 * A session the store writes now holds no bytes in its own row: every write stores them as parts. Two shapes do
 * hold them there, and both are a user's:
 * - a session an older version of this store wrote into `content` whole, as every upstream release up to v19.8.16
 *   wrote it, migrated (its `byte_len` backfilled) and then appended to by this version, so its parts start where
 *   the row's own content ends;
 * - the table such a release makes and fills, opened by this version, read, appended to and read again.
 * Every read of either must return the bytes the session holds, and a session this version wrote is the control.
 *
 * Beside them, the window of no width: a window of no bytes from inside a part, which the statements project as
 * an empty value for every row, reads empty text with the session's own size, as one at a part's start does.
 */
import { describe, expect, it } from "bun:test";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { toError } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const ID = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e48";
const FILE = `/sessions/p/2026-11-21T08-00-00-000Z_${ID}.jsonl`;
const APPENDED = `${JSON.stringify({
	type: "message",
	id: "m2",
	parentId: "m1",
	timestamp: "2026-11-17T00:00:09.000Z",
	message: { role: "user", content: "appended by this version after the upgrade", timestamp: 2 },
})}\n`;

/** The length of a row's own content in bytes, as each engine counts it. */
const LENGTH = { postgres: "octet_length(content)", mysql: "length(content)", sqlite: "length(cast(content AS blob))" };

async function collect(chunks: AsyncIterable<unknown>): Promise<Buffer> {
	const out: Uint8Array[] = [];
	for await (const chunk of chunks) if (chunk instanceof Uint8Array) out.push(chunk);
	return Buffer.concat(out);
}

/** `read()`'s answer, or its refusal as text: a row reads every outcome rather than stopping at the first. */
async function attempt<T>(read: () => Promise<T>): Promise<T | string> {
	try {
		return await read();
	} catch (err) {
		return `refused: ${toError(err).message}`;
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`stored shapes (${adapter})`, () => {
		it.each([{ older: false }, { older: true }])(
			"every read of a session appended after its own row held it returns the stored bytes (older: $older)",
			async ({ older }) => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const old = transcript(
					ID,
					"an older version wrote this session into its own row, é and 漢字 too ".repeat(5),
				);
				await writer.writeText(FILE, old);
				await writer.drain();
				if (older) {
					// The shape that version left: the session whole in its row, its parts gone, its size backfilled.
					await db.sql(`UPDATE ${db.table} SET content = @1, byte_len = @2 WHERE path = @3`, [
						old,
						Buffer.byteLength(old, "utf8"),
						FILE,
					]);
					await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [FILE]);
				}
				const storage = await db.open({ claims: false });
				const append = storage.openWriter(FILE);
				await append.append(APPENDED);
				await append.close();
				await storage.drain();
				const N = Buffer.byteLength(old, "utf8");
				const expected = Buffer.from(old + APPENDED, "utf8");
				const total = expected.byteLength;
				// The control: the rows are in the shape this case is about, or in the one it is compared with.
				const [row] = await db.sql(`SELECT ${LENGTH[adapter]} AS own, byte_len FROM ${db.table} WHERE path = @1`, [
					FILE,
				]);
				const parts = await db.sql(
					`SELECT start_offset FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
					[FILE],
				);
				const shape = {
					own: Number(row?.own),
					byteLen: Number(row?.byte_len),
					parts: parts.map(part => Number(part.start_offset)),
				};
				expect(shape.byteLen).toBe(total);
				if (older) {
					expect(shape.own).toBe(N);
					expect(shape.parts[0]).toBe(N);
				} else {
					expect(shape.own).toBe(0);
				}
				const read = storage.readChunks!;
				const results = {
					chunksAll: await attempt(async () => (await collect(read(FILE, 0))).equals(expected)),
					chunksFrom10: await attempt(async () => (await collect(read(FILE, 10))).equals(expected.subarray(10))),
					chunksPastRow: await attempt(async () =>
						(await collect(read(FILE, N + 3))).equals(expected.subarray(N + 3)),
					),
					storedLimited: await attempt(async () =>
						(await collect(read(FILE, 10, "stored", 20))).equals(expected.subarray(10, 30)),
					),
					storedAcross: await attempt(async () =>
						(await collect(read(FILE, N - 5, "stored", 10))).equals(expected.subarray(N - 5, N + 5)),
					),
					rangeInRow: await attempt(async () =>
						Buffer.from(await storage.readBytesRange!(FILE, 3, 7)).equals(expected.subarray(3, 10)),
					),
					rangeAcross: await attempt(async () =>
						Buffer.from(await storage.readBytesRange!(FILE, N - 5, 10)).equals(expected.subarray(N - 5, N + 5)),
					),
					rangeZero: await attempt(async () => (await storage.readBytesRange!(FILE, 3, 0)).byteLength === 0),
					textAcross: await attempt(
						async () =>
							(await storage.readTextFrom(FILE, N - 5, 10)).text ===
							expected.subarray(N - 5, N + 5).toString("utf8"),
					),
					textFrom10: await attempt(
						async () => (await storage.readTextFrom(FILE, 10)).text === expected.subarray(10).toString("utf8"),
					),
					heads: await attempt(
						async () => (await storage.readStoredHeads([FILE], 16)).get(FILE) === old.slice(0, 16),
					),
					slices: await attempt(async () => {
						const [head, tail] = await storage.readStoredSlices(FILE, 16, total - 10);
						return head === old.slice(0, 16) && tail === expected.subarray(10).toString("utf8");
					}),
				};
				for (const [key, value] of Object.entries(results)) expect(value, key).toBe(true);
			},
			60_000,
		);

		it("a session an upstream release wrote, in the table it made, reads whole before and after an append", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const mtime = adapter === "postgres" ? "BIGINT" : "INTEGER";
			// The table v19.8.16 creates: the session whole in `content`, no `byte_len` column and no parts table.
			await db.sql(
				adapter === "mysql"
					? `CREATE TABLE ${db.table} (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, ` +
							"mtime_ms BIGINT NOT NULL, title TEXT NULL, title_source VARCHAR(16) NULL, " +
							"title_updated_at VARCHAR(64) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
					: `CREATE TABLE ${db.table} (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms ${mtime} NOT NULL, ` +
							"title TEXT, title_source TEXT, title_updated_at TEXT)",
			);
			const old = transcript(
				ID,
				"an upstream release wrote this whole session into its row, é and 漢字 too ".repeat(5),
			);
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms) VALUES (@1, @2, @3)`, [
				FILE,
				old,
				1_700_000_000_000,
			]);
			const N = Buffer.byteLength(old, "utf8");
			const results: Record<string, unknown> = {};
			let opened: SqlSessionStorage | undefined;
			results.open = await attempt(async () => {
				opened = await db.open({ claims: false });
				return true;
			});
			if (opened) {
				const storage = opened;
				const before = Buffer.from(old, "utf8");
				results.chunksBefore = await attempt(async () =>
					(await collect(storage.readChunks!(FILE, 0))).equals(before),
				);
				results.textBefore = await attempt(
					async () => (await storage.readTextFrom(FILE, 10)).text === old.slice(10),
				);
				results.rangeBefore = await attempt(async () =>
					Buffer.from(await storage.readBytesRange!(FILE, N - 9, 9)).equals(before.subarray(N - 9)),
				);
				results.wholeBefore = await attempt(async () => (await storage.readText(FILE)) === old);
				results.append = await attempt(async () => {
					const append = storage.openWriter(FILE);
					await append.append(APPENDED);
					await append.close();
					await storage.drain();
					return true;
				});
				const after = Buffer.from(old + APPENDED, "utf8");
				results.chunksAfter = await attempt(async () =>
					(await collect(storage.readChunks!(FILE, 0))).equals(after),
				);
				results.chunksFromRow = await attempt(async () =>
					(await collect(storage.readChunks!(FILE, N - 5))).equals(after.subarray(N - 5)),
				);
				results.rangeAfter = await attempt(async () =>
					Buffer.from(await storage.readBytesRange!(FILE, N - 5, 10)).equals(after.subarray(N - 5, N + 5)),
				);
				results.wholeAfter = await attempt(async () => (await storage.readText(FILE)) === old + APPENDED);
			}
			for (const [key, value] of Object.entries(results)) expect(value, key).toBe(true);
		}, 60_000);

		it("a window of no width from inside a part reads empty text with the session's own size", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const storage = await db.open({ claims: false });
			const text = transcript(ID, "a session whose first part holds byte five");
			await storage.writeText(FILE, text);
			await storage.drain();
			const size = Buffer.byteLength(text, "utf8");
			const parts = await db.sql(
				`SELECT start_offset, ${LENGTH[adapter]} AS len FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
				[FILE],
			);
			// The control: a stored part holds byte five strictly inside it, which is the case this row is about.
			expect(
				parts.some(part => Number(part.start_offset) < 5 && Number(part.start_offset) + Number(part.len) > 5),
			).toBe(true);
			// Beside it in the same run: a window of no width at a part's start, a range of no width inside the
			// part, and a window of three bytes from the same offset, which reads those three.
			const atStart = await attempt(() => storage.readTextFrom(FILE, 0, 0));
			const rangeZero = await attempt(async () => (await storage.readBytesRange!(FILE, 5, 0)).byteLength);
			const inside = await attempt(() => storage.readTextFrom(FILE, 5, 0));
			const nonzero = await attempt(() => storage.readTextFrom(FILE, 5, 3));
			expect(atStart).toEqual({ text: "", size });
			expect(rangeZero).toBe(0);
			expect(nonzero).toEqual({ text: text.slice(5, 8), size });
			expect(inside).toEqual({ text: "", size });
		}, 60_000);
	});
}
