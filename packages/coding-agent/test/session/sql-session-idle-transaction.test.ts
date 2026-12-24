import { expect, spyOn, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { assistant } from "../helpers/refusing-session-stores";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	STILL,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The release cases observe the backend of the client's own connection closing directly.
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);
const SEED = "already stored";
const FINAL = "terminal reply";
const LATER = "next user turn";
const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";
const BEGIN_WRITE = "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE";
const LOST = "SqlSessionStorage lost a PostgreSQL connection";
const DROPPED = "Dropped a held session transcript";
const STOPPED = "SqlSessionStorage stopped waiting to release a session lease; it expires on its own";
/** The lease heartbeat's own bounds, which it sends after its opening and read-only check. */
const HEARTBEAT_BOUNDS = "SET LOCAL lock_timeout = 500; SET LOCAL idle_in_transaction_session_timeout = 500";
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

/** Mark `manager`'s assistant message continued, as a later turn that continues it does: an in-place patch. */
function continueAssistant(manager: SessionManager): Promise<void> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected the assistant entry in the held body");
	return manager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
}

/** The reasons of the held transcripts `warn` (a spy on `logger.warn`) saw dropped. */
function droppedReasons(warn: { mock: { calls: Array<Parameters<typeof logger.warn>> } }): unknown[] {
	return warn.mock.calls.filter(([message]) => message === DROPPED).map(([, context]) => context?.reason);
}

/** How many transactions the backend `pid` has open (0 once it ended them or is gone). */
async function openTransactions(db: LeaseDb, pid: number): Promise<number> {
	return (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid])).length;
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

/** The statement a PostgreSQL lease release sends before its DELETE: the DELETE's own bound. */
const RELEASE_BOUND = "SET LOCAL statement_timeout = 2000";

/**
 * A client whose lease release pauses at one statement until `proceed` (its transaction left idle, as a stalled
 * client's), reporting its backend's PID, then sends it; its `close()` there closes the connection but does not
 * report that it did until `unstall`, as a stalled driver's could. Where it pauses (`state.pauseAt`):
 * - `delete`: before its DELETE reaches the server;
 * - `settings`: before {@link RELEASE_BOUND}, the statement that comes before the DELETE;
 * - `commit`: after its COMMIT has landed, before the answer reaches the store;
 * - `rollback`: its DELETE fails with a real statement timeout (SQLSTATE 57014, in `state.deleteFailure`), and the
 *   pause comes before the ROLLBACK the store then sends.
 * With `state.closeLater`, that close ends the connection only at `unstall`, as a wrapper that defers its close
 * could. With `state.appendDelayMs`, an append waits that long before it reaches the server. `answered` settles once
 * the paused statement has failed or landed (`state.pausedOutcome`) and the store has seen its answer;
 * `state.lateQueries` are the statements the store sent on that connection after it, and `state.pausedCloses` the
 * calls of its `close()` from the pause on.
 */
