/**
 * A session whose append a MySQL-family store refused because the connection to the server was lost is sent again
 * once another session's write lands on the same store, as one a PostgreSQL store refused is (INFRA-3570). A TCP
 * proxy in front of the server takes it away, so each refusal is the error Bun's client gives for a real loss: the
 * proxy ends every connection and stops listening a moment before the session appends, so the client has dropped its
 * pooled connections and each new one is refused (`ERR_MYSQL_CONNECTION_REFUSED`); or it holds the append's first
 * statement on its way and then does the same, so the append's own connection is closed under it
 * (`ERR_MYSQL_CONNECTION_CLOSED`); or it holds that statement and listens again at once, so the server stays up and
 * the closed connection is the only loss the session meets. The proxy listens again, and another session on the same
 * store appends and lands.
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
 * Each line such an append sent keeps a receipt in the store, on both dialects: a later append that starts with such
 * lines leaves out those its own file holds as a whole line in the same bytes, where the line landed or anywhere in
 * the file, after another writer appended to it, rewrote it or renamed it, and after another file's append of the same
 * line; the bytes the index counted twice leave it, so a store that claims sessions takes the next append, also
 * across a rename queued meanwhile. A send whose lines together exceed `max_allowed_packet` is checked for what it
 * sends once its file is read. The controls: the same sends with no answer lost append every line again, a file
 * replaced without the line gets it again, and a send that holds both lines is refused by name.
 *
 * An append the server's `max_allowed_packet` cannot hold, which the server would answer by closing the connection,
 * is refused before it is sent, at any size (an append under 64 KiB against a `max_allowed_packet` of 32 KiB too),
 * names both sizes, and no landed write sends it. It is not saved: the refusal says so, the session's close rejects
 * with an error that holds it and its words, and a store opened after a restart does not hold it. Once the server's
 * `max_allowed_packet` is raised, the session's own next write sends it, on a connection that holds the raised
 * value: the store's pooled connections opened before the raise keep the old one. A session sent again and refused
 * again fails on its own: the session whose write landed hears nothing of it. The control: the refused session's own
 * next write, refused the same way, reaches it.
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
import {
	LEASE_REPLY_BOUND_MS,
	type SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	TcpProxy,
	transcript,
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
/** The session whose write's packet read stalls, and the session the next write goes to. */
const STALLED_ID = "01a1f000-0000-7000-8000-000000000011";
const NEXT_ID = "01a1f000-0000-7000-8000-000000000012";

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

/**
 * The store's window read (`DialectQueries.readFrom`; `readFull` and `readSlices` start alike, without `byte_len`
 * third). In a write transaction it is only the read-back of an append that may have landed.
 */
const WINDOW_READ = /^SELECT 0 AS kind, 0 AS start_offset, byte_len, /;

/** What the store sends on a reserved MySQL connection right before a read's snapshot transaction opens. */
const MYSQL_SNAPSHOT_LEVEL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";

/** The one read of a lost write's settle (`DialectQueries.settleRow`), in a transaction of its own. */
const SETTLE_READ = /^SELECT 1 AS settled FROM /;

/** What {@link plannedClient} does to the store's transactions, and what it counts of them. */
interface Plan {
	/** The refused session's file, once known. */
	path?: string;
	/** Transactions still to lose the answer of after they commit, among those that bind {@link REFUSED}. */
	loseAfterCommit: number;
	/** While set, each statement that binds {@link path} fails with it before it is sent. */
	failPath?: () => Error;
	/** Read-backs (window reads in a write transaction) still to fail with {@link rangeReadError} before they are sent. */
	failRangeReads: number;
	rangeReadError?: () => Error;
	/** Transactions, landed or not, that bound {@link path}, {@link REFUSED}, or {@link EARLIER}. */
	pathTx: number;
	markerTx: number;
	earlierTx: number;
	/** Answers taken away after a commit. */
	lost: number;
	/** The errors the store's `transaction()` calls threw. */
	thrown: Error[];
}

function newPlan(): Plan {
	return { loseAfterCommit: 0, failRangeReads: 0, pathTx: 0, markerTx: 0, earlierTx: 0, lost: 0, thrown: [] };
}

/**
 * `client`, run as `plan` says: each transaction is counted by what it binds; the first ones that bind
 * {@link REFUSED} commit and then report a lost connection (the server took the append, and its answer did not
 * come); statements that bind the refused file, or a read-back in a write transaction, can fail before they are sent.
 * Where the client reserves connections, a store that claims sessions runs each fenced write on one of its own, from
 * its `START TRANSACTION` to its `COMMIT` or `ROLLBACK`, not in `transaction()`: such a transaction is counted, and its
 * `COMMIT`'s answer lost, the same way (one the store ends by closing its connection is not counted). A read's
 * snapshot transaction (its isolation level set first) and a lost write's settle (its one read of the row) run on a
 * reserved connection too; their statements are wrapped as statements outside a transaction.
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
			// The read-back of a landed append: the store's window read in the append's transaction.
			if (seen && plan.failRangeReads > 0 && WINDOW_READ.test(query)) {
				plan.failRangeReads--;
				throw (plan.rangeReadError ?? closedError)();
			}
			return executor.unsafe(query, values);
		},
	});
	const reserved = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let previous = "";
		let opened = false;
		let open: Seen | undefined;
		return {
			async unsafe(query, values) {
				const before = previous;
				previous = query;
				if (query === "START TRANSACTION") {
					opened = before !== MYSQL_SNAPSHOT_LEVEL;
					return connection.unsafe(query, values);
				}
				if (opened) {
					opened = false;
					if (!SETTLE_READ.test(query)) open = { path: false, marker: false, earlier: false };
				}
				const seen = open;
				if (seen === undefined || (query !== "COMMIT" && query !== "ROLLBACK")) {
					return wrap(connection, seen).unsafe(query, values);
				}
				open = undefined;
				let result: SqlSessionStorageResult;
				try {
					result = await connection.unsafe(query, values);
				} finally {
					if (seen.path) plan.pathTx++;
					if (seen.marker) plan.markerTx++;
					if (seen.earlier) plan.earlierTx++;
				}
				if (query === "COMMIT" && seen.marker && plan.loseAfterCommit > 0) {
					plan.loseAfterCommit--;
					plan.lost++;
					throw closedError();
				}
				return result;
			},
		};
	};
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
		...reserveWrapped(client, reserved),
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

/**
 * Triggers on the session table and its parts that refuse every write of `file` with the server error `code` holds
 * (a PostgreSQL SQLSTATE, a MySQL error number), until `lift`. A server's own error, raised in the store's own
 * statement: no wrapped client stands in for the driver.
 */
