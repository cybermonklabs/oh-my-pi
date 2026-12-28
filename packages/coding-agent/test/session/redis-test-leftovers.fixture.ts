import { RedisClient } from "bun";
import { expect, it, spyOn } from "bun:test";
import { RedisBytes, registerRedisTestPrefix } from "../../../../scripts/test-redis-leftovers";
import { redisTestPrefix } from "../helpers/redis-session-fixture";

// A `bun test` of its own for redis-test-leftovers.test.ts, that registers a prefix with the leftover check.
// OMP_TEST_LEFTOVER_MODE says what the run does:
// - unset: writes two keys under its prefix and removes one, and the other too unless OMP_TEST_LEFTOVER_LEAK is set.
// - `db1`: leaves a key under its prefix in logical database 1.
// - `glob`: registers the stem OMP_TEST_LEFTOVER_PREFIX + `g*?[x]:`, and leaves a key under the prefix and a key
//   outside it that the prefix's glob, unescaped, matches.
// - `collide`: registers the stem OMP_TEST_LEFTOVER_PREFIX while crypto.randomUUID returns OMP_TEST_LEFTOVER_UUID,
//   and writes nothing.
// - `binary`: leaves two keys under its prefix that differ only in their last byte, 0x80 and 0x81, which are not
//   UTF-8.
// - `registry-hold`: registers the stem OMP_TEST_LEFTOVER_PREFIX, writes the prefix to the key `held` under
//   OMP_TEST_LEFTOVER_SIGNAL, waits until the key `release` is there, removes both and ends.
// - `registry-try`: registers the stem OMP_TEST_LEFTOVER_PREFIX, while crypto.randomUUID returns
//   OMP_TEST_LEFTOVER_UUID when that is set, and prints `REGISTERED <prefix>` or `REFUSED <error>`.
// - `elsewhere`: registers the stem OMP_TEST_LEFTOVER_PREFIX on the server OMP_TEST_LEFTOVER_SERVER names (not the one
//   OMP_TEST_REDIS_URL names) and leaves the key `<prefix>left` there.
const url = process.env.OMP_TEST_REDIS_URL!;
const stem = process.env.OMP_TEST_LEFTOVER_PREFIX!;

/** Registers `stem` while crypto.randomUUID returns OMP_TEST_LEFTOVER_UUID, when that is set. */
async function registerWithUuid(): Promise<string> {
	const uuid = process.env.OMP_TEST_LEFTOVER_UUID as `${string}-${string}-${string}-${string}-${string}` | undefined;
	const random = uuid ? spyOn(crypto, "randomUUID").mockImplementation(() => uuid) : undefined;
	try {
		return await registerRedisTestPrefix(stem);
	} finally {
		random?.mockRestore();
	}
}

it(`writes keys under a registered prefix (mode ${process.env.OMP_TEST_LEFTOVER_MODE ?? "two keys"})`, async () => {
	const client = new RedisClient(url);
	try {
		switch (process.env.OMP_TEST_LEFTOVER_MODE) {
			case undefined: {
				const prefix = await redisTestPrefix("leftover-fixture");
				console.log(`PREFIX ${prefix}`);
				await client.set(`${prefix}removed`, "1");
				await client.set(`${prefix}left`, "1");
				await client.send("DEL", [`${prefix}removed`]);
				if (!process.env.OMP_TEST_LEFTOVER_LEAK) await client.send("DEL", [`${prefix}left`]);
				break;
			}
			case "db1": {
				const prefix = await redisTestPrefix("leftover-fixture");
				console.log(`PREFIX ${prefix}`);
				await client.send("SELECT", ["1"]);
				await client.set(`${prefix}db1`, "1");
				break;
			}
			case "elsewhere": {
				const server = process.env.OMP_TEST_LEFTOVER_SERVER!;
				const prefix = await registerRedisTestPrefix(stem, server);
				console.log(`PREFIX ${prefix}`);
				const other = new RedisClient(server);
				try {
					await other.set(`${prefix}left`, "1");
				} finally {
					other.close();
				}
				break;
			}
			case "glob": {
				const prefix = await registerRedisTestPrefix(`${stem}g*?[x]:`);
				const near = `${stem}gAAx:${prefix.slice(`${stem}g*?[x]:`.length)}near`;
				console.log(`PREFIX ${prefix}`);
				console.log(`NEAR ${near}`);
				await client.set(`${prefix}own`, "1");
				await client.set(near, "1");
				break;
			}
			case "collide":
				console.log(`PREFIX ${await registerWithUuid()}`);
				break;
			case "binary": {
				const prefix = await redisTestPrefix("leftover-fixture");
				console.log(`PREFIX ${prefix}`);
				const bytes = await RedisBytes.connect(url);
				try {
					for (const last of [0x80, 0x81])
						await bytes.call("SET", Buffer.concat([Buffer.from(`${prefix}bin:`), Buffer.from([last])]), "1");
				} finally {
					bytes.close();
				}
				break;
			}
			case "registry-hold": {
				const signal = process.env.OMP_TEST_LEFTOVER_SIGNAL!;
				await client.set(`${signal}held`, await registerRedisTestPrefix(stem));
				// The parent test is another process: its key in the server is the only signal it gives.
				let released = false;
				for (let i = 0; i < 600 && !(released = Boolean(await client.exists(`${signal}release`))); i++)
					await Bun.sleep(100);
				await client.send("DEL", [`${signal}held`, `${signal}release`]);
				expect(released).toBe(true);
				break;
			}
			case "registry-try":
				try {
					console.log(`REGISTERED ${await registerWithUuid()}`);
				} catch (error) {
					console.log(`REFUSED ${error instanceof Error ? error.message : String(error)}`);
				}
				break;
			default:
				throw new Error(`unknown OMP_TEST_LEFTOVER_MODE ${process.env.OMP_TEST_LEFTOVER_MODE}`);
		}
	} finally {
		client.close();
	}
	expect(true).toBe(true);
}, 90_000);
