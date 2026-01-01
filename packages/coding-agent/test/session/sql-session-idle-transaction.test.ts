import fs from "node:fs";
import path from "node:path";
import { expect, spyOn, test, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { storedSessionLine } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import {
	FileSessionStorage,
	SessionLeaseLostError,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistant, installFullDisk, nextTurn, until as untilTurn } from "../helpers/refusing-session-stores";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The release cases observe the backend of the client's own connection closing directly.
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);
const SEED = "already stored";
const FINAL = "terminal reply";
/** Another writer's text, exactly as long as {@link SEED}, so a size-only check cannot tell them apart. */
const ELSEWHERE = "elsewhere edit";
const LATER = "next user turn";
const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";
const BEGIN_WRITE = "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE";
const DROPPED = "Dropped a held session transcript";
/** What a store warns, once, when its spool cannot be used and its full writes stream straight to the store. */
const SPOOL_FELL_BACK = "Session rewrites stream straight to the store: their spool file cannot be used";
/** What a send warns when it keeps a held transcript over stored bytes it can neither claim nor blame on a writer. */
const KEPT_UNCLAIMED = "Kept a held session transcript over stored bytes it cannot claim";
/** What a manager warns while a held transcript waits with no write landing to drive another send. */
const HELD_UNSENT = "A held session transcript has not reached the store";
/** What a manager logs once a hold ends, with the outcome that ended it. */
const HOLD_RESOLVED = "Held session transcript resolved";
/** What a manager warns when a refused close starts holding a transcript, the record a resolution pairs with. */
const HELD_OPEN = "Holding a session transcript a refused close could not save";
/**
 * For a case that waits out the store's 2.25 s lease release bound. These cases run against a real server: their
 * waits are wall-clock bounds, since no fake clock drives PostgreSQL's idle timeout or a socket's close.
 */
const SLOW = 60_000;

async function messages(db: LeaseDb, file: string): Promise<unknown[]> {
	const row = await db.row(file);
	if (!row) throw new Error(`Session was not stored: ${file}`);
	return row.content
		.trimEnd()
		.split("\n")
		.flatMap(line => {
			const entry = JSON.parse(line);
			return entry.type === "message"
				? [typeof entry.message.content === "string" ? entry.message.content : entry.message.content[0].text]
				: [];
		});
}

/** The message contents a manager holds, as a reopened session loads them. */
function loadedMessages(manager: SessionManager): unknown[] {
	return manager
		.getEntries()
		.filter(entry => entry.type === "message")
		.map(entry => ("content" in entry.message ? entry.message.content : entry.message));
}

/** The `continued` mark of the stored transcript's assistant message at `file`. */
async function storedContinued(db: LeaseDb, file: string): Promise<unknown> {
	const row = await db.row(file);
	if (!row) throw new Error(`Session was not stored: ${file}`);
	return row.content
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line))
		.find(entry => entry.type === "message" && entry.message.role === "assistant")?.message.continued;
}

/**
 * The stored line this manager recorded for its assistant entry, read from the stored bytes at the byte range it
 * recorded ({@link storedSessionLine}, the range transcript readers consume). A send that recorded the bytes of a
 * pass the store does not hold leaves a range over other bytes, which does not parse as one line.
 */
async function recordedAssistantLine(db: LeaseDb, file: string, manager: SessionManager): Promise<string> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected the assistant entry in the held body");
	const line = storedSessionLine(entry);
	if (!line) throw new Error("Expected a recorded byte range for the assistant entry");
	const row = await db.row(file);
	if (!row) throw new Error(`Session was not stored: ${file}`);
	const bytes = Buffer.from(row.content, "utf8").subarray(line.start, line.start + line.bytes);
	return bytes.toString("utf8");
}

/** Mark `manager`'s assistant message continued, as a later turn that continues it does: an in-place patch. */
function continueAssistant(manager: SessionManager): Promise<void> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected the assistant entry in the held body");
	return manager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
}

/** What the held transcripts `warn` (a spy on `logger.warn`) saw dropped say about why, in their own field. */
function droppedReasons(warn: { mock: { calls: Array<Parameters<typeof logger.warn>> } }): unknown[] {
	return warn.mock.calls.filter(([message]) => message === DROPPED).map(([, context]) => context?.detail);
}

/**
 * One send of the held transcript in one wake of another session. That session's landed write starts a send
 * (`#storeAccepted`). Its close lands a write too, and that write starts a second send (`#storeAccepted` again)
 * when the first has ended; `#sendRefusedSessions`, which the close runs last, joins the send that runs then, and
 * starts one only when none does. A second send writes the transcript as it stands then, so it can end a hold the
 * first left, and which of the two happens is a race between the first send and that close. A case that asserts
 * what one send left names the other session with {@link closes} before its close, and makes its first send wait in
 * its write for {@link joined}: that resolves when the close settles the other session's journal, after the close's
 * writes landed and in the same turn as the close joins the running send.
 */
class OneSendWake {
	#closed = Promise.withResolvers<void>();
	#file: string | undefined;
	readonly #stop = SessionManager.onJournalSettled(file => {
		if (file === this.#file) this.#closed.resolve();
	});

	/** Name the session whose close ends this wake; call it before that close. */
	closes(other: SessionManager): void {
		this.#closed = Promise.withResolvers<void>();
		this.#file = other.getSessionFile();
	}

	/** Resolves once the close named by {@link closes} has joined the send that runs. */
	joined(): Promise<void> {
		return this.#closed.promise;
	}

	[Symbol.dispose](): void {
		this.#stop();
	}
}

/**
 * Whether this store stamps its writes with something a publish can compare under the session row's lock: a
 * second write of the same path changes its row in the write-id table (`<table>_write_ids`, which the member
 * that adds stamping writes). The session-id table `<table>_ids` is NOT that table: it keeps the path's session
 * id, which two writes of one session leave alone, so reading it answers "not stamping" whatever the store does.
 * A column that exists and never changes is not stamping either, so this writes and reads rather than reading
 * the schema.
 */
async function stampsWrites(
	db: LeaseDb,
	options: { stamping?: (path: string) => Promise<void>; table?: string } = {},
): Promise<boolean> {
	const table = options.table ?? `${db.table}_write_ids`;
	const probe = db.dir.join("stamp-probe.jsonl");
	const writeIdRow = async (): Promise<string | undefined> => {
		try {
			const rows = await db.sql(`SELECT * FROM ${table} WHERE path = @1`, [probe]);
			return rows.length === 0 ? undefined : JSON.stringify(rows);
		} catch (error) {
			// No such table is an answer: this store keeps no write ids, so it stamps nothing. Anything else is
			// not an answer at all — a closed connection, a statement timeout, a refused grant, a relation of
			// another kind — and reading it as "does not stamp" is how a gate silently takes its weak arm.
			if (error instanceof Error && "errno" in error && error.errno === "42P01") return undefined;
			throw error;
		}
	};
	const writer = await db.open({ claims: false });
	const write = async (text: string): Promise<void> => {
		await writer.writeTextAtomic(probe, text);
		await writer.drain();
		// A store that stamps writes this row as part of the write; `stamping` stands in for one, so that the
		// reading this gate rests on is exercised against a store that stamps and not only against one that
		// cannot. The store itself refuses to start on a table anything else can run code on, so a trigger
		// cannot play that part.
		await options.stamping?.(probe);
	};
	await write(transcript("stamp-probe", "first"));
	const before = await writeIdRow();
	await write(transcript("stamp-probe", "second and longer"));
	const after = await writeIdRow();
	if (before === undefined || after === undefined) return false;
	return before !== after;
}

/**
 * Make this account's spool directory unusable for one case, as a read-only or full `os.tmpdir()` does:
 * `os.tmpdir()` becomes a directory of the case's own (through `TMPDIR`), in which `omp-spool-<uid>` is a plain
 * file, so every full write streams straight to the store instead, measuring one pass of its lines and streaming a
 * second. The directory is the case's own because the account's real `omp-spool-<uid>` under the shared temp
 * directory is every other process's spool too: copies of this file running at once, and any other session of
 * this account on the machine, would remove and remake one another's plain file and spool directory mid-case.
 * `restore()` makes the spool usable again in the case's directory; disposing puts `TMPDIR` back and removes it.
 */
