/** Integration: `SessionManager` driven by `RedisSessionStorage` over an in-memory Redis double. */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	RedisSessionStorage,
	type RedisSessionStorageOptions,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createFakeRedis } from "../helpers/fake-redis";

/** A store over `options` with every key loaded: the store loads no key when it opens, and a session manager writes synchronously. */
async function createLoaded(options: RedisSessionStorageOptions): Promise<RedisSessionStorage> {
	const storage = await RedisSessionStorage.create(options);
	await storage.refresh();
	return storage;
}

// `path.resolve` makes the virtual dirs absolute on every platform: on Windows
// `/sessions/x` is drive-relative, and `SessionManager` resolves it when reopening.
const sessionRoot = path.resolve("/sessions");

async function setup(dir: string, redis = createFakeRedis()) {
	const storage = await createLoaded({ client: redis });
	const sessionDir = path.join(sessionRoot, dir);
	return { redis, storage, sessionDir };
}

async function createOnDisk(storage: RedisSessionStorage, sessionDir: string) {
	const manager = SessionManager.create("/cwd", sessionDir, storage);
	await manager.ensureOnDisk();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	return { manager, sessionFile };
}

describe("SessionManager + RedisSessionStorage", () => {
	it("persists appended messages into Redis, lists them, and reloads via open()", async () => {
		const { redis, storage, sessionDir } = await setup("proj");
		const files: string[] = [];
		for (const text of ["alpha", "beta"]) {
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			manager.appendMessage({
				role: "assistant",
				provider: "anthropic",
				model: "claude-3-7-sonnet",
				content: [{ type: "text", text }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				api: "anthropic-messages",
				stopReason: "stop",
				timestamp: Date.now(),
			});
			// `flush()` awaits the manager's persist chain; `drain()` the storage-level pending tail.
			await manager.flush();
			await storage.drain();
			await manager.close();
			const sessionFile = manager.getSessionFile();
			expect(sessionFile?.startsWith(sessionDir)).toBe(true);
			files.push(sessionFile as string);
		}

		// Title slot + header + message entry.
		const lines = (redis.strings.get(`omp:sessions:file:${files[0]}`) ?? "")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		expect(lines.map(l => l.type)).toEqual(["title", "session", "message"]);
		expect(lines[2].message).toMatchObject({ role: "assistant", content: [{ text: "alpha" }] });

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual([...files].sort());

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();
	}, 30_000);

	it("rejects a stale rewrite after another Redis storage appends", async () => {
		const { redis, storage, sessionDir } = await setup("shared");
		const { manager: first, sessionFile } = await createOnDisk(storage, sessionDir);

		const secondStorage = await createLoaded({ client: redis });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable Redis peer turn", timestamp: Date.now() });
		await second.close();

		await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(redis.strings.get(`omp:sessions:file:${sessionFile}`)).toContain("durable Redis peer turn");
	}, 30_000);

	it("does not count a session as resumable while its Redis removal is in flight", async () => {
		// The removal script has run on the server but its reply has not arrived; an exit-time
		// resume hint read meanwhile would advertise a session whose content is already gone.
		const redis = createFakeRedis();
		const removalRan = Promise.withResolvers<void>();
		const allowReply = Promise.withResolvers<void>();
		const send = redis.send.bind(redis);
		redis.send = async (command, args) => {
			const result = await send(command, args);
			if (args[0]?.includes("OMP_REMOVE")) {
				removalRan.resolve();
				await allowReply.promise;
			}
			return result;
		};
		const { storage, sessionDir } = await setup("removing", redis);
		const { manager, sessionFile } = await createOnDisk(storage, sessionDir);
		expect(await manager.isSessionConfirmedOnDisk()).toBe(true);

		const removal = manager.dropSession(sessionFile);
		// Never rejects, so the case waits for the removal however it ends, after the reply is let through.
		const settled = removal.then(
			() => undefined,
			(error: unknown) => error,
		);
		let held: { stored: boolean; confirmed: boolean } | undefined;
		try {
			await Promise.race([removalRan.promise, settled]);
			held = {
				stored: redis.strings.has(`omp:sessions:file:${sessionFile}`),
				confirmed: await manager.isSessionConfirmedOnDisk(),
			};
		} finally {
			allowReply.resolve();
		}
		expect({ held, error: await settled, after: await manager.isSessionConfirmedOnDisk() }).toEqual({
			held: { stored: false, confirmed: false },
			error: undefined,
			after: false,
		});
	}, 30_000);

	it("keeps a session unconfirmed after a Redis removal fails past its file delete", async () => {
		// The script deleted the session, then its reply was lost. The local rollback
		// cannot advertise the restored index entry as a durable transcript.
		const { redis, storage, sessionDir } = await setup("failed-removal");
		const { manager, sessionFile } = await createOnDisk(storage, sessionDir);
		const send = redis.send.bind(redis);
		redis.send = async (command, args) => {
			const result = await send(command, args);
			if (args[0]?.includes("OMP_REMOVE")) throw new Error("connection lost");
			return result;
		};

		await expect(manager.dropSession(sessionFile)).rejects.toThrow("connection lost");
		expect(redis.strings.has(`omp:sessions:file:${sessionFile}`)).toBe(false);
		expect(storage.existsSync(sessionFile)).toBe(true);
		expect(await manager.isSessionConfirmedOnDisk()).toBe(false);

		// An append extends whatever the backend holds, which no longer includes the header.
		const writer = storage.openWriter(sessionFile);
		try {
			await writer.append("{}\n");
		} finally {
			await writer.close();
		}
		expect(await manager.isSessionConfirmedOnDisk()).toBe(false);

		// A later full write replaces the content, so the backend confirms the path again.
		storage.writeTextSync(sessionFile, "rewritten\n");
		await storage.drain();
		expect(await manager.isSessionConfirmedOnDisk()).toBe(true);
	}, 30_000);
});
