/**
 * SQL session storage keeps each session's spend summary beside its bytes, in
 * `<table>_spend`: written in the transaction of the write it goes with,
 * bound to the session row's `byte_len` and `mtime_ms`, carried by this
 * build's title update and move, and gone with the session. `readSpend` reads
 * a summary that no longer matches the row (a write since by a writer that
 * publishes none, an older build's included) as unknown, and reads no part
 * and no content. A login that may not use the table, or a database whose
 * migration made none, writes as before and reads every summary as unknown.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names
 * a throwaway database, and on MySQL when `OMP_TEST_SQL_MYSQL_URL` does.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { decodeSpendSummary, type SessionSpend } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { heldClientError } from "../helpers/driver-text";
import { Longest, recordClient } from "../helpers/longest-value";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const ID = "01a1f700-0000-7000-8000-000000000001";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const TIMEOUT = 120_000;
const KiB = 1024;
/** What a hook's refusal of a statement says; the statement is not sent. */
const INJECTED = "canceling statement due to statement timeout";
/** Paths one `readSpend` call names in the bounded read. */
const PAGE = 100;
/**
 * A statement that writes the spend table: its upsert, or PostgreSQL's append statement with its spend step (the
 * only `WITH` statement that names the table).
 */
const SPEND_WRITE = /^(?:INSERT|WITH)\b[\s\S]*\b\w+_spend\b/;

