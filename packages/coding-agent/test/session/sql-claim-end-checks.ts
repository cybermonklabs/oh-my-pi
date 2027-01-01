/**
 * The contract of a MySQL store's end of a claim attempt its reply bound gave up on, as checks over a trace of what
 * the store did: `LeaseReplyBound`'s give-up and `SqlSessionStorageBackend.endAbandonedClaim` in
 * sql-session-storage.ts. The no-wait claim row of sql-session-lease.test.ts traces a live server; the rows of
 * sql-claim-end-contract.test.ts trace a scripted client. Each check is true when the store did its part.
 *
 * Causal checks read the trace's order ({@link ClaimEndOp.seq}) and take no slack. Only checks of elapsed time take
 * slack: {@link AT_BOUND_SLACK_MS} for a time that counts as at a bound, and {@link LATE_SLACK_MS} for how late a
 * timer may run on a busy host, on top of the stalls of this process that the claim's bound leaves out.
 */
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

/** When a claim with no wait gives up, after the acquire: its reply's grace (the store's `LEASE_REPLY_GRACE_MS`). */
export const CLAIM_GIVE_UP_MS = 1000;
/** How long the store reads to end the attempt, from its give-up (its `LEASE_RELEASE_BOUND_MS`). */
export const CLAIM_END_READS_MS = 2000;
/** The store's bound over its whole end of the attempt, from its give-up (with its `LEASE_RELEASE_GRACE_MS`). */
export const CLAIM_END_BOUND_MS = CLAIM_END_READS_MS + 250;
/** The insert's own lock wait: the claim sets `innodb_lock_wait_timeout` to one second for it. */
export const INSERT_OWN_WAIT_MS = 1000;
/** How much earlier than a bound a time still counts as at it: this process's timers. */
export const AT_BOUND_SLACK_MS = 10;
/** How late a timer may run past its time on a busy host, besides the stalls the claim's bound leaves out. */
export const LATE_SLACK_MS = 150;
/** The store's loop ticker and the stall it leaves out of a claim's bound (its `LOOP_TICK_MS` and `LOOP_STALL_MS`). */
const LOOP_TICK_MS = 50;
const LOOP_STALL_MS = 100;

/** What an operation of the trace is: a statement by what it does, or a reservation's request, release or close. */
export type ClaimEndOpKind =
	| "thread"
	| "insert"
	| "lookup"
	| "trx"
	| "kill"
	| "count"
	| "statement"
	| "reserve"
	| "release"
	| "close";

/** One operation the store invoked, recorded as it was invoked, and again as it was forwarded and as it settled. */
export interface ClaimEndOp {
	/** Its invocation's place among every invocation and settlement of the trace. */
	seq: number;
	/** The executor: `pool`, `transaction` (the driver's), or a reservation, `r1`, `r2`, ... in the order asked for. */
	on: string;
	kind: ClaimEndOpKind;
	/** The statement's text; empty for a reservation's request, release or close. */
	sql: string;
	invokedAt: number;
	/** When it went on to the client (a test that holds a statement sets this later). */
	forwardedAt: number | undefined;
	/** When the store got its outcome, and that event's place in the order; unset while it is out. */
	settledAt: number | undefined;
	settledSeq: number | undefined;
	/** The rows it answered, as the client gave them. */
	rows: readonly Record<string, unknown>[] | undefined;
	/** Its failure's errno, where it failed with one. */
	errno: number | undefined;
	failed: boolean;
}

/** What a test saw of one acquire whose claim attempt the store gave up on. */
export interface ClaimEndTrace {
	/** When the test called the acquire. */
	calledAt: number;
	/** When the acquire answered, and that event's place in the order. */
	answeredAt: number;
	answerSeq: number;
	/** Every operation, with the settlements that came after the answer too. */
	ops: readonly ClaimEndOp[];
	/** The store's warnings (`logger.warn`) from the acquire on. */
	warnings: ReadonlyArray<{ message: string; meta: Record<string, unknown> }>;
	/** The error the store logged as it refused the claim (`could not claim a session`). */
	refusal: string | undefined;
	/** Whether the acquire's `onLockedOut` was called. */
	lockedOut: boolean;
	/** The stalls of this process's event loop from the acquire to the close, as the claim's bound leaves them out. */
	stalledMs: number;
}

