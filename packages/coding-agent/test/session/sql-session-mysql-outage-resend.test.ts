/**
 * A session whose append a MySQL-family store refused because the connection to the server was lost is sent again
 * once another session's write lands on the same store, as one a PostgreSQL store refused is (INFRA-3570). A TCP
 * proxy in front of the server takes it away, so each refusal is the error Bun's client gives for a real loss: the
 * proxy ends every connection and stops listening before the session appends, so the pooled connection the append
 * takes is closed (`ERR_MYSQL_CONNECTION_CLOSED`) and each new one is refused (`ERR_MYSQL_CONNECTION_REFUSED`); or it
 * holds the append's first statement on its way and then does the same, so the append's own connection is the closed
 * one. The proxy listens again, and another session on the same store appends and lands. The control: an append
 * that meets a duplicate key (1062), a server error that is no outage, in the shape Bun's client gives it, is not
 * sent by that landed write, and the session's own next flush writes it. The server is the one
 * `OMP_TEST_SQL_MYSQL_URL` names, MySQL 8 or MariaDB (MySQL 5.7 refuses a store that claims sessions). MySQL 8's
 * shutdown (1053) and idle-timeout (4031) errors and a connection that is not answered are unit cases
 * (`session-store-write-refusal.test.ts`).
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	TcpProxy,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL?.trim() || undefined;

/** The text of the append the store refuses. */
const REFUSED = "the append the store refused";

/** The codes of `error` and of every error it wraps, as the store's refusal check reads them. */
function codesOf(error: unknown, depth = 0): string[] {
	if (!(error instanceof Error) || depth > 4) return [];
	const own = "code" in error && typeof error.code === "string" ? [error.code] : [];
	const wrapped: unknown[] = error instanceof AggregateError ? error.errors : [error.cause];
	return [...own, ...wrapped.flatMap(inner => codesOf(inner, depth + 1))];
}

/** A duplicate key, as Bun's client gives MySQL's error 1062 (measured against MySQL 8.4 and MariaDB 11.8). */
function duplicateKey(): Error {
	return Object.assign(new Error("Duplicate entry '1' for key 'PRIMARY'"), {
		name: "MySQLError",
		code: "ERR_MYSQL_SERVER_ERROR",
		errno: 1062,
		sqlState: "23000",
	});
}

/** `client`, every statement of which fails with `failing.error()` while that is set, before it is sent. */
function failingClient(client: SqlSessionStorageClient, failing: { error?: () => Error }): SqlSessionStorageClient {
	const check = () => {
		if (failing.error) throw failing.error();
	};
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			check();
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		async unsafe(query, values) {
			check();
			return client.unsafe(query, values);
		},
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** `client`, which notes the code of each MySQL loss its statements, transactions and reserved connections meet. */
function recordingClient(client: SqlSessionStorageClient, codes: string[]): SqlSessionStorageClient {
	const noted = async <T>(work: () => Promise<T>): Promise<T> => {
		try {
			return await work();
		} catch (err) {
			codes.push(...codesOf(err).filter(code => code.startsWith("ERR_MYSQL_")));
			throw err;
		}
	};
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => noted(() => executor.unsafe(query, values)),
	});
	const { reserve } = reserveWrapped(client, wrap);
	return {
		options: client.options,
		unsafe: (query, values) => noted(() => client.unsafe(query, values)),
		transaction: callback => noted(() => client.transaction(transaction => callback(wrap(transaction)))),
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve ? { reserve: () => noted(reserve) } : {}),
	};
}

/** A new session on `storage` with one entry stored. */
async function storedSession(db: LeaseDb, storage: SqlSessionStorage, name: string): Promise<SessionManager> {
	const manager = SessionManager.create(db.dir.path(), db.dir.join(name), storage, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn(`${name}: stored before the refusal`));
	await manager.ensureOnDisk();
	await manager.flush();
	return manager;
}

/** The first failure `manager` reports from now on: its own write's, before a retry of it can meet another. */
function firstFailure(manager: SessionManager): { error?: Error; stop: () => void } {
	const seen: { error?: Error; stop: () => void } = { stop: () => undefined };
	seen.stop = manager.onPersistenceError(error => {
		seen.error ??= error;
	});
	return seen;
}

