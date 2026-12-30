/**
 * A session whose append a MySQL-family store refused because the connection to the server was lost is sent again
 * once another session's write lands on the same store, as one a PostgreSQL store refused is (INFRA-3570). A TCP
 * proxy in front of the server takes it away, so each refusal is the error Bun's client gives for a real loss: the
 * proxy ends every connection and stops listening before the session appends, so the pooled connection the append
 * takes is closed (`ERR_MYSQL_CONNECTION_CLOSED`) and each new one is refused (`ERR_MYSQL_CONNECTION_REFUSED`); or it
 * holds the append's first statement on its way and then does the same, so the append's own connection is the closed
 * one; or it holds that statement and listens again at once, so the server stays up and the closed connection is
 * the only loss the session meets. The proxy listens again, and another session on the same store appends and lands.
 * The control: an append that meets a duplicate key (1062), a server error that is no outage, in the shape Bun's
 * client gives it, is not sent by that landed write, and the session's own next flush writes it.
 *
 * A commit can land with its answer lost: the server took the append, and the client gives a closed connection.
 * The send after it stores the entry once, on a store that claims sessions and on one that claims none (the SDK's
 * default), and sends none of the transcript again: the store reads back the bytes where that append's own
 * transaction found it landing, compares them with what it sent, and sends only the entries it lacks, each told by
 * its id. On a store that claims none another writer may have appended to the file first, so that place is past where
 * the session expects its append; text of more than one byte a character shows the read is by bytes. Two entries
 * whose one commit landed, and a third appended while the session waited, are each stored once. The same holds on
 * PostgreSQL, whose `COMMIT` is a round trip of its own. A read-back that fails refuses the send by name; its cause
 * says whether the session still waits for a landed write. A read-only server (1290) is an outage, sent again once
 * it takes writes. A read-only transaction (1792), which a connection keeps from when it opened while the others land
 * writes, is a permission refusal: no landed write sends it, and the session's own next write does. PostgreSQL's
 * read-only transaction (25006), which a pooled backend keeps while the others take writes, is the same permission
 * refusal: one rule for a read-only state a single connection can keep, on both dialects.
 *
 * An append the server's `max_allowed_packet` cannot hold, which the server would answer by closing the connection,
 * is refused before it is sent, at any size (an append under 64 KiB against a `max_allowed_packet` of 32 KiB too),
 * names both sizes, and no landed write sends it. It is not saved: the refusal says so, the session's close rejects
 * with an error that holds it and its words, and a store opened after a restart does not hold it. Once the server's
 * `max_allowed_packet` is raised, the session's own next write sends it, on a connection that holds the raised
 * value: the store's pooled connections opened before the raise keep the old one. A session sent again and refused
 * again fails on its own: the session whose write landed hears nothing of it.
 *
 * The server is the one `OMP_TEST_SQL_MYSQL_URL` names, MySQL 8 or MariaDB (MySQL 5.7 refuses a store that claims
 * sessions), and for the PostgreSQL rows the one `OMP_TEST_SQL_POSTGRES_URL` names. MySQL 8's shutdown (1053) and
 * idle-timeout (4031) errors, too many connections (1040, 1203), the other read-only error (1836), a full disk or
 * table (1021, 1114), and a connection that is not answered are unit cases (`session-store-write-refusal.test.ts`).
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionStoreOutage, isSessionStoreWriteRefusal } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	TcpProxy,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL?.trim() || undefined;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL?.trim() || undefined;

/** The text of the append the store refuses. */
const REFUSED = "the append the store refused";
/** The text of the refused session's first entry, which only a write of its whole transcript sends again. */
const EARLIER = "refused: stored before the refusal";
/** The text of the refused session's next append. */
const LATER = "the refused session's next append";

/** The codes of `error` and of every error it wraps, as the store's refusal check reads them. */
function codesOf(error: unknown, depth = 0): string[] {
	if (!(error instanceof Error) || depth > 4) return [];
	const own = "code" in error && typeof error.code === "string" ? [error.code] : [];
	const wrapped: unknown[] = error instanceof AggregateError ? error.errors : [error.cause];
	return [...own, ...wrapped.flatMap(inner => codesOf(inner, depth + 1))];
}

/** The server error numbers of `error` and of every error it wraps. */
function errnosOf(error: unknown, depth = 0): unknown[] {
	if (!(error instanceof Error) || depth > 4) return [];
	const own = "errno" in error && error.errno !== undefined ? [error.errno] : [];
	const wrapped: unknown[] = error instanceof AggregateError ? error.errors : [error.cause];
	return [...own, ...wrapped.flatMap(inner => errnosOf(inner, depth + 1))];
}

/** A MySQL server error as Bun's client gives it (measured against MySQL 8.4 and MariaDB 11.8). */
function serverError(errno: number, sqlState: string, message: string): Error {
	return Object.assign(new Error(message), { name: "MySQLError", code: "ERR_MYSQL_SERVER_ERROR", errno, sqlState });
}

/** A duplicate key, as Bun's client gives MySQL's error 1062. */
function duplicateKey(): Error {
	return serverError(1062, "23000", "Duplicate entry '1' for key 'PRIMARY'");
}