/** What a statement does, by its text: the store's end statements, the claim's thread read and lease INSERT, or else. */
export function claimEndOpKind(sql: string, leaseTable: string): ClaimEndOpKind {
	if (sql.startsWith("SELECT CONNECTION_ID() AS id")) return "thread";
	// MariaDB's bounds its own wait: `SET STATEMENT innodb_lock_wait_timeout = <s> FOR INSERT INTO ...`.
	if (new RegExp(`^(?:SET STATEMENT innodb_lock_wait_timeout = \\d+ FOR )?INSERT INTO \\S*${leaseTable}\\b`).test(sql))
		return "insert";
	if (sql.startsWith("SELECT STATE AS state FROM information_schema.PROCESSLIST WHERE ID = ")) return "lookup";
	if (sql.startsWith("SELECT trx_state AS state FROM information_schema.INNODB_TRX WHERE ")) return "trx";
	if (/^KILL\b/i.test(sql)) return "kill";
	if (sql.startsWith("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ")) return "count";
	return "statement";
}

/** Hooks of a recorded client: holds before a statement goes on, or before a reservation's release or close settles. */
export interface ClaimEndHooks {
	/** Before the statement goes on to the client. */
	forward?(op: ClaimEndOp): Promise<void> | undefined;
	/** Before a reservation's release or close is passed on. */
	dispose?(op: ClaimEndOp): Promise<void> | undefined;
}

/** Records every operation a store invokes on a client, in one order, with the times of each. */
export class ClaimEndRecorder {
	readonly ops: ClaimEndOp[] = [];
	#seq = 0;
	#reservations = 0;

	constructor(
		private readonly leaseTable: string,
		private readonly hooks: ClaimEndHooks = {},
	) {}

	/** The next place in the order: for an event of the test's own, such as the acquire's answer. */
	next(): number {
		return ++this.#seq;
	}

	#invoke(on: string, kind: ClaimEndOpKind, sql: string): ClaimEndOp {
		const op: ClaimEndOp = {
			seq: this.next(),
			on,
			kind,
			sql,
			invokedAt: performance.now(),
			forwardedAt: undefined,
			settledAt: undefined,
			settledSeq: undefined,
			rows: undefined,
			errno: undefined,
			failed: false,
		};
		this.ops.push(op);
		return op;
	}

	#settle(op: ClaimEndOp, rows: unknown, error?: unknown): void {
		op.settledAt = performance.now();
		op.settledSeq = this.next();
		if (error !== undefined) {
			op.failed = true;
			const errno = error instanceof Error && "errno" in error ? Number(error.errno) : Number.NaN;
			op.errno = Number.isFinite(errno) ? errno : undefined;
		} else if (Array.isArray(rows)) {
			op.rows = rows.map(row => ({ ...(row as Record<string, unknown>) }));
		}
	}

	/** `inner`, with each statement recorded under `on`. */
	executor(on: string, inner: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				const op = this.#invoke(on, claimEndOpKind(query, this.leaseTable), query);
				const held = this.hooks.forward?.(op);
				if (held) await held;
				op.forwardedAt = performance.now();
				let rows: SqlSessionStorageResult;
				try {
					rows = await inner.unsafe(query, values);
				} catch (err) {
					this.#settle(op, undefined, err);
					throw err;
				}
				this.#settle(op, rows);
				return rows;
			},
		};
	}

	/** `inner`, with its pooled statements, its driver transactions and each reservation recorded. */
	client(inner: SqlSessionStorageClient): SqlSessionStorageClient {
		const reserve = inner.reserve?.bind(inner);
		return {
			options: inner.options,
			unsafe: this.executor("pool", inner).unsafe,
			transaction: callback => inner.transaction(transaction => callback(this.executor("transaction", transaction))),
			end: () => inner.end?.() ?? Promise.resolve(),
			...(reserve
				? {
						reserve: async (): Promise<SqlSessionStorageReservedConnection> => {
							const on = `r${++this.#reservations}`;
							const request = this.#invoke(on, "reserve", "");
							let connection: SqlSessionStorageReservedConnection;
							try {
								connection = await reserve();
							} catch (err) {
								this.#settle(request, undefined, err);
								throw err;
							}
							this.#settle(request, undefined);
							return this.#reservation(on, connection);
						},
					}
				: {}),
		};
	}

	#reservation(on: string, connection: SqlSessionStorageReservedConnection): SqlSessionStorageReservedConnection {
		const dispose = async (kind: "release" | "close", pass: () => void | Promise<void>): Promise<void> => {
			const op = this.#invoke(on, kind, "");
			try {
				const held = this.hooks.dispose?.(op);
				if (held) await held;
				op.forwardedAt = performance.now();
				await pass();
			} catch (err) {
				this.#settle(op, undefined, err);
				throw err;
			}
			this.#settle(op, undefined);
		};
		return {
			unsafe: this.executor(on, connection).unsafe,
			release: () => dispose("release", () => connection.release()),
			close: () => dispose("close", () => connection.close()),
		};
	}
}

