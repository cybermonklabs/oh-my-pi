/**
 * SQLREV unit S, row ST7 (unit-s.md section 9): every read that returns a revision reads the session row and its
 * parts in one committed snapshot that the store enforces, whatever the isolation level of the reader's session.
 *
 * Stimulus: a seeded session; a peer store's whole write paused at a wrapper barrier right after it updated the
 * session row and before it replaced the parts (MySQL: the `ON DUPLICATE KEY UPDATE content = '' … write_id` upsert;
 * PostgreSQL: the `ON CONFLICT (path) DO UPDATE SET content = excluded.content` upsert); a reader store on one pooled
 * connection whose session level is READ UNCOMMITTED, and separately READ COMMITTED, set on that connection and read
 * back from it before and after the read.
 *
 * - Arms with `reserve()`: (a) the whole read (`readText(file, "stored")`), (b) a chunked read from 0 (its start
 *   record) and, on the init-from-cut member (`SQLREV_HEAD_READS=1`), `readChunksWithHead` from past the title slot,
 *   (c) `readStoredRevision`. Each gives the old committed bytes and revision (the row as the fixture's own
 *   connection read it before the peer), and a tagged write on that revision after the peer committed is refused
 *   with the peer's bytes kept. On PostgreSQL the same arms are a control: its store reads at READ COMMITTED in a
 *   transaction of its own.
 * - Arm (d), MySQL, a reader client without `reserve()`: each read waits for the peer (the reader's share-lock
 *   statement shows running on its connection in `information_schema.processlist`; then the barrier opens) and gives
 *   the peer's committed bytes with the peer's tag.
 * - Arm (e), MySQL: a chunked read from past the title slot, which runs in no snapshot, gives no revision.
 *
 * The rows' MySQL URL names MySQL 8.4 (`--mysql`), MariaDB 11.8 (`--mariadb`) or MySQL 5.7 (the 5.7 runs point it at
 * the 5.7 sidecar); `SQLREV_EXPECT_SERVER` names the server the run expects, which the first case checks. Every store
 * here claims nothing: a read takes no claim, and claims change only the write gate that ST2 covers. No case sleeps:
 * barriers and `until`.
 */
