/**
 * What a SQLite transaction of {@link SqlSessionStorage} leaves behind when its
 * cleanup fails. Bun's SQLite adapter gives a client one connection, which
 * every call of every store on that client uses, so a transaction the store
 * could not roll back stays open on the connection the next call runs on, and
 * its `BEGIN IMMEDIATE` write lock keeps every other process out of the
 * database file. The cases drive a real store: one fails the `COMMIT` of a
 * write and then its `ROLLBACK` for another reason, as a failing disk would;
 * one fails the `COMMIT` where SQLite itself rolled the transaction back,
 * which is the one failure that leaves the connection usable; one gives the
 * `ROLLBACK` a failure whose text claims the transaction is over while it is
 * open, which no reading of the message can tell apart; one gives the store a
 * client whose `end()` fails or is missing; and the last two run on a private
 * in-memory database, whose content the close would destroy.
 */
import { expect, it } from "bun:test";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { toError } from "@oh-my-pi/pi-utils";
import { heldClientError } from "../helpers/driver-text";
import { rejectionOf } from "../helpers/rejection";
import { openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

/** An error as Bun's SQLite adapter reports one: its message, `code` and `errno`. */
function sqliteError(message: string, code: string, errno: number): Error {
	return Object.assign(new Error(message), { code, errno });
}

/** The error SQLite answers a `ROLLBACK` with when the failure already rolled the transaction back. */
const NO_TRANSACTION = "cannot rollback - no transaction is active";

/**
 * Whether another connection of the same database file can take its write
 * lock: `"taken"`, or the refusal's message (`database is locked`) when the
 * store's own connection still holds a transaction open.
 */
async function writeLockFree(take: (query: string) => Promise<unknown>): Promise<string> {
	const answer = await take("BEGIN IMMEDIATE").then(
		() => "taken",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	if (answer === "taken") await take("ROLLBACK");
	return answer;
}

/**
 * The messages of a rejection's errors: an `AggregateError`'s own list, or the one error. The store's own
 * errors (`SqlSessionStorage: ...`) give their message; every other one is a client's, which the store hands on
 * held, as an error whose message is its codes alone and which keeps the client's own error as `driverError`:
 * each of those must be held, and the message read is the held error's.
 */
function failures(error: unknown): string[] {
	return (error instanceof AggregateError ? error.errors : [error]).map(each => {
		const message = toError(each).message;
		if (message.startsWith("SqlSessionStorage: ")) return message;
		expect(message).toStartWith("SQL client error ");
		return toError(heldClientError(each)).message;
	});
}

/**
 * A SQLite rollback failure: an `AggregateError` of the failures, whose cause is the store's own StoreError with the
 * same text after the store's prefix, so storeErrorFields keeps that text when it logs the failure.
 */
function expectRollbackFailure(failure: unknown): void {
	expect(failure).toBeInstanceOf(AggregateError);
	const { cause, message } = failure as AggregateError;
	expect(cause).toBeInstanceOf(Error);
	expect([(cause as Error).constructor.name, (cause as Error).name, (cause as Error).message]).toEqual([
		"StoreError",
		"StoreError",
		`SqlSessionStorage: ${message}`,
	]);
}

/** A store on a private in-memory database, with `before` deciding what each of its statements does. */
async function memoryStore(
	table: string,
	before: (query: string) => Promise<void> | undefined,
): Promise<{ storage: SqlSessionStorage; client: SQL }> {
	const client = new SQL("sqlite://:memory:");
	const storage = await SqlSessionStorage.create({
		client: recordingClient(client, [], { before }),
		table,
	});
	await storage.refresh();
	return { storage, client };
}

// If this regresses, an omp whose SQLite session write fails and cannot roll back keeps the transaction open on the
// connection it hands back: every later session write of the process runs inside a transaction nothing commits, and
// the file's write lock keeps every other omp on that database waiting until the process ends.
it("closes its SQLite connection when a failed transaction's ROLLBACK fails for another reason", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	// A refused lock answers at once, where the fixture's client waits 5 s for another process.
	await db.sql("PRAGMA busy_timeout = 250");
	const sent: SentStatement[] = [];
	let failing = false;
	const storage = await db.open({
		claims: false,
		wrap: client =>
			recordingClient(client, sent, {
				before: query => {
					if (!failing) return undefined;
					// Neither statement reaches SQLite, so the write's transaction stays open on the connection.
					if (query === "COMMIT") return Promise.reject(sqliteError("database is locked", "SQLITE_BUSY", 5));
					if (query === "ROLLBACK") return Promise.reject(sqliteError("disk I/O error", "SQLITE_IOERR", 10));
					return undefined;
				},
			}),
	});

	failing = true;
	const failure = await rejectionOf(storage.writeText("/sessions/p/write.jsonl", "body\n"));

	// The caller learns both failures: the write's own, and the rollback that could not clean up after it.
	expectRollbackFailure(failure);
	expect(failures(failure)).toEqual(["database is locked", "disk I/O error"]);
	expect(sent.map(statement => statement.sql)).toContain("ROLLBACK");
	// And the transaction did not survive its own failed cleanup: the file's write lock is free.
	expect(await writeLockFree(query => db.sql(query))).toBe("taken");
});

// If this regresses, a SQLite store whose transaction the database rolled back itself (a full disk, an I/O error)
// throws away a connection that is still good, and every later write of the process fails with a closed connection.
it("keeps its SQLite connection when the ROLLBACK is refused because the transaction is already over", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const sent: SentStatement[] = [];
	let failing = false;
	let rollbacks = 0;
	const storage = await db.open({
		claims: false,
		wrap: client =>
			recordingClient(client, sent, {
				before: async query => {
					if (!failing) return;
					if (query === "COMMIT") throw sqliteError("disk I/O error", "SQLITE_IOERR", 10);
					// Only the store's own ROLLBACK meets the refusal; what it sends afterwards reaches SQLite.
					if (query !== "ROLLBACK" || rollbacks++ > 0) return;
					// As SQLite does with an error that rolls the transaction back itself: the transaction is
					// over before the store's ROLLBACK, which SQLite then refuses.
					await client.unsafe("ROLLBACK");
					throw sqliteError(NO_TRANSACTION, "SQLITE_ERROR", 1);
				},
			}),
	});

	failing = true;
	const failure = await rejectionOf(storage.writeText("/sessions/p/first.jsonl", "body\n"));

	// The failure is the whole story, so the store reports it alone.
	expect(failure).not.toBeInstanceOf(AggregateError);
	expect(failures(failure)).toEqual(["disk I/O error"]);
	// The connection is still the store's to write on.
	failing = false;
	await storage.writeText("/sessions/p/second.jsonl", "second\n");
	expect((await db.row("/sessions/p/second.jsonl"))?.content).toBe("second\n");
});

