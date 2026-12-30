/**
 * Another writer (an older build, another tool) can leave the last record of a session whole but without its line
 * end. The next append after an open, or after a read again under the claim, must land on its own line on every
 * store: the stored transcript keeps every byte it held, gains that line end, and each line parses as one record.
 * The open's own read tells whether the session ends with a line end, so nothing reads that byte again.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { KiB } from "./resume-tail-fixture";
import { type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

type StoreKind = "file" | "sqlite" | "postgres" | "mysql" | "redis";
const STORES: { kind: StoreKind; url: string | undefined }[] = [
	{ kind: "file", url: "file" },
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
];
const SQL_STORES = STORES.filter(each => each.kind === "sqlite" || each.kind === "postgres" || each.kind === "mysql");

/**
 * The reader (`storage`) and another writer of the same store. `publish` writes a whole session, `append` writes at
 * the end of a path as another writer does (a store of its own on SQL and Redis), and `stored` reads the store's own
 * bytes of a path.
 */
interface Stores {
	writer: SessionStorage;
	storage: SessionStorage;
	publish(file: string, text: string): Promise<void>;
	append(file: string, text: string): Promise<void>;
	stored(file: string): Promise<string>;
}

/** `claims`: the SQL stores claim sessions. */
async function openStores(
	kind: StoreKind,
	url: string | undefined,
	cleanup: AsyncDisposableStack,
	claims: boolean,
): Promise<Stores> {
	if (kind === "file") {
		return {
			writer: new FileSessionStorage(),
			storage: new FileSessionStorage(),
			publish: async (file, text) => {
				fs.writeFileSync(`${file}.next`, text);
				fs.renameSync(`${file}.next`, file);
			},
			append: async (file, text) => {
				fs.appendFileSync(file, text);
			},
			stored: async file => fs.readFileSync(file, "utf8"),
		};
	}
	let open: () => Promise<SessionStorage>;
	let db: LeaseDb | undefined;
	if (kind === "redis") {
		const client = new RedisClient(url ?? "");
		const prefix = `omp-line-end:${crypto.randomUUID()}:`;
		cleanup.defer(() => client.close());
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
		open = () => RedisSessionStorage.create({ client, prefix });
	} else {
		const lease = await openLeaseDb(kind, url ?? "");
		db = lease;
		cleanup.defer(() => lease[Symbol.asyncDispose]());
		open = () => lease.open({ claims });
	}
	const writer = await open();
	const storage = await open();
	const check = await open();
	cleanup.defer(async () => {
		await storage.drain?.();
		await writer.drain?.();
		await check.drain?.();
	});
	return {
		writer,
		storage,
		publish: async (file, text) => {
			await writer.writeText(file, text);
			await writer.drain?.();
		},
		append: async (file, text) => {
			const other = await open();
			try {
				await other.refresh?.({ paths: [file] });
				const handle = other.openWriter(file);
				try {
					await handle.append(text);
				} finally {
					await handle.close();
				}
			} finally {
				await other.drain?.();
			}
		},
		stored: async file => {
			if (db) return (await db.row(file))?.content ?? "";
			await check.refresh?.({ paths: [file] });
			const read = await check.readText(file, "stored");
			return typeof read === "string" ? read : read.text;
		},
	};
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Over 1 MiB with a compaction, so an open reads it from the compaction's cut; returns its path. */
async function seedCut(storage: SessionStorage, cwd: string, sessionDir: string): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("start"));
	manager.appendMessage(reply("planned"));
	const padded: string[] = [];
	for (let n = 0; n < 400; n++) {
		const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
		padded.push(manager.appendMessage(n % 2 === 0 ? userTurn(text) : reply(text)));
	}
	manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage(userTurn("the last request"));
	manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await storage.drain?.();
	return file;
}

/** Over 8 MiB with no compaction, so an open reads it whole as a stream of chunks; returns its stored text. */
function streamedTranscript(sid: string, cwd: string): string {
	const timestamp = "2026-11-17T00:00:00.000Z";
	const lines = [JSON.stringify({ type: "session", version: 3, id: sid, timestamp, cwd })];
	const text = "s".repeat(4 * KiB);
	for (let n = 1; n <= 2200; n++) {
		const parentId = n === 1 ? null : `m${n - 1}`;
		const message = { role: "user", content: text, timestamp: n };
		lines.push(JSON.stringify({ type: "message", id: `m${n}`, parentId, timestamp, message }));
	}
	return `${lines.join("\n")}\n`;
}

