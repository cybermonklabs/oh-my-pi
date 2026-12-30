/**
 * A SQL store holds every client error (`SqlDriverError.of`) at the one place it enters the store, and a held error
 * must make the store decide exactly as the bare error did. Each row injects one client error through a wrapped
 * client, on the real database, and checks the store's decision: a deadlock or a serialization failure runs the
 * write again, a NOWAIT refusal or a primary-key collision runs the claim or the rename again, a privilege refusal
 * at start-up leaves a table out, an idle end, a left read-only setting, a closed connection and a FATAL in an
 * append's first round trip each end their connection as the store's rule for them says, a fence's lock timeout is
 * the store's temporary refusal, and a failed claim's log line names the codes. Those classifiers are the store's
 * own, not exported, so each row drives one through the store; its expected outcome is the one the store gives the
 * bare error.
 *
 * Each error is injected twice: as a plain error with the driver's code fields, and as an `AggregateError` that
 * carries them on itself (a wrapped driver's shape: one uncoded error inside, an uncoded cause). A classifier that
 * reads an error's own fields reads the aggregate's, so the held aggregate must keep them.
 *
 * Every database row runs only when its URL is set (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`). The
 * SQLite rows always run: a duplicate column that another start added, and errors at the depth a classifier stops
 * reading a chain, where a held error must keep the codes and the shape the bare one has.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import {
	isIdleTransactionTimeout,
	isPostgresLeaseFenceTimeout,
	isSessionStoreOutage,
	isSqlStoreError,
	SqlDriverError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageTransaction,
	StoreError,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb, rejection, transcript } from "./sql-session-lease-fixture";

const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL = process.env.OMP_TEST_SQL_MYSQL_URL;
const ID = "01a2a555-3570-7000-8000-0000000000d1";
/** A `writeText`'s own statement on PostgreSQL: the session row's upsert, which writes its content. */
const PG_ROW_UPSERT = /ON CONFLICT \(path\) DO UPDATE SET content = excluded\.content\b/;
/** An append's first round trip on PostgreSQL: the only statement that carries the read-only check's mark. */
const PG_FIRST_ROUND_TRIP = /omp_read_only_default/;
/** The message of every PostgreSQL connection the store closes because no transaction can repair it. */
const PG_REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
/** The debug line of a claim that met an error. */
const CLAIM_FAILED = "SqlSessionStorage could not claim a session";
/**
 * The comment a MySQL claim attempt on a reserved connection ends each statement of its transaction with: its own
 * token. Bun's client reserves connections, so every MySQL claim here sends it.
 */
const CLAIM_TOKEN = /\s*\/\* omp-claim-[0-9a-f]+ \*\/$/;
/** That attempt's first statement: it runs on its own connection, so it opens no `transaction()` of the client's. */
const CLAIM_BEGIN = /^START TRANSACTION \/\* omp-claim-[0-9a-f]+ \*\/$/;

afterEach(() => {
	vi.restoreAllMocks();
});

type Fields = Record<string, unknown>;

/** A client's error with the code fields `fields`. */
function plain(fields: Fields, message: string): Error {
	return Object.assign(new Error(message), fields);
}

/** The same code fields on an `AggregateError` a wrapped driver rejects with: one uncoded error in it, an uncoded cause. */
function aggregate(fields: Fields, message: string): Error {
	return Object.assign(
		new AggregateError([new Error(`underlying: ${message}`)], `from a wrapped driver: ${message}`, {
			cause: new Error("rollback completed"),
		}),
		fields,
	);
}

const SHAPES = [
	["a plain error", plain],
	["an AggregateError with the codes on itself", aggregate],
] as const;

/** One client error the wrapped client answers with. */
interface Injection {
	/** The statement it answers; `"transaction"` answers the next `transaction()` call, before it runs. */
	at: RegExp | "transaction" | ((query: string) => boolean);
	/** The error. With `afterSending`, the statement ran and failed with `sent`, and the client rejects with this. */
	error: (sent?: unknown) => unknown;
	/** Send the statement, and answer only its failure. */
	afterSending?: boolean;
	/** How many more times it answers. */
	left: number;
}

/** What the wrapped client saw while armed. */
interface Seen {
	armed: boolean;
	statements: string[];
	transactions: number;
	closed: number;
}