function breakSpoolDir(): { restore(): void; [Symbol.dispose](): void } {
	const tmp = TempDir.createSync("@omp-idle-spool-tmp-");
	const spool = tmp.join(`omp-spool-${process.getuid?.() ?? 0}`);
	fs.writeFileSync(spool, "");
	const original = process.env.TMPDIR;
	process.env.TMPDIR = tmp.path();
	return {
		restore: () => fs.rmSync(spool, { force: true }),
		[Symbol.dispose]: () => {
			if (original === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = original;
			tmp.removeSync();
		},
	};
}

/**
 * Another writer's `content` in `file`'s stored bytes, written straight into the session row and its parts, each
 * keeping its own byte length: `byte_len` and `mtime_ms` are never touched, so nothing but the bytes themselves
 * tells this write from the one the closed session left. Fails unless the row then holds exactly `content`, at
 * the length and stamp it held before.
 */
async function replaceStoredBytes(db: LeaseDb, file: string, content: string): Promise<void> {
	const before = await db.row(file);
	if (!before) throw new Error(`Session was not stored: ${file}`);
	const bytes = Buffer.from(content, "utf8");
	if (bytes.byteLength !== Buffer.byteLength(before.content, "utf8")) {
		throw new Error(`The replacement holds ${bytes.byteLength} bytes, the stored transcript ${before.byteLen}`);
	}
	const [stamp] = await db.sql(`SELECT mtime_ms, byte_len FROM ${db.table} WHERE path = @1`, [file]);
	const [row] = await db.sql(`SELECT content FROM ${db.table} WHERE path = @1`, [file]);
	const rowBytes = Buffer.byteLength(String(row?.content ?? ""), "utf8");
	await db.sql(`UPDATE ${db.table} SET content = @1 WHERE path = @2`, [bytes.subarray(0, rowBytes).toString(), file]);
	const parts = await db.sql(
		`SELECT start_offset, content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`,
		[file],
	);
	for (const part of parts) {
		const start = Number(part.start_offset);
		const end = start + Buffer.byteLength(String(part.content), "utf8");
		await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2 AND start_offset = @3`, [
			bytes.subarray(start, end).toString(),
			file,
			part.start_offset,
		]);
	}
	const [after] = await db.sql(`SELECT mtime_ms, byte_len FROM ${db.table} WHERE path = @1`, [file]);
	expect({
		content: (await db.row(file))?.content,
		len: String(after?.byte_len),
		mtime: String(after?.mtime_ms),
	}).toEqual({ content, len: String(stamp?.byte_len), mtime: String(stamp?.mtime_ms) });
}

/**
 * Have the server end `connection`'s transaction for idleness (SQLSTATE 25P03, which its next statement then
 * meets), and return the backend's PID once it is gone.
 */
async function endForIdleness(db: LeaseDb, connection: SqlSessionStorageReservedConnection): Promise<number> {
	await connection.unsafe("SET LOCAL idle_in_transaction_session_timeout = '100ms'");
	const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
	await until(async () => (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1", [row.pid])).length === 0);
	return row.pid;
}

/**
 * Faults of the store's write transactions:
 * - `one-timeout` / `timeouts`: once / every time, end the transaction for idleness after its append or data write
 *   ran, so its COMMIT fails with 25P03;
 * - `refuse-before`: in a write transaction, end it for idleness before the first statement that names the session
 *   table or its parts (an append, a whole write's size check or staging), so the write fails with 25P03 before any
 *   size check of the server's runs;
 * - `lost-commit`: an append's COMMIT lands, and its answer is lost; the fault then becomes the one `inject` named
 *   next, before the lost answer reaches the store.
 */
type WriteFault = "none" | "one-timeout" | "timeouts" | "refuse-before" | "lost-commit";

function watchWrites(db: LeaseDb) {
	let fault: WriteFault = "none";
	let afterLostCommit: WriteFault = "none";
	let whileLosing: (() => void) | undefined;
	const observed: Array<{ pid: number; error: unknown; append: boolean }> = [];
	let appendAttempts = 0;
	const dataWrite = new RegExp(`^(?:INSERT INTO|UPDATE) "public"\\.${db.table}(?:_parts)?\\b`);
	const sessionStatement = new RegExp(`"public"\\.${db.table}(?:_parts)?\\b`);
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserve = client.reserve!.bind(client);
		return {
			options: client.options,
			unsafe: client.unsafe.bind(client),
			transaction: client.transaction.bind(client),
			async reserve() {
				const connection = await reserve();
				let endedPid: number | undefined;
				let endedAppend = false;
				let appendPid: number | undefined;
				let writing = false;
				return {
					close: () => connection.close(),
					release: () => connection.release(),
					async unsafe(query, values) {
						const append = query.startsWith("WITH size AS MATERIALIZED");
						if (append) appendAttempts++;
						if (query.startsWith("BEGIN")) writing = query.startsWith(BEGIN_WRITE);
						try {
							if (
								fault === "refuse-before" &&
								writing &&
								endedPid === undefined &&
								!query.startsWith("BEGIN") &&
								sessionStatement.test(query)
							) {
								endedPid = await endForIdleness(db, connection);
								endedAppend = append;
							}
							const result = await connection.unsafe(query, values);
							if (fault === "lost-commit" && appendPid !== undefined && query === "COMMIT") {
								fault = afterLostCommit;
								await connection.close();
								const error = Object.assign(new Error("lost the COMMIT answer"), {
									code: "ERR_POSTGRES_CONNECTION_CLOSED",
								});
								observed.push({ pid: appendPid, error, append: true });
								throw error;
							}
							if (fault === "lost-commit" && append) {
								const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
								appendPid = row.pid;
								const hook = whileLosing;
								whileLosing = undefined;
								hook?.();
							} else if (
								endedPid === undefined &&
								(fault === "one-timeout" || fault === "timeouts") &&
								(append || dataWrite.test(query))
							) {
								if (fault === "one-timeout") fault = "none";
								endedPid = await endForIdleness(db, connection);
								endedAppend = append;
							}
							return result;
						} catch (error) {
							if (endedPid !== undefined) {
								observed.push({ pid: endedPid, error, append: endedAppend });
								endedPid = undefined;
							}
							throw error;
						}
					},
				};
			},
		};
	};
	return {
		wrap,
		observed,
		get appendAttempts() {
			return appendAttempts;
		},
		inject: (value: WriteFault, afterLost: WriteFault = "none") => {
			fault = value;
			afterLostCommit = afterLost;
		},
		/** Run `hook` once, after the lost-commit append ran and before its COMMIT. */
		whileLosing: (hook: () => void) => {
			whileLosing = hook;
		},
	};
}

/**
 * `promise`, or a failure naming `what` once `ms` pass first (a wall-clock bound, as the file's other waits on a
 * real server): a step a case waits for then fails by name, not at the case's timeout.
 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => late.reject(new Error(`Waited ${ms} ms for ${what}`)), ms);
	try {
		return await Promise.race([promise, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function seededManager(
	db: LeaseDb,
	wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
	lease = STILL,
) {
	const storage = await db.open({ wrap, lease });
	const manager = SessionManager.create(db.dir.path(), db.dir.join("child"), storage, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn(SEED));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session path");
	return { storage, manager, file };
}

postgresTest(
	"a sealed session's close refused with PostgreSQL 25P03 sends its held transcript once more at once",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const chunks = storage.readChunks!;
		let cleared = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			// The close has failed and holds the transcript: the stall that ended its transactions is over.
			if (target === file && !cleared && manager.holdsTranscript()) {
				cleared = true;
				fault.inject("none");
			}
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			// No other write lands on the store: the close itself saves the reply.
			await manager.close();
			expect(cleared).toBe(true);
			expect(fault.observed.length).toBeGreaterThan(0);
			for (const { error } of fault.observed) expect(error).toMatchObject({ errno: "25P03" });
			expect(manager.holdsTranscript()).toBe(false);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
		} finally {
			fault.inject("none");
		}
	},
	SLOW,
);

/** An assistant reply that cost `total`, which the store's spend summary of its journal adds up. */
function paidReply(text: string, total: number) {
	const entry = assistant(text);
	entry.usage.cost.total = total;
	return entry;
}

/**
 * What ends a sealed session's hold: a send that another session's landed write starts (`later`), or the send the
 * close makes at once when PostgreSQL ended its transactions for idleness (`by the close`, the inline 25P03 send).
 * Either sends the held transcript, or meets another writer's bytes at the path and drops the hold. Under `later`,
 * every write of the close meets 25P03 before its first statement, its inline send included, so that send keeps
 * the hold. A reader of the journal's spend (the subagent spend tracker) reads it again on each settlement: if this
 * regresses, it reads once for nothing, or before the send that published the summary.
 */
for (const end of ["sent later", "dropped later", "sent by the close", "dropped by the close"] as const) {
	postgresTest(
		`a held transcript ${end} says once, after the hold ended, that its journal settled`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = watchWrites(db);
			const { storage, manager, file } = await seededManager(db, fault.wrap);
			const seeded = await db.row(file);
			if (!seeded) throw new Error(`Session was not stored: ${file}`);
			manager.appendMessage(paidReply("first pass", 0.125));
			await manager.flush();
			const spend = async () => (await storage.readSpend!([file])).get(file);
			expect(await spend()).toBe(0.125);
			const byClose = end.endsWith("by the close");
			const drops = end.startsWith("dropped");
			// Another writer puts back the transcript as it was seeded: not this session's to replace.
			const elsewhere = await db.open({ claims: false });
			const replaceStored = async () => {
				await elsewhere.writeTextAtomic(file, seeded.content);
				await elsewhere.drain();
			};
			// Whether the manager held its transcript at each settlement it said of `file`.
			const settled: boolean[] = [];
			const off = SessionManager.onJournalSettled(path => {
				if (path === file) settled.push(manager.holdsTranscript());
			});
			const chunks = storage.readChunks!;
			let sendRead = false;
			using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				fromByte?: number,
				view?: "stored",
				maxBytes?: number,
			) {
				if (view !== "stored") {
					yield* chunks(target, fromByte);
					return;
				}
				// The close holds the transcript and its own send reads the store: the stall that ended the close's
				// transactions is over, and for a drop another writer's bytes are stored now.
				if (byClose && target === file && !sendRead && manager.holdsTranscript()) {
					sendRead = true;
					fault.inject("none");
					if (drops) await replaceStored();
				}
				yield* chunks(target, fromByte ?? 0, view, maxBytes);
			} as typeof chunks);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				fault.inject(byClose ? "timeouts" : "refuse-before");
				manager.appendMessage(paidReply(FINAL, 0.625));
				manager.seal({ keepEntries: true });
				if (end === "sent by the close") await manager.close();
				else await expect(manager.close()).rejects.toThrow();
				expect(sendRead).toBe(byClose);
				if (!byClose) {
					expect(manager.holdsTranscript()).toBe(true);
					expect(settled).toEqual([]);
					fault.inject("none");
					expect(await spend()).toBe(0.125);
					if (drops) await replaceStored();
					const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, {
						suppressBreadcrumb: true,
					});
					other.appendMessage(assistant("a write on the same store"));
					await other.close();
				}
				expect({
					held: manager.holdsTranscript(),
					stored: await messages(db, file),
					dropped: droppedReasons(warn),
					settled,
				}).toEqual({
					held: false,
					stored: drops ? [SEED] : [SEED, "first pass", FINAL],
					dropped: drops ? ["another writer changed the file"] : [],
					settled: [false],
				});
				// A send publishes the spend summary of the body it sent: both replies.
				if (!drops) expect(await spend()).toBe(0.75);
			} finally {
				off();
				fault.inject("none");
				manager.releaseRetainedEntries();
			}
		},
		SLOW,
	);
}

postgresTest(
	"a held 25P03 transcript does not replace a write made under its shared lease before the hold",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const clone = manager.cloneCurrentSession();
		const chunks = storage.readChunks!;
		const cloneTurn = "stored by the other writer under the same lease";
		let clonedWrite = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
			// The terminal repair has failed and its readback has read the old
			// contents. Give the other writer a turn before close takes its snapshot.
			if (target !== file || clonedWrite || !fault.observed.some(item => !item.append)) return;
			clonedWrite = true;
			fault.inject("none");
			clone.appendMessage(userTurn(cloneTurn));
			await clone.flush();
		} as typeof chunks);
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(clonedWrite).toBe(true);
			expect(await messages(db, file)).toEqual([SEED, cloneTurn]);
			await clone.close();
			expect(await messages(db, file)).toEqual([SEED, cloneTurn]);
		} finally {
			fault.inject("none");
			await clone.close().catch(() => undefined);
		}
	},
);

for (const hold of ["reads", "cannot read"] as const) {
	postgresTest(
		`sends the entry queued behind an append whose COMMIT answer was lost, when the close's hold ${hold} the store`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = watchWrites(db);
			const { storage, manager, file } = await seededManager(db, fault.wrap);
			const chunks = storage.readChunks!;
			let unreadable = false;
			using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				fromByte?: number,
				view?: "stored",
				maxBytes?: number,
			) {
				if (view !== "stored") {
					yield* chunks(target, fromByte);
					return;
				}
				if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
				yield* chunks(target, fromByte ?? 0, view, maxBytes);
			} as typeof chunks);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				const before = fault.appendAttempts;
				// FINAL lands, but its COMMIT answer is lost; from then on every write of the session fails with
				// 25P03 before the server checks its size, the close's repairs and its immediate retry included.
				fault.inject("lost-commit", "refuse-before");
				fault.whileLosing(() => manager.appendMessage(userTurn(LATER)));
				manager.appendMessage(assistant(FINAL));
				await storage.drain(file).catch(() => undefined);
				// LATER was queued behind FINAL and failed with it, never sent.
				expect(fault.appendAttempts - before).toBe(1);
				expect(await messages(db, file)).toEqual([SEED, FINAL]);
				unreadable = hold === "cannot read";
				manager.seal();
				await expect(manager.close()).rejects.toThrow();
				expect(manager.holdsTranscript()).toBe(true);
				expect(fault.observed.length).toBeGreaterThan(1);
				for (const { error } of fault.observed.slice(1)) expect(error).toMatchObject({ errno: "25P03" });
			} finally {
				fault.inject("none");
				unreadable = false;
			}
			expect(await messages(db, file)).toEqual([SEED, FINAL]);

			const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("a write on the same store"));
			await other.close();
			expect(manager.holdsTranscript()).toBe(false);
			expect(warn.mock.calls.filter(([message]) => message === DROPPED)).toEqual([]);
			expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
			const reopened = await SessionManager.open(file, undefined, storage, { initialCwd: db.dir.path() });
			try {
				expect(loadedMessages(reopened)).toEqual([SEED, [{ type: "text", text: FINAL }], LATER]);
			} finally {
				await reopened.close();
			}
		},
		SLOW,
	);
}

