/**
 * Id-table races, Redis path-index fills and concurrent stores on shared paths, run one backend URL set at a time:
 * OMP_TEST_SQL_POSTGRES_URL, OMP_TEST_SQL_MYSQL_URL, OMP_TEST_REDIS_URL. SQLite always.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MY = process.env.OMP_TEST_SQL_MYSQL_URL;
const RD = process.env.OMP_TEST_REDIS_URL;

const sid = (n: number): string => `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const DIR = "/sessions/--rv--";
const file = (n: number, dir = DIR): string =>
	`${dir}/2026-12-05T00-00-00-${String(n % 1000).padStart(3, "0")}Z_${sid(n)}.jsonl`;
function header(id: string, extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/rv", ...extra })}\n`;
}
const turn = (text: string): string =>
	`${JSON.stringify({ type: "message", id: "m0000000", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;
const slot = (title = "Slot"): string =>
	serializeTitleSlot({ title, source: "user", updatedAt: "2026-12-05T00:00:03.000Z" });
/** The id row a file's text calls for, by the id-row rule, written again here without the store's code. */
function expectedId(text: string): string | undefined {
	let rest = text.slice(0, 64 * 1024);
	const nl = rest.indexOf("\n");
	if (nl >= 0) {
		try {
			const t = JSON.parse(rest.slice(0, nl));
			if (
				t?.type === "title" &&
				t.v === 1 &&
				typeof t.title === "string" &&
				typeof t.updatedAt === "string" &&
				typeof t.pad === "string"
			)
				rest = rest.slice(nl + 1);
		} catch {}
	}
	const end = rest.indexOf("\n");
	if (end < 0) return undefined;
	try {
		const e = JSON.parse(rest.slice(0, end));
		if (e?.type === "session" && typeof e.id === "string" && e.id && e.id.length <= 255)
			return e.id.replace(/[A-Z]+/g, (s: string) => s.toLowerCase());
	} catch {}
	return undefined;
}

type Row = [string, string];
const byPath = (a: Row, b: Row): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
type Store = SqlSessionStorage | RedisSessionStorage;

interface Harness extends AsyncDisposable {
	readonly name: string;
	readonly storage: Store;
	open(options?: { claims?: boolean }): Promise<Store>;
	/** The rows the store keeps beside its files: SQL's id table, Redis's path set with each path's size. */
	rows(): Promise<Row[]>;
	/** The value the row of a file holding `text` has, `undefined` where it gets no row. */
	rowOf(text: string): string | undefined;
	/** Each stored file's raw text. */
	files(): Promise<Map<string, string>>;
}

async function expectedRows(h: Harness): Promise<Row[]> {
	const rows: Row[] = [];
	for (const [path, text] of await h.files()) {
		const value = h.rowOf(text);
		if (value !== undefined) rows.push([path, value]);
	}
	return rows.sort(byPath);
}

async function sqlHarness(adapter: SqlSessionStorageAdapter, url: string): Promise<Harness & { db: LeaseDb }> {
	const db = await openLeaseDb(adapter, url);
	const storage = await db.open();
	const stores: Store[] = [storage];
	return {
		name: adapter,
		db,
		storage,
		async open(options = {}) {
			const s = await db.open(options);
			stores.push(s);
			return s;
		},
		async rows() {
			for (const s of stores) await s.drain().catch(() => undefined);
			return (await db.sql(`SELECT path, session_id FROM ${db.table}_ids`))
				.map((r): Row => [String(r.path), String(r.session_id)])
				.sort(byPath);
		},
		rowOf: expectedId,
		async files() {
			const out = new Map<string, string>();
			for (const path of await db.paths()) out.set(path, (await db.row(path))?.content ?? "");
			return out;
		},
		[Symbol.asyncDispose]: () => db[Symbol.asyncDispose](),
	};
}

const byteSize = (text: string): string => String(Buffer.byteLength(text));

