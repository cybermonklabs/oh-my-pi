import { RedisClient, SQL } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createInterface } from "node:readline";
import { type MySqlTestIsolation, mysqlTestClient } from "../helpers/sql-session-storage";
const cfg: { url: string; table: string; redis: boolean; isolation?: MySqlTestIsolation } = JSON.parse(
	process.argv[2] ?? "",
);
const client = cfg.redis ? new RedisClient(cfg.url) : new SQL(cfg.url);
const store = cfg.redis
	? await RedisSessionStorage.create({ client: client as RedisClient, prefix: cfg.table })
	: await SqlSessionStorage.create({
			// This process is its case's third store: it runs at the case's level, as the stores in the case do.
			client: mysqlTestClient(client as SQL, cfg.isolation),
			table: cfg.table,
			claims: false,
			createTable: false,
		});
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
	const c = JSON.parse(line);
	let error: string | undefined;
	try {
		await store.refresh();
		if (c.op === "write") await store.writeText(c.path, c.body);
		if (c.op === "stream") await store.writeLinesAtomic(c.path, [c.body]);
		if (c.op === "append") {
			const w = store.openWriter(c.path);
			try {
				await w.append(c.body.slice(0, 17));
				await w.append(c.body.slice(17));
			} finally {
				await w.close();
			}
		}
		if (c.op === "move") await store.rename(c.path, c.dst);
		if (c.op === "unlink") await store.unlink(c.path);
		if (c.op === "directory") await store.deleteSessionWithArtifacts(c.path);
	} catch (e) {
		error = String(e);
	}
	await store.drain().catch(() => {});
	console.log(JSON.stringify({ error }));
}
if (cfg.redis) (client as RedisClient).close();
else await (client as SQL).end();
