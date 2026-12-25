/**
 * The lifecycle of a session file's key scope on a key-indexed store, with three stores on one database or Redis
 * prefix (a writer, a gated store under test and a checker): `newSession()` waits for a held first load and keeps the
 * turn in the file it belongs to; an open reads only its own file, never its neighbours; a release racing a fresh open
 * leaves the new hold; a close waits for its queued backend write before it lets the key go; a direct prefix match
 * outranks a newer nested one, and a nested-only one is still found; a malformed continuation header cannot redirect
 * a prefix resume. SQLite always; PostgreSQL (a UTF8 database, a C-collation one, and the UTF8 one with the store's C
 * path index dropped), MariaDB and Redis where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_POSTGRES_C_URL`,
 * `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway servers.
 */
import { describe, expect, test, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisClient } from "bun";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { resolveResumableSession, resolveResumeTarget } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped, STILL } from "./sql-session-lease-fixture";
import { assistant, nextTurn } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const Z = "01a1f800-3333-7000-8000-0000000000c3";
const configs = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-c", url: process.env.OMP_TEST_SQL_POSTGRES_C_URL },
	{ kind: "postgres-no-c", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
].filter(c => c.url);
const name = (id: string, n = 1) => `2026-12-05T00-00-0${n}-000Z_${id}.jsonl`;
const header = (id: string, cwd: string, extra = {}) =>
	JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-05T00:00:00.000Z", ...extra }) + "\n";
const msg = (id: string, text: string, n = 1, parentId: string | null = null) =>
	JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: `2026-12-05T00:00:0${n}.000Z`,
		message: { role: "user", content: text, timestamp: n },
	}) + "\n";
const turn = (m: SessionManager, s: string) => {
	m.appendMessage({ role: "user", content: s, timestamp: 1 });
	m.appendMessage(assistant(s + " reply"));
};
/**
 * The stores, directories and managers of one case. Each resource's release is registered as it is taken, so a setup
 * that fails part way gives back what it took (its temp directory, its database or Redis client, the agent directory
 * and the default store). `close()` lets a held write go first, then closes the managers, then gives back the rest.
 */
