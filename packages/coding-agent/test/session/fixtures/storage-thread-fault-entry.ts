/**
 * The session storage thread with a fault the real thread cannot be asked for, for the rows that need one.
 *
 * This IS the thread entry: it imports it, so the thread serves exactly as in production. The fault is a patch of a
 * module of that entry's own graph, or a rejection scheduled in the thread. Each is armed by a message the row sends
 * (`{ type: "test-storage-thread-fault", fault }`), which the entry ignores, and acknowledged once armed
 * (`{ type: "test-storage-thread-fault-armed", fault }`), so nothing is injected until the row asks for it and the row
 * knows it is in place before its next step:
 * - `adoption`: the next adoption throws where `adopt` does not catch it (`spool.pendingCount` is read outside its
 *   `try`), so the row sees what a takeover does with an adoption that fails.
 * - `hold-drain`: the next drain of the whole store (`drain()` with no path: the exit coordinator's) waits until
 *   `release-drain`, and says when it starts waiting (`{ type: "test-storage-thread-drain-held" }`).
 * - `release-drain`: the held drain goes on.
 * - `rejection-expected`: a rejected promise nobody handles, marked as an expected cleanup error.
 * - `rejection-plain`: a rejected promise nobody handles, unmarked. The thread must end on this one.
 * - `say-drains`: a wait on the store that this thread times is said after 200 ms instead of 5 s
 *   (`setSessionWaitSaysAfterMs`), as is a drain on a tree whose thread says its own drains
 *   (`setDrainWaitSaysAfterMs`), and each such line of the thread's log is sent to the host
 *   (`{ type: "test-storage-thread-drain-said", details }`). A wait a client timed says nothing here.
 * - `store-times-drains`: the store times each of its drains itself (`timeSessionStoreWait`, as a store whose drain
 *   is a wait of its own does), as "the store's own drain of <path or the whole store>". Arm it after `hold-drain`,
 *   so the held drain is one the store times.
 * - `block-thread`: just after the acknowledgement, this thread's event loop blocks for 1.5 s (`Atomics.wait`), so
 *   a client's synchronous call waits that long for its reply.
 * - `forward-lines`: each line this thread logs about itself or a wait (info, warn or error; "Session storage
 *   thread: ..." and "Still waiting for the session store") is sent to the host
 *   (`{ type: "test-storage-thread-line", level, message, details }`).
 * - `refuse-drain`: the next drain of a path ends with a refusal the store recorded under another path
 *   ({@link FAR_REFUSED_PATH}, read through `refusalPath`), which `refusedWrites` then lists.
 * - `refuse-drain-frozen`: the same with a frozen error, which takes no field on its way across the port.
 * - `refuse-exit-drain`: the next drain of the whole store (the exit coordinator's) ends with such a refusal; with
 *   `say-drains` armed, each line the thread logs for a failure that drain took goes to the host
 *   (`{ type: "test-storage-thread-exit-said", details }`).
 * - `store-tail-during`: the next drain of the whole store starts a wait the store times itself
 *   ({@link TAIL_DURING}) inside the drain, and returns while that wait still runs; the wait lasts until
 *   `release-tail`. So a client's call starts a store wait that outlives it.
 * - `store-tail-after`: the same wait ({@link TAIL_AFTER}), started 150 ms after the drain returned, from a timer
 *   the drain set: work the call queued, which starts after the call settled.
 * - `release-tail`: the wait of `store-tail-during` or `store-tail-after` ends.
 * - `hold-scan`: the next session scan (`drainSessions`) waits until `release-scan`, and says when it starts
 *   waiting (`{ type: "test-storage-thread-scan-held" }`). A store that has no session scan (none in this member)
 *   gets one that drains each path its `files` names, in order, and returns them; a client of it must list
 *   `drainSessions` in its capabilities to call it.
 * - `release-scan`: the held scan goes on.
 * - `hold-refuse-path-drain`: the store records a write refusal on {@link HELD_REFUSED_PATH} (`refusedWrites`
 *   lists it, `refusalPath` names its path), and the next drain of that path waits until `release-drain`, says
 *   when it starts waiting (as `hold-drain`), then takes the refusal out of the record and rejects with it, as a
 *   drain of the store takes the refusals of its path.
 * - `refuse-one-unlink`: the next drop of a session (`unlink`) is refused by the store, which leaves the session.
 *
 * At load, before the store opens, the store is given a `refusedWrites` if it has none (answering what the
 * `refuse-drain` faults set, else nothing), so the opened store's capabilities list it and a client mirrors it.
 */
