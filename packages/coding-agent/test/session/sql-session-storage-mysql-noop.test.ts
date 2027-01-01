/**
 * MySQL no-op-update repro: a size-checked replace with a byte-identical body
 * matches the session row but may change nothing, and MySQL reports
 * `affectedRows: 0` for such a row. That must not surface as a
 * `SessionWriteConflictError`; only a real size divergence may.
 *
 * The fake below drives the REAL `mysql` adapter branch of
 * `SqlSessionStorageBackend` on every run, with documented MySQL
 * `affectedRows` semantics: 0 when a matched row is unchanged, 1 when a row
 * is inserted, 2 when an upsert changes one. sql-session-storage-dialects.test.ts
 * covers the same replace against a live MySQL when `OMP_TEST_SQL_MYSQL_URL`
 * is set. The same fake also drives a streamed full write's staging, whose
 * staging path must fit MySQL's `VARCHAR(512)` path columns.
 *
 * The store runs every MySQL journal write on a reserved connection, in `START TRANSACTION ... COMMIT`, with its
 * receipt in the receipt table (r6 sections 2 and 4), so the fake gives `reserve()`, keeps receipts, and puts back
 * what a transaction wrote when it rolls back.
 */

import { describe, expect, it } from "bun:test";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { racingTitleUpdate } from "../helpers/sql-session-storage";

interface FakeRow {
	byteLen: number;
	mtimeMs: number;
	title: unknown[];
	/** The row's write_id, as the last title update set it. */
	writeId?: unknown;
}

function mysqlResult(affectedRows: number, rows: unknown[] = []): SqlSessionStorageResult {
	return Object.assign(rows, { affectedRows });
}

/**
 * In-memory session rows and parts speaking just enough MySQL wire behavior for the test, `path`
 * columns of `VARCHAR(512)` included; `partPaths` lists the path of every part inserted, in order.
 */
