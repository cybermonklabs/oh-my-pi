import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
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
			const temp = TempDir.createSync("rv4-cached-");
			const old = getAgentDir();
			setAgentDir(temp.join("agent"));
			const db = c.kind === "redis" ? undefined : await openLeaseDb(c.kind, c.url!);
			const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
			const prefix = `rv4-cached:${crypto.randomUUID()}:`;
			const open = () => (db ? db.open({ claims: false }) : RedisSessionStorage.create({ client: client!, prefix }));
			const first = await open(),
				second = await open(),
				reader = await open();
			const now = Date.now;
			const time = now() + 10000;
			const cwd = temp.join("role"),
				file = computeDefaultSessionDir(cwd, reader) + `/2026-12-05T00-00-00-001Z_${X}.jsonl`;
			try {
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
				// Each independent writer allocates a monotonic timestamp only within its own store.
				Date.now = () => time;
				try {
					await first.writeText(file, body(X));
					await first.drain();
				} finally {
					Date.now = now;
				}
				expect((await resolveResumableSession(X, cwd, undefined, reader, { exactId: true }))?.session.id).toBe(X);
				const before = reader.statSync(file);
				Date.now = () => time;
				try {
					await second.writeText(file, body(Y));
					await second.drain();
				} finally {
					Date.now = now;
				}
				const found = await resolveResumableSession(X, cwd, undefined, reader, { exactId: true });
				const after = reader.statSync(file);
				const actual = await second.readText(file);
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
			} finally {
				Date.now = now;
				if (db) await db[Symbol.asyncDispose]();
				if (client) {
					const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
					if (keys.length) await client.send("DEL", keys);
					client.close();
				}
				setAgentDir(old);
				temp.removeSync();
			}
		},
	);
}
