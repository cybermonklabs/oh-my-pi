/**
 * A drain on the session storage thread waits for its own session's writes, not for the store's
 * (`IndexedSessionStorage.drain`).
 *
 * On 2026-12-29 the flushes of thirteen sessions in one pod waited about 96 minutes behind one store-wide wait and
 * were let go together, and no log line named a path, a duration or a session. These rows make that shape on the
 * thread: session A's append is held by a lock another connection takes on A's transcript row (the append waits for
 * the row as the login's default says, which is without end), and session B's flush and close must each finish
 * within the bound, while A's write is still held.
 *
 * The drain rows are PostgreSQL only: the hold and its control read `pg_stat_activity`. The rows of a close beside
 * another session's image insert or lease release run on PostgreSQL and on MySQL or MariaDB, each with its own
 * control of the lock.
 *
 * Not ported from E9: its rows for a session scan's bound, give-up and skip, and for the mark a scan's reported
 * failure carries across the port (the join's `drainSessions` takes no options and reports no failure), and its row
 * for the line a waiting drain logs (the join's thread has no drain-wait notice; Main's decision of 31 Dec drops it).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;

/**
 * The bound a session's close holds its drain to (`SESSION_CLOSE_DRAIN_BOUND_MS`, 30 s): B's flush and close each
 * end inside it.
 */
const BOUND_MS = 30_000;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

function turn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

/** A client of `thread` driven from this thread, as main's own client is (no spool). */
function client(thread: FaultThread, name: string): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	return new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
}

/** How `work` ended within `ms`, and after how long. */
async function within(
	work: Promise<unknown>,
	ms: number,
): Promise<{ outcome: "done" | "timeout" | "failed"; ms: number }> {
	const started = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">(resolve => {
		timer = setTimeout(() => resolve("timeout"), ms);
	});
	try {
		const outcome = await Promise.race([work.then(() => "done" as const), timeout]);
		return { outcome, ms: Math.round(performance.now() - started) };
	} catch {
		return { outcome: "failed", ms: Math.round(performance.now() - started) };
	} finally {
		clearTimeout(timer);
	}
}

/** Lock `file`'s transcript row from a connection of its own, in a transaction held until `release`. */
async function holdRow(dsn: string, file: string): Promise<{ rows: number; release(): Promise<void> }> {
	const locker = new SQL(dsn, { max: 1 });
	cleanups.push(() => locker.end());
	await locker.unsafe("BEGIN");
	const rows = await locker.unsafe("SELECT path FROM omp_session_files WHERE path = $1 FOR UPDATE", [file]);
	let released = false;
	const release = async (): Promise<void> => {
		if (released) return;
		released = true;
		await locker.unsafe("ROLLBACK");
	};
	cleanups.push(release);
	return { rows: rows.length, release };
}

/** Whether a statement on the session tables, from another connection to this database, waits for a lock now. */
async function aSessionWriteWaitsForALock(sql: InstanceType<typeof SQL>): Promise<boolean> {
	const rows = await sql`SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
		AND wait_event_type = 'Lock' AND query LIKE '%omp_session_files%'`;
	return rows.length > 0;
}

async function waitFor(check: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return true;
		await Bun.sleep(50);
	}
	return check();
}

/** What an independent store on its own client reads at `file`: the database's content, not the thread's. */
async function storedText(dsn: string, file: string): Promise<string> {
	const reader = new SQL(dsn, { max: 1 });
	try {
		const store = await SqlSessionStorage.create({ client: reader, claims: false, createTable: false });
		return await store.readText(file);
	} finally {
		await reader.end();
	}
}

/**
 * Session A on `thread` with its first turn stored, then its next write held by a lock on its row, and A's flush
 * of that write waiting (as the flushes of the incident did).
 */
