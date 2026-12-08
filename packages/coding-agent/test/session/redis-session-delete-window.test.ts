/**
 * Redis directory deletion windows on the in-memory double. The real-server suite runs only when
 * `OMP_TEST_REDIS_URL` names a disposable Redis whose user may run ACL SETUSER and ACL DELUSER;
 * each case writes under its own random prefix and removes only its keys and test user.
 */
import { describe, expect, it } from "bun:test";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { RedisClient } from "bun";
import { createFakeRedis, type FakeRedis } from "../helpers/session-dirs-2";

const prefix = "omp:sessions:";
// All Redis glob metacharacters occur in the directory, not the keyspace prefix.
const root = "/delete/s[ab]*?\\literal.jsonl";
const dir = `${root.slice(0, -6)}/`;
const draft = `${dir}draft`;
const renamed = `${dir}renamed`;
const sibling = "/delete/sibling.jsonl";
const outside = "/delete/outside";
const written = `${dir}written`;
const movedIn = `${dir}moved-in`;
const body = `${serializeTitleSlot({ title: "Delete me", source: "user", updatedAt: "t1" })}payload\n`;
const fileKey = (path: string, keyPrefix = prefix) => `${keyPrefix}file:${path}`;
// Keep these regressions away from the process's history, stats and recap stores.
const purgeOptions = { historyDbPath: ":memory:", statsDbPath: ":memory:", recapJournalPath: ":memory:" };

async function seed(client: RedisSessionStorageClient, keyPrefix = prefix): Promise<RedisSessionStorage> {
	const storage = await RedisSessionStorage.create({ client, prefix: keyPrefix });
	for (const path of [root, draft, sibling]) await storage.writeText(path, body);
	return storage;
}

/** Hold the first deleting command before dispatch, including the native-delete negative control. */
function holdFirstRemoval(client: RedisSessionStorageClient) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const hold = async () => {
		if (held) return;
		held = true;
		started.resolve();
		await release.promise;
	};
	const send = client.send.bind(client);
	client.send = async (command, args) => {
		if (command === "EVAL" && args[0].startsWith("-- OMP_REMOVE")) await hold();
		return send(command, args);
	};
	const del = client.del.bind(client);
	client.del = async (...keys) => {
		await hold();
		return del(...keys);
	};
	return { started: started.promise, release: release.resolve };
}

function keyState(redis: FakeRedis) {
	return {
		strings: [...redis.strings].sort(),
		hashes: [...redis.hashes].map(([key, fields]) => [key, [...fields].sort()]).sort(),
	};
}

function expectNoRows(redis: FakeRedis, paths: string[]): void {
	for (const path of paths) {
		expect(redis.hashes.get(`${prefix}meta`)?.has(path) ?? false).toBe(false);
		expect(redis.hashes.get(`${prefix}title`)?.has(path) ?? false).toBe(false);
	}
}

