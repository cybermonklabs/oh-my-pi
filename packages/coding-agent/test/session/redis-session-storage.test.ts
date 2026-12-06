import { beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	RedisSessionStorage,
	RedisSessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { RedisClient } from "bun";
import { createFakeRedis, type FakeRedis } from "../helpers/session-dirs-2";

const fileKey = (path: string) => `omp:sessions:file:${path}`;

describe("RedisSessionStorage", () => {
	let redis: FakeRedis;
	let storage: RedisSessionStorage;

	beforeEach(async () => {
		redis = createFakeRedis();
		storage = await RedisSessionStorage.create({ client: redis });
	});

	it("indexes writeText metadata with strictly monotonic mtimes and reads content back", async () => {
		await storage.writeText("/s/a", "line1\nline2\n");
		await storage.writeText("/s/b", "2");
		await storage.writeText("/s/c", "3");

		expect(storage.statSync("/s/a").size).toBe(12);
		expect(await storage.readText("/s/a")).toBe("line1\nline2\n");
		expect(redis.strings.get(fileKey("/s/a"))).toBe("line1\nline2\n");
		const [a, b, c] = ["/s/a", "/s/b", "/s/c"].map(p => storage.statSync(p).mtimeMs);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	});

	it("a failed write script leaves content and metadata untouched; drain() surfaces writer failures", async () => {
		const sessionPath = "/sessions/p/atomic.jsonl";
		await storage.writeText(sessionPath, "old\n");
		const oldMtime = redis.hashes.get("omp:sessions:meta")?.get(sessionPath);
		redis.failNext("send", new Error("EVAL transport failed"));

		await expect(storage.writeTextAtomic(sessionPath, "new\n")).rejects.toThrow("EVAL transport failed");
		expect(redis.strings.get(fileKey(sessionPath))).toBe("old\n");
		expect(redis.hashes.get("omp:sessions:meta")?.get(sessionPath)).toBe(oldMtime);
		expect(storage.statSync(sessionPath).size).toBe(4);

		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		redis.failNext("send", new Error("redis exploded"));
		void writer.append("doomed\n").catch(() => {});
		await expect(storage.drain()).rejects.toThrow("redis exploded");
		expect(writer.getError()?.message).toBe("redis exploded");
	});

	it("create() warms the index with STRLEN (never GET) and refresh() picks up out-of-band writes", async () => {
		redis.strings.set(fileKey("/p/huge.jsonl"), "0123456789");
		redis.hashes.set("omp:sessions:meta", new Map([["/p/huge.jsonl", String(Date.now())]]));
		const warmed = await RedisSessionStorage.create({ client: redis });
		expect(warmed.statSync("/p/huge.jsonl").size).toBe(10);
		expect(redis.calls.some(call => call.method === "get")).toBe(false);
		expect(redis.calls.some(call => call.method === "strlen")).toBe(true);

		redis.strings.set(fileKey("/peer/x.jsonl"), "from peer\n");
		redis.hashes.get("omp:sessions:meta")?.set("/peer/x.jsonl", String(Date.now() + 5_000));
		expect(warmed.existsSync("/peer/x.jsonl")).toBe(false);
		await warmed.refresh();
		expect(await warmed.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const sessionPath = "/sessions/p/titled.jsonl";
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}{}\n`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const expected = { type: "title", title: "New", source: "user", updatedAt: "t2" };
		for (const s of [storage, await RedisSessionStorage.create({ client: redis })]) {
			expect(JSON.parse((await s.readText(sessionPath)).split("\n")[0])).toMatchObject(expected);
			expect(JSON.parse((await s.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject(expected);
		}
	});

	it("writer.append reaches Redis after drain; flags='w' truncates first", async () => {
		const appended = storage.openWriter("/p/session.jsonl");
		await appended.append("one\n");
		await appended.append("two\n");
		expect(await storage.readText("/p/session.jsonl")).toBe("one\ntwo\n");
		await storage.drain();
		expect(redis.strings.get(fileKey("/p/session.jsonl"))).toBe("one\ntwo\n");
		await appended.close();

		const truncated = storage.openWriter("/p/session.jsonl", { flags: "w" });
		await truncated.append("fresh\n");
		await truncated.close();
		expect(await storage.readText("/p/session.jsonl")).toBe("fresh\n");
		expect(redis.strings.get(fileKey("/p/session.jsonl"))).toBe("fresh\n");
	});

	it("listFilesSync matches direct children by glob; deleteSessionWithArtifacts removes JSONL plus sidecars", async () => {
		const removed = ["/p/s1.jsonl", "/p/s1/draft.txt", "/p/s1/sub/notes"];
		for (const p of [...removed, "/p/other.jsonl", "/p/note.bak"]) await storage.writeText(p, "x");
		expect(storage.listFilesSync("/p", "*.jsonl").sort()).toEqual(["/p/other.jsonl", "/p/s1.jsonl"]);
		expect(storage.listFilesSync("/p", "*.bak")).toEqual(["/p/note.bak"]);

		await storage.deleteSessionWithArtifacts("/p/s1.jsonl");

		for (const p of removed) {
			expect(storage.existsSync(p)).toBe(false);
			expect(redis.strings.has(fileKey(p))).toBe(false);
		}
		expect(storage.existsSync("/p/other.jsonl")).toBe(true);
		expect(redis.strings.has(fileKey("/p/other.jsonl"))).toBe(true);
	});

	it("rename moves content and meta, and rolls the index back when Redis RENAME fails", async () => {
		await storage.writeText("/p/orig.jsonl", "payload\n");
		const originalMtime = storage.statSync("/p/orig.jsonl").mtimeMs;

		await storage.rename("/p/orig.jsonl", "/p/renamed.jsonl");
		expect(storage.existsSync("/p/orig.jsonl")).toBe(false);
		expect(await storage.readText("/p/renamed.jsonl")).toBe("payload\n");
		expect(storage.statSync("/p/renamed.jsonl").mtimeMs).toBe(originalMtime);
		expect(redis.strings.get(fileKey("/p/renamed.jsonl"))).toBe("payload\n");
		expect(redis.strings.has(fileKey("/p/orig.jsonl"))).toBe(false);

		redis.failNext("rename", new Error("ERR redis rejected rename"));
		await expect(storage.rename("/p/renamed.jsonl", "/p/b.jsonl")).rejects.toThrow("ERR redis rejected");
		expect(storage.existsSync("/p/renamed.jsonl")).toBe(true);
		expect(storage.existsSync("/p/b.jsonl")).toBe(false);
	});

	it("readTextSlices returns head/tail byte windows via GETRANGE", async () => {
		const p = "/p/big.jsonl";
		await storage.writeText(p, "abcdefghij");

		expect(await storage.readTextSlices(p, 100, 0)).toEqual(["abcdefghij", ""]);
		expect(await storage.readTextSlices(p, 0, 100)).toEqual(["", "abcdefghij"]);
		redis.calls.length = 0;
		expect(await storage.readTextSlices(p, 4, 3)).toEqual(["abcd", "hij"]);
		expect(redis.calls).toEqual([
			{ method: "getrange", args: [fileKey(p), 0, 3] },
			{ method: "getrange", args: [fileKey(p), -3, -1] },
		]);
	});

	it("custom prefix isolates keyspaces; unlink on a missing key throws ENOENT", async () => {
		const prefixed = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:" });
		await prefixed.writeText("/sessions/x.jsonl", "hello\n");
		expect(redis.strings.has("proj-a:file:/sessions/x.jsonl")).toBe(true);
		expect(redis.strings.has(fileKey("/sessions/x.jsonl"))).toBe(false);

		await expect(storage.unlink("/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("RedisSessionStorage path index", () => {
	// Keys an older version wrote: more of them than one fill batch of 2.
	const legacy: Record<string, string> = {
		"/s/a/1.jsonl": '{"type":"session","id":"one"}\n',
		"/s/a/2.jsonl": "two\n",
		"/s/a/2/sub.jsonl": "subagent\n",
		"/s/b/3.jsonl": "日本語 ✓\n",
		"/s/b/4.jsonl": "",
		"/s/c/5.jsonl": "five\n",
		"/s/c/6.jsonl": "six\n",
	};
	const dirs = ["/s/a", "/s/a/2", "/s/b", "/s/c"];
	const scanCount = 2;
	const expected = Object.fromEntries(
		Object.entries(legacy).map(([p, content]) => [p, { size: Buffer.byteLength(content), content }]),
	);

	function seedLegacy(): FakeRedis {
		const redis = createFakeRedis();
		const meta = new Map<string, string>();
		for (const [p, content] of Object.entries(legacy)) {
			redis.strings.set(fileKey(p), content);
			meta.set(p, "1000");
		}
		redis.hashes.set("omp:sessions:meta", meta);
		return redis;
	}

	/** Every path a store lists under `dirs`, with the size it reports and the content it reads. */
	async function listed(storage: RedisSessionStorage): Promise<Record<string, { size: number; content: string }>> {
		const out: Record<string, { size: number; content: string }> = {};
		for (const dir of dirs) {
			for (const p of storage.listFilesSync(dir, "*")) {
				out[p] = { size: storage.statSync(p).size, content: await storage.readText(p) };
			}
		}
		return out;
	}

	/** What a store of a user that cannot write lists, and the per-key commands it sent. */
	async function readOnlyListing(redis: FakeRedis) {
		const client = redis.connect({ readOnly: true });
		const storage = await RedisSessionStorage.create({ client, scanCount });
		const perKey = client.calls.filter(call => call.method === "scan" || call.method === "strlen");
		return { files: await listed(storage), perKey: perKey.length };
	}

	function snapshot(redis: FakeRedis): string {
		const sorted = <V>(map: Map<string, V>, value: (v: V) => unknown) =>
			[...map].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, value(v)]);
		return JSON.stringify([
			sorted(redis.strings, v => v),
			sorted(redis.hashes, v => sorted(v, x => x)),
			sorted(redis.zsets, v => [...v].sort()),
		]);
	}

	/** A writer connection whose fill stops before its second batch script until `release` settles. */
	function pausingWriter(redis: FakeRedis) {
		const client = redis.connect();
		const paused = Promise.withResolvers<string[]>();
		const release = Promise.withResolvers<void>();
		const send = client.send.bind(client);
		let batches = 0;
		client.send = async (command, args) => {
			if (command === "EVAL" && args[0].includes("OMP_FILL_INDEX") && ++batches === 2) {
				// [script, key count, marker, path set, size hash, ...file keys, token, ...paths]
				const fileKeyCount = Number(args[1]) - 3;
				paused.resolve(args.slice(6 + fileKeyCount));
				await release.promise;
			}
			return send(command, args);
		};
		return { client, paused: paused.promise, release };
	}

	it("stays disabled across writer opens until the operator enables this prefix", async () => {
		const redis = seedLegacy();
		const before = snapshot(redis);

		const unfilled = await readOnlyListing(redis);
		expect(unfilled.files).toEqual(expected);
		expect(unfilled.perKey).toBeGreaterThan(0);
		expect(snapshot(redis)).toBe(before);

		const writer = redis.connect();
		await RedisSessionStorage.create({ client: writer, scanCount });
		expect(snapshot(redis)).toBe(before);
		await RedisSessionStorage.enablePathIndex({ client: writer, scanCount });
		const fillBatches = writer.calls.filter(
			call => call.method === "send" && String((call.args[1] as string[])[0]).includes("OMP_FILL_INDEX"),
		);
		expect(fillBatches.length).toBeGreaterThan(1);

		expect(await readOnlyListing(redis)).toEqual({ files: expected, perKey: 0 });
	});

	it("lists by SCAN during a paused or stopped operator fill; rerunning enablement completes it", async () => {
		const redis = seedLegacy();
		const first = pausingWriter(redis);
		const opening = RedisSessionStorage.enablePathIndex({ client: first.client, scanCount });
		await first.paused;
		const indexed = redis.zsets.get("omp:sessions:paths")?.size ?? 0;
		expect(indexed).toBeGreaterThan(0);
		expect(indexed).toBeLessThan(Object.keys(legacy).length);

		expect((await readOnlyListing(redis)).files).toEqual(expected);

		first.release.reject(new Error("writer stopped"));
		await expect(opening).rejects.toThrow("writer stopped");
		expect((await readOnlyListing(redis)).files).toEqual(expected);

		await RedisSessionStorage.create({ client: redis.connect(), scanCount });
		expect((await readOnlyListing(redis)).perKey).toBeGreaterThan(0);
		await RedisSessionStorage.enablePathIndex({ client: redis.connect(), scanCount });
		expect(await readOnlyListing(redis)).toEqual({ files: expected, perKey: 0 });
	});

	for (const stage of ["fill", "finish"] as const) {
		it(`a concurrent operator completing the same token does not falsely cancel a paused ${stage}`, async () => {
			const redis = seedLegacy();
			const client = redis.connect();
			const paused = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const send = client.send.bind(client);
			let batches = 0;
			client.send = async (command, args) => {
				if (
					command === "EVAL" &&
					((stage === "fill" && args[0].includes("OMP_FILL_INDEX") && ++batches === 2) ||
						(stage === "finish" && args[0].includes("OMP_FINISH_INDEX")))
				) {
					paused.resolve();
					await release.promise;
				}
				return send(command, args);
			};
			const first = RedisSessionStorage.enablePathIndex({ client, scanCount });
			await Promise.race([
				paused.promise,
				first.then(() => {
					throw new Error("operator did not pause");
				}),
			]);
			await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
			release.resolve();
			await first;
			expect(await readOnlyListing(redis)).toEqual({ files: expected, perKey: 0 });
		});
	}

	it("disable switches an already-open reader to legacy answers, and reenabling rebuilds current keys", async () => {
		const redis = seedLegacy();
		const reader = await RedisSessionStorage.create({ client: redis.connect(), scanCount });
		await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
		await reader.refresh();
		await RedisSessionStorage.disablePathIndex({ client: redis });
		redis.strings.delete(fileKey("/s/a/1.jsonl"));
		redis.strings.set(fileKey("/s/a/new.jsonl"), "new\n");
		redis.strings.set(fileKey("/s/b/3.jsonl"), "changed\n");
		redis.strings.set(fileKey("/s/c/moved.jsonl"), legacy["/s/c/6.jsonl"]);
		redis.strings.delete(fileKey("/s/c/6.jsonl"));
		const files = { ...expected };
		delete files["/s/a/1.jsonl"];
		delete files["/s/c/6.jsonl"];
		files["/s/a/new.jsonl"] = { size: 4, content: "new\n" };
		files["/s/b/3.jsonl"] = { size: 8, content: "changed\n" };
		files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
		await reader.refresh();
		expect(await listed(reader)).toEqual(files);
		expect((await readOnlyListing(redis)).files).toEqual(files);
		await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
		expect(await readOnlyListing(redis)).toEqual({ files, perKey: 0 });
		expect([...(redis.zsets.get("omp:sessions:paths") ?? [])].sort()).toEqual(Object.keys(files).sort());
	});

	it("disable cancels an in-flight fill before it can change the index again or publish completion", async () => {
		const redis = seedLegacy();
		const first = pausingWriter(redis);
		const enabling = RedisSessionStorage.enablePathIndex({ client: first.client, scanCount: 4 });
		await first.paused;
		await RedisSessionStorage.disablePathIndex({ client: redis });
		// These paths were in the first batch. An old build may now change them.
		redis.strings.delete(fileKey("/s/a/1.jsonl"));
		redis.strings.set(fileKey("/s/a/2.jsonl"), "old append\n");
		redis.strings.set(fileKey("/s/a/moved.jsonl"), legacy["/s/a/2/sub.jsonl"]);
		redis.strings.delete(fileKey("/s/a/2/sub.jsonl"));
		const before = snapshot(redis);
		first.release.resolve();
		await expect(enabling).rejects.toThrow("cancelled");
		expect(snapshot(redis)).toBe(before);
		const files = { ...expected };
		delete files["/s/a/1.jsonl"];
		delete files["/s/a/2/sub.jsonl"];
		files["/s/a/2.jsonl"] = { size: 11, content: "old append\n" };
		files["/s/a/moved.jsonl"] = expected["/s/a/2/sub.jsonl"];
		expect((await readOnlyListing(redis)).files).toEqual(files);
		await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
		expect(await readOnlyListing(redis)).toEqual({ files, perKey: 0 });
	});

	it("keeps every previously admitted file path valid, including names that look like metadata markers", async () => {
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.writeText("#omp-path-index", "before\n");
		await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
		await storage.writeText("#omp-path-index", "after\n");
		const fresh = await RedisSessionStorage.create({ client: redis.connect() });
		expect(await fresh.readText("#omp-path-index")).toBe("after\n");
		expect(fresh.statSync("#omp-path-index").size).toBe(6);
	});

	it("writers opened before enablement maintain create, append, move and delete during the paused fill", async () => {
		const redis = seedLegacy();
		const other = await RedisSessionStorage.create({ client: redis.connect(), scanCount });
		const slow = pausingWriter(redis);
		const opening = RedisSessionStorage.enablePathIndex({ client: slow.client, scanCount });
		const [deleted, appended] = await slow.paused;

		await other.unlink(deleted);
		const writer = other.openWriter(appended);
		await writer.append("more ✓\n");
		await writer.close();
		const created = "/s/a/new.jsonl";
		const source = "/s/c/6.jsonl";
		const target = "/s/c/moved.jsonl";
		await other.writeText(created, "new\n");
		await other.rename(source, target);
		const appendedContent = `${legacy[appended]}more ✓\n`;
		// Check maintenance BEFORE the fill resumes; a later scan must not hide a writer that skipped it.
		const paths = redis.zsets.get("omp:sessions:paths");
		const sizes = redis.hashes.get("omp:sessions:sizes");
		expect(paths?.has(deleted)).toBe(false);
		expect(sizes?.has(deleted)).toBe(false);
		expect(paths?.has(created)).toBe(true);
		expect(sizes?.get(created)).toBe("4");
		expect(sizes?.get(appended)).toBe(String(Buffer.byteLength(appendedContent)));
		expect(paths?.has(source)).toBe(false);
		expect(sizes?.has(source)).toBe(false);
		expect(paths?.has(target)).toBe(true);
		expect(sizes?.get(target)).toBe(String(Buffer.byteLength(legacy[source])));

		const files = Object.fromEntries(Object.entries(expected).filter(([p]) => p !== deleted && p !== source));
		files[appended] = { size: Buffer.byteLength(appendedContent), content: appendedContent };
		files[created] = { size: 4, content: "new\n" };
		files[target] = expected[source];
		expect((await readOnlyListing(redis)).files).toEqual(files);
		slow.release.resolve();
		await opening;
		expect(await readOnlyListing(redis)).toEqual({ files, perKey: 0 });
	});

	it("writes, appends, truncates, moves and deletes keep the index equal to the stored keys", async () => {
		const redis = seedLegacy();
		const storage = await RedisSessionStorage.create({ client: redis, scanCount });
		await RedisSessionStorage.enablePathIndex({ client: redis, scanCount });
		await storage.writeText("/s/a/new.jsonl", "new ✓\n");
		await storage.writeText("/s/a/1.jsonl", "rewritten\n");
		const appended = storage.openWriter("/s/b/3.jsonl");
		await appended.append("más\n");
		await appended.close();
		const truncated = storage.openWriter("/s/c/5.jsonl", { flags: "w" });
		await truncated.close();
		await storage.rename("/s/c/6.jsonl", "/s/c/6-moved.jsonl");
		await storage.rename("/s/a/new.jsonl", "/s/b/4.jsonl");
		await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
		storage.writeTextSync("/s/c/sync.jsonl", "sync\n");
		await storage.drain();

		const stored = Object.fromEntries(
			[...redis.strings]
				.filter(([key]) => key.startsWith(fileKey("")))
				.map(([key, content]) => [key.slice(fileKey("").length), { size: Buffer.byteLength(content), content }]),
		);
		expect(Object.keys(stored).sort()).toEqual([
			"/s/a/1.jsonl",
			"/s/b/3.jsonl",
			"/s/b/4.jsonl",
			"/s/c/5.jsonl",
			"/s/c/6-moved.jsonl",
			"/s/c/sync.jsonl",
		]);
		const client = redis.connect({ readOnly: true });
		const reader = await RedisSessionStorage.create({ client, scanCount });
		expect(await listed(reader)).toEqual(stored);
		expect(client.calls.filter(call => call.method === "scan" || call.method === "strlen")).toEqual([]);
		for (const p of Object.keys(stored)) expect(reader.statSync(p).mtimeMs).toBe(storage.statSync(p).mtimeMs);
	});

	/** Real Redis when `OMP_TEST_REDIS_URL` names a database; each case uses a key prefix and ACL users of its own. */
	const redisUrl = process.env.OMP_TEST_REDIS_URL || undefined;

	describe.skipIf(!redisUrl)("on Redis, default compatibility and enabled write failures", () => {
		/** Legacy keys under an isolated prefix, optional operator enablement, and separate writer/reader users. */
		async function openRedis(options: { enable?: boolean; deny?: string; baseKeysOnly?: boolean } = {}) {
			const id = Bun.randomUUIDv7().replaceAll("-", "").slice(-12);
			const prefix = `omp-test-${id}:`;
			const admin = new RedisClient(redisUrl);
			const clients = [admin];
			const users: string[] = [];
			const connectAs = async (name: string, rules: string[]) => {
				const user = `omp-test-${id}-${name}`;
				users.push(user);
				const patterns = options.baseKeysOnly
					? [`~${prefix}file:*`, `~${prefix}meta`, `~${prefix}title`]
					: [`~${prefix}*`];
				await admin.send("ACL", ["SETUSER", user, "reset", "on", `>${id}`, ...patterns, ...rules]);
				const url = new URL(redisUrl ?? "");
				url.username = user;
				url.password = id;
				const client = new RedisClient(url.href);
				clients.push(client);
				return client;
			};
			const dispose = async () => {
				let cursor = "0";
				do {
					const [next, keys] = await admin.scan(cursor, "MATCH", `${prefix}*`, "COUNT", "1000");
					cursor = next;
					if (keys.length > 0) await admin.del(...keys);
				} while (cursor !== "0");
				for (const user of users) await admin.send("ACL", ["DELUSER", user]);
				for (const client of clients) client.close();
			};
			try {
				for (const [p, content] of Object.entries(legacy)) {
					await admin.set(`${prefix}file:${p}`, content);
					await admin.hset(`${prefix}meta`, p, "1000");
				}
				if (options.enable) await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount });
				const rules = options.deny ? ["+@all", `-${options.deny}`] : ["+@all"];
				const writer = await connectAs("writer", rules);
				// The client SELECTs its database on connect. Redis 6 files SELECT under @keyspace (which
				// also holds writes), not @connection as Redis 7+ does, so the reader names it explicitly.
				const reader = await connectAs("reader", ["+@read", "+@connection", "+eval", "+select"]);
				return {
					admin,
					prefix,
					reader,
					storage: await RedisSessionStorage.create({ client: writer, prefix, scanCount }),
					readerListing: async () =>
						listed(await RedisSessionStorage.create({ client: reader, prefix, scanCount })),
					setWriterIndexAccess: (allowed: boolean) =>
						admin.send("ACL", [
							"SETUSER",
							users[0],
							"resetkeys",
							...(allowed ? [`~${prefix}*`] : [`~${prefix}file:*`, `~${prefix}meta`, `~${prefix}title`]),
						]),
					[Symbol.asyncDispose]: dispose,
				};
			} catch (err) {
				await dispose();
				throw err;
			}
		}

		for (const acl of [
			{ name: "a base-key-only writer", baseKeysOnly: true },
			{ name: "a writer denied GET", deny: "get" },
			{ name: "a base-key-only writer denied GET", baseKeysOnly: true, deny: "get" },
		]) {
			it(`${acl.name} on a disabled prefix can create, append, truncate, move, delete and slice without index keys`, async () => {
				await using s = await openRedis(acl);
				const created = "/s/a/new.jsonl";
				await s.storage.writeText(created, "new\n");
				const writer = s.storage.openWriter("/s/b/3.jsonl");
				await writer.append("more\n");
				await writer.close();
				await s.storage.openWriter("/s/c/5.jsonl", { flags: "w" }).close();
				await s.storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
				await s.storage.unlink("/s/a/2/sub.jsonl");
				expect(await s.storage.readTextSlices(created, 2, 2)).toEqual(["ne", "w\n"]);
				const files = { ...expected };
				delete files["/s/a/2/sub.jsonl"];
				delete files["/s/c/6.jsonl"];
				files[created] = { size: 4, content: "new\n" };
				files["/s/b/3.jsonl"] = {
					size: Buffer.byteLength(`${legacy["/s/b/3.jsonl"]}more\n`),
					content: `${legacy["/s/b/3.jsonl"]}more\n`,
				};
				files["/s/c/5.jsonl"] = { size: 0, content: "" };
				files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
				expect(await s.readerListing()).toEqual(files);
				const keys = (await s.admin.send("KEYS", [`${s.prefix}*`])) as string[];
				expect(
					keys.every(
						key => key.startsWith(`${s.prefix}file:`) || key === `${s.prefix}meta` || key === `${s.prefix}title`,
					),
				).toBe(true);
			});
		}

		it("a user denied SET and HSET reads every enabled file through the read-only script", async () => {
			await using s = await openRedis({ enable: true });
			await expect(s.reader.set(`${s.prefix}file:/s/a/new.jsonl`, "forbidden")).rejects.toThrow();
			await expect(s.reader.hset(`${s.prefix}meta`, "/s/a/1.jsonl", "0")).rejects.toThrow();
			expect(await s.readerListing()).toEqual(expected);
		});

		it("an already-open limited writer reprobes after an ACL grant and then maintains the enabled index", async () => {
			await using s = await openRedis({ baseKeysOnly: true });
			await s.storage.writeText("/s/a/before.jsonl", "before\n");
			await s.setWriterIndexAccess(true);
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			await s.storage.writeText("/s/a/after.jsonl", "after\n");
			expect(await s.admin.send("ZSCORE", [`${s.prefix}paths`, "/s/a/after.jsonl"])).not.toBeNull();
			expect((await s.admin.hgetall(`${s.prefix}sizes`))["/s/a/after.jsonl"]).toBe("6");
		});

		it("a permission loss after positive capability never retries a mutating script through the base path", async () => {
			await using s = await openRedis({ enable: true });
			await s.setWriterIndexAccess(false);
			await expect(s.storage.writeText("/s/a/forbidden.jsonl", "forbidden\n")).rejects.toThrow("NOPERM");
			expect(await s.admin.get(`${s.prefix}file:/s/a/forbidden.jsonl`)).toBeNull();
		});

		it("an enabled replacement move transfers the source title and mtime with its bytes", async () => {
			await using s = await openRedis({ enable: true });
			const source = "/s/a/1.jsonl";
			const destination = "/s/b/3.jsonl";
			const body = `${serializeTitleSlot({ title: "Source", source: "user", updatedAt: "t1" })}source body\n`;
			await s.storage.writeText(source, body);
			const mtime = s.storage.statSync(source).mtimeMs;
			await s.storage.writeText(
				destination,
				`${serializeTitleSlot({ title: "Destination", source: "user", updatedAt: "t2" })}different body\n`,
			);
			await s.storage.rename(source, destination);
			const fresh = await RedisSessionStorage.create({ client: s.reader, prefix: s.prefix });
			expect(await fresh.readText(destination)).toBe(body);
			expect(fresh.statSync(destination).mtimeMs).toBe(mtime);
			expect(fresh.existsSync(source)).toBe(false);
		});

		it("a prefix holding glob syntax lists and indexes its own keys, not those of a prefix the syntax matches", async () => {
			const id = Bun.randomUUIDv7().replaceAll("-", "").slice(-12);
			// Unescaped, the first prefix's `[x]` matches the second prefix's `x` and never its own `[x]`.
			const owned = [`omp-test-${id}:[x]:`, `omp-test-${id}:x:`].map(prefix => ({
				prefix,
				files: Object.fromEntries(
					Object.entries(legacy).map(([p, content]) => {
						const body = `${prefix}${content}`;
						return [p, { size: Buffer.byteLength(body), content: body }];
					}),
				),
			}));
			const admin = new RedisClient(redisUrl);
			try {
				for (const { prefix, files } of owned) {
					for (const [p, { content }] of Object.entries(files)) {
						await admin.set(`${prefix}file:${p}`, content);
						await admin.hset(`${prefix}meta`, p, "1000");
					}
				}
				for (const { prefix } of owned)
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount });
				for (const { prefix, files } of owned) {
					const paths = (await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
					expect(paths.sort()).toEqual(Object.keys(files).sort());
					expect(await admin.hgetall(`${prefix}sizes`)).toEqual(
						Object.fromEntries(Object.entries(files).map(([p, file]) => [p, String(file.size)])),
					);
					const enabledReader = await RedisSessionStorage.create({ client: admin, prefix, scanCount });
					expect(await listed(enabledReader)).toEqual(files);
					await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
					const legacyReader = await RedisSessionStorage.create({ client: admin, prefix, scanCount });
					expect(await listed(legacyReader)).toEqual(files);
				}
			} finally {
				let cursor = "0";
				do {
					const [next, keys] = await admin.scan(cursor, "MATCH", `omp-test-${id}:*`, "COUNT", "1000");
					cursor = next;
					if (keys.length > 0) await admin.del(...keys);
				} while (cursor !== "0");
				admin.close();
			}
		});

		const existing = "/s/a/1.jsonl";
		const moved = "/s/b/moved.jsonl";
		const cases: {
			name: string;
			deny?: string;
			wrongKey?: "sizes" | "meta" | "title";
			run: (s: RedisSessionStorage) => Promise<unknown>;
		}[] = [
			{
				name: "a new file's write, with the size hash holding another type",
				wrongKey: "sizes",
				run: s => s.writeText("/s/a/new.jsonl", "new\n"),
			},
			{
				name: "a new file's write, refused at its size row",
				deny: "hset",
				run: s => s.writeText("/s/a/new.jsonl", "new\n"),
			},
			{ name: "a full write, refused at the file key", deny: "set", run: s => s.writeText(existing, "replaced\n") },
			{
				name: "an append, refused at the file key",
				deny: "append",
				run: async s => {
					const writer = s.openWriter(existing);
					try {
						await writer.append("more\n");
					} finally {
						await writer.close().catch(() => {});
					}
				},
			},
			{ name: "a move, refused at RENAME", deny: "rename", run: s => s.rename(existing, moved) },
			{ name: "a move, refused at its destination index entry", deny: "zadd", run: s => s.rename(existing, moved) },
			{ name: "a delete, refused at its size row", deny: "hdel", run: s => s.unlink(existing) },
			{ name: "a delete, refused at the file key", deny: "del", run: s => s.unlink(existing) },
			{
				name: "a full write with wrong-type mtime metadata",
				wrongKey: "meta",
				run: s => s.writeText(existing, "replacement\n"),
			},
			{ name: "a move with wrong-type title metadata", wrongKey: "title", run: s => s.rename(existing, moved) },
		];
		for (const c of cases) {
			it(`${c.name} leaves no store listing a missing, extra or resized file`, async () => {
				await using s = await openRedis({ enable: true, deny: c.deny });
				const wrong = c.wrongKey ? `${s.prefix}${c.wrongKey}` : undefined;
				if (wrong) {
					await s.admin.del(wrong);
					await s.admin.set(wrong, "not a hash");
				}
				// Field order inside a Redis hash is not part of the contract; compare type and contents.
				const state = async () => {
					const out: Record<string, unknown> = {};
					for (const name of ["paths", "sizes", "meta", "title"]) {
						const key = `${s.prefix}${name}`;
						const type = String(await s.admin.send("TYPE", [key]));
						out[name] =
							type === "zset"
								? [type, await s.admin.send("ZRANGE", [key, "0", "-1", "WITHSCORES"])]
								: type === "hash"
									? [type, Object.entries(await s.admin.hgetall(key)).sort(([a], [b]) => a.localeCompare(b))]
									: [type, type === "string" ? await s.admin.get(key) : null];
					}
					return out;
				};
				const before = await state();
				await expect(c.run(s.storage)).rejects.toThrow();
				expect(await state()).toEqual(before);
				expect(await s.admin.get(`${s.prefix}file:/s/a/new.jsonl`)).toBeNull();
				for (const [p, content] of Object.entries(legacy))
					expect(await s.admin.get(`${s.prefix}file:${p}`)).toBe(content);
				if (wrong) await s.admin.del(wrong);

				expect(await s.readerListing()).toEqual(expected);
				await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
				expect(await s.readerListing()).toEqual(expected);
			});
		}
	});
});

describe("Redis scoped metadata backend", () => {
	for (const enabled of [false, true]) {
		it(`loads recursive directory boundaries and literal exact path keys with the index ${enabled ? "enabled" : "off"}`, async () => {
			const redis = createFakeRedis();
			const storage = await RedisSessionStorage.create({ client: redis });
			const base = path.resolve("/r");
			const dir = path.join(base, "proj");
			const rootKey = path.parse(dir).root;
			const literal = `${dir}${path.sep}..${path.sep}literal`;
			const first = path.join(dir, "a");
			const nested = path.join(dir, "sub", "b");
			const wildcard = path.join(base, "proj*");
			const wildcardFile = path.join(wildcard, "a");
			const files: Record<string, string> = {
				[rootKey]: "root key",
				[dir]: "directory key",
				[`${dir}${path.sep}`]: "directory separator key",
				[first]: "a",
				[nested]: "日本語",
				[literal]: "literal spelling",
				[path.join(base, "proj-else", "a")]: "neighbor",
				[path.join(base, "proj0", "a")]: "neighbor",
				[path.join(base, "proj space", "a")]: "neighbor",
				[wildcardFile]: "literal wildcard",
				[path.join(base, "projZ", "a")]: "not a wildcard match",
			};
			for (const [p, content] of Object.entries(files)) await storage.writeText(p, content);
			if (enabled) await RedisSessionStorage.enablePathIndex({ client: redis, scanCount: 2 });
			const backend = new RedisSessionStorageBackend({ client: redis.connect({ readOnly: true }), scanCount: 2 });
			const rows = await backend.loadIndexScope({ type: "directory", path: `${dir}${path.sep}` });
			expect(rows.map(row => [row.path, row.size]).sort()).toEqual(
				[first, nested, literal].map(p => [p, Buffer.byteLength(files[p])]).sort(),
			);
			for (const row of rows) expect(row.mtimeMs).toBe(storage.statSync(row.path).mtimeMs);
			expect((await backend.loadIndexScope({ type: "directory", path: wildcard })).map(row => row.path)).toEqual([
				wildcardFile,
			]);
			const exact = await backend.loadIndexScope({ type: "path", path: literal });
			expect(exact.map(row => [row.path, row.size])).toEqual([[literal, 16]]);
			expect(await backend.loadIndexScope({ type: "path", path: path.join(base, "literal") })).toEqual([]);
			const root = await backend.loadIndexScope({ type: "directory", path: rootKey });
			expect(root.map(row => row.path).sort()).toEqual(
				Object.keys(files)
					.filter(p => p !== rootKey)
					.sort(),
			);
		});
	}
});
