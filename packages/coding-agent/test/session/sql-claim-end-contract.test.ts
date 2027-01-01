/**
 * The store's end of a MySQL claim attempt its reply bound gave up on, without a database. A scripted client stands
 * in for the server and drives the real store through an acquire with no wait: its lease INSERT waits until its
 * reservation is closed, or until its own one-second wait refuses it. So the claim's bound gives up at one second,
 * closes that reservation and ends the attempt on the server (`endAbandonedClaim`), whose lookups, `INNODB_TRX` read,
 * `KILL CONNECTION` and counts each row scripts: what each answers and how late, a failure's errno, or no answer
 * within the store's bounds. Every row records each operation as the store invokes it, as it goes on and as it
 * settles, and checks the trace with {@link claimEndChecks}: the contract the store keeps, whatever the script.
 * Hand-built traces show that each check fails when the event it reads is wrong.
 */
import { describe, expect, it, spyOn } from "bun:test";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageReservedConnection,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import {
	CLAIM_END_READS_MS,
	type ClaimEndFacts,
	type ClaimEndOp,
	type ClaimEndOpKind,
	ClaimEndRecorder,
	type ClaimEndTrace,
	carryingToken,
	claimEndChecks,
	claimEndOpKind,
	describeTrace,
	failedChecks,
	INSERT_OWN_WAIT_MS,
	watchStalls,
} from "./sql-claim-end-checks";

const TABLE = "claim_end";
const LEASES = `${TABLE}_leases`;
/** A session id of the canonical form, new for each run. */
const ID = Bun.randomUUIDv7();
const FILE = `/sessions/claim-end/${ID}.jsonl`;
/** The claim's server thread, as the scripted server answers `CONNECTION_ID()`. */
const THREAD = 4242;
/** How long a row lets the store's end run out after the answer, past the store's longest hold. */
const SETTLE_MS = 6000;

/** What a scripted statement answers: rows, or a failure with `errno`, `afterMs` after it went out; or nothing. */
interface Reply {
	rows?: Array<Record<string, unknown>>;
	errno?: number;
	afterMs?: number;
}

/** What a row scripts of the server. Each statement of the store's end answers at once by default. */
interface Script {
	/** MariaDB's version string, for a row of MariaDB's claim; MySQL's otherwise. */
	version?: string;
	/** How long the claim's INSERT is held before it goes out: a slow client or round trip. */
	insertDelayMs?: number;
	/** The `n`-th lookup, `sinceClose` ms after the claim's reservation was closed: a statement of the attempt found. */
	lookup?(n: number, sinceClose: number): Reply;
	/** The `INNODB_TRX` read of the claim's thread: its transaction waits for a lock. */
	trx?(): Reply;
	/** The `KILL`: it returns. */
	kill?(): Reply;
	/** The `n`-th count, of the text `sql`: it lists none. */
	count?(n: number, sql: string, sinceClose: number): Reply;
	/** How long the close of the claim's reservation takes to settle. */
	closeMs?: number;
	/** How long the release of the store's own reservation for its end takes to settle. */
	releaseMs?: number;
}

const HIT: Reply = { rows: [{ state: "update" }] };
const MISS: Reply = { rows: [] };

function failure(errno: number, message: string): Error {
	return Object.assign(new Error(message), { errno });
}

function answered(rows: Array<Record<string, unknown>>): SqlSessionStorageResult {
	return rows as SqlSessionStorageResult;
}

/** The answers the store's open and its reads of the schema get; everything else answers no rows. */
function schemaAnswer(query: string, values: unknown[] | undefined, version: string): Array<Record<string, unknown>> {
	const table = String(values?.[0] ?? "");
	if (query.startsWith("SELECT VERSION()")) return [{ version }];
	if (query.startsWith("SELECT column_name AS column_name FROM information_schema.columns")) {
		const columns = table.endsWith("_ids")
			? ["path", "session_id"]
			: ["byte_len", "content", "mtime_ms", "path", "title", "title_source", "title_updated_at", "write_id"];
		return columns.map(column_name => ({ column_name }));
	}
	if (query.startsWith("SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE")) {
		const key = table.endsWith("_blobs") ? ["sha256"] : table.endsWith("_refs") ? ["path", "sha256"] : ["path"];
		return key.map(name => ({ name }));
	}
	if (query.startsWith("SELECT INDEX_NAME AS name FROM information_schema.STATISTICS"))
		return [{ name: `${TABLE}_sid` }];
	if (query.startsWith("SELECT @@SESSION.innodb_lock_wait_timeout")) return [{ row_wait: 50 }];
	return [];
}

/**
 * The scripted server: each reservation is a connection whose pending statements fail once it is closed; the claim's
 * INSERT waits for its close or its own wait; the store's end statements answer as the row scripts.
 */
class ScriptedServer {
	#lookups = 0;
	#counts = 0;
	/** Ends each statement still out at the end of the row. */
	readonly #out = new Set<() => void>();

	constructor(
		private readonly script: Script,
		private readonly closedAt: () => number | undefined,
	) {}

