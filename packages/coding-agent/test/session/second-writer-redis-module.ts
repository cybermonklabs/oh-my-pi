/**
 * The custom storage provider (`OMP_SESSION_STORAGE=module`) the second-writer tests run the CLI on Redis with:
 * a `RedisSessionStorage` on `SECOND_WRITER_REDIS_URL` under `SECOND_WRITER_REDIS_PREFIX`, as an operator's module
 * builds it. Redis storage takes no claim of its own, so the module adds none.
 */
import { RedisClient } from "bun";
import { RedisSessionStorage } from "../../src/session/redis-session-storage";

export default async function (host: { env: NodeJS.ProcessEnv }) {
	const url = host.env.SECOND_WRITER_REDIS_URL;
	const prefix = host.env.SECOND_WRITER_REDIS_PREFIX;
	if (!url || !prefix) throw new Error("SECOND_WRITER_REDIS_URL and SECOND_WRITER_REDIS_PREFIX must be set");
	return await RedisSessionStorage.create({ client: new RedisClient(url), prefix });
}
