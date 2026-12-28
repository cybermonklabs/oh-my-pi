/**
 * A thread that holds a session's ownership lease until it is told to let go: a holder the calling thread's own
 * lease map does not know, as a worker thread of this process or another omp process is. Answers `locked` (or
 * `refused`) once it tried, and `released` after a `release` message.
 */
import { parentPort, workerData } from "node:worker_threads";
import { tryAcquireSessionLease } from "../../src/session/session-storage";

const lease = tryAcquireSessionLease(String(workerData.sessionId));
parentPort?.postMessage(lease ? "locked" : "refused");
parentPort?.on("message", message => {
	if (message !== "release") return;
	lease?.release();
	parentPort?.postMessage("released");
});