/** A lost connection, as Bun's client gives it: a closed connection with no server error number. */
function closedError(): Error {
	return Object.assign(new Error("Connection closed"), { name: "MySQLError", code: "ERR_MYSQL_CONNECTION_CLOSED" });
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

/** Whether `values` binds a string `test` accepts. */
function binds(values: unknown, test: (value: string) => boolean): boolean {
	return Array.isArray(values) && values.some(value => typeof value === "string" && test(value));
}

/** What {@link plannedClient} does to the store's transactions, and what it counts of them. */
interface Plan {
	/** The refused session's file, once known. */
	path?: string;
	/** Transactions still to lose the answer of after they commit, among those that bind {@link REFUSED}. */
	loseAfterCommit: number;
	/** While set, each statement that binds {@link path} fails with it before it is sent. */
	failPath?: () => Error;
	/** Reads of a byte range still to fail with {@link rangeReadError} before they are sent. */
	failRangeReads: number;
	rangeReadError?: () => Error;
	/** Transactions, landed or not, that bound {@link path}, {@link REFUSED}, or {@link EARLIER}. */
	pathTx: number;
	markerTx: number;
	earlierTx: number;
	/** Answers taken away after a commit. */
	lost: number;
	/** The errors the store's transactions threw. */
	thrown: Error[];
}

function newPlan(): Plan {
	return { loseAfterCommit: 0, failRangeReads: 0, pathTx: 0, markerTx: 0, earlierTx: 0, lost: 0, thrown: [] };
}

/**
 * `client`, run as `plan` says: each transaction is counted by what it binds; the first ones that bind
 * {@link REFUSED} commit and then report a lost connection (the server took the append, and its answer did not
 * come); statements that bind the refused file, or read a byte range, can fail before they are sent.
 */
function plannedClient(client: SqlSessionStorageClient, plan: Plan): SqlSessionStorageClient {
	interface Seen {
		path: boolean;
		marker: boolean;
		earlier: boolean;
	}
	const wrap = (executor: SqlSessionStorageTransaction, seen?: Seen): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const bindsPath = plan.path !== undefined && binds(values, value => value === plan.path);
			if (seen) {
				seen.path ||= bindsPath;
				seen.marker ||= binds(values, value => value.includes(REFUSED));
				seen.earlier ||= binds(values, value => value.includes(EARLIER));
			}
			if (bindsPath && plan.failPath) throw plan.failPath();
			// The store's read of a byte range (DialectQueries.readRange), as the read-back of a landed append runs it.
			if (plan.failRangeReads > 0 && query.includes("range_bytes")) {
				plan.failRangeReads--;
				throw (plan.rangeReadError ?? closedError)();
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => wrap(client).unsafe(query, values),
		async transaction(callback) {
			const seen: Seen = { path: false, marker: false, earlier: false };
			try {
				await client.transaction(transaction => callback(wrap(transaction, seen)));
			} catch (err) {
				if (err instanceof Error) plan.thrown.push(err);
				throw err;
			} finally {
				if (seen.path) plan.pathTx++;
				if (seen.marker) plan.markerTx++;
				if (seen.earlier) plan.earlierTx++;
			}
			if (seen.marker && plan.loseAfterCommit > 0) {
				plan.loseAfterCommit--;
				plan.lost++;
				throw closedError();
			}
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => wrap(connection)),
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

/**
 * The first failure `manager` reports from now on (its own write's, before a retry of it can meet another), and how
 * many it reports.
 */
function firstFailure(manager: SessionManager): { error?: Error; count: number; stop: () => void } {
	const seen: { error?: Error; count: number; stop: () => void } = { count: 0, stop: () => undefined };
	seen.stop = manager.onPersistenceError(error => {
		seen.error ??= error;
		seen.count++;
	});
	return seen;
}

async function storedText(db: LeaseDb, file: string): Promise<string> {
	return (await db.row(file))?.content ?? "";
}

function copies(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

/** Let the sends a landed write started run, then wait for every write the store queued. */
async function settled(storage: SqlSessionStorage): Promise<void> {
	await new Promise<void>(resolve => setImmediate(resolve));
	await storage.drain().catch(() => undefined);
	await Bun.sleep(500);
	await storage.drain().catch(() => undefined);
}

/** Run `body` with the server's `max_allowed_packet` set to `bytes`; the store's connections opened after take it. */
async function withMaxPacket<T>(db: LeaseDb, bytes: number, body: () => Promise<T>): Promise<T> {
	const [{ size }] = (await db.sql("SELECT @@GLOBAL.max_allowed_packet AS size")) as Array<{ size: number | string }>;
	await db.sql(`SET GLOBAL max_allowed_packet = ${bytes}`);
	try {
		return await body();
	} finally {
		await db.sql(`SET GLOBAL max_allowed_packet = ${Number(size)}`);
	}
}

/** What another writer appends to the refused session's file, in {@link lostAnswerClaimingNone}. */
const INTERLEAVED = "a line another writer appended";

/**
 * `client` on PostgreSQL, run as `plan` says. The store sends every statement of a write on a reserved connection,
 * and its `COMMIT` alone as the last round trip: each transaction is counted by what it binds when it ends, and the
 * `COMMIT` of one that bound {@link REFUSED}, while {@link Plan.loseAfterCommit} is above 0, runs and then reports a
 * lost connection, as Bun's client gives one.
 */
function losingPgClient(client: SqlSessionStorageClient, plan: Plan): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let seen = { path: false, marker: false };
		return {
			async unsafe(query, values) {
				const file = plan.path;
				seen.path ||= file !== undefined && (query.includes(file) || binds(values, value => value === file));
				seen.marker ||= query.includes(REFUSED) || binds(values, value => value.includes(REFUSED));
				const result = await connection.unsafe(query, values);
				if (!/^\s*(?:COMMIT|ROLLBACK)\s*;?\s*$/i.test(query)) return result;
				const ended = seen;
				seen = { path: false, marker: false };
				if (ended.path) plan.pathTx++;
				if (ended.marker) plan.markerTx++;
				if (ended.marker && /^\s*COMMIT/i.test(query) && plan.loseAfterCommit > 0) {
					plan.loseAfterCommit--;
					plan.lost++;
					throw Object.assign(new Error("Connection closed"), {
						name: "PostgresError",
						code: "ERR_POSTGRES_CONNECTION_CLOSED",
					});
				}
				return result;
			},
		};
	};
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/**
 * `client` on PostgreSQL. While {@link Plan.failPath} is set, each statement that names the refused file (in its text
 * or a bound value) fails with it before it is sent, as on a pooled backend that keeps a read-only state no
 * transaction sets back; the store closes that connection and tries a new one, which refuses too. Each refused
 * statement counts in {@link Plan.pathTx}.
 */
function readOnlyPgClient(client: SqlSessionStorageClient, plan: Plan): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const file = plan.path;
			if (plan.failPath && file !== undefined && (query.includes(file) || binds(values, value => value === file))) {
				plan.pathTx++;
				throw plan.failPath();
			}
			return connection.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => wrap(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** Whether another writer appends to the session's file before its append, in {@link lostAnswerClaimingNone}. */
type Before = "no other writer" | "another writer first";

/**
 * On a store that claims none (the SDK's default), a session's append whose commit lands and whose answer is lost,
 * after another store appended a line to the same file or not (`before`); then another session's write lands, which
 * sends it again, and the session's own next append goes. The append's text holds characters of more than one byte.
 * What the store holds at each step, and what `plan` counted.
 */
async function lostAnswerClaimingNone(
	adapter: "mysql" | "postgres",
	url: string,
	before: Before,
	wrap: (client: SqlSessionStorageClient, plan: Plan) => SqlSessionStorageClient,
): Promise<Record<string, unknown>> {
	await using db = await openLeaseDb(adapter, url);
	const plan = newPlan();
	const storage = await db.open({ wrap: client => wrap(client, plan), lease: STILL, claims: false });
	const refused = await storedSession(db, storage, "refused");
	const other = await storedSession(db, storage, "other");
	const file = refused.getSessionFile() as string;
	if (before === "another writer first") {
		// The session does not know of this line, so its append lands past where it expects it.
		const second = await db.open({ lease: STILL, claims: false });
		await second.refresh({ paths: [file] });
		await second
			.openWriter(file)
			.append(
				`${JSON.stringify({ type: "custom", id: "feedface", parentId: null, customType: "another-writer", data: INTERLEAVED })}\n`,
			);
		await second.drain(file);
	}
	const interleavedBefore = copies(await storedText(db, file), INTERLEAVED);
	plan.path = file;
	plan.loseAfterCommit = 1;
	const failure = firstFailure(refused);
	refused.appendMessage(userTurn(`${REFUSED} \u03c0\u{1F30D}`));
	await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
	const atFailure = copies(await storedText(db, file), REFUSED);
	const pathTx = plan.pathTx;
	other.appendMessage(userTurn("other: a write that lands"));
	await other.flush();
	await until(() => plan.pathTx > pathTx, 10_000, { what: "the refused session sent again" });
	await settled(storage);
	const afterOther = copies(await storedText(db, file), REFUSED);
	refused.appendMessage(userTurn(LATER));
	const flushed = await refused.flush().then(
		() => "flushed",
		(error: unknown) => `rejected: ${codesOf(error).join(",")}`,
	);
	const text = await storedText(db, file);
	failure.stop();
	const result = {
		lost: plan.lost,
		closed: codesOf(failure.error).find(code => code.endsWith("_CONNECTION_CLOSED")),
		interleavedBefore,
		atFailure,
		afterOther,
		flushed,
		copies: copies(text, REFUSED),
		interleaved: copies(text, INTERLEAVED),
		laterOnce: copies(text, LATER),
		inOther: copies(await storedText(db, other.getSessionFile() as string), REFUSED),
	};
	await other.close();
	await refused.close();
	return result;
}

/** What {@link lostAnswerClaimingNone} finds when every entry is stored once. */
function storedOnce(before: Before, closed: string): Record<string, unknown> {
	const interleaved = before === "another writer first" ? 1 : 0;
	return {
		lost: 1,
		closed,
		interleavedBefore: interleaved,
		atFailure: 1,
		afterOther: 1,
		flushed: "flushed",
		copies: 1,
		interleaved,
		laterOnce: 1,
		inOther: 0,
	};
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

	it("sends again an append whose connection alone was closed, the server up, once another session's write lands", async () => {
		await using db = await openLeaseDb("mysql", url);
		const proxy = TcpProxy.for(url);
		try {
			const storage = await db.open({ dsn: proxy.urlFor(url), lease: STILL });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			proxy.freeze();
			refused.appendMessage(userTurn(REFUSED));
			await until(() => proxy.queuedToUpstreamBytes() > 0, 10_000, { what: "the append held on its way" });
			// Every connection through the proxy ends, and the proxy listens again at once: the server is up, so a
			// new connection is never refused, and the closed one is the only loss the session meets.
			proxy.cut();
			proxy.restore();
			await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
			// The control: nothing but another session's landed write sends it. A while passes with nothing else
			// written, and it is still not stored.
			await Bun.sleep(2500);
			const storedBeforeOther = (await storedText(db, file)).includes(REFUSED);
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			let storedAfterOther = true;
			await until(async () => (await storedText(db, file)).includes(REFUSED), 10_000, {
				what: "the refused append sent again after the other session's write",
			}).catch(() => {
				storedAfterOther = false;
			});
			failure.stop();
			expect({
				codes: codesOf(failure.error).filter(code => code.startsWith("ERR_")),
				storedBeforeOther,
				storedAfterOther,
				copies: copies(await storedText(db, file), REFUSED),
				failures: failure.count,
			}).toEqual({
				codes: ["ERR_MYSQL_CONNECTION_CLOSED"],
				storedBeforeOther: false,
				storedAfterOther: true,
				copies: 1,
				failures: 1,
			});
			await other.close();
			await refused.close();
		} finally {
			proxy.stop();
		}
	}, 60_000);

	for (const claims of [true, false] as const) {
		it(`stores once an append whose commit landed and whose answer was lost, and sends none of the transcript again (${claims ? "a store that claims sessions" : "a store that claims none, the SDK's default"})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const plan = newPlan();
			const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL, claims });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			plan.path = file;
			const failure = firstFailure(refused);
			plan.loseAfterCommit = 1;
			refused.appendMessage(userTurn(REFUSED));
			await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
			// The commit landed: the store holds the entry, though the session was told its write failed.
			const atFailure = copies(await storedText(db, file), REFUSED);
			const pathTx = plan.pathTx;
			const earlierTx = plan.earlierTx;
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			await until(() => plan.pathTx > pathTx, 10_000, { what: "the refused session sent again" });
			await settled(storage);
			const afterOther = copies(await storedText(db, file), REFUSED);
			const flushed = await refused.flush().then(
				() => "flushed",
				(error: unknown) => `rejected: ${codesOf(error).join(",")} ${error instanceof Error ? error.message : ""}`,
			);
			refused.appendMessage(userTurn(LATER));
			await refused.flush();
			const text = await storedText(db, file);
			failure.stop();
			expect({
				lost: plan.lost,
				first: codesOf(failure.error)[0],
				atFailure,
				afterOther,
				flushed,
				afterLater: copies(text, REFUSED),
				laterOnce: copies(text, LATER),
				laterAfter: text.indexOf(LATER) > text.indexOf(REFUSED),
				transcriptSentAgain: plan.earlierTx - earlierTx,
				failures: failure.count,
			}).toEqual({
				lost: 1,
				first: "ERR_MYSQL_CONNECTION_CLOSED",
				atFailure: 1,
				afterOther: 1,
				flushed: "flushed",
				afterLater: 1,
				laterOnce: 1,
				laterAfter: true,
				transcriptSentAgain: 0,
				failures: 1,
			});
			await other.close();
			await refused.close();
		}, 60_000);
	}

	for (const before of ["no other writer", "another writer first"] as const) {
		it(`stores once an append whose commit landed and whose answer was lost, read back where it landed (a store that claims none; ${before})`, async () => {
			expect(await lostAnswerClaimingNone("mysql", url, before, plannedClient)).toEqual(
				storedOnce(before, "ERR_MYSQL_CONNECTION_CLOSED"),
			);
		}, 60_000);
	}

	it("stores each entry once when the one commit of two entries landed with its answer lost and a third was appended while the session waited (a store that claims none)", async () => {
		await using db = await openLeaseDb("mysql", url);
		const plan = newPlan();
		const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL, claims: false });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		plan.path = file;
		const failure = firstFailure(refused);
		plan.loseAfterCommit = 1;
		refused.appendMessage(userTurn(`${REFUSED} one`));
		refused.appendMessage(userTurn(`${REFUSED} two`));
		await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
		const atFailure = await storedText(db, file);
		refused.appendMessage(userTurn(`${REFUSED} three`));
		other.appendMessage(userTurn("other: a write that lands"));
		await other.flush();
		await settled(storage);
		const flushed = await refused.flush().then(
			() => "flushed",
			(error: unknown) => `rejected: ${codesOf(error).join(",")}`,
		);
		const text = await storedText(db, file);
		failure.stop();
		expect({
			lost: plan.lost,
			oneAtFailure: copies(atFailure, `${REFUSED} one`),
			flushed,
			one: copies(text, `${REFUSED} one`),
			two: copies(text, `${REFUSED} two`),
			three: copies(text, `${REFUSED} three`),
		}).toEqual({ lost: 1, oneAtFailure: 1, flushed: "flushed", one: 1, two: 1, three: 1 });
		await other.close();
		await refused.close();
	}, 60_000);

	it("stores each entry once when the send after a lost answer, which holds only the entry the store lacks, loses its answer too (a store that claims none)", async () => {
		await using db = await openLeaseDb("mysql", url);
		const plan = newPlan();
		const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL, claims: false });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		plan.path = file;
		const failure = firstFailure(refused);
		plan.loseAfterCommit = 1;
		refused.appendMessage(userTurn(`${REFUSED} one`));
		await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
		// Nothing of the refused session's file is sent while the second entry joins the first: a send fails before
		// any statement of it goes.
		plan.failPath = closedError;
		refused.appendMessage(userTurn(`${REFUSED} two`));
		await Bun.sleep(200);
		plan.failPath = undefined;
		// The send another session's write starts holds both entries; the store holds the first, so it sends the
		// second alone, and that commit lands with its answer lost too.
		plan.loseAfterCommit = 1;
		other.appendMessage(userTurn("other: a write that lands"));
		await other.flush();
		await until(() => plan.lost === 2, 10_000, { what: "the second lost answer" });
		await settled(storage);
		const afterSecond = await storedText(db, file);
		const flushed = await refused.flush().then(
			() => "flushed",
			(error: unknown) => `rejected: ${codesOf(error).join(",")}`,
		);
		const text = await storedText(db, file);
		failure.stop();
		expect({
			lost: plan.lost,
			oneAfterSecond: copies(afterSecond, `${REFUSED} one`),
			twoAfterSecond: copies(afterSecond, `${REFUSED} two`),
			flushed,
			one: copies(text, `${REFUSED} one`),
			two: copies(text, `${REFUSED} two`),
		}).toEqual({ lost: 2, oneAfterSecond: 1, twoAfterSecond: 1, flushed: "flushed", one: 1, two: 1 });
		await other.close();
		await refused.close();
	}, 60_000);

	for (const fault of ["closed", "killed"] as const) {
		it(`refuses by name a send whose read-back of a landed append fails (${fault === "closed" ? "its connection lost, an outage" : "a killed query (1317), no outage"}), and stores the entry once`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const plan = newPlan();
			const storage = await db.open({
				wrap: client => plannedClient(client, plan),
				lease: STILL,
				claims: false,
			});
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			plan.path = file;
			const failure = firstFailure(refused);
			plan.loseAfterCommit = 1;
			refused.appendMessage(userTurn(REFUSED));
			await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
			// The send that the other session's write starts reads back what the store holds, and that read fails once.
			plan.rangeReadError =
				fault === "closed" ? closedError : () => serverError(1317, "70100", "Query execution was interrupted");
			plan.failRangeReads = 1;
			const thrown = plan.thrown.length;
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			await until(() => plan.failRangeReads === 0, 10_000, { what: "the refused session's read-back" });
			await settled(storage);
			const refusal = plan.thrown.slice(thrown).find(error => error.name === "SessionAppendUnverifiedError");
			const afterFault = copies(await storedText(db, file), REFUSED);
			// A read-back refused by an outage leaves the session waiting for the next landed write; one refused by
			// any other error leaves it to its own next write.
			const pathTx = plan.pathTx;
			other.appendMessage(userTurn("other: a second write that lands"));
			await other.flush();
			await settled(storage);
			const sentBySecond = plan.pathTx > pathTx;
			const flushed = await refused.flush().then(
				() => "flushed",
				() => "rejected",
			);
			failure.stop();
			expect({
				refusal: refusal?.name,
				cause: fault === "closed" ? codesOf(refusal?.cause)[0] : errnosOf(refusal?.cause)[0],
				// The driver's words stay in the cause: a log keeps the store's own text only.
				driverTextInMessage: refusal?.message.includes(
					fault === "closed" ? "Connection closed" : "Query execution was interrupted",
				),
				outage: isSessionStoreOutage(refusal),
				afterFault,
				sentBySecond,
				flushed,
				copies: copies(await storedText(db, file), REFUSED),
			}).toEqual({
				refusal: "SessionAppendUnverifiedError",
				cause: fault === "closed" ? "ERR_MYSQL_CONNECTION_CLOSED" : 1317,
				driverTextInMessage: false,
				outage: fault === "closed",
				afterFault: 1,
				sentBySecond: fault === "closed",
				flushed: "flushed",
				copies: 1,
			});
			await other.close();
			await refused.close();
		}, 60_000);
	}

	it("refuses before sending an append the server's max_allowed_packet cannot hold, names both sizes, and sends it on no landed write", async () => {
		await using db = await openLeaseDb("mysql", url);
		const [{ size }] = (await db.sql("SELECT @@GLOBAL.max_allowed_packet AS size")) as Array<{
			size: number | string;
		}>;
		// The store's connections open after this, so they take it.
		const packet = 256 * 1024;
		await db.sql(`SET GLOBAL max_allowed_packet = ${packet}`);
		try {
			const plan = newPlan();
			const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			// The control: an append just under the bound lands. Its quotes take two bytes each in the JSON line, and
			// one statement carries the line as one value, so its packet holds what the line holds.
			const near = `${'"'.repeat(120_000)} the append under the bound`;
			refused.appendMessage(userTurn(near));
			await refused.flush();
			const nearStored = (await storedText(db, file)).includes("the append under the bound");

			refused.appendMessage(userTurn(`${"x".repeat(300_000)} ${REFUSED}`));
			const flushed = await refused.flush().then(
				() => "flushed",
				() => "rejected",
			);
			const sentAtFailure = plan.markerTx;
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			await settled(storage);
			other.appendMessage(userTurn("other: a second write that lands"));
			await other.flush();
			await settled(storage);
			const error = failure.error as (Error & { bytes?: number; maxAllowedPacket?: number }) | undefined;
			failure.stop();
			expect({
				nearStored,
				flushed,
				name: error?.name,
				maxAllowedPacket: error?.maxAllowedPacket,
				over: (error?.bytes ?? 0) > packet,
				namesBoth: error?.message.includes(`${error.bytes} bytes`) && error.message.includes(`${packet} bytes`),
				outage: isSessionStoreOutage(error),
				sentAtFailure,
				sentByLandedWrites: plan.markerTx - sentAtFailure,
				stored: (await storedText(db, file)).includes(REFUSED),
				failures: failure.count,
			}).toEqual({
				nearStored: true,
				flushed: "rejected",
				name: "SessionWriteTooLargeError",
				maxAllowedPacket: packet,
				over: true,
				namesBoth: true,
				outage: false,
				sentAtFailure: 0,
				sentByLandedWrites: 0,
				stored: false,
				failures: 1,
			});
			await other.close();
			await refused.close().catch(() => undefined);
		} finally {
			await db.sql(`SET GLOBAL max_allowed_packet = ${Number(size)}`);
		}
	}, 60_000);

	it("refuses by name, before sending, an append under 64 KiB that a max_allowed_packet of 32 KiB cannot hold, and sends it on no landed write", async () => {
		await using db = await openLeaseDb("mysql", url);
		const packet = 32 * 1024;
		await withMaxPacket(db, packet, async () => {
			const plan = newPlan();
			const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL, claims: false });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			// The control: an append well under the bound lands.
			refused.appendMessage(userTurn(`control ${"c".repeat(4096)}`));
			await refused.flush();
			const controlStored = (await storedText(db, file)).includes("control cccc");
			refused.appendMessage(userTurn(`${REFUSED} ${"x".repeat(48 * 1024)}`));
			const flushed = await refused.flush().then(
				() => "flushed",
				() => "rejected",
			);
			const sentAtFailure = plan.markerTx;
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			await settled(storage);
			const error = failure.error as (Error & { maxAllowedPacket?: number }) | undefined;
			failure.stop();
			expect({
				controlStored,
				flushed,
				name: error?.name,
				codes: codesOf(error),
				maxAllowedPacket: error?.maxAllowedPacket,
				sentAtFailure,
				sentByLandedWrite: plan.markerTx - sentAtFailure,
				otherStored: (await storedText(db, other.getSessionFile() as string)).includes("other: a write that lands"),
				stored: (await storedText(db, file)).includes(REFUSED),
			}).toEqual({
				controlStored: true,
				flushed: "rejected",
				name: "SessionWriteTooLargeError",
				codes: [],
				maxAllowedPacket: packet,
				sentAtFailure: 0,
				sentByLandedWrite: 0,
				otherStored: true,
				stored: false,
			});
			await other.close();
			await refused.close().catch(() => undefined);
		});
	}, 60_000);

	it("sends an append refused for max_allowed_packet once the server's max_allowed_packet is raised, on a connection opened after the raise, and stores it once", async () => {
		await using db = await openLeaseDb("mysql", url);
		const packet = 256 * 1024;
		await withMaxPacket(db, packet, async () => {
			// The store's pooled connections open now, and keep this value after the raise.
			const storage = await db.open({ lease: STILL });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			refused.appendMessage(userTurn(`${"x".repeat(300_000)} ${REFUSED}`));
			const flushedBefore = await refused.flush().then(
				() => "flushed",
				() => "rejected",
			);
			const before = failure.error as (Error & { maxAllowedPacket?: number }) | undefined;
			await db.sql("SET GLOBAL max_allowed_packet = 67108864");
			// Another session's landed write does not send it: the refusal is no outage.
			other.appendMessage(userTurn("other: a write after the raise"));
			await other.flush();
			await settled(storage);
			const sentByOther = (await storedText(db, file)).includes(REFUSED);
			// The session's own next write does, as the refusal says.
			refused.appendMessage(userTurn(LATER));
			const flushedAfter = await refused.flush().then(
				() => "flushed",
				(error: unknown) =>
					`rejected: ${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`,
			);
			const text = await storedText(db, file);
			failure.stop();
			expect({
				flushedBefore,
				name: before?.name,
				maxAllowedPacket: before?.maxAllowedPacket,
				otherStored: (await storedText(db, other.getSessionFile() as string)).includes(
					"other: a write after the raise",
				),
				sentByOther,
				flushedAfter,
				copies: copies(text, REFUSED),
				laterOnce: copies(text, LATER),
				failures: failure.count,
			}).toEqual({
				flushedBefore: "rejected",
				name: "SessionWriteTooLargeError",
				maxAllowedPacket: packet,
				otherStored: true,
				sentByOther: false,
				flushedAfter: "flushed",
				copies: 1,
				laterOnce: 1,
				failures: 1,
			});
			await other.close();
			await refused.close();
		});
	}, 120_000);

	it("names an append refused for max_allowed_packet as not saved, at the refusal and at the session's close, and a store opened after a restart does not hold it", async () => {
		await using db = await openLeaseDb("mysql", url);
		await withMaxPacket(db, 256 * 1024, async () => {
			const storage = await db.open({ lease: STILL });
			const refused = await storedSession(db, storage, "refused");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			refused.appendMessage(userTurn(`${"x".repeat(300_000)} ${REFUSED}`));
			await refused.flush().catch(() => undefined);
			// The close tries the kept entry once more, and rejects: nothing but this process holds it. Its error may
			// wrap the refusal (the close's repair is refused too); its message carries the refusal's words.
			const atClose = await rejection(refused.close());
			failure.stop();
			// A restart: a new store, and the session opened on it, read the file from the database alone.
			const reopened = await SessionManager.open(file, path.dirname(file), await db.open({ claims: false }), {
				suppressBreadcrumb: true,
			});
			const turns = reopened
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				)
				.map(content => JSON.stringify(content));
			const named = (error: unknown, depth = 0): boolean =>
				error instanceof Error &&
				depth < 5 &&
				(error.name === "SessionWriteTooLargeError" ||
					(error instanceof AggregateError ? error.errors : [error.cause]).some(inner => named(inner, depth + 1)));
			const notice = (error: unknown) =>
				error instanceof Error
					? {
							named: named(error),
							notSaved: error.message.includes("was not saved"),
							lostOnExit: error.message.includes("lost if the process exits"),
						}
					: error;
			expect({
				atRefusal: failure.error?.name,
				atRefusalNotice: notice(failure.error),
				atClose: notice(atClose),
				earlier: turns.some(turn => turn.includes(EARLIER)),
				refused: turns.some(turn => turn.includes(REFUSED)),
			}).toEqual({
				atRefusal: "SessionWriteTooLargeError",
				atRefusalNotice: { named: true, notSaved: true, lostOnExit: true },
				atClose: { named: true, notSaved: true, lostOnExit: true },
				earlier: true,
				refused: false,
			});
			await reopened.close();
		});
	}, 60_000);

	it("sends again an append a read-only server refused (1290), once the server takes writes and another session's write lands", async () => {
		await using db = await openLeaseDb("mysql", url);
		// `read_only` binds every login without the right to write past it (SUPER, CONNECTION_ADMIN, MariaDB's
		// READ ONLY ADMIN): the store logs in as one, with every right on the database alone.
		const user = `omp_ro_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const password = crypto.randomUUID().replaceAll("-", "");
		const database = decodeURIComponent(new URL(url).pathname.slice(1));
		await db.sql(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
		try {
			await db.sql(`GRANT ALL ON \`${database}\`.* TO '${user}'@'%'`);
			const login = new URL(url);
			login.username = user;
			login.password = password;
			const storage = await db.open({ dsn: login.toString(), lease: STILL });
			const refused = await storedSession(db, storage, "refused");
			const other = await storedSession(db, storage, "other");
			const file = refused.getSessionFile() as string;
			const failure = firstFailure(refused);
			await db.sql("SET GLOBAL read_only = ON");
			let flushed: string;
			try {
				refused.appendMessage(userTurn(REFUSED));
				flushed = await refused.flush().then(
					() => "flushed",
					() => "rejected",
				);
			} finally {
				await db.sql("SET GLOBAL read_only = OFF");
			}
			expect({
				flushed,
				errno: errnosOf(failure.error)[0],
				outage: isSessionStoreOutage(failure.error),
				stored: (await storedText(db, file)).includes(REFUSED),
			}).toEqual({ flushed: "rejected", errno: 1290, outage: true, stored: false });
			// The refused session writes nothing of its own from here: the other session's write sends it.
			other.appendMessage(userTurn("other: a write that lands"));
			await other.flush();
			await until(async () => (await storedText(db, file)).includes(REFUSED), 10_000, {
				what: "the refused append sent again after the other session's write",
			});
			failure.stop();
			expect(copies(await storedText(db, file), REFUSED)).toBe(1);
			await other.close();
			await refused.close();
		} finally {
			await db.sql(`DROP USER '${user}'@'%'`);
		}
	}, 60_000);

	it("refuses by name a write a read-only transaction refused (1792), a permission refusal that no other session's landed write sends, and its own next write stores it once", async () => {
		await using db = await openLeaseDb("mysql", url);
		const plan = newPlan();
		const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL, claims: false });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		plan.path = file;
		// Every statement of the refused session's file fails before it is sent, as on a connection that kept
		// transaction_read_only from when it opened, while the store takes the other session's writes.
		plan.failPath = () => serverError(1792, "25006", "Cannot execute statement in a READ ONLY transaction.");
		const failure = firstFailure(refused);
		refused.appendMessage(userTurn(REFUSED));
		await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
		const pathTx = plan.pathTx;
		for (const n of [1, 2]) {
			other.appendMessage(userTurn(`other: write ${n} that lands`));
			await other.flush();
			await settled(storage);
		}
		const otherText = await storedText(db, other.getSessionFile() as string);
		const sentByLandedWrites = plan.pathTx - pathTx;
		plan.failPath = undefined;
		refused.appendMessage(userTurn(LATER));
		const flushed = await refused.flush().then(
			() => "flushed",
			(error: unknown) => `rejected: ${error instanceof Error ? error.name : String(error)}`,
		);
		const text = await storedText(db, file);
		failure.stop();
		expect({
			errno: errnosOf(failure.error)[0],
			refusal: isSessionStoreWriteRefusal(failure.error),
			outage: isSessionStoreOutage(failure.error),
			otherLanded:
				otherText.includes("other: write 1 that lands") && otherText.includes("other: write 2 that lands"),
			sentByLandedWrites,
			flushed,
			copies: copies(text, REFUSED),
			laterOnce: copies(text, LATER),
		}).toEqual({
			errno: 1792,
			refusal: true,
			outage: false,
			otherLanded: true,
			sentByLandedWrites: 0,
			flushed: "flushed",
			copies: 1,
			laterOnce: 1,
		});
		await other.close();
		await refused.close();
	}, 60_000);

	it("after another session's write lands and the refused session's send is refused again, the other session hears nothing of it", async () => {
		await using db = await openLeaseDb("mysql", url);
		const plan = newPlan();
		const storage = await db.open({ wrap: client => plannedClient(client, plan), lease: STILL });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		plan.path = file;
		const refusedFailure = firstFailure(refused);
		const otherFailure = firstFailure(other);
		// Every statement of the refused session's file fails before it is sent, as a lost connection: the store
		// refuses that session's writes and takes the other's.
		plan.failPath = closedError;
		refused.appendMessage(userTurn(REFUSED));
		await until(() => refusedFailure.error !== undefined, 15_000, { what: "the refused append's failure" });
		const pathTx = plan.pathTx;
		other.appendMessage(userTurn("other: a write that lands"));
		await other.flush();
		await until(() => plan.pathTx > pathTx, 10_000, { what: "the refused session sent again, and refused again" });
		// The refused send settles; no drain of the whole store runs, which would take its failure.
		await Bun.sleep(500);
		const otherFlushed = await other.flush().then(
			() => "flushed",
			(error: unknown) => `rejected: ${codesOf(error).join(",")}`,
		);
		const otherFailures = otherFailure.count;
		plan.failPath = undefined;
		// The other session's next write lands, and sends the refused session once more, which lands now.
		other.appendMessage(userTurn("other: a second write that lands"));
		await other.flush();
		await until(async () => (await storedText(db, file)).includes(REFUSED), 10_000, {
			what: "the refused append sent again after the other session's second write",
		});
		refusedFailure.stop();
		otherFailure.stop();
		expect({
			otherFlushed,
			otherFailures,
			copies: copies(await storedText(db, file), REFUSED),
		}).toEqual({ otherFlushed: "flushed", otherFailures: 0, copies: 1 });
		await other.close();
		await refused.close();
	}, 60_000);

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

describe.skipIf(!POSTGRES_URL)("a session a PostgreSQL store refused", () => {
	const url = POSTGRES_URL ?? "";

	for (const before of ["no other writer", "another writer first"] as const) {
		it(`stores once an append whose COMMIT landed and whose answer was lost, read back where it landed (a store that claims none; ${before})`, async () => {
			expect(await lostAnswerClaimingNone("postgres", url, before, losingPgClient)).toEqual(
				storedOnce(before, "ERR_POSTGRES_CONNECTION_CLOSED"),
			);
		}, 60_000);
	}

	it("refuses by name a write a read-only transaction refused (25006), a permission refusal that no other session's landed write sends, and its own next write stores it once", async () => {
		await using db = await openLeaseDb("postgres", url);
		const plan = newPlan();
		const storage = await db.open({ wrap: client => readOnlyPgClient(client, plan), lease: STILL, claims: false });
		const refused = await storedSession(db, storage, "refused");
		const other = await storedSession(db, storage, "other");
		const file = refused.getSessionFile() as string;
		plan.path = file;
		// Every statement that names the refused session's file fails before it is sent, in the shape Bun's client gives
		// PostgreSQL's 25006, while the store takes the other session's writes.
		plan.failPath = () =>
			Object.assign(new Error("cannot execute INSERT in a read-only transaction"), {
				name: "PostgresError",
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "25006",
				severity: "ERROR",
			});
		const failure = firstFailure(refused);
		refused.appendMessage(userTurn(REFUSED));
		await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
		await settled(storage);
		const pathTx = plan.pathTx;
		for (const n of [1, 2]) {
			other.appendMessage(userTurn(`other: write ${n} that lands`));
			await other.flush();
			await settled(storage);
		}
		const otherText = await storedText(db, other.getSessionFile() as string);
		const sentByLandedWrites = plan.pathTx - pathTx;
		plan.failPath = undefined;
		refused.appendMessage(userTurn(LATER));
		const flushed = await refused.flush().then(
			() => "flushed",
			(error: unknown) => `rejected: ${error instanceof Error ? error.name : String(error)}`,
		);
		const text = await storedText(db, file);
		failure.stop();
		expect({
			errno: errnosOf(failure.error)[0],
			refusal: isSessionStoreWriteRefusal(failure.error),
			outage: isSessionStoreOutage(failure.error),
			otherLanded:
				otherText.includes("other: write 1 that lands") && otherText.includes("other: write 2 that lands"),
			sentByLandedWrites,
			flushed,
			copies: copies(text, REFUSED),
			laterOnce: copies(text, LATER),
		}).toEqual({
			errno: "25006",
			refusal: true,
			outage: false,
			otherLanded: true,
			sentByLandedWrites: 0,
			flushed: "flushed",
			copies: 1,
			laterOnce: 1,
		});
		await other.close();
		await refused.close();
	}, 60_000);
});
