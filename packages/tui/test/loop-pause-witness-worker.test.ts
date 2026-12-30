import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import {
	CONTROL,
	PENDING,
	productionPauseWitness,
	type PauseWitnessInit,
	type PauseWitnessLease,
	RECORD,
	smokeTestLoopPauseWitness,
	witnessViews,
} from "../src/loop-pause-witness";
import { workerGlobal } from "./fixtures/loop-pause-witness-scripted";

const NativeWorker = Worker;
const monotonic = performance.now.bind(performance);
const linux = test.skipIf(process.platform !== "linux");
const leases: PauseWitnessLease[] = [];
const threads: Worker[] = [];

afterEach(() => {
	for (const lease of leases.splice(0)) lease.release();
	for (const worker of threads.splice(0)) worker.terminate();
	vi.restoreAllMocks();
});

function acquire(intervalMs: number, thresholdMs: number) {
	const lease = productionPauseWitness({ intervalMs, thresholdMs, now: () => performance.now() });
	leases.push(lease);
	return lease;
}

async function until(description: string, predicate: () => boolean, timeout = 1000): Promise<void> {
	const deadline = monotonic() + timeout;
	while (!predicate()) {
		if (monotonic() >= deadline) throw new Error(`not observed: ${description}`);
		await Bun.sleep(2);
	}
}

class ControlledThread {
	readonly testState = new Int32Array(new SharedArrayBuffer(12));
	init!: PauseWitnessInit;
	ready = false;
	closed = false;

	constructor(
		readonly worker: Worker,
		samples: number[] | null,
	) {
		worker.addEventListener("message", () => {
			this.ready = true;
		});
		worker.addEventListener("close", () => {
			this.closed = true;
		});
		const send = worker.postMessage.bind(worker);
		spyOn(worker, "postMessage").mockImplementation((message: PauseWitnessInit) => {
			this.init = message;
			send({ ...message, samples, testBuffer: this.testState.buffer });
		});
	}

	get threadId() {
		return Atomics.load(this.testState, 0);
	}
	get threadPresent() {
		return this.threadId > 0 && fs.existsSync(`/proc/${process.pid}/task/${this.threadId}`);
	}
	get views() {
		return witnessViews(this.init.buffer);
	}
	permit(lastSample: number) {
		Atomics.store(this.testState, 1, lastSample);
		Atomics.notify(this.testState, 1);
	}
}

function controlled(samples: number[] | null) {
	spyOn(performance, "now").mockReturnValue(0);
	const workers: ControlledThread[] = [];
	spyOn(workerGlobal, "Worker").mockImplementation(function () {
		const thread = new NativeWorker(new URL("./fixtures/loop-pause-witness-controlled.ts", import.meta.url).href);
		threads.push(thread);
		workers.push(new ControlledThread(thread, samples));
		return thread;
	});
	return workers;
}

linux("nine stretches evict only the oldest and eviction conservatively limits leading coverage", async () => {
	const workers = controlled([
		0, 260, 460, 660, 860, 1060, 1320, 1330, 1590, 1600, 1860, 1870, 2130, 2140, 2400, 2410, 2670, 2680, 2940, 2950,
		3210,
	]);
	const lease = acquire(50, 250);
	const [thread] = workers;
	await until("ready", () => thread.ready);
	thread.permit(20);
	const { record } = thread.views;
	await until("nine stretches committed", () => Atomics.load(record, RECORD.sequence) === 42n, 1800);
	expect(Atomics.load(record, RECORD.count)).toBe(8n);
	expect(Atomics.load(record, RECORD.evictedEnd)).toBe(260_000n);
	expect(lease.classifySnapshot(250, 600)).toEqual({ pause: "unknown" });
	expect(lease.classifySnapshot(260.004, 600)).toEqual({});
	expect(lease.classifySnapshot(2740, 3100)).toEqual({ pause: "possible", possiblePauseMs: 349 });
});

for (const [label, bad] of [
	["decreasing", 99],
	["nonfinite", NaN],
	["out-of-range", 2 ** 33],
] as const) {
	linux(`${label} sample fails a pending request and exits its thread`, async () => {
		const workers = controlled([100, bad]);
		const lease = acquire(50, 250);
		const [thread] = workers;
		await until("ready thread under /proc", () => thread.ready && thread.threadPresent);
		const tid = thread.threadId;
		const { control, record } = thread.views;
		expect(lease.classifyTick(150, 650, 700)).toEqual({ pause: "unknown" });
		expect(Atomics.load(control, CONTROL.request)).toBe(PENDING);
		thread.permit(1);
		await until("terminal failure", () => Atomics.load(control, CONTROL.failed) === 1);
		expect(Atomics.load(record, RECORD.sequence)).toBe(2n);
		expect(Atomics.load(record, RECORD.last)).toBe(100_000n);
		await until(`close and disappearance of Linux thread ${tid}`, () => thread.closed && !thread.threadPresent);
		expect(lease.classifySnapshot(150, 650)).toEqual({ pause: "unknown" });
		expect(Atomics.load(thread.testState, 2)).toBe(PENDING);
		const replacement = acquire(50, 250);
		expect(workers).toHaveLength(2);
		const next = workers[1];
		await until("replacement ready thread appeared", () => next.ready && next.threadPresent);
		replacement.release();
		await until("replacement closed and thread disappeared", () => next.closed && !next.threadPresent);
	});
}

