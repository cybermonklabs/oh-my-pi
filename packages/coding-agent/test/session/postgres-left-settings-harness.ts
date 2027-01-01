/**
 * The client that `postgres-left-settings.test.ts` hands the SQL
 * session store, and the rule it reads the server log by.
 *
 * {@link leftClient} wraps a Bun `SQL` and routes every call the store makes,
 * `reserve()`, `transaction()` and the pooled `unsafe()`, through one reserved
 * connection whose backend pid it reads first. On a backend it has not seen it
 * sends, once, one message that begins with {@link LEFT_MARKER}: it reads the
 * pid and the setting's value, leaves the setting with a session-level
 * statement, and reads the value again. So the same client drives a store that
 * calls `transaction()` and `unsafe()` and one that calls `reserve()`. It
 * records each message the store sends with the backend pid it went to, and
 * each reservation with the times the store released and closed it and the
 * last error a statement met on it when the store closed it. With
 * {@link LeftClientOptions.beforeRollback} it holds a `ROLLBACK` the store
 * sends right after a failed statement until the case lets it go.
 *
 * {@link checkServerLog} judges the lines of the store's backends in a server
 * log written with `log_statement = 'all'` and
 * `log_line_prefix = '%m pid=%p app=%a code=%e '`.
 */
import { PG_APPLICATION_NAME } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import postgres from "postgres";
import { openTestStoreClient } from "../helpers/sql-session-storage";

/** The comment that begins every message the test itself sends on a connection the store gets. */
export const LEFT_MARKER = "/* omp-left-setting-test */";

/**
 * The entries whose left value makes the server write parse trees and plans to
 * its log: on their backends {@link checkServerLog} accepts those lines.
 */
export const DEBUG_PRINT_ENTRIES: readonly string[] = [
	"debug_print_parse",
	"debug_print_rewritten",
	"debug_print_plan",
];

/** What the client leaves on a backend, placeholders already filled. */
export interface LeftSetting {
	/** The session-level statement left on each backend the client has not seen. */
	readonly statement: string;
	/** The statement the after-case read sends again: {@link statement}, or a form that still runs while it is on. */
	readonly again: string;
	/** An SQL expression that reads the setting's value as text. */
	readonly value: string;
}

/** An error a statement met, as Bun reports it: the SQLSTATE in `errno`, Bun's own code in `code`. */
export interface LeftError {
	readonly errno: string | undefined;
	readonly code: string | undefined;
	readonly message: string;
}

/** One message the store sent: how it reached the client, and the backend it went to. */
export interface LeftMessage {
	readonly pid: number;
	readonly via: "reserve" | "transaction" | "unsafe";
	readonly sql: string;
}

/**
 * One `reserve()` of the store's: the backend it got, how many times the store
 * released and closed it, and the last error a statement met on it when the
 * store closed it.
 */
export interface LeftReservation {
	readonly pid: number;
	releases: number;
	closes: number;
	/** Unset while the store has not closed the connection, or when no statement on it failed. */
	closeError: LeftError | undefined;
}

/** The test's own read of a backend: its value before the left statement, and after it. */
export interface LeftRead {
	readonly pid: number;
	readonly before: string;
	readonly value: string;
}

/** Everything one client saw. */
export interface LeftRecord {
	/** The case's entry; the server-log rule reads it for the debug print entries. */
	readonly entry: string;
	/** Every backend the client used, in the order it first saw them. */
	readonly pids: number[];
	readonly messages: LeftMessage[];
	readonly errors: Array<LeftError & { readonly pid: number }>;
	/** Each `reserve()` the store made, in the order the client handed the connections out. */
	readonly reservations: LeftReservation[];
	/** Each left statement the client sent, with the reads around it. */
	readonly lefts: Array<LeftRead & { readonly statement: string }>;
}

/** The reserved connection {@link LeftStoreClient.reserve} hands the store. */
export interface LeftReservedConnection {
	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult>;
	release(): Promise<void>;
	close(): Promise<void>;
}

