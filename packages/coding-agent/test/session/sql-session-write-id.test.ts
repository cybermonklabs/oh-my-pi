/**
 * PostgreSQL session writes carry a write id, committed with the bytes in one transaction. A write whose COMMIT
 * answer never came back (a lost connection, an idle-in-transaction timeout, a statement timeout or an internal
 * error at its COMMIT) is resent, the same bytes with the same id, and the store answers it: already applied when
 * the row carries the id, applied when the row is at the revision the write expected, a conflict otherwise. No
 * read of the stored bytes decides whose they are. These cases meet real server faults on a real server; their
 * waits are wall-clock bounds, since no fake clock drives PostgreSQL's idle timeout, a statement timeout or a
 * socket's close.
 */
import path from "node:path";
import { SQL } from "bun";
import { expect, spyOn, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistant } from "../helpers/refusing-session-stores";
import { pathUnderRegularFile } from "../helpers/spool-unusable";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
// The cases read the backend of the store's own connection, which a transaction pooler does not keep.
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);
const SEED = "already stored";
const SEED_EDITED = "already STORED";
const FINAL = "terminal reply";
const FINAL_EDITED = "terminal REPLY";
const LATER = "next user turn";
const APPLIED = "SqlSessionStorage found a write already applied";
/**
 * The `ALTER TABLE` statements `docs/session.md` gives for a write id table an earlier build left, read from the
 * document itself: an operator on that very table is who runs them, so what they say is what such a table gets.
 */
async function documentedWriteIdColumns(): Promise<string[]> {
	const doc = path.resolve(import.meta.dir, "..", "..", "..", "..", "docs", "session.md");
	const text = await Bun.file(doc).text();
	const statements = [...text.matchAll(/^ALTER TABLE .*omp_session_files_write_ids[^;]*;/gm)].map(match => match[0]);
	if (statements.length !== 2) throw new Error(`${doc} gives ${statements.length} ALTER statements, not 2`);
	return statements;
}

/** The start of every log line the store writes when it stamps no write id at all. */
const STAMPS_NONE = "SqlSessionStorage stamps no write id";
/** The bound the write id table's migration puts on its own `ACCESS EXCLUSIVE` wait (`sql-session-storage.ts`). */
const WRITE_ID_MIGRATION_LOCK_BOUND_MS = 2000;
const KEPT = "Session write kept to send again: its commit's outcome is unknown";
const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";
const STOPPED = "SqlSessionStorage stopped waiting to release a session lease; it expires on its own";
const RELEASE_BOUND = "SET LOCAL statement_timeout = 2000";
/** For a case that waits out the store's 2.25 s lease release bound, or several server-side faults. */
const SLOW = 60_000;

/** The message texts of the stored transcript at `file`, as the table holds them. */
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

/** The stored lines of `file` that are entry patch records. */
async function patchRecords(db: LeaseDb, file: string): Promise<number> {
	const row = await db.row(file);
	if (!row) throw new Error(`Session was not stored: ${file}`);
	return row.content
		.trimEnd()
		.split("\n")
		.filter(line => {
			const entry = JSON.parse(line);
			return entry.type === "custom" && entry.customType === "entry_patch";
		}).length;
}

/** The `continued` mark the stored assistant line at `file` holds itself (a patch record after it aside). */
async function storedContinued(db: LeaseDb, file: string): Promise<unknown> {
	const row = await db.row(file);
	if (!row) throw new Error(`Session was not stored: ${file}`);
	return row.content
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line))
		.find(entry => entry.type === "message" && entry.message.role === "assistant")?.message.continued;
}

/** The message contents a reopened session loads from `file`. */
async function reopened(db: LeaseDb, file: string): Promise<unknown[]> {
	const storage = await db.open({ lease: STILL });
	const manager = await SessionManager.open(file, undefined, storage, { initialCwd: db.dir.path() });
	try {
		return manager
			.getEntries()
			.filter(entry => entry.type === "message")
			.map(entry => {
				const content = "content" in entry.message ? entry.message.content : entry.message;
				return typeof content === "string" ? content : (content as Array<{ text: string }>)[0].text;
			});
	} finally {
		await manager.close();
	}
}

/** The write id the write id table holds for `file`, `undefined` for none. */
async function writeIdOf(db: LeaseDb, file: string): Promise<unknown> {
	const [row] = await db.sql(`SELECT write_id FROM ${db.table}_write_ids WHERE path = @1`, [file]);
	return row?.write_id;
}

/** The transaction id that last changed `file`'s session row. */
async function rowXmin(db: LeaseDb, file: string): Promise<unknown> {
	const [row] = await db.sql(`SELECT xmin::text AS x FROM ${db.table} WHERE path = @1`, [file]);
	return row?.x;
}

/** The row version (`xmin`) the write id table recorded for `file`'s stamping write, `undefined` for none. */
async function writeVersionOf(db: LeaseDb, file: string): Promise<unknown> {
	const [row] = await db.sql(`SELECT write_version FROM ${db.table}_write_ids WHERE path = @1`, [file]);
	return row?.write_version;
}

/**
 * The `CREATE TABLE` statement `docs/session.md` gives for the write id table, read from the document itself: a
 * deployment whose login may not create the table runs that statement by hand, so what it says is what such a
 * deployment gets.
 */
async function documentedWriteIdTable(): Promise<string> {
	const doc = path.resolve(import.meta.dir, "..", "..", "..", "..", "docs", "session.md");
	const text = await Bun.file(doc).text();
	const start = text.indexOf("CREATE TABLE IF NOT EXISTS public.omp_session_files_write_ids");
	if (start < 0) throw new Error(`${doc} gives no CREATE TABLE statement for the write id table`);
	const end = text.indexOf(";", start);
	if (end < 0) throw new Error(`${doc} leaves the write id table's CREATE TABLE statement unterminated`);
	return text.slice(start, end + 1);
}

/** The `already applied` answers `debug` (a spy on `logger.debug`) saw for `operation`. */
function appliedAnswers(debug: { mock: { calls: unknown[][] } }, operation: string): unknown[] {
	return debug.mock.calls.filter(
		([message, context]) => message === APPLIED && (context as { operation?: string })?.operation === operation,
	);
}

/** Mark the assistant message continued, as a later turn that continues it does: an in-place patch. */
function continueAssistant(manager: SessionManager): Promise<void> {
	const entry = manager.getEntries().find(item => item.type === "message" && item.message.role === "assistant");
	if (!entry) throw new Error("Expected an assistant entry");
	return manager.patchEntries([{ entryId: entry.id, message: { continued: true } }]);
}

/** How many transactions the backend `pid` has open (0 once it ended them or is gone). */
async function openTransactions(db: LeaseDb, pid: number): Promise<number> {
	return (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1 AND xact_start IS NOT NULL", [pid])).length;
}

/**
 * `promise`, or a failure naming `what` once `ms` pass first (a wall-clock bound): a step a case waits for then
 * fails by name, not at the case's timeout.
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

/** Where a store's write transaction meets a fault. */
type Leg = "append" | "append-commit" | "staging" | "swap" | "swap-commit" | "move-commit";

/**
 * A fault at one or more legs of the store's write transactions:
 * - `lost-reply` (a COMMIT leg): the COMMIT lands, and its answer is lost: the connection closes;
 * - `dropped` (a COMMIT leg): the connection closes before the COMMIT is sent, and the server rolls back;
 * - `idle`: the server ends the transaction for idleness before the statement (SQLSTATE 25P03, which it meets);
 * - `57014` / `XX000`: the server raises that SQLSTATE in place of the statement, or, with `landed` (a COMMIT
 *   leg), after the COMMIT landed.
 * It fires `times` times (once by default) and stops once `until` answers true; `during` runs at the leg first.
 */
interface Fault {
	legs: readonly Leg[];
	kind: "lost-reply" | "dropped" | "idle" | "57014" | "XX000";
	landed?: boolean;
	times?: number;
	until?: () => boolean;
	during?: () => void;
}

const CONNECTION_CLOSED = "ERR_POSTGRES_CONNECTION_CLOSED";

/** A server error with `sqlstate`, raised on `connection` (in a transaction it aborts). */
async function raise(connection: SqlSessionStorageTransaction, sqlstate: "57014" | "XX000"): Promise<unknown> {
	try {
		if (sqlstate === "57014") {
			await connection.unsafe("SET LOCAL statement_timeout = '5ms'");
			await connection.unsafe("SELECT pg_catalog.pg_sleep(0.25)");
		} else {
			await connection.unsafe("DO $$BEGIN RAISE EXCEPTION 'injected internal error' USING ERRCODE = 'XX000'; END$$");
		}
	} catch (error) {
		return error;
	}
	throw new Error(`PostgreSQL did not raise ${sqlstate}`);
}

/** Have the server end `connection`'s transaction for idleness, and wait until its backend is gone. */
async function endForIdleness(db: LeaseDb, connection: SqlSessionStorageReservedConnection): Promise<void> {
	await connection.unsafe("SET LOCAL idle_in_transaction_session_timeout = '100ms'");
	const [row] = (await connection.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
	await until(async () => (await db.sql("SELECT pid FROM pg_stat_activity WHERE pid = @1", [row.pid])).length === 0);
}

/** A client wrapper that injects {@link Fault}s, and what they met. */
function faults(db: LeaseDb) {
	let fault: (Fault & { left: number }) | undefined;
	const observed: Array<{ leg: Leg; kind: Fault["kind"]; error: unknown }> = [];
	/** The write id each full write's transaction stamped, in the order they were sent (a resend's included). */
	const fullWriteIds: string[] = [];
	const table = `"public".${db.table}`;
	const lockRow = new RegExp(`^SELECT byte_len FROM ${table.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")} WHERE path = `);
	const armed = (leg: Leg): (Fault & { left: number }) | undefined => {
		if (!fault || !fault.legs.includes(leg)) return undefined;
		if (fault.until?.()) {
			fault = undefined;
			return undefined;
		}
		return fault;
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: client.unsafe.bind(client),
		transaction: client.transaction.bind(client),
		end: () => client.end?.() ?? Promise.resolve(),
		async reserve() {
			const connection = await client.reserve!();
			// The kind of the transaction the connection runs now, from its statements.
			let kind: "append" | "staging" | "swap" | "move" | undefined;
			return {
				close: () => connection.close(),
				release: () => connection.release(),
				async unsafe(query, values) {
					if (query.startsWith("BEGIN")) kind = undefined;
					let leg: Leg | undefined;
					if (query.startsWith("WITH size AS MATERIALIZED")) {
						kind = "append";
						leg = "append";
					} else if (
						query.startsWith(`INSERT INTO ${table}_parts`) &&
						values?.some(value => typeof value === "string" && value.includes("#staging-"))
					) {
						kind = "staging";
						leg = "staging";
					} else if (kind === undefined && lockRow.test(query)) {
						kind = "swap";
						leg = "swap";
					} else if (kind === undefined && query.startsWith(`DELETE FROM ${table}_parts WHERE path =`)) {
						// A full write that checks nothing takes no lock first: its parts replacement names it.
						kind = "swap";
					} else if (query.startsWith(`UPDATE ${table} SET path =`)) {
						kind = "move";
					} else if (kind === "swap" && query.startsWith(`INSERT INTO ${table}_write_ids`)) {
						const id = values?.find(value => typeof value === "string" && /^[0-9a-f]{32}$/.test(value));
						if (typeof id === "string") fullWriteIds.push(id);
					} else if (query === "COMMIT") {
						if (kind === "append") leg = "append-commit";
						else if (kind === "swap") leg = "swap-commit";
						else if (kind === "move") leg = "move-commit";
					}
					const firing = leg ? armed(leg) : undefined;
					if (!leg || !firing) return connection.unsafe(query, values);
					firing.during?.();
					if (--firing.left <= 0) fault = undefined;
					const note = (error: unknown): unknown => {
						observed.push({ leg: leg!, kind: firing.kind, error });
						return error;
					};
					switch (firing.kind) {
						case "lost-reply": {
							await connection.unsafe(query, values);
							await connection.close();
							throw note(Object.assign(new Error("lost the COMMIT answer"), { code: CONNECTION_CLOSED }));
						}
						case "dropped": {
							await connection.close();
							throw note(Object.assign(new Error("closed before the COMMIT"), { code: CONNECTION_CLOSED }));
						}
						case "idle": {
							await endForIdleness(db, connection);
							try {
								return await connection.unsafe(query, values);
							} catch (error) {
								throw note(error);
							}
						}
						default: {
							if (firing.landed) {
								await connection.unsafe(query, values);
								// A real server error of that SQLSTATE, after the COMMIT landed.
								await connection.unsafe("BEGIN");
								const error = await raise(connection, firing.kind);
								await connection.unsafe("ROLLBACK");
								throw note(error);
							}
							throw note(await raise(connection, firing.kind));
						}
					}
				},
			};
		},
	});
	return {
		wrap,
		observed,
		fullWriteIds,
		set(next: Fault | undefined): void {
			fault = next ? { ...next, left: next.times ?? 1 } : undefined;
		},
	};
}

async function seededManager(db: LeaseDb, wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient) {
	const storage = await db.open({ wrap, lease: STILL });
	const manager = SessionManager.create(db.dir.path(), db.dir.join("child"), storage, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn(SEED));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session path");
	return { storage, manager, file };
}

/** A write on the same store, from another session: it lands, and wakes the sessions the store refused. */
async function landAnotherWrite(db: LeaseDb, storage: SqlSessionStorage): Promise<void> {
	const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
	other.appendMessage(assistant("a write on the same store"));
	await other.close();
}

postgresTest(
	"a sealed child's close under repeated PostgreSQL 25P03 keeps its transcript, and the next landed write stores its final reply once",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		fault.set({ legs: ["append-commit", "swap-commit"], kind: "idle", times: Number.POSITIVE_INFINITY });
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		fault.set(undefined);
		// A control: the server ended the close's transactions for idleness, more than once.
		expect(fault.observed.length).toBeGreaterThan(1);
		for (const { error } of fault.observed) expect(error).toMatchObject({ errno: "25P03" });
		expect(manager.holdsTranscript()).toBe(true);
		expect(await messages(db, file)).toEqual([SEED]);

		await landAnotherWrite(db, storage);
		await until(() => !manager.holdsTranscript(), 10_000, { what: "the held transcript's send" });
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await reopened(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"a sealed session's close refused with PostgreSQL 25P03 sends its held transcript once more at once",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		// The stall ends once the close holds the transcript: no other write lands on the store.
		fault.set({
			legs: ["append-commit", "swap-commit"],
			kind: "idle",
			times: Number.POSITIVE_INFINITY,
			until: () => manager.holdsTranscript(),
		});
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await manager.close();
		expect(fault.observed.length).toBeGreaterThan(0);
		for (const { error } of fault.observed) expect(error).toMatchObject({ errno: "25P03" });
		expect(manager.holdsTranscript()).toBe(false);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"an append whose COMMIT answer was withheld is resent and answered already applied; each entry is stored once",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		fault.set({ legs: ["append-commit"], kind: "lost-reply" });
		manager.appendMessage(assistant(FINAL));
		await until(() => fault.observed.length === 1, 10_000, { what: "the withheld COMMIT answer" });
		await manager.flush().catch(() => undefined);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		expect(appliedAnswers(debug, "append")).toHaveLength(1);
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
		await manager.close();
		expect(await reopened(db, file)).toEqual([SEED, FINAL, LATER]);
	},
	SLOW,
);

postgresTest(
	"the resend of an append whose COMMIT landed changes nothing: one row change per write id",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		fault.set({ legs: ["append-commit"], kind: "lost-reply" });
		manager.appendMessage(assistant(FINAL));
		await until(() => warn.mock.calls.some(([message]) => message === KEPT), 10_000, {
			what: "the store to keep the append for its answer",
		});
		const landed = await rowXmin(db, file);
		const id = await writeIdOf(db, file);
		expect(typeof id).toBe("string");
		await storage.resolveWrites!(file);
		expect(appliedAnswers(debug, "append")).toHaveLength(1);
		expect(await rowXmin(db, file)).toBe(landed);
		expect(await writeIdOf(db, file)).toBe(id);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		expect(await writeIdOf(db, file)).not.toBe(id);
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
		await manager.close();
	},
	SLOW,
);

