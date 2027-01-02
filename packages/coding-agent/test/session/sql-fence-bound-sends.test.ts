/**
 * A write's lease check sends no statement once its bound gave up (see `LeaseReplyBound.check`). A write from a store
 * that holds no claim on the session checks the session's lease in its own transaction: on PostgreSQL the lock bound
 * (`SET LOCAL lock_timeout`), the session's advisory lock taken shared, and the read of another holder's lease row;
 * on MySQL and MariaDB that read alone, after the store's `START TRANSACTION`. The bound's give-up time is
 * `LEASE_REPLY_BOUND_MS` from before the transaction's connection was reserved, and it counts every stall of this
 * process.
 *
 * Each row stalls this process synchronously right after one answer of that transaction, until past the give-up time,
 * so the next statement would go out after it. The store must send nothing more on that connection but the
 * `ROLLBACK` of its cleanup, and refuse the write as an outage that names the lease check's bound. The rows read what
 * the store handed its driver on that connection after the stall, and on PostgreSQL what the connection carried to the
 * server too: a proxy between the store and the server records each statement.
 *
 * - After the session lock's answer (PostgreSQL): the read of another holder's row must not go out.
 * - The same, where the session lock first waited on the server while another transaction held it exclusively (that
 *   transaction reads, as its hold ends, that the store's request waits for its lock).
 * - After the lock bound's answer (PostgreSQL): the session lock must not go out.
 * - After the opening's last answer (PostgreSQL's read-only check; MySQL's and MariaDB's `START TRANSACTION`): no fence
 *   statement goes out.
 * - Controls: a stall within the bound after the same answer. Every fence statement goes out and the write lands.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { isSessionStoreOutage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	LEASE_REPLY_BOUND_MS,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { toError } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	TcpProxy,
	transcript,
} from "./sql-session-lease-fixture";

/** How far past the latest give-up time of the write's bound a stall that outlasts the bound ends. */
const PAST_BOUND_MS = 300;
/** A control's stall: well within the bound. */
const WITHIN_BOUND_MS = 300;
/** How long another transaction holds the session's lock exclusively from before the store asks for it shared. */
const LOCK_HOLD_MS = 1_500;
/** How much sooner than {@link LOCK_HOLD_MS} the store's wait for the lock may end and still count as that wait. */
const LOCK_SLACK_MS = 300;
const BOUND_REFUSAL = "the session lease check did not answer within its bound";