/** A transcript line: a user message with `text`. */
function message(id: string, text: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TIMESTAMP, message: { role: "user", content: text, timestamp: 0 } })}\n`;
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** A session file in `db`'s directory. */
function fileOf(db: LeaseDb, name: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", name);
}

/**
 * What a test sees of its store's client: every statement and its bound values, in order, the longest value noted
 * ({@link recordClient}), and `before`, which runs ahead of each statement inside its transaction (a throw fails it
 * unsent; a wait holds the transaction open).
 */
interface Watch {
	readonly sent: Array<{ query: string; values: readonly unknown[] }>;
	readonly longest: Longest;
	before: ((query: string, values: readonly unknown[]) => Promise<void> | void) | undefined;
}

function watch(): Watch {
	return { sent: [], longest: new Longest(), before: undefined };
}

/** `client` as {@link Watch} `seen` sees it. */
function watched(seen: Watch): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	return client =>
		recordClient(client, seen.longest, async (query, values) => {
			seen.sent.push({ query, values: values ?? [] });
			await seen.before?.(query, values ?? []);
		});
}

/** `storage.readSpend(paths)`; fails on a storage without it. */
async function readSpend(
	storage: SqlSessionStorage,
	paths: readonly string[],
): Promise<Map<string, number | undefined>> {
	const read = await storage.readSpend?.(paths);
	if (!read) throw new Error("the storage has no readSpend");
	return read;
}

/** The spend `storage` reads for `file`: its cost, `"unknown"`, or `"absent"` when the store holds no `file`. */
async function spendOf(storage: SqlSessionStorage, file: string): Promise<number | "unknown" | "absent"> {
	const read = await readSpend(storage, [file]);
	if (!read.has(file)) return "absent";
	return read.get(file) ?? "unknown";
}

/** The spend rows the table holds for `paths`, raw, with each summary decoded. */
async function spendRows(
	db: LeaseDb,
	paths: readonly string[],
): Promise<Array<{ path: string; spend: SessionSpend | undefined; mtime: number }>> {
	const rows: Array<{ path: string; spend: SessionSpend | undefined; mtime: number }> = [];
	for (const file of paths) {
		for (const row of await db.sql(`SELECT path, summary, mtime FROM ${db.table}_spend WHERE path = @1`, [file])) {
			rows.push({
				path: String(row.path),
				spend: decodeSpendSummary(String(row.summary)),
				mtime: Number(row.mtime),
			});
		}
	}
	return rows;
}

/**
 * The summary each spend write `seen` saw from `from` on bound, decoded, in order: one a statement (MySQL's upsert
 * binds its summary twice, once for the insert and once for the update).
 */
function boundSummaries(seen: Watch, from: number): SessionSpend[] {
	const spends: SessionSpend[] = [];
	for (const { query, values } of seen.sent.slice(from)) {
		if (!SPEND_WRITE.test(query)) continue;
		const spend = values.map(value => decodeSpendSummary(value)).find(decoded => decoded !== undefined);
		if (spend) spends.push(spend);
	}
	return spends;
}

/** Whether `seen` bound one value that holds every line of `ids` (see {@link message}): lines stored together. */
function boundTogether(seen: Watch, from: number, ids: readonly string[]): boolean {
	return seen.sent
		.slice(from)
		.some(({ values }) =>
			values.some(
				value => typeof value === "string" && ids.every(id => value.includes(`"id":${JSON.stringify(id)}`)),
			),
		);
}

/**
 * What `promise` settled as: `"ok"`, or the error it rejected with as the store hands a client's error on, held:
 * its message (the client's codes alone) and the client's own words, which it keeps as its `driverError`.
 */
function outcome(promise: Promise<unknown>): Promise<"ok" | { message: string; words: string }> {
	return promise.then(
		() => "ok" as const,
		(error: unknown) => {
			const driver = heldClientError(error);
			return {
				message: error instanceof Error ? error.message : String(error),
				words: driver instanceof Error ? driver.message : String(driver),
			};
		},
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL session storage keeps spend summaries (${adapter})`, () => {
		it(
			"reads the cost each committed write published: a whole write, an append, a batch, the per-line run after a rolled-back batch, and a streamed write",
			async () => {
				// If this regresses, a parent reads no worker's spend, or a stale one: a write's summary is not kept, a
				// batch keeps another line's, the lines run again after a rolled-back batch lose their own, or a
				// streamed rewrite keeps none.
				await using db = await openLeaseDb(adapter, url ?? "");
				const seen = watch();
				const storage = await db.open({ claims: false, wrap: watched(seen) });
				const file = fileOf(db, `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				const header = transcript(ID, "spend");
				await storage.writeTextAtomic(file, header, { spendCost: 0.25 });
				const read: Record<string, unknown> = { whole: await spendOf(storage, file) };

				let size = bytes(header);
				const writer = storage.openWriter(file);
				const one = message("one", "a line alone");
				size += bytes(one);
				await writer.append(one, { cost: 0.5, size });
				read.append = await spendOf(storage, file);

				/** Append `head` and hold its statement while `queued` lines queue behind it, then let them all go. */
				const appendBehind = async (
					head: [string, number],
					queued: Array<[string, number]>,
				): Promise<Array<{ line: string; spend: SessionSpend }>> => {
					const gate = Promise.withResolvers<void>();
					const reached = Promise.withResolvers<void>();
					const held = seen.before;
					seen.before = async (query, values) => {
						if (values.includes(head[0])) {
							seen.before = held;
							reached.resolve();
							await gate.promise;
						}
						await held?.(query, values);
					};
					const lines: Array<{ line: string; spend: SessionSpend }> = [];
					const pending: Array<Promise<void>> = [];
					for (const [index, [line, cost]] of [head, ...queued].entries()) {
						size += bytes(line);
						const spend = { cost, size };
						lines.push({ line, spend });
						pending.push(writer.append(line, spend));
						if (index === 0) await reached.promise;
					}
					gate.resolve();
					await Promise.all(pending);
					return lines;
				};

				const batchFrom = seen.sent.length;
				await appendBehind(
					[message("two", "the line in flight"), 0.75],
					[
						[message("three", "first queued"), 1],
						[message("four", "second queued"), 1.25],
						[message("five", "third queued"), 1.5],
					],
				);
				read.batch = await spendOf(storage, file);
				read.batched = boundTogether(seen, batchFrom, ["three", "four", "five"]);

				// The statement that carries the batch's lines fails unsent, so its transaction rolls back and each
				// line is appended again alone, with its own summary.
				const fallbackFrom = seen.sent.length;
				seen.before = (_query, values) => {
					const together = values.some(
						value => typeof value === "string" && value.includes('"id":"seven"') && value.includes('"id":"nine"'),
					);
					if (!together) return;
					seen.before = undefined;
					throw new Error(INJECTED);
				};
				const fallback = await appendBehind(
					[message("six", "the line in flight"), 1.75],
					[
						[message("seven", "first queued"), 2],
						[message("eight", "second queued"), 2.25],
						[message("nine", "third queued"), 2.5],
					],
				);
				read.fallback = await spendOf(storage, file);
				read.rolledBack = boundTogether(seen, fallbackFrom, ["seven", "eight", "nine"]);
				read.fallbackSummaries = boundSummaries(seen, fallbackFrom).slice(-3);
				await writer.close();

				// About 2.9 MiB of lines: a streamed rewrite through staging parts.
				const lines = [
					header,
					...Array.from({ length: 24 }, (_unused, n) => message(`big${n}`, "€".repeat(40 * KiB))),
				];
				const streamFrom = seen.sent.length;
				await storage.writeLinesAtomic(file, lines, { spendCost: 3.5 });
				read.streamed = await spendOf(storage, file);
				read.staged = seen.sent
					.slice(streamFrom)
					.some(({ values }) => values.some(value => typeof value === "string" && value.includes("#staging-")));

				expect(read).toEqual({
					whole: 0.25,
					append: 0.5,
					batch: 1.5,
					batched: true,
					fallback: 2.5,
					rolledBack: true,
					fallbackSummaries: fallback.slice(1).map(({ spend }) => spend),
					streamed: 3.5,
					staged: true,
				});
				expect((await db.row(file))?.byteLen).toBe(bytes(lines.join("")));
			},
			TIMEOUT,
		);

		it(
			"fails a write whose spend statement fails, storing none of its bytes, and keeps the summary before it valid",
			async () => {
				// If this regresses, the summary is written outside the bytes' transaction: a failed summary leaves bytes
				// that no summary counts, or a failed write leaves a summary for bytes that are not there.
				await using db = await openLeaseDb(adapter, url ?? "");
				const seen = watch();
				const storage = await db.open({ claims: false, wrap: watched(seen) });
				const file = fileOf(db, `2026-12-25T00-00-01-000Z_${ID}.jsonl`);
				const header = transcript(ID, "faults");
				await storage.writeTextAtomic(file, header, { spendCost: 0.25 });
				const one = message("one", "a line alone");
				const size = bytes(header + one);
				const writer = storage.openWriter(file);
				await writer.append(one, { cost: 0.5, size });

				// Each write below reaches its spend statement, which fails unsent.
				seen.before = query => {
					if (SPEND_WRITE.test(query)) throw new Error(INJECTED);
				};
				const wholeFrom = seen.sent.length;
				const whole = await outcome(storage.writeTextAtomic(file, transcript(ID, "a rewrite"), { spendCost: 9 }));
				const afterWhole = {
					reached: boundSummaries(seen, wholeFrom).map(spend => spend.cost),
					content: (await db.row(file))?.content,
					spend: await spendOf(storage, file),
				};
				const appendFrom = seen.sent.length;
				const append = await outcome(writer.append(message("two", "refused"), { cost: 0.75, size: size + 100 }));
				const afterAppend = {
					reached: boundSummaries(seen, appendFrom).map(spend => spend.cost),
					byteLen: (await db.row(file))?.byteLen,
					spend: await spendOf(storage, file),
				};
				seen.before = undefined;

				// The injected refusal carries no code, so each held error's message names none.
				const refused = { message: "SQL client error with no code", words: INJECTED };
				expect({ whole, afterWhole, append, afterAppend }).toEqual({
					whole: refused,
					afterWhole: { reached: [9], content: header + one, spend: 0.5 },
					append: refused,
					afterAppend: { reached: [0.75], byteLen: size, spend: 0.5 },
				});
				await writer.close().catch(() => undefined);
			},
			TIMEOUT,
		);

		it(
			"reads a write since by another writer or an older build as unknown, carries a summary through this build's title update and move, and drops it with the session",
			async () => {
				// If this regresses, a parent bills a worker by a stale total after another writer changed the journal,
				// or loses a valid total at a rename or a title update, or a new file at a removed one's path inherits
				// its total.
				await using db = await openLeaseDb(adapter, url ?? "");
				const seen = watch();
				const storage = await db.open({ claims: false, wrap: watched(seen) });
				const file = fileOf(db, `2026-12-25T00-00-02-000Z_${ID}.jsonl`);
				const moved = fileOf(db, `2026-12-25T00-00-03-000Z_${ID}.jsonl`);
				const header = transcript(ID, "spend");
				const read: Record<string, unknown> = {};

				await storage.writeTextAtomic(file, header, { spendCost: 0.25 });
				await storage.updateSessionTitle(file, { title: "Named", source: "user", updatedAt: TIMESTAMP });
				await storage.drain();
				read.title = await spendOf(storage, file);
				await storage.rename(file, moved);
				read.moved = Object.fromEntries(await readSpend(storage, [file, moved]));

				// An older build's title update: the title and the time, no spend row.
				await db.sql(
					`UPDATE ${db.table} SET title = @1, title_source = 'user', title_updated_at = @2, mtime_ms = mtime_ms + 1 WHERE path = @3`,
					["Older", TIMESTAMP, moved],
				);
				read.olderTitle = await spendOf(storage, moved);

				// Another store's append that publishes no summary.
				storage.writeTextSync(moved, header, { spendCost: 0.5 });
				await storage.drain();
				read.republished = await spendOf(storage, moved);
				const other = await db.open({ claims: false });
				const otherWriter = other.openWriter(moved);
				await otherWriter.append(message("foreign", "another writer's line"));
				await otherWriter.close();
				read.foreignAppend = await spendOf(storage, moved);

				// Another store's whole write of the same length, with no summary.
				await storage.writeTextAtomic(moved, header, { spendCost: 0.75 });
				const sameLength = header.replace("spend", "SPEND");
				expect(bytes(sameLength)).toBe(bytes(header));
				await other.refresh();
				await other.writeTextAtomic(moved, sameLength);
				read.foreignWhole = await spendOf(storage, moved);

				// An older build's rewrite of the same length: the time changes, no spend row.
				await storage.refresh();
				await storage.writeTextAtomic(moved, header, { spendCost: 1 });
				read.beforeOlderWhole = await spendOf(storage, moved);
				await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [moved]);
				read.olderWhole = await spendOf(storage, moved);

				// An older build's write of the same length lands while this build's title update runs: on MySQL after
				// the update read the row and before its conditional update, on SQLite before the transaction that
				// reads the row, on PostgreSQL before the update that reads it under its lock. No summary carries.
				await storage.writeTextAtomic(moved, header, { spendCost: 1.5 });
				read.beforeRacingTitle = await spendOf(storage, moved);
				let raced = false;
				const titleStatement = {
					sqlite: (query: string) => query === "BEGIN IMMEDIATE",
					postgres: (query: string) => / AS old_mtime FROM /.test(query),
					mysql: (query: string) => / AND mtime_ms = \S+ AND byte_len = /.test(query),
				}[adapter];
				seen.before = async query => {
					const due = titleStatement(query);
					if (!due) return;
					seen.before = undefined;
					raced = true;
					await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [moved]);
				};
				await storage.updateSessionTitle(moved, { title: "Raced", source: "user", updatedAt: TIMESTAMP });
				await storage.drain();
				seen.before = undefined;
				read.racingTitle = { raced, spend: await spendOf(storage, moved), title: (await db.row(moved))?.title };

				// A replacing move: the destination's own row goes, the source's takes its place.
				const source = fileOf(db, "replacing-source.jsonl");
				const target = fileOf(db, "replacing-target.jsonl");
				const sourceText = transcript(ID, "the source");
				await storage.writeTextAtomic(source, sourceText, { spendCost: 2 });
				await storage.writeTextAtomic(target, transcript(ID, "the replaced target, longer"), { spendCost: 3 });
				await storage.rename(source, target);
				read.replaced = {
					read: Object.fromEntries(await readSpend(storage, [source, target])),
					rows: (await spendRows(db, [source, target])).map(row => ({ path: row.path, spend: row.spend })),
				};

				// A removed path takes its row; a later file there, of the same length and time, written by a build
				// that writes no spend row, does not read it.
				const [kept] = await spendRows(db, [target]);
				await storage.unlink(target);
				read.unlinked = {
					rows: await spendRows(db, [target]),
					read: Object.fromEntries(await readSpend(storage, [target])),
				};
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
					target,
					sourceText,
					kept?.mtime,
					bytes(sourceText),
				]);
				read.recreated = await spendOf(storage, target);

				// A directory delete takes the rows of the session and the files under it.
				const root = fileOf(db, "root.jsonl");
				const child = `${root.slice(0, -".jsonl".length)}/child.jsonl`;
				await storage.writeTextAtomic(root, transcript(ID, "root"), { spendCost: 4 });
				await storage.writeTextAtomic(child, transcript(ID, "child"), { spendCost: 5 });
				read.beforeDirectoryDelete = Object.fromEntries(await readSpend(storage, [root, child]));
				await storage.deleteSessionWithArtifacts(root);
				read.directoryDeleted = await spendRows(db, [root, child]);

				expect(read).toEqual({
					title: 0.25,
					moved: { [moved]: 0.25 },
					olderTitle: "unknown",
					republished: 0.5,
					foreignAppend: "unknown",
					foreignWhole: "unknown",
					beforeOlderWhole: 1,
					olderWhole: "unknown",
					beforeRacingTitle: 1.5,
					racingTitle: { raced: true, spend: "unknown", title: "Raced" },
					replaced: {
						read: { [target]: 2 },
						rows: [{ path: target, spend: { cost: 2, size: bytes(sourceText) } }],
					},
					unlinked: { rows: [], read: {} },
					recreated: "unknown",
					beforeDirectoryDelete: { [root]: 4, [child]: 5 },
					directoryDeleted: [],
				});
			},
			TIMEOUT,
		);

		it(
			"reads as unknown an append whose writer counted no other store's append before it, on a store that claims nothing",
			async () => {
				// If this regresses, the summary binds the length the store finds after the append instead of the one its
				// writer counted, and a writer that missed another store's lines publishes a total for bytes it never read.
				await using db = await openLeaseDb(adapter, url ?? "");
				const first = await db.open({ claims: false });
				const file = fileOf(db, `2026-12-25T00-00-04-000Z_${ID}.jsonl`);
				const header = transcript(ID, "two writers");
				await first.writeTextAtomic(file, header, { spendCost: 0.25 });
				const second = await db.open({ claims: false });
				const firstLine = message("first", "the first store's line");
				await first.openWriter(file).append(firstLine, { cost: 0.5, size: bytes(header + firstLine) });
				const before = await spendOf(first, file);
				const secondLine = message("second", "the second store's line");
				await second.openWriter(file).append(secondLine, { cost: 7, size: bytes(header + secondLine) });

				expect({
					before,
					after: await spendOf(first, file),
					byteLen: (await db.row(file))?.byteLen,
				}).toEqual({ before: 0.5, after: "unknown", byteLen: bytes(header + firstLine + secondLine) });
			},
			TIMEOUT,
		);

		it(
			"writes as before, and reads every summary as unknown, where an external migration made no spend table",
			async () => {
				// If this regresses, a store on tables an external migration owns fails its writes for want of a table
				// it never needed, or makes one with no DDL allowed.
				await using db = await openLeaseDb(adapter, url ?? "");
				await (await db.open({ claims: false })).drain();
				await db.sql(`DROP TABLE ${db.table}_spend`);
				const storage = await db.open({ claims: false, createTable: false });
				const read = await writesWithoutSummaries(db, storage);
				const [present] = await db.sql(
					{
						postgres: `SELECT to_regclass('public.${db.table}_spend') IS NOT NULL AS present`,
						mysql: `SELECT COUNT(*) > 0 AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${db.table}_spend'`,
						sqlite: `SELECT COUNT(*) > 0 AS present FROM sqlite_master WHERE type = 'table' AND name = '${db.table}_spend'`,
					}[adapter],
				);
				// PostgreSQL answers a boolean, MySQL and SQLite a 0 or a 1.
				const tableMade = present?.present === true || Number(present?.present) === 1;
				expect({ ...read, tableMade }).toEqual({
					...WITHOUT_SUMMARIES,
					tableMade: false,
				});
			},
			TIMEOUT,
		);

		it.skipIf(adapter !== "postgres")(
			"writes as before, and reads every summary as unknown, for a login with no privilege on the spend table",
			async () => {
				// If this regresses, a login an operator granted the session tables but not the new spend table fails
				// every write, or a store reads a table its login may not read.
				await using db = await openLeaseDb(adapter, url ?? "");
				await (await db.open({ claims: false })).drain();
				const role = `spend_none_${process.pid}_${Date.now().toString(36)}`;
				const granted = [
					db.table,
					`${db.table}_parts`,
					`${db.table}_blobs`,
					`${db.table}_refs`,
					`${db.table}_ids`,
					db.leaseTable,
				];
				for (const statement of [
					`CREATE ROLE ${role} LOGIN`,
					`GRANT ${role} TO CURRENT_USER`,
					`GRANT USAGE ON SCHEMA public TO ${role}`,
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ${granted.join(", ")} TO ${role}`,
				]) {
					await db.sql(statement);
				}
				const dsn = new URL(db.dsn);
				dsn.username = role;
				const client = new SQL(dsn.toString());
				try {
					const storage = await SqlSessionStorage.create({
						client,
						table: db.table,
						leaseTable: db.leaseTable,
						claims: false,
					});
					await storage.refresh();
					const [rights] = await db.sql(
						`SELECT has_table_privilege(@1, '${db.table}_spend', 'SELECT') AS can_select, has_table_privilege(@1, '${db.table}_spend', 'INSERT') AS can_insert`,
						[role],
					);
					expect(await writesWithoutSummaries(db, storage)).toEqual(WITHOUT_SUMMARIES);
					expect(rights).toEqual({ can_select: false, can_insert: false });
					await storage.drain();
				} finally {
					await client.end();
					await db.sql(`DROP OWNED BY ${role}`);
					await db.sql(`DROP ROLE ${role}`);
				}
			},
			TIMEOUT,
		);

		it(
			"reads 300 summaries in pages of 100: one statement a page, no part or content read, and a bounded answer",
			async () => {
				// If this regresses, a parent's startup reads every worker's transcript to show its total, or one read
				// names every path at once, or answers with more than the summaries.
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const files = Array.from({ length: 3 * PAGE }, (_unused, n) =>
					fileOf(db, `worker-${String(n).padStart(3, "0")}.jsonl`),
				);
				const expected = new Map(files.map((file, n) => [file, n / 8]));
				await Promise.all(
					files.map((file, n) =>
						writer.writeTextAtomic(file, transcript(ID, `worker ${n} ${"x".repeat(200)}`), { spendCost: n / 8 }),
					),
				);
				await writer.drain();
				const seen = watch();
				const reader = await db.open({ claims: false, wrap: watched(seen) });
				seen.sent.length = 0;
				seen.longest.reset();
				const read = new Map<string, number | undefined>();
				for (let start = 0; start < files.length; start += PAGE) {
					const page = await readSpend(reader, files.slice(start, start + PAGE));
					for (const [file, cost] of page) read.set(file, cost);
				}
				const statements = seen.sent.map(({ query }) => query);
				// A page's answer: each row's path, its two sizes and two times as numbers or text, and a summary.
				const longestPath = Math.max(...files.map(bytes));
				const ceiling = PAGE * (longestPath + 96);
				expect({
					reads: statements.filter(query => /\bLEFT JOIN\b/.test(query) && query.includes(`${db.table}_spend`))
						.length,
					parts: statements.filter(query => query.includes(`${db.table}_parts`)),
					content: statements.filter(query => /\bcontent\b/.test(query)),
					answer: seen.longest.bytes <= ceiling ? "bounded" : `${seen.longest.what}: ${seen.longest.bytes} bytes`,
					read: Object.fromEntries(read),
				}).toEqual({
					reads: 3,
					parts: [],
					content: [],
					answer: "bounded",
					read: Object.fromEntries(expected),
				});
			},
			TIMEOUT,
		);
	});
}

/** What {@link writesWithoutSummaries} reads on a store that keeps no summaries. */
const WITHOUT_SUMMARIES = {
	whole: "unknown",
	append: "unknown",
	title: "unknown",
	moved: "unknown",
	streamed: "unknown",
	stored: true,
	removed: "absent",
};

/**
 * Every write a store makes, each with a summary, on a store that keeps none: they land as they would, and each
 * summary reads as unknown.
 */
async function writesWithoutSummaries(db: LeaseDb, storage: SqlSessionStorage): Promise<Record<string, unknown>> {
	const file = fileOf(db, `2026-12-25T00-00-05-000Z_${ID}.jsonl`);
	const moved = fileOf(db, `2026-12-25T00-00-06-000Z_${ID}.jsonl`);
	const header = transcript(ID, "no summaries");
	const read: Record<string, unknown> = {};
	await storage.writeTextAtomic(file, header, { spendCost: 0.25 });
	read.whole = await spendOf(storage, file);
	const line = message("one", "a line");
	const writer = storage.openWriter(file);
	await writer.append(line, { cost: 0.5, size: bytes(header + line) });
	await writer.close();
	read.append = await spendOf(storage, file);
	await storage.updateSessionTitle(file, { title: "Named", source: "user", updatedAt: TIMESTAMP });
	await storage.drain();
	read.title = await spendOf(storage, file);
	await storage.rename(file, moved);
	read.moved = await spendOf(storage, moved);
	const lines = [header, line, message("two", "another line")];
	await storage.writeLinesAtomic(moved, lines, { spendCost: 0.75 });
	read.streamed = await spendOf(storage, moved);
	read.stored = (await db.row(moved))?.content === lines.join("");
	await storage.unlink(moved);
	read.removed = await spendOf(storage, moved);
	return read;
}
