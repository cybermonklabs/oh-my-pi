import { expect, it, spyOn, vi } from "bun:test";
import { setTimeout as realSleep } from "node:timers/promises";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import type { SubagentMainApi, SubagentWorkerApi } from "../../src/thread/protocol";
import { RpcClosedError, type RpcLink, type RpcMethod } from "../../src/thread/rpc";
import { ASYNC_JOB_MANAGER_KIND } from "../../src/thread/services/async-jobs-protocol";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import {
	SUBAGENT_WORKER_RETIREMENT_TIMEOUT_MS,
	SubagentWorker,
	SubagentWorkerPool,
} from "../../src/thread/subagent-worker";
import { observeNativeClose } from "./retirement-test-helpers";

export type ReportMainApi = SubagentMainApi & {
	report: RpcMethod<[text: string], void>;
};

export type ReportWorkerApi = SubagentWorkerApi & {
	run: RpcMethod<[gate: SharedArrayBuffer, postReport: boolean], string>;
	hold: RpcMethod<[cleanup: SharedArrayBuffer], never>;
};

const entry = new URL("./subagent-worker-retirement-fixture.ts", import.meta.url);

it.each([
	["direct termination delivers a posted report", "worker", true],
	["pool disposal delivers a posted report", "pool", true],
	["idle termination delivers a posted report", "idle", true],
	["direct termination delivers nothing when the worker posts only its reply", "worker", false],
] as const)("%s in the run reply continuation", async (_name, retire, postReport) => {
	const pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		hostsOnMain: false,
		worker: { services: [], entry },
		idleMs: 1,
	});
	const { value: placement, ended } = observeNativeClose(() => pool.place());
	const worker = placement.worker;
	if (!worker) throw new Error("Expected the pool to place the run on a worker");
	const link = worker.link as RpcLink<ReportMainApi, ReportWorkerApi>;
	const reports: string[] = [];
	link.onNotify("report", text => reports.push(text));
	try {
		await worker.ready;
		const gate = new Int32Array(new SharedArrayBuffer(4));
		expect(await link.call("run", gate.buffer, postReport)).toBe("run finished");
		if (postReport && Atomics.load(gate, 0) === 0) Atomics.wait(gate, 0, 0, 2_000);
		expect(Atomics.load(gate, 0)).toBe(postReport ? 1 : 0);
		expect(reports).toEqual([]);
		if (retire === "worker") worker.terminate();
		else if (retire === "pool") pool.dispose();
		else {
			vi.useFakeTimers();
			placement.release();
			vi.advanceTimersByTime(1);
		}
		expect(pool.forThread(worker.threadId)).toBeUndefined();
		await withTimeout(ended, 5_000, "Worker did not reach native close");
		expect(reports).toEqual(postReport ? ["final report"] : []);
	} finally {
		if (retire === "idle") vi.useRealTimers();
		placement.release();
		pool.dispose();
		await withTimeout(ended, 5_000, "Worker did not reach native close");
	}
});

it("finishes pool disposal at the deadline even when a retiring worker never exits", async () => {
	const pool = new SubagentWorkerPool({ maxWorkers: () => 1, hostsOnMain: false, worker: { services: [], entry } });
	const { value: placement, ended } = observeNativeClose(() => pool.place());
	const worker = placement.worker;
	if (!worker) throw new Error("Expected the pool to place the run on a worker");
	const link = worker.link as RpcLink<ReportMainApi, ReportWorkerApi>;
	const warning = Promise.withResolvers<logger.LogEvent>();
	const unregister = logger.registerLogSink(event => {
		if (event.message === "Subagent worker retirement timed out" && event.context?.threadId === worker.threadId) {
			warning.resolve(event);
		}
	});
	const cleanup = new Int32Array(new SharedArrayBuffer(4));
	let nativeClosed = false;
	void ended.then(() => {
		nativeClosed = true;
	});
	try {
		await worker.ready;
		let pendingSettled = false;
		const pendingError = link.call("hold", cleanup.buffer).catch((error: unknown) => {
			pendingSettled = true;
			return error;
		});
		vi.useFakeTimers();
		const terminate = spyOn(Worker.prototype, "terminate").mockImplementation(() => {});
		worker.terminate("retirement test");
		const disposal: void | Promise<void> = pool.dispose();
		expect(disposal).toBeInstanceOf(Promise);
		let disposed = false;
		void Promise.resolve(disposal).then(() => {
			disposed = true;
		});
		expect(link.closed).toBe(false);
		const refused = link.call("ping", 1).catch((error: unknown) => error);
		expect(await Promise.race([refused, realSleep(250, "still pending")])).toBeInstanceOf(RpcClosedError);
		expect(pendingSettled).toBe(false);
		expect(disposed).toBe(false);
		expect(terminate).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(SUBAGENT_WORKER_RETIREMENT_TIMEOUT_MS);
		expect(link.closed).toBe(true);
		expect(terminate).toHaveBeenCalledTimes(1);
		expect(await pendingError).toBeInstanceOf(RpcClosedError);
		expect(disposed).toBe(true);
		expect((await warning.promise).context).toMatchObject({ reason: "retirement test" });
		expect(nativeClosed).toBe(false);
	} finally {
		unregister();
		vi.restoreAllMocks();
		vi.useRealTimers();
		Atomics.store(cleanup, 0, 1);
		Atomics.notify(cleanup, 0);
		await withTimeout(ended, 5_000, "Worker did not reach native close");
		placement.release();
	}
});

