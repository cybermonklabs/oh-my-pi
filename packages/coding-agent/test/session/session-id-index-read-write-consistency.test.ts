/**
 * Session id reads preserve local writes that race them, and every write path derives id rows from stored bytes.
 * A newest-non-empty pick reads current bytes despite equal stats; a lookup skips id rows whose files are gone.
 * SQLite always; PostgreSQL, MariaDB and Redis when their OMP_TEST_* URLs name throwaway stores.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	findMostRecentNonEmptySession,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { type SessionStorage, storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MY = process.env.OMP_TEST_SQL_MYSQL_URL;
const RD = process.env.OMP_TEST_REDIS_URL;

let agentDir: TempDir | undefined;
let agentState: AsyncDisposableStack;
beforeEach(async () => {
	await using acquired = new AsyncDisposableStack();
	agentState = acquired;
	agentDir = acquired.adopt(TempDir.createSync("@omp-idxrw-"), dir => dir.remove());
	useAgentDir(acquired, agentDir.join("agent"));
	agentState = acquired.move();
});
afterEach(async () => {
	await agentState.disposeAsync();
	agentDir = undefined;
});

const STAMP = "2026-12-06T00:00:00.000Z";
const header = (id: string, extra: Record<string, unknown> = {}): string =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd: "/id-index-rw", timestamp: STAMP, ...extra })}\n`;
const user = (id: string, text = "hello"): string =>
	`${JSON.stringify({ type: "message", id, parentId: null, timestamp: STAMP, message: { role: "user", content: text, timestamp: 1 } })}\n`;
const assistant = (id: string, parentId: string): string =>
	`${JSON.stringify({ type: "message", id, parentId, timestamp: STAMP, message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 } })}\n`;

async function dropKeys(client: RedisClient, prefix: string): Promise<void> {
	const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
	for (let i = 0; i < keys.length; i += 500) await client.send("DEL", keys.slice(i, i + 500));
}

// ---- race: the id read's rows predate this store's own write of a file the id names ---------------------------
const BY_ID = /JOIN \S+ AS f ON f\.path = i\.path WHERE i\.session_id = /;

/** A client wrapper that, once armed, holds the result of the next statement `match` matches until released. */
function holdAfter(match: RegExp) {
	let armed = false;
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const after = async (query: string): Promise<void> => {
		if (!armed || !match.test(query)) return;
		armed = false;
		reached.resolve();
		await gate.promise;
	};
	const tx = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			await after(query);
			return result;
		},
	});
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (query, values) => tx(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(tx(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, tx),
	});
	return {
		wrap,
		arm: () => {
			armed = true;
		},
		reached: () => reached.promise,
		release: () => gate.resolve(),
	};
}

const RACE_ID = "06f6fb00-6666-7000-8000-000000000006";
const RACE_DIR = "/sessions/--id-index-rw-race--";
const RACE_FILE = `${RACE_DIR}/2026-12-06T00-00-00-001Z_${RACE_ID}.jsonl`;

