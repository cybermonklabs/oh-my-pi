import { parentPort } from "node:worker_threads";

// Evaluated before the real entry, so this listener sees each message first: a request to keep the exit records
// finds the worker stuck for good, as a worker in a synchronous task that never ends is.
parentPort?.on("message", (message: unknown) => {
	if (
		typeof message === "object" &&
		message !== null &&
		Reflect.get(message, "type") === "subagent-worker-keep-unsent"
	)
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
