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
 * - `say-drains`: a drain that waits says so after 200 ms instead of 5 s, and each such line of the thread's log is
 *   sent to the host (`{ type: "test-storage-thread-drain-said", details }`).
 * - `store-says-drains`: the store declares that it says the waits of its drains and scans itself
 *   (`saysOwnWaits`), and does: while a drain of it runs, it sends a line every 200 ms
 *   (`{ type: "test-storage-thread-drain-said", details: { sayer: "store", ... } }`). Arm it after `hold-drain`, so
 *   the held drain is one the store says.
 * - `refuse-drain`: the next drain of a path ends with a refusal the store recorded under another path
 *   ({@link FAR_REFUSED_PATH}, read through `refusalPath`), which `refusedWrites` then lists.
 * - `refuse-drain-frozen`: the same with a frozen error, which takes no field on its way across the port.
 * - `refuse-exit-drain`: the next drain of the whole store (the exit coordinator's) ends with such a refusal; with
 *   `say-drains` armed, each line the thread logs for a failure that drain took goes to the host
 *   (`{ type: "test-storage-thread-exit-said", details }`).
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
	| "store-says-drains"
	| "refuse-drain"
	| "refuse-drain-frozen"
	| "refuse-exit-drain";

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

/** The line a waiting drain logs (`setDrainWaitSaysAfterMs` in the thread entry). */
const DRAIN_SAID = "Session storage thread: a drain is still waiting for the session store";

/** The line the exit coordinator's drain logs for each write failure it took (`sayExitDrainFailures`). */
const EXIT_FAILURE_SAID = "Session storage thread: the exit drain took a write failure";

/** Waiting drains say so after 200 ms, and the host gets each such line, and each exit drain failure line. */
function armDrainSaying(): void {
	(threadEntry as { setDrainWaitSaysAfterMs?: (ms: number | undefined) => void }).setDrainWaitSaysAfterMs?.(200);
	const warn = logger.warn.bind(logger);
	spyOn(logger, "warn").mockImplementation((message: string, details?: Record<string, unknown>) => {
		if (message === DRAIN_SAID) parentPort?.postMessage({ type: "test-storage-thread-drain-said", details });
		if (message === EXIT_FAILURE_SAID) parentPort?.postMessage({ type: "test-storage-thread-exit-said", details });
		return warn(message, details);
	});
}

/** A store that says its own drain waits: it declares so, and says each drain of it every 200 ms while it runs. */
function armStoreSaying(): void {
	Object.defineProperty(SqlSessionStorage.prototype, "saysOwnWaits", {
		value: { drain: true, drainSessions: true },
		configurable: true,
		writable: true,
	});
	const drain = SqlSessionStorage.prototype.drain;
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		const started = Date.now();
		const timer = setInterval(() => {
			parentPort?.postMessage({
				type: "test-storage-thread-drain-said",
				details: {
					sayer: "store",
					wait: `the drain of ${path ?? "the whole store"}`,
					waitedMs: Date.now() - started,
				},
			});
		}, 200);
		try {
			return await drain.call(this, path);
		} finally {
			clearInterval(timer);
		}
	};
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

// The entry reads its own messages with `port.on("message", ...)`; a second listener there gets them too.
parentPort?.on("message", (message: unknown) => {
	const data = message as Partial<StorageThreadFaultMessage> | null;
	if (!data || typeof data !== "object" || data.type !== "test-storage-thread-fault") return;
	const fault = data.fault;
	if (fault === "adoption") armAdoptionFault();
	else if (fault === "hold-drain") armDrainHold();
	else if (fault === "release-drain") drainGate?.resolve();
	else if (fault === "say-drains") armDrainSaying();
	else if (fault === "store-says-drains") armStoreSaying();
	else if (fault === "refuse-drain" || fault === "refuse-drain-frozen")
		armDrainRefusal(fault === "refuse-drain-frozen");
	else if (fault === "refuse-exit-drain") armDrainRefusal(false, true);
	else {
		const reason = new Error(`fixture fault: ${fault}`);
		void Promise.reject(fault === "rejection-expected" ? postmortem.markExpectedCleanupError(reason) : reason);
	}
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault });
});