const OPENING = /^\s*(?:BEGIN|START TRANSACTION)\b/i;
/** PostgreSQL's read of `default_transaction_read_only`: the last statement of a write transaction's opening. */
const READ_ONLY_CHECK = /^SELECT setting, reset_val FROM pg_settings WHERE name = 'default_transaction_read_only'/;
const LOCK_BOUND = /^SET LOCAL lock_timeout = /;
const LOCK_BOUND_RESET = /^SET LOCAL lock_timeout TO DEFAULT/;
const SESSION_LOCK = /pg_advisory_xact_lock_shared\(/;
/** How many shared requests wait on the server for the advisory lock that the asking transaction holds. */
const WAITING_SHARED =
	"SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks w JOIN pg_catalog.pg_locks h " +
	"ON h.locktype = 'advisory' AND h.granted AND h.pid = pg_catalog.pg_backend_pid() " +
	"AND w.database IS NOT DISTINCT FROM h.database AND w.classid = h.classid AND w.objid = h.objid " +
	"AND w.objsubid = h.objsubid WHERE w.locktype = 'advisory' AND w.mode = 'ShareLock' AND NOT w.granted";

interface Leg {
	readonly name: string;
	readonly adapter: "postgres" | "mysql";
	/** The statement after whose answer this process stalls. */
	readonly after: RegExp;
	/** Whether the stall outlasts the bound's give-up time; a control's stays within it. */
	readonly pastBound: boolean;
	/** Whether another transaction holds the session's lock exclusively when the store asks for it. */
	readonly lockHeld?: boolean;
}

const LEGS: readonly Leg[] = [
	{
		name: "sends nothing after the session lock's answer once a stall outlasted the bound",
		adapter: "postgres",
		after: SESSION_LOCK,
		pastBound: true,
	},
	{
		name: "sends nothing after the session lock's answer, which waited for another transaction's hold, once a stall outlasted the bound",
		adapter: "postgres",
		after: SESSION_LOCK,
		pastBound: true,
		lockHeld: true,
	},
	{
		name: "sends no session lock after the lock bound's answer once a stall outlasted the bound",
		adapter: "postgres",
		after: LOCK_BOUND,
		pastBound: true,
	},
	{
		name: "sends no fence statement after the opening's last answer once a stall outlasted the bound",
		adapter: "postgres",
		after: READ_ONLY_CHECK,
		pastBound: true,
	},
	{
		name: "control: sends every fence statement and lands the write after a stall within the bound",
		adapter: "postgres",
		after: SESSION_LOCK,
		pastBound: false,
	},
	{
		name: "sends no fence statement after the opening's answer once a stall outlasted the bound",
		adapter: "mysql",
		after: OPENING,
		pastBound: true,
	},
	{
		name: "control: sends the fence statement and lands the write after a stall within the bound",
		adapter: "mysql",
		after: OPENING,
		pastBound: false,
	},
];

/** The statements the store handed one reserved connection while the plant was armed. */
interface Watched {
	/** When the store first used the connection while armed: after the write's bound started. */
	openedAt: number | undefined;
	readonly sent: string[];
}

/**
 * The store's client, whose reserved connections stall this process right after the answer of the leg's statement,
 * the first the store sends while armed; with `lockHeld`, another transaction first takes the session's lock
 * exclusively and holds it {@link LOCK_HOLD_MS}.
 */
class FencePlant {
	armed = false;
	/** The stalled connection, the stall, and how many statements the store had handed that connection by then. */
	stalled: { connection: Watched; from: number; to: number; count: number } | undefined;
	/** The session lock's wait, where another transaction held the lock: from its send to its answer. */
	lockWait: { sentAt: number; answeredAt: number } | undefined;
	/** How many shared requests waited for the other transaction's hold of the session's lock as that hold ended. */
	waitingAtRelease: number | undefined;
	#holding: Promise<unknown> | undefined;

	constructor(
		private readonly leg: Leg,
		private readonly locker: SQL | undefined,
	) {}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		return {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: work => client.transaction(work),
			...reserveWrapped(client, connection => this.#watch(connection)),
			end: () => client.end?.() ?? Promise.resolve(),
		};
	}

	/** The other transaction's hold of the session's lock, once it ended. */
	async released(): Promise<void> {
		await this.#holding?.catch(() => undefined);
	}

	#watch(connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		const watched: Watched = { openedAt: undefined, sent: [] };
		return {
			unsafe: async (query, values) => {
				if (!this.armed) return connection.unsafe(query, values);
				const openedAt = (watched.openedAt ??= performance.now());
				watched.sent.push(query);
				const planted = this.stalled === undefined && this.leg.after.test(query);
				if (planted && this.leg.lockHeld) await this.#holdLock(query, values);
				const sentAt = performance.now();
				const answer = await connection.unsafe(query, values);
				if (!planted) return answer;
				const answeredAt = performance.now();
				if (this.leg.lockHeld) this.lockWait = { sentAt, answeredAt };
				// Past the bound's give-up time: the bound started before the connection was reserved.
				const stallMs = this.leg.pastBound
					? openedAt + LEASE_REPLY_BOUND_MS + PAST_BOUND_MS - answeredAt
					: WITHIN_BOUND_MS;
				Bun.sleepSync(Math.max(0, stallMs));
				this.stalled = { connection: watched, from: answeredAt, to: performance.now(), count: watched.sent.length };
				return answer;
			},
		};
	}

	/** Another connection's transaction takes the session's lock exclusively, and holds it {@link LOCK_HOLD_MS}. */
	async #holdLock(sharedLock: string, values: unknown[] | undefined): Promise<void> {
		const locker = this.locker;
		if (!locker) throw new Error("UNKNOWN: no connection to hold the session's lock on");
		const held = Promise.withResolvers<void>();
		const exclusive = sharedLock.replace("pg_advisory_xact_lock_shared(", "pg_advisory_xact_lock(");
		this.#holding = locker.begin(async transaction => {
			await transaction.unsafe(exclusive, values ?? []);
			held.resolve();
			await Bun.sleep(LOCK_HOLD_MS);
			const rows: Array<{ waiting?: unknown }> = await transaction.unsafe(WAITING_SHARED);
			this.waitingAtRelease = Number(rows[0]?.waiting);
		});
		await Promise.race([held.promise, this.#holding]);
	}
}

/** What a statement of the write's transaction is, by its text; `foreign` matches the read of another holder's row. */
function kind(query: string, foreign: RegExp): string {
	if (OPENING.test(query)) return "opening";
	if (READ_ONLY_CHECK.test(query)) return "read-only check";
	if (LOCK_BOUND_RESET.test(query)) return "lock bound reset";
	if (LOCK_BOUND.test(query)) return "lock bound";
	if (SESSION_LOCK.test(query)) return "session lock";
	if (foreign.test(query)) return "foreign lease read";
	if (/^\s*ROLLBACK\b/i.test(query)) return "ROLLBACK";
	if (/^\s*COMMIT\b/i.test(query)) return "COMMIT";
	return "write";
}

/**
 * The fence statements among `kinds` up to its first `COMMIT`, and whether it has one: what the connection carries
 * after that is not this write's (a connection the store gave back may carry other work).
 */
function throughCommit(kinds: readonly string[]): { fence: string[]; committed: boolean } {
	const commit = kinds.indexOf("COMMIT");
	const through = commit === -1 ? kinds : kinds.slice(0, commit);
	return { fence: through.filter(entry => entry !== "write"), committed: commit !== -1 };
}

