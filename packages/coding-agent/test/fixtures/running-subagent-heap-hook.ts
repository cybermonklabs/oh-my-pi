/**
 * Preload (`bun --preload`) for the omp CLI process of test/task/running-subagent-heap.test.ts. It serves, on
 * 127.0.0.1 and on a port it writes to `$OMP_TEST_HEAP_HOOK_DIR/port`, readings of the CLI process's own heap, so the
 * test reads the process it measures and never its own.
 *
 * It watches the two kinds of I/O the CLI's turns run through, and each reading reports them under `work`:
 * - `fetch`: each `fetch()` call, from the call until its response body is read to the end, fails or is cancelled,
 *   or nothing can read it any longer (the response, or the body stream read from it, was collected). Every model
 *   request goes through it.
 * - `sql`: each query of a `Bun.SQL` client (a tagged template, `unsafe()` or `file()`) from the first `then`,
 *   `catch` or `finally` on it until it settles; each reserved connection from `reserve()` until `release()` or
 *   `close()`; each `transaction()` or `begin()` until it settles. A PostgreSQL store opens through postgres.js
 *   instead (src/session/sql-postgres-client.ts): each `unsafe()` and `transaction()` of its client until it settles,
 *   and each reserved connection from `reserve()` until `release()` or `close()`. The session store reads and writes
 *   through one of them.
 * To watch them it replaces `globalThis.fetch`, `Bun.SQL` and the postgres.js store client's methods before the CLI
 * loads, gives each response its own `body` getter (a stream that reads the response's own body) and body readers,
 * and puts each SQL client and reserved connection behind a proxy. Every argument, byte, result and error passes
 * through unchanged.
 *
 * - `GET /heap`: waits until the process is settled ({@link settle}), then forces two collections and reads
 *   `heapStats()`; with that, the object counts by type, `RssAnon`, the subagents by registry status, the watched
 *   work, and whether and after how long it settled and what it waited on (`waitedOn`). With
 *   `OMP_TEST_HEAP_HOOK_SETTLE=0` (the control) it does not wait: it keeps the smallest `heapSize` of forced
 *   collections over {@link MIN_WINDOW_MS}, work in flight included.
 * - `GET /snapshot?file=<path>`: writes `Bun.generateHeapSnapshot()` (JSC format) to `file` after forced collections.
 */
import { type HeapStats, heapStats } from "bun:jsc";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { PostgresStoreClient } from "../../src/session/sql-postgres-client";

const dir = process.env.OMP_TEST_HEAP_HOOK_DIR;
if (!dir) throw new Error("running-subagent-heap-hook: OMP_TEST_HEAP_HOOK_DIR is not set");

/** Whether a reading waits for the process to settle first; `0` is the control that reads work in flight. */
const SETTLE = process.env.OMP_TEST_HEAP_HOOK_SETTLE !== "0";
/** The control's window of forced collections, keeping the smallest heap. */
const MIN_WINDOW_MS = 1_500;
/**
 * Polls in a row, {@link QUIET_POLL_MS} apart, at which no watched work is in flight and the live Promise and
 * Function counts agree.
 */
const QUIET_POLLS = 3;
/**
 * How far those counts may spread over the polls: the bash calls the subagents wait in poll their traces every
 * 80 ms, a few objects each; a turn, tool or write still in flight holds hundreds.
 */
const QUIET_SPREAD = 64;
const QUIET_POLL_MS = 250;
/**
 * Longest a reading waits to settle; a reading past it says it is not settled. `OMP_TEST_HEAP_HOOK_SETTLE_MAX_MS`
 * shortens it for a test that reads while it holds work open on purpose.
 */
const QUIET_MAX_MS = Number(process.env.OMP_TEST_HEAP_HOOK_SETTLE_MAX_MS ?? 60_000);
/** In-flight operations a reading names by label, per kind. */
const OPEN_LABELS = 8;

/** What a reading reports of one kind of watched work. */
interface WorkReport {
	/** Operations started since the process started. */
	started: number;
	inFlight: number;
	/** Labels of up to {@link OPEN_LABELS} operations in flight, oldest first. */
	open: string[];
}

/** The operations of one kind of watched work: how many started, and the ones in flight by label. */
class Work {
	started = 0;
	readonly #open = new Map<number, string>();
	#next = 0;

