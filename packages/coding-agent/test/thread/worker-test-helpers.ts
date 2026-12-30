import { afterEach } from "bun:test";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { SubagentWorker, type SubagentWorkerOptions } from "../../src/thread/subagent-worker";
import { runEach } from "../helpers/cleanup";

/** Helpers of a test file that starts subagent workers; what each test makes with them ends with that test. */
export interface WorkerTests {
	/** Run after the current test, in the order they were added. */
	readonly cleanups: Array<() => unknown>;
	/** A worker the current test owns: terminated after it. */
	startWorker(options?: SubagentWorkerOptions): SubagentWorker;
	/**
	 * The first record logged from now on whose message is `matches`, or that `matches` accepts; `onRecord` sees every
	 * record before that.
	 */
	nextRecord(
		matches: string | ((event: logger.LogEvent) => boolean),
		onRecord?: (event: logger.LogEvent) => void,
	): Promise<logger.LogEvent>;
}

/** Registers, in the calling test file, a hook that runs each test's cleanups after it, and returns its helpers. */
export function useWorkerTests(): WorkerTests {
	const cleanups: WorkerTests["cleanups"] = [];
	afterEach(() => runEach(cleanups.splice(0)));
	return {
		cleanups,
		startWorker: (options = {}) => {
			const worker = new SubagentWorker(options);
			cleanups.push(() => stopTestWorker(worker));
			return worker;
		},
		nextRecord: (matches, onRecord) => {
			const { promise, resolve } = Promise.withResolvers<logger.LogEvent>();
			cleanups.push(
				logger.registerLogSink(event => {
					onRecord?.(event);
					if (typeof matches === "string" ? event.message === matches : matches(event)) resolve(event);
				}),
			);
			return promise;
		},
	};
}

export async function stopTestWorker(worker: SubagentWorker): Promise<void> {
	worker.terminate("test end");
	await withTimeout(worker.ended, 5_000, `Worker ${worker.threadId} did not exit during test cleanup`);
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
