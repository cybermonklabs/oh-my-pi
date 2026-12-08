/**
 * A lookup by a whole session id reads, beside the files named for the id, each file the store's id
 * table names for it, whatever its own name says: a generated `_<Y>.jsonl` whose header holds X is
 * found by X, in the launch directory and in another project's, on every store that keeps an id
 * table. And a lookup by a whole id or an id prefix, and a continuation search, judge each file by
 * the header stored now: after another store rewrote a file with the same size and mtime, the file
 * opens as the session it holds now, and a later file is followed as a continuation only while its
 * stored header says it continues the session. `--continue`'s walk up to the session its pick
 * continues finds it by its generated name on every store, file storage included. SQLite always;
 * PostgreSQL (with and without the index on `path COLLATE "C"`), MySQL and Redis when
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	findRecentSessionContinuation,
	findSessionContinuation,
	listSessions,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

/** The id the lookup asks for, which the file's header holds. */
const X = "01a1f800-1111-7000-8000-0000000000a1";
/** The id the file's generated name records. */
const Y = "02b2e900-2222-7000-8000-0000000000b2";

const STORES: ReadonlyArray<{
	name: string;
	kind: "sqlite" | "postgres" | "mysql" | "redis";
	url: string | undefined;
	cIndex?: boolean;
}> = [
	{ name: "sqlite", kind: "sqlite", url: "sqlite" },
	{ name: "postgres with the C index", kind: "postgres", url: POSTGRES_URL, cIndex: true },
	{ name: "postgres without the C index", kind: "postgres", url: POSTGRES_URL, cIndex: false },
	{ name: "mysql", kind: "mysql", url: MYSQL_URL },
	{ name: "redis", kind: "redis", url: REDIS_URL },
];

/** A session header, optionally naming the session its conversation continues. */
function header(id: string, cwd: string, timestamp: string, continuationOf?: string) {
	return { type: "session", version: 3, id, cwd, timestamp, ...(continuationOf ? { continuationOf } : {}) };
}

/** A transcript of session `id`, started in `cwd`, with one prompt. */
function transcript(id: string, cwd: string): string {
	const timestamp = "2026-12-05T00:00:00.000Z";
	return lines([
		header(id, cwd, timestamp),
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	]);
}

/** A user turn `id` at `at`, its text its id. */
function prompt(id: string, at: string) {
	return { type: "message", id, parentId: null, timestamp: at, message: { role: "user", content: id, timestamp: 1 } };
}

/** The JSONL of `entries`. */
function lines(entries: object[]): string {
	return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

let tempDir: TempDir | undefined;
let agentState: AsyncDisposableStack;

beforeEach(async () => {
	await using acquired = new AsyncDisposableStack();
	agentState = acquired;
	tempDir = acquired.adopt(TempDir.createSync("@omp-session-id-by-table-"), dir => dir.remove());
	useAgentDir(acquired, tempDir.join("agent"));
	agentState = acquired.move();
});

afterEach(async () => {
	await agentState.disposeAsync();
	tempDir = undefined;
});

/**
 * A store, another store on the same files, tables or keys, a way to restore a stored file's mtime after a rewrite,
 * and their disposal. `setMtime` keeps both size and mtime unchanged for the stale-cache cases.
 */
async function openStore(store: (typeof STORES)[number] | { kind: "file" }): Promise<{
	storage: SessionStorage;
	another(): Promise<SessionStorage>;
	setMtime(file: string, mtimeMs: number): Promise<void>;
	dispose(): Promise<void>;
}> {
	await using acquired = new AsyncDisposableStack();
	let storage: SessionStorage;
	let another: () => Promise<SessionStorage>;
	let setMtime: (file: string, mtimeMs: number) => Promise<void>;
	if (store.kind === "file") {
		storage = new FileSessionStorage();
		another = async () => new FileSessionStorage();
		setMtime = async (file, mtimeMs) => {
			await fs.promises.utimes(file, new Date(mtimeMs), new Date(mtimeMs));
		};
	} else if (store.kind === "redis") {
		const client = new RedisClient(store.url ?? "");
		const prefix = `omp-test:id-by-table:${crypto.randomUUID()}:`;
		acquired.defer(async () => {
			try {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		});
		storage = await RedisSessionStorage.create({ client, prefix });
		another = () => RedisSessionStorage.create({ client, prefix });
		setMtime = async (file, mtimeMs) => {
			await client.send("HSET", [`${prefix}meta`, file, String(mtimeMs)]);
		};
	} else {
		const db: LeaseDb = acquired.use(await openLeaseDb(store.kind, store.url ?? ""));
		// The first store creates the C index; the test stores observe its presence at open.
		await (await db.open({ claims: false })).drain();
		if (store.cIndex === false) await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
		storage = await db.open({ claims: false });
		another = () => db.open({ claims: false });
		setMtime = async (file, mtimeMs) => {
			await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, file]);
		};
	}
	const resources = acquired.move();
	return { storage, another, setMtime, dispose: () => resources.disposeAsync() };
}