	/** Counts one operation in flight until the returned function runs; later runs of it do nothing. */
	begin(label: string): () => void {
		const id = ++this.#next;
		this.started++;
		this.#open.set(id, label);
		return () => {
			this.#open.delete(id);
		};
	}

	get inFlight(): number {
		return this.#open.size;
	}

	report(): WorkReport {
		return { started: this.started, inFlight: this.#open.size, open: [...this.#open.values()].slice(0, OPEN_LABELS) };
	}
}

const fetches = new Work();
const sqlWork = new Work();

/** What {@link settle} waits on, as a reading names it. */
const WAITED_ON = [
	"fetch: each fetch() until its response body is read to the end, fails or is cancelled, or nothing can read it",
	"sql: each Bun.SQL query until it settles, each reserved connection until release() or close(), each transaction until it settles",
	`heap counts: live Promise and Function counts within ${QUIET_SPREAD} over ${QUIET_POLLS} polls ${QUIET_POLL_MS} ms apart, each with no fetch and no SQL operation in flight`,
];

// fetch ---------------------------------------------------------------------------------------------------------

const originalFetch = globalThis.fetch;
const bodyDescriptor = Object.getOwnPropertyDescriptor(Response.prototype, "body");
if (!bodyDescriptor?.get) throw new Error("running-subagent-heap-hook: Response.prototype has no body getter to watch");
/** The getter a watched response's own `body` getter reads the body through. */
const responseBody = bodyDescriptor.get;
/** The methods that read a whole response body. */
const BODY_READERS = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"] as const;

/** A response's fetch, and whether anything started to read its body. */
interface BodyWatch {
	end: () => void;
	read: boolean;
}

/** Ends the fetch of a response collected before anything read its body. */
const unreadResponses = new FinalizationRegistry<BodyWatch>(watch => {
	if (!watch.read) watch.end();
});
/** Ends the fetch whose body stream was collected before it ended. */
const droppedBodies = new FinalizationRegistry<() => void>(end => end());

function fetchLabel(input: unknown, init: RequestInit | undefined): string {
	const request = input instanceof Request ? input : undefined;
	const url = request ? request.url : String(input);
	return `${init?.method ?? request?.method ?? "GET"} ${url.slice(0, 160)}`;
}

/** What {@link endingWith} reads its source through: the part the reader types of Bun and node:stream/web share. */
interface BodyReader {
	read(): Promise<{ done: true; value?: unknown } | { done: false; value: Uint8Array }>;
	cancel(reason?: unknown): Promise<void>;
}

/** `source`, read through a stream that ends `end` when it ends, fails or is cancelled. */
function endingWith(source: ReadableStream<Uint8Array>, end: () => void): ReadableStream<Uint8Array> {
	// Taken at the first read, so a body nobody reads stays unlocked.
	let reader: BodyReader | undefined;
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				reader ??= source.getReader();
				try {
					const chunk = await reader.read();
					if (chunk.done) {
						end();
						controller.close();
					} else {
						controller.enqueue(chunk.value);
					}
				} catch (error) {
					end();
					controller.error(error);
				}
			},
			cancel(reason) {
				end();
				return reader ? reader.cancel(reason) : source.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);
	droppedBodies.register(body, end);
	return body;
}

/** Keeps `response`'s fetch in flight until its body is read through, through `body` or a reader method. */
function watchBody(response: Response, end: () => void): void {
	const watch: BodyWatch = { end, read: false };
	unreadResponses.register(response, watch);
	let body: ReadableStream<Uint8Array> | null | undefined;
	Object.defineProperty(response, "body", {
		configurable: true,
		get() {
			if (body === undefined) {
				watch.read = true;
				const source = responseBody.call(response) as ReadableStream<Uint8Array> | null;
				body = source && endingWith(source, end);
				if (!source) end();
			}
			return body;
		},
	});
	for (const name of BODY_READERS) {
		const read = Response.prototype[name] as (this: Response) => Promise<unknown>;
		Object.defineProperty(response, name, {
			configurable: true,
			writable: true,
			value() {
				const result = read.call(response);
				if (!watch.read) {
					watch.read = true;
					result.then(end, end);
				}
				return result;
			},
		});
	}
}