import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import * as path from "node:path";
import type {
	SessionStorageChunk,
	SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const TIMEOUT = 90_000;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A part of `SELECT VERSION()` the run's MySQL-family server must give: `8.4.`, `MariaDB` or `5.7.`. */
const EXPECT_SERVER = process.env.SQLREV_EXPECT_SERVER;
/** The init-from-cut member's `readChunksWithHead` arm: set only for runs on that member. */
const HEAD_READS = process.env.SQLREV_HEAD_READS === "1";
const LEVELS = ["READ UNCOMMITTED", "READ COMMITTED"] as const;
type Level = (typeof LEVELS)[number];
type Engine = "mysql" | "postgres";
/** Past the title slot (`SESSION_TITLE_SLOT_BYTES`, 256) and inside the seeded transcript. */
const PAST_SLOT = 300;
/** How many bytes of the head a `readChunksWithHead` arm asks for. */
const HEAD_BYTES = 64;

/** The peer's whole write pauses right after this statement: it updated the session row; its parts are the old ones. */
const PEER_PAUSE: Record<Engine, RegExp> = {
	mysql: /ON DUPLICATE KEY UPDATE content = ''.*write_id = /,
	postgres: /ON CONFLICT \(path\) DO UPDATE SET content = excluded\.content/,
};

let serial = 0;

/** Session `id`'s transcript whose turn is 400 times `letter`: every letter gives the same byte length. */
function body(id: string, letter: string): string {
	return transcript(id, letter.repeat(400));
}

/** `file`'s revision as the database holds it, read on the fixture's own connection: `byte_len` and the tag column. */
async function rowRevision(db: LeaseDb, file: string): Promise<JournalRevision> {
	const tag = db.adapter === "postgres" ? "CAST(xmin AS text)" : "write_id";
	const [row] = await db.sql(`SELECT byte_len, ${tag} AS tag FROM ${db.table} WHERE path = @1`, [file]);
	if (!row) return "absent";
	const raw = row.tag === null || row.tag === undefined ? null : String(row.tag);
	const text = db.adapter === "postgres" ? `x:${raw}` : raw === null ? "w:-" : `w:${raw}`;
	return { size: Number(row.byte_len), tag: text };
}

function same(a: JournalRevision | undefined | null, b: JournalRevision): boolean {
	return a !== undefined && a !== null && JSON.stringify(a) === JSON.stringify(b);
}

/** Which state `revision` names: the row before the peer, the peer's, none, or itself. */
function named(revision: JournalRevision | undefined | null, before: JournalRevision, after: JournalRevision): unknown {
	if (revision === undefined || revision === null) return "none";
	if (same(revision, before)) return "before";
	if (same(revision, after)) return "peer";
	return revision;
}

/** Which body `text` is: the seeded one, the peer's, none, or itself. */
function bodyOf(text: string | undefined, old: string, next: string): string {
	if (text === undefined) return "(none)";
	if (text === old) return "old";
	if (text === next) return "peer";
	return text;
}

/** The level `client`'s one connection reports, as `level` reads in that engine's spelling when it holds. */
async function levelOf(engine: Engine, client: SqlSessionStorageClient): Promise<string> {
	if (engine === "mysql") {
		const [row] = (await client.unsafe("SELECT @@session.transaction_isolation AS level")) as Array<{
			level: string;
		}>;
		return String(row?.level).replaceAll("-", " ");
	}
	const [row] = (await client.unsafe("SHOW default_transaction_isolation")) as Array<{
		default_transaction_isolation: string;
	}>;
	return String(row?.default_transaction_isolation).toUpperCase();
}

async function setLevel(engine: Engine, client: SqlSessionStorageClient, level: Level): Promise<string> {
	await client.unsafe(
		engine === "mysql"
			? `SET SESSION TRANSACTION ISOLATION LEVEL ${level}`
			: `SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL ${level}`,
	);
	return levelOf(engine, client);
}

interface Reader {
	store: SqlSessionStorage;
	/** The store's own client: one pooled connection, on which the case sets and reads the level. */
	raw: SqlSessionStorageClient;
	/** The level that connection reported right after the case set it. */
	level: string;
	/** MySQL: that connection's id (`CONNECTION_ID()`), by which the server lists its transaction. */
	connection?: number;
}

/**
 * A store on one pooled connection at `level`. With `reserve` false its client is wrapped without `reserve()`, so
 * on MySQL each read's transaction runs in `transaction()` on that connection.
 */
async function openReader(db: LeaseDb, engine: Engine, level: Level, reserve: boolean): Promise<Reader> {
	let raw: SqlSessionStorageClient | undefined;
	const store = await db.open({
		claims: false,
		poolMax: 1,
		wrap: client => {
			raw = client;
			if (reserve) return client;
			return {
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
			};
		},
	});
	if (!raw) throw new Error("the reader's client was not wrapped");
	const set = await setLevel(engine, raw, level);
	if (engine !== "mysql") return { store, raw, level: set };
	const [row] = (await raw.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: number | bigint }>;
	return { store, raw, level: set, connection: Number(row?.id) };
}

interface Peer {
	store: SqlSessionStorage;
	gate: GatedClient;
}

async function openPeer(db: LeaseDb, engine: Engine): Promise<Peer> {
	let gate: GatedClient | undefined;
	const store = await db.open({
		claims: false,
		wrap: client => {
			gate = gatedClient(client, PEER_PAUSE[engine], "after");
			return gate.client;
		},
	});
	if (!gate) throw new Error("the peer's client was not gated");
	return { store, gate };
}

/**
 * Start the peer's whole write of `text` and wait until it holds at the barrier. The write comes back inside an
 * object: an async function that returned the promise itself would settle with it, so awaiting the pause would wait
 * for a write that waits for the gate.
 */
async function pausePeer(peer: Peer, file: string, text: string): Promise<{ write: Promise<void> }> {
	peer.gate.close();
	let paused = false;
	void peer.gate.paused().then(() => {
		paused = true;
	});
	const changing = peer.store.writeTextAtomic(file, text);
	changing.catch(() => undefined);
	try {
		await until(() => paused, 20_000, { what: "the peer's row update, before its parts change" });
	} catch (error) {
		peer.gate.open();
		throw error;
	}
	return { write: changing };
}

/** What a read gave: its bytes as text when it gives bytes, and its revision. */
interface Read {
	text?: string;
	revision: JournalRevision | undefined;
}

type ReadArm = { name: string; head?: true; read: (store: SqlSessionStorage, file: string) => Promise<Read> };

async function chunked(items: AsyncIterable<SessionStorageChunk>): Promise<Read> {
	let start: Exclude<SessionStorageChunk, Uint8Array> | undefined;
	const bytes: Uint8Array[] = [];
	for await (const item of items) {
		if (item instanceof Uint8Array) bytes.push(item);
		else start ??= item;
	}
	if (!start) throw new Error("the chunked read gave no start record");
	return { text: Buffer.concat(bytes).toString("utf8"), revision: start.journalRevision };
}

type HeadReads = {
	readChunksWithHead?: (path: string, fromByte: number, headBytes: number) => AsyncIterable<SessionStorageChunk>;
};

const READS: readonly ReadArm[] = [
	{
		name: "whole read",
		read: async (store, file) => {
			const read = (await store.readText(file, "stored")) as SessionStorageFullRead;
			return { text: read.text, revision: read.journalRevision };
		},
	},
	{
		name: "chunked read from 0",
		read: (store, file) => chunked(store.readChunks(file, 0, "stored") as AsyncIterable<SessionStorageChunk>),
	},
	{
		name: "chunked read with head",
		head: true,
		read: (store, file) => {
			const withHead = (store as unknown as HeadReads).readChunksWithHead;
			if (!withHead) throw new Error("this build has no readChunksWithHead: SQLREV_HEAD_READS is for the member");
			return chunked(withHead.call(store, file, PAST_SLOT, HEAD_BYTES));
		},
	},
	{
		name: "stored revision",
		read: async (store, file) => {
			if (!store.readStoredRevision) throw new Error("the SQL store has no readStoredRevision");
			return { revision: await store.readStoredRevision(file) };
		},
	},
];

/** The bytes a read of `text` gives: from PAST_SLOT for the head arm, whole otherwise. */
function expectedText(arm: ReadArm, text: string): string {
	return arm.head ? Buffer.from(text, "utf8").subarray(PAST_SLOT).toString("utf8") : text;
}

/**
 * Whether the reader's share-lock statement is running on the server now, while the peer holds the row: the reader's
 * connection in `information_schema.processlist`. `information_schema.innodb_trx` is no detector here: in run
 * `20261228T205210Z-f49d769f-28dd` it listed no transaction (or one `RUNNING`) for a reader whose statement had been
 * waiting for 20 s.
 */
async function readerWaits(db: LeaseDb, reader: Reader): Promise<boolean> {
	const rows = await db.sql(
		"SELECT COUNT(*) AS n FROM information_schema.processlist WHERE id = @1 AND info LIKE '%LOCK IN SHARE MODE%'",
		[reader.connection],
	);
	return Number(rows[0]?.n ?? 0) > 0;
}

/** What the server shows of the reader's connection, for a failure message: its transaction and its process. */
async function readerState(db: LeaseDb, reader: Reader): Promise<string> {
	const trx = await db.sql(
		"SELECT trx_state, trx_query FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = @1",
		[reader.connection],
	);
	const process = await db.sql("SELECT command, state, info FROM information_schema.processlist WHERE id = @1", [
		reader.connection,
	]);
	return JSON.stringify({ connection: reader.connection, trx, process });
}

/** A session written whole by a store of its own: its file, its body, and the peer's and the stale write's bodies. */
async function seeded(db: LeaseDb): Promise<{ file: string; old: string; next: string; stale: string }> {
	serial += 1;
	const id = `01a1f700-5000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
	const file = path.join(db.dir.path(), "sessions", "-sqlrev-st7-", `2026-12-28T00-00-00-000Z_${id}.jsonl`);
	const seed = await db.open({ claims: false });
	const old = body(id, "a");
	await seed.writeTextAtomic(file, old);
	return { file, old, next: body(id, "b"), stale: body(id, "c") };
}

describe.skipIf(!MYSQL_URL)("ST7 server", () => {
	it.skipIf(!EXPECT_SERVER)("ST7 the rows' MySQL URL reaches the server the run names", async () => {
		await using db = await openLeaseDb("mysql", MYSQL_URL ?? "");
		const [row] = await db.sql("SELECT VERSION() AS version");
		expect({ url: MYSQL_URL, version: String(row?.version) }).toMatchObject({
			version: expect.stringContaining(EXPECT_SERVER ?? "(unset)"),
		});
	});
});

for (const engine of ["mysql", "postgres"] as const) {
	const url = engine === "mysql" ? MYSQL_URL : POSTGRES_URL;
	for (const level of LEVELS) {
		const cell = `${engine}, ${level}`;
		describe.skipIf(!url)(`ST7 (${cell})`, () => {
			for (const arm of READS) {
				it.skipIf(arm.head === true && !HEAD_READS)(
					`ST7 ${arm.name}: the old committed bytes and revision while a peer's row update is uncommitted; a tagged write on it after the peer commits is refused (${cell})`,
					async () => {
						await using db = await openLeaseDb(engine, url ?? "");
						const { file, old, next, stale } = await seeded(db);
						const before = await rowRevision(db, file);
						const reader = await openReader(db, engine, level, true);
						const peer = await openPeer(db, engine);
						let read: Read;
						const { write: changing } = await pausePeer(peer, file, next);
						try {
							read = await arm.read(reader.store, file);
						} finally {
							peer.gate.open();
						}
						await changing;
						const after = await rowRevision(db, file);
						const revision = read.revision;
						const write =
							revision === undefined || revision === "absent"
								? "no revision to write on"
								: await reader.store
										.writeTextAtomic(file, stale, { expectedSize: revision.size, expectedTag: revision.tag })
										.then(
											() => "landed",
											(error: unknown) =>
												error instanceof SessionWriteConflictError ? "refused" : `failed: ${String(error)}`,
										);
						const stored = (await db.row(file))?.content;
						expect({
							level: reader.level,
							peerMoved: !same(after, before),
							text: bodyOf(read.text, expectedText(arm, old), expectedText(arm, next)),
							revision: named(revision, before, after),
							write,
							stored: stored === next ? "peer" : stored === stale ? "stale" : stored,
							levelAfter: engine === "mysql" ? await levelOf(engine, reader.raw) : level,
						}).toEqual({
							level,
							peerMoved: true,
							text: arm.name === "stored revision" ? "(none)" : "old",
							revision: "before",
							write: "refused",
							stored: "peer",
							levelAfter: level,
						});
					},
					TIMEOUT,
				);
			}

			if (engine !== "mysql") return;

			for (const arm of READS) {
				it.skipIf(arm.head === true && !HEAD_READS)(
					`ST7 no-reserve ${arm.name}: waits for the peer, then gives the peer's committed bytes with its tag (${cell})`,
					async () => {
						await using db = await openLeaseDb(engine, url ?? "");
						const { file, old, next } = await seeded(db);
						const before = await rowRevision(db, file);
						const reader = await openReader(db, engine, level, false);
						const peer = await openPeer(db, engine);
						const { write: changing } = await pausePeer(peer, file, next);
						let settled = false;
						const reading = arm.read(reader.store, file).finally(() => {
							settled = true;
						});
						reading.catch(() => undefined);
						let waited = false;
						try {
							await until(async () => settled || (await readerWaits(db, reader)), 20_000, {
								what: "the read waiting for the peer's row lock, or the read's end",
							});
							waited = !settled;
						} catch (error) {
							throw new Error(`${String(error)}; the reader on the server: ${await readerState(db, reader)}`);
						} finally {
							peer.gate.open();
						}
						await changing;
						const read = await reading;
						const after = await rowRevision(db, file);
						expect({
							level: reader.level,
							peerMoved: !same(after, before),
							waited,
							text: bodyOf(read.text, expectedText(arm, old), expectedText(arm, next)),
							revision: named(read.revision, before, after),
							levelAfter: await levelOf(engine, reader.raw),
						}).toEqual({
							level,
							peerMoved: true,
							waited: true,
							text: arm.name === "stored revision" ? "(none)" : "peer",
							revision: "peer",
							levelAfter: level,
						});
					},
					TIMEOUT,
				);
			}

			it(
				`ST7 offset read: a chunked read from past the title slot, in no snapshot, gives no revision (${cell})`,
				async () => {
					await using db = await openLeaseDb(engine, url ?? "");
					const { file, old } = await seeded(db);
					const reader = await openReader(db, engine, level, true);
					const read = await chunked(
						reader.store.readChunks(file, PAST_SLOT, "stored") as AsyncIterable<SessionStorageChunk>,
					);
					expect({
						level: reader.level,
						text:
							read.text === Buffer.from(old, "utf8").subarray(PAST_SLOT).toString("utf8") ? "suffix" : read.text,
						revision: read.revision ?? "none",
					}).toEqual({ level, text: "suffix", revision: "none" });
				},
				TIMEOUT,
			);
		});
	}
}

