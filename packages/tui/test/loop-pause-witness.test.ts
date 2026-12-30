import { afterEach, expect, spyOn, test, vi } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import {
	CONTROL,
	IDLE,
	PENDING,
	productionPauseWitness,
	type PauseWitnessLease,
	RECORD,
	runPauseWitnessHeartbeat,
	smokeTestLoopPauseWitness,
	STOP,
	witnessViews,
} from "../src/loop-pause-witness";
import { LoopWatchdog } from "../src/loop-watchdog";
import { ScriptedWorker, workerGlobal } from "./fixtures/loop-pause-witness-scripted";

const load = Atomics.load;
const store = Atomics.store;
const wait = Atomics.wait;
const unknownPause = { pause: "unknown" } as const;
const linuxTest = test.skipIf(process.platform !== "linux");

const leases: PauseWitnessLease[] = [];
afterEach(() => {
	for (const lease of leases.splice(0)) lease.release();
	vi.restoreAllMocks();
});

function setup(options: { before?: number; after?: number; thresholdMs?: number; intervalMs?: number } = {}) {
	const { before = 0, after = before, thresholdMs = 250, intervalMs = 50 } = options;
	const workers: ScriptedWorker[] = [];
	const constructor = spyOn(workerGlobal, "Worker").mockImplementation(function () {
		const worker = new ScriptedWorker();
		workers.push(worker);
		return worker as unknown as Worker;
	});
	let clock = before;
	spyOn(performance, "now").mockImplementation(() => clock);
	function acquire(I = intervalMs, B = thresholdMs) {
		const lease = productionPauseWitness({ intervalMs: I, thresholdMs: B, now: () => clock });
		leases.push(lease);
		return lease;
	}
	const lease = acquire();
	clock = after;
	return {
		workers,
		constructor,
		lease,
		acquire,
		setClock: (ms: number) => {
			clock = ms;
		},
	};
}

linuxTest("returns unknown with an open edge and classifies only a committed closing beat", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 600);
	spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
	const first = lease.classifyTick(150, 650, 700);
	expect(first).toEqual(unknownPause);
	expect(load(worker.views.control, CONTROL.request)).toBe(PENDING);
	worker.publish(0, 900, [[600, 900]]);
	store(worker.views.control, CONTROL.request, IDLE);
	expect(first).toEqual(unknownPause);
	expect(lease.classifySnapshot(150, 650)).toEqual({ pause: "possible", possiblePauseMs: 49 });
});

linuxTest("snapshot-only paths distinguish closed, late-first, warming and failed records", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	worker.ready(0, 680);
	expect(lease.classifySnapshot(150, 650)).toEqual({});
	worker.publish(0, 680, [[380, 680]]);
	expect(lease.classifySnapshot(150, 650)).toEqual({ pause: "possible", possiblePauseMs: 269 });
	worker.publish(151, 680);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	worker.dispatchEvent(new Event("error"));
	worker.publish(0, 680);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
});

linuxTest("a late acknowledgement preserves the original bracket and a different clock origin", () => {
	const {
		workers: [worker],
		lease,
		setClock,
	} = setup({ before: 999, after: 1001 });
	worker.ready(0, 600);
	setClock(1655);
	spyOn(Atomics, "wait").mockImplementationOnce(() => {
		setClock(1655.8);
		worker.publish(0, 655);
		store(worker.views.control, CONTROL.request, IDLE);
		return "ok";
	});
	expect(lease.classifyTick(1100, 1655, 1705)).toEqual({});
	worker.publish(0, 1600, [[700, 1050.5]]);
	expect(lease.classifySnapshot(2050, 2500)).toEqual(unknownPause);
	expect(lease.classifySnapshot(2052, 2500)).toEqual({});
});