/**
 * Count the reads `storage` makes from now on: `byteReads`, of one byte, as of the byte a session ends with, and
 * `chunkedReads`, of a session from its first byte as a stream of chunks.
 */
function spyReads(storage: SessionStorage): { byteReads: number; chunkedReads: number } {
	const seen = { byteReads: 0, chunkedReads: 0 };
	const target = storage as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
	const wrap = (name: string, counted: (args: unknown[]) => keyof typeof seen | undefined): void => {
		const original = target[name];
		if (!original) return;
		target[name] = (...args: unknown[]) => {
			const kind = counted(args);
			if (kind) seen[kind]++;
			return original.apply(storage, args);
		};
	};
	wrap("readTextRangeSync", ([, start, end]) => (Number(end) - Number(start) === 1 ? "byteReads" : undefined));
	wrap("readBytesRange", ([, , bytes]) => (bytes === 1 ? "byteReads" : undefined));
	wrap("readTextSlices", ([, prefix, suffix]) => (prefix === 0 && suffix === 1 ? "byteReads" : undefined));
	wrap("readChunks", ([, from]) => (!from ? "chunkedReads" : undefined));
	wrap("readChunksRefreshing", () => "chunkedReads");
	return seen;
}

/** What `work` came to: "resolved", or its error's name and message. */
function settled(work: Promise<unknown> | undefined): Promise<string> {
	return Promise.resolve(work).then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

/**
 * How the stored `text` reads as JSONL: its lines that do not parse as one record (a joined pair among them), the ids
 * of the lines that do, the parent of `added`, and whether it ends with a line end. `loaded`: the ids the session
 * loader reads, and its malformed records.
 */
function readBack(text: string, added: string) {
	const ids: unknown[] = [];
	let unparsed = 0;
	let parent: unknown;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row: unknown = JSON.parse(line);
			if (!isRecord(row)) throw new Error("not a record");
			ids.push(row.id);
			if (row.id === added) parent = row.parentId;
		} catch {
			unparsed++;
		}
	}
	const loaded = parseSessionContent(text);
	return {
		unparsed,
		ids,
		parent,
		ended: text.endsWith("\n"),
		loaded: { ids: loaded.entries.map(entry => entry.id), malformed: loaded.malformedRecords },
	};
}