postgresTest(
	"keeps a held transcript when the transcript read of its send meets a PostgreSQL statement timeout (57014), and sends it on the next landed write",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		let armed = false;
		let target = "";
		const timeouts: unknown[] = [];
		const { storage, manager, file } = await seededManager(db, client => {
			const writes = fault.wrap(client);
			return {
				...writes,
				async reserve() {
					const connection = await writes.reserve!();
					return {
						close: () => connection.close(),
						release: () => connection.release(),
						async unsafe(query, values) {
							const read = query.startsWith("SELECT byte_len,") && query.includes(" AS head,");
							if (armed && read && values?.includes(target)) {
								// The server's own statement timeout, in the read's transaction.
								await connection.unsafe("SET LOCAL statement_timeout = '10ms'");
								try {
									await connection.unsafe("SELECT pg_catalog.pg_sleep(0.25)");
								} catch (error) {
									timeouts.push(error instanceof Error && "errno" in error ? error.errno : error);
									throw error;
								}
								throw new Error("PostgreSQL did not enforce the statement timeout");
							}
							return connection.unsafe(query, values);
						},
					};
				},
			};
		});
		target = file;
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			// FINAL lands, its COMMIT answer is lost, and LATER, queued behind it, is never sent; every later write
			// of the session fails with 25P03 before the server checks its size, so the close holds the transcript.
			fault.inject("lost-commit", "refuse-before");
			fault.whileLosing(() => manager.appendMessage(userTurn(LATER)));
			manager.appendMessage(assistant(FINAL));
			await storage.drain(file).catch(() => undefined);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("a write on the same store"));
			await other.close();
		};
		armed = true;
		try {
			await wake("during-timeout");
		} finally {
			armed = false;
		}
		expect(timeouts.length).toBeGreaterThan(0);
		expect(new Set(timeouts)).toEqual(new Set(["57014"]));
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			held: true,
			dropped: [],
		});
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		await wake("after-timeout");
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			held: false,
			dropped: [],
		});
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
	},
	SLOW,
);

postgresTest(
	"keeps a held transcript whose stored bytes are still its own prefix after two refused publishes in one send",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		// The session that wakes the held transcript, stored before the hold: its one append below is one landed write.
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(userTurn("the other session"));
		await other.ensureOnDisk();
		await other.flush();
		const chunks = storage.readChunks!;
		let counting = false;
		let heldReads = 0;
		const thirdRead = Promise.withResolvers<void>();
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			try {
				yield* chunks(target, fromByte ?? 0, view, maxBytes);
			} finally {
				if (counting && target === file && ++heldReads === 3) thirdRead.resolve();
			}
		} as typeof chunks);
		// From the wake on, the store refuses the first three held publishes by their size, writing nothing.
		let refusing = false;
		let heldWrites = 0;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
			if (refusing && target === file && ++heldWrites <= 3) {
				return Promise.reject(new SessionWriteConflictError(target, options?.expectedSize ?? null, null));
			}
			return writeLines(target, lines, options);
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("lost-commit", "refuse-before");
			fault.whileLosing(() => manager.appendMessage(userTurn(LATER)));
			manager.appendMessage(assistant(FINAL));
			await storage.drain(file).catch(() => undefined);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		refusing = true;
		counting = true;
		// One landed write starts one send; nothing else lands on the store until it has ended. Its reads of the
		// stored transcript: before its first publish, after the first refusal, after the second.
		other.appendMessage(assistant("a write on the same store"));
		await other.flush();
		await within(thirdRead.promise, 10_000, "the held send's read after its second refused publish");
		// A publish after that read would follow it within this wait; none comes.
		await Bun.sleep(200);
		expect({ writes: heldWrites, held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			writes: 2,
			held: true,
			dropped: [],
		});
		refusing = false;
		await other.close();
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({ held: false, dropped: [] });
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
	},
	SLOW,
);

postgresTest(
	"keeps a shorter prefix another writer cut the stored transcript to while a closed session's transcript is held",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		expect(await messages(db, file)).toEqual([SEED, LATER]);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		// Another writer, which claims nothing, cuts the stored transcript back to its first entry: a byte prefix
		// of the held body, shorter than what the closed session last confirmed.
		const older = await db.open({ claims: false });
		await older.writeTextAtomic(file, seeded.content);
		await older.drain();
		expect(await messages(db, file)).toEqual([SEED]);

		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect(manager.holdsTranscript()).toBe(false);
		// The outcome a monitor reads stays a code; why it dropped is its own field.
		expect(warn.mock.calls).toContainEqual([
			DROPPED,
			expect.objectContaining({ reason: "dropped", detail: "another writer changed the file" }),
		]);
		// A hold a monitor saw open is closed by one line, at the level that opened it.
		expect(warn.mock.calls).toContainEqual([
			HOLD_RESOLVED,
			expect.objectContaining({ outcome: "dropped", reason: "dropped" }),
		]);
		// After a drop the entries are gone from this manager's journal, so the line must not send anyone to an
		// export that would no longer hold them.
		const dropAction = String(warn.mock.calls.filter(([message]) => message === DROPPED).at(-1)?.[1]?.action ?? "");
		expect(dropAction).toContain("nothing left to export");
		expect(dropAction).not.toContain("exportToHtml");
		expect(await messages(db, file)).toEqual([SEED]);
	},
	SLOW,
);

postgresTest(
	"a held send that landed an older body than the session's now keeps the hold, and the next send writes the rest",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const writeLines = storage.writeLinesAtomic.bind(storage);
		// The send under test is the one a landed write starts, not the close's own repair: nothing of this case's
		// mechanism runs until the close has failed and the transcript is held.
		let driving = false;
		let changed = false;
		using wakeOnce = new OneSendWake();
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			// The held body is serialized; the header changes before it lands (a sealed session writes nothing for it).
			if (driving && target === file && manager.holdsTranscript() && !changed) {
				changed = true;
				void manager.stopRequestCapture(manager.getSessionId(), "credential-match");
				try {
					return await writeLines(target, lines, options);
				} finally {
					await wakeOnce.joined();
				}
			}
			return writeLines(target, lines, options);
		});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			wakeOnce.closes(other);
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		await wake("first");
		expect(changed).toBe(true);
		// The body that landed holds FINAL under the old header: the transcript stays held for the rest.
		expect(manager.holdsTranscript()).toBe(true);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		await wake("second");
		expect(manager.holdsTranscript()).toBe(false);
		const row = await db.row(file);
		const header = JSON.parse(row?.content.split("\n").find(line => line.includes('"type":"session"')) ?? "{}");
		expect(header.requestCaptureStop).toBe("credential-match");
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"a held send records the bytes its write stored, not an entry patched after the write read them",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		let driving = false;
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using wakeOnce = new OneSendWake();
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			await writeLines(target, lines, options);
			// The body has reached the store; an entry changes before the write returns.
			if (driving && target === file && manager.holdsTranscript() && !patch) {
				patch = continueAssistant(manager);
				await wakeOnce.joined();
			}
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			wakeOnce.closes(other);
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		await wake("first");
		expect(patch).toBeDefined();
		await patch;
		expect(manager.holdsTranscript()).toBe(true);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await storedContinued(db, file)).toBeUndefined();
		await wake("second");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
	},
	SLOW,
);

