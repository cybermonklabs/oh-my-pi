/**
 * The login's own `statement_timeout`, when it is lower than a bound the store sets for a statement.
 *
 * An operator can cut every statement of the store's login short with a database, role or server setting of
 * `statement_timeout`, which each connection starts with (its `reset_val`) and the opening of each transaction sets
 * back. Two of the store's statements set a bound of their own: a beat's wait for a row its first pass left behind
 * (its bound and 50 ms), and a release's delete of its lease row (2 s). Each must keep the login's own timeout when
 * that is lower (`pgStatementBound`): a plain `SET LOCAL statement_timeout` of the store's bound replaced it, and the
 * statement ran past the operator's limit.
 *
 * Each case holds the row `FOR UPDATE` for 600 ms on a connection of its own, so the store's statement waits for it,
 * under a login `statement_timeout` of 150 ms and, as the control, under none: the statement must end at about 150 ms
 * with `query_canceled` (57014) under the first, and wait for the lock and answer under the second. The login gets
 * its setting only once the store has opened, claimed and written the session, and the store's statements from then
 * on go to connections opened after it, which start with it: the setup is not the subject, and under load one of
 * its statements can take longer than 150 ms on the server, where the login's setting would cancel it.
 *
 * Real timers: the subject is the server's own statement timer against a real row lock. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it, and not through a transaction pooler, whose backends need not keep the
 * login's defaults.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	cliDatabase,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	transcript,
	until,
} from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const A = "01a2a555-4043-7000-8000-0000000005a0";
/** The login's `statement_timeout` in the cases that set one. */
const LOGIN_MS = 150;
/** How long another connection holds A's row: past the login's timeout, inside each of the store's own bounds. */
const LOCK_MS = 600;
/** A beat's statement that waits for a row its first pass skipped. */
const WAITING = /SET LOCAL lock_timeout = (\d+); UPDATE .*heartbeat_at <= /s;

interface Statement {
	/** From the statement's send to its answer or its error. */
	ms: number;
	/** `answered`, or the error's SQLSTATE. */
	outcome: string;
}

/**
 * In a database of its own, claim A and write it; then give the login `loginMs` of `statement_timeout` (none when
 * `undefined`), and lock A's row `FOR UPDATE` for {@link LOCK_MS} on another connection: just before a beat's first
 * pass for `"wait"`, so that beat waits for the row; or then release the claim, for `"release"`, so the release's
 * delete waits for it. Answers how the first such statement of the store ended.
 */