function mysqlFake(): {
	client: SqlSessionStorageClient;
	stored(path: string): string | undefined;
	partPaths: string[];
	/** Every statement the store sent, in order. */
	statements: string[];
	put(path: string, row: FakeRow): void;
	row(path: string): FakeRow | undefined;
} {
	const rows = new Map<string, FakeRow>();
	const parts = new Map<string, Map<number, string>>();
	/** The receipt table (r6 section 2): each request id's state and result. */
	const receipts = new Map<string, { state: string; result: unknown }>();
	/** What the open transaction found at `START TRANSACTION`, put back at `ROLLBACK`. */
	let before:
		| { rows: Map<string, FakeRow>; parts: Map<string, Map<number, string>>; receipts: typeof receipts }
		| undefined;
	const copyParts = (from: Map<string, Map<number, string>>) =>
		new Map([...from].map(([path, byOffset]) => [path, new Map(byOffset)]));
	const restore = <K, V>(into: Map<K, V>, from: Map<K, V>): void => {
		into.clear();
		for (const [key, value] of from) into.set(key, value);
	};
	const partPaths: string[] = [];
	const statements: string[] = [];
	const partsOf = (path: string): Map<number, string> => {
		let byOffset = parts.get(path);
		if (!byOffset) {
			byOffset = new Map();
			parts.set(path, byOffset);
		}
		return byOffset;
	};
	const orderedParts = (path: string): Array<[number, string]> =>
		[...(parts.get(path) ?? new Map<number, string>())].sort(([a], [b]) => a - b);
	// Strict mode, MySQL's default, refuses a value longer than the column (ER_DATA_TOO_LONG).
	const assertFits = (path: string): void => {
		if ([...path].length > 512) throw Object.assign(new Error("Data too long for column 'path'"), { errno: 1406 });
	};

	const client: SqlSessionStorageClient = {
		options: { adapter: "mysql" },
		async unsafe(sql: string, values: unknown[] = []): Promise<SqlSessionStorageResult> {
			statements.push(sql);
			// A journal write's transaction on its reserved connection (r6 section 4), and the session bounds it sets.
			if (/^START TRANSACTION\b/.test(sql)) {
				before = { rows: new Map(rows), parts: copyParts(parts), receipts: new Map(receipts) };
				return mysqlResult(0);
			}
			if (/^COMMIT\b/.test(sql)) {
				before = undefined;
				return mysqlResult(0);
			}
			if (/^ROLLBACK\b/.test(sql)) {
				if (before) {
					restore(rows, before.rows);
					restore(parts, before.parts);
					restore(receipts, before.receipts);
				}
				before = undefined;
				return mysqlResult(0);
			}
			if (/^SET (?:SESSION |@@SESSION\.|TRANSACTION )/.test(sql)) return mysqlResult(0);
			// The receipt table: a write's claim of its id and its result, a settle's claim, its read, and a release.
			if (sql.startsWith("INSERT IGNORE INTO omp_session_files_reqs ")) {
				const id = values[0] as string;
				if (receipts.has(id)) return mysqlResult(0);
				receipts.set(id, { state: sql.includes("'void'") ? "void" : "done", result: null });
				return mysqlResult(1);
			}
			if (sql.startsWith("UPDATE omp_session_files_reqs SET result = ")) {
				const [result, id] = values as [unknown, string];
				const receipt = receipts.get(id);
				if (!receipt) return mysqlResult(0);
				receipts.set(id, { ...receipt, result });
				return mysqlResult(1);
			}
			if (sql.startsWith("SELECT state, result FROM omp_session_files_reqs ")) {
				const receipt = receipts.get(values[0] as string);
				return mysqlResult(0, receipt ? [receipt] : []);
			}
			if (sql.startsWith("DELETE FROM omp_session_files_reqs ")) {
				const ids = values.length > 0 ? values : [...sql.matchAll(/'([0-9a-f]+)'/g)].map(match => match[1]);
				let gone = 0;
				for (const id of ids) if (receipts.delete(id as string)) gone++;
				return mysqlResult(gone);
			}
			// The id table, which this fake does not model: its login may not make it (ER_TABLEACCESS_DENIED_ERROR), so
			// the store runs without it, and the column probe below finds none.
			if (sql.startsWith("CREATE TABLE IF NOT EXISTS omp_session_files_ids ")) {
				throw Object.assign(new Error("CREATE command denied to user for table 'omp_session_files_ids'"), {
					errno: 1142,
				});
			}
			// The server's version, read once at start-up.
			if (sql === "SELECT VERSION() AS version") return mysqlResult(0, [{ version: "8.4.0" }]);
			if (sql.startsWith("CREATE TABLE") || sql.startsWith("ALTER TABLE")) return mysqlResult(0);
			// A fresh table: the column probe finds nothing, so the store adds every column.
			if (sql.startsWith("SELECT column_name")) return mysqlResult(0);
			// The start that adds byte_len measures the rows written before it: this fresh table has none.
			if (sql.startsWith("UPDATE omp_session_files SET byte_len = ")) return mysqlResult(0);
			// The blob and reference tables' keys, as docs/session.md gives them.
			if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
				return mysqlResult(
					0,
					String(values[0]).endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }],
				);
			}
			// The server's max_allowed_packet, which every write's size is checked against: MySQL 8's default, for a
			// new connection and for the reading one.
			if (sql.startsWith("SELECT @@GLOBAL.max_allowed_packet")) {
				return mysqlResult(0, [{ max_packet: 64 * 1024 * 1024, session_packet: 64 * 1024 * 1024 }]);
			}
			if (sql.startsWith("SELECT 1 AS found FROM omp_session_files_parts")) {
				return mysqlResult(0, orderedParts(values[0] as string).length > 0 ? [{ found: 1 }] : []);
			}
			if (sql === "SELECT path FROM omp_session_files WHERE path = ?") {
				const path = values[0] as string;
				return mysqlResult(0, rows.has(path) ? [{ path }] : []);
			}
			// The index load: each session's path, time and size.
			if (sql.startsWith("SELECT path")) {
				return mysqlResult(
					0,
					[...rows].map(([path, row]) => ({ path, mtime_ms: row.mtimeMs, byte_len: row.byteLen })),
				);
			}
			// A whole read: the session row, with its title columns, then its parts.
			if (sql.startsWith("SELECT 0 AS kind")) {
				const path = values[0] as string;
				const row = rows.get(path);
				if (!row) return mysqlResult(0);
				const [title, title_source, title_updated_at] = row.title;
				return mysqlResult(0, [
					{ kind: 0, start_offset: 0, content: "", title, title_source, title_updated_at },
					...orderedParts(path).map(([offset, content]) => ({ kind: 1, start_offset: offset, content })),
				]);
			}
			if (sql.startsWith("SELECT byte_len")) {
				const row = rows.get(values[0] as string);
				return mysqlResult(0, row ? [{ byte_len: row.byteLen }] : []);
			}
			if (sql.startsWith("SELECT length(content) AS len")) {
				const staged = orderedParts(values[0] as string);
				return mysqlResult(
					0,
					staged.map(([, content]) => ({ len: Buffer.byteLength(content) })),
				);
			}
			if (/^UPDATE omp_session_files_parts (?:FORCE INDEX \(PRIMARY\) )?SET path/.test(sql)) {
				const [dst, src] = values as [string, string];
				const moved = parts.get(src);
				parts.delete(src);
				if (moved) parts.set(dst, moved);
				return mysqlResult(moved?.size ?? 0);
			}
			if (sql.startsWith("INSERT IGNORE INTO omp_session_files ")) {
				const [path, mtimeMs, title, source, updatedAt, byteLen] = values as [string, number, ...unknown[]];
				assertFits(path);
				if (rows.has(path)) return mysqlResult(0);
				rows.set(path, { byteLen: byteLen as number, mtimeMs, title: [title, source, updatedAt] });
				return mysqlResult(1);
			}
			if (sql.startsWith("INSERT INTO omp_session_files_parts")) {
				if (sql.includes(" SELECT ")) {
					const [byteLen, content, path] = values as [number, string, string];
					const row = rows.get(path);
					if (row && byteLen > 0) partsOf(path).set(row.byteLen - byteLen, content);
					return mysqlResult(row && byteLen > 0 ? 1 : 0);
				}
				const [path, offset, content] = values as [string, number, string];
				assertFits(path);
				partPaths.push(path);
				partsOf(path).set(offset, content);
				return mysqlResult(1);
			}
			if (sql.startsWith("INSERT INTO omp_session_files ")) {
				const path = values[0] as string;
				const existing = rows.get(path);
				if (sql.includes("byte_len = byte_len + ?")) {
					const [, mtimeMs, byteLen] = values as [string, number, number];
					rows.set(
						path,
						existing
							? { ...existing, byteLen: existing.byteLen + byteLen, mtimeMs }
							: { byteLen, mtimeMs, title: [null, null, null] },
					);
					return mysqlResult(existing ? 2 : 1);
				}
				const [, mtimeMs, title, source, updatedAt, byteLen] = values as [string, number, ...unknown[]];
				const next: FakeRow = { byteLen: byteLen as number, mtimeMs, title: [title, source, updatedAt] };
				rows.set(path, next);
				if (!existing) return mysqlResult(1);
				// Matched but unchanged: a real MySQL upsert reports affectedRows 0 here.
				const unchanged = JSON.stringify(existing) === JSON.stringify(next);
				return mysqlResult(unchanged ? 0 : 2);
			}
			// A delete of a path's parts, with the parts' primary key forced (comments between DELETE and WHERE).
			if (/^DELETE (?:.* )?FROM omp_session_files_parts\b/.test(sql)) {
				parts.delete(values[0] as string);
				return mysqlResult(1);
			}
			if (sql.startsWith("DELETE FROM omp_session_files ")) {
				return mysqlResult(rows.delete(values[0] as string) ? 1 : 0);
			}
			// A title update: MySQL counts only a row the update changed, so 0 when no row matches and 0 when the
			// matched row already holds every value the update sets, its write_id included.
			if (
				sql ===
				"UPDATE omp_session_files SET title = ?, title_source = ?, title_updated_at = ?, mtime_ms = ?, write_id = ? WHERE path = ?"
			) {
				const [title, source, updatedAt, mtimeMs, writeId, path] = values as [
					unknown,
					unknown,
					unknown,
					number,
					unknown,
					string,
				];
				const existing = rows.get(path);
				if (!existing) return mysqlResult(0);
				const next: FakeRow = { ...existing, mtimeMs, title: [title, source, updatedAt], writeId };
				rows.set(path, next);
				return mysqlResult(JSON.stringify(existing) === JSON.stringify(next) ? 0 : 1);
			}
			// The blob and reference tables, which hold nothing here: start-up's privilege probes, which change
			// no row, a full write's read of the references it replaces, and a delete's look for those it drops.
			if (
				/^(INSERT INTO|DELETE FROM|UPDATE|SELECT sha256(, byte_len|, path)? FROM) omp_session_files_(blobs|refs)\b/.test(
					sql,
				)
			) {
				return mysqlResult(0);
			}
			throw new Error(`mysqlFake: unhandled statement: ${sql.slice(0, 60)}`);
		},
		transaction: async callback => callback(client),
		// One connection, the fake's own: the store hands each journal write's `COMMIT` over on it (r6 section 4).
		reserve: async () => ({
			unsafe: (sql, values) => client.unsafe(sql, values),
			release: () => {},
			close: async () => {},
		}),
	};
	return {
		client,
		partPaths,
		statements,
		stored: path =>
			rows.has(path)
				? orderedParts(path)
						.map(([, content]) => content)
						.join("")
				: undefined,
		// Another client's committed row: an open transaction of this store that rolls back keeps it.
		put: (path, row) => {
			rows.set(path, row);
			before?.rows.set(path, row);
		},
		row: path => rows.get(path),
	};
}

