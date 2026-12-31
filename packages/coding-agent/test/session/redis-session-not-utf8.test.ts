/**
 * Redis storage hands a session over as decoded text. Stored bytes that are not UTF-8 decode to U+FFFD, so an open of
 * such a session adopted text the store does not hold, with no error, and the next write went after it. Each read
 * script now also returns the byte length of the bytes it read and the U+FFFD characters they hold, and the client
 * refuses a reply whose decoded text differs from them (`SessionStoredBytesNotUtf8Error`).
 *
 * Each row writes the same two-message session through Redis storage and reads it again with a new reader. The
 * controls: with no byte changed, and with a U+FFFD the session itself holds, the open reads both messages; a head
 * or a tail window cut inside a character reads it. The rows: after one stored byte became 0xFF, an open and a
 * chunked read of the stored bytes refuse; a head or a tail window whose bytes are not UTF-8 refuses; and a resume
 * lookup refuses a continuation whose header is not UTF-8, rather than open the older copy. Needs
 * `OMP_TEST_REDIS_URL`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { findSessionContinuation } from "@oh-my-pi/pi-coding-agent/session/session-listing";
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

/** A read of the session's first 4 KiB, the head a listing and a resume read (OMP_READ_SLICES). */
async function readHead(reader: RedisSessionStorage, file: string): Promise<Record<string, unknown>> {
	try {
		const head = (await reader.readTextHeads([file], 4096)).get(file) ?? "";
		return { refused: false, replaced: head.includes("\uFFFD") };
	} catch (err) {
		return refusal(err);
	}
}

/** A read of the session's first `bytes()` bytes, through the window read a listing uses (OMP_READ_SLICES). */
function readHeadOf(bytes: () => number) {
	return async (reader: RedisSessionStorage, file: string): Promise<Record<string, unknown>> => {
		try {
			const head = (await reader.readTextHeads([file], bytes())).get(file) ?? "";
			return { refused: false, read: head.length > 0 };
		} catch (err) {
			return refusal(err);
		}
	};
}

/** A read of the session's last `bytes()` bytes, the tail an append's recovery reads (OMP_READ_SLICES). */
function readTailOf(bytes: () => number) {
	return async (reader: RedisSessionStorage, file: string): Promise<Record<string, unknown>> => {
		try {
			const [, tail] = await reader.readTextSlices(file, 0, bytes());
			return { refused: false, read: tail.length > 0 };
		} catch (err) {
			return refusal(err);
		}
	};
}

const E_ACUTE = Buffer.from("\u00e9", "utf8");

const CONTINUED = "the continued request";

/**
 * A resume lookup of a session that went on in a continuation (a copy whose header names it in `continuationOf`
 * and that holds its turns and one more, past the first 4 KiB with `long`), after `change` changed the
 * continuation's stored bytes: which copy the resume opens, or its refusal.
 */