postgresTest(
	"a resend that fails keeps the write for the next one, which is answered already applied",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		fault.set({ legs: ["append-commit"], kind: "lost-reply" });
		manager.appendMessage(assistant(FINAL));
		await until(() => warn.mock.calls.some(([message]) => message === KEPT), 10_000, {
			what: "the store to keep the append for its answer",
		});
		// The first resend meets a server error before its COMMIT: it changes nothing, and the write stays kept.
		fault.set({ legs: ["append"], kind: "XX000" });
		await expect(storage.resolveWrites!(file)).rejects.toMatchObject({ errno: "XX000" });
		expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual([
			"append-commit lost-reply",
			"append XX000",
		]);
		expect(appliedAnswers(debug, "append")).toHaveLength(0);
		await storage.resolveWrites!(file);
		expect(appliedAnswers(debug, "append")).toHaveLength(1);
		manager.appendMessage(userTurn(LATER));
		await manager.flush();
		expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
		await manager.close();
	},
	SLOW,
);

postgresTest(
	"a held transcript's whole publish whose COMMIT answer was withheld is answered already applied, and the hold ends",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		fault.set({ legs: ["append-commit", "swap-commit"], kind: "idle", times: Number.POSITIVE_INFINITY });
		manager.appendMessage(assistant(FINAL));
		manager.seal();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
		fault.set({ legs: ["swap-commit"], kind: "lost-reply" });
		const before = fault.observed.length;
		await landAnotherWrite(db, storage);
		await until(() => !manager.holdsTranscript(), 10_000, { what: "the held transcript's send" });
		expect(fault.observed.slice(before).map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit lost-reply"]);
		expect(appliedAnswers(debug, "writeFullStream")).toHaveLength(1);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		expect(await reopened(db, file)).toEqual([SEED, FINAL]);
	},
	SLOW,
);

postgresTest(
	"a patch made while a whole publish is in flight: the publish's frozen body lands once under its id, the patch under a new one",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		let patched: Promise<void> | undefined;
		const earlier = fault.fullWriteIds.length;
		// The publish's first COMMIT never reaches the server; the patch is made while it is on the wire.
		fault.set({
			legs: ["swap-commit"],
			kind: "dropped",
			during: () => {
				patched = continueAssistant(manager);
			},
		});
		await manager.rewriteEntries();
		expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit dropped"]);
		// The publish's id, as its transactions stamped it: the first send's and the resend's are the same.
		const sent = fault.fullWriteIds.slice(earlier);
		expect(sent).toHaveLength(2);
		expect(new Set(sent).size).toBe(1);
		const bodyId = sent[0];
		// The resend carried the body as it was frozen, before the patch.
		expect(await storedContinued(db, file)).toBeUndefined();
		await patched;
		await manager.flush();
		// The patch went behind the publish: it lands once the publish was answered, as an append with its own id.
		await until(async () => (await writeIdOf(db, file)) !== bodyId, 30_000, { what: "the patch's own write" });
		expect(await storedContinued(db, file)).toBeUndefined();
		expect(await patchRecords(db, file)).toBe(1);
		expect(await messages(db, file)).toEqual([SEED, FINAL]);
		await manager.close();
	},
	SLOW,
);

postgresTest(
	"when the spool cannot be used, the body is kept in memory: it commits once, and a patch made during its publish follows under a new id",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		const scratch = TempDir.createSync("@omp-write-id-spool-");
		const tmpdir = process.env.TMPDIR;
		process.env.TMPDIR = pathUnderRegularFile(scratch);
		try {
			let patched: Promise<void> | undefined;
			const earlier = fault.fullWriteIds.length;
			fault.set({
				legs: ["swap-commit"],
				kind: "dropped",
				during: () => {
					patched = continueAssistant(manager);
				},
			});
			await manager.rewriteEntries();
			expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit dropped"]);
			expect(warn.mock.calls.map(([message]) => message)).toContain(
				"Session rewrites are kept compressed in memory: their spool file cannot be used",
			);
			const sent = fault.fullWriteIds.slice(earlier);
			expect(sent).toHaveLength(2);
			expect(new Set(sent).size).toBe(1);
			const bodyId = sent[0];
			expect(await storedContinued(db, file)).toBeUndefined();
			await patched;
			await manager.flush();
			await until(async () => (await writeIdOf(db, file)) !== bodyId, 30_000, { what: "the patch's own write" });
			expect(await storedContinued(db, file)).toBeUndefined();
			expect(await patchRecords(db, file)).toBe(1);
			expect(await messages(db, file)).toEqual([SEED, FINAL]);
		} finally {
			if (tmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = tmpdir;
			scratch.removeSync();
		}
		await manager.close();
	},
	SLOW,
);

/** Each leg a server error meets, and what the case writes there. */
const ERROR_LEGS: ReadonlyArray<{ leg: Leg; landed?: boolean; write: "append" | "rewrite" }> = [
	{ leg: "append", write: "append" },
	{ leg: "append-commit", write: "append" },
	{ leg: "append-commit", landed: true, write: "append" },
	{ leg: "staging", write: "rewrite" },
	{ leg: "swap", write: "rewrite" },
	{ leg: "swap-commit", write: "rewrite" },
	{ leg: "swap-commit", landed: true, write: "rewrite" },
];

for (const sqlstate of ["57014", "XX000"] as const) {
	for (const { leg, landed, write } of ERROR_LEGS) {
		postgresTest(
			`PostgreSQL ${sqlstate} at the ${leg}${landed ? " after it landed" : ""} of ${write === "append" ? "an append" : "a whole rewrite"} loses nothing and stores nothing twice`,
			async () => {
				await using db = await openLeaseDb("postgres", POSTGRES!);
				const fault = faults(db);
				const { manager, file } = await seededManager(db, fault.wrap);
				using debug = spyOn(logger, "debug").mockImplementation(() => {});
				using warn = spyOn(logger, "warn").mockImplementation(() => {});
				using _error = spyOn(logger, "error").mockImplementation(() => {});
				if (write === "rewrite") {
					manager.appendMessage(assistant(FINAL));
					await manager.flush();
				}
				fault.set({ legs: [leg], kind: sqlstate, landed });
				if (write === "append") manager.appendMessage(assistant(FINAL));
				else await manager.rewriteEntries().catch(() => undefined);
				await until(() => fault.observed.length === 1, 10_000, { what: `the injected ${sqlstate}` });
				expect(fault.observed[0]?.error).toMatchObject({ errno: sqlstate });
				await manager.flush().catch(() => undefined);
				manager.appendMessage(userTurn(LATER));
				await manager.flush().catch(() => undefined);
				await manager.close();
				expect(await messages(db, file)).toEqual([SEED, FINAL, LATER]);
				expect(await reopened(db, file)).toEqual([SEED, FINAL, LATER]);
				// At a COMMIT the outcome is unknown: the store kept the write and resent it with its id, and a COMMIT
				// that landed was answered already applied. Before it, the failure is definite: nothing is kept.
				const commit = leg === "append-commit" || leg === "swap-commit";
				expect(warn.mock.calls.some(([message]) => message === KEPT)).toBe(commit);
				expect(appliedAnswers(debug, write === "append" ? "append" : "writeFullStream").length > 0).toBe(
					landed === true,
				);
			},
			SLOW,
		);
	}
}

/** Ways another writer edits the stored transcript to bytes of the same length. */
const FOREIGN_EDITS: ReadonlyArray<{ name: string; refresh: boolean; legacy: boolean }> = [
	{ name: "a store that stamps writes", refresh: false, legacy: false },
	{ name: "a store that stamps writes, seen by a listing refresh", refresh: true, legacy: false },
	{ name: "an older build that stamps nothing", refresh: false, legacy: true },
	{ name: "an older build that stamps nothing, seen by a listing refresh", refresh: true, legacy: true },
];