const BODY = "title-slot-line\nheader-line\nentry-one\n";
const SIZE = Buffer.byteLength(BODY, "utf8");

describe("SqlSessionStorage (MySQL no-op replace)", () => {
	it("does not latch a false conflict when affectedRows is 0 for a byte-identical body", async () => {
		// The sync publish path (`writeTextSync`, used by manager rewrites) has
		// no content readback: a backend `SessionWriteConflictError` lands in
		// the drain error latch. Identical bodies must not produce one.
		const { client, stored } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });
		expect(storage.adapter).toBe("mysql");
		await storage.writeText("/s/n.jsonl", BODY);

		// `writeTextSync` has no content readback: a backend conflict would land in the drain error latch.
		storage.writeTextSync("/s/n.jsonl", BODY, { expectedSize: SIZE });
		await storage.drain();
		expect(stored("/s/n.jsonl")).toBe(BODY);
	});

	it("commits a byte-identical writeTextAtomic at the current size", async () => {
		const { client, stored } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });

		await storage.writeText("/s/a.jsonl", BODY);
		const size = Buffer.byteLength(BODY, "utf8");

		await storage.writeTextAtomic("/s/a.jsonl", BODY, { expectedSize: size });
		expect(stored("/s/a.jsonl")).toBe(BODY);
	});

	it("still throws a genuine conflict when another writer changed the body", async () => {
		const { client, stored } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });
		const peer = await SqlSessionStorage.create({ client });

		await storage.writeText("/s/c.jsonl", BODY);
		const staleSize = Buffer.byteLength(BODY, "utf8");
		await peer.refresh();
		await peer.writeText("/s/c.jsonl", `${BODY}peer-line\n`);

		await expect(storage.writeTextAtomic("/s/c.jsonl", BODY, { expectedSize: staleSize })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
		expect(stored("/s/c.jsonl")).toBe(`${BODY}peer-line\n`);
	});

	it("still throws when another writer removed the row", async () => {
		const { client, stored } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });
		const peer = await SqlSessionStorage.create({ client });

		await storage.writeText("/s/gone.jsonl", BODY);
		await peer.refresh();
		await peer.unlink("/s/gone.jsonl");

		await expect(
			storage.writeTextAtomic("/s/gone.jsonl", BODY, { expectedSize: Buffer.byteLength(BODY, "utf8") }),
		).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(stored("/s/gone.jsonl")).toBeUndefined();
	});
});