function watchedFetch(...args: Parameters<typeof fetch>): Promise<Response> {
	const end = fetches.begin(fetchLabel(args[0], args[1]));
	let pending: Promise<Response>;
	try {
		pending = originalFetch(...args);
	} catch (error) {
		end();
		throw error;
	}
	return pending.then(
		response => {
			watchBody(response, end);
			return response;
		},
		error => {
			end();
			throw error;
		},
	);
}
// `fetch.preconnect` and any other property of Bun's fetch stay reachable.
globalThis.fetch = Object.assign(watchedFetch, originalFetch);

// Bun.SQL -------------------------------------------------------------------------------------------------------

type AnyFunction = (...args: unknown[]) => unknown;
/** Bun's own class: its constructor overloads take the connection in several shapes, which the wrapper passes on. */
const OriginalSQL = Bun.SQL as unknown as new (...args: unknown[]) => object;

function statementLabel(statement: unknown): string {
	const text = Array.isArray(statement) ? statement.join("?") : String(statement);
	return `query ${text.replace(/\s+/g, " ").trim().slice(0, 80)}`;
}

function isThenable(value: unknown): value is object {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof Reflect.get(value, "then") === "function"
	);
}

/** Counts `query` in flight from the first `then`, `catch` or `finally` on it (a query runs then) until it settles. */
function watchQuery(query: unknown, label: string): unknown {
	if (!isThenable(query)) return query;
	let end: (() => void) | undefined;
	for (const name of ["then", "catch", "finally"]) {
		const method: unknown = Reflect.get(query, name);
		if (typeof method !== "function") continue;
		Object.defineProperty(query, name, {
			configurable: true,
			writable: true,
			value(this: unknown, ...args: unknown[]) {
				if (!end) {
					end = sqlWork.begin(label);
					// The base `then` observes the settlement without starting the query a second time.
					Reflect.apply(Promise.prototype.then, query, [end, end]);
				}
				return Reflect.apply(method, this, args);
			},
		});
	}
	return query;
}

/** Counts `settling` in flight until it settles; returns it unchanged. */
function watchPromise(settling: unknown, label: string): unknown {
	if (!isThenable(settling)) return settling;
	const end = sqlWork.begin(label);
	Reflect.apply(Promise.prototype.then, settling, [end, end]);
	return settling;
}

/** Ends the reservation of a reserved connection collected before any `release()` or `close()` started. */
const droppedReservations = new FinalizationRegistry<() => void>(end => end());

/**
 * Counts a reserved connection in flight from `reserve()` until its `release()` or `close()` returns, or, when that
 * returns a promise (the PostgreSQL store's `close()` waits for the connection to end), until the promise settles.
 * Once teardown starts, only that decides: a caller that keeps only the close promise lets the connection's proxy be
 * collected while the close runs, so the teardown unregisters the proxy from {@link droppedReservations} first.
 */
function watchReservation(reserving: unknown): Promise<unknown> {
	const end = sqlWork.begin("reserved connection");
	return Promise.resolve(reserving).then(
		(reserved: unknown) => {
			if ((typeof reserved !== "object" && typeof reserved !== "function") || reserved === null) {
				end();
				return reserved;
			}
			/** Names this reservation's entry in {@link droppedReservations}, so its teardown can unregister it. */
			const token = {};
			const ending: Partial<Record<string | symbol, AnyFunction>> = {};
			for (const key of ["release", "close", Symbol.dispose, Symbol.asyncDispose]) {
				const method: unknown = Reflect.get(reserved, key);
				if (typeof method !== "function") continue;
				ending[key] = (...args) => {
					droppedReservations.unregister(token);
					let result: unknown;
					try {
						result = Reflect.apply(method, reserved, args);
					} catch (error) {
						end();
						throw error;
					}
					if (isThenable(result)) Promise.resolve(result).then(end, end);
					else end();
					return result;
				};
			}
			const watched = new Proxy(reserved, {
				get: (target, key) => ending[key] ?? Reflect.get(target, key),
			});
			droppedReservations.register(watched, end, token);
			return watched;
		},
		error => {
			end();
			throw error;
		},
	);
}
// test/task/running-subagent-heap-settle.test.ts (its `close` kind) drives reservations through this same watch.
Reflect.set(globalThis, Symbol.for("omp.test.runningSubagentHeapHook.watchReservation"), watchReservation);