/** The client the store gets; `reserve` is absent when {@link LeftClientOptions.reserve} is `false`. */
export interface LeftStoreClient extends SqlSessionStorageClient {
	reserve?(): Promise<LeftReservedConnection>;
}

export interface LeftClientOptions {
	readonly url: string;
	/** The Bun pool's size: 1 in the direct leg, so the store has one backend. */
	readonly max: number;
	/** The case's entry, kept in {@link LeftRecord.entry}. */
	readonly entry: string;
	/** What to leave on the `ordinal`-th backend the client sees (from 1); nothing when unset or `undefined`. */
	readonly left?: (ordinal: number) => LeftSetting | undefined;
	/** `false` gives a client without `reserve()`. */
	readonly reserve?: boolean;
	/**
	 * Called when the store sends `ROLLBACK` on a reserved connection right after a message there failed, with that
	 * message's error and the reservation; the `ROLLBACK` goes to the server once the returned promise settles. A
	 * case holds the boundary between a work error and its cleanup open with it.
	 */
	readonly beforeRollback?: (failed: LeftError, reservation: LeftReservation) => Promise<void>;
}

/** The after-case read: the backend, the value still on it, and the rows of the temporary table when one was named. */
export interface LeftAfterRead {
	readonly pid: number;
	readonly value: string;
	readonly rows: number | undefined;
}

export interface LeftClient {
	readonly client: LeftStoreClient;
	readonly record: LeftRecord;
	/** Leave the setting before the store runs: take a backend as for the store, and answer the read made on it. */
	prime(): Promise<LeftRead>;
	/**
	 * One message that reads the pid and the value still on the backend and
	 * sends `setting.again`; then, with `temporaryTable`, the rows of that
	 * table on the same backend.
	 */
	readAfter(setting: LeftSetting, temporaryTable?: string): Promise<LeftAfterRead>;
	/**
	 * Close the connection the client holds now, so the next reservation gets a new backend. It reads the backend's
	 * pid first, the test's own message: postgres.js's client can end only a connection a statement ran on without
	 * sending one more (`PostgresStoreClient`'s reserved `close()`), and the server log must hold no statement but
	 * the store's and the test's.
	 */
	retire(): Promise<void>;
	end(): Promise<void>;
}

/**
 * Whether `url` reaches PostgreSQL itself, not a pooler, by what the endpoint answers. PostgreSQL names the backend
 * that serves a connection twice: at login in BackendKeyData (the process a cancel request names) and in
 * `pg_backend_pid()`. A pooler such as PgBouncer answers the login with a key of its own and runs the statement on
 * a server connection of its pool, so the two differ; a port mapping (Docker's) or a TCP proxy passes both on from
 * the server, so they agree. Ports do not decide it: behind a mapped port, `inet_server_port()` is another port
 * than the URL's with no pooler at all. Rejects when no server answers within 5 s.
 */
export async function reachesPostgresDirectly(url: string): Promise<boolean> {
	const sql = postgres(url, { max: 1, connect_timeout: 5, fetch_types: false, onnotice: () => {} });
	try {
		const result = await sql.unsafe("SELECT pg_catalog.pg_backend_pid() AS pid");
		// postgres.js 4.4.0 keeps the login's BackendKeyData on each result as `state` (connection.js `CommandComplete`).
		const named = result.state.pid;
		if (typeof named !== "number") throw new Error("reachesPostgresDirectly: the login answered no BackendKeyData");
		return Number(result[0]?.pid) === named;
	} finally {
		await sql.end({ timeout: 1 });
	}
}

/** Times a reservation is taken again when its connection turns out closed (the server ended an idle one). */
const TAKE_ATTEMPTS = 3;

/** `err` as {@link LeftError}: Bun's errors are duck-typed by their `errno` and `code`, as the store reads them. */
export function leftError(err: unknown): LeftError {
	const object = typeof err === "object" && err !== null;
	return {
		errno: object && "errno" in err && typeof err.errno === "string" ? err.errno : undefined,
		code: object && "code" in err && typeof err.code === "string" ? err.code : undefined,
		message: err instanceof Error ? err.message : String(err),
	};
}

