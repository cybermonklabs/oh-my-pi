/**
 * The store's logs of a failed lease step (a heartbeat, a read of a lease row, a release) name the failure by its
 * SQLSTATE, Bun's error code and the store's own reason, never by the message of an error the store did not
 * write: a pooler's or a wrapped client's text can quote a connection string, and the logger writes what it is
 * given. The reason tells apart two failures whose SQLSTATE and driver code are the same and whose answers
 * differ (a statement the server gave up on, and one somebody cancelled), and names a refusal of the store's
 * own, which carries neither and whose own message the log keeps.
 */
import { expect, spyOn, test } from "bun:test";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { heldDriverText } from "../helpers/driver-text";
import {
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	rejection,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	STILL,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-00000000c1a1";
/** Driver text as a driver or a pooler could word a failure: it quotes the server it tried. */
const DRIVER_TEXT = "connection to postgres://db.example:5432/sessions failed (lease log probe)";
/** The message of the store's held client error for a PostgreSQL refusal with SQLSTATE 42501: its codes alone. */
const DRIVER_CODES = "SQL client error ERR_POSTGRES_SERVER_ERROR 42501";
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
		`a failed lease step on ${adapter} is logged by its codes, and its own logs hold none of the driver's text`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const code = adapter === "postgres" ? "ERR_POSTGRES_SERVER_ERROR" : "ERR_MYSQL_SERVER_ERROR";
			// A server error worded with driver text, as each driver shapes one.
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
				const file = db.dir.join(`2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				failing = true;
				await until(() => logged(HEARTBEAT_FAILED).length > 0, 10_000, { what: "a failed heartbeat's log" });
				expect(await storage.sessionClaimHolder?.(ID)).toBeUndefined();
				release?.();
				await until(() => logged(RELEASE_FAILED).length > 0, 10_000, { what: "a failed release's log" });
				// A control: the injected failure reached each of these logs, which name it by its code.
				for (const message of [HEARTBEAT_FAILED, READ_FAILED, RELEASE_FAILED]) {
					expect(logged(message).map(([, context]) => context)).toContainEqual(expect.objectContaining({ code }));
				}
				expect(calls().filter(args => holds(args, DRIVER_TEXT))).toEqual([]);
			} finally {
				failing = false;
				for (const spy of spies) spy.mockRestore();
			}
		},
		30_000,
	);
}

const BACKEND_PID = "SELECT pg_catalog.pg_backend_pid() AS pid";
/** The store's read of the session's read-only default, which it refuses on (`setting` and `reset_val` both on). */
const READ_ONLY_SETTINGS = "SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'";
/**
 * The lock bound inside the heartbeat's one query, which carries its whole transaction, `COMMIT` included: a
 * statement put right after it runs in the store's own open transaction, before the lease statements.
 */
const HEARTBEAT_BOUND = /; SET LOCAL lock_timeout = \d+; /;
/** The condition of the read-only check the store runs inside such a query, on the session's own settings. */
const READ_ONLY_CHECK_CONDITION = "WHEN setting = 'on' AND reset_val = 'on'";
/** PostgreSQL's own word for a cancelled statement, in every 57014 message: no log may hold it. */
const CANCEL_TEXT = "canceling statement";
const POSTGRES = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** These cases need a server that answers a real 57014 and a real `pg_cancel_backend`, on a backend of its own. */
const postgresTest = test.skipIf(!POSTGRES || POSTGRES_TRANSACTION_POOLER);

postgresTest(
	"a statement the server gave up on and one somebody cancelled are logged by different reasons, though their SQLSTATE and driver code are the same",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const id = "01a1f000-0000-7000-8000-00000000c1a2";
		// How the next lease statement fails, on the server, inside the store's own transaction.
		let fail: "none" | "timeout" | "cancel" = "none";
		/** Heartbeat queries sent while nothing failed that answered. */
		let clean = 0;
		const failingLeases = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				if (fail === "none" || !query.includes(db.leaseTable)) {
					const sentClean = fail === "none";
					const answer = await executor.unsafe(query, values);
					if (sentClean && HEARTBEAT_BOUND.test(query)) clean++;
					return answer;
				}
				// The heartbeat's one query gets the failing statements inside it, after its lock bound; a lease
				// statement sent on its own runs in a transaction already open, so they go just before it there.
				const oneShot = values === undefined && HEARTBEAT_BOUND.test(query);
				const sleep = "SELECT pg_catalog.pg_sleep(5)";
				if (fail === "timeout") {
					const timeout = "SET LOCAL statement_timeout = '60ms'";
					if (oneShot) {
						return executor.unsafe(query.replace(HEARTBEAT_BOUND, bound => `${bound}${timeout}; ${sleep}; `));
					}
					await executor.unsafe(timeout);
					return executor.unsafe(sleep);
				}
				const [{ pid }] = (await executor.unsafe(BACKEND_PID)) as Array<{ pid: number }>;
				const cancelling = (async () => {
					// By its wait event, not its text: pg_stat_activity keeps only the first
					// track_activity_query_size bytes of a query, and in the heartbeat's one query the sleep comes
					// after the whole opening.
					await until(
						async () =>
							(
								await db.sql(
									"SELECT 1 FROM pg_stat_activity WHERE pid = @1 AND state = 'active' AND wait_event = 'PgSleep'",
									[pid],
								)
							).length > 0,
						10_000,
						{ what: "the lease statement's sleep to be the backend's running statement" },
					);
					await db.sql("SELECT pg_catalog.pg_cancel_backend(@1)", [pid]);
				})();
				try {
					return await executor.unsafe(
						oneShot ? query.replace(HEARTBEAT_BOUND, bound => `${bound}${sleep}; `) : sleep,
					);
				} finally {
					await cancelling.catch(() => undefined);
				}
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
		const beats = () => calls().filter(([text]) => text === HEARTBEAT_FAILED);
		try {
			const release = await storage.acquireSessionClaim?.(id, db.dir.join(`2026-12-25T00-00-00-000Z_${id}.jsonl`));
			expect(release).toBeFunction();
			/** The context of the next failed heartbeat, with `fail` set to `how` while it runs. */
			const beat = async (how: "timeout" | "cancel"): Promise<Record<string, unknown>> => {
				const before = beats().length;
				fail = how;
				try {
					await until(() => beats().length > before, 20_000, { what: `a heartbeat failed by a ${how}` });
				} finally {
					fail = "none";
				}
				const failed = beats().at(-1)?.[1] as Record<string, unknown>;
				// A beat sent while `fail` was still `how` can fail after this one, and would be read as the next
				// case's. Beats never overlap, so a beat that answers clean after this shows every such beat ended.
				const answered = clean;
				await until(() => clean > answered, 20_000, { what: "a clean heartbeat after it" });
				return failed;
			};
			const timedOut = await beat("timeout");
			const cancelled = await beat("cancel");
			// A control: both failures reached the log, and PostgreSQL answers both with the same codes, so the
			// codes alone cannot tell an operator which of the two happened.
			expect([timedOut, cancelled]).toEqual([
				expect.objectContaining({ sqlstate: "57014", code: "ERR_POSTGRES_SERVER_ERROR" }),
				expect.objectContaining({ sqlstate: "57014", code: "ERR_POSTGRES_SERVER_ERROR" }),
			]);
			expect([timedOut.reason, cancelled.reason]).toEqual(["statement-timeout", "cancel-request"]);
			// The reason is read from the server's message and written from a closed vocabulary: no log holds it.
			expect(calls().filter(args => holds(args, CANCEL_TEXT))).toEqual([]);
			release?.();
		} finally {
			fail = "none";
			for (const spy of spies) spy.mockRestore();
		}
	},
	60_000,
);

postgresTest(
	"a read-only default the store refuses is logged by its reason, where it carries no SQLSTATE and no driver code",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const id = "01a1f000-0000-7000-8000-00000000c1a3";
		// The answer a session that keeps a read-only default gives the store's check: to the store's own read, and
		// to the check the heartbeat's one query runs inside itself, which then raises the server's refusal.
		let readOnly = false;
		const refusing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				if (readOnly && query === READ_ONLY_SETTINGS) return Promise.resolve([{ setting: "on", reset_val: "on" }]);
				if (readOnly && values === undefined && query.includes(READ_ONLY_CHECK_CONDITION)) {
					return executor.unsafe(query.replace(READ_ONLY_CHECK_CONDITION, "WHEN true"));
				}
				return executor.unsafe(query, values);
			},
		});
		const storage = await db.open({
			lease: { expiryMs: 600_000, heartbeatMs: 100 },
			wrap: (client): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (query, values) => refusing(client).unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(refusing(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, refusing),
			}),
		});
		const spies = [
			spyOn(logger, "debug").mockImplementation(() => {}),
			spyOn(logger, "info").mockImplementation(() => {}),
			spyOn(logger, "warn").mockImplementation(() => {}),
			spyOn(logger, "error").mockImplementation(() => {}),
		];
		const calls = () => spies.flatMap(spy => spy.mock.calls);
		const beats = () => calls().filter(([text]) => text === HEARTBEAT_FAILED);
		try {
			const release = await storage.acquireSessionClaim?.(id, db.dir.join(`2026-12-25T00-00-00-000Z_${id}.jsonl`));
			expect(release).toBeFunction();
			// A control: the store beat this lease without a failure while the session's default let it write, so
			// the log read below is the refusal's own and not a failure of the fixture.
			await until(async () => (await db.leases(id)).length === 1, 10_000, { what: "the claim's lease row" });
			expect(beats()).toEqual([]);
			readOnly = true;
			await until(() => beats().length > 0, 20_000, { what: "a heartbeat the read-only default refused" });
			const refused = beats().at(-1)?.[1] as Record<string, unknown>;
			// A control: this refusal is the store's own, so it carries no SQLSTATE and no driver code. That is why
			// the codes alone leave an operator with nothing where the message had explained the cause.
			expect(refused).toMatchObject({ sqlstate: null, code: null });
			expect(refused.reason).toBe("read-only-default");
			// The store wrote this message itself, so the log keeps it: only text the store did not write is cut.
			expect(refused.message).toContain("default_transaction_read_only");
			readOnly = false;
			release?.();
		} finally {
			readOnly = false;
			for (const spy of spies) spy.mockRestore();
		}
	},
	60_000,
);

/** A client whose every statement, on the client, a transaction or a reserved connection, goes through `wrap`. */
function wrappedBy(
	wrap: (executor: SqlSessionStorageTransaction) => SqlSessionStorageTransaction,
): (client: SqlSessionStorageClient) => SqlSessionStorageClient {
	return client => ({
		options: client.options,
		unsafe: (query, values) => wrap(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	});
}

/** What an error says of itself: its type's name, its closed-vocabulary reason, and whether it names the setting. */
function refusalOf(error: unknown): { name: string; reason: unknown; namesSetting: boolean } {
	if (!(error instanceof Error)) return { name: typeof error, reason: undefined, namesSetting: false };
	return {
		name: error.name,
		reason: "reason" in error ? error.reason : undefined,
		namesSetting: error.message.includes("default_transaction_read_only"),
	};
}

/** The columns of the store's start-up look (PG_TABLES_PRESENT) that carry the session's read-only default. */
const LOOK_READ_ONLY = "AS read_only_setting";
/** A column of the store's read of its rights on the id table (PG_ID_TABLE_RIGHTS). */
const ID_TABLE_RIGHTS = "AS can_create";
const NO_ID_TABLE = "SqlSessionStorage keeps no id table";
const CLAIM_FAILED = "SqlSessionStorage could not claim a session";

postgresTest(
	"a store whose start-up look finds a read-only default refuses with a StoreError named by its reason, and makes no table",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		// Only the look answers that the session keeps a read-only default. The read each write transaction makes of
		// it answers as the server does, so a refusal can only be the look's: without it the store makes its tables.
		const lookingReadOnly = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				const answer = await executor.unsafe(query, values);
				if (!query.includes(LOOK_READ_ONLY)) return answer;
				return (answer as Array<Record<string, unknown>>).map(row => ({
					...row,
					read_only_setting: "on",
					read_only_reset_val: "on",
				}));
			},
		});
		const spies = [
			spyOn(logger, "debug").mockImplementation(() => {}),
			spyOn(logger, "warn").mockImplementation(() => {}),
		];
		try {
			const error = await rejection(db.open({ wrap: wrappedBy(lookingReadOnly) }));
			expect(refusalOf(error)).toEqual({ name: "StoreError", reason: "read-only-default", namesSetting: true });
			// What the refusal says, that nothing was written: the store made none of its tables.
			expect(await db.sql("SELECT pg_catalog.to_regclass(@1)::text AS made", [db.table])).toEqual([{ made: null }]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	},
	60_000,
);

postgresTest(
	"a login that may not make the id table is logged with the cause under `why`, leaving `reason` to the closed vocabulary",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		// The rights read answers that this login may not create a table in the schema; every other statement runs
		// as it is, so the store opens without the id table and says why.
		const noCreate = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				const answer = await executor.unsafe(query, values);
				if (!query.includes(ID_TABLE_RIGHTS)) return answer;
				return (answer as Array<Record<string, unknown>>).map(row => ({ ...row, can_create: false }));
			},
		});
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		try {
			await db.open({ wrap: wrappedBy(noCreate) });
			// `reason` is the store's closed vocabulary (StoreErrorReason), which a reader of the log may match on:
			// this free text under it would read as a reason no code names.
			expect(debug.mock.calls.filter(([text]) => text === NO_ID_TABLE).map(([, context]) => context)).toEqual([
				{ table: `${db.table}_ids`, why: "this login may not create a table in the schema" },
			]);
		} finally {
			debug.mockRestore();
		}
	},
	60_000,
);

postgresTest(
	"a claim whose transaction meets a read-only default is refused before its first statement, logged by its reason",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const id = "01a1f000-0000-7000-8000-00000000c1a5";
		// The store's own read of the default, which a write transaction with work makes right after its opening (a
		// claim's is one), answers on, as a session that keeps a read-only default does; only once the store is open.
		let readOnly = false;
		const refusing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				if (readOnly && query === READ_ONLY_SETTINGS) return Promise.resolve([{ setting: "on", reset_val: "on" }]);
				return executor.unsafe(query, values);
			},
		});
		const storage = await db.open({ lease: STILL, wrap: wrappedBy(refusing) });
		const spies = [
			spyOn(logger, "debug").mockImplementation(() => {}),
			spyOn(logger, "warn").mockImplementation(() => {}),
		];
		const refusals = () =>
			spies
				.flatMap(spy => spy.mock.calls)
				.filter(([text]) => text === CLAIM_FAILED)
				.map(([, context]) => context);
		try {
			readOnly = true;
			// A claim statement that fails counts as held, so the refusal is not in the answer; it is in the log.
			const release = await storage.acquireSessionClaim?.(id, db.dir.join(`2026-12-25T00-00-00-000Z_${id}.jsonl`));
			await until(() => refusals().length > 0, 10_000, { what: "the claim's logged refusal" });
			readOnly = false;
			// Every field is the store's own: no SQLSTATE and no driver code, and the message a StoreError carries.
			expect(refusals()[0]).toEqual({
				sessionId: id,
				sqlstate: null,
				code: null,
				reason: "read-only-default",
				message: expect.stringContaining("default_transaction_read_only"),
			});
			// Refused before the claim statement ran: no lease row was written.
			expect(await db.leases(id)).toEqual([]);
			release?.();
		} finally {
			readOnly = false;
			for (const spy of spies) spy.mockRestore();
		}
	},
	60_000,
);

/** The warning of a PostgreSQL connection the store closes because no transaction can repair it. */
const REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";

/**
 * Fail every statement of this store that names the lease table, with an error of `shape`, and answer the
 * contexts of each `message` the store logged while it did.
 */
async function failingLeaseStep(
	db: LeaseDb,
	id: string,
	shape: Record<string, unknown> & { message: string },
	message: string,
	act: (storage: SqlSessionStorage, id: string, file: string) => Promise<void>,
	/**
	 * Whether this repository wrote `shape.message`. Only then may a log keep it; every other text must
	 * appear in no call at any level. An injected error is never a {@link StoreError}, so no case here
	 * passes `true`: the store's own refusals are covered by the read-only row, which takes the real path.
	 */
	storeWrote = false,
): Promise<Array<Record<string, unknown>>> {
	const { message: text, ...fields } = shape;
	let failing = false;
	const failingLeases = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (failing && query.includes(db.leaseTable)) return Promise.reject(Object.assign(new Error(text), fields));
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
	try {
		const file = db.dir.join(`2026-12-25T00-00-00-000Z_${id}.jsonl`);
		const release = await storage.acquireSessionClaim?.(id, file);
		expect(release).toBeFunction();
		failing = true;
		await act(storage, id, file);
		await until(() => calls().some(([text_]) => text_ === message), 20_000, { what: `a log of ${message}` });
		// No call of any level may hold the text of an error the store did not write, whatever that text
		// looks like. Only a message this repository wrote may be kept, and the caller says which that is.
		if (!storeWrote) expect(calls().filter(args => holds(args, text))).toEqual([]);
		return calls()
			.filter(([text_]) => text_ === message)
			.map(([, context]) => context as Record<string, unknown>);
	} finally {
		failing = false;
		for (const spy of spies) spy.mockRestore();
	}
}

postgresTest(
	"a lease release whose connection no transaction can repair is logged by its codes, not by the driver's text",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const id = "01a1f000-0000-7000-8000-00000000c1a4";
		// SQLSTATE 42501 takes the store down the shared repair path, which it reaches for a release as for any
		// other operation, and which kept the driver's message.
		const contexts = await failingLeaseStep(
			db,
			id,
			{
				message: DRIVER_TEXT,
				name: "PostgresError",
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "42501",
				severity: "ERROR",
			},
			REPAIR_WARNING,
			async storage => {
				await storage.releaseHeldClaims?.();
			},
		);
		// A control: the release really did take the repair path, more than once, which is where the text was.
		expect(contexts.filter(context => context.operation === "release").length).toBeGreaterThan(0);
		expect(contexts.map(context => context.sqlstate)).toContain("42501");
	},
	60_000,
);

postgresTest(
	"the reason names only a cancel PostgreSQL itself worded, under each SQLSTATE it reports one with",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const cases: Array<{ id: string; errno: string; message: string; reason: string | null }> = [
			// A message a pooler reworded: it holds the words of a cancel request and is still not read as one.
			{
				id: "01a1f000-0000-7000-8000-00000000c1b1",
				errno: "57014",
				message: "upstream server closed the statement after a user request on another pool member",
				reason: "cancelled",
			},
			// PostgreSQL 17 reports transaction_timeout under 25P04, which 57014 alone never sees.
			{
				id: "01a1f000-0000-7000-8000-00000000c1b2",
				errno: "25P04",
				message: "canceling statement due to transaction timeout",
				reason: "transaction-timeout",
			},
			// A standby that cancelled a statement conflicting with its replay reports 40001, not 57014.
			{
				id: "01a1f000-0000-7000-8000-00000000c1b3",
				errno: "40001",
				message: "canceling statement due to conflict with recovery",
				reason: "recovery-conflict",
			},
			// An ordinary serialization failure shares that SQLSTATE and keeps no reason: 40001 says enough.
			{
				id: "01a1f000-0000-7000-8000-00000000c1b4",
				errno: "40001",
				message: "could not serialize access due to concurrent update",
				reason: null,
			},
		];
		const read: Array<string | null> = [];
		for (const probe of cases) {
			const contexts = await failingLeaseStep(
				db,
				probe.id,
				{
					message: probe.message,
					name: "PostgresError",
					code: "ERR_POSTGRES_SERVER_ERROR",
					errno: probe.errno,
					severity: "ERROR",
				},
				HEARTBEAT_FAILED,
				async () => {},
			);
			// A control: each failure reached the log under the SQLSTATE the case names.
			expect(contexts.at(-1)).toMatchObject({ sqlstate: probe.errno });
			read.push((contexts.at(-1)?.reason ?? null) as string | null);
		}
		expect(read).toEqual(cases.map(probe => probe.reason));
	},
	120_000,
);

postgresTest(
	"text that merely begins like the store's own message is still dropped, prefix or no prefix",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		const id = "01a1f000-0000-7000-8000-00000000c1c2";
		// A wrapped client that words its failure with this store's own opening. A rule a string can satisfy
		// would read this as the repository's own text and log the connection string with it; provenance is
		// the error's type, which this is not.
		const imitation = `SqlSessionStorage: ${DRIVER_TEXT}`;
		const contexts = await failingLeaseStep(
			db,
			id,
			{
				message: imitation,
				name: "PostgresError",
				code: "ERR_POSTGRES_SERVER_ERROR",
				errno: "XX000",
				severity: "ERROR",
			},
			HEARTBEAT_FAILED,
			async () => {},
		);
		// A control: the failure reached the log under its own codes, so the instrument saw this error and no
		// other. The helper's own check has already asserted that no call at any level holds the text.
		expect(contexts.at(-1)).toMatchObject({ sqlstate: "XX000", code: "ERR_POSTGRES_SERVER_ERROR" });
		expect(contexts.at(-1)?.message).toBeUndefined();
	},
	60_000,
);

/**
 * A LINT FOR ONE IDIOM, not a guarantee. `storeErrorFields` decides provenance by the error's TYPE, so a
 * store-authored error thrown as a bare `Error` loses its message silently; this catches the one spelling the
 * file actually uses, so the next throw written that way is caught rather than remembered.
 *
 * What it CANNOT see, said plainly so nobody reads it as coverage: single-quoted literals, a message built by
 * concatenation or held in a constant, and `AggregateError`, whose `errors[]` `storeErrorFields` does not walk
 * at all. Each of those drops the message. No textual rule can close that set; only the type can, and this is
 * a net under the type, not a second decider.
 */
test("every error the store authors is a StoreError, so none loses its message to the type rule", async () => {
	const source = await Bun.file(new URL("../../src/session/sql-session-storage.ts", import.meta.url).pathname).text();
	// A control: the file really was read and really does author such errors, so an empty match below is a
	// pass rather than an empty read.
	const authored = source.match(/new StoreError\(\s*[`"]SqlSessionStorage:/g) ?? [];
	expect(authored.length).toBeGreaterThan(10);
	// A bare `new Error("SqlSessionStorage: …")`, and a subclass whose `super("SqlSessionStorage: …")` does not
	// reach StoreError. FenceLockRefused uses the second form, so this must see it.
	expect(source.match(/new Error\(\s*[`"]SqlSessionStorage:/g) ?? []).toEqual([]);
	// Bounded so the span cannot run from one class into a later class's `super`, which would report a
	// class that does not author the message at all.
	const supers = [
		...source.matchAll(/class (\w+) extends (\w+) \{(?:(?!\nclass )[\s\S])*?super\(\s*[`"]SqlSessionStorage:/g),
	];
	// A control: the subclass form exists in the file, so this list is matched against something.
	expect(supers.length).toBeGreaterThan(0);
	expect(supers.filter(match => match[2] !== "StoreError").map(match => match[1])).toEqual([]);
});

postgresTest(
	"a store opened without claims names the driver's codes, and not its message, on the warning of a connection it cannot repair",
	async () => {
		await using db = await openLeaseDb("postgres", POSTGRES!);
		// No claims: this store writes no lease row, so its appends carry no lease fence and its repair warning
		// keeps the `sqlstate` and `message` pair. The store holds every client error, so that message is the
		// client's codes alone; the driver's own words, which can quote a connection string, stay under the error
		// the append rejects with, as its held client error's `driverError`, which no printer reads.
		let failing = false;
		const failingAppends = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				if (failing && query.startsWith("BEGIN")) {
					return Promise.reject(
						Object.assign(new Error(DRIVER_TEXT), {
							name: "PostgresError",
							code: "ERR_POSTGRES_SERVER_ERROR",
							errno: "42501",
							severity: "ERROR",
						}),
					);
				}
				return executor.unsafe(query, values);
			},
		});
		const storage = await db.open({
			claims: false,
			wrap: (client): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (query, values) => failingAppends(client).unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(failingAppends(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, failingAppends),
			}),
		});
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			failing = true;
			const writer = storage.openWriter(db.dir.join("claimless.jsonl"));
			const appended = await writer.append("one line\n").then(
				() => undefined,
				(err: unknown) => err,
			);
			await writer.close().catch(() => undefined);
			const repairs = warn.mock.calls.filter(([message]) => message === REPAIR_WARNING);
			// A control: the injected failure really did reach the repair path, so an empty list below would
			// be an empty read rather than a pass.
			expect(repairs.length).toBeGreaterThan(0);
			expect(repairs.map(([, context]) => (context as Record<string, unknown>).message)).toEqual(
				repairs.map(() => DRIVER_CODES),
			);
			const warned = Bun.inspect(warn.mock.calls, { depth: 8 });
			// A control: the printed calls hold the warning's message, so the text below is looked for where it
			// would be printed.
			expect(warned).toContain(DRIVER_CODES);
			expect(warned).not.toContain(DRIVER_TEXT);
			// The driver's words are not lost: the append rejects with the client's error held, which keeps them.
			expect(heldDriverText(appended)).toBe(DRIVER_TEXT);
		} finally {
			failing = false;
			warn.mockRestore();
		}
	},
	60_000,
);