/** `client` behind a proxy that watches its queries, reserved connections and transactions. */
function watchClient(client: object): object {
	const call = (key: string, args: unknown[]): unknown => {
		const method: unknown = Reflect.get(client, key);
		if (typeof method !== "function")
			throw new TypeError(`running-subagent-heap-hook: the SQL client has no ${key}()`);
		return Reflect.apply(method, client, args);
	};
	const wrappers: Partial<Record<string | symbol, AnyFunction>> = {
		unsafe: (...args) => watchQuery(call("unsafe", args), statementLabel(args[0])),
		file: (...args) => watchQuery(call("file", args), `file ${String(args[0])}`),
		reserve: (...args) => watchReservation(call("reserve", args)),
		transaction: (...args) => watchPromise(call("transaction", args), "transaction"),
		begin: (...args) => watchPromise(call("begin", args), "transaction"),
	};
	return new Proxy(client, {
		apply(target, thisArg, args) {
			const result: unknown = Reflect.apply(target as AnyFunction, thisArg, args);
			// A tagged template is a query; a call with values (`sql(rows)`) builds a helper that runs nothing.
			const template = Array.isArray(args[0]) && Object.hasOwn(args[0], "raw");
			return template ? watchQuery(result, statementLabel(args[0])) : result;
		},
		get(target, key) {
			const value: unknown = Reflect.get(target, key);
			return typeof value === "function" && wrappers[key] ? wrappers[key] : value;
		},
	});
}

function WatchedSQL(...args: unknown[]): object {
	return watchClient(new OriginalSQL(...args));
}
// `instanceof`, and the statics (`SQL.PostgresError`, ...), answer as they do for Bun's own class.
WatchedSQL.prototype = OriginalSQL.prototype;
Object.setPrototypeOf(WatchedSQL, OriginalSQL);
// `import { SQL } from "bun"` reads this property, so a module loaded after the preload gets the wrapper.
if (!Reflect.set(Bun, "SQL", WatchedSQL)) throw new Error("running-subagent-heap-hook: Bun.SQL cannot be replaced");

// postgres.js ---------------------------------------------------------------------------------------------------

// The CLI loads this same module, so its PostgreSQL store runs the watched methods.
const storeClient = PostgresStoreClient.prototype as unknown as Record<string, unknown>;
const storeWatchers: Record<string, (result: unknown, args: unknown[]) => unknown> = {
	unsafe: (result, args) => watchPromise(result, statementLabel(args[0])),
	transaction: result => watchPromise(result, "transaction"),
	reserve: result => watchReservation(result),
};
for (const [key, watch] of Object.entries(storeWatchers)) {
	const method = storeClient[key];
	if (typeof method !== "function")
		throw new TypeError(`running-subagent-heap-hook: the PostgreSQL store client has no ${key}()`);
	storeClient[key] = function (this: unknown, ...args: unknown[]): unknown {
		return watch(Reflect.apply(method, this, args), args);
	};
}

// Readings ------------------------------------------------------------------------------------------------------

/**
 * This process's anonymous resident memory (`RssAnon`), in bytes; null when /proc/self/status has none, or where the
 * file does not exist (macOS, Windows): the reading is a diagnostic, and no row asserts on it.
 */