postgresTest(
	"a held send whose store read its lines twice, with an entry patched between, records the pass the store kept",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		let driving = false;
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		using wakeOnce = new OneSendWake();
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			if (!driving || target !== file || !manager.holdsTranscript() || patch) {
				return writeLines(target, lines, options);
			}
			// As a store whose spool cannot be used: it measures one pass, the entries change, it reads them again, and
			// it keeps the bytes it measured.
			const measured = Array.from(lines).join("");
			patch = continueAssistant(manager);
			Array.from(lines);
			await writeText(target, measured, options);
			await wakeOnce.joined();
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			wakeOnce.closes(other);
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		await wake("first");
		expect(patch).toBeDefined();
		await patch;
		expect(manager.holdsTranscript()).toBe(true);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await storedContinued(db, file)).toBeUndefined();
		await wake("second");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
	},
	SLOW,
);

postgresTest(
	"a held send records the pass of its store's second read of the lines when the store kept that one",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		let driving = false;
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		using wakeOnce = new OneSendWake();
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			if (!driving || target !== file || !manager.holdsTranscript() || patch) {
				return writeLines(target, lines, options);
			}
			// The same store the case above describes, the other way about: it measures one pass, the entries
			// change, it reads them again, and the bytes it keeps are that second read's.
			Array.from(lines);
			patch = continueAssistant(manager);
			await writeText(target, Array.from(lines).join(""), options);
			await wakeOnce.joined();
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			wakeOnce.closes(other);
			await other.close();
		};
		await wake("first");
		expect(patch).toBeDefined();
		await patch;
		// The store holds the pass of its second read, which carries the patch: the send must record THOSE bytes.
		// The byte range it recorded for the assistant entry is read back from the stored bytes here, so a send
		// that recorded another pass is caught by the line that range names, not only by what the store holds.
		const recorded = JSON.parse(await recordedAssistantLine(db, file, manager));
		expect(recorded.message.continued).toBe(true);
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: true, dropped: [], continued: true });
		await wake("second");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"a held send settles its own writes and reads the store's index again before publishing over a changed file",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const chunks = storage.readChunks!;
		let unreadable = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		// The publish's fence is checked against the store's index entry for the file, which a failed write of this
		// manager's left at the size before it: the send must settle its own writes and read that entry again
		// before it publishes over a stored state that is not the one its close left.
		const steps: string[] = [];
		const confirmWrites = storage.confirmWrites?.bind(storage);
		const refresh = storage.refresh?.bind(storage);
		if (!confirmWrites || !refresh) throw new Error("Expected a store that settles its writes and refreshes");
		using _confirm = spyOn(storage, "confirmWrites").mockImplementation(async target => {
			if (target === file) steps.push("confirm");
			await confirmWrites(target);
		});
		using _refresh = spyOn(storage, "refresh").mockImplementation(async options => {
			if (options?.paths?.includes(file)) steps.push("refresh");
			await refresh(options);
		});
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
			if (target === file && manager.holdsTranscript()) steps.push("publish");
			return writeLines(target, lines, options);
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			// FINAL lands and its COMMIT answer is lost, so the stored bytes are this session's own prefix, past
			// what it last confirmed, and the close cannot read them.
			fault.inject("lost-commit", "refuse-before");
			fault.whileLosing(() => manager.appendMessage(userTurn(LATER)));
			manager.appendMessage(assistant(FINAL));
			await storage.drain(file).catch(() => undefined);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			unreadable = true;
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
			unreadable = false;
		}
		steps.length = 0;
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			held: false,
			dropped: [],
		});
		expect(steps.slice(0, 3)).toEqual(["confirm", "refresh", "publish"]);
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
	},
	SLOW,
);

postgresTest(
	"keeps the bytes a held send stored when the read-back of its two passes meets a statement timeout (57014)",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		let armed = false;
		let target = "";
		const timeouts: unknown[] = [];
		const { storage, manager, file } = await seededManager(db, client => {
			const writes = fault.wrap(client);
			return {
				...writes,
				async reserve() {
					const connection = await writes.reserve!();
					return {
						close: () => connection.close(),
						release: () => connection.release(),
						async unsafe(query, values) {
							const read = query.startsWith("SELECT byte_len,") && query.includes(" AS head,");
							if (armed && read && values?.includes(target)) {
								// The server's own statement timeout, in the read-back's transaction.
								await connection.unsafe("SET LOCAL statement_timeout = '10ms'");
								try {
									await connection.unsafe("SELECT pg_catalog.pg_sleep(0.25)");
								} catch (error) {
									timeouts.push(error instanceof Error && "errno" in error ? error.errno : error);
									throw error;
								}
								throw new Error("PostgreSQL did not enforce the statement timeout");
							}
							return connection.unsafe(query, values);
						},
					};
				},
			};
		});
		target = file;
		let driving = false;
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (t2, lines, options) => {
			if (!driving || t2 !== file || !manager.holdsTranscript() || patch) return writeLines(t2, lines, options);
			// As a store whose spool cannot be used: it measures one pass, the entries change, it reads them
			// again, and it keeps the bytes it measured. The read-back that would tell the two apart then fails.
			const measured = Array.from(lines).join("");
			patch = continueAssistant(manager);
			Array.from(lines);
			await writeText(t2, measured, options);
			armed = true;
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		// The send under test is the one this landed write starts.
		driving = true;
		try {
			await wake("first");
		} finally {
			armed = false;
		}
		expect(patch).toBeDefined();
		await patch;
		// The read-back met the server's own statement timeout, so the send recorded nothing and kept the hold.
		expect(new Set(timeouts)).toEqual(new Set(["57014"]));
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({ held: true, dropped: [] });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await storedContinued(db, file)).toBeUndefined();
		// The bytes it stored are its own: the next send must recognise them, not read them as another writer's.
		await wake("second");
		await wake("third");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

/**
 * A held send through the store's spool fallback whose two passes of the lines differ replaces nothing, and the
 * hold stays for the next send. Without `forced`, the other session's close joins that send, so it is the only
 * send of the wake (see {@link OneSendWake}). With `forced`, the first send ends before that close, so the close
 * starts a second send in the same wake; it reads lines that no longer change, so its passes agree and it lands,
 * ending the hold.
 */
async function spoolSendKeepsHold(forced: boolean): Promise<void> {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const fault = watchWrites(db);
	const { storage, manager, file } = await seededManager(db, fault.wrap);
	// The spool's own directory, made a plain file: every full write streams straight to the store instead,
	// measuring one pass of the lines and streaming a second (see FullBodies). This is the store's production
	// fallback, not an injected one.
	using spool = breakSpoolDir();
	using warn = spyOn(logger, "warn").mockImplementation(() => {});
	let driving = false;
	let patch: Promise<void> | undefined;
	/** Set once the first send's write has settled; the rest of that send makes no I/O. */
	let firstWritten = false;
	/** Writes of the held transcript by sends after the first. */
	let laterWrites = 0;
	using wakeOnce = new OneSendWake();
	const writeLines = storage.writeLinesAtomic.bind(storage);
	using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
		if (!driving || target !== file || !manager.holdsTranscript()) return writeLines(target, lines, options);
		if (patch) {
			laterWrites++;
			return writeLines(target, lines, options);
		}
		// An entry changes as the store's first pass ends, so its second pass reads other bytes.
		const changing: Iterable<string> = {
			*[Symbol.iterator]() {
				yield* lines;
				patch ??= continueAssistant(manager);
			},
		};
		try {
			return await writeLines(target, changing, options);
		} finally {
			firstWritten = true;
			if (!forced) await wakeOnce.joined();
		}
	});
	const wake = async (name: string, beforeClose?: (other: SessionManager) => Promise<void>) => {
		const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		wakeOnce.closes(other);
		await beforeClose?.(other);
		await other.close();
	};
	const state = async () => ({
		held: manager.holdsTranscript(),
		dropped: droppedReasons(warn),
		stored: await messages(db, file),
	});
	/** What the first send left; in the forced order, read before the close that starts the second send. */
	let left: Awaited<ReturnType<typeof state>> | undefined;
	try {
		fault.inject("timeouts");
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
		// The stall that ended this session's transactions is over, and the send under test is the one this
		// landed write starts, not the close's own repair.
		fault.inject("none");
		driving = true;
		await wake(
			"first",
			forced
				? async other => {
						// The other session's write lands and starts the first send; its close waits until that send's
						// write has settled, and one more turn of the event loop, in which the rest of that send settles.
						// That close's send is then a second one.
						await other.ensureOnDisk();
						await other.flush();
						await until(() => firstWritten, 10_000, { what: "the write of the first send" });
						const turn = Promise.withResolvers<void>();
						setImmediate(turn.resolve);
						await turn.promise;
						left = await state();
					}
				: undefined,
		);
		expect(patch).toBeDefined();
		await patch;
		left ??= await state();
		// The store's production fallback ran, its two passes did not agree, so it replaced nothing: the hold
		// must stay for the next send, and the reason of any drop is part of what this case reports.
		expect(warn.mock.calls.some(([message]) => message === SPOOL_FELL_BACK)).toBe(true);
		expect({ held: left.held, dropped: left.dropped }).toEqual({
			held: true,
			dropped: [],
		});
		expect(left.stored).toEqual([SEED]);
		// In the forced order the second send always runs, and it lands the transcript. A dropped hold ends the hold
		// too, so the send landed only when nothing was dropped and the store holds the whole transcript.
		if (forced) {
			expect({ second: laterWrites > 0, ...(await state()) }).toEqual({
				second: true,
				held: false,
				dropped: [],
				stored: [SEED, FINAL],
			});
		}
	} finally {
		fault.inject("none");
		spool.restore();
	}
	await wake("second");
	expect({
		held: manager.holdsTranscript(),
		dropped: droppedReasons(warn),
		continued: await storedContinued(db, file),
	}).toEqual({ held: false, dropped: [], continued: true });
	expect(await messages(db, file)).toEqual([SEED, FINAL]);
}