/**
 * The caller's connection as the server names it: on MySQL its id and its two lock waits (the kept-table probe's
 * open sets both), on PostgreSQL its backend's pid.
 */
async function connectionMarks(engine: Engine, client: SqlSessionStorageClient): Promise<Record<string, number>> {
	if (engine === "mysql") {
		const [row] = (await client.unsafe(
			"SELECT CONNECTION_ID() AS id, @@SESSION.innodb_lock_wait_timeout AS innodb, @@SESSION.lock_wait_timeout AS mdl",
		)) as Array<Record<string, unknown>>;
		return { connection: Number(row?.id), innodbLockWait: Number(row?.innodb), lockWait: Number(row?.mdl) };
	}
	const [row] = (await client.unsafe("SELECT pg_backend_pid() AS id")) as Array<Record<string, unknown>>;
	return { connection: Number(row?.id) };
}

/**
 * ST7f (version 13, Anth v12 finding 4): a store opened on a client whose connection the caller has already set
 * leaves that connection as it was. The MySQL open reserves a connection for its optional kept-table probe, sets two
 * lock waits on it, and used to close it: at a pool of one that took the caller's own connection away, and the pool
 * opened another at the server's defaults, so a client set to READ COMMITTED read REPEATABLE READ afterwards. The
 * open now reads the two waits, sets them back and gives the connection back.
 *
 * The cells read the connection id too: a close is what replaces it, so the id is the instrument that sees the cause
 * and not only its effect. PostgreSQL is the control: it reserves nothing, so its cells must pass on either build.
 */