async function heldSessionA(db: { dsn: string; sql: InstanceType<typeof SQL> }, dir: string, thread: FaultThread) {
	const storageA = client(thread, "a");
	const managerA = SessionManager.create(dir, `${dir}/a`, storageA);
	cleanups.push(() => managerA.close().catch(() => undefined));
	managerA.appendMessage(turn("first turn of a"));
	managerA.appendMessage(createAssistantMessage("a reply"));
	await managerA.flush();
	const fileA = managerA.getSessionFile();
	if (!fileA) throw new Error("UNKNOWN: session A has no file after its first flush");
	const hold = await holdRow(db.dsn, fileA);
	if (hold.rows !== 1) throw new Error(`UNKNOWN: the lock took ${hold.rows} rows at ${fileA}, not session A's one`);
	managerA.appendMessage(turn("held turn 0"));
	managerA.appendMessage(createAssistantMessage("held reply"));
	const flushA = within(managerA.flush(), 90_000);
	// The control of the hold: A's write is on the server, waiting for the row's lock.
	const held = await waitFor(() => aSessionWriteWaitsForALock(db.sql), 10_000);
	return { managerA, storageA, fileA, hold, held, flushA };
}

describe.skipIf(!POSTGRES_URL)("a drain on the session storage thread waits for its own session (PostgreSQL)", () => {
	it("a held write of session A holds neither session B's flush nor its close", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		using tmp = TempDir.createSync("@storage-thread-drain-");
		const thread = await startFaultThread(db.dsn);
		cleanups.push(() => thread.terminate());
		const { managerA, fileA, hold, held, flushA } = await heldSessionA(db, tmp.path(), thread);

		const managerB = SessionManager.create(tmp.path(), `${tmp.path()}/b`, client(thread, "b"));
		managerB.appendMessage(turn("b turn 0"));
		managerB.appendMessage(createAssistantMessage("b reply"));
		const flush = await within(managerB.flush(), BOUND_MS);
		const fileB = managerB.getSessionFile();
		const close = await within(managerB.close(), BOUND_MS);
		// B did not finish because A's write got through: it is still held.
		const stillHeld = await aSessionWriteWaitsForALock(db.sql);
		const storedB = fileB ? await storedText(db.dsn, fileB) : "";

		await hold.release();
		const flushedA = await flushA;
		const closeA = await within(managerA.close(), BOUND_MS);
		const storedA = await storedText(db.dsn, fileA);
		console.log(
			`[drain-per-session] B flush ${flush.outcome} ${flush.ms} ms, B close ${close.outcome} ${close.ms} ms, A flush after release ${flushedA.outcome} ${flushedA.ms} ms`,
		);
		expect({
			held,
			flush: flush.outcome,
			close: close.outcome,
			stillHeld,
			storedB: storedB.includes("b turn 0"),
			flushedA: flushedA.outcome,
			closeA: closeA.outcome,
			storedA: storedA.includes("held turn 0"),
		}).toEqual({
			held: true,
			flush: "done",
			close: "done",
			stillHeld: true,
			storedB: true,
			flushedA: "done",
			closeA: "done",
			storedA: true,
		});
	}, 120_000);

	// A cross-model review's probe (JG): session A's image insert waits for a lock another connection holds on the
	// blob table, and text-only session B closes. Before the fix the locked row failed: B's close waited for the
	// store-wide blob land behind A's insert. The unlocked row is the control: nothing waits there.
	for (const locked of [false, true]) {
		it(`closes text-only session B while session A's image insert is ${locked ? "held by a lock" : "not held"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-blob-close-");
			const thread = await startFaultThread(db.dsn);
			cleanups.push(() => thread.terminate());
			const storageA = client(thread, "a");
			const storageB = client(thread, "b");
			const managerA = SessionManager.create(tmp.path(), `${tmp.path()}/a`, storageA);
			const managerB = SessionManager.create(tmp.path(), `${tmp.path()}/b`, storageB);
			cleanups.push(() => managerA.close().catch(() => undefined));
			const locker = new SQL(db.dsn, { max: 1 });
			cleanups.push(() => locker.end());
			const markerA = "SESSION-A-IMAGE-TURN";
			const markerB = "SESSION-B-TEXT-TURN";
			const insertWaits = async (): Promise<boolean> => {
				const waiters = await db.sql`SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
					AND wait_event_type = 'Lock' AND query LIKE '%INSERT%omp_session_files_blobs%'`;
				return waiters.length > 0;
			};
			managerA.appendMessage(turn("first turn of a"));
			managerA.appendMessage(createAssistantMessage("a reply"));
			managerB.appendMessage(turn(markerB));
			managerB.appendMessage(createAssistantMessage("b reply"));
			await Promise.all([managerA.flush(), managerB.flush()]);
			const fileA = managerA.getSessionFile();
			const fileB = managerB.getSessionFile();
			const tier = storageA.blobTier;
			if (!fileA || !fileB || !tier) throw new Error("UNKNOWN: both sessions' files and the blob tier must exist");
			if (locked) {
				await locker.unsafe("BEGIN");
				await locker.unsafe("LOCK TABLE omp_session_files_blobs IN ACCESS EXCLUSIVE MODE");
				cleanups.push(() => locker.unsafe("ROLLBACK").catch(() => undefined));
			}
			const data = Buffer.from(markerA);
			const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
			tier.store(hash, data, "image/png");
			const message = turn(markerA);
			managerA.appendMessage({
				...message,
				content: [...message.content, { type: "image", data: `blob:sha256:${hash}`, mimeType: "image/png" }],
			});
			managerA.appendMessage(createAssistantMessage("a image reply"));
			const flushA = within(managerA.flush(), 20_000);
			// The control: the insert waits for the lock, and only while it is held.
			const insertHeld = locked ? await waitFor(insertWaits, 5_000) : await insertWaits();
			const closing = managerB.close();
			const closed = await within(closing, 2_000);
			const stillHeld = await insertWaits();
			const bStored = (await storedText(db.dsn, fileB)).includes(markerB);
			if (locked) await locker.unsafe("ROLLBACK");
			const closedInTheEnd = await within(closing, 10_000);
			const aStored = (await flushA).outcome === "done" && (await storedText(db.dsn, fileA)).includes(hash);
			console.log(
				`[drain-per-session] blob lock ${locked ? "held" : "not held"}: B's close ${closed.outcome} after ${closed.ms} ms`,
			);
			expect({
				insertHeld,
				closed: closed.outcome,
				stillHeld,
				bStored,
				closedInTheEnd: closedInTheEnd.outcome,
				aStored,
			}).toEqual({
				insertHeld: locked,
				closed: "done",
				stillHeld: locked,
				bStored: true,
				closedInTheEnd: "done",
				aStored: true,
			});
		}, 60_000);
	}
});

