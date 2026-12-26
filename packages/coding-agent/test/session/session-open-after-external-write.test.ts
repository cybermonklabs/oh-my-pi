/**
 * An open by path reads the exact file by its key again, even when an earlier load of its directory cached it as
 * absent or empty: a file another store committed after that load opens as stored, under its own id, and keeps its
 * bytes. SQLite always; PostgreSQL (a UTF8 and a C-collation database), MariaDB and Redis where
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_POSTGRES_C_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name
 * throwaway servers.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, transcript } from "./sql-session-lease-fixture";
const ID = "01a1f800-1111-7000-8000-0000000000a1";
const configs = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-c", url: process.env.OMP_TEST_SQL_POSTGRES_C_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
].filter(c => c.url);
/**
 * Three stores on one database or Redis prefix: a writer, the reader under test and a checker. Each resource's
 * release is registered as it is taken, so a setup that fails part way gives back what it took (its temp directory,
 * its database or Redis client and the agent directory), and `close()` gives back everything, the managers first.
 */
async function world(c: (typeof configs)[number]) {
	await using setup = new AsyncDisposableStack();
	const temp = TempDir.createSync("@ext-stale-");
	setup.defer(() => temp.removeSync());
	useAgentDir(setup, temp.join("agent"));
	const adapter = c.kind.startsWith("postgres") ? "postgres" : (c.kind as "sqlite" | "mysql" | "redis");
	const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, c.url!);
	if (db) setup.use(db);
	const redis = adapter === "redis" ? new RedisClient(c.url!) : undefined;
	const prefix = `external-write-stale:${crypto.randomUUID()}:`;
	if (redis)
		setup.defer(async () => {
			try {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await redis.send("DEL", keys);
			} finally {
				redis.close();
			}
		});
	const open = () =>
		db ? db.open({ claims: false, load: false }) : RedisSessionStorage.create({ client: redis!, prefix });
	const managers: SessionManager[] = [];
	setup.defer(async () => {
		for (const m of managers) await m.close().catch(() => {});
	});
	const writer = await open();
	const reader = await open();
	const checker = await open();
	const cleanup = setup.move();
	return {
		temp,
		writer,
		reader,
		checker,
		managers,
		async close() {
			await cleanup.disposeAsync();
		},
	};
}
for (const c of configs)
	for (const existing of [false, true])
		test(`open refreshes a cached ${existing ? "empty" : "absent"} exact path on ${c.kind}`, async () => {
			const w = await world(c);
			try {
				const dir = w.temp.join("sessions");
				const file = path.join(dir, `2026-12-05T00-00-00-001Z_${ID}.jsonl`);
				if (existing) await w.writer.writeText(file, "");
				await w.reader.load?.({ dirs: [dir] });
				await w.writer.writeText(file, transcript(ID, "hidden committed turn", w.temp.path()));
				await w.writer.drain();
				let manager: SessionManager | undefined;
				let error: unknown;
				try {
					manager = await SessionManager.open(file, undefined, w.reader, { suppressBreadcrumb: true });
					w.managers.push(manager);
				} catch (e) {
					error = e;
				}
				const body = await w.checker.readText(file);
				const result = {
					id: manager?.getSessionId(),
					error: error === undefined ? undefined : String(error),
					kept: body.includes("hidden committed turn"),
				};
				console.log("STALE_OPEN", c.kind, existing, JSON.stringify(result));
				expect(result.error).toBeUndefined();
				expect(result.id).toBe(ID);
				expect(result.kept).toBe(true);
			} finally {
				await w.close();
			}
		});
