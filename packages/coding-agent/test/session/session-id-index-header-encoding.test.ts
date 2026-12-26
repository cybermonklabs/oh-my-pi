import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";
for (const c of [
	{ kind: "sqlite" as const, url: "sqlite" },
	{ kind: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis" as const, url: process.env.OMP_TEST_REDIS_URL },
]) {
	it.skipIf(!c.url)(`the row names the encoded stored header, not its pre-UTF8 input: ${c.kind}`, async () => {
		const db = c.kind === "redis" ? undefined : await openLeaseDb(c.kind, c.url!);
		const client = c.kind === "redis" ? new RedisClient(c.url!) : undefined;
		const prefix = `session-id-index-header-encoding:${crypto.randomUUID()}:`;
		if (client) await RedisSessionStorage.enablePathIndex({ client, prefix });
		const storage = db
			? await db.open({ claims: false })
			: await RedisSessionStorage.create({ client: client!, prefix });
		try {
			const body = '{"type":"session","id":"' + String.fromCharCode(0xd800) + '"}\n';
			const results: { way: string; actual: string; id: string | undefined; rows: string[]; found: boolean }[] = [];
			for (const way of ["full", "staged", "append"]) {
				const file = "/sessions/project/" + way + ".jsonl";
				if (way === "full") await storage.writeText(file, body);
				if (way === "staged") await storage.writeLinesAtomic(file, [body]);
				if (way === "append") {
					// Changed: a store loads no path when it opens, and openWriter is synchronous, so the
					// path is loaded by its key first (on SQL the store this file opens loads its paths; Redis does not).
					await storage.load?.({ paths: [file] });
					const w = storage.openWriter(file);
					try {
						await w.append(body.slice(0, -1));
						await w.append("\n");
					} finally {
						await w.close();
					}
				}
				await storage.drain();
				const actual = await storage.readText(file);
				const id = storedSessionId(actual);
				const rows = (await storage.findPathsById!(id!))?.map(r => r.path) ?? [];
				results.push({ way, actual, id, rows, found: rows.includes(file) });
			}
			console.log("ENCODED_HEADER", c.kind, JSON.stringify(results));
			expect(results.every(r => r.found)).toBe(true);
		} finally {
			if (db) await db[Symbol.asyncDispose]();
			if (client) {
				const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await client.send("DEL", keys);
				client.close();
			}
		}
	});
}
