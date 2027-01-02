/**
 * Under SQL session storage a blob a session references and cannot draw
 * again is kept in `<table>_blobs` as well as in the local blob store, so a
 * session resumed where that store is gone (a new machine, a new pod) gets
 * its images back. A blob lands, outside every session's write fence, before
 * the transcript write that names it. Snapcompact frames stay out of the
 * table: their archive's text draws them again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	loadSessionMessagesReadOnly,
	resolveBlobRefsInEntriesSync,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { entryRecordText } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import {
	BLOB_PART_DEPTH,
	SessionRenameRaceError,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { __saveDirsForTests, getBlobsDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { SQL } from "bun";
import {
	DB_NOW,
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const ID = "01a1f400-0000-7000-8000-000000000001";
/** An image payload long enough for persistence to put it in the blob store. */
const IMAGE_BYTES = Buffer.alloc(4096, 7);
const IMAGE = IMAGE_BYTES.toString("base64");
const IMAGE_HASH = sha256(IMAGE_BYTES);
const BLOB_REF = /blob:sha256:([0-9a-f]{64})/g;
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;
/** A sweep grace under which no blob row is old (a century), so the sweep only drops dangling references. */
const NO_BLOB_IS_OLD = 100 * 365 * 86_400_000;
/**
 * A statement that inserts reference rows, whatever the dialect quotes its table name with: a reference insert, or
 * PostgreSQL's append statement, which inserts an append's references with its parts.
 */
const REF_INSERT = /(?:^|\breferenced AS \()INSERT INTO \S*_refs\b/;
/** The drop of one session path's reference rows (not a sweep's, nor the drop of those under a directory). */
const REF_DELETE = /^DELETE FROM \S*_refs WHERE path = /;
/** A write's shared lock on the blob rows it names, before it touches the reference table. */
const BLOB_SHARE_LOCK = /^SELECT sha256 FROM \S*_blobs WHERE .* (?:FOR SHARE|LOCK IN SHARE MODE)$/;
/** An exclusive lock on blob rows. */
const BLOB_EXCLUSIVE_LOCK = /^SELECT sha256 FROM \S*_blobs WHERE .* FOR UPDATE$/;
/** The index hint of a directory delete's lock of session rows on MySQL and MariaDB, as a pattern. */
const FORCED = "(?: FORCE INDEX \\(PRIMARY\\))?";
/** The move of a path's parts to another path (on MySQL and MariaDB with the primary key forced). */
const PARTS_RENAME = /^UPDATE \S*_parts(?: FORCE INDEX \(PRIMARY\))? SET path\b/;

function sha256(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

function imageTurn(text: string) {
	return {
		role: "user" as const,
		content: [
			{ type: "text" as const, text },
			{ type: "image" as const, data: IMAGE, mimeType: "image/png" },
		],
		timestamp: 1,
	};
}

/** `client`, whose first `times` statements `pattern` matches fail as a reset connection does. */
function failing(client: SqlSessionStorageClient, pattern: RegExp, times: number): SqlSessionStorageClient {
	let failed = 0;
	const check = (query: string): void => {
		if (failed >= times || !pattern.test(query)) return;
		failed++;
		throw new Error("Connection reset by peer (injected)");
	};
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			check(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		async unsafe(query, values) {
			check(query);
			return client.unsafe(query, values);
		},
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/**
 * `client`, adding to `into` each statement of its transactions that the database rolled back for a conflict the
 * store runs again: a deadlock, or MariaDB's write conflict (error 1020, "Record has changed since last read").
 */
function deadlockLog(client: SqlSessionStorageClient, into: string[]): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			try {
				return await executor.unsafe(query, values);
			} catch (err) {
				if (err instanceof Error && /deadlock|record has changed since last read/i.test(err.message)) {
					into.push(query.slice(0, 80));
				}
				throw err;
			}
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** One statement a tracked client has sent and has no answer to yet. */
interface InFlight {
	query: string;
	at: number;
	connection: number;
}

/** A MySQL-family client with the statements its transactions have in flight. */
interface InFlightClient {
	client: SqlSessionStorageClient;
	/** The latest statement in flight, and how long it has been. */
	waiting(): { query: string; ms: number; connection: number } | undefined;
	/** Every statement in flight. */
	inFlight(): InFlight[];
}

/**
 * `client` (MySQL or MariaDB), and the statements of its transactions it waits on: every one sent whose answer has
 * not come, each with the server's id of the connection it runs on. Each transaction first reads `CONNECTION_ID()`,
 * which reads no table, so it opens no read view and takes no lock.
 */
function inFlightClient(client: SqlSessionStorageClient): InFlightClient {
	const sent = new Set<InFlight>();
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let connection: number | undefined;
		return {
			async unsafe(query, values) {
				if (connection === undefined) {
					const [row] = (await executor.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id?: unknown }>;
					connection = Number(row?.id);
				}
				const mine = { query, at: performance.now(), connection };
				sent.add(mine);
				try {
					return await executor.unsafe(query, values);
				} finally {
					sent.delete(mine);
				}
			},
		};
	};
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, wrap),
		},
		waiting: () => {
			const latest = [...sent].at(-1);
			return latest
				? { query: latest.query, ms: performance.now() - latest.at, connection: latest.connection }
				: undefined;
		},
		inFlight: () => [...sent],
	};
}

/** What a statement of a rename or delete waits in: its locking read ("lock"), its `UPDATE`, or the statement. */
function waitedIn(query: string): string {
	if (/^UPDATE\b/i.test(query)) return "update";
	if (/\bFOR UPDATE$/i.test(query)) return "lock";
	return query.slice(0, 80);
}

/**
 * Waits until the server reports a transaction of `tracked` in `LOCK WAIT` on its own connection, and answers the
 * statement it waits in (see {@link waitedIn}). Once `settled` has settled first, answers "none"; once `ms` have passed
 * first, answers "none" with what it saw: the statements in flight by connection, and every transaction on the
 * server with its connection, state and statement. The 2.5 s default answers at its first read (about 150 ms) when
 * the wait is there, and leaves the named answer inside bun's 5 s bound for a case on a slow node.
 */
async function lockWaitOf(
	db: LeaseDb,
	tracked: InFlightClient | undefined,
	settled: Promise<unknown>,
	ms = 2500,
): Promise<string> {
	let done = false;
	settled.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	const until = Date.now() + ms;
	let seen: Array<{ id?: unknown; state?: unknown; query?: unknown }> = [];
	while (Date.now() < until && !done) {
		// InnoDB answers INFORMATION_SCHEMA.INNODB_TRX from a cache it refills only when nothing read it in the last
		// 100 ms (can_cache_be_updated: MySQL 8.4.13 trx0i_s.cc:681-699, MariaDB 11.4 and 11.8 trx0i_s.cc:958-970),
		// so reads closer than that see the same old rows: 150 ms apart.
		await Bun.sleep(150);
		if (done) break;
		seen = (await db.sql(
			"SELECT trx_mysql_thread_id AS id, trx_state AS state, LEFT(trx_query, 60) AS query FROM information_schema.INNODB_TRX",
		)) as typeof seen;
		const waitingThreads = seen.filter(row => row.state === "LOCK WAIT").map(row => Number(row.id));
		const waiting = (tracked?.inFlight() ?? []).find(entry => waitingThreads.includes(entry.connection));
		if (waiting) return waitedIn(waiting.query);
	}
	if (done) return "none";
	const sent = (tracked?.inFlight() ?? []).map(entry => `${entry.connection}: ${entry.query.slice(0, 60)}`);
	const server = seen.map(row => `${String(row.id)} ${String(row.state)}: ${String(row.query)}`);
	return `none (in flight: ${JSON.stringify(sent)}; server: ${JSON.stringify(server)})`;
}

async function blobHashes(db: LeaseDb): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
}

/** The image's blob row's `created_ms`: a row deleted and landed again gets a new one. */
async function blobCreatedMs(db: LeaseDb): Promise<number> {
	const [row] = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 = @1`, [IMAGE_HASH]);
	return Number(row?.created_ms);
}

async function ageBlobs(db: LeaseDb): Promise<void> {
	await db.sql(`UPDATE ${db.table}_blobs SET created_ms = 0`);
}

/** Make the blob row of `hash` `ageMs` old by the database's clock, which the store judges a row's age by. */
async function stampAge(db: LeaseDb, hash: string, ageMs: number): Promise<void> {
	const now = DB_NOW[db.adapter];
	await db.sql(`UPDATE ${db.table}_blobs SET created_ms = ${now} - @1 WHERE sha256 = @2`, [ageMs, hash]);
}

/**
 * Keep a read view open on a connection of its own, so InnoDB purges no row a
 * delete marks after it, until the returned function runs (any number of times).
 */
async function holdPurge(db: LeaseDb): Promise<() => Promise<void>> {
	const holder = new SQL(db.dsn);
	const opened = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const held = holder.transaction(async transaction => {
		await transaction.unsafe(`SELECT COUNT(*) AS n FROM ${db.table}`);
		opened.resolve();
		await release.promise;
	});
	held.catch((err: unknown) => opened.reject(err));
	await opened.promise;
	let ended: Promise<void> | undefined;
	return () => {
		release.resolve();
		ended ??= held.then(
			() => holder.end(),
			() => holder.end(),
		);
		return ended;
	};
}

/** `size` bytes of an image, distinct for each `seed`. */
function imageBytes(seed: number, size = 4096): Buffer {
	const data = Buffer.alloc(size);
	for (let index = 0; index < size; index++) data[index] = (index * 31 + seed * 17) % 251;
	return data;
}

/** Store `data` through `storage`'s own writer, which parts it when it is larger than the store's `maxBlobBytes`. */
async function storeBlob(storage: SqlSessionStorage, data: Buffer): Promise<string> {
	storage.blobTier.store(sha256(data), data, "image/png");
	await storage.drain();
	return sha256(data);
}

/** The keys the row of `hash` lists, in order: none for a row that holds its blob whole. */
async function partKeys(db: LeaseDb, hash: string): Promise<string[]> {
	const [row] = await db.sql(`SELECT content, byte_len FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
	const content = Buffer.from(row?.content as Uint8Array);
	if (Number(row?.byte_len) === content.byteLength) return [];
	return content.toString("latin1").match(/[0-9a-f]{64}/g) ?? [];
}

