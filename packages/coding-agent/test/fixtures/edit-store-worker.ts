/**
 * Worker for `memory-sampler.test.ts`: makes one read-snapshot store on its own thread, as a worker-thread subagent
 * does, and posts what it retains; on "close" it closes the store and posts again.
 */
import { EditStore } from "@oh-my-pi/pi-natives";

declare const self: Worker;

const store = new EditStore();
store.recordSnapshot("/tmp/omp-worker-store.txt", "w".repeat(64 * 1024));

self.onmessage = event => {
	if (event.data !== "close") return;
	store.close();
	self.postMessage(store.retainedBytes());
};

self.postMessage(store.retainedBytes());