postgresTest(
	"keeps a held transcript when the store's spool cannot be used and the two passes of its write differ",
	() => spoolSendKeepsHold(false),
	SLOW,
);

postgresTest(
	"keeps a held transcript when the store's spool cannot be used and the two passes of its write differ, when a second send follows it in the same wake",
	() => spoolSendKeepsHold(true),
	SLOW,
);

postgresTest(
	"lands a held transcript through the store's spool fallback when the two passes of its write agree",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		// The control of the case above: the same production fallback, with nothing changing between the store's
		// two passes, so they agree and the write lands. It passes on the revision that drops the hold when they
		// differ, so that case's failure is the handling of a write that replaced nothing, not this harness.
		using spool = breakSpoolDir();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
			fault.inject("none");
			const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, {
				suppressBreadcrumb: true,
			});
			other.appendMessage(assistant("a write on the same store"));
			await other.close();
			expect(warn.mock.calls.some(([message]) => message === SPOOL_FELL_BACK)).toBe(true);
			expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
				held: false,
				dropped: [],
			});
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
		} finally {
			fault.inject("none");
			spool.restore();
		}
	},
	SLOW,
);

postgresTest(
	"does not replace a write another writer made at the same byte length while the close could not read the store",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		// Another writer's body of exactly the length this session last confirmed, under this session's header.
		const foreign = seeded.content.replace(SEED, ELSEWHERE);
		expect(Buffer.byteLength(foreign, "utf8")).toBe(Buffer.byteLength(seeded.content, "utf8"));
		const chunks = storage.readChunks!;
		let unreadable = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			unreadable = true;
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
			unreadable = false;
		}
		// Straight into the session row and its parts: the stored bytes change while `byte_len` and `mtime_ms` stay
		// as this session left them, so only the bytes themselves tell this write from its own.
		await replaceStoredBytes(db, file, foreign);
		expect(await messages(db, file)).toEqual([ELSEWHERE]);

		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		// The held send has only the byte length and the header to go by, and both match: it must still not publish.
		// It cannot prove whose bytes these are either — a close that could not read the store saw nothing to
		// compare — so it keeps the transcript rather than discard it, and says so instead of blaming a writer.
		expect(await messages(db, file)).toEqual([ELSEWHERE]);
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			held: true,
			dropped: [],
		});
		expect(warn.mock.calls.some(([message]) => message === KEPT_UNCLAIMED)).toBe(true);
	},
	SLOW,
);

postgresTest(
	"publishes over the bytes its close could not read while they are still this session's own",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const chunks = storage.readChunks!;
		let unreadable = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _info = spyOn(logger, "info").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			unreadable = true;
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
			unreadable = false;
		}
		// The control of the case above: nobody else writes, so the stored bytes of that byte length are this
		// session's own. It passes on the revision that publishes over a stranger's bytes of the same length, so
		// that case's failure is what the send compares, not this harness.
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({
			held: false,
			dropped: [],
		});
		// A hold a monitor counted as open is closed by one line naming how it ended, and it could count it as
		// open because the hold said so when it began, under the same session.
		const opened = warn.mock.calls.filter(([message]) => message === HELD_OPEN).map(([, context]) => context);
		expect(opened.at(-1)).toMatchObject({
			reason: "held-open",
			sessionId: manager.getSessionId(),
			sessionFile: file,
		});
		const resolved = warn.mock.calls.filter(([message]) => message === HOLD_RESOLVED).map(([, context]) => context);
		expect(resolved.at(-1)).toMatchObject({
			outcome: "published",
			reason: "published",
			sessionId: manager.getSessionId(),
			sessionFile: file,
		});
		expect(typeof resolved.at(-1)?.heldMs).toBe("number");
		// One process can hold one file twice, so a session id and a path do not name a hold: its own id pairs the
		// record that opened it with the one that closed it.
		expect(typeof opened.at(-1)?.holdId).toBe("string");
		expect(resolved.at(-1)?.holdId).toBe(opened.at(-1)?.holdId);
		// A hold that opened and was never answered is exactly what this record exists to make visible: with
		// nothing held at the end, the counts must agree, not agree up to an outstanding hold.
		expect({ opens: opened.length, resolutions: resolved.length, held: manager.holdsTranscript() }).toEqual({
			opens: 1,
			resolutions: 1,
			held: false,
		});
		// What it tells a person about a hold that ended by publishing must not promise another check.
		expect(String(resolved.at(-1)?.action)).not.toContain("Another check");
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

/**
 * A held send publishes twice at most, counted per send. One wake of another session can make two sends: its
 * landed write starts one (`#storeAccepted`), and its close then sends every refused session once more
 * (`#sendRefusedSessions`), which joins that send while it runs and starts a second once it has ended. Two sends
 * of two publishes each are within the bound, so a count per wake depends on that race and a count per send does
 * not. A send begins with a read of the store that no refresh of the path's index entry precedes
 * (`#readStoredForSend(false)`); every read it makes after a refused publish refreshes that entry first, so the
 * reads of the held transcript tell where each send begins. `forced` lets the first send end before the other
 * session closes, so a second send always runs in that wake.
 */
async function heldSendPublishesTwiceAtMost(forced: boolean): Promise<void> {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const fault = watchWrites(db);
	const { storage, manager, file } = await seededManager(db, fault.wrap);
	const chunks = storage.readChunks!;
	let unreadable = false;
	let driving = false;
	let refusing = false;
	let attempts = 0;
	/** The held transcript's publishes in each send while the store refuses, in the order the sends ran. */
	const perSend: number[] = [];
	/** Publishes no send's first read came before: a miscount here, never a pass. */
	let unplaced = 0;
	/** Whether the next read of the held transcript follows a refresh of its index entry: a read inside a send. */
	let reindexed = false;
	/** Set when the read after the second refused publish has ended: at the cap, the first send ends with it. */
	let capReached = false;
	using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
		target: string,
		fromByte?: number,
		view?: "stored",
		maxBytes?: number,
	) {
		if (view !== "stored") {
			yield* chunks(target, fromByte);
			return;
		}
		if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
		const counted = refusing && target === file;
		if (counted && !reindexed) perSend.push(0);
		const afterCap = counted && reindexed && attempts === 2;
		if (counted) reindexed = false;
		yield* chunks(target, fromByte ?? 0, view, maxBytes);
		if (afterCap) capReached = true;
	} as typeof chunks);
	const refresh = storage.refresh.bind(storage);
	using _refresh = spyOn(storage, "refresh").mockImplementation(async scope => {
		if (refusing && scope?.paths?.includes(file)) reindexed = true;
		return refresh(scope);
	});
	let patch: Promise<void> | undefined;
	const writeLines = storage.writeLinesAtomic.bind(storage);
	const writeText = storage.writeTextAtomic.bind(storage);
	using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
		if (target !== file || !manager.holdsTranscript()) return writeLines(target, lines, options);
		// From the second wake on, the store refuses the first three publishes by their size, writing nothing.
		if (refusing) {
			attempts++;
			if (perSend.length === 0) unplaced++;
			else perSend[perSend.length - 1]++;
			if (attempts <= 3) throw new SessionWriteConflictError(target, options?.expectedSize ?? null, null);
		}
		if (!driving || patch) return writeLines(target, lines, options);
		// The store reads the lines twice and keeps the bytes it measured, and the read-back that would tell
		// its two passes apart then fails: this send keeps both passes for the next one to recognise.
		const measured = Array.from(lines).join("");
		patch = continueAssistant(manager);
		Array.from(lines);
		await writeText(target, measured, options);
		unreadable = true;
	});
	using warn = spyOn(logger, "warn").mockImplementation(() => {});
	const wake = async (name: string) => {
		const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
	};
	try {
		fault.inject("timeouts");
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
	} finally {
		fault.inject("none");
	}
	driving = true;
	await wake("first");
	unreadable = false;
	expect(patch).toBeDefined();
	await patch;
	expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({ held: true, dropped: [] });
	// This send recognises the bytes it stored as its own on every read, so its publishes are fenced by that
	// recognition rather than by the prefix test: the count holds all the same.
	refusing = true;
	if (forced) {
		// The other session's write lands and starts the first send; its close waits until that send has made its
		// second refused publish and read the store after it, the cap's last step, and one more turn of the event
		// loop, in which the rest of that send (no further I/O) settles. That close's send is then a second one.
		const other = SessionManager.create(db.dir.path(), db.dir.join("second"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.ensureOnDisk();
		await other.flush();
		await untilTurn(() => capReached, "the first send's read after its second refused publish");
		await nextTurn();
		await other.close();
	} else {
		await wake("second");
	}
	refusing = false;
	const held = manager.holdsTranscript();
	// Each send makes two publishes: the first send's two refused, the second's refused and then landing. A close
	// that joins the first send leaves the hold for the next wake; one that starts a second send ends it.
	expect({ perSend, unplaced, attempts, dropped: droppedReasons(warn) }).toEqual({
		perSend: held ? [2] : [2, 2],
		unplaced: 0,
		attempts: held ? 2 : 4,
		dropped: [],
	});
	// In the forced order the second send always runs, and it lands the transcript.
	if (forced) expect(held).toBe(false);
	await wake("third");
	expect({
		held: manager.holdsTranscript(),
		dropped: droppedReasons(warn),
		continued: await storedContinued(db, file),
	}).toEqual({ held: false, dropped: [], continued: true });
	expect(await messages(db, file)).toEqual([SEED, FINAL]);
}

postgresTest(
	"a held send publishes twice at most in one send, also over bytes it recognises as its own",
	() => heldSendPublishesTwiceAtMost(false),
	SLOW,
);

postgresTest(
	"a held send publishes twice at most in one send when a second send follows it in the same wake",
	() => heldSendPublishesTwiceAtMost(true),
	SLOW,
);

postgresTest(
	"keeps a same-length body another writer commits between a held send's read and the store's row lock, where the store stamps its writes",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		/** The body another writer commits inside the publish's transaction, before its locking read. */
		let foreign: string | undefined;
		let target = "";
		/** What the row held when the publish took its lock. */
		const underLock: unknown[][] = [];
		const { storage, manager, file } = await seededManager(db, client => {
			const writes = fault.wrap(client);
			return {
				...writes,
				async reserve() {
					const connection = await writes.reserve!();
					return {
						close: () => connection.close(),
						release: () => connection.release(),
						async unsafe(query, values) {
							const locking = query.startsWith("SELECT byte_len FROM") && query.includes("FOR UPDATE");
							if (foreign && locking && values?.includes(target)) {
								const landing = foreign;
								foreign = undefined;
								await replaceStoredBytes(db, target, landing);
								underLock.push(await messages(db, target));
							}
							return connection.unsafe(query, values);
						},
					};
				},
			};
		});
		target = file;
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			// The close read the store, so the hold carries that body's fingerprint, not only its byte length.
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		foreign = seeded.content.replace(SEED, ELSEWHERE);
		expect(Buffer.byteLength(foreign, "utf8")).toBe(Buffer.byteLength(seeded.content, "utf8"));
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		// The foreign body was in the row when the publish took its lock: everything this manager can compute, it
		// computed before that lock existed.
		expect(underLock).toEqual([[ELSEWHERE]]);
		// Whether the store stamps its writes is read from what a write does to the write-id row, not from a
		// column's presence: the sibling's table can carry the column with stamping off.
		if (!(await stampsWrites(db))) {
			// This store's publish carries a byte length and nothing else as its precondition, so a body of that
			// length passes the locked check and the publish replaces it. This case asserts nothing about that
			// outcome: it is the behaviour being removed, not an expectation. It closes where the publish carries
			// a revision the store compares under the same lock (INFRA-3570/sql-write-id-pg-sami), where this case
			// runs the assertions below instead.
			return;
		}
		expect(await messages(db, file)).toEqual([ELSEWHERE]);
		expect(manager.holdsTranscript()).toBe(false);
	},
	SLOW,
);