function connectionClosed(err: unknown): boolean {
	return leftError(err).code === "ERR_POSTGRES_CONNECTION_CLOSED";
}

type Rows = Array<Record<string, unknown>>;

/** SQLSTATE 57014: the server canceled a statement, here by a left `statement_timeout`. */
const QUERY_CANCELED = "57014";

/**
 * The backend pid of `connection`, read with the test's own message. That message runs under the setting the test
 * left on the backend, so a left `statement_timeout` cancels it (57014) when the server stalls that long, as on a
 * loaded host: the read is sent again, up to {@link TAKE_ATTEMPTS} times. The store sent nothing, and the server log
 * rule does not count the cancel against it (see {@link checkServerLog}).
 */
export async function backendPid(connection: SqlSessionStorageTransaction): Promise<number> {
	for (let attempt = 1; ; attempt++) {
		try {
			const [row] = (await connection.unsafe(`${LEFT_MARKER} SELECT pg_catalog.pg_backend_pid() AS pid`)) as Rows;
			return Number(row?.pid);
		} catch (err) {
			if (attempt < TAKE_ATTEMPTS && leftError(err).errno === QUERY_CANCELED) continue;
			throw err;
		}
	}
}

/**
 * One message: read the pid and the value, send `statement`, read the value
 * again. The explicit transaction ends before the last read, so a setting
 * that takes effect from the next transaction (`SET SESSION
 * CHARACTERISTICS`) shows there.
 */
async function leave(
	connection: SqlSessionStorageTransaction,
	setting: LeftSetting,
	statement: string,
): Promise<LeftRead> {
	const results = (await connection.unsafe(
		`${LEFT_MARKER} BEGIN; SELECT pg_catalog.pg_backend_pid() AS pid, ${setting.value} AS value; ${statement}; ` +
			`COMMIT; SELECT ${setting.value} AS value`,
	)) as unknown as Rows[];
	const [first] = results[1] ?? [];
	const [last] = results[results.length - 1] ?? [];
	return { pid: Number(first?.pid), before: String(first?.value), value: String(last?.value) };
}