describe("the next append after an open of a session whose last record has no line end", () => {
	let tempDir: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@omp-line-end-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});
	afterAll(() => {
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/**
	 * A plain open of a session whose last record is whole but has no line end: a session read whole, one of over
	 * 8 MiB read whole as a stream of chunks, and one read from its compaction's cut. The next append lands on its own
	 * line: the stored bytes are what they were, that line end, and the appended record, which follows the leaf read.
	 * The open's read tells that the session ends without a line end, so neither the open nor the append reads that
	 * byte again. SQL stores claim the session in one case and not in the other.
	 */
	for (const store of STORES) {
		for (const read of ["whole", "streamed", "cut"] as const) {
			const claimCases = store.kind === "file" || store.kind === "redis" ? [true] : [true, false];
			for (const claims of claimCases) {
				// A SQL store reads a session from its cut only under a claim.
				if (read === "cut" && !claims) continue;
				const claimed = claimCases.length === 1 ? "" : claims ? ", with claims" : ", without claims";
				// A store that reads its rows afresh on an open (Redis) reads a session whole, never from its cut.
				it.skipIf(!store.url || (read === "cut" && store.kind === "redis"))(
					`${store.kind}${claimed}: the first append after a ${read} read lands on its own line, and no byte is read again`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-line-end-open-");
						const stores = await openStores(store.kind, store.url, cleanup, claims);
						fs.mkdirSync(dir.join("sessions"));
						const sid = "a1234567-1234-1234-1234-123456789abc";
						let file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
						if (read === "cut") file = await seedCut(stores.writer, dir.path(), dir.join("sessions"));
						else if (read === "streamed") await stores.publish(file, streamedTranscript(sid, dir.path()));
						else await stores.publish(file, transcript(sid, "AAAA", dir.path()));
						const ended = await stores.stored(file);
						const unended = ended.slice(0, -1);
						await stores.publish(file, unended);
						const before = await stores.stored(file);
						const reads = spyReads(stores.storage);
						const manager = await SessionManager.open(file, undefined, stores.storage, {
							suppressBreadcrumb: true,
						});
						try {
							const leaf = manager.getLeafId();
							const fromCut = !manager.isHistoryLoaded();
							const streamed = reads.chunkedReads > 0 && Buffer.byteLength(before) >= 8 * 1024 * KiB;
							const added = manager.appendMessage(userTurn("the next turn"));
							const flushed = await settled(manager.flush());
							await stores.storage.drain?.();
							const after = await stores.stored(file);
							const back = readBack(after, added);
							const seen = {
								unended: ended.endsWith("\n") && before === unended,
								fromCut,
								streamed: read === "cut" ? null : streamed,
								flushed,
								byteReads: reads.byteReads,
								kept: after.startsWith(`${before}\n`),
								unparsed: back.unparsed,
								ended: back.ended,
								last: back.ids.at(-2) === leaf && back.ids.at(-1) === added,
								parent: back.parent === leaf,
								loaded: back.loaded.malformed === 0 && back.loaded.ids.slice(-2).join() === `${leaf},${added}`,
							};
							expect(seen, JSON.stringify(seen)).toEqual({
								// The controls that the stored session lost its last line end, and of the read the open made.
								unended: true,
								fromCut: read === "cut",
								streamed: read === "cut" ? null : read === "streamed",
								flushed: "resolved",
								byteReads: 0,
								kept: true,
								unparsed: 0,
								ended: true,
								last: true,
								parent: true,
								loaded: true,
							});
						} finally {
							await manager.close();
						}
					},
					read === "whole" ? 45_000 : 120_000,
				);
			}
		}
	}

	/**
	 * A frontier no read told the line end of: here a state restored with that line end unknown, as a snapshot made
	 * elsewhere can hold it. The next append reads the byte the session ends with, and lands on its own line.
	 */
	for (const store of STORES) {
		it.skipIf(!store.url)(
			`${store.kind}: the first append after a frontier with no line end told reads that byte and lands on its own line`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				using dir = TempDir.createSync("@omp-line-end-untold-");
				const stores = await openStores(store.kind, store.url, cleanup, true);
				fs.mkdirSync(dir.join("sessions"));
				const sid = "a1234567-1234-1234-1234-123456789abc";
				const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
				await stores.publish(file, transcript(sid, "AAAA", dir.path()).slice(0, -1));
				const before = await stores.stored(file);
				const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
				try {
					const leaf = manager.getLeafId();
					const snapshot = manager.captureState();
					const told = snapshot.durable?.readEnd?.lineEnd;
					const durable = snapshot.durable && {
						...snapshot.durable,
						readEnd: snapshot.durable.readEnd && { size: snapshot.durable.readEnd.size, lineEnd: undefined },
					};
					manager.restoreState({ ...snapshot, durable });
					const reads = spyReads(stores.storage);
					const added = manager.appendMessage(userTurn("the next turn"));
					const flushed = await settled(manager.flush());
					await stores.storage.drain?.();
					const after = await stores.stored(file);
					const back = readBack(after, added);
					const seen = {
						told,
						unended: !before.endsWith("\n"),
						flushed,
						read: reads.byteReads > 0,
						kept: after.startsWith(`${before}\n`),
						unparsed: back.unparsed,
						ended: back.ended,
						last: back.ids.at(-2) === leaf && back.ids.at(-1) === added,
						loaded: back.loaded.malformed === 0 && back.loaded.ids.slice(-2).join() === `${leaf},${added}`,
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						// The controls that the open's read told the line end, and that the stored session has none.
						told: false,
						unended: true,
						flushed: "resolved",
						read: true,
						kept: true,
						unparsed: 0,
						ended: true,
						last: true,
						loaded: true,
					});
				} finally {
					await manager.close();
				}
			},
			45_000,
		);
	}

	/**
	 * Another writer appends a record (`m2`, after `m1`) without its line end once the open returned. The next append
	 * follows a read again of what the store holds, and every record stays whole, each on its own line. Redis takes an
	 * append with no check of the size it holds, so the manager never sees the other writer's record there: the row
	 * runs on the stores that check it.
	 */
	for (const store of STORES) {
		it.skipIf(!store.url || store.kind === "redis")(
			`${store.kind}: the first append after another writer appended a record with no line end lands on its own line`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				using dir = TempDir.createSync("@omp-line-end-append-");
				const stores = await openStores(store.kind, store.url, cleanup, true);
				const sid = "a1234567-1234-1234-1234-123456789abc";
				fs.mkdirSync(dir.join("sessions"));
				const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
				const a = transcript(sid, "AAAA", dir.path());
				const m2 = JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2026-11-17T00:00:01.000Z",
					message: { role: "user", content: "the other writer's turn", timestamp: 2 },
				});
				await stores.publish(file, a);
				const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
				try {
					await stores.append(file, m2);
					const before = await stores.stored(file);
					const added = manager.appendMessage(userTurn("the next turn"));
					const flushed = await settled(manager.flush());
					await stores.storage.drain?.();
					const back = readBack(await stores.stored(file), added);
					const seen = {
						unended: before === `${a}${m2}`,
						flushed,
						unparsed: back.unparsed,
						ended: back.ended,
						kept: ["m1", "m2", added].every(id => back.ids.includes(id)),
						loaded: back.loaded.malformed === 0 && ["m1", "m2", added].every(id => back.loaded.ids.includes(id)),
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						// The control that the other writer's record has no line end.
						unended: true,
						flushed: "resolved",
						unparsed: 0,
						ended: true,
						kept: true,
						loaded: true,
					});
				} finally {
					await manager.close();
				}
			},
			45_000,
		);
	}

	/**
	 * B, of A's size, whose leaf has another id (`m2` for `m1`) and whose last record has no line end, published over A
	 * once the open returned. B no longer holds A's entry, so the claim leaves B untouched, and the next append lands
	 * after A's leaf, on its own line, in the sibling the session goes on in.
	 */
	for (const store of [STORES[0]!, ...SQL_STORES]) {
		it.skipIf(!store.url)(
			`${store.kind}: the first append after B, of A's size, with no last line end replaced A lands on its own line in a sibling`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				using dir = TempDir.createSync("@omp-line-end-replaced-");
				const stores = await openStores(store.kind, store.url, cleanup, true);
				const sid = "a1234567-1234-1234-1234-123456789abc";
				fs.mkdirSync(dir.join("sessions"));
				const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
				const a = transcript(sid, "AAAA", dir.path());
				const b = transcript(sid, "BBBBB", dir.path()).replace('"id":"m1"', '"id":"m2"').slice(0, -1);
				await stores.publish(file, a);
				const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
				const notices: string[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice.reason));
				try {
					await stores.publish(file, b);
					const disk = await stores.stored(file);
					const added = manager.appendMessage(userTurn("the next turn"));
					const flushed = await settled(manager.flush());
					await stores.storage.drain?.();
					const target = manager.getSessionFile()!;
					const back = readBack(await stores.stored(target), added);
					const seen = {
						sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
						disk: disk === b,
						flushed,
						notices,
						left: target !== file,
						journal: (await stores.stored(file)) === b ? "untouched" : "changed",
						unparsed: back.unparsed,
						ended: back.ended,
						parent: back.parent,
						kept: back.ids.includes("m1") && !back.ids.includes("m2"),
						loaded: back.loaded.malformed === 0 && back.loaded.ids.slice(-2).join() === `m1,${added}`,
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						// The controls that B is of A's size and that B landed before the append.
						sameSize: true,
						disk: true,
						flushed: "resolved",
						notices: ["replaced"],
						left: true,
						journal: "untouched",
						unparsed: 0,
						ended: true,
						parent: "m1",
						kept: true,
						loaded: true,
					});
				} finally {
					await manager.close();
				}
			},
			45_000,
		);
	}
});
