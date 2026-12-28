import { RedisClient } from "bun";
import { expect, it } from "bun:test";
import { RedisBytes, type RedisReply } from "../../../../scripts/test-redis-leftovers";

// A `bun test` of its own for redis-test-leftovers.test.ts. It registers no prefix, so every key it leaves is one
// the leftover check did not see registered. OMP_TEST_LEFTOVER_PREFIX is the parent test's prefix;
// OMP_TEST_LEFTOVER_MODE says what the run does:
// - `stray`: leaves the key `stray`.
// - `acl-user`: leaves the disabled ACL user OMP_TEST_LEFTOVER_USER.
// - `hold`: once the other run (redis-test-leftovers-quick.fixture.ts) is in its test, writes `hold`; when that run
//   removes `ready` as its test ends, waits 3 s for its after-run hooks, reads `hold` back and removes it.
// - `wait-writer`: writes `child-ready`, waits until another client writes `writer-done`, and removes `child-ready`.
// - `churn-once`, `churn-always`: from then on, once the first page of a SCAN of every key returns and before the
//   next page is asked for, another client writes a key: in `churn-once` once, the key OMP_TEST_LEFTOVER_CHURN_KEY
//   that the parent test found on that page and removed, so that it lands where the scan has been; in
//   `churn-always` on every such page, a new key under the parent's prefix. Only the leftover check scans then.
// - `binary`: leaves the key OMP_TEST_LEFTOVER_PREFIX + `bin:` + the byte 0x81, which is not UTF-8.
// - `none`: does not touch the server.
const mode = process.env.OMP_TEST_LEFTOVER_MODE;
const url = process.env.OMP_TEST_REDIS_URL!;
const prefix = process.env.OMP_TEST_LEFTOVER_PREFIX!;

async function until(client: RedisClient, key: string): Promise<boolean> {
	for (let i = 0; i < 300; i++) {
		if (await client.exists(key)) return true;
		await Bun.sleep(100);
	}
	return false;
}

function writeDuringScans(): void {
	const call = RedisBytes.prototype.call;
	let writes = 0;
	RedisBytes.prototype.call = async function (...args: Array<string | Uint8Array>): Promise<RedisReply> {
		const reply = await call.apply(this, args);
		const [command, cursor, , match] = args.map(arg => (typeof arg === "string" ? arg : Buffer.from(arg).toString()));
		const next = Array.isArray(reply) && reply[0] instanceof Uint8Array ? Buffer.from(reply[0]).toString() : "0";
		const goesOn = command === "SCAN" && cursor === "0" && match === "*" && next !== "0";
		if (goesOn && (mode === "churn-always" || writes === 0)) {
			const key = mode === "churn-once" ? process.env.OMP_TEST_LEFTOVER_CHURN_KEY! : `${prefix}churn:${writes}`;
			writes++;
			const writer = new RedisClient(url);
			try {
				await writer.set(key, "during-scan");
			} finally {
				writer.close();
			}
			console.log(`CHURN wrote ${key}`);
		}
		return reply;
	};
}

it(`runs mode ${mode}`, async () => {
	const client = new RedisClient(url);
	try {
		switch (mode) {
			case "stray":
				await client.set(`${prefix}stray`, "1");
				break;
			case "acl-user":
				await client.send("ACL", ["SETUSER", process.env.OMP_TEST_LEFTOVER_USER!, "off"]);
				break;
			case "hold": {
				expect(await until(client, `${prefix}ready`)).toBe(true);
				await client.set(`${prefix}hold`, "1");
				for (let i = 0; i < 300 && (await client.exists(`${prefix}ready`)); i++) await Bun.sleep(100);
				// The other run's leftover check runs after its test ends, in another process or worker, and signals
				// nothing a fake clock could stand in for; 3 s is ample for one SCAN of a test server.
				await Bun.sleep(3000);
				const value = await client.get(`${prefix}hold`);
				console.log(`HOLD_READ ${value}`);
				await client.send("DEL", [`${prefix}hold`]);
				expect(value).toBe("1");
				break;
			}
			case "wait-writer":
				await client.set(`${prefix}child-ready`, "1");
				expect(await until(client, `${prefix}writer-done`)).toBe(true);
				await client.send("DEL", [`${prefix}child-ready`]);
				break;
			case "churn-once":
			case "churn-always":
				writeDuringScans();
				break;
			case "binary": {
				const bytes = await RedisBytes.connect(url);
				try {
					await bytes.call("SET", Buffer.concat([Buffer.from(`${prefix}bin:`), Buffer.from([0x81])]), "second");
				} finally {
					bytes.close();
				}
				break;
			}
			case "none":
				break;
			default:
				throw new Error(`unknown OMP_TEST_LEFTOVER_MODE ${mode}`);
		}
	} finally {
		client.close();
	}
}, 60_000);