	client(): SqlSessionStorageClient {
		return {
			options: { adapter: "mysql" },
			unsafe: (query, values) => this.#answer(undefined, query, values),
			transaction: async callback => {
				await callback({ unsafe: (query, values) => this.#answer(undefined, query, values) });
			},
			reserve: async () => this.#reservation(),
			end: async () => {},
		};
	}

	/** Fails every statement still out. */
	end(): void {
		for (const end of this.#out) end();
	}

	#reservation(): SqlSessionStorageReservedConnection {
		const connection = { closed: false, pending: new Set<(err: Error) => void>() };
		return {
			unsafe: (query, values) => this.#answer(connection, query, values),
			release: () => {},
			close: async () => {
				connection.closed = true;
				for (const fail of connection.pending) fail(new Error("Connection closed"));
			},
		};
	}

	#sinceClose(): number {
		const at = this.closedAt();
		return at === undefined ? Number.NaN : performance.now() - at;
	}

	async #answer(
		connection: { closed: boolean; pending: Set<(err: Error) => void> } | undefined,
		query: string,
		values: unknown[] | undefined,
	): Promise<SqlSessionStorageResult> {
		if (connection?.closed) throw new Error("Connection closed");
		switch (claimEndOpKind(query, LEASES)) {
			case "thread":
				return answered([{ id: THREAD }]);
			case "insert":
				// Its own wait refuses it; a claim on the driver's transaction waits as the server's default says.
				return this.#reply(connection, {
					errno: 1205,
					afterMs: connection ? INSERT_OWN_WAIT_MS : 3 * INSERT_OWN_WAIT_MS,
				});
			case "lookup":
				return this.#reply(connection, this.script.lookup?.(this.#lookups++, this.#sinceClose()) ?? HIT);
			case "trx":
				return this.#reply(connection, this.script.trx?.() ?? { rows: [{ state: "LOCK WAIT" }] });
			case "kill":
				return this.#reply(connection, this.script.kill?.() ?? { rows: [] });
			case "count":
				return this.#reply(
					connection,
					this.script.count?.(this.#counts++, query, this.#sinceClose()) ?? { rows: [{ n: 0 }] },
				);
			default:
				return answered(schemaAnswer(query, values, this.script.version ?? "8.4.13"));
		}
	}

	#reply(
		connection: { pending: Set<(err: Error) => void> } | undefined,
		reply: Reply,
	): Promise<SqlSessionStorageResult> {
		const { promise, resolve, reject } = Promise.withResolvers<SqlSessionStorageResult>();
		// Each entry leaves its sets as it settles, which iterating them allows.
		const timer = setTimeout(() => {
			done();
			if (reply.errno !== undefined) reject(failure(reply.errno, `errno ${reply.errno}`));
			else resolve(answered(reply.rows ?? []));
		}, reply.afterMs ?? 0);
		const done = (): void => {
			clearTimeout(timer);
			connection?.pending.delete(fail);
			this.#out.delete(end);
		};
		const fail = (err: Error): void => {
			done();
			reject(err);
		};
		const end = (): void => fail(new Error("the row ended"));
		connection?.pending.add(fail);
		this.#out.add(end);
		return promise;
	}
}

interface ClaimEndRow {
	trace: ClaimEndTrace;
	checks: Record<string, boolean>;
	facts: ClaimEndFacts;
	answer: string;
}

/** One acquire with no wait against the scripted server, its trace and the trace's checks. */
async function claimEnd(script: Script): Promise<ClaimEndRow> {
	const insertDelayMs = script.insertDelayMs ?? 600;
	const claimOn = (): string | undefined => recorder.ops.find(op => op.kind === "thread")?.on;
	// The reservation the store's end read on.
	const endOn = (on: string): boolean => recorder.ops.some(op => op.on === on && op.kind === "lookup");
	const recorder: ClaimEndRecorder = new ClaimEndRecorder(LEASES, {
		forward: op => (op.kind === "insert" && insertDelayMs > 0 ? Bun.sleep(insertDelayMs) : undefined),
		dispose: op => {
			if (op.kind === "close" && op.on === claimOn() && script.closeMs) return Bun.sleep(script.closeMs);
			if (op.kind === "release" && endOn(op.on) && script.releaseMs) return Bun.sleep(script.releaseMs);
			return undefined;
		},
	});
	const server = new ScriptedServer(
		script,
		() => recorder.ops.find(op => op.kind === "close" && op.on === claimOn())?.invokedAt,
	);
	const store = await SqlSessionStorage.create({
		client: recorder.client(server.client()),
		table: TABLE,
		leaseTable: LEASES,
		claims: true,
		lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
	});
	await store.refresh();
	const warnings = spyOn(logger, "warn");
	const debugs = spyOn(logger, "debug");
	try {
		let lockedOut = false;
		const stalls = watchStalls();
		const calledAt = performance.now();
		let release: Awaited<ReturnType<NonNullable<typeof store.acquireSessionClaim>>> | undefined;
		let threw: string | undefined;
		try {
			release = await store.acquireSessionClaim?.(ID, FILE, {
				waitMs: 0,
				onLockedOut: () => {
					lockedOut = true;
				},
			});
		} catch (err) {
			threw = err instanceof Error ? err.message : String(err);
		}
		const answerSeq = recorder.next();
		const answeredAt = performance.now();
		const stalledMs = stalls.stop();
		release?.();
		// The store's end runs on past an answer at its bound: its later settlements, and the release or close of its
		// reservation once its statements settled, are part of the trace.
		const endGivenBack = (): boolean =>
			recorder.ops.some(
				op => endOn(op.on) && (op.kind === "release" || op.kind === "close") && op.settledAt !== undefined,
			);
		const settleBy = performance.now() + SETTLE_MS;
		while ((recorder.ops.some(op => op.settledAt === undefined) || !endGivenBack()) && performance.now() < settleBy)
			await Bun.sleep(20);
		await Promise.race([store.drain(), Bun.sleep(SETTLE_MS)]);
		const refusal = debugs.mock.calls.find(([message]) => message === "SqlSessionStorage could not claim a session");
		const trace: ClaimEndTrace = {
			calledAt,
			answeredAt,
			answerSeq,
			ops: recorder.ops.map(op => ({ ...op })),
			warnings: warnings.mock.calls.map(([message, meta]) => ({
				message: String(message),
				meta: (meta ?? {}) as Record<string, unknown>,
			})),
			refusal:
				refusal === undefined ? undefined : String((refusal[1] as { error?: unknown } | undefined)?.error ?? ""),
			lockedOut,
			stalledMs,
		};
		const { checks, facts } = claimEndChecks(trace);
		const failed = failedChecks(checks);
		if (failed.length > 0) console.log(`claim-end checks failed: ${JSON.stringify(failed)}\n${describeTrace(trace)}`);
		return {
			trace,
			checks,
			facts,
			answer: threw !== undefined ? `threw: ${threw}` : release === null ? "refused" : typeof release,
		};
	} finally {
		warnings.mockRestore();
		debugs.mockRestore();
		server.end();
		await Promise.race([store.drain().catch(() => undefined), Bun.sleep(SETTLE_MS)]);
	}
}