import { parentPort } from "node:worker_threads";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
// The thread entry itself, which serves as in production. A namespace import: on a tree without the setter (the
// red of the row that uses `say-drains`) the entry still loads, and no drain says anything.
import * as threadEntry from "@oh-my-pi/pi-coding-agent/session/storage-thread-entry";
import { ClientSpool } from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { spyOn } from "bun:test";

/** The faults this entry can inject, named by the row that asks for one. */
export type StorageThreadFault =
	| "adoption"
	| "hold-drain"
	| "release-drain"
	| "rejection-expected"
	| "rejection-plain"
	| "say-drains"
	| "store-times-drains"
	| "block-thread"
	| "forward-lines"
	| "refuse-drain"
	| "refuse-drain-frozen"
	| "refuse-exit-drain"
	| "store-tail-during"
	| "store-tail-after"
	| "release-tail"
	| "hold-scan"
	| "release-scan"
	| "hold-refuse-path-drain"
	| "refuse-one-unlink";

/** The message a row sends to arm a fault. */
export interface StorageThreadFaultMessage {
	readonly type: "test-storage-thread-fault";
	readonly fault: StorageThreadFault;
}

/** The next adoption throws, once: `adopt` reads the pending count outside its `try`. */
function armAdoptionFault(): void {
	const pendingCount = ClientSpool.prototype.pendingCount;
	let thrown = false;
	ClientSpool.prototype.pendingCount = function (this: ClientSpool, path: string): number {
		if (!thrown) {
			thrown = true;
			ClientSpool.prototype.pendingCount = pendingCount;
			throw new Error(`fixture fault: the adoption of ${path} failed`);
		}
		return pendingCount.call(this, path);
	};
}

/** Opened by `release-drain`. */
let drainGate: PromiseWithResolvers<void> | undefined;

/** The next drain of the whole store waits for `release-drain`; a session's own drain (with a path) never does. */
function armDrainHold(): void {
	const drain = SqlSessionStorage.prototype.drain;
	const gate = Promise.withResolvers<void>();
	drainGate = gate;
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) {
			SqlSessionStorage.prototype.drain = drain;
			parentPort?.postMessage({ type: "test-storage-thread-drain-held" });
			await gate.promise;
		}
		return drain.call(this, path);
	};
}

/** The line a waiting drain logs on a tree whose thread says its own drains (`setDrainWaitSaysAfterMs`). */
const DRAIN_SAID = "Session storage thread: a drain is still waiting for the session store";

/** The line every timed wait on the store logs (`timeSessionStoreWait` in `session/session-store-wait.ts`). */
const WAIT_SAID = "Still waiting for the session store";

/** The line the exit coordinator's drain logs for each write failure it took (`sayExitDrainFailures`). */
const EXIT_FAILURE_SAID = "Session storage thread: the exit drain took a write failure";
/** The line the exit logs for each write failure a closed client's call took (`sayUnreceivedFailures`). */
const EXIT_UNRECEIVED_SAID = "Session storage thread: the exit found a write failure a closed client's call took";

/** The registry of waits, where this tree has one (a tree without it is the red of the rows that need it). */
type WaitRegistry = typeof import("@oh-my-pi/pi-coding-agent/session/session-store-wait");
const registry: Promise<WaitRegistry | undefined> =
	import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined);

/** What the log tap sends to the host. */
const tap = { drains: false, lines: false };
let tapped = false;

/** Send `message` to the host, or what of it can cross: a detail no port carries is sent as its text. */
function post(message: Record<string, unknown>): void {
	try {
		parentPort?.postMessage(message);
	} catch {
		const text = JSON.stringify(message, (_key, value) => (typeof value === "function" ? String(value) : value));
		parentPort?.postMessage(JSON.parse(text));
	}
}

/** Wrap the logger's info, warn and error once; what each line sends to the host is read from {@link tap}. */
function tapLog(): void {
	if (tapped) return;
	tapped = true;
	// `spyOn`, as the round-8 fixture tapped `warn`.
	for (const level of ["info", "warn", "error"] as const) {
		const write = logger[level].bind(logger) as (message: string, details?: Record<string, unknown>) => void;
		spyOn(logger, level).mockImplementation((message: string, details?: Record<string, unknown>) => {
			if (tap.drains && (message === DRAIN_SAID || message === WAIT_SAID)) {
				post({ type: "test-storage-thread-drain-said", details: { ...details, line: message } });
			}
			if (tap.drains && (message === EXIT_FAILURE_SAID || message === EXIT_UNRECEIVED_SAID)) {
				post({ type: "test-storage-thread-exit-said", details: { ...details, line: message } });
			}
			if (tap.lines && (message.startsWith("Session storage thread") || message === WAIT_SAID)) {
				post({ type: "test-storage-thread-line", level, message, details });
			}
			return write(message, details);
		});
	}
}

