/**
 * Redis storage hands a session's bytes over as decoded text, so it cannot read a session whose stored bytes are not
 * UTF-8. An open of one refuses, and the refusal names that cause: it is not a race, and reading again changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";

const url = process.env.OMP_TEST_REDIS_URL;

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-redis-not-utf8-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

describe.skipIf(!url)("Redis session storage, stored bytes that are not UTF-8", () => {
	it("an open refuses, naming the bytes, never as raced", async () => {
		await using cleanup = new AsyncDisposableStack();
		const client = new RedisClient(url ?? "");
		const prefix = `omp-not-utf8:${crypto.randomUUID()}:`;
		cleanup.defer(() => client.close());
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
		using dir = TempDir.createSync("@omp-redis-not-utf8-session-");
		const writer = await RedisSessionStorage.create({ client, prefix });
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), writer, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		manager.appendMessage({ role: "user", content: "the first request", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
		const file = manager.getSessionFile()!;
		await manager.close();
		await writer.drain?.();

		// Another program replaces one byte of the stored text with 0xFF, which no UTF-8 text holds.
		const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
		const key = keys.find(candidate => candidate.endsWith(file));
		expect(key).toBeDefined();
		const bytes = Buffer.from((await client.get(key!)) ?? "", "utf8");
		const at = bytes.indexOf("the last request");
		expect(at).toBeGreaterThan(0);
		bytes[at] = 0xff;
		await client.set(key!, bytes);

		const reader = await RedisSessionStorage.create({ client, prefix });
		cleanup.defer(async () => {
			await reader.drain?.();
		});
		const refusal = await SessionManager.open(file, dir.join("sessions"), reader).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(refusal).toBeInstanceOf(Error);
		const { name, message } = refusal as Error;
		expect({
			name,
			notUtf8: message.includes("not UTF-8"),
			raced: /raced|replaced or removed/.test(message),
		}).toEqual({
			name: "SessionStoredBytesNotUtf8Error",
			notUtf8: true,
			raced: false,
		});
	}, 60_000);
});
