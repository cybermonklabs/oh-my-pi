import { RedisClient } from "bun";
import {
	mysqlIsolationReads,
	mysqlTestClient,
	type MySqlTestIsolation,
	openTestStoreClient,
} from "../helpers/sql-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createInterface } from "node:readline";
const cfg: { url: string; table: string; redis: boolean; isolation?: MySqlTestIsolation } = JSON.parse(process.argv[2]);
const client = cfg.redis ? new RedisClient(cfg.url) : mysqlTestClient(openTestStoreClient(cfg.url), cfg.isolation);
const store = cfg.redis
	? await RedisSessionStorage.create({ client: client as RedisClient, prefix: cfg.table })
	: await SqlSessionStorage.create({
			client: client as SqlSessionStorageClient,
			table: cfg.table,
			claims: false,
			createTable: false,
		});
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
	const c = JSON.parse(line);
	let error: string | undefined;
	let reads: string[] | undefined;
	try {
		if (c.op === "isolation") reads = await mysqlIsolationReads(client as SqlSessionStorageClient, cfg.table);
		else await store.refresh();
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
	console.log(JSON.stringify({ error, reads }));
}
if (cfg.redis) (client as RedisClient).close();
else await (client as SqlSessionStorageClient).end?.();