/** Reads the stalls of this process's event loop as a claim's bound leaves them out, until `stop()`. */
export function watchStalls(): { stop(): number } {
	let seenAt = performance.now();
	let stalled = 0;
	const ticker = setInterval(() => {
		const now = performance.now();
		const gap = now - seenAt - LOOP_TICK_MS;
		seenAt = now;
		if (gap > LOOP_STALL_MS) stalled += gap;
	}, LOOP_TICK_MS);
	return {
		stop() {
			clearInterval(ticker);
			return stalled;
		},
	};
}

/** The predicate the store's end statements name the attempt's token by, reversed, so that no statement's text carries it. */
export function carryingToken(token: string): string {
	return `LOCATE(REVERSE('${[...token].reverse().join("")}'), INFO) > 0`;
}

const NAMED_LOCK_STATE = /^Waiting for .*lock$/;

function isZero(listed: unknown): boolean {
	return (
		(typeof listed === "number" || typeof listed === "bigint" || typeof listed === "string") &&
		String(listed).trim() !== "" &&
		Number(listed) === 0
	);
}

/** A string the store writes into a claim statement as a literal: the hex of its UTF-8 bytes under `_utf8mb4`. */
const LITERAL = String.raw`_utf8mb4 X'([0-9a-fA-F]*)'`;

/**
 * Whom the claim was for, as its INSERT wrote it: the lease table it went into, and the session id and holder it
 * wrote as literals (the store's lease `columns` and `values`, each string written in by its literal).
 */
function claimedBy(
	insert: ClaimEndOp | undefined,
): { leaseTable: string; sessionId: string; holder: string } | undefined {
	const found =
		insert === undefined
			? null
			: new RegExp(String.raw`INSERT INTO (\S+) \(session_id, holder\b[^)]*\) VALUES \(${LITERAL}, ${LITERAL}`).exec(
					insert.sql,
				);
	if (found === null) return undefined;
	const text = (hex: string): string => Buffer.from(hex, "hex").toString("utf8");
	return { leaseTable: found[1].replaceAll("`", ""), sessionId: text(found[2]), holder: text(found[3]) };
}

/**
 * Facts of the trace that a row's scenario names, each as the store could know it when it answered: whether a KILL
 * of the claim's thread went out, whether the store read the attempt's end (a KILL that returned, then a count that
 * listed none, and its end settled), whether the server named a lock the attempt's statement waited for as the KILL
 * went, and whether the store warned.
 */
export interface ClaimEndFacts {
	killed: boolean;
	confirmed: boolean;
	lockNamed: boolean;
	warned: boolean;
}

