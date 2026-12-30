/**
 * Functional tests for {@link RedisSessionStorage}. Driven by a hand-rolled
 * fake Redis client (`test/helpers/fake-redis.ts`) so the suite runs without a
 * live server. The fake answers each script the storage sends by the marker on
 * its first line (`-- OMP_…`), doing in TypeScript what that script does; the
 * cases of titles, moves and removals also run through the storage's own
 * scripts on a Redis server when `OMP_TEST_REDIS_URL` names one.
 *
 * The harness mirrors only the surface the storage actually uses; it is *not*
 * a general-purpose mock. Each test exercises one contract:
 *
 * - the metadata index keeps `existsSync`/`statSync`/`listFilesSync`
 *   coherent with `writeText`/`writer.append`;
 * - `drain()` waits for fire-and-forget background writes;
 * - `deleteSessionWithArtifacts` removes the JSONL key, captured sidecars and their metadata together, or leaves
 *   the whole deletion set intact when removal is invalid; a done path index also discovers sidecars written after
 *   the refresh; unrelated siblings stay unchanged;
 * - `refresh()` re-loads the keyspace, so a peer process's writes become
 *   visible after an explicit re-scan;
 * - a move takes the key's mtime and title with it, `renameNoReplace`
 *   leaves a destination another client set as it was, and a move whose
 *   title read Redis refuses fails before it changes anything;
 * - a full write, whole or staged, a title update, a move, a removal, or an
 *   append to a session that holds a generation, whose hash key holds another
 *   type fails before it changes anything;
 * - every read takes a session's title metadata in the script that reads its
 *   bytes, so another store's rename or clear shows at once, a renamed
 *   session's windows, slices, chunks and lines read as `readText` gives
 *   them, and a move or a rewrite carries no earlier title onto the next body;
 * - a title update for a session another store removed rejects with `ENOENT`
 *   and stores nothing, every reader of a store whose index still lists that
 *   session reports it missing, with or without a title left at its path, and
 *   a session an append starts at its path shows no title;
 * - a chunked read fetches windows of at most 1 MiB that start and end
 *   between characters, and yields one body's bytes or a read conflict when
 *   another client rewrites the session between two windows, or changes the
 *   title of one an earlier version wrote last;
 * - a full rewrite streams in parts to a staging key of its own and swaps it
 *   in, whether or not the local spool can be used.
 *
 * Each case and hook has a timeout of its own (30 s: a few writes, reads and
 * scripts, on the fake or on a server).
 */

import { RedisClient } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
	type RedisSessionStorageOptions,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile, probeSessionFile, visitSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionReadConflictError, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createFakeRedis, type FakeRedis, type FakeRedisCall } from "../helpers/fake-redis";

const SESSION_HEADER = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;

/** The first line every reader of `storage` gives `path`: its text, its head slice, its head window and its line scan. */
async function headsOf(storage: RedisSessionStorage, path: string): Promise<Record<string, string>> {
	const firstLine = (text: string): string => text.split("\n")[0] ?? "";
	let scanned = "";
	await storage.scanLines(path, line => {
		scanned = line;
		return true;
	});
	return {
		readText: firstLine(await storage.readText(path)),
		readTextSlices: firstLine((await storage.readTextSlices(path, 4096, 0))[0]),
		readTextFrom: firstLine((await storage.readTextFrom(path, 0, 4096)).text),
		scanLines: scanned,
	};
}

/** `line` as the first line of every reader {@link headsOf} asks. */
function everywhere(line: string): Record<string, string> {
	return { readText: line, readTextSlices: line, readTextFrom: line, scanLines: line };
}

/** The title slot `update` makes, as a line. */
function slotLine(update: SessionTitleUpdate): string {
	return serializeTitleSlot(update).slice(0, -1);
}

/** A session's header and one entry naming it, so a read shows whose body it got. */
function bodyOf(name: string): string {
	return `${SESSION_HEADER}${JSON.stringify({ type: "custom", customType: "body", data: name })}\n`;
}

/** What each reader of `storage` gives `path` (a path its index lists): what it read, or the code it failed with. */
async function readsOf(storage: RedisSessionStorage, path: string): Promise<Record<string, unknown>> {
	const code = (error: NodeJS.ErrnoException) => error.code;
	return {
		readText: await storage.readText(path).then(text => text, code),
		readTextSlices: await storage.readTextSlices(path, 4096, 0).then(slices => slices, code),
		readTextFrom: await storage.readTextFrom(path, 0, 4096).then(read => read, code),
		readChunks: await Array.fromAsync(storage.readChunks(path)).then(
			chunks => Buffer.concat(chunks).toString("utf8"),
			code,
		),
	};
}

/** What {@link readsOf} gives a path whose body is gone: no bytes and no title. */
const GONE_READS = { readText: "ENOENT", readTextSlices: ["", ""], readTextFrom: "ENOENT", readChunks: "ENOENT" };

/** What `storage` gives of each path: its text (the title laid over its head) and time, or the code its read fails with. */
async function sessionsOf(storage: RedisSessionStorage, paths: string[]): Promise<Record<string, unknown>> {
	const sessions: Record<string, unknown> = {};
	for (const path of paths) {
		sessions[path] = await storage.readText(path).then(
			text => ({ text, mtimeMs: storage.statSync(path).mtimeMs }),
			(error: NodeJS.ErrnoException) => error.code,
		);
	}
	return sessions;
}

const fileKey = (path: string) => `omp:sessions:file:${path}`;

/**
 * A store over `options` with every key loaded: the store loads no key when it opens, and these cases read
 * the whole keyspace through its synchronous calls, as a store that loaded it at open did.
 */
async function createLoaded(options: RedisSessionStorageOptions): Promise<RedisSessionStorage> {
	const storage = await RedisSessionStorage.create(options);
	await storage.refresh();
	return storage;
}

/** A session body as a full rewrite hands it over: a title slot, a header, then `count` entries carrying `text`. */
function rewriteLines(text: string, count = 3): string[] {
	return [
		serializeTitleSlot({ title: `Title ${text}`, source: "user", updatedAt: "2026-11-21T00:00:00.000Z" }),
		`${JSON.stringify({ type: "session", version: 3, id: "redis-rewrite", timestamp: "t0", cwd: "/cwd" })}\n`,
		...Array.from(
			{ length: count },
			(_, n) =>
				`${JSON.stringify({ type: "custom", customType: "n", id: `e${n}`, parentId: null, data: { text } })}\n`,
		),
	];
}

const MiB = 1024 * 1024;

/**
 * A session of about 3.2 MB: a header, then three entries of "a" and `fill`,
 * the last one with `grow` more fills. With a `fill` of three bytes, the
 * windows of a read from its start end inside a character, and two such fills
 * give two bodies of one size.
 */
function paddedBody(fill: string, grow = 0): string {
	const header = `${JSON.stringify({ type: "session", version: 3, id: "redis-chunks", timestamp: "t0", cwd: "/cwd" })}\n`;
	const pads = Array.from(
		{ length: 3 },
		(_, n) =>
			`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, data: `a${fill.repeat(350_000 + (n === 2 ? grow : 0))}` })}\n`,
	);
	return [header, ...pads].join("");
}

/** What another client writes over `paddedBody("€")` in {@link racedRewriteCases}, by the name of the race. */
const RACED_REWRITES = {
	"a rewrite to the same size": () => paddedBody("₤"),
	"a delete and a re-create": () => paddedBody("₤"),
	"a rewrite to fewer bytes": () => paddedBody("é"),
	// Only the last entry grows, so the bytes of every window but the last stay as they were.
	"a rewrite to more bytes that keeps the windows already read": () => paddedBody("€", 10_000),
	"an earlier version's rewrite to more bytes that keeps the windows already read": () => paddedBody("€", 10_000),
};

/**
 * omp's writes from before the generation hash, each in one script that sets
 * the session's bytes and its mtime and nothing else.
 */
interface EarlierVersion {
	write(path: string, body: string, mtimeMs: string): Promise<void>;
	append(path: string, line: string, mtimeMs: string): Promise<void>;
	/** Set `path`'s value in the title hash to `raw` (delete it for null), leaving its bytes, mtime and generation. */
	setTitle(path: string, raw: string | null): Promise<void>;
}

/**
 * Each of {@link RACED_REWRITES} landing between two windows of a read, on
 * the Redis that `open` reaches (it opens one more store on it each call),
 * then the races on a session an earlier version wrote last.
 */
function racedRewriteCases(open: () => Promise<{ storage: RedisSessionStorage }>, earlier: EarlierVersion): void {
	// If this regresses, loading, copying or checking a session another process rewrote meanwhile
	// on Redis yields its first windows from the old transcript and the rest from the new one, or
	// the new one cut at the old one's size.
	for (const [race, rewrite] of Object.entries(RACED_REWRITES)) {
		// From the start, and from inside a character with windows left to read.
		for (const fromByte of [0, MiB / 2 + 1]) {
			it(`yields one body's bytes or a read conflict when ${race} lands between two windows of a read from byte ${fromByte}`, async () => {
				const { storage } = await open();
				const other = await open();
				const before = Buffer.from(paddedBody("€"));
				const after = Buffer.from(rewrite());
				await storage.writeText("/s/raced.jsonl", before.toString("utf-8"));
				await other.storage.refresh();

				const outcome = await racedRead(
					storage,
					"/s/raced.jsonl",
					fromByte,
					async () => {
						if (race.startsWith("an earlier version's")) {
							// An earlier version's mtime, never the one this version recorded.
							await earlier.write("/s/raced.jsonl", after.toString("utf-8"), "1");
							return;
						}
						if (race === "a delete and a re-create") await other.storage.unlink("/s/raced.jsonl");
						await other.storage.writeText("/s/raced.jsonl", after.toString("utf-8"));
					},
					{ "old body": before.subarray(fromByte), "new body": after.subarray(fromByte) },
				);

				expect(["old body", "new body", "read conflict"]).toContain(outcome);
			}, 30_000);
		}
	}

	// A session an earlier version wrote last carries no generation a read can use.
	for (const fromByte of [0, MiB / 2 + 1]) {
		// If this regresses, while a fleet runs this version beside an earlier one, a read of a long
		// session that a process of the earlier version keeps appending to fails as raced on every
		// pass, and the resume, copy or gc that made it fails.
		it(`yields the body its first window saw when an earlier version appends between two windows of a read from byte ${fromByte} of a session it wrote last`, async () => {
			const { storage } = await open();
			const before = Buffer.from(paddedBody("€"));
			const line = `${JSON.stringify({ type: "custom", customType: "pad", id: "q", parentId: null, data: "c" })}\n`;
			await storage.writeText("/s/earlier.jsonl", before.toString("utf-8"));
			await earlier.write("/s/earlier.jsonl", before.toString("utf-8"), "1");

			const outcome = await racedRead(
				storage,
				"/s/earlier.jsonl",
				fromByte,
				() => earlier.append("/s/earlier.jsonl", line, "2"),
				{
					"old body": before.subarray(fromByte),
					"old body and the appended line": Buffer.concat([before, Buffer.from(line)]).subarray(fromByte),
				},
			);

			expect(outcome).toBe("old body");
		}, 30_000);

		// If this regresses, a read of a session an earlier version wrote last, which that version
		// rewrites meanwhile, yields its first windows from the old transcript and the rest from the
		// new one.
		it(`yields one body's bytes or a read conflict when an earlier version rewrites a session it wrote last to the same size between two windows of a read from byte ${fromByte}`, async () => {
			const { storage } = await open();
			const before = Buffer.from(paddedBody("€"));
			const after = Buffer.from(paddedBody("₤"));
			await storage.writeText("/s/earlier.jsonl", before.toString("utf-8"));
			await earlier.write("/s/earlier.jsonl", before.toString("utf-8"), "1");

			const outcome = await racedRead(
				storage,
				"/s/earlier.jsonl",
				fromByte,
				() => earlier.write("/s/earlier.jsonl", after.toString("utf-8"), "2"),
				{ "old body": before.subarray(fromByte), "new body": after.subarray(fromByte) },
			);

			expect(["old body", "new body", "read conflict"]).toContain(outcome);
		}, 30_000);
	}

	// If this regresses, a read of a session an earlier version wrote last ends without a conflict after another
	// client changed the session's title meanwhile: a resume shows the title the session had before, and does not
	// read the session again for the one it has now.
	const changed = JSON.stringify({ title: "Changed", source: "user", updatedAt: "t3" });
	for (const { change, raw, close } of [
		{ change: "replaces", raw: changed, close: false },
		{ change: "deletes", raw: null, close: false },
		{ change: "replaces", raw: changed, close: true },
	]) {
		const where = close ? ", where its consumer closes it after the second" : "";
		it(`fails a read of a session an earlier version wrote last when another client ${change} its title between two windows${where}`, async () => {
			const { storage } = await open();
			const path = "/s/earlier-titled.jsonl";
			const body = paddedBody("€");
			await storage.writeText(path, body);
			await storage.updateSessionTitle(path, { title: "Read", source: "user", updatedAt: "t2" });
			await earlier.write(path, body, "1");

			const chunks: Uint8Array[] = [];
			const error = await (async () => {
				for await (const chunk of storage.readChunks(path)) {
					chunks.push(chunk);
					if (chunks.length === 1) await earlier.setTitle(path, raw);
					// The title slot and the rest of the first window come first, then the second window.
					if (close && Buffer.concat(chunks).byteLength > MiB) break;
				}
			})().then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(error).toBeInstanceOf(SessionReadConflictError);
		});
	}
}