linuxTest("boundaries distinguish ambiguity, contact and a positive sub-millisecond overlap", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 1000);
	worker.publish(0, 1000, [[50, 300]]);
	expect(lease.classifySnapshot(300, 600)).toEqual(unknownPause);
	expect(lease.classifySnapshot(300.004, 600)).toEqual({});
	worker.publish(0, 1000, [[600, 900]]);
	expect(lease.classifySnapshot(300, 600)).toEqual(unknownPause);
	expect(lease.classifySnapshot(300, 599.996)).toEqual({});
	expect(lease.classifySnapshot(300, 600.604)).toEqual({ pause: "possible", possiblePauseMs: 0 });
});

linuxTest("rejects odd and changing sequences and caps snapshot attempts at three", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 800);
	const { record } = worker.views;
	store(record, RECORD.sequence, 3n);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	store(record, RECORD.sequence, 4n);
	let reads = 0;
	spyOn(Atomics, "load").mockImplementation(((array: Int32Array | BigInt64Array, index: number) => {
		if (array instanceof BigInt64Array) {
			if (index === RECORD.sequence) return BigInt(4 + 2 * reads++);
			return load(array, index);
		}
		return load(array, index);
	}) as typeof Atomics.load);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	expect(reads).toBe(6);
});

linuxTest("reads completion before copying the beat that closes the gap", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 600);
	let waiting = false;
	spyOn(Atomics, "wait").mockImplementationOnce(() => {
		waiting = true;
		return "ok";
	});
	spyOn(Atomics, "load").mockImplementation(((array: Int32Array | BigInt64Array, index: number) => {
		if (array instanceof BigInt64Array) return load(array, index);
		if (waiting && index === CONTROL.request) {
			waiting = false;
			worker.publish(0, 900, [[600, 900]]);
			store(array, index, IDLE);
		}
		return load(array, index);
	}) as typeof Atomics.load);
	expect(lease.classifyTick(150, 650, 700)).toEqual({ pause: "possible", possiblePauseMs: 49 });
	// At T=650 the guaranteed overlap is 49,996 µs. Four more µs cross the next millisecond.
	expect(lease.classifySnapshot(150, 650.003)).toEqual({ pause: "possible", possiblePauseMs: 49 });
	expect(lease.classifySnapshot(150, 650.004)).toEqual({ pause: "possible", possiblePauseMs: 50 });
});

linuxTest("leaves a timed-out request pending and another lease cannot borrow the completion", () => {
	const {
		workers: [worker],
		lease: a,
		acquire,
	} = setup();
	worker.ready(0, 550);
	const waits = spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
	expect(a.classifyTick(150, 600, 650)).toEqual(unknownPause);
	const { control } = worker.views;
	expect(load(control, CONTROL.request)).toBe(PENDING);
	const b = acquire();
	let loads = 0;
	spyOn(Atomics, "load").mockImplementation(((array: Int32Array | BigInt64Array, index: number) => {
		if (array instanceof BigInt64Array) return load(array, index);
		if (index === CONTROL.request && loads++ === 0) {
			worker.publish(0, 625);
			store(array, index, IDLE);
			return PENDING;
		}
		return load(array, index);
	}) as typeof Atomics.load);
	expect(b.classifyTick(150, 650, 700)).toEqual(unknownPause);
	expect(waits).toHaveBeenCalledTimes(1);
	waits.mockReturnValueOnce("ok");
	expect(b.classifyTick(150, 650, 700)).toEqual(unknownPause);
	expect(load(control, CONTROL.request)).toBe(PENDING);
	expect(waits).toHaveBeenCalledTimes(2);
});

linuxTest("completion before the parent wait still proves the trailing edge", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 600);
	const notify = Atomics.notify;
	spyOn(Atomics, "notify").mockImplementationOnce((control, index) => {
		worker.publish(0, 900, [[600, 900]]);
		store(control as Int32Array, index, IDLE);
		return notify(control as Int32Array, index);
	});
	const waits = spyOn(Atomics, "wait");
	expect(lease.classifyTick(150, 650, 700)).toEqual({ pause: "possible", possiblePauseMs: 49 });
	expect(waits).not.toHaveBeenCalled();
});