async function world(c: (typeof configs)[number]) {
	await using setup = new AsyncDisposableStack();
	const temp = TempDir.createSync("@r3-sol-");
	setup.defer(() => temp.removeSync());
	useAgentDir(setup, temp.join("agent"));
	const oldStore = defaultSessionStorage();
	setup.defer(() => setDefaultSessionStorage(oldStore));
	const cwd = temp.join("role");
	fs.mkdirSync(cwd, { recursive: true });
	const otherCwd = temp.join("other");
	fs.mkdirSync(otherCwd, { recursive: true });
	const adapter = c.kind.startsWith("postgres") ? "postgres" : (c.kind as "sqlite" | "mysql" | "redis");
	const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, c.url!);
	if (db) setup.use(db);
	const redis = adapter === "redis" ? new RedisClient(c.url!) : undefined;
	const prefix = `r3-sol:${crypto.randomUUID()}:`;
	if (redis)
		setup.defer(async () => {
			try {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await redis.send("DEL", keys);
			} finally {
				redis.close();
			}
		});
	const state = { armed: false, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
	const pause = async () => {
		if (state.armed) {
			state.armed = false;
			state.entered.resolve();
			await state.release.promise;
		}
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const exec = (conn: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(q, v) {
				if (/^(INSERT|UPDATE|WITH)\b/.test(q)) await pause();
				return conn.unsafe(q, v);
			},
		});
		return {
			options: client.options,
			unsafe: (q, v) => exec(client).unsafe(q, v),
			transaction: cb => client.transaction(conn => cb(exec(conn))),
			...reserveWrapped(client, exec),
		};
	};
	const redisWrapped = redis
		? ({
				send: async (command: string, args: string[]) => {
					if (command === "EVAL" && /^-- OMP_(APPEND|WRITE_FULL|WRITE_STAGED)/.test(args[0])) await pause();
					return redis.send(command, args);
				},
				get: (k: string) => redis.get(k),
				getrange: (k: string, a: number, b: number) => redis.getrange(k, a, b),
				strlen: (k: string) => redis.strlen(k),
				set: (k: string, v: string) => redis.set(k, v),
				append: (k: string, v: string) => redis.append(k, v),
				scan: (cursor: string, ...args: string[]) => redis.scan(cursor, ...args),
				hgetall: (k: string) => redis.hgetall(k),
			} as RedisSessionStorageClient)
		: undefined;
	const open = async (gated = false, claims = false) =>
		db
			? db.open({ claims, load: false, lease: STILL, ...(gated ? { wrap } : {}) })
			: RedisSessionStorage.create({ client: gated ? redisWrapped! : redis!, prefix });
	// Redis's path index is off by default (docs/session.md): enable this case's fresh prefix, as an operator does,
	// before any store opens, so a lookup by id reads the id table, nested transcripts included.
	if (redis) await RedisSessionStorage.enablePathIndex({ client: redis, prefix });
	const a = await open();
	if (c.kind === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const b = await open(true);
	const d = await open();
	setDefaultSessionStorage(b);
	const dir = SessionManager.getDefaultSessionDir(cwd, undefined, b);
	const other = SessionManager.getDefaultSessionDir(otherCwd, undefined, b);
	const managers: SessionManager[] = [];
	setup.defer(async () => {
		for (const m of managers) await m.close().catch(() => {});
	});
	// Registered last, so it runs first: a write the gate holds is let go before any manager closes.
	setup.defer(() => state.release.resolve());
	const cleanup = setup.move();
	return {
		temp,
		cwd,
		otherCwd,
		dir,
		other,
		a,
		b,
		d,
		db,
		open,
		state,
		managers,
		async put(file: string, body: string) {
			await a.writeText(file, body);
			await a.drain();
			return file;
		},
		async close() {
			await cleanup.disposeAsync();
		},
	};
}
for (const c of configs)
	describe(c.kind, () => {
		test("newSession waits for a held initial load, then preserves the prior turn", async () => {
			const w = await world(c);
			const gate = Promise.withResolvers<void>();
			let restore = () => {};
			try {
				const load = w.b.load!.bind(w.b);
				const spy = spyOn(w.b, "load").mockImplementation(async s => {
					await gate.promise;
					await load(s);
				});
				restore = () => spy.mockRestore();
				const m = SessionManager.create(w.cwd, w.other, w.b, { suppressBreadcrumb: true });
				w.managers.push(m);
				const file = m.getSessionFile()!;
				turn(m, "before-reset");
				let settled = false;
				const switching = m.newSession().finally(() => {
					settled = true;
				});
				await nextTurn();
				const changedBeforeRelease = m.getSessionFile() !== file;
				gate.resolve();
				await switching;
				await m.flush();
				const kept = (await w.d.exists(file)) && (await w.d.readText(file)).includes("before-reset reply");
				console.log("RESET", c.kind, JSON.stringify({ changedBeforeRelease, settled, kept }));
				expect(changedBeforeRelease).toBe(false);
				expect(kept).toBe(true);
			} finally {
				gate.resolve();
				restore();
				await w.close();
			}
		});
		test("three stores open a newly committed exact file without loading its neighbours", async () => {
			const w = await world(c);
			try {
				await w.b.load?.({ dirs: [w.dir] });
				const file = await w.put(path.join(w.other, name(X)), header(X, w.otherCwd) + msg("u1", "committed"));
				await w.put(path.join(w.other, name(Y)), header(Y, w.otherCwd) + msg("u2", "outside"));
				const refresh = spyOn(w.b, "refresh");
				const m = await SessionManager.open(file, undefined, w.b, { suppressBreadcrumb: true });
				w.managers.push(m);
				turn(m, "third-store");
				await m.flush();
				const broad = refresh.mock.calls.filter(([s]) => !s || s.dirs?.includes(w.other));
				refresh.mockRestore();
				console.log(
					"THREE_STORES",
					c.kind,
					JSON.stringify({
						id: m.getSessionId(),
						broad: broad.length,
						kept: (await w.d.readText(file)).includes("third-store reply"),
					}),
				);
				expect(m.getSessionId()).toBe(X);
				expect(broad).toEqual([]);
				expect(await w.d.readText(file)).toContain("third-store reply");
			} finally {
				await w.close();
			}
		});
		test("release racing a fresh open of the same path retains its new hold", async () => {
			const w = await world(c);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let restore = () => {};
			try {
				const file = await w.put(path.join(w.other, name(X)), header(X, w.otherCwd) + msg("u1", "original"));
				const first = await SessionManager.open(file, undefined, w.b, { suppressBreadcrumb: true });
				w.managers.push(first);
				let armed = true;
				const pause = async () => {
					if (!armed) return;
					armed = false;
					entered.resolve();
					await release.promise;
				};
				if (c.kind === "redis") {
					// Redis opens with one refreshing read and no separate refresh (SessionManager.#setSessionFile).
					// The first open sized this small transcript, so the second reads it with the capped read after
					// taking its own hold of the path; pause once that read returns, its row already in the view.
					const read = w.b.readTextRefreshingCapped!;
					const spy = spyOn(w.b, "readTextRefreshingCapped").mockImplementation(
						async (requested: string, ...rest: unknown[]) => {
							const result = await Reflect.apply(read, w.b, [requested, ...rest]);
							if (requested === file) await pause();
							return result;
						},
					);
					restore = () => spy.mockRestore();
				} else {
					const refresh = w.b.refresh!.bind(w.b);
					const spy = spyOn(w.b, "refresh").mockImplementation(async scope => {
						await refresh(scope);
						if (scope?.paths?.includes(file)) await pause();
					});
					restore = () => spy.mockRestore();
				}
				const opening = SessionManager.open(file, undefined, w.b, { suppressBreadcrumb: true });
				await entered.promise;
				await first.close();
				release.resolve();
				const second = await opening;
				w.managers.push(second);
				restore();
				turn(second, "after-reopen");
				await second.flush();
				const loadedBeforeClose = w.b.isLoaded?.(file);
				await second.close();
				const loadedAfterClose = w.b.isLoaded?.(file);
				console.log(
					"RELEASE_OPEN",
					c.kind,
					JSON.stringify({
						id: second.getSessionId(),
						loadedBeforeClose,
						loadedAfterClose,
						kept: (await w.d.readText(file)).includes("after-reopen reply"),
					}),
				);
				expect(second.getSessionId()).toBe(X);
				expect(loadedBeforeClose).toBe(true);
				expect(loadedAfterClose).toBe(false);
				expect(await w.d.readText(file)).toContain("after-reopen reply");
			} finally {
				release.resolve();
				restore();
				await w.close();
			}
		});
		test("closing a session waits for its queued backend write and then drops metadata", async () => {
			const w = await world(c);
			try {
				const file = await w.put(path.join(w.other, name(X)), header(X, w.otherCwd) + msg("u1", "original"));
				const m = await SessionManager.open(file, undefined, w.b, { suppressBreadcrumb: true });
				w.managers.push(m);
				w.state.armed = true;
				turn(m, "queued-close");
				await w.state.entered.promise;
				let closed = false;
				const closing = m.close().finally(() => {
					closed = true;
				});
				await nextTurn();
				const premature = closed;
				const loadedDuring = w.b.isLoaded?.(file);
				w.state.release.resolve();
				await closing;
				await w.b.drain();
				console.log(
					"QUEUED_CLOSE",
					c.kind,
					JSON.stringify({
						premature,
						loadedDuring,
						loadedAfter: w.b.isLoaded?.(file),
						kept: (await w.d.readText(file)).includes("queued-close reply"),
					}),
				);
				expect(premature).toBe(false);
				expect(loadedDuring).toBe(true);
				expect(w.b.isLoaded?.(file)).toBe(false);
				expect(await w.d.readText(file)).toContain("queued-close reply");
			} finally {
				w.state.release.resolve();
				await w.close();
			}
		});
		for (const local of [true, false])
			test(`a direct prefix match outranks its newer nested transcript (${local ? "local" : "global"})`, async () => {
				const w = await world(c);
				try {
					const dir = local ? w.dir : w.other;
					const direct = await w.put(path.join(dir, name(X)), header(X, w.cwd) + msg("u1", "direct"));
					const nested = await w.put(
						path.join(dir, "parent", "Sub.jsonl"),
						header(Z, w.cwd) + msg("u2", "nested"),
					);
					const selected = await resolveResumableSession(X.slice(0, 8), w.cwd, undefined, w.b);
					console.log(
						"PREFIX_ORDER",
						c.kind,
						local,
						selected?.session.path === direct
							? "direct"
							: selected?.session.path === nested
								? "nested"
								: "missing",
					);
					expect(selected?.session.path).toBe(direct);
				} finally {
					await w.close();
				}
			});
		for (const local of [true, false])
			test(`a nested-only id-table prefix match is found (${local ? "local" : "global"})`, async () => {
				const w = await world(c);
				try {
					const file = await w.put(
						path.join(local ? w.dir : w.other, "parent", "Sub.jsonl"),
						header(X, w.cwd) + msg("u1", "nested-only"),
					);
					const selected = await resolveResumableSession(X.slice(0, 8), w.cwd, undefined, w.b);
					console.log("NESTED_ONLY", c.kind, local, selected?.session.path === file);
					expect(selected?.session.path).toBe(file);
				} finally {
					await w.close();
				}
			});
		test("a later malformed continuation header cannot redirect a valid prefix resume", async () => {
			const w = await world(c);
			try {
				const root = await w.put(path.join(w.dir, name(X)), header(X, w.cwd) + msg("u1", "root", 1));
				const malformed = header(Y, w.cwd, { continuationOf: X }).trimEnd().slice(0, -1) + ',"broken":}\n';
				const child = await w.put(
					path.join(w.dir, name(Y, 2)),
					malformed + msg("u1", "root", 1) + msg("u2", "later", 2, "u1"),
				);
				let selected: string | undefined;
				let opened: string | undefined;
				let error: unknown;
				try {
					selected = (await resolveResumeTarget(X.slice(0, 8), w.cwd))?.session.path;
					// The Redis backend takes no ownership lease, so `omp --resume` there is refused without
					// `--allow-unleased-resume`: this case resumes through the command on purpose, to see which
					// session its prefix lookup selects. A store that leases ignores the flag.
					const m = await createSessionManager(
						parseArgs(["--resume", X.slice(0, 8), "--allow-unleased-resume"]),
						w.cwd,
						Settings.isolated({ "marketplace.autoUpdate": "off" }),
					);
					if (m) {
						w.managers.push(m);
						opened = m.getSessionId();
					}
				} catch (e) {
					error = e;
				}
				console.log(
					"BAD_CONTINUATION",
					c.kind,
					JSON.stringify({
						selected: selected === child ? "malformed" : selected === root ? "root" : selected,
						opened,
						error: String(error),
					}),
				);
				expect(selected).toBe(root);
				expect(opened).toBe(X);
				expect(error).toBeUndefined();
			} finally {
				await w.close();
			}
		});
	});