/** Waits this thread times say so after 200 ms, and the host gets each such line, and each exit drain failure line. */
async function armDrainSaying(): Promise<void> {
	(threadEntry as { setDrainWaitSaysAfterMs?: (ms: number | undefined) => void }).setDrainWaitSaysAfterMs?.(200);
	(await registry)?.setSessionWaitSaysAfterMs(200);
	tap.drains = true;
	tapLog();
}

/** The store times each of its drains itself, as a store whose drain is a wait of its own does. */
async function armStoreTiming(): Promise<void> {
	const waits = await registry;
	if (!waits) return;
	const drain = SqlSessionStorage.prototype.drain;
	SqlSessionStorage.prototype.drain = function (this: SqlSessionStorage, path?: string): Promise<void> {
		const what = { wait: `the store's own drain of ${path ?? "the whole store"}`, path };
		return waits.timeSessionStoreWait(what, () => drain.call(this, path));
	};
}

/** This thread's event loop blocks for `ms`, from the next turn on (after the acknowledgement went out). */
function blockThread(ms: number): void {
	setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), 0);
}

/** The path the `refuse-drain` faults record their refusal under: no session a row writes. */
const FAR_REFUSED_PATH = "/far/refused-session.jsonl";

/** What the store's `refusedWrites` answers in this entry while a `refuse-drain` fault is armed. */
let refusedWrites: { path: string; error: Error }[] = [];

if (typeof Reflect.get(SqlSessionStorage.prototype, "refusedWrites") !== "function") {
	Object.defineProperty(SqlSessionStorage.prototype, "refusedWrites", {
		value: () => refusedWrites,
		configurable: true,
		writable: true,
	});
}

/**
 * The next drain of a path (or, with `wholeStore`, of the whole store) ends with a refusal the store recorded under
 * {@link FAR_REFUSED_PATH}.
 */
function armDrainRefusal(frozen: boolean, wholeStore = false): void {
	const drain = SqlSessionStorage.prototype.drain;
	const refusalPath = Reflect.get(SqlSessionStorage.prototype, "refusalPath") as
		| ((this: SqlSessionStorage, error: unknown) => string | undefined)
		| undefined;
	const error = new Error("fixture fault: the store refused a write of another session");
	if (frozen) Object.freeze(error);
	refusedWrites = [{ path: FAR_REFUSED_PATH, error }];
	Object.defineProperty(SqlSessionStorage.prototype, "refusedWrites", {
		value: () => refusedWrites,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(SqlSessionStorage.prototype, "refusalPath", {
		value(this: SqlSessionStorage, refused: unknown): string | undefined {
			return refused === error ? FAR_REFUSED_PATH : refusalPath?.call(this, refused);
		},
		configurable: true,
		writable: true,
	});
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		await drain.call(this, path);
		if ((path === undefined) !== wholeStore) return;
		SqlSessionStorage.prototype.drain = drain;
		throw error;
	};
}

/**
 * The waits `store-tail-during` and `store-tail-after` start, which outlive the drain that started them. A row names
 * them by these words: it must not import this module, which is a thread's entry.
 */
const TAIL_DURING = "the fixture store's tail started during the drain";
const TAIL_AFTER = "the fixture store's tail started after the drain";

/** Opened by `release-tail`. */
let tailGate: PromiseWithResolvers<void> | undefined;

/**
 * The next drain of the whole store starts a wait the store times itself that outlives the drain: inside the drain
 * (`after` false), or 150 ms after the drain returned, from a timer the drain set (`after` true). The wait lasts
 * until `release-tail`.
 */
async function armStoreTail(after: boolean): Promise<void> {
	const waits = await registry;
	if (!waits) return;
	const drain = SqlSessionStorage.prototype.drain;
	const gate = Promise.withResolvers<void>();
	tailGate = gate;
	SqlSessionStorage.prototype.drain = function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path !== undefined) return drain.call(this, path);
		SqlSessionStorage.prototype.drain = drain;
		const drained = drain.call(this, path);
		if (!after) void waits.timeSessionStoreWait({ wait: TAIL_DURING }, () => gate.promise);
		else
			void drained.then(
				() => {
					setTimeout(() => void waits.timeSessionStoreWait({ wait: TAIL_AFTER }, () => gate.promise), 150);
				},
				() => {},
			);
		return drained;
	};
}

/** A session scan's signature, as the thread's `drainSessions` calls it. */
type SessionScan = (
	this: SqlSessionStorage,
	files: () => readonly string[],
	options?: { boundMs?: number; giveUp?: () => boolean; skip?: (path: string) => boolean },
) => Promise<readonly string[]>;