linux("shares matching keys, changes each key alone, and observes every Linux thread exit", async () => {
	const workers = controlled([0, 225, 400]);
	const a = acquire(50, 250);
	const same = acquire(500, 250);
	expect(workers).toHaveLength(1);
	const threshold = acquire(50, 200);
	expect(workers).toHaveLength(2);
	const cadence = acquire(25, 250);
	expect(workers).toHaveLength(3);
	await until("three live ready Linux threads", () => workers.every(thread => thread.ready && thread.threadPresent));
	expect(new Set(workers.map(thread => thread.threadId)).size).toBe(3);
	for (const thread of workers) thread.permit(1);
	await until("225 ms beat committed in each worker", () =>
		workers.every(thread => Atomics.load(thread.views.record, RECORD.last) === 225_000n),
	);
	expect(threshold.classifySnapshot(10, 210)).toEqual({ pause: "possible", possiblePauseMs: 199 });
	expect(same.classifySnapshot(10, 210)).toEqual({});
	expect(cadence.classifySnapshot(10, 210)).toEqual({});
	a.release();
	a.release();
	expect(workers[0].threadPresent).toBe(true);
	workers[0].permit(2);
	await until(
		"surviving lease sees a later beat",
		() => Atomics.load(workers[0].views.record, RECORD.last) === 400_000n,
	);
	expect(same.classifySnapshot(100, 350)).toEqual({});
	same.release();
	threshold.release();
	cadence.release();
	await until("all three threads closed and disappeared", () =>
		workers.every(thread => thread.closed && !thread.threadPresent),
	);
});

linux(
	"times out and reaps an actual thread that never publishes a beat",
	async () => {
		const workers = controlled(null);
		const lease = acquire(50, 250);
		const [thread] = workers;
		await until("never-ready Linux thread appeared", () => thread.threadPresent);
		expect(lease.classifyTick(150, 650, 700)).toEqual({ pause: "unknown" });
		expect(Atomics.load(thread.views.record, RECORD.sequence)).toBe(0n);
		await until("startup timeout closed and reaped the thread", () => thread.closed && !thread.threadPresent, 2600);
		const replacement = acquire(50, 250);
		expect(workers).toHaveLength(2);
		const next = workers[1];
		await until("replacement never-ready thread appeared", () => next.threadPresent);
		replacement.release();
		await until("replacement closed and thread disappeared", () => next.closed && !next.threadPresent);
	},
	4000,
);

linux("records a stretch only for raw separations strictly above the threshold", async () => {
	const workers = controlled([0, 250, 500.0001, 700]);
	const lease = acquire(50, 250);
	const [thread] = workers;
	await until("ready", () => thread.ready);
	thread.permit(3);
	await until("all beats committed", () => Atomics.load(thread.views.record, RECORD.sequence) === 8n);
	expect(lease.classifySnapshot(10, 240)).toEqual({});
	expect(lease.classifySnapshot(260, 650)).toEqual({ pause: "possible", possiblePauseMs: 239 });
});

linux("a long main-only wait is plain with a warmed worker and a 500 ms callback interval", async () => {
	let ready = false;
	spyOn(workerGlobal, "Worker").mockImplementation(function (url, options) {
		const worker = new NativeWorker(url, options);
		threads.push(worker);
		worker.addEventListener("message", () => {
			ready = true;
		});
		return worker;
	});
	const lease = acquire(500, 250);
	await until("production worker ready", () => ready);
	const D = performance.now() + 5;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
	const T = performance.now();
	expect(T - D).toBeGreaterThan(250);
	await until("heartbeat covers the full main-only wait", () => lease.classifySnapshot(D, T).pause !== "unknown");
	expect(lease.classifySnapshot(D, T)).toEqual({});
});

linux("a verified sub-threshold stop can leave a longer timer gap plain", async () => {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/loop-pause-witness-short-stop.ts`], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 3500,
	});
	const reader = child.stdout.getReader();
	const errorOutput = new Response(child.stderr).text();
	const decoder = new TextDecoder();
	let output = "";
	try {
		while (!output.includes("\n")) {
			const item = await reader.read();
			if (item.done) throw new Error(`short-stop fixture never armed: ${await errorOutput}`);
			output += decoder.decode(item.value, { stream: true });
		}
		expect(output).toBe("armed\n");
		const stopped = () => /^State:\s+T\b/m.test(fs.readFileSync(`/proc/${child.pid}/status`, "utf8"));
		const stopSent = monotonic();
		child.kill("SIGSTOP");
		await until("kernel reports the child stopped", stopped, 180);
		const confirmed = monotonic();
		// The kernel-confirmed stop must have positive duration on the real clock.
		await Bun.sleep(50);
		expect(stopped()).toBe(true);
		const resume = monotonic();
		child.kill("SIGCONT");
		expect(resume - confirmed).toBeGreaterThanOrEqual(30);
		expect(resume - stopSent).toBeLessThan(200);
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			output += decoder.decode(item.value, { stream: true });
		}
		expect(await child.exited, await errorOutput).toBe(0);
		const result = JSON.parse(output.slice("armed\n".length));
		expect(result.blockedMs).toBeGreaterThan(250);
		expect(result.verdict).toEqual({});
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		reader.releaseLock();
		await child.exited;
	}
});

test("direct smoke confirms first beat, fresh completion and worker close outside the CLI", async () => {
	expect(await smokeTestLoopPauseWitness("direct")).toBe("direct");
}, 11_000);