describe("Redis directory deletion windows", () => {
	it("removes a child renamed by a peer before the deleting command runs", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		const peer = await RedisSessionStorage.create({ client: redis });
		const hold = holdFirstRemoval(redis);
		const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
		try {
			await hold.started;
			await peer.rename(draft, renamed);
		} finally {
			hold.release();
			await removal;
		}

		expect([...redis.strings.keys()]).toEqual([fileKey(sibling)]);
		expectNoRows(redis, [root, draft, renamed]);
		for (const path of [root, draft, renamed]) expect(storage.existsSync(path)).toBe(false);
	});

	for (const changes of [5, 6]) {
		it(`bounds a changing directory after ${changes} peer renames without partial discovery writes`, async () => {
			const redis = createFakeRedis();
			const storage = await seed(redis);
			const peer = await RedisSessionStorage.create({ client: redis });
			const send = redis.send.bind(redis);
			let scripts = 0;
			let current = draft;
			let lastState = keyState(redis);
			redis.send = async (command, args) => {
				if (!args[0].startsWith("-- OMP_REMOVE")) return send(command, args);
				scripts++;
				if (scripts <= changes) {
					const next = `${dir}peer-${scripts}`;
					await peer.rename(current, next);
					current = next;
				}
				lastState = keyState(redis);
				const result = await send(command, args);
				if (Array.isArray(result) && Number(result[0]) === 0) expect(keyState(redis)).toEqual(lastState);
				return result;
			};

			const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
			if (changes === 5) {
				await removal;
				expect([...redis.strings.keys()]).toEqual([fileKey(sibling)]);
				expectNoRows(redis, [root, draft, ...Array.from({ length: 5 }, (_, i) => `${dir}peer-${i + 1}`)]);
				for (const path of [root, draft, current]) expect(storage.existsSync(path)).toBe(false);
			} else {
				await expect(removal).rejects.toThrow(`Redis session directory kept changing during removal: ${dir}`);
				expect(keyState(redis)).toEqual(lastState);
				expect(redis.strings.get(fileKey(current))).toBe(body);
				expect(storage.existsSync(root)).toBe(true);
				expect(storage.existsConfirmedSync(root)).toBe(false);
			}
			expect(scripts).toBe(6);
		});
	}

	it("includes same-store writes and moves before the directory delete enqueue", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		await storage.writeText(outside, "outside");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const send = redis.send.bind(redis);
		redis.send = async (command, args) => {
			if (args[0].startsWith("-- OMP_WRITE_FULL") && args[2] === fileKey(draft)) {
				started.resolve();
				await release.promise;
			}
			return send(command, args);
		};
		storage.writeTextSync(draft, "pending draft");
		await started.promise;
		const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
		try {
			// Drain the ready microtasks: deletion now awaits the captured draft publication.
			await Bun.sleep(0);
			storage.writeTextSync(written, "new child");
			await storage.rename(outside, movedIn);
		} finally {
			release.resolve();
			await removal;
			await storage.drain();
		}
		for (const path of [root, draft, written, movedIn]) {
			expect(storage.existsSync(path)).toBe(false);
			expect(redis.strings.has(fileKey(path))).toBe(storage.existsSync(path));
		}
		expectNoRows(redis, [root, draft, written, movedIn]);
	});

	it("publishes new same-store children only after the enqueued directory delete", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		await storage.writeText(outside, "outside");
		const hold = holdFirstRemoval(redis);
		const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
		let move: Promise<void> | undefined;
		try {
			await hold.started;
			storage.writeTextSync(written, "new child");
			move = storage.rename(outside, movedIn);
			await Bun.sleep(0);
			expect(storage.existsSync(written)).toBe(true);
			expect(storage.existsSync(movedIn)).toBe(true);
			expect(redis.strings.has(fileKey(written))).toBe(false);
			expect(redis.strings.has(fileKey(movedIn))).toBe(false);
			expect(redis.strings.get(fileKey(outside))).toBe("outside");
		} finally {
			hold.release();
			await Promise.all([removal, move]);
			await storage.drain();
		}
		for (const path of [written, movedIn]) {
			expect(storage.existsSync(path)).toBe(true);
			expect(redis.strings.has(fileKey(path))).toBe(storage.existsSync(path));
		}
		expect(redis.strings.get(fileKey(written))).toBe("new child");
		expect(redis.strings.get(fileKey(movedIn))).toBe("outside");
	});

	it("publishes a new child's append after a failed delete without inheriting its error", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		const hold = holdFirstRemoval(redis);
		redis.failNext("del", new Error("directory DEL failed"));
		const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
		await hold.started;
		const writer = storage.openWriter(written);
		const append = writer.append("new child\n");
		hold.release();
		await expect(removal).rejects.toThrow("directory DEL failed");
		await append;
		await writer.close();
		await storage.drain();
		expect(redis.strings.get(fileKey(written))).toBe("new child\n");
		expect(storage.existsSync(written)).toBe(true);
		// The settled gate must not keep later writes behind the failed delete.
		await storage.writeText(movedIn, "later child");
		expect(redis.strings.get(fileKey(movedIn))).toBe("later child");
	});

	for (const refusal of [
		"NOPERM this user has no permissions to run the 'eval' command or its subcommand",
		"NOPERM User read only has no permissions to run the 'eval' command",
		"ERR unknown command 'EVAL', with args beginning with: '-- OMP_REMOVE'",
		"ERR unknown command `EVAL`, with args beginning with: `-- OMP_REMOVE`",
	]) {
		it(`uses native deletion only when EVAL is refused: ${refusal}`, async () => {
			const redis = createFakeRedis();
			const storage = await seed(redis);
			redis.calls.length = 0;
			redis.failNext("send", new Error(refusal));
			await storage.deleteSessionWithArtifacts(root, purgeOptions);
			expect([...redis.strings.keys()]).toEqual([fileKey(sibling)]);
			expectNoRows(redis, [root, draft]);
			expect(redis.calls.filter(call => ["del", "hdel"].includes(call.method))).toEqual([
				{ method: "del", args: [fileKey(root), fileKey(draft)] },
				{ method: "hdel", args: [`${prefix}meta`, root, draft] },
				{ method: "hdel", args: [`${prefix}title`, root, draft] },
			]);
		});
	}

	it("does not fall back when Redis refuses a declared key before the script runs", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		const before = keyState(redis);
		redis.calls.length = 0;
		redis.failNext(
			"send",
			new Error("NOPERM this user has no permissions to access one of the keys used as arguments"),
		);
		await expect(storage.deleteSessionWithArtifacts(root, purgeOptions)).rejects.toThrow("NOPERM");
		expect(keyState(redis)).toEqual(before);
		expect(redis.calls.filter(call => ["del", "hdel"].includes(call.method))).toEqual([]);
	});

	it("does not retry native deletion after a command inside the script is denied", async () => {
		const redis = createFakeRedis();
		const storage = await seed(redis);
		const before = [...(redis.hashes.get(`${prefix}meta`) ?? [])];
		redis.calls.length = 0;
		redis.failNext("hdel", new Error("NOPERM this user has no permissions to run the 'hdel' command"));
		await expect(storage.deleteSessionWithArtifacts(root, purgeOptions)).rejects.toThrow("NOPERM");
		expect([...redis.strings.keys()]).toEqual([fileKey(sibling)]);
		expect([...(redis.hashes.get(`${prefix}meta`) ?? [])]).toEqual(before);
		expect(redis.calls.filter(call => ["del", "hdel"].includes(call.method))).toEqual([]);
	});
});

