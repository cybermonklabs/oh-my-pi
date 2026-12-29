import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const P = "/sessions/review/current.jsonl";
const header = (id: string, extra = {}) =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd: "/review", ...extra })}\n`;
const title = serializeTitleSlot({ title: "Review", source: "user", updatedAt: "2026-12-05T00:00:00.000Z" });
const backends = [
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ name: "redis", url: process.env.OMP_TEST_REDIS_URL },
];
async function open(name: string, url: string) {
	if (name !== "redis") {
		const db = await openLeaseDb(name as SqlSessionStorageAdapter, url);
		const storage = await db.open({ claims: false });
		return {
			storage,
			another: () => db.open({ claims: false }),
			rows: async () =>
				(await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path`)).map(r => [
					String(r.path),
					String(r.session_id),
				]),
			async [Symbol.asyncDispose]() {
				await db[Symbol.asyncDispose]();
			},
		};
	}
	const client = new RedisClient(url);
	const prefix = `review-sol:${crypto.randomUUID()}:`;
	await RedisSessionStorage.enablePathIndex({ client, prefix });
	const storage = await RedisSessionStorage.create({ client, prefix });
	// Stores open without loading paths; these cases open writers on P synchronously.
	await storage.refresh({ paths: [P] });
	return {
		storage,
		another: async () => {
			const other = await RedisSessionStorage.create({ client, prefix });
			await other.refresh({ paths: [P] });
			return other;
		},
		rows: async () => Object.entries(await client.hgetall(`${prefix}ids`)).sort(),
		async [Symbol.asyncDispose]() {
			await storage.drain().catch(() => {});
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length) await client.send("DEL", keys);
			client.close();
		},
	};
}
let cleanup: AsyncDisposableStack;
beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	const dir = cleanup.adopt(TempDir.createSync("@id-review-"), dir => dir.removeSync());
	useAgentDir(cleanup, dir.path());
});
afterEach(async () => {
	await cleanup.disposeAsync();
});

for (const b of backends)
	describe(b.name, () => {
		it.skipIf(!b.url)("separate title-slot and header appends keep the header's row", async () => {
			await using h = await open(b.name, b.url!);
			const writer = h.storage.openWriter(P);
			await writer.append(title);
			await writer.append(header(A));
			await writer.close();
			const text = await h.storage.readText(P);
			expect(text).toBe(title + header(A));
			console.log("TITLE_APPEND", b.name, JSON.stringify(await h.rows()));
			expect(await h.rows()).toEqual([[P, A]]);
		});
		it.skipIf(!b.url)("a stored 256-character header id has no id row", async () => {
			await using h = await open(b.name, b.url!);
			await h.storage.writeText(P, header(A));
			const id = "a".repeat(256);
			await h.storage.writeText(P, header(id));
			expect(JSON.parse((await h.storage.readText(P)).split("\n")[0]).id).toBe(id);
			console.log("LONG_ID", b.name, JSON.stringify(await h.rows()));
			// Id rows cap ids at 255 characters; the rewrite removes the preceding shorter id's row.
			expect(await h.rows()).toEqual([]);
		});
		it.skipIf(!b.url)("a valid header past the id parser's byte limit has no row", async () => {
			await using h = await open(b.name, b.url!);
			const body = header(A, { metadata: "x".repeat(65536) });
			await h.storage.writeText(P, body);
			expect(JSON.parse((await h.storage.readText(P)).split("\n")[0]).id).toBe(A);
			console.log("LONG_HEADER", b.name, JSON.stringify(await h.rows()));
			// Changed: the header line counts only when it ends within the file's first 64 KiB, the store's window on every
			// path, so a header line longer than that gives no row.
			expect(await h.rows()).toEqual([]);
		});
		it.skipIf(!b.url)("a batch landing at zero after a peer truncate uses the new header", async () => {
			await using h = await open(b.name, b.url!);
			await h.storage.writeText(P, header(A));
			const peer = await h.another();
			const trunc = h.storage.openWriter(P, { flags: "w" });
			await trunc.close();
			if (b.name === "redis") {
				// Redis refuses an append whose stated size another writer made stale, storing nothing: the peer's
				// batch lands at zero once it reads the path again.
				const stale = peer.openWriter(P);
				const refused = await stale.append(header(B)).then(
					() => undefined,
					(err: unknown) => err,
				);
				await stale.close().catch(() => undefined);
				await peer.drain().catch(() => undefined);
				expect(refused).toBeInstanceOf(SessionWriteConflictError);
				expect(await h.rows()).toEqual([]);
				await peer.refresh?.({ paths: [P] });
			}
			const writer = peer.openWriter(P);
			await Promise.all([writer.append(header(B)), writer.append('{"type":"note"}\n')]);
			await writer.close();
			expect(await h.rows()).toEqual([[P, B]]);
		});
		it.skipIf(!b.url)("two stores rewriting one path leave the final header's row", async () => {
			await using h = await open(b.name, b.url!);
			const peer = await h.another();
			for (let i = 0; i < 10; i++) {
				await Promise.all([h.storage.writeText(P, header(A)), peer.writeText(P, header(B))]);
				const id = JSON.parse((await h.storage.readText(P)).split("\n")[0]).id;
				expect(await h.rows()).toEqual([[P, id]]);
			}
		});
		it.skipIf(!b.url)("replacing a second path of the same id keeps whole-id and prefix lookups", async () => {
			await using h = await open(b.name, b.url!);
			const dst = P + ".bak";
			await h.storage.writeText(P, header(A));
			await h.storage.writeText(dst, header(A));
			await h.storage.rename(P, dst);
			expect(await h.rows()).toEqual([[dst, A]]);
			expect((await h.storage.findPathsById(A))?.map(r => r.path)).toEqual([dst]);
			expect((await h.storage.findPathsByIdPrefix("01a1"))?.map(r => r.path)).toEqual([dst]);
		});
	});

