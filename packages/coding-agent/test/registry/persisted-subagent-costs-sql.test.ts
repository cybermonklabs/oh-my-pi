/**
 * The status line's background cost reads of a subagent tree (`PersistedSubagentCosts`) against what the store
 * hands back: between two pauses SQL session storage returns at most one read budget of transcript bytes, and no
 * byte twice, while another connection commits to the database; and a transcript another connection rewrites between
 * two windows of a read gives one whole version's cost, never a mix of two, to the status line and to the cache.
 *
 * Runs on SQLite and file storage always, and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway
 * database.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { transcriptStamp } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { PersistedSubagentCosts, READ_SLICE_BYTES } from "@oh-my-pi/pi-coding-agent/registry/persisted-subagent-costs";
import { SubagentCostCache } from "@oh-my-pi/pi-coding-agent/registry/subagent-cost-cache";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { byteSize, Longest, recordClient } from "../helpers/longest-value";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";

const MiB = 1024 * 1024;
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const TIMEOUT = 120_000;
/** What a window's statements return besides its transcript bytes: index rows read afresh around each read. */
const ROW_OVERHEAD = 64 * 1024;
/** What a probe of a transcript whose first reply is short reads: one window. */
const PROBE_BYTES = 64 * 1024;

const SQL_BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];

/**
 * A finished subagent transcript: a header and a short first reply, then one reply of about `pad` chars per cost
 * after it. Two calls with costs of as many characters each give transcripts of one length.
 */
function transcript(id: string, costs: readonly number[], pad: number): string {
	const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd: "/" })];
	let parentId: string | null = null;
	for (const [index, cost] of costs.entries()) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `a${index}`,
				parentId,
				timestamp: TIMESTAMP,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "x".repeat(index === 0 ? 0 : pad) }],
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "stop",
					usage: { input: 1, output: 1, totalTokens: 2, cost: { total: cost } },
				},
			}),
		);
		parentId = `a${index}`;
	}
	return `${lines.join("\n")}\n`;
}

let tableSeq = 0;

/** One backend's database: a fresh table name, a client, a second client (another connection), and the cleanup. */
class Db {
	readonly table = `omp_subagent_costs_${process.pid}_${Date.now().toString(36)}_${tableSeq++}`;
	readonly client: InstanceType<typeof SQL>;
	readonly other: InstanceType<typeof SQL>;
	readonly #dir: TempDir | undefined;

	constructor(
		readonly adapter: SqlSessionStorageAdapter,
		url: string,
	) {
		if (adapter === "sqlite") {
			this.#dir = TempDir.createSync("@omp-subagent-costs-sql-");
			this.client = new SQL(`sqlite:${this.#dir.join("sessions.sqlite")}`);
			this.other = new SQL(`sqlite:${this.#dir.join("sessions.sqlite")}`);
		} else {
			this.client = new SQL(url);
			this.other = new SQL(url);
		}
	}

	/** A store on the fixture's table, through `client`; it loads what it needs when the walk asks. */
	open(client: SqlSessionStorageClient = this.client): Promise<SqlSessionStorage> {
		return SqlSessionStorage.create({ client, table: this.table });
	}

	async close(): Promise<void> {
		await dropSessionStoreTables(this.client, this.table, `${this.table}_scratch`);
		await this.other.end();
		await this.client.end();
		this.#dir?.removeSync();
	}
}

/** `client` with a count of the bytes of every value its statements return. */
function countingClient(client: SqlSessionStorageClient): { client: SqlSessionStorageClient; returned(): number } {
	let returned = 0;
	const counted = recordClient(client, new Longest(), undefined, (_query, rows) => {
		const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows as unknown[]];
		for (const result of results) {
			for (const row of result as Array<Record<string, unknown>>) {
				for (const value of Object.values(row)) returned += byteSize(value);
			}
		}
	});
	return { client: counted, returned: () => returned };
}