async function refuseWritesOf(
	db: LeaseDb,
	file: string,
	code: string,
): Promise<{ set: (code: string) => Promise<void>; lift: () => Promise<void> }> {
	const t = db.table;
	if (db.adapter === "postgres") {
		await db.sql(`CREATE TABLE ${t}_refuse (path text PRIMARY KEY, code text NOT NULL)`);
		await db.sql(`INSERT INTO ${t}_refuse (path, code) VALUES (@1, @2)`, [file, code]);
		await db.sql(
			`CREATE FUNCTION ${t}_refuse_fn() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $fn$
			DECLARE c text;
			BEGIN
				SELECT r.code INTO c FROM ${t}_refuse r WHERE r.path = NEW.path;
				IF c IS NOT NULL THEN
					RAISE EXCEPTION 'refused by the test trigger (%)', c USING ERRCODE = c;
				END IF;
				RETURN NEW;
			END $fn$`,
		);
		for (const on of [t, `${t}_parts`]) {
			await db.sql(
				`CREATE TRIGGER ${on}_refuse BEFORE INSERT OR UPDATE ON ${on} FOR EACH ROW EXECUTE FUNCTION ${t}_refuse_fn()`,
			);
		}
		return {
			set: async next => {
				await db.sql(`UPDATE ${t}_refuse SET code = @1`, [next]);
			},
			lift: async () => {
				await db.sql(`DELETE FROM ${t}_refuse`);
			},
		};
	}
	await db.sql(`CREATE TABLE ${t}_refuse (path VARCHAR(512) NOT NULL PRIMARY KEY, errno INT NOT NULL)`);
	await db.sql(`INSERT INTO ${t}_refuse (path, errno) VALUES (@1, @2)`, [file, Number(code)]);
	for (const [name, on, event] of [
		["ri", t, "INSERT"],
		["ru", t, "UPDATE"],
		["pi", `${t}_parts`, "INSERT"],
		["pu", `${t}_parts`, "UPDATE"],
	] as const) {
		// 1792 is a read-only transaction (SQLSTATE 25006); any other number is sent with SQLSTATE HY000, as 1290 is.
		await db.sql(
			`CREATE TRIGGER ${t}_refuse_${name} BEFORE ${event} ON ${on} FOR EACH ROW BEGIN
				DECLARE e INT DEFAULT NULL;
				SET e = (SELECT r.errno FROM ${t}_refuse r WHERE r.path = NEW.path);
				IF e = 1792 THEN
					SIGNAL SQLSTATE '25006' SET MESSAGE_TEXT = 'refused by the test trigger (1792)', MYSQL_ERRNO = 1792;
				ELSEIF e IS NOT NULL THEN
					SIGNAL SQLSTATE 'HY000' SET MESSAGE_TEXT = 'refused by the test trigger', MYSQL_ERRNO = e;
				END IF;
			END`,
		);
	}
	return {
		set: async next => {
			await db.sql(`UPDATE ${t}_refuse SET errno = @1`, [Number(next)]);
		},
		lift: async () => {
			await db.sql(`DELETE FROM ${t}_refuse`);
		},
	};
}

/**
 * A session's append meets an outage (`outage`), so its close rejects and holds its transcript; the held send another
 * session's landed write starts meets `later`; then the server takes writes again and two more writes of the other
 * session land. What the store holds of the refused append, and whether the transcript stays held at each step.
 */
async function heldThenRefused(
	adapter: "postgres" | "mysql",
	url: string,
	outage: string,
	later: string,
): Promise<Record<string, unknown>> {
	await using db = await openLeaseDb(adapter, url);
	const storage = await db.open({ lease: STILL });
	const refused = await storedSession(db, storage, "refused");
	const other = await storedSession(db, storage, "other");
	const file = refused.getSessionFile() as string;
	const refusal = await refuseWritesOf(db, file, outage);
	const failure = firstFailure(refused);
	refused.appendMessage(userTurn(REFUSED));
	await until(() => failure.error !== undefined, 15_000, { what: "the refused append's failure" });
	const closed = await refused.close().then(
		() => "closed",
		() => "rejected",
	);
	const heldAfterClose = refused.holdsTranscript();
	await refusal.set(later);
	other.appendMessage(userTurn("other: a write that lands and starts the held send"));
	await other.flush();
	await settled(storage);
	const heldAfterRefusedSend = refused.holdsTranscript();
	const storedWhileRefused = copies(await storedText(db, file), REFUSED);
	await refusal.lift();
	for (const n of [2, 3]) {
		other.appendMessage(userTurn(`other: write ${n}, once the server takes writes`));
		await other.flush();
		await settled(storage);
	}
	const result = {
		closed,
		heldAfterClose,
		heldAfterRefusedSend,
		storedWhileRefused,
		stored: copies(await storedText(db, file), REFUSED),
		heldAtEnd: refused.holdsTranscript(),
	};
	failure.stop();
	await other.close();
	return result;
}

/** What {@link heldThenRefused} finds when the held transcript is kept through the second refusal and then stored. */
const HELD_AND_STORED = {
	closed: "rejected",
	heldAfterClose: true,
	heldAfterRefusedSend: true,
	storedWhileRefused: 0,
	stored: 1,
	heldAtEnd: false,
};

/** What each line whose append {@link replayClient} takes the answer of holds. */
const LOST_MARK = "its commit's answer lost";

/** What {@link replayClient} does to the store's writes, and what it counts of them. */
interface ReplayPlan {
	/** Answers still to take away: of the next writes that bind a line holding {@link LOST_MARK}, once each commits. */
	lose: number;
	/** Answers taken away. */
	lost: number;
	/** While set, each window read of a write (a read-back of an append that may have landed) waits for it. */
	hold?: Promise<void>;
}

/**
 * `client` on `adapter`, run as `plan` says: a write that binds a line holding {@link LOST_MARK} commits and then, while
 * {@link ReplayPlan.lose} is above 0, reports a lost connection, as Bun's client gives one: MySQL's transaction, or a
 * `COMMIT` on a reserved connection (PostgreSQL's last round trip of a write, and a MySQL fenced write's where the
 * client reserves connections).
 */
