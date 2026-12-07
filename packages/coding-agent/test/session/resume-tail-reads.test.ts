/**
 * `c-resume-reads`: a resume of a session whose newest compaction lies near its end reads the header and the
 * entries from that compaction's first kept entry on, in windows read back from the end, and no more of the store
 * than that tail plus one window; a session with no compaction, with a compaction an older build wrote (no record),
 * with a record too large, of an older format or unreadable, or with no usable compaction in the second half, is read
 * whole as before. Sessions of 1, 10 and 50 MB are generated through `SessionManager` as the design report's
 * generator made them, and stored in SQL storage as a long session is: the first lines in the session row, the rest
 * as appended parts of about 64 KiB. Each open counts the rows and bytes the store returned to it, and prints them.
 *
 * Runs on SQLite always, and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { byteSize } from "../helpers/longest-value";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import {
	generateSession,
	type GeneratedSession,
	KiB,
	MiB,
	openAgentSession,
	type OpenedSession,
	pathSince,
	recordsWithOffsets,
	rewriteCompaction,
	shapeOf,
} from "./resume-tail-fixture";
import { reserveWrapped } from "./sql-session-lease-fixture";

const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];
const TIMEOUT = 600_000;
/** Bytes of each part a long session's appends store. */
const PART_BYTES = 64 * KiB;
const FIRST_WINDOW = 512 * KiB;

/** Rows, values' bytes and statements a store's client returned while `counting` is on. */
class Counter {
	counting = false;
	rows = 0;
	bytes = 0;
	statements = 0;

	reset(): void {
		this.rows = 0;
		this.bytes = 0;
		this.statements = 0;
	}

	/** `client` with every statement's returned rows counted, its transactions' and reserved connections' too. */
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const exec = async (
			executor: SqlSessionStorageTransaction,
			query: string,
			values: unknown[] | undefined,
		): Promise<SqlSessionStorageResult> => {
			const rows = await executor.unsafe(query, values);
			if (
				!this.counting ||
				!query.includes("_parts") ||
				!/\bselect\b/i.test(query) ||
				/\b(insert|update|delete)\b/i.test(query)
			)
				return rows;
			this.statements++;
			const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows];
			for (const result of results) {
				for (const row of result as Array<Record<string, unknown>>) {
					this.rows++;
					for (const value of Object.values(row)) this.bytes += byteSize(value);
				}
			}
			return rows;
		};
		const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe: (query, values) => exec(executor, query, values),
		});
		return {
			options: client.options,
			unsafe: (query, values) => exec(client, query, values),
			transaction: callback => client.transaction(async transaction => callback(counted(transaction))),
			...reserveWrapped(client, counted),
		};
	}
}

let tableSeq = 0;

/** One backend's store: a fresh table, the counter on its client, and the cleanup that drops the tables. */
class Db {
	readonly table = `omp_m6_reads_${process.pid}_${Date.now().toString(36)}_${tableSeq++}`;
	readonly client: InstanceType<typeof SQL>;
	readonly counter = new Counter();
	readonly #dir: TempDir | undefined;

	constructor(adapter: SqlSessionStorageAdapter, url: string) {
		if (adapter === "sqlite") {
			this.#dir = TempDir.createSync("@omp-m6-reads-sqlite-");
			this.client = new SQL(`sqlite:${this.#dir.join("sessions.sqlite")}`);
		} else {
			this.client = new SQL(url);
		}
	}

	open(): Promise<SqlSessionStorage> {
		return SqlSessionStorage.create({ client: this.counter.wrap(this.client), table: this.table });
	}

	async close(): Promise<void> {
		await dropSessionStoreTables(this.client, this.table);
		await this.client.end();
		this.#dir?.removeSync();
	}
}

/** Store the file `file` at `target` as a long session stores it: its first two lines whole, then 64 KiB appends. */
async function store(storage: SqlSessionStorage, file: string, target: string): Promise<void> {
	const bytes = await Bun.file(file).bytes();
	let head = 0;
	for (let lines = 0; lines < 2; lines++) head = bytes.indexOf(0x0a, head) + 1;
	await storage.writeText(target, Buffer.from(bytes.subarray(0, head)).toString("utf8"));
	const writer = storage.openWriter(target);
	let at = head;
	while (at < bytes.length) {
		let end = Math.min(at + PART_BYTES, bytes.length);
		// Cut at a line end, as an append of whole entries does.
		const newline = bytes.indexOf(0x0a, end - 1);
		end = newline === -1 ? bytes.length : newline + 1;
		await writer.append(Buffer.from(bytes.subarray(at, end)).toString("utf8"));
		at = end;
	}
	await writer.close();
	await storage.drain();
}