async function lookupAfter(change: (bytes: Buffer) => void, long = false): Promise<Record<string, unknown>> {
	await using cleanup = new AsyncDisposableStack();
	const client = new RedisClient(url ?? "");
	const prefix = `omp-not-utf8:${crypto.randomUUID()}:`;
	cleanup.defer(() => client.close());
	cleanup.defer(async () => {
		const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
		if (keys.length > 0) await client.send("DEL", keys);
	});
	using dir = TempDir.createSync("@omp-redis-not-utf8-continuation-");
	const sessions = dir.join("sessions");
	const writer = await RedisSessionStorage.create({ client, prefix });
	const write = async (content: string): Promise<string> => {
		const manager = SessionManager.create(dir.path(), sessions, writer, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		manager.appendMessage({ role: "user", content, timestamp: Date.now() });
		const file = manager.getSessionFile()!;
		await manager.close();
		await writer.drain?.();
		return file;
	};
	// Created after the original, or in its millisecond: a continuation's name is never older than what it continues.
	const original = await write("the first request");
	const continuation = await write("a placeholder");
	const keyOf = async (file: string): Promise<string> => {
		const key = ((await client.send("KEYS", [`${prefix}*`])) as string[]).find(candidate => candidate.endsWith(file));
		expect(key).toBeDefined();
		return key!;
	};
	// A stored session: the title slot's line, then the header, then the entries.
	const parts = async (file: string) => {
		const lines = ((await client.get(await keyOf(file))) ?? "").trimEnd().split("\n");
		const at = lines.findIndex(line => line.startsWith('{"type":"session"'));
		expect(at).toBeGreaterThanOrEqual(0);
		return { slot: lines.slice(0, at), header: JSON.parse(lines[at]!), entries: lines.slice(at + 1) };
	};
	const from = await parts(original);
	const to = await parts(continuation);
	const { type, id, timestamp, ...carried } = to.header;
	const last = JSON.parse(from.entries.at(-1)!);
	const next = {
		...last,
		id: "c0ffee01",
		parentId: last.id,
		timestamp: new Date().toISOString(),
		message: { ...last.message, content: `${long ? "x".repeat(6000) : ""}${CONTINUED}`, timestamp: Date.now() },
	};
	const lines = [
		...to.slot,
		JSON.stringify({
			type,
			id,
			timestamp,
			parentSession: from.header.id,
			continuationOf: from.header.id,
			...carried,
		}),
		...from.entries,
		JSON.stringify(next),
	];
	await writer.writeText(continuation, `${lines.join("\n")}\n`);
	await writer.drain?.();
	const key = await keyOf(continuation);
	const bytes = Buffer.from((await client.get(key)) ?? "", "utf8");
	const before = Buffer.from(bytes);
	change(bytes);
	if (!bytes.equals(before)) await client.set(key, bytes);

	const reader = await RedisSessionStorage.create({ client, prefix });
	cleanup.defer(async () => {
		await reader.drain?.();
	});
	try {
		const found = await findSessionContinuation(original, reader);
		return {
			refused: false,
			opens: !found ? "the original" : found.session.path === continuation ? "the continuation" : found.session.path,
		};
	} catch (err) {
		return refusal(err);
	}
}

/** Make the first byte of the continuation's last turn, past its first 4 KiB, 0xFF. */
function lastTurnByteNotUtf8(bytes: Buffer): void {
	const at = bytes.lastIndexOf(CONTINUED);
	expect(at).toBeGreaterThan(4096);
	bytes[at] = 0xff;
}

/** Make a byte inside the header's working directory 0xFF. */
function headerByteNotUtf8(bytes: Buffer): void {
	const at = bytes.indexOf('"cwd":"');
	expect(at).toBeGreaterThan(0);
	bytes[at + 8] = 0xff;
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

	it("control: a head read of the session with no byte changed reads it", async () => {
		expect(await readAfter(LAST, () => {}, readHead)).toEqual({
			refused: false,
			replaced: false,
			storedUnchanged: true,
		});
	}, 60_000);

	it("a head read after a byte of the header became 0xFF refuses", async () => {
		expect(await readAfter(LAST, headerByteNotUtf8, readHead)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: a head read of exactly the stored bytes reads them", async () => {
		let size = 0;
		const measure = (bytes: Buffer) => {
			size = bytes.length;
		};
		const read = readHeadOf(() => size);
		expect(await readAfter(LAST, measure, read)).toEqual({
			refused: false,
			read: true,
			storedUnchanged: true,
		});
	}, 60_000);

	it("a head read of exactly the stored bytes, the last a lone 0xC2, refuses", async () => {
		let size = 0;
		const cutLast = (bytes: Buffer) => {
			bytes[bytes.length - 1] = 0xc2;
			size = bytes.length;
		};
		const read = readHeadOf(() => size);
		expect(await readAfter(LAST, cutLast, read)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: a head read that ends inside a character reads it", async () => {
		let size = 0;
		const insideLast = (bytes: Buffer) => {
			size = bytes.lastIndexOf(E_ACUTE) + 1;
			expect(size).toBeGreaterThan(1);
		};
		const read = readHeadOf(() => size);
		expect(await readAfter(`${LAST} \u00e9`, insideLast, read)).toEqual({
			refused: false,
			read: true,
			storedUnchanged: true,
		});
	}, 60_000);

	it("a head read that ends inside a character the next byte cannot complete refuses", async () => {
		let size = 0;
		const notCompleted = (bytes: Buffer) => {
			const at = bytes.lastIndexOf(E_ACUTE);
			bytes[at + 1] = 0x42;
			size = at + 1;
		};
		const read = readHeadOf(() => size);
		expect(await readAfter(`${LAST} \u00e9`, notCompleted, read)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: a head read that ends after the first byte of a four-byte character reads it", async () => {
		let size = 0;
		const insideFirst = (bytes: Buffer) => {
			size = bytes.lastIndexOf(Buffer.from("\u{1F600}", "utf8")) + 1;
			expect(size).toBeGreaterThan(1);
		};
		const read = readHeadOf(() => size);
		expect(await readAfter(`${LAST} \u{1F600}`, insideFirst, read)).toEqual({
			refused: false,
			read: true,
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: a tail read that starts inside a character reads it", async () => {
		let size = 0;
		const insideLast = (bytes: Buffer) => {
			size = bytes.length - (bytes.lastIndexOf(E_ACUTE) + 1);
			expect(size).toBeGreaterThan(0);
		};
		const read = readTailOf(() => size);
		expect(await readAfter(`${LAST} \u00e9`, insideLast, read)).toEqual({
			refused: false,
			read: true,
			storedUnchanged: true,
		});
	}, 60_000);

	it("a tail read that starts at a byte 0x80 after an ASCII byte refuses", async () => {
		const stray = (bytes: Buffer) => {
			expect(bytes[bytes.length - 3]).toBeLessThan(0x80);
			bytes[bytes.length - 2] = 0x80;
		};
		const read = readTailOf(() => 2);
		expect(await readAfter(LAST, stray, read)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
			storedUnchanged: true,
		});
	}, 60_000);

	it("control: a resume lookup opens the continuation", async () => {
		expect(await lookupAfter(() => {})).toEqual({ refused: false, opens: "the continuation" });
	}, 60_000);

	it("a resume lookup of a continuation whose header holds a byte 0xFF refuses, not open the older copy", async () => {
		expect(await lookupAfter(headerByteNotUtf8)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
		});
	}, 60_000);

	it("control: a resume lookup opens a continuation longer than 4 KiB", async () => {
		expect(await lookupAfter(() => {}, true)).toEqual({ refused: false, opens: "the continuation" });
	}, 60_000);

	it("a resume lookup of a continuation that holds a byte 0xFF past its first 4 KiB refuses", async () => {
		expect(await lookupAfter(lastTurnByteNotUtf8, true)).toMatchObject({
			refused: true,
			name: "SessionStoredBytesNotUtf8Error",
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