function pausingRelease(db: LeaseDb) {
	const reached = Promise.withResolvers<{ pid: number; at: number }>();
	const proceed = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const stalled = Promise.withResolvers<void>();
	const deleteLease = `DELETE FROM "public".${db.leaseTable} WHERE session_id = `;
	const state = {
		appendDelayMs: 0,
		appendForwardedAt: 0,
		closeLater: false,
		lateQueries: [] as string[],
		pausedOutcome: "unsent" as "unsent" | "landed" | "failed",
		pauseAt: "delete" as "delete" | "settings" | "commit" | "rollback",
		deleteFailure: undefined as unknown,
		pausedCloses: 0,
		/** Whether the store handed a connection back to the pool after it asked to close it. */
		releasedAfterClose: false,
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		async reserve() {
			const connection = await client.reserve!();
			let paused = false;
			let ranDelete = false;
			let deletePid = 0;
			let closeCalled = false;
			return {
				close: () => {
					closeCalled = true;
					if (!paused) return connection.close();
					state.pausedCloses++;
					if (state.closeLater) void stalled.promise.then(() => connection.close());
					else void connection.close();
					return stalled.promise;
				},
				release: () => {
					if (closeCalled) state.releasedAfterClose = true;
					return connection.release();
				},
				async unsafe(query, values) {
					if (state.appendDelayMs > 0 && query.startsWith("WITH size AS MATERIALIZED")) {
						await Bun.sleep(state.appendDelayMs);
						state.appendForwardedAt = performance.now();
					}
					if (paused) {
						state.lateQueries.push(query);
						return connection.unsafe(query, values);
					}
					if (query.startsWith(deleteLease)) {
						ranDelete = true;
						if (state.pauseAt === "rollback") {
							// Read before the timeout aborts the transaction, after which no statement but its end runs.
							const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
							deletePid = row.pid;
							await connection.unsafe("SET LOCAL statement_timeout = '10ms'");
							try {
								await connection.unsafe("SELECT pg_catalog.pg_sleep(0.25)");
							} catch (error) {
								state.deleteFailure = error;
								throw error;
							}
							throw new Error("PostgreSQL did not enforce the statement timeout");
						}
					}
					const pauseHere =
						state.pauseAt === "delete"
							? query.startsWith(deleteLease)
							: state.pauseAt === "settings"
								? query === RELEASE_BOUND
								: ranDelete && query === (state.pauseAt === "commit" ? "COMMIT" : "ROLLBACK");
					if (!pauseHere) return connection.unsafe(query, values);
					paused = true;
					if (state.pauseAt === "commit") {
						const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
						const answer = await connection.unsafe(query, values);
						reached.resolve({ pid: row.pid, at: performance.now() });
						await proceed.promise;
						setTimeout(answered.resolve, 0);
						return answer;
					}
					const pid =
						state.pauseAt === "rollback"
							? deletePid
							: ((await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>)[0].pid;
					reached.resolve({ pid, at: performance.now() });
					await proceed.promise;
					try {
						const answer = await connection.unsafe(query, values);
						state.pausedOutcome = "landed";
						return answer;
					} catch (error) {
						state.pausedOutcome = "failed";
						throw error;
					} finally {
						// A macrotask: the store's own handling of the answer runs first.
						setTimeout(answered.resolve, 0);
					}
				},
			};
		},
	});
	return {
		wrap,
		state,
		reached: reached.promise,
		proceed: proceed.resolve,
		unstall: stalled.resolve,
		answered: answered.promise,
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

postgresTest("keeps a closed session after repeated PostgreSQL 25P03 and resends its final reply once", async () => {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	const fault = watchWrites(db);
	const { storage, manager, file } = await seededManager(db, fault.wrap);
	using warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		fault.inject("timeouts");
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		expect(fault.observed.length).toBeGreaterThan(1);
		for (const { error } of fault.observed) expect(error).toMatchObject({ errno: "25P03" });
		expect(await messages(db, file)).toEqual([SEED]);
		if (!manager.holdsTranscript()) manager.releaseRetainedEntries();
	} finally {
		fault.inject("none");
	}

	const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
	other.appendMessage(assistant("a write on the same store"));
	await other.close();
	expect(manager.holdsTranscript()).toBe(false);
	const reopened = await SessionManager.open(file, undefined, storage, { initialCwd: db.dir.path() });
	try {
		expect(loadedMessages(reopened)).toEqual([SEED, [{ type: "text", text: FINAL }]]);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		const lost = warn.mock.calls.map(([, context]) => context);
		for (const { pid } of fault.observed) {
			expect(lost).toContainEqual(
				expect.objectContaining({
					operation: expect.stringMatching(/^(?:append(?:Batch)?|writeFull(?:Stream)?)$/),
					phase: expect.stringMatching(/^(?:work|commit)$/),
					sqlstate: "25P03",
					backendPid: pid,
				}),
			);
		}
	} finally {
		await reopened.close();
	}
});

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

for (const failure of ["index read", "transcript read"] as const) {
	postgresTest(
		`keeps a held transcript when the ${failure} of its send meets a PostgreSQL statement timeout (57014), and sends it on the next landed write`,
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
								const read =
									failure === "index read"
										? query.startsWith("SELECT path, mtime_ms, byte_len FROM")
										: query.startsWith("SELECT byte_len,") && query.includes(" AS head,");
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
}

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
		expect(warn.mock.calls).toContainEqual([
			DROPPED,
			expect.objectContaining({ reason: "another writer changed the file" }),
		]);
		expect(await messages(db, file)).toEqual([SEED]);
	},
	SLOW,
);