/**
 * Read `file` through `reader` from `fromByte`, running `race` once right
 * after the first chunk. What the read gave: the name of the entry of
 * `bodies` its bytes equal, "read conflict", "a short body" (the start of
 * one of `bodies`) or "a mix".
 */
async function racedRead(
	reader: RedisSessionStorage,
	file: string,
	fromByte: number,
	race: () => Promise<void>,
	bodies: Record<string, Buffer>,
): Promise<string> {
	const chunks: Uint8Array[] = [];
	try {
		for await (const chunk of reader.readChunks(file, fromByte)) {
			chunks.push(chunk);
			if (chunks.length === 1) await race();
		}
	} catch (err) {
		if (!(err instanceof SessionReadConflictError)) throw err;
		return "read conflict";
	}
	const read = Buffer.concat(chunks);
	const named = Object.entries(bodies).find(([, body]) => body.equals(read));
	if (named) return named[0];
	return Object.values(bodies).some(body => body.subarray(0, read.length).equals(read)) ? "a short body" : "a mix";
}

/** Two stores over one Redis keyspace, and a way to make the first one's next title write fail before it runs. */
interface TitleRefusingRedis {
	readonly storage: RedisSessionStorage;
	readonly peer: RedisSessionStorage;
	refuseNextTitleWrite(): void;
}