/** The scan a store with none gets: drain each path `files` names, in order, and return them. */
const fixtureScan: SessionScan = async function (this: SqlSessionStorage, files) {
	const paths = [...files()];
	for (const path of paths) await this.drain(path);
	return paths;
};

/** Opened by `release-scan`. */
let scanGate: PromiseWithResolvers<void> | undefined;

/** The next session scan waits for `release-scan`; a store with no scan gets {@link fixtureScan} first. */
function armScanHold(): void {
	const proto = SqlSessionStorage.prototype;
	const scan = (Reflect.get(proto, "drainSessions") as SessionScan | undefined) ?? fixtureScan;
	const gate = Promise.withResolvers<void>();
	scanGate = gate;
	const held: SessionScan = async function (this: SqlSessionStorage, files, options) {
		Object.defineProperty(proto, "drainSessions", { value: scan, configurable: true, writable: true });
		parentPort?.postMessage({ type: "test-storage-thread-scan-held" });
		await gate.promise;
		return scan.call(this, files, options);
	};
	Object.defineProperty(proto, "drainSessions", { value: held, configurable: true, writable: true });
}

/** The path `hold-refuse-path-drain` records its refusal under; a row names it by these words. */
const HELD_REFUSED_PATH = "/wait-reach/refused/session.jsonl";
const HELD_REFUSAL = "fixture fault: the store refused a queued write of this session";

/** See `hold-refuse-path-drain` in the module doc. */
function armHeldPathRefusal(): void {
	const drain = SqlSessionStorage.prototype.drain;
	const refusalPath = Reflect.get(SqlSessionStorage.prototype, "refusalPath") as
		| ((this: SqlSessionStorage, error: unknown, drained?: string) => string | undefined)
		| undefined;
	const error = new Error(HELD_REFUSAL);
	const gate = Promise.withResolvers<void>();
	drainGate = gate;
	refusedWrites = [{ path: HELD_REFUSED_PATH, error }];
	Object.defineProperty(SqlSessionStorage.prototype, "refusedWrites", {
		value: () => refusedWrites,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(SqlSessionStorage.prototype, "refusalPath", {
		value(this: SqlSessionStorage, refused: unknown, drained?: string): string | undefined {
			return refused === error ? HELD_REFUSED_PATH : refusalPath?.call(this, refused, drained);
		},
		configurable: true,
		writable: true,
	});
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path !== HELD_REFUSED_PATH) return drain.call(this, path);
		SqlSessionStorage.prototype.drain = drain;
		parentPort?.postMessage({ type: "test-storage-thread-drain-held" });
		await gate.promise;
		refusedWrites = [];
		throw error;
	};
}

/** See `refuse-one-unlink` in the module doc. */
function armUnlinkRefusal(): void {
	const unlink = SqlSessionStorage.prototype.unlink;
	SqlSessionStorage.prototype.unlink = async function (this: SqlSessionStorage, path: string): Promise<void> {
		SqlSessionStorage.prototype.unlink = unlink;
		throw new Error(`fixture fault: the store refused to drop ${path}`);
	};
}

// The entry reads its own messages with `port.on("message", ...)`; a second listener there gets them too.
parentPort?.on("message", async (message: unknown) => {
	const data = message as Partial<StorageThreadFaultMessage> | null;
	if (!data || typeof data !== "object" || data.type !== "test-storage-thread-fault") return;
	const fault = data.fault;
	if (fault === "adoption") armAdoptionFault();
	else if (fault === "hold-drain") armDrainHold();
	else if (fault === "release-drain") drainGate?.resolve();
	else if (fault === "say-drains") await armDrainSaying();
	else if (fault === "store-times-drains") await armStoreTiming();
	else if (fault === "block-thread") blockThread(1_500);
	else if (fault === "forward-lines") {
		tap.lines = true;
		tapLog();
	} else if (fault === "refuse-drain" || fault === "refuse-drain-frozen")
		armDrainRefusal(fault === "refuse-drain-frozen");
	else if (fault === "refuse-exit-drain") armDrainRefusal(false, true);
	else if (fault === "store-tail-during" || fault === "store-tail-after")
		await armStoreTail(fault === "store-tail-after");
	else if (fault === "release-tail") tailGate?.resolve();
	else if (fault === "hold-scan") armScanHold();
	else if (fault === "release-scan") scanGate?.resolve();
	else if (fault === "hold-refuse-path-drain") armHeldPathRefusal();
	else if (fault === "refuse-one-unlink") armUnlinkRefusal();
	else {
		const reason = new Error(`fixture fault: ${fault}`);
		void Promise.reject(fault === "rejection-expected" ? postmortem.markExpectedCleanupError(reason) : reason);
	}
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault });
});