postgresTest(
	"releaseHeldClaims stops a lease DELETE left idle in transaction at its own bound, without waiting for a close that never settles",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		const { storage, manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		// The release waits for this append to land first, so its own bound starts about 1.5 s after this call's: it
		// reaches the DELETE with about 750 ms to spare before this call's 2.25 s bound, and its own bound ends about
		// 3.75 s from now, after the 750 ms the check below allows once this call returns.
		release.state.appendDelayMs = 1500;
		manager.appendMessage(assistant(FINAL));
		const releasing = storage.releaseHeldClaims!();
		try {
			const { pid, at } = await within(release.reached, 4000, "the lease DELETE, before releaseHeldClaims' bound");
			expect(release.state.appendForwardedAt).toBeGreaterThan(0);
			expect(at).toBeGreaterThanOrEqual(release.state.appendForwardedAt);
			expect(
				await Promise.race([releasing.then(() => "released"), Bun.sleep(4000).then(() => "still waiting")]),
			).toBe("released");
			// Only this call's own stop ends the transaction this soon: the release's bound runs about 1.5 s longer.
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			// After the bounded checks: a store that waits for the close can then finish, and so can the cleanup.
			release.unstall();
		}
		// The store's DELETE then meets the connection the stop closed: that is no lost connection.
		await within(release.answered, 3000, "the late DELETE's answer");
		expect(
			warn.mock.calls.filter(([message, context]) => message === LOST && context?.operation === "release"),
		).toEqual([]);
		await manager.close().catch(() => undefined);
	},
	SLOW,
);

postgresTest(
	"a session close stops its lease DELETE left idle in transaction at the release bound, without waiting for a close that never settles",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		const { manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			const { pid } = await within(release.reached, 4000, "the lease DELETE");
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// Stopped before the DELETE goes on: it can never commit after a later claim of this session.
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			release.unstall();
		}
		await within(release.answered, 3000, "the late DELETE's answer");
		expect(
			warn.mock.calls.filter(([message, context]) => message === LOST && context?.operation === "release"),
		).toEqual([]);
		expect(warn.mock.calls.map(([message]) => message)).toContain(STOPPED);
	},
	SLOW,
);

postgresTest(
	"a stopped lease release sends no COMMIT through a client whose close leaves the connection open, so its DELETE never lands",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		const sessionId = manager.getSessionId();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		let pid = 0;
		try {
			({ pid } = await within(release.reached, 4000, "the lease DELETE"));
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The release has stopped and returned; the connection is still open, and the DELETE goes on now.
			release.proceed();
			await within(release.answered, 3000, "the late DELETE's answer");
			// The DELETE ran on a live transaction, and the store sent no COMMIT after it.
			expect(release.state.pausedOutcome).toBe("landed");
			expect(await openTransactions(db, pid)).toBe(1);
			expect(release.state.lateQueries.filter(query => query === "COMMIT")).toEqual([]);
		} finally {
			release.proceed();
			// The deferred close ends the connection, and the uncommitted DELETE with its transaction.
			release.unstall();
		}
		await until(async () => (await openTransactions(db, pid)) === 0, 3000, {
			what: "the stopped DELETE's transaction to end",
		});
		expect(await db.leases(sessionId)).toHaveLength(1);
	},
	SLOW,
);

