import { expect, test } from "bun:test";
import { RedisClient } from "bun";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const file = "/sessions/role/2026-12-05T00-00-00-001Z_01a1f800-1111-7000-8000-0000000000a1.jsonl";
const initial =
	'{"type":"session","version":3,"id":"01a1f800-1111-7000-8000-0000000000a1","cwd":"/tmp","timestamp":"2026-12-05T00:00:00.000Z"}\n';
const updated = `${initial}{"turn":"written synchronously while the scoped index read was on the wire"}\n`;
const variants = [
	"sqlite",
	...(process.env.OMP_TEST_SQL_POSTGRES_URL ? ["postgres"] : []),
	...(process.env.OMP_TEST_SQL_MYSQL_URL ? ["mysql"] : []),
	...(process.env.OMP_TEST_REDIS_URL ? ["redis"] : []),
];
for (const variant of variants)
	test(`an asynchronous index read keeps the synchronous write it races on ${variant}`, async () => {
		let armed = false;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const gate = async <T>(value: T): Promise<T> => {
			if (armed) {
				armed = false;
				started.resolve();
				await release.promise;
			}
			return value;
		};
		const db =
			variant === "redis"
				? undefined
				: await openLeaseDb(
						variant as "sqlite" | "postgres" | "mysql",
						variant === "postgres"
							? process.env.OMP_TEST_SQL_POSTGRES_URL!
							: variant === "mysql"
								? process.env.OMP_TEST_SQL_MYSQL_URL!
								: "sqlite",
					);
		const redis = variant === "redis" ? new RedisClient(process.env.OMP_TEST_REDIS_URL!) : undefined;
		const prefix = `indexed-session-refresh-race:${crypto.randomUUID()}:`;
		let storage: SessionStorage;
		let writer: SessionStorage;
		if (db) {
			writer = await db.open({ claims: false });
			await writer.writeText(file, initial);
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
				const executor = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						const rows = await connection.unsafe(query, values);
						return query.startsWith("SELECT path, mtime_ms, byte_len FROM ") ? await gate(rows) : rows;
					},
				});
				return {
					options: client.options,
					unsafe: (query, values) => executor(client).unsafe(query, values),
					transaction: callback => client.transaction(connection => callback(executor(connection))),
					...reserveWrapped(client, executor),
				};
			};
			storage = await db.open({ claims: false, wrap });
		} else {
			writer = await RedisSessionStorage.create({ client: redis!, prefix });
			await writer.writeText(file, initial);
			const client: RedisSessionStorageClient = {
				async send(command, args) {
					const value = await redis!.send(command, args);
					return command === "EVAL" && args[0].includes("OMP_SCOPE_ROWS") ? await gate(value) : value;
				},
				get: key => redis!.get(key),
				getrange: (key, start, end) => redis!.getrange(key, start, end),
				async strlen(key) {
					return await gate(await redis!.strlen(key));
				},
				set: (key, value) => redis!.set(key, value),
				append: (key, value) => redis!.append(key, value),
				scan: (cursor, ...args) => redis!.scan(cursor, ...args),
				hgetall: key => redis!.hgetall(key),
			};
			storage = await RedisSessionStorage.create({ client, prefix });
		}
		try {
			await storage.refresh?.({ dirs: ["/sessions/role"] });
			armed = true;
			const loading = storage.refresh?.({ paths: [file] });
			await started.promise;
			storage.writeTextSync(file, updated);
			release.resolve();
			await loading;
			expect(storage.statSync(file).size).toBe(Buffer.byteLength(updated));
			await storage.drain();
			expect(await storage.readText(file)).toBe(updated);
			expect(await writer.readText(file)).toBe(updated);
			console.log("SCOPE_RACE", variant, "preserved");
		} finally {
			release.resolve();
			if (db) await db[Symbol.asyncDispose]();
			if (redis) {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await redis.send("DEL", keys);
				redis.close();
			}
		}
	});
