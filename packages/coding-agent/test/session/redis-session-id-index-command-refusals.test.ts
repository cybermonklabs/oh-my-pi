import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { storedSessionId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
const url = process.env.OMP_TEST_REDIS_URL;
const ids = [
	"01a1f800-1111-7000-8000-0000000000a1",
	"02b2e900-2222-7000-8000-0000000000b2",
	"03c3f000-3333-7000-8000-0000000000c3",
];
const paths = [
	"/sessions/project/current.jsonl",
	"/sessions/other/current.jsonl",
	"/sessions/project/current/Sub.jsonl",
];
const header = (id: string) => JSON.stringify({ type: "session", id }) + "\n";
it.skipIf(!url)(
	"repeated refused writes, moves and deletes never lose a surviving header's candidate",
	async () => {
		const admin = new RedisClient(url!);
		const commands = ["set", "append", "rename", "hset", "hdel", "zadd", "zrem", "del", "persist"];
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
					const prefix = `redis-session-id-index-chain:${crypto.randomUUID()}:`;
					const user = `idxrefusals_${crypto.randomUUID().replaceAll("-", "")}`;
					const secret = crypto.randomUUID();
					const seed = await RedisSessionStorage.create({ client: admin, prefix });
					await seed.writeText(paths[0], header(ids[0]));
					await seed.writeText(paths[1], header(ids[1]));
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
								body = header(ids[rand(ids.length)]);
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
							for (const key of (await admin.send("KEYS", [prefix + "file:*"])) as string[]) {
								const file = key.slice((prefix + "file:").length);
								const id = storedSessionId((await admin.get(key)) ?? "");
								if (!id) continue;
								const whole = (await unrestricted.findPathsById(id))?.map(r => r.path) ?? [];
								const part = (await unrestricted.findPathsByIdPrefix(id.slice(0, 8)))?.map(r => r.path) ?? [];
								if (!whole.includes(file) || !part.includes(file))
									failures.push({ deny1, deny2, n, op, file, id, whole, part });
							}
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