for (const engine of ["mysql", "postgres"] as const) {
	const url = engine === "mysql" ? MYSQL_URL : POSTGRES_URL;
	for (const level of LEVELS) {
		describe.skipIf(!url)(`ST7f the open keeps the caller's connection (${engine}, ${level})`, () => {
			it(
				"a store opened on a connection the caller set keeps its level, its connection and its lock waits",
				async () => {
					// Ended after the fixture, which drains the store first (declared before it, disposed after it).
					await using caller = new AsyncDisposableStack();
					await using db = await openLeaseDb(engine, url ?? "");
					// The caller's client: one connection, set as a deployment's own client would set it.
					const client = new SQL(db.dsn, { max: 1 });
					caller.defer(() => client.end());
					const set = await setLevel(engine, client, level);
					const before = await connectionMarks(engine, client);
					// The store's own open: the kept-table probe runs here, before any read of this row.
					const store = await db.open({ claims: false, wrap: () => client });
					const afterOpen = { level: await levelOf(engine, client), ...(await connectionMarks(engine, client)) };
					// Reads as well, so a cell that passes covers the snapshot reads the design's 4.2 names.
					const { file } = await seeded(db);
					await store.refresh({ paths: [file] });
					await store.readText(file, "stored");
					if (store.readStoredRevision) await store.readStoredRevision(file);
					const afterReads = { level: await levelOf(engine, client), ...(await connectionMarks(engine, client)) };
					console.log("ST7f", JSON.stringify({ engine, level, set, before, afterOpen, afterReads }));
					expect({ set, afterOpen, afterReads }).toEqual({
						set: level,
						afterOpen: { level, ...before },
						afterReads: { level, ...before },
					});
				},
				TIMEOUT,
			);
		});
	}
}