/**
 * The checks of the store's end of the attempt, each true when the store did its part, and the trace's facts.
 *
 * - The claim ran on a reservation of its own; at its give-up, 1 s after the acquire less nothing and later by no
 *   more than the stalls the bound leaves out, the store closed that reservation while the INSERT still waited and
 *   before the INSERT's own wait could end it, and never gave it back to the pool.
 * - Only after that close did the store start its end, on one reservation of its own, without waiting for the close
 *   to settle. It looked for a statement of the attempt on the claim's thread, by the thread and by the attempt's
 *   token, whose text no end statement carries; the claim's INSERT carries it.
 * - A KILL went out only after a lookup that started after the close returned a row before the store's reads' bound,
 *   and then as `KILL CONNECTION` of the claim's thread; a hit that returned before that bound by less than this
 *   process's timers and stalls may go either way (see `mayKill` below). After the KILL returned, or answered that
 *   the thread was gone (errno 1094), the store counted the attempt's statements on every thread but its own until a
 *   count listed none (a row whose count is zero: no row and a null say nothing), or until a count returned past its
 *   reads' bound. With no KILL, the store read the process list until a read returned past its reads' bound; it sent
 *   no count.
 * - A KILL that failed otherwise ended the reads at once; so did a lookup or a count that failed, which the store
 *   then warns of: a failed `INNODB_TRX` read only leaves the lock wait unknown. Once its statements settled, the end
 *   gave its reservation back once: released after a clean end, closed after a failed statement.
 * - The acquire answered once every operation of the end had settled, the release of its reservation included, and
 *   promptly then; or at the store's bound over its end, while any statement of the end was still out, and by that
 *   bound. The refusal is the bound's. The store warned exactly when it could not read the end (a count of none after
 *   the KILL returned, and its reservation released, by the answer), naming the session, lease table and holder the
 *   claim's INSERT wrote, the claim's thread, and whether a KILL had returned; and the acquire said it was locked out
 *   exactly when the server named a lock as the KILL went.
 *
 * An operation still out at an answer at the store's bound over its end is what that bound is for: the checks of
 * the end's last statement take it as the store's last.
 */