// If this regresses, any client or driver whose ROLLBACK failure merely mentions a transaction that is not active
// (a wrapper that joins messages, a pooler that quotes an inner error) keeps a wedged connection, and the store then
// reads its own uncommitted bytes back and reports a write that no database holds.
it("closes its SQLite connection when the ROLLBACK failure only says the transaction is over", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	await db.sql("PRAGMA busy_timeout = 250");
	let failing = false;
	const storage = await db.open({
		claims: false,
		wrap: client =>
			recordingClient(client, [], {
				before: query => {
					if (!failing) return undefined;
					if (query === "COMMIT") return Promise.reject(sqliteError("database is locked", "SQLITE_BUSY", 5));
					if (query !== "ROLLBACK") return undefined;
					// The transaction stays open; only the failure's text says otherwise.
					return Promise.reject(sqliteError(`database is locked (${NO_TRANSACTION})`, "SQLITE_BUSY", 5));
				},
			}),
	});

	failing = true;
	const path = "/sessions/p/claimed.jsonl";
	const failure = await rejectionOf(storage.writeText(path, "body\n"));

	expectRollbackFailure(failure);
	// The write did not commit, so no read of it may answer its bytes.
	const read = await storage.readText(path).then(
		text => text,
		() => "refused",
	);
	expect(read).not.toBe("body\n");
	expect(await writeLockFree(query => db.sql(query))).toBe("taken");
});

