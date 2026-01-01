/**
 * Redis storage hands a session over as decoded text: whole, where the store's view holds the session and it is
 * smaller than 8 MiB (a warm open, a switch, a stored whole read), or in windows (a cold open). Each read takes the
 * text only where it is the stored bytes. Stored bytes that are not UTF-8 fail the read with
 * SessionStoredBytesNotUtf8Error, warm or cold, with or without the session's generation token: never as raced, and
 * never as text with U+FFFD in place of the bytes, even where that text has the stored byte length. A U+FFFD the
 * session holds opens with one read of its bytes. A whole read is covered as a chunked read is: by the generation
 * token that names the session, and by the SHA-1 of its bytes only where no generation names it. The store's view
 * takes the stored byte length, never the length of the decoded text.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	IndexedSessionStorage,
	type SessionStorageChunk,
	type SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { MemoryBackend } from "../helpers/memory-session-backend";

const url = process.env.OMP_TEST_REDIS_URL;
const MiB = 1024 * 1024;
const timestamp = "2026-11-01T00:00:00.000Z";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-redis-whole-read-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

/** A session of `count` custom entries of `bytes` copies of `fill` each, after its header: ids `<fill>0000000` on. */
function sessionText(cwd: string, fill: string, count: number, bytes: number): string {
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "whole-read", timestamp, cwd };
	const rows = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (let i = 0; i < count; i++) {
		const id = `${fill}${String(i).padStart(7, "0")}`;
		const entry = { type: "custom", customType: "whole-read", id, parentId, timestamp, data: fill.repeat(bytes) };
		rows.push(JSON.stringify(entry));
		parentId = id;
	}
	return `${rows.join("\n")}\n`;
}

/**
 * The stored bytes another program puts in place of three bytes of a session: `0xFF` (with two bytes of the text
 * kept), which no UTF-8 text holds and which decodes to a longer text; a four-byte character cut to its first three
 * bytes, which decodes to one U+FFFD of the same byte length; or a U+FFFD, which is UTF-8.
 */
const STORED = {
	"0xFF": [0xff, 0x61, 0x61],
	"a cut character": [0xf0, 0x9f, 0x98],
	"a real U+FFFD": [0xef, 0xbf, 0xbd],
} as const;