postgresTest(
	"a held send that landed an older body than the session's now keeps the hold, and the next send writes the rest",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		const chunks = storage.readChunks!;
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
			// The close holds the transcript: the stall that ended its transactions is over.
			if (target === file && manager.holdsTranscript()) fault.inject("none");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		const writeLines = storage.writeLinesAtomic.bind(storage);
		let changed = false;
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation((target, lines, options) => {
			// The held body is serialized; the header changes before it lands (a sealed session writes nothing for it).
			if (target === file && manager.holdsTranscript() && !changed) {
				changed = true;
				void manager.stopRequestCapture(manager.getSessionId(), "credential-match");
			}
			return writeLines(target, lines, options);
		});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(changed).toBe(true);
			// The body that landed holds FINAL under the old header: the transcript stays held for the rest.
			expect(manager.holdsTranscript()).toBe(true);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
		} finally {
			fault.inject("none");
		}
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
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
		const chunks = storage.readChunks!;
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
			// The close holds the transcript: the stall that ended its transactions is over.
			if (target === file && manager.holdsTranscript()) fault.inject("none");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			await writeLines(target, lines, options);
			// The body has reached the store; an entry changes before the write returns.
			if (target === file && manager.holdsTranscript() && !patch) patch = continueAssistant(manager);
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(patch).toBeDefined();
			await patch;
			expect(manager.holdsTranscript()).toBe(true);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			expect(await storedContinued(db, file)).toBeUndefined();
		} finally {
			fault.inject("none");
		}
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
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
		const chunks = storage.readChunks!;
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
			if (target === file && manager.holdsTranscript()) fault.inject("none");
			yield* chunks(target, fromByte ?? 0, view, maxBytes);
		} as typeof chunks);
		let patch: Promise<void> | undefined;
		const writeLines = storage.writeLinesAtomic.bind(storage);
		const writeText = storage.writeTextAtomic.bind(storage);
		using _write = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
			if (target !== file || !manager.holdsTranscript() || patch) return writeLines(target, lines, options);
			// As a store whose spool cannot be used: it measures one pass, the entries change, it reads them again, and
			// it keeps the bytes it measured.
			const measured = Array.from(lines).join("");
			patch = continueAssistant(manager);
			Array.from(lines);
			await writeText(target, measured, options);
		});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			fault.inject("timeouts");
			manager.appendMessage(assistant(FINAL));
			manager.seal();
			await expect(manager.close()).rejects.toThrow();
			expect(patch).toBeDefined();
			await patch;
			expect(manager.holdsTranscript()).toBe(true);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			expect(await storedContinued(db, file)).toBeUndefined();
		} finally {
			fault.inject("none");
		}
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a write on the same store"));
		await other.close();
		expect({
			held: manager.holdsTranscript(),
			dropped: droppedReasons(warn),
			continued: await storedContinued(db, file),
		}).toEqual({ held: false, dropped: [], continued: true });
	},
	SLOW,
);

postgresTest(
	"a lease release stopped while its COMMIT answer is on the way leaves the connection to its close, out of the pool",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "commit";
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			await within(release.reached, 4000, "the lease release's COMMIT");
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The COMMIT's answer reaches the store after its stop started the connection's close.
			release.proceed();
			await within(release.answered, 3000, "the COMMIT's answer");
			expect(release.state.releasedAfterClose).toBe(false);
		} finally {
			release.proceed();
			release.unstall();
		}
	},
	SLOW,
);

postgresTest(
	"a lease release stopped before it sends its DELETE sends none, through a client whose close leaves the connection open",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "settings";
		release.state.closeLater = true;
		const { manager } = await seededManager(db, release.wrap);
		const sessionId = manager.getSessionId();
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		let pid = 0;
		try {
			({ pid } = await within(release.reached, 4000, "the statement before the lease DELETE"));
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The release has stopped and returned; the connection is still open, and the statement before the
			// DELETE answers now. The store sends nothing after it.
			release.proceed();
			await within(release.answered, 3000, "the answer of the statement before the DELETE");
			expect(release.state.pausedOutcome).toBe("landed");
			expect(release.state.lateQueries).toEqual([]);
		} finally {
			release.proceed();
			release.unstall();
		}
		await until(async () => (await openTransactions(db, pid)) === 0, 3000, {
			what: "the stopped release's transaction to end",
		});
		expect(await db.leases(sessionId)).toHaveLength(1);
	},
	SLOW,
);

postgresTest(
	"a lease release stopped while its ROLLBACK waits neither reports the connection its stop closed nor closes it again",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "rollback";
		const { manager } = await seededManager(db, release.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			await within(release.reached, 4000, "the ROLLBACK after the lease DELETE's statement timeout");
			expect(release.state.deleteFailure).toMatchObject({ errno: "57014" });
			expect(await Promise.race([closing.then(() => "closed"), Bun.sleep(4000).then(() => "still waiting")])).toBe(
				"closed",
			);
			// The stop closed the connection: the ROLLBACK reaches a closed connection now, and fails.
			release.proceed();
			await within(release.answered, 3000, "the ROLLBACK's answer");
			expect(release.state.pausedOutcome).toBe("failed");
		} finally {
			release.proceed();
			release.unstall();
		}
		expect(
			warn.mock.calls.filter(([message, context]) => message === LOST && context?.operation === "release"),
		).toEqual([]);
		expect(release.state.pausedCloses).toBe(1);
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
	"logs the backend and phase when an append COMMIT answer is lost without replaying the append",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = watchWrites(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const before = fault.appendAttempts;
			fault.inject("lost-commit");
			manager.appendMessage(assistant(FINAL));
			await storage.drain(file).catch(() => undefined);
			// A control: the store before the fix also closed a connection that lost a COMMIT answer without
			// running the append again.
			expect(fault.observed).toHaveLength(1);
			expect(fault.appendAttempts - before).toBe(1);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			manager.appendMessage(userTurn(LATER));
			await manager.flush();
			expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
			const lost = warn.mock.calls.filter(([message]) => message === LOST).map(([, context]) => context);
			expect(lost).toContainEqual(
				expect.objectContaining({
					operation: expect.stringMatching(/^append(?:Batch)?$/),
					phase: "commit",
					backendPid: fault.observed[0].pid,
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
				}),
			);
			// The driver's message is left out of the warning.
			for (const context of lost) expect(context).not.toHaveProperty("message");
		} finally {
			await manager.close();
		}
	},
);