/**
 * `client`, whose statements (on the client, in a transaction and on a reserved connection) and `transaction()`
 * calls each `injections` entry answers while `seen.armed`, at most `left` times; every other one runs on `client`.
 */
function injecting(client: SqlSessionStorageClient, injections: Injection[], seen: Seen): SqlSessionStorageClient {
	const matches = (at: RegExp | ((query: string) => boolean), query: string): boolean =>
		typeof at === "function" ? at(query) : at.test(query);
	const due = (query: string): Injection | undefined => {
		if (!seen.armed) return undefined;
		return injections.find(each => each.left > 0 && each.at !== "transaction" && matches(each.at, query));
	};
	const guard = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (seen.armed) seen.statements.push(query);
			const injection = due(query);
			if (!injection) return executor.unsafe(query, values);
			if (!injection.afterSending) {
				injection.left--;
				throw injection.error();
			}
			try {
				return await executor.unsafe(query, values);
			} catch (sent) {
				injection.left--;
				throw injection.error(sent);
			}
		},
	});
	const reserve = client.reserve;
	return {
		options: client.options,
		unsafe: (query, values) => guard(client).unsafe(query, values),
		transaction: callback => {
			if (seen.armed) seen.transactions++;
			const injection = seen.armed ? injections.find(each => each.left > 0 && each.at === "transaction") : undefined;
			if (injection) {
				injection.left--;
				return Promise.reject(injection.error());
			}
			return client.transaction(transaction => callback(guard(transaction)));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					reserve: async (): Promise<SqlSessionStorageReservedConnection> => {
						const connection = await reserve.call(client);
						return {
							...guard(connection),
							release: () => connection.release(),
							close: () => {
								if (seen.armed) seen.closed++;
								return connection.close();
							},
						};
					},
				}
			: {}),
	};
}

/** A store of `db` on a client that `injections` answer once armed. */
async function injected(
	db: LeaseDb,
	injections: Injection[],
	options: { claims?: boolean } = {},
): Promise<{ storage: SqlSessionStorage; seen: Seen }> {
	const seen: Seen = { armed: false, statements: [], transactions: 0, closed: 0 };
	const storage = await db.open({
		claims: options.claims ?? false,
		wrap: client => injecting(client, injections, seen),
	});
	return { storage, seen };
}

/** `"done"` once `step` resolves, else what it rejected with; the client is armed for that step alone. */
async function whileArmed(seen: Seen, step: () => Promise<unknown>): Promise<unknown> {
	seen.armed = true;
	try {
		return await step().then(
			() => "done",
			(err: unknown) => err,
		);
	} finally {
		seen.armed = false;
	}
}

function sessionFile(db: LeaseDb, name = "a"): string {
	return path.join(db.dir.path(), "sessions", name, `2026-12-28T00-00-00-000Z_${ID}.jsonl`);
}

const line = (id: string): string => `${JSON.stringify({ type: "custom", id })}\n`;

/** The fields of `spy`'s calls whose message is `message`. */
function loggedFields(spy: { mock: { calls: unknown[][] } }, message: string): Fields[] {
	return spy.mock.calls.filter(call => call[0] === message).map(call => call[1] as Fields);
}

/**
 * The codes each claim-failure line of `spy` names, and whether there was one: a failed claim is logged where the
 * claim met it and again where its caller did, each line with the same fields.
 */
function claimFailures(spy: { mock: { calls: unknown[][] } }): { logged: boolean; lines: Fields[] } {
	const lines = loggedFields(spy, CLAIM_FAILED).map(({ sessionId, sqlstate, code, reason }) => ({
		sessionId,
		sqlstate,
		code,
		reason,
	}));
	return { logged: lines.length > 0, lines };
}

/** Every logger call and console warning or error from here on, as one text a client's words can be looked for in. */
function loggedText(): () => string {
	const spies = [
		vi.spyOn(logger, "error"),
		vi.spyOn(logger, "warn"),
		vi.spyOn(logger, "info"),
		vi.spyOn(logger, "debug"),
		vi.spyOn(console, "warn"),
		vi.spyOn(console, "error"),
	];
	return () => spies.map(spy => Bun.inspect(spy.mock.calls, { depth: 8 })).join("\n");
}