/** A session `name` for the cases: generated, then changed by `change` where given. */
interface Case {
	name: string;
	session: GeneratedSession;
	/** The open reads from the newest compaction on. */
	partial: boolean;
}

/** The first window back from the end that holds the line at `offset` of a session of `size` bytes. */
function windowHolding(size: number, offset: number): number {
	let window = FIRST_WINDOW;
	while (size - window > offset) window *= 4;
	return window;
}

describe("c-resume-reads: what a resume reads of the store", () => {
	let root: TempDir;
	const cases: Case[] = [];

	beforeAll(async () => {
		root = TempDir.createSync("@omp-m6-reads-");
		const at = (name: string) => {
			const dir = path.join(root.path(), name);
			return dir;
		};
		// The design report's layout: a compaction every 8 MB, the last one 300 KB before the end.
		for (const [name, bytes] of [
			["1 MB", 1 * MiB],
			["10 MB", 10 * MiB],
			["50 MB", 50 * MiB],
		] as const) {
			cases.push({
				name,
				session: await generateSession(at(name), bytes, { every: 8 * MiB, lastBefore: 300 * KiB }),
				partial: true,
			});
		}
		const fallback = (name: string, session: GeneratedSession) => cases.push({ name, session, partial: false });
		fallback("no compaction", await generateSession(at("none"), 1.5 * MiB));
		const newest = async (name: string, change: (resume: Record<string, unknown>) => unknown) => {
			const session = await generateSession(at(name), 1.5 * MiB, { lastBefore: 300 * KiB });
			await rewriteCompaction(session.file, session.compactions.at(-1)!, compaction => {
				const resume = change(compaction.resume as unknown as Record<string, unknown>);
				if (resume === undefined) delete compaction.resume;
				else Object.assign(compaction, { resume });
			});
			fallback(name, session);
		};
		await newest("an older build's compaction (no record)", () => undefined);
		await newest("a record too large", resume => ({
			...resume,
			carried: [
				...(resume.carried as unknown[]),
				{
					entry: {
						type: "custom",
						id: "padding",
						parentId: null,
						timestamp: "",
						customType: "pad",
						data: "x".repeat(300 * KiB),
					},
					onPath: false,
				},
			],
		}));
		await newest("a record of an older format", resume => ({ ...resume, version: 0 }));
		await newest("an unreadable record", resume => ({ ...resume, entryCount: -1 }));
		await newest("a record built under other carry rules", resume => ({ ...resume, rules: "other rules" }));
		await newest("a record built under other reducer settings", resume => ({
			...resume,
			reducers: { ...(resume.reducers as Record<string, unknown>), digest: "other settings" },
		}));
		fallback(
			"no usable compaction in the second half",
			await generateSession(at("early"), 1.5 * MiB, { firstAt: 300 * KiB }),
		);
	}, TIMEOUT);

	afterAll(() => {
		root?.removeSync();
	});

	for (const { adapter, url } of BACKENDS) {
		it.skipIf(!url)(
			`reads the tail and one window by the partial path, and the whole session where it must (${adapter})`,
			async () => {
				const db = new Db(adapter, url ?? "");
				const report: string[] = [];
				// Every case is opened and measured before any is judged, so a failure still prints them all.
				const observed: unknown[] = [];
				const expected: unknown[] = [];
				try {
					const storage = await db.open();
					for (const item of cases) {
						const target = `/sessions/m6/${item.name.replaceAll(/[^a-z0-9]+/gi, "-")}.jsonl`;
						await store(storage, item.session.file, target);
						const records = await recordsWithOffsets(item.session.file);
						const size = Bun.file(item.session.file).size;
						const beforeFences = SessionManager.historyFenceHits.total;
						const reader = await db.open();
						const before = { ...SessionManager.transcriptLoads };
						db.counter.reset();
						db.counter.counting = true;
						const manager = await SessionManager.open(target, "/sessions/m6", reader, {
							suppressBreadcrumb: true,
						});
						let opened: OpenedSession | undefined;
						const phases: unknown[] = [];
						const capture = (phase: string) =>
							phases.push({
								phase,
								loaded: manager.isHistoryLoaded(),
								partial: SessionManager.transcriptLoads.partial - before.partial,
								full: SessionManager.transcriptLoads.full - before.full,
								history: SessionManager.transcriptLoads.history - before.history,
								fences: SessionManager.historyFenceHits.total - beforeFences,
							});
						if (item.partial) {
							opened = await openAgentSession(target, root.path(), reader, { sessionManager: manager });
							capture("SDK");
							const errors: unknown[] = [];
							await initializeExtensions(opened.session, {
								reportSendError: (_action, error) => errors.push(error),
								reportRuntimeError: error => errors.push(error),
							});
							expect(errors).toEqual([]);
							capture("hooks");
							await opened.session.prompt("one measured turn");
							expect(opened.requests).toHaveLength(1);
							capture("first request");
							expect(manager.isHistoryLoaded()).toBe(false);
							expect(SessionManager.transcriptLoads.history - before.history).toBe(0);
							expect(SessionManager.historyFenceHits.total - beforeFences).toBe(0);
						}
						if (!item.partial) await manager.admitHistory();
						db.counter.counting = false;
						const took = manager.isHistoryLoaded() ? "full" : pathSince(before);
						const { rows, bytes, statements } = db.counter;
						expect(rows).toBeGreaterThan(0);
						report.push(
							`${adapter} | ${item.name} | ${size} bytes | ${took} | ${rows} rows | ${bytes} bytes | ${statements} statements | phases ${JSON.stringify(phases)}`,
						);
						const entries = records.slice(1).map(record => record.entry as SessionEntry);
						if (item.partial) {
							const cut = records.find(
								record => record.entry.type !== "session" && record.entry.id === item.session.cut,
							)!;
							const tail = size - cut.offset;
							const window = windowHolding(size, cut.offset);
							const fromCut = entries.slice(entries.findIndex(entry => entry.id === item.session.cut));
							observed.push({
								name: item.name,
								took,
								// The tail from the cut and one window, the parts the window's start and the cut fall in, and
								// the header's slice.
								bytesWithinTailAndWindow: bytes <= tail + window + 2 * PART_BYTES + 8 * KiB,
								rowsWithinTailAndWindow: rows <= Math.ceil((tail + window) / PART_BYTES) + 4,
								loaded: manager.isHistoryLoaded(),
								// Every entry from the cut on is held; the accessors that list entries meet the fence.
								entriesFromCut: shapeOf(fromCut.flatMap(entry => manager.getEntry(entry.id) ?? [])),
							});
							expected.push({
								name: item.name,
								took: "partial",
								bytesWithinTailAndWindow: true,
								rowsWithinTailAndWindow: true,
								loaded: false,
								entriesFromCut: shapeOf(fromCut),
							});
						} else {
							observed.push({
								name: item.name,
								took,
								loaded: manager.isHistoryLoaded(),
								entries: shapeOf(manager.getEntries()),
							});
							expected.push({ name: item.name, took: "full", loaded: true, entries: shapeOf(entries) });
						}
						if (opened) await opened.close();
						else await manager.close();
						if (item.partial) {
							const baselineWriter = await db.open();
							await store(baselineWriter, item.session.file, target);
							const baselineReader = await db.open();
							Object.defineProperty(baselineReader, "readChunks", { value: undefined });
							db.counter.reset();
							db.counter.counting = true;
							const baselineBefore = { ...SessionManager.transcriptLoads };
							const baseline = await SessionManager.open(target, "/sessions/m6", baselineReader, {
								suppressBreadcrumb: true,
							});
							db.counter.counting = false;
							expect(pathSince(baselineBefore)).toBe("full");
							expect(baseline.isHistoryLoaded()).toBe(true);
							expect(db.counter.rows).toBeGreaterThan(0);
							expect(db.counter.bytes).toBeGreaterThanOrEqual(size);
							report.push(
								`${adapter} | ${item.name} full reference | ${size} bytes | full | ${db.counter.rows} rows | ${db.counter.bytes} bytes | ${db.counter.statements} statements`,
							);
							await baseline.close();
						}
					}
				} finally {
					console.log(
						`resume reads (adapter | session | size | path | rows | bytes | statements):\n${report.join("\n")}`,
					);
					await db.close();
				}
				expect(observed).toEqual(expected);
			},
			TIMEOUT,
		);
	}
});