/** A client of `options.url` for the store; see the module comment. */
export function leftClient(options: LeftClientOptions): LeftClient {
	const sql = openTestStoreClient(options.url, { max: options.max });
	const record: LeftRecord = {
		entry: options.entry,
		pids: [],
		messages: [],
		errors: [],
		reservations: [],
		lefts: [],
	};
	const reads = new Map<number, LeftRead>();

	/** Record `pid`; true the first time. */
	const see = (pid: number): boolean => {
		if (record.pids.includes(pid)) return false;
		record.pids.push(pid);
		return true;
	};

	/** A reserved connection whose backend carries the left setting, and that backend's pid. */
	const take = async (): Promise<{ connection: SqlSessionStorageReservedConnection; pid: number }> => {
		for (let attempt = 1; ; attempt++) {
			const connection = await sql.reserve();
			try {
				const pid = await backendPid(connection);
				if (see(pid)) {
					const setting = options.left?.(record.pids.length);
					const read = setting
						? await leave(connection, setting, setting.statement)
						: { pid, before: "", value: "" };
					if (setting) record.lefts.push({ ...read, statement: setting.statement });
					reads.set(pid, read);
				}
				return { connection, pid };
			} catch (err) {
				if (attempt < TAKE_ATTEMPTS && connectionClosed(err)) {
					await connection.close().catch(() => undefined);
					continue;
				}
				connection.release();
				throw new Error(
					`left-setting harness: its own message on a store connection failed: ${leftError(err).message}`,
					{
						cause: err,
					},
				);
			}
		}
	};

	/** Send one message of the store's on `executor` and record it. */
	const send = async (
		executor: SqlSessionStorageTransaction,
		pid: number,
		via: LeftMessage["via"],
		query: string,
		values: unknown[] | undefined,
		onError?: (error: LeftError) => void,
	): Promise<SqlSessionStorageResult> => {
		record.messages.push({ pid, via, sql: query });
		try {
			return (await executor.unsafe(query, values)) as SqlSessionStorageResult;
		} catch (err) {
			const error = leftError(err);
			record.errors.push({ ...error, pid });
			onError?.(error);
			throw err;
		}
	};

	const unsafe = async (query: string, values?: unknown[]): Promise<SqlSessionStorageResult> => {
		const { connection, pid } = await take();
		try {
			return await send(connection, pid, "unsafe", query, values);
		} finally {
			connection.release();
		}
	};

	const transaction = async (
		callback: (transaction: SqlSessionStorageTransaction) => Promise<void>,
	): Promise<void> => {
		const { connection, pid } = await take();
		let begun = false;
		try {
			await send(connection, pid, "transaction", "BEGIN", undefined);
			begun = true;
			await callback({ unsafe: (query, values) => send(connection, pid, "transaction", query, values) });
			await send(connection, pid, "transaction", "COMMIT", undefined);
		} catch (err) {
			if (begun && !connectionClosed(err)) {
				await send(connection, pid, "transaction", "ROLLBACK", undefined).catch(() => undefined);
			}
			throw err;
		} finally {
			connection.release();
		}
	};

	const reserve = async (): Promise<LeftReservedConnection> => {
		const { connection, pid } = await take();
		const reservation: LeftReservation = { pid, releases: 0, closes: 0, closeError: undefined };
		record.reservations.push(reservation);
		let last: LeftError | undefined;
		// The error of the previous message on this connection; a message that succeeds clears it.
		let failed: LeftError | undefined;
		return {
			unsafe: async (query, values) => {
				const previous = failed;
				failed = undefined;
				if (previous && query === "ROLLBACK") await options.beforeRollback?.(previous, reservation);
				return send(connection, pid, "reserve", query, values, error => {
					last = error;
					failed = error;
				});
			},
			release: async () => {
				reservation.releases++;
				connection.release();
			},
			close: async () => {
				reservation.closes++;
				reservation.closeError = last;
				await connection.close();
			},
		};
	};

	const client: LeftStoreClient = {
		options: sql.options,
		unsafe,
		transaction,
		end: () => sql.end(),
		...(options.reserve === false ? {} : { reserve }),
	};

	return {
		client,
		record,
		async prime() {
			const { connection, pid } = await take();
			connection.release();
			return reads.get(pid) ?? { pid, before: "", value: "" };
		},
		async readAfter(setting, temporaryTable) {
			const connection = await sql.reserve();
			try {
				const read = await leave(connection, setting, setting.again);
				see(read.pid);
				let rows: number | undefined;
				if (temporaryTable !== undefined) {
					try {
						const [row] = (await connection.unsafe(
							`${LEFT_MARKER} SELECT count(*)::int AS rows FROM pg_temp.${temporaryTable}`,
						)) as Rows;
						rows = Number(row?.rows);
					} catch {
						rows = undefined;
					}
				}
				return { pid: read.pid, value: read.before, rows };
			} finally {
				connection.release();
			}
		},
		async retire() {
			const connection = await sql.reserve();
			await backendPid(connection);
			await connection.close();
		},
		async end() {
			await sql.end();
		},
	};
}

/** A backend the store used, for {@link checkServerLog}: the messages the client recorded it sending there. */
export interface LeftLogPid {
	readonly messages: number;
	/** The entry of the case the backend served. */
	readonly entry?: string;
}

/** Every backend `records` saw, each with the store's messages to it and the entry of its case. */
export function logPids(records: readonly LeftRecord[]): Map<number, LeftLogPid> {
	const pids = new Map<number, LeftLogPid>();
	for (const record of records) {
		for (const pid of record.pids) {
			const messages = record.messages.filter(message => message.pid === pid).length;
			const known = pids.get(pid);
			pids.set(pid, { messages: (known?.messages ?? 0) + messages, entry: known?.entry ?? record.entry });
		}
	}
	return pids;
}