for (const [name, kind, url] of [
	["postgres", "postgres", PG],
	["mysql", "mysql", MY],
] as const) {
	it.skipIf(!url)(
		`RACE ${name} unlink: a file this store deleted while the id read ran is not back in its view`,
		async () => {
			await using db = await openLeaseDb(kind, url as string);
			const hold = holdAfter(BY_ID);
			const s = await db.open({ claims: false, wrap: hold.wrap });
			await s.writeText(RACE_FILE, `${header(RACE_ID)}${user("u1")}`);
			await s.drain();
			hold.arm();
			const pending = s.findPathsById(RACE_ID);
			await hold.reached();
			await s.unlink(RACE_FILE);
			await s.drain();
			hold.release();
			const named = ((await pending) ?? []).map(entry => entry.path);
			const result = {
				named,
				existsSync: s.existsSync(RACE_FILE),
				listed: s.listFilesSync(RACE_DIR, "*.jsonl").includes(RACE_FILE),
				stat: (() => {
					try {
						return s.statSync(RACE_FILE).size;
					} catch {
						return "ENOENT";
					}
				})(),
				stored: (await db.row(RACE_FILE)) !== undefined,
			};
			await s.refresh();
			console.log(`RACE ${name} unlink ${JSON.stringify({ ...result, afterRefresh: s.existsSync(RACE_FILE) })}`);
			expect({ existsSync: result.existsSync, listed: result.listed, stored: result.stored }).toEqual({
				existsSync: false,
				listed: false,
				stored: false,
			});
		},
		60_000,
	);

	it.skipIf(!url)(
		`RACE ${name} append: a store that claims sessions keeps the size of its own append that landed while the id read ran`,
		async () => {
			await using db = await openLeaseDb(kind, url as string);
			const hold = holdAfter(BY_ID);
			const s = await db.open({ wrap: hold.wrap });
			await s.writeText(RACE_FILE, `${header(RACE_ID)}${user("u1")}`);
			await s.drain();
			const w = s.openWriter(RACE_FILE);
			hold.arm();
			const pending = s.findPathsById(RACE_ID);
			await hold.reached();
			await w.append(user("u2"));
			await w.flush();
			await s.drain();
			const beforeRelease = s.statSync(RACE_FILE).size;
			hold.release();
			await pending;
			const indexSize = s.statSync(RACE_FILE).size;
			const storedSize = (await db.row(RACE_FILE))?.byteLen;
			let nextError: string | undefined;
			try {
				await w.append(user("u3"));
				await w.flush();
				await s.drain();
			} catch (err) {
				nextError = `${(err as Error).name}: ${(err as Error).message}`.slice(0, 200);
			}
			nextError ??= w.getError()?.message;
			await w.close().catch(() => undefined);
			const after = await db.row(RACE_FILE);
			const result = { beforeRelease, indexSize, storedSize, nextError, finalStored: after?.byteLen };
			console.log(`RACE ${name} append ${JSON.stringify(result)}`);
			expect({ indexSize, nextError }).toEqual({ indexSize: storedSize as number, nextError: undefined });
		},
		60_000,
	);
}

// ---- enc: raw lone surrogates; the row is the one the stored bytes give, on every way a file is written ----------
const HI = String.fromCharCode(0xd83d);
const LO = String.fromCharCode(0xde00);
const LONE = String.fromCharCode(0xd800);
const WINDOW = 64 * 1024;
const cid = (n: number): string => `05e5fa00-5555-7000-8000-${n.toString(16).padStart(12, "0")}`;

/** A header line naming `id` of exactly `bytes` UTF-8 bytes with its newline, its pad ending in `inner`. */
function headerOfBytes(id: string, bytes: number, inner: string): string {
	const base = `{"type":"session","id":"${id}","pad":"`;
	const tail = `"}\n`;
	const fill = bytes - Buffer.byteLength(base + inner + tail);
	if (fill < 0) throw new Error("header too short");
	return `${base}${"x".repeat(fill)}${inner}${tail}`;
}

/** A 256-byte title slot whose title holds `inner` where it holds `stand`, a placeholder of the same UTF-8 length. */
function slotWith(inner: string, stand: string): string {
	const slot = serializeTitleSlot({ title: `a${stand}b`, source: "user", updatedAt: "2026-12-06T00:00:02.000Z" });
	const out = slot.replace(stand, inner);
	if (Buffer.byteLength(slot) !== 256 || !slot.endsWith("\n"))
		throw new Error(`slot is ${Buffer.byteLength(slot)} bytes`);
	return out;
}

/** Cut `text` just after the first `at` (or before it, with `before`), into two chunks. */
function cut(text: string, at: string, before = false): string[] {
	const i = text.indexOf(at);
	if (i < 0) throw new Error("no cut point");
	const k = before ? i : i + at.length;
	return [text.slice(0, k), text.slice(k)];
}