describe.skipIf(!MYSQL)("MySQL: a held client error decides as the bare one did", () => {
	const open = (): Promise<LeaseDb> => openLeaseDb("mysql", MYSQL ?? "");
	const conflicts = [
		["a deadlock (errno 1213, SQLSTATE 40001)", { code: "ERR_MYSQL_SERVER_ERROR", errno: 1213, sqlState: "40001" }],
		[
			"a serialization failure its SQLSTATE alone names (40001)",
			{ code: "ERR_MYSQL_SERVER_ERROR", sqlState: "40001" },
		],
	] as const;

	// isRetryableConflict: the write's transaction() rejects once, as the store's write retry reads it.
	for (const [kind, fields] of conflicts) {
		for (const [shape, make] of SHAPES) {
			it(`runs a write again after ${kind}, as ${shape}, and stores it`, async () => {
				await using db = await open();
				const { storage, seen } = await injected(db, [
					{ at: "transaction", error: () => make(fields, "Deadlock found when trying to get lock"), left: 1 },
				]);
				const file = sessionFile(db);
				const content = transcript(ID, "after a conflict");
				const outcome = await whileArmed(seen, () => storage.writeText(file, content));
				expect({ outcome, transactions: seen.transactions, row: (await db.row(file))?.content }).toEqual({
					outcome: "done",
					transactions: 2,
					row: content,
				});
			});
		}
	}

	// isLockTimeoutError and isPrimaryKeyViolation: the claim's lock read and its insert each run again.
	const claimLock = (query: string): boolean => {
		const bare = query.trim().replace(CLAIM_TOKEN, "");
		return bare.endsWith("FOR UPDATE NOWAIT") && !/^SELECT CASE\b/.test(bare);
	};
	/** MariaDB sends a claim's insert under this bound of its lock wait; MySQL sends the insert bare. */
	const mariadbBound = String.raw`(?:SET STATEMENT innodb_lock_wait_timeout = \d+ FOR )?`;
	/** The claim's insert into `db`'s lease table as the store sends it: that table's exact name, then its column list. */
	const claimInsert = (db: LeaseDb): RegExp =>
		new RegExp(`^${mariadbBound}INSERT INTO ${db.leaseTable.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} \\(`);
	const claimRefusals = [
		[
			"its NOWAIT lock read refused (errno 3572)",
			(_db: LeaseDb) => claimLock,
			{ code: "ERR_MYSQL_SERVER_ERROR", errno: 3572, sqlState: "HY000" },
		],
		[
			"its insert meeting another claim's row (errno 1062)",
			claimInsert,
			{ code: "ERR_MYSQL_SERVER_ERROR", errno: 1062, sqlState: "23000" },
		],
	] as const;
	for (const [kind, at, fields] of claimRefusals) {
		for (const [shape, make] of SHAPES) {
			it(`runs a claim again after ${kind}, as ${shape}, and holds the lease`, async () => {
				await using db = await open();
				const injections: Injection[] = [{ at: at(db), error: () => make(fields, "refused"), left: 1 }];
				const { storage, seen } = await injected(db, injections, { claims: true });
				const outcome = await whileArmed(seen, async () => {
					await storage.acquireSessionClaim?.(ID, sessionFile(db));
				});
				expect({ outcome, injected: injections[0]?.left, leases: (await db.leases(ID)).length }).toEqual({
					outcome: "done",
					injected: 0,
					leases: 1,
				});
			});
		}
	}

	// The matcher names the lease table exactly: a table whose name only begins with it is another table.
	it("leaves alone an insert into a table whose name only begins with the lease table's", async () => {
		await using db = await open();
		const sibling = `${db.leaseTable}$other`;
		await db.sql(`CREATE TABLE \`${sibling}\` (n INT NOT NULL)`);
		const [, , collision] = claimRefusals[1];
		const injections: Injection[] = [{ at: claimInsert(db), error: () => plain(collision, "refused"), left: 1 }];
		const seen: Seen = { armed: false, statements: [], transactions: 0, closed: 0 };
		const driver = new SQL(db.dsn);
		try {
			const bound = db.server === "mariadb" ? "SET STATEMENT innodb_lock_wait_timeout = 1 FOR " : "";
			const wrapped = injecting(driver, injections, seen);
			// The other table spelled both ways: quoted, and bare (`$` is a letter of a bare MySQL name).
			const inserts = [
				await whileArmed(seen, () => wrapped.unsafe(`${bound}INSERT INTO \`${sibling}\` (n) VALUES (7)`)),
				await whileArmed(seen, () => wrapped.unsafe(`${bound}INSERT INTO ${sibling} (n) VALUES (8)`)),
			];
			const [stored] = await db.sql(`SELECT COUNT(*) AS n FROM \`${sibling}\``);
			const left = injections[0]?.left;
			const claimed = await injected(db, injections, { claims: true });
			const claim = await whileArmed(claimed.seen, async () => {
				await claimed.storage.acquireSessionClaim?.(ID, sessionFile(db));
			});
			expect({
				sibling: { inserts, rows: Number(stored?.n), injectionLeft: left },
				claim: { outcome: claim, injectionLeft: injections[0]?.left, leases: (await db.leases(ID)).length },
			}).toEqual({
				sibling: { inserts: ["done", "done"], rows: 2, injectionLeft: 1 },
				claim: { outcome: "done", injectionLeft: 0, leases: 1 },
			});
		} finally {
			await driver.end();
			await db.sql(`DROP TABLE \`${sibling}\``);
		}
	});

	// isPrimaryKeyViolation: a rename whose UPDATE meets a destination row another client made runs again.
	for (const [shape, make] of SHAPES) {
		it(`runs a rename again after a primary-key collision (errno 1062), as ${shape}, and renames`, async () => {
			await using db = await open();
			const renameRow = new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`);
			const collision = { code: "ERR_MYSQL_SERVER_ERROR", errno: 1062, sqlState: "23000" };
			const injections: Injection[] = [{ at: renameRow, error: () => make(collision, "Duplicate entry"), left: 1 }];
			const { storage, seen } = await injected(db, injections);
			const [src, dst] = [sessionFile(db, "src"), sessionFile(db, "dst")];
			const content = transcript(ID, "renamed");
			await storage.writeText(src, content);
			const outcome = await whileArmed(seen, () => storage.rename(src, dst));
			expect({
				outcome,
				renames: seen.statements.filter(query => renameRow.test(query)).length,
				src: await db.row(src),
				dst: (await db.row(dst))?.content,
			}).toEqual({ outcome: "done", renames: 2, src: undefined, dst: content });
		});
	}

	// isPrivilegeRefusal: a login that may not make the spend table still opens the store, without it.
	for (const [shape, make] of SHAPES) {
		it(`opens without the spend table when its CREATE is refused for want of a privilege (errno 1142), as ${shape}`, async () => {
			await using db = await open();
			const refusal = { code: "ERR_MYSQL_SERVER_ERROR", errno: 1142, sqlState: "42000" };
			const injections: Injection[] = [
				{
					at: /^CREATE TABLE IF NOT EXISTS \S*_spend\b/,
					error: () => make(refusal, "CREATE command denied"),
					left: 1,
				},
			];
			const seen: Seen = { armed: true, statements: [], transactions: 0, closed: 0 };
			const opening = db.open({ claims: false, wrap: client => injecting(client, injections, seen) });
			const opened = await opening.then(
				() => "opened",
				(err: unknown) => err,
			);
			expect({ opened, injected: injections[0]?.left }).toEqual({ opened: "opened", injected: 0 });
		});
	}

	// storeErrorFields: a claim that meets an error it does not retry logs the codes, from the error or its cause.
	const unretried = { code: "ERR_MYSQL_SERVER_ERROR", errno: 1290, sqlState: "HY000" };
	const logShapes = [
		...SHAPES,
		[
			"an uncoded AggregateError whose cause has the codes",
			(fields: Fields, message: string) =>
				new AggregateError([new Error(`underlying: ${message}`)], message, { cause: plain(fields, message) }),
		],
	] as const;
	for (const [shape, make] of logShapes) {
		it(`logs the codes of a claim's failure, as ${shape}`, async () => {
			await using db = await open();
			const injections: Injection[] = [{ at: CLAIM_BEGIN, error: () => make(unretried, "read only"), left: 1 }];
			const { storage, seen } = await injected(db, injections, { claims: true });
			const debug = vi.spyOn(logger, "debug");
			await whileArmed(seen, async () => {
				await storage.acquireSessionClaim?.(ID, sessionFile(db));
			});
			const failures = claimFailures(debug);
			expect(failures).toEqual({
				logged: true,
				lines: failures.lines.map(() => ({
					sessionId: ID,
					sqlstate: "HY000",
					code: "ERR_MYSQL_SERVER_ERROR",
					reason: null,
				})),
			});
		});
	}
});

