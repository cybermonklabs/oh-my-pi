import { RedisClient } from "bun";
import { registerRedisTestPrefix } from "../../../../scripts/test-redis-leftovers";

/** Redis's dispatch-time key refusal: no command in the script ran. */
export const REDIS_KEY_REFUSAL =
	/^NOPERM (No permissions to access a key|this user has no permissions to access one of the keys used as arguments)$/;

/** The key patterns a session writer without the derived index can access. */
export function redisBaseKeyRules(prefix: string): string[] {
	return [`~${prefix}file:*`, `~${prefix}staging:*`, `~${prefix}meta`, `~${prefix}title`, `~${prefix}generation`];
}

/**
 * A key prefix of this test run's own, `omp-test:<label>:<uuid>:`, registered with the Redis leftover
 * check (`scripts/test-redis-leftovers.ts`) on the server OMP_TEST_REDIS_URL names: keys that remain
 * under it when the run ends fail the run and are deleted.
 */
export function redisTestPrefix(label: string): Promise<string> {
	return registerRedisTestPrefix(`omp-test:${label}:`);
}

/** Remove only this fixture's disposable prefix, and close the client even if removal fails. */
export async function cleanupRedisPrefix(client: RedisClient, prefix: string): Promise<void> {
	try {
		const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
		if (keys.length > 0) await client.send("DEL", keys);
	} finally {
		client.close();
	}
}

export interface RedisStoredKey {
	key: string;
	type: string;
	value: unknown;
}

/** Snapshot a quiescent fixture prefix, retaining Redis's bytes and sorted-set scores. */
export async function redisKeyState(client: RedisClient, prefix: string): Promise<RedisStoredKey[]> {
	const keys = ((await client.send("KEYS", [`${prefix}*`])) as string[]).sort();
	return Promise.all(
		keys.map(async key => {
			const type = String(await client.send("TYPE", [key]));
			let value: unknown;
			if (type === "string") value = await client.get(key);
			else if (type === "hash") value = Object.entries(await client.hgetall(key)).sort();
			else if (type === "set") value = ((await client.send("SMEMBERS", [key])) as string[]).sort();
			else if (type === "zset") value = await client.send("ZRANGE", [key, "0", "-1", "WITHSCORES"]);
			else throw new Error(`Unexpected fixture key type ${type}`);
			return { key, type, value };
		}),
	);
}

/** Server-wide counters: callers use a disposable server with no unrelated traffic when asserting deltas. */
export async function redisCommandStats(client: RedisClient): Promise<Record<string, number>> {
	const text = String(await client.send("INFO", ["commandstats"]));
	const counts: Record<string, number> = {};
	for (const match of text.matchAll(/^cmdstat_([^:]+):calls=(\d+)/gm)) counts[match[1]] = Number(match[2]);
	return counts;
}

/** A disposable Redis user, preserving the caller's exact ordered ACL rules. */
export async function createRedisUserClient(
	admin: RedisClient,
	rules: readonly string[],
	endpoint: string = process.env.OMP_TEST_REDIS_URL ?? "",
) {
	const user = `omp_test_${crypto.randomUUID().replaceAll("-", "")}`;
	const password = crypto.randomUUID();
	await admin.send("ACL", ["SETUSER", user, "reset", "on", `>${password}`, ...rules]);
	try {
		const address = new URL(endpoint);
		address.username = user;
		address.password = password;
		const client = new RedisClient(address.href);
		return {
			user,
			url: address.href,
			client,
			async drop(): Promise<void> {
				client.close();
				await admin.send("ACL", ["DELUSER", user]);
			},
		};
	} catch (error) {
		await admin.send("ACL", ["DELUSER", user]);
		throw error;
	}
}