const TURN = user("u1");
const ENC_CASES: Array<{ name: string; chunks: string[] }> = (() => {
	const slotLone = slotWith(LONE, "ZZZ");
	const slotPair = slotWith(HI + LO, "ZZZZ");
	return [
		{ name: "E1 lone high in id", chunks: [`{"type":"session","id":"ab${LONE}`, `cd"}\n${TURN}`] },
		{ name: "E2 lone low ends id", chunks: [`{"type":"session","id":"abcd${LO}`, `"}\n${TURN}`] },
		{ name: "E3 pair cut in id", chunks: [`{"type":"session","id":"ab${HI}`, `${LO}cd"}\n${TURN}`] },
		{ name: "E4 lone in title slot", chunks: cut(`${slotLone}${header(cid(4))}${TURN}`, LONE) },
		{ name: "E5 pair cut in title slot", chunks: cut(`${slotPair}${header(cid(5))}${TURN}`, HI) },
		{ name: "E6 edge lone fits", chunks: cut(`${headerOfBytes(cid(6), WINDOW, LONE)}${TURN}`, LONE) },
		{ name: "E7 edge lone one past", chunks: cut(`${headerOfBytes(cid(7), WINDOW + 1, LONE)}${TURN}`, LONE) },
		{
			name: "E8 edge after lone slot",
			chunks: cut(`${slotLone}${headerOfBytes(cid(8), WINDOW - 256, LONE)}${TURN}`, `x${LONE}`),
		},
		{ name: "E9 edge pair cut in header", chunks: cut(`${headerOfBytes(cid(9), WINDOW, HI + LO)}${TURN}`, HI) },
		{
			name: "E10 edge pair cut in slot",
			chunks: cut(`${slotPair}${headerOfBytes(cid(10), WINDOW - 256, "")}${TURN}`, HI),
		},
	];
})();

const ENC_STORES = [
	{ name: "sqlite", kind: "sqlite" as const, url: "sqlite" as string | undefined },
	{ name: "postgres", kind: "postgres" as const, url: PG },
	{ name: "mysql", kind: "mysql" as const, url: MY },
	{ name: "redis", kind: "redis" as const, url: RD },
];

const show = (value: string | undefined | null): string | null =>
	value === undefined || value === null
		? null
		: JSON.stringify(value.length > 48 ? `${value.slice(0, 20)}…${value.slice(-20)}` : value).replace(
				/[\ud800-\udfff\ufffd]/g,
				ch => `<${ch.charCodeAt(0).toString(16)}>`,
			);