/** One log line, with the lines that continue it (each begins with a tab). */
export interface LeftLogLine {
	readonly pid: number;
	readonly app: string;
	readonly code: string;
	readonly level: string;
	/** The line as the log holds it, continuation lines included. */
	readonly line: string;
}

export interface LeftLogVerdict {
	/** The lines of the store's backends that the rule does not allow. */
	readonly flagged: LeftLogLine[];
	/** Each store backend whose `statement:` and `execute` lines, less the test's own, are not one per message. */
	readonly counts: Array<{ readonly pid: number; readonly lines: number; readonly messages: number }>;
	/** The allowed openings that appear on the store's backends. */
	readonly openings: string[];
	/** The `ERROR` lines of the store's backends, less those of the test's own messages. */
	readonly errors: LeftLogLine[];
	/** The store backends of a debug print entry on which the rule accepted a parse tree or plan line. */
	readonly debugPrint: Array<{ readonly pid: number; readonly entry: string }>;
}

const LOG_PREFIX = /^.*? pid=(\d+) app=(.*?) code=([0-9A-Z]{5}) ([A-Z0-9]+): {2}/;
const EXECUTE = /^execute [^:]+: /;

/** The text of a `statement:` or `execute` line, as the `STATEMENT` record of its `ERROR` gives it; else undefined. */
function loggedText(record: { readonly level: string; readonly message: string }): string | undefined {
	if (record.level !== "LOG") return undefined;
	if (record.message.startsWith("statement: ")) return record.message.slice(11);
	const execute = EXECUTE.exec(record.message);
	return execute ? record.message.slice(execute[0].length) : undefined;
}

const DEBUG_PRINT_MESSAGES = ["parse tree:", "rewritten parse tree:", "plan:"];
/**
 * The records PostgreSQL writes with a debug print's `LOG` record, in order:
 * the tree or plan as `DETAIL`, then the query as `STATEMENT`.
 */
const DEBUG_PRINT_FOLLOWERS = ["DETAIL", "STATEMENT"];

interface ParsedLine extends LeftLogLine {
	/** The message after the level, continuation lines joined with newlines. */
	message: string;
	line: string;
}

function* logLines(log: string): Generator<ParsedLine> {
	let current: ParsedLine | undefined;
	for (const physical of log.split("\n")) {
		if (physical.startsWith("\t")) {
			if (current) {
				current.message += `\n${physical.slice(1)}`;
				current.line += `\n${physical}`;
			}
			continue;
		}
		if (current) yield current;
		const match = LOG_PREFIX.exec(physical);
		current = match
			? {
					pid: Number(match[1]),
					app: match[2] ?? "",
					code: match[3] ?? "",
					level: match[4] ?? "",
					message: physical.slice(match[0].length),
					line: physical,
				}
			: undefined;
	}
	if (current) yield current;
}

/**
 * Judge each line of the store's backends (`pids`) in `log`. A line is
 * allowed when it shows `app=` {@link PG_APPLICATION_NAME}, or is a
 * `statement:` line whose text is one of `openings`, `COMMIT`, `ROLLBACK` or
 * begins with `marker`. A complete exact opening at position 0 immediately
 * followed by literal `"; "` also allows a combined statement and records
 * that opening. On a backend of a {@link DEBUG_PRINT_ENTRIES} case, a
 * `LOG` line holding a parse tree, a rewritten parse tree or a plan is
 * allowed too, with the `DETAIL` and `STATEMENT` records that directly follow
 * it on that backend. An `ERROR` record directly followed, on its backend,
 * by a `STATEMENT` record that begins with `marker` is the test's own
 * message's error (a left `statement_timeout` can cancel it), not the
 * store's: both records are allowed and neither is in `errors`. Every other
 * line of those backends is flagged. Each
 * backend's `statement:` and `execute` lines, less those that begin with
 * `marker`, must number its recorded messages. A message of the store's
 * that the server refused before it logged it (an extended-protocol `Parse`
 * or `Bind` that fails, as a `SELECT` of a table the role may not read fails
 * at `Bind`, logs no `execute` line) counts by the `STATEMENT` record of
 * its `ERROR`: one whose text is not that of the `statement:` or `execute`
 * line just before the `ERROR` on its backend (`DETAIL` records aside),
 * which counted the message already. Lines of other backends are not read.
 */