async function redisRows(client: RedisClient, prefix: string): Promise<Row[]> {
	const rows = Object.entries(await client.hgetall(`${prefix}sizes`))
		.map(([p, size]): Row => [p, size])
		.sort(byPath);
	const paths = (await client.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
	expect(paths.sort()).toEqual(rows.map(([p]) => p));
	return rows;
}

async function redisFiles(client: RedisClient, prefix: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const keys = ((await client.send("KEYS", [`${prefix}file:*`])) as string[]).sort();
	for (const key of keys) out.set(key.slice(`${prefix}file:`.length), (await client.get(key)) ?? "");
	return out;
}

async function redisHarness(url: string): Promise<Harness & { client: RedisClient; prefix: string }> {
	const prefix = `rv-m2r2:${crypto.randomUUID()}:`;
	const client = new RedisClient(url);
	await RedisSessionStorage.enablePathIndex({ client, prefix });
	const storage = await RedisSessionStorage.create({ client, prefix });
	const stores: Store[] = [storage];
	return {
		name: "redis",
		client,
		prefix,
		storage,
		async open() {
			const s = await RedisSessionStorage.create({ client, prefix });
			stores.push(s);
			return s;
		},
		async rows() {
			for (const s of stores) await s.drain().catch(() => undefined);
			return redisRows(client, prefix);
		},
		rowOf: byteSize,
		files: () => redisFiles(client, prefix),
		async [Symbol.asyncDispose]() {
			for (const s of stores) await s.drain().catch(() => undefined);
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
			client.close();
		},
	};
}

const BACKENDS: ReadonlyArray<{ name: string; url: string | undefined; open: (url: string) => Promise<Harness> }> = [
	{ name: "sqlite", url: "sqlite", open: url => sqlHarness("sqlite", url) },
	{ name: "postgres", url: PG, open: url => sqlHarness("postgres", url) },
	{ name: "mysql", url: MY, open: url => sqlHarness("mysql", url) },
	{ name: "redis", url: RD, open: url => redisHarness(url) },
];

/** A client recording every statement, in a transaction or not, with an optional hook before a matching one. */
function recording(client: SqlSessionStorageClient) {
	const sent: string[] = [];
	let hook: { match: RegExp; run: () => Promise<void> } | undefined;
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			sent.push(query);
			if (hook?.match.test(query)) {
				const { run } = hook;
				hook = undefined;
				await run();
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		sent,
		armed: () => hook !== undefined,
		arm(match: RegExp, run: () => Promise<void>) {
			hook = { match, run };
		},
		client: {
			options: client.options,
			unsafe: (query: string, values?: unknown[]) => exec(client).unsafe(query, values),
			transaction: <T extends void>(callback: (t: SqlSessionStorageTransaction) => Promise<T>) =>
				client.transaction(transaction => callback(exec(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, exec),
		} as SqlSessionStorageClient,
	};
}

describe("rv m2r2", () => {
	const originalAgentDir = getAgentDir();
	let agentDir: TempDir | undefined;
	beforeEach(() => {
		agentDir = TempDir.createSync("@rv-m2r2-");
		setAgentDir(agentDir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		agentDir?.removeSync();
	});

	it.skipIf(!PG)(
		"C: on PostgreSQL a file written under the directory while it is deleted keeps its id row if it stays",
		async () => {
			await using db = await openLeaseDb("postgres", PG ?? "");
			let rec: ReturnType<typeof recording> | undefined;
			const deleter = await db.open({
				wrap: client => {
					rec = recording(client);
					return rec.client;
				},
			});
			const writer = await db.open({ claims: false });
			const P = file(80);
			const stem = P.slice(0, -".jsonl".length);
			const LATE = `${stem}/Late.jsonl`;
			await deleter.writeText(P, header(sid(80)) + turn("p"));
			await deleter.writeText(`${stem}/One.jsonl`, header(sid(81)) + turn("one"));
			await deleter.drain();
			let ran = false;
			rec?.arm(/^DELETE FROM \S+_ids WHERE (path = |path >= |substr)/, async () => {
				await writer.writeText(LATE, header(sid(82)) + turn("late"));
				await writer.drain();
				ran = true;
			});
			await deleter.deleteSessionWithArtifacts(P);
			await deleter.drain();
			const paths = await db.paths();
			const rows = (await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path`)).map((r): Row => [
				String(r.path),
				String(r.session_id),
			]);
			console.log(`C_RACE ${JSON.stringify({ ran, paths, rows })}`);
			// R3: a stored file whose header names an id has its row.
			expect(paths.includes(LATE)).toBe(true);
			expect(rows).toEqual([[LATE, sid(82)]]);
		},
		60_000,
	);

	// ---- (1d) the Redis fill -------------------------------------------------------------------------------------
	const seedOlder = async (client: RedisClient, prefix: string, path: string, body: string) => {
		await client.set(`${prefix}file:${path}`, body);
		await client.hset(`${prefix}meta`, path, "1796462400000");
	};
	const expectedOf = async (client: RedisClient, prefix: string) =>
		[...(await redisFiles(client, prefix))].map(([p, text]): Row => [p, byteSize(text)]).sort(byPath);

	it.skipIf(!RD)(
		"D: the Redis fill fills once, across several SCAN batches, and is safe for stores opening at once",
		async () => {
			const clients = [0, 1, 2, 3].map(() => new RedisClient(RD ?? ""));
			const [admin] = clients;
			const prefix = `rv-m2r2-d:${crypto.randomUUID()}:`;
			try {
				// Bodies of eight sizes, the empty one included.
				for (let n = 0; n < 640; n++) {
					const body = n % 8 === 0 ? "" : header(sid(n)) + turn("é".repeat(n % 8));
					await seedOlder(admin, prefix, file(1000 + n, `/sessions/--d${n % 7}--`), body);
				}
				// Four operator steps enable the same prefix concurrently before their stores open.
				const stores = await Promise.all(
					clients.map(async (client, i) => {
						const options = { client, prefix, scanCount: 23 + i * 17 };
						await RedisSessionStorage.enablePathIndex(options);
						return RedisSessionStorage.create(options);
					}),
				);
				const rows = await redisRows(admin, prefix);
				expect(rows).toEqual(await expectedOf(admin, prefix));
				expect(rows.length).toBe(640);
				// A new store reads the completed index without a key scan or another fill.
				const sent: string[] = [];
				const spy = new Proxy(admin, {
					get(target, key) {
						const value = Reflect.get(target, key);
						if (typeof value !== "function") return value;
						return (...args: unknown[]) => {
							sent.push(String(key) === "send" ? String((args[1] as string[])[0]).split("\n")[0] : String(key));
							return value.apply(target, args);
						};
					},
				});
				const scans = async () => {
					const info = String(await admin.send("INFO", ["commandstats"]));
					return Number(/^cmdstat_scan:calls=(\d+)/m.exec(info)?.[1] ?? 0);
				};
				const before = await scans();
				const fresh = await RedisSessionStorage.create({ client: spy as unknown as RedisClient, prefix });
				await fresh.refresh();
				const scanDelta = (await scans()) - before;
				expect(fresh.listAllSync().sort()).toEqual([...(await redisFiles(admin, prefix)).keys()].sort());
				expect(scanDelta).toBe(0);
				console.log(
					"D_FILL_NEW_STORE",
					JSON.stringify({ commands: sent, scans: scanDelta, files: fresh.listAllSync().length }),
				);
				for (const s of stores) await s.drain();
			} finally {
				const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await admin.send("DEL", keys);
				for (const c of clients) c.close();
			}
		},
		120_000,
	);

	it.skipIf(!RD)(
		"D: files this build writes while another store fills keep rows in step",
		async () => {
			const admin = new RedisClient(RD ?? "");
			const fillerClient = new RedisClient(RD ?? "");
			const prefix = `rv-m2r2-d2:${crypto.randomUUID()}:`;
			try {
				const s1 = await RedisSessionStorage.create({ client: admin, prefix });
				const older = (n: number) => file(2000 + n, `/sessions/--o${n % 5}--`);
				for (let n = 0; n < 300; n++) await seedOlder(admin, prefix, older(n), header(sid(2000 + n)) + turn("o"));
				await seedOlder(admin, prefix, older(300), slot());
				await s1.refresh?.();
				const moved = `${older(7)}.moved.jsonl`;
				const fresh = file(2999, "/sessions/--new--");
				const lateOlder = older(301);
				let batch = 0;
				const during = async () => {
					// Rewrite an older file, append to one, delete one, move one, and create two files.
					await s1.writeText(older(3), header(sid(9003)) + turn("rewritten"));
					const w = s1.openWriter(older(300));
					await w.append(header(sid(2300)) + turn("completed"));
					await w.close();
					await s1.unlink(older(5));
					await s1.rename(older(7), moved);
					await s1.writeText(fresh, header(sid(2999)) + turn("fresh"));
					await s1.drain();
					await s1.writeText(lateOlder, header(sid(2301)) + turn("late older"));
					await s1.drain();
				};
				const filler: RedisClient = new Proxy(fillerClient, {
					get(target, key) {
						const value = Reflect.get(target, key);
						if (typeof value !== "function") return value;
						if (key !== "scan") return value.bind(target);
						return async (...args: string[]) => {
							const reply = await (value as (...a: string[]) => Promise<[string, string[]]>).apply(target, args);
							if (batch++ === 2) await during();
							return reply;
						};
					},
				});
				await RedisSessionStorage.enablePathIndex({ client: filler, prefix, scanCount: 40 });
				const rows = await redisRows(admin, prefix);
				const want = await expectedOf(admin, prefix);
				const missing = want.filter(([p]) => !rows.some(([q]) => q === p)).map(([p]) => p);
				const extra = rows.filter(r => !want.some(w => w[0] === r[0] && w[1] === r[1]));
				console.log(
					`D_DURING ${JSON.stringify({ batches: batch, missing, extra, movedRow: rows.find(([p]) => p === moved) ?? null, lateOlderRow: rows.find(([p]) => p === lateOlder) ?? null })}`,
				);
				expect(extra).toEqual([]);
				// This build's own writes are in step whatever the fill saw.
				for (const p of [older(3), older(300), fresh])
					expect(rows.find(([q]) => q === p)).toEqual(want.find(([q]) => q === p));
				expect(rows.some(([p]) => p === older(5))).toBe(false);
				// Every file written or moved during the fill comes from this build and keeps its row.
				expect(missing).toEqual([]);
			} finally {
				const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await admin.send("DEL", keys);
				admin.close();
				fillerClient.close();
			}
		},
		120_000,
	);

	for (const b of BACKENDS.filter(b => b.name !== "sqlite")) {
		it.skipIf(!b.url)(
			`G: concurrent stores on shared paths leave the ${b.name === "redis" ? "path" : "id"} rows in step on ${b.name}`,
			async () => {
				await using h = await b.open(b.url ?? "");
				const stores = [h.storage];
				for (let i = 0; i < 7; i++) stores.push(await h.open({ claims: false }));
				const tops = [0, 1, 2, 3].map(n => file(120 + n, "/sessions/--shared--"));
				const paths = [...tops, `${tops[0].slice(0, -6)}/Sub.jsonl`, `${tops[1].slice(0, -6)}/deep/Sub.jsonl`];
				let seed = 7;
				const rand = (n: number) => {
					seed = (seed * 1103515245 + 12345) % 2147483648;
					return seed % n;
				};
				const errors: Record<string, number> = {};
				const one = async (s: Store) => {
					const p = paths[rand(paths.length)];
					const q = paths[rand(paths.length)];
					const id = sid(300 + rand(40));
					switch (rand(9)) {
						case 0:
							return s.writeText(p, header(id) + turn("full"));
						case 1:
							return s.writeText(p, slot() + header(id.toUpperCase()) + turn("titled"));
						case 2: {
							const w = s.openWriter(p, { flags: "w" });
							const l = header(id);
							await w.append(slot());
							await w.append(l.slice(0, 30));
							await w.append(l.slice(30) + turn("pieces"));
							return w.close();
						}
						case 3: {
							const w = s.openWriter(p);
							await w.append(turn("append"));
							return w.close();
						}
						case 4:
							return s.rename(p, q);
						case 5:
							return s.unlink(p);
						case 6:
							return s.writeLinesAtomic?.(p, [header(id), turn("lines")]);
						case 7:
							return s.deleteSessionWithArtifacts(tops[rand(tops.length)]);
						default: {
							const w = s.openWriter(p, { flags: "w" });
							return w.close();
						}
					}
				};
				await Promise.all(
					stores.map(async s => {
						for (let i = 0; i < 200; i++) {
							await one(s).catch((err: Error) => {
								const code = String((err as { code?: string }).code ?? err.name);
								const key = code.includes("SERVER_ERROR")
									? `${code}: ${String(err.message).slice(0, 60)}`
									: code;
								errors[key] = (errors[key] ?? 0) + 1;
							});
						}
						await s.drain().catch(() => undefined);
					}),
				);
				const rows = await h.rows();
				console.log(`G_STRESS ${b.name} ${JSON.stringify({ rows: rows.length, errors })}`);
				expect(rows).toEqual(await expectedRows(h));
			},
			240_000,
		);
	}
});
