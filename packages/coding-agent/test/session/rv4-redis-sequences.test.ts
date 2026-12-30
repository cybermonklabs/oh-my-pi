import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
const url = process.env.OMP_TEST_REDIS_URL;
/** Three session bodies, each of another length, so a size row names the bytes it was written for. */
const bodies = ["a", "b", "c"].map((id, n) => `${JSON.stringify({ type: "session", id, note: "x".repeat(n) })}\n`);
const paths = [
	"/sessions/project/current.jsonl",
	"/sessions/other/current.jsonl",
	"/sessions/project/current/Sub.jsonl",
];
it.skipIf(!url)(
	"repeated refused writes, moves and deletes keep the path set and the size hash equal to the stored files",
	async () => {
		const admin = new RedisClient(url!);
		const commands = ["set", "append", "rename", "hset", "hdel", "zadd", "zrem", "del"];
		const failures: unknown[] = [];
		let steps = 0;
		let refusals = 0;
		let state = 74231;
		const rand = (n: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state % n;
		};
		try {
			for (const deny1 of commands)
				for (const deny2 of commands) {
					const prefix = `rv4-chain:${crypto.randomUUID()}:`;
					const user = `rv4_${crypto.randomUUID().replaceAll("-", "")}`;
					const secret = crypto.randomUUID();
					const seed = await RedisSessionStorage.create({ client: admin, prefix });
					await seed.writeText(paths[0], bodies[0]);
					await seed.writeText(paths[1], bodies[1]);
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					await admin.send("ACL", ["SETUSER", user, "on", ">" + secret, "~*", "+@all", "-" + deny1]);
					const limitedUrl = new URL(url!);
					limitedUrl.username = user;
					limitedUrl.password = secret;
					const client = new RedisClient(limitedUrl.toString());
					try {
						const limited = await RedisSessionStorage.create({ client, prefix });
						const unrestricted = await RedisSessionStorage.create({ client: admin, prefix });
						for (let n = 0; n < 15; n++) {
							if (n === 5) await admin.send("ACL", ["SETUSER", user, "+@all", "-" + deny2]);
							const store = n < 10 ? limited : unrestricted;
							await store.refresh();
							const path = paths[rand(paths.length)],
								dst = paths[rand(paths.length)],
								body = bodies[rand(bodies.length)];
							const op = rand(7);
							try {
								if (op === 0) await store.writeText(path, body);
								if (op === 1) await store.writeLinesAtomic(path, [body]);
								if (op === 2) await store.rename(path, dst);
								if (op === 3) await store.unlink(path);
								if (op === 4) await store.deleteSessionWithArtifacts(path);
								if (op === 5) {
									const w = store.openWriter(path);
									try {
										await w.append(body);
									} finally {
										await w.close();
									}
								}
								if (op === 6) await store.writeText(path, "");
							} catch {
								refusals++;
							}
							await store.drain().catch(() => {});
							steps++;
							const stored: Record<string, string> = {};
							for (const key of (await admin.send("KEYS", [`${prefix}file:*`])) as string[]) {
								stored[key.slice(`${prefix}file:`.length)] = String(await admin.strlen(key));
							}
							const indexed = (await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
							const sizes = { ...(await admin.hgetall(`${prefix}sizes`)) };
							if (!Bun.deepEquals(sizes, stored) || !Bun.deepEquals(indexed, Object.keys(stored).sort()))
								failures.push({ deny1, deny2, n, op, stored, indexed, sizes });
						}
					} finally {
						client.close();
						await admin.send("ACL", ["DELUSER", user]);
						const keys = (await admin.send("KEYS", [prefix + "*"])) as string[];
						if (keys.length) await admin.send("DEL", keys);
					}
				}
			console.log("REFUSAL_CHAINS", JSON.stringify({ steps, refusals, failures }));
			expect(failures).toEqual([]);
		} finally {
			admin.close();
		}
	},
	180_000,
);