for (const store of ENC_STORES) {
	it.skipIf(!store.url)(
		`ENC ${store.name}: every way a file is written gives the row its stored bytes give`,
		async () => {
			let storage: SessionStorage;
			let stored: (file: string) => Promise<string | undefined>;
			let row: (file: string) => Promise<string | undefined>;
			let fill:
				| ((bodies: Map<string, string>) => Promise<Map<string, { stored?: string; row?: string }>>)
				| undefined;
			let dispose: (() => Promise<void>) | undefined;
			let batches = 0;
			const lines: string[] = [];
			const mismatches: string[] = [];
			try {
				if (store.kind === "redis") {
					const client = new RedisClient(store.url as string);
					const prefix = `session-id-index-encoded:${crypto.randomUUID()}:`;
					dispose = async () => {
						try {
							await dropKeys(client, prefix);
						} finally {
							client.close();
						}
					};
					// The id rows are the path index's: a store keeps them only for a prefix the operator's step enabled.
					// A store loads no key when it opens: this one loads every key (none yet) before its writers open.
					await RedisSessionStorage.enablePathIndex({ client, prefix });
					const redis = await RedisSessionStorage.create({ client, prefix });
					await redis.refresh();
					storage = redis;
					stored = async file => (await client.get(`${prefix}file:${file}`)) ?? undefined;
					row = async file => (await client.hget(`${prefix}ids`, file)) ?? undefined;
					fill = async bodies => {
						const fillPrefix = `${prefix}fill:`;
						for (const [file, body] of bodies) {
							await client.set(`${fillPrefix}file:${file}`, body);
							await client.hset(`${fillPrefix}meta`, file, "1796462400000");
						}
						// Opening a store fills nothing: the operator's step fills the id rows of the keys stored before.
						await RedisSessionStorage.enablePathIndex({ client, prefix: fillPrefix, scanCount: 200 });
						const out = new Map<string, { stored?: string; row?: string }>();
						for (const file of bodies.keys()) {
							out.set(file, {
								stored: (await client.get(`${fillPrefix}file:${file}`)) ?? undefined,
								row: (await client.hget(`${fillPrefix}ids`, file)) ?? undefined,
							});
						}
						return out;
					};
				} else {
					const lease = await openLeaseDb(store.kind, store.url as string);
					dispose = () => lease[Symbol.asyncDispose]();
					const counting = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
						const tx = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
							unsafe(query, values) {
								// An append batch: PostgreSQL grows the row in `WITH g AS (...)`; elsewhere it inserts its parts with VALUES (`insertPart`), which a single append does not.
								if (
									/^WITH g AS \(INSERT|^INSERT INTO \S+ \((rowid, )?path, start_offset, content\) VALUES/.test(
										query,
									)
								)
									batches++;
								return executor.unsafe(query, values);
							},
						});
						return {
							options: client.options,
							unsafe: (query, values) => tx(client).unsafe(query, values),
							transaction: callback => client.transaction(transaction => callback(tx(transaction))),
							end: () => client.end?.() ?? Promise.resolve(),
							...reserveWrapped(client, tx),
						};
					};
					storage = await lease.open({ claims: false, wrap: counting });
					stored = async file => (await lease.row(file))?.content;
					row = async file => {
						const [found] = await lease.sql(`SELECT session_id FROM ${lease.table}_ids WHERE path = @1`, [file]);
						return found ? String(found.session_id) : undefined;
					};
				}
				const ways = ["full", "staged", "each", "batch", ...(store.kind === "redis" ? ["move"] : [])];
				for (const [index, c] of ENC_CASES.entries()) {
					for (const way of ways) {
						const file = `/sessions/--id-index-rw-enc--/c${index + 1}-${way}.jsonl`;
						const body = c.chunks.join("");
						let error: string | undefined;
						const batchesBefore = batches;
						try {
							if (way === "full") await storage.writeText(file, body);
							if (way === "staged") await storage.writeLinesAtomic!(file, c.chunks);
							if (way === "move") {
								await storage.writeText(`${file}.tmp`, body);
								await storage.rename(`${file}.tmp`, file);
							}
							if (way === "each" || way === "batch") {
								const w = storage.openWriter(file);
								try {
									if (way === "each") {
										for (const chunk of c.chunks) {
											await w.append(chunk);
											await w.flush();
											await storage.drain();
										}
									} else {
										await Promise.all(c.chunks.map(chunk => w.append(chunk)));
										await w.flush();
									}
								} finally {
									await w.close();
								}
							}
							await storage.drain();
						} catch (err) {
							error = (err as Error).message.slice(0, 160);
						}
						const bytes = await stored(file);
						const ref = bytes === undefined ? undefined : storedSessionId(bytes);
						const got = await row(file);
						const viaBatch = (way === "each" || way === "batch") && batches > batchesBefore;
						const line = `${c.name} | ${way}${viaBatch ? " (appendBatch)" : ""} | stored ${bytes === undefined ? "none" : `${Buffer.byteLength(bytes)}B`} | ref ${show(ref)} | row ${show(got)}${error ? ` | error ${error}` : ""}`;
						lines.push(line);
						if ((ref ?? null) !== (got ?? null)) mismatches.push(line);
					}
				}
				if (fill) {
					const bodies = new Map(
						ENC_CASES.map((c, index) => [`/sessions/--id-index-rw-enc--/c${index + 1}-fill.jsonl`, c.chunks.join("")]),
					);
					for (const [file, { stored: bytes, row: got }] of await fill(bodies)) {
						const ref = bytes === undefined ? undefined : storedSessionId(bytes);
						const name = ENC_CASES[Number(/c(\d+)-fill/.exec(file)?.[1]) - 1]?.name;
						const line = `${name} | fill | stored ${bytes === undefined ? "none" : `${Buffer.byteLength(bytes)}B`} | ref ${show(ref)} | row ${show(got)}`;
						lines.push(line);
						if ((ref ?? null) !== (got ?? null)) mismatches.push(line);
					}
				}
			} finally {
				await dispose?.();
			}
			console.log(`ENC ${store.name}\n${lines.join("\n")}\nMISMATCHES ${mismatches.length}`);
			expect(mismatches).toEqual([]);
		},
		300_000,
	);
}