describe.skipIf(!url)("Redis whole-text reads", () => {
	/**
	 * A client on a prefix of its own, which `cleanup` removes; `key` gives a session's file key, and `digest` the
	 * SHA-1 of the bytes a key holds as the server takes it, so no stored byte crosses the wire as text.
	 */
	function store(cleanup: AsyncDisposableStack) {
		const client = new RedisClient(url ?? "");
		const prefix = `omp-redis-whole-read:${crypto.randomUUID()}:`;
		cleanup.defer(() => client.close());
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
		const key = (file: string) => `${prefix}file:${file}`;
		const digest = async (file: string) =>
			String(await client.send("EVAL", ["return redis.sha1hex(redis.call('GET', KEYS[1]))", "1", key(file)]));
		return { client, prefix, key, digest };
	}

	/**
	 * A small session written at `file` by this version (so its generation names it), then with `STORED[change]` put
	 * in place of three bytes of its text by another program (a raw SET, which keeps the token), and with its
	 * generation removed unless `versioned`, as an earlier version's write leaves it. Returns the stored bytes, a
	 * reader over the store, and `store`'s helpers.
	 */
	async function seed(
		cleanup: AsyncDisposableStack,
		file: string,
		cwd: string,
		change: keyof typeof STORED,
		versioned: boolean,
	) {
		const { client, prefix, key, digest } = store(cleanup);
		const writer = await RedisSessionStorage.create({ client, prefix });
		cleanup.defer(async () => {
			await writer.drain();
		});
		const text = sessionText(cwd, "a", 2, 100);
		await writer.writeText(file, text);
		await writer.drain();
		const bytes = Buffer.from(text);
		const at = bytes.indexOf("aaaaaa");
		expect(at).toBeGreaterThan(0);
		bytes.set(STORED[change], at);
		await client.set(key(file), bytes);
		if (!versioned) await client.send("HDEL", [`${prefix}generation`, file]);
		expect(await client.strlen(key(file))).toBe(bytes.byteLength);
		const reader = await RedisSessionStorage.create({ client, prefix });
		cleanup.defer(async () => {
			await reader.drain();
		});
		return { client, prefix, key, digest, reader, bytes };
	}

	/** Record in `route`, in order, each whole or chunked read of `reader` that hands over the session's bytes. */
	function recordReads(reader: RedisSessionStorage, route: string[]): void {
		for (const [name, label] of [
			["readTextRefreshingCapped", "capped"],
			["readTextRefreshing", "refreshing"],
			["readChunksRefreshing", "chunked"],
			["readText", "full"],
		] as const) {
			const original = (reader[name] as ((...args: unknown[]) => unknown) | undefined)?.bind(reader);
			if (!original) continue;
			Object.defineProperty(reader, name, {
				value: (...args: unknown[]) => {
					route.push(label);
					return original(...args);
				},
			});
		}
	}

	it("a warmed small session with a held token is covered by its token instead of a SHA-1 of its text", async () => {
		await using cleanup = new AsyncDisposableStack();
		using dir = TempDir.createSync("@omp-redis-whole-read-token-");
		const { client, prefix } = store(cleanup);
		const storage = await RedisSessionStorage.create({ client, prefix });
		cleanup.defer(async () => {
			await storage.drain();
		});
		const file = dir.join("sessions", "small.jsonl");
		await storage.writeText(file, sessionText(dir.path(), "a", 2, 100));
		await storage.drain();
		const held = await storage.readStoredCover!(file, 0, 0, true);
		const token = held ? [...held.items] : [];
		expect(token.map(item => item.kind)).toEqual(["v"]);
		const plain = await storage.readText(file, "stored");
		const capped = await storage.readTextRefreshingCapped!(file, 8 * MiB, "stored");
		await client.send("HDEL", [`${prefix}generation`, file]);
		const noToken = await storage.readStoredCover!(file, 0, 0, true);
		expect(noToken?.items.map(item => item.kind)).toEqual(["r"]);
		const plainItems = typeof plain === "string" ? undefined : plain.cover?.items;
		expect([plainItems, capped?.cover?.items]).toEqual([token, token]);
	});

	for (const warm of [false, true]) {
		for (const versioned of [true, false]) {
			for (const change of ["0xFF", "a cut character"] as const) {
				it(`${change} in the stored bytes is named on a ${warm ? "warmed" : "cold"} small open of a session ${versioned ? "a generation names" : "no generation names"}`, async () => {
					await using cleanup = new AsyncDisposableStack();
					using dir = TempDir.createSync("@omp-redis-whole-read-byte-");
					const file = dir.join("sessions", "small.jsonl");
					const { digest, reader, bytes } = await seed(cleanup, file, dir.path(), change, versioned);
					const route: string[] = [];
					recordReads(reader, route);
					if (warm) {
						await reader.refresh({ paths: [file] });
						expect(reader.statSync(file).size).toBe(bytes.byteLength);
						if (!versioned) {
							const cover = await reader.readStoredCover!(file, 0, 0, true);
							expect(cover?.items.map(item => item.kind)).toEqual(["r"]);
						}
					}
					const opening = SessionManager.open(file, dir.join("sessions"), reader, { suppressBreadcrumb: true });
					const result = await opening.then(
						async manager => {
							const leaf = manager.getLeafId();
							await manager.close();
							return { opened: leaf };
						},
						(error: Error) => ({
							error: error.name,
							notUtf8: error.message.includes("not UTF-8"),
							raced: /raced|replaced or removed/.test(error.message),
						}),
					);
					expect(route[0]).toBe(warm ? "capped" : "chunked");
					expect(result).toEqual({ error: "SessionStoredBytesNotUtf8Error", notUtf8: true, raced: false });
					// Nothing was written back over the stored bytes.
					expect(await digest(file)).toBe(new Bun.CryptoHasher("sha1").update(bytes).digest("hex"));
				});
			}
		}
	}

	for (const warm of [false, true]) {
		for (const versioned of [true, false]) {
			it(`a real U+FFFD opens with one read of its bytes on a ${warm ? "warmed" : "cold"} small open of a session ${versioned ? "a generation names" : "no generation names"}`, async () => {
				await using cleanup = new AsyncDisposableStack();
				using dir = TempDir.createSync("@omp-redis-whole-read-fffd-");
				const file = dir.join("sessions", "small.jsonl");
				const { reader } = await seed(cleanup, file, dir.path(), "a real U+FFFD", versioned);
				const route: string[] = [];
				if (warm) await reader.refresh({ paths: [file] });
				recordReads(reader, route);
				const manager = await SessionManager.open(file, dir.join("sessions"), reader, { suppressBreadcrumb: true });
				const leaf = manager.getLeafId();
				const holds = JSON.stringify(manager.getBranchFromCut()).includes("\uFFFD");
				await manager.close();
				expect({ leaf, holds, route }).toEqual({
					leaf: "a0000001",
					holds: true,
					route: [warm ? "capped" : "chunked"],
				});
			});
		}
	}

	it("a whole read refused for bytes that are not UTF-8 leaves the store's view at the stored byte length", async () => {
		await using cleanup = new AsyncDisposableStack();
		using dir = TempDir.createSync("@omp-redis-whole-read-size-");
		const file = dir.join("sessions", "small.jsonl");
		const { reader, bytes } = await seed(cleanup, file, dir.path(), "0xFF", true);
		await reader.refresh({ paths: [file] });
		const error = await reader.readTextRefreshingCapped!(file, 8 * MiB, "stored").then(
			() => "resolved",
			(err: Error) => err.name,
		);
		expect({ error, size: reader.statSync(file).size }).toEqual({
			error: "SessionStoredBytesNotUtf8Error",
			size: bytes.byteLength,
		});
	});

	for (const view of ["not held", "held"] as const) {
		for (const how of ["a default open", "a switch"] as const) {
			it(`a stored byte that is not UTF-8 refuses ${how} when the store's view ${view === "held" ? "already holds the session" : "does not hold it"}`, async () => {
				await using cleanup = new AsyncDisposableStack();
				const { client, prefix, key, digest } = store(cleanup);
				using dir = TempDir.createSync("@omp-redis-whole-read-known-");
				const writer = await RedisSessionStorage.create({ client, prefix });
				cleanup.defer(async () => {
					await writer.drain();
				});
				const options = { suppressBreadcrumb: true };
				const seeded = SessionManager.create(dir.path(), dir.join("sessions"), writer, options);
				await seeded.ensureOnDisk();
				seeded.appendMessage({ role: "user", content: "the first request", timestamp: Date.now() });
				seeded.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
				const file = seeded.getSessionFile()!;
				await seeded.close();
				await writer.drain();
				// The text the store holds is UTF-8 here, so its decoded form gives its bytes.
				const bytes = Buffer.from((await client.get(key(file))) ?? "", "utf8");
				const at = bytes.indexOf("the last request");
				expect(at).toBeGreaterThan(0);
				// Another program replaces one byte of the stored text with 0xFF, which no UTF-8 text holds.
				bytes[at] = 0xff;
				await client.set(key(file), bytes);
				const reader = await RedisSessionStorage.create({ client, prefix });
				cleanup.defer(async () => {
					await reader.drain();
				});
				if (view === "held") await reader.refresh({ paths: [file] });
				let manager: SessionManager | undefined;
				let outcome = "resolved";
				try {
					if (how === "a default open") {
						manager = await SessionManager.open(file, dir.join("sessions"), reader, options);
					} else {
						manager = SessionManager.create(dir.path(), dir.join("sessions"), reader, options);
						await manager.setSessionFile(file, { admit: true });
					}
				} catch (error) {
					outcome = error instanceof Error ? error.name : String(error);
				}
				let flushed = "no manager";
				if (manager && outcome === "resolved") {
					manager.appendMessage({ role: "user", content: "the next turn", timestamp: Date.now() });
					flushed = await manager.flush().then(
						() => "resolved",
						(error: Error) => error.name,
					);
				}
				await manager?.close().catch(() => {});
				expect({ outcome, flushed, stored: await digest(file) }).toEqual({
					outcome: "SessionStoredBytesNotUtf8Error",
					flushed: "no manager",
					stored: new Bun.CryptoHasher("sha1").update(bytes).digest("hex"),
				});
			}, 60_000);
		}
	}

	it("an old writer invalidates a held token when it changes the mtime, but not when the size and the mtime agree", async () => {
		await using cleanup = new AsyncDisposableStack();
		using dir = TempDir.createSync("@omp-redis-whole-read-old-writer-");
		const { client, prefix, key } = store(cleanup);
		const storage = await RedisSessionStorage.create({ client, prefix });
		cleanup.defer(async () => {
			await storage.drain();
		});
		const file = dir.join("sessions", "old-writer.jsonl");
		const a = sessionText(dir.path(), "a", 2, 100);
		const b = sessionText(dir.path(), "b", 2, 100);
		await storage.writeText(file, a);
		await storage.drain();
		const read = () => storage.readStoredCover!(file, 0, 0, true);
		const coveredA = await read();
		expect(coveredA?.items.map(item => item.kind)).toEqual(["v"]);
		const mtime = Number(await client.send("HGET", [`${prefix}meta`, file]));
		expect(mtime).toBeGreaterThan(0);
		await client.set(key(file), b);
		expect(await client.get(key(file))).toBe(b);
		expect(await read()).toEqual(coveredA);
		await client.send("HSET", [`${prefix}meta`, file, String(mtime + 1)]);
		const coveredB = await read();
		expect(coveredB?.items.map(item => item.kind)).toEqual(["r"]);
		expect(coveredB).not.toEqual(coveredA);
	});
});