linuxTest("recomputes a positive wait budget and caps it at five milliseconds", () => {
	const {
		workers: [worker],
		lease,
		setClock,
	} = setup();
	worker.ready(0);
	const { control } = worker.views;
	const notify = Atomics.notify;
	const notifications = spyOn(Atomics, "notify");
	const waits = spyOn(Atomics, "wait").mockReturnValue("timed-out");
	setClock(1.5);
	notifications.mockImplementationOnce((slot, index) => {
		setClock(2.3125);
		return notify(slot as Int32Array, index);
	});
	expect(lease.classifyTick(1, 1.5, 2.5)).toEqual(unknownPause);
	expect(waits.mock.calls.map(call => call.slice(2))).toEqual([[PENDING, 0.1875]]);
	store(control, CONTROL.request, IDLE);
	lease.classifyTick(1, 1.5, 100);
	expect(waits.mock.calls.map(call => call.slice(2))).toEqual([
		[PENDING, 0.1875],
		[PENDING, 5],
	]);
	store(control, CONTROL.request, IDLE);
	notifications.mockImplementationOnce((slot, index) => {
		setClock(2.5);
		return notify(slot as Int32Array, index);
	});
	lease.classifyTick(1, 1.5, 2.5);
	expect(waits).toHaveBeenCalledTimes(2);
	expect(load(control, CONTROL.request)).toBe(PENDING);
	store(control, CONTROL.request, IDLE);
	lease.classifyTick(1, 1.5, 2.5);
	expect(load(control, CONTROL.request)).toBe(IDLE);
});

linuxTest("production does not construct a worker for a 0.0625 ms beat", () => {
	const { constructor, lease } = setup({ intervalMs: 1, thresholdMs: 0.25 });
	expect(lease.classifyTick(1, 1.5, 2.5)).toEqual(unknownPause);
	expect(constructor).not.toHaveBeenCalled();
});

linuxTest("witness measures an advancing monotonic gap and ignores omitted wall time", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.ready(0, 950);
	expect(lease.classifySnapshot(150, 650)).toEqual({});
	worker.publish(0, 65_950, [[950, 65_950]]);
	expect(lease.classifySnapshot(1000, 65_900)).toEqual({ pause: "possible", possiblePauseMs: 64_899 });
	worker.dispatchEvent(new Event("error"));
	expect(lease.classifySnapshot(1000, 65_900)).toEqual(unknownPause);
});

// Force a request between the idle load and the native wait. No notification
// follows the store, so only a wait on the original operand returns not-equal.
test("waits on the observed IDLE and completes only after the even commit", () => {
	const buffer = new SharedArrayBuffer(16 + (RECORD.stretches + 16) * 8);
	const { control, record } = witnessViews(buffer);
	const outcomes: string[] = [];
	const waits = spyOn(Atomics, "wait").mockImplementationOnce(((
		words: Int32Array,
		index: number,
		expected: number,
		timeout: number,
	) => {
		outcomes.push(`${expected}:${wait(words, index, expected, timeout)}`);
		return outcomes[0].endsWith("not-equal") ? "not-equal" : "timed-out";
	}) as typeof Atomics.wait);
	spyOn(Atomics, "load").mockImplementation(((array: Int32Array | BigInt64Array, index: number) => {
		if (array instanceof BigInt64Array) return load(array, index);
		const value = load(array, index);
		if (index === CONTROL.request && value === IDLE && load(record, RECORD.sequence) === 2n && outcomes.length === 0)
			store(array, index, PENDING);
		return value;
	}) as typeof Atomics.load);
	const atomicStore = Atomics.store;
	spyOn(Atomics, "store").mockImplementation(((
		array: Int32Array | BigInt64Array,
		index: number,
		value: number | bigint,
	) => {
		if (array instanceof BigInt64Array) {
			if (index === RECORD.sequence && value === 4n) expect(load(control, CONTROL.request)).toBe(PENDING);
			return atomicStore(array, index, value as bigint);
		}
		return atomicStore(array, index, value as number);
	}) as typeof Atomics.store);
	const times = [0, 900];
	const notify = Atomics.notify;
	spyOn(Atomics, "notify").mockImplementationOnce((array, index) => {
		expect(load(control, CONTROL.request)).toBe(IDLE);
		expect(load(record, RECORD.sequence)).toBe(4n);
		expect(load(record, RECORD.last)).toBe(900_000n);
		store(control, CONTROL.request, STOP);
		return notify(array as Int32Array, index);
	});
	runPauseWitnessHeartbeat(
		{ type: "init", buffer, beatMs: 1, thresholdMs: 250 },
		"direct",
		() => {},
		() => times.shift() ?? NaN,
	);
	expect(waits).toHaveBeenCalledTimes(1);
	expect(outcomes).toEqual(["0:not-equal"]);
	expect(load(control, CONTROL.request)).toBe(STOP);
});

