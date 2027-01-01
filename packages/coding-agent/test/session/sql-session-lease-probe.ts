/**
 * Measurement only, for the lease timing rows: where a row's time went. No assertion or bound reads it.
 *
 * A row's control times three things through the row's window, each from the same start:
 * - this process's event loop: a timer every {@link LOOP_TICK_MS}, and how late each tick ran (`loop…`), as the
 *   rows' `schedulingControl` does at the beat's interval;
 * - the database server: a trivial round trip (`SELECT 1` unless given) on a separate connection of the
 *   control's own, which no statement of the store or of the row shares (`sep…`);
 * - the store's own pool: the same round trip through the store's client, which waits for a connection as the
 *   store's statements do (`pool…`).
 * A row samples just before and just after each beat statement (see {@link probedClient}), or steadily
 * ({@link DbControl.every}), and marks its own phases ({@link DbControl.mark}). At most one round trip of each
 * kind is out at once: a sample that finds one still out skips that kind, so the control puts at most one
 * statement of its own on the store's pool, and a slow answer is read by the probe already waiting for it. A slow
 * server reads high on `sep` and `pool`; the store's own work holding its pool reads high on `pool` alone; this
 * process running late reads high on `loop` (and on both round trips, whose answers it hears late).
 */
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { SQL } from "bun";
import { type LeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

/** The loop timer's interval. */
const LOOP_TICK_MS = 20;
/** A round trip at least this long is listed with its time. */
const SLOW_MS = 5;
/** A tick at least this late is listed with its time. */
const STALL_MS = 20;
/** The most entries a list keeps. */
const LIST_MAX = 60;

/** `ms` to a tenth of a millisecond, for the logs. */
export const tenth = (ms: number): number => Math.round(ms * 10) / 10;

/** What a {@link DbControl} read over a row's window, in ms; `[at, ms]` pairs count `at` from its start. */
export interface DbReading {
	/** On the store's own pool: what a statement of the store meets, its wait for a connection included. */
	poolMaxMs: number | null;
	poolP50Ms: number | null;
	poolN: number;
	/** On a separate connection of the control's own. */
	sepMaxMs: number | null;
	sepP50Ms: number | null;
	sepN: number;
	/** How late this process's loop timer ran. */
	loopMaxMs: number | null;
	loopP50Ms: number | null;
	loopN: number;
	/** Probes that failed (their time still counts). */
	errors: number;
	/** Probes still out when read (their time so far counts). */
	open: number;
	poolSlow: Array<[number, number]>;
	sepSlow: Array<[number, number]>;
	loopStalls: Array<[number, number]>;
	/** The row's own phases, ms from the start. */
	marks: Record<string, number>;
}

/** A database-side and client-side control: see the module's comment. */
export interface DbControl extends AsyncDisposable {
	/** The store's own client, which the row's `wrap` hands over; no pool probe is sent until it is set. */
	pool: SqlSessionStorageClient | undefined;
	/** Whether the row's window is open: from {@link start} (or {@link every}) to {@link stop}. */
	readonly active: boolean;
	/** Milliseconds from {@link start} to `at` (now when not given). */
	since(at?: number): number;
	/** Open the window: the loop timer starts. */
	start(): void;
	/** Send one probe of each kind asked for now, unless one of that kind is still out; never awaited. */
	sample(kinds?: { pool?: boolean; sep?: boolean }): void;
	/** {@link start} if not started, then {@link sample} now and every `ms` until {@link stop}. */
	every(ms: number, kinds?: { pool?: boolean; sep?: boolean }): void;
	/** Record phase `name` now (its first time only). */
	mark(name: string): void;
	/** What it read so far, without stopping. */
	reading(): DbReading;
	/** Stop, wait up to 5 s for probes still out, close the separate connection, and read; later calls give the same. */
	stop(): Promise<DbReading>;
	/** Each probe as `[ms from start when it left, round trip ms]`. */
	readonly series: { pool: Array<[number, number]>; sep: Array<[number, number]> };
}

function stats(values: number[]): { max: number | null; p50: number | null } {
	if (values.length === 0) return { max: null, p50: null };
	const sorted = [...values].sort((one, other) => one - other);
	return { max: sorted[sorted.length - 1] ?? null, p50: sorted[Math.floor((sorted.length - 1) / 2)] ?? null };
}

/**
 * A control for the row whose fixture is `db` (see the module's comment). With `tag` and `timeoutMs` (the row's
 * own timeout), it prints what it read so far as `{"probe": tag, "partial": true, …}` 1 s before that timeout, so
 * a row that times out still says where its time went.
 */
export async function dbControl(
	db: Pick<LeaseDb, "dsn">,
	probe = "SELECT 1",
	options: { tag?: string; timeoutMs?: number } = {},
): Promise<DbControl> {
	const createdAt = performance.now();
	const separate = new SQL(db.dsn, { max: 1 });
	try {
		// Connected now, so no probe times the connection's start.
		await separate.unsafe(probe);
	} catch (error) {
		await separate.close({ timeout: 0 });
		throw error;
	}
	let startedAt = performance.now();
	let active = false;
	let stopped = false;
	let loopTimer: Timer | undefined;
	let sampleTimer: Timer | undefined;
	let lastTick = 0;
	let errors = 0;
	let result: Promise<DbReading> | undefined;
	const late: number[] = [];
	const stalls: Array<[number, number]> = [];
	const marks: Record<string, number> = {};
	const out = new Map<"pool" | "sep", { sentAt: number; done: Promise<void> }>();
	const series = { pool: [] as Array<[number, number]>, sep: [] as Array<[number, number]> };
	const send = (kind: "pool" | "sep", run: () => PromiseLike<unknown>): void => {
		if (out.has(kind)) return;
		const sentAt = performance.now();
		const done = Promise.resolve()
			.then(run)
			.then(
				() => undefined,
				() => {
					errors++;
				},
			)
			.then(() => {
				// A probe stop() already counted as still out is not counted again.
				if (out.get(kind)?.sentAt !== sentAt) return;
				out.delete(kind);
				series[kind].push([tenth(sentAt - startedAt), tenth(performance.now() - sentAt)]);
			});
		out.set(kind, { sentAt, done });
	};
	const reading = (): DbReading => {
		const now = performance.now();
		const pool = series.pool.map(([, ms]) => ms);
		const sep = series.sep.map(([, ms]) => ms);
		let open = 0;
		const still = { pool: [] as Array<[number, number]>, sep: [] as Array<[number, number]> };
		for (const [kind, pending] of out) {
			open++;
			const entry: [number, number] = [tenth(pending.sentAt - startedAt), tenth(now - pending.sentAt)];
			still[kind].push(entry);
			(kind === "pool" ? pool : sep).push(entry[1]);
		}
		const poolStats = stats(pool);
		const sepStats = stats(sep);
		const loopStats = stats(late);
		const slow = (kind: "pool" | "sep") =>
			[...series[kind], ...still[kind]].filter(([, ms]) => ms >= SLOW_MS).slice(0, LIST_MAX);
		return {
			poolMaxMs: poolStats.max,
			poolP50Ms: poolStats.p50,
			poolN: pool.length,
			sepMaxMs: sepStats.max,
			sepP50Ms: sepStats.p50,
			sepN: sep.length,
			loopMaxMs: loopStats.max === null ? null : tenth(loopStats.max),
			loopP50Ms: loopStats.p50 === null ? null : tenth(loopStats.p50),
			loopN: late.length,
			errors,
			open,
			poolSlow: slow("pool"),
			sepSlow: slow("sep"),
			loopStalls: stalls.slice(0, LIST_MAX),
			marks: { ...marks },
		};
	};
	const control: DbControl = {
		pool: undefined,
		get active() {
			return active;
		},
		since: (at = performance.now()) => at - startedAt,
		start() {
			if (active || stopped) return;
			startedAt = performance.now();
			active = true;
			lastTick = startedAt;
			loopTimer = setInterval(() => {
				const now = performance.now();
				const lateMs = Math.max(0, now - lastTick - LOOP_TICK_MS);
				lastTick = now;
				late.push(lateMs);
				if (lateMs >= STALL_MS && stalls.length < LIST_MAX) stalls.push([tenth(now - startedAt), tenth(lateMs)]);
			}, LOOP_TICK_MS);
			loopTimer.unref();
		},
		sample(kinds = {}) {
			if (!active) return;
			const pool = control.pool;
			if (kinds.pool !== false && pool !== undefined) send("pool", () => pool.unsafe(probe));
			if (kinds.sep !== false) send("sep", () => separate.unsafe(probe));
		},
		every(ms, kinds = {}) {
			control.start();
			control.sample(kinds);
			clearInterval(sampleTimer);
			sampleTimer = setInterval(() => control.sample(kinds), ms);
			sampleTimer.unref();
		},
		mark(name) {
			marks[name] ??= tenth(performance.now() - startedAt);
		},
		reading,
		stop() {
			result ??= (async () => {
				active = false;
				stopped = true;
				clearInterval(loopTimer);
				clearInterval(sampleTimer);
				clearTimeout(dump);
				await Promise.race([Promise.all([...out.values()].map(pending => pending.done)), Bun.sleep(5000)]);
				const read = reading();
				out.clear();
				await separate.close({ timeout: 0 });
				return read;
			})();
			return result;
		},
		series,
		async [Symbol.asyncDispose]() {
			await control.stop();
		},
	};
	const dump =
		options.tag !== undefined && options.timeoutMs !== undefined
			? setTimeout(
					() => {
						if (!stopped) console.log(JSON.stringify({ probe: options.tag, partial: true, db: reading() }));
					},
					Math.max(0, options.timeoutMs - 1000 - (performance.now() - createdAt)),
				)
			: undefined;
	dump?.unref();
	return control;
}

/** One beat statement, as {@link probedClient} logs it. */
export interface BeatEvent {
	/** Milliseconds from the control's start to when it left (after its connection was reserved). */
	at: number;
	kind: "pass" | "wait";
	/** A wait's row: the last three characters of its id. */
	row?: string;
	/** A wait's lock bound, as its statement carried it. */
	boundMs?: number;
	/** Its round trip, from when it left to its answer. */
	ms: number;
	/** `session_id` values its answer returned: a wait that renewed its row returns one. */
	rows?: number;
	/** The SQLSTATE of a failure. */
	err?: string;
}

/** A beat's statements: the first pass and each wait (both set `heartbeat_at`). */
const HEARTBEAT_SQL = /SET heartbeat_at = /;
/** A canonical lease id literal in a statement; its last three characters are group 1. */
const LEASE_ID_LITERAL = /'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{9}([0-9a-f]{3})'/;

/** How many `session_id` values an answer holds, across the result sets of one message. */
function returnedIds(answer: unknown, depth = 0): number {
	if (depth > 3 || answer === null || typeof answer !== "object") return 0;
	if (Array.isArray(answer)) {
		let count = 0;
		for (const item of answer) count += returnedIds(item, depth + 1);
		return count;
	}
	return "session_id" in answer ? 1 : 0;
}

/**
 * `client`, whose beat statements (each first pass and each wait) take a {@link DbControl} sample just before they
 * leave and just after they answer, and are logged in `trace` while the control's window is open.
 */
export function probedClient(
	client: SqlSessionStorageClient,
	control: DbControl,
	trace: BeatEvent[],
): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
			if (!control.active || !HEARTBEAT_SQL.test(query)) return connection.unsafe(query, values);
			const pass = query.includes("SKIP LOCKED");
			const event: BeatEvent = { at: tenth(control.since()), kind: pass ? "pass" : "wait", ms: 0 };
			if (!pass) {
				event.row = LEASE_ID_LITERAL.exec(query)?.[1];
				const bound = /SET LOCAL lock_timeout = (\d+)/.exec(query)?.[1];
				if (bound !== undefined) event.boundMs = Number(bound);
			}
			control.sample();
			const sentAt = performance.now();
			try {
				const answer = await connection.unsafe(query, values);
				event.rows = returnedIds(answer);
				return answer;
			} catch (err) {
				const sqlstate = typeof err === "object" && err !== null && "errno" in err ? err.errno : undefined;
				event.err = String(sqlstate ?? "error");
				throw err;
			} finally {
				event.ms = tenth(performance.now() - sentAt);
				trace.push(event);
				control.sample();
			}
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** A statement of another connection that a {@link serverStates} sampler saw running, over its sightings. */
export interface ServerState {
	/** The server's connection id (MySQL) or backend pid (PostgreSQL). */
	id: number;
	/**
	 * MySQL's `STATE`, or PostgreSQL's `wait_event_type:wait_event` (`-` when it waits for nothing), after
	 * `idle in transaction/` for a PostgreSQL transaction open between statements.
	 */
	state: string;
	/** The statement's first 90 characters. */
	q: string;
	/** Milliseconds from the sampler's start to its first and last sighting. */
	first: number;
	last: number;
	/** How long the server said it had run at its last sighting (MySQL: whole seconds, as `TIME` gives them). */
	ranMs: number;
}

/** What a {@link serverStates} sampler read: see there. */
export interface ServerReading {
	states: ServerState[];
	/**
	 * Connections of the test database that began after the sampler started, as `[ms from its start, id]`: on
	 * PostgreSQL from the backend's own `backend_start` (to within the sample's round trip), on MySQL its first
	 * sighting (to within `everyMs`). A statement that waits for its connection to open shows here.
	 */
	opened: Array<[number, number]>;
	/** Samples taken, and the slowest sample's round trip in ms. */
	samples: number;
	sampleMaxMs: number;
}

/**
 * Every `everyMs` (one query out at a time), on a connection of its own, the test database's other connections: the
 * statements that are running and what each waits for (MySQL's processlist `STATE`: a metadata lock, a row lock,
 * "creating table", ...; PostgreSQL's `wait_event`), and the connections that open. `stop()` gives the statements seen
 * in two sightings or more (so running at least `everyMs`), longest first, at most 80, and the connections opened. It
 * tells a lock wait, or a statement that waits for a new connection, from a slow server, where a `SELECT 1` round trip
 * on an open connection answers quickly either way.
 */
export async function serverStates(
	db: Pick<LeaseDb, "dsn" | "adapter">,
	everyMs = 100,
	/** The time base of the reading (a row's {@link DbControl}, so both read on one clock); its own start otherwise. */
	clock?: Pick<DbControl, "since">,
): Promise<{ stop(): Promise<ServerReading> } & AsyncDisposable> {
	const sql = new SQL(db.dsn, { max: 1 });
	const postgres = db.adapter === "postgres";
	const query = postgres
		? "SELECT pid AS id, state AS command, COALESCE(wait_event_type || ':' || wait_event, '-') AS state, " +
			"LEFT(query, 90) AS q, (EXTRACT(EPOCH FROM clock_timestamp() - query_start) * 1000)::bigint AS ms, " +
			"(EXTRACT(EPOCH FROM clock_timestamp() - backend_start) * 1000)::bigint AS age FROM pg_stat_activity " +
			"WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'"
		: "SELECT ID AS id, COMMAND AS command, COALESCE(STATE, '-') AS state, LEFT(INFO, 90) AS q, TIME * 1000 AS ms, " +
			"NULL AS age FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND DB = DATABASE()";
	type Row = { id: unknown; command: unknown; state: unknown; q: unknown; ms: unknown; age: unknown };
	const known = new Set<number>();
	for (const row of (await sql.unsafe(query)) as Row[]) known.add(Number(row.id));
	const startedAt = performance.now();
	const seen = new Map<string, ServerState & { n: number }>();
	const opened: Array<[number, number]> = [];
	let samples = 0;
	let sampleMaxMs = 0;
	let out: Promise<unknown> | undefined;
	const timer = setInterval(() => {
		if (out) return;
		const sentAt = performance.now();
		out = Promise.resolve(sql.unsafe(query))
			.then(
				rows => {
					const now = performance.now();
					const at = now;
					samples++;
					sampleMaxMs = Math.max(sampleMaxMs, tenth(now - sentAt));
					for (const row of rows as Row[]) {
						const id = Number(row.id);
						if (!known.has(id)) {
							known.add(id);
							const age = row.age === null || row.age === undefined ? undefined : Number(row.age);
							if (opened.length < 200) opened.push([age === undefined ? at : sentAt - age, id]);
						}
						const command = String(row.command ?? "");
						// PostgreSQL: a statement running, or a transaction open between statements (a locker holding
						// its lock; its COMMIT not arrived yet). MySQL: a statement running.
						if (postgres ? command !== "active" && !command.startsWith("idle in transaction") : command !== "Query")
							continue;
						const wait = String(row.state);
						const entry = { id, state: postgres && command !== "active" ? `${command}/${wait}` : wait, q: String(row.q ?? "") };
						const key = `${entry.id}\u0000${entry.state}\u0000${entry.q}`;
						const had = seen.get(key);
						if (had) {
							had.last = at;
							had.ranMs = Number(row.ms);
							had.n++;
						} else if (seen.size < 2000) {
							seen.set(key, { ...entry, first: at, last: at, ranMs: Number(row.ms), n: 1 });
						}
					}
				},
				() => undefined,
			)
			.finally(() => {
				out = undefined;
			});
	}, everyMs);
	timer.unref();
	let result: Promise<ServerReading> | undefined;
	const stop = (): Promise<ServerReading> => {
		result ??= (async () => {
			clearInterval(timer);
			await Promise.race([out, Bun.sleep(2000)]);
			await sql.close({ timeout: 0 });
			// Every time was kept as `performance.now()`; read on the clock's base now that it has started.
			const rel = (abs: number): number => tenth(clock ? clock.since(abs) : abs - startedAt);
			const states = [...seen.values()]
				.filter(entry => entry.n >= 2)
				.sort((a, b) => b.last - b.first - (a.last - a.first))
				.slice(0, 80)
				.map(({ n: _n, ...entry }) => ({ ...entry, first: rel(entry.first), last: rel(entry.last) }));
			return { states, opened: opened.map(([abs, id]): [number, number] => [rel(abs), id]), samples, sampleMaxMs };
		})();
		return result;
	};
	return { stop, [Symbol.asyncDispose]: async () => void (await stop()) };
}

/**
 * The MySQL twin of {@link serverStates}, for a whole test file: what a slow MySQL statement waits on.
 *
 * {@link installMysqlStallSampler} registers the file's root hooks. From `beforeAll` to `afterAll`, every `everyMs`
 * (one query out at a time), on a connection of its own to each MySQL 8 server the run has (`OMP_TEST_SQL_MYSQL_URL`,
 * and `OMP_TEST_SQL_MYSQL_ROT_URL`), it reads in one round trip:
 * - `p`: `information_schema.PROCESSLIST`, every connection but its own that is not idle (`Sleep`): id, command,
 *   state, statement, `TIME`;
 * - `t`: `information_schema.INNODB_TRX`, each transaction open 100 ms or more, or waiting for a lock;
 * - `m`: `performance_schema.metadata_locks`, each PENDING lock with the connections granted a lock on the same
 *   object (its holders);
 * - `w`: `performance_schema.data_lock_waits`, each InnoDB row or gap lock wait with its blocking connection.
 * A part the login cannot read is left out, and the start line says which. A server without the performance schema
 * (the test Job's sidecars run with `performance_schema=OFF`) has no `m` or `w` rows: there each wait is inferred, with
 * its state prefixed `inferred:`, from a `Waiting for ... lock` state in PROCESSLIST (m) or `LOCK WAIT` in INNODB_TRX
 * (w), and its holders are candidates, not certainties: every other connection with an open transaction (for w, one
 * that has locked rows), oldest first, at most 6. INNODB_TRX is read at most every {@link MYSQL_TRX_EVERY_MS}: InnoDB
 * refreshes that table's cache only after 100 ms without a read, so a 25 ms reader would see its first reading forever.
 * Each test (the window from the file's
 * `beforeEach` to its `afterEach`) prints one JSON line, `{"mysqlTest": n, ...}`, n counting the tests that ran in
 * this file in order (as bun prints their `(pass)`/`(fail)` lines; skipped ones excluded): its time on this sampler's
 * clock and the wall clock, the samples' own round trips (a slow server), this process's timer lateness (a slow
 * client), what ran and waited, the connections that held a wait (`pre`: opened before this file's sampler started,
 * so by an earlier file or the harness), and a few server counters' change over the test.
 */
export interface MysqlStallSampler {
	/** The open test's readings so far, as its line would print them (the fire file reads it). */
	current(): MysqlTestRecord | undefined;
}

/** One statement, transaction or wait, over its sightings in a test. Times: ms on the sampler's clock. */
interface MysqlSeen {
	srv: string;
	kind: "p" | "t" | "m" | "w";
	/** The statement's or transaction's connection; a wait's waiter. */
	id: number;
	/** A wait's holder (m: each connection granted a lock on the object; w: the blocking connection). */
	holder?: number;
	/** p: command/state; t: trx_state/operation; m: wanted>held/duration; w: wanted>held. */
	state: string;
	/** p, t: the statement; m: the object; w: the index's table. */
	q: string;
	first: number;
	last: number;
	/** p: the server's TIME in s; t: the transaction's age in ms, at the last sighting. */
	age: number;
	n: number;
}

/** A connection named as a holder: what the server said of it when first named. */
interface MysqlHolder {
	srv: string;
	id: number;
	/** Opened before this file's sampler connected (its id is lower): an earlier file's, or the harness's. */
	pre: boolean;
	user?: string;
	host?: string;
	db?: string;
	cmd?: string;
	time?: number;
	state?: string;
	q?: string;
	attrs?: Record<string, string>;
	at: number;
}

export interface MysqlTestRecord {
	mysqlTest: number;
	/** Start on the sampler's clock, and its length, in ms; the wall clock at its start. */
	startMs: number;
	ms: number;
	wall: string;
	/** Per server: samples taken, the slowest and median sample round trip in ms. */
	samples: Record<string, { n: number; maxMs: number; p50Ms: number }>;
	/** This process's sampler timer: the latest tick, in ms past its due time. */
	loopMaxMs: number;
	/** Samples of the main server that saw another connection's statement running, of all samples. */
	activeShare: number;
	seen: Array<Omit<MysqlSeen, "n"> & { n: number }>;
	holders: MysqlHolder[];
	/** Counter changes over the test (main server), and gauges at its end. */
	status?: Record<string, number>;
}

/** The sampler's tick. */
const MYSQL_SAMPLE_MS = 25;
/** The least time between two INNODB_TRX reads, from the end of one: InnoDB refreshes that table's cache only once it
 * has had no read for 100 ms. */
const MYSQL_TRX_EVERY_MS = 150;
/** Candidate holders named for one inferred wait. */
const MYSQL_CANDIDATES = 6;
/** A test at least this long, or with a wait, prints everything; a shorter one prints its counts. */
const MYSQL_DETAIL_MS = 800;
/** Global status read at each test's start and end. */
const MYSQL_STATUS = [
	"Threads_connected",
	"Threads_running",
	"Connections",
	"Questions",
	"Innodb_data_fsyncs",
	"Innodb_os_log_fsyncs",
	"Innodb_data_written",
	"Innodb_os_log_written",
	"Innodb_log_waits",
	"Innodb_buffer_pool_wait_free",
	"Innodb_buffer_pool_pages_dirty",
	"Innodb_buffer_pool_pages_flushed",
	"Innodb_row_lock_waits",
	"Innodb_row_lock_time",
	"Opened_tables",
	"Table_open_cache_overflows",
];
/** Gauges: their end value, not a change. */
const MYSQL_GAUGES: Record<string, true> = {
	Threads_connected: true,
	Threads_running: true,
	Innodb_buffer_pool_pages_dirty: true,
	trx_rseg_history_len: true,
	Uptime: true,
};

const MYSQL_PARTS: Record<"p" | "t" | "m" | "w", string> = {
	p:
		"SELECT 'p' AS k, CAST(ID AS SIGNED) AS a, CAST(NULL AS SIGNED) AS b, " +
		"CAST(CONCAT(COMMAND, '/', IFNULL(STATE, '-')) AS CHAR(200)) AS c, CAST(LEFT(INFO, 120) AS CHAR(200)) AS d, " +
		"CAST(TIME AS SIGNED) AS f FROM information_schema.PROCESSLIST " +
		"WHERE ID <> CONNECTION_ID() AND COMMAND NOT IN ('Sleep', 'Daemon', 'Binlog Dump')",
	t:
		"SELECT 't' AS k, CAST(trx_mysql_thread_id AS SIGNED) AS a, CAST(NULL AS SIGNED) AS b, " +
		"CAST(CONCAT(trx_state, '/', IFNULL(trx_operation_state, '-'), '/rows_locked=', trx_rows_locked) AS CHAR(200)) AS c, " +
		"CAST(LEFT(trx_query, 120) AS CHAR(200)) AS d, CAST(TIMESTAMPDIFF(MICROSECOND, trx_started, NOW(6)) DIV 1000 AS SIGNED) AS f " +
		"FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id <> CONNECTION_ID() " +
		"AND (trx_state = 'LOCK WAIT' OR TIMESTAMPDIFF(MICROSECOND, trx_started, NOW(6)) >= 100000)",
	m:
		"SELECT 'm' AS k, CAST(wt.PROCESSLIST_ID AS SIGNED) AS a, CAST(gt.PROCESSLIST_ID AS SIGNED) AS b, " +
		"CAST(CONCAT(w.LOCK_TYPE, '>', IFNULL(g.LOCK_TYPE, '-'), '/', IFNULL(g.LOCK_DURATION, '-')) AS CHAR(200)) AS c, " +
		"CAST(CONCAT(w.OBJECT_TYPE, ':', IFNULL(w.OBJECT_SCHEMA, ''), '.', IFNULL(w.OBJECT_NAME, '')) AS CHAR(200)) AS d, " +
		"CAST(NULL AS SIGNED) AS f FROM performance_schema.metadata_locks w " +
		"JOIN performance_schema.threads wt ON wt.THREAD_ID = w.OWNER_THREAD_ID " +
		"LEFT JOIN performance_schema.metadata_locks g ON g.OBJECT_TYPE = w.OBJECT_TYPE " +
		"AND g.OBJECT_SCHEMA <=> w.OBJECT_SCHEMA AND g.OBJECT_NAME <=> w.OBJECT_NAME " +
		"AND g.LOCK_STATUS = 'GRANTED' AND g.OWNER_THREAD_ID <> w.OWNER_THREAD_ID " +
		"LEFT JOIN performance_schema.threads gt ON gt.THREAD_ID = g.OWNER_THREAD_ID " +
		"WHERE w.LOCK_STATUS = 'PENDING'",
	w:
		"SELECT 'w' AS k, CAST(rt.PROCESSLIST_ID AS SIGNED) AS a, CAST(bt.PROCESSLIST_ID AS SIGNED) AS b, " +
		"CAST(CONCAT(IFNULL(r.LOCK_MODE, '?'), '>', IFNULL(b.LOCK_MODE, '?')) AS CHAR(200)) AS c, " +
		"CAST(CONCAT(IFNULL(r.OBJECT_SCHEMA, ''), '.', IFNULL(r.OBJECT_NAME, ''), ':', IFNULL(r.INDEX_NAME, '')) AS CHAR(200)) AS d, " +
		"CAST(NULL AS SIGNED) AS f FROM performance_schema.data_lock_waits x " +
		"JOIN performance_schema.threads rt ON rt.THREAD_ID = x.REQUESTING_THREAD_ID " +
		"JOIN performance_schema.threads bt ON bt.THREAD_ID = x.BLOCKING_THREAD_ID " +
		"LEFT JOIN performance_schema.data_locks r ON r.ENGINE_LOCK_ID = x.REQUESTING_ENGINE_LOCK_ID " +
		"LEFT JOIN performance_schema.data_locks b ON b.ENGINE_LOCK_ID = x.BLOCKING_ENGINE_LOCK_ID",
};

type MysqlRow = Record<string, unknown>;
const str = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const num = (value: unknown): number => (value === null || value === undefined ? Number.NaN : Number(value));

/** One server's sampling loop. */
class MysqlServerLoop {
	/** The sampling connection. */
	readonly #sql: SQL;
	/** The start-up reads, the status reads and the holder lookups, so none waits behind a sample. */
	readonly #aux: SQL;
	readonly srv: string;
	/** The sampling connection's id: every connection with a lower id was opened before this file's sampler. */
	ownId = 0;
	auxId = 0;
	/** The sample without INNODB_TRX, and with it (see {@link MYSQL_TRX_EVERY_MS}). */
	union = "";
	trxUnion = "";
	/** The performance schema is on: `m` and `w` rows are exact, not inferred. */
	psOn = false;
	readonly unreadable: Record<string, string> = {};
	/** The latest INNODB_TRX rows, and when that read came back. */
	#trx: MysqlRow[] = [];
	#trxAt = Number.NEGATIVE_INFINITY;
	#timer: Timer | undefined;
	#out: Promise<unknown> | undefined;
	#lastTick = 0;
	#lookups = new Set<number>();
	/** Sinks: the open test's bucket, set by the sampler. */
	onRows: (srv: string, at: number, rttMs: number, rows: MysqlRow[]) => void = () => undefined;
	onHolder: (holder: MysqlHolder) => void = () => undefined;
	onLate: (lateMs: number) => void = () => undefined;

	constructor(srv: string, url: string) {
		this.srv = srv;
		this.#sql = new SQL(url, { max: 1 });
		this.#aux = new SQL(url, { max: 1 });
	}

	async open(): Promise<Record<string, unknown>> {
		const [own] = (await this.#sql.unsafe("SELECT CONNECTION_ID() AS id, VERSION() AS v, DATABASE() AS db")) as MysqlRow[];
		this.ownId = num(own?.id);
		const sql = this.#aux;
		const [aux] = (await sql.unsafe("SELECT CONNECTION_ID() AS id")) as MysqlRow[];
		this.auxId = num(aux?.id);
		const [ps] = (await sql.unsafe("SELECT @@performance_schema AS ps")) as MysqlRow[];
		this.psOn = num(ps?.ps) === 1;
		const parts: string[] = [];
		let trxPart = "";
		for (const [name, whole] of Object.entries(MYSQL_PARTS)) {
			if (!this.psOn && (name === "m" || name === "w")) {
				this.unreadable[name] = "performance_schema is OFF: waits inferred from PROCESSLIST and INNODB_TRX";
				continue;
			}
			const part = whole.replace("ID <> CONNECTION_ID() AND COMMAND", `ID NOT IN (CONNECTION_ID(), ${this.auxId}) AND COMMAND`);
			try {
				await this.#sql.unsafe(part);
				if (name === "t") trxPart = part;
				else parts.push(part);
			} catch (err) {
				this.unreadable[name] = String(err).slice(0, 160);
			}
		}
		this.union = parts.join(" UNION ALL ");
		this.trxUnion = [...parts, trxPart].filter(part => part !== "").join(" UNION ALL ");
		const connections = (await sql.unsafe(
			"SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS cmd, TIME AS time, STATE AS state, " +
				`LEFT(INFO, 120) AS q FROM information_schema.PROCESSLIST WHERE ID NOT IN (CONNECTION_ID(), ${this.ownId}) ORDER BY ID`,
		)) as MysqlRow[];
		const trx = (await sql.unsafe(
			"SELECT trx_mysql_thread_id AS id, trx_state AS state, TIMESTAMPDIFF(MICROSECOND, trx_started, NOW(6)) DIV 1000 AS ageMs, " +
				"trx_rows_locked AS rowsLocked, trx_tables_locked AS tablesLocked, LEFT(trx_query, 120) AS q FROM information_schema.INNODB_TRX",
		)) as MysqlRow[];
		let granted: MysqlRow[] = [];
		try {
			granted = (await sql.unsafe(
				"SELECT t.PROCESSLIST_ID AS id, COUNT(*) AS locks, GROUP_CONCAT(DISTINCT CONCAT(l.OBJECT_TYPE, ':', IFNULL(l.OBJECT_NAME, '')) " +
					"ORDER BY l.OBJECT_NAME SEPARATOR ' ') AS objects FROM performance_schema.metadata_locks l " +
					"JOIN performance_schema.threads t ON t.THREAD_ID = l.OWNER_THREAD_ID " +
					`WHERE l.LOCK_STATUS = 'GRANTED' AND t.PROCESSLIST_ID NOT IN (CONNECTION_ID(), ${this.ownId}) AND l.OBJECT_TYPE <> 'GLOBAL' ` +
					"GROUP BY t.PROCESSLIST_ID",
			)) as MysqlRow[];
		} catch {
			granted = [];
		}
		const [tables] = (await sql.unsafe(
			"SELECT COUNT(*) AS ntables, COUNT(DISTINCT TABLE_SCHEMA) AS nschemas FROM information_schema.TABLES " +
				"WHERE TABLE_SCHEMA NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema')",
		)) as MysqlRow[];
		return {
			srv: this.srv,
			ownId: this.ownId,
			auxId: this.auxId,
			version: str(own?.v),
			db: str(own?.db),
			performanceSchema: this.psOn,
			unreadable: this.unreadable,
			status: await this.status(),
			tables: num(tables?.ntables),
			schemas: num(tables?.nschemas),
			connections: connections.map(row => ({
				id: num(row.id),
				user: str(row.user),
				host: str(row.host),
				db: str(row.db),
				cmd: str(row.cmd),
				time: num(row.time),
				state: str(row.state),
				q: str(row.q),
			})),
			trx: trx.map(row => ({ ...row, id: num(row.id), ageMs: num(row.ageMs) })),
			granted: granted.map(row => ({ id: num(row.id), locks: num(row.locks), objects: str(row.objects).slice(0, 300) })),
		};
	}

	async status(): Promise<Record<string, number>> {
		try {
			const names = MYSQL_STATUS.map(name => `'${name}'`).join(", ");
			const rows = (await this.#aux.unsafe(
				`SELECT VARIABLE_NAME AS n, VARIABLE_VALUE AS v FROM performance_schema.global_status WHERE VARIABLE_NAME IN (${names}) ` +
					"UNION ALL SELECT 'trx_rseg_history_len', `COUNT` FROM information_schema.INNODB_METRICS WHERE NAME = 'trx_rseg_history_len' " +
					"UNION ALL SELECT 'Uptime', VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Uptime'",
			)) as MysqlRow[];
			const out: Record<string, number> = {};
			for (const row of rows) out[str(row.n)] = num(row.v);
			return out;
		} catch {
			return {};
		}
	}

	start(everyMs: number): void {
		if (this.trxUnion === "") return;
		this.#lastTick = performance.now();
		this.#timer = setInterval(() => {
			const now = performance.now();
			this.onLate(Math.max(0, now - this.#lastTick - everyMs));
			this.#lastTick = now;
			if (this.#out) return;
			const withTrx = this.trxUnion !== this.union && now - this.#trxAt >= MYSQL_TRX_EVERY_MS;
			const query = withTrx ? this.trxUnion : this.union;
			if (query === "") return;
			const sentAt = now;
			this.#out = Promise.resolve(this.#sql.unsafe(query))
				.then(
					result => {
						const at = performance.now();
						let rows = result as MysqlRow[];
						if (withTrx) {
							this.#trxAt = at;
							this.#trx = rows.filter(row => str(row.k) === "t");
						}
						if (!this.psOn) rows = [...rows, ...this.#infer(rows, withTrx)];
						this.onRows(this.srv, at, at - sentAt, rows);
						for (const row of rows) {
							const kind = str(row.k);
							if (kind !== "m" && kind !== "w") continue;
							for (const id of [num(row.b)]) {
								if (Number.isFinite(id) && !this.#lookups.has(id) && this.#lookups.size < 60) {
									this.#lookups.add(id);
									void this.#lookup(id, at);
								}
							}
						}
					},
					() => undefined,
				)
				.finally(() => {
					this.#out = undefined;
				});
		}, everyMs);
		this.#timer.unref();
	}

	/**
	 * Without the performance schema: the waits this sample shows, each with its candidate holders (see the module
	 * comment). m: a `Waiting for ... lock` state in PROCESSLIST; w (only on a sample that read INNODB_TRX): `LOCK WAIT`.
	 */
	#infer(rows: MysqlRow[], fresh: boolean): MysqlRow[] {
		const locked = (row: MysqlRow): number => Number(/rows_locked=(\d+)/.exec(str(row.c))?.[1] ?? 0);
		const candidates = (waiter: number, needLocks: boolean): MysqlRow[] =>
			this.#trx
				.filter(row => num(row.a) !== waiter && !str(row.c).startsWith("LOCK WAIT") && (!needLocks || locked(row) > 0))
				.sort((a, b) => num(b.f) - num(a.f))
				.slice(0, MYSQL_CANDIDATES);
		const out: MysqlRow[] = [];
		const add = (kind: "m" | "w", waiter: number, state: string, q: string, holders: MysqlRow[]): void => {
			if (holders.length === 0) out.push({ k: kind, a: waiter, b: null, c: `inferred:${state}`, d: q, f: null });
			for (const holder of holders) out.push({ k: kind, a: waiter, b: num(holder.a), c: `inferred:${state}`, d: q, f: null });
		};
		for (const row of rows) {
			if (str(row.k) === "p" && /Waiting for .*lock/i.test(str(row.c))) {
				add("m", num(row.a), str(row.c), str(row.d), candidates(num(row.a), false));
			}
		}
		if (fresh) {
			for (const row of this.#trx) {
				if (str(row.c).startsWith("LOCK WAIT")) add("w", num(row.a), "LOCK WAIT", str(row.d), candidates(num(row.a), true));
			}
		}
		return out;
	}

	/** What the server says of a holder now, on the second connection (the first one samples). */
	async #lookup(id: number, at: number): Promise<void> {
		const holder: MysqlHolder = { srv: this.srv, id, pre: id < this.ownId, at };
		try {
			const [row] = (await this.#aux.unsafe(
				"SELECT USER AS user, HOST AS host, DB AS db, COMMAND AS cmd, TIME AS time, STATE AS state, LEFT(INFO, 120) AS q " +
					`FROM information_schema.PROCESSLIST WHERE ID = ${id}`,
			)) as MysqlRow[];
			if (row) {
				holder.user = str(row.user);
				holder.host = str(row.host);
				holder.db = str(row.db);
				holder.cmd = str(row.cmd);
				holder.time = num(row.time);
				holder.state = str(row.state);
				holder.q = str(row.q);
			}
			const attrs = (await this.#aux.unsafe(
				"SELECT ATTR_NAME AS n, ATTR_VALUE AS v FROM performance_schema.session_connect_attrs " +
					`WHERE PROCESSLIST_ID = ${id} AND ATTR_NAME IN ('_pid', 'program_name', '_client_name')`,
			)) as MysqlRow[];
			if (attrs.length > 0) holder.attrs = Object.fromEntries(attrs.map(attr => [str(attr.n), str(attr.v)]));
		} catch {
			// The holder's description is best effort; its id and `pre` stand.
		}
		this.onHolder(holder);
	}

	async stop(): Promise<void> {
		clearInterval(this.#timer);
		await Promise.race([this.#out, Bun.sleep(2000)]);
		await this.#sql.close({ timeout: 0 });
		await this.#aux.close({ timeout: 0 });
	}
}

/** `promise`'s value, or undefined after `ms`: a hook never waits long on a stalled server. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: Timer | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>(resolve => {
				timer = setTimeout(() => resolve(undefined), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** The open test's bucket. */
class MysqlBucket {
	readonly n: number;
	readonly startAbs = performance.now();
	readonly wall = new Date().toISOString();
	readonly seen = new Map<string, MysqlSeen>();
	readonly rtt = new Map<string, number[]>();
	readonly holders = new Map<string, MysqlHolder>();
	loopMaxMs = 0;
	active = 0;
	mainSamples = 0;
	statusAtStart: Record<string, number> | undefined;

	constructor(n: number) {
		this.n = n;
	}

	add(srv: string, at: number, rttMs: number, rows: MysqlRow[], mainSrv: string): void {
		let list = this.rtt.get(srv);
		if (!list) this.rtt.set(srv, (list = []));
		list.push(rttMs);
		let active = false;
		for (const row of rows) {
			const kind = str(row.k) as MysqlSeen["kind"];
			if (kind === "p") active = true;
			const id = num(row.a);
			const holder = Number.isFinite(num(row.b)) ? num(row.b) : undefined;
			const state = str(row.c);
			const q = str(row.d);
			const key = `${srv}\u0000${kind}\u0000${id}\u0000${holder ?? ""}\u0000${state}\u0000${q}`;
			const had = this.seen.get(key);
			if (had) {
				had.last = at;
				had.age = num(row.f);
				had.n++;
			} else if (this.seen.size < 3000) {
				this.seen.set(key, { srv, kind, id, holder, state, q, first: at, last: at, age: num(row.f), n: 1 });
			}
		}
		if (srv === mainSrv) {
			this.mainSamples++;
			if (active) this.active++;
		}
	}

	record(base: number, detail: boolean): MysqlTestRecord {
		const rel = (abs: number): number => tenth(abs - base);
		const samples: MysqlTestRecord["samples"] = {};
		for (const [srv, list] of this.rtt) {
			const sorted = [...list].sort((a, b) => a - b);
			samples[srv] = {
				n: list.length,
				maxMs: tenth(sorted.at(-1) ?? 0),
				p50Ms: tenth(sorted[Math.floor(sorted.length / 2)] ?? 0),
			};
		}
		const waits = [...this.seen.values()].filter(entry => entry.kind === "m" || entry.kind === "w");
		const long = [...this.seen.values()]
			.filter(entry => entry.kind === "p" || entry.kind === "t")
			.filter(entry => entry.n >= 2)
			.sort((a, b) => b.last - b.first - (a.last - a.first))
			.slice(0, detail ? 14 : 4);
		const seen = [...waits.sort((a, b) => b.last - b.first - (a.last - a.first)).slice(0, 30), ...long].map(
			entry => ({ ...entry, first: rel(entry.first), last: rel(entry.last) }),
		);
		return {
			mysqlTest: this.n,
			startMs: rel(this.startAbs),
			ms: tenth(performance.now() - this.startAbs),
			wall: this.wall,
			samples,
			loopMaxMs: tenth(this.loopMaxMs),
			activeShare: this.mainSamples === 0 ? 0 : Math.round((this.active / this.mainSamples) * 100) / 100,
			seen,
			holders: [...this.holders.values()].map(holder => ({ ...holder, at: rel(holder.at) })),
		};
	}
}

/** The servers to watch: the run's MySQL 8 URLs. */
function mysqlTargets(): Array<{ srv: string; url: string }> {
	const targets: Array<{ srv: string; url: string }> = [];
	if (process.env.OMP_TEST_SQL_MYSQL_URL) targets.push({ srv: "my", url: process.env.OMP_TEST_SQL_MYSQL_URL });
	if (process.env.OMP_TEST_SQL_MYSQL_ROT_URL) targets.push({ srv: "rot", url: process.env.OMP_TEST_SQL_MYSQL_ROT_URL });
	return targets;
}

/** See {@link MysqlStallSampler}. `tag` names the file in its lines. Call once, at the file's top level. */
export function installMysqlStallSampler(tag: string, everyMs = MYSQL_SAMPLE_MS): MysqlStallSampler {
	const targets = mysqlTargets();
	const loops: MysqlServerLoop[] = [];
	const mainSrv = targets[0]?.srv ?? "";
	let base = performance.now();
	let bucket: MysqlBucket | undefined;
	let tests = 0;
	let outside = 0;
	beforeAll(async () => {
		if (targets.length === 0) return;
		base = performance.now();
		const servers: Array<Record<string, unknown>> = [];
		for (const { srv, url } of targets) {
			const loop = new MysqlServerLoop(srv, url);
			try {
				const opened = await within(loop.open(), 3000);
				if (opened === undefined) throw new Error("no answer within 3000 ms");
				servers.push(opened);
			} catch (err) {
				servers.push({ srv, error: String(err).slice(0, 200) });
				await loop.stop();
				continue;
			}
			loop.onRows = (name, at, rttMs, rows) => {
				if (bucket) bucket.add(name, at, rttMs, rows, mainSrv);
				else if (rows.length > 0) outside++;
			};
			loop.onHolder = holder => {
				bucket?.holders.set(`${holder.srv}:${holder.id}`, holder);
			};
			loop.onLate = lateMs => {
				if (bucket) bucket.loopMaxMs = Math.max(bucket.loopMaxMs, lateMs);
			};
			loops.push(loop);
		}
		for (const loop of loops) loop.start(everyMs);
		console.log(
			JSON.stringify({ mysqlSampler: "start", tag, pid: process.pid, everyMs, wall: new Date().toISOString(), servers }),
		);
	});
	beforeEach(async () => {
		tests++;
		if (loops.length === 0) return;
		const opened = new MysqlBucket(tests);
		bucket = opened;
		opened.statusAtStart = await within(loops[0]!.status(), 300);
	});
	afterEach(async () => {
		const closed = bucket;
		bucket = undefined;
		if (!closed) {
			console.log(JSON.stringify({ mysqlTest: tests, tag, none: true }));
			return;
		}
		const record = closed.record(base, true);
		const waited = record.seen.some(entry => entry.kind === "m" || entry.kind === "w");
		const detail = record.ms >= MYSQL_DETAIL_MS || waited;
		const out = closed.record(base, detail);
		if (detail && loops[0]) {
			const end = (await within(loops[0].status(), 300)) ?? {};
			const status: Record<string, number> = {};
			for (const [name, value] of Object.entries(end)) {
				status[name] = MYSQL_GAUGES[name] ? value : value - (closed.statusAtStart?.[name] ?? Number.NaN);
			}
			out.status = status;
		}
		if (!detail) {
			out.seen = out.seen.slice(0, 2);
			out.holders = [];
		}
		console.log(JSON.stringify({ ...out, tag }));
	});
	afterAll(async () => {
		const end: Array<Record<string, unknown>> = [];
		for (const loop of loops) end.push({ srv: loop.srv, status: await within(loop.status(), 1000) });
		for (const loop of loops) await loop.stop();
		if (targets.length > 0) {
			console.log(JSON.stringify({ mysqlSampler: "stop", tag, tests, outsideSamples: outside, servers: end }));
		}
	});
	return {
		current: () => bucket?.record(base, true),
	};
}