for (const { name, refresh, legacy } of FOREIGN_EDITS) {
	postgresTest(
		`an equal-length edit by ${name} is kept: the next whole write conflicts and moves the session to a sibling`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = faults(db);
			const { storage, manager, file } = await seededManager(db, fault.wrap);
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			manager.appendMessage(assistant(FINAL));
			await manager.flush();
			const stored = await db.row(file);
			if (!stored) throw new Error("Expected the stored transcript");
			const edited = stored.content.replace(FINAL, FINAL_EDITED);
			expect(Buffer.byteLength(edited)).toBe(stored.byteLen);
			if (legacy) {
				// As an older build writes: the bytes and the row's time change, and no write id.
				await db.sql(`UPDATE ${db.table}_parts SET content = replace(content, @1, @2) WHERE path = @3`, [
					FINAL,
					FINAL_EDITED,
					file,
				]);
				await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 7 WHERE path = @1`, [file]);
			} else {
				const foreign = await db.open({ claims: false });
				await foreign.writeText(file, edited);
			}
			expect((await db.row(file))?.content).toBe(edited);
			if (refresh) await storage.refresh?.();
			await manager.rewriteEntries();
			await manager.flush().catch(() => undefined);
			// The other writer's bytes are kept exactly; this session went on in a sibling.
			expect((await db.row(file))?.content).toBe(edited);
			const sibling = manager.getSessionFile();
			expect(sibling).not.toBe(file);
			expect(await messages(db, sibling!)).toEqual([SEED, FINAL]);
			await manager.close();
		},
		SLOW,
	);
}

/**
 * A listing refresh that finds a row exactly as this storage's own stamped write left it keeps the write id of
 * that revision. Dropping it let a later refresh read another writer's row as this storage's own, and the
 * session's next whole write then restored its own bytes over an equal-length edit.
 */
postgresTest(
	"a refresh that finds the row unchanged keeps the session's revision: an equal-length edit after it is still kept",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		// The refresh that reads the row exactly as this session's write left it.
		await storage.refresh?.();
		const stored = await db.row(file);
		if (!stored) throw new Error("Expected the stored transcript");
		const edited = stored.content.replace(FINAL, FINAL_EDITED);
		expect(Buffer.byteLength(edited)).toBe(stored.byteLen);
		const foreign = await db.open({ claims: false });
		await foreign.writeText(file, edited);
		await storage.refresh?.();
		await manager.rewriteEntries();
		await manager.flush().catch(() => undefined);
		// The other writer's bytes are kept exactly; this session went on in a sibling.
		expect((await db.row(file))?.content).toBe(edited);
		const sibling = manager.getSessionFile();
		expect(sibling).not.toBe(file);
		expect(await messages(db, sibling!)).toEqual([SEED, FINAL]);
		await manager.close();
	},
	SLOW,
);

/**
 * The revision a session accepts is established by its own first write, not by the first row it happens to read
 * afterwards: a manager whose only write so far created the row adopted another writer's edit unread, because
 * its first acceptance check took whatever revision the store held then.
 */
postgresTest(
	"an equal-length edit made before this session's first acceptance check is kept, not adopted unread",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const stored = await db.row(file);
		if (!stored) throw new Error("Expected the stored transcript");
		const edited = stored.content.replace(SEED, SEED_EDITED);
		expect(Buffer.byteLength(edited)).toBe(stored.byteLen);
		const foreign = await db.open({ claims: false });
		await foreign.writeText(file, edited);
		await storage.refresh?.();
		await manager.rewriteEntries();
		await manager.flush().catch(() => undefined);
		expect((await db.row(file))?.content).toBe(edited);
		const sibling = manager.getSessionFile();
		expect(sibling).not.toBe(file);
		expect(await messages(db, sibling!)).toEqual([SEED]);
		await manager.close();
	},
	SLOW,
);

/**
 * A write that checks nothing on its first send still names the revision it was written from, and its resend is
 * held to it: the first send's bytes are the ones the caller wrote over that revision, and a row another writer
 * has moved since is not theirs to replace.
 */
postgresTest(
	"a plain write whose COMMIT never reached the server does not overwrite the write that landed while it was kept",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const storage = await db.open({ wrap: fault.wrap, lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("plain.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		fault.set({ legs: ["swap-commit"], kind: "dropped" });
		await expect(storage.writeText(file, `${FINAL}\n`)).rejects.toThrow();
		expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit dropped"]);
		// Nothing of that write is stored, and another writer's bytes land while it waits for the store's answer.
		expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		const other = await db.open({ claims: false });
		await other.writeText(file, `${LATER}\n`);
		// The resend finds the revision it was written from gone: it is refused, and the other writer's bytes stay.
		await expect(storage.resolveWrites!(file)).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * What makes a revision one revision: not its length, its time and its write id, each of which another writer can
 * leave exactly as this storage's own write left it, but the row version the database itself gives every write
 * (PostgreSQL's `xmin`). These cases put a different body at the same length, in the same millisecond, under the
 * same write id, and the resend must still find that the row is not the one it was written from. Each runs with
 * its clock-apart control, where the time alone already parts the two revisions.
 */
for (const { name, sameMs, stampsId } of [
	{ name: "an older build that stamps nothing, in the same millisecond", sameMs: true, stampsId: false },
	{ name: "an older build that stamps nothing, a millisecond later", sameMs: false, stampsId: false },
	{ name: "a store that stamps writes, in the same millisecond", sameMs: true, stampsId: true },
	{ name: "a store that stamps writes, a millisecond later", sameMs: false, stampsId: true },
] as const) {
	postgresTest(
		`a resend does not replace the equal-length bytes of ${name}`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = faults(db);
			const storage = await db.open({ wrap: fault.wrap, lease: STILL });
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const file = db.dir.join("collide.jsonl");
			await storage.writeText(file, "seeded\n");
			const base = await db.sql(`SELECT mtime_ms, byte_len FROM ${db.table} WHERE path = @1`, [file]);
			const mtime = Number(base[0].mtime_ms);
			const seededId = await writeIdOf(db, file);
			// This storage's write never reaches the server: it waits for the store's answer with its bytes.
			fault.set({ legs: ["swap-commit"], kind: "dropped" });
			await expect(storage.writeText(file, "queued\n")).rejects.toThrow();
			expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit dropped"]);
			// Another writer leaves a different body of the same length. An older build writes the bytes and the
			// row's time and leaves the write id as it found it; a newer one stamps its own.
			const at = sameMs ? mtime : mtime + 1;
			await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2`, ["edited\n", file]);
			await db.sql(`UPDATE ${db.table} SET mtime_ms = @1, byte_len = @2 WHERE path = @3`, [
				at,
				Number(base[0].byte_len),
				file,
			]);
			if (stampsId) {
				await db.sql(`UPDATE ${db.table}_write_ids SET write_id = @1 WHERE path = @2`, [
					"ffffffffffffffffffffffffffffffff",
					file,
				]);
			}
			const held = await db.row(file);
			expect(held?.content).toBe("edited\n");
			expect(held?.byteLen).toBe(Buffer.byteLength("queued\n"));
			expect(await writeIdOf(db, file)).toBe(stampsId ? "ffffffffffffffffffffffffffffffff" : seededId);
			// The resend is refused, and the other writer's bytes stay exactly as they are.
			await expect(storage.resolveWrites!(file)).rejects.toThrow();
			expect((await db.row(file))?.content).toBe("edited\n");
		},
		SLOW,
	);
}

/**
 * An APPEND is held to the revision it was written from, the row version included. The length, the millisecond
 * and the write id are each a writer's to leave exactly as this store's own append left them — a writer whose
 * login can write the transcript but cannot reach the write id table leaves all three — so without the version
 * the append went on top of that writer's committed bytes. Each case runs beside its control, where nothing else
 * wrote and the append lands.
 */
for (const foreign of [true, false] as const) {
	postgresTest(
		foreign
			? "an append over this store's own revision is refused when another writer left equal-length bytes in the same millisecond under the same id"
			: "an append over this store's own revision lands when nothing else wrote",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const storage = await db.open({ lease: STILL });
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const file = db.dir.join("append-revision.jsonl");
			const first = "0123456789abcdef0123456789abcd01";
			await storage.writeText(file, "");
			const writer = storage.openWriter(file);
			await writer.append(`${FINAL}\n`, first);
			expect(await writeIdOf(db, file)).toBe(first);
			const left = await rowXmin(db, file);
			expect(await writeVersionOf(db, file)).toBe(left);
			if (foreign) {
				// A different body of the same length, in the same millisecond: the row keeps this store's write id
				// and recorded version, which that login cannot reach, and only the row's own version moves.
				await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2`, [`${LATER}\n`, file]);
				await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE path = @1`, [file]);
				expect((await db.row(file))?.content).toBe(`${LATER}\n`);
				expect(await writeIdOf(db, file)).toBe(first);
				expect(await rowXmin(db, file)).not.toBe(left);
			}
			const next = writer.append(`${SEED}\n`, "0123456789abcdef0123456789abcd02");
			if (foreign) await expect(next).rejects.toThrow();
			else await next;
			await writer.close().catch(() => undefined);
			// The other writer's bytes are kept exactly; with no other writer the append is there.
			expect((await db.row(file))?.content).toBe(foreign ? `${LATER}\n` : `${FINAL}\n${SEED}\n`);
		},
		SLOW,
	);
}

/**
 * The same through the product: a real `SessionManager` whose turn goes to the store as an append. Its second
 * turn must not land on top of another writer's equal-length, same-millisecond bytes; the session goes on in a
 * sibling instead, as it does for every other revision the store refuses.
 */
