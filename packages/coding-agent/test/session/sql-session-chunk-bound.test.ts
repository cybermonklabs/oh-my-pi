import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

/**
 * A chunked read (`readChunks` with the stored view) on every adapter:
 *
 * - its bound: no statement of it returns more than 12 MiB + 4 KiB, every column counted as the client gets it (a
 *   string's UTF-8 bytes, a buffer's bytes, an integer as 20), on a PostgreSQL database created LATIN1 as on the UTF8
 *   one (L), for one appended line longer than the bound (A, B), a title longer than it (T), and a path near it;
 * - the start answer: one naming a later part than the one the read starts in is refused (S), as is one without
 *   the session row (P2c);
 * - the head: a fault in the answer of its next piece (H), and a rewrite of the row between its pieces (R), give
 *   the stored bytes, the rewritten ones, or a refusal, never a mix;
 * - the pages: a fault at a page's edges is the stored bytes or a refusal (G).
 *
 * Each fault row reads first with nothing changed, the control, then changes one answer and counts that it did.
 */

const KiB = 1024;
const MiB = 1024 * KiB;
const READ_PAGE_BYTES = 12 * MiB + 4 * KiB;
/** What the first statement of a chunked read counts beside its head, its title and its two paths (with the row's tag). */
const CHUNKS_START_FIXED_BYTES = 9 * 20 + 64 + 36;
const HEAVY = 300_000;
const PG_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const LATIN1_URL = process.env.OMP_TEST_SQL_POSTGRES_LATIN1_URL;

type Row = Record<string, unknown>;