/** The case of a title write that fails before it runs, on the stores `open` opens, which `cleanup` releases. */
function failedTitleWriteCase(open: (cleanup: AsyncDisposableStack) => Promise<TitleRefusingRedis>): void {
	// If this regresses, a title update the server never stored shows on this store (or its time does) until a
	// refresh, or a later update after a failed one is lost on another store.
	it("keeps the durable title and time on this store and another when a title write fails before it runs, and a later one wins", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { storage, peer, refuseNextTitleWrite } = await open(cleanup);
		const path = "/s/failed-title.jsonl";
		const durable: SessionTitleUpdate = { title: "Durable", source: "auto", updatedAt: "t1" };
		await storage.writeText(path, `${serializeTitleSlot(durable)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = storage.statSync(path).mtimeMs;

		refuseNextTitleWrite();
		await expect(
			storage.updateSessionTitle(path, { title: "Lost", source: "user", updatedAt: "t2" }),
		).rejects.toThrow("title write refused before it ran");
		const afterFailure = {
			local: await headsOf(storage, path),
			peer: await headsOf(peer, path),
			time: storage.statSync(path).mtimeMs,
		};
		const later: SessionTitleUpdate = { title: "Later", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(path, later);
		expect({
			afterFailure,
			afterLater: { local: await headsOf(storage, path), peer: await headsOf(peer, path) },
		}).toEqual({
			afterFailure: { local: everywhere(slotLine(durable)), peer: everywhere(slotLine(durable)), time: before },
			afterLater: { local: everywhere(slotLine(later)), peer: everywhere(slotLine(later)) },
		});
	}, 30_000);
}

/**
 * The titled-window cases on the store `open` opens: windows, slices, chunked reads and line scans of a renamed
 * session, and of a renamed one whose stored body is empty, as readText gives them, and windows across a character
 * the title slot's end splits.
 */
function titledReadCases(open: () => Promise<RedisSessionStorage>): void {
	// If this regresses, a tail, a page, a chunked read or a line scan of a renamed Redis session that starts at,
	// inside or past its title slot shows other bytes or another size than the session's text, or the old title.
	it("reads a renamed session's windows, slices, chunks and lines as readText gives them, from inside the title slot or past it", async () => {
		const storage = await open();
		const path = "/s/titled-windows.jsonl";
		// Past 2 MiB of four-byte characters: windows of 1 MiB end inside one.
		const body = `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${SESSION_HEADER}${"😀".repeat(600_000)}\ntail\n`;
		await storage.writeText(path, body);
		await storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" });
		const whole = Buffer.from(await storage.readText(path));
		const offsets = [
			[0, undefined],
			[0, 0],
			[0, 40],
			[20, 30],
			[100, 0],
			[200, 100],
			[255, 1],
			[256, undefined],
			[256, 0],
			[300, 5],
			[whole.byteLength, 4],
		] as const;
		const windows: unknown[] = [];
		for (const [offset, maxBytes] of offsets) {
			windows.push({ offset, maxBytes, read: await storage.readTextFrom(path, offset, maxBytes) });
		}
		const chunks: Array<{ from: number; equal: boolean }> = [];
		for (const from of [0, 10, 255, 256, 300, MiB + 1]) {
			chunks.push({
				from,
				equal: Buffer.concat(await Array.fromAsync(storage.readChunks(path, from))).equals(whole.subarray(from)),
			});
		}
		const lines: string[] = [];
		await storage.scanLines(path, line => {
			lines.push(line);
			return false;
		});

		await storage.writeText("/s/empty-titled.jsonl", "");
		const emptyTitle = { title: "Titled but empty", source: "user" as const, updatedAt: "t3" };
		await storage.updateSessionTitle("/s/empty-titled.jsonl", emptyTitle);
		const slot = serializeTitleSlot(emptyTitle);
		expect({
			windows,
			headSlice: (await storage.readTextSlices(path, 300, 0))[0],
			suffix: (await storage.readTextSlices(path, 0, 20))[1],
			chunks,
			scanned: lines.join("\n") === whole.toString("utf8"),
			empty: {
				text: await storage.readText("/s/empty-titled.jsonl"),
				head: await storage.readTextFrom("/s/empty-titled.jsonl", 100),
				past: await storage.readTextFrom("/s/empty-titled.jsonl", 256),
				slices: await storage.readTextSlices("/s/empty-titled.jsonl", 300, 10),
				chunks: Buffer.concat(await Array.fromAsync(storage.readChunks("/s/empty-titled.jsonl"))).toString("utf8"),
			},
		}).toEqual({
			windows: offsets.map(([offset, maxBytes]) => ({
				offset,
				maxBytes,
				read: {
					text: whole.subarray(offset, maxBytes === undefined ? undefined : offset + maxBytes).toString("utf8"),
					size: whole.byteLength,
				},
			})),
			headSlice: whole.subarray(0, 300).toString("utf8"),
			suffix: whole.subarray(whole.byteLength - 20).toString("utf8"),
			chunks: chunks.map(({ from }) => ({ from, equal: true })),
			scanned: true,
			empty: {
				text: slot,
				head: { text: slot.slice(100), size: 256 },
				past: { text: "", size: 256 },
				// The suffix is the stored one.
				slices: [slot, ""],
				chunks: slot,
			},
		});
	}, 30_000);

	// If this regresses, a page of a renamed Redis session that starts inside the title slot and ends past a
	// character the slot's end splits holds fewer stored bytes than it counts, so the next page, read from the stored
	// offset where it ends, skips some.
	it("reads a window across a character the title slot's end splits as the slot, then the stored bytes as they are", async () => {
		const storage = await open();
		const path = "/s/split-titled.jsonl";
		// No slot stored: the title's slot ends inside the "é" at bytes 255-256.
		const body = `${"a".repeat(255)}é${"b".repeat(40)}\n`;
		const title: SessionTitleUpdate = { title: "New", source: "user", updatedAt: "t2" };
		await storage.writeText(path, body);
		await storage.updateSessionTitle(path, title);
		const slot = Buffer.from(serializeTitleSlot(title));
		const text = Buffer.concat([slot, Buffer.from(body).subarray(slot.length)]);

		// Two pages that meet past the split character, as a tail reader asks for them.
		expect([await storage.readTextFrom(path, 250, 10), await storage.readTextFrom(path, 260, 8)]).toEqual([
			{ text: text.subarray(250, 260).toString("utf8"), size: text.byteLength },
			{ text: text.subarray(260, 268).toString("utf8"), size: text.byteLength },
		]);
	}, 30_000);
}

describe("RedisSessionStorage", () => {
	let redis: FakeRedis;
	let storage: RedisSessionStorage;

	beforeEach(async () => {
		redis = createFakeRedis();
		storage = await createLoaded({ client: redis });
	}, 30_000);

	for (const indexed of [false, true]) {
		it(`a failed metadata publication ${indexed ? "completes marked rows" : "keeps unmarked partial writes"} without replaying the file write`, async () => {
			const prefix = "publication:";
			const file = "/s/publication.jsonl";
			await redis.set(`${prefix}file:${file}`, "before\n");
			await redis.hset(`${prefix}meta`, file, "1");
			await redis.hset(`${prefix}generation`, file, "original 1");
			if (indexed) await RedisSessionStorage.enablePathIndex({ client: redis, prefix });
			const storage = await createLoaded({ client: redis, prefix });
			redis.failNext("hset", new Error("publication failed"));

			await expect(storage.writeText(file, "after\n")).rejects.toThrow("publication failed");
			expect(await redis.get(`${prefix}file:${file}`)).toBe("after\n");
			if (indexed) {
				expect(await redis.hget(`${prefix}sizes`, file)).toBe(String(Buffer.byteLength("after\n")));
				expect(Number(await redis.hget(`${prefix}meta`, file))).toBeGreaterThan(1);
				expect(await redis.hget(`${prefix}generation`, file)).not.toBe("original 1");
				expect(await redis.exists(`${prefix}paths`)).toBe(true);
			} else {
				expect(await redis.hget(`${prefix}meta`, file)).toBe("1");
				expect(await redis.hget(`${prefix}generation`, file)).toBe("original 1");
				expect(await redis.exists(`${prefix}paths`)).toBe(false);
			}
		}, 30_000);
	}

	it("an unmarked append to a missing file refuses a wrong-type title hash before creating the body", async () => {
		const prefix = "missing-append:";
		const file = "/s/not-created.jsonl";
		await redis.set(`${prefix}title`, "wrong type");
		const storage = await createLoaded({ client: redis, prefix });
		const writer = storage.openWriter(file);
		try {
			await expect(writer.append("must not create\n")).rejects.toThrow("WRONGTYPE");
			expect(await redis.get(`${prefix}file:${file}`)).toBeNull();
			expect(await redis.get(`${prefix}title`)).toBe("wrong type");
			expect(await redis.hget(`${prefix}meta`, file)).toBeNull();
		} finally {
			await writer.close().catch(() => undefined);
			await storage.drain().catch(() => undefined);
		}
	}, 30_000);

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
	}, 30_000);

	it("a failed write script leaves content and metadata untouched; drain() surfaces writer failures", async () => {
		const sessionPath = "/sessions/p/atomic.jsonl";
		await storage.writeText(sessionPath, "old\n");
		const oldMtime = redis.hashes.get("omp:sessions:meta")?.get(sessionPath);
		redis.failNext("send", new Error("EVAL transport failed"));

		await expect(storage.writeTextAtomic(sessionPath, "new\n")).rejects.toThrow("EVAL transport failed");
		expect(redis.strings.get(fileKey(sessionPath))).toBe("old\n");
		expect(redis.hashes.get("omp:sessions:meta")?.get(sessionPath)).toBe(oldMtime);
		expect(storage.statSync(sessionPath).size).toBe(4);
		expect(redis.calls.some(call => call.method === "send" && call.args[0] === "EVAL")).toBe(true);
	}, 30_000);

	it("reads a prefix nobody enabled as a build without the index does, and an enabled one from its path set and size hash, never reading full content", async () => {
		redis.strings.set("omp:sessions:file:/sessions/p/huge.jsonl", "0123456789");
		redis.hashes.set("omp:sessions:meta", new Map([["/sessions/p/huge.jsonl", String(Date.now())]]));
		const sent = () =>
			redis.calls.map(call =>
				call.method === "send" ? String((call.args[1] as string[])[0]).split("\n")[0] : call.method,
			);
		// Only this case's stores count, not the one each case opens before it.
		redis.calls.length = 0;

		// Not enabled: the open writes nothing, and a whole listing, after the one script that finds the mark absent,
		// reads the meta hash, SCANs the keys and measures each one with STRLEN, as the base does.
		const storage = await createLoaded({ client: redis });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(sent()).toEqual(["-- OMP_LOAD_INDEX", "hgetall", "scan", "strlen"]);
		expect([...redis.strings.keys()].sort()).toEqual(["omp:sessions:file:/sessions/p/huge.jsonl"]);
		expect([...redis.hashes.keys()].sort()).toEqual(["omp:sessions:meta"]);

		// The operator enables the prefix: a whole listing is then one script over the path set and the size hash.
		await RedisSessionStorage.enablePathIndex({ client: redis });
		redis.calls.length = 0;
		const enabled = await createLoaded({ client: redis });
		expect(enabled.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(sent()).toEqual(["-- OMP_LOAD_INDEX"]);
	}, 30_000);

	it("listFilesSync returns only direct children matching the glob", async () => {
		const storage = await createLoaded({ client: redis });
		await storage.writeText("/dir/a.jsonl", "x");
		await storage.writeText("/dir/b.jsonl", "y");
		await storage.writeText("/dir/sub/c.jsonl", "z"); // nested — not a direct child
		await storage.writeText("/dir/note.bak", "skip");

		const jsonl = storage.listFilesSync("/dir", "*.jsonl").sort();
		expect(jsonl).toEqual(["/dir/a.jsonl", "/dir/b.jsonl"]);

		const bak = storage.listFilesSync("/dir", "*.bak");
		expect(bak).toEqual(["/dir/note.bak"]);
	}, 30_000);

	it("statSync mtimes are strictly monotonic across rapid writes", async () => {
		const storage = await createLoaded({ client: redis });
		await storage.writeText("/s/a", "1");
		await storage.writeText("/s/b", "2");
		await storage.writeText("/s/c", "3");

		const a = storage.statSync("/s/a").mtimeMs;
		const b = storage.statSync("/s/b").mtimeMs;
		const c = storage.statSync("/s/c").mtimeMs;
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	}, 30_000);

	it("writer.append reaches Redis after drain; flags='w' truncates first", async () => {
		const appended = storage.openWriter("/p/session.jsonl");
		await appended.append("one\n");
		await appended.append("two\n");
		expect(await storage.readText("/p/session.jsonl")).toBe("one\ntwo\n");
		await storage.drain();
		expect(redis.strings.get(fileKey("/p/session.jsonl"))).toBe("one\ntwo\n");
		await appended.close();
	}, 30_000);

	it("flags='w' truncates both index metadata and Redis", async () => {
		const storage = await createLoaded({ client: redis });
		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");

		const writer = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await writer.append("fresh\n");
		await writer.close();

		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(redis.strings.get("omp:sessions:file:/sessions/p/keep.jsonl")).toBe("fresh\n");
	}, 30_000);

	it("drain() surfaces writer errors so background failures are observable", async () => {
		const storage = await createLoaded({ client: redis });
		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		redis.failNext("append", new Error("redis exploded"));
		void writer.append("doomed\n").catch(() => {});

		await expect(storage.drain()).rejects.toThrow("redis exploded");
		expect(writer.getError()?.message).toBe("redis exploded");
	}, 30_000);

	it("rename rolls back the index when Redis RENAME fails", async () => {
		const storage = await createLoaded({ client: redis });
		await storage.writeText("/sessions/p/a.jsonl", "keep\n");
		redis.failNext("rename", new Error("ERR redis rejected rename"));

		await expect(storage.rename("/sessions/p/a.jsonl", "/sessions/p/b.jsonl")).rejects.toThrow(
			"ERR redis rejected rename",
		);

		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(true);
		expect(storage.existsSync("/sessions/p/b.jsonl")).toBe(false);
	}, 30_000);

	// If this regresses, a move whose title read Redis refuses (an account without HGET) has moved the body before the
	// script fails: `rename()` rejects, yet the destination session is lost under the source's body and the source is
	// gone, on this store and on any other.
	it("leaves both sessions, their times and titles as they were when Redis refuses a move's title read", async () => {
		const src = "/s/moving.jsonl";
		const dst = "/s/staying.jsonl";
		for (const [path, name] of [
			[src, "Source"],
			[dst, "Destination"],
		]) {
			const written = serializeTitleSlot({ title: `${name} as written`, source: "auto", updatedAt: "t1" });
			await storage.writeText(path, `${written}${bodyOf(name)}`);
			await storage.updateSessionTitle(path, { title: `${name} renamed`, source: "user", updatedAt: "t2" });
		}
		const before = await sessionsOf(await createLoaded({ client: redis }), [src, dst]);

		redis.failNext("hget", new Error("NOPERM this user has no permissions to run the 'hget' command"));
		await expect(storage.rename(src, dst)).rejects.toThrow("NOPERM");
		expect({
			stored: await sessionsOf(await createLoaded({ client: redis }), [src, dst]),
			local: await sessionsOf(storage, [src, dst]),
		}).toEqual({ stored: before, local: before });
	}, 30_000);

	it("refresh() reloads the metadata index from Redis after out-of-band writes", async () => {
		const storage = await createLoaded({ client: redis });
		// Simulate a peer process writing directly to Redis.
		redis.strings.set("omp:sessions:file:/peer/x.jsonl", "from peer\n");
		const peerHash = redis.hashes.get("omp:sessions:meta") ?? new Map<string, string>();
		peerHash.set("/peer/x.jsonl", String(Date.now() + 5_000));
		redis.hashes.set("omp:sessions:meta", peerHash);

		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);
		await storage.refresh();
		expect(storage.existsSync("/peer/x.jsonl")).toBe(true);
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
	}, 30_000);

	it("readTextSlices returns byte windows from the head and tail", async () => {
		const storage = await createLoaded({ client: redis });
		await storage.writeText("/sessions/p/big.jsonl", "abcdefghij");

		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 4, 0))[0]).toBe("abcd");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 3))[1]).toBe("hij");
		expect((await storage.readTextSlices("/sessions/p/big.jsonl", 0, 100))[1]).toBe("abcdefghij");
		expect(await storage.readTextSlices("/sessions/p/big.jsonl", 4, 3)).toEqual(["abcd", "hij"]);
	}, 30_000);

	it("readTextFrom reads a byte window and the size in one script, never the whole value", async () => {
		const path = "/sessions/p/window.jsonl";
		const body = "line one\nline two €\nline three\n";
		const bytes = Buffer.from(body);
		await storage.writeText(path, body);

		redis.calls.length = 0;
		expect(await storage.readTextFrom(path, 9, 13)).toEqual({ text: "line two €\n", size: bytes.length });
		expect(await storage.readTextFrom(path, 9)).toEqual({ text: bytes.subarray(9).toString(), size: bytes.length });
		expect(await storage.readTextFrom(path, 9, 0)).toEqual({ text: "", size: bytes.length });
		expect(await storage.readTextFrom(path, bytes.length + 4, 8)).toEqual({ text: "", size: bytes.length });
		expect(redis.calls.map(call => [call.method, String((call.args[1] as string[])[0]).split("\n")[0]])).toEqual(
			Array.from({ length: 4 }, () => ["send", "-- OMP_READ_FROM"]),
		);
	}, 30_000);

	it("readTextFrom rejects with ENOENT for a key another client deleted", async () => {
		await storage.writeText("/sessions/p/gone.jsonl", "gone\n");
		redis.strings.delete(fileKey("/sessions/p/gone.jsonl"));

		await expect(storage.readTextFrom("/sessions/p/gone.jsonl", 0, 4)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	// If this regresses, resuming, scanning or checking a long session on Redis storage reads its
	// whole transcript as one value, or splits a character between two chunks and corrupts it.
	it("reads in windows of at most 1 MiB by script, each between characters, never GETting the whole value", async () => {
		const path = "/sessions/p/chunked.jsonl";
		// One byte, then 2.4 MB of four-byte characters: a window of 1 MiB from the start ends inside one.
		const body = `a${"😀".repeat(600_000)}\n`;
		const bytes = Buffer.from(body);
		await storage.writeText(path, body);
		redis.calls.length = 0;

		const chunks = await Array.fromAsync(storage.readChunks(path));
		// From inside the first character: its last three bytes, then the rest.
		const fromInside = Buffer.concat(await Array.fromAsync(storage.readChunks(path, 2)));

		expect({
			equal: Buffer.concat(chunks).equals(bytes),
			sizes: chunks.map(chunk => chunk.byteLength),
			decodeWhole: chunks.map(chunk => Buffer.from(new TextDecoder().decode(chunk)).equals(chunk)),
			fromInside: fromInside.equals(bytes.subarray(2)),
		}).toEqual({
			equal: true,
			sizes: [MiB - 3, MiB, bytes.length - 2 * MiB + 3],
			decodeWhole: [true, true, true],
			fromInside: true,
		});
		expect(redis.calls.map(call => [call.method, String((call.args[1] as string[])[0]).split("\n")[0]])).toEqual(
			Array.from({ length: 6 }, () => ["send", "-- OMP_READ_WINDOW"]),
		);
	}, 30_000);

	failedTitleWriteCase(async () => ({
		storage: await createLoaded({ client: redis }),
		peer: await createLoaded({ client: redis }),
		refuseNextTitleWrite() {
			// The title script's first write; the fake fails it before the script changes anything.
			redis.failNext("hset", new Error("title write refused before it ran"));
		},
	}));

	it("custom prefix isolates keyspaces", async () => {
		const storage = await createLoaded({ client: redis, prefix: "proj-a:" });
		await storage.writeText("/sessions/x.jsonl", "hello\n");
		expect(redis.strings.has("proj-a:file:/sessions/x.jsonl")).toBe(true);
		expect(redis.strings.has("omp:sessions:file:/sessions/x.jsonl")).toBe(false);
	}, 30_000);

	// If this regresses, a full rewrite on Redis storage holds the whole transcript as one string
	// (read back from the spool, or joined when the spool cannot be used), or leaves staging keys
	// behind, and a long session's memory grows with its age.
	it("streams a full rewrite to a staging key of its own and swaps it in, with the spool and without it", async () => {
		const sessionPath = "/sessions/p/rewrite.jsonl";
		await storage.writeText(sessionPath, "old\n");
		const scripts = (): string[] =>
			redis.calls
				.filter(call => call.method === "send")
				.map(call => String((call.args[1] as string[])[0]).split("\n")[0] ?? "");
		const stagingKeys = (): string[] =>
			redis.calls
				.filter(call => call.method === "send" && String((call.args[1] as string[])[0]).includes("OMP_STAGE_PART"))
				.map(call => String((call.args[1] as string[])[2]));
		const withSpool = rewriteLines("with the spool");
		const withoutSpool = rewriteLines("without the spool");
		redis.calls.length = 0;

		await storage.writeLinesAtomic(sessionPath, withSpool, { expectedSize: 4 });
		const spooled = { scripts: scripts(), stored: redis.strings.get(fileKey(sessionPath)) };
		const firstStaging = stagingKeys();
		redis.calls.length = 0;
		using tmp = TempDir.createSync("@omp-redis-rewrite-tmp-");
		fs.writeFileSync(tmp.join("not-a-directory"), "a regular file\n");
		const originalTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = tmp.join("not-a-directory", "tmp");
		try {
			storage.writeLinesSync(sessionPath, withoutSpool, { expectedSize: Buffer.byteLength(withSpool.join("")) });
			await storage.drain();
		} finally {
			if (originalTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = originalTmpdir;
		}
		const streamed = { scripts: scripts(), stored: redis.strings.get(fileKey(sessionPath)) };

		expect({ spooled, streamed }).toEqual({
			spooled: { scripts: ["-- OMP_STAGE_PART", "-- OMP_WRITE_STAGED"], stored: withSpool.join("") },
			streamed: { scripts: ["-- OMP_STAGE_PART", "-- OMP_WRITE_STAGED"], stored: withoutSpool.join("") },
		});
		expect(JSON.parse(redis.hashes.get("omp:sessions:title")?.get(sessionPath) ?? "{}")).toMatchObject({
			title: "Title without the spool",
		});
		// Each write staged under a key of its own, and none is left.
		expect(new Set([...firstStaging, ...stagingKeys()]).size).toBe(2);
		expect([...redis.strings.keys()].filter(key => key.includes(":staging:"))).toEqual([]);
	}, 30_000);

	// If this regresses, a full rewrite on Redis storage that another client's write made stale
	// replaces that client's session anyway, or leaves its staging key behind.
	it("refuses a staged rewrite whose size check fails, deleting its staging key and leaving the session", async () => {
		const peer = await createLoaded({ client: redis });
		const sessionPath = "/sessions/p/stale.jsonl";
		await storage.writeText(sessionPath, "ours\n");
		await peer.refresh();
		await peer.writeText(sessionPath, "theirs, longer\n");

		await expect(
			storage.writeLinesAtomic(sessionPath, rewriteLines("stale"), { expectedSize: Buffer.byteLength("ours\n") }),
		).rejects.toBeInstanceOf(SessionWriteConflictError);

		expect(redis.strings.get(fileKey(sessionPath))).toBe("theirs, longer\n");
		expect([...redis.strings.keys()].filter(key => key.includes(":staging:"))).toEqual([]);
	}, 30_000);

	racedRewriteCases(async () => ({ storage: await createLoaded({ client: redis }) }), {
		async write(path, body, mtimeMs) {
			redis.strings.set(fileKey(path), body);
			redis.hashes.get("omp:sessions:meta")?.set(path, mtimeMs);
		},
		async append(path, line, mtimeMs) {
			redis.strings.set(fileKey(path), (redis.strings.get(fileKey(path)) ?? "") + line);
			redis.hashes.get("omp:sessions:meta")?.set(path, mtimeMs);
		},
		async setTitle(path, raw) {
			if (raw === null) redis.hashes.get("omp:sessions:title")?.delete(path);
			else redis.hashes.get("omp:sessions:title")?.set(path, raw);
		},
	});

	titledReadCases(() => createLoaded({ client: redis }));
});

/** A client of the Redis a case runs on: what the store uses, and the reads and writes a case makes as another client. */
type CaseClient = RedisSessionStorageClient & Pick<FakeRedis, "exists" | "del" | "hget" | "hset">;

/** The Redis a case runs on: a client of it, a key prefix of the case's own for its stores, and more clients of it. */
interface CaseRedis {
	readonly client: CaseClient;
	readonly prefix: string;
	/** Another client of the same Redis, as another process holds one. */
	connect(): CaseClient;
}

/** Whether the hash `key` holds `field`, read by `client`. */
async function hasField(client: CaseClient, key: string, field: string): Promise<boolean> {
	return (await client.hget(key, field)) !== null;
}

/** `client`, with each call a store makes through it recorded in `calls`, as the fake records the calls it gets. */
function recording(client: RedisSessionStorageClient, calls: FakeRedisCall[]): RedisSessionStorageClient {
	const record = <T>(method: string, args: unknown[], call: () => Promise<T>): Promise<T> => {
		calls.push({ method, args });
		return call();
	};
	return {
		send: (command, args) => record("send", [command, args], () => client.send(command, args)),
		get: key => record("get", [key], () => client.get(key)),
		getrange: (key, start, end) => record("getrange", [key, start, end], () => client.getrange(key, start, end)),
		strlen: key => record("strlen", [key], () => client.strlen(key)),
		set: (key, value) => record("set", [key, value], () => client.set(key, value)),
		append: (key, value) => record("append", [key, value], () => client.append(key, value)),
		scan: (cursor, ...args) => record("scan", [cursor, ...args], () => client.scan(cursor, ...args)),
		hgetall: key => record("hgetall", [key], () => client.hgetall(key)),
	};
}

/**
 * The cases of titles, moves, removals and reads from an offset, on the Redis `open` gives each case. A case writes
 * the keys of an older build or another client with the client's own `set`, `hset` and `del`, and reads them with
 * `get`, `exists`, `hget` and `hgetall`.
 */
function scriptCases(open: (cleanup: AsyncDisposableStack) => CaseRedis): void {
	it("persists title updates as indexed fields across storage reloads", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const sessionPath = "/sessions/p/titled.jsonl";
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		expect(JSON.parse((await storage.readText(sessionPath)).split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
		expect(JSON.parse((await storage.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});

		const reloaded = await createLoaded({ client, prefix });
		expect(JSON.parse((await reloaded.readText(sessionPath)).split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
		expect(JSON.parse((await reloaded.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject({
			type: "title",
			title: "New",
			source: "user",
			updatedAt: "t2",
		});
	}, 30_000);

	it("deleteSessionWithArtifacts removes JSONL plus any sidecar keys", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/sessions/p/s1.jsonl", "session\n");
		await storage.writeText("/sessions/p/s1/draft.txt", "draft body");
		await storage.writeText("/sessions/p/s1/sub/notes", "more");
		await storage.writeText("/sessions/p/other.jsonl", "untouched\n");

		await storage.deleteSessionWithArtifacts("/sessions/p/s1.jsonl");

		expect(storage.existsSync("/sessions/p/s1.jsonl")).toBe(false);
		expect(storage.existsSync("/sessions/p/s1/draft.txt")).toBe(false);
		expect(storage.existsSync("/sessions/p/s1/sub/notes")).toBe(false);
		expect(storage.existsSync("/sessions/p/other.jsonl")).toBe(true);
		expect(await client.exists(`${prefix}file:/sessions/p/s1.jsonl`)).toBe(false);
		expect(await client.exists(`${prefix}file:/sessions/p/s1/draft.txt`)).toBe(false);
		expect(await client.exists(`${prefix}file:/sessions/p/other.jsonl`)).toBe(true);
	}, 30_000);

	it("rename moves content and meta atomically inside the index", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/sessions/p/orig.jsonl", "payload\n");
		const originalMtime = storage.statSync("/sessions/p/orig.jsonl").mtimeMs;

		await storage.rename("/sessions/p/orig.jsonl", "/sessions/p/renamed.jsonl");
		expect(storage.existsSync("/sessions/p/orig.jsonl")).toBe(false);
		expect(await storage.readText("/sessions/p/renamed.jsonl")).toBe("payload\n");
		expect(storage.statSync("/sessions/p/renamed.jsonl").mtimeMs).toBe(originalMtime);
		expect(await client.get(`${prefix}file:/sessions/p/renamed.jsonl`)).toBe("payload\n");
		expect(await client.exists(`${prefix}file:/sessions/p/orig.jsonl`)).toBe(false);
	}, 30_000);

	it("renameNoReplace refuses a destination key another client set, leaving both keys", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");
		// Another process sets the destination after this store loaded its index.
		await client.set(`${prefix}file:/sessions/p/b.jsonl`, "theirs\n");

		const error = await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/b.jsonl").then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toMatchObject({ code: "EEXIST", path: "/sessions/p/b.jsonl" });
		expect(await client.get(`${prefix}file:/sessions/p/a.jsonl`)).toBe("ours\n");
		expect(await client.get(`${prefix}file:/sessions/p/b.jsonl`)).toBe("theirs\n");
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("ours\n");
	}, 30_000);

	it("renameNoReplace moves to a free key", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");

		await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/c.jsonl");

		expect(await client.exists(`${prefix}file:/sessions/p/a.jsonl`)).toBe(false);
		expect(await storage.readText("/sessions/p/c.jsonl")).toBe("ours\n");
	}, 30_000);

	it("moves a key with its mtime and title in one script, dropping a stale title at the destination", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const calls: FakeRedisCall[] = [];
		const storage = await createLoaded({ client: recording(client, calls), prefix });
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");
		await client.hset(`${prefix}title`, "/sessions/p/a.jsonl", JSON.stringify({ title: "Ours", updatedAt: "t1" }));
		await client.hset(`${prefix}title`, "/sessions/p/b.jsonl", JSON.stringify({ title: "Stale", updatedAt: "t0" }));
		calls.length = 0;

		await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");

		// Nothing runs after the script, so no other client's write can land between the parts.
		expect(calls.map(call => call.method)).toEqual(["send"]);
		expect(await client.hget(`${prefix}title`, "/sessions/p/b.jsonl")).toBe(
			JSON.stringify({ title: "Ours", updatedAt: "t1" }),
		);
		expect(await hasField(client, `${prefix}title`, "/sessions/p/a.jsonl")).toBe(false);
		expect(await hasField(client, `${prefix}meta`, "/sessions/p/a.jsonl")).toBe(false);
		expect(await hasField(client, `${prefix}meta`, "/sessions/p/b.jsonl")).toBe(true);
	}, 30_000);

	// If this regresses, a move whose meta hash key another client replaced with a string runs its RENAME before the
	// script fails on that hash: the session's key sits at the destination with no title, while the store lists the
	// session at its source, where it reads as missing.
	it("fails a move whose meta hash key holds a string before it changes anything", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const src = "/s/unmoved.jsonl";
		const dst = "/s/never-moved.jsonl";
		const title = JSON.stringify({ title: "Kept", source: "user", updatedAt: "t1" });
		await storage.writeText(src, bodyOf("source"));
		await client.hset(`${prefix}title`, src, title);
		const mtimeMs = storage.statSync(src).mtimeMs;
		// Another client replaces the meta hash, and the mtimes it held, with a string.
		await client.set(`${prefix}meta`, "not a hash");

		await expect(storage.rename(src, dst)).rejects.toThrow(/WRONGTYPE/);
		expect({
			source: await client.get(`${prefix}file:${src}`),
			destination: await client.exists(`${prefix}file:${dst}`),
			meta: await client.get(`${prefix}meta`),
			titles: {
				source: await client.hget(`${prefix}title`, src),
				destination: await client.hget(`${prefix}title`, dst),
			},
			index: { source: storage.statSync(src).mtimeMs, destination: storage.existsSync(dst) },
		}).toEqual({
			source: bodyOf("source"),
			destination: false,
			meta: "not a hash",
			titles: { source: title, destination: null },
			index: { source: mtimeMs, destination: false },
		});
	}, 30_000);

	// If this regresses, a full write (whole or staged), a title update, a move, a removal or an append whose meta,
	// title or generation hash key another client replaced with a string makes its first writes before the script
	// fails on that hash: Redis keeps them, so the session's body, time or title changes, moves or goes, while the
	// store's index goes back to what it listed before.
	const wrongTypeCases: ReadonlyArray<{
		operation: string;
		/** The hash keys the cases replace with a string, one each: every one the script writes. */
		hashes: ReadonlyArray<"meta" | "title" | "generation">;
		run: (storage: RedisSessionStorage, path: string, dst: string) => Promise<void>;
	}> = [
		{
			operation: "a full write",
			hashes: ["meta", "title", "generation"],
			run: (storage, path) => storage.writeText(path, bodyOf("rewritten")),
		},
		{
			operation: "a staged full write",
			hashes: ["meta", "title", "generation"],
			run: (storage, path) => storage.writeLinesAtomic(path, rewriteLines("rewritten")),
		},
		{
			operation: "a title update",
			hashes: ["meta", "title", "generation"],
			run: (storage, path) =>
				storage.updateSessionTitle(path, { title: "Never stored", source: "user", updatedAt: "t2" }),
		},
		{
			operation: "a move to a free path",
			hashes: ["meta", "title", "generation"],
			run: (storage, path, dst) => storage.rename(path, dst),
		},
		{
			operation: "a removal",
			hashes: ["meta", "title", "generation"],
			run: (storage, path) => storage.unlink(path),
		},
		{
			// The body exists, so the append writes no title. The store's write gave the session a generation, so
			// the held token reads the meta hash as well as the generation hash.
			operation: "an append to a session that holds a generation",
			hashes: ["meta", "generation"],
			run: async (storage, path) => {
				const writer = storage.openWriter(path);
				try {
					await writer.append("appended\n");
				} finally {
					// Closing reports the append's failure again.
					await writer.close().catch(() => {});
				}
			},
		},
	];
	for (const { operation, hashes, run } of wrongTypeCases) {
		for (const hash of hashes) {
			it(`fails ${operation} whose ${hash} hash key holds a string before it changes anything`, async () => {
				await using cleanup = new AsyncDisposableStack();
				const { client, prefix } = open(cleanup);
				const storage = await createLoaded({ client, prefix });
				const path = "/s/unchanged.jsonl";
				const dst = "/s/moved.jsonl";
				await storage.writeText(path, bodyOf("stored"));
				await client.hset(
					`${prefix}title`,
					path,
					JSON.stringify({ title: "Kept", source: "user", updatedAt: "t1" }),
				);
				// Another client replaces the hash, and the fields it held, with a string.
				await client.set(`${prefix}${hash}`, "not a hash");
				// Both bodies, every hash key the script writes (the string as it is) and the store's index of both paths.
				const held = async (): Promise<Record<string, unknown>> => {
					const keys: Record<string, unknown> = {
						bodies: [await client.get(`${prefix}file:${path}`), await client.get(`${prefix}file:${dst}`)],
						index: [storage.statSync(path), storage.existsSync(dst)],
					};
					for (const name of ["meta", "title", "generation"]) {
						keys[name] =
							name === hash
								? await client.get(`${prefix}${name}`)
								: { ...(await client.hgetall(`${prefix}${name}`)) };
					}
					return keys;
				};
				const before = await held();

				await expect(run(storage, path, dst)).rejects.toThrow(/WRONGTYPE/);
				expect(await held()).toEqual(before);
			}, 30_000);
		}
	}

	it("deleting an indexed session removes every key and its metadata under the directory at once, as another client sees it, and keeps the sibling", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix, connect } = open(cleanup);
		await RedisSessionStorage.enablePathIndex({ client, prefix });
		const storage = await createLoaded({ client, prefix });
		const observer = connect();
		const other = await createLoaded({ client: observer, prefix });
		await storage.writeText("/s/p.jsonl", "parent\n");
		// Set by another client after this store loaded its view, and never refreshed into it.
		await other.writeText("/s/p/Late*[x].jsonl", "late\n");
		await other.writeText("/s/p-sibling.jsonl", "sibling\n");
		const removed = ["/s/p.jsonl", "/s/p/Late*[x].jsonl"];
		const paths = [...removed, "/s/p-sibling.jsonl"];
		// The hashes that hold each stored path's fields: time, title, write generation, size and id.
		const hashes = ["meta", "title", "generation", "sizes", "ids"];
		/** What another client sees of the three paths: each file key's value, and each hash's fields. */
		const held = async (): Promise<Record<string, unknown>> => {
			const state: Record<string, unknown> = {
				files: await Promise.all(paths.map(path => observer.get(`${prefix}file:${path}`))),
			};
			for (const hash of hashes) state[hash] = { ...(await observer.hgetall(`${prefix}${hash}`)) };
			return state;
		};
		const before = await held();
		expect(before.files).toEqual(["parent\n", "late\n", "sibling\n"]);
		expect(Object.keys(before.meta as Record<string, string>).sort()).toEqual([...paths].sort());
		const after: Record<string, unknown> = { files: [null, null, "sibling\n"] };
		for (const hash of hashes) {
			after[hash] = Object.fromEntries(
				Object.entries(before[hash] as Record<string, string>).filter(([field]) => !removed.includes(field)),
			);
		}
		const observations: Array<Record<string, unknown>> = [];
		const send = client.send.bind(client);
		client.send = async (command: string, args: string[]) => {
			// Another client can look between any two commands, but must never see only part of the set removed.
			observations.push(await held());
			try {
				return await send(command, args);
			} finally {
				observations.push(await held());
			}
		};
		storage.refresh = async () => {};

		await storage.deleteSessionWithArtifacts("/s/p.jsonl");

		expect(await held()).toEqual(after);
		const states = observations.map(state =>
			Bun.deepEquals(state, before) ? "intact" : Bun.deepEquals(state, after) ? "removed" : "partly removed",
		);
		expect(states.filter((state, index) => index === 0 || state !== states[index - 1])).toEqual([
			"intact",
			"removed",
		]);
		expect(await client.exists(`${prefix}file:/s/p.jsonl`)).toBe(false);
		expect(await client.exists(`${prefix}file:/s/p/Late*[x].jsonl`)).toBe(false);
		expect(await client.hget(`${prefix}meta`, "/s/p/Late*[x].jsonl")).toBeNull();
		expect(await client.get(`${prefix}file:/s/p-sibling.jsonl`)).toBe("sibling\n");
	}, 30_000);

	for (const enabled of [false, true]) {
		it(`deleteSessionWithArtifacts ${enabled ? "removes" : "preserves"} a child written after refresh with a ${enabled ? "done" : "disabled"} path index`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const { client, prefix, connect } = open(cleanup);
			if (enabled) await RedisSessionStorage.enablePathIndex({ client, prefix });
			const storage = await createLoaded({ client, prefix });
			const other = await createLoaded({ client: connect(), prefix });
			await storage.writeText("/sessions/p/s1.jsonl", "session\n");
			await other.writeText("/sessions/p/s1/Captured.jsonl", "captured\n");
			const refresh = storage.refresh.bind(storage);
			let injected = false;
			storage.refresh = async () => {
				await refresh();
				// Another process commits a subagent transcript once this view is loaded.
				await other.writeText("/sessions/p/s1/Late.jsonl", "late\n");
				injected = true;
			};

			await storage.deleteSessionWithArtifacts("/sessions/p/s1.jsonl");

			expect(injected).toBe(true);
			expect(await client.exists(`${prefix}file:/sessions/p/s1.jsonl`)).toBe(false);
			expect(await client.exists(`${prefix}file:/sessions/p/s1/Captured.jsonl`)).toBe(false);
			expect(await client.get(`${prefix}file:/sessions/p/s1/Late.jsonl`)).toBe(enabled ? null : "late\n");
		}, 30_000);
	}

	// If this regresses, a head read of a long Redis session fetches its whole value, or reads its windows without
	// the title metadata the store holds, showing the title its stored head carries. The red control for a title
	// read from another version than the bytes is the gated rewrite case in indexed-session-index-entry.test.ts.
	it("readTextSlices reads both windows and the title metadata in one script, never the whole value", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const calls: FakeRedisCall[] = [];
		const storage = await createLoaded({ client: recording(client, calls), prefix });
		const path = "/sessions/p/big.jsonl";
		const stored = `${serializeTitleSlot({ title: "Stored title", source: "auto", updatedAt: "t1" })}${bodyOf("big")}`;
		await storage.writeText(path, stored);
		const renamed: SessionTitleUpdate = { title: "Renamed title", source: "user", updatedAt: "t2" };
		await storage.updateSessionTitle(path, renamed);
		const slot = Buffer.from(serializeTitleSlot(renamed), "utf-8");
		const text = Buffer.concat([slot, Buffer.from(stored, "utf-8").subarray(slot.length)]);

		calls.length = 0;
		expect({
			slices: await storage.readTextSlices(path, 300, 20),
			commands: calls.map(call => (call.method === "send" ? call.args[0] : call.method)),
		}).toEqual({
			slices: [
				text.subarray(0, 300).toString("utf-8"),
				Buffer.from(stored, "utf-8").subarray(-20).toString("utf-8"),
			],
			commands: ["EVAL"],
		});
	}, 30_000);

	// If this regresses, a store that opened a session before another store renamed or cleared its title shows the
	// old title until it refreshes, a key an older build wrote shows a title it never had, a cleared title shows
	// the one the stored head carries, or a title hash value the decoder refuses is laid over the head anyway.
	it("reads another store's rename and clear without a refresh, a key without title metadata as stored, and malformed metadata as none", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const peer = await createLoaded({ client, prefix });
		const path = "/s/peer.jsonl";
		const old: SessionTitleUpdate = { title: "Old", source: "auto", updatedAt: "t1" };
		await storage.writeText(path, `${serializeTitleSlot(old)}${SESSION_HEADER}`);
		await peer.refresh();
		const before = await headsOf(peer, path);
		const renamed: SessionTitleUpdate = { title: "New", source: "user", updatedAt: "t2" };
		await storage.updateSessionTitle(path, renamed);
		const afterRename = await headsOf(peer, path);
		const cleared: SessionTitleUpdate = { title: "", source: "user", updatedAt: "t3" };
		await storage.updateSessionTitle(path, cleared);
		const afterClear = await headsOf(peer, path);

		// Keys as a build before title metadata wrote them: a value and an mtime, no title hash entry.
		const put = async (key: string, body: string): Promise<void> => {
			await client.set(`${prefix}file:${key}`, body);
			await client.hset(`${prefix}meta`, key, "1");
		};
		const storedSlot = serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" });
		await put("/s/stored-slot.jsonl", `${storedSlot}${SESSION_HEADER}`);
		await put("/s/legacy.jsonl", SESSION_HEADER);
		await put("/s/malformed.jsonl", `${storedSlot}${SESSION_HEADER}`);
		await client.hset(`${prefix}title`, "/s/malformed.jsonl", '{"title":"Not decoded"');
		await peer.refresh();
		expect({
			before,
			afterRename,
			afterClear,
			storedSlot: await headsOf(peer, "/s/stored-slot.jsonl"),
			legacy: await peer.readText("/s/legacy.jsonl"),
			legacyHeads: await headsOf(peer, "/s/legacy.jsonl"),
			malformed: await headsOf(peer, "/s/malformed.jsonl"),
		}).toEqual({
			before: everywhere(slotLine(old)),
			afterRename: everywhere(slotLine(renamed)),
			afterClear: everywhere(slotLine(cleared)),
			storedSlot: everywhere(storedSlot.slice(0, -1)),
			legacy: SESSION_HEADER,
			legacyHeads: everywhere(SESSION_HEADER.slice(0, -1)),
			malformed: everywhere(storedSlot.slice(0, -1)),
		});
	}, 30_000);

	// If this regresses, the title of what a path held before shows over what it holds next: after a rewrite with
	// no title slot, after its writer empties it, or on the path a session was moved onto.
	it("carries no earlier title over a rewrite without one, a truncation, or a move onto a titled path", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const peer = await createLoaded({ client, prefix });
		const titled = `${serializeTitleSlot({ title: "Before", source: "user", updatedAt: "t1" })}${SESSION_HEADER}`;
		for (const path of ["/s/rewritten.jsonl", "/s/truncated.jsonl", "/s/target.jsonl"]) {
			await storage.writeText(path, titled);
			await storage.updateSessionTitle(path, { title: "Renamed before", source: "user", updatedAt: "t2" });
		}
		await storage.writeText("/s/moved.jsonl", SESSION_HEADER);

		await storage.writeText("/s/rewritten.jsonl", SESSION_HEADER);
		const writer = storage.openWriter("/s/truncated.jsonl", { flags: "w" });
		// Closed whatever the append does; a second close does nothing.
		cleanup.defer(() => writer.close());
		await writer.append(SESSION_HEADER);
		await writer.close();
		await storage.rename("/s/moved.jsonl", "/s/target.jsonl");
		await storage.drain();

		await peer.refresh();
		const header = everywhere(SESSION_HEADER.slice(0, -1));
		for (const view of [storage, peer]) {
			expect({
				rewritten: await headsOf(view, "/s/rewritten.jsonl"),
				truncated: await headsOf(view, "/s/truncated.jsonl"),
				target: await headsOf(view, "/s/target.jsonl"),
			}).toEqual({ rewritten: header, truncated: header, target: header });
		}
	}, 30_000);

	// If this regresses, a move drops the title a session was given after its body was written: another store shows
	// the moved session under the title its body was written with, or the destination's, instead of its current one.
	it("carries the title a session was given after its body onto the titled path it moves over, for another store", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await RedisSessionStorage.create({ client, prefix });
		const peer = await RedisSessionStorage.create({ client, prefix });
		const src = "/s/retitled.jsonl";
		const dst = "/s/replaced.jsonl";
		const written = serializeTitleSlot({ title: "Written", source: "auto", updatedAt: "t1" });
		await storage.writeText(src, `${written}${bodyOf("source")}`);
		const updated: SessionTitleUpdate = { title: "Updated", source: "user", updatedAt: "t2" };
		await storage.updateSessionTitle(src, updated);
		const destination = serializeTitleSlot({ title: "Destination", source: "user", updatedAt: "t3" });
		await storage.writeText(dst, `${destination}${bodyOf("destination")}`);
		await peer.refresh();

		await storage.rename(src, dst);
		expect({ text: await peer.readText(dst), heads: await headsOf(peer, dst) }).toEqual({
			text: `${serializeTitleSlot(updated)}${bodyOf("source")}`,
			heads: everywhere(slotLine(updated)),
		});
	}, 30_000);

	// If this regresses, a stale store reading slices of a deleted session whose path still has a title hash entry
	// synthesizes that title into the head slice instead of returning empty slices.
	it("readTextSlices returns empty slices with no synthesized title when the body key is missing and a title hash entry survives", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const path = "/s/deleted-with-title.jsonl";
		await storage.writeText(path, SESSION_HEADER);
		// Another store removed the body key while a stale update left a title hash entry behind.
		await client.del(`${prefix}file:${path}`);
		await client.hset(
			`${prefix}title`,
			path,
			JSON.stringify({ title: "Stale title", source: "user", updatedAt: "t2" }),
		);

		expect(await storage.readTextSlices(path, 256, 64)).toEqual(["", ""]);
	}, 30_000);

	// If this regresses, a store whose index still lists a session another store removed writes a title for a body
	// that is gone, or reads that body as present on one of its readers, and the session a third store starts at
	// that path shows that title over its own header.
	it("refuses a title update for a session another store removed, reads it as missing on every reader, and a session started at its path later shows no title", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const stale = await createLoaded({ client, prefix });
		const path = "/s/removed.jsonl";
		await storage.writeText(path, SESSION_HEADER);
		await stale.refresh();
		await storage.unlink(path);

		await expect(
			stale.updateSessionTitle(path, { title: "Too late", source: "user", updatedAt: "t2" }),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readsOf(stale, path)).toEqual(GONE_READS);

		const starter = await createLoaded({ client, prefix });
		const writer = starter.openWriter(path);
		await writer.append(SESSION_HEADER);
		await writer.close();
		expect(await headsOf(starter, path)).toEqual(everywhere(SESSION_HEADER.slice(0, -1)));
	}, 30_000);

	// If this regresses, a title left at a path with no body (by a build that did not refuse such an update) shows
	// over the header of the session an append then starts there.
	it("starts a session by append with its own header over a title left at a path with no body", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const path = "/s/orphaned.jsonl";
		await client.hset(`${prefix}title`, path, JSON.stringify({ title: "Orphan", source: "user", updatedAt: "t2" }));
		const storage = await createLoaded({ client, prefix });
		const writer = storage.openWriter(path);
		await writer.append(SESSION_HEADER);
		await writer.close();

		expect(await headsOf(storage, path)).toEqual(everywhere(SESSION_HEADER.slice(0, -1)));
		expect(await hasField(client, `${prefix}title`, path)).toBe(false);
	}, 30_000);

	// If this regresses, title metadata without a time, which SQL session stores and earlier builds ignore, is laid
	// over the head of a body without a title slot: every reader gives up to its first 256 bytes as a made-up slot.
	it("reads a legacy body as stored under title metadata without a time, and an empty title with a time as a clear", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const cleared: SessionTitleUpdate = { title: "", updatedAt: "2026-01-01T00:00:00.000Z" };
		const entries: Array<[string, string]> = [
			["/s/untimed.jsonl", JSON.stringify({ title: "Ignored", updatedAt: "" })],
			["/s/cleared.jsonl", JSON.stringify(cleared)],
		];
		for (const [path, title] of entries) {
			await client.set(`${prefix}file:${path}`, bodyOf("legacy"));
			await client.hset(`${prefix}meta`, path, "1");
			await client.hset(`${prefix}title`, path, title);
		}
		const storage = await createLoaded({ client, prefix });

		const viewOf = async (path: string) => {
			const lines: string[] = [];
			await storage.scanLines(path, line => {
				lines.push(line);
				return false;
			});
			return { text: await storage.readText(path), heads: await headsOf(storage, path), scanned: lines.join("\n") };
		};

		const slot = serializeTitleSlot(cleared);
		expect({ untimed: await viewOf("/s/untimed.jsonl"), cleared: await viewOf("/s/cleared.jsonl") }).toEqual({
			untimed: {
				text: bodyOf("legacy"),
				heads: everywhere(SESSION_HEADER.slice(0, -1)),
				scanned: bodyOf("legacy"),
			},
			// The body is shorter than the slot, so the clear's slot is the whole text.
			cleared: { text: slot, heads: everywhere(slotLine(cleared)), scanned: slot },
		});
	}, 30_000);

	it("unlink on a missing key throws ENOENT", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await expect(storage.unlink("/sessions/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	it("a refused move leaves both keys and both hashes as they were", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix, connect } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const other = await createLoaded({ client: connect(), prefix });
		await storage.writeText("/s/a.jsonl", "ours\n");
		await other.writeText("/s/b.jsonl", "theirs\n");
		const before = [await client.hgetall(`${prefix}meta`), await client.hgetall(`${prefix}title`)];

		await expect(storage.renameNoReplace("/s/a.jsonl", "/s/b.jsonl")).rejects.toMatchObject({
			code: "EEXIST",
			path: "/s/b.jsonl",
		});

		expect(await client.get(`${prefix}file:/s/a.jsonl`)).toBe("ours\n");
		expect(await client.get(`${prefix}file:/s/b.jsonl`)).toBe("theirs\n");
		expect([await client.hgetall(`${prefix}meta`), await client.hgetall(`${prefix}title`)]).toEqual(before);
	}, 30_000);

	it("a move carries the title metadata and drops a stale title at the destination", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/s/a.jsonl", "ours\n");
		await client.hset(`${prefix}title`, "/s/a.jsonl", '{"title":"Ours","updatedAt":"t1"}');
		await client.hset(`${prefix}title`, "/s/c.jsonl", '{"title":"Stale","updatedAt":"t0"}');

		await storage.renameNoReplace("/s/a.jsonl", "/s/c.jsonl");

		expect(await client.get(`${prefix}file:/s/c.jsonl`)).toBe("ours\n");
		expect(await client.hget(`${prefix}title`, "/s/c.jsonl")).toBe('{"title":"Ours","updatedAt":"t1"}');
		expect(await client.hget(`${prefix}title`, "/s/a.jsonl")).toBeNull();
		expect(await client.hget(`${prefix}meta`, "/s/a.jsonl")).toBeNull();
		expect(await client.hget(`${prefix}meta`, "/s/c.jsonl")).not.toBeNull();
	}, 30_000);

	it.each([
		{ label: "removes the whole deletion set", invalidHash: undefined },
		{ label: "leaves the whole deletion set intact with an invalid meta hash", invalidHash: "meta" },
		{ label: "leaves the whole deletion set intact with an invalid title hash", invalidHash: "title" },
		{ label: "leaves the whole deletion set intact with an invalid generation hash", invalidHash: "generation" },
	] as const)(
		"deleteSessionWithArtifacts $label",
		async ({ invalidHash }) => {
			await using cleanup = new AsyncDisposableStack();
			const { client, prefix, connect } = open(cleanup);
			// The late descendants reach the deleting store only through a done path index (see `remove`).
			await RedisSessionStorage.enablePathIndex({ client, prefix });
			const storage = await createLoaded({ client, prefix });
			const observer = connect();
			const other = await createLoaded({ client: observer, prefix });
			const parent = "/s/p.jsonl";
			const removed = [parent, "/s/p/Late*[x].jsonl", "/s/p/sub/notes.txt"] as const;
			const sibling = "/s/p-sibling.jsonl";
			const paths = [...removed, sibling];
			await storage.writeText(parent, bodyOf("parent"));
			// These descendants never enter the deleting store's view. The removal must find them itself.
			await other.writeText(removed[1], bodyOf("late"));
			await other.writeText(removed[2], bodyOf("notes"));
			await other.writeText(sibling, bodyOf("sibling"));
			for (const path of paths) {
				await observer.hset(
					`${prefix}title`,
					path,
					JSON.stringify({ title: path, source: "user", updatedAt: "t1" }),
				);
			}
			const stat = storage.statSync(parent);
			const hashes = ["meta", "title", "generation"];
			const siblingHashes: Record<string, Record<string, string>> = {};
			for (const hash of hashes) {
				const fields = { ...(await observer.hgetall(`${prefix}${hash}`)) };
				expect(Object.keys(fields).sort()).toEqual([...paths].sort());
				siblingHashes[hash] = { [sibling]: fields[sibling]! };
			}
			if (invalidHash) await observer.set(`${prefix}${invalidHash}`, "not a hash");
			const held = async (): Promise<Record<string, unknown>> => {
				const state: Record<string, unknown> = {
					files: await Promise.all(paths.map(path => observer.get(`${prefix}file:${path}`))),
				};
				for (const hash of hashes) {
					state[hash] =
						hash === invalidHash
							? await observer.get(`${prefix}${hash}`)
							: { ...(await observer.hgetall(`${prefix}${hash}`)) };
				}
				return state;
			};
			const before = await held();
			expect(before.files).toEqual([bodyOf("parent"), bodyOf("late"), bodyOf("notes"), bodyOf("sibling")]);
			const after = invalidHash ? before : { files: [null, null, null, bodyOf("sibling")], ...siblingHashes };
			const observations: Array<Record<string, unknown>> = [];
			const send = client.send.bind(client);
			client.send = async (command, args) => {
				// Another connection can observe between commands, but must never see only part of the set removed.
				observations.push(await held());
				try {
					return await send(command, args);
				} finally {
					observations.push(await held());
				}
			};
			storage.refresh = async () => {};

			if (invalidHash) {
				await expect(storage.deleteSessionWithArtifacts(parent)).rejects.toThrow(/WRONGTYPE/);
				expect(storage.statSync(parent)).toEqual(stat);
			} else {
				await storage.deleteSessionWithArtifacts(parent);
				expect(storage.existsSync(parent)).toBe(false);
			}

			expect(await held()).toEqual(after);
			const states = observations.map(state =>
				Bun.deepEquals(state, before) ? "intact" : Bun.deepEquals(state, after) ? "removed" : "partly removed",
			);
			expect(states.filter((state, index) => index === 0 || state !== states[index - 1])).toEqual(
				invalidHash ? ["intact"] : ["intact", "removed"],
			);
		},
		30_000,
	);

	it("readTextHeads distinguishes an existing empty file from an absent file on Redis", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const empty = "/s/empty.jsonl";
		const present = "/s/present.jsonl";
		const absent = "/s/absent.jsonl";
		await storage.writeText(empty, "");
		await storage.writeText(present, "hello\n");
		await storage.drain();
		// Remove `absent` behind the local index so the backend read must omit it while keeping `empty`.
		await storage.writeText(absent, "temporary\n");
		await storage.drain();
		await client.del(`${prefix}file:${absent}`);

		const heads = await storage.readTextHeads([empty, absent, present], 64);
		expect([...heads.entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
			[empty, ""],
			[present, "hello\n"],
		]);
	}, 30_000);

	it("readStoredHeads omits keys removed behind its index, keeps empty keys and preserves stored BOM/title bytes", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix, connect } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const peer = connect();
		const empty = "/s/empty.jsonl";
		const present = "/s/present.jsonl";
		const absent = "/s/absent.jsonl";
		const body = `\uFEFF${serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t1" })}${SESSION_HEADER}`;
		const title: SessionTitleUpdate = { title: "Display", source: "user", updatedAt: "t2" };
		await storage.writeText(empty, "");
		await storage.writeText(present, body);
		await storage.updateSessionTitle(present, title);
		await storage.writeText(absent, "temporary\n");
		await storage.drain();
		// A peer removes only the physical key, leaving this store's loaded index stale.
		await peer.del(`${prefix}file:${absent}`);
		expect(storage.existsSync(absent)).toBe(true);

		const prefixBytes = 64;
		const heads = await storage.readStoredHeads([empty, absent, present], prefixBytes);
		expect(heads.has(absent)).toBe(false);
		expect(heads.get(empty)).toBe("");
		expect(heads.get(present)).toBe(Buffer.from(body).subarray(0, prefixBytes).toString("utf8"));

		const display = await storage.readTextHeads([present], prefixBytes);
		expect(display.get(present)).toBe(
			Buffer.from(serializeTitleSlot(title)).subarray(0, prefixBytes).toString("utf8"),
		);
	}, 30_000);

	it("refreshing loader reads preserve Redis read errors and missing-file results on the capped-small path", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const file = "/s/capped-errors.jsonl";
		const body = `${JSON.stringify({ type: "session", version: 3, id: "capped-read", cwd: "/work" })}\n`;
		await storage.writeText(file, body);
		await storage.drain();
		await client.set(`${prefix}title`, "wrong type");
		for (const read of [
			() => loadSessionFile(file, storage, { refresh: true }),
			() => visitSessionFile(file, storage, () => false, { refresh: true }),
			() => probeSessionFile(file, storage, { refresh: true }),
		])
			await expect(read()).rejects.toThrow("WRONGTYPE");
		expect(await client.get(`${prefix}file:${file}`)).toBe(body);
		expect(await client.get(`${prefix}title`)).toBe("wrong type");

		await client.del(`${prefix}title`, `${prefix}file:${file}`);
		expect((await loadSessionFile(file, storage, { refresh: true })).sourceSize).toBeNull();
		expect((await visitSessionFile(file, storage, () => false, { refresh: true })).sourceSize).toBeNull();
		expect((await probeSessionFile(file, storage, { refresh: true })).header).toBeUndefined();
		await expect(storage.readTextRefreshing!(file)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	// If this regresses, the history load of a resumed session on Redis fetches whole windows past its cut, or its
	// last character comes back split (decoded to U+FFFD), or a reader of a stored range gets bytes outside it.
	it("reads a stored range with a limit up to it exactly, fetching at most 3 bytes past it to keep a character whole", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		// Each window script's reply that fetched bytes: where its window ends, and whether its text holds them whole.
		const windows: Array<{ end: number; whole: boolean }> = [];
		const counting: RedisSessionStorageClient = {
			...recording(client, []),
			send: async (command, args) => {
				const reply = await client.send(command, args);
				const length = Array.isArray(reply) && reply.length > 1 ? Number(reply[2]) : 0;
				if (args[0]?.startsWith("-- OMP_READ_WINDOW") && length > 0 && Array.isArray(reply)) {
					// The window's first byte is its ARGV[1], after the key count and the keys: a client that may read
					// the derived keys passes nine of them, one limited to the base keys four.
					windows.push({
						end: Number(args[2 + Number(args[1])]) - Number(reply[5]) + length,
						whole: Buffer.byteLength(String(reply[4])) === length,
					});
				}
				return reply;
			},
		};
		const storage = await RedisSessionStorage.create({ client: counting, prefix });
		const results: unknown[] = [];
		const expected: unknown[] = [];
		for (const lead of [0, 1, 2, 3]) {
			// Four-byte characters after `lead` bytes: limits fall inside one at each of its bytes.
			const body = `${"a".repeat(lead)}${"😀".repeat(400_000)}\n`;
			const bytes = Buffer.from(body);
			const file = `/s/limited-${lead}.jsonl`;
			await storage.writeText(file, body);
			for (const [fromByte, limit] of [
				[0, 0],
				[0, 1],
				[0, lead + 2],
				[1, MiB + 1],
				[MiB + 2, 5],
				[bytes.length - 3, 10],
				[0, bytes.length],
				[bytes.length, 4],
			] as const) {
				windows.length = 0;
				const items = await Array.fromAsync(storage.readChunks(file, fromByte, "stored", limit));
				const read = Buffer.concat(items.filter((item): item is Uint8Array => item instanceof Uint8Array));
				const stop = Math.min(bytes.length, fromByte + limit);
				results.push({
					lead,
					fromByte,
					limit,
					start: items[0],
					equal: read.equals(bytes.subarray(fromByte, fromByte + limit)),
					withinThreeBytes: windows.every(window => window.end <= stop + 3),
					windowsWhole: windows.every(window => window.whole),
				});
				expected.push({
					lead,
					fromByte,
					limit,
					// The backend's start record (`SessionStorageChunksStart`): the title, the stored size and time.
					start: { title: undefined, stored: { size: bytes.length, mtimeMs: expect.any(Number) } },
					equal: true,
					withinThreeBytes: true,
					windowsWhole: true,
				});
			}
		}
		expect(results).toEqual(expected);
	}, 30_000);

	// If this regresses, a long session's bytes on Redis come back with a character split between two
	// chunks (the loaders then decode it wrong), or from the wrong offset.
	it("reads the stored bytes in windows of at most 1 MiB that start and end between characters, from any byte", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const results: unknown[] = [];
		const expected: unknown[] = [];
		for (const lead of [0, 1, 2, 3]) {
			// Four-byte characters after `lead` bytes: a window of 1 MiB ends inside one at each of its bytes.
			const body = `${"a".repeat(lead)}${"😀".repeat(600_000)}\n`;
			const bytes = Buffer.from(body);
			const file = `/s/chars-${lead}.jsonl`;
			await storage.writeText(file, body);
			for (const fromByte of [
				0,
				1,
				2,
				3,
				4,
				5,
				MiB + 1,
				MiB + 2,
				bytes.length - 2,
				bytes.length,
				bytes.length + 5,
			]) {
				const chunks = await Array.fromAsync(storage.readChunks(file, fromByte));
				results.push({
					lead,
					fromByte,
					equal: Buffer.concat(chunks).equals(bytes.subarray(fromByte)),
					bounded: chunks.every(chunk => chunk.byteLength <= MiB),
					// Every chunk after the first starts between characters, as every chunk ends.
					decodeWhole: chunks.slice(1).every(chunk => Buffer.from(new TextDecoder().decode(chunk)).equals(chunk)),
				});
				expected.push({ lead, fromByte, equal: true, bounded: true, decodeWhole: true });
			}
		}
		expect(results).toEqual(expected);
	}, 30_000);

	it("rejects a chunked read with ENOENT for a key another client deleted", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		await storage.writeText("/s/gone.jsonl", paddedBody("€"));
		await client.del(`${prefix}file:/s/gone.jsonl`);

		await expect(Array.fromAsync(storage.readChunks("/s/gone.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	it("refuses a title update for a removed session, reads it as missing under a title left at its path, and clears that title before an append starts a session there", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix, connect } = open(cleanup);
		const storage = await createLoaded({ client, prefix });
		const stale = await createLoaded({ client: connect(), prefix });
		const path = "/s/removed.jsonl";
		await storage.writeText(path, SESSION_HEADER);
		await stale.refresh();
		await storage.unlink(path);

		await expect(
			stale.updateSessionTitle(path, { title: "Too late", source: "user", updatedAt: "t2" }),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(await client.hget(`${prefix}title`, path)).toBeNull();

		// A title another build left at the path with no body.
		await client.hset(`${prefix}title`, path, JSON.stringify({ title: "Orphan", source: "user", updatedAt: "t2" }));
		// The store whose index still lists the session reads neither bytes nor that title there.
		expect(await readsOf(stale, path)).toEqual(GONE_READS);
		const writer = storage.openWriter(path);
		cleanup.defer(() => writer.close());
		await writer.append(SESSION_HEADER);
		await writer.close();

		expect(await client.hget(`${prefix}title`, path)).toBeNull();
		expect((await storage.readText(path)).split("\n")[0]).toBe(SESSION_HEADER.slice(0, -1));
	}, 30_000);
}

/**
 * A key prefix of the case's own on `url`'s server, and clients of it. `cleanup` closes each client as it is made,
 * then deletes the prefix's keys on a client of its own.
 */
function serverRedis(url: string, cleanup: AsyncDisposableStack): CaseRedis {
	const prefix = `omp-test:redis-session:${crypto.randomUUID()}:`;
	// Registered before any client, so it runs after they close.
	cleanup.defer(async () => {
		const cleaner = new RedisClient(url);
		try {
			const keys = (await cleaner.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await cleaner.send("DEL", keys);
		} finally {
			cleaner.close();
		}
	});
	const connect = (): CaseClient => {
		const client = new RedisClient(url);
		cleanup.defer(() => client.close());
		return client;
	};
	return { client: connect(), prefix, connect };
}

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

describe("RedisSessionStorage titles, moves and removals (fake)", () => {
	scriptCases(() => {
		const fake = createFakeRedis();
		return { client: fake, prefix: "omp:sessions:", connect: () => fake };
	});
});

describe.skipIf(!REDIS_URL)("RedisSessionStorage titles, moves and removals (Redis server)", () => {
	scriptCases(cleanup => serverRedis(REDIS_URL ?? "", cleanup));

	failedTitleWriteCase(async cleanup => {
		const { client, prefix, connect } = serverRedis(REDIS_URL ?? "", cleanup);
		let refuse = false;
		const send = client.send.bind(client);
		// A server has no hook that fails the script's first write, so the client refuses to send the script.
		client.send = (command, args) => {
			if (refuse && command === "EVAL" && String(args[0]).startsWith("-- OMP_UPDATE_TITLE")) {
				refuse = false;
				return Promise.reject(new Error("title write refused before it ran"));
			}
			return send(command, args);
		};
		return {
			storage: await createLoaded({ client, prefix }),
			peer: await createLoaded({ client: connect(), prefix }),
			refuseNextTitleWrite() {
				refuse = true;
			},
		};
	});

	it("lists a parked worker whose init lies past its first MiB without reading its transcript whole", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = serverRedis(REDIS_URL ?? "", cleanup);
		const calls: FakeRedisCall[] = [];
		const storage = await createLoaded({ client: recording(client, calls), prefix });
		const root = "/sessions/-project-/root.jsonl";
		const child = "/sessions/-project-/root/WindowWorker.jsonl";
		const timestamp = "2026-11-25T00:00:00.000Z";
		const header = () =>
			JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: crypto.randomUUID(),
				timestamp,
				cwd: "/project",
			});
		// A record of more than a MiB before the init, as a large tool output puts one, and 6 MiB after it.
		const pad = JSON.stringify({
			type: "custom",
			customType: "pad",
			id: "pad",
			parentId: null,
			timestamp,
			data: "p".repeat(1_536 * 1024),
		});
		const init = JSON.stringify({
			type: "session_init",
			id: "init",
			parentId: "pad",
			timestamp,
			systemPrompt: ["Review the change."],
			task: "Review the change.",
			tools: ["read"],
		});
		const turns = Array.from({ length: 6 }, (_, index) =>
			JSON.stringify({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? "init" : `m${index - 1}`,
				timestamp,
				message: { role: "user", content: "t".repeat(1024 * 1024), timestamp: index },
			}),
		);
		await storage.writeText(root, `${header()}\n`);
		await storage.writeText(child, `${[header(), pad, init, ...turns].join("\n")}\n`);
		calls.length = 0;

		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
		const childKey = `${prefix}file:${child}`;
		const fullReads = calls.filter(({ method, args }) => {
			const [command, scriptArgs] = args as [string, string[]];
			return (
				method === "send" &&
				command === "EVAL" &&
				scriptArgs[0]?.startsWith("-- OMP_READ_FULL") &&
				scriptArgs[2] === childKey
			);
		}).length;
		expect(fullReads).toBe(0);
		expect(registry.get("WindowWorker")?.activity).toBe("Review the change.");
	}, 30_000);

	it("keeps a U+FEFF that a read from an offset starts at, and ends a cut character in one U+FFFD", async () => {
		await using cleanup = new AsyncDisposableStack();
		const { client, prefix } = serverRedis(REDIS_URL ?? "", cleanup);
		const storage = await createLoaded({ client, prefix });
		const header = JSON.stringify({ type: "session", version: 3, id: "bom", timestamp: "t0", cwd: "/cwd" });
		const record = JSON.stringify({
			type: "custom",
			customType: "pad",
			id: "pad",
			parentId: null,
			data: "\uFEFFp€q",
		});
		const body = `${header}\n${record}\n`;
		const size = Buffer.byteLength(body);
		const rest = body.slice(body.indexOf("\uFEFF"));
		const euro = Buffer.byteLength(body.slice(0, body.indexOf("€")));
		await storage.writeText("/s/bom.jsonl", body);

		expect({
			from: await storage.readTextFrom("/s/bom.jsonl", size - Buffer.byteLength(rest)),
			tail: (await storage.readTextSlices("/s/bom.jsonl", 0, Buffer.byteLength(rest)))[1],
			// The roster's window read takes a trailing U+FFFD for a cut character and reads that character again.
			cut: await storage.readTextFrom("/s/bom.jsonl", euro, 2),
		}).toEqual({ from: { text: rest, size }, tail: rest, cut: { text: "\uFFFD", size } });
	}, 30_000);

	// The cases of chunked reads and staged rewrites, each on stores of one key prefix of its own.
	describe("chunked reads and staged rewrites", () => {
		let cleanup: AsyncDisposableStack;
		let server: CaseRedis;
		beforeEach(() => {
			cleanup = new AsyncDisposableStack();
			server = serverRedis(REDIS_URL ?? "", cleanup);
		}, 30_000);
		afterEach(() => cleanup.disposeAsync(), 30_000);
		/** One more store on the case's Redis and prefix, with the client it uses. */
		const open = async (): Promise<{ client: CaseClient; storage: RedisSessionStorage }> => {
			const client = server.connect();
			return { client, storage: await createLoaded({ client, prefix: server.prefix }) };
		};

		titledReadCases(async () => (await open()).storage);

		it("reads a byte window and the size in one script, and nothing of a deleted key", async () => {
			const { client, storage } = await open();
			const body = "line one\nline two €\nline three\n";
			const bytes = Buffer.from(body);
			await storage.writeText("/s/w.jsonl", body);

			expect(await storage.readTextFrom("/s/w.jsonl", 9, 13)).toEqual({ text: "line two €\n", size: bytes.length });
			expect(await storage.readTextFrom("/s/w.jsonl", 9)).toEqual({
				text: bytes.subarray(9).toString(),
				size: bytes.length,
			});
			expect(await storage.readTextFrom("/s/w.jsonl", 9, 0)).toEqual({ text: "", size: bytes.length });
			await client.send("DEL", [`${server.prefix}file:/s/w.jsonl`]);
			await expect(storage.readTextFrom("/s/w.jsonl", 0, 4)).rejects.toMatchObject({ code: "ENOENT" });
		}, 30_000);

		// If this regresses, a full rewrite on a Redis server leaves its session expiring with the
		// staging key's time to live, splits a character between parts, leaves staging keys behind, or
		// replaces a session another client changed meanwhile.
		it("swaps a streamed rewrite in from its staging key, and a refused one deletes the key and leaves the session", async () => {
			const { client, storage } = await open();
			const other = await open();
			// About 2.7 MB of three-byte characters: several parts, cut between characters.
			const lines = rewriteLines("€".repeat(300_000), 3);
			const body = lines.join("");
			await storage.writeText("/s/r.jsonl", "old\n");

			await storage.writeLinesAtomic("/s/r.jsonl", lines, { expectedSize: 4 });

			expect({
				stored: await client.get(`${server.prefix}file:/s/r.jsonl`),
				ttl: await client.send("PTTL", [`${server.prefix}file:/s/r.jsonl`]),
				title: JSON.parse(String(await client.hget(`${server.prefix}title`, "/s/r.jsonl"))).title,
				staging: await client.send("KEYS", [`${server.prefix}staging:*`]),
			}).toEqual({ stored: body, ttl: -1, title: JSON.parse(lines[0] ?? "{}").title, staging: [] });

			await other.storage.refresh();
			await other.storage.writeText("/s/r.jsonl", "theirs\n");
			await expect(
				storage.writeLinesAtomic("/s/r.jsonl", rewriteLines("stale"), { expectedSize: Buffer.byteLength(body) }),
			).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect({
				stored: await client.get(`${server.prefix}file:/s/r.jsonl`),
				staging: await client.send("KEYS", [`${server.prefix}staging:*`]),
			}).toEqual({ stored: "theirs\n", staging: [] });
		}, 30_000);

		// If this regresses, a resume of a session another process keeps appending to fails as raced,
		// or ends inside a line the read never finished.
		it("yields exactly the body its first window saw when another client appends between two windows", async () => {
			const { storage } = await open();
			const other = await open();
			const before = paddedBody("€");
			await storage.writeText("/s/grow.jsonl", before);
			await other.storage.refresh();
			const later = `${JSON.stringify({ type: "custom", customType: "pad", id: "q", parentId: null, data: "c".repeat(MiB) })}\n`;

			const outcome = await racedRead(
				storage,
				"/s/grow.jsonl",
				0,
				async () => {
					const writer = other.storage.openWriter("/s/grow.jsonl", { flags: "a" });
					await writer.append(later);
					await writer.close();
					await other.storage.drain();
				},
				{ "old body": Buffer.from(before), "old body and the appended line": Buffer.from(before + later) },
			);

			expect(outcome).toBe("old body");
		}, 30_000);

		// The scripts of omp's writes before the generation hash.
		const earlierScript = async (script: string, path: string, value: string, mtimeMs: string): Promise<void> => {
			const { client } = await open();
			await client.send("EVAL", [
				script,
				"2",
				`${server.prefix}file:${path}`,
				`${server.prefix}meta`,
				value,
				path,
				mtimeMs,
			]);
		};
		racedRewriteCases(open, {
			write: (path, body, mtimeMs) =>
				earlierScript(
					'redis.call("SET", KEYS[1], ARGV[1]) redis.call("HSET", KEYS[2], ARGV[2], ARGV[3]) return 1',
					path,
					body,
					mtimeMs,
				),
			append: (path, line, mtimeMs) =>
				earlierScript(
					'local size = redis.call("APPEND", KEYS[1], ARGV[1]) redis.call("HSET", KEYS[2], ARGV[2], ARGV[3]) return size',
					path,
					line,
					mtimeMs,
				),
			setTitle: async (path, raw) => {
				const key = `${server.prefix}title`;
				await server.connect().send(raw === null ? "HDEL" : "HSET", raw === null ? [key, path] : [key, path, raw]);
			},
		});

		// If this regresses, a reader that stops early (a header probe, the Agent Hub roster) keeps
		// the head of one body and the next window of another without a word.
		it("fails a read meant to stop after two windows at the second, before yielding it, when a rewrite lands between them", async () => {
			const { storage } = await open();
			const other = await open();
			await storage.writeText("/s/stopped.jsonl", paddedBody("€"));
			await other.storage.refresh();

			const chunks: Uint8Array[] = [];
			const error = await (async () => {
				for await (const chunk of storage.readChunks("/s/stopped.jsonl")) {
					chunks.push(chunk);
					if (chunks.length === 1) await other.storage.writeText("/s/stopped.jsonl", paddedBody("₤"));
					if (chunks.length === 2) break;
				}
			})().then(
				() => undefined,
				(err: unknown) => err,
			);

			expect({ chunks: chunks.length, error }).toEqual({ chunks: 1, error: expect.any(SessionReadConflictError) });
		}, 30_000);
	});

	// Each Redis glob construct in a prefix, with the SCAN MATCH pattern Redis parses as that prefix literally.
	// Outside a character class, the closing bracket may be literal or redundantly escaped.
	for (const [prefix, match] of [
		["project*:", ["project\\*:file:*"]],
		["project?:", ["project\\?:file:*"]],
		["project[qa]:", ["project\\[qa]:file:*", "project\\[qa\\]:file:*"]],
		["project\\:", ["project\\\\:file:*"]],
	] as ReadonlyArray<readonly [string, readonly string[]]>) {
		it(`refresh sends SCAN MATCH for literal prefix ${prefix}`, async () => {
			const prefixed = await RedisSessionStorage.create({ client: redis, prefix });
			redis.calls.length = 0;
			await prefixed.refresh();
			const scans = redis.calls.filter(call => call.method === "scan");
			expect(scans).toHaveLength(1);
			expect(match).toContain(String(scans[0].args[scans[0].args.indexOf("MATCH") + 1]));
		});
	}
});