postgresTest(
	"a session's next turn does not append over another writer's equal-length bytes left in the same millisecond",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		const stored = await db.row(file);
		if (!stored) throw new Error("Expected the stored transcript");
		const edited = stored.content.replace(FINAL, FINAL_EDITED);
		expect(Buffer.byteLength(edited)).toBe(stored.byteLen);
		// As a writer that cannot reach the write id table does: the bytes change, the length, the millisecond and
		// the write id stay, and the row's own version moves.
		await db.sql(`UPDATE ${db.table}_parts SET content = replace(content, @1, @2) WHERE path = @3`, [
			FINAL,
			FINAL_EDITED,
			file,
		]);
		await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE path = @1`, [file]);
		expect((await db.row(file))?.content).toBe(edited);
		manager.appendMessage(userTurn(LATER));
		await manager.flush().catch(() => undefined);
		// The other writer's bytes are kept exactly; this session went on in a sibling.
		expect((await db.row(file))?.content).toBe(edited);
		const sibling = manager.getSessionFile();
		expect(sibling).not.toBe(file);
		expect((await messages(db, sibling!)).slice(0, 2)).toEqual([SEED, FINAL]);
		await manager.close();
	},
	SLOW,
);

/**
 * A resend is answered "already applied" for the row ITS OWN write left. A write that landed and lost its COMMIT
 * answer leaves its id, its digest, its length and its millisecond on the row; a writer that cannot reach the
 * write id table then commits another body of the same length in the same millisecond, and every one of those
 * four is still the resend's. Only the version the write recorded with its id parts them. Answering the resend
 * there also made the next checked write adopt the other writer's row as its own base, which put the resend's
 * bytes back over it.
 */
for (const write of ["full write", "append"] as const) {
	postgresTest(
		`a resend of a ${write} whose answer was lost is refused when another writer left equal-length bytes in the same millisecond`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = faults(db);
			const storage = await db.open({ lease: STILL, wrap: fault.wrap });
			using debug = spyOn(logger, "debug").mockImplementation(() => {});
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const file = db.dir.join("resend-revision.jsonl");
			const seeded = `${SEED}\n`;
			await storage.writeText(file, seeded);
			const before = (await db.row(file))?.byteLen;
			// This store's write lands; its COMMIT answer never comes back, so the write is kept to send again.
			const leg = write === "append" ? "append-commit" : "swap-commit";
			fault.set({ legs: [leg], kind: "lost-reply" });
			if (write === "append") {
				const writer = storage.openWriter(file);
				await expect(writer.append(`${FINAL}\n`, "0123456789abcdef0123456789abcd03")).rejects.toThrow();
				await writer.close().catch(() => undefined);
			} else {
				await expect(storage.writeTextAtomic(file, `${FINAL}\n`, { expectedSize: before })).rejects.toThrow();
			}
			expect(fault.observed.map(({ leg: met, kind }) => `${met} ${kind}`)).toEqual([`${leg} lost-reply`]);
			const landed = write === "append" ? `${SEED}\n${FINAL}\n` : `${FINAL}\n`;
			expect((await db.row(file))?.content).toBe(landed);
			const id = await writeIdOf(db, file);
			const version = await rowXmin(db, file);
			expect(await writeVersionOf(db, file)).toBe(version);
			// Another writer's body of the same length, in the same millisecond, under this write's own id and
			// digest: its login cannot reach the write id table, so only the row's own version moves.
			const other = landed.replace(FINAL, FINAL_EDITED);
			expect(Buffer.byteLength(other)).toBe(Buffer.byteLength(landed));
			await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
			await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [other, file]);
			expect((await db.row(file))?.content).toBe(other);
			expect(await writeIdOf(db, file)).toBe(id);
			expect(await writeVersionOf(db, file)).toBe(version);
			expect(await rowXmin(db, file)).not.toBe(version);
			// The resend is a conflict, not an answer for a row the store no longer holds.
			await expect(storage.resolveWrites!(file)).rejects.toThrow();
			expect(appliedAnswers(debug, write === "append" ? "append" : "writeFullStream")).toEqual([]);
			expect((await db.row(file))?.content).toBe(other);
			// And the checked write after it is held to the other writer's row, not to the resend's answer.
			await expect(
				storage.writeTextAtomic(file, seeded, { expectedSize: Buffer.byteLength(other) }),
			).rejects.toThrow();
			expect((await db.row(file))?.content).toBe(other);
		},
		SLOW,
	);
}

/**
 * A move carries a session's bytes to another path under this store's write id, so it is held to the revision it
 * was made over by the same rule: another writer's equal-length, same-millisecond body, left under the id this
 * store's own write put there, is not this session's to move.
 */
postgresTest(
	"a move of a row another writer left equal-length bytes on, in the same millisecond, is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("moved-revision.jsonl");
		const target = db.dir.join("moved-target.jsonl");
		await storage.writeText(file, `${FINAL}\n`);
		const id = await writeIdOf(db, file);
		const left = await rowXmin(db, file);
		// Another writer's body of the same length, in the same millisecond, with the write id left as it found it.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		expect(await writeIdOf(db, file)).toBe(id);
		expect(await rowXmin(db, file)).not.toBe(left);
		await expect(storage.rename(file, target)).rejects.toThrow();
		// Nothing moved: the other writer's bytes are still where they were, and the destination has no row.
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
		expect(await db.row(target)).toBeUndefined();
	},
	SLOW,
);

/**
 * A move's REPLAY is answered by the destination's write id, which no writer that cannot reach the write id
 * table puts there: the move landed, and a committed move must not be reported as failed. What the id does not
 * say is that the destination still holds the bytes the move put there, and the row's version does not say it
 * either — it moves for another writer's body and for a bare touch alike. So the destination is recorded at the
 * version the move COMMITTED, and the write that would go over whatever is there now is the one refused. This
 * case drives the touch, which needs no other writer at all: an operator's no-op `UPDATE`, or a column type
 * change that rewrites the table. The case where the bytes really did change is the `edited: true` row below,
 * which is the same code path — nothing here can tell the two apart, by this member's own thesis.
 * `docs/session.md` states the behaviour under "Maintenance on the session table".
 */
postgresTest(
	"a move replay is answered after an operator's no-op UPDATE moved the destination's version, and the write after it is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const storage = await db.open({ lease: STILL, wrap: fault.wrap });
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const src = db.dir.join("move-touch-src.jsonl");
		const dst = db.dir.join("move-touch-dst.jsonl");
		await storage.writeText(src, `${FINAL}\n`);
		fault.set({ legs: ["move-commit"], kind: "lost-reply" });
		await expect(storage.rename(src, dst)).rejects.toThrow();
		expect((await db.row(dst))?.content).toBe(`${FINAL}\n`);
		const landed = await rowXmin(db, dst);
		// Another client touches the row and changes nothing the store checks but its version.
		await db.sql(`UPDATE ${db.table} SET title = title WHERE path = @1`, [dst]);
		expect(await rowXmin(db, dst)).not.toBe(landed);
		expect(await writeVersionOf(db, dst)).toBe(landed);
		expect((await db.row(dst))?.content).toBe(`${FINAL}\n`);
		// The move landed, so it is answered: a committed move is never reported as failed here.
		await storage.resolveWrites!(dst);
		expect(appliedAnswers(debug, "move")).toHaveLength(1);
		// The store cannot tell that touch from another writer's body, so the write after it is refused.
		await expect(
			storage.writeTextAtomic(dst, `${SEED}\n`, { expectedSize: Buffer.byteLength(`${FINAL}\n`) }),
		).rejects.toThrow();
		expect((await db.row(dst))?.content).toBe(`${FINAL}\n`);
		// A direct client gets out of it by reading again: the refresh marks the entry foreign, and a foreign
		// revision carries no write id of this store's, so the write after it is held to what the read gave and
		// lands. `SessionManager` never takes this path for this error (see the fork case below).
		await storage.refresh?.();
		await storage.writeTextAtomic(dst, `${SEED}\n`, { expectedSize: Buffer.byteLength(`${FINAL}\n`) });
		expect((await db.row(dst))?.content).toBe(`${SEED}\n`);
	},
	SLOW,
);

/**
 * The deployment this change exists for already HAS a write id table: an earlier build of this change made it,
 * or its operator ran an earlier form of the statement by hand. `CREATE TABLE IF NOT EXISTS` does nothing for
 * such a table, and a store that finds it short of a column it declares stamps nothing at all — the remedy would
 * miss the deployment that motivated it. Start-up adds the missing columns, as it does for the session table's
 * own later columns. Each case starts from a table of this change's earlier shapes.
 */
for (const earlier of [
	"path TEXT PRIMARY KEY, write_id TEXT NOT NULL",
	"path TEXT PRIMARY KEY, write_id TEXT NOT NULL, write_digest TEXT",
] as const) {
	postgresTest(
		`a write id table of (${earlier.replace(/ TEXT[^,]*/g, "")}) is given the columns it lacks, and the store stamps writes on it`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			await db.sql(`CREATE TABLE public.${db.table}_write_ids (${earlier})`);
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(true);
			expect(warn.mock.calls.filter(([message]) => String(message).startsWith(STAMPS_NONE))).toEqual([]);
			const file = db.dir.join("migrated.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect(await writeIdOf(db, file)).toMatch(/^[0-9a-f]{32}$/);
			expect(await writeVersionOf(db, file)).toBe(await rowXmin(db, file));
		},
		SLOW,
	);
}

/**
 * The write id table is the one OPTIONAL thing start-up makes, so nothing its migration meets may fail the open:
 * a store that cannot add the columns must run without write ids, never without a session store. These cases
 * drive the two shapes that are not a privilege refusal — a server error raised by an event trigger, and a
 * relation of that name which is no ordinary table — and each asserts the open SURVIVES and the session is
 * stored. Before this, the migration's error went out to the start-up transaction and rolled back the session,
 * parts, blob, reference and lease tables with it.
 */
postgresTest(
	"an event trigger that refuses the write id table's ALTER leaves the store open, without write ids",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const guard = `${db.table}_guard`;
		await db.sql(`CREATE TABLE public.${db.table}_write_ids (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		await db.sql(
			`CREATE FUNCTION public.${guard}() RETURNS event_trigger LANGUAGE plpgsql AS ` +
				"$$ BEGIN RAISE EXCEPTION 'this database refuses ALTER TABLE'; END $$",
		);
		await db.sql(
			`CREATE EVENT TRIGGER ${guard} ON ddl_command_start WHEN TAG IN ('ALTER TABLE') ` +
				`EXECUTE FUNCTION public.${guard}()`,
		);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			// The open stands: the session is stored, and only the write ids are gone.
			expect(storage.stampsWrites?.()).toBe(false);
			const file = db.dir.join("guarded.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`DROP EVENT TRIGGER IF EXISTS ${guard}`);
			await db.sql(`DROP FUNCTION IF EXISTS public.${guard}()`);
		}
	},
	SLOW,
);

postgresTest(
	"a relation of the write id table's name that is no ordinary table is left alone, and the store opens without write ids",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		// A view of that name: `ALTER TABLE … ADD COLUMN` on it is `42809`, which must not reach the open.
		await db.sql(`CREATE VIEW public.${db.table}_write_ids AS SELECT 'x'::text AS path, 'y'::text AS write_id`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(false);
			const file = db.dir.join("viewed.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`DROP VIEW IF EXISTS public.${db.table}_write_ids`);
		}
	},
	SLOW,
);

/**
 * What the relation IS can change after the plan is made and before the `ALTER TABLE` runs: another connection
 * can make it a child of some other table. The look happens under the relation's own ACCESS EXCLUSIVE lock, the
 * one the `ALTER` itself takes, so nothing can slip between them. The store is stopped here at the statement
 * that sets the lock bound, which is before the lock and the look and after the plan the start-up transaction
 * was entered with.
 */
postgresTest(
	"a write id table made a child of another table before the ALTER is left alone",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const writeIds = `public.${db.table}_write_ids`;
		const base = `public.${db.table}_base`;
		await db.sql(`CREATE TABLE ${base} (path TEXT NOT NULL, write_id TEXT NOT NULL)`);
		await db.sql(`CREATE TABLE ${writeIds} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const atBound = Promise.withResolvers<void>();
		const goOn = Promise.withResolvers<void>();
		let stopped = false;
		const holdBeforeAlter = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await client.reserve!();
				return {
					close: () => connection.close(),
					release: () => connection.release(),
					async unsafe(query, values) {
						if (!stopped && query.startsWith("SET LOCAL lock_timeout = ")) {
							stopped = true;
							atBound.resolve();
							await goOn.promise;
						}
						return connection.unsafe(query, values);
					},
				};
			},
		});
		try {
			const held = db.open({ lease: STILL, wrap: holdBeforeAlter });
			await within(atBound.promise, 20_000, "the store to reach its migration's lock bound");
			await db.sql(`ALTER TABLE ${writeIds} INHERIT ${base}`);
			goOn.resolve();
			const storage = await held;
			expect(storage.stampsWrites?.()).toBe(false);
			// The relation it looked at is not the one it planned for, so it added nothing to it.
			const columns = await db.sql(
				"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
					"ORDER BY a.attnum",
				[writeIds],
			);
			expect(columns.map(row => String(row.column))).toEqual(["path", "write_id"]);
			const file = db.dir.join("attached.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`ALTER TABLE IF EXISTS ${writeIds} NO INHERIT ${base}`).catch(() => undefined);
			await db.sql(`DROP TABLE IF EXISTS ${base} CASCADE`);
		}
	},
	SLOW,
);

/**
 * The statements `docs/session.md` gives an operator are run by an operator whose table is the legacy one this
 * change is about — which is the table most likely to have a child. Run as the document gives them, against a
 * parent with a child, they must leave that child alone. `ALTER TABLE` without `ONLY` adds the column to every
 * child as well; with `ONLY` PostgreSQL refuses the statement on a parent (`42P16`, "column must be added to
 * child tables too"), which tells the operator rather than changing a table they did not name.
 */
postgresTest(
	"the ALTER statements in docs/session.md are refused on a table with children, and change neither it nor them",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const parent = `public.${db.table}_write_ids`;
		const child = `${parent}_child`;
		await db.sql(`CREATE TABLE ${parent} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		await db.sql(`CREATE TABLE ${child} (note TEXT) INHERITS (${parent})`);
		try {
			for (const statement of await documentedWriteIdColumns()) {
				await expect(db.sql(statement.replaceAll("public.omp_session_files_write_ids", parent))).rejects.toThrow(
					/column must be added to child tables too/,
				);
			}
			const columns = await db.sql(
				"SELECT c.relname::text AS relation, a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid WHERE a.attnum > 0 AND NOT a.attisdropped " +
					"AND c.oid IN (pg_catalog.to_regclass(@1), pg_catalog.to_regclass(@2)) ORDER BY c.relname, a.attnum",
				[parent, child],
			);
			expect(columns.map(row => `${String(row.relation)}.${String(row.column)}`)).toEqual([
				`${db.table}_write_ids.path`,
				`${db.table}_write_ids.write_id`,
				`${db.table}_write_ids_child.path`,
				`${db.table}_write_ids_child.write_id`,
				`${db.table}_write_ids_child.note`,
			]);
		} finally {
			await db.sql(`DROP TABLE IF EXISTS ${parent} CASCADE`);
		}
	},
	SLOW,
);

/**
 * A store whose plan was made before another store migrated the table has nothing left to run, and must not ask
 * for the table's `ACCESS EXCLUSIVE` lock to find that out: a reader holding `ACCESS SHARE` would make it wait
 * out its whole bound and hold every later reader behind its queued request, all for a migration it then does
 * not issue. It looks first, and takes the lock only with something to run.
 */