describe.skipIf(!POSTGRES)("PostgreSQL: a held client error decides as the bare one did", () => {
	const open = (): Promise<LeaseDb> => openLeaseDb("postgres", POSTGRES ?? "");
	const server = (errno: string, severity = "ERROR") => ({ code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });
	const commit = /^COMMIT$/;
	/**
	 * The write attempts `seen` holds, counted by each write's own statement (the row's upsert, an append's first round
	 * trip), not by `BEGIN`: a transaction the store opens for anything else, such as one that waits for a lost write
	 * and rolls back, is no attempt.
	 */
	const writeAttempts = (seen: Seen): number =>
		seen.statements.filter(query => PG_ROW_UPSERT.test(query) || PG_FIRST_ROUND_TRIP.test(query)).length;

	/** A write whose COMMIT the client answers once with `error`, and what came of it. */
	async function failedCommit(error: () => unknown) {
		await using db = await open();
		const { storage, seen } = await injected(db, [{ at: commit, error, left: 1 }]);
		const file = sessionFile(db);
		const content = transcript(ID, "after a failed commit");
		const warn = vi.spyOn(logger, "warn");
		const outcome = await whileArmed(seen, () => storage.writeText(file, content));
		return {
			outcome,
			attempts: writeAttempts(seen),
			closed: seen.closed,
			stored: (await db.row(file))?.content === content,
			repairs: loggedFields(warn, PG_REPAIR_WARNING).map(fields => fields.sqlstate),
		};
	}

	// isRetryableConflict: the write's COMMIT answers a deadlock or a serialization failure, and the write runs again.
	for (const [kind, errno] of [
		["a deadlock (40P01)", "40P01"],
		["a serialization failure (40001)", "40001"],
	] as const) {
		for (const [shape, make] of SHAPES) {
			it(`runs a write again after ${kind} on its reserved connection, as ${shape}, and stores it`, async () => {
				expect(await failedCommit(() => make(server(errno), "could not serialize access"))).toEqual({
					outcome: "done",
					attempts: 2,
					closed: 0,
					stored: true,
					repairs: [],
				});
			});
		}
	}

	// pgSqlstate: an idle end (25P03) runs the transaction again on a new connection; a left read-only setting
	// (25006) closes the connection and runs it again as a repair.
	for (const [shape, make] of SHAPES) {
		it(`runs a write again on a new connection after an idle end (25P03), as ${shape}`, async () => {
			const idleEnd = () =>
				make(server("25P03", "FATAL"), "terminating connection due to idle-in-transaction timeout");
			expect(await failedCommit(idleEnd)).toEqual({
				outcome: "done",
				attempts: 2,
				closed: 1,
				stored: true,
				repairs: [],
			});
		});

		it(`closes the connection and repairs a write after a read-only transaction (25006), as ${shape}`, async () => {
			const readOnly = () => make(server("25006"), "cannot execute INSERT in a read-only transaction");
			expect(await failedCommit(readOnly)).toEqual({
				outcome: "done",
				attempts: 2,
				closed: 1,
				stored: true,
				repairs: ["25006"],
			});
		});

		// pgErrorCode: a closed connection is closed, never rolled back and handed back to the pool.
		it(`closes the connection a write met closed (ERR_POSTGRES_CONNECTION_CLOSED), as ${shape}`, async () => {
			const result = await failedCommit(() => make({ code: "ERR_POSTGRES_CONNECTION_CLOSED" }, "Connection closed"));
			expect({ rejected: result.outcome !== "done", attempts: result.attempts, closed: result.closed }).toEqual({
				rejected: true,
				attempts: 1,
				closed: 1,
			});
		});
	}

	/** An append whose first round trip the client answers once with `error` (unsent), and what came of it. */
	async function failedFirstRoundTrip(error: () => unknown) {
		await using db = await open();
		const injections: Injection[] = [{ at: PG_FIRST_ROUND_TRIP, error, left: 1 }];
		const { storage, seen } = await injected(db, injections);
		const file = sessionFile(db);
		const header = transcript(ID, "before the append");
		await storage.writeText(file, header);
		const writer = storage.openWriter(file);
		try {
			const outcome = await whileArmed(seen, () => writer.append(line("w1")));
			return { outcome, attempts: writeAttempts(seen), closed: seen.closed, content: (await db.row(file))?.content };
		} finally {
			await writer.close().catch(() => undefined);
		}
	}

	// pgTransactionState (severity): a FATAL in the first round trip ended the connection, which committed nothing,
	// so the append runs once more.
	for (const [shape, make] of SHAPES) {
		it(`runs an append again after a FATAL in its first round trip, as ${shape}`, async () => {
			const ended = () => make(server("57P01", "FATAL"), "terminating connection due to administrator command");
			expect(await failedFirstRoundTrip(ended)).toEqual({
				outcome: "done",
				attempts: 2,
				closed: 1,
				content: transcript(ID, "before the append") + line("w1"),
			});
		});

		// isPgReadOnlyRefusal: the read-only check's refusal (22P02 with its mark) is the store's read-only refusal.
		it(`refuses an append as read-only when its first round trip answers the read-only check's refusal, as ${shape}`, async () => {
			const refused = () =>
				make(server("22P02", "FATAL"), 'invalid input syntax for type integer: "omp_read_only_default"');
			const result = await failedFirstRoundTrip(refused);
			expect({
				refusal: result.outcome instanceof StoreError ? result.outcome.reason : result.outcome,
				attempts: result.attempts,
				content: result.content,
			}).toEqual({ refusal: "read-only-default", attempts: 1, content: transcript(ID, "before the append") });
		});
	}

	// isPrimaryKeyViolation: a rename whose UPDATE meets a destination row another client made runs again.
	for (const [shape, make] of SHAPES) {
		it(`runs a rename again after a unique violation (23505), as ${shape}, and renames`, async () => {
			await using db = await open();
			const renameRow = new RegExp(`^UPDATE \\S*\\b${db.table} SET path\\b`);
			const injections: Injection[] = [
				{ at: renameRow, error: () => make(server("23505"), "duplicate key value"), left: 1 },
			];
			const { storage, seen } = await injected(db, injections);
			const [src, dst] = [sessionFile(db, "src"), sessionFile(db, "dst")];
			const content = transcript(ID, "renamed");
			await storage.writeText(src, content);
			const outcome = await whileArmed(seen, () => storage.rename(src, dst));
			expect({
				outcome,
				renames: seen.statements.filter(query => renameRow.test(query)).length,
				src: await db.row(src),
				dst: (await db.row(dst))?.content,
			}).toEqual({ outcome: "done", renames: 2, src: undefined, dst: content });
		});
	}

	// isPrivilegeRefusal: a login that may not make the id table still opens the store, without it.
	for (const [shape, make] of SHAPES) {
		it(`opens without the id table when its statement is refused for want of a privilege (42501), as ${shape}`, async () => {
			await using db = await open();
			let inSavepoint = false;
			const injections: Injection[] = [
				{
					at: query => {
						if (query === "SAVEPOINT omp_session_ids") inSavepoint = true;
						else if (inSavepoint) return true;
						return false;
					},
					error: () => make(server("42501"), "permission denied for schema public"),
					left: 1,
				},
			];
			const seen: Seen = { armed: true, statements: [], transactions: 0, closed: 0 };
			const opening = db.open({ claims: false, wrap: client => injecting(client, injections, seen) });
			const opened = await opening.then(
				() => "opened",
				(err: unknown) => err,
			);
			expect({ opened, injected: injections[0]?.left }).toEqual({ opened: "opened", injected: 0 });
		});
	}

	// storeErrorFields and pgCancelReason: a claim that meets an error it does not retry logs the codes and the
	// cancel's reason, from the error or its cause. The reason is read from the text of the error that has the codes,
	// matched whole: a wrapped driver's aggregate words it its own way, so it is a cancel the store cannot place.
	const cancelled = server("57014");
	const logShapes = [
		["a plain error", plain, "statement-timeout"],
		["an AggregateError with the codes on itself", aggregate, "cancelled"],
		[
			"an uncoded AggregateError whose cause has the codes",
			(fields: Fields, message: string) =>
				new AggregateError([new Error(`underlying: ${message}`)], "a wrapped driver's failure", {
					cause: plain(fields, message),
				}),
			"statement-timeout",
		],
	] as const;
	for (const [shape, make, reason] of logShapes) {
		it(`logs the codes and the reason of a claim's failure, as ${shape}`, async () => {
			await using db = await open();
			const injections: Injection[] = [
				{ at: commit, error: () => make(cancelled, "canceling statement due to statement timeout"), left: 1 },
			];
			const { storage, seen } = await injected(db, injections, { claims: true });
			const debug = vi.spyOn(logger, "debug");
			await whileArmed(seen, async () => {
				await storage.acquireSessionClaim?.(ID, sessionFile(db));
			});
			const failures = claimFailures(debug);
			expect(failures).toEqual({
				logged: true,
				lines: failures.lines.map(() => ({
					sessionId: ID,
					sqlstate: "57014",
					code: "ERR_POSTGRES_SERVER_ERROR",
					reason,
				})),
			});
		});
	}

	/**
	 * A claimed session's append whose fence meets the lease row another transaction holds past the fence's bound
	 * (SQLSTATE 55P03, a real lock timeout); `rewrap` is what the client rejects with in place of the driver's error.
	 */
	async function fenceTimeout(rewrap: (driver: Error) => unknown) {
		await using db = await open();
		let source: Error | undefined;
		const injections: Injection[] = [
			{
				at: PG_FIRST_ROUND_TRIP,
				afterSending: true,
				error: sent => {
					source = sent as Error;
					return rewrap(source);
				},
				left: 1,
			},
		];
		const { storage, seen } = await injected(db, injections, { claims: true });
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "fenced"));
		const writer = storage.openWriter(file);
		await writer.append(line("w0"));
		const unlock = await db.lockLeaseRow(ID);
		const logged = loggedText();
		let error: unknown;
		try {
			error = await whileArmed(seen, () => writer.append(line("w1")));
		} finally {
			await unlock();
		}
		await writer.close().catch(() => undefined);
		release?.();
		return { error, source, logged: logged() };
	}

	// isLockTimeoutError, leaseFenceCause and isPostgresLeaseFenceTimeout.
	for (const [shape, rewrap] of [
		["the driver's own error", (driver: Error) => driver],
		[
			"an AggregateError with the driver's codes on itself",
			(driver: Error) =>
				Object.assign(new AggregateError([driver], "a wrapped driver's lock timeout"), {
					code: Reflect.get(driver, "code"),
					errno: Reflect.get(driver, "errno"),
					severity: Reflect.get(driver, "severity"),
				}),
		],
	] as const) {
		it(`refuses an append whose fence waited past its bound as the fence's lock timeout, as ${shape}`, async () => {
			const { error, source } = await fenceTimeout(rewrap);
			expect(source?.message).toContain("lock timeout");
			expect({
				fenceTimeout: isPostgresLeaseFenceTimeout(error),
				outage: isSessionStoreOutage(error),
				causeErrno: error instanceof Error ? Reflect.get(error.cause as object, "errno") : undefined,
			}).toEqual({ fenceTimeout: true, outage: true, causeErrno: "55P03" });
		}, 60_000);
	}

	it("hands the held driver error on as the fence timeout's cause, its text under driverError and in no message, print or log line", async () => {
		const { error, source, logged } = await fenceTimeout(driver => driver);
		const words = source?.message ?? "";
		expect(words).toContain("lock timeout");
		const cause = error instanceof Error ? error.cause : undefined;
		expect(cause).toBeInstanceOf(SqlDriverError);
		expect({
			errno: Reflect.get(cause as object, "errno"),
			message: (cause as Error).message,
			driverError: Reflect.get(cause as object, "driverError") === source,
		}).toEqual({ errno: "55P03", message: "SQL client error ERR_POSTGRES_SERVER_ERROR 55P03", driverError: true });
		expect((error as Error).message).not.toContain(words);
		expect(Bun.inspect(error, { depth: 8 })).not.toContain(words);
		expect(logged).not.toContain(words);
	}, 60_000);
});