/**
 * The backend contract a refreshing whole read relies on (Redis storage's, which reads a path's row with its bytes):
 * the view takes the stored byte length the backend's read gives, not the length of the text it decoded.
 */
describe("a refreshing whole read's view of the session", () => {
	/** A backend whose read gives `stored` bytes as a text of another length, as a lenient decoder would. */
	class StoredRowsBackend extends MemoryBackend {
		readonly scopeReads = "range";
		readonly readsStoredRows = true;
		readonly stored: number;
		constructor(stored: number) {
			super();
			this.stored = stored;
		}
		override readFull(path: string): Promise<SessionStorageFullRead | null> {
			const text = this.sessions.get(path);
			return Promise.resolve(text === undefined ? null : { text, title: undefined, mtimeMs: 1, size: this.stored });
		}
		readFullCapped(path: string): Promise<SessionStorageFullRead | null> {
			return this.readFull(path);
		}
		readChunks(): AsyncIterable<SessionStorageChunk> {
			throw new Error("This backend's chunked read is not called");
		}
	}

	for (const capped of [false, true]) {
		it(`takes the stored byte length the ${capped ? "capped " : ""}read gives`, async () => {
			const file = "/s/stored-size.jsonl";
			const text = sessionText("/", "a", 1, 10);
			const backend = new StoredRowsBackend(Buffer.byteLength(text) - 2);
			backend.sessions.set(file, text);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const read = capped
				? await storage.readTextRefreshingCapped!(file, 8 * MiB, "stored")
				: await storage.readTextRefreshing!(file, "stored");
			expect({ text: read?.text, size: storage.statSync(file).size }).toEqual({ text, size: backend.stored });
		});
	}
});