it("pool disposal waits for a worker whose native init transfer was refused", async () => {
	const pool = new SubagentWorkerPool({ maxWorkers: () => 1, hostsOnMain: false, worker: { services: [] } });
	const postMessage = Worker.prototype.postMessage;
	let refusal: unknown;
	let sendRetirement: (() => void) | undefined;
	const duplicateInitPort = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
		this: Worker,
		...args: unknown[]
	) {
		const [message] = args;
		if (typeof message === "object" && message !== null && Reflect.get(message, "type") === "subagent-worker-init") {
			const port: unknown = Reflect.get(message, "replyPort");
			try {
				Reflect.apply(postMessage, this, [message, [port, port]]);
			} catch (error) {
				refusal = error;
				throw error;
			}
		} else if (message === "subagent-worker-retire") {
			sendRetirement = () => Reflect.apply(postMessage, this, args);
		} else {
			Reflect.apply(postMessage, this, args);
		}
	});
	const {
		value: placement,
		native,
		ended,
	} = observeNativeClose(() => {
		try {
			return pool.place();
		} finally {
			duplicateInitPort.mockRestore();
		}
	});
	const worker = placement.worker;
	if (!worker) throw new Error("Expected the pool to place the run on a worker");
	try {
		await expect(worker.ready).rejects.toThrow("start failed");
		expect(refusal).toMatchObject({ name: "DataCloneError" });
		expect(pool.workers()).toEqual([]);
		const disposed = pool.dispose();
		expect(disposed).toBeInstanceOf(Promise);
		let settled = false;
		void Promise.resolve(disposed).then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(worker.link.closed).toBe(false);
		sendRetirement?.();
		await withTimeout(Promise.resolve(disposed), 5_000, "Pool disposal did not close the refused worker's link");
		expect(worker.link.closed).toBe(true);
	} finally {
		sendRetirement?.();
		if (!sendRetirement) native.terminate();
		await withTimeout(ended, 5_000, "Worker did not exit after its init transfer was refused");
		placement.release();
	}
});

it("rejects readiness if retirement starts while warm-up is pending", async () => {
	const warming = Promise.withResolvers<void>();
	const finishWarmUp = Promise.withResolvers<void>();
	const { value: worker, ended } = observeNativeClose(
		() =>
			new SubagentWorker({
				entry,
				services: [],
				warmUp: () => {
					warming.resolve();
					return finishWarmUp.promise;
				},
			}),
	);
	const release = worker.retain();
	try {
		await warming.promise;
		worker.terminate("retired during warm-up");
		finishWarmUp.resolve();
		await expect(worker.ready).rejects.toThrow("retired during warm-up");
		expect(worker.booted).toBe(false);
	} finally {
		finishWarmUp.resolve();
		worker.terminate();
		release();
		await withTimeout(ended, 5_000, "Worker did not exit after warm-up retirement");
	}
});

it.each([
	["agents-bridge-worker", "agents-probe", ASYNC_JOB_MANAGER_KIND],
	["focus-view-worker", "focus-probe", "auth"],
	["production worker", undefined, undefined],
] as const)(
	"%s exits without reaching the retirement deadline",
	async (fixture, probe, extraService) => {
		const { value: worker, ended } = observeNativeClose(
			() =>
				new SubagentWorker(
					probe === undefined
						? undefined
						: {
								entry: new URL(`../fixtures/${fixture}.ts`, import.meta.url),
								services: [
									...THREAD_SERVICES.filter(service =>
										["identity", "agents", extraService].includes(service.name),
									),
									{ name: probe, globals: () => ({ ready: () => {} }) },
								],
							},
				),
		);
		const release = worker.retain();
		const watchdog = new AbortController();
		try {
			await worker.ready;
			const exit = Promise.race([
				ended,
				realSleep(5_000, undefined, { signal: watchdog.signal }).then(() => {
					throw new Error(`${fixture} did not exit after its retirement command`);
				}),
			]);
			// Observe the fixture's own exit with the forced termination timer paused.
			vi.useFakeTimers();
			const force = spyOn(Worker.prototype, "terminate");
			try {
				worker.terminate();
				await exit;
				expect(force).not.toHaveBeenCalled();
			} finally {
				force.mockRestore();
				vi.runOnlyPendingTimers();
				vi.useRealTimers();
			}
		} finally {
			watchdog.abort();
			release();
			worker.terminate();
			await withTimeout(ended, 5_000, "Worker did not exit during test cleanup");
		}
	},
	15_000,
);