postgresTest(
	"a store whose migration was already done opens behind a reader's lock, and stamps",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const writeIds = `public.${db.table}_write_ids`;
		await db.sql(`CREATE TABLE ${writeIds} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const atLock = Promise.withResolvers<void>();
		const goOn = Promise.withResolvers<void>();
		let stopped = false;
		const holdAtLock = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await client.reserve!();
				return {
					close: () => connection.close(),
					release: () => connection.release(),
					async unsafe(query, values) {
						if (!stopped && query.startsWith("SELECT pg_advisory_xact_lock(")) {
							stopped = true;
							atLock.resolve();
							await goOn.promise;
						}
						return connection.unsafe(query, values);
					},
				};
			},
		});
		const held = db.open({ lease: STILL, wrap: holdAtLock });
		await within(atLock.promise, 20_000, "the store to reach the start-up lock");
		// Another store migrates the table while the first waits with its stale plan.
		expect((await db.open({ lease: STILL })).stampsWrites?.()).toBe(true);
		// A reader takes ACCESS SHARE and keeps it: an ACCESS EXCLUSIVE request would wait out its whole bound.
		const reader = new SQL(POSTGRES!);
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holdingRead = reader.transaction(async transaction => {
			await transaction.unsafe(`LOCK TABLE ${writeIds} IN ACCESS SHARE MODE`);
			reading.resolve();
			await release.promise;
		});
		try {
			await within(reading.promise, 20_000, "the reader to take its lock");
			const at = performance.now();
			goOn.resolve();
			// It finds nothing to run, so it never asks for the lock the reader holds: asking would wait out the
			// whole 2 s bound of the migration's `lock_timeout` and queue every later reader behind the request.
			const first = await within(held, 20_000, "the store to open behind the reader's lock");
			expect(performance.now() - at).toBeLessThan(WRITE_ID_MIGRATION_LOCK_BOUND_MS * 0.75);
			expect(first.stampsWrites?.()).toBe(true);
			const file = db.dir.join("stale.jsonl");
			await first.writeText(file, `${SEED}\n`);
			expect(await writeIdOf(db, file)).toMatch(/^[0-9a-f]{32}$/);
		} finally {
			release.resolve();
			await holdingRead.catch(() => undefined);
			await reader.end().catch(() => undefined);
		}
	},
	SLOW,
);

/**
 * The relation the catalogue guard alone stops. Measured on 16.16 and 18.7, with the statement this store ships:
 * a partitioned parent and a legacy inheritance parent refuse `ALTER TABLE ONLY … ADD COLUMN` with `42P16`, a
 * partition child and a view refuse it with `42809` — but a LEGACY INHERITANCE CHILD takes it and gains the
 * column. `ONLY` does not stop that one and the savepoint never sees an error to catch; only `inherits` does.
 */
postgresTest(
	"a write id table that is a legacy inheritance child keeps its columns, and the store opens without write ids",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const base = `public.${db.table}_base`;
		const writeIds = `public.${db.table}_write_ids`;
		// Exactly the columns the store declares, so nothing but `inherits` stands between this relation and the
		// `ALTER`: an extra column of its own would be refused by the shape check before the guard was reached.
		await db.sql(`CREATE TABLE ${base} (path TEXT NOT NULL, write_id TEXT NOT NULL)`);
		await db.sql(`CREATE TABLE ${writeIds} () INHERITS (${base})`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(false);
			const columns = await db.sql(
				"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
					"ORDER BY a.attnum",
				[writeIds],
			);
			expect(columns.map(row => String(row.column))).toEqual(["path", "write_id"]);
			const file = db.dir.join("child.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`DROP TABLE IF EXISTS ${writeIds}`);
			await db.sql(`DROP TABLE IF EXISTS ${base} CASCADE`);
		}
	},
	SLOW,
);

/**
 * The same rule as the wrong type, for every other shape the start-up check refuses a table for that its columns
 * already say: a default, a generated or identity column, a column the store does not declare. No column this
 * migration could add makes such a table one the store writes to, so it takes no lock on it and adds none.
 */
for (const shape of [
	{ name: "a column with a default", ddl: "write_digest TEXT NOT NULL DEFAULT ''" },
	{ name: "a generated column", ddl: "write_digest TEXT GENERATED ALWAYS AS (path) STORED" },
	{ name: "a column the store does not declare", ddl: "write_digest TEXT, note TEXT" },
] as const) {
	postgresTest(
		`a write id table with ${shape.name} is left as it is`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const writeIds = `public.${db.table}_write_ids`;
			await db.sql(`CREATE TABLE ${writeIds} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL, ${shape.ddl})`);
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(false);
			const columns = await db.sql(
				"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
					"ORDER BY a.attnum",
				[writeIds],
			);
			// `write_version` is not there: the table was refused before any statement ran.
			expect(columns.map(row => String(row.column))).not.toContain("write_version");
			const file = db.dir.join("refused.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		},
		SLOW,
	);
}

/**
 * `relhassubclass` stays set after `NO INHERIT` detaches the last child, so a table left standing alone that way
 * reads as a parent to anything that trusts that flag. What is true now is in `pg_inherits`, and such a table is
 * one the migration may add to: an `ALTER TABLE ONLY` on it succeeds.
 */
postgresTest(
	"a write id table whose last child was detached is migrated, and the store stamps on it",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const parent = `public.${db.table}_write_ids`;
		const child = `${parent}_child`;
		await db.sql(`CREATE TABLE ${parent} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		await db.sql(`CREATE TABLE ${child} (note TEXT) INHERITS (${parent})`);
		await db.sql(`ALTER TABLE ${child} NO INHERIT ${parent}`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(true);
			const file = db.dir.join("detached.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect(await writeIdOf(db, file)).toMatch(/^[0-9a-f]{32}$/);
			// The table that was its child keeps its own columns: the statements say ONLY.
			const columns = await db.sql(
				"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
					"ORDER BY a.attnum",
				[child],
			);
			expect(columns.map(row => String(row.column))).toEqual(["path", "write_id", "note"]);
		} finally {
			await db.sql(`DROP TABLE IF EXISTS ${child}`);
		}
	},
	SLOW,
);

/**
 * The type check holds every column the store declares, not only the two this migration adds: a `write_id` of
 * another type fails the start-up check as surely as a `write_digest` of one, so a table holding it gets nothing
 * added to it either.
 */
postgresTest(
	"a write id table whose write_id is of another type is left as it is",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const writeIds = `public.${db.table}_write_ids`;
		await db.sql(`CREATE TABLE ${writeIds} (path TEXT PRIMARY KEY, write_id INTEGER NOT NULL)`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const storage = await db.open({ lease: STILL });
		expect(storage.stampsWrites?.()).toBe(false);
		const columns = await db.sql(
			"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
				"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
				"ORDER BY a.attnum",
			[writeIds],
		);
		expect(columns.map(row => String(row.column))).toEqual(["path", "write_id"]);
		const file = db.dir.join("typed.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		expect((await db.row(file))?.content).toBe(`${SEED}\n`);
	},
	SLOW,
);

/**
 * The other relation that is no ordinary table takes the `ALTER` and spreads it: a column added to a
 * partitioned parent is added to every child. The store does not stamp on such a relation anyway, so altering
 * one changes a stranger's table for nothing.
 */
postgresTest(
	"a partitioned relation of the write id table's name keeps its columns, parent and child alike",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const parent = `public.${db.table}_write_ids`;
		await db.sql(`CREATE TABLE ${parent} (path TEXT NOT NULL, write_id TEXT NOT NULL) PARTITION BY LIST (path)`);
		await db.sql(`CREATE TABLE ${parent}_one PARTITION OF ${parent} FOR VALUES IN ('one')`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(false);
			const columns = await db.sql(
				"SELECT c.relname::text AS relation, a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid WHERE a.attnum > 0 AND NOT a.attisdropped " +
					`AND c.oid IN (pg_catalog.to_regclass(@1), pg_catalog.to_regclass(@2)) ORDER BY c.relname, a.attnum`,
				[parent, `${parent}_one`],
			);
			// Neither the parent nor its child gained a column of this store's.
			expect(columns.map(row => `${String(row.relation)}.${String(row.column)}`)).toEqual([
				`${db.table}_write_ids.path`,
				`${db.table}_write_ids.write_id`,
				`${db.table}_write_ids_one.path`,
				`${db.table}_write_ids_one.write_id`,
			]);
			const file = db.dir.join("partitioned.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`DROP TABLE IF EXISTS ${parent} CASCADE`);
		}
	},
	SLOW,
);

/**
 * The shape `relkind` alone does not catch: a LEGACY inheritance parent is an ordinary table (`relkind` `r`), and
 * an `ADD COLUMN` without `ONLY` recurses into its children, so start-up changed a table of someone else's and
 * then refused the relation for stamping anyway. Two guards hold now, and either alone would: the statements say
 * `ONLY`, which PostgreSQL refuses on a parent ("column must be added to child tables too") rather than
 * recursing, and the migration skips a relation standing in an inheritance tree before it comes to that. The
 * standalone legacy table two cases above is this one's control: it is the same two-column table without the
 * child, and it migrates and stamps.
 */
postgresTest(
	"a legacy inheritance parent of the write id table's name keeps its columns, and so does its child",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const parent = `public.${db.table}_write_ids`;
		const child = `${parent}_child`;
		await db.sql(`CREATE TABLE ${parent} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
		await db.sql(`CREATE TABLE ${child} (note TEXT) INHERITS (${parent})`);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		try {
			const storage = await db.open({ lease: STILL });
			expect(storage.stampsWrites?.()).toBe(false);
			const columns = await db.sql(
				"SELECT c.relname::text AS relation, a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid WHERE a.attnum > 0 AND NOT a.attisdropped " +
					"AND c.oid IN (pg_catalog.to_regclass(@1), pg_catalog.to_regclass(@2)) ORDER BY c.relname, a.attnum",
				[parent, child],
			);
			// Neither the parent nor the child this store never reads gained a column of its.
			expect(columns.map(row => `${String(row.relation)}.${String(row.column)}`)).toEqual([
				`${db.table}_write_ids.path`,
				`${db.table}_write_ids.write_id`,
				`${db.table}_write_ids_child.path`,
				`${db.table}_write_ids_child.write_id`,
				`${db.table}_write_ids_child.note`,
			]);
			const file = db.dir.join("inherited.jsonl");
			await storage.writeText(file, `${SEED}\n`);
			expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		} finally {
			await db.sql(`DROP TABLE IF EXISTS ${parent} CASCADE`);
		}
	},
	SLOW,
);

/**
 * A store plans its `ADD COLUMN`s BEFORE the start-up lock exists, and makes the plan again under that lock, so
 * what another store or an operator did meanwhile is what it works from. The interleaving is held rather than
 * raced: the store is stopped on its own connection at the statement that takes the start-up lock, after its
 * catalog reads, and let go only once the other change has landed. The two arms are the two shapes that stale
 * plan meets. **Another store added both columns**: without the re-planning this store ran its stale pair and
 * met `42701`, `column … already exists`, which failed its open before the migration's savepoint took every
 * server error. **An operator added only the first**: the stale pair stops at that same `42701`, the savepoint
 * rolls the whole migration back, and `write_version` is never added — the table stays half migrated and the
 * store stamps nothing, silently. `docs/session.md` gives those two `ADD COLUMN` statements separately, so a
 * half-migrated table is what an operator who runs one of them leaves.
 */
for (const by of [
	"another store that opens under the lock",
	"an operator that adds only the first column",
	"an operator that adds the first column with another type",
] as const) {
	postgresTest(
		`a store stopped before the start-up lock re-plans under it, after ${by}`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const writeIds = `public.${db.table}_write_ids`;
			await db.sql(`CREATE TABLE ${writeIds} (path TEXT PRIMARY KEY, write_id TEXT NOT NULL)`);
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const atLock = Promise.withResolvers<void>();
			const goOn = Promise.withResolvers<void>();
			let stopped = false;
			// Every statement this store's start-up transaction sends, for the order its migration takes them in.
			const sent: string[] = [];
			// Stops this store's start-up transaction at `SELECT pg_advisory_xact_lock(…)`: its catalog reads are
			// done, its plan is made, and it holds no lock yet, so the other change may land.
			const holdAtLock = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				async reserve() {
					const connection = await client.reserve!();
					return {
						close: () => connection.close(),
						release: () => connection.release(),
						async unsafe(query, values) {
							sent.push(query);
							if (!stopped && query.startsWith("SELECT pg_advisory_xact_lock(")) {
								stopped = true;
								atLock.resolve();
								await goOn.promise;
							}
							return connection.unsafe(query, values);
						},
					};
				},
			});
			const held = db.open({ lease: STILL, wrap: holdAtLock });
			await within(atLock.promise, 20_000, "the store to reach the start-up lock");
			const typed = by === "an operator that adds the first column with another type";
			if (by === "another store that opens under the lock") {
				const other = await db.open({ lease: STILL });
				expect(other.stampsWrites?.()).toBe(true);
			} else {
				await db.sql(`ALTER TABLE ${writeIds} ADD COLUMN write_digest ${typed ? "INTEGER" : "TEXT"}`);
			}
			goOn.resolve();
			const first = await held;
			// Whatever was left for it, the store ends up on a whole table and stamps — or, where no column it could
			// add would make the table one it writes to, it adds none and stamps nothing.
			expect(first.stampsWrites?.()).toBe(!typed);
			const columns = await db.sql(
				"SELECT a.attname::text AS column FROM pg_catalog.pg_attribute AS a " +
					"WHERE a.attrelid = pg_catalog.to_regclass(@1) AND a.attnum > 0 AND NOT a.attisdropped " +
					"ORDER BY a.attnum",
				[writeIds],
			);
			expect(columns.map(row => String(row.column))).toEqual(
				typed ? ["path", "write_id", "write_digest"] : ["path", "write_id", "write_digest", "write_version"],
			);
			const file = db.dir.join("raced.jsonl");
			await first.writeText(file, `${SEED}\n`);
			if (typed) {
				// The session is stored all the same; only the write ids are gone.
				expect((await db.row(file))?.content).toBe(`${SEED}\n`);
				return;
			}
			// No `ALTER TABLE` of this store's goes out before it holds the relation's own lock: between a look and
			// an `ADD COLUMN` another connection can make the relation a child of some other table, and the look
			// would then have decided about a relation that is no longer the one being altered.
			const locked = sent.findIndex(query => query.startsWith("LOCK TABLE ONLY "));
			const altered = sent.findIndex(query => query.startsWith("ALTER TABLE ONLY "));
			if (altered < 0) {
				// Nothing was left to run, so the table's lock was never asked for either.
				expect(locked).toBe(-1);
			} else {
				expect(locked).toBeGreaterThanOrEqual(0);
				expect(locked).toBeLessThan(altered);
			}
			expect(await writeIdOf(db, file)).toMatch(/^[0-9a-f]{32}$/);
			expect(await writeVersionOf(db, file)).toBe(await rowXmin(db, file));
		},
		SLOW,
	);
}

/**
 * What an operator's statement does to an ordinary session, with no move and no other writer: a touch that
 * changes nothing but the row's version refuses the session's next checked write, and `SessionManager` reads
 * that refusal as bytes it must not go over — it leaves the stored transcript exactly as it is and goes on under
 * a NEW session id, whose header names the old one as its parent. These two cases are what `docs/session.md`
 * states under "Maintenance on the session table"; they are also why narrowing the refusal on one path alone
 * would change nothing an operator sees, since this is the path every turn takes.
 */
postgresTest(
	"an operator's no-op UPDATE refuses a direct client's next checked write, which lands after a refresh",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("touched.jsonl");
		await storage.writeText(file, `${FINAL}\n`);
		const left = await rowXmin(db, file);
		// Changes nothing this store reads but the row's version.
		await db.sql(`UPDATE ${db.table} SET title = title WHERE path = @1`, [file]);
		expect(await rowXmin(db, file)).not.toBe(left);
		expect(await writeVersionOf(db, file)).toBe(left);
		expect((await db.row(file))?.content).toBe(`${FINAL}\n`);
		await expect(
			storage.writeTextAtomic(file, `${SEED}\n`, { expectedSize: Buffer.byteLength(`${FINAL}\n`) }),
		).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${FINAL}\n`);
		// One refusal: the refresh reads the row at the version it is at, and the write after it lands.
		await storage.refresh?.();
		await storage.writeTextAtomic(file, `${SEED}\n`, { expectedSize: Buffer.byteLength(`${FINAL}\n`) });
		expect((await db.row(file))?.content).toBe(`${SEED}\n`);
	},
	SLOW,
);