postgresTest("still repairs a single mid-session PostgreSQL 25P03 without duplicating entries", async () => {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const fault = watchWrites(db);
	const { storage, manager, file } = await seededManager(db, fault.wrap);
	try {
		fault.inject("one-timeout");
		manager.appendMessage(assistant(FINAL));
		await storage.drain(file).catch(() => undefined);
		expect(fault.observed.map(item => item.error)).toEqual([expect.objectContaining({ errno: "25P03" })]);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
	} finally {
		await manager.close();
	}
});

postgresTest(
	"keeps the transcript, and blames no writer, when the bytes its close could not read are its own under a header changed since",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		const chunks = storage.readChunks!;
		let unreadable = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			unreadable = true;
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
			unreadable = false;
		}
		expect(await messages(db, file)).toEqual([SEED]);
		// Nobody else writes here. The header changes while the transcript is held, so the stored bytes this
		// session left are no longer the first bytes of its body, and no read can tell them from a stranger's of
		// the same length. The transcript stays held: a drop here would lose it with no other writer involved.
		await manager.stopRequestCapture(manager.getSessionId(), "credential-match").catch(() => undefined);
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			stored: await messages(db, file),
		}).toEqual({ held: true, dropped: [], stored: [SEED] });
		// What an operator and a monitor get while the hold lasts: a stable reason, its age, and the count of the
		// sends that have looked at the store for it.
		const kept = (): Array<Record<string, unknown> | undefined> =>
			warn.mock.calls.filter(([message]) => message === KEPT_UNCLAIMED).map(([, context]) => context);
		const first = kept().at(-1);
		expect(kept().length).toBe(1);
		expect(first).toMatchObject({ reason: "stored-bytes-unclaimed" });
		expect(typeof first?.heldMs).toBe("number");
		expect(typeof first?.checks).toBe("number");
		const wake = async (name: string) => {
			const waker = SessionManager.create(db.dir.path(), db.dir.join(name), storage, {
				suppressBreadcrumb: true,
			});
			waker.appendMessage(assistant("a write on the same store"));
			await waker.close();
		};
		// Every landed write of every session on this store starts a send for this hold. While the stored bytes,
		// this body and its header are the ones already read, that send has nothing to decide: it neither
		// publishes nor says again what the first one said.
		await wake("second");
		await wake("third");
		expect({ kept: kept().length, held: manager.holdsTranscript() }).toEqual({ kept: 1, held: true });
		// A change in the stored bytes is a new question, and gets its own answer.
		const older = await db.open({ claims: false });
		await older.writeTextAtomic(file, `${seeded.content}${seeded.content}`);
		await older.drain();
		await wake("fourth");
		expect({ kept: kept().length, held: manager.holdsTranscript() }).toEqual({ kept: 2, held: true });
	},
	SLOW,
);

postgresTest(
	"keeps the bytes of a held send whose write threw after the store may have taken them",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		let driving = false;
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		using wakeOnce = new OneSendWake();
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			if (!driving || target !== file || !manager.holdsTranscript() || patch) {
				return writeLines(target, lines, options);
			}
			// The store reads the lines twice, keeps the bytes of its first read, and the connection then closes
			// before it can answer: the write throws with its bytes already stored, as a lost COMMIT answer does.
			const measured = Array.from(lines).join("");
			patch = continueAssistant(manager);
			Array.from(lines);
			await writeText(target, measured, options);
			await wakeOnce.joined();
			throw Object.assign(new Error("lost the answer of a write that landed"), {
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
			});
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			wakeOnce.closes(other);
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		await wake("first");
		expect(patch).toBeDefined();
		await patch;
		// The write threw, so this send learned nothing; the bytes it handed the store are its evidence that the
		// store may hold them, and the next send must recognise them rather than read them as another writer's.
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({ held: true, dropped: [] });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await storedContinued(db, file)).toBeUndefined();
		await wake("second");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"keeps the passes of a held send whose write returned and whose read-back could not be made",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		// A writer that claims nothing, standing in for the store that took the bytes this send handed it.
		const older = await db.open({ claims: false });
		const chunks = storage.readChunks!;
		let unreadable = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view !== "stored") {
				yield* chunks(target, fromByte);
				return;
			}
			if (unreadable && target === file) throw new Error("the stored transcript cannot be read now");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		let driving = false;
		let patch: Promise<void> | undefined;
		let measured: string | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			if (!driving || target !== file || !manager.holdsTranscript() || patch) {
				return writeLines(target, lines, options);
			}
			// A store that read the lines twice, with the entries changed between its reads, and returned without
			// saying which read it kept: nothing throws, and the read that would tell them apart cannot be made.
			measured = Array.from(lines).join("");
			patch = continueAssistant(manager);
			Array.from(lines);
			unreadable = true;
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const wake = async (name: string) => {
			const other = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			other.appendMessage(assistant("a write on the same store"));
			await other.close();
		};
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
			// Sealed after the close, not before it: a sealed close retries its send at once on the idle-timeout,
			// and that retry's own failure keeps these passes through the throw path, so the keep this case is
			// about would never be the one that saved them.
			manager.seal();
		} finally {
			fault.inject("none");
		}
		driving = true;
		await wake("first");
		unreadable = false;
		expect(patch).toBeDefined();
		await patch;
		expect({ held: manager.holdsTranscript(), dropped: droppedReasons(warn) }).toEqual({ held: true, dropped: [] });
		expect(await messages(db, file)).toEqual([SEED]);
		// The store took the bytes this send handed it, as its write said nothing about: it must know them again,
		// with nothing but its own record of the passes to go by.
		if (!measured) throw new Error("Expected the bytes the store was handed");
		await older.writeTextAtomic(file, measured);
		await older.drain();
		await wake("second");
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"says a held transcript is still held while no write lands to drive another send",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const escalateMs = SessionManager.heldTranscriptEscalateMs;
		// A hold is reported by the sends another write drives. With no such write the hold goes quiet, which is
		// the case nobody sees, so it says so on its own.
		SessionManager.heldTranscriptEscalateMs = 50;
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
			// Nothing is written to the store from here on.
			await until(() => warn.mock.calls.some(([message]) => message === HELD_UNSENT), 10_000, {
				what: "the line that says the transcript is still held",
			});
			const status = warn.mock.calls.filter(([message]) => message === HELD_UNSENT).at(-1)?.[1];
			expect(status).toMatchObject({ reason: "held-unsent", sessionFile: file });
			expect(typeof status?.heldMs).toBe("number");
		} finally {
			// The timer's period is fixed when it is armed, so putting the static back disarms nothing: the hold
			// itself must end, which is also how this case reads the resolution of a hold nothing published.
			manager.releaseRetainedEntries();
			SessionManager.heldTranscriptEscalateMs = escalateMs;
			fault.inject("none");
		}
		const released = warn.mock.calls.filter(([message]) => message === HOLD_RESOLVED).map(([, context]) => context);
		expect(released.at(-1)).toMatchObject({ outcome: "released", reason: "released", sessionFile: file });
		expect(manager.holdsTranscript()).toBe(false);
		expect(await messages(db, file)).toEqual([SEED]);
	},
	SLOW,
);

