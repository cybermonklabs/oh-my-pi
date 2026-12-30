import { spyOn } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";

/** Observe Bun's close event independently of the worker wrapper's cleanup hooks. */
export function observeNativeClose<T>(spawn: () => T): { value: T; native: Worker; ended: Promise<void> } {
	const observed = spyOn(Worker.prototype, "addEventListener");
	try {
		const value = spawn();
		const native: unknown = observed.mock.contexts[0];
		if (!(native instanceof Worker)) throw new Error("Expected the subagent to attach a native worker listener");
		const { promise: ended, resolve } = Promise.withResolvers<void>();
		native.addEventListener("close", () => resolve(), { once: true });
		return { value, native, ended };
	} finally {
		observed.mockRestore();
	}
}

export async function holdStallableWorker(): Promise<() => void> {
	const gate = new Int32Array(new SharedArrayBuffer(4));
	const release = () => {
		Atomics.store(gate, 0, 1);
		Atomics.notify(gate, 0);
	};
	const id = Bun.randomUUIDv7();
	const channel = new BroadcastChannel("omp-test-subagent-stall");
	try {
		const stalled = Promise.withResolvers<void>();
		channel.onmessage = event => {
			if (event.data === id) stalled.resolve();
		};
		channel.postMessage({ id, gate: gate.buffer });
		await withTimeout(stalled.promise, 5_000, "Worker did not acknowledge the stall gate");
		return release;
	} catch (error) {
		release();
		throw error;
	} finally {
		channel.close();
	}
}