const TITLE: SessionTitleUpdate = { title: "Renamed", source: "user", updatedAt: "2026-01-01T00:00:00.000Z" };

// A title update that MySQL counts as 0 changed rows matched no row: every update sets a new write_id, so a row it
// matched always counts as changed. That count is the request's own answer: the session is gone, the attempt rolls back
// with no receipt, and no read of the row's title columns answers success in its place (r6 section 4, decision 7).
describe("SqlSessionStorage (MySQL title update)", () => {
	it("refuses as gone a title update that MySQL counts as 0 changed rows, rolled back, with no read of the row's title (r6 section 4)", async () => {
		const { client, row, statements } = mysqlFake();
		// The update runs twice in its transaction: the second run sets what the first set, write_id included, so
		// MySQL counts 0 for it.
		const storage = await SqlSessionStorage.create({
			client: racingTitleUpdate(client, async update => {
				await update();
				return update();
			}),
		});
		await storage.writeText("/s/titled.jsonl", BODY);
		const stored = row("/s/titled.jsonl");
		const from = statements.length;

		await expect(storage.updateSessionTitle("/s/titled.jsonl", TITLE)).rejects.toMatchObject({ code: "ENOENT" });
		const sent = statements.slice(from);
		expect({
			row: row("/s/titled.jsonl"),
			titleReads: sent.filter(sql => /^SELECT title, title_source\b/.test(sql)).length,
			receipts: sent.filter(sql => /^UPDATE omp_session_files_reqs SET result\b/.test(sql)).length,
		}).toEqual({ row: stored, titleReads: 0, receipts: 0 });
	}, 10_000);

	it("rejects a title update with ENOENT when MySQL counts 0 changed rows and the row is gone", async () => {
		const { client, stored } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });
		const peer = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/title-gone.jsonl", BODY);
		await peer.refresh();
		await peer.unlink("/s/title-gone.jsonl");

		await expect(storage.updateSessionTitle("/s/title-gone.jsonl", TITLE)).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(stored("/s/title-gone.jsonl")).toBeUndefined();
	}, 10_000);

	// A replacement row after an absent-row update must not make the caller believe its title was stored.
	const OTHER_ROWS: ReadonlyArray<{ differs: string; row: (update: FakeRow) => FakeRow }> = [
		{ differs: "title", row: update => ({ ...update, title: ["Another title", update.title[1], update.title[2]] }) },
		{ differs: "title source", row: update => ({ ...update, title: [update.title[0], "auto", update.title[2]] }) },
		{
			differs: "title time",
			row: update => ({ ...update, title: [update.title[0], update.title[1], "2026-01-02T00:00:00.000Z"] }),
		},
		{ differs: "modification time", row: update => ({ ...update, mtimeMs: update.mtimeMs + 1 }) },
	];
	for (const { differs, row } of OTHER_ROWS) {
		it(`rejects a title update with ENOENT, writing nothing, when MySQL counts 0 changed rows and another client created the row with another ${differs}`, async () => {
			const { client, put, row: rowAt } = mysqlFake();
			let created: FakeRow | undefined;
			const storage = await SqlSessionStorage.create({
				client: racingTitleUpdate(client, async (update, _query, values) => {
					const result = await update();
					const [title, source, updatedAt, mtimeMs] = values as [unknown, unknown, unknown, number];
					const path = values.at(-1) as string;
					created = row({ byteLen: 0, mtimeMs, title: [title, source, updatedAt] });
					put(path, created);
					return result;
				}),
			});
			const peer = await SqlSessionStorage.create({ client });
			await storage.writeText("/s/taken.jsonl", BODY);
			await peer.refresh();
			await peer.unlink("/s/taken.jsonl");

			await expect(storage.updateSessionTitle("/s/taken.jsonl", TITLE)).rejects.toMatchObject({ code: "ENOENT" });
			expect({ raced: created !== undefined, row: rowAt("/s/taken.jsonl") }).toEqual({ raced: true, row: created });
		}, 10_000);
	}
});