postgresTest(
	"reads whether a store stamps its writes from the write-id row a write changes",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const absent = `${db.table}_probe_absent`;
		const unchanged = `${db.table}_probe_unchanged`;
		const changing = `${db.table}_probe_changing`;
		const broken = `${db.table}_probe_broken`;
		try {
			// No such table: that store keeps no write ids, so it stamps nothing.
			expect(await stampsWrites(db, { table: absent })).toBe(false);
			// A read that fails is not an answer. A relation of the wrong kind in that name's place reads as a
			// failure, not as "does not stamp", so a gate cannot take its weak arm because a connection, a grant
			// or a timeout went wrong.
			await db.sql(`CREATE SEQUENCE ${broken}`);
			await expect(stampsWrites(db, { table: broken })).rejects.toThrow();
			// A store that stamps keeps a row per path and changes it with every write. Standing in for one makes
			// this gate's true branch something that has been read rather than assumed: a gate that can only
			// answer "no" reads exactly like a store that does not stamp, and the case it guards would then never
			// run its strict assertion anywhere, which is how a probe reading the wrong table went unnoticed.
			await db.sql(`CREATE TABLE ${changing} (path text PRIMARY KEY, write_id bigint NOT NULL)`);
			const stamping = async (path: string): Promise<void> => {
				await db.sql(
					`INSERT INTO ${changing} (path, write_id) VALUES (@1, 1) ` +
						`ON CONFLICT (path) DO UPDATE SET write_id = ${changing}.write_id + 1`,
					[path],
				);
			};
			expect(await stampsWrites(db, { table: changing, stamping })).toBe(true);
			// A table whose row no write changes is not stamping and must not read as it.
			await db.sql(`CREATE TABLE ${unchanged} (path text PRIMARY KEY, write_id bigint NOT NULL)`);
			await db.sql(`INSERT INTO ${unchanged} (path, write_id) VALUES (@1, 1)`, [db.dir.join("stamp-probe.jsonl")]);
			expect(await stampsWrites(db, { table: unchanged })).toBe(false);
		} finally {
			// The fixture drops the store's own tables and the ones it was given, so what this case made is this
			// case's to remove — each by the statement its own kind needs, since a DROP TABLE leaves a sequence
			// of that name standing. A shared server keeps whatever a case forgets, for every run after it.
			await db.sql(`DROP TABLE IF EXISTS ${changing}`);
			await db.sql(`DROP TABLE IF EXISTS ${unchanged}`);
			await db.sql(`DROP SEQUENCE IF EXISTS ${broken}`);
		}
		// And it did: none of the four names is a relation of any kind now, which is what the contract of a case
		// on a shared server is, and what a forgotten sequence would have broken unseen.
		const left = await db.sql("SELECT relname FROM pg_catalog.pg_class WHERE relname IN (@1, @2, @3, @4)", [
			absent,
			unchanged,
			changing,
			broken,
		]);
		expect(left).toEqual([]);
	},
	SLOW,
);

postgresTest(
	"holds nothing again when the answer of a send's write arrives after its journal was released",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		let driving = false;
		let released = false;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			await writeLines(target, lines, options);
			// The hold ends while this write is in flight, as a dispose does. The write's answer then reaches a
			// manager whose journal is empty and which has left the queue: a hold over it would be held for
			// nothing and checked by nothing, so there must be no second hold and no second opening record.
			if (driving && target === file && !released && manager.holdsTranscript()) {
				released = true;
				manager.releaseRetainedEntries();
			}
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		driving = true;
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect(released).toBe(true);
		const opens = warn.mock.calls.filter(([message]) => message === HELD_OPEN).map(([, context]) => context);
		const resolutions = warn.mock.calls.filter(([message]) => message === HOLD_RESOLVED);
		// Each hold is told from the others by its own id, and every one that opened has closed: nothing is held
		// for an empty journal, so nothing is left for the timer to speak for.
		const ids = opens.map(context => context?.holdId);
		expect(new Set(ids).size).toBe(ids.length);
		expect({ opens: opens.length, resolutions: resolutions.length, held: manager.holdsTranscript() }).toEqual({
			opens: 1,
			resolutions: 1,
			held: false,
		});
	},
	SLOW,
);

postgresTest(
	"tells an owner that keeps its entries that a dropped transcript can still be written out",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			// What the interactive mode does with a failed close: the owner stays open and keeps the entries.
			manager.seal({ keepEntries: true });
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		// Another writer cuts the stored transcript back, so the send drops the hold rather than replace it.
		const older = await db.open({ claims: false });
		await older.writeTextAtomic(file, seeded.content);
		await older.drain();
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect(droppedReasons(warn)).toEqual(["another writer changed the file"]);
		// The entries are still this manager's to read, so the line must not say there is nothing to export.
		expect(manager.getEntries().length).toBeGreaterThan(0);
		const dropAction = String(warn.mock.calls.filter(([message]) => message === DROPPED).at(-1)?.[1]?.action ?? "");
		expect(dropAction).toContain("exportToHtml");
		expect(dropAction).not.toContain("nothing left to export");
	},
	SLOW,
);

postgresTest(
	"tells a session that was never sealed that a dropped transcript is still its own to write out",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const seeded = await db.row(file);
		if (!seeded) throw new Error(`Session was not stored: ${file}`);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("refuse-before");
			manager.appendMessage(assistant(FINAL));
			// No seal: the owner has not finished with this session, so the end of a hold releases nothing.
			await expect(manager.close()).rejects.toThrow();
			expect(manager.holdsTranscript()).toBe(true);
		} finally {
			fault.inject("none");
		}
		const older = await db.open({ claims: false });
		await older.writeTextAtomic(file, seeded.content);
		await older.drain();
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect(droppedReasons(warn)).toEqual(["another writer changed the file"]);
		// The entries are still this manager's, so the line must not tell anyone there is nothing to export.
		expect(manager.getEntries().length).toBeGreaterThan(0);
		const dropAction = String(warn.mock.calls.filter(([message]) => message === DROPPED).at(-1)?.[1]?.action ?? "");
		expect(dropAction).toContain("exportToHtml");
		expect(dropAction).not.toContain("nothing left to export");
	},
	SLOW,
);

postgresTest(
	"a held child rechecks the same stored prefix after following its parent to a new write fence",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const storage = await db.open({ wrap: fault.wrap, lease: STILL });
		const parent = SessionManager.create(db.dir.path(), db.dir.join("parent"), storage, { suppressBreadcrumb: true });
		parent.appendMessage(assistant("parent seed"));
		await parent.ensureOnDisk();
		await parent.flush();
		const parentFile = parent.getSessionFile()!;
		const childFile = path.join(parentFile.slice(0, -".jsonl".length), "Worker.jsonl");
		const manager = await SessionManager.open(childFile, undefined, storage, {
			initialCwd: db.dir.path(),
			suppressBreadcrumb: true,
		});
		const wake = async (name: string) => {
			const waker = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
			waker.appendMessage(assistant("a write on the same store"));
			await waker.close();
		};
		const destinationLoad = Promise.withResolvers<string>();
		const resumeMove = Promise.withResolvers<void>();
		const moved = Promise.withResolvers<string>();
		const removeObserver = manager.onPersistenceNotice(notice => {
			if (notice.from === childFile) moved.resolve(notice.to);
		});
		let taker: SessionManager | undefined;
		try {
			manager.appendMessage(userTurn(SEED));
			await manager.ensureOnDisk();
			await manager.flush();
			const prefix = await db.row(childFile);
			if (!prefix) throw new Error("The shorter child prefix was not stored");
			manager.appendMessage(assistant(LATER));
			await manager.flush();
			const originalFence = (await db.row(childFile))!.byteLen;
			expect(originalFence).toBeGreaterThan(prefix.byteLen);

			const read = storage.readChunks.bind(storage);
			let hideStoredRead = true;
			using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				fromByte = 0,
				view?: "stored",
				maxBytes?: number,
			) {
				if (hideStoredRead && target === childFile && view === "stored") {
					throw new Error("the child close cannot read its stored transcript");
				}
				yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
			} as typeof read);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			fault.inject("refuse-before");
			try {
				manager.appendMessage(assistant(FINAL));
				await expect(manager.close()).rejects.toThrow();
				expect(manager.holdsTranscript()).toBe(true);
			} finally {
				hideStoredRead = false;
				fault.inject("none");
			}
			// Another writer cuts the stored transcript back to the shorter prefix, which the send can neither
			// claim as its own body's first lines nor blame on a writer it can show: it keeps the transcript and
			// remembers the state it read, so the sends every later landed write starts cost one read.
			const older = await db.open({ claims: false });
			await older.writeTextAtomic(childFile, prefix.content);
			await older.drain();
			await wake("first");
			const kept = () =>
				warn.mock.calls.filter(([message]) => message === KEPT_UNCLAIMED).map(([, fields]) => fields);
			expect(kept()).toMatchObject([
				{ sessionFile: childFile, storedSize: prefix.byteLen, expectedSize: originalFence },
			]);
			const memoBytes = await db.row(childFile);
			expect(memoBytes?.content).toBe(prefix.content);
			expect(manager.holdsTranscript()).toBe(true);
			await wake("same-prefix");
			expect(kept()).toHaveLength(1);

			const load = storage.load.bind(storage);
			let destinationLoaded = false;
			using _gate = spyOn(storage, "load").mockImplementation(async scope => {
				const dest = scope?.paths?.find(
					candidate => candidate !== childFile && path.basename(candidate) === "Worker.jsonl",
				);
				// The copy stages the child journal and publishes it as one whole write, which loads the
				// destination key inside the store rather than through `load`; so the first load of that key is
				// the child's own read of the copied transcript, which its follow makes before it adopts the key.
				if (dest && !destinationLoaded) {
					destinationLoaded = true;
					destinationLoad.resolve(dest);
					await resumeMove.promise;
				}
				return load(scope);
			});
			const parentId = parent.getSessionId();
			const [originalLease] = await db.leases(parentId);
			expect(originalLease?.holder).toBeDefined();
			await db.ageLease(parentId, STILL.expiryMs + 30_000);
			taker = await SessionManager.open(parentFile, undefined, await db.open({ lease: STILL }), {
				suppressBreadcrumb: true,
			});
			await taker.claimOpenedSession();
			expect(taker.getSessionFile()).toBe(parentFile);
			const [takenLease] = await db.leases(parentId);
			expect(takenLease?.holder).toBeDefined();
			expect(takenLease?.holder).not.toBe(originalLease?.holder);
			const parentBefore = (await db.row(parentFile))!;
			// A direct write through the former owner's store trips the real lease fence and notifies both managers.
			await expect(storage.writeText(parentFile, `${parentBefore.content}\n`)).rejects.toBeInstanceOf(
				SessionLeaseLostError,
			);
			expect(await db.row(parentFile)).toEqual(parentBefore);
			const destination = await within(
				destinationLoad.promise,
				10_000,
				"the live child loading its copied transcript",
			);
			expect(destination).toBe(path.join(parent.getSessionFile()!.slice(0, -".jsonl".length), "Worker.jsonl"));
			expect(destination).not.toBe(childFile);
			expect(manager.getSessionFile()).toBe(childFile);
			expect(await db.row(destination)).toEqual(memoBytes);
			manager.seal({ keepEntries: true });
			await parent.flush();
			await wake("before-move-finishes");
			resumeMove.resolve();
			expect(await within(moved.promise, 10_000, "the held child completing the parent move")).toBe(destination);
			expect(await db.row(destination)).toEqual(memoBytes);
			expect(manager.holdsTranscript()).toBe(true);

			// The stored bytes and the body are the ones that decision read; the path and the fence are not. A
			// decision remembered against less than it read would keep the hold here and leave the destination
			// holding the shorter prefix for good.
			await wake("after-move");
			expect({ held: manager.holdsTranscript(), stored: await messages(db, destination) }).toEqual({
				held: false,
				stored: [SEED, LATER, FINAL],
			});
			expect(await messages(db, childFile)).toEqual([SEED]);
		} finally {
			resumeMove.resolve();
			removeObserver();
			manager.releaseRetainedEntries();
			await parent.close().catch(() => undefined);
			await taker?.close().catch(() => undefined);
		}
	},
	SLOW,
);