/** When the last read of INNODB_TRX ({@link innodbLockWaits}) ended. */
let innodbTrxReadAt = 0;

/**
 * Whether a statement of this database waits for a lock now, by InnoDB's transactions (MySQL and MariaDB). InnoDB
 * answers INFORMATION_SCHEMA.INNODB_TRX from a cache it refills only when nothing read it in the last 100 ms
 * (can_cache_be_updated: MySQL 8.4.13 trx0i_s.cc:681-699, MariaDB 11.4 and 11.8 trx0i_s.cc:958-970), so a read
 * closer than that to the one before sees the same old rows, and a poll 50 ms apart can miss a lock wait for as long
 * as it polls. Each read starts 150 ms after the one before it ended.
 */
async function innodbLockWaits(sql: InstanceType<typeof SQL>, pattern: string): Promise<boolean> {
	const wait = innodbTrxReadAt + 150 - performance.now();
	if (wait > 0) await Bun.sleep(wait);
	try {
		const rows = await sql`SELECT 1 FROM information_schema.INNODB_TRX t
			JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id
			WHERE p.DB = DATABASE() AND t.trx_state = 'LOCK WAIT' AND t.trx_query LIKE ${pattern}`;
		return rows.length > 0;
	} finally {
		innodbTrxReadAt = performance.now();
	}
}

/** The servers the rows below run on, each with its check for a statement of this database that waits for a lock. */
const LOCK_SERVERS = [
	{
		adapter: "postgres" as const,
		url: POSTGRES_URL,
		placeholders: ["$1", "$2", "$3", "$4", "$5"],
		waits: async (sql: InstanceType<typeof SQL>, pattern: string): Promise<boolean> =>
			(
				await sql`SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
					AND wait_event_type = 'Lock' AND query LIKE ${pattern}`
			).length > 0,
	},
	{
		adapter: "mysql" as const,
		url: MYSQL_URL,
		placeholders: ["?", "?", "?", "?", "?"],
		waits: innodbLockWaits,
	},
];