describe("a whole session id found by the id table", () => {
	for (const store of STORES) {
		for (const scope of ["the launch directory", "another project's directory"] as const) {
			it.skipIf(!store.url)(
				`finds a file in ${scope} whose header holds the id, though its generated name records another, on ${store.name}`,
				async () => {
					if (!tempDir) throw new Error("no temporary directory");
					const { storage, dispose } = await openStore(store);
					try {
						const cwd = tempDir.join("role");
						const otherCwd = tempDir.join("other");
						fs.mkdirSync(cwd, { recursive: true });
						fs.mkdirSync(otherCwd, { recursive: true });
						const local = scope === "the launch directory";
						const dir = local ? computeDefaultSessionDir(cwd, storage) : path.join(getSessionsDir(), "--other--");
						storage.ensureDirSync(dir);
						const file = path.join(dir, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
						await storage.writeText(file, transcript(X, local ? cwd : otherCwd));
						await storage.drain();
						// The id table names the file for the header's id.
						expect((await storage.findPathsById?.(X))?.map(entry => entry.path)).toEqual([file]);
						const found = await resolveResumableSession(X, cwd, undefined, storage, { exactId: true });
						expect({ path: found?.session.path, id: found?.session.id }).toEqual({ path: file, id: X });
						// The name's id finds no session: that file's header holds another.
						expect(await resolveResumableSession(Y, cwd, undefined, storage, { exactId: true })).toBeUndefined();
					} finally {
						await dispose();
					}
				},
				60_000,
			);
		}
	}
});

describe("opening a relative key after another store changed its presence", () => {
	for (const store of STORES) {
		it.skipIf(!store.url)(
			`opens a newly created raw relative key instead of its cached absolute alias, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				await using scope = new AsyncDisposableStack();
				const { storage: reader, another, dispose } = await openStore(store);
				scope.defer(dispose);
				const writer = await another();
				const cwd = tempDir.join("role");
				fs.mkdirSync(cwd, { recursive: true });
				const dir = tempDir.join("sessions");
				const absolute = path.join(dir, "current.jsonl");
				const raw = path.relative(process.cwd(), absolute);
				const aliasText = transcript(Y, cwd);
				await writer.writeText(absolute, aliasText);
				await writer.drain();
				await reader.refresh?.({ paths: [raw, absolute] });
				expect(await reader.exists(raw)).toBe(false);
				expect(await reader.exists(absolute)).toBe(true);

				await writer.writeText(raw, transcript(X, cwd));
				await writer.drain();
				// The cached absence must not send this open to the other session's absolute key.
				expect(await reader.exists(raw)).toBe(false);
				const manager = scope.adopt(
					await SessionManager.open(raw, dir, reader, { suppressBreadcrumb: true }),
					manager => manager.close(),
				);
				expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id: X, file: raw });
				expect(await writer.readText(absolute)).toBe(aliasText);
			},
			60_000,
		);

		it.skipIf(!store.url)(
			`falls back to the absolute key after the cached raw relative key is deleted, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				await using scope = new AsyncDisposableStack();
				const { storage: reader, another, dispose } = await openStore(store);
				scope.defer(dispose);
				const writer = await another();
				const cwd = tempDir.join("role");
				fs.mkdirSync(cwd, { recursive: true });
				const dir = tempDir.join("sessions");
				const absolute = path.join(dir, "current.jsonl");
				const raw = path.relative(process.cwd(), absolute);
				const aliasText = transcript(Y, cwd);
				await writer.writeText(absolute, aliasText);
				await writer.writeText(raw, transcript(X, cwd));
				await writer.drain();
				await reader.refresh?.({ paths: [raw, absolute] });
				expect(await reader.exists(raw)).toBe(true);
				expect(await reader.exists(absolute)).toBe(true);

				await writer.unlink(raw);
				await writer.drain();
				// The cached presence must not recreate the deleted key instead of opening the survivor.
				expect(await reader.exists(raw)).toBe(true);
				const manager = scope.adopt(
					await SessionManager.open(raw, dir, reader, { suppressBreadcrumb: true }),
					manager => manager.close(),
				);
				expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({
					id: Y,
					file: absolute,
				});
				expect(await reader.exists(raw)).toBe(false);
				expect(await writer.readText(absolute)).toBe(aliasText);
			},
			60_000,
		);
	}
});