/** The part keys `blob:sha256:<hash>` references, in `sha256` order. */
async function partRefs(db: LeaseDb, hash: string): Promise<string[]> {
	const rows = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1 ORDER BY sha256`, [
		`blob:sha256:${hash}`,
	]);
	return rows.map(row => String(row.sha256));
}

/**
 * `client` holding the root insert of `hash` (the blob row's own insert, not a part's) until `release` resolves;
 * `reached` resolves when it starts to wait.
 */
function holdRootInsert(hash: string) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const hold = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			if (!held && BLOB_INSERT.test(query) && values?.[0] === hash) {
				held = true;
				reached.resolve();
				return release.promise.then(() => executor.unsafe(query, values));
			}
			return executor.unsafe(query, values);
		},
	});
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: hold(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(hold(transaction))),
		reserve: client.reserve
			? async () => {
					const reserved = await (client.reserve as () => Promise<SqlSessionStorageReservedConnection>)();
					return { ...hold(reserved), release: () => reserved.release(), close: () => reserved.close() };
				}
			: undefined,
		end: () => client.end?.() ?? Promise.resolve(),
	});
	return { wrap, reached: reached.promise, release: () => release.resolve() };
}

/**
 * 640 bytes of image with a part at a limit of 320 that sorts before the blob's own key, so an insert that goes
 * down its keys in order stages that part before it inserts the blob's row: the first such seed from 41.
 */
function partBeforeRoot(): Buffer {
	let seed = 41;
	let data = imageBytes(seed, 640);
	while (![0, 320].some(start => sha256(data.subarray(start, start + 320)) < sha256(data))) {
		data = imageBytes(++seed, 640);
	}
	return data;
}

/** An insert's look for the row of `hash` (the blob's own row, before any part), which takes no lock. */
function isRootLook(query: string, values: readonly unknown[] | undefined, hash: string): boolean {
	return (
		/^SELECT sha256, byte_len FROM \S*_blobs WHERE sha256 IN \(/.test(query) &&
		values?.length === 1 &&
		values[0] === hash
	);
}

/**
 * `client` calling `step` before each statement it sends (alone, in a transaction, or on a reserved connection);
 * the statement waits for the promise `step` returns, if any, and is not sent if it rejects. `failed` gets each
 * error a statement meets.
 */
function scriptClient(
	step: (query: string, values: readonly unknown[] | undefined) => Promise<void> | undefined,
	failed: (error: unknown) => void = () => {},
) {
	const script = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			const wait = step(query, values);
			const sent = wait ? wait.then(() => executor.unsafe(query, values)) : executor.unsafe(query, values);
			return sent.catch(error => {
				failed(error);
				throw error;
			});
		},
	});
	return (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: script(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(script(transaction))),
		reserve: client.reserve
			? async () => {
					const reserved = await (client.reserve as () => Promise<SqlSessionStorageReservedConnection>)();
					return { ...script(reserved), release: () => reserved.release(), close: () => reserved.close() };
				}
			: undefined,
		end: () => client.end?.() ?? Promise.resolve(),
	});
}

/** A deadlock as each server reports it: MySQL's and MariaDB's errno 1213, PostgreSQL's SQLSTATE 40P01. */
function isDeadlock(error: unknown): boolean {
	const errno = (error as { errno?: unknown } | undefined)?.errno;
	return errno === 1213 || errno === "40P01";
}

/** The bytes `storage` reads back for each of `hashes` the table holds. */
async function readBack(storage: SqlSessionStorage, hashes: readonly string[]): Promise<Map<string, Buffer>> {
	const read = new Map<string, Buffer>();
	await storage.blobTier.read(hashes, async (hash, data) => {
		read.set(hash, Buffer.from(data));
	});
	return read;
}

/** A blob row of `hash` with `content` and `byteLen` as given, as a damaged copy or a hand-built chain has it. */
async function blobRow(db: LeaseDb, hash: string, content: Buffer, byteLen: number): Promise<void> {
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hash, content, byteLen, null, Date.now()],
	);
}

/** A parted blob row's list of `parts`, as the writer stores it. */
function partList(parts: readonly string[]): Buffer {
	return Buffer.from(parts.join(""), "latin1");
}

/** A closed session, written through `storage`, whose one user turn carries `images`; answers its file. */
async function writeImageSession(db: LeaseDb, storage: SqlSessionStorage, images: readonly Buffer[]): Promise<string> {
	const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), storage);
	manager.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "look" },
			...images.map(data => ({ type: "image" as const, data: data.toString("base64"), mimeType: "image/png" })),
		],
		timestamp: 1,
	});
	manager.appendMessage(assistant("seen"));
	await manager.flush();
	const file = manager.getSessionFile() ?? "";
	await manager.close();
	return file;
}

/** The data of every image block in `manager`'s user turns: base64, or the reference when it did not resolve. */
function imagesOf(manager: SessionManager): string[] {
	return manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" && typeof entry.message.content !== "string"
				? entry.message.content.filter((block): block is ImageContent => block.type === "image")
				: [],
		)
		.map(block => block.data);
}

function assistant(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
}

/** A snapcompact archive whose frames are large enough to go to the blob store. */
async function frameArchive(): Promise<snapcompact.Archive> {
	const result = await snapcompact.compact(
		{
			firstKeptEntryId: "kept",
			messagesToSummarize: [
				{ role: "user", content: `Head. ${"An archived fact. ".repeat(500)}Tail.`, timestamp: 0 },
			],
			turnPrefixMessages: [],
			tokensBefore: 1000,
			previousSummary: undefined,
			previousPreserveData: undefined,
			fileOps: snapcompact.createFileOps(),
		},
		{ model: { api: "anthropic-messages" }, frameSize: 320, maxFrames: 4 },
	);
	const archive = snapcompact.getPreservedArchive(result.preserveData);
	if (!archive) throw new Error("Expected a snapcompact archive");
	return archive;
}

/** The image block's data of the user turn `entryId`: its base64, or the reference when it did not resolve. */
function imageData(manager: SessionManager, entryId: string): string | undefined {
	const entry = manager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
		throw new Error(`Expected the user turn ${entryId}`);
	}
	return entry.message.content.find((block): block is ImageContent => block.type === "image")?.data;
}

/** A session with an image turn and a snapcompact compaction, written through `db`'s store and closed. */
async function writeSession(db: LeaseDb): Promise<{ sessionFile: string; sessionDir: string; userId: string }> {
	const sessionDir = db.dir.join("sessions");
	const manager = SessionManager.create(db.dir.join("project"), sessionDir, await db.open());
	const userId = manager.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "look" },
			{ type: "image", data: IMAGE, mimeType: "image/png" },
		],
		timestamp: 1,
	});
	manager.appendMessage(assistant("seen"));
	manager.appendCompaction("summary", undefined, userId, 1000, {
		preserveData: { [snapcompact.PRESERVE_KEY]: await frameArchive() },
	});
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	await manager.close();
	return { sessionFile, sessionDir, userId };
}

describe("session blobs in the SQL session storage", () => {
	let restoreDirs: (() => void) | undefined;
	let agentDir: TempDir | undefined;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		agentDir = TempDir.createSync("@omp-sql-blobs-agent-");
		setAgentDir(agentDir.path());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreDirs?.();
		agentDir?.removeSync();
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		describe.skipIf(!url)(adapter, () => {
			it("keeps an image block's blob in the table and no frame's, and a resume without the blob store gets the image back", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile, sessionDir, userId } = await writeSession(db);
				const imageHash = sha256(IMAGE_BYTES);

				const rows = await db.sql(`SELECT sha256, byte_len, mime_type FROM ${db.table}_blobs`);
				expect(rows.map(row => [String(row.sha256), Number(row.byte_len), row.mime_type])).toEqual([
					[imageHash, IMAGE_BYTES.byteLength, "image/png"],
				]);
				// The frames went to the blob store too, and none of them to the table.
				const refs = new Set([...((await db.row(sessionFile))?.content ?? "").matchAll(BLOB_REF)].map(m => m[1]));
				expect(refs.has(imageHash)).toBe(true);
				expect(refs.size).toBeGreaterThan(1);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(imageData(resumed, userId)).toBe(IMAGE);
				expect(await Bun.file(path.join(getBlobsDir(), imageHash)).exists()).toBe(true);
				await resumed.close();

				// Control: without the row, and the blob store gone again, the image stays a reference.
				await db.sql(`DELETE FROM ${db.table}_blobs`);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const bare = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(imageData(bare, userId)).toBe(`blob:sha256:${imageHash}`);
				await bare.close();
			});

			it("restores no row whose bytes do not hash to its key", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile, sessionDir, userId } = await writeSession(db);
				const imageHash = sha256(IMAGE_BYTES);
				await db.sql(`UPDATE ${db.table}_blobs SET content = @1 WHERE sha256 = @2`, [
					Buffer.from("not the image"),
					imageHash,
				]);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const warn = vi.spyOn(logger, "warn");

				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(imageData(resumed, userId)).toBe(`blob:sha256:${imageHash}`);
				expect(await Bun.file(path.join(getBlobsDir(), imageHash)).exists()).toBe(false);
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining("does not hash to its key"),
					expect.objectContaining({ hash: imageHash }),
				);
				await resumed.close();
			});

			it("lands a blob whose first two writes fail, so a resume elsewhere still gets the image", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionDir = db.dir.join("sessions");
				const storage = await db.open({ wrap: client => failing(client, BLOB_INSERT, 2) });
				const manager = SessionManager.create(db.dir.join("project"), sessionDir, storage);
				const userId = manager.appendMessage(imageTurn("look"));
				manager.appendMessage(assistant("seen"));
				await manager.flush();
				const sessionFile = manager.getSessionFile() ?? "";
				await manager.close();
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(imageData(resumed, userId)).toBe(IMAGE);
				await resumed.close();
			});

			it("writes back, when a session opens, a blob this machine holds and the table lacks", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile, sessionDir, userId } = await writeSession(db);
				// A row that never landed: a session written before the table, or by an older omp.
				await db.sql(`DELETE FROM ${db.table}_blobs`);
				const reopened = await SessionManager.open(sessionFile, sessionDir, await db.open());
				reopened.appendMessage(assistant("again"));
				await reopened.flush();
				await reopened.close();
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				expect(imageData(resumed, userId)).toBe(IMAGE);
				await resumed.close();
			});

			it("gives the read-only loader an image the local blob store lacks, from the table, and writes nothing back", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile } = await writeSession(db);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				await db.sql(`DELETE FROM ${db.table}_blobs WHERE sha256 <> @1`, [IMAGE_HASH]);

				const messages = await loadSessionMessagesReadOnly(sessionFile, await db.open());
				const images = messages.flatMap(message =>
					message.role === "user" && typeof message.content !== "string"
						? message.content.filter((block): block is ImageContent => block.type === "image")
						: [],
				);
				expect(images.map(image => image.data)).toEqual([IMAGE]);
				expect(JSON.stringify(messages)).not.toContain("unavailable here");
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
			});

			it("reads blobs back in batches of at most 16 MiB", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					wrap: client =>
						recordingClient(client, statement => {
							queries.push(statement.sql);
						}),
				});
				const blobs = [1, 2, 3].map(fill => Buffer.alloc(6 * 1024 * 1024, fill));
				for (const data of blobs) storage.blobTier?.store(sha256(data), data, "image/png");
				await storage.drain();
				queries.length = 0;

				const seen: string[] = [];
				await storage.blobTier?.read(blobs.map(sha256), async (hash, data) => {
					expect(sha256(data)).toBe(hash);
					seen.push(hash);
				});
				expect(seen.sort()).toEqual(blobs.map(sha256).sort());
				// 6 + 6 MiB in one read; the third would pass 16 MiB, so it goes in a second.
				expect(queries.filter(query => query.includes("SELECT sha256, content, byte_len FROM"))).toHaveLength(2);
			});

			it("keeps a blob another session names when a session naming it is deleted, even one written before the reference table", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// Control: a session written with its reference row keeps the blob when another session naming it goes.
				const storage = await db.open();
				const referenced = await writeImageSession(db, storage, [IMAGE_BYTES]);
				await ageBlobs(db);
				await storage.unlink(await writeImageSession(db, storage, [IMAGE_BYTES]));
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				await storage.unlink(referenced);
				expect(await blobHashes(db)).toEqual([]);

				// A session written before the reference table: its image only on this machine, no row, no reference.
				const written = await writeImageSession(db, storage, [IMAGE_BYTES]);
				await db.sql(`DELETE FROM ${db.table}_refs`);
				await db.sql(`DELETE FROM ${db.table}_blobs`);
				// Opening it writes the image back, and its reference with it.
				const store = await db.open();
				const opened = await SessionManager.open(written, path.dirname(written), store);
				await opened.close();
				await ageBlobs(db);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				// A fork of it, naming the same image, is written and deleted.
				await store.unlink(await writeImageSession(db, store, [IMAGE_BYTES]));
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(written, path.dirname(written), await db.open());
				expect(imagesOf(resumed)).toEqual([IMAGE]);
				await resumed.close();
			});

			for (const suffix of ["blobs", "refs"] as const) {
				it.skipIf(adapter !== "postgres")(
					`refuses to start on a ${suffix} table that is an inheritance child or a partition`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						await (await db.open()).drain();
						const table = `${db.table}_${suffix}`;
						const columns =
							suffix === "blobs"
								? "sha256 text NOT NULL, content bytea NOT NULL, byte_len bigint NOT NULL, mime_type text, created_ms bigint NOT NULL"
								: "path text NOT NULL, sha256 text NOT NULL";
						const key = suffix === "blobs" ? "sha256" : "path, sha256";
						// The reference table's index goes with it, so each case's only problem is its parent.
						const index = suffix === "refs" ? `CREATE INDEX ${db.table}_rhash ON ${table} (sha256)` : undefined;
						try {
							// The table as the store declares it, but a child of another table.
							await db.sql(`DROP TABLE ${table}`);
							await db.sql(`CREATE TABLE ${table}_parent (${columns})`);
							await db.sql(
								`CREATE TABLE ${table} (${columns}, PRIMARY KEY (${key})) INHERITS (${table}_parent)`,
							);
							if (index) await db.sql(index);
							expect(String(await rejection(db.open({ createTable: false })))).toMatch(
								new RegExp(`${table} inherits from \\S*${table}_parent\\b`),
							);

							// The table as the store declares it, but a partition of another table.
							await db.sql(`DROP TABLE ${table}`);
							await db.sql(`DROP TABLE ${table}_parent`);
							await db.sql(`CREATE TABLE ${table}_parent (${columns}) PARTITION BY HASH (sha256)`);
							await db.sql(
								`CREATE TABLE ${table} PARTITION OF ${table}_parent FOR VALUES WITH (MODULUS 1, REMAINDER 0)`,
							);
							await db.sql(`ALTER TABLE ${table} ADD PRIMARY KEY (${key})`);
							if (index) await db.sql(index);
							expect(String(await rejection(db.open({ createTable: false })))).toMatch(
								new RegExp(`${table} is a partition of \\S*${table}_parent\\b`),
							);
						} finally {
							await db.sql(`DROP TABLE IF EXISTS ${table}_parent CASCADE`);
						}
					},
				);
			}

			it.skipIf(adapter !== "postgres")(
				"refuses to start on a reference table without its index on sha256",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					// A delete's and the sweep's look for a blob's references reads by sha256 alone.
					await db.sql(`DROP INDEX ${db.table}_rhash`);
					expect(String(await rejection(db.open({ createTable: false })))).toContain(
						`${db.table}_refs has no index on column sha256`,
					);
				},
			);

			it("deletes only blobs older than five minutes by the database's clock and collects the others after they age without a transcript", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				const hashes: string[] = [];
				for (const seed of [31, 32, 33]) hashes.push(await storeBlob(storage, imageBytes(seed)));
				const file = db.dir.join("sessions", "grace.jsonl");
				await storage.writeText(file, transcript(ID, hashes.map(hash => `blob:sha256:${hash}`).join(" ")));
				await storage.drain();
				const graceMs = 5 * 60_000;
				// By the database's clock: a minute past the grace, a minute inside it, and just written.
				const ages = [graceMs + 60_000, graceMs - 60_000, 0];
				for (const [index, hash] of hashes.entries()) await stampAge(db, hash, ages[index] ?? 0);
				await storage.unlink(file);
				expect(await db.row(file)).toBeUndefined();
				expect(await db.sql(`SELECT path FROM ${db.table}_refs`)).toEqual([]);
				expect(await blobHashes(db)).toEqual(hashes.slice(1).sort());
				expect(await storage.blobTier.sweep(new Set(), graceMs, true)).toEqual({
					candidates: 0,
					deleted: 0,
					bytes: 0,
				});
				await ageBlobs(db);
				expect(await storage.blobTier.sweep(new Set(), graceMs, true)).toEqual({
					candidates: 2,
					deleted: 2,
					bytes: 8192,
				});
				expect(await blobHashes(db)).toEqual([]);
			});

			it("keeps young parted rows with their parts and applies the sweep's grace and kept parts recursively", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const inner = imageBytes(34, 320);
				const outer = Buffer.concat([inner, imageBytes(35, 320)]);
				const innerHash = await storeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), inner);
				const storage = await db.open({ claims: false, maxBlobBytes: 320 });
				const outerHash = await storeBlob(storage, outer);
				const innerParts = await partKeys(db, innerHash);
				expect(innerParts).toHaveLength(3);
				expect((await partKeys(db, outerHash))[0]).toBe(innerHash);
				const file = db.dir.join("sessions", "parted-grace.jsonl");
				const body = transcript(ID, `blob:sha256:${outerHash}`);
				await storage.writeText(file, body);
				await storage.drain();
				const all = await blobHashes(db);
				const partRefs = await db.sql(
					`SELECT path, sha256 FROM ${db.table}_refs WHERE path <> @1 ORDER BY path, sha256`,
					[file],
				);
				await ageBlobs(db);
				await stampAge(db, outerHash, 0);
				await storage.unlink(file);
				expect(await blobHashes(db)).toEqual(all);
				expect(await db.sql(`SELECT path, sha256 FROM ${db.table}_refs ORDER BY path, sha256`)).toEqual(partRefs);
				expect((await readBack(storage, [outerHash])).get(outerHash)).toEqual(outer);

				await storage.writeText(file, body);
				await storage.drain();
				await ageBlobs(db);
				const graceMs = 30_000;
				const kept = innerParts[0] ?? "";
				const boundary = innerParts[1] ?? "";
				// By the database's clock: the inner blob a minute old, past the sweep's grace; one of its parts ten
				// seconds old, inside it.
				await stampAge(db, innerHash, 60_000);
				await stampAge(db, boundary, 10_000);
				await storage.unlink(file);
				expect(await blobHashes(db)).toEqual([innerHash, ...innerParts].sort());
				expect((await readBack(storage, [innerHash])).get(innerHash)).toEqual(inner);

				await storage.blobTier.sweep(new Set([kept]), graceMs, true);
				expect(await blobHashes(db)).toEqual([kept, boundary].sort());
				expect(await db.sql(`SELECT path FROM ${db.table}_refs`)).toEqual([]);
				await storage.blobTier.sweep(new Set(), 0, true);
				expect(await blobHashes(db)).toEqual([]);
			});

			it("deletes a session's blob rows with the session, and keeps one another session still names", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const shared = imageBytes(1);
				const own = imageBytes(2);
				const first = await writeImageSession(db, storage, [shared, own]);
				const second = await writeImageSession(db, storage, [shared]);
				expect(await blobHashes(db)).toEqual([sha256(shared), sha256(own)].sort());
				await ageBlobs(db);

				await storage.deleteSessionWithArtifacts(first);
				expect(await blobHashes(db)).toEqual([sha256(shared)]);
				await storage.unlink(second);
				expect(await blobHashes(db)).toEqual([]);
			});

			it("deletes, when a move replaces a session, the blob rows only the replaced session named", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const moved = imageBytes(3);
				const replaced = imageBytes(4);
				const source = await writeImageSession(db, storage, [moved]);
				const target = await writeImageSession(db, storage, [replaced]);
				await ageBlobs(db);

				await storage.rename(source, target);
				expect(await blobHashes(db)).toEqual([sha256(moved)]);
				// The moved session's references went with it.
				await storage.unlink(target);
				expect(await blobHashes(db)).toEqual([]);
			});

			it("sweeps, for omp gc, the rows no session names, after dropping the references of sessions that are gone", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const old = Date.now() - 3 * 86_400_000;
				// Referenced: a session names it and its reference row says so.
				const referenced = imageBytes(11);
				await writeImageSession(db, storage, [referenced]);
				await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [old]);
				const row = async (data: Buffer, createdMs: number) =>
					db.sql(
						`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
						[sha256(data), data, data.byteLength, "image/png", createdMs],
					);
				// Named only by a transcript gc read; named only by the reference of a session that is gone; named by
				// nothing; written within the grace.
				const [transcriptOnly, dangling, orphan, fresh] = [12, 13, 14, 15].map(seed => imageBytes(seed));
				await row(transcriptOnly, old);
				await row(dangling, old);
				await row(orphan, old);
				await row(fresh, Date.now());
				await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [
					db.dir.join("sessions", "gone.jsonl"),
					sha256(dangling),
				]);
				const named = new Set([sha256(transcriptOnly)]);
				const graceMs = 60_000;

				expect(await storage.blobTier.sweep(named, graceMs, false)).toEqual({
					candidates: 1,
					deleted: 0,
					bytes: orphan.byteLength,
				});
				expect(await storage.blobTier.sweep(named, graceMs, true)).toEqual({
					candidates: 2,
					deleted: 2,
					bytes: orphan.byteLength + dangling.byteLength,
				});
				expect(await blobHashes(db)).toEqual([sha256(referenced), sha256(transcriptOnly), sha256(fresh)].sort());
				const refs = (await db.sql(`SELECT sha256 FROM ${db.table}_refs`)).map(found => String(found.sha256));
				expect(refs).toEqual([sha256(referenced)]);
			});

			it("stores a blob larger than one row takes in parts, gives it back whole, and deletes the parts with it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const big = imageBytes(5, 200 * 1024);
				const limit = { maxBlobBytes: 64 * 1024 };
				const file = await writeImageSession(db, await db.open(limit), [big]);
				// Four parts and the row of the image itself, which lists them.
				expect(await blobHashes(db)).toHaveLength(5);
				expect(await blobHashes(db)).toContain(sha256(big));

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const storage = await db.open(limit);
				const resumed = await SessionManager.open(file, path.dirname(file), storage);
				expect(imagesOf(resumed)).toEqual([big.toString("base64")]);
				await resumed.close();
				await ageBlobs(db);
				await storage.unlink(file);
				expect(await blobHashes(db)).toEqual([]);
			});

			it("gives back whole a parted blob whose part an earlier write with a smaller limit stored in parts", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// 320 bytes stored at a limit of 128, as three parts; then 640 bytes whose first 320 are those, at a limit
				// of 320: the writer finds that blob's row and lists it, so the outer blob's first part is itself parted.
				const inner = imageBytes(6, 320);
				const outer = Buffer.concat([inner, imageBytes(7, 320)]);
				const innerHash = await storeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), inner);
				const outerHash = await storeBlob(await db.open({ claims: false, maxBlobBytes: 320 }), outer);
				const outerParts = await partKeys(db, outerHash);
				expect({
					first: outerParts[0],
					outer: outerParts.length,
					inner: (await partKeys(db, innerHash)).length,
				}).toEqual({ first: innerHash, outer: 2, inner: 3 });

				const read = await readBack(await db.open({ claims: false }), [outerHash, innerHash]);
				const got = (hash: string) => ({
					bytes: read.get(hash)?.byteLength,
					hash: sha256(read.get(hash) ?? Buffer.alloc(0)),
				});
				expect([got(outerHash), got(innerHash)]).toEqual([
					{ bytes: 640, hash: outerHash },
					{ bytes: 320, hash: innerHash },
				]);
			});

			it("stores a parted blob once: an insert at another part limit finds its row and stages nothing", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				// Five parts at a limit of 128. The second insert, at a limit of 320, is the retry of an insert whose
				// reply was lost after the limit changed, or another store with another limit (design 14.0, root first).
				// One of the blob's parts at 320 sorts before the blob's own key, so an insert that went down its keys
				// in order without first looking for the blob's row (mutant: no root look) would add that part's row
				// before its root insert found the row.
				const data = partBeforeRoot();
				const hash = await storeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), data);
				const before = {
					parts: await partKeys(db, hash),
					refs: await partRefs(db, hash),
					rows: await blobHashes(db),
				};
				expect(before.parts).toHaveLength(5);
				expect(before.refs).toEqual([...before.parts].sort());
				await storeBlob(await db.open({ claims: false, maxBlobBytes: 320 }), data);
				// Mutant m38 (no root first) and base: two more part rows, referenced from the blob beside the first five.
				expect({
					parts: await partKeys(db, hash),
					refs: await partRefs(db, hash),
					rows: await blobHashes(db),
				}).toEqual(before);
				const read = await readBack(await db.open({ claims: false }), [hash]);
				expect(sha256(read.get(hash) ?? Buffer.alloc(0))).toBe(hash);
			});

			// SQLite runs one write transaction at a time, so two inserts never both get past their look for the row.
			// On MariaDB at REPEATABLE READ (its default, with snapshot isolation) the loser's row insert is refused
			// (1020) and its next run finds the winner's row at the look; at READ COMMITTED that insert finds the row
			// and adds none, the answer this row is about. MySQL answers so at both levels.
			for (const isolation of adapter === "mysql" ? ([undefined, "READ COMMITTED"] as const) : [undefined]) {
				it.skipIf(adapter === "sqlite")(
					`a parted insert that loses the race for the blob's row adds no reference and leaves the winner's parts${isolation ? ` (${isolation})` : ""}`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "", { isolation });
						const data = partBeforeRoot();
						const hash = sha256(data);
						const loserParts = [0, 320].map(start => sha256(data.subarray(start, start + 320)));
						const staged = loserParts.filter(key => key < hash);
						expect(staged.length).toBeGreaterThan(0);
						const held = holdRootInsert(hash);
						// The loser cuts at 320 and is held at its row's insert, after its look found no row and after it
						// staged its parts that sort before the row's key.
						const loser = await db.open({ claims: false, maxBlobBytes: 320, wrap: held.wrap });
						loser.blobTier.store(hash, data, "image/png");
						const losing = loser.drain();
						await held.reached;
						// The winner cuts at 128 and commits first.
						await storeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), data);
						const winner = { parts: await partKeys(db, hash), refs: await partRefs(db, hash) };
						held.release();
						await losing;
						expect({
							parts: await partKeys(db, hash),
							refs: await partRefs(db, hash),
							// Mutant (no end at a row insert that added none): the loser's two parts referenced too.
							loserRefs: (await db.sql(`SELECT path FROM ${db.table}_refs WHERE sha256 IN (@1, @2)`, loserParts))
								.length,
						}).toEqual({ ...winner, loserRefs: 0 });
						expect(winner.parts).toHaveLength(5);
						// Where the loser's row insert answered that it added none, the parts it staged before stay, and
						// nothing references them; MariaDB's refusal at REPEATABLE READ rolled them back with the run.
						const rows = await blobHashes(db);
						const refused = db.server === "mariadb" && isolation === undefined;
						expect(staged.filter(key => rows.includes(key))).toEqual(refused ? [] : staged);
					},
				);
			}

			// SQLite runs one write transaction at a time, so no sweep deletes the row between the look and its lock.
			it.skipIf(adapter === "sqlite")(
				"a parted insert whose blob row a sweep deletes between its look and its lock runs again before it stages a part",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const data = partBeforeRoot();
					const hash = await storeBlob(await db.open({ claims: false, maxBlobBytes: 320 }), data);
					const parts = await partKeys(db, hash);
					expect(parts).toHaveLength(2);
					const deadlocks: unknown[] = [];
					const failed = (error: unknown) => {
						if (isDeadlock(error)) deadlocks.push((error as { errno?: unknown }).errno);
					};
					// A: held at its lock of the row its first look saw, then at its first statement after that lock.
					const atLock = Promise.withResolvers<void>();
					const swept = Promise.withResolvers<void>();
					const afterLock = Promise.withResolvers<void>();
					const goOn = Promise.withResolvers<void>();
					const again = Promise.withResolvers<void>();
					let looks = 0;
					let locked = false;
					let heldAfter = false;
					const a = scriptClient((query, values) => {
						if (isRootLook(query, values, hash)) {
							if (++looks === 2) again.resolve();
							return undefined;
						}
						if (looks !== 1 || /^(?:COMMIT|ROLLBACK)\b/.test(query)) return undefined;
						if (!locked && BLOB_SHARE_LOCK.test(query) && values?.includes(hash)) {
							locked = true;
							atLock.resolve();
							return swept.promise;
						}
						if (!locked || heldAfter) return undefined;
						heldAfter = true;
						afterLock.resolve();
						return goOn.promise;
					}, failed);
					const writerA = await db.open({ claims: false, maxBlobBytes: 320, wrap: a });
					writerA.blobTier.store(hash, data, "image/png");
					const aDone = writerA.drain();
					// d74 makes no look for the row: A ends with no lock of it, and this row fails here.
					await Promise.race([atLock.promise, aDone]);
					expect(locked).toBe(true);
					// The sweep takes the blob: its row, its parts and their references.
					await db.sql(`DELETE FROM ${db.table}_refs WHERE path = @1`, [`blob:sha256:${hash}`]);
					await db.sql(`DELETE FROM ${db.table}_blobs WHERE sha256 IN (@1, @2, @3)`, [hash, ...parts]);
					swept.resolve();
					// Base: A goes on after a lock that found no row. Fixed: A ends that run and looks again.
					await Promise.race([afterLock.promise, again.promise]);
					// B stages the part that sorts before the row's key, then inserts the row. On MySQL and MariaDB at
					// REPEATABLE READ that insert waits for the gap A's lock holds, and A's insert of the same part waits
					// for B's: a deadlock, which one of them meets.
					const rowInsert = Promise.withResolvers<void>();
					const b = scriptClient((query, values) => {
						if (BLOB_INSERT.test(query) && values?.[0] === hash) rowInsert.resolve();
						return undefined;
					}, failed);
					const writerB = await db.open({ claims: false, maxBlobBytes: 320, wrap: b });
					writerB.blobTier.store(hash, data, "image/png");
					const bDone = writerB.drain();
					await Promise.race([rowInsert.promise, bDone]);
					goOn.resolve();
					await Promise.all([aDone, bDone]);
					expect({ deadlocks, parts: await partKeys(db, hash), refs: await partRefs(db, hash) }).toEqual({
						deadlocks: [],
						parts,
						refs: [...parts].sort(),
					});
					const read = await readBack(await db.open({ claims: false }), [hash]);
					expect(sha256(read.get(hash) ?? Buffer.alloc(0))).toBe(hash);
				},
			);

			// SQLite runs no transaction again: one writer at a time, so no deadlock victim.
			it.skipIf(adapter === "sqlite")(
				"a parted insert whose run the database rolled back after its row insert reports no row it did not add",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const data = partBeforeRoot();
					const hash = sha256(data);
					const reports = vi.spyOn(logger, "info");
					const retried = Promise.withResolvers<void>();
					const winnerDone = Promise.withResolvers<void>();
					let again = false;
					let inserted = false;
					let forced = false;
					// The first run inserts the row, then the database rolls it back as a deadlock victim at its next
					// statement; the next run waits at its first statement until another store has stored the blob.
					const loser = scriptClient((query, values) => {
						if (/^(?:COMMIT|ROLLBACK)\b/.test(query)) return undefined;
						if (forced && !again) {
							again = true;
							retried.resolve();
							return winnerDone.promise;
						}
						if (BLOB_INSERT.test(query) && values?.[0] === hash) {
							inserted = true;
							return undefined;
						}
						if (!inserted || forced) return undefined;
						forced = true;
						const errno = adapter === "postgres" ? "40P01" : 1213;
						return Promise.reject(Object.assign(new Error("deadlock forced by the test"), { errno }));
					});
					const storage = await db.open({ claims: false, maxBlobBytes: 320, wrap: loser });
					storage.blobTier.store(hash, data, "image/png");
					const losing = storage.drain();
					await retried.promise;
					await storeBlob(await db.open({ claims: false, maxBlobBytes: 128 }), data);
					winnerDone.resolve();
					await losing;
					const stored = reports.mock.calls.filter(
						([message, fields]) =>
							message === "Stored a session blob in the session database" &&
							(fields as { hash?: string } | undefined)?.hash === hash,
					);
					// The winner's store reports its row of five parts. Mutant (the answer kept across runs): the loser
					// reports the row its rolled-back run inserted, as two parts.
					expect(stored.map(([, fields]) => (fields as { parts: number }).parts)).toEqual([5]);
					const parts = await partKeys(db, hash);
					expect({ parts: parts.length, refs: await partRefs(db, hash) }).toEqual({
						parts: 5,
						refs: [...parts].sort(),
					});
				},
			);

			it("ends the read of a part list that loops back to a blob it is part of, reading each row once", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					claims: false,
					wrap: client =>
						recordingClient(client, (statement: SentStatement) => {
							queries.push(statement.sql);
						}),
				});
				// Two damaged rows, each listing the other and then a whole part of its own.
				const first = imageBytes(8, 200);
				const second = imageBytes(9, 200);
				const a = sha256(Buffer.from("loop a"));
				const b = sha256(Buffer.from("loop b"));
				await blobRow(db, sha256(first), first, first.byteLength);
				await blobRow(db, sha256(second), second, second.byteLength);
				await blobRow(db, a, partList([b, sha256(first)]), 1000);
				await blobRow(db, b, partList([a, sha256(second)]), 1000);
				queries.length = 0;

				const read = await readBack(storage, [a]);

				// a's own part, and b's: a, which b lists, is the blob being read, so it reads as missing.
				expect(read.get(a)).toEqual(Buffer.concat([second, first]));
				// The row of a; then b and a's own part; then b's own part.
				expect(queries.filter(query => query.includes("SELECT sha256, content, byte_len FROM"))).toHaveLength(3);
			});

			it(`gives back a blob whose parts nest ${BLOB_PART_DEPTH} parted rows deep, and reads one nested deeper as missing`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				// A chain built by hand: each level's blob is the one below it and 16 bytes of its own, listed as two parts.
				let whole = imageBytes(10, 200);
				await blobRow(db, sha256(whole), whole, whole.byteLength);
				const levels: string[] = [];
				for (let level = 1; level <= BLOB_PART_DEPTH + 1; level++) {
					const own = imageBytes(10 + level, 16);
					await blobRow(db, sha256(own), own, own.byteLength);
					const below = sha256(whole);
					whole = Buffer.concat([whole, own]);
					await blobRow(db, sha256(whole), partList([below, sha256(own)]), whole.byteLength);
					levels.push(sha256(whole));
				}
				const atDepth = levels[BLOB_PART_DEPTH - 1] ?? "";
				const deeper = levels[BLOB_PART_DEPTH] ?? "";

				const read = await readBack(storage, [atDepth, deeper]);

				expect({
					atDepth: sha256(read.get(atDepth) ?? Buffer.alloc(0)) === atDepth,
					deeperRead: read.has(deeper),
					deeper: sha256(read.get(deeper) ?? Buffer.alloc(0)) === deeper,
				}).toEqual({ atDepth: true, deeperRead: true, deeper: false });
			});

			it("reads as missing a parted blob whose parts come to more bytes than its byte_len", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ claims: false });
				// A damaged row listing one 200-byte part three times, as a blob of 400 bytes.
				const part = imageBytes(12, 200);
				const damaged = sha256(Buffer.from("too long"));
				await blobRow(db, sha256(part), part, part.byteLength);
				await blobRow(db, damaged, partList([sha256(part), sha256(part), sha256(part)]), 400);

				const read = await readBack(storage, [damaged]);

				expect(read.get(damaged)?.byteLength).toBe(0);
			});

			it("reads each row of a parted blob once, however many parts list it: one read a level of distinct keys", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					claims: false,
					wrap: client =>
						recordingClient(client, (statement: SentStatement) => {
							queries.push(statement.sql);
						}),
				});
				// Two parted rows a level, each listing both rows of the level below, in opposite orders; at the bottom
				// one whole part and one missing, so the blob reads as missing. Three levels: omp's writer nests a part only
				// when its limit dropped between writes (on MySQL and MariaDB), so two levels, and one more.
				const levels = 3;
				const present = imageBytes(13, 200);
				await blobRow(db, sha256(present), present, present.byteLength);
				let below = [sha256(present), sha256(Buffer.from("absent part"))];
				for (let level = 1; level <= levels; level++) {
					const pair = [sha256(Buffer.from(`level ${level} a`)), sha256(Buffer.from(`level ${level} b`))];
					await blobRow(db, pair[0] ?? "", partList([below[0] ?? "", below[1] ?? ""]), 100_000);
					await blobRow(db, pair[1] ?? "", partList([below[1] ?? "", below[0] ?? ""]), 100_000);
					below = pair;
				}
				const top = below[0] ?? "";
				queries.length = 0;
				const read = await readBack(storage, [top]);
				expect(read.has(top) && sha256(read.get(top) ?? Buffer.alloc(0)) !== top).toBe(true);
				// The top row, then one read for each level below it: two keys a level, read once each.
				expect(queries.filter(query => query.includes("SELECT sha256, content, byte_len FROM"))).toHaveLength(
					levels + 1,
				);
			});

			it("never stores local bytes that do not hash to their key, and rewrites a wrong row from the right bytes only", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile, sessionDir } = await writeSession(db);
				const wrong = Buffer.alloc(IMAGE_BYTES.byteLength, 9);
				// A row of the right length and the wrong bytes; this machine holds the right ones.
				await db.sql(`UPDATE ${db.table}_blobs SET content = @1 WHERE sha256 = @2`, [wrong, IMAGE_HASH]);
				const reopened = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await reopened.close();
				const [row] = await db.sql(`SELECT content FROM ${db.table}_blobs WHERE sha256 = @1`, [IMAGE_HASH]);
				expect(sha256(Buffer.from(row?.content as Uint8Array))).toBe(IMAGE_HASH);

				// No row, and this machine holds wrong bytes under the hash: nothing is written back.
				await db.sql(`DELETE FROM ${db.table}_blobs`);
				await Bun.write(path.join(getBlobsDir(), IMAGE_HASH), wrong);
				const again = await SessionManager.open(sessionFile, sessionDir, await db.open());
				again.appendMessage(assistant("again"));
				await again.flush();
				await again.close();
				expect(await blobHashes(db)).toEqual([]);

				// A wrong row, and this machine holds other wrong bytes under the hash: the row is left as it is.
				const other = Buffer.alloc(IMAGE_BYTES.byteLength, 5);
				await db.sql(
					`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
					[IMAGE_HASH, other, other.byteLength, "image/png", Date.now()],
				);
				const third = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await third.close();
				const [kept] = await db.sql(`SELECT content FROM ${db.table}_blobs WHERE sha256 = @1`, [IMAGE_HASH]);
				expect(Buffer.from(kept?.content as Uint8Array).equals(other)).toBe(true);
			});

			it("fails only the writes that name a blob that cannot be written", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ wrap: client => failing(client, BLOB_INSERT, Number.POSITIVE_INFINITY) });
				const withImage = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), storage);
				withImage.appendMessage(imageTurn("look"));
				withImage.appendMessage(assistant("seen"));
				const plain = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), storage);
				plain.appendMessage({ role: "user", content: "no image here", timestamp: 1 });
				plain.appendMessage(assistant("fine"));

				// A flush may report the store's first failed write (the image session's) while no write landed since;
				// what this test holds is that the plain session's transcript landed.
				await plain.flush().catch(() => undefined);
				expect((await db.row(plain.getSessionFile() ?? ""))?.content ?? "").toContain("no image here");
				await withImage.flush().catch(() => undefined);
				expect((await db.row(withImage.getSessionFile() ?? ""))?.content ?? "").not.toContain(IMAGE_HASH);
				// The close may report the image session's failed write again.
				await withImage.close().catch(() => undefined);
				await plain.close().catch(() => undefined);
				// Each blob write that fails is tried 3 times, 250 and 500 ms apart, and this test waits on four
				// such rounds (the store's own, the write's, the flush's and the close's): about 3 s of waiting.
			}, 15_000);

			it("draws again, in the read-only loader, the snapcompact frames this machine lacks", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile } = await writeSession(db);
				const content = (await db.row(sessionFile))?.content ?? "";
				const frames = [...new Set([...content.matchAll(BLOB_REF)].map(match => match[1] ?? ""))].filter(
					hash => hash !== IMAGE_HASH,
				);
				expect(frames.length).toBeGreaterThan(0);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });

				await loadSessionMessagesReadOnly(sessionFile, await db.open());
				const drawn = await Promise.all(frames.map(hash => Bun.file(path.join(getBlobsDir(), hash)).exists()));
				expect(drawn).toEqual(frames.map(() => true));
			});

			it("restores an image from the table with its display copy beside the blob", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { sessionFile, sessionDir } = await writeSession(db);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(sessionFile, sessionDir, await db.open());
				await resumed.close();
				expect(await Bun.file(path.join(getBlobsDir(), `${IMAGE_HASH}.png`)).exists()).toBe(true);
			});

			it("restores, after the synchronous foreign-entry path, an image only the table holds", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await writeSession(db);
				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const storage = await db.open();
				const entries: FileEntry[] = [
					{
						type: "message",
						id: "foreign1",
						parentId: null,
						timestamp: "2026-11-18T00:00:00.000Z",
						message: {
							role: "user",
							content: [{ type: "image", data: `blob:sha256:${IMAGE_HASH}`, mimeType: "image/png" }],
							timestamp: 1,
						},
					} as FileEntry,
				];
				resolveBlobRefsInEntriesSync(entries, new BlobStore(getBlobsDir(), storage.blobTier));
				const image = () => {
					const entry = entries[0];
					return entry?.type === "message" &&
						entry.message.role === "user" &&
						typeof entry.message.content !== "string"
						? (entry.message.content[0] as ImageContent | undefined)?.data
						: undefined;
				};
				await until(() => image() === IMAGE);
				expect(image()).toBe(IMAGE);
			});

			it.skipIf(adapter !== "sqlite")(
				"refuses to start on SQLite when the blob table has no primary key",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					await db.sql(`DROP TABLE ${db.table}_blobs`);
					await db.sql(
						`CREATE TABLE ${db.table}_blobs (sha256 TEXT, content BLOB NOT NULL, byte_len INTEGER NOT NULL, ` +
							"mime_type TEXT, created_ms INTEGER NOT NULL)",
					);
					expect(String(await rejection(db.open({ createTable: false })))).toContain(
						`table ${db.table}_blobs has no primary key`,
					);
				},
			);

			// A body the spool streams to `writeFullStream` (a session's full rewrite) replaces its path's references as
			// a whole write's does, from every reference the staged parts hold, one cut across two parts included.
			it("replaces a session's references through a streamed full write, and the sweep keeps only the blob it names", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					wrap: client =>
						recordingClient(client, statement => {
							queries.push(statement.sql);
						}),
				});
				const [dropped, named] = [imageBytes(21), imageBytes(22)];
				for (const data of [dropped, named]) storage.blobTier.store(sha256(data), data, "image/png");
				await storage.drain();
				const file = db.dir.join("sessions", "streamed.jsonl");
				await storage.writeText(file, transcript(ID, `blob:sha256:${sha256(dropped)}`));
				await storage.drain();
				// The new body names the other image 20 bytes before 1 MiB, where the first staged part ends.
				const at = transcript(ID, "@").indexOf("@");
				const body = transcript(ID, `${"x".repeat(1024 * 1024 - 20 - at)}blob:sha256:${sha256(named)} seen`);
				queries.length = 0;
				await storage.writeLinesAtomic(file, body.split(/(?<=\n)/));
				await storage.drain();
				// The staged swap ran: its rename of the staging parts is the only `UPDATE … SET path` here.
				expect(queries.filter(query => PARTS_RENAME.test(query))).toHaveLength(1);
				expect((await db.row(file))?.content).toBe(body);
				const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]);
				expect(refs.map(row => String(row.sha256))).toEqual([sha256(named)]);

				// Both rows are older than the sweep's grace: only the reference keeps one.
				await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [Date.now() - 3 * 86_400_000]);
				expect(await storage.blobTier.sweep(new Set(), 60_000, true)).toEqual({
					candidates: 1,
					deleted: 1,
					bytes: dropped.byteLength,
				});
				expect(await blobHashes(db)).toEqual([sha256(named)]);
			});

			// As a rename moves no parts its source lacks (on MySQL an update that finds no row still locks a gap).
			it("renames no staging parts when a streamed full write stages none", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					wrap: client =>
						recordingClient(client, statement => {
							queries.push(statement.sql);
						}),
				});
				const file = db.dir.join("sessions", "emptied.jsonl");
				await storage.writeText(file, transcript(ID, "something"));
				await storage.drain();
				queries.length = 0;
				await storage.writeLinesAtomic(file, []);
				await storage.drain();
				expect((await db.row(file))?.content).toBe("");
				// The swap ran (its look at the staged parts), and renamed nothing.
				expect(queries.filter(query => /AS len FROM \S*_parts WHERE path = /.test(query))).toHaveLength(1);
				expect(queries.filter(query => PARTS_RENAME.test(query))).toEqual([]);
			});

			// A copy (`copyTranscript`, as a session's subagent transcripts are copied to a fork) appends the source's
			// text in batches; each append references the blobs it names, so no batch may cut a reference.
			it("references from a copied transcript a blob whose reference the source's stored parts cut, so deleting the source keeps it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const image = imageBytes(24);
				storage.blobTier.store(sha256(image), image, "image/png");
				await storage.drain();
				const from = db.dir.join("sessions", "from.jsonl");
				const to = db.dir.join("sessions", "to.jsonl");
				// The reference starts 20 bytes before 1 MiB, where the source's first stored part ends.
				const at = transcript(ID, "@").indexOf("@");
				const body = transcript(ID, `${"x".repeat(1024 * 1024 - 20 - at)}blob:sha256:${sha256(image)} seen`);
				await storage.writeText(from, body);
				await storage.drain();

				expect(await copyTranscript(storage, from, to)).toBe(true);
				await storage.drain();
				expect((await db.row(to))?.content).toBe(body);
				const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [to]);
				expect(refs.map(row => String(row.sha256))).toEqual([sha256(image)]);
				await ageBlobs(db);
				await storage.unlink(from);
				expect(await blobHashes(db)).toEqual([sha256(image)]);
			});

			// Lines a writer queues on a path in one tick: each `appendSync` call is its own request (CHAIN9 r6 section 13,
			// U4: no cross-call gathering, so each call's handle binds its own line), and each line's append references
			// the blobs it names.
			it("references the blobs every line of a batch of appends names, so deleting another session that names them keeps them", async () => {
				// If this regresses, a session whose lines were stored in one batch (a busy session's, or a copy of
				// another's transcript) keeps no reference to its images: deleting another session that names the same
				// image deletes the image's row, and the session, resumed on another machine, shows the image as missing.
				await using db = await openLeaseDb(adapter, url ?? "");
				const queries: string[] = [];
				const storage = await db.open({
					wrap: client =>
						recordingClient(client, statement => {
							queries.push(statement.sql);
						}),
				});
				const source = await writeImageSession(db, storage, [IMAGE_BYTES]);
				await ageBlobs(db);
				// The source's lines as the store wrote them: its header, the user turn naming the image, the reply.
				const lines = ((await db.row(source))?.content ?? "").split(/(?<=\n)/);
				expect(lines.length).toBeGreaterThan(1);
				const batched = path.join(path.dirname(source), "batched.jsonl");

				queries.length = 0;
				const writer = storage.openWriter(batched);
				const appendSync = writer.appendSync?.bind(writer);
				if (!appendSync) throw new Error("the SQL store's writer appends synchronously");
				// Queued in one tick: they join the path's batch before its append operation starts.
				for (const line of lines) appendSync(line);
				await writer.close();
				// One append a line (U4): one statement inserted each line's part (PostgreSQL's append statement inserts it
				// inside its `WITH`).
				expect(queries.filter(query => /\bINSERT INTO \S*_parts \(/.test(query))).toHaveLength(lines.length);
				expect((await db.row(batched))?.content).toBe(lines.join(""));

				await storage.unlink(source);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [batched]);
				expect(refs.map(row => String(row.sha256))).toEqual([IMAGE_HASH]);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(batched, path.dirname(batched), await db.open());
				expect(imagesOf(resumed)).toEqual([IMAGE]);
				await resumed.close();
			});

			// A streamed load keeps entries before a compaction's kept start out of memory; the open still writes back,
			// and references from the session, every blob the whole session names.
			it("writes back and references, when a session opens, a blob only an entry the load keeps out of memory names", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionDir = db.dir.join("sessions");
				const writer = SessionManager.create(db.dir.join("project"), sessionDir, await db.open());
				const imageId = writer.appendMessage({
					role: "user",
					content: [
						{ type: "text", text: "look ".repeat(100) },
						{ type: "image", data: IMAGE, mimeType: "image/png" },
					],
					timestamp: 1,
				});
				writer.appendMessage(assistant("seen"));
				const keptId = writer.appendMessage({ role: "user", content: "later", timestamp: 3 });
				writer.appendMessage(assistant("again"));
				writer.appendCompaction("summary", undefined, keptId, 1000);
				await writer.flush();
				const sessionFile = writer.getSessionFile() ?? "";
				await writer.close();
				// A session written before the reference table: its image only on this machine, no row, no reference.
				await db.sql(`DELETE FROM ${db.table}_refs`);
				await db.sql(`DELETE FROM ${db.table}_blobs`);

				const store = await db.open();
				const opened = await SessionManager.open(sessionFile, sessionDir, store);
				const imageEntry = opened.getEntry(imageId);
				expect(imageEntry !== undefined && isColdEntry(imageEntry)).toBe(true);
				await opened.close();
				await ageBlobs(db);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [sessionFile]);
				expect(refs.map(row => String(row.sha256))).toEqual([IMAGE_HASH]);
				// Another session naming the image is written and deleted: the opened session's reference keeps the row.
				await store.unlink(await writeImageSession(db, store, [IMAGE_BYTES]));
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
			});

			// An entry's record text (a cold entry's, kept out of memory) externalizes its images as a persisted line
			// does: each one goes to the tier too, so a transcript naming it never waits on a blob the table lacks.
			it("hands the tier each image an entry's record externalizes, and no snapcompact frame", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const blobs = new BlobStore(getBlobsDir(), storage.blobTier);
				const image = imageBytes(25);
				const turn: FileEntry = {
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-11-20T00:00:00.000Z",
					message: {
						role: "user",
						content: [
							{ type: "text", text: "look" },
							{ type: "image", data: image.toString("base64"), mimeType: "image/png" },
						],
						timestamp: 1,
					},
				};
				const compaction: FileEntry = {
					type: "compaction",
					id: "c1",
					parentId: "u1",
					timestamp: "2026-11-20T00:00:01.000Z",
					summary: "summary",
					firstKeptEntryId: "u1",
					tokensBefore: 1000,
					preserveData: { [snapcompact.PRESERVE_KEY]: await frameArchive() },
				};
				expect(entryRecordText(turn, blobs)).toContain(`blob:sha256:${sha256(image)}`);
				expect(entryRecordText(compaction, blobs)).toContain("blob:sha256:");
				await storage.drain();
				expect(await blobHashes(db)).toEqual([sha256(image)]);
			});
		});
	}

	for (const { adapter, url } of ROW_LEASE_BACKENDS) {
		describe.skipIf(!url)(adapter, () => {
			for (const mode of ["append", "full"] as const) {
				for (const remover of ["unlink", "replacing rename"] as const) {
					it.skipIf(adapter !== "postgres")(
						`keeps a late upload while a ${mode} reference is uncommitted and another session is removed by ${remover}`,
						async () => {
							await using db = await openLeaseDb(adapter, url ?? "");
							const a = db.dir.join("sessions", "a.jsonl");
							const b = db.dir.join("sessions", "b.jsonl");
							const source = db.dir.join("sessions", "replacement.jsonl");
							const body = transcript(ID, "IMAGE").replace(
								'"IMAGE"',
								JSON.stringify([{ type: "image", data: `blob:sha256:${IMAGE_HASH}`, mimeType: "image/png" }]),
							);
							const replacement = transcript(Bun.randomUUIDv7(), "replacement");
							const offset = body.indexOf("\n") + 1;
							const setup = await db.open({ claims: false });
							await setup.writeText(b, body);
							if (mode === "append") await setup.writeText(a, body.slice(0, offset));
							if (remover === "replacing rename") await setup.writeText(source, replacement);
							await setup.drain();
							const refs = async () =>
								(
									await db.sql(`SELECT path FROM ${db.table}_refs WHERE sha256 = @1 ORDER BY path`, [
										IMAGE_HASH,
									])
								).map(row => String(row.path));
							expect(await refs()).toEqual([b]);
							expect(await blobHashes(db)).toEqual([]);
							let gate: GatedClient | undefined;
							const sink = await db.open({
								claims: false,
								wrap: client => {
									gate = gatedClient(client, REF_INSERT, "after");
									return gate.client;
								},
							});
							const deleting = await db.open({ claims: false });
							const uploader = await db.open({ claims: false });
							if (!gate) throw new Error("the reference writer's client was not gated");
							gate.close();
							const writing = (async () => {
								if (mode === "append") {
									const writer = sink.openWriter(a);
									await writer.append(body.slice(offset));
									await writer.close();
								} else {
									await sink.writeText(a, body);
								}
								await sink.drain();
							})();
							try {
								expect(
									await Promise.race([gate.paused().then(() => "paused"), writing.then(() => "committed")]),
								).toBe("paused");
								uploader.blobTier.store(IMAGE_HASH, IMAGE_BYTES, "image/png");
								await uploader.drain();
								expect(await refs()).toEqual([b]);
								expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
								if (remover === "unlink") await deleting.unlink(b);
								else await deleting.rename(source, b);
								await deleting.drain();
								expect(await refs()).toEqual([]);
								expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
								expect((await db.row(b))?.content).toBe(remover === "unlink" ? undefined : replacement);
								if (remover === "replacing rename") expect(await db.row(source)).toBeUndefined();
							} finally {
								gate.open();
								await writing;
							}
							expect((await db.row(a))?.content).toBe(body);
							expect(await refs()).toEqual([a]);
							expect((await readBack(uploader, [IMAGE_HASH])).get(IMAGE_HASH)).toEqual(IMAGE_BYTES);
						},
					);
				}
			}

			it("writes no transcript naming an image before its blob's row commits", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				const storage = await db.open({
					wrap: client => {
						gate = gatedClient(client, BLOB_INSERT);
						return gate.client;
					},
				});
				const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), storage);
				manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
				manager.appendMessage(assistant("seen"));
				await manager.flush();
				const sessionFile = manager.getSessionFile() ?? "";

				gate?.close();
				manager.appendMessage(imageTurn("look"));
				const flushing = manager.flush();
				try {
					// The blob's insert is held open; the flush of the line naming it must not finish first.
					const first = await Promise.race([
						gate?.paused().then(() => "blob insert held"),
						flushing.then(() => "transcript flushed"),
					]);
					expect(first).toBe("blob insert held");
					// A real wait: what must not happen is a commit on the database server, which
					// no fake clock reaches. Without the barrier the line commits well within it.
					await Bun.sleep(500);
					// The blob's row is inserted, not committed: the line naming it waits.
					expect((await db.row(sessionFile))?.content ?? "").not.toContain(IMAGE_HASH);
					expect(await blobHashes(db)).toEqual([]);
				} finally {
					gate?.open();
				}
				await flushing;
				expect((await db.row(sessionFile))?.content ?? "").toContain(IMAGE_HASH);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				await manager.close();
			});

			it("writes no first, full transcript naming an image before its blob's row commits, and runs that write once", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				const queries: string[] = [];
				const storage = await db.open({
					wrap: client => {
						gate = gatedClient(
							recordingClient(client, statement => {
								queries.push(statement.sql);
							}),
							BLOB_INSERT,
						);
						return gate.client;
					},
				});
				gate?.close();
				const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), storage);
				// The session's first write is a full one (made once it has an assistant turn), and it names the image.
				manager.appendMessage(imageTurn("look"));
				manager.appendMessage(assistant("seen"));
				const sessionFile = manager.getSessionFile() ?? "";
				const flushing = manager.flush();
				try {
					const first = await Promise.race([
						gate?.paused().then(() => "blob insert held"),
						flushing.then(() => "transcript flushed"),
					]);
					expect(first).toBe("blob insert held");
					// A real wait: what must not happen is a commit on the database server, which no fake clock reaches.
					await Bun.sleep(500);
					expect((await db.row(sessionFile))?.content ?? "").not.toContain(IMAGE_HASH);
				} finally {
					gate?.open();
				}
				await flushing;
				expect((await db.row(sessionFile))?.content ?? "").toContain(IMAGE_HASH);
				// The write waited for its blob before it began, so it ran once: without that wait its first
				// transaction would find the row missing, roll back, and run again once the blob landed. A first
				// write makes the row if it is missing, which MySQL spells `INSERT IGNORE INTO`.
				const sessionRow = new RegExp(`^INSERT (?:IGNORE )?INTO \\S*\\b${db.table} \\(`);
				expect(queries.filter(query => sessionRow.test(query))).toHaveLength(1);
				await manager.close();
			});

			it("writes no streamed full transcript naming an image before its blob's row commits", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				const storage = await db.open({
					wrap: client => {
						gate = gatedClient(client, BLOB_INSERT);
						return gate.client;
					},
				});
				const file = db.dir.join("sessions", "streamed.jsonl");
				const image = imageBytes(23);
				gate?.close();
				storage.blobTier.store(sha256(image), image, "image/png");
				// Through the spool and `writeFullStream`: staged parts, then one swap.
				const writing = storage
					.writeLinesAtomic(file, transcript(ID, `blob:sha256:${sha256(image)}`).split(/(?<=\n)/))
					.then(() => storage.drain());
				try {
					const first = await Promise.race([
						gate?.paused().then(() => "blob insert held"),
						writing.then(() => "transcript written"),
					]);
					expect(first).toBe("blob insert held");
					// A real wait: what must not happen is a commit on the database server, which no fake clock reaches.
					await Bun.sleep(500);
					// The blob's row is inserted, not committed: the swap that publishes the body naming it waits.
					expect(await db.row(file)).toBeUndefined();
				} finally {
					gate?.open();
				}
				await writing;
				expect((await db.row(file))?.content ?? "").toContain(sha256(image));
				expect(await blobHashes(db)).toEqual([sha256(image)]);
			});

			it("keeps a blob another session's delete would take while a write adding a reference to it is open", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				const deleted = await writeImageSession(db, storage, [IMAGE_BYTES]);
				await ageBlobs(db);
				let gate: GatedClient | undefined;
				const writer = await db.open({
					wrap: client => {
						gate = gatedClient(client, REF_INSERT);
						return gate.client;
					},
				});
				const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), writer);
				manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
				manager.appendMessage(assistant("seen"));
				await manager.flush();

				gate?.close();
				manager.appendMessage(imageTurn("the same image"));
				const flushing = manager.flush();
				let first: string | undefined;
				let deleting: Promise<void> | undefined;
				try {
					// The write holds the blob's row shared, its reference not committed (a build without
					// references never gets here, and flushes first).
					await Promise.race([gate?.paused(), flushing]);
					deleting = storage.unlink(deleted).then(() => {});
					// A real wait: the delete must not finish while the write's transaction is open on the server.
					first = await Promise.race([
						deleting.then(() => "deleted"),
						Bun.sleep(1000).then(() => "waiting for the write"),
					]);
				} finally {
					gate?.open();
				}
				await Promise.all([flushing, deleting]);
				expect(first).toBe("waiting for the write");
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				await manager.close();
			});

			// A delete, or a rename replacing a session, that names a blob a write is referencing: the write paused
			// before its reference insert and after it. The delete locks the blob's row before it deletes a reference
			// or looks for a remaining one, so on MySQL and MariaDB it waits there for the write's shared lock and then sees
			// the write's reference: no deadlock, so neither side runs its transaction again (each drops references
			// once, the write inserts its own once), and the row is kept as it was. The delete takes each reference
			// by its key, which locks no gap the write's insert could meet, so this pair alone does not show the
			// order; the two deletes below do.
			for (const remover of ["delete", "replacing rename"] as const) {
				for (const when of ["before", "after"] as const) {
					it(`keeps the row, with no deadlock or retry, when a ${remover} meets a write paused ${when} its reference insert`, async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const removerQueries: string[] = [];
						const storage = await db.open({
							wrap: client =>
								recordingClient(client, statement => {
									removerQueries.push(statement.sql);
								}),
						});
						const named = await writeImageSession(db, storage, [IMAGE_BYTES]);
						const other = remover === "delete" ? undefined : await writeImageSession(db, storage, []);
						await ageBlobs(db);
						const created = await blobCreatedMs(db);
						let gate: GatedClient | undefined;
						const queries: string[] = [];
						const writer = await db.open({
							wrap: client => {
								gate = gatedClient(
									recordingClient(client, statement => {
										queries.push(statement.sql);
									}),
									REF_INSERT,
									when,
								);
								return gate.client;
							},
						});
						const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), writer);
						manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
						manager.appendMessage(assistant("seen"));
						await manager.flush();

						queries.length = 0;
						removerQueries.length = 0;
						gate?.close();
						manager.appendMessage(imageTurn("the same image"));
						const flushing = manager.flush();
						let first: string | undefined;
						let removing: Promise<void> | undefined;
						try {
							// The write holds the blob's row shared, its reference not inserted (or not committed).
							await Promise.race([gate?.paused(), flushing]);
							removing = (other ? storage.rename(other, named) : storage.unlink(named)).then(() => {});
							// A real wait: the remover must not finish while the write's transaction is open on the server.
							first = await Promise.race([
								removing.then(() => "removed"),
								Bun.sleep(1000).then(() => "waiting for the write"),
							]);
						} finally {
							gate?.open();
						}
						await Promise.all([flushing, removing]);
						// On PostgreSQL the append statement locks the blob's row and inserts the reference together: a
						// write paused before it holds no blob row, so the remover takes the blob, and the write lands it
						// again (a new row) and runs its statement once more.
						const landsAgain = adapter === "postgres" && when === "before";
						expect({
							first,
							blobs: await blobHashes(db),
							landedAgain: (await blobCreatedMs(db)) !== created,
							referenceInserts: queries.filter(query => REF_INSERT.test(query)).length,
							removerReferenceDeletes: removerQueries.filter(query => REF_DELETE.test(query)).length,
						}).toEqual({
							first: landsAgain ? "removed" : "waiting for the write",
							blobs: [IMAGE_HASH],
							landedAgain: landsAgain,
							referenceInserts: landsAgain ? 2 : 1,
							removerReferenceDeletes: 1,
						});
						expect((await db.row(manager.getSessionFile() ?? ""))?.content ?? "").toContain(IMAGE_HASH);
						await manager.close();
					});
				}
			}

			// Two deletes, at once, of two sessions that name one blob. The first is paused before it locks the
			// blob's row; the second then runs whole. Each locks the blob's row before it deletes a reference or
			// looks for a remaining one, so the second takes the row, drops its own reference, sees the first's, keeps
			// the row and commits, and the first then drops its reference and the row. Out of that order (a
			// delete's references deleted before its blob locks), on MySQL and MariaDB the first holds its deleted
			// reference's index entry, the second's look for a remaining reference waits on it while holding the
			// blob's row, and the first then waits for that row: a deadlock.
			it.skipIf(adapter === "sqlite")(
				"deletes at once two sessions that name one blob, with no deadlock or retry",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					const storage = await db.open({ wrap: client => deadlockLog(client, deadlocks) });
					let gate: GatedClient | undefined;
					const first = await db.open({
						wrap: client => {
							gate = gatedClient(deadlockLog(client, deadlocks), BLOB_EXCLUSIVE_LOCK, "before");
							return gate.client;
						},
					});
					const p = await writeImageSession(db, storage, [IMAGE_BYTES]);
					const q = await writeImageSession(db, storage, [IMAGE_BYTES]);
					await ageBlobs(db);
					await first.refresh();

					gate?.close();
					const deletingP = first.unlink(p);
					let deletingQ: Promise<void> | undefined;
					let early: string | undefined;
					try {
						await Promise.race([gate?.paused(), deletingP]);
						deletingQ = storage.unlink(q).then(() => {});
						// A real wait: what is measured is whether the second delete meets a lock of the first's on the server.
						early = await Promise.race([
							deletingQ.then(() => "deleted"),
							Bun.sleep(1000).then(() => "waiting for the first delete"),
						]);
					} finally {
						gate?.open();
					}
					await Promise.all([deletingP, deletingQ]);
					expect({
						early,
						deadlocks,
						paths: await db.paths(),
						blobs: await blobHashes(db),
						refs: await db.sql(`SELECT path FROM ${db.table}_refs`),
					}).toEqual({ early: "deleted", deadlocks: [], paths: [], blobs: [], refs: [] });
				},
			);

			it("keeps the row, with no deadlock or retry, when a delete meets a full write paused before its blob rows' lock", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const removerQueries: string[] = [];
				const storage = await db.open({
					wrap: client =>
						recordingClient(client, statement => {
							removerQueries.push(statement.sql);
						}),
				});
				let gate: GatedClient | undefined;
				const queries: string[] = [];
				const writer = await db.open({
					wrap: client => {
						gate = gatedClient(
							recordingClient(client, statement => {
								queries.push(statement.sql);
							}),
							BLOB_SHARE_LOCK,
							"before",
						);
						return gate.client;
					},
				});
				// Paths sort by creation: the deleted session, one with parts and no reference (so the delete's
				// look at the parts table stops short of the writer's), then the writer's, whose reference row
				// comes right after the deleted session's in the reference table.
				const deleted = await writeImageSession(db, storage, [IMAGE_BYTES]);
				await writeImageSession(db, storage, []);
				const written = await writeImageSession(db, writer, [IMAGE_BYTES]);
				await ageBlobs(db);
				const created = await blobCreatedMs(db);
				const content = (await db.row(written))?.content ?? "";
				expect(content).toContain(IMAGE_HASH);

				queries.length = 0;
				removerQueries.length = 0;
				gate?.close();
				// A full write of the session's content: it locks its blob rows, then deletes only the references the
				// content no longer names (none here) and inserts the ones it names.
				const writing = writer.writeText(written, content).then(() => writer.drain());
				let removing: Promise<void> | undefined;
				try {
					await Promise.race([gate?.paused(), writing]);
					removing = storage.unlink(deleted).then(() => {});
					// A real wait: what is measured is whether the delete meets a lock of the write's on the server.
					await Promise.race([removing, Bun.sleep(1000)]);
				} finally {
					gate?.open();
				}
				await Promise.all([writing, removing]);
				expect({
					blobs: await blobHashes(db),
					created: await blobCreatedMs(db),
					refs: (await db.sql(`SELECT path FROM ${db.table}_refs`)).map(row => String(row.path)),
					writerReferenceDeletes: queries.filter(query => REF_DELETE.test(query)).length,
					removerReferenceDeletes: removerQueries.filter(query => REF_DELETE.test(query)).length,
				}).toEqual({
					blobs: [IMAGE_HASH],
					created,
					refs: [written],
					writerReferenceDeletes: 0,
					removerReferenceDeletes: 1,
				});
			});

			// A full write that stops naming a blob: session P named T and is rewritten to name only U; session Q
			// also names T, sorts just before P, and is deleted while P's write is paused after it deleted its
			// references. The write read those references first and locked T's row too, so the delete waits for
			// the write's commit and then takes T with its last reference. With U before T, the write's insert of
			// (P, U) falls in the gap the delete's reference delete would lock (on MySQL and MariaDB, the
			// deadlock of a write that locks only U's row); with U after T, the control, it does not.
			for (const order of ["before", "after"] as const) {
				it(`drops, with no deadlock or retry, the row of a blob a full write stops naming, when a delete of another session naming it meets the write (U sorts ${order} T)`, async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const removerQueries: string[] = [];
					const storage = await db.open({
						wrap: client =>
							recordingClient(client, statement => {
								removerQueries.push(statement.sql);
							}),
					});
					let gate: GatedClient | undefined;
					const queries: string[] = [];
					const writer = await db.open({
						wrap: client => {
							gate = gatedClient(
								recordingClient(client, statement => {
									queries.push(statement.sql);
								}),
								REF_DELETE,
								"after",
							);
							return gate.client;
						},
					});
					const [low, high] = [imageBytes(21), imageBytes(22)].sort((a, b) => (sha256(a) < sha256(b) ? -1 : 1));
					const [kept, dropped] = order === "before" ? [low, high] : [high, low];
					// Q, then P: Q's references sort right before P's in the reference table.
					const q = await writeImageSession(db, storage, [dropped]);
					const p = await writeImageSession(db, writer, [dropped]);
					writer.blobTier.store(sha256(kept), kept, "image/png");
					await writer.drain();
					await ageBlobs(db);
					const [row] = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 = @1`, [sha256(kept)]);
					const created = Number(row?.created_ms);
					const content = ((await db.row(p))?.content ?? "").replaceAll(sha256(dropped), sha256(kept));

					queries.length = 0;
					removerQueries.length = 0;
					gate?.close();
					const writing = writer.writeText(p, content).then(() => writer.drain());
					let first: string | undefined;
					let removing: Promise<void> | undefined;
					try {
						await Promise.race([gate?.paused(), writing]);
						removing = storage.unlink(q).then(() => {});
						// A real wait: the delete must not finish while the write's transaction is open on the server.
						first = await Promise.race([
							removing.then(() => "removed"),
							Bun.sleep(1000).then(() => "waiting for the write"),
						]);
					} finally {
						gate?.open();
					}
					await Promise.all([writing, removing]);
					const [keptRow] = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 = @1`, [
						sha256(kept),
					]);
					expect({
						first,
						blobs: await blobHashes(db),
						created: Number(keptRow?.created_ms),
						refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs`)).map(found => [
							String(found.path),
							String(found.sha256),
						]),
						writerReferenceDeletes: queries.filter(query => REF_DELETE.test(query)).length,
						writerReferenceInserts: queries.filter(query => REF_INSERT.test(query)).length,
						removerReferenceDeletes: removerQueries.filter(query => REF_DELETE.test(query)).length,
					}).toEqual({
						first: "waiting for the write",
						blobs: [sha256(kept)],
						created,
						refs: [[p, sha256(kept)]],
						writerReferenceDeletes: 1,
						writerReferenceInserts: 1,
						removerReferenceDeletes: 1,
					});
				});
			}

			// The sweep against a write to a dangling reference's path: P named A, and a build that keeps no
			// references deleted P's row, so (P, A) is dangling. A write that re-creates P naming A is paused just
			// after its session row insert, and the sweep runs. The sweep locks no session row on any engine: it
			// locks A's row, which the write takes only after its own, drops (P, A), since the write's row is not
			// committed, and does not wait; the write then references A again, with no deadlock. The control: the
			// write creates another session naming A.
			for (const target of ["the dangling path", "another path"] as const) {
				it(`sweeps, with no deadlock or retry, the dangling references while a write to ${target} naming the blob is open`, async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const sweeperQueries: string[] = [];
					const storage = await db.open({
						wrap: client =>
							recordingClient(client, statement => {
								sweeperQueries.push(statement.sql);
							}),
					});
					const sessionRow = new RegExp(`^INSERT (?:IGNORE )?INTO \\S*\\b${db.table} \\(`);
					let gate: GatedClient | undefined;
					const queries: string[] = [];
					const writer = await db.open({
						wrap: client => {
							gate = gatedClient(
								recordingClient(client, statement => {
									queries.push(statement.sql);
								}),
								sessionRow,
								"after",
							);
							return gate.client;
						},
					});
					const p = await writeImageSession(db, storage, [IMAGE_BYTES]);
					const content = (await db.row(p))?.content ?? "";
					await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [p]);
					await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [p]);
					const written = target === "the dangling path" ? p : db.dir.join("sessions", "other.jsonl");
					const created = await blobCreatedMs(db);

					queries.length = 0;
					sweeperQueries.length = 0;
					gate?.close();
					const writing = writer.writeText(written, content).then(() => writer.drain());
					let first: string | undefined;
					let sweeping: Promise<unknown> | undefined;
					try {
						await Promise.race([gate?.paused(), writing]);
						sweeping = storage.blobTier.sweep(new Set(), NO_BLOB_IS_OLD, true);
						// A real wait: what is measured is whether the sweep meets a lock of the write's on the server.
						first = await Promise.race([
							sweeping.then(() => "swept"),
							Bun.sleep(1000).then(() => "waiting for the write"),
						]);
					} finally {
						gate?.open();
					}
					await Promise.all([writing, sweeping]);
					// No engine's sweep waits: it locks no session row, and the write takes A's row only after the sweep.
					expect({
						first,
						blobs: await blobHashes(db),
						created: await blobCreatedMs(db),
						refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs`)).map(found => [
							String(found.path),
							String(found.sha256),
						]),
						writerSessionRowInserts: queries.filter(query => sessionRow.test(query)).length,
						writerReferenceInserts: queries.filter(query => REF_INSERT.test(query)).length,
						sweeperBlobLocks: sweeperQueries.filter(query => BLOB_EXCLUSIVE_LOCK.test(query)).length,
					}).toEqual({
						first: "swept",
						blobs: [IMAGE_HASH],
						created,
						refs: [[written, IMAGE_HASH]],
						writerSessionRowInserts: 1,
						writerReferenceInserts: 1,
						sweeperBlobLocks: 1,
					});
				});
			}

			// Two writes create again, at once, two dangling paths of one blob that sort next to each other, while
			// the sweep runs, paused before its first blob-table statement. A build that keeps no references deleted
			// the two rows; InnoDB keeps them delete-marked until purge, held back here by a read view another
			// connection keeps open until both writes have reached the server. At 726a4311 the sweep held a share lock
			// on each delete-marked row (`lockSessionRows`), so each write waited in its insert's duplicate check;
			// purge then removed both rows and made each write's waiting lock a gap lock before the next row, and
			// each write waited to insert into the gap the other held: a deadlock, after which one write ran again.
			// The sweep now locks no session row, so neither write waits for it.
			it.skipIf(adapter !== "mysql")(
				"creates again two dangling paths of one gap while the sweep runs and purge removes their rows, with no deadlock or retry",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const storage = await db.open();
					let gate: GatedClient | undefined;
					const sweeper = await db.open({
						wrap: client => {
							gate = gatedClient(client, /^SELECT .* FROM \S*_blobs\b/, "before");
							return gate.client;
						},
					});
					const deadlocks: string[] = [];
					const queries: string[][] = [[], []];
					const writers = [
						await db.open({
							wrap: client =>
								deadlockLog(
									recordingClient(client, statement => {
										(queries[0] as string[]).push(statement.sql);
									}),
									deadlocks,
								),
						}),
						await db.open({
							wrap: client =>
								deadlockLog(
									recordingClient(client, statement => {
										(queries[1] as string[]).push(statement.sql);
									}),
									deadlocks,
								),
						}),
					];
					const sessionRow = new RegExp(`^INSERT (?:IGNORE )?INTO \\S*\\b${db.table} \\(`);
					const p = await writeImageSession(db, storage, [IMAGE_BYTES]);
					const content = (await db.row(p))?.content ?? "";
					const [a, k1, k2, z] = ["a", "k1", "k2", "z"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [
						string,
						string,
						string,
						string,
					];
					for (const path of [a, k1, k2, z]) await storage.writeText(path, content);
					await storage.drain();

					const releasePurge = await holdPurge(db);
					let early: string | undefined;
					let sweeping: Promise<unknown> | undefined;
					let writing: Promise<unknown> | undefined;
					try {
						for (const path of [k1, k2]) {
							await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [path]);
							await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [path]);
						}
						gate?.close();
						sweeping = sweeper.blobTier.sweep(new Set(), NO_BLOB_IS_OLD, true);
						await Promise.race([gate?.paused(), sweeping]);
						let settled = false;
						writing = Promise.all(
							writers.map((writer, index) =>
								writer.writeText(index === 0 ? k1 : k2, content).then(() => writer.drain()),
							),
						).finally(() => {
							settled = true;
						});
						// A real wait: what is measured is whether the writes meet a lock of the sweep's on the server.
						early = await Promise.race([
							writing.then(() => "written"),
							Bun.sleep(1000).then(() => "waiting for the sweep"),
						]);
						await releasePurge();
						// Purge runs when InnoDB schedules it, and shows only in what it does to writes still waiting
						// here: both waiting writes deadlock once it has removed the rows.
						await until(() => settled || deadlocks.length > 0, 30_000).catch(() => undefined);
					} finally {
						await releasePurge();
						gate?.open();
					}
					await Promise.all([writing, sweeping]);
					expect({
						early,
						deadlocks,
						writerSessionRowInserts: queries.map(list => list.filter(query => sessionRow.test(query)).length),
						paths: await db.paths(),
						refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs ORDER BY path`)).map(found => [
							String(found.path),
							String(found.sha256),
						]),
					}).toEqual({
						early: "written",
						deadlocks: [],
						writerSessionRowInserts: [1, 1],
						paths: [p, a, k1, k2, z],
						refs: [p, a, k1, k2, z].map(path => [path, IMAGE_HASH]),
					});
				},
			);

			// The sweep reads the session rows only after it locks the blob's row: a write that creates a dangling
			// path again, naming the blob, and commits while the sweep waits at that lock keeps its reference. A read
			// before the lock (of the blob rows or the session rows) would fix MySQL's snapshot before that write
			// committed, and the sweep would drop the reference the write had just added.
			it("keeps the reference of a write that creates a dangling path again while the sweep waits to lock the blob's row", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				let gate: GatedClient | undefined;
				const sweeper = await db.open({
					wrap: client => {
						gate = gatedClient(client, BLOB_EXCLUSIVE_LOCK, "before");
						return gate.client;
					},
				});
				const p = await writeImageSession(db, storage, [IMAGE_BYTES]);
				const content = (await db.row(p))?.content ?? "";
				await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [p]);
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [p]);

				gate?.close();
				const sweeping = sweeper.blobTier.sweep(new Set(), NO_BLOB_IS_OLD, true);
				let writing: Promise<unknown> | undefined;
				let first: string | undefined;
				try {
					await Promise.race([gate?.paused(), sweeping]);
					writing = storage.writeText(p, content).then(() => storage.drain());
					// A real wait: what is measured is whether the write meets a lock of the sweep's on the server.
					first = await Promise.race([
						writing.then(() => "written"),
						Bun.sleep(1000).then(() => "waiting for the sweep"),
					]);
				} finally {
					gate?.open();
				}
				await Promise.all([writing, sweeping]);
				expect({
					first,
					blobs: await blobHashes(db),
					refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs`)).map(found => [
						String(found.path),
						String(found.sha256),
					]),
				}).toEqual({
					// SQLite runs one writer at a time.
					first: adapter === "sqlite" ? "waiting for the sweep" : "written",
					blobs: [IMAGE_HASH],
					refs: [[p, IMAGE_HASH]],
				});
			});

			// The same write with no blob row for the two to meet at: no lock orders them, so the sweep leaves that
			// reference. If it dropped it, a later upload of the blob would look unused to a gc that reads references.
			it("keeps the reference of a write that creates a dangling path again, naming a blob the table lacks, while the sweep runs", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open();
				let gate: GatedClient | undefined;
				const writer = await db.open({
					wrap: client => {
						gate = gatedClient(client, REF_INSERT);
						return gate.client;
					},
				});
				const p = db.dir.join("sessions", "again.jsonl");
				const content = transcript(ID, `blob:sha256:${IMAGE_HASH}`);
				await storage.writeText(p, content);
				await storage.drain();
				await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [p]);
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [p]);

				gate?.close();
				const writing = writer.writeText(p, content).then(() => writer.drain());
				let sweeping: Promise<unknown> | undefined;
				try {
					await Promise.race([gate?.paused(), writing]);
					sweeping = storage.blobTier.sweep(new Set(), NO_BLOB_IS_OLD, true);
					// A real wait: on MySQL a sweep that takes the reference waits on the server for the write's lock.
					await Promise.race([sweeping, Bun.sleep(1000)]);
				} finally {
					gate?.open();
				}
				await Promise.all([writing, sweeping]);
				expect({
					paths: await db.paths(),
					refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs`)).map(found => [
						String(found.path),
						String(found.sha256),
					]),
				}).toEqual({ paths: [p], refs: [[p, IMAGE_HASH]] });
			});

			// A rename onto a dangling path whose row InnoDB keeps delete-marked (purge held back) while the sweep
			// runs: S sorts after D, and both had references to the blob. At 726a4311 the sweep, paused after locking
			// D's delete-marked row shared, then wanted S's row, which the rename held; the rename held S and its
			// UPDATE waited for D's key, outside path order: a deadlock (seen on MariaDB in the soak). The sweep now
			// locks no session row, so there is nothing for it to pause at, and neither transaction waits for the other.
			it.skipIf(adapter !== "mysql")(
				"renames a session onto a dangling path, delete-marked until purge, while the sweep runs, with no deadlock or retry",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					const storage = await db.open({ wrap: client => deadlockLog(client, deadlocks) });
					let gate: GatedClient | undefined;
					const sweeper = await db.open({
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(`FROM \\S*\\b${db.table} WHERE .*LOCK IN SHARE MODE$`),
							);
							return gate.client;
						},
					});
					const p = await writeImageSession(db, storage, [IMAGE_BYTES]);
					const content = (await db.row(p))?.content ?? "";
					const [d, s] = ["d", "s"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [string, string];
					for (const path of [d, s]) await storage.writeText(path, content);
					await storage.drain();

					const releasePurge = await holdPurge(db);
					let renaming: Promise<unknown> | undefined;
					let sweeping: Promise<unknown> | undefined;
					try {
						for (const path of [d, s]) {
							await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [path]);
							await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [path]);
						}
						await storage.refresh();
						gate?.close();
						sweeping = sweeper.blobTier.sweep(new Set(), NO_BLOB_IS_OLD, true);
						await Promise.race([gate?.paused(), sweeping]);
						await storage.writeText(s, content);
						renaming = storage.rename(s, d);
						// A real wait: what is measured is whether the rename meets a lock of the sweep's on the server.
						await Promise.race([renaming, Bun.sleep(1000)]);
					} finally {
						gate?.open();
						await releasePurge();
					}
					await Promise.all([renaming, sweeping]);
					expect({
						deadlocks,
						paths: await db.paths(),
						d: (await db.row(d))?.content,
						refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs ORDER BY path`)).map(found => [
							String(found.path),
							String(found.sha256),
						]),
					}).toEqual({
						deadlocks: [],
						paths: [p, d],
						d: content,
						refs: [p, d].map(path => [path, IMAGE_HASH]),
					});
				},
			);

			// A replacing rename whose destination another client creates after the rename read which rows there
			// are, paused just before its UPDATE: on MySQL and MariaDB a destination with no row is not locked, and
			// PostgreSQL locks no row that is not there, so the UPDATE meets the new row on the primary key (1062,
			// 23505). The first attempt captured the destination as "absent" under its locks, and every later attempt
			// compares that frozen expectation (CHAIN9 r6 section 3): the next attempt finds the other client's row and
			// is refused (`SessionWriteConflictError`, not sent), so both rows stay.
			it.skipIf(adapter === "sqlite")(
				"refuses, through rename, a destination another client creates after the rename read which rows there are: the retry compares the frozen absent (CHAIN9 r6 section 3)",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(client, new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`), "before");
							return gate.client;
						},
					});
					const other = await db.open({ claims: false });
					const [src, dst] = ["a-src", "b-dst"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [
						string,
						string,
					];
					const moved = transcript(ID, "moved");
					await renamer.writeText(src, moved);
					await renamer.drain();

					gate?.close();
					const renaming = renamer.rename(src, dst).then(
						() => undefined,
						(err: unknown) => err,
					);
					try {
						await Promise.race([gate?.paused(), renaming]);
						await other.writeText(dst, transcript(ID, "created meanwhile"));
						await other.drain();
					} finally {
						gate?.open();
					}
					const error = await renaming;
					expect({
						error: error instanceof Error ? error.name : error,
						paths: await db.paths(),
						src: (await db.row(src))?.content,
						dst: (await db.row(dst))?.content,
					}).toEqual({
						error: SessionWriteConflictError.name,
						paths: [src, dst],
						src: moved,
						dst: transcript(ID, "created meanwhile"),
					});
				},
			);

			// A replacing rename whose every attempt meets a destination created after its read: the collision is
			// injected into each attempt's UPDATE (T4 above is the real one). After as many attempts as a
			// deadlock's retry (5), the rename rejects with SessionRenameRaceError, the last collision its cause,
			// and nothing changed.
			it("rejects with SessionRenameRaceError, changing nothing, a rename whose every attempt meets a new destination", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const renameRow = new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`);
				let collisions = 0;
				const collide = (query: string): void => {
					if (!renameRow.test(query)) return;
					collisions++;
					throw Object.assign(
						new Error("Duplicate entry (injected)"),
						{
							mysql: { errno: 1062 },
							postgres: { errno: "23505" },
							sqlite: { code: "SQLITE_CONSTRAINT_PRIMARYKEY" },
						}[adapter],
					);
				};
				const collided = (transaction: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe(query, values) {
						collide(query);
						return transaction.unsafe(query, values);
					},
				});
				const renamer = await db.open({
					claims: false,
					wrap: client => ({
						options: client.options,
						unsafe: (query, values) => client.unsafe(query, values),
						transaction: callback => client.transaction(transaction => callback(collided(transaction))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, collided),
					}),
				});
				const [src, dst] = ["a-src", "b-dst"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [
					string,
					string,
				];
				const content = transcript(ID, "not moved");
				await renamer.writeText(src, content);
				await renamer.drain();

				const error = await rejection(renamer.rename(src, dst));
				expect({
					name: error instanceof Error ? error.name : undefined,
					raced: error instanceof SessionRenameRaceError ? [error.src, error.dst, error.attempts] : undefined,
					cause: error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined,
					collisions,
					paths: await db.paths(),
					src: (await db.row(src))?.content,
				}).toEqual({
					name: "SessionRenameRaceError",
					raced: [src, dst, 5],
					cause: "Duplicate entry (injected)",
					collisions: 5,
					paths: [src],
					src: content,
				});
			});

			// The one deadlock the lock order leaves (docs/session.md, "Races"): a rename whose destination has no
			// row takes that key by its UPDATE, after the source's lock, and a delete with the artifacts directory
			// locks, on MySQL and MariaDB, the rows of the directory's key range and the gaps around them, in path
			// order. The rename D → B, both under the directory of A, is paused before its UPDATE, holding D; the
			// delete of A with its artifacts locks A, then M with the gap before it, where B goes, and waits for D
			// (the server reports it); the rename's UPDATE then waits for that gap. InnoDB rolls one back (1213), and
			// the deadlock retry runs it again: they end as one after the other does, the rename first (the delete
			// then takes B) or the delete first (the rename then finds no D).
			it.skipIf(adapter !== "mysql")(
				"deadlocks once, and runs the rolled-back side again, when a delete with artifacts locks the gap of a rename's destination under the directory",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`),
								"before",
							);
							return gate.client;
						},
					});
					let trackedDeleter: InFlightClient | undefined;
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							trackedDeleter = inFlightClient(deadlockLog(client, deadlocks));
							return trackedDeleter.client;
						},
					});
					const [a, c] = ["a", "c"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [string, string];
					const [b, m, d] = ["b-dst", "m", "z-src"].map(name => db.dir.join("sessions", "a", `${name}.jsonl`)) as [
						string,
						string,
						string,
					];
					for (const path of [a, m, d, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
					await renamer.drain();
					await deleter.refresh();

					gate?.close();
					const renaming = renamer.rename(d, b).then(
						() => "renamed",
						(err: unknown) => (err instanceof Error && "code" in err ? String(err.code) : String(err)),
					);
					let deleting: Promise<void> | undefined;
					let deleteWaits = "none";
					try {
						await Promise.race([gate?.paused(), renaming]);
						deleting = deleter.deleteSessionWithArtifacts(a).then(() => {});
						// The delete's lock reaches D, which the rename holds, before the UPDATE runs: the server reports it.
						deleteWaits = await lockWaitOf(db, trackedDeleter, deleting);
					} finally {
						gate?.open();
					}
					const [renamed] = await Promise.all([renaming, deleting]);
					expect({ deleteWaits, deadlocks: deadlocks.length, paths: await db.paths() }).toEqual({
						deleteWaits: "lock",
						deadlocks: 1,
						paths: [c],
					});
					// The rename first, or the delete first, which leaves it no source.
					expect(["renamed", "ENOENT"]).toContain(renamed);
				},
			);

			// A rename into the gap after the directory, from a source past the first row after it: the delete's
			// range lock takes A, the rows under its directory and the gap up to C, the first row past it (on MariaDB C
			// itself too), and never reaches D, which the rename D → B holds, paused before its UPDATE. So the delete
			// waits for nothing and commits; the rename's UPDATE into B, in the gap before C, then goes on, and nothing
			// deadlocks. (A lock that scanned the whole table, as a prefix compare no index serves does, reached D,
			// waited for it, and deadlocked with the UPDATE.)
			it.skipIf(adapter !== "mysql")(
				"lets a delete with artifacts commit without waiting for a rename that holds a source past the directory's range, with no deadlock, and the rename then lands in the gap after the directory",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`),
								"before",
							);
							return gate.client;
						},
					});
					let trackedDeleter: InFlightClient | undefined;
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							trackedDeleter = inFlightClient(deadlockLog(client, deadlocks));
							return trackedDeleter.client;
						},
					});
					const [a, b, c, d] = ["a", "b-dst", "c", "d-src"].map(name =>
						db.dir.join("sessions", `${name}.jsonl`),
					) as [string, string, string, string];
					const moved = transcript(ID, "moved");
					for (const path of [a, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
					await renamer.writeText(d, moved);
					await renamer.drain();
					await deleter.refresh();

					gate?.close();
					const renaming = renamer.rename(d, b);
					let deleting: Promise<void> | undefined;
					let deleteWaits = "none";
					try {
						await Promise.race([gate?.paused(), renaming]);
						deleting = deleter.deleteSessionWithArtifacts(a).then(() => {});
						// The range never reaches D: the delete ends without waiting.
						deleteWaits = await lockWaitOf(db, trackedDeleter, deleting);
					} finally {
						gate?.open();
					}
					await Promise.all([renaming, deleting]);
					expect({
						deleteWaits,
						paths: await db.paths(),
						b: (await db.row(b))?.content,
						c: (await db.row(c))?.content,
						deadlocks: deadlocks.length,
					}).toEqual({
						deleteWaits: "none",
						paths: [b, c],
						b: moved,
						c: transcript(ID, "kept apart"),
						deadlocks: 0,
					});
				},
			);

			// The wait behind the case above, read from the server: with the delete held right after its directory lock,
			// a rename D → B waits for it. The rename locks D, outside the directory's range, and waits at its UPDATE
			// into B: the range lock also takes the gap before C, the first row past the directory, where B goes (on
			// MariaDB C itself too). The delete waits for nothing the rename holds, so it commits, the rename goes on,
			// and nothing deadlocks.
			it.skipIf(adapter !== "mysql")(
				"makes a rename into the gap after a deleted artifacts directory wait at its UPDATE until the delete commits: the delete's range lock takes the gap before the first row past the directory",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					let gate: GatedClient | undefined;
					let tracked: InFlightClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							tracked = inFlightClient(deadlockLog(client, deadlocks));
							return tracked.client;
						},
					});
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(
									`^SELECT path(?:, mtime_ms)? FROM \\S*\\b${db.table}\\b${FORCED} WHERE path IN \\(.*FOR UPDATE$`,
								),
								"after",
							);
							return gate.client;
						},
					});
					const [a, b, c, d] = ["a", "b-dst", "c", "d-src"].map(name =>
						db.dir.join("sessions", `${name}.jsonl`),
					) as [string, string, string, string];
					const moved = transcript(ID, "moved");
					for (const path of [a, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
					await renamer.writeText(d, moved);
					await renamer.drain();
					await deleter.refresh();

					gate?.close();
					const deleting = deleter.deleteSessionWithArtifacts(a);
					let renaming: Promise<void> | undefined;
					let settled = false;
					let waits = "none";
					let lockWaits = 0;
					let waitedForTheDelete = false;
					try {
						await Promise.race([gate?.paused(), deleting]);
						renaming = renamer
							.rename(d, b)
							.finally(() => {
								settled = true;
							})
							.then(() => {});
						// The wait: the statement the rename has had in flight for 200 ms, and the server's own record that
						// the rename's transaction, on its connection, waits for a lock.
						const until = Date.now() + 3000;
						while (Date.now() < until && !settled) {
							const pending = tracked?.waiting();
							if (pending && pending.ms >= 200) {
								waits = /^UPDATE\b/i.test(pending.query)
									? "update"
									: /\bFOR UPDATE$/i.test(pending.query)
										? "lock"
										: pending.query.slice(0, 80);
								const [row] = (await db.sql(
									"SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = @1 AND trx_state = 'LOCK WAIT'",
									[pending.connection],
								)) as Array<{ n?: unknown }>;
								lockWaits = Number(row?.n ?? 0);
								if (lockWaits > 0) break;
							}
							// INNODB_TRX's cache refills only after 100 ms without a read (see lockWaitOf).
							await Bun.sleep(150);
						}
						waitedForTheDelete = !settled;
					} finally {
						gate?.open();
					}
					await Promise.all([deleting, renaming]);
					expect({
						waits,
						lockWaits,
						waitedForTheDelete,
						paths: await db.paths(),
						b: (await db.row(b))?.content,
						deadlocks: deadlocks.length,
					}).toEqual({
						waits: "update",
						lockWaits: 1,
						waitedForTheDelete: true,
						paths: [b, c],
						b: moved,
						deadlocks: 0,
					});
				},
			);

			// A rename whose source is the first row past the deleted directory, into the gap just before it. The
			// rename b-src → a7-dst is paused before its UPDATE, holding b-src. The delete of A with its artifacts locks
			// A and its directory's range, and with it the gap before b-src. MariaDB locks b-src itself too (a next-key
			// lock on the first row past the range): there the delete waits for b-src, the rename's UPDATE into a7-dst,
			// in that gap, then waits for the delete, InnoDB rolls one back (1213), and the retry runs it again. MySQL
			// locks only the gap before the first row past a range: there the delete waits for nothing and commits,
			// the rename's UPDATE goes on after it, and nothing deadlocks. The end state is the same on both.
			it.skipIf(adapter !== "mysql")(
				"runs the rolled-back side again when a rename's source is the first row past a deleted artifacts directory on MariaDB, whose range lock takes that row; on MySQL, which takes only the gap before it, neither waits for the other",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`),
								"before",
							);
							return gate.client;
						},
					});
					let trackedDeleter: InFlightClient | undefined;
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							trackedDeleter = inFlightClient(deadlockLog(client, deadlocks));
							return trackedDeleter.client;
						},
					});
					// In path order: a, then a's directory, then a7-dst (no row), then b-src, then c.
					const [a, into, first, c] = ["a", "a7-dst", "b-src", "c"].map(name =>
						db.dir.join("sessions", `${name}.jsonl`),
					) as [string, string, string, string];
					const moved = transcript(ID, "moved");
					for (const path of [a, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
					await renamer.writeText(first, moved);
					await renamer.drain();
					await deleter.refresh();

					gate?.close();
					const renaming = renamer.rename(first, into);
					let deleting: Promise<void> | undefined;
					let deleteWaits = "none";
					try {
						await Promise.race([gate?.paused(), renaming]);
						deleting = deleter.deleteSessionWithArtifacts(a).then(() => {});
						// The delete's lock must reach b-src, which the rename holds, before the UPDATE runs: the server
						// reports the delete's transaction waiting on its own connection.
						deleteWaits = await lockWaitOf(db, trackedDeleter, deleting);
					} finally {
						gate?.open();
					}
					await Promise.all([renaming, deleting]);
					expect({
						deleteWaits,
						paths: await db.paths(),
						into: (await db.row(into))?.content,
						c: (await db.row(c))?.content,
						deadlocks: deadlocks.length,
					}).toEqual({
						deleteWaits: db.server === "mariadb" ? "lock" : "none",
						paths: [into, c],
						into: moved,
						c: transcript(ID, "kept apart"),
						deadlocks: db.server === "mariadb" ? 1 : 0,
					});
				},
			);

			// A move of a session also renames the rows inside its own artifacts directory: under SQL storage moveTo
			// carries its subagent transcripts and its draft (moveTranscriptTree), one rename each. A delete of that
			// session with its artifacts locks those rows too, so it waits for such a rename until it commits; then the
			// row is outside the directory, and the delete leaves it. Here the rename a/sub → z-moved/a/sub is paused
			// before its UPDATE, holding a/sub, and its destination sorts past every row, in no gap the delete holds:
			// one side waits, and nothing deadlocks.
			it.skipIf(adapter !== "mysql")(
				"makes a delete with artifacts wait for a rename of a row inside a deleted artifacts directory, and leaves the row where the rename put it",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const deadlocks: string[] = [];
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								deadlockLog(client, deadlocks),
								new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`),
								"before",
							);
							return gate.client;
						},
					});
					let trackedDeleter: InFlightClient | undefined;
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							trackedDeleter = inFlightClient(deadlockLog(client, deadlocks));
							return trackedDeleter.client;
						},
					});
					const a = db.dir.join("sessions", "a.jsonl");
					const inside = db.dir.join("sessions", "a", "sub.jsonl");
					const c = db.dir.join("sessions", "c.jsonl");
					const away = db.dir.join("z-moved", "a", "sub.jsonl");
					const sub = transcript(ID, "a subagent");
					for (const path of [a, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
					await renamer.writeText(inside, sub);
					await renamer.drain();
					await deleter.refresh();

					gate?.close();
					const renaming = renamer.renameNoReplace(inside, away);
					let deleting: Promise<void> | undefined;
					let deleteWaits = "none";
					try {
						await Promise.race([gate?.paused(), renaming]);
						deleting = deleter.deleteSessionWithArtifacts(a).then(() => {});
						deleteWaits = await lockWaitOf(db, trackedDeleter, deleting);
					} finally {
						gate?.open();
					}
					await Promise.all([renaming, deleting]);
					expect({
						deleteWaits,
						paths: await db.paths(),
						away: (await db.row(away))?.content,
						deadlocks: deadlocks.length,
					}).toEqual({ deleteWaits: "lock", paths: [c, away], away: sub, deadlocks: 0 });
				},
			);

			// A source inside the directory that moves into the gap just before it deadlocks: the
			// delete's range lock reaches a/s (the rows inside the directory), and waits for its row and the gap before
			// it; the rename's UPDATE into that gap, inside the directory (a/d) or outside it (a.k/s, which sorts after
			// a.jsonl and before a/), then waits for the delete. InnoDB rolls one back (1213),
			// and the retry runs it again, so the end state is one of the two serial orders: the rename first (the
			// delete then takes the row if it is inside the directory) or the delete first (the rename then finds no
			// source, ENOENT).
			for (const [where, destination] of [
				["inside the directory", ["a", "d.jsonl"]],
				["outside it", ["a.k", "s.jsonl"]],
			] as const) {
				it.skipIf(adapter !== "mysql")(
					`runs the rolled-back side again when a rename of a row inside a deleted artifacts directory moves it into the gap just before it, ${where}`,
					async () => {
						await using db = await openLeaseDb(adapter, url ?? "");
						const deadlocks: string[] = [];
						let gate: GatedClient | undefined;
						const renamer = await db.open({
							claims: false,
							wrap: client => {
								gate = gatedClient(
									deadlockLog(client, deadlocks),
									new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`),
									"before",
								);
								return gate.client;
							},
						});
						let trackedDeleter: InFlightClient | undefined;
						const deleter = await db.open({
							claims: false,
							wrap: client => {
								trackedDeleter = inFlightClient(deadlockLog(client, deadlocks));
								return trackedDeleter.client;
							},
						});
						const a = db.dir.join("sessions", "a.jsonl");
						const source = db.dir.join("sessions", "a", "s.jsonl");
						const c = db.dir.join("sessions", "c.jsonl");
						const target = db.dir.join("sessions", ...destination);
						for (const path of [a, c]) await renamer.writeText(path, transcript(ID, "kept apart"));
						await renamer.writeText(source, transcript(ID, "a subagent"));
						await renamer.drain();
						await deleter.refresh();

						gate?.close();
						const renaming = renamer.renameNoReplace(source, target);
						const renamed = renaming.then(
							() => "ok",
							(error: unknown) =>
								String(
									typeof error === "object" && error !== null && "code" in error
										? (error.code ?? error)
										: error,
								),
						);
						let deleting: Promise<void> | undefined;
						let deleteWaits = "none";
						try {
							await Promise.race([gate?.paused(), renaming]);
							deleting = deleter.deleteSessionWithArtifacts(a).then(() => {});
							deleteWaits = await lockWaitOf(db, trackedDeleter, deleting);
						} finally {
							gate?.open();
						}
						await deleting;
						const order = { rename: await renamed, paths: await db.paths() };
						// The rename first: it ends at the target, then the delete takes it if it is inside the directory.
						const renameFirst = {
							rename: "ok",
							paths: target.startsWith(`${a.slice(0, -".jsonl".length)}/`) ? [c] : [target, c],
						};
						const deleteFirst = { rename: "ENOENT", paths: [c] };
						expect({ deleteWaits, deadlocks: deadlocks.length }).toEqual({ deleteWaits: "lock", deadlocks: 1 });
						expect([renameFirst, deleteFirst]).toContainEqual(order);
					},
				);
			}

			// A delete with the artifacts directory locks, on MySQL and MariaDB, the session rows under the directory
			// by its key range: those rows, the gaps between them and the gaps at either end, up to the nearest row
			// outside (MariaDB locks the first row past the range too). Another session's row, or a gap away from the
			// directory, is not locked: its writes commit while the delete runs.
			it.skipIf(adapter !== "mysql")(
				"commits another client's append, full write and new session away from the directory while a delete with artifacts holds its locks",
				async () => {
					// If this regresses, on MySQL and MariaDB a session delete with its artifacts locks every row and gap of
					// the session table until it commits: every other session's append, full write and new session on that
					// database waits for it.
					await using db = await openLeaseDb(adapter, url ?? "");
					let gate: GatedClient | undefined;
					const deleter = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								client,
								new RegExp(
									`^SELECT path(?:, mtime_ms)? FROM \\S*\\b${db.table}${FORCED} WHERE path IN \\(.* FOR UPDATE$`,
								),
							);
							return gate.client;
						},
					});
					const other = await db.open({ claims: false });
					// Sorted: the session before the deleted one, the deleted one and its transcript, the next session (by
					// which the directory's range ends), one after it, and a new session at the end.
					const [before, deleted, next, after, fresh] = [
						"a-before",
						"b-deleted",
						"c-next",
						"d-after",
						"e-fresh",
					].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [string, string, string, string, string];
					const child = db.dir.join("sessions", "b-deleted", "task.jsonl");
					const kept = transcript(ID, "kept");
					for (const path of [before, deleted, child, next, after]) await deleter.writeText(path, kept);
					await deleter.drain();
					await other.refresh();
					const line = `${JSON.stringify({ type: "custom", customType: "note", data: "appended" })}\n`;
					const rewritten = transcript(ID, "rewritten");
					const created = transcript(ID, "created");
					// Whether `write` commits within 10 s while the delete holds its locks. A real wait: a write that waits
					// for a lock sits in the server, which tells the client nothing until the lock wait ends (50 s).
					const outcome = (write: () => Promise<void>): Promise<string> =>
						Promise.race([
							write().then(() => "committed"),
							Bun.sleep(10_000).then(() => "waited for the delete"),
						]);

					gate?.close();
					const deleting = deleter.deleteSessionWithArtifacts(deleted);
					let writes: string[] = [];
					let seen: Record<string, string | undefined> = {};
					try {
						await Promise.race([gate?.paused(), deleting]);
						writes = await Promise.all([
							outcome(async () => {
								const writer = other.openWriter(before);
								await writer.append(line);
								await writer.close();
							}),
							outcome(() => other.writeText(after, rewritten).then(() => {})),
							outcome(() => other.writeText(fresh, created).then(() => {})),
						]);
						seen = {
							before: (await db.row(before))?.content,
							after: (await db.row(after))?.content,
							fresh: (await db.row(fresh))?.content,
						};
					} finally {
						gate?.open();
					}
					await deleting;
					await other.drain();
					expect({ writes, seen, paths: await db.paths() }).toEqual({
						writes: ["committed", "committed", "committed"],
						seen: { before: kept + line, after: rewritten, fresh: created },
						paths: [before, next, after, fresh],
					});
				},
				120_000,
			);

			// A rename moves its source's references one key at a time, from a read after it locks the source's row:
			// another client's append that adds a reference to the source and commits while the rename waits to lock
			// it is in that read, so its reference moves too. On MySQL a read without a lock inside the rename's
			// transaction before that lock would fix the snapshot first, and the appended reference would stay behind.
			it.skipIf(adapter === "sqlite")(
				"moves every reference of a source another client appends to while the rename waits to lock it",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					let gate: GatedClient | undefined;
					const renamer = await db.open({
						claims: false,
						wrap: client => {
							gate = gatedClient(
								client,
								new RegExp(`^SELECT path FROM \\S*\\b${db.table} WHERE path IN \\(.* FOR UPDATE$`),
								"before",
							);
							return gate.client;
						},
					});
					const appender = await db.open({ claims: false });
					const [first, second] = [imageBytes(1), imageBytes(2)];
					for (const data of [first, second]) renamer.blobTier.store(sha256(data), data, "image/png");
					await renamer.drain();
					const [src, dst] = ["a-src", "b-dst"].map(name => db.dir.join("sessions", `${name}.jsonl`)) as [
						string,
						string,
					];
					await renamer.writeText(src, transcript(ID, `blob:sha256:${sha256(first)}`));
					await renamer.drain();
					await appender.refresh();

					gate?.close();
					const renaming = renamer.rename(src, dst);
					try {
						await Promise.race([gate?.paused(), renaming]);
						const writer = appender.openWriter(src);
						await writer.append(transcript(ID, `blob:sha256:${sha256(second)}`));
						await writer.close();
					} finally {
						gate?.open();
					}
					await renaming;
					expect({
						paths: await db.paths(),
						refs: (await db.sql(`SELECT path, sha256 FROM ${db.table}_refs ORDER BY sha256`)).map(found => [
							String(found.path),
							String(found.sha256),
						]),
					}).toEqual({
						paths: [dst],
						refs: [sha256(first), sha256(second)].sort().map(hash => [dst, hash]),
					});
				},
			);

			it("lands again, from this machine's blob store, a blob a delete took while a write naming it waited", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let gate: GatedClient | undefined;
				const storage = await db.open({
					wrap: client => {
						// The DELETE of blob rows (on MySQL and MariaDB with the primary key forced, by comments before FROM).
						gate = gatedClient(client, /^DELETE (?:.* )?FROM \S*_blobs\b/);
						return gate.client;
					},
				});
				const deleted = await writeImageSession(db, storage, [IMAGE_BYTES]);
				const writer = await db.open();
				const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), writer);
				manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
				manager.appendMessage(assistant("seen"));
				await manager.flush();
				// The writer knows the blob is in the table, as a resume that read it does.
				await writer.blobTier.sizes([IMAGE_HASH]);
				await ageBlobs(db);

				gate?.close();
				const deleting = storage.unlink(deleted);
				let flushing: Promise<void> | undefined;
				try {
					// The delete took the row and has not committed.
					const held = await Promise.race([gate?.paused().then(() => true), deleting.then(() => false)]);
					expect(held).toBe(true);
					manager.appendMessage(imageTurn("the same image"));
					flushing = manager.flush();
					// A real wait: the write must reach its lock on the row before the delete commits.
					await Bun.sleep(500);
				} finally {
					gate?.open();
				}
				await Promise.all([deleting, flushing]);
				const sessionFile = manager.getSessionFile() ?? "";
				expect((await db.row(sessionFile))?.content ?? "").toContain(IMAGE_HASH);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);
				await manager.close();
			});

			it("lands an image's blob when another holder took the session over, and the sibling the session moves to resumes with it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-18T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				await manager.claimOpenedSession();
				await manager.flush();

				// Another holder takes the session over; this store finds it at its next write's fence.
				await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
				manager.appendMessage(imageTurn("look"));
				await until(() => manager.getSessionId() !== ID);
				await manager.flush();
				const sibling = manager.getSessionFile() ?? "";
				await manager.close();
				expect(sibling).not.toBe(file);
				expect((await db.row(sibling))?.content ?? "").toContain(IMAGE_HASH);
				expect(await blobHashes(db)).toEqual([IMAGE_HASH]);

				await fsp.rm(getBlobsDir(), { recursive: true, force: true });
				const resumed = await SessionManager.open(sibling, path.dirname(sibling), await db.open({ lease: STILL }));
				const images = resumed
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "user" && typeof entry.message.content !== "string"
							? entry.message.content.filter((block): block is ImageContent => block.type === "image")
							: [],
					);
				expect(images.map(image => image.data)).toEqual([IMAGE]);
				await resumed.close();
			});

			it.skipIf(adapter !== "postgres")(
				"refuses to start on a blob table it cannot write: a column of another type, no primary key, no INSERT grant",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					await (await db.open()).drain();
					const blobs = `${db.table}_blobs`;
					const refusal = async () => String(await rejection(db.open({ createTable: false })));

					await db.sql(`ALTER TABLE ${blobs} ALTER COLUMN mime_type TYPE varchar(100)`);
					expect(await refusal()).toContain("column mime_type of type character varying(100), not text");
					await db.sql(`ALTER TABLE ${blobs} ALTER COLUMN mime_type TYPE text`);
					await db.sql(`ALTER TABLE ${blobs} DROP CONSTRAINT ${blobs}_pkey`);
					expect(await refusal()).toContain("no primary key");
					await db.sql(`ALTER TABLE ${blobs} ADD PRIMARY KEY (sha256)`);

					// A login with row access to the other tables, and only SELECT on the blob table.
					const role = `blob_reader_${process.pid}`;
					const others = `${db.table}, ${db.table}_parts, ${db.table}_refs, ${db.leaseTable}`;
					await db.sql(`CREATE ROLE ${role} LOGIN`);
					const client = new SQL(Object.assign(new URL(db.dsn), { username: role }).toString());
					try {
						await db.sql(`GRANT USAGE ON SCHEMA public TO ${role}`);
						await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${others} TO ${role}`);
						await db.sql(`GRANT SELECT ON ${blobs} TO ${role}`);
						const refused = String(
							await rejection(
								SqlSessionStorage.create({ client, table: db.table, createTable: false, claims: false }),
							),
						);
						expect(refused).toContain("no INSERT privilege for the store's login");
						expect(refused).toContain("no DELETE privilege for the store's login");
					} finally {
						await client.end();
						await db.sql(`REVOKE ALL ON ${others}, ${blobs} FROM ${role}`);
						await db.sql(`REVOKE ALL ON SCHEMA public FROM ${role}`);
						await db.sql(`DROP ROLE IF EXISTS ${role}`);
					}
				},
			);
		});
	}

	it("stores a blob larger than a MySQL server's max_allowed_packet takes in parts that fit it, and one that fits whole", async () => {
		const MIB = 1024 * 1024;
		const inserted: unknown[] = [];
		const storage = await SqlSessionStorage.create({
			client: mysqlStub(sql => {
				if (sql.startsWith("SELECT @@GLOBAL.max_allowed_packet"))
					return [{ max_packet: 2 * MIB, session_packet: 2 * MIB }];
				return undefined;
			}, inserted),
			claims: false,
		});
		const large = imageBytes(6, 1.5 * MIB);
		const small = imageBytes(7, MIB / 4);

		storage.blobTier.store(sha256(large), large, "image/png");
		storage.blobTier.store(sha256(small), small, "image/png");
		await storage.drain();
		// The bound is the packet less 1 MiB: the large image's own row and its two parts, in one pass in hash
		// order (a delete locks them in that order too), then the small one.
		expect(inserted).toEqual([
			...[sha256(large), sha256(large.subarray(0, MIB)), sha256(large.subarray(MIB))].sort(),
			sha256(small),
		]);
	});

	it("refuses to start on MySQL when the blob table has no primary key or the login cannot insert into it", async () => {
		const refused = String(
			await rejection(
				SqlSessionStorage.create({
					client: mysqlStub((sql, values) => {
						// The blob table without its key.
						if (sql.includes("information_schema.KEY_COLUMN_USAGE") && String(values?.[0]).endsWith("_blobs")) {
							return [];
						}
						if (sql.startsWith("INSERT INTO omp_session_files_blobs") && sql.endsWith("WHERE 1 = 0")) {
							throw new Error("INSERT command denied to user 'agent'@'%' for table 'omp_session_files_blobs'");
						}
						return undefined;
					}, []),
					claims: false,
				}),
			),
		);
		expect(refused).toContain("table omp_session_files_blobs has no primary key");
		expect(refused).toContain("the store's login cannot INSERT on table omp_session_files_blobs");
	});
});

/**
 * A MySQL server that answers start-up as one with every table in place
 * would, records the hash of each blob row inserted, and asks `special`
 * first (an answer, or undefined for the default).
 */
function mysqlStub(
	special: (sql: string, values: unknown[] | undefined) => SqlSessionStorageResult | undefined,
	inserted: unknown[],
): SqlSessionStorageClient {
	const columns = ["path", "content", "mtime_ms", "title", "title_source", "title_updated_at", "byte_len"];
	const answer = (sql: string, values: unknown[] | undefined): SqlSessionStorageResult => {
		const answered = special(sql, values);
		if (answered) return answered;
		if (sql.includes(" AS column_name FROM ")) {
			const table = String(values?.[0]);
			// The receipt table (CHAIN9 r6 section 4): one row per request.
			if (table.endsWith("_reqs")) return ["request_id", "state", "result"].map(column_name => ({ column_name }));
			return (table.endsWith("_ids") ? ["path", "session_id"] : columns).map(column_name => ({ column_name }));
		}
		if (sql === "SELECT VERSION() AS version") return [{ version: "8.4.13" }];
		// The blob, reference and id tables' keys, and the id table's index, as docs/session.md gives them.
		if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
			const table = String(values?.[0]);
			if (table.endsWith("_ids")) return [{ name: "path" }];
			if (table.endsWith("_reqs")) return [{ name: "request_id" }];
			return table.endsWith("_refs") ? [{ name: "path" }, { name: "sha256" }] : [{ name: "sha256" }];
		}
		if (sql.includes("information_schema.STATISTICS")) return [{ name: "omp_session_files_sid" }];
		if (BLOB_INSERT.test(sql) && !sql.endsWith("WHERE 1 = 0")) {
			inserted.push(values?.[0]);
			return Object.assign([], { affectedRows: 1 });
		}
		return [];
	};
	const executor: SqlSessionStorageTransaction = { unsafe: async (sql, values) => answer(sql, values) };
	return {
		options: { adapter: "mysql" },
		unsafe: executor.unsafe,
		transaction: callback => callback(executor),
		// Every journal write on MySQL runs on a reserved connection, its COMMIT handed over by the store (CHAIN9 r6
		// section 4).
		reserve: async () => ({ unsafe: executor.unsafe, release: () => {}, close: async () => {} }),
	};
}