// A cross-model review's probe (KN): session B's last turn names an image of its own while session A's image insert
// waits for a row lock another connection holds (an uncommitted insert of the same key, which only an insert of that
// key waits for). Before the fix B's close waited too: every blob write of the thread's store ran one after another,
// so B's land queued behind A's. A land now waits for the blobs it names alone. The unlocked rows are the control. A
// lock on the whole blob table is not a row here: B's own insert waits for that lock, as any insert must.
for (const server of LOCK_SERVERS) {
	describe.skipIf(!server.url)(
		`a close on the session storage thread and another session's image insert (${server.adapter})`,
		() => {
			for (const bImage of [false, true]) {
				for (const locked of [false, true]) {
					it(`closes session B ${bImage ? "with an image of its own" : "with text only"} in its last turn while session A's image insert is ${locked ? "held by a row lock" : "not held"}`, async () => {
						await using db = await cliDatabase(server.adapter, server.url ?? "");
						using tmp = TempDir.createSync("@storage-thread-blob-close-");
						const thread = await startFaultThread(db.dsn);
						cleanups.push(() => thread.terminate());
						const storageA = client(thread, "a");
						const storageB = client(thread, "b");
						const managerA = SessionManager.create(tmp.path(), `${tmp.path()}/a`, storageA);
						const managerB = SessionManager.create(tmp.path(), `${tmp.path()}/b`, storageB);
						cleanups.push(() => managerA.close().catch(() => undefined));
						const locker = new SQL(db.dsn, { max: 1 });
						cleanups.push(() => locker.end());
						const insertWaits = () => server.waits(db.sql, "%INSERT%omp_session_files_blobs%");
						managerA.appendMessage(turn("first turn of a"));
						managerA.appendMessage(createAssistantMessage("a reply"));
						managerB.appendMessage(turn("first turn of b"));
						managerB.appendMessage(createAssistantMessage("b reply"));
						await Promise.all([managerA.flush(), managerB.flush()]);
						const fileA = managerA.getSessionFile();
						const fileB = managerB.getSessionFile();
						const tierA = storageA.blobTier;
						const tierB = storageB.blobTier;
						if (!fileA || !fileB || !tierA || !tierB) {
							throw new Error("UNKNOWN: both sessions' files and blob tiers must exist");
						}
						const dataA = Buffer.from("SESSION-A-IMAGE-BYTES");
						const hashA = new Bun.CryptoHasher("sha256").update(dataA).digest("hex");
						if (locked) {
							await locker.unsafe("BEGIN");
							await locker.unsafe(
								`INSERT INTO omp_session_files_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (${server.placeholders.join(", ")})`,
								[hashA, dataA, dataA.byteLength, "image/png", Date.now()],
							);
							cleanups.push(() => locker.unsafe("ROLLBACK").catch(() => undefined));
						}
						tierA.store(hashA, dataA, "image/png");
						const messageA = turn("SESSION-A-IMAGE-TURN");
						managerA.appendMessage({
							...messageA,
							content: [
								...messageA.content,
								{ type: "image", data: `blob:sha256:${hashA}`, mimeType: "image/png" },
							],
						});
						managerA.appendMessage(createAssistantMessage("a image reply"));
						const flushA = within(managerA.flush(), 30_000);
						// The control: A's insert waits for the lock, and only while it is held.
						const insertHeld = locked ? await waitFor(insertWaits, 5_000) : await insertWaits();
						// B's last turn comes after A's insert waits, so a write queued behind it would be behind it now.
						const markerB = "SESSION-B-LAST-TURN";
						const dataB = Buffer.from("SESSION-B-IMAGE-BYTES");
						const hashB = new Bun.CryptoHasher("sha256").update(dataB).digest("hex");
						const messageB = turn(markerB);
						if (bImage) {
							tierB.store(hashB, dataB, "image/png");
							managerB.appendMessage({
								...messageB,
								content: [
									...messageB.content,
									{ type: "image", data: `blob:sha256:${hashB}`, mimeType: "image/png" },
								],
							});
						} else {
							managerB.appendMessage(messageB);
						}
						managerB.appendMessage(createAssistantMessage("b last reply"));
						const closing = managerB.close();
						const closed = await within(closing, 2_000);
						const stillHeld = await insertWaits();
						const textB = await storedText(db.dsn, fileB);
						const bStored = textB.includes(markerB) && (!bImage || textB.includes(hashB));
						if (locked) await locker.unsafe("ROLLBACK");
						const closedInTheEnd = await within(closing, 15_000);
						const aStored =
							(await flushA).outcome === "done" && (await storedText(db.dsn, fileA)).includes(hashA);
						console.log(
							`[drain-per-session] ${server.adapter} blob row lock ${locked ? "held" : "not held"}, B ${bImage ? "image" : "text"}: B's close ${closed.outcome} after ${closed.ms} ms`,
						);
						expect({
							insertHeld,
							closed: closed.outcome,
							stillHeld,
							bStored,
							closedInTheEnd: closedInTheEnd.outcome,
							aStored,
						}).toEqual({
							insertHeld: locked,
							closed: "done",
							stillHeld: locked,
							bStored: true,
							closedInTheEnd: "done",
							aStored: true,
						});
					}, 90_000);
				}
			}
		},
	);
}