async function behindALock(subject: "wait" | "release", loginMs: number | undefined): Promise<Statement> {
	await using database = await cliDatabase("postgres", URL_ENV ?? "");
	const name = new URL(database.dsn).pathname.slice(1);
	await using db = await openLeaseDb("postgres", database.dsn);
	// Its own client, connected before the beat: the fixture's admin connection is single.
	const locker = new SQL(db.dsn, { max: 1 });
	await locker.unsafe("SELECT 1");
	/** The client the store reserves its connections from once its setup is done; until then, the fixture's own. */
	let subjectClient: InstanceType<typeof SQL> | undefined;
	const deletes = `DELETE FROM "public".${db.leaseTable} WHERE session_id = `;
	const statements: Statement[] = [];
	let passes = 0;
	let lockNext = false;
	let hold: Promise<unknown> = Promise.resolve();
	const lockA = async (): Promise<void> => {
		const locked = Promise.withResolvers<void>();
		hold = locker
			.begin(async transaction => {
				await transaction.unsafe(`SELECT holder FROM ${db.leaseTable} WHERE session_id = '${A}' FOR UPDATE`);
				locked.resolve();
				await Bun.sleep(LOCK_MS);
			})
			.catch((err: unknown) => locked.reject(err));
		await locked.promise;
	};
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (lockNext && query.includes("SKIP LOCKED")) {
				lockNext = false;
				await lockA();
			}
			const watched = subject === "wait" ? WAITING.test(query) && query.includes(A) : query.startsWith(deletes);
			if (!watched || statements.length > 0) {
				const answer = await connection.unsafe(query, values);
				if (query.includes("SKIP LOCKED")) passes++;
				return answer;
			}
			const sentAt = performance.now();
			const record = (outcome: string) => statements.push({ ms: Math.round(performance.now() - sentAt), outcome });
			try {
				const answer = await connection.unsafe(query, values);
				record("answered");
				return answer;
			} catch (err) {
				record(err instanceof Error && "errno" in err ? String(err.errno) : "error");
				throw err;
			}
		},
	});
	const storage = await db.open({
		lease: { expiryMs: 20_000, heartbeatMs: 4000 },
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => {
			const routed: SqlSessionStorageClient = {
				options: base.options,
				unsafe: (query, values) => base.unsafe(query, values),
				transaction: callback => base.transaction(callback),
				end: () => base.end?.() ?? Promise.resolve(),
				// The store sends every PostgreSQL statement on a reserved connection.
				reserve: () => {
					const client: SqlSessionStorageClient = subjectClient ?? base;
					if (!client.reserve) return Promise.reject(new Error("UNKNOWN: the store's client has no reserve()"));
					return client.reserve();
				},
			};
			return { ...routed, ...reserveWrapped(routed, wrap) };
		},
	});
	const file = path.join(db.dir.path(), "sessions", `2026-12-31T00-00-00-000Z_${A}.jsonl`);
	let release: (() => void) | null | undefined;
	try {
		release = await storage.acquireSessionClaim?.(A, file);
		if (typeof release !== "function") throw new Error("UNKNOWN: A was not claimed");
		await storage.writeText(file, transcript(A, "before the lock"));
		await storage.drain();
		// From here on the store reserves connections of a client opened after the login's setting, so each of them
		// starts with it.
		if (loginMs !== undefined) {
			await database.sql.unsafe(
				`ALTER ROLE CURRENT_USER IN DATABASE ${name} SET statement_timeout = '${loginMs}ms'`,
			);
		}
		subjectClient = new SQL(db.dsn, { max: SESSION_SQL_POOL_MAX });
		if (subject === "wait") {
			// Right after a beat, so A's row is old enough at the next one to be waited for.
			const passesBefore = passes;
			await until(() => passes > passesBefore, 8000, { what: "a beat" });
			lockNext = true;
		} else {
			await lockA();
			release();
			release = undefined;
		}
		await until(() => statements.length > 0, 12_000, { what: `the store's ${subject} statement` });
		const [statement] = statements;
		if (!statement) throw new Error(`UNKNOWN: no ${subject} statement was seen`);
		console.log(JSON.stringify({ subject, loginMs, ...statement }));
		return statement;
	} finally {
		lockNext = false;
		release?.();
		await hold;
		await storage.drain().catch(() => undefined);
		await locker.end();
		await subjectClient?.end();
		// The fixture drops the store's tables on a connection it opens after this.
		if (loginMs !== undefined) {
			await database.sql.unsafe(`ALTER ROLE CURRENT_USER IN DATABASE ${name} RESET statement_timeout`);
		}
	}
}

describe.skipIf(!URL_ENV || POSTGRES_TRANSACTION_POOLER)(
	"a statement the store bounds, under a lower statement_timeout of the login",
	() => {
		for (const subject of ["wait", "release"] as const) {
			it(`${subject}: the login's 150 ms ends it, where the store's own bound would have let it wait`, async () => {
				const { ms, outcome } = await behindALock(subject, LOGIN_MS);
				expect({ outcome, withinTheLogin: ms < LOGIN_MS + 250 }).toEqual({
					outcome: "57014",
					withinTheLogin: true,
				});
			}, 60_000);

			it(`${subject}: control: with no login timeout it waits for the lock and answers`, async () => {
				const { ms, outcome } = await behindALock(subject, undefined);
				expect({ outcome, waitedForTheLock: ms >= LOCK_MS - 250 }).toEqual({
					outcome: "answered",
					waitedForTheLock: true,
				});
			}, 60_000);
		}
	},
);