export function checkServerLog(
	log: string,
	pids: ReadonlyMap<number, LeftLogPid>,
	openings: readonly string[],
	marker: string,
): LeftLogVerdict {
	const allowed = new Set(openings);
	const flagged: LeftLogLine[] = [];
	const errors: LeftLogLine[] = [];
	const seen = new Set<string>();
	const accepted = new Map<number, string>();
	/** For a backend whose last record was part of an accepted debug print: the levels its next record may have. */
	const follows = new Map<number, readonly string[]>();
	const lines = new Map<number, number>();
	const records = [...logLines(log)];
	/** The `ERROR` records of the test's own messages, each with the `STATEMENT` record that names the message. */
	const ownFailures = new Set<ParsedLine>();
	/** The `STATEMENT` records of the store's messages the server refused before it logged them. */
	const refused = new Set<ParsedLine>();
	const lastError = new Map<number, ParsedLine>();
	/** Per backend: the text of its last `statement:` or `execute` line, while no other record but `DETAIL` follows. */
	const logged = new Map<number, string | undefined>();
	for (const record of records) {
		const error = lastError.get(record.pid);
		lastError.delete(record.pid);
		if (error && record.level === "STATEMENT") {
			if (record.message.startsWith(marker)) {
				ownFailures.add(error);
				ownFailures.add(record);
			} else if (logged.get(record.pid) !== record.message) {
				refused.add(record);
			}
		}
		if (record.level === "ERROR") lastError.set(record.pid, record);
		else if (record.level !== "DETAIL") logged.set(record.pid, loggedText(record));
	}
	for (const parsed of records) {
		const store = pids.get(parsed.pid);
		if (!store || ownFailures.has(parsed)) continue;
		const { message, ...line } = parsed;
		const statement = line.level === "LOG" && message.startsWith("statement: ") ? message.slice(11) : undefined;
		const own = statement?.startsWith(marker) === true;
		if (
			((statement !== undefined || (line.level === "LOG" && EXECUTE.test(message))) && !own) ||
			refused.has(parsed)
		) {
			lines.set(line.pid, (lines.get(line.pid) ?? 0) + 1);
		}
		if (line.level === "ERROR") errors.push(line);
		let opening: string | undefined;
		if (statement !== undefined) {
			opening = allowed.has(statement)
				? statement
				: openings.find(opening => statement.startsWith(opening) && statement.startsWith("; ", opening.length));
		}
		if (opening !== undefined) seen.add(opening);
		const followers = follows.get(line.pid) ?? [];
		follows.delete(line.pid);
		const follower = followers.indexOf(line.level);
		if (follower !== -1) {
			follows.set(line.pid, followers.slice(follower + 1));
			continue;
		}
		if (line.app === PG_APPLICATION_NAME) continue;
		if (
			statement !== undefined &&
			(own || statement === "COMMIT" || statement === "ROLLBACK" || opening !== undefined)
		) {
			continue;
		}
		if (
			store.entry !== undefined &&
			DEBUG_PRINT_ENTRIES.includes(store.entry) &&
			line.level === "LOG" &&
			DEBUG_PRINT_MESSAGES.some(prefix => message.startsWith(prefix))
		) {
			accepted.set(line.pid, store.entry);
			follows.set(line.pid, DEBUG_PRINT_FOLLOWERS);
			continue;
		}
		flagged.push(line);
	}
	const counts: Array<{ pid: number; lines: number; messages: number }> = [];
	for (const [pid, { messages }] of pids) {
		const found = lines.get(pid) ?? 0;
		if (found !== messages) counts.push({ pid, lines: found, messages });
	}
	return {
		flagged,
		counts,
		openings: openings.filter(opening => seen.has(opening)),
		errors,
		debugPrint: [...accepted].map(([pid, entry]) => ({ pid, entry })),
	};
}