postgresTest(
	"an operator's no-op UPDATE forks the session: the stored transcript is left as it is and the turn goes to a new id",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		const stored = await db.row(file);
		if (!stored) throw new Error("Expected the stored transcript");
		const left = await rowXmin(db, file);
		await db.sql(`UPDATE ${db.table} SET title = title WHERE path = @1`, [file]);
		expect(await rowXmin(db, file)).not.toBe(left);
		manager.appendMessage(userTurn(LATER));
		await manager.flush().catch(() => undefined);
		// The transcript the operator's statement touched is byte for byte as it was; the turn went elsewhere.
		expect((await db.row(file))?.content).toBe(stored.content);
		const sibling = manager.getSessionFile();
		expect(sibling).not.toBe(file);
		expect((await messages(db, sibling!)).slice(0, 2)).toEqual([SEED, FINAL]);
		await manager.close();
	},
	SLOW,
);

for (const edited of [true, false] as const) {
	postgresTest(
		edited
			? "a move replay that is answered records the destination's version, so an equal-length edit after it is kept"
			: "a move replay that is answered leaves the destination writable when nothing else wrote",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = faults(db);
			const storage = await db.open({ lease: STILL, wrap: fault.wrap });
			using debug = spyOn(logger, "debug").mockImplementation(() => {});
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const src = db.dir.join("move-record-src.jsonl");
			const dst = db.dir.join("move-record-dst.jsonl");
			await storage.writeText(src, `${FINAL}\n`);
			fault.set({ legs: ["move-commit"], kind: "lost-reply" });
			await expect(storage.rename(src, dst)).rejects.toThrow();
			expect((await db.row(dst))?.content).toBe(`${FINAL}\n`);
			// The replay is answered: nothing else has written, so the destination is still the row the move left.
			await storage.resolveWrites!(dst);
			expect(appliedAnswers(debug, "move")).toHaveLength(1);
			if (edited) {
				// Only now does another writer leave a different body of the same length, in the same millisecond.
				await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [dst]);
				await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [
					`${LATER}\n`,
					dst,
				]);
			}
			const held = (await db.row(dst))?.content;
			const next = storage.writeTextAtomic(dst, `${SEED}\n`, { expectedSize: Buffer.byteLength(`${FINAL}\n`) });
			if (edited) await expect(next).rejects.toThrow();
			else await next;
			// The other writer's bytes are kept exactly; with no other writer the session's own write lands.
			expect((await db.row(dst))?.content).toBe(edited ? held : `${SEED}\n`);
		},
		SLOW,
	);
}

/**
 * The statement `docs/session.md` gives for the write id table is what a deployment whose login may not create
 * tables runs by hand — the exact case the store's own `CREATE TABLE` exists for. A store that finds a table made
 * from that statement must stamp writes: a column the store declares and the statement omits leaves that
 * deployment with no write ids, no resend protection, and every resend refused.
 */
postgresTest(
	"the write id table the statement in docs/session.md makes is one the store stamps writes on",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const documented = await documentedWriteIdTable();
		expect(documented).toContain("public.omp_session_files_write_ids");
		await db.sql(documented.replaceAll("public.omp_session_files_write_ids", `public.${db.table}_write_ids`));
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const storage = await db.open({ lease: STILL });
		expect(storage.stampsWrites?.()).toBe(true);
		expect(warn.mock.calls.filter(([message]) => String(message).startsWith(STAMPS_NONE))).toEqual([]);
		// And a write stamps its id into that very table.
		const file = db.dir.join("documented.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		expect(await writeIdOf(db, file)).toMatch(/^[0-9a-f]{32}$/);
		expect(await writeVersionOf(db, file)).toBe(await rowXmin(db, file));
	},
	SLOW,
);

/**
 * A truncate writes the whole row, as a full write does, and says so: its refusals and its answers name
 * `truncate`, not the method it shares. A reader of the logs cannot tell which write a session lost otherwise.
 */
postgresTest(
	"a truncate whose COMMIT answer was lost is resent and answered under its own name",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const storage = await db.open({ lease: STILL, wrap: fault.wrap });
		using debug = spyOn(logger, "debug").mockImplementation(() => {});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("truncated.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		fault.set({ legs: ["swap-commit"], kind: "lost-reply" });
		const writer = storage.openWriter(file, { flags: "w" });
		await expect(writer.flush()).rejects.toThrow();
		expect((await db.row(file))?.content).toBe("");
		await storage.resolveWrites!(file);
		expect(appliedAnswers(debug, "truncate")).toHaveLength(1);
		expect(appliedAnswers(debug, "writeFull")).toEqual([]);
		expect((await db.row(file))?.content).toBe("");
		await writer.close().catch(() => undefined);
	},
	SLOW,
);

/**
 * The already-applied answer belongs to a resend, which carries the bytes of the write whose id it names. An
 * append that is not a resend and happens to carry the row's write id is applied like any other: the store takes
 * its bytes, and the size this storage reports is the one the store holds.
 */
postgresTest(
	"an append that is not a resend is never answered already applied: its bytes land and the reported size is the store's",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const first = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("appends.jsonl");
		await first.writeText(file, "");
		const line = `${SEED}\n`;
		const id = "0123456789abcdef0123456789abcdef";
		const writer = first.openWriter(file);
		writer.appendSync!(line, id);
		await writer.flush();
		await writer.close();
		const stored = (await db.row(file))?.byteLen;
		expect(stored).toBe(Buffer.byteLength(line));
		// Another store, which loaded that row, appends the same bytes under the same id: not a resend of its own.
		const second = await db.open({ lease: STILL });
		await second.refresh?.();
		const other = second.openWriter(file);
		other.appendSync!(line, id);
		await other.flush();
		await other.close();
		const after = await db.row(file);
		if (!after) throw new Error("Expected the stored row");
		expect(after.content).toBe(`${line}${line}`);
		expect(second.statSync(file).size).toBe(after.byteLen);
	},
	SLOW,
);

/**
 * A revision with no write id of this manager's is accepted for the write that read it, and for no later one.
 * This case is the half the storage can prove: nothing else writes, and the session's next whole write lands on
 * the row it opened over. The other half, where another writer leaves equal-length bytes under no write id at
 * all, is a known limit: both revisions read the same to this manager, and the row version it compares is the
 * one its own refresh read, so it cannot part them. See `docs/session.md` beside the revision definition.
 */
postgresTest(
	"a second write of a session opened over an unstamped row lands when nothing else wrote",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		await manager.close();
		// An older build's row: the bytes stay, and no write id is left on it.
		await db.sql(`DELETE FROM ${db.table}_write_ids WHERE path = @1`, [file]);
		const storage = await db.open({ wrap: fault.wrap, lease: STILL });
		const second = await SessionManager.open(file, undefined, storage, { initialCwd: db.dir.path() });
		await second.rewriteEntries();
		await second.flush().catch(() => undefined);
		expect((await db.row(file))?.content).toContain(SEED);
		expect(second.getSessionFile()).toBe(file);
		await second.close();
	},
	SLOW,
);

/**
 * A revision a read gave carries the row version it was read at, so a storage that has written nothing itself is
 * still held to what it read: another writer's equal-length bytes, left in the same millisecond under the same
 * (absent) write id, are a different row version and the checked write over them is refused.
 */
postgresTest(
	"a checked write over a revision this storage only read is refused when the row moved under it",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const writerStore = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("read-base.jsonl");
		await writerStore.writeText(file, `${SEED}\n`);
		// A second store that has written nothing: everything it knows of the row, it read.
		const reader = await db.open({ lease: STILL });
		await reader.refresh?.();
		const read = await db.row(file);
		if (!read) throw new Error("Expected the stored row");
		// Another writer's bytes of the same length, in the same millisecond, leaving the write id as it is.
		await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2`, [`${LATER}\n`, file]);
		await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE path = @1`, [file]);
		expect((await db.row(file))?.byteLen).toBe(read.byteLen);
		await expect(reader.writeTextAtomic(file, `${FINAL}\n`, { expectedSize: read.byteLen })).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * What the store keeps of a path goes when this storage stops holding the path, and only then: a released
 * session's row version is dropped, while a session still open keeps the version its own write left, so its next
 * write is still held to the revision that write made. The held path is never read again here — no refresh, no
 * load — so the entry carries no row version of its own and the refusal can only come from the record the store
 * keeps for the path: a `forgetPath` that drops more than the path it is given fails this case.
 */
