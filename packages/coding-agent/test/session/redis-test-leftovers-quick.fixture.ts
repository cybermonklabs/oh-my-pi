import { RedisClient } from "bun";
import { expect, it } from "bun:test";

// The other run of the `hold` mode of redis-test-leftovers-foreign.fixture.ts: writes `ready` under
// OMP_TEST_LEFTOVER_PREFIX, waits until the holding run writes `hold`, removes `ready` and ends while `hold` is live.
it("ends while another run holds a key", async () => {
	const prefix = process.env.OMP_TEST_LEFTOVER_PREFIX!;
	const client = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
	try {
		await client.set(`${prefix}ready`, "1");
		let seen = false;
		for (let i = 0; i < 300 && !(seen = Boolean(await client.exists(`${prefix}hold`))); i++) await Bun.sleep(100);
		await client.send("DEL", [`${prefix}ready`]);
		expect(seen).toBe(true);
	} finally {
		client.close();
	}
}, 60_000);