/** Store `content` as a long session stores it: most of it as one full write, the rest as appends of about 3 MiB. */
async function store(storage: SqlSessionStorage, file: string, content: string): Promise<void> {
	const lines = content.split(/(?<=\n)/);
	const split = Math.floor((lines.length * 3) / 5);
	await storage.writeText(file, lines.slice(0, split).join(""));
	const writer = storage.openWriter(file);
	let chunk = "";
	for (const line of lines.slice(split)) {
		chunk += line;
		if (Buffer.byteLength(chunk) < 3 * MiB) continue;
		await writer.append(chunk);
		chunk = "";
	}
	if (chunk) await writer.append(chunk);
	await writer.close();
	await storage.drain();
}

for (const { adapter, url } of SQL_BACKENDS) {
	describe.skipIf(!url)(`persisted subagent cost reads on SQL session storage (${adapter})`, () => {
		it(
			"returns at most one budget of transcript bytes between two pauses, and no byte twice",
			async () => {
				const db = new Db(adapter, url ?? "");
				try {
					using dir = TempDir.createSync("@omp-subagent-costs-sql-tree-");
					const rootFile = path.join(dir.path(), "main.jsonl");
					const writer = await db.open();
					await writer.writeText(rootFile, transcript("root", [], 0));
					// Three workers of about 10 MiB, each 0.25 + 9 × 0.5.
					const sizes: number[] = [];
					for (let index = 0; index < 3; index++) {
						const content = transcript(`Worker${index}`, [0.25, ...Array(9).fill(0.5)], 1_150_000);
						sizes.push(Buffer.byteLength(content));
						await store(writer, path.join(dir.path(), "main", `Worker${index}.jsonl`), content);
					}
					await db.other.unsafe(`CREATE TABLE ${db.table}_scratch (n INTEGER)`);
					const counting = countingClient(db.client);
					const storage = await db.open(counting.client);
					const windows: number[] = [];
					let mark = counting.returned();
					let commits = 0;
					const costs = new PersistedSubagentCosts(rootFile, {
						storage,
						shouldContinue: () => true,
						onChange: () => {},
						pause: async () => {
							windows.push(counting.returned() - mark);
							// Another connection commits between two windows: SQLite's data_version moves.
							await db.other.unsafe(`INSERT INTO ${db.table}_scratch (n) VALUES (${commits++})`);
							mark = counting.returned();
						},
					});
					await costs.run();
					windows.push(counting.returned() - mark);
					const reads = windows.slice(1);
					const transcriptBytes = sizes.reduce((sum, size) => sum + size, 0);
					expect({
						largest: Math.max(...reads),
						bounded: Math.max(...reads) <= READ_SLICE_BYTES + ROW_OVERHEAD,
					}).toMatchObject({
						bounded: true,
					});
					const total = reads.reduce((sum, bytes) => sum + bytes, 0);
					expect({
						total,
						once: total <= transcriptBytes + sizes.length * (PROBE_BYTES + ROW_OVERHEAD),
					}).toMatchObject({
						once: true,
					});
					expect(total).toBeGreaterThanOrEqual(transcriptBytes);
					expect(costs.sync(new Map(), []).cost).toBeCloseTo(3 * (0.25 + 9 * 0.5), 10);
				} finally {
					await db.close();
				}
			},
			TIMEOUT,
		);
	});
}

/** A backend whose transcript another connection can rewrite: the store the reads use, and the other writer's write. */
interface RewriteBackend {
	name: string;
	skip: boolean;
	setUp(dir: string): Promise<{
		storage: SessionStorage;
		write(file: string, content: string): Promise<void>;
		rewrite(file: string, content: string): Promise<void>;
		close(): Promise<void>;
	}>;
}

const REWRITE_BACKENDS: RewriteBackend[] = [
	...SQL_BACKENDS.map(({ adapter, url }): RewriteBackend => ({
		name: adapter,
		skip: !url,
		async setUp() {
			const db = new Db(adapter, url ?? "");
			const writer = await db.open();
			// The rewrite comes through a store of its own on another connection, as another process writes.
			const other = await db.open(db.other);
			return {
				storage: await db.open(),
				write: (file, content) => store(writer, file, content),
				async rewrite(file, content) {
					await other.refresh({ paths: [file] });
					await other.writeText(file, content);
					await other.drain();
				},
				close: () => db.close(),
			};
		},
	})),
	{
		name: "file",
		skip: false,
		async setUp() {
			return {
				storage: new FileSessionStorage(),
				write: async (file, content) => {
					await Bun.write(file, content);
				},
				rewrite: async (file, content) => {
					await Bun.write(file, content);
					// A filesystem with coarse timestamps can give the rewrite the old mtime: set a later one.
					const later = new Date(Date.now() + 60_000);
					await fs.utimes(file, later, later);
				},
				close: async () => {},
			};
		},
	},
];