// ---- stale: the newest-non-empty pick after another store's same-size, same-mtime rewrite -------------------------
for (const store of ENC_STORES) {
	it.skipIf(!store.url)(
		`STALE ${store.name}: the newest-non-empty pick (--continue, RPC open_session) follows the stored bytes`,
		async () => {
			if (!agentDir) throw new Error("no agent directory");
			let open: () => Promise<SessionStorage>;
			let dispose: (() => Promise<void>) | undefined;
			const realNow = Date.now;
			try {
				if (store.kind === "redis") {
					const client = new RedisClient(store.url as string);
					const prefix = `session-id-index-stale:${crypto.randomUUID()}:`;
					// A store loads no key when it opens: each one loads every key before any write, as `db.open()` does.
					open = async () => {
						const storage = await RedisSessionStorage.create({ client, prefix });
						await storage.refresh();
						return storage;
					};
					dispose = async () => {
						try {
							await dropKeys(client, prefix);
						} finally {
							client.close();
						}
					};
				} else {
					const db = await openLeaseDb(store.kind, store.url as string);
					open = () => db.open({ claims: false });
					dispose = () => db[Symbol.asyncDispose]();
				}
				const reader = await open();
				const first = await open();
				const second = await open();
				const cwd = agentDir.join("stale");
				fs.mkdirSync(cwd, { recursive: true });
				const dir = computeDefaultSessionDir(cwd, reader);
				const G = cid(0x61);
				const F = cid(0x62);
				const older = path.join(dir, `2026-12-06T00-00-00-001Z_${G}.jsonl`);
				const newest = path.join(dir, `2026-12-06T00-00-01-000Z_${F}.jsonl`);
				await first.writeText(older, `${header(G)}${user("m1")}${assistant("m2", "m1")}`);
				await first.drain();
				const full = `${header(F)}${user("m1")}${assistant("m2", "m1")}`;
				const emptyBase = header(F, { pad: "" });
				const empty = header(F, { pad: "x".repeat(Buffer.byteLength(full) - Buffer.byteLength(emptyBase)) });
				if (Buffer.byteLength(empty) !== Buffer.byteLength(full)) throw new Error("sizes differ");
				const time = realNow() + 10_000;
				const writeAt = async (storage: SessionStorage, body: string): Promise<void> => {
					Date.now = () => time;
					try {
						await storage.writeText(newest, body);
						await storage.drain();
					} finally {
						Date.now = realNow;
					}
				};
				await writeAt(first, empty);
				const before = await findMostRecentNonEmptySession(dir, reader);
				const statBefore = reader.statSync(newest);
				await writeAt(second, full);
				await reader.refresh?.();
				const statAfter = reader.statSync(newest);
				expect({ size: statAfter.size, mtimeMs: statAfter.mtimeMs }).toEqual({
					size: statBefore.size,
					mtimeMs: statBefore.mtimeMs,
				});
				const after = await findMostRecentNonEmptySession(dir, reader);
				const result = {
					before: before && path.basename(before).slice(0, 24),
					after: after && path.basename(after).slice(0, 24),
				};
				console.log(`STALE ${store.name} ${JSON.stringify(result)}`);
				expect(result).toEqual({
					before: path.basename(older).slice(0, 24),
					after: path.basename(newest).slice(0, 24),
				});
			} finally {
				Date.now = realNow;
				await dispose?.();
			}
		},
		60_000,
	);
}