const redisUrl = process.env.OMP_TEST_REDIS_URL || undefined;

/** Collect all SCAN batches; COUNT is a hint, not a limit or a completion signal. */
async function ownedKeys(client: RedisSessionStorageClient, keyPrefix: string): Promise<string[]> {
	const keys = new Set<string>();
	let cursor = "0";
	do {
		const [next, batch] = await client.scan(cursor, "MATCH", `${keyPrefix}*`, "COUNT", "500");
		cursor = next;
		for (const key of batch) if (key.startsWith(keyPrefix)) keys.add(key);
	} while (cursor !== "0");
	return [...keys].sort();
}

/** Each real-server test owns a glob-free prefix; never remove another test's keys. */
async function withRedis(run: (client: RedisClient, keyPrefix: string, id: string) => Promise<void>): Promise<void> {
	const id = Bun.randomUUIDv7().replaceAll("-", "");
	const keyPrefix = `omp-test-redis-delete-${id}:`;
	const client = new RedisClient(redisUrl);
	try {
		await run(client, keyPrefix, id);
	} finally {
		try {
			const keys = await ownedKeys(client, keyPrefix);
			for (let first = 0; first < keys.length; first += 500) await client.del(...keys.slice(first, first + 500));
		} finally {
			client.close();
		}
	}
}