export function claimEndChecks(trace: ClaimEndTrace): { checks: Record<string, boolean>; facts: ClaimEndFacts } {
	const { ops } = trace;
	const threadRead = ops.find(op => op.kind === "thread" && !op.failed && op.rows !== undefined);
	const claimOn = threadRead?.on;
	const id = threadRead?.rows?.[0]?.id;
	const thread = id === undefined || id === null ? undefined : Number(id);
	const token = ops
		.filter(op => op.on === claimOn)
		.map(op => /\/\* (omp-claim-[0-9a-f]+) \*\/$/.exec(op.sql)?.[1])
		.find(found => found !== undefined);
	const insert = ops.find(op => op.kind === "insert");
	const claimed = claimedBy(insert);
	const close = ops.find(op => op.kind === "close" && op.on === claimOn);
	const statements = ops.filter(
		op => op.kind === "lookup" || op.kind === "trx" || op.kind === "kill" || op.kind === "count",
	);
	const controlOn = statements[0]?.on;
	const onAReservation = (on: string | undefined): on is string => on !== undefined && /^r\d+$/.test(on);
	const control =
		onAReservation(controlOn) && controlOn !== claimOn ? ops.filter(op => op.on === controlOn) : statements;
	const request = control.find(op => op.kind === "reserve");
	const lookups = statements.filter(op => op.kind === "lookup");
	const kills = statements.filter(op => op.kind === "kill");
	const counts = statements.filter(op => op.kind === "count");
	const kill = kills[0];
	const last = statements.at(-1);
	// The end's reservation given back or closed: none where the end ran on no reservation of its own.
	const disposals = request === undefined ? [] : control.filter(op => op.kind === "release" || op.kind === "close");
	const disposal = disposals[0];

	const readsBoundAt = close === undefined ? Number.NaN : close.invokedAt + CLAIM_END_READS_MS;
	const endBoundAt = close === undefined ? Number.NaN : close.invokedAt + CLAIM_END_BOUND_MS;
	const atTheEndBound = close !== undefined && trace.answeredAt >= endBoundAt - AT_BOUND_SLACK_MS;
	const outAtTheAnswer = (op: ClaimEndOp): boolean =>
		op.seq < trace.answerSeq && (op.settledSeq === undefined || op.settledSeq > trace.answerSeq);
	const returned = (op: ClaimEndOp): boolean => op.settledSeq !== undefined && !op.failed;
	const pastTheReads = (op: ClaimEndOp | undefined): boolean =>
		op?.settledAt !== undefined && op.settledAt >= readsBoundAt - AT_BOUND_SLACK_MS;
	const lastOutAtTheEndBound = last !== undefined && atTheEndBound && outAtTheAnswer(last);

	const afterTheClose = (op: ClaimEndOp): boolean => close !== undefined && op.seq > close.seq;
	const hit = (op: ClaimEndOp): boolean =>
		op.kind === "lookup" && returned(op) && (op.rows?.length ?? 0) > 0 && afterTheClose(op);
	// The store reads its reads' bound (`until`) after the close and just before it asks for its end's reservation,
	// and kills for a hit only when its own clock, read once the lookup's answer reaches it, is still before that
	// bound. The trace brackets the bound between the close and that request, and the store reads its clock after the
	// recorder saw the answer. So a KILL after a hit that returned at or past the latest bound the store could hold is
	// always wrong, with no allowance that way; but a hit that returned before the earliest such bound by less than
	// this process's timers and stalls may be past it by the store's clock. That window is left unscored: an allowance
	// either way would fail a store that decided right on its own clock.
	const untilFrom = request ?? statements[0];
	const latestReadsBoundAt = untilFrom === undefined ? Number.NaN : untilFrom.invokedAt + CLAIM_END_READS_MS;
	const mayKill = (op: ClaimEndOp): boolean =>
		hit(op) && op.settledAt !== undefined && op.settledAt < latestReadsBoundAt;
	const mustKill = (op: ClaimEndOp): boolean =>
		hit(op) && op.settledAt !== undefined && op.settledAt < readsBoundAt - AT_BOUND_SLACK_MS - trace.stalledMs;
	const trigger = kill === undefined ? undefined : lookups.filter(op => op.seq < kill.seq).at(-1);
	const acknowledged = kill !== undefined && kill.settledSeq !== undefined && (!kill.failed || kill.errno === 1094);
	const refusedKill = kill !== undefined && kill.settledSeq !== undefined && !acknowledged;
	// A statement whose failure ends the store's reads: a lookup, a count, or a KILL refused otherwise than that the
	// thread was gone. A failed INNODB_TRX read only leaves the lock wait unknown.
	const failedStatement = statements.find(
		op => op.failed && op.settledSeq !== undefined && op.kind !== "trx" && !(op.kind === "kill" && op.errno === 1094),
	);
	const zero = (op: ClaimEndOp): boolean => returned(op) && isZero(op.rows?.[0]?.n);
	const byTheAnswer = (op: ClaimEndOp): boolean => op.settledSeq !== undefined && op.settledSeq < trace.answerSeq;
	// What the store could know as it answered: a count that listed none after the KILL returned, and its end settled,
	// its reservation released.
	const confirmed =
		acknowledged &&
		counts.some(op => kill.settledSeq !== undefined && op.seq > kill.settledSeq && zero(op) && byTheAnswer(op)) &&
		(request === undefined || disposal?.kind === "release") &&
		control.every(byTheAnswer);
	const trxAfterTrigger =
		trigger === undefined ? undefined : statements.find(op => op.kind === "trx" && op.seq > trigger.seq);
	const lockNamed =
		trigger !== undefined &&
		mayKill(trigger) &&
		byTheAnswer(trigger) &&
		(NAMED_LOCK_STATE.test(String(trigger.rows?.[0]?.state ?? "")) ||
			(trxAfterTrigger !== undefined &&
				returned(trxAfterTrigger) &&
				byTheAnswer(trxAfterTrigger) &&
				trxAfterTrigger.rows?.[0]?.state === "LOCK WAIT"));
	const warning = trace.warnings.find(entry =>
		entry.message.includes("could not confirm that the server ended a claim attempt"),
	);
	const endSettledAt = Math.max(...control.map(op => op.settledAt ?? Number.NaN));

	const checks: Record<string, boolean> = {
		// The claim's own reservation (item 4), closed at the give-up while its INSERT waited (items 1, 2, 3, 5).
		insertOnTheClaimReservation: insert !== undefined && onAReservation(claimOn) && insert.on === claimOn,
		closedWhileTheInsertWaited:
			close !== undefined &&
			insert?.forwardedAt !== undefined &&
			insert.forwardedAt <= close.invokedAt &&
			(insert.settledSeq === undefined || insert.settledSeq > close.seq),
		closedBeforeItsOwnWaitCouldEnd:
			close !== undefined &&
			insert?.forwardedAt !== undefined &&
			close.invokedAt < insert.forwardedAt + INSERT_OWN_WAIT_MS,
		closedAtTheGiveUp:
			close !== undefined &&
			close.invokedAt >= trace.calledAt + CLAIM_GIVE_UP_MS - 1 &&
			close.invokedAt <= trace.calledAt + CLAIM_GIVE_UP_MS + trace.stalledMs + LATE_SLACK_MS,
		// Item 33.
		keptTheClaimReservationFromThePool: !ops.some(op => op.on === claimOn && op.kind === "release"),
		// The end: after the close (item 6), not after its settling (item 7), on one reservation (item 12).
		endedAfterTheClose: close !== undefined && control.length > 0 && control.every(afterTheClose),
		endedWithoutWaitingForTheClose:
			close !== undefined &&
			request !== undefined &&
			(close.settledSeq === undefined || request.seq < close.settledSeq),
		endedOnAReservationOfItsOwn:
			statements.length > 0 &&
			onAReservation(controlOn) &&
			controlOn !== claimOn &&
			statements.every(op => op.on === controlOn),
		// The lookup: of the claim's thread (item 8), by thread and token (item 13), the token in the INSERT
		// (item 11) and in no end statement's text (item 14).
		lookedForItsThread: lookups.some(afterTheClose),
		lookedByItsThreadAndToken:
			lookups.length > 0 &&
			token !== undefined &&
			lookups.every(
				op =>
					op.sql ===
					`SELECT STATE AS state FROM information_schema.PROCESSLIST WHERE ID = ${thread} AND ${carryingToken(token)}`,
			),
		insertCarriesTheToken: token !== undefined && insert !== undefined && insert.sql.endsWith(` /* ${token} */`),
		tokenLeftOutOfTheEnd: token !== undefined && statements.every(op => !op.sql.includes(token)),
		// The KILL: only after a hit the store saw before its reads' bound (items 16, 17), and of the claim's thread's
		// connection (item 18).
		killedOnlyAfterAQualifyingHit:
			kill === undefined
				? !lookups.some(mustKill) || atTheEndBound
				: trigger !== undefined &&
					mayKill(trigger) &&
					trigger.settledSeq !== undefined &&
					trigger.settledSeq < kill.seq,
		killedTheClaimThreadsConnection: kills.every(op => op.sql === `KILL CONNECTION ${thread}`),
		// The counts: each after the KILL returned (items 19, 24), across every thread but the store's own (item 25).
		countedOnlyAfterTheKillReturned: counts.every(
			op => acknowledged && kill.settledSeq !== undefined && op.seq > kill.settledSeq,
		),
		countedEveryThreadButItsOwn:
			token !== undefined &&
			counts.every(
				op =>
					op.sql ===
					`SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND ${carryingToken(token)}`,
			),
		// How the reads end: after an acknowledged KILL (items 20, 22, 26, 27, 28), at a failed statement (item 21),
		// with no KILL (items 15, 28); the end's reservation given back (item 32).
		confirmedTheEndAfterItsKill:
			!acknowledged ||
			(last?.kind === "count" &&
				kill.settledSeq !== undefined &&
				last.seq > kill.settledSeq &&
				(zero(last) || pastTheReads(last) || lastOutAtTheEndBound || last === failedStatement)),
		stoppedAtARefusedKill:
			!refusedKill ||
			(last === kill && control.some(op => op.kind === "close") && !control.some(op => op.kind === "release")),
		polledUntilItsReadsBound:
			kill !== undefined ||
			lastOutAtTheEndBound ||
			(last?.kind === "lookup" && (pastTheReads(last) || last === failedStatement)),
		// Once every statement settled: while one is still out, the store is still reading.
		gaveBackItsReservation:
			request === undefined ||
			statements.some(op => op.settledSeq === undefined) ||
			(disposals.length === 1 &&
				disposal.kind === (failedStatement === undefined ? "release" : "close") &&
				statements.every(op => op.settledSeq !== undefined && op.settledSeq < disposal.seq)),
		// The answer: after the end settled (items 9, 10, 23, 30, 32), promptly (item 31), by the bound (item 29),
		// as the bound's refusal (item 10).
		answeredAfterItsCleanup:
			atTheEndBound ||
			control.every(
				op => op.seq < trace.answerSeq && op.settledSeq !== undefined && op.settledSeq < trace.answerSeq,
			),
		// How late after the end settled: an answer while it is out is answeredAfterItsCleanup's to judge.
		answeredOnceItsCleanupSettled:
			control.length === 0 || control.some(outAtTheAnswer) || trace.answeredAt <= endSettledAt + LATE_SLACK_MS,
		answeredByItsEndBound: close !== undefined && trace.answeredAt <= endBoundAt + trace.stalledMs + LATE_SLACK_MS,
		refusedByTheBound: trace.refusal?.includes("did not answer within its bound") === true,
		// What the caller and the log hear (items 34, 35): the warning names whom the claim was for.
		warnedOnlyWhenUnconfirmed: confirmed
			? warning === undefined
			: warning !== undefined &&
				claimed !== undefined &&
				warning.meta.sessionId === claimed.sessionId &&
				warning.meta.leaseTable === claimed.leaseTable &&
				warning.meta.holder === claimed.holder &&
				warning.meta.thread === thread &&
				warning.meta.killed === (acknowledged && byTheAnswer(kill)),
		lockedOutOnlyWhenTheServerNamedALock: trace.lockedOut === lockNamed,
	};
	return {
		checks,
		facts: { killed: kill !== undefined, confirmed, lockNamed, warned: warning !== undefined },
	};
}