/** The most bytes one answer returns, each column as the client gets it, an integer as 20. */
function answerBytes(rows: SqlSessionStorageResult): number {
	const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows];
	let most = 0;
	for (const result of results) {
		let bytes = 0;
		for (const row of result as Row[]) {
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

/** A client whose answers pass through `alter`, with the statement that gave them. */
function clientWithRows(client: SqlSessionStorageClient, alter: (query: string, rows: Row[]) => Row[]) {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			if (!Array.isArray(result)) return result;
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

/** A client that runs `before(query)` ahead of each statement, on another connection of the test's own. */
function clientWithHook(client: SqlSessionStorageClient, before: (query: string) => Promise<void>) {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await before(query);
			return executor.unsafe(query, values);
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

const outcome = <T>(run: Promise<T>) =>
	run.then(
		value => ({ value }),
		(error: unknown) => ({ refused: String(error) }),
	);

/** One line of exactly `bytes` UTF-8 bytes, newline included, its filler `fill` ("x" or "é"). */
function line(n: number, bytes: number, fill: "x" | "é" = "x"): string {
	const head = `{"n":${n},"s":"`;
	const tail = '"}\n';
	let room = bytes - head.length - tail.length;
	let body = "";
	if (fill === "é") {
		body = "é".repeat(Math.floor(room / 2));
		room -= Buffer.byteLength(body);
	}
	body += "x".repeat(room);
	const out = head + body + tail;
	if (Buffer.byteLength(out) !== bytes) throw new Error(`line ${n}: ${Buffer.byteLength(out)} != ${bytes}`);
	return out;
}

/** Store `file` straight into the tables: a row of `rowContent`, then `parts`, each a part of its own. */
async function seed(db: LeaseDb, file: string, rowContent: string, parts: string[]): Promise<Buffer> {
	await db.open({ claims: false });
	const stored = Buffer.from(rowContent + parts.join(""), "utf8");
	await db.sql(
		`INSERT INTO ${db.table} (path, content, mtime_ms, title, title_source, title_updated_at, byte_len) ` +
			"VALUES (@1, @2, @3, @4, @5, @6, @7)",
		[file, rowContent, 1, null, null, null, stored.length],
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

async function chunked(reader: SqlSessionStorage, file: string, from = 0, limit?: number): Promise<Buffer> {
	if (!reader.readChunks) throw new Error("this store reads no chunks");
	const out: Uint8Array[] = [];
	for await (const item of reader.readChunks(file, from, "stored", limit))
		if (item instanceof Uint8Array) out.push(item);
	return Buffer.concat(out);
}

/** The title a chunked read's start record gives. */
async function chunkedTitle(reader: SqlSessionStorage, file: string): Promise<string | undefined> {
	if (!reader.readChunks) throw new Error("this store reads no chunks");
	for await (const item of reader.readChunks(file, 0, "stored")) {
		if (!(item instanceof Uint8Array)) return item.title?.title;
	}
	return undefined;
}

/**
 * The chunked read of `file` from `from`: whether it gave the stored bytes from there, and the largest answer of
 * any statement it ran (the store's opening statements not counted), with the two largest by their first words.
 */
async function measuredChunked(db: LeaseDb, file: string, stored: Buffer, from = 0) {
	let armed = false;
	const most = new Map<string, number>();
	const reader = await db.open({
		claims: false,
		wrap: client =>
			clientWithRows(client, (query, rows) => {
				if (!armed) return rows;
				const name = query.replace(/\s+/g, " ").trim().slice(0, 48);
				most.set(name, Math.max(most.get(name) ?? 0, answerBytes(rows as unknown as SqlSessionStorageResult)));
				return rows;
			}),
	});
	armed = true;
	const observed = await outcome(chunked(reader, file, from));
	armed = false;
	const same = "value" in observed && observed.value.equals(stored.subarray(from));
	const answer = Math.max(0, ...most.values());
	const largest = [...most.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
	return {
		same,
		answer,
		within: answer <= READ_PAGE_BYTES,
		largest,
		refused: "refused" in observed ? observed.refused : undefined,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// L: the bound on a PostgreSQL database created LATIN1, beside the same seed on the UTF8 one.
// ---------------------------------------------------------------------------------------------------------------
const encodings: Array<{ name: string; url: string | undefined }> = [
	{ name: "LATIN1", url: LATIN1_URL },
	{ name: "UTF8 (control)", url: PG_URL },
];
for (const { name, url } of encodings) {
	// The pages of a chunked read span 1, 2, 4, 8 and then 12 MiB: only a session past 27 MiB has a page that spans
	// 12 MiB, where the bound decides where a page stops.
	describe.skipIf(!url)(`chunked read bound: PostgreSQL ${name}`, () => {
		// A path of 1,000 characters past ASCII (2,010 UTF-8 bytes; 1,010 bytes in LATIN1), 5,000 parts of 6 KiB.
		it(
			`L1 ${name}: a path past ASCII, 5,000 parts of 6 KiB: no statement returns more than 12 MiB + 4 KiB`,
			async () => {
				await using db = await openLeaseDb("postgres", url ?? "");
				const file = `/s/${"é".repeat(1000)}.jsonl`;
				const parts = [line(-1, 200), ...Array.from({ length: 5_000 }, (_, n) => line(n, 6 * KiB))];
				const stored = await seed(db, file, "", parts);
				const measured = await measuredChunked(db, file, stored);
				// The instrument sees a page that the bound stops: one near it.
				expect(measured.answer).toBeGreaterThan(12 * MiB - 64 * KiB);
				expect({ same: measured.same, within: measured.within, measured }).toEqual({
					same: true,
					within: true,
					measured,
				});
			},
			HEAVY,
		);

		// A short path, 30,000 parts of 1 KiB whose text is mostly "é" (2 UTF-8 bytes; 1 byte in LATIN1).
		it(
			`L2 ${name}: text past ASCII, 30,000 parts of 1 KiB: no statement returns more than 12 MiB + 4 KiB`,
			async () => {
				await using db = await openLeaseDb("postgres", url ?? "");
				const file = "/sessions/nl/latin.jsonl";
				const parts = [line(-1, 200), ...Array.from({ length: 30_000 }, (_, n) => line(n, KiB, "é"))];
				const stored = await seed(db, file, "", parts);
				const measured = await measuredChunked(db, file, stored);
				// PostgreSQL answers a part's start as short text, which the bound counts as 20 bytes: a page of
				// 1 KiB parts returns about 1% less than it counts.
				expect(measured.answer).toBeGreaterThan(12 * MiB - 256 * KiB);
				expect({ same: measured.same, within: measured.within, measured }).toEqual({
					same: true,
					within: true,
					measured,
				});
			},
			HEAVY,
		);

		// An older version's row of 13 MiB, its last line's text past ASCII (1,000 "é"), then two parts appended after
		// it: the read gives the stored bytes (its head takes two statements) within the bound.
		it(
			`L3 ${name}: an older row of 13 MiB with text past ASCII and parts after it: the stored bytes within the bound`,
			async () => {
				await using db = await openLeaseDb("postgres", url ?? "");
				const file = "/sessions/nl/latin-legacy.jsonl";
				const rowContent =
					Array.from({ length: 13 * 16 }, (_, n) => line(n, 64 * KiB)).join("") + line(-9, 2_200, "é");
				const stored = await seed(db, file, rowContent, [line(-2, 300), line(-3, 400)]);
				const measured = await measuredChunked(db, file, stored);
				expect({ same: measured.same, within: measured.within, measured }).toEqual({
					same: true,
					within: true,
					measured,
				});
			},
			HEAVY,
		);
	});
}

// A path of 2,048 "é" (4 KiB in UTF-8, 2 KiB in LATIN1) beside one of 2,048 "a", each over 480 parts of 64 KiB.
it.skipIf(!LATIN1_URL)(
	"PostgreSQL LATIN1: a path past ASCII keeps every page of a whole and of a limited read within the bound",
	async () => {
		await using db = await openLeaseDb("postgres", LATIN1_URL ?? "");
		const [server] = await db.sql("SELECT current_setting('server_encoding') AS encoding");
		expect(server?.encoding).toBe("LATIN1");
		const partBytes = 64 * KiB;
		const count = 480;
		const size = partBytes * count;
		const control = `/nl/${"a".repeat(2048)}.jsonl`;
		const subject = `/nl/${"é".repeat(2048)}.jsonl`;
		const store = await db.open({ claims: false });
		const observed: Array<{ path: string; from: number; same: boolean; answer: number; within: boolean }> = [];
		for (const path of [control, subject]) {
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, '', 1, @2)`, [
				path,
				size,
			]);
			await db.sql(
				`INSERT INTO ${db.table}_parts (path, start_offset, content) ` +
					`SELECT @1, n * ${partBytes}, repeat('x', ${partBytes}) FROM generate_series(0, ${count - 1}) n`,
				[path],
			);
			await store.refresh({ paths: [path] });
			const stored = Buffer.alloc(size, "x");
			for (const from of [0, 107]) {
				const measured = await measuredChunked(db, path, stored, from);
				expect(measured.answer).toBeGreaterThan(12 * MiB - 128 * KiB);
				observed.push({
					path: path.slice(0, 8),
					from,
					same: measured.same,
					answer: measured.answer,
					within: measured.within,
				});
			}
		}
		expect(observed.filter(each => !each.same || !each.within)).toEqual([]);
	},
	HEAVY,
);

// ---------------------------------------------------------------------------------------------------------------
// Every adapter.
// ---------------------------------------------------------------------------------------------------------------
const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e49";
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e50";
const smallFile = `/sessions/nl/${id}.jsonl`;
const otherFile = `/sessions/nl/${otherId}.jsonl`;

/** The answer of readChunksHead: rows of exactly content_len, head and path. */
const isHeadAnswer = (rows: Row[]) =>
	rows.length > 0 && Object.keys(rows[0]!).sort().join(",") === "content_len,head,path";
/** A page answer: parts with start_offset, content and path, and no kind. */
const isPageAnswer = (rows: Row[]) =>
	rows.length > 0 &&
	rows.every(row => "start_offset" in row && "path" in row && ("content" in row || "cut" in row) && !("kind" in row));
/** The first statement of a chunked read. */
const isStartQuery = (query: string) => query.includes(" AS head,") && query.includes(" AS first_part,");
/** A page of a chunked read. */
const isPageQuery = (query: string) => query.startsWith("SELECT start_offset,") && !query.includes(" AS len,");

type HeadFault = "foreign path" | "two rows" | "short head" | "dropped" | "content_len changed";
const headFaults: Array<{ fault: HeadFault; names?: string }> = [
	{ fault: "foreign path", names: "readChunksHead.path" },
	{ fault: "two rows", names: "readChunksHead" },
	{ fault: "short head", names: "readChunksHead.head" },
	{ fault: "dropped" },
	{ fault: "content_len changed" },
];

function headChanged(rows: Row[], fault: HeadFault): Row[] {
	const [row] = rows;
	if (fault === "foreign path") return [{ ...row, path: otherFile }];
	if (fault === "two rows") return [row!, { ...row }];
	if (fault === "dropped") return [];
	if (fault === "content_len changed") {
		const value = row!.content_len;
		const plus =
			typeof value === "bigint"
				? value + 1n
				: typeof value === "string"
					? String(Number(value) + 1)
					: Number(value) + 1;
		return [{ ...row, content_len: plus }];
	}
	const head = row!.head as Uint8Array;
	return [{ ...row, head: head.subarray(0, head.byteLength - 1) }];
}

type PageFault = "drop first part" | "repeat last part of the page before" | "drop last part" | "drop last 100 parts";
const pageFaults: PageFault[] = [
	"drop first part",
	"repeat last part of the page before",
	"drop last part",
	"drop last 100 parts",
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`chunked read (${adapter})`, () => {
		// H: a session an older version wrote into its row, 13 MiB, under a short path: its head takes two statements.
		for (const { fault, names } of headFaults) {
			it(
				`H ${fault}: a fault in the answer of the head's next piece is the right answer or a refusal`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const file = "/sessions/nl/legacy.jsonl";
					const rowContent = Array.from({ length: 13 * 16 }, (_, n) => line(n, 64 * KiB)).join("");
					const stored = await seed(db, file, rowContent, [line(-2, 300), line(-3, 400)]);
					let armed = false;
					let changed = 0;
					let heads = 0;
					const reader = await db.open({
						claims: false,
						wrap: client =>
							clientWithRows(client, (_query, rows) => {
								if (!isHeadAnswer(rows)) return rows;
								heads++;
								if (!armed || changed > 0) return rows;
								changed++;
								return headChanged(rows, fault);
							}),
					});
					const intact = await chunked(reader, file);
					expect({ same: intact.equals(stored), heads: heads > 0 }).toEqual({ same: true, heads: true });
					armed = true;
					const observed = await outcome(chunked(reader, file));
					const summary =
						"value" in observed ? { value: observed.value.equals(stored) ? "stored" : "OTHER BYTES" } : observed;
					expect(changed).toBe(1);
					const ok =
						("value" in observed && observed.value.equals(stored)) ||
						("refused" in observed && (names === undefined || observed.refused.includes(names)));
					expect({ ok, summary }).toEqual({ ok: true, summary });
				},
				HEAVY,
			);
		}

		// R: between the head's first and next statement, another client rewrites the older row with as many bytes
		// (every "x" a "y"), or, the control, does nothing. The read gives the bytes before the rewrite, the bytes
		// after it, or a refusal; never a head of one version and the rest of the other.
		for (const withParts of [false, true]) {
			for (const rewrite of [false, true]) {
				it(
					`R ${withParts ? "with parts" : "no parts"}, ${rewrite ? "an equal-length rewrite" : "no rewrite (control)"} ` +
						"of an older row between the head's statements: one version or a refusal",
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const file = "/sessions/nl/legacy-race.jsonl";
						const rowContent = Array.from({ length: 13 * 16 }, (_, n) => line(n, 64 * KiB)).join("");
						const parts = withParts ? [line(-2, 300), line(-3, 400)] : [];
						const stored = await seed(db, file, rowContent, parts);
						const rewritten = rowContent.replaceAll("x", "y");
						const after = Buffer.from(rewritten + parts.join(""), "utf8");
						let armed = false;
						let fired = 0;
						const reader = await db.open({
							claims: false,
							wrap: client =>
								clientWithHook(client, async query => {
									const head = query.includes("AS content_len, substr(") && query.includes(" AS head,");
									if (!armed || fired > 0 || !head || isStartQuery(query)) return;
									fired++;
									if (rewrite)
										await db.sql(`UPDATE ${db.table} SET content = @1 WHERE path = @2`, [rewritten, file]);
								}),
						});
						expect((await chunked(reader, file)).equals(stored)).toBe(true);
						armed = true;
						const observed = await outcome(chunked(reader, file));
						const summary =
							"value" in observed
								? {
										value: observed.value.equals(stored)
											? "before"
											: observed.value.equals(after)
												? "after"
												: `MIXED (first y at byte ${observed.value.indexOf("y")} of ${observed.value.length})`,
									}
								: observed;
						expect(fired).toBe(1);
						if (!rewrite) {
							expect(summary).toEqual({ value: "before" });
							return;
						}
						const ok =
							("value" in observed && (observed.value.equals(stored) || observed.value.equals(after))) ||
							"refused" in observed;
						expect({ ok, summary }).toEqual({ ok: true, summary });
					},
					HEAVY,
				);
			}
		}

		// G: 3,000 parts of 1 KiB; the read's second page is answered with a fault at its edges.
		for (const fault of pageFaults) {
			it(
				`G ${fault}: a fault at the edge of a later page is the right answer or a refusal`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const file = "/sessions/nl/pages.jsonl";
					const stored = await seed(db, file, "", [
						line(-1, 200),
						...Array.from({ length: 3_000 }, (_, n) => line(n, KiB)),
					]);
					let armed = false;
					let changed = 0;
					let pages = 0;
					let lastOfPage: Row | undefined;
					const reader = await db.open({
						claims: false,
						wrap: client =>
							clientWithRows(client, (_query, rows) => {
								if (!isPageAnswer(rows)) return rows;
								pages++;
								const before = lastOfPage;
								lastOfPage = rows[rows.length - 1];
								if (!armed || changed > 0 || pages !== 2) return rows;
								changed++;
								if (fault === "drop first part") return rows.slice(1);
								if (fault === "repeat last part of the page before") return [before!, ...rows];
								if (fault === "drop last part") return rows.slice(0, -1);
								return rows.slice(0, -100);
							}),
					});
					const intact = await chunked(reader, file);
					expect({ same: intact.equals(stored), pages: pages > 1 }).toEqual({ same: true, pages: true });
					armed = true;
					pages = 0;
					lastOfPage = undefined;
					const observed = await outcome(chunked(reader, file));
					const summary =
						"value" in observed ? { value: observed.value.equals(stored) ? "stored" : "OTHER BYTES" } : observed;
					expect(changed).toBe(1);
					const ok = ("value" in observed && observed.value.equals(stored)) || "refused" in observed;
					expect({ ok, summary }).toEqual({ ok: true, summary });
				},
				HEAVY,
			);
		}

		// P2c: the start answer of a chunked read with its session row left out, or answered as a part.
		for (const mode of ["drop", "as part"] as const) {
			it(`P2c the chunked read's session row ${mode === "drop" ? "left out" : "answered as a part"} is refused`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const base = transcript(id, "journal one");
				const first = `${JSON.stringify({ type: "message", id: "aa", message: { role: "user", content: "alpha" } })}\n`;
				await writer.writeText(smallFile, base);
				const w = writer.openWriter(smallFile);
				await w.append(first);
				await w.close();
				await writer.drain();
				const body = base + first;
				let armed = false;
				let changed = 0;
				const reader = await db.open({
					claims: false,
					wrap: client =>
						clientWithRows(client, (_query, rows) => {
							if (!armed || changed > 0) return rows;
							const sessions = rows.filter(
								row => row.kind !== undefined && row.kind !== null && Number(row.kind) === 0,
							);
							if (sessions.length !== 1 || rows.length < 2 || !("head" in sessions[0]!)) return rows;
							changed++;
							if (mode === "drop") return rows.filter(row => row !== sessions[0]);
							const kind = sessions[0]!.kind;
							const asPart = typeof kind === "string" ? "1" : typeof kind === "bigint" ? 1n : 1;
							return rows.map(row => (row === sessions[0] ? { ...row, kind: asPart } : row));
						}),
				});
				expect((await chunked(reader, smallFile)).toString("utf8")).toBe(body);
				armed = true;
				const observed = await outcome(chunked(reader, smallFile));
				const summary =
					"value" in observed
						? { value: observed.value.toString("utf8") === body ? "stored" : "OTHER BYTES" }
						: observed;
				expect(changed).toBe(1);
				const ok = "refused" in observed && observed.refused.includes("readChunksStart.kind");
				expect({ ok, summary }).toEqual({ ok: true, summary });
			}, 60_000);
		}

		// B: one line appended alone, past the bound, through the public writer; the chunked read's largest answer. On
		// PostgreSQL an appended line is one part; SQLite and MySQL store it in parts of 1 MiB (see the rows at the end).
		it.skipIf(adapter !== "postgres")(
			"B one appended line of 12,600,000 bytes: no statement returns more than 12 MiB + 4 KiB",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const big = line(1, 12_600_000);
				const w = writer.openWriter(smallFile);
				await w.append(big);
				await w.close();
				await writer.drain();
				const stored = Buffer.from(big, "utf8");
				// Control: a line of 1,000,000 bytes under another path, the same way, stays within.
				const smallLine = line(2, 1_000_000);
				const w2 = writer.openWriter(otherFile);
				await w2.append(smallLine);
				await w2.close();
				await writer.drain();
				const control = await measuredChunked(db, otherFile, Buffer.from(smallLine, "utf8"));
				expect({ same: control.same, within: control.within }).toEqual({ same: true, within: true });
				// The whole line, and from inside it, past the first piece, each within the bound; the whole read
				// returns one statement near it.
				for (const from of [0, 12_590_000]) {
					const measured = await measuredChunked(db, smallFile, stored, from);
					if (from === 0) expect(measured.answer).toBeGreaterThan(12 * MiB);
					expect({ from, same: measured.same, within: measured.within, measured }).toEqual({
						from,
						same: true,
						within: true,
						measured,
					});
				}
			},
			HEAVY,
		);

		// A: the same through a transcript header and one line of the bound plus 1 KiB; a read with a limit of 64
		// bytes is the control, which a page holds. PostgreSQL only, as B.
		it.skipIf(adapter !== "postgres")(
			"A one appended line past the bound after a header: the whole read and a limited one stay within",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				const path = "/nl/single-append.jsonl";
				const header = transcript("0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6061", "single append");
				const appended = `{"type":"note","payload":"${"b".repeat(READ_PAGE_BYTES + 1024)}"}\n`;
				await store.writeText(path, header);
				const writer = store.openWriter(path);
				await writer.append(appended);
				await writer.close();
				await store.drain();
				const [landed] = await db.sql(
					`SELECT max(${adapter === "postgres" ? "octet_length(content)" : "length(content)"}) AS bytes ` +
						`FROM ${db.table}_parts WHERE path = @1`,
					[path],
				);
				expect(Number(landed?.bytes)).toBe(Buffer.byteLength(appended));
				const stored = Buffer.from(header + appended, "utf8");
				const from = Buffer.byteLength(header);
				const whole = await measuredChunked(db, path, stored, from);
				expect({ same: whole.same, within: whole.within, whole }).toEqual({ same: true, within: true, whole });
				const reader = await db.open({ claims: false });
				expect((await chunked(reader, path, from, 64)).toString()).toBe(appended.slice(0, 64));
				// A limited read that stops past the first piece.
				const limited = await chunked(reader, path, from + 5, READ_PAGE_BYTES);
				expect(limited.equals(stored.subarray(from + 5, from + 5 + READ_PAGE_BYTES))).toBe(true);
			},
			HEAVY,
		);

		// T: a stored title past the bound (TEXT holds at most 64 KiB on MySQL, so not there); the largest answer.
		it.skipIf(adapter === "mysql")(
			"T a stored title of 12,600,000 bytes: no statement returns more than the bound",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const stored = await seed(db, smallFile, "", [line(-1, 200), line(0, 300)]);
				// Control: the same read with no title stays within.
				const control = await measuredChunked(db, smallFile, stored, 300);
				expect({ same: control.same, within: control.within }).toEqual({ same: true, within: true });
				const title = "t".repeat(12_600_000);
				await db.sql(
					`UPDATE ${db.table} SET title = @1, title_source = @2, title_updated_at = @3 WHERE path = @4`,
					[title, "user", "2026-12-30T00:00:00.000Z", smallFile],
				);
				// From past the title slot, so the bytes are the stored ones whatever the title.
				const titled = await measuredChunked(db, smallFile, stored, 300);
				expect(titled.answer).toBeGreaterThan(12 * MiB);
				expect({ same: titled.same, within: titled.within, titled }).toEqual({ same: true, within: true, titled });
				// The title arrives whole.
				expect((await chunkedTitle(await db.open({ claims: false }), smallFile)) === title).toBe(true);
			},
			HEAVY,
		);

		// S: the start answer of a read from byte 0 names the second part as the part the read starts at (its start
		// and row identity, as a legitimate read from inside that part answers them). Pass: a refusal by name.
		it("S a start answer naming the second part as the first is refused by name", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const writer = await db.open({ claims: false });
			const parts = ["first part\n", "second part\n", "third part\n"];
			await writer.writeText(smallFile, parts[0]!);
			const w = writer.openWriter(smallFile);
			await w.append(parts[1]!);
			await w.append(parts[2]!);
			await w.close();
			await writer.drain();
			const body = parts.join("");
			let mode: "record" | "arm" | "off" = "off";
			let recorded: { first_part: unknown; first_id: unknown } | undefined;
			let changed = 0;
			const startRow = (rows: Row[]) =>
				rows.find(row => "first_part" in row && row.first_part !== null && row.first_part !== undefined);
			const reader = await db.open({
				claims: false,
				wrap: client =>
					clientWithRows(client, (_query, rows) => {
						const row = startRow(rows);
						if (!row) return rows;
						if (mode === "record") {
							recorded = { first_part: row.first_part, first_id: row.first_id };
							mode = "off";
							return rows;
						}
						if (mode !== "arm" || changed > 0 || !recorded) return rows;
						changed++;
						return rows.map(each => (each === row ? { ...each, ...recorded } : each));
					}),
			});
			expect((await chunked(reader, smallFile)).toString("utf8")).toBe(body);
			mode = "record";
			const from = Buffer.byteLength(parts[0]!) + 2;
			expect((await chunked(reader, smallFile, from)).toString("utf8")).toBe(body.slice(from));
			mode = "arm";
			const observed = await outcome(chunked(reader, smallFile));
			expect(changed).toBe(1);
			expect(observed).toEqual({ refused: expect.stringContaining("readChunksStart.first_part") });
			expect(observed).toEqual({ refused: expect.stringContaining(smallFile) });
			// The control: the same read, unchanged, gives the stored bytes.
			expect((await chunked(reader, smallFile)).toString("utf8")).toBe(body);
		}, 60_000);

		// The same fault with the start of the part a read from inside it names, on parts written straight to the table.
		it("S2 a substituted same-file start anchor cannot skip intact leading parts", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let action: "capture" | "substitute" | undefined;
			let alternate: Row | undefined;
			let substitutions = 0;
			const store = await db.open({
				claims: false,
				wrap: client =>
					clientWithRows(client, (query, rows) => {
						if (!isStartQuery(query) || rows.length === 0 || action === undefined) return rows;
						if (action === "capture") {
							alternate = rows[0];
							return rows;
						}
						substitutions++;
						return [
							{ ...rows[0], first_part: alternate!.first_part, first_id: alternate!.first_id },
							...rows.slice(1),
						];
					}),
			});
			const path = "/nl/anchor.jsonl";
			const parts = ["first part must arrive\n", "second part\n", "third part\n"];
			const text = (await seed(db, path, "", parts)).toString();
			await store.refresh({ paths: [path] });
			expect((await chunked(store, path)).toString()).toBe(text);
			action = "capture";
			const second = Buffer.byteLength(parts[0]!);
			expect((await chunked(store, path, second)).toString()).toBe(parts.slice(1).join(""));
			expect(Number(alternate?.first_part)).toBe(second);
			action = "substitute";
			const received = await outcome(chunked(store, path));
			action = undefined;
			expect(substitutions).toBe(1);
			expect((await chunked(store, path)).toString()).toBe(text);
			expect(received).toEqual({ refused: expect.stringContaining(path) });
		}, 60_000);

		// A page answer with an interior part left out or given twice is refused by name.
		it("an omitted or duplicated interior part is refused by name", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let fault: "omit" | "repeat" | undefined;
			let injected = 0;
			const store = await db.open({
				claims: false,
				wrap: client =>
					clientWithRows(client, (query, rows) => {
						if (!fault || !isPageQuery(query) || rows.length !== 3) return rows;
						injected++;
						const [first, second, third] = rows;
						return fault === "omit" ? [first!, third!] : [first!, second!, second!, third!];
					}),
			});
			const path = "/nl/interior.jsonl";
			const text = (await seed(db, path, "", ["first part\n", "second part\n", "third part\n"])).toString();
			await store.refresh({ paths: [path] });
			expect((await chunked(store, path)).toString()).toBe(text);
			for (const change of ["omit", "repeat"] as const) {
				fault = change;
				const received = await outcome(chunked(store, path));
				expect(received).toEqual({ refused: expect.stringContaining("readParts.start_offset") });
			}
			fault = undefined;
			expect(injected).toBe(2);
			expect((await chunked(store, path)).toString()).toBe(text);
		}, 60_000);
	});
}