describe.skipIf(!redisUrl)("Redis directory deletion on a real server", () => {
	it("removes a peer-renamed child and its metadata without touching a sibling", async () => {
		await withRedis(async (client, keyPrefix) => {
			const storage = await seed(client, keyPrefix);
			const peer = await RedisSessionStorage.create({ client, prefix: keyPrefix });
			const hold = holdFirstRemoval(client);
			const removal = storage.deleteSessionWithArtifacts(root, purgeOptions);
			try {
				await hold.started;
				await peer.rename(draft, renamed);
			} finally {
				hold.release();
				await removal;
			}
			const keys = await ownedKeys(client, `${keyPrefix}file:`);
			expect(keys).toEqual([fileKey(sibling, keyPrefix)]);
			const meta = await client.hgetall(`${keyPrefix}meta`);
			const titles = await client.hgetall(`${keyPrefix}title`);
			for (const path of [root, draft, renamed]) {
				expect(meta[path]).toBeUndefined();
				expect(titles[path]).toBeUndefined();
				expect(storage.existsSync(path)).toBe(false);
			}
		});
	}, 30_000);

	it("deletes with native DEL/HDEL/HDEL for a Redis user denied EVAL", async () => {
		await withRedis(async (admin, keyPrefix, id) => {
			await seed(admin, keyPrefix);
			const username = `omp-delete-${id}`;
			const password = Bun.randomUUIDv7();
			let client: RedisClient | undefined;
			try {
				await admin.send("ACL", ["SETUSER", username, "on", `>${password}`, `~${keyPrefix}*`, "+@all", "-eval"]);
				const url = new URL(redisUrl!);
				url.username = username;
				url.password = password;
				client = new RedisClient(url.href);
				const storage = await RedisSessionStorage.create({ client, prefix: keyPrefix });
				await storage.deleteSessionWithArtifacts(root, purgeOptions);
				expect(await admin.get(fileKey(root, keyPrefix))).toBeNull();
				expect(await admin.get(fileKey(draft, keyPrefix))).toBeNull();
				expect(await admin.get(fileKey(sibling, keyPrefix))).toBe(body);
				for (const hashKey of ["meta", "title"]) {
					const rows = await admin.hgetall(`${keyPrefix}${hashKey}`);
					for (const path of [root, draft]) expect(rows[path]).toBeUndefined();
					expect(rows[sibling]).toBeDefined();
				}
				for (const path of [root, draft]) expect(storage.existsSync(path)).toBe(false);
			} finally {
				client?.close();
				await admin.send("ACL", ["DELUSER", username]);
			}
		});
	}, 30_000);

	it("keeps the script's DEL-before-HDEL partial error and never falls back on WRONGTYPE", async () => {
		await withRedis(async (client, keyPrefix) => {
			const storage = await seed(client, keyPrefix);
			const titles = await client.hgetall(`${keyPrefix}title`);
			await client.set(`${keyPrefix}meta`, "wrong type");
			let nativeDeletes = 0;
			const del = client.del.bind(client);
			client.del = async (...keys) => {
				nativeDeletes++;
				return del(...keys);
			};
			await expect(storage.deleteSessionWithArtifacts(root, purgeOptions)).rejects.toThrow("WRONGTYPE");
			expect(nativeDeletes).toBe(0);
			expect(await client.get(fileKey(root, keyPrefix))).toBeNull();
			expect(await client.get(fileKey(draft, keyPrefix))).toBeNull();
			expect(await client.get(fileKey(sibling, keyPrefix))).toBe(body);
			expect(await client.get(`${keyPrefix}meta`)).toBe("wrong type");
			expect(await client.hgetall(`${keyPrefix}title`)).toEqual(titles);
		});
	}, 30_000);
});
