/**
 * The storage thread of the leased rows of `../sql-two-process-witness.test.ts`, in this process and in the peer's.
 * It is the fault entry (`./storage-thread-fault-entry.ts`: the real thread entry, with the faults a row arms), with
 * two changes that the real entry has no seam for:
 * - The store opens with the lease timings of `./sql-two-process-lease.ts` (the `lease` option of
 *   `SqlSessionStorage.create`), not the production expiry and heartbeat, so a claim can lapse within a row.
 * - `{ type: "test-two-process-stall", word, maxMs }` blocks the thread's event loop (`Atomics.wait` on `word`) until
 *   the row sets the word and notifies it, or until `maxMs` passed. This is a thread that a long synchronous step or
 *   a starved CPU holds up: no heartbeat, call or write of the thread runs meanwhile. The thread says
 *   `{ type: "test-two-process-stalling" }` before it blocks and `{ type: "test-two-process-stall-ended", ms }` after.
 *
 * Started by `./sql-two-process-lease-host.ts`.
 */
import { parentPort } from "node:worker_threads";
import {
	SqlSessionStorage,
	type SqlSessionStorageOptions,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE } from "./sql-two-process-lease";
// The fault entry, which imports the thread entry itself: the thread serves as in production.
import "./storage-thread-fault-entry";

const create = SqlSessionStorage.create.bind(SqlSessionStorage);
// The entry calls `SqlSessionStorage.create` when the host's init message comes, after this module ran.
SqlSessionStorage.create = (options: SqlSessionStorageOptions) => create({ ...options, lease: { ...LEASE } });

// The entry reads its own messages with `port.on("message", ...)`; a further listener there gets them too.
parentPort?.on("message", (message: unknown) => {
	const data = message as { type?: string; word?: SharedArrayBuffer; maxMs?: number } | null;
	if (!data || typeof data !== "object" || data.type !== "test-two-process-stall" || !data.word) return;
	parentPort?.postMessage({ type: "test-two-process-stalling" });
	const started = performance.now();
	Atomics.wait(new Int32Array(data.word), 0, 0, data.maxMs ?? 30_000);
	parentPort?.postMessage({ type: "test-two-process-stall-ended", ms: Math.round(performance.now() - started) });
});