test("a landed rewrite during the close snapshot leaves a hold that a later write can settle", async () => {
	const dir = TempDir.createSync("@omp-hold-read-rejoin-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.join("session"), storage, { suppressBreadcrumb: true });
	const readStarted = Promise.withResolvers<void>();
	const returnRead = Promise.withResolvers<void>();
	let close: Promise<unknown> | undefined;
	let waker: SessionManager | undefined;
	try {
		manager.appendMessage(assistant("seeded reply"));
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		const recovered = "reply refused before close";
		const disk = installFullDisk(target => target === file, false);
		let pause = true;
		const read = storage.readChunks.bind(storage);
		using _pauseRead = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte = 0,
			view?: "stored",
			maxBytes?: number,
		) {
			// The close's own read of the stored transcript, held open while the entries reach the file.
			if (pause && target === file && view === "stored") {
				pause = false;
				readStarted.resolve();
				await returnRead.promise;
			}
			yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
		} as typeof read);

		disk.full = true;
		manager.appendMessage(assistant(recovered));
		expect(await Bun.file(file).text()).not.toContain(recovered);
		close = manager.close().then(
			() => undefined,
			error => error,
		);
		expect(
			await Promise.race([readStarted.promise.then(() => "stored read"), close.then(() => "close settled")]),
		).toBe("stored read");
		expect(disk.refused).toBeGreaterThan(0);
		expect(manager.holdsTranscript()).toBe(false);

		// The refused reply lands while that read is open, so the hold begins over bytes that already hold it.
		disk.full = false;
		await manager.rewriteEntries();
		expect(await Bun.file(file).text()).toContain(recovered);
		expect(manager.holdsTranscript()).toBe(false);
		returnRead.resolve();
		expect(await close).toMatchObject({ code: "ENOSPC" });
		expect(manager.holdsTranscript()).toBe(true);

		// A hold that begins is in the resend queue, whatever began it: the next landed write settles it.
		waker = SessionManager.create(dir.path(), dir.join("waker"), storage, { suppressBreadcrumb: true });
		waker.appendMessage(assistant("a later write on the same store"));
		await waker.close();
		expect(manager.holdsTranscript()).toBe(false);
		expect(await Bun.file(file).text()).toContain(recovered);
	} finally {
		returnRead.resolve();
		await close;
		waker?.releaseRetainedEntries();
		manager.releaseRetainedEntries();
		vi.restoreAllMocks();
		await dir.remove();
	}
}, 15_000);

test("a released journal does not take the only send triggered by a landed append", async () => {
	const dir = TempDir.createSync("@omp-close-release-queue-");
	const storage = new FileSessionStorage();
	const create = (name: string) =>
		SessionManager.create(dir.path(), dir.join(name), storage, { suppressBreadcrumb: true });
	const first = create("first");
	const second = create("second");
	const waker = create("waker");
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let firstClose: Promise<unknown> | undefined;
	try {
		for (const manager of [first, second, waker]) {
			manager.appendMessage(assistant("seed"));
			await manager.ensureOnDisk();
			await manager.flush();
		}
		const firstFile = first.getSessionFile()!;
		const secondFile = second.getSessionFile()!;
		const disk = installFullDisk(target => target === firstFile || target === secondFile, false);
		const read = storage.readChunks.bind(storage);
		let pause = true;
		let secondSends = 0;
		let counting = false;
		using _read = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte = 0,
			view?: "stored",
			maxBytes?: number,
		) {
			if (view === "stored") {
				if (pause && target === firstFile) {
					pause = false;
					entered.resolve();
					await resume.promise;
				}
				if (counting && target === secondFile) secondSends++;
			}
			yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
		} as typeof read);
		disk.full = true;
		first.appendMessage(assistant("not yet stored"));
		firstClose = first.close().then(
			() => undefined,
			error => error,
		);
		expect(await Promise.race([entered.promise.then(() => "snapshot"), firstClose.then(() => "settled")])).toBe(
			"snapshot",
		);
		// The first manager's journal is released while its own close is still inside that read: a hold that
		// joined the queue after the read returned would requeue a manager with nothing to send.
		disk.full = false;
		await first.rewriteEntries();
		await first.close();
		first.releaseRetainedEntries();
		resume.resolve();
		expect(await firstClose).toMatchObject({ code: "ENOSPC" });
		expect(first.holdsTranscript()).toBe(false);
		disk.full = true;
		second.appendMessage(assistant("reply waiting for the next write"));
		await expect(second.close()).rejects.toMatchObject({ code: "ENOSPC" });
		expect(second.holdsTranscript()).toBe(true);
		disk.full = false;
		counting = true;
		waker.appendMessage(assistant("one landed append"));
		await waker.flush();
		expect(await Bun.file(waker.getSessionFile()!).text()).toContain("one landed append");
		const settled = Promise.withResolvers<void>();
		setImmediate(() => settled.resolve());
		await settled.promise;
		// One landed append drives one send, and it must be the transcript that is actually held.
		expect(secondSends).toBe(1);
		await until(() => !second.holdsTranscript());
		expect(await Bun.file(secondFile).text()).toContain("reply waiting for the next write");
	} finally {
		resume.resolve();
		await firstClose;
		for (const manager of [first, second, waker]) manager.releaseRetainedEntries();
		vi.restoreAllMocks();
		await dir.remove();
	}
}, 15_000);

test("a synchronous hold-open log sink can land the only wake write", async () => {
	const dir = TempDir.createSync("@omp-hold-open-sink-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.join("session"), storage, { suppressBreadcrumb: true });
	const readStarted = Promise.withResolvers<void>();
	const returnRead = Promise.withResolvers<void>();
	let close: Promise<unknown> | undefined;
	let waker: SessionManager | undefined;
	let unsubscribe: (() => void) | undefined;
	try {
		manager.appendMessage(assistant("seeded reply"));
		await manager.ensureOnDisk();
		await manager.flush();
		waker = SessionManager.create(dir.path(), dir.join("waker"), storage, { suppressBreadcrumb: true });
		waker.appendMessage(assistant("wake seed"));
		await waker.ensureOnDisk();
		await waker.flush();
		const file = manager.getSessionFile()!;
		const recovered = "reply refused before close";
		const disk = installFullDisk(target => target === file, false);
		let pause = true;
		const read = storage.readChunks.bind(storage);
		using _pauseRead = spyOn(storage, "readChunks").mockImplementation(async function* (
			target: string,
			fromByte = 0,
			view?: "stored",
			maxBytes?: number,
		) {
			// The close's own read of the stored transcript, held open while the entries reach the file.
			if (pause && target === file && view === "stored") {
				pause = false;
				readStarted.resolve();
				await returnRead.promise;
			}
			yield* view === "stored" ? read(target, fromByte, view, maxBytes) : read(target, fromByte);
		} as typeof read);

		disk.full = true;
		manager.appendMessage(assistant(recovered));
		expect(await Bun.file(file).text()).not.toContain(recovered);
		close = manager.close().then(
			() => undefined,
			error => error,
		);
		expect(
			await Promise.race([readStarted.promise.then(() => "stored read"), close.then(() => "close settled")]),
		).toBe("stored read");
		expect(disk.refused).toBeGreaterThan(0);
		expect(manager.holdsTranscript()).toBe(false);

		disk.full = false;
		await manager.rewriteEntries();
		expect(await Bun.file(file).text()).toContain(recovered);
		expect(manager.holdsTranscript()).toBe(false);
		// The only write that would drive this hold lands while the hold is being announced, which is before any
		// later statement of the caller that began it: a hold joined after that announcement never sees it.
		let wakes = 0;
		unsubscribe = logger.registerLogSink(event => {
			if (event.message !== HELD_OPEN || event.context?.sessionFile !== file) return;
			wakes++;
			waker!.appendMessage(assistant("wake from the hold announcement"));
		});
		returnRead.resolve();
		expect(await close).toMatchObject({ code: "ENOSPC" });
		expect(wakes).toBe(1);
		await waker.flush();
		expect(await Bun.file(waker.getSessionFile()!).text()).toContain("wake from the hold announcement");
		await until(() => !manager.holdsTranscript(), 1_000, { what: "the wake sent by the synchronous log sink" });
		expect(await Bun.file(file).text()).toContain(recovered);
	} finally {
		unsubscribe?.();
		returnRead.resolve();
		await close;
		waker?.releaseRetainedEntries();
		manager.releaseRetainedEntries();
		vi.restoreAllMocks();
		await dir.remove();
	}
}, 15_000);