describe("SQLite: a held client error decides as the bare one did", () => {
	const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e47";
	const file = `/sessions/p/2026-11-21T08-00-00-000Z_${id}.jsonl`;
	const header = `${JSON.stringify({ type: "session", id })}\n`;

	// isDuplicateColumnError reads the held error's text (`driverText`): the holder's message has the codes alone.
	it("opens a store whose ALTER met the duplicate column another start added after its column read", async () => {
		const sqlite = new SQL("sqlite://:memory:");
		try {
			await SqlSessionStorage.create({ client: sqlite });
			let hidden = 0;
			let altered = 0;
			const racing: SqlSessionStorageClient = {
				options: sqlite.options,
				unsafe: async (query, values) => {
					if (/ADD COLUMN title /.test(query)) altered++;
					const rows = await sqlite.unsafe(query, values);
					if (!/pragma_table_info/.test(query) || /pk > 0/.test(query)) return rows;
					// The column read misses `title`, as a read before another start added it does.
					return rows.filter((row: unknown) => {
						const title =
							typeof row === "object" && row !== null && "column_name" in row && row.column_name === "title";
						if (title) hidden++;
						return !title;
					});
				},
				transaction: callback => sqlite.transaction(callback),
			};
			const opened = await SqlSessionStorage.create({ client: racing }).then(
				() => "opened",
				(err: unknown) => err,
			);
			// The controls: the column read did miss `title`, and the store did try to add it.
			expect({ hidden: hidden > 0, altered, opened }).toEqual({ hidden: true, altered: 1, opened: "opened" });
		} finally {
			await sqlite.end();
		}
	});

	interface Decisions {
		outage: boolean;
		sql: boolean;
		idle: boolean;
	}
	const decisions = (error: unknown): Decisions => ({
		outage: isSessionStoreOutage(error),
		sql: isSqlStoreError(error),
		idle: isIdleTransactionTimeout(error),
	});
	/** `error` as the cause `depth` errors in, each an uncoded client error. */
	const at = (depth: number, error: Error): Error => {
		let chain = error;
		for (let level = 0; level < depth; level++) chain = new Error(`level ${level}`, { cause: chain });
		return chain;
	};
	const full = { code: "SQLITE_FULL", errno: 13 };
	const none = { outage: false, sql: false, idle: false };
	const cases: Array<[string, () => Error, Decisions]> = [];
	for (const depth of [3, 4, 5]) {
		// A classifier reads an AggregateError's errors, never its own code: a coded aggregate is no refusal at any depth.
		cases.push([
			`an AggregateError with SQLITE_FULL on itself, ${depth} deep`,
			() => at(depth, Object.assign(new AggregateError([new Error("inner")], "aggregate"), full)),
			none,
		]);
	}
	cases.push(
		// Its errors are read one level deeper: at depth three that is four, read; at four it is five, past the limit.
		[
			"an AggregateError holding SQLITE_FULL, 3 deep",
			() => at(3, new AggregateError([plain(full, "full")], "aggregate")),
			{ outage: true, sql: true, idle: false },
		],
		[
			"an AggregateError holding SQLITE_FULL, 4 deep",
			() => at(4, new AggregateError([plain(full, "full")], "aggregate")),
			none,
		],
		["SQLITE_FULL, 4 deep", () => at(4, plain(full, "full")), { outage: true, sql: true, idle: false }],
		["SQLITE_FULL, 5 deep", () => at(5, plain(full, "full")), none],
		[
			"an idle end (25P03), 4 deep",
			() => at(4, plain({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03", severity: "FATAL" }, "idle")),
			{ outage: true, sql: true, idle: true },
		],
		[
			"an idle end (25P03), 5 deep",
			() => at(5, plain({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03", severity: "FATAL" }, "idle")),
			none,
		],
		// An idle end's codes on an AggregateError four deep: its errors are five deep, and its own codes are never read.
		[
			"an AggregateError with an idle end's codes on itself, 4 deep",
			() => at(4, aggregate({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03", severity: "FATAL" }, "idle")),
			none,
		],
	);
	// At and past the depth a classifier reads a chain (four): the held error keeps the codes and the shape there.
	for (const [what, make, expected] of cases) {
		it(`classifies ${what} held through the client as it does bare`, async () => {
			const sqlite = new SQL("sqlite://:memory:");
			let failure: Error | undefined;
			try {
				const client: SqlSessionStorageClient = {
					options: sqlite.options,
					unsafe: (query, values) => (failure ? Promise.reject(failure) : sqlite.unsafe(query, values)),
					transaction: callback => sqlite.transaction(callback),
				};
				const storage = await SqlSessionStorage.create({ client });
				await storage.writeText(file, header);
				failure = make();
				const bare = decisions(failure);
				const held = decisions(await rejection(storage.readText(file)));
				expect({ bare, held }).toEqual({ bare: expected, held: expected });
			} finally {
				await sqlite.end();
			}
		});
	}
});