describe("a lookup after another store rewrote a file with the same size and mtime", () => {
	for (const store of STORES) {
		it.skipIf(!store.url)(
			`opens the session the file holds now, by its whole id and by an id prefix, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				const { storage: byId, another, setMtime, dispose } = await openStore(store);
				const realNow = Date.now;
				try {
					// Each kind of lookup reads through a store of its own, whose listing cache only that kind
					// fills, so neither finds what the other read after the rewrite.
					const byPrefix = await another();
					const writer = await another();
					const rewriter = await another();
					const cwd = tempDir.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					// A name that records no id, so only the header can match a key.
					const file = path.join(computeDefaultSessionDir(cwd, byId), "current.jsonl");
					// Each store picks a file's mtime from its own clock: both writes take the same millisecond.
					const time = realNow() + 10_000;
					const writeAt = async (storage: SessionStorage, id: string): Promise<void> => {
						Date.now = () => time;
						try {
							await storage.writeText(file, transcript(id, cwd));
							await storage.drain();
						} finally {
							Date.now = realNow;
						}
					};
					const lookup = async (reader: SessionStorage, key: string): Promise<string | undefined> => {
						const found = await resolveResumableSession(key, cwd, undefined, reader);
						return found && `${path.basename(found.session.path)} ${found.session.id}`;
					};
					await writeAt(writer, X);
					// Each lookup reads the file once, so each reader's listing cache holds it as X.
					expect(await lookup(byId, X)).toBe(`current.jsonl ${X}`);
					expect(await lookup(byPrefix, X.slice(0, 8))).toBe(`current.jsonl ${X}`);
					const before = byId.statSync(file);
					await writeAt(rewriter, Y);
					await setMtime(file, time);
					await byId.refresh?.();
					const after = byId.statSync(file);
					// The case holds only while a stat cannot tell the two bodies apart.
					expect({ size: after.size, mtimeMs: after.mtimeMs }).toEqual({
						size: before.size,
						mtimeMs: before.mtimeMs,
					});
					expect(JSON.parse((await byId.readText(file)).split("\n")[0]).id).toBe(Y);
					expect({
						wholeX: await lookup(byId, X),
						wholeY: await lookup(byId, Y),
						prefixX: await lookup(byPrefix, X.slice(0, 8)),
						prefixY: await lookup(byPrefix, Y.slice(0, 8)),
					}).toEqual({
						wholeX: undefined,
						wholeY: `current.jsonl ${Y}`,
						prefixX: undefined,
						prefixY: `current.jsonl ${Y}`,
					});
				} finally {
					Date.now = realNow;
					await dispose();
				}
			},
			60_000,
		);
	}
});

describe("a continuation search after another store rewrote a later file with the same size and mtime", () => {
	for (const store of STORES) {
		it.skipIf(!store.url)(
			`follows the continuation the stored bytes record, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				const { storage: reader, another, setMtime, dispose } = await openStore(store);
				const realNow = Date.now;
				try {
					// Each write of a later file comes from a store of its own, opened before any write: a store
					// that saw a file's mtime picks a later one for its next write of it.
					const writers = [await another(), await another(), await another(), await another()];
					const OTHER = "03c3fa00-3333-7000-8000-0000000000c3";
					// Each store picks a file's mtime from its own clock: both writes of a later file take the same
					// millisecond, a second further for each direction, past every mtime a store saw before.
					let time = realNow() + 10_000;
					const results: unknown[] = [];
					// Each direction in a directory of its own: a later file that starts continuing the session, and
					// one that stops. The later file is a copy of the session's conversation, one turn further: it
					// continues the session when its header says `continuationOf` X, and not when it names another
					// session of the same length.
					for (const [name, from, to] of [
						["starts", OTHER, X],
						["stops", X, OTHER],
					] as const) {
						time += 1000;
						const at = time;
						const cwd = tempDir.join(name);
						fs.mkdirSync(cwd, { recursive: true });
						const dir = computeDefaultSessionDir(cwd, reader);
						const session = path.join(dir, `2026-12-05T00-00-00-001Z_${X}.jsonl`);
						const later = path.join(dir, `2026-12-05T00-00-01-000Z_${Y}.jsonl`);
						await reader.writeText(
							session,
							lines([
								{ type: "session", version: 3, id: X, cwd, timestamp: "2026-12-05T00:00:00.000Z" },
								prompt("u1", "2026-12-05T00:00:01.000Z"),
							]),
						);
						await reader.drain();
						const writeLater = async (continues: string): Promise<void> => {
							const storage = writers.shift();
							if (!storage) throw new Error("no store left to write with");
							Date.now = () => at;
							try {
								await storage.writeText(
									later,
									lines([
										{
											type: "session",
											version: 3,
											id: Y,
											cwd,
											timestamp: "2026-12-05T00:00:01.000Z",
											continuationOf: continues,
										},
										prompt("u1", "2026-12-05T00:00:01.000Z"),
										prompt("u2", "2026-12-05T00:00:02.000Z"),
									]),
								);
								await storage.drain();
							} finally {
								Date.now = realNow;
							}
						};
						const followed = async (): Promise<string | undefined> => {
							const found = await findSessionContinuation(session, reader);
							return found && path.basename(found.session.path);
						};
						const stat = async (): Promise<{ size: number; mtimeMs: number }> => {
							await reader.refresh?.();
							const { size, mtimeMs } = reader.statSync(later);
							return { size, mtimeMs };
						};
						await writeLater(from);
						// The search reads the later file, so the listing's cache holds it as it was.
						const before = await followed();
						const first = await stat();
						await writeLater(to);
						await setMtime(later, at);
						// The case holds only while a stat cannot tell the two bodies apart.
						expect(await stat()).toEqual(first);
						results.push({ name, before, after: await followed() });
					}
					const copyName = `2026-12-05T00-00-01-000Z_${Y}.jsonl`;
					expect(results).toEqual([
						{ name: "starts", before: undefined, after: copyName },
						{ name: "stops", before: copyName, after: undefined },
					]);
				} finally {
					Date.now = realNow;
					await dispose();
				}
			},
			60_000,
		);
	}
});

