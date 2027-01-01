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