for (const leg of LEGS) {
	const url = ROW_LEASE_BACKENDS.find(backend => backend.adapter === leg.adapter)?.url;
	it.skipIf(!url)(
		`${leg.name} (${leg.adapter})`,
		async () => {
			// If this regresses, a write whose lease check the bound already gave up on still sends statements: the
			// store told its caller the check did not answer, while the connection goes on asking the server.
			await using cleanup = new AsyncDisposableStack();
			const postgres = leg.adapter === "postgres";
			const proxy = postgres ? TcpProxy.for(url ?? "") : undefined;
			cleanup.defer(() => proxy?.stop());
			const wire = proxy?.recordPostgres();
			const db = await openLeaseDb(leg.adapter, url ?? "");
			cleanup.defer(() => db[Symbol.asyncDispose]());
			const locker = leg.lockHeld ? new SQL(db.dsn, { max: 1 }) : undefined;
			cleanup.defer(() => locker?.close());
			// Connected before the write starts, so taking the lock costs the write's bound one round trip at most.
			await locker?.unsafe("SELECT 1");
			const plant = new FencePlant(leg, locker);
			const writer = await db.open({
				dsn: proxy?.urlFor(url ?? ""),
				lease: STILL,
				wrap: client => plant.wrap(client),
			});
			const foreign = new RegExp(`FROM \\S*${db.leaseTable}\\S* WHERE session_id = .* AND holder <> `);
			const sessionId = crypto.randomUUID();
			const file = path.join(db.dir.path(), "sessions", "-fence-", `2027-01-01T00-00-00-000Z_${sessionId}.jsonl`);
			const text = transcript(sessionId, "a write without a claim");
			const wireFrom = wire?.statements.length ?? 0;

			plant.armed = true;
			const writeCalledAt = performance.now();
			const outcome = await writer.writeText(file, text).then(
				() => ({ refused: false, outage: false, message: "" }),
				(err: unknown) => ({ refused: true, outage: isSessionStoreOutage(err), message: toError(err).message }),
			);
			plant.armed = false;
			// Read as the write settled: a connection the control gives back may carry other work later.
			const stalled = plant.stalled;
			const driverAfter = stalled?.connection.sent.slice(stalled.count).map(query => kind(query, foreign)) ?? [];
			const onWire = wire?.statements.slice(wireFrom) ?? [];
			const wireAt = onWire.findIndex(statement => leg.after.test(statement.sql));
			const wireConnection = onWire[wireAt]?.connection;
			const wireAfter = onWire
				.slice(wireAt + 1)
				.filter(statement => statement.connection === wireConnection)
				.map(statement => kind(statement.sql, foreign));
			await plant.released();
			await writer.drain().catch(() => undefined);
			const row = await db.row(file);

			if (!stalled || stalled.connection.openedAt === undefined) {
				throw new Error(`UNKNOWN: the store never sent ${leg.after} while the plant was armed`);
			}
			if (wire && wireAt === -1) throw new Error(`UNKNOWN: the proxy recorded no ${leg.after}`);
			if (leg.lockHeld) {
				const waited = plant.lockWait ? plant.lockWait.answeredAt - plant.lockWait.sentAt : 0;
				if (waited < LOCK_HOLD_MS - LOCK_SLACK_MS) {
					throw new Error(`UNKNOWN: the session lock answered after ${Math.round(waited)} ms, not after the hold`);
				}
				const waiting = plant.waitingAtRelease ?? 0;
				if (!(waiting >= 1)) throw new Error("UNKNOWN: no request for the session lock waited as the hold ended");
			}
			console.log(
				`fence-bound ${leg.adapter} ${leg.name}: stall ${Math.round(stalled.from - writeCalledAt)}-` +
					`${Math.round(stalled.to - writeCalledAt)} ms from the write's call; driver after it ` +
					`${JSON.stringify(driverAfter)}; wire after it ${JSON.stringify(wireAfter)}; ${outcome.message || "written"}`,
			);

			if (!leg.pastBound) {
				const pgFence = ["foreign lease read", "lock bound reset"];
				expect({
					driver: throughCommit(driverAfter),
					wire: throughCommit(wireAfter),
					refused: outcome.refused,
					written: row?.content === text,
				}).toEqual({
					driver: { fence: postgres ? pgFence : ["foreign lease read"], committed: true },
					wire: postgres ? { fence: pgFence, committed: true } : { fence: [], committed: false },
					refused: false,
					written: true,
				});
				return;
			}
			// The stall ended past the bound's give-up time, and began before the bound could have given up.
			if (stalled.to < stalled.connection.openedAt + LEASE_REPLY_BOUND_MS) {
				throw new Error("UNKNOWN: the stall ended before the bound's give-up time");
			}
			if (stalled.from >= writeCalledAt + LEASE_REPLY_BOUND_MS) {
				throw new Error("UNKNOWN: the answer came after the bound could have given up");
			}
			expect({
				driver: driverAfter.filter(entry => entry !== "ROLLBACK"),
				wire: wireAfter.filter(entry => entry !== "ROLLBACK"),
				refused: outcome.refused,
				outage: outcome.outage,
				saysWhichWait: outcome.message.includes(BOUND_REFUSAL),
				written: row !== undefined,
			}).toEqual({ driver: [], wire: [], refused: true, outage: true, saysWhichWait: true, written: false });
		},
		30_000,
	);
}