for (const backend of REWRITE_BACKENDS) {
	describe.skipIf(backend.skip)(`persisted subagent cost reads of a rewritten transcript (${backend.name})`, () => {
		for (const [kind, rewritten, expected] of [
			// The same length: only the costs differ, 0.25 to 0.75 a reply.
			["the same length", transcript("Worker0", Array(8).fill(0.75), 1_150_000), 8 * 0.75],
			["a longer one", transcript("Worker0", Array(9).fill(0.75), 1_150_000), 9 * 0.75],
		] as const) {
			it(
				`gives one whole version's cost when another connection rewrites it to ${kind} between two windows`,
				async () => {
					using dir = TempDir.createSync("@omp-subagent-costs-rewrite-");
					const rootFile = path.join(dir.path(), "main.jsonl");
					const worker = path.join(dir.path(), "main", "Worker0.jsonl");
					const { storage, write, rewrite, close } = await backend.setUp(dir.path());
					const cache = SubagentCostCache.open(path.join(dir.path(), "costs.db"));
					const recorded: number[] = [];
					const record = cache.record.bind(cache);
					cache.record = (sessionFile, stamp, cost, headerOnly) => {
						if (sessionFile === worker) recorded.push(cost);
						record(sessionFile, stamp, cost, headerOnly);
					};
					try {
						await write(rootFile, transcript("root", [], 0));
						await write(worker, transcript("Worker0", Array(8).fill(0.25), 1_150_000));
						let pauses = 0;
						const costs = new PersistedSubagentCosts(rootFile, {
							storage,
							shouldContinue: () => true,
							onChange: () => {},
							cache,
							pause: async () => {
								// The second pause comes after the first budget of the worker's read: between two windows.
								if (++pauses === 2) await rewrite(worker, rewritten);
							},
						});
						await costs.run();
						expect(costs.sync(new Map(), []).cost).toBeCloseTo(expected, 10);
						expect(recorded).toEqual([expect.closeTo(expected, 10)]);
						await storage.refresh?.({ paths: [worker] });
						expect(cache.get(worker)).toEqual({
							stamp: transcriptStamp(worker, storage)!,
							cost: expect.closeTo(expected, 10),
							headerOnly: false,
						});
					} finally {
						cache.close();
						await close();
					}
				},
				TIMEOUT,
			);
		}

		it(
			"takes a transcript another connection rewrote after this store listed its directory at its new stamp",
			async () => {
				using dir = TempDir.createSync("@omp-subagent-costs-relisted-");
				const rootFile = path.join(dir.path(), "main.jsonl");
				const worker = path.join(dir.path(), "main", "Worker0.jsonl");
				const { storage, write, rewrite, close } = await backend.setUp(dir.path());
				const cache = SubagentCostCache.open(path.join(dir.path(), "costs.db"));
				const tracker = () =>
					new PersistedSubagentCosts(rootFile, {
						storage,
						shouldContinue: () => true,
						onChange: () => {},
						cache,
						pause: async () => {},
					});
				try {
					await write(rootFile, transcript("root", [], 0));
					await write(worker, transcript("Worker0", [0.25, 0.5], 1000));
					// The first resume lists the directory through this store and caches the worker's cost.
					const first = tracker();
					await first.run();
					expect(first.sync(new Map(), []).cost).toBeCloseTo(0.75, 10);
					await rewrite(worker, transcript("Worker0", [0.25, 0.5, 1], 1000));
					// A later resume through the same store meets the rewrite, not the cached cost of the version it listed.
					const second = tracker();
					await second.run();
					expect(second.sync(new Map(), []).cost).toBeCloseTo(1.75, 10);
				} finally {
					cache.close();
					await close();
				}
			},
			TIMEOUT,
		);
	});
}