test("a request arriving during a pre-request sample needs a later sample", () => {
	const buffer = new SharedArrayBuffer(16 + (RECORD.stretches + 16) * 8);
	const { control, record } = witnessViews(buffer);
	spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
	const times = [0, 600, 900];
	const notify = Atomics.notify;
	spyOn(Atomics, "notify").mockImplementationOnce((array, index) => {
		expect(load(record, RECORD.last)).toBe(900_000n);
		expect(load(control, CONTROL.request)).toBe(IDLE);
		store(control, CONTROL.request, STOP);
		return notify(array as Int32Array, index);
	});
	runPauseWitnessHeartbeat(
		{ type: "init", buffer, beatMs: 1, thresholdMs: 250 },
		"direct",
		() => {},
		() => {
			const sample = times.shift() ?? NaN;
			if (sample === 600) store(control, CONTROL.request, PENDING);
			if (sample === 900) expect(load(control, CONTROL.request)).toBe(PENDING);
			return sample;
		},
	);
	expect(load(record, RECORD.sequence)).toBe(6n);
	expect(load(control, CONTROL.request)).toBe(STOP);
});

test("a racing STOP survives completion of an in-flight beat", () => {
	const buffer = new SharedArrayBuffer(16 + (RECORD.stretches + 16) * 8);
	const { control, record } = witnessViews(buffer);
	const times = [0, 900];
	const notify = spyOn(Atomics, "notify");
	runPauseWitnessHeartbeat(
		{ type: "init", buffer, beatMs: 1, thresholdMs: 250 },
		"direct",
		() => {
			store(control, CONTROL.request, PENDING);
		},
		() => {
			const sample = times.shift() ?? NaN;
			if (sample === 900) store(control, CONTROL.request, STOP);
			return sample;
		},
	);
	expect(load(record, RECORD.sequence)).toBe(4n);
	expect(load(control, CONTROL.request)).toBe(STOP);
	expect(notify).not.toHaveBeenCalled();
});

linuxTest("counts zero coverage operations on snapshot, warming, failed and covered tick paths", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	const claims = spyOn(Atomics, "compareExchange");
	const stores = spyOn(Atomics, "store");
	const notifications = spyOn(Atomics, "notify");
	const waits = spyOn(Atomics, "wait");
	expect(lease.classifyTick(150, 650, 700)).toEqual(unknownPause);
	worker.ready(0, 600);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	worker.publish(0, 680);
	expect(lease.classifyTick(150, 650, 700)).toEqual({});
	expect([
		claims.mock.calls.length,
		stores.mock.calls.length,
		notifications.mock.calls.length,
		waits.mock.calls.length,
	]).toEqual([0, 0, 0, 0]);
	worker.dispatchEvent(new Event("error"));
	for (const spy of [claims, stores, notifications, waits]) spy.mockClear();
	expect(lease.classifyTick(150, 650, 700)).toEqual(unknownPause);
	expect([
		claims.mock.calls.length,
		stores.mock.calls.length,
		notifications.mock.calls.length,
		waits.mock.calls.length,
	]).toEqual([0, 0, 0, 0]);
});