// If this regresses, a client whose end() fails hides both of the failures that matter behind its own, and the error
// the caller reads says the connection is closed while it still holds the transaction and the file's write lock.
it("reports a connection it could not close, with every failure, instead of the close's own error", async () => {
	for (const closing of ["throws", "missing"] as const) {
		await using db = await openLeaseDb("sqlite", "sqlite");
		await db.sql("PRAGMA busy_timeout = 250");
		let failing = false;
		const storage = await db.open({
			claims: false,
			wrap: client => {
				const recorded = recordingClient(client, [], {
					before: query => {
						if (!failing) return undefined;
						if (query === "COMMIT") return Promise.reject(sqliteError("database is locked", "SQLITE_BUSY", 5));
						if (query === "ROLLBACK") return Promise.reject(sqliteError("disk I/O error", "SQLITE_IOERR", 10));
						return undefined;
					},
				});
				const wrapped: SqlSessionStorageClient = {
					options: recorded.options,
					unsafe: (query, values) => recorded.unsafe(query, values),
					transaction: callback => recorded.transaction(callback),
				};
				if (closing === "missing") return wrapped;
				return {
					...wrapped,
					end: () => {
						throw sqliteError("EIO: closing the database failed", "EIO", -5);
					},
				};
			},
		});

		failing = true;
		const failure = await rejectionOf(storage.writeText("/sessions/p/unclosed.jsonl", "body\n"));

		// Both original failures reach the caller, and the close's own failure beside them, not instead of them.
		expectRollbackFailure(failure);
		expect(failures(failure).slice(0, 2)).toEqual(["database is locked", "disk I/O error"]);
		expect(failures(failure)).toHaveLength(3);
		// And the error says what is true: the connection was not closed, which the held write lock shows.
		const message = (failure as AggregateError).message;
		expect(message).toContain("could not be closed");
		expect(await writeLockFree(query => db.sql(query))).toBe("database is locked");
	}
});

// If this regresses, an in-memory SQLite store (sqlite::memory:, which the CLI's connection-string file accepts)
// loses every session it holds to a rollback failure that one more attempt would have ended: a close destroys a
// private database, and nothing outside this process can be waiting for its lock.
it("tries the ROLLBACK again on a private database, where a close would destroy the only copy", async () => {
	let failing = false;
	let rollbacks = 0;
	const { storage, client } = await memoryStore("omp_private_rollback", query => {
		if (!failing) return undefined;
		if (query === "COMMIT") return Promise.reject(sqliteError("database is locked", "SQLITE_BUSY", 5));
		// Only the store's own ROLLBACK fails; the second attempt reaches SQLite.
		if (query === "ROLLBACK" && rollbacks++ === 0)
			return Promise.reject(sqliteError("disk I/O error", "SQLITE_IOERR", 10));
		return undefined;
	});
	try {
		await storage.writeText("/sessions/p/kept.jsonl", "kept\n");

		failing = true;
		const failure = await rejectionOf(storage.writeText("/sessions/p/lost.jsonl", "lost\n"));

		expectRollbackFailure(failure);
		expect(failures(failure)).toEqual(["database is locked", "disk I/O error"]);
		// The database is still there: its sessions read back, and the store writes again.
		failing = false;
		expect(await storage.readText("/sessions/p/kept.jsonl")).toBe("kept\n");
		await storage.writeText("/sessions/p/later.jsonl", "later\n");
		expect(await storage.readText("/sessions/p/later.jsonl")).toBe("later\n");
	} finally {
		await client.end();
	}
});

// If this regresses, the private database's second attempt becomes an excuse to keep a wedged connection: a store
// whose transaction no ROLLBACK ends must still close, in memory as on a file.
it("closes a private database's connection when the second ROLLBACK fails too", async () => {
	let failing = false;
	const { storage, client } = await memoryStore("omp_private_wedged", query => {
		if (!failing) return undefined;
		if (query === "COMMIT") return Promise.reject(sqliteError("database is locked", "SQLITE_BUSY", 5));
		if (query === "ROLLBACK") return Promise.reject(sqliteError("disk I/O error", "SQLITE_IOERR", 10));
		return undefined;
	});
	try {
		failing = true;
		const failure = await rejectionOf(storage.writeText("/sessions/p/wedged.jsonl", "body\n"));

		expectRollbackFailure(failure);
		expect((failure as AggregateError).message).toContain("closed");
		failing = false;
		// The connection is gone, so the next write fails at once instead of joining the open transaction.
		expect(failures(await rejectionOf(storage.writeText("/sessions/p/after.jsonl", "after\n")))).toEqual([
			"Connection closed",
		]);
	} finally {
		await client.end();
	}
});
