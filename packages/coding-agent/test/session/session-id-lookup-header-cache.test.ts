import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "01a1f800-1111-7000-8000-0000000000a1",
	Y = "02b2e900-2222-7000-8000-0000000000b2";
for (const c of [
	{ kind: "sqlite" as const, url: "sqlite" },
	{ kind: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis" as const, url: process.env.OMP_TEST_REDIS_URL },
]) {
	it.skipIf(!c.url)(
		`an equal-size same-mtime rewrite by another store never reuses the old header: ${c.kind}`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const temp = scope.adopt(TempDir.createSync("session-id-lookup-header-cache-"), dir => dir.removeSync());
			useAgentDir(scope, temp.join("agent"));
			const db = c.kind === "redis" ? undefined : scope.use(await openLeaseDb(c.kind, c.url!));
			const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
			const prefix = `session-id-lookup-header-cache:${crypto.randomUUID()}:`;
			if (client) {
				scope.defer(() => client.close());
				scope.defer(async () => {
					const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
					if (keys.length) await client.send("DEL", keys);
				});
			}
			if (client) await RedisSessionStorage.enablePathIndex({ client, prefix });
			const open = () => (db ? db.open({ claims: false }) : RedisSessionStorage.create({ client: client!, prefix }));
			const first = await open(),
				second = await open(),
				reader = await open();
			const setMtime = async (target: string, mtimeMs: number): Promise<void> => {
				if (client) await client.send("HSET", [`${prefix}meta`, target, String(mtimeMs)]);
				else await db!.sql(`UPDATE ${db!.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, target]);
			};
			const cwd = temp.join("role"),
				file = computeDefaultSessionDir(cwd, reader) + `/2026-12-05T00-00-00-001Z_${X}.jsonl`;
			const body = (id: string) =>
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
			await first.writeText(file, body(X));
			await first.drain();
			expect((await resolveResumableSession(X, cwd, undefined, reader, { exactId: true }))?.session.id).toBe(X);
			const before = reader.statSync(file);
			await second.writeText(file, body(Y));
			await second.drain();
			// Pin the rewritten row back to the first write's mtime so the equal-size same-mtime cache guard runs on every backend.
			await setMtime(file, before.mtimeMs);
			const found = await resolveResumableSession(X, cwd, undefined, reader, { exactId: true });
			const after = reader.statSync(file);
			const actual = await second.readText(file);
			expect({ size: after.size, mtimeMs: after.mtimeMs }).toEqual({
				size: before.size,
				mtimeMs: before.mtimeMs,
			});
			console.log(
				"CACHED_HEADER",
				JSON.stringify({
					kind: c.kind,
					before,
					after,
					found: found?.session.id,
					actual,
					rows: (await reader.findPathsById?.(Y))?.map(r => r.path),
				}),
			);
			expect(JSON.parse(actual.split("\n")[0]).id).toBe(Y);
			expect(found).toBeUndefined();
		},
	);
}