linuxTest("final release stores and notifies STOP exactly once in its teardown interval", () => {
	const {
		workers: [worker],
		lease,
		acquire,
	} = setup();
	worker.ready(0, 680);
	const surviving = acquire();
	const stores = spyOn(Atomics, "store");
	const notifications = spyOn(Atomics, "notify");
	lease.release();
	lease.release();
	expect(stores).not.toHaveBeenCalled();
	expect(notifications).not.toHaveBeenCalled();
	surviving.release();
	surviving.release();
	expect(stores.mock.calls.map(call => call.slice(1))).toEqual([[CONTROL.request, STOP]]);
	expect(notifications.mock.calls.map(call => call.slice(1))).toEqual([[CONTROL.request]]);
	expect(worker.terminated).toBe(1);
});

linuxTest("evicts constructor and init-send failures and preserves a same-key replacement", () => {
	const { workers, constructor, acquire } = setup();
	constructor.mockImplementationOnce(() => {
		throw new Error("constructor");
	});
	const failedConstructor = acquire(25);
	expect(failedConstructor.classifyTick(150, 650, 700)).toEqual(unknownPause);
	const firstReplacement = acquire(25);
	workers[1].ready(0, 680);
	expect(firstReplacement.classifySnapshot(150, 650)).toEqual({});
	spyOn(ScriptedWorker.prototype, "postMessage").mockImplementationOnce(() => {
		throw new Error("init-send");
	});
	const failedSend = acquire(10);
	expect(failedSend.classifyTick(150, 650, 700)).toEqual(unknownPause);
	expect(workers[2].terminated).toBe(1);
	const replacement = acquire(10);
	workers[3].ready(0, 680);
	failedSend.release();
	failedConstructor.release();
	expect(replacement.classifySnapshot(150, 650)).toEqual({});
	expect(acquire(10).classifySnapshot(150, 650)).toEqual({});
	expect(workers).toHaveLength(4);
});

for (const event of ["error", "messageerror", "close"] as const) {
	linuxTest(`replaces a worker after ${event} and ignores late events from that entry`, () => {
		const { workers, lease, acquire } = setup();
		const [old] = workers;
		old.ready(0, 680);
		expect(lease.classifySnapshot(150, 650)).toEqual({});
		old.dispatchEvent(new Event(event));
		expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
		expect(old.terminated).toBe(1);
		const fresh = acquire();
		workers[1].ready(0, 680);
		old.dispatchEvent(new Event("close"));
		old.ready(0, 680);
		lease.release();
		expect(fresh.classifySnapshot(150, 650)).toEqual({});
		expect(acquire().classifySnapshot(150, 650)).toEqual({});
		expect(workers).toHaveLength(2);
	});
}

for (const badReady of [
	{ name: "version", data: { version: 2 } },
	{ name: "route", data: { route: "cli-inbox" } },
	{ name: "first beat", data: { first: 1n } },
]) {
	linuxTest(`rejects a ready message with the wrong ${badReady.name}`, () => {
		const {
			workers: [worker],
			lease,
		} = setup();
		worker.publish(0, 680);
		store(worker.views.control, CONTROL.published, 1);
		worker.reply(0, badReady.data);
		expect(worker.terminated).toBe(1);
		expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	});
}

linuxTest("rejects a premature ready and a backwards or expired bracket", () => {
	const { workers, lease, acquire, setClock } = setup();
	workers[0].reply(0);
	expect(workers[0].terminated).toBe(1);
	expect(lease.classifyTick(150, 650, 700)).toEqual(unknownPause);
	for (const after of [-1, 2000.001]) {
		setClock(0);
		const replacement = acquire();
		const worker = workers.at(-1)!;
		setClock(after);
		worker.ready(0, 680);
		expect(worker.terminated).toBe(1);
		expect(replacement.classifySnapshot(150, 650)).toEqual(unknownPause);
	}
	expect(workers).toHaveLength(3);
});

