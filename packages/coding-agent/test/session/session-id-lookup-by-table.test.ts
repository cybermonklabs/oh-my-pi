/**
 * A lookup by a whole session id reads, beside the files named for the id, each file the store's id
 * table names for it, whatever its own name says: a generated `_<Y>.jsonl` whose header holds X is
 * found by X, in the launch directory and in another project's, on every store that keeps an id
 * table. And a lookup by a whole id or an id prefix, and a continuation search, judge each file by
 * the header stored now: after another store rewrote a file with the same size and mtime, the file
 * opens as the session it holds now, and a later file is followed as a continuation only while its
 * stored header says it continues the session. `--continue`'s walk up to the session its pick
 * continues finds it by its generated name on every store, file storage included. On SQL and Redis
 * storage a listing names a file whose stored text starts with a byte order mark by the header its
 * open adopts: none for a transcript the open parses whole, the header after the mark for one it
 * streams (SQL alone). SQLite always; PostgreSQL (with and without the index on `path COLLATE "C"`),
 * MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name throwaway ones. Redis keeps no id table.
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
import { probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

/** The id the lookup asks for, which the file's header holds. */
const X = "01a1f800-1111-7000-8000-0000000000a1";
/** The id the file's generated name records. */
const Y = "02b2e900-2222-7000-8000-0000000000b2";

/** The size from which a load streams a stored transcript instead of parsing its whole text. */
const STREAMED_BYTES = 8 * 1024 * 1024;

interface Store {
	name: string;
	kind: "sqlite" | "postgres" | "mysql" | "redis";
	url: string | undefined;
	cIndex?: boolean;
}
const SQL_STORES: readonly Store[] = [
	{ name: "sqlite", kind: "sqlite", url: "sqlite" },
	{ name: "postgres with the C index", kind: "postgres", url: POSTGRES_URL, cIndex: true },
	{ name: "postgres without the C index", kind: "postgres", url: POSTGRES_URL, cIndex: false },
	{ name: "mysql", kind: "mysql", url: MYSQL_URL },
];
const STORES: readonly Store[] = [...SQL_STORES, { name: "redis", kind: "redis", url: REDIS_URL }];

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
let agentCleanup: AsyncDisposableStack;

beforeEach(() => {
	agentCleanup = new AsyncDisposableStack();
	tempDir = agentCleanup.adopt(TempDir.createSync("@omp-session-id-by-table-"), dir => dir.removeSync());
	useAgentDir(agentCleanup, tempDir.join("agent"));
});

afterEach(async () => {
	await agentCleanup.disposeAsync();
	tempDir = undefined;
});

/**
 * A store (one of {@link STORES}, or file storage), a store to open beside it on the same tables or keys, a way to
 * set a stored file's mtime directly, and their disposal.
 *
 * `setMtime` restores the first write's time after a rewrite, so the stale-cache cases keep both size and mtime.
 */
async function openStore(store: Store | { kind: "file" }): Promise<{
	storage: SessionStorage;
	another(): Promise<SessionStorage>;
	setMtime(file: string, mtimeMs: number): Promise<void>;
	dispose(): Promise<void>;
}> {
	const cleanup = agentCleanup.use(new AsyncDisposableStack());
	if (store.kind === "file") {
		return {
			storage: new FileSessionStorage(),
			another: async () => new FileSessionStorage(),
			async setMtime(file, mtimeMs) {
				await fs.promises.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
			},
			dispose: () => cleanup.disposeAsync(),
		};
	}
	if (store.kind === "redis") {
		const client = new RedisClient(store.url ?? "");
		const prefix = `omp-test:id-by-table:${crypto.randomUUID()}:`;
		cleanup.defer(() => cleanupRedisPrefix(client, prefix));
		await RedisSessionStorage.enablePathIndex({ client, prefix });
		return {
			storage: await RedisSessionStorage.create({ client, prefix }),
			another: () => RedisSessionStorage.create({ client, prefix }),
			async setMtime(file, mtimeMs) {
				await client.send("HSET", [`${prefix}meta`, file, String(mtimeMs)]);
			},
			dispose: () => cleanup.disposeAsync(),
		};
	}
	const db: LeaseDb = cleanup.use(await openLeaseDb(store.kind, store.url ?? ""));
	// The store that makes the tables makes the C index with them; dropped, the next store opens without it.
	await (await db.open({ claims: false })).drain();
	if (store.cIndex === false) await db.sql(`DROP INDEX ${`${db.table}_ids_cpath`.slice(0, 63)}`);
	return {
		storage: await db.open({ claims: false }),
		another: () => db.open({ claims: false }),
		async setMtime(file, mtimeMs) {
			await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, file]);
		},
		dispose: () => cleanup.disposeAsync(),
	};
}

describe("a whole session id found by the id table", () => {
	for (const store of SQL_STORES) {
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
					// The open parses this transcript (under 8 MiB) from its whole stored text, where a leading byte
					// order mark makes the first line malformed: on SQL and Redis storage the open adopts no header, so no
					// listing may name the file X. File storage's read drops the mark, and its listing is its own.
					const listed = (await listSessions(dir, storage)).some(session => session.id === X);
					if (store.kind === "file") expect(listed).toBe(true);
					else {
						const probed = (await probeSessionFile(file, storage)).header?.id;
						const opened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true }).then(
							async manager => {
								const id = manager.getSessionId();
								await manager.close();
								return id;
							},
							() => undefined,
						);
						expect({ probed, opened, listed }).toEqual({ probed: undefined, opened: undefined, listed: false });
					}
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
	for (const store of SQL_STORES) {
		// If this regresses, a transcript the open streams, whose stored bytes start with a byte order mark and then
		// the header of X, opens as X but no listing names it, so the picker and ACP's load by id cannot reach it.
		it.skipIf(!store.url)(
			`lists a streamed transcript under the header after its leading byte order mark, which its open adopts, on ${store.name}`,
			async () => {
				if (!tempDir) throw new Error("no temporary directory");
				const { storage, dispose } = await openStore(store);
				try {
					const cwd = tempDir.join("role");
					fs.mkdirSync(cwd, { recursive: true });
					const dir = computeDefaultSessionDir(cwd, storage);
					storage.ensureDirSync(dir);
					const file = path.join(dir, `2026-12-05T00-00-02-000Z_${X}.jsonl`);
					// The load streams the stored bytes, whose parse reads past a byte order mark that starts them.
					const records = lines([
						header(X, cwd, "2026-12-05T00:00:00.000Z"),
						prompt("u1", "2026-12-05T00:00:01.000Z"),
					]);
					const body = `\uFEFF${records}`;
					await storage.writeText(file, `${body}${" ".repeat(STREAMED_BYTES - Buffer.byteLength(body))}\n`);
					await storage.drain();
					const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
					const opened = manager.getSessionId();
					await manager.close();
					const listed = (await listSessions(dir, storage)).find(session => session.path === file)?.id;
					expect({ opened, listed }).toEqual({ opened: X, listed: X });
				} finally {
					await dispose();
				}
			},
			120_000,
		);
	}
});
