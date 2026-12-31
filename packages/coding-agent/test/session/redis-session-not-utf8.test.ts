/**
 * Redis storage hands a session over as decoded text. Stored bytes that are not UTF-8 decode to U+FFFD, so an open of
 * such a session adopted text the store does not hold, with no error, and the next write went after it. Each read
 * script now also returns the byte length of the bytes it read and the U+FFFD characters they hold, and the client
 * refuses a reply whose decoded text differs from them (`SessionStoredBytesNotUtf8Error`).
 *
 * Each row writes the same two-message session through Redis storage and reads it again with a new reader. The
 * controls: with no byte changed, and with a U+FFFD the session itself holds, the open reads both messages. The rows:
 * after one stored byte became 0xFF, an open and a chunked read of the stored bytes refuse. Needs
 * `OMP_TEST_REDIS_URL`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";

const url = process.env.OMP_TEST_REDIS_URL;
const LAST = "the last request";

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

function userTexts(manager: SessionManager): unknown[] {
	const texts: unknown[] = [];
	for (const entry of manager.getEntries() as unknown[]) {
		if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message") continue;
		if (!("message" in entry) || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message;
		if ("role" in message && message.role === "user" && "content" in message) texts.push(message.content);
	}
	return texts;
}

function refusal(err: unknown): Record<string, unknown> {
	return { refused: true, name: (err as Error).name, message: String((err as Error).message) };
}

/**
 * Write a two-message session whose last message is `last`, change its stored bytes with `change`, and hand
 * `read` a new reader of the same keys and the session's path; `stored` is the bytes as they stand after the change.
 */
async function readAfter(
	last: string,
	change: (bytes: Buffer) => void,
	read: (reader: RedisSessionStorage, file: string, sessions: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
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
	manager.appendMessage({ role: "user", content: last, timestamp: Date.now() });
	const file = manager.getSessionFile()!;
	await manager.close();
	await writer.drain?.();

	const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
	const key = keys.find(candidate => candidate.endsWith(file));
	expect(key).toBeDefined();
	const bytes = Buffer.from((await client.get(key!)) ?? "", "utf8");
	const before = Buffer.from(bytes);
	change(bytes);
	if (!bytes.equals(before)) await client.set(key!, bytes);

	const reader = await RedisSessionStorage.create({ client, prefix });
	cleanup.defer(async () => {
		await reader.drain?.();
	});
	const result = await read(reader, file, dir.join("sessions"));
	// No read wrote anything back: the server's digest of the stored bytes is the digest of the bytes set.
	const after = await client.send("EVAL", ["return redis.sha1hex(redis.call('GET', KEYS[1]))", "1", key!]);
	const expected = new Bun.CryptoHasher("sha1").update(bytes).digest("hex");
	return { ...result, storedUnchanged: after === expected };
}

function open(reader: RedisSessionStorage, file: string, sessions: string): Promise<Record<string, unknown>> {
	return SessionManager.open(file, sessions, reader).then(async opened => {
		const texts = userTexts(opened);
		await opened.close();
		return { refused: false, texts };
	}, refusal);
}

/** A read of the session's text from byte 0, through the store's window read (OMP_READ_FROM). */
async function readWindow(reader: RedisSessionStorage, file: string): Promise<Record<string, unknown>> {
	try {
		const read = await reader.readTextFrom(file, 0);
		return { refused: false, size: read.size, text: read.text };
	} catch (err) {
		return refusal(err);
	}
}

/** Make the first byte of the last message 0xFF, which no UTF-8 text holds. */
function oneByteNotUtf8(bytes: Buffer): void {
	const at = bytes.indexOf(LAST);
	expect(at).toBeGreaterThan(0);
	bytes[at] = 0xff;
}

describe.skipIf(!url)("Redis stored bytes that are not UTF-8", () => {
	it("control: an open of the session with no byte changed reads both messages", async () => {
		expect(await readAfter(LAST, () => {}, open)).toEqual({
			refused: false,
			texts: ["the first request", LAST],
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: an open of a session that holds a U+FFFD reads it", async () => {
		const held = "the last \uFFFD request";
		expect(await readAfter(held, () => {}, open)).toEqual({
			refused: false,
			texts: ["the first request", held],
			storedUnchanged: true,
		});
	}, 60_000);

	it("an open after one stored byte became 0xFF refuses", async () => {
		expect(await readAfter(LAST, oneByteNotUtf8, open)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);

	it("a window read of the stored bytes after one became 0xFF refuses", async () => {
		expect(await readAfter(LAST, oneByteNotUtf8, readWindow)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);
});
