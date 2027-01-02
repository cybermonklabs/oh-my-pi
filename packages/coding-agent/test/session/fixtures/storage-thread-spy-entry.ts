/**
 * The session storage thread with instruments, for `../storage-thread-members.test.ts`: how many bytes the store's
 * statements returned, which of its refreshes ran, and what its `isSessionOwnedElsewhere` was asked.
 *
 * This IS the thread entry: it imports it, so the thread serves exactly as in production, as
 * `./storage-thread-fault-entry.ts` does. Three patches are made when this module loads, before the host's
 * `session-storage-init` message opens the store:
 * - `SqlSessionStorage.create` opens the store over its SQL client behind `recordClient`
 *   (`../../helpers/longest-value`), which adds up the bytes of the values each statement returns, as release 3's
 *   own line-pass case does (`../restart-reads-once.test.ts`).
 * - The store's `refresh` with no scope (a read of every path) and its `refreshChanged` count their calls.
 * - The SQL store, which has no `isSessionOwnedElsewhere`, gets one: it records its arguments and answers `false`, as
 *   a store without the member lets every session go on. The thread's capabilities then name it, so a client offers
 *   it.
 * - The store's `drainQueued` counts its calls. `refuse-drain` and `refuse-drain-queued` make the next `drain` of a
 *   path, or the next `drainQueued`, end with a refusal the store records under two keys:
 *   `/far/spy-refused-session.jsonl`, then the drained path. Its `refusalPath` answers as the store's own does: the
 *   drained path for a caller that names it, else the first key.
 * The counts run between the commands `spy-start` and `spy-stop`, which the host sends with `fault()`. `spy-stop`
 * says them as `{ type: "test-storage-thread-held", what: "spy <JSON of StorageThreadSpyReport>" }`, before the
 * thread acknowledges the command, so the row reads them in `heldLog` once `fault("spy-stop")` resolves.
 */
import { parentPort } from "node:worker_threads";
import {
	SqlSessionStorage,
	type SqlSessionStorageOptions,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
// The thread entry itself, which serves as in production.
import "@oh-my-pi/pi-coding-agent/session/storage-thread-entry";
import { byteSize, Longest, recordClient } from "../../helpers/longest-value";

/** The commands this entry takes through the host's `fault()`. */
export type StorageThreadSpyCommand = "spy-start" | "spy-stop" | "refuse-drain" | "refuse-drain-queued";

/** What the instruments saw between `spy-start` and `spy-stop`. */
export interface StorageThreadSpyReport {
	/** Bytes of the values the store's statements returned. */
	fetched: number;
	/** Calls of the store's `refreshChanged`. */
	refreshChanged: number;
	/** Calls of the store's `refresh` with no scope. */
	refreshWhole: number;
	/** The arguments of each call of the store's `isSessionOwnedElsewhere`. */
	ownedElsewhere: unknown[][];
	/** Calls of the store's `drainQueued`. */
	drainQueued: number;
}

function emptyReport(): StorageThreadSpyReport {
	return { fetched: 0, refreshChanged: 0, refreshWhole: 0, ownedElsewhere: [], drainQueued: 0 };
}

let recording = false;
let report = emptyReport();

const create = SqlSessionStorage.create;
SqlSessionStorage.create = (options: SqlSessionStorageOptions): Promise<SqlSessionStorage> =>
	create.call(SqlSessionStorage, {
		...options,
		client: recordClient(options.client, new Longest(), undefined, (_query, rows) => {
			if (!recording) return;
			for (const row of rows as unknown[]) {
				if (!row || typeof row !== "object") continue;
				for (const value of Object.values(row)) report.fetched += byteSize(value);
			}
		}),
	});

const refresh = SqlSessionStorage.prototype.refresh;
SqlSessionStorage.prototype.refresh = async function (
	this: SqlSessionStorage,
	...args: Parameters<typeof refresh>
): Promise<void> {
	if (recording && args[0] === undefined) report.refreshWhole++;
	return refresh.apply(this, args);
};

const refreshChanged = SqlSessionStorage.prototype.refreshChanged;
SqlSessionStorage.prototype.refreshChanged = async function (this: SqlSessionStorage): Promise<void> {
	if (recording) report.refreshChanged++;
	return refreshChanged.call(this);
};

Object.defineProperty(SqlSessionStorage.prototype, "isSessionOwnedElsewhere", {
	value(...args: unknown[]): boolean {
		if (recording) report.ownedElsewhere.push(args);
		return false;
	},
	configurable: true,
	writable: true,
});

/** The refusal `refuse-drain` or `refuse-drain-queued` arms, and the keys the store records it under. */
const refused = new Error("spy fault: the store refused a write of another session");
const REFUSED_PATH = "/far/spy-refused-session.jsonl";
let refuse: "drain" | "drainQueued" | undefined;
let refusedKeys: string[] = [REFUSED_PATH];

const drainQueued = SqlSessionStorage.prototype.drainQueued;
SqlSessionStorage.prototype.drainQueued = async function (this: SqlSessionStorage, path: string): Promise<void> {
	if (recording) report.drainQueued++;
	await drainQueued.call(this, path);
	if (refuse !== "drainQueued") return;
	refuse = undefined;
	refusedKeys = [REFUSED_PATH, path];
	throw refused;
};

const drain = SqlSessionStorage.prototype.drain;
SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
	await drain.call(this, path);
	if (refuse !== "drain" || path === undefined) return;
	refuse = undefined;
	refusedKeys = [REFUSED_PATH, path];
	throw refused;
};

const refusalPath = Reflect.get(SqlSessionStorage.prototype, "refusalPath") as
	| ((this: SqlSessionStorage, error: unknown, drained?: string) => string | undefined)
	| undefined;
Object.defineProperty(SqlSessionStorage.prototype, "refusalPath", {
	value(this: SqlSessionStorage, error: unknown, drained?: string): string | undefined {
		if (error !== refused) return refusalPath?.call(this, error, drained);
		return drained !== undefined && refusedKeys.includes(drained) ? drained : refusedKeys[0];
	},
	configurable: true,
	writable: true,
});

// The entry reads its own messages with `port.on("message", ...)`; a second listener there gets them too.
parentPort?.on("message", (message: unknown) => {
	const data = message as { type?: string; fault?: string } | null;
	if (!data || typeof data !== "object" || data.type !== "test-storage-thread-fault") return;
	if (data.fault === "spy-start") {
		report = emptyReport();
		recording = true;
	} else if (data.fault === "spy-stop") {
		recording = false;
		parentPort?.postMessage({ type: "test-storage-thread-held", what: `spy ${JSON.stringify(report)}` });
	} else if (data.fault === "refuse-drain") refuse = "drain";
	else if (data.fault === "refuse-drain-queued") refuse = "drainQueued";
	else return;
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault: data.fault });
});