function replayClient(
	client: SqlSessionStorageClient,
	adapter: "mysql" | "postgres",
	plan: ReplayPlan,
): SqlSessionStorageClient {
	const lose = (): void => {
		if (plan.lose <= 0) return;
		plan.lose--;
		plan.lost++;
		throw adapter === "mysql"
			? closedError()
			: Object.assign(new Error("Connection closed"), {
					name: "PostgresError",
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
				});
	};
	const wrap = (executor: SqlSessionStorageTransaction, seen: { marked: boolean }): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			seen.marked ||= binds(values, value => value.includes(LOST_MARK));
			if (plan.hold && WINDOW_READ.test(query)) await plan.hold;
			const result = await executor.unsafe(query, values);
			if (/^\s*(?:COMMIT|ROLLBACK)\s*;?\s*$/i.test(query)) {
				const marked = seen.marked;
				seen.marked = false;
				if (marked && /^\s*COMMIT/i.test(query)) lose();
			}
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		async transaction(callback) {
			const seen = { marked: false };
			const result = await client.transaction(transaction => callback(wrap(transaction, seen)));
			if (seen.marked) lose();
			return result;
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => wrap(connection, { marked: false })),
	};
}

/** An entry line of the replay rows. */
function replayLine(id: string, data: string): string {
	return `${JSON.stringify({ type: "custom", id, parentId: null, customType: "replay", data })}\n`;
}

/** The entry ids of `text`, line by line. */
function entryIds(text: string): string[] {
	return text
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => (JSON.parse(line) as { id: string }).id);
}

/** Append `lines` to `file` through one writer of `storage`, in one batch: "acknowledged", or the error's name. */
async function sendLines(storage: SqlSessionStorage, file: string, lines: readonly string[]): Promise<string> {
	const writer = storage.openWriter(file);
	try {
		for (const line of lines) writer.appendSync?.(line);
		await writer.flush();
		return "acknowledged";
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	} finally {
		await writer.close().catch(() => undefined);
		await storage.drain(file).catch(() => undefined);
	}
}

const REPLAY_INIT = replayLine("r0000000", "stored before");
const REPLAY_A = replayLine("r0000001", `the first append, ${LOST_MARK}`);
const REPLAY_B = replayLine("r0000002", "the line after it");
const REPLAY_PEER = replayLine("r0000009", "another writer's line, of another length than the first");

/**
 * The rows of an append whose commit landed with its answer lost and that is sent again, on `adapter` at `url`. Each
 * line such an append sent keeps a receipt in the store; a send that starts with such lines leaves out those its own
 * file holds, read in that file under its lock, and sends the rest.
 */