function rssAnon(): number | null {
	let status: string;
	try {
		status = readFileSync("/proc/self/status", "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const match = /^RssAnon:\s+(\d+) kB$/m.exec(status);
	return match ? Number(match[1]) * 1024 : null;
}

/** Forced full collections, each from a fresh event-loop turn so settled promises and timers can let go first. */
async function collect(rounds = 4): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
}

interface Settle {
	settled: boolean;
	settleMs: number;
	/** What the wait waited on ({@link WAITED_ON}). */
	waitedOn: string[];
	/** How far the live Promise and Function counts spread over the last polls with no watched work in flight. */
	heapCounts: { polls: number; Promise: number | null; Function: number | null };
}

/**
 * Waits until the work the hook watches has ended and the heap has stopped moving: {@link QUIET_POLLS} polls in a
 * row, {@link QUIET_POLL_MS} apart, at which no fetch and no SQL operation is in flight ({@link fetches},
 * {@link sqlWork}) and whose live Promise and Function counts after forced collections lie within
 * {@link QUIET_SPREAD}. A poll with watched work in flight starts the count again. Returns whether it got there
 * within {@link QUIET_MAX_MS}, after how long, and what it waited on.
 *
 * It waits on nothing else. A promise chain that waits on something the hook does not watch (an IPC message, a
 * timer, a child process, another such promise) ends with no step the hook can see, and its live objects do not
 * tell it from a finished process that holds as many; the counts only catch such work while it moves them. Timers
 * are not watched: the bash calls the heap row's subagents wait in poll their traces on an interval, as a re-armed
 * timer would, and those calls, with their child processes, are in flight by design at every reading.
 */
async function settle(): Promise<Settle> {
	const start = Date.now();
	const polls: Array<[number, number]> = [];
	const spread = (index: 0 | 1): number =>
		Math.max(...polls.map(poll => poll[index])) - Math.min(...polls.map(poll => poll[index]));
	let settled = false;
	for (;;) {
		await collect();
		if (fetches.inFlight > 0 || sqlWork.inFlight > 0) {
			polls.length = 0;
		} else {
			const counts = heapStats().objectTypeCounts;
			polls.push([counts.Promise ?? 0, counts.Function ?? 0]);
			if (polls.length > QUIET_POLLS) polls.shift();
			settled = polls.length === QUIET_POLLS && spread(0) <= QUIET_SPREAD && spread(1) <= QUIET_SPREAD;
		}
		if (settled || Date.now() - start >= QUIET_MAX_MS) break;
		await Bun.sleep(QUIET_POLL_MS);
	}
	return {
		settled,
		settleMs: Date.now() - start,
		waitedOn: WAITED_ON,
		heapCounts:
			polls.length > 0
				? { polls: polls.length, Promise: spread(0), Function: spread(1) }
				: { polls: 0, Promise: null, Function: null },
	};
}

/** The control's reading: the smallest heap of forced collections over {@link MIN_WINDOW_MS}, without waiting. */
async function smallestInWindow(): Promise<HeapStats> {
	let best: HeapStats | undefined;
	const deadline = Date.now() + MIN_WINDOW_MS;
	for (;;) {
		await collect();
		const stats = heapStats();
		if (!best || stats.heapSize < best.heapSize) best = stats;
		if (Date.now() >= deadline) return best;
		await Bun.sleep(100);
	}
}

/**
 * The CLI's own registry module: the same file main.ts imports, so the same instance. Imported at the first reading,
 * not statically: a preload's static import would load it, and everything it imports, before the CLI's entry.
 */
async function subagentStatuses(): Promise<Record<string, number>> {
	const { AgentRegistry } = await import(path.join(import.meta.dir, "../../src/registry/agent-registry.ts"));
	const statuses: Record<string, number> = {};
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind !== "sub") continue;
		statuses[ref.status] = (statuses[ref.status] ?? 0) + 1;
	}
	return statuses;
}

async function reading(): Promise<Record<string, unknown>> {
	const statuses = await subagentStatuses();
	let stats: HeapStats;
	let settled: Settle | undefined;
	if (SETTLE) {
		settled = await settle();
		await collect(2);
		stats = heapStats();
	} else {
		stats = await smallestInWindow();
	}
	return {
		heapSize: stats.heapSize,
		heapCapacity: stats.heapCapacity,
		extraMemorySize: stats.extraMemorySize,
		objectCount: stats.objectCount,
		objectTypeCounts: stats.objectTypeCounts,
		protectedObjectTypeCounts: stats.protectedObjectTypeCounts,
		rss: process.memoryUsage().rss,
		rssAnon: rssAnon(),
		statuses,
		work: { fetch: fetches.report(), sql: sqlWork.report() },
		...settled,
	};
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 0,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/heap") return Response.json(await reading());
		if (url.pathname === "/snapshot") {
			const file = url.searchParams.get("file");
			if (!file) return new Response("no file", { status: 400 });
			await collect();
			await Bun.write(file, JSON.stringify(Bun.generateHeapSnapshot()));
			return Response.json({ file });
		}
		return new Response("not found", { status: 404 });
	},
});
await Bun.write(path.join(dir, "port"), String(server.port));