postgresTest(
	"logs the COMMIT that ends an append's failed first round trip under its own phase, without the driver's message",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		let failFirstTrip = false;
		const { storage, manager, file } = await seededManager(db, client => ({
			options: client.options,
			unsafe: client.unsafe.bind(client),
			transaction: client.transaction.bind(client),
			async reserve() {
				const connection = await client.reserve!();
				let endsFailedTrip = false;
				return {
					close: () => connection.close(),
					release: () => connection.release(),
					async unsafe(query, values) {
						if (failFirstTrip && query.startsWith(BEGIN_WRITE) && query.includes("omp_read_only_default")) {
							failFirstTrip = false;
							endsFailedTrip = true;
							throw Object.assign(new Error("could not serialize access due to concurrent update"), {
								name: "PostgresError",
								code: "ERR_POSTGRES_SERVER_ERROR",
								errno: "40001",
								severity: "ERROR",
							});
						}
						if (endsFailedTrip && query === "COMMIT") {
							endsFailedTrip = false;
							await connection.close();
							throw Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
						}
						return connection.unsafe(query, values);
					},
				};
			},
		}));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			failFirstTrip = true;
			manager.appendMessage(assistant(FINAL));
			await storage.drain(file);
			expect(failFirstTrip).toBe(false);
			// The first round trip committed nothing, so the append ran once more and landed once.
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
			expect(warn.mock.calls.filter(([message]) => message === LOST).map(([, context]) => context)).toEqual([
				{
					operation: expect.stringMatching(/^append(?:Batch)?$/),
					phase: "cleanup-commit",
					sqlstate: null,
					backendPid: null,
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
				},
			]);
		} finally {
			await manager.close();
		}
	},
);

postgresTest("logs a lease heartbeat's own PostgreSQL 25P03 at debug, not as a warning", async () => {
	await using db = await openLeaseDb("postgres", POSTGRES!);
	let endBeat = false;
	const ended = Promise.withResolvers<number>();
	const { manager } = await seededManager(
		db,
		client => ({
			options: client.options,
			unsafe: client.unsafe.bind(client),
			transaction: client.transaction.bind(client),
			async reserve() {
				const connection = await client.reserve!();
				return {
					close: () => connection.close(),
					release: () => connection.release(),
					async unsafe(query, values) {
						const result = await connection.unsafe(query, values);
						if (endBeat && query === HEARTBEAT_BOUNDS) {
							endBeat = false;
							ended.resolve(await endForIdleness(db, connection));
						}
						return result;
					},
				};
			},
		}),
		{ expiryMs: 600_000, heartbeatMs: 100 },
	);
	using warn = spyOn(logger, "warn").mockImplementation(() => {});
	using debug = spyOn(logger, "debug").mockImplementation(() => {});
	try {
		endBeat = true;
		const pid = await ended.promise;
		// The beat logs its own failure after the runner has logged the lost connection.
		await until(() => debug.mock.calls.some(([message]) => message === "SqlSessionStorage lease heartbeat failed"));
		expect(debug.mock.calls.filter(([message]) => message === LOST).map(([, context]) => context)).toContainEqual(
			expect.objectContaining({ operation: "heartbeat", phase: "work", sqlstate: "25P03", backendPid: pid }),
		);
		expect(warn.mock.calls.filter(([message]) => message === LOST)).toEqual([]);
	} finally {
		await manager.close();
	}
});