// SQLite: a title of 6,293,632 "é" (12,587,264 UTF-8 bytes), longer than the bound alone; a short title is the
// control.
it(
	"SQLite: a title too long for the first statement comes whole, every statement within the bound",
	async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const path = "/nl/title.jsonl";
		const stored = await seed(db, path, "", ["first part\n", "second part\n"]);
		const title = "é".repeat(READ_PAGE_BYTES / 2 + 128);
		const updatedAt = new Date().toISOString();
		const seen: Array<{ titleBytes: number; same: boolean; within: boolean; answer: number }> = [];
		for (const value of ["short title", title]) {
			await db.sql(
				`UPDATE ${db.table} SET title = @1, title_source = 'user', title_updated_at = @2 WHERE path = @3`,
				[value, updatedAt, path],
			);
			const measured = await measuredChunked(db, path, stored);
			expect(measured.answer).toBeGreaterThanOrEqual(Math.min(Buffer.byteLength(value), 12 * MiB));
			expect((await chunkedTitle(await db.open({ claims: false }), path)) === value).toBe(true);
			seen.push({
				titleBytes: Buffer.byteLength(value),
				same: measured.same,
				within: measured.within,
				answer: measured.answer,
			});
		}
		expect(seen.map(each => ({ same: each.same, within: each.within }))).toEqual([
			{ same: true, within: true },
			{ same: true, within: true },
		]);
	},
	HEAVY,
);