async function storedText(db: LeaseDb, file: string): Promise<string> {
	return (await db.row(file))?.content ?? "";
}

describe.skipIf(!MYSQL_URL)("a session a MySQL-family store refused, and another session's landed write", () => {
	const url = MYSQL_URL ?? "";

	for (const loss of ["down", "in flight"] as const) {
		it(`sends again an append whose connection was lost (${loss === "down" ? "the server down" : "the append in flight"})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const proxy = TcpProxy.for(url);
			try {
				const codes: string[] = [];
				const storage = await db.open({
					dsn: proxy.urlFor(url),
					lease: STILL,
					wrap: client => recordingClient(client, codes),
				});
				const refused = await storedSession(db, storage, "refused");
				const other = await storedSession(db, storage, "other");
				const file = refused.getSessionFile() as string;
				const failure = firstFailure(refused);
				codes.length = 0;
				if (loss === "down") {
					proxy.cut();
					refused.appendMessage(userTurn(REFUSED));
				} else {
					// The append's first statement goes on a connection the pool holds open, and waits in the proxy.
					proxy.freeze();
					refused.appendMessage(userTurn(REFUSED));
					await until(() => proxy.queuedToUpstreamBytes() > 0, 10_000, { what: "the append held on its way" });
					proxy.cut();
				}
				// The flush reports the refusal while the server is still away.
				const flushed = await refused.flush().then(
					() => "flushed",
					() => "rejected",
				);
				proxy.restore();
				failure.stop();
				expect({
					first: codesOf(failure.error).find(code => code.startsWith("ERR_MYSQL_")),
					refusedMet: loss === "down" ? codes.includes("ERR_MYSQL_CONNECTION_REFUSED") : undefined,
					flushed,
					stored: (await storedText(db, file)).includes(REFUSED),
				}).toEqual({
					// Down, the append takes a pooled connection the proxy closed or opens a new one that it refuses, and
					// every connection after it is refused until the proxy listens again. In flight, its own connection
					// is closed under it; whether the flush tries again while the server is away is the session's own
					// pacing, which this row leaves alone.
					first:
						loss === "down"
							? expect.stringMatching(/^ERR_MYSQL_CONNECTION_(?:CLOSED|REFUSED)$/)
							: "ERR_MYSQL_CONNECTION_CLOSED",
					refusedMet: loss === "down" ? true : undefined,
					flushed: "rejected",
					stored: false,
				});

				// The refused session writes nothing of its own from here: the other session's write sends it.
				other.appendMessage(userTurn("other: a write that lands"));
				await other.flush();
				await until(async () => (await storedText(db, file)).includes(REFUSED), 10_000, {
					what: "the refused append sent again after the other session's write",
				});
				await other.close();
				await refused.close();
			} finally {
				proxy.stop();
			}
		}, 60_000);
	}

	it("does not send an append that met a duplicate key (1062), which is no outage, on that write", async () => {
		await using db = await openLeaseDb("mysql", url);
		const failing: { error?: () => Error } = {};
		const storage = await db.open({ wrap: client => failingClient(client, failing), lease: STILL });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		const failure = firstFailure(refused);
		failing.error = duplicateKey;
		refused.appendMessage(userTurn(REFUSED));
		const flushed = await refused.flush().then(
			() => "flushed",
			() => "rejected",
		);
		failing.error = undefined;
		failure.stop();
		expect({
			errno: failure.error && "errno" in failure.error ? failure.error.errno : undefined,
			flushed,
			stored: (await storedText(db, file)).includes(REFUSED),
		}).toEqual({ errno: 1062, flushed: "rejected", stored: false });

		other.appendMessage(userTurn("other: a write that lands"));
		await other.flush();
		// A send that write starts is on the store's queue once the write has returned (`#storeAccepted`).
		await new Promise<void>(resolve => setImmediate(resolve));
		await storage.drain();
		expect((await storedText(db, file)).includes(REFUSED)).toBe(false);
		// The session kept the entry, and its own next flush writes it.
		await refused.flush();
		expect((await storedText(db, file)).includes(REFUSED)).toBe(true);
		await other.close();
		await refused.close();
	}, 60_000);
});
