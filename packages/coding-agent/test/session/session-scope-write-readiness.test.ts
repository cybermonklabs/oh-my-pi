/**
 * The writes a manager makes before a key-indexed store loaded its session file wait for that load, and land in the
 * file they belong to: two managers created during one slow load, a create load that fails and then recovers, a
 * cross-project move followed by a branch, and `newSession()` while the first load is still held, each bounded to 4 s
 * (`REVIEW_TIMEOUT`). A warmed listing's cached stat never vouches for a header another store replaced at the same
 * size. SQLite always; PostgreSQL (with and without its C path index), MariaDB and Redis where
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway servers.
 */
import { describe, expect, test, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisClient } from "bun";
import { TempDir } from "@oh-my-pi/pi-utils";
import { listSessions, resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";
import { nextTurn } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";

const X = "01a1f800-1111-7000-8000-0000000000a1";
const Y = "02b2e900-2222-7000-8000-0000000000b2";
const name = (id: string) => `2026-12-05T00-00-00-001Z_${id}.jsonl`;
const text = (id: string, cwd: string) =>
	JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-05T00:00:00.000Z" }) +
	"\n" +
	JSON.stringify({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-05T00:00:01.000Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	}) +
	"\n";
const kinds = [
	"sqlite",
	...(process.env.OMP_TEST_SQL_POSTGRES_URL ? ["postgres", "postgres-no-c"] : []),
	...(process.env.OMP_TEST_SQL_MYSQL_URL ? ["mysql"] : []),
	...(process.env.OMP_TEST_REDIS_URL ? ["redis"] : []),
];
/**
 * The stores, directories and managers of one case. Each resource's release is registered as it is taken, so a setup
 * that fails part way gives back what it took (its temp directory, its database or Redis client, the agent directory
 * and the default store), and `close()` gives back everything, the managers first.
 */
async function world(kind: string) {
	await using setup = new AsyncDisposableStack();
	const tmp = TempDir.createSync("@round2-sol-");
	setup.defer(() => tmp.removeSync());
	useAgentDir(setup, tmp.join("agent"));
	const previousStore = defaultSessionStorage();
	setup.defer(() => setDefaultSessionStorage(previousStore));
	const cwd = tmp.join("role");
	const elsewhere = tmp.join("other");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(elsewhere, { recursive: true });
	const db =
		kind === "redis"
			? undefined
			: await openLeaseDb(
					kind.startsWith("postgres") ? "postgres" : (kind as "sqlite" | "mysql"),
					kind.startsWith("postgres")
						? process.env.OMP_TEST_SQL_POSTGRES_URL!
						: kind === "mysql"
							? process.env.OMP_TEST_SQL_MYSQL_URL!
							: "sqlite",
				);
	if (db) setup.use(db);
	const redis = kind === "redis" ? new RedisClient(process.env.OMP_TEST_REDIS_URL!) : undefined;
	const prefix = `round2-sol:${crypto.randomUUID()}:`;
	if (redis)
		setup.defer(async () => {
			try {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await redis.send("DEL", keys);
			} finally {
				redis.close();
			}
		});
	const open = async () =>
		db ? await db.open({ claims: false, load: false }) : await RedisSessionStorage.create({ client: redis!, prefix });
	const writer = await open();
	await writer.refresh?.();
	if (kind === "postgres-no-c" && "findPathsById" in writer) await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const storage = await open();
	setDefaultSessionStorage(storage);
	const dir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
	const other = SessionManager.getDefaultSessionDir(elsewhere, undefined, storage);
	const managers: SessionManager[] = [];
	setup.defer(async () => {
		for (const m of managers) await m.close().catch(() => {});
	});
	const cleanup = setup.move();
	return {
		tmp,
		cwd,
		elsewhere,
		dir,
		other,
		storage,
		writer,
		db,
		managers,
		async put(file: string, id = X) {
			await writer.writeText(file, text(id, cwd));
			await writer.drain();
			return file;
		},
		async close() {
			await cleanup.disposeAsync();
		},
	};
}
function turn(m: SessionManager, marker: string) {
	m.appendMessage({ role: "user", content: marker, timestamp: 1 });
	m.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: marker + " reply" }],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		api: "anthropic-messages",
		stopReason: "stop",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	});
}
// Real-time deadline bounds database-backed integration work; fake timers would stop database scheduling too.
async function bounded<T>(p: Promise<T>): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error("REVIEW_TIMEOUT")), 4000);
	try {
		return await Promise.race([p, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}
for (const kind of kinds)
	describe(kind, () => {
		for (const key of [X, X.slice(0, 8)])
			test(`a warmed local lookup rejects a same-size replaced header for ${key.length} characters`, async () => {
				const w = await world(kind);
				try {
					const file = await w.put(path.join(w.dir, name(X)));
					await listSessions(w.dir, w.storage);
					const before = w.writer.statSync(file);
					await w.put(file, Y);
					if (w.db)
						await w.db.sql(`UPDATE ${w.db.table} SET mtime_ms = @1 WHERE path = @2`, [before.mtimeMs, file]);
					// Redis's metadata clock changes on a write; keep the listing stat deliberately unchanged, as an equal-time external writer can.
					const originalStat = w.storage.statSync.bind(w.storage);
					const stat = spyOn(w.storage, "statSync").mockImplementation(f =>
						f === file ? before : originalStat(f),
					);
					const resolved = await resolveResumableSession(key, w.cwd, undefined, w.storage);
					stat.mockRestore();
					console.log(
						"CACHED_LOCAL",
						kind,
						key.length,
						JSON.stringify({ returned: resolved?.session.id, actual: Y }),
					);
					expect(resolved).toBeUndefined();
				} finally {
					await w.close();
				}
			});
		test("a slow create load preserves two managers and their turns", async () => {
			const w = await world(kind);
			const gate = Promise.withResolvers<void>();
			let restore = () => {};
			try {
				if (w.storage.load) {
					const original = w.storage.load.bind(w.storage);
					const s = spyOn(w.storage, "load").mockImplementation(async scope => {
						await gate.promise;
						await original(scope);
					});
					restore = () => s.mockRestore();
				}
				const a = SessionManager.create(w.cwd, w.other, w.storage, { suppressBreadcrumb: true });
				const b = SessionManager.create(w.cwd, w.dir, w.storage, { suppressBreadcrumb: true });
				w.managers.push(a, b);
				turn(a, "slow-a");
				turn(b, "slow-b");
				const pending = Promise.all([a.flush(), b.flush()]);
				gate.resolve();
				await bounded(pending);
				restore();
				await w.writer.refresh?.();
				expect(await w.writer.readText(a.getSessionFile()!)).toContain("slow-a reply");
				expect(await w.writer.readText(b.getSessionFile()!)).toContain("slow-b reply");
				console.log("SLOW_CREATE", kind, "both durable");
			} finally {
				gate.resolve();
				restore();
				await w.close();
			}
		});
		test("a failing create load settles and a recovered load can persist the turn", async () => {
			const w = await world(kind);
			let restore = () => {};
			try {
				const s = spyOn(w.storage, "load").mockRejectedValue(new Error("review load failure"));
				restore = () => s.mockRestore();
				const m = SessionManager.create(w.cwd, w.other, w.storage, { suppressBreadcrumb: true });
				w.managers.push(m);
				turn(m, "recover-me");
				let error: unknown;
				try {
					await bounded(m.flush());
				} catch (e) {
					error = e;
				}
				console.log("FAILED_LOAD", kind, String(error));
				expect(String(error)).not.toContain("REVIEW_TIMEOUT");
				restore();
				await w.storage.load?.({ dirs: [w.other] });
				turn(m, "after-recovery");
				await bounded(m.flush());
				await w.writer.refresh?.();
				expect(await w.writer.readText(m.getSessionFile()!)).toContain("recover-me reply");
			} finally {
				restore();
				await w.close();
			}
		});
		test("a cross-project move and subsequent branch stay writable", async () => {
			const w = await world(kind);
			try {
				const file = await w.put(path.join(w.other, name(X)));
				await w.storage.refresh?.({ dirs: [w.dir] });
				const m = await SessionManager.open(file, undefined, w.storage, { suppressBreadcrumb: true });
				w.managers.push(m);
				await m.moveTo(w.cwd, w.dir);
				turn(m, "after-move");
				await bounded(m.flush());
				const branch = m.createBranchedSession("u1", { copyArtifacts: false });
				turn(m, "after-branch");
				await bounded(m.flush());
				await w.writer.refresh?.();
				expect(await w.writer.readText(branch!)).toContain("after-branch reply");
				console.log("MOVE_BRANCH", kind, "durable");
			} finally {
				await w.close();
			}
		});
		test("newSession during a slow initial load does not discard the previous turn", async () => {
			const w = await world(kind);
			const gate = Promise.withResolvers<void>();
			let restore = () => {};
			try {
				if (w.storage.load) {
					const original = w.storage.load.bind(w.storage);
					const s = spyOn(w.storage, "load").mockImplementation(async scope => {
						await gate.promise;
						await original(scope);
					});
					restore = () => s.mockRestore();
				}
				const m = SessionManager.create(w.cwd, w.other, w.storage, { suppressBreadcrumb: true });
				w.managers.push(m);
				const old = m.getSessionFile()!;
				turn(m, "before-new");
				// A correct switch waits for the old load, which writes the turn to the file it belongs to: release the load on its own, as session-scoped-store-lifecycle.test.ts's held-initial-load case does, never from a write the switch must wait to start.
				const switching = m.newSession();
				try {
					await nextTurn();
					gate.resolve();
					await bounded(switching);
				} finally {
					gate.resolve();
				}
				await bounded(m.flush());
				restore();
				await w.writer.refresh?.();
				const kept = (await w.writer.exists(old))
					? (await w.writer.readText(old)).includes("before-new reply")
					: false;
				console.log("SLOW_NEW", kind, JSON.stringify({ kept, changed: m.getSessionFile() !== old }));
				expect(kept).toBe(true);
			} finally {
				gate.resolve();
				restore();
				await w.close();
			}
		});
	});