const STORES_WITH_FILES = [{ name: "file storage", kind: "file", url: "file" } as const, ...STORES];

describe("--continue's walk up to the session its pick continues", () => {
	for (const store of STORES_WITH_FILES) {
		it.skipIf(!store.url)(
			`finds the parent by its generated name and takes another branch's newest copy, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				const { storage, dispose } = await openStore(store);
				try {
					const cwd = tempDir.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					const dir = computeDefaultSessionDir(cwd, storage);
					storage.ensureDirSync(dir);
					// A session, and two copies of its conversation that went on from it on two branches: the
					// first copy is the pick, the second holds the newest turn. Only the walk up to the session
					// the pick continues reaches the second copy.
					const PARENT = "04d4fb00-4444-7000-8000-0000000000d4";
					const parent = path.join(dir, `2026-12-05T00-00-00-001Z_${PARENT}.jsonl`);
					const picked = path.join(dir, `2026-12-05T00-00-01-000Z_${X}.jsonl`);
					const other = path.join(dir, `2026-12-05T00-00-02-000Z_${Y}.jsonl`);
					await storage.writeText(
						parent,
						lines([header(PARENT, cwd, "2026-12-05T00:00:00.000Z"), prompt("u1", "2026-12-05T00:00:01.000Z")]),
					);
					await storage.writeText(
						picked,
						lines([
							header(X, cwd, "2026-12-05T00:00:01.000Z", PARENT),
							prompt("u1", "2026-12-05T00:00:01.000Z"),
							prompt("u2", "2026-12-05T00:00:02.000Z"),
						]),
					);
					await storage.writeText(
						other,
						lines([
							header(Y, cwd, "2026-12-05T00:00:02.000Z", PARENT),
							prompt("u1", "2026-12-05T00:00:01.000Z"),
							prompt("u3", "2026-12-05T00:00:03.000Z"),
						]),
					);
					await storage.drain();
					const found = await findRecentSessionContinuation(picked, storage);
					expect({ to: found && path.basename(found.session.path), relation: found?.relation }).toEqual({
						to: path.basename(other),
						relation: "other",
					});
				} finally {
					await dispose();
				}
			},
			60_000,
		);
	}
});

describe("a leading BOM is stored text, not part of a session header", () => {
	for (const store of STORES_WITH_FILES) {
		it.skipIf(!store.url)(
			`rejects a BOM-prefixed header for lookups and continuation searches, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				const { storage, dispose } = await openStore(store);
				try {
					const cwd = tempDir.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					const dir = computeDefaultSessionDir(cwd, storage);
					storage.ensureDirSync(dir);
					const parent = path.join(dir, `2026-12-05T00-00-00-001Z_${Y}.jsonl`);
					const file = path.join(dir, `2026-12-05T00-00-02-000Z_${X}.jsonl`);
					await storage.writeText(
						parent,
						lines([header(Y, cwd, "2026-12-05T00:00:00.000Z"), prompt("u1", "2026-12-05T00:00:01.000Z")]),
					);
					await storage.writeText(
						file,
						`\uFEFF${lines([
							header(X, cwd, "2026-12-05T00:00:00.000Z", Y),
							prompt("u1", "2026-12-05T00:00:01.000Z"),
							prompt("u2", "2026-12-05T00:00:03.000Z"),
						])}`,
					);
					await storage.drain();
					expect((await storage.findPathsById?.(X)) ?? []).toEqual([]);
					// Display keeps its lenient read and its cache; neither can authorize an open or a link.
					expect((await listSessions(dir, storage)).some(session => session.id === X)).toBe(true);
					const result = {
						whole: (await resolveResumableSession(X, cwd, undefined, storage))?.session.id,
						prefix: (await resolveResumableSession(X.slice(0, 8), cwd, undefined, storage))?.session.id,
						continuation: (await findSessionContinuation(parent, storage))?.session.id,
						recent: (await findRecentSessionContinuation(parent, storage))?.session.id,
						bomStart: (await findRecentSessionContinuation(file, storage))?.session.id,
					};
					expect(result).toEqual({
						whole: undefined,
						prefix: undefined,
						continuation: undefined,
						recent: undefined,
						bomStart: undefined,
					});
				} finally {
					await dispose();
				}
			},
			60_000,
		);
	}
});