/** The names of the checks that failed. */
export function failedChecks(checks: Record<string, boolean>): string[] {
	return Object.entries(checks)
		.filter(([, held]) => !held)
		.map(([name]) => name);
}

/** One line per operation from the acquire on, for a row's log: times in ms from the acquire. */
export function describeTrace(trace: ClaimEndTrace): string {
	const at = (time: number | undefined): string =>
		time === undefined ? "-" : String(Math.round(time - trace.calledAt));
	const lines = trace.ops
		.filter(op => op.invokedAt >= trace.calledAt)
		.map(
			op =>
				`#${op.seq} ${op.on} ${op.kind} ${at(op.invokedAt)}/${at(op.forwardedAt)}/${at(op.settledAt)}` +
				`${op.settledSeq === undefined ? "" : ` (#${op.settledSeq})`}` +
				`${op.failed ? ` failed${op.errno === undefined ? "" : ` ${op.errno}`}` : op.rows === undefined ? "" : ` ${JSON.stringify(op.rows)}`}` +
				`${op.sql ? ` ${op.sql.replace(/\s+/g, " ").slice(0, 160)}` : ""}`,
		);
	lines.push(
		`answer #${trace.answerSeq} at ${at(trace.answeredAt)}; locked out ${trace.lockedOut}; stalls ${Math.round(trace.stalledMs)} ms; ` +
			`${trace.warnings.length} warning(s); refusal ${JSON.stringify(trace.refusal ?? null)}`,
	);
	return lines.join("\n");
}
