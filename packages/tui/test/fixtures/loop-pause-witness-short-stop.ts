import * as fs from "node:fs";
import { productionPauseWitness } from "../../src/loop-pause-witness";

const NativeWorker = Worker;
const readiness = Promise.withResolvers<void>();
Object.defineProperty(globalThis, "Worker", {
	value: class extends NativeWorker {
		constructor(...args: ConstructorParameters<typeof Worker>) {
			super(...args);
			this.addEventListener("message", () => readiness.resolve(), { once: true });
		}
	},
});
const lease = productionPauseWitness({ intervalMs: 500, thresholdMs: 250, now: () => performance.now() });
const { promise: deadline, reject } = Promise.withResolvers<never>();
const timeout = setTimeout(() => reject(new Error("short stop fixture did not warm its witness")), 2500);
try {
	await Promise.race([readiness.promise, deadline]);
	// Establish leading coverage after the startup clock bracket.
	await Bun.sleep(100);
	const start = performance.now();
	fs.writeSync(1, "armed\n");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 950);
	const observed = performance.now();
	let verdict = lease.classifySnapshot(start, observed);
	while (verdict.pause === "unknown" && performance.now() < observed + 500) {
		await Bun.sleep(5);
		verdict = lease.classifySnapshot(start, observed);
	}
	fs.writeSync(1, JSON.stringify({ blockedMs: observed - start, verdict }) + "\n");
} finally {
	clearTimeout(timeout);
	lease.release();
}
