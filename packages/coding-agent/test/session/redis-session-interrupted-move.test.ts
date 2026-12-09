import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";

const endpoint = process.env.OMP_TEST_REDIS_URL;
const oldId = "01a1f600-0000-7000-8000-000000000001";
const storedId = "02b2f600-0000-7000-8000-000000000002";
const header = (id: string) => `${JSON.stringify({ type: "session", version: 3, id })}\n`;

it.skipIf(!endpoint)(
	"a move reads the stored header rather than a stale interrupted-publication id hint",
	async () => {
		const admin = new RedisClient(endpoint!);
		const prefix = `omp-test:interrupted-move:${crypto.randomUUID()}:`;
		const src = "/sessions/interrupted/source.jsonl";
		const dst = "/sessions/interrupted/destination.jsonl";
		const neighbor = "/sessions/interrupted/neighbor.jsonl";
		const bytes = header(storedId);
		try {
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const seed = await RedisSessionStorage.create({ client: admin, prefix });
			await seed.writeText(src, header(oldId));
			await seed.writeText(neighbor, header(storedId));
			// Deliberate fixture corruption: emulate bytes published before their id hint.
			// This is not supported concurrent older-writer use of an enabled prefix.
			await admin.set(`${prefix}file:${src}`, bytes);
			const before = {
				bytes: await admin.get(`${prefix}file:${src}`),
				hint: await admin.send("HGET", [`${prefix}ids`, src]),
			};
			expect(before).toEqual({ bytes, hint: oldId });
			const storage = await RedisSessionStorage.create({ client: admin, prefix });
			await storage.rename(src, dst);
			const reader = await RedisSessionStorage.create({ client: admin, prefix });
			const after = {
				source: await admin.get(`${prefix}file:${src}`),
				bytes: await admin.get(`${prefix}file:${dst}`),
				hint: await admin.send("HGET", [`${prefix}ids`, dst]),
				whole: (await reader.findPathsById(storedId))?.map(row => row.path).toSorted(),
				prefix: (await reader.findPathsByIdPrefix(storedId.slice(0, 8)))?.map(row => row.path).toSorted(),
				old: (await reader.findPathsById(oldId))?.map(row => row.path),
			};
			console.log("REDIS_INTERRUPTED_MOVE", JSON.stringify({ before, after }));
			expect(after).toEqual({
				source: null,
				bytes,
				hint: storedId,
				whole: [dst, neighbor].toSorted(),
				prefix: [dst, neighbor].toSorted(),
				old: [],
			});
		} finally {
			await cleanupRedisPrefix(admin, prefix);
		}
	},
	60_000,
);