postgresTest(
	"the eviction of a released path's record leaves a path still held the protection of its own write",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const released = db.dir.join("released.jsonl");
		const held = db.dir.join("held.jsonl");
		storage.holdPath?.(released);
		storage.holdPath?.(held);
		await storage.writeText(released, `${SEED}\n`);
		await storage.writeText(held, `${SEED}\n`);
		await storage.drain();
		// The released path goes, and with it what the store keeps for it; the held path is let go of by nobody.
		storage.releasePath?.(released);
		await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [released]);
		await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [released]);
		// Only the released path is read again: the held path's entry keeps the write id its own write left and
		// no row version of its own, so the refusal below rests on the record the store keeps for it alone.
		await storage.refresh?.({ paths: [released] });
		expect(storage.existsSync(released)).toBe(false);
		// The path still held keeps what its own write left: another writer's equal-length bytes, in the same
		// millisecond and under the same write id, are still refused.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [held]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, held]);
		await expect(
			storage.writeTextAtomic(held, `${FINAL}\n`, { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		expect((await db.row(held))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * The revision check must fire for a row an APPEND left, not only one a full write left. The append statement
 * returns the row version it wrote in its own `RETURNING`, and the store compares it as text: a projection that
 * returned the raw `xid` gave a number, the comparison was skipped for every append, and a foreign edit of the
 * same length, in the same millisecond, under the same write id went over it unseen. The version is read back
 * here as well as the refusal, so a projection that stops returning text fails this case rather than quietly
 * turning the protection off.
 */
postgresTest(
	"an append records the row version it left, and a foreign equal-length edit over it is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("appended.jsonl");
		await storage.writeText(file, "");
		const line = `${SEED}\n`;
		const writer = storage.openWriter(file);
		writer.appendSync!(line, "0123456789abcdef0123456789abcdef");
		await writer.flush();
		await writer.close();
		// Another writer's bytes of the same length, in the same millisecond, leaving the write id as it is: only
		// the row version parts this revision from the one the append left.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		expect((await db.row(file))?.byteLen).toBe(Buffer.byteLength(line));
		await expect(
			storage.writeTextAtomic(file, `${FINAL}\n`, { expectedSize: Buffer.byteLength(line) }),
		).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * The same for a BATCHED append, which takes the statement's version through its own return path: the batch
 * recorded nothing when its PostgreSQL branch returned before the record, so the next checked write of the path
 * had no version to be held to.
 */
postgresTest(
	"a batched append records the row version it left, and a foreign equal-length edit over it is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("batched.jsonl");
		await storage.writeText(file, "");
		// Several lines queued before one flush go in one batch.
		const lines = [`${SEED}\n`, `${LATER}\n`, `${FINAL}\n`];
		const writer = storage.openWriter(file);
		for (const [at, line] of lines.entries()) writer.appendSync!(line, `${"0".repeat(31)}${at + 1}`);
		await writer.flush();
		await writer.close();
		const size = lines.reduce((total, line) => total + Buffer.byteLength(line), 0);
		expect((await db.row(file))?.byteLen).toBe(size);
		// The same length, the same millisecond, the same write id: only the row version tells the rows apart.
		const edited = "x".repeat(size - 1);
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${edited}\n`, file]);
		expect((await db.row(file))?.byteLen).toBe(size);
		await expect(storage.writeTextAtomic(file, `${SEED}\n`, { expectedSize: size })).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${edited}\n`);
	},
	SLOW,
);

/**
 * Two writes of DIFFERENT paths run together on one store. The version each leaves belongs to its own write: a
 * store that kept the last version in one field had the write that finished second record the version the other
 * left, and the first path's next checked write was then refused although nothing had touched it. The refusal
 * this guards against is the false one, so the second write of each path must be ACCEPTED here.
 */
postgresTest(
	"writes of two paths at once each record their own row version, and neither is refused for the other's",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const first = db.dir.join("first.jsonl");
		const second = db.dir.join("second.jsonl");
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		// Hold the FIRST path's write inside its transaction, after its stamp set the version it leaves and
		// before it records it; the second path's write runs to its COMMIT in that window.
		let holding = false;
		const hold = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				const result = await executor.unsafe(query, values);
				if (
					holding &&
					query.startsWith(`DELETE FROM "public".${db.table}_parts WHERE path = `) &&
					values?.includes(first)
				) {
					holding = false;
					reached.resolve();
					await go.promise;
				}
				return result;
			},
		});
		const storage = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(hold(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, hold),
			}),
		});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		await storage.writeText(first, `${SEED}\n`);
		await storage.writeText(second, `${SEED}\n`);
		holding = true;
		const held = storage.writeTextAtomic(first, `${LATER}\n`, { expectedSize: Buffer.byteLength(`${SEED}\n`) });
		await reached.promise;
		// The second path's whole write, start to finish, while the first waits between its stamp and its record.
		await storage.writeTextAtomic(second, `${LATER}\n`, { expectedSize: Buffer.byteLength(`${SEED}\n`) });
		go.resolve();
		await held;
		// Nothing else touched either row, so each path's next checked write is held to its OWN version and lands.
		await storage.writeTextAtomic(first, `${FINAL}\n`, { expectedSize: Buffer.byteLength(`${LATER}\n`) });
		await storage.writeTextAtomic(second, `${FINAL}\n`, { expectedSize: Buffer.byteLength(`${LATER}\n`) });
		expect((await db.row(first))?.content).toBe(`${FINAL}\n`);
		expect((await db.row(second))?.content).toBe(`${FINAL}\n`);
	},
	SLOW,
);

/**
 * A delete that rolls back leaves the path exactly as it was, the row version this storage's own write left
 * included: the entry is restored, so the protection that entry carries must be restored with it. Clearing the
 * store's record before the delete commits left the path with no version, and the next equal-length edit of
 * another writer went over it. Narrow to reach (a delete that fails, then a same-millisecond equal-length
 * collision) and cheap to close.
 */