linuxTest("accepts committed first publication while a later ring write is odd", () => {
	const {
		workers: [worker],
		lease,
	} = setup();
	worker.publish(0, 680);
	store(worker.views.control, CONTROL.published, 1);
	store(worker.views.record, RECORD.sequence, 3n);
	worker.reply(0);
	expect(worker.terminated).toBe(0);
	expect(lease.classifySnapshot(150, 650)).toEqual(unknownPause);
	store(worker.views.record, RECORD.sequence, 4n);
	expect(lease.classifySnapshot(150, 650)).toEqual({});
});

// A lease relaunches a dead entry only from an admitted tick, at most once per 30 s on its own clock.
linuxTest("a dead entry relaunches at most once per 30 s since the lease last acquired it", () => {
	const { workers, constructor, lease, setClock } = setup({ after: 2000.001 });
	workers[0].ready(0, 680);
	expect(workers[0].terminated).toBe(1);
	setClock(29_999.999);
	expect(lease.classifyTick(29_700, 29_999.999, 30_049.999)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(1);
	setClock(30_000);
	expect(lease.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(2);
	workers[1].dispatchEvent(new Event("error"));
	setClock(59_999.999);
	expect(lease.classifyTick(59_700, 59_999.999, 60_049.999)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(2);
	setClock(60_000);
	expect(lease.classifyTick(59_700, 60_000, 60_050)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(3);
});

linuxTest("a relaunched worker supplies evidence to a later admitted tick once ready", () => {
	const { workers, constructor, lease, setClock } = setup();
	workers[0].dispatchEvent(new Event("error"));
	setClock(30_000);
	expect(lease.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(lease.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(2);
	const fresh = workers[1];
	fresh.ready(0, 350);
	setClock(30_400);
	spyOn(Atomics, "wait").mockImplementationOnce(() => {
		fresh.publish(0, 500);
		store(fresh.views.control, CONTROL.request, IDLE);
		return "ok";
	});
	expect(lease.classifyTick(30_100, 30_400, 30_450)).toEqual({});
	expect(constructor).toHaveBeenCalledTimes(2);
});

linuxTest("stop and exit snapshots never relaunch a dead entry", () => {
	const { workers, constructor, lease, setClock } = setup();
	workers[0].dispatchEvent(new Event("close"));
	setClock(60_000);
	expect(lease.classifySnapshot(59_700, 60_000)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(1);
	expect(lease.classifyTick(59_700, 60_000, 60_050)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(2);
});

linuxTest("leases on one key share a single relaunched worker until the last release", () => {
	const { workers, constructor, lease: a, acquire, setClock } = setup();
	const b = acquire();
	expect(constructor).toHaveBeenCalledTimes(1);
	workers[0].dispatchEvent(new Event("close"));
	setClock(30_000);
	expect(a.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(b.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(constructor).toHaveBeenCalledTimes(2);
	workers[1].ready(0, 680);
	expect(a.classifySnapshot(30_100, 30_600)).toEqual({});
	expect(b.classifySnapshot(30_100, 30_600)).toEqual({});
	a.release();
	expect(workers[1].terminated).toBe(0);
	b.release();
	expect(workers[1].terminated).toBe(1);
});

linuxTest("release after a relaunch retires the relaunched worker", () => {
	const { workers, lease, setClock } = setup();
	workers[0].ready(0, 680);
	store(workers[0].views.control, CONTROL.failed, 1);
	setClock(30_000);
	expect(lease.classifyTick(29_700, 30_000, 30_050)).toEqual(unknownPause);
	expect(workers[0].terminated).toBe(1);
	workers[1].ready(0, 680);
	expect(workers[1].terminated).toBe(0);
	lease.release();
	expect(workers[1].terminated).toBe(1);
});

test("smoke accepts a worker that is ready after the 2 s production startup budget", async () => {
	const worker = new ScriptedWorker();
	spyOn(workerGlobal, "Worker").mockImplementation(function () {
		return worker as unknown as Worker;
	});
	let clock = 0;
	spyOn(performance, "now").mockImplementation(() => clock);
	const postMessage = worker.postMessage.bind(worker);
	spyOn(worker, "postMessage").mockImplementation(init => {
		postMessage(init);
		clock = 2_500;
		worker.ready(0);
	});
	const terminate = worker.terminate.bind(worker);
	spyOn(worker, "terminate").mockImplementation(() => {
		terminate();
		worker.dispatchEvent(new Event("close"));
	});
	const notify = Atomics.notify;
	spyOn(Atomics, "notify").mockImplementation((array, index, count) => {
		if (array instanceof Int32Array && index === CONTROL.request && load(array, index) === PENDING) {
			worker.publish(0, 50);
			store(array, index, IDLE);
		}
		return notify(array as Int32Array, index, count);
	});
	const timers = spyOn(globalThis, "setTimeout");
	expect(await smokeTestLoopPauseWitness("direct")).toBe("direct");
	// The smoke deadline, then the worker's startup timer, which uses the same 30 s budget as the ready check.
	expect(timers.mock.calls.map(call => call[1])).toEqual([40_000, 30_000]);
});

test("smoke waits for worker close after a fresh publication and teardown", async () => {
	const worker = new ScriptedWorker();
	const { promise: terminating, resolve } = Promise.withResolvers<void>();
	spyOn(workerGlobal, "Worker").mockImplementation(function () {
		return worker as unknown as Worker;
	});
	const postMessage = worker.postMessage.bind(worker);
	spyOn(worker, "postMessage").mockImplementation(init => {
		postMessage(init);
		worker.ready(0);
	});
	const terminate = worker.terminate.bind(worker);
	spyOn(worker, "terminate").mockImplementation(() => {
		terminate();
		resolve();
	});
	const notify = Atomics.notify;
	spyOn(Atomics, "notify").mockImplementation((array, index, count) => {
		if (array instanceof Int32Array && index === CONTROL.request && load(array, index) === PENDING) {
			worker.publish(0, 50);
			store(array, index, IDLE);
		}
		return notify(array as Int32Array, index, count);
	});
	const smoke = smokeTestLoopPauseWitness("direct");
	let reported = false;
	const result = smoke.then(route => {
		reported = true;
		return route;
	});
	await Promise.race([terminating, result]);
	await Promise.resolve();
	await Promise.resolve();
	const reportedBeforeClose = reported;
	worker.dispatchEvent(new Event("close"));
	expect(await result).toBe("direct");
	expect(reportedBeforeClose).toBe(false);
});

linuxTest("an admitted 1 ms watchdog tick passes the recomputed 0.1875 ms budget to the ready witness", () => {
	const {
		workers: [worker],
		lease,
		setClock,
	} = setup();
	worker.ready(0);
	let deliver: (() => void) | undefined;
	const clock = performance.now.bind(performance);
	const watchdog = new LoopWatchdog({
		intervalMs: 1,
		thresholdMs: 0.25,
		now: clock,
		cpuNow: () => 0,
		pauseWitness: () => lease,
		schedule(callback) {
			deliver = callback;
			return { cancel() {}, unref() {} };
		},
	});
	const warning = spyOn(logger, "warn").mockImplementation(() => {});
	const waiting = spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
	try {
		watchdog.start();
		setClock(1.5);
		spyOn(Atomics, "notify").mockImplementationOnce(() => {
			setClock(2.3125);
			return 0;
		});
		deliver!();
		expect(waiting.mock.calls.map(call => call.slice(2))).toEqual([[PENDING, 0.1875]]);
		expect(warning).toHaveBeenCalledWith("ui.loop-blocked", {
			blockedMs: 1,
			cpuMs: 0,
			phase: "unknown",
			pause: "unknown",
		});
	} finally {
		watchdog.stop();
	}
});