// A cross-model review's probe (KN): session A's lease release waits for a lock another connection holds on A's
// lease row, and session B, on the same store, closes. Before the fix B's close waited for every claim release in
// flight, A's too. A close now waits for its own session's release alone. The unlocked row is the control.
for (const server of LOCK_SERVERS) {
	describe.skipIf(!server.url)(`a close and another session's lease release (${server.adapter})`, () => {
		for (const locked of [false, true]) {
			it(`closes session B, its lease released, while session A's lease release is ${locked ? "held by a row lock" : "not held"}`, async () => {
				await using db = await openLeaseDb(server.adapter, server.url ?? "");
				using tmp = TempDir.createSync("@storage-close-lease-");
				const store = await db.open({ claims: true, lease: STILL });
				const managerA = SessionManager.create(tmp.path(), tmp.join("a"), store);
				const managerB = SessionManager.create(tmp.path(), tmp.join("b"), store);
				for (const [manager, reply] of [
					[managerA, "SESSION-A-REPLY"],
					[managerB, "SESSION-B-REPLY"],
				] as const) {
					manager.appendMessage(turn("question"));
					manager.appendMessage(createAssistantMessage(reply));
					await manager.flush();
				}
				const leasedBefore = [
					(await db.leases(managerA.getSessionId())).length,
					(await db.leases(managerB.getSessionId())).length,
				];
				const unlock = locked ? await db.lockLeaseRow(managerA.getSessionId()) : async () => undefined;
				// A's close waits for its own release, which waits for the lock up to its 2 s bound
				// (LEASE_RELEASE_BOUND_MS); on MySQL and MariaDB it retries a locking read that does not wait.
				let aClosed = false;
				const closeA = managerA.close().finally(() => {
					aClosed = true;
				});
				let closeB: Promise<void> | undefined;
				try {
					// The control: A's close still waits 300 ms in, and only while the lock is held. A real database
					// lock, which a fake clock cannot hold.
					const aWaits = (await within(closeA, 300)).outcome !== "done";
					closeB = managerB.close();
					// Well inside A's bound: a close that waited for A's release too would still be waiting.
					const closed = await within(closeB, 650);
					const aStillWaits = !aClosed;
					const bReleased = (await db.leases(managerB.getSessionId())).length === 0;
					const bStored = (await db.row(managerB.getSessionFile() as string))?.content.includes("SESSION-B-REPLY");
					console.log(
						`[drain-per-session] ${server.adapter} lease release ${locked ? "held" : "not held"}: B's close ${closed.outcome} after ${closed.ms} ms`,
					);
					expect({ leasedBefore, aWaits, closed: closed.outcome, aStillWaits, bReleased, bStored }).toEqual({
						leasedBefore: [1, 1],
						aWaits: locked,
						closed: "done",
						aStillWaits: locked,
						bReleased: true,
						bStored: true,
					});
				} finally {
					await unlock();
					await Promise.allSettled([closeA, closeB ?? managerB.close()]);
				}
			}, 60_000);
		}
	});
}