postgresTest(
	"a delete that rolls back keeps the row version its own write left, and a foreign equal-length edit is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		let fail = false;
		// The delete's own statement fails while armed, so its transaction rolls back and the entry is restored.
		const failing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe: async (query, values) => {
				if (fail && query.startsWith(`DELETE FROM "public".${db.table} `)) {
					throw Object.assign(new Error("the delete failed"), { errno: "XX000" });
				}
				return executor.unsafe(query, values);
			},
		});
		const storage = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(failing(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, failing),
			}),
		});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("undeleted.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		fail = true;
		await expect(storage.unlink(file)).rejects.toThrow();
		fail = false;
		// The row is still there, as the rolled-back delete left it, and so is the entry.
		expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		// Another writer's equal-length bytes, same millisecond, same write id: refused on the version alone.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		await expect(
			storage.writeTextAtomic(file, `${FINAL}\n`, { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * A write kept for the store's answer still owns its path: the version it was made from is what its resend is
 * held to. A release that came while the write was unresolved used to evict the path and its version, so the
 * resend found nothing to compare and put its bytes over an edit another writer had committed meanwhile. The
 * release must wait for the write to resolve, as it waits for every other write of the path.
 */
postgresTest(
	"a release while a write is unresolved keeps its row version, and the resend over a foreign edit is refused",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		// A store that claims nothing: its claim does not hold the path back, so the release reaches the eviction
		// and only the unresolved write itself can keep the version.
		const storage = await db.open({ claims: false, wrap: fault.wrap });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("released-unresolved.jsonl");
		storage.holdPath?.(file);
		await storage.writeText(file, `${SEED}\n`);
		// This storage's next write never gets its answer: it is kept, with the revision it was made from.
		fault.set({ legs: ["swap-commit"], kind: "dropped" });
		await expect(
			storage.writeTextAtomic(file, "queued\n", { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit dropped"]);
		// The session lets the path go while that write is still unresolved.
		storage.releasePath?.(file);
		// The path's own key is the only thing loaded, so nothing else answers for it and the release reaches the
		// eviction: a whole or directory load would keep the entry (`#pathLoaded`) and the guard would never run.
		await storage.refresh?.({ paths: [file] });
		// An older build leaves a different body of the same length, in the same millisecond, under the same
		// write id: only the row version the kept write was made from parts it from the row it expects.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		await expect(storage.resolveWrites!(file)).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * A LISTING REFRESH must not adopt another writer's row as this storage's own. An entry this storage made from
 * its own write carries no row version of its own, so a read that finds the row at the same length, millisecond
 * AND write id has nothing in the entry to compare: the comparison asks the store for the version its own write
 * left. Passing over it scored the foreign row `unchanged`, never marked it foreign, and wrote the FOREIGN
 * version into the entry, where it answered for the row this storage wrote — and the session's next whole write
 * restored its own bytes over another writer's committed edit. The edit here keeps the same length, millisecond
 * and write id, so only the row version (`xmin`) parts the two: a listing refresh must still move this session
 * off and keep the other writer's bytes.
 */
postgresTest(
	"a refresh that reads another writer's same-id same-time edit does not adopt it: the session moves off, the edit stays",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const { storage, manager, file } = await seededManager(db, fault.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		manager.appendMessage(assistant(FINAL));
		await manager.flush();
		const stored = await db.row(file);
		if (!stored) throw new Error("Expected the stored transcript");
		const edited = stored.content.replace(FINAL, FINAL_EDITED);
		expect(Buffer.byteLength(edited)).toBe(stored.byteLen);
		// Another writer's bytes of the same length, in the same millisecond, leaving the write id exactly as this
		// session's own write left it: only the row's `xmin` moved.
		await db.sql(`UPDATE ${db.table}_parts SET content = replace(content, @1, @2) WHERE path = @3`, [
			FINAL,
			FINAL_EDITED,
			file,
		]);
		// Bump the row's xmin without changing its time or write id: only the version differs.
		await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE path = @1`, [file]);
		expect((await db.row(file))?.content).toBe(edited);
		// The refresh reads the foreign row; its version must not be taken as this session's own.
		await storage.refresh?.();
		await manager.rewriteEntries();
		await manager.flush().catch(() => undefined);
		// The other writer's bytes are kept exactly; this session went on in a sibling.
		expect((await db.row(file))?.content).toBe(edited);
		const sibling = manager.getSessionFile();
		expect(sibling).not.toBe(file);
		expect(await messages(db, sibling!)).toEqual([SEED, FINAL]);
		await manager.close();
	},
	SLOW,
);

/**
 * A delete that rolls back AFTER its write id rows wentte id rows went keeps the row versions too: they are dropped once the
 * transaction has committed, never inside it. A failure at the COMMIT itself — this member's own subject —
 * otherwise cleared the protection of rows that are all still there.
 */
postgresTest(
	"a delete that fails after its write id rows went keeps the row version its own write left",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		let fail = false;
		// The reference take is the delete's next statement after the write id rows go.
		const failing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe: async (query, values) => {
				if (fail && query.startsWith(`SELECT sha256, path FROM "public".${db.table}_refs`)) {
					throw Object.assign(new Error("the delete failed after its write ids went"), { errno: "XX000" });
				}
				return executor.unsafe(query, values);
			},
		});
		const storage = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(failing(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, failing),
			}),
		});
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("late-failure.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		fail = true;
		await expect(storage.unlink(file)).rejects.toThrow();
		fail = false;
		expect((await db.row(file))?.content).toBe(`${SEED}\n`);
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		await expect(
			storage.writeTextAtomic(file, `${FINAL}\n`, { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * A replay is answered for the write's OWN BYTES. A write id, a byte length and a millisecond are all a client's
 * to choose: a writer that commits a DIFFERENT body under the same id, length and millisecond — a different
 * revision, with its own digest — must not have this write answered "already applied" for bytes the store never
 * took. The digest the stamp stored parts them. (This runs on the fix: `write_digest` is a column this change
 * adds, so the predecessor has no such column to drive; the mutation that drops the digest check reddens it.)
 */
postgresTest(
	"a resend is refused when the row carries its id but another revision's bytes and digest",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const storage = await db.open({ lease: STILL, wrap: fault.wrap });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("replay-content.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		// This storage's write lands but its reply is lost, so the write is kept to send again by its id.
		fault.set({ legs: ["swap-commit"], kind: "lost-reply" });
		const wanted = "wanted\n";
		await expect(
			storage.writeTextAtomic(file, wanted, { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		expect(fault.observed.map(({ leg, kind }) => `${leg} ${kind}`)).toEqual(["swap-commit lost-reply"]);
		expect((await db.row(file))?.content).toBe(wanted);
		// Another writer commits a DIFFERENT body of the same length, in the same millisecond, under the kept
		// write's id, and — as a stamping writer does — leaves its OWN digest and its own row version on the row.
		// So every other field of the revision reads as the resend's, and the digest alone parts them.
		const other = "other!\n";
		expect(Buffer.byteLength(other)).toBe(Buffer.byteLength(wanted));
		const [row] = await db.sql(`SELECT mtime_ms FROM ${db.table} WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = @2 WHERE path = @3`, [other, row.mtime_ms, file]);
		const otherDigest = new Bun.CryptoHasher("sha256").update(other).digest("hex");
		await db.sql(
			`UPDATE ${db.table}_write_ids SET write_digest = @1, ` +
				`write_version = (SELECT xmin::text FROM ${db.table} WHERE path = @2) WHERE path = @2`,
			[otherDigest, file],
		);
		expect(await writeVersionOf(db, file)).toBe(await rowXmin(db, file));
		// The resend's bytes are not the row's, so it is a conflict, not a success for bytes that are gone.
		await expect(storage.resolveWrites!(file)).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(other);
	},
	SLOW,
);

/**
 * An acknowledged replay records the version the row is AT: the version the write it answers for left. Without
 * it the path carried none after the answer, and the next checked write had nothing to be held to, so an
 * equal-length edit of another writer went over it.
 */
postgresTest(
	"a replay records the row version it observed, so the next checked write is still held to it",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const fault = faults(db);
		const storage = await db.open({ lease: STILL, wrap: fault.wrap });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("replay-version.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		// The write lands but its answer is lost, so the resend finds it already applied.
		fault.set({ legs: ["swap-commit"], kind: "lost-reply" });
		const body = `${FINAL}\n`;
		await expect(
			storage.writeTextAtomic(file, body, { expectedSize: Buffer.byteLength(`${SEED}\n`) }),
		).rejects.toThrow();
		await storage.resolveWrites!(file);
		expect((await db.row(file))?.content).toBe(body);
		// Another writer's equal-length bytes, same millisecond, same write id: only the version the replay
		// recorded parts them from the row the write left.
		await db.sql(`UPDATE ${db.table}_parts SET content = '' WHERE path = @1`, [file]);
		await db.sql(`UPDATE ${db.table} SET content = @1, mtime_ms = mtime_ms WHERE path = @2`, [`${LATER}\n`, file]);
		await expect(
			storage.writeTextAtomic(file, `${SEED}\n`, { expectedSize: Buffer.byteLength(body) }),
		).rejects.toThrow();
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
	},
	SLOW,
);

/**
 * A title update changes no bytes, so it has no revision of its own to offer: on a store that stamps writes it is
 * held to the revision it was made over. Otherwise it would put this storage's write id and a fresh time on a row
 * whose bytes another writer wrote and nobody here has read, and every later write would find that revision its
 * own.
 */
postgresTest(
	"a title update over another writer's equal-length bytes is refused, and leaves the row's revision alone",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const storage = await db.open({ lease: STILL });
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		using _error = spyOn(logger, "error").mockImplementation(() => {});
		const file = db.dir.join("titled.jsonl");
		await storage.writeText(file, `${SEED}\n`);
		const mine = await writeIdOf(db, file);
		// Another writer's bytes, of the same length, with no write id of its own: an older build's edit.
		await db.sql(`UPDATE ${db.table}_parts SET content = @1 WHERE path = @2`, [`${LATER}\n`, file]);
		await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [file]);
		await expect(
			storage.updateSessionTitle!(file, { title: "a name", source: "user", updatedAt: "2026-12-25T00:00:00Z" }),
		).rejects.toThrow();
		// Nothing of the title write is on the row: the bytes, and the write id, are as the other writer left them.
		expect((await db.row(file))?.content).toBe(`${LATER}\n`);
		expect((await db.row(file))?.title).toBeNull();
		expect(await writeIdOf(db, file)).toBe(mine);
	},
	SLOW,
);

for (const kind of ["lost-reply", "dropped"] as const) {
	postgresTest(
		`a move whose COMMIT ${kind === "lost-reply" ? "answer was withheld" : "never reached the server"} is resent with its id and lands once`,
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES!);
			const fault = faults(db);
			const { manager, file } = await seededManager(db, fault.wrap);
			using debug = spyOn(logger, "debug").mockImplementation(() => {});
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			manager.appendMessage(assistant(FINAL));
			await manager.flush();
			fault.set({ legs: ["move-commit"], kind });
			const moved = db.dir.join("moved");
			await manager.moveTo(moved);
			expect(fault.observed.map(({ leg }) => leg)).toEqual(["move-commit"]);
			const target = manager.getSessionFile();
			expect(target).not.toBe(file);
			expect(appliedAnswers(debug, "move")).toHaveLength(kind === "lost-reply" ? 1 : 0);
			expect(await db.row(file)).toBeUndefined();
			expect(await messages(db, target!)).toEqual([SEED, FINAL]);
			manager.appendMessage(userTurn(LATER));
			await manager.close();
			expect(await messages(db, target!)).toEqual([SEED, FINAL, LATER]);
			expect((await db.paths()).filter(path => path.endsWith(".jsonl") && path.includes("child"))).toEqual([]);
		},
		SLOW,
	);
}

// The lease logs: a failed lease step is named by its codes and the store's reason, never by the driver's text.
const ID = "01a1f000-0000-7000-8000-00000000c1a1";
const SECOND_ID = "01a1f000-0000-7000-8000-00000000c1a2";
const THIRD_ID = "01a1f000-0000-7000-8000-00000000c1a3";
/**
 * The secret of this run's probe connection string, made here and written nowhere: the lease logs must hold
 * neither it nor the text below.
 */
const PROBE_SECRET = `probe-${crypto.randomUUID()}`;
/**
 * Driver text as a driver or a pooler could word a failure: it quotes the server it tried, with the password of
 * its connection string. Its parts are joined at run time, so this file carries no connection string of its own.
 */
const DRIVER_TEXT = `connection to ${["postgres", "://", "omp", ":", PROBE_SECRET, "@", "db.example:5432", "/sessions"].join("")} failed (lease log probe)`;
const CLAIM_FAILED = "SqlSessionStorage could not claim a session";
const HEARTBEAT_FAILED = "SqlSessionStorage lease heartbeat failed";
const READ_FAILED = "SqlSessionStorage could not read a session lease";
const RELEASE_FAILED = "SqlSessionStorage could not release a session lease";

/** Whether `value` (a string, an error's message or cause, or anything an array or object holds) holds `text`. */
function holds(value: unknown, text: string, depth = 0): boolean {
	if (depth > 8) return false;
	if (typeof value === "string") return value.includes(text);
	if (value instanceof Error) return value.message.includes(text) || holds(value.cause, text, depth + 1);
	if (Array.isArray(value)) return value.some(item => holds(item, text, depth + 1));
	if (value !== null && typeof value === "object")
		return Object.values(value).some(item => holds(item, text, depth + 1));
	return false;
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	test.skipIf(!url || (adapter === "postgres" && POSTGRES_TRANSACTION_POOLER))(
		`a failed lease step on ${adapter}, both claim sites included, is logged by its codes, and no log at any level holds the driver's text`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const code = adapter === "postgres" ? "ERR_POSTGRES_SERVER_ERROR" : "ERR_MYSQL_SERVER_ERROR";
			const failure = () =>
				Object.assign(
					new Error(DRIVER_TEXT),
					adapter === "postgres"
						? { name: "PostgresError", code, errno: "XX000", severity: "ERROR" }
						: { name: "MySQLError", code, errno: 1105, sqlState: "HY000" },
				);
			let failing = false;
			// Every statement that names the lease table fails while `failing`, before it reaches the server.
			const failingLeases = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				unsafe(query, values) {
					if (failing && query.includes(db.leaseTable)) return Promise.reject(failure());
					return executor.unsafe(query, values);
				},
			});
			const storage = await db.open({
				lease: { expiryMs: 600_000, heartbeatMs: 100 },
				wrap: (client): SqlSessionStorageClient => ({
					options: client.options,
					unsafe: (query, values) => failingLeases(client).unsafe(query, values),
					transaction: callback => client.transaction(transaction => callback(failingLeases(transaction))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, failingLeases),
				}),
			});
			const spies = [
				spyOn(logger, "debug").mockImplementation(() => {}),
				spyOn(logger, "info").mockImplementation(() => {}),
				spyOn(logger, "warn").mockImplementation(() => {}),
				spyOn(logger, "error").mockImplementation(() => {}),
			];
			const calls = () => spies.flatMap(spy => spy.mock.calls);
			const logged = (message: string) => calls().filter(([text]) => text === message);
			try {
				// A claim held before the failures start: its heartbeat, read and release then fail.
				const release = await storage.acquireSessionClaim?.(
					ID,
					db.dir.join(`2026-12-25T00-00-00-000Z_${ID}.jsonl`),
				);
				expect(release).toBeFunction();
				failing = true;
				// The claim's own statement, run in the background, and an open's claim, which waits for it.
				const second = storage.claimSession?.(
					SECOND_ID,
					db.dir.join(`2026-12-25T00-00-01-000Z_${SECOND_ID}.jsonl`),
				);
				const third = await storage.acquireSessionClaim?.(
					THIRD_ID,
					db.dir.join(`2026-12-25T00-00-02-000Z_${THIRD_ID}.jsonl`),
				);
				await until(() => logged(CLAIM_FAILED).length >= 3, 10_000, { what: "the failed claims' logs" });
				await until(() => logged(HEARTBEAT_FAILED).length > 0, 10_000, { what: "a failed heartbeat's log" });
				expect(await storage.sessionClaimHolder?.(ID)).toBeUndefined();
				release?.();
				second?.();
				third?.();
				await until(() => logged(RELEASE_FAILED).length > 0, 10_000, { what: "a failed release's log" });
				// A control: the injected failure reached each of these logs, which name it by its code.
				for (const message of [CLAIM_FAILED, HEARTBEAT_FAILED, READ_FAILED, RELEASE_FAILED]) {
					expect(logged(message).map(([, context]) => context)).toContainEqual(
						expect.objectContaining({ code, name: adapter === "postgres" ? "PostgresError" : "MySQLError" }),
					);
				}
				expect(calls().filter(args => holds(args, DRIVER_TEXT))).toEqual([]);
				expect(calls().filter(args => holds(args, PROBE_SECRET))).toEqual([]);
			} finally {
				failing = false;
				for (const spy of spies) spy.mockRestore();
			}
		},
		30_000,
	);

	// MySQL and SQLite stamp no write id, so they cannot tell a resend from a new write. Nothing may send one:
	// the store reports no write id support, so the storage parks no write and never replays one, and a store
	// asked to replay anyway refuses it (SessionResendUnsupportedError) rather than writing the bytes twice.
	test.skipIf(!url || adapter === "postgres")(
		`${adapter} stamps no write id: it parks no write to replay, and a replay asked of it is refused`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const storage = await db.open({ claims: false });
			using _warn = spyOn(logger, "warn").mockImplementation(() => {});
			using _error = spyOn(logger, "error").mockImplementation(() => {});
			const file = db.dir.join("unstamped-resend.jsonl");
			const seed = `${SEED}\n`;
			await storage.writeText(file, seed);
			// No write of this store carries an id that could be replayed, so nothing is ever kept to send again.
			expect(storage.writeResolution?.("0".repeat(32))).toBeUndefined();
			// Asking the store to replay the path writes nothing: there is nothing parked, and the bytes stay once.
			await storage.resolveWrites?.(file);
			expect((await db.row(file))?.content).toBe(seed);
			// A second write of the same bytes under the same id is a new write, not a replay: it replaces, never
			// appends a second copy.
			await storage.writeText(file, seed);
			expect((await db.row(file))?.content).toBe(seed);
		},
		30_000,
	);
}

// The bounded lease release: a stalled lease release never holds a close or an exit past its bound.

/**
 * A client whose lease release pauses at one statement until `proceed` (its transaction left idle, as a stalled
 * client's), reporting its backend's PID, then sends it; its `close()` there closes the connection but does not
 * report that it did until `unstall`, as a stalled driver's could. Where it pauses (`state.pauseAt`): `delete`,
 * before its DELETE; `settings`, before {@link RELEASE_BOUND}; `commit`, after its COMMIT landed, before the
 * answer reaches the store; `rollback`, its DELETE fails with a real statement timeout (57014) and the pause comes
 * before the ROLLBACK. With `state.closeLater` that close ends the connection only at `unstall`. With
 * `state.appendDelayMs` an append waits that long before it reaches the server.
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

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		Bun.sleep(ms).then(() => false),
	]);
}

postgresTest(
	"releaseHeldClaims stops a lease DELETE left idle in transaction at its own bound, without waiting for a close that never settles",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		const { storage, manager } = await seededManager(db, release.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		// The release waits for this append first, so its own bound starts about 1.5 s after this call's.
		release.state.appendDelayMs = 1500;
		manager.appendMessage(assistant(FINAL));
		const releasing = storage.releaseHeldClaims!();
		try {
			const { pid, at } = await within(release.reached, 4000, "the lease DELETE, before releaseHeldClaims' bound");
			expect(at).toBeGreaterThanOrEqual(release.state.appendForwardedAt);
			expect(await settlesWithin(releasing, 4000)).toBe(true);
			// Only this call's own stop ends the transaction this soon: the release's bound runs about 1.5 s longer.
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			release.unstall();
		}
		await within(release.answered, 3000, "the late DELETE's answer");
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
			expect(await settlesWithin(closing, 4000)).toBe(true);
			await until(async () => (await openTransactions(db, pid)) === 0, 750, {
				what: "the paused lease DELETE's transaction to end",
			});
		} finally {
			release.proceed();
			release.unstall();
		}
		await within(release.answered, 3000, "the late DELETE's answer");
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
			expect(await settlesWithin(closing, 4000)).toBe(true);
			release.proceed();
			await within(release.answered, 3000, "the late DELETE's answer");
			expect(release.state.pausedOutcome).toBe("landed");
			expect(await openTransactions(db, pid)).toBe(1);
			expect(release.state.lateQueries.filter(query => query === "COMMIT")).toEqual([]);
		} finally {
			release.proceed();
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
			expect(await settlesWithin(closing, 4000)).toBe(true);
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
			expect(await settlesWithin(closing, 4000)).toBe(true);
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
	"a lease release stopped while its ROLLBACK waits does not close the connection its stop closed again",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const release = pausingRelease(db);
		release.state.pauseAt = "rollback";
		const { manager } = await seededManager(db, release.wrap);
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		const closing = manager.close();
		try {
			await within(release.reached, 4000, "the ROLLBACK after the lease DELETE's statement timeout");
			expect(release.state.deleteFailure).toMatchObject({ errno: "57014" });
			expect(await settlesWithin(closing, 4000)).toBe(true);
			release.proceed();
			await within(release.answered, 3000, "the ROLLBACK's answer");
			expect(release.state.pausedOutcome).toBe("failed");
		} finally {
			release.proceed();
			release.unstall();
		}
		expect(release.state.pausedCloses).toBe(1);
	},
	SLOW,
);