// SQLite: the longest path a chunked read takes reads within the bound; one byte more is refused by name, with its
// size, before any statement. (PostgreSQL's key on the path holds at most 2,704 bytes and MySQL's 512 characters,
// so only SQLite stores a path this long.)
it(
	"SQLite: a path past the bound's room for it is refused by name; the longest one it takes reads within",
	async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const most = Math.floor((READ_PAGE_BYTES - CHUNKS_START_FIXED_BYTES) / 2);
		const pathOf = (bytes: number) => `/p/${"x".repeat(bytes - 9)}.jsonl`;
		const longest = pathOf(most);
		const over = pathOf(most + 1);
		expect([Buffer.byteLength(longest), Buffer.byteLength(over)]).toEqual([most, most + 1]);
		const store = await db.open({ claims: false });
		const parts = ["first part\n", "second part\n"];
		const stored = await seed(db, longest, "", parts);
		await seed(db, over, "", parts);
		await store.refresh({ paths: [longest, over] });
		const measured = await measuredChunked(db, longest, stored);
		expect({ same: measured.same, within: measured.within }).toEqual({ same: true, within: true });
		const refused = await outcome(chunked(store, over));
		expect(refused).toEqual({ refused: expect.stringContaining(`a path of ${most + 1} bytes is too long`) });
	},
	HEAVY,
);