// ---- gone: a row the id table holds for a file that no longer exists costs at most one read and stays out of view ----
for (const store of ENC_STORES) {
	it.skipIf(!store.url)(
		`GONE ${store.name}: a whole-id lookup passes over a row whose file is gone with at most one read, and leaves it out of the store's view`,
		async () => {
			if (!agentDir) throw new Error("no agent directory");
			let storage: SessionStorage;
			let addRow: (file: string, id: string) => Promise<void>;
			let dispose: (() => Promise<void>) | undefined;
			try {
				if (store.kind === "redis") {
					const client = new RedisClient(store.url as string);
					const prefix = `session-id-index-gone:${crypto.randomUUID()}:`;
					dispose = async () => {
						try {
							await dropKeys(client, prefix);
						} finally {
							client.close();
						}
					};
					storage = await RedisSessionStorage.create({ client, prefix });
					addRow = async (file, id) => {
						await client.send("SADD", [`${prefix}id:${id}`, file]);
						await client.send("ZADD", [`${prefix}id:`, "0", id]);
						await client.hset(`${prefix}ids`, file, id);
					};
				} else {
					const db = await openLeaseDb(store.kind, store.url as string);
					dispose = () => db[Symbol.asyncDispose]();
					storage = await db.open({ claims: false });
					addRow = async (file, id) => {
						await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [file, id]);
					};
				}
				const X = cid(0x71);
				const cwd = agentDir.join("gone");
				fs.mkdirSync(cwd, { recursive: true });
				const local = computeDefaultSessionDir(cwd, storage);
				const other = path.join(path.dirname(local), "--gone-other--");
				const live = path.join(local, `2026-12-06T00-00-00-001Z_${X}.jsonl`);
				// Rows naming X for files no store holds: one in the launch directory, one in another project's.
				const goneLocal = path.join(local, `2026-12-06T00-00-00-002Z_${cid(0x72)}.jsonl`);
				const goneOther = path.join(other, `2026-12-06T00-00-00-003Z_${cid(0x73)}.jsonl`);
				await storage.writeText(live, `${header(X)}${user("m1")}`);
				await storage.drain();
				await addRow(goneLocal, X);
				await addRow(goneOther, X);
				const named = ((await storage.findPathsById?.(X)) ?? []).map(entry => entry.path).sort();
				const reads: string[] = [];
				const spying = new Proxy(storage, {
					get(target, prop) {
						const value = Reflect.get(target, prop, target);
						if (typeof value !== "function") return value;
						if (typeof prop === "string" && /^(read|scan|peek)/.test(prop)) {
							return (...args: unknown[]) => {
								if (typeof args[0] === "string") reads.push(args[0]);
								return value.apply(target, args);
							};
						}
						return value.bind(target);
					},
				});
				// The live file is unlinked so the lookup reaches every candidate, the table's included.
				await storage.unlink(live);
				await storage.drain();
				const found = await resolveResumableSession(X, cwd, undefined, spying, { exactId: true });
				const result = {
					named: named.map(file => path.basename(file).slice(0, 24)),
					found: found?.session.path ?? null,
					readsOfGone: reads.filter(file => file === goneLocal || file === goneOther).length,
					existsGone: [goneLocal, goneOther].filter(file => storage.existsSync(file)).length,
				};
				console.log(`GONE ${store.name} ${JSON.stringify({ ...result, reads })}`);
				expect(result.found).toBeNull();
				expect(result.readsOfGone).toBeLessThanOrEqual(2);
				expect(result.existsGone).toBe(0);
			} finally {
				await dispose?.();
			}
		},
		60_000,
	);
}