describe("redis script failures", () => {
	it.skipIf(!process.env.OMP_TEST_REDIS_URL)(
		"failed first append cannot leave header bytes without their row",
		async () => {
			const client = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
			const prefix = `review-sol:${crypto.randomUUID()}:`;
			await RedisSessionStorage.enablePathIndex({ client, prefix });
			const storage = await RedisSessionStorage.create({ client, prefix });
			// Load the writer's path before deliberately breaking the metadata key.
			await storage.refresh({ paths: [P] });
			try {
				await client.set(prefix + "meta", "wrong type");
				const writer = storage.openWriter(P);
				await expect(writer.append(header(A))).rejects.toThrow(/WRONGTYPE/);
				await writer.close().catch(() => {});
				await storage.drain().catch(() => {});
				const body = await client.get(prefix + "file:" + P);
				const row = await client.hget(prefix + "ids", P);
				console.log("REDIS_FAILED_APPEND", JSON.stringify({ body, row }));
				expect(row).toBe(body ? A : null);
			} finally {
				const keys = (await client.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await client.send("DEL", keys);
				client.close();
			}
		},
	);
	it.skipIf(!process.env.OMP_TEST_REDIS_URL)(
		"a denied index-set write cannot leave a half-published id row",
		async () => {
			const admin = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
			const prefix = `review-sol:${crypto.randomUUID()}:`;
			const user = `review_sol_${crypto.randomUUID().replaceAll("-", "")}`;
			let client: RedisClient | undefined;
			try {
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				// Changed: a generated password in place of a literal one, which the push's leak check refuses.
				const secret = crypto.randomUUID();
				await admin.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", "-zadd"]);
				const url = new URL(process.env.OMP_TEST_REDIS_URL!);
				url.username = user;
				url.password = secret;
				client = new RedisClient(url.toString());
				const storage = await RedisSessionStorage.create({ client, prefix });
				await expect(storage.writeText(P, header(A))).rejects.toThrow();
				await storage.drain().catch(() => {});
				const body = await admin.get(prefix + "file:" + P);
				const row = await admin.hget(prefix + "ids", P);
				const byId = await storage.findPathsById(A);
				console.log("REDIS_DENIED_ID_INDEX_WRITE", JSON.stringify({ body, row, byId }));
				expect(byId?.map(r => r.path)).toEqual(body ? [P] : []);
			} finally {
				client?.close();
				await admin.send("ACL", ["DELUSER", user]);
				const keys = (await admin.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await admin.send("DEL", keys);
				admin.close();
			}
		},
	);
	it.skipIf(!process.env.OMP_TEST_REDIS_URL)(
		"a denied metadata delete cannot leave an id row after the body is deleted",
		async () => {
			const admin = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
			const prefix = `review-sol:${crypto.randomUUID()}:`;
			const user = `review_sol_${crypto.randomUUID().replaceAll("-", "")}`;
			let client: RedisClient | undefined;
			try {
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				await (await RedisSessionStorage.create({ client: admin, prefix })).writeText(P, header(A));
				const secret = crypto.randomUUID();
				await admin.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", "-hdel"]);
				const url = new URL(process.env.OMP_TEST_REDIS_URL!);
				url.username = user;
				url.password = secret;
				client = new RedisClient(url.toString());
				const storage = await RedisSessionStorage.create({ client, prefix });
				await expect(storage.unlink(P)).rejects.toThrow();
				const body = await admin.get(prefix + "file:" + P);
				const row = await admin.hget(prefix + "ids", P);
				console.log("REDIS_DENIED_HDEL", JSON.stringify({ body, row }));
				const major = Number(/redis_version:(\d+)/.exec(String(await admin.send("INFO", ["server"])))?.[1]);
				// Redis 6 has no redis.acl_check_cmd, so a refused script may leave an extra id row, never a stored file without its row.
				if (major < 7) {
					if (body) expect(row).toBe(A);
					else expect((await storage.findPathsById(A))?.map(r => r.path)).toEqual([]);
				} else expect(row).toBe(body ? A : null);
			} finally {
				client?.close();
				await admin.send("ACL", ["DELUSER", user]);
				const keys = (await admin.send("KEYS", [prefix + "*"])) as string[];
				if (keys.length) await admin.send("DEL", keys);
				admin.close();
			}
		},
	);
});