/** A row's outcome: every check of the contract holds, with the facts its script makes. */
function expectEnd(row: ClaimEndRow, facts: Omit<ClaimEndFacts, "warned">, extra: Record<string, boolean> = {}): void {
	expect({ answer: row.answer, failed: failedChecks({ ...row.checks, ...extra }), ...row.facts }).toEqual({
		answer: "refused",
		failed: [],
		...facts,
		warned: !facts.confirmed,
	});
}

const ROW_MS = 30_000;

describe("the store's end of a MySQL claim attempt its bound gave up on, against a scripted server", () => {
	it(
		"ends a claim it found waiting: a hit, the INNODB_TRX read, the KILL, a count of none",
		async () => {
			expectEnd(await claimEnd({}), { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"ends a claim on MariaDB the same way",
		async () => {
			expectEnd(await claimEnd({ version: "11.8.10-MariaDB-ubu2404" }), {
				killed: true,
				confirmed: true,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"says the claim was locked out when the statement waits for a lock the server names",
		async () => {
			const row = await claimEnd({ lookup: () => ({ rows: [{ state: "Waiting for table metadata lock" }] }) });
			expectEnd(row, { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"says nothing of a lock when neither the state nor INNODB_TRX names one",
		async () => {
			expectEnd(await claimEnd({ trx: () => ({ rows: [{ state: "RUNNING" }] }) }), {
				killed: true,
				confirmed: true,
				lockNamed: false,
			});
		},
		ROW_MS,
	);

	it(
		"reads until its reads' bound when every lookup misses, sends no KILL, and warns",
		async () => {
			expectEnd(await claimEnd({ lookup: () => MISS }), { killed: false, confirmed: false, lockNamed: false });
		},
		ROW_MS,
	);

	it(
		"looks on after a miss, and kills once a later lookup finds the statement",
		async () => {
			const row = await claimEnd({ lookup: n => (n < 2 ? MISS : HIT) });
			expectEnd(row, { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"sends no KILL for a hit that returns past its reads' bound",
		async () => {
			const row = await claimEnd({ lookup: n => (n === 0 ? { ...HIT, afterMs: CLAIM_END_READS_MS + 100 } : MISS) });
			expectEnd(row, { killed: false, confirmed: false, lockNamed: false });
		},
		ROW_MS,
	);

	it(
		"counts only once the KILL returned, when its answer comes late",
		async () => {
			expectEnd(await claimEnd({ kill: () => ({ rows: [], afterMs: 300 }) }), {
				killed: true,
				confirmed: true,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"counts on when the KILL answers that the thread is gone (errno 1094)",
		async () => {
			expectEnd(await claimEnd({ kill: () => ({ errno: 1094 }) }), {
				killed: true,
				confirmed: true,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"stops at a KILL the server refuses (errno 1095), closes its reservation and warns",
		async () => {
			expectEnd(await claimEnd({ kill: () => ({ errno: 1095 }) }), {
				killed: true,
				confirmed: false,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"answers only once the count's late answer came",
		async () => {
			expectEnd(await claimEnd({ count: () => ({ rows: [{ n: 0 }], afterMs: 300 }) }), {
				killed: true,
				confirmed: true,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"counts every thread but its own: another thread that still carries the token holds the end back",
		async () => {
			const leavesAtMs = 400;
			const row = await claimEnd({
				count: (_n, sql, sinceClose) => ({
					rows: [{ n: sql.includes("ID <> CONNECTION_ID()") && sinceClose < leavesAtMs ? 1 : 0 }],
				}),
			});
			const close = row.trace.ops.find(op => op.kind === "close");
			const zero = row.trace.ops.find(op => op.kind === "count" && Number(op.rows?.[0]?.n) === 0);
			expectEnd(
				row,
				{ killed: true, confirmed: true, lockNamed: true },
				{
					confirmedOnceTheOtherThreadLeft:
						close !== undefined &&
						zero?.forwardedAt !== undefined &&
						zero.forwardedAt >= close.invokedAt + leavesAtMs,
				},
			);
		},
		ROW_MS,
	);

	it(
		"counts on while a count lists the statement",
		async () => {
			const row = await claimEnd({ count: n => ({ rows: [{ n: n < 3 ? 1 : 0 }] }) });
			expectEnd(row, { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"counts until its reads' bound while every count lists the statement, and warns",
		async () => {
			expectEnd(await claimEnd({ count: () => ({ rows: [{ n: 1 }] }) }), {
				killed: true,
				confirmed: false,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"takes a count with no row, or a null count, for no count",
		async () => {
			const row = await claimEnd({ count: n => ({ rows: n === 0 ? [] : [{ n: n === 1 ? null : 0 }] }) });
			expectEnd(row, { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"counts for its whole reads' budget: a count of none late in it confirms the end",
		async () => {
			const row = await claimEnd({
				count: (_n, _sql, sinceClose) => ({ rows: [{ n: sinceClose < 1500 ? 1 : 0 }] }),
			});
			expectEnd(row, { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"answers at its bound over its end while a lookup is still out, and not before",
		async () => {
			const row = await claimEnd({ lookup: n => (n === 0 ? { ...MISS, afterMs: 4000 } : MISS) });
			expectEnd(row, { killed: false, confirmed: false, lockNamed: false });
		},
		ROW_MS,
	);

	it(
		"answers only once its own reservation went back to the pool",
		async () => {
			expectEnd(await claimEnd({ releaseMs: 300 }), { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"starts its end without waiting for the close to settle",
		async () => {
			expectEnd(await claimEnd({ closeMs: 300 }), { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"gives up at one second, before an insert whose own wait ends 200 ms later",
		async () => {
			expectEnd(await claimEnd({ insertDelayMs: 200 }), { killed: true, confirmed: true, lockNamed: true });
		},
		ROW_MS,
	);

	it(
		"stops at a lookup the server rejects, closes its reservation and warns",
		async () => {
			expectEnd(await claimEnd({ lookup: () => ({ errno: 1227 }) }), {
				killed: false,
				confirmed: false,
				lockNamed: false,
			});
		},
		ROW_MS,
	);

	it(
		"stops at a count the server rejects, closes its reservation and warns",
		async () => {
			expectEnd(await claimEnd({ count: () => ({ errno: 1227 }) }), {
				killed: true,
				confirmed: false,
				lockNamed: true,
			});
		},
		ROW_MS,
	);

	it(
		"answers at its bound over its end while the INNODB_TRX read is still out, with no KILL sent",
		async () => {
			// The read answers long after the row has read its trace: the store's bound answers first.
			const row = await claimEnd({ trx: () => ({ rows: [{ state: "LOCK WAIT" }], afterMs: 10 * SETTLE_MS }) });
			expectEnd(row, { killed: false, confirmed: false, lockNamed: false });
		},
		ROW_MS,
	);
});

/** An operation of a hand-built trace: times in ms from the acquire; its text by its kind, unless given. */
interface BuiltOp {
	on: string;
	kind: ClaimEndOpKind;
	at: number;
	forwardedAt?: number;
	settledAt?: number;
	rows?: Array<Record<string, unknown>>;
	errno?: number;
	failed?: boolean;
	sql?: string;
}

const BUILT_THREAD = 7;
const BUILT_TOKEN = "omp-claim-0123456789abcdef01234567";
const BUILT_LOOKUP = `SELECT STATE AS state FROM information_schema.PROCESSLIST WHERE ID = ${BUILT_THREAD} AND ${carryingToken(BUILT_TOKEN)}`;
const BUILT_COUNT = `SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND ${carryingToken(BUILT_TOKEN)}`;
/** A string as the store writes it into a statement: its UTF-8 bytes in hex, under `_utf8mb4`. */
const literal = (text: string): string => `_utf8mb4 X'${Buffer.from(text, "utf8").toString("hex")}'`;
const BUILT_NOW = "CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED)";
/** The claim's INSERT as the store writes it, for session `ID` and holder `h`: `tail` after its values. */
const builtInsert = (tail: string): string =>
	`INSERT INTO ${LEASES} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
	`VALUES (${literal(ID)}, ${literal("h")}, ${literal("host")}, 1, ${BUILT_NOW}, ${BUILT_NOW})${tail}`;
const BUILT_SQL: Record<ClaimEndOpKind, string> = {
	thread: "SELECT CONNECTION_ID() AS id",
	insert: builtInsert(` /* ${BUILT_TOKEN} */`),
	lookup: BUILT_LOOKUP,
	trx: `SELECT trx_state AS state FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ${BUILT_THREAD}`,
	kill: `KILL CONNECTION ${BUILT_THREAD}`,
	count: BUILT_COUNT,
	statement: `START TRANSACTION /* ${BUILT_TOKEN} */`,
	reserve: "",
	release: "",
	close: "",
};

/** A hand-built trace: the claim on `r1`, its end on `r2`, the answer at `answeredAt`, each place in the order from the times. */
function built(options: {
	claim: BuiltOp[];
	end: BuiltOp[];
	answeredAt: number;
	lockedOut: boolean;
	warned?: { killed: boolean; thread?: number; sessionId?: string; leaseTable?: string; holder?: string };
	refusal?: string;
}): ClaimEndTrace {
	const ops = [...options.claim, ...options.end];
	// At one time a settlement comes before an invocation, and the answer after both.
	const events = [
		...ops.map((op, index) => ({ at: op.at, rank: 1, index, settles: false })),
		...ops.flatMap((op, index) =>
			op.settledAt === undefined ? [] : [{ at: op.settledAt, rank: 0, index, settles: true }],
		),
		{ at: options.answeredAt, rank: 2, index: -1, settles: false },
	].sort((a, b) => a.at - b.at || a.rank - b.rank || a.index - b.index);
	const seq = new Map<string, number>();
	events.forEach((event, place) => seq.set(`${event.index}:${event.settles}`, place + 1));
	const traced: ClaimEndOp[] = ops.map((op, index) => ({
		seq: seq.get(`${index}:false`) ?? 0,
		on: op.on,
		kind: op.kind,
		sql: op.sql ?? BUILT_SQL[op.kind],
		invokedAt: op.at,
		forwardedAt: op.forwardedAt ?? op.at,
		settledAt: op.settledAt,
		settledSeq: op.settledAt === undefined ? undefined : seq.get(`${index}:true`),
		rows: op.failed || op.errno !== undefined ? undefined : op.rows,
		errno: op.errno,
		failed: op.failed === true || op.errno !== undefined,
	}));
	return {
		calledAt: 0,
		answeredAt: options.answeredAt,
		answerSeq: seq.get("-1:false") ?? 0,
		ops: traced,
		warnings: options.warned
			? [
					{
						message:
							"SqlSessionStorage could not confirm that the server ended a claim attempt its bound gave up on; the session's lease row lock may still be held",
						meta: {
							sessionId: options.warned.sessionId ?? ID,
							leaseTable: options.warned.leaseTable ?? LEASES,
							holder: options.warned.holder ?? "h",
							thread: options.warned.thread ?? BUILT_THREAD,
							killed: options.warned.killed,
						},
					},
				]
			: [],
		refusal: options.refusal ?? "SqlSessionStorage: the session claim did not answer within its bound",
		lockedOut: options.lockedOut,
		stalledMs: 0,
	};
}

describe("the checks of the store's end of a claim attempt, on hand-built traces", () => {
	const on = "r2";
	/**
	 * The claim: its reservation, thread and transaction, the INSERT out at 600 ms, and the close at `closeAt` while it
	 * waits, which settles 2 ms later: the store asks for its end's reservation before that.
	 */
	const claim = (closeAt = 1000, insert: Partial<BuiltOp> = {}): BuiltOp[] => [
		{ on: "r1", kind: "reserve", at: 0, settledAt: 0 },
		{ on: "r1", kind: "thread", at: 1, settledAt: 2, rows: [{ id: BUILT_THREAD }] },
		{ on: "r1", kind: "statement", at: 3, settledAt: 4 },
		{ on: "r1", kind: "insert", at: 5, forwardedAt: 600, settledAt: closeAt + 1, failed: true, ...insert },
		{ on: "r1", kind: "close", at: closeAt, settledAt: closeAt + 2 },
	];
	const lookup = (at: number, settledAt: number | undefined, state?: string): BuiltOp => ({
		on,
		kind: "lookup",
		at,
		settledAt,
		rows: state === undefined ? [] : [{ state }],
	});
	const trx = (at: number, settledAt: number | undefined, state = "LOCK WAIT"): BuiltOp => ({
		on,
		kind: "trx",
		at,
		settledAt,
		rows: [{ state }],
	});
	const kill = (at: number, settledAt: number | undefined, errno?: number): BuiltOp => ({
		on,
		kind: "kill",
		at,
		settledAt,
		rows: [],
		errno,
	});
	const count = (at: number, settledAt: number | undefined, n?: unknown): BuiltOp => ({
		on,
		kind: "count",
		at,
		settledAt,
		rows: n === undefined ? [] : [{ n }],
	});
	/**
	 * The end on its own reservation: asked for just before its first statement, given back (or closed) once every
	 * statement settled.
	 */
	const end = (statements: BuiltOp[], dispose: "release" | "close" = "release"): BuiltOp[] => {
		const first = statements[0]?.at ?? 1001;
		const settled = statements.map(op => op.settledAt);
		const last =
			settled.length === 0 || settled.some(at => at === undefined) ? undefined : Math.max(...(settled as number[]));
		return [
			{ on, kind: "reserve", at: first - 0.5, settledAt: first - 0.4 },
			...statements,
			...(last === undefined ? [] : [{ on, kind: dispose, at: last + 1, settledAt: last + 2 }]),
		];
	};
	const shifted = (ops: BuiltOp[], by: number): BuiltOp[] =>
		ops.map(op => ({
			...op,
			at: op.at + by,
			settledAt: op.settledAt === undefined ? undefined : op.settledAt + by,
		}));
	// A lookup that found the attempt's statement, the INNODB_TRX read, the KILL, and a count that lists none.
	const killedStatements = [lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1013)];
	const killed = {
		claim: claim(),
		end: end([...killedStatements, count(1014, 1040, 0)]),
		answeredAt: 1050,
		lockedOut: true,
	};
	// The close ended the thread before the store's first lookup: no lookup finds the statement, no KILL goes out, and
	// the store reads until a read returns past its reads' bound.
	const closedFirst = {
		claim: claim(),
		end: end([lookup(1001, 1010), lookup(2995, 3000)]),
		answeredAt: 3060,
		lockedOut: false,
		warned: { killed: false },
	};
	const failing = (trace: Parameters<typeof built>[0]): string[] => failedChecks(claimEndChecks(built(trace)).checks);

	it("passes a claim the store closed and killed, and one it closed before any lookup found it, answered after its end or at its bound", () => {
		expect({
			killed: failing(killed),
			// After the KILL the store counts until a count lists none.
			killedSlowConfirmation: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1020, 1), count(1830, 1840, 0)]),
				answeredAt: 1850,
			}),
			// Each count lists the statement until one returns past the store's reads' bound.
			killedUnconfirmedAtItsReadsBound: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1020, 1), count(2995, 3005, 1)]),
				answeredAt: 3010,
				warned: { killed: true },
			}),
			closedFirst: failing(closedFirst),
			// The count that confirms the end, held from 3120 to 3375 ms: the store's bound answers at 3250 ms.
			heldPastTheBound: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1020, 1), count(3120, 3375, 0)]),
				answeredAt: 3250,
				warned: { killed: true },
			}),
			// A lookup that returns at 3300 ms, after the store's bound answered at 3250 ms.
			closedFirstReadPastTheBound: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(2995, 3300)]),
				answeredAt: 3250,
			}),
			// A KILL the server answered with errno 1094 (the thread had gone), then a count of none.
			killedAThreadAlreadyGone: failing({
				...killed,
				end: end([lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1013, 1094), count(1014, 1040, 0)]),
			}),
			// A KILL the server refused (errno 1095): the reads stop, the reservation is closed, and the store warns.
			killRefused: failing({
				...killed,
				end: end([lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1013, 1095)], "close"),
				answeredAt: 1020,
				warned: { killed: false },
			}),
			// A lookup the server rejected: the reads stop there, the reservation is closed, and the store warns.
			lookupRejected: failing({
				...closedFirst,
				end: end([{ ...lookup(1001, 1010), errno: 1227 }], "close"),
				answeredAt: 1020,
			}),
			// A count the server rejected after the KILL: the same.
			countRejected: failing({
				...killed,
				end: end([...killedStatements, { ...count(1014, 1040), errno: 1227 }], "close"),
				warned: { killed: true },
			}),
			// The INNODB_TRX read after a hit, still out when the store's bound answered at 3250 ms: no KILL went.
			trxOutAtTheBound: failing({
				...closedFirst,
				end: end([lookup(1001, 1010, "update"), trx(1010, undefined)]),
				answeredAt: 3250,
			}),
			// A hit that returned 3 ms past the store's reads' bound at 3000 ms: the store sends no KILL for it.
			hitJustPastTheReadsBound: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(2995, 3003, "update")]),
			}),
			// A hit that returned 5 ms before that bound: too near it for this process's timers to say on which side the
			// store's clock read it, so a KILL and none both pass.
			hitJustBeforeTheReadsBoundKilled: failing({
				...killed,
				end: end([
					lookup(1001, 1010),
					lookup(2990, 2995, "update"),
					trx(2995, 2996),
					kill(2997, 2998),
					count(2999, 3005, 0),
				]),
				answeredAt: 3015,
			}),
			hitJustBeforeTheReadsBoundNotKilled: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(2990, 2995, "update")]),
			}),
			// The store asked for its end's reservation 8.5 ms after the close, and read its reads' bound before that: up
			// to 3008.5 ms. A KILL after a hit at 3004 ms may be right.
			hitInsideTheReadsBoundsWindowKilled: failing({
				...killed,
				claim: claim().map(op => (op.kind === "close" ? { ...op, settledAt: 1020 } : op)),
				end: end([
					lookup(1009, 1012),
					lookup(2999, 3004, "update"),
					trx(3004, 3005),
					kill(3006, 3007),
					count(3008, 3015, 0),
				]),
				answeredAt: 3025,
			}),
		}).toEqual({
			killed: [],
			killedSlowConfirmation: [],
			killedUnconfirmedAtItsReadsBound: [],
			closedFirst: [],
			heldPastTheBound: [],
			closedFirstReadPastTheBound: [],
			killedAThreadAlreadyGone: [],
			killRefused: [],
			lookupRejected: [],
			countRejected: [],
			trxOutAtTheBound: [],
			hitJustPastTheReadsBound: [],
			hitJustBeforeTheReadsBoundKilled: [],
			hitJustBeforeTheReadsBoundNotKilled: [],
			hitInsideTheReadsBoundsWindowKilled: [],
		});
	});

	it("fails each check when only its event changes", () => {
		expect({
			// The claim: where the INSERT went, when the close came, whether the reservation went back to the pool.
			insertOnTheDriversTransaction: failing({
				...killed,
				claim: claim(1000, { on: "transaction" }),
			}),
			closedAfterItsOwnWait: failing({
				...killed,
				claim: claim(1700),
				end: shifted(killed.end, 700),
				answeredAt: 1750,
			}),
			closedOnceTheInsertEnded: failing({ ...killed, claim: claim(1000, { settledAt: 990, errno: 1205 }) }),
			closedEarly: failing({ ...killed, claim: claim(750), end: shifted(killed.end, -250), answeredAt: 800 }),
			closedLate: failing({ ...killed, claim: claim(1250), end: shifted(killed.end, 250), answeredAt: 1300 }),
			claimReservationReleased: failing({
				...killed,
				claim: [...claim(), { on: "r1", kind: "release", at: 1700, settledAt: 1701 }],
			}),
			insertWithoutTheToken: failing({
				...killed,
				claim: claim(1000, { sql: builtInsert("") }),
			}),
			// Where and when the end ran.
			endBeforeTheClose: failing({
				...killed,
				end: end([lookup(985, 990, "update"), kill(995, 996), lookup(1002, 1010), count(1014, 1040, 0)]),
				lockedOut: false,
			}),
			endAskedForOnceTheCloseSettled: failing({
				...killed,
				claim: claim().map(op => (op.kind === "close" ? { ...op, settledAt: 1300 } : op)),
				end: shifted(killed.end, 300),
				answeredAt: 1350,
			}),
			killOnThePool: failing({
				...killed,
				end: end([
					lookup(1002, 1010, "update"),
					trx(1010, 1011),
					{ ...kill(1012, 1013), on: "pool" },
					count(1014, 1040, 0),
				]),
			}),
			noRead: failing({ ...closedFirst, end: [], answeredAt: 3250 }),
			// What the end's statements said.
			lookupWithoutTheToken: failing({
				...killed,
				end: end([
					{ ...lookup(1002, 1010, "update"), sql: BUILT_LOOKUP.replace(/ AND LOCATE.*$/, " AND TRUE") },
					trx(1010, 1011),
					kill(1012, 1013),
					count(1014, 1040, 0),
				]),
			}),
			tokenInTheCount: failing({
				...killed,
				end: end([
					...killedStatements,
					{ ...count(1014, 1040, 0), sql: `${BUILT_COUNT} AND LOCATE('${BUILT_TOKEN}', INFO) > 0` },
				]),
			}),
			killQuery: failing({
				...killed,
				end: end([
					...killedStatements.slice(0, 2),
					{ ...kill(1012, 1013), sql: `KILL QUERY ${BUILT_THREAD}` },
					count(1014, 1040, 0),
				]),
			}),
			killOfAnotherThread: failing({
				...killed,
				end: end([
					...killedStatements.slice(0, 2),
					{ ...kill(1012, 1013), sql: `KILL CONNECTION ${BUILT_THREAD + 1}` },
					count(1014, 1040, 0),
				]),
			}),
			countOfItsThreadAlone: failing({
				...killed,
				end: end([
					...killedStatements,
					{ ...count(1014, 1040, 0), sql: BUILT_COUNT.replace("ID <> CONNECTION_ID()", `ID = ${BUILT_THREAD}`) },
				]),
			}),
			// When a KILL went.
			foundWithNoKill: failing({
				...closedFirst,
				end: end([lookup(1001, 1010, "update"), lookup(2995, 3000)]),
			}),
			killWithNoFoundRead: failing({
				...killed,
				end: end([lookup(1002, 1010), kill(1012, 1013), count(1014, 1040, 0)]),
				lockedOut: false,
			}),
			killedBeforeTheFoundRead: failing({
				...killed,
				end: end([lookup(1002, 1010, "update"), kill(1005, 1006), count(1014, 1040, 0)]),
				lockedOut: false,
			}),
			killedOnAHitPastItsReadsBound: failing({
				...killed,
				end: end([lookup(1002, 3100, "update"), kill(3101, 3102), count(3103, 3110, 0)]),
				answeredAt: 3120,
				lockedOut: false,
			}),
			// The store asked for its end's reservation at 1000.5 ms: its reads' bound is at 3000.5 ms at the latest.
			killedOnAHitJustPastItsLatestReadsBound: failing({
				...killed,
				end: end([
					lookup(1001, 1010),
					lookup(2995, 3001, "update"),
					trx(3001, 3002),
					kill(3003, 3004),
					count(3005, 3010, 0),
				]),
				answeredAt: 3020,
				lockedOut: false,
			}),
			// A hit 11 ms before the earliest bound the store could hold, past every allowance for its clock.
			noKillForAHitJustBeforeItsReadsBound: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(2980, 2989, "update"), lookup(2995, 3000)]),
			}),
			// How the reads ended.
			answeredRightAfterTheKill: failing({
				...killed,
				end: end(killedStatements),
				answeredAt: 1015,
				warned: { killed: true },
			}),
			answeredAfterACountThatListedIt: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1040, 1)]),
				warned: { killed: true },
			}),
			answeredAfterACountWithNoRow: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1040)]),
				warned: { killed: true },
			}),
			answeredAfterAReadThatWasNotACount: failing({
				...killed,
				end: end([...killedStatements, trx(1014, 1040)]),
				warned: { killed: true },
			}),
			countedWhileTheKillWasOut: failing({
				...killed,
				end: end([lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1030), count(1015, 1020, 0)]),
				warned: { killed: true },
			}),
			countedAfterARefusedKill: failing({
				...killed,
				end: end(
					[lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1013, 1095), count(1014, 1040, 0)],
					"close",
				),
				warned: { killed: false },
			}),
			refusedKillGivenBack: failing({
				...killed,
				end: end([lookup(1002, 1010, "update"), trx(1010, 1011), kill(1012, 1013, 1095)]),
				answeredAt: 1020,
				warned: { killed: false },
			}),
			// How the end gave its reservation back.
			releaseOmitted: failing({ ...killed, end: killed.end.filter(op => op.kind !== "release") }),
			releasedAfterAFailedCount: failing({
				...killed,
				end: end([...killedStatements, { ...count(1014, 1040), errno: 1227 }]),
				warned: { killed: true },
			}),
			closedAfterACleanEnd: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(2995, 3000)], "close"),
			}),
			releasedWhileACountWasOut: failing({
				...killed,
				end: killed.end.map(op => (op.kind === "release" ? { ...op, at: 1020, settledAt: 1021 } : op)),
			}),
			givenBackTwice: failing({ ...killed, end: [...killed.end, { on, kind: "close", at: 1043, settledAt: 1044 }] }),
			answeredAfterTheFirstRead: failing({ ...closedFirst, end: end([lookup(1001, 1002)]), answeredAt: 1004 }),
			readsStoppedHalfWay: failing({
				...closedFirst,
				end: end([lookup(1001, 1010), lookup(1995, 2000)]),
				answeredAt: 2010,
			}),
			// When the answer came.
			answeredAtTheGiveUp: failing({ ...killed, answeredAt: 1000, lockedOut: false, warned: { killed: false } }),
			answeredBetweenTheReadAndTheKill: failing({ ...killed, answeredAt: 1011, warned: { killed: false } }),
			answeredBeforeTheLastRead: failing({ ...closedFirst, answeredAt: 2000 }),
			answeredBeforeALateRead: failing({ ...closedFirst, end: end([lookup(1001, 3300)]), answeredAt: 1000 }),
			answeredBeforeTheHeldRead: failing({
				...killed,
				end: end([...killedStatements, count(1014, 1320, 0)]),
				answeredAt: 1300,
				warned: { killed: true },
			}),
			answeredWhileACountWasOut: failing({
				...killed,
				end: end([...killedStatements, count(1014, undefined)]),
				answeredAt: 1300,
				warned: { killed: true },
			}),
			answeredBeforeItsBoundWhileAReadWasOut: failing({
				...closedFirst,
				end: end([lookup(1001, 4000)]),
				answeredAt: 2250,
			}),
			answeredBeforeItsReservationWentBack: failing({
				...killed,
				end: killed.end.map(op => (op.kind === "release" ? { ...op, settledAt: 1300 } : op)),
				// Its end had not settled at the answer: the store could not have read it.
				warned: { killed: true },
			}),
			killedAnsweredLate: failing({ ...killed, answeredAt: 4000 }),
			closedFirstAnsweredLate: failing({ ...closedFirst, answeredAt: 4000 }),
			answeredLongAfterItsEnd: failing({ ...killed, answeredAt: 1300 }),
			refusedByTheInsertsOwnWait: failing({ ...killed, refusal: "errno 1205" }),
			// What the log and the caller heard.
			warnedOnceConfirmed: failing({ ...killed, warned: { killed: true } }),
			silentWhenUnconfirmed: failing({ ...closedFirst, warned: undefined }),
			warnedOfAnotherThread: failing({ ...closedFirst, warned: { killed: false, thread: BUILT_THREAD + 1 } }),
			warnedOfAKillThatDidNotGo: failing({ ...closedFirst, warned: { killed: true } }),
			warnedOfAnotherSession: failing({ ...closedFirst, warned: { killed: false, sessionId: "another session" } }),
			warnedOfAnotherLeaseTable: failing({ ...closedFirst, warned: { killed: false, leaseTable: "other_leases" } }),
			warnedOfAnotherHolder: failing({ ...closedFirst, warned: { killed: false, holder: "another holder" } }),
			lockedOutWithNoNamedLock: failing({
				...killed,
				end: end([
					lookup(1002, 1010, "update"),
					trx(1010, 1011, "RUNNING"),
					kill(1012, 1013),
					count(1014, 1040, 0),
				]),
			}),
			notLockedOutWithANamedLock: failing({ ...killed, lockedOut: false }),
			// The server's own timeout with no close and no end: errno 1205 at 1601 ms, the caller refused at 1602 ms.
			serverTimeout: failing({
				claim: claim(1000, { settledAt: 1601, errno: 1205 }).filter(op => op.kind !== "close"),
				end: [],
				answeredAt: 1602,
				lockedOut: false,
				warned: undefined,
				refusal: "errno 1205",
			}),
		}).toEqual({
			insertOnTheDriversTransaction: ["insertOnTheClaimReservation"],
			closedAfterItsOwnWait: ["closedBeforeItsOwnWaitCouldEnd", "closedAtTheGiveUp"],
			closedOnceTheInsertEnded: ["closedWhileTheInsertWaited"],
			closedEarly: ["closedAtTheGiveUp"],
			closedLate: ["closedAtTheGiveUp"],
			claimReservationReleased: ["keptTheClaimReservationFromThePool"],
			insertWithoutTheToken: ["insertCarriesTheToken"],
			endBeforeTheClose: ["endedAfterTheClose", "killedOnlyAfterAQualifyingHit"],
			endAskedForOnceTheCloseSettled: ["endedWithoutWaitingForTheClose"],
			killOnThePool: ["endedOnAReservationOfItsOwn"],
			noRead: [
				"endedAfterTheClose",
				"endedWithoutWaitingForTheClose",
				"endedOnAReservationOfItsOwn",
				"lookedForItsThread",
				"lookedByItsThreadAndToken",
				"polledUntilItsReadsBound",
			],
			lookupWithoutTheToken: ["lookedByItsThreadAndToken"],
			tokenInTheCount: ["tokenLeftOutOfTheEnd", "countedEveryThreadButItsOwn"],
			killQuery: ["killedTheClaimThreadsConnection"],
			killOfAnotherThread: ["killedTheClaimThreadsConnection"],
			countOfItsThreadAlone: ["countedEveryThreadButItsOwn"],
			foundWithNoKill: ["killedOnlyAfterAQualifyingHit"],
			killWithNoFoundRead: ["killedOnlyAfterAQualifyingHit"],
			killedBeforeTheFoundRead: ["killedOnlyAfterAQualifyingHit"],
			killedOnAHitPastItsReadsBound: ["killedOnlyAfterAQualifyingHit"],
			killedOnAHitJustPastItsLatestReadsBound: ["killedOnlyAfterAQualifyingHit"],
			noKillForAHitJustBeforeItsReadsBound: ["killedOnlyAfterAQualifyingHit"],
			answeredRightAfterTheKill: ["confirmedTheEndAfterItsKill"],
			answeredAfterACountThatListedIt: ["confirmedTheEndAfterItsKill"],
			answeredAfterACountWithNoRow: ["confirmedTheEndAfterItsKill"],
			answeredAfterAReadThatWasNotACount: ["confirmedTheEndAfterItsKill"],
			countedWhileTheKillWasOut: ["countedOnlyAfterTheKillReturned", "confirmedTheEndAfterItsKill"],
			countedAfterARefusedKill: ["countedOnlyAfterTheKillReturned", "stoppedAtARefusedKill"],
			// Given back, not closed, after the refused KILL: both checks read that.
			refusedKillGivenBack: ["stoppedAtARefusedKill", "gaveBackItsReservation"],
			releaseOmitted: ["gaveBackItsReservation", "warnedOnlyWhenUnconfirmed"],
			releasedAfterAFailedCount: ["gaveBackItsReservation"],
			closedAfterACleanEnd: ["gaveBackItsReservation"],
			releasedWhileACountWasOut: ["gaveBackItsReservation"],
			givenBackTwice: ["gaveBackItsReservation"],
			answeredAfterTheFirstRead: ["polledUntilItsReadsBound"],
			readsStoppedHalfWay: ["polledUntilItsReadsBound"],
			answeredAtTheGiveUp: ["answeredAfterItsCleanup"],
			answeredBetweenTheReadAndTheKill: ["answeredAfterItsCleanup"],
			answeredBeforeTheLastRead: ["answeredAfterItsCleanup"],
			answeredBeforeALateRead: ["answeredAfterItsCleanup"],
			answeredBeforeTheHeldRead: ["answeredAfterItsCleanup"],
			// A count still out at an answer before the store's bound is no count of none either.
			answeredWhileACountWasOut: ["confirmedTheEndAfterItsKill", "answeredAfterItsCleanup"],
			answeredBeforeItsBoundWhileAReadWasOut: ["answeredAfterItsCleanup"],
			answeredBeforeItsReservationWentBack: ["answeredAfterItsCleanup"],
			killedAnsweredLate: ["answeredOnceItsCleanupSettled", "answeredByItsEndBound"],
			closedFirstAnsweredLate: ["answeredOnceItsCleanupSettled", "answeredByItsEndBound"],
			answeredLongAfterItsEnd: ["answeredOnceItsCleanupSettled"],
			refusedByTheInsertsOwnWait: ["refusedByTheBound"],
			warnedOnceConfirmed: ["warnedOnlyWhenUnconfirmed"],
			silentWhenUnconfirmed: ["warnedOnlyWhenUnconfirmed"],
			warnedOfAnotherThread: ["warnedOnlyWhenUnconfirmed"],
			warnedOfAKillThatDidNotGo: ["warnedOnlyWhenUnconfirmed"],
			warnedOfAnotherSession: ["warnedOnlyWhenUnconfirmed"],
			warnedOfAnotherLeaseTable: ["warnedOnlyWhenUnconfirmed"],
			warnedOfAnotherHolder: ["warnedOnlyWhenUnconfirmed"],
			lockedOutWithNoNamedLock: ["lockedOutOnlyWhenTheServerNamedALock"],
			notLockedOutWithANamedLock: ["lockedOutOnlyWhenTheServerNamedALock"],
			serverTimeout: [
				"closedWhileTheInsertWaited",
				"closedBeforeItsOwnWaitCouldEnd",
				"closedAtTheGiveUp",
				"endedAfterTheClose",
				"endedWithoutWaitingForTheClose",
				"endedOnAReservationOfItsOwn",
				"lookedForItsThread",
				"lookedByItsThreadAndToken",
				"polledUntilItsReadsBound",
				"answeredByItsEndBound",
				"refusedByTheBound",
				"warnedOnlyWhenUnconfirmed",
			],
		});
	});
});