function replayRows(adapter: "mysql" | "postgres", url: string): void {
	// Whether the file holds such a line is read in the file: where that append's transaction found the line landing,
	// else anywhere in the file, since another writer may have moved, rewritten or renamed the file since. Only a whole
	// line in the same bytes counts: other bytes of the same entry, or the same bytes run on from the line before them,
	// are not the line. A line the file holds is not sent again; every other line is, in order.
	const sameEntry = replayLine("r0000001", `THE FIRST APPEND, ${LOST_MARK.toUpperCase()}`);
	const ranOn = `${REPLAY_INIT.slice(0, -1)} `;
	for (const change of [
		"untouched",
		"appended to by another writer",
		"moved by this store",
		"moved by another store",
		"rewritten by another writer, which moved the line",
		"rewritten by another writer, which kept the line and dropped the one after it",
		"rewritten by another writer, which put other bytes of the same entry where the line was",
		"rewritten by another writer, which ran the line on from the one before it",
	] as const) {
		for (const claims of [false, true] as const) {
			it(`stores once a line whose append's answer was lost, sent again after the file was ${change} (${claims ? "a store that claims sessions" : "a store that claims none"})`, async () => {
				await using db = await openLeaseDb(adapter, url);
				const plan: ReplayPlan = { lose: 1, lost: 0 };
				const own = await db.open({ claims, lease: STILL, wrap: client => replayClient(client, adapter, plan) });
				const other = await db.open({ claims: false, lease: STILL });
				const file = db.dir.join("replay.jsonl");
				const moved = db.dir.join("replay-moved.jsonl");
				const lines = change.endsWith("dropped the one after it") ? [REPLAY_A, REPLAY_B] : [REPLAY_A];
				await own.writeText(file, REPLAY_INIT);
				const first = await sendLines(own, file, lines);
				const atFirst = await storedText(db, file);
				const rewrites: Partial<Record<typeof change, string>> = {
					"rewritten by another writer, which moved the line": REPLAY_PEER + REPLAY_A,
					"rewritten by another writer, which kept the line and dropped the one after it": REPLAY_INIT + REPLAY_A,
					"rewritten by another writer, which put other bytes of the same entry where the line was":
						REPLAY_INIT + sameEntry,
					"rewritten by another writer, which ran the line on from the one before it": ranOn + REPLAY_A,
				};
				const rewrite = rewrites[change];
				let target = file;
				if (change === "appended to by another writer") {
					expect(await sendLines(other, file, [REPLAY_PEER])).toBe("acknowledged");
				} else if (change === "moved by this store") {
					await own.refresh({ paths: [file] });
					await own.rename(file, moved);
					target = moved;
				} else if (change === "moved by another store") {
					await other.refresh({ paths: [file] });
					await other.rename(file, moved);
					target = moved;
				} else if (rewrite !== undefined) {
					await other.writeText(file, rewrite);
					await other.drain(file);
				}
				if (change !== "untouched" && change !== "moved by this store") await own.refresh({ paths: [target] });
				const again = await sendLines(own, target, lines);
				const wanted = {
					untouched: REPLAY_INIT + REPLAY_A,
					"appended to by another writer": REPLAY_INIT + REPLAY_A + REPLAY_PEER,
					"moved by this store": REPLAY_INIT + REPLAY_A,
					"moved by another store": REPLAY_INIT + REPLAY_A,
					"rewritten by another writer, which moved the line": REPLAY_PEER + REPLAY_A,
					"rewritten by another writer, which kept the line and dropped the one after it":
						REPLAY_INIT + REPLAY_A + REPLAY_B,
					"rewritten by another writer, which put other bytes of the same entry where the line was":
						REPLAY_INIT + sameEntry + REPLAY_A,
					"rewritten by another writer, which ran the line on from the one before it": ranOn + REPLAY_A + REPLAY_A,
				}[change];
				expect({
					firstRefused: first !== "acknowledged",
					lost: plan.lost,
					atFirst,
					again,
					content: await storedText(db, target),
				}).toEqual({
					firstRefused: true,
					lost: 1,
					atFirst: REPLAY_INIT + lines.join(""),
					again: "acknowledged",
					content: wanted,
				});
			}, 60_000);
		}
	}

	// Every line of a store's last failed append keeps its receipt, however long the append: a batch longer than the
	// receipts the store keeps of older appends is stored once.
	it("stores once each line of a batch longer than the receipts kept of older appends, whose answer was lost", async () => {
		await using db = await openLeaseDb(adapter, url);
		const plan: ReplayPlan = { lose: 1, lost: 0 };
		const own = await db.open({ claims: false, lease: STILL, wrap: client => replayClient(client, adapter, plan) });
		const file = db.dir.join("replay-long.jsonl");
		const lines = Array.from({ length: 9 }, (_, i) =>
			replayLine(`q000000${i}`, `${LOST_MARK} ${String(i).repeat(1_000_000)}`),
		);
		await own.writeText(file, REPLAY_INIT);
		const first = await sendLines(own, file, lines);
		const again = await sendLines(own, file, lines);
		expect({
			firstRefused: first !== "acknowledged",
			lost: plan.lost,
			again,
			ids: entryIds(await storedText(db, file)),
		}).toEqual({
			firstRefused: true,
			lost: 1,
			again: "acknowledged",
			ids: ["r0000000", ...lines.map((_, i) => `q000000${i}`)],
		});
	}, 120_000);

	// The budget is for older lines alone: another file's long failed append, kept whole as that file's last, leaves it
	// as it is, so a line an older failed append sent keeps its receipt. The control: nothing on another file.
	for (const elsewhere of [
		"a long batch whose answer was lost on another file",
		"nothing on another file (the control)",
	] as const) {
		it(`stores once two lines whose appends' answers were lost one after the other, after ${elsewhere}`, async () => {
			await using db = await openLeaseDb(adapter, url);
			const long = elsewhere !== "nothing on another file (the control)";
			const plan: ReplayPlan = { lose: long ? 3 : 2, lost: 0 };
			const own = await db.open({
				claims: false,
				lease: STILL,
				wrap: client => replayClient(client, adapter, plan),
			});
			const file = db.dir.join("replay-two.jsonl");
			const second = replayLine("r0000003", `the second append, ${LOST_MARK}`);
			const refused: string[] = [];
			if (long) {
				const other = db.dir.join("replay-long-elsewhere.jsonl");
				await own.writeText(other, REPLAY_INIT);
				const lines = Array.from({ length: 9 }, (_, i) =>
					replayLine(`s000000${i}`, `${LOST_MARK} ${String(i).repeat(1_000_000)}`),
				);
				refused.push(await sendLines(own, other, lines));
			}
			await own.writeText(file, REPLAY_INIT);
			refused.push(await sendLines(own, file, [REPLAY_A]), await sendLines(own, file, [second]));
			const again = await sendLines(own, file, [REPLAY_A, second]);
			expect({
				refused: refused.every(result => result !== "acknowledged"),
				lost: plan.lost,
				again,
				content: await storedText(db, file),
			}).toEqual({
				refused: true,
				lost: long ? 3 : 2,
				again: "acknowledged",
				content: REPLAY_INIT + REPLAY_A + second,
			});
		}, 120_000);
	}

	// The lines let go past the budget are the oldest of the other lines, never a file's last failed append: a long
	// batch lost on another file, then a later line lost there, leaves that batch past the budget, older lines than
	// this file's last, which keeps its receipt. The control: nothing on another file.
	for (const elsewhere of [
		"a long batch, then a line, whose answers were lost on another file",
		"nothing on another file (the control)",
	] as const) {
		it(`stores once a line whose append's answer was lost, after ${elsewhere}`, async () => {
			await using db = await openLeaseDb(adapter, url);
			const long = elsewhere !== "nothing on another file (the control)";
			const plan: ReplayPlan = { lose: long ? 3 : 1, lost: 0 };
			const own = await db.open({
				claims: false,
				lease: STILL,
				wrap: client => replayClient(client, adapter, plan),
			});
			const file = db.dir.join("replay-kept.jsonl");
			await own.writeText(file, REPLAY_INIT);
			const refused = [await sendLines(own, file, [REPLAY_A])];
			if (long) {
				const other = db.dir.join("replay-long-elsewhere.jsonl");
				await own.writeText(other, REPLAY_INIT);
				const lines = Array.from({ length: 9 }, (_, i) =>
					replayLine(`s000000${i}`, `${LOST_MARK} ${String(i).repeat(1_000_000)}`),
				);
				refused.push(
					await sendLines(own, other, lines),
					await sendLines(own, other, [replayLine("s0000009", `a later line there, ${LOST_MARK}`)]),
				);
			}
			const again = await sendLines(own, file, [REPLAY_A]);
			expect({
				refused: refused.every(result => result !== "acknowledged"),
				lost: plan.lost,
				again,
				content: await storedText(db, file),
			}).toEqual({
				refused: true,
				lost: long ? 3 : 1,
				again: "acknowledged",
				content: REPLAY_INIT + REPLAY_A,
			});
		}, 120_000);
	}

	// The control: with no answer lost, no line has a receipt, and the same sends append every line again.
	for (const change of [
		"untouched",
		"rewritten by another writer, which kept the line and dropped the one after it",
	] as const) {
		it(`appends again every line of a send whose answer came, after the file was ${change} (the control)`, async () => {
			await using db = await openLeaseDb(adapter, url);
			const plan: ReplayPlan = { lose: 0, lost: 0 };
			const own = await db.open({
				claims: false,
				lease: STILL,
				wrap: client => replayClient(client, adapter, plan),
			});
			const other = await db.open({ claims: false, lease: STILL });
			const file = db.dir.join("replay-control.jsonl");
			const lines = change === "untouched" ? [REPLAY_A] : [REPLAY_A, REPLAY_B];
			await own.writeText(file, REPLAY_INIT);
			const first = await sendLines(own, file, lines);
			if (change !== "untouched") {
				await other.writeText(file, REPLAY_INIT + REPLAY_A);
				await other.drain(file);
				await own.refresh({ paths: [file] });
			}
			const again = await sendLines(own, file, lines);
			expect({ first, again, ids: entryIds(await storedText(db, file)) }).toEqual({
				first: "acknowledged",
				again: "acknowledged",
				ids:
					change === "untouched"
						? ["r0000000", "r0000001", "r0000001"]
						: ["r0000000", "r0000001", "r0000001", "r0000002"],
			});
		}, 60_000);
	}

	// A line's receipt is the store's, not one file's: an answered append of the same line to another file, or to a
	// copy put back where the file was, keeps it, and each file is read before the line is left out of an append to
	// it. The control: with no answer lost, the file's own second send appends the line again.
	for (const elsewhere of [
		"another file's append of it, its answer lost too",
		"another file's first append of it",
		"a copy of the file put back where this store moved it from",
		"no answer lost (the control)",
	] as const) {
		it(`stores a line once in each file after ${elsewhere}`, async () => {
			await using db = await openLeaseDb(adapter, url);
			const plan: ReplayPlan = {
				lose:
					elsewhere === "no answer lost (the control)"
						? 0
						: elsewhere === "another file's append of it, its answer lost too"
							? 2
							: 1,
				lost: 0,
			};
			const own = await db.open({
				claims: false,
				lease: STILL,
				wrap: client => replayClient(client, adapter, plan),
			});
			const x = db.dir.join("x.jsonl");
			const y = db.dir.join("y.jsonl");
			await own.writeText(x, REPLAY_INIT);
			const sent: string[] = [await sendLines(own, x, [REPLAY_A])];
			if (elsewhere === "a copy of the file put back where this store moved it from") {
				await own.refresh({ paths: [x] });
				await own.rename(x, y);
				const copier = await db.open({ claims: false, lease: STILL });
				await copier.writeText(x, await storedText(db, y));
				await copier.drain(x);
				await own.refresh({ paths: [x] });
				sent.push(await sendLines(own, x, [REPLAY_A]), await sendLines(own, y, [REPLAY_A]));
			} else {
				await own.writeText(y, REPLAY_INIT);
				sent.push(await sendLines(own, y, [REPLAY_A]));
				if (elsewhere === "another file's append of it, its answer lost too") {
					sent.push(await sendLines(own, y, [REPLAY_A]));
				}
				sent.push(await sendLines(own, x, [REPLAY_A]));
			}
			expect({
				lost: plan.lost,
				answered: sent.map(result => result === "acknowledged"),
				x: entryIds(await storedText(db, x)),
				y: entryIds(await storedText(db, y)),
			}).toEqual(
				{
					"another file's append of it, its answer lost too": {
						lost: 2,
						answered: [false, false, true, true],
						x: ["r0000000", "r0000001"],
						y: ["r0000000", "r0000001"],
					},
					"another file's first append of it": {
						lost: 1,
						answered: [false, true, true],
						x: ["r0000000", "r0000001"],
						y: ["r0000000", "r0000001"],
					},
					"a copy of the file put back where this store moved it from": {
						lost: 1,
						answered: [false, true, true],
						x: ["r0000000", "r0000001"],
						y: ["r0000000", "r0000001"],
					},
					"no answer lost (the control)": {
						lost: 0,
						answered: [true, true, true],
						x: ["r0000000", "r0000001", "r0000001"],
						y: ["r0000000", "r0000001"],
					},
				}[elsewhere],
			);
		}, 60_000);
	}

	// A send of a line the file already holds before the size the index expects resolves with its bytes, and they leave
	// the index, which counted them as the send was queued: the index stays at the stored size, and a store that claims
	// sessions takes the next append. A rename queued while that send runs carries them to the destination. The
	// control: with no refresh the index expects the size before the line, and nothing is counted twice.
	for (const before of [
		"no refresh (the control)",
		"a refresh",
		"a refresh, and a rename queued while the send runs",
	] as const) {
		it(`keeps the index at the stored size after a send of a line the file holds (${before}), and appends the next line`, async () => {
			await using db = await openLeaseDb(adapter, url);
			const plan: ReplayPlan = { lose: 1, lost: 0 };
			const own = await db.open({ claims: true, lease: STILL, wrap: client => replayClient(client, adapter, plan) });
			const file = db.dir.join("size.jsonl");
			const moved = db.dir.join("size-moved.jsonl");
			await own.writeText(file, REPLAY_INIT);
			const first = await sendLines(own, file, [REPLAY_A]);
			if (before !== "no refresh (the control)") await own.refresh({ paths: [file] });
			let target = file;
			let again: string;
			if (before === "a refresh, and a rename queued while the send runs") {
				// The send's read-back waits until the rename has moved the index entry the send counted.
				const gate = Promise.withResolvers<void>();
				plan.hold = gate.promise;
				const renaming = own.rename(file, moved);
				const writer = own.openWriter(file);
				writer.appendSync?.(REPLAY_A);
				const flushed = writer.flush().then(
					() => "acknowledged",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
				await until(
					() => {
						try {
							return own.existsSync(moved);
						} catch {
							return false;
						}
					},
					10_000,
					{ what: "the rename's index entry" },
				);
				plan.hold = undefined;
				gate.resolve();
				again = await flushed;
				await renaming;
				await writer.close().catch(() => undefined);
				await own.drain().catch(() => undefined);
				target = moved;
			} else {
				again = await sendLines(own, file, [REPLAY_A]);
			}
			const indexed = own.statSync(target).size;
			const stored = (await db.row(target))?.byteLen;
			const next = await sendLines(own, target, [REPLAY_B]);
			expect({
				firstRefused: first !== "acknowledged",
				again,
				indexedIsStored: indexed === stored,
				next,
				ids: entryIds(await storedText(db, target)),
			}).toEqual({
				firstRefused: true,
				again: "acknowledged",
				indexedIsStored: true,
				next: "acknowledged",
				ids: ["r0000000", "r0000001", "r0000002"],
			});
		}, 60_000);
	}
}

describe.skipIf(!MYSQL_URL)("a session a MySQL-family store refused, and another session's landed write", () => {
	const url = MYSQL_URL ?? "";

	replayRows("mysql", url);

	// A send after an append whose answer was lost is checked against max_allowed_packet for what it sends once the
	// read-back has left out what the file holds, on its own connection: the line the file lacks, which fits, is
	// stored, though both lines together do not fit. The control: the file replaced without the first line, so the send
	// holds both lines, which the same check refuses by name before anything of the send goes.
	for (const file of ["kept", "replaced without the first line (the control)"] as const) {
		it(`checks a send after a lost answer against max_allowed_packet for what it sends once the file is read (the file ${file})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			await withMaxPacket(db, 32 * 1024, async () => {
				const plan: ReplayPlan = { lose: 1, lost: 0 };
				const own = await db.open({
					claims: false,
					lease: STILL,
					wrap: client => replayClient(client, "mysql", plan),
				});
				const path = db.dir.join("packet.jsonl");
				const a = replayLine("p0000001", `${LOST_MARK} ${"a".repeat(18_000)}`);
				const b = replayLine("p0000002", `the waiting line ${"b".repeat(18_000)}`);
				await own.writeText(path, REPLAY_INIT);
				const first = await sendLines(own, path, [a]);
				if (file !== "kept") {
					const other = await db.open({ claims: false, lease: STILL });
					await other.writeText(path, REPLAY_INIT);
					await other.drain(path);
					await own.refresh({ paths: [path] });
				}
				const again = await sendLines(own, path, [a, b]);
				expect({
					firstRefused: first !== "acknowledged",
					again,
					ids: entryIds(await storedText(db, path)),
				}).toEqual({
					firstRefused: true,
					again: file === "kept" ? "acknowledged" : "SessionWriteTooLargeError",
					ids: file === "kept" ? ["r0000000", "p0000001", "p0000002"] : ["r0000000"],
				});
			});
		}, 60_000);
	}

	for (const loss of ["down", "in flight"] as const) {
		it(`sends again an append whose connection was lost (${loss === "down" ? "the server down" : "the append in flight"})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const proxy = TcpProxy.for(url);
			try {
				const codes: string[] = [];
				let raw: SqlSessionStorageClient | undefined;
				const storage = await db.open({
					dsn: proxy.urlFor(url),
					lease: STILL,
					wrap: client => {
						raw = client;
						return recordingClient(client, codes);
					},
				});
				const refused = await storedSession(db, storage, "refused");
				const other = await storedSession(db, storage, "other");
				const file = refused.getSessionFile() as string;
				const failure = firstFailure(refused);
				codes.length = 0;
				if (loss === "down") {
					// The server has been away a moment: the client has seen its pooled connections end, so the append
					// opens a new one, which nothing accepts. A statement of the client's own shows it: each pooled
					// connection it finds gone is dropped, and one it opens is refused.
					proxy.cut();
					await until(
						async () =>
							codesOf(
								await raw?.unsafe("SELECT 1").then(
									() => undefined,
									(error: unknown) => error,
								),
							).includes("ERR_MYSQL_CONNECTION_REFUSED"),
						10_000,
						{ what: "a new connection refused while the server is away" },
					);
					codes.length = 0;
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
					// Down, the append opens a new connection that nothing accepts, and every connection after it is
					// refused until the proxy listens again. In flight, its own connection is closed under it; whether
					// the flush tries again while the server is away is the session's own pacing, which this row leaves
					// alone.
					first: loss === "down" ? "ERR_MYSQL_CONNECTION_REFUSED" : "ERR_MYSQL_CONNECTION_CLOSED",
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

	// An entry the store found landed is left unsent only while the file still holds it where it landed. Append A's
	// commit lands with its answer lost; the send of B after it reads A back and is then refused before its answer
	// (1317), so the store still knows A as landed. A second store replaces the file, longer than what A's place
	// needs, so only the bytes tell it apart, and the session sends A again: an acknowledgement means A is in the file
	// a reader reads. The controls: the file kept (the lost answer a closed connection or a timeout) holds A once, and
	// a replaced file with no lost answer before it.
	for (const mode of ["kept", "kept, the answer a timeout", "replaced", "replaced, no answer lost"] as const) {
		it(`acknowledges a send of an entry the store found landed only once the file a reader reads holds it (a store that claims none; ${mode})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const entry = (id: string, data: string) =>
				`${JSON.stringify({ type: "custom", id, parentId: null, customType: "landing", data })}\n`;
			const initial = entry("b0010001", "initial contents");
			const a = entry("b0010002", "first append, its commit's answer lost");
			const b = entry("b0010003", "second append, refused before its answer");
			const replacement = entry("b0010004", `replaced by a second store ${"r".repeat(400)}`);
			const losesAnswer = mode !== "replaced, no answer lost";
			const replaced = mode === "replaced" || mode === "replaced, no answer lost";
			let lose = losesAnswer;
			let rangeReads = 0;
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
				const watched = (
					tx: SqlSessionStorageTransaction,
					onA: () => void,
					inTransaction = false,
				): SqlSessionStorageTransaction => ({
					async unsafe(query, values) {
						if (inTransaction && WINDOW_READ.test(query)) rangeReads++;
						if (values?.includes(a)) onA();
						if (values?.includes(b)) throw serverError(1317, "70100", "Query execution was interrupted");
						return tx.unsafe(query, values);
					},
				});
				return {
					options: client.options,
					unsafe: watched(client, () => {}).unsafe,
					async transaction(work) {
						let sentA = false;
						const result = await client.transaction(tx =>
							work(
								watched(
									tx,
									() => {
										sentA = true;
									},
									true,
								),
							),
						);
						if (sentA && lose) {
							lose = false;
							throw mode === "kept, the answer a timeout"
								? Object.assign(new Error("Connection timeout"), {
										name: "MySQLError",
										code: "ERR_MYSQL_CONNECTION_TIMEOUT",
									})
								: closedError();
						}
						return result;
					},
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, tx => watched(tx, () => {})),
				};
			};
			const storage = await db.open({ claims: false, lease: STILL, wrap });
			const file = db.dir.join("landing.jsonl");
			const write = async (text: string) => {
				const writer = storage.openWriter(file);
				try {
					await writer.append(text);
					await writer.flush();
					return "acknowledged";
				} catch (error) {
					return error instanceof Error ? error.name : String(error);
				} finally {
					await writer.close().catch(() => undefined);
					await storage.drain(file).catch(() => undefined);
				}
			};
			await storage.writeText(file, initial);
			const first = await write(a);
			const atFirst = (await db.row(file))?.content;
			const second = losesAnswer ? await write(b) : undefined;
			if (replaced) {
				const other = await db.open({ claims: false, lease: STILL });
				await other.writeText(file, replacement);
				await other.drain(file);
				await storage.refresh({ paths: [file] });
			}
			const readsBefore = rangeReads;
			const result = await write(a);
			const content = (await db.row(file))?.content;
			expect({
				firstRefused: first !== "acknowledged",
				atFirst,
				secondRefused: second === undefined ? undefined : second !== "acknowledged",
				result,
				content,
				aCopies: copies(content ?? "", "its commit's answer lost"),
				readBack: rangeReads > readsBefore,
			}).toEqual({
				firstRefused: losesAnswer,
				atFirst: initial + a,
				secondRefused: losesAnswer ? true : undefined,
				result: "acknowledged",
				content: (replaced ? replacement : initial) + a,
				aCopies: 1,
				// A replaced file is read where A landed before A is left unsent; a kept one may be read or not.
				readBack: replaced ? losesAnswer : expect.any(Boolean),
			});
		}, 60_000);
	}

	// A line the store found landed is left unsent only when the append sends the same bytes again: a line of the
	// same entry id with other bytes is sent, so the file holds what the append sent. The control: the same bytes,
	// stored once.
	for (const resent of ["the same bytes", "other bytes"] as const) {
		it(`leaves unsent a line a landed append stored only in the same bytes (${resent})`, async () => {
			await using db = await openLeaseDb("mysql", url);
			const entry = (id: string, data: string) =>
				`${JSON.stringify({ type: "custom", id, parentId: null, customType: "landing", data })}\n`;
			const initial = entry("b0020000", "initial contents");
			const a = entry("b0020001", "first bytes, the commit's answer lost");
			const again = resent === "the same bytes" ? a : entry("b0020001", "other bytes under the same entry id");
			let lose = true;
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				async transaction(work) {
					let sentA = false;
					await client.transaction(tx =>
						work({
							unsafe(query, values) {
								if (values?.includes(a)) sentA = true;
								return tx.unsafe(query, values);
							},
						}),
					);
					if (sentA && lose) {
						lose = false;
						throw closedError();
					}
				},
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, tx => tx),
			});
			const storage = await db.open({ claims: false, lease: STILL, wrap });
			const file = db.dir.join("landing-bytes.jsonl");
			const write = async (text: string) => {
				const writer = storage.openWriter(file);
				try {
					await writer.append(text);
					await writer.flush();
					return "acknowledged";
				} catch (error) {
					return error instanceof Error ? error.name : String(error);
				} finally {
					await writer.close().catch(() => undefined);
					await storage.drain(file).catch(() => undefined);
				}
			};
			await storage.writeText(file, initial);
			const first = await write(a);
			const second = await write(again);
			expect({ firstRefused: first !== "acknowledged", second, content: (await db.row(file))?.content }).toEqual({
				firstRefused: true,
				second: "acknowledged",
				content: resent === "the same bytes" ? initial + a : initial + a + again,
			});
		}, 60_000);
	}

	// Each reference row binds the path again, so a write that names many blobs from a long path needs a reference
	// statement larger than its content's: the store splits it to fit the server's max_allowed_packet, or the server
	// would end the connection on every send, an outage sent again on every landed write. The control: the same line
	// from a short path.
	it("sends the references of a write that names many blobs in statements the server's max_allowed_packet holds", async () => {
		await using db = await openLeaseDb("mysql", url);
		await withMaxPacket(db, 32 * 1024, async () => {
			const storage = await db.open({ claims: false, lease: STILL });
			const initial = `${JSON.stringify({ type: "custom", id: "b0030000", parentId: null, customType: "refs" })}\n`;
			const data = Array.from({ length: 100 }, (_, n) => `blob:sha256:${n.toString(16).padStart(64, "0")}`);
			const line = `${JSON.stringify({ type: "custom", id: "b0030001", parentId: null, customType: "refs", data })}\n`;
			const files = { short: db.dir.join("short.jsonl"), long: db.dir.join(`${"x".repeat(350)}.jsonl`) };
			const sent: Record<string, string> = {};
			for (const [name, file] of Object.entries(files)) {
				await storage.writeText(file, initial);
				const writer = storage.openWriter(file);
				try {
					await writer.append(line);
					await writer.flush();
					sent[name] = "acknowledged";
				} catch (error) {
					sent[name] = codesOf(error).join(",") || String(error);
				} finally {
					await writer.close().catch(() => undefined);
					await storage.drain(file).catch(() => undefined);
				}
			}
			const refs = async (file: string) =>
				Number(
					(
						(await db.sql(`SELECT COUNT(*) AS n FROM ${db.table}_refs WHERE path = ?`, [file])) as Array<{
							n: unknown;
						}>
					)[0]?.n,
				);
			expect({
				sent,
				stored: { short: (await db.row(files.short))?.content, long: (await db.row(files.long))?.content },
				refs: { short: await refs(files.short), long: await refs(files.long) },
			}).toEqual({
				sent: { short: "acknowledged", long: "acknowledged" },
				stored: { short: initial + line, long: initial + line },
				refs: { short: 100, long: 100 },
			});
		});
	}, 60_000);

	// A blob the store refused under a max_allowed_packet too small for any blob chunk is stored by the same store
	// once the server's value is raised: the store reads the value again before it refuses, and the insert runs on a
	// connection that holds the raised value. The control: a store opened after the raise.
	it("stores a blob once the server's max_allowed_packet is raised past the one that refused it", async () => {
		await using db = await openLeaseDb("mysql", url);
		// Larger than the pooled connections opened before the raise hold: only a connection that holds the raised value
		// takes its insert.
		const image = Buffer.alloc(512 * 1024, 7);
		const hash = new Bun.CryptoHasher("sha256").update(image).digest("hex");
		// The store's blob tier lands the blobs it queued (SqlBlobTier.land, which SessionBlobTier does not name).
		const landed = (storage: SqlSessionStorage): Promise<Error | undefined> => {
			const tier = storage.blobTier;
			if (!("land" in tier) || typeof tier.land !== "function") throw new Error("the blob tier has no land()");
			return Promise.resolve(tier.land.call(tier, [hash])).then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
		};
		const [{ size }] = (await db.sql("SELECT @@GLOBAL.max_allowed_packet AS size")) as Array<{
			size: number | string;
		}>;
		try {
			await db.sql(`SET GLOBAL max_allowed_packet = ${256 * 1024}`);
			const storage = await db.open({ claims: false, lease: STILL });
			await storage.writeText(db.dir.join("warm.jsonl"), "warm\n");
			storage.blobTier.store(hash, image, "image/png");
			const before = await landed(storage);
			await db.sql(`SET GLOBAL max_allowed_packet = ${8 * 1024 * 1024}`);
			const after = await landed(storage);
			const control = await db.open({ claims: false, lease: STILL });
			control.blobTier.store(hash, image, "image/png");
			const controlAfter = await landed(control);
			const rows = (await db.sql(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = ?`, [hash])) as unknown[];
			expect({
				refusedBefore: before?.message.includes("max_allowed_packet") ?? false,
				after: after?.message,
				controlAfter: controlAfter?.message,
				rows: rows.length,
			}).toEqual({ refusedBefore: true, after: undefined, controlAfter: undefined, rows: 1 });
		} finally {
			await db.sql(`SET GLOBAL max_allowed_packet = ${Number(size)}`);
		}
	}, 60_000);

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

	// A write whose statement needs more than the pool's connections hold (the server's max_allowed_packet raised
	// since they opened) reads each candidate connection's own value before it sends anything else. That read is part
	// of the fence's wait: when the server stops answering it, the fence's bound closes the candidate, so the write
	// keeps no connection of the pool, and a pool of one serves the next write. The read ran before the bound held the
	// candidate: a stalled read outlived both of the write's attempts and kept the pool's one connection, so the next
	// write waited for it and was refused too.
	it("closes a connection whose max_allowed_packet read the server stops answering at the fence's bound, so a pool of one serves the next write", async () => {
		await using db = await openLeaseDb("mysql", url);
		await withMaxPacket(db, 256 * 1024, async () => {
			const probe = /^SELECT @@SESSION\.max_allowed_packet AS session_packet$/;
			let stalling = false;
			let stalled = 0;
			// While `stalling`, the server holds back the answer to a connection's packet read: it never comes, and the
			// connection's close fails it, as a closed socket fails the statement in flight.
			const stall = (connection: SqlSessionStorageReservedConnection): SqlSessionStorageReservedConnection => {
				const closed = Promise.withResolvers<never>();
				closed.promise.catch(() => undefined);
				return {
					async unsafe(query, values) {
						if (!stalling || !probe.test(query)) return connection.unsafe(query, values);
						stalled++;
						return closed.promise;
					},
					release: () => connection.release(),
					async close() {
						closed.reject(closedError());
						await connection.close();
					},
				};
			};
			const storage = await db.open({
				lease: STILL,
				poolMax: 1,
				wrap: client => {
					const reserve = client.reserve?.bind(client);
					return {
						options: client.options,
						unsafe: (query, values) => client.unsafe(query, values),
						transaction: callback => client.transaction(callback),
						end: () => client.end?.() ?? Promise.resolve(),
						...(reserve ? { reserve: async () => stall(await reserve()) } : {}),
					};
				},
			});
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, `2026-11-17T00-00-00-000Z_${STALLED_ID}.jsonl`);
			const next = path.join(dir, `2026-11-17T00-00-00-000Z_${NEXT_ID}.jsonl`);
			const release = await storage.acquireSessionClaim?.(STALLED_ID, file);
			try {
				// The pool's one connection opened under 256 KiB; after the raise, the large write needs another.
				await storage.writeText(file, transcript(STALLED_ID, "before"));
				await db.sql("SET GLOBAL max_allowed_packet = 67108864");
				stalling = true;
				const started = performance.now();
				const stalledWrite = await storage.writeText(file, transcript(STALLED_ID, "x".repeat(300_000))).then(
					() => undefined,
					(err: unknown) => err,
				);
				const stalledMs = performance.now() - started;
				// The next write, while the server still holds back every packet read: it needs no other connection.
				const nextStarted = performance.now();
				const nextWrite = await storage.writeText(next, transcript(NEXT_ID, "the next write")).then(
					() => "written",
					(err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
				);
				const nextMs = performance.now() - nextStarted;
				console.log(
					`write whose packet read stalls: refused after ${Math.round(stalledMs)} ms (${stalled} stalled read(s)); the next write: ${nextWrite} after ${Math.round(nextMs)} ms`,
				);
				expect({
					stalledReads: stalled > 0,
					stalledWriteIsOutage: isSessionStoreOutage(stalledWrite),
					stalledWithinTwoBounds: stalledMs < 2 * LEASE_REPLY_BOUND_MS + 2000,
					nextWrite,
					nextWithinBound: nextMs < LEASE_REPLY_BOUND_MS,
					nextStored: (await storedText(db, next)).includes("the next write"),
				}).toEqual({
					stalledReads: true,
					stalledWriteIsOutage: true,
					stalledWithinTwoBounds: true,
					nextWrite: "written",
					nextWithinBound: true,
					nextStored: true,
				});
			} finally {
				stalling = false;
				release?.();
				// A pool a stalled read still holds never drains: the store's close ends it.
				await Promise.race([storage.drain().catch(() => undefined), Bun.sleep(5000)]);
			}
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

	// A closed session has no next write of its own: a held send that meets a read-only transaction stays held, and a
	// landed write sends it once the server takes writes. The control: the held send meets the outage again.
	for (const later of ["1792", "1290"] as const) {
		it(`keeps a held transcript whose send meets ${later === "1792" ? "a read-only transaction (1792), a permission refusal," : "the read-only server (1290) again, an outage,"} after a close the read-only server refused, and stores it once the server takes writes`, async () => {
			expect(await heldThenRefused("mysql", url, "1290", later)).toEqual(HELD_AND_STORED);
		}, 90_000);
	}

	// A drain reports only its own path's failures, so the other session hears no failure of the refused one: not of
	// the store queue's send, and not of the refused session's own next write, refused the same way.
	for (const own of [false, true] as const) {
		it(`after another session's write lands and the refused session's send is refused again${own ? ", and its own next write too" : ""}, the other session hears nothing of it, and each entry is stored once`, async () => {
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
			if (own) {
				// The session's own write, refused; settled by a drain of its path alone, since a drain of the whole
				// store (the session's flush) would take the failure.
				const sentBefore = plan.pathTx;
				refused.appendMessage(userTurn(LATER));
				await until(() => plan.pathTx > sentBefore, 10_000, { what: "the refused session's own next write" });
				await storage.drain(file).catch(() => undefined);
			}
			const otherFlushed = await other.flush().then(
				() => "flushed",
				(error: unknown) => `rejected: ${codesOf(error).join(",")}`,
			);
			const otherFailures = otherFailure.count;
			plan.failPath = undefined;
			// The other session's next write lands, and sends the refused session once more, which lands now.
			other.appendMessage(userTurn("other: a second write that lands"));
			await other.flush().catch(() => undefined);
			await until(async () => (await storedText(db, file)).includes(own ? LATER : REFUSED), 10_000, {
				what: "the refused session sent again after the other session's second write",
			});
			refusedFailure.stop();
			otherFailure.stop();
			const text = await storedText(db, file);
			expect({
				otherFlushed,
				otherFailures,
				otherHeard: otherFailure.error === undefined ? [] : codesOf(otherFailure.error),
				copies: copies(text, REFUSED),
				later: copies(text, LATER),
			}).toEqual({
				otherFlushed: "flushed",
				otherFailures: 0,
				otherHeard: [],
				copies: 1,
				later: own ? 1 : 0,
			});
			await other.close().catch(() => undefined);
			await refused.close();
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

describe.skipIf(!POSTGRES_URL)("a session a PostgreSQL store refused", () => {
	const url = POSTGRES_URL ?? "";

	replayRows("postgres", url);

	for (const before of ["no other writer", "another writer first"] as const) {
		it(`stores once an append whose COMMIT landed and whose answer was lost, read back where it landed (a store that claims none; ${before})`, async () => {
			expect(await lostAnswerClaimingNone("postgres", url, before, losingPgClient)).toEqual(
				storedOnce(before, "ERR_POSTGRES_CONNECTION_CLOSED"),
			);
		}, 60_000);
	}

	// A closed session has no next write of its own: a held send that meets a read-only transaction stays held, and a
	// landed write sends it once the server takes writes. The control: the held send meets the full disk again.
	for (const later of ["25006", "53100"] as const) {
		it(`keeps a held transcript whose send meets ${later === "25006" ? "a read-only transaction (25006), a permission refusal," : "a full disk (53100) again, an outage,"} after a close a full disk refused, and stores it once the server takes writes`, async () => {
			expect(await heldThenRefused("postgres", url, "53100", later)).toEqual(HELD_AND_STORED);
		}, 90_000);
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