describe("SqlSessionStorage (MySQL streamed rewrites)", () => {
	// If this regresses, a session on MySQL storage whose path leaves no room for a staging path
	// (longer than 473 characters) has its whole transcript decoded into one string at every full
	// rewrite, or stages under a name past VARCHAR(512) and every full rewrite of it fails.
	it("stages a streamed rewrite, under a hashed name of at most 512 characters when its staging path would not fit VARCHAR(512)", async () => {
		const { client, stored, partPaths } = mysqlFake();
		const storage = await SqlSessionStorage.create({ client });
		const lines = ["title-slot-line\n", "header-line\n", "entry-one\n"];
		const short = "/s/short.jsonl";
		// 512 characters: its row fits, while `<path>#staging-<epoch>-<id>` would be 39 characters longer.
		const long = `/s/${"l".repeat(512 - "/s/".length - ".jsonl".length)}.jsonl`;
		const hash = new Bun.CryptoHasher("sha256").update(long).digest("hex");

		for (const path of [short, long]) {
			await storage.writeLinesAtomic(path, lines, { expectedSize: null });
			expect(stored(path)).toBe(lines.join(""));
		}
		// Every part went in under a staging path that fits, and was swapped in from there.
		expect(
			partPaths.map(path => ({
				name: path.replace(/#staging-\d{13}-[0-9a-f]{16}$/, "#staging-<epoch>-<id>"),
				fits: [...path].length <= 512,
			})),
		).toEqual([
			{ name: `${short}#staging-<epoch>-<id>`, fits: true },
			{ name: `#omp-staging/${hash}#staging-<epoch>-<id>`, fits: true },
		]);
	});
});
