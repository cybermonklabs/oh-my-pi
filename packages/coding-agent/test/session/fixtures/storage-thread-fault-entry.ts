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
 * - `refuse-drain`: the next drain of a path ends with a refusal the store recorded under another path
 *   ({@link FAR_REFUSED_PATH}, read through `refusalPath`).
 * - `refuse-drain-frozen`: the same with a frozen error, which takes no field on its way across the port.
 * - `refuse-exit-drain`: the next drain of the whole store (the exit coordinator's) ends with such a refusal.
 * - `refuse-during-release`: the exit's release of the held claims records such a refusal as it ends, so only a drain
 *   of the whole store after the release can take it (the next whole-store drain wraps the store's release).
 * - `hold-writer-flush`: the flush of the next writer the store opens waits until `release-writer-flush`, and says when
 *   it starts waiting (`{ type: "test-storage-thread-writer-flush-held" }`).
 * - `release-writer-flush`: the held writer flush goes on.
 *
 * Not ported from E9: its faults for the drain-wait notices (`say-drains`, `store-says-drains`) and the store's
 * `refusedWrites` list; the join's thread has neither.
 */
import { parentPort } from "node:worker_threads";
import type { SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
// The thread entry itself, which serves as in production.
import "@oh-my-pi/pi-coding-agent/session/storage-thread-entry";
import { ClientSpool } from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";
import { postmortem } from "@oh-my-pi/pi-utils";

/** The faults this entry can inject, named by the row that asks for one. */
export type StorageThreadFault =
	| "adoption"
	| "hold-drain"
	| "release-drain"
	| "rejection-expected"
	| "rejection-plain"
	| "refuse-drain"
	| "refuse-drain-frozen"
	| "refuse-exit-drain"
	| "refuse-during-release"
	| "hold-writer-flush"
	| "release-writer-flush";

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

/** The path the `refuse-drain` faults record their refusal under: no session a row writes. */
const FAR_REFUSED_PATH = "/far/refused-session.jsonl";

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
 * The next drain of the whole store (the exit coordinator's first) wraps the store's release of its held claims: once
 * that release ends, the next drain of the whole store ends with the refusal of {@link armDrainRefusal}. A write still
 * on the wire at the first drain can be refused this way while the claims are released.
 */
function armRefusalDuringRelease(): void {
	const drain = SqlSessionStorage.prototype.drain;
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) {
			SqlSessionStorage.prototype.drain = drain;
			const release = this.releaseHeldClaims;
			if (release) {
				Object.defineProperty(this, "releaseHeldClaims", {
					value: async (): Promise<void> => {
						await release.call(this);
						armDrainRefusal(false, true);
					},
					configurable: true,
					writable: true,
				});
			}
		}
		return drain.call(this, path);
	};
}

/** Opened by `release-writer-flush`. */
let writerFlushGate: PromiseWithResolvers<void> | undefined;

/** The flush of the next writer the store opens waits for `release-writer-flush`, and says when it starts waiting. */
function armWriterFlushHold(): void {
	const openWriter = SqlSessionStorage.prototype.openWriter;
	const gate = Promise.withResolvers<void>();
	writerFlushGate = gate;
	SqlSessionStorage.prototype.openWriter = function (
		this: SqlSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		SqlSessionStorage.prototype.openWriter = openWriter;
		const writer = openWriter.call(this, path, options);
		const flush = writer.flush.bind(writer);
		writer.flush = async (): Promise<void> => {
			parentPort?.postMessage({ type: "test-storage-thread-writer-flush-held" });
			await gate.promise;
			return flush();
		};
		return writer;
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
	else if (fault === "refuse-drain" || fault === "refuse-drain-frozen")
		armDrainRefusal(fault === "refuse-drain-frozen");
	else if (fault === "refuse-exit-drain") armDrainRefusal(false, true);
	else if (fault === "refuse-during-release") armRefusalDuringRelease();
	else if (fault === "hold-writer-flush") armWriterFlushHold();
	else if (fault === "release-writer-flush") writerFlushGate?.resolve();
	else {
		const reason = new Error(`fixture fault: ${fault}`);
		void Promise.reject(fault === "rejection-expected" ? postmortem.markExpectedCleanupError(reason) : reason);
	}
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault });
});