// SQLite: a database created UTF-16, whose text the store would count in other bytes, is refused when the store
// opens; the fixture's own UTF-8 database is the control.
it("SQLite: a UTF-16 database is refused by name when the store opens", async () => {
	await using control = await openLeaseDb("sqlite", "sqlite");
	const [utf8] = await control.sql("PRAGMA encoding");
	expect(utf8?.encoding).toBe("UTF-8");
	await control.open({ claims: false });
	await using db = await openLeaseDb("sqlite", "sqlite");
	await db.sql("PRAGMA encoding = 'UTF-16le'");
	await db.sql("CREATE TABLE encoding_fixed (x)");
	const [encoding] = await db.sql("PRAGMA encoding");
	expect(encoding?.encoding).toBe("UTF-16le");
	const opened = await outcome(db.open({ claims: false }));
	expect(opened).toEqual({ refused: expect.stringContaining("text encoding is UTF-16le") });
}, 60_000);

/** The store's part size on SQLite, MySQL and MariaDB (PART_BYTES in sql-session-storage.ts). */
const PART_BYTES = 1024 * 1024;

/**
 * Rows A and B on SQLite and MySQL (MariaDB where the MySQL URL names it). There one append stores a line in parts of
 * at most PART_BYTES, so an append no longer stores one part past the read's bound. A part that large is still what an
 * older build stored for such a line (it stored an appended line as one part), so the read's bound is asked of that
 * part, seeded as the older build left it. PostgreSQL stores an appended line as one part: A and B run there as above.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url || adapter === "postgres")(
		`chunked read of an older build's one-part line (${adapter})`,
		() => {
			it(
				"B' one stored part of 12,600,000 bytes: no statement returns more than 12 MiB + 4 KiB",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const big = line(1, 12_600_000);
					const stored = await seed(db, smallFile, "", [big]);
					// Control: a part of 1,000,000 bytes under another path stays within.
					const small = line(2, 1_000_000);
					const control = await measuredChunked(db, otherFile, await seed(db, otherFile, "", [small]));
					expect({ same: control.same, within: control.within }).toEqual({ same: true, within: true });
					for (const from of [0, 12_590_000]) {
						const measured = await measuredChunked(db, smallFile, stored, from);
						// The whole read returns one statement near the bound: the check sees a large answer.
						if (from === 0) expect(measured.answer).toBeGreaterThan(12 * MiB);
						expect({ from, same: measured.same, within: measured.within, measured }).toEqual({
							from,
							same: true,
							within: true,
							measured,
						});
					}
				},
				HEAVY,
			);

			it(
				"A' one stored part past the bound after a header: the whole read and a limited one stay within",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const path = "/nl/single-append.jsonl";
					const header = transcript(
						["0196f0d2", "6b1e", "7c4a", "9f3e", "2d5a8b7c6061"].join("-"),
						"single append",
					);
					const appended = `{"type":"note","payload":"${"b".repeat(READ_PAGE_BYTES + 1024)}"}\n`;
					const stored = await seed(db, path, header, [appended]);
					const from = Buffer.byteLength(header);
					const whole = await measuredChunked(db, path, stored, from);
					expect({ same: whole.same, within: whole.within, whole }).toEqual({ same: true, within: true, whole });
					const reader = await db.open({ claims: false });
					expect((await chunked(reader, path, from, 64)).toString()).toBe(appended.slice(0, 64));
					const limited = await chunked(reader, path, from + 5, READ_PAGE_BYTES);
					expect(limited.equals(stored.subarray(from + 5, from + 5 + READ_PAGE_BYTES))).toBe(true);
				},
				HEAVY,
			);

			it(
				"an appended line of 12,600,000 bytes lands in parts of at most 1 MiB, in order, and reads back within the bound",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const writer = await db.open({ claims: false });
					const big = line(1, 12_600_000);
					const w = writer.openWriter(smallFile);
					await w.append(big);
					await w.close();
					await writer.drain();
					const rows = await db.sql(
						`SELECT start_offset, ${adapter === "postgres" ? "octet_length(content)" : "length(content)"} AS bytes ` +
							`FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
						[smallFile],
					);
					const parts = rows.map(row => ({ start: Number(row.start_offset), bytes: Number(row.bytes) }));
					let at = 0;
					const contiguous = parts.every(part => {
						const ok = part.start === at;
						at += part.bytes;
						return ok;
					});
					const measured = await measuredChunked(db, smallFile, Buffer.from(big, "utf8"));
					expect({
						count: parts.length,
						largest: Math.max(...parts.map(part => part.bytes)),
						contiguous,
						total: at,
						same: measured.same,
						within: measured.within,
					}).toEqual({
						count: Math.ceil(12_600_000 / PART_BYTES),
						largest: PART_BYTES,
						contiguous: true,
						total: 12_600_000,
						same: true,
						within: true,
					});
				},
				HEAVY,
			);
		},
	);
}
