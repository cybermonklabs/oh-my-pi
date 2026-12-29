/**
 * A second `close()` reuses a close that completed only while nothing was written since: a close does not seal the
 * manager, so a write after it opens the writer again, and only another close flushes that write and closes the
 * writer. Before, the only sign of such a write was the session's claim taken again, which a store that claims
 * nothing never shows: a store without `claimSession` (SQLite with claims off) or Redis then got the first close's
 * result, and the write stayed unflushed with its writer open. File storage, whose write takes the claim again, is the
 * control. A second close with no write in between still reuses the first.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";

setDefaultTimeout(60_000);
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One user turn and its answer, flushed: a session that is stored. */
async function turn(manager: SessionManager): Promise<void> {
	manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "an answer" }],
		api: "openai-completions",
		provider: "loopback",
		model: "default-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
}

/** Close, write one entry, close again: whether the second close ran its body, and whether the entry is stored. */
async function closeAfterWrite(storage: SessionStorage): Promise<{ ranAgain: boolean; stored: boolean }> {
	const dir = TempDir.createSync("@omp-close-after-write-");
	cleanups.push(() => dir.remove());
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
	await turn(manager);
	const first = manager.close();
	await first;
	manager.appendCustomEntry("written-after-close", { n: 1 });
	const second = manager.close();
	await second;
	await storage.drain();
	const file = manager.getSessionFile() ?? "";
	return { ranAgain: second !== first, stored: (await storage.readText(file)).includes("written-after-close") };
}

/** SQLite SQL storage with claims off: a store with no `claimSession`. */
async function unclaimedSqlite(): Promise<SessionStorage> {
	const dir = TempDir.createSync("@omp-close-after-write-db-");
	const client = new SQL(`sqlite://${dir.join("sessions.db")}`);
	const storage = await SqlSessionStorage.create({ client, claims: false });
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		await client.end();
		dir.removeSync();
	});
	return storage;
}

describe("a close after a write that followed a completed close", () => {
	it("control: file storage runs the close again", async () => {
		expect(await closeAfterWrite(new FileSessionStorage())).toEqual({ ranAgain: true, stored: true });
	});

	it("a store without claimSession (SQLite, claims off) runs the close again", async () => {
		const storage = await unclaimedSqlite();
		expect(storage.claimSession).toBeUndefined();
		expect(await closeAfterWrite(storage)).toEqual({ ranAgain: true, stored: true });
	});

	it.skipIf(!REDIS_URL)("Redis runs the close again", async () => {
		const client = new RedisClient(REDIS_URL);
		const prefix = `omp-close-after-write:${crypto.randomUUID()}:`;
		const storage = await RedisSessionStorage.create({ client, prefix });
		cleanups.push(async () => {
			await storage.drain().catch(() => undefined);
			await cleanupRedisPrefix(client, prefix);
		});
		expect(await closeAfterWrite(storage)).toEqual({ ranAgain: true, stored: true });
	});

	it("a second close with no write in between reuses the first, on a store without claimSession", async () => {
		const storage = await unclaimedSqlite();
		const dir = TempDir.createSync("@omp-close-after-write-");
		cleanups.push(() => dir.remove());
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage);
		await turn(manager);
		const first = manager.close();
		await first;
		expect(manager.close()).toBe(first);
	});
});
