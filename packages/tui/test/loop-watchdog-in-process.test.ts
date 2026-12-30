import { expect, spyOn, test, vi } from "bun:test";
import { ProcessTerminal, TUI } from "@oh-my-pi/pi-tui";
import {
	type PauseWitnessFactory,
	type PauseWitnessLease,
	productionPauseWitness,
} from "@oh-my-pi/pi-tui/loop-pause-witness";
import { LoopWatchdog } from "@oh-my-pi/pi-tui/loop-watchdog";
import { logger, setTerminalHeadless } from "@oh-my-pi/pi-utils";

function burn(ms: number): number {
	const end = performance.now() + ms;
	let result = 0;
	while (performance.now() < end) result += Math.atan(performance.now());
	return result;
}

function matchDurations(actual: readonly number[], expected: readonly number[]): boolean {
	return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

const untracedNow = () => performance.now();

/** Polls a probe lease until a closed past window reads as covered, which needs a ready heartbeat worker. */
async function waitForCoverage(lease: PauseWitnessLease): Promise<void> {
	const giveUp = performance.now() + 3_000;
	while (performance.now() < giveUp) {
		const start = performance.now();
		await Bun.sleep(120);
		if (lease.classifySnapshot(start, start + 10).pause === undefined) return;
	}
	throw new Error("the production witness never covered a closed window");
}

const t1Cases = [
	{ label: "one 650 ms block", plants: [650], count: 1 },
	{ label: "a 1.9 s block then a 650 ms block", plants: [1_900, 650], count: 2 },
	{ label: "ten 400 ms blocks", plants: Array.from({ length: 10 }, () => 400), count: 10 },
	{ label: "two 400 ms waits split by a microtask", plants: [400, 400], count: 1 },
];

for (const witnessMode of ["ready", "null"] as const) {
	test.skipIf(witnessMode === "ready" && process.platform !== "linux").each(t1Cases)(
		`real timer callback boundaries for $label give $count admitted probes (${witnessMode} witness)`,
		async ({ plants, count }) => {
			const reads: number[] = [];
			const admitted: number[] = [];
			const schedulerDurations: number[] = [];
			const warnings: Array<Record<string, unknown>> = [];
			const unbound: unknown[] = [];
			const delays: Array<readonly [number, number]> = [];
			const interval = 50;
			const threshold = 200;
			let deadline: number;
			let observing = false;
			let observation = Promise.withResolvers<void>();
			const unrefed = new Set<Timer>();
			const warn = spyOn(logger, "warn").mockImplementation((event, fields) => {
				if (event === "ui.loop-blocked") warnings.push(fields as Record<string, unknown>);
			});
			// The witness reads an untraced clock with performance.now semantics, so its reads stay out of the trace.
			const witnessFactory: PauseWitnessFactory | null =
				witnessMode === "ready" ? config => productionPauseWitness({ ...config, now: untracedNow }) : null;
			const probeLease =
				witnessMode === "ready"
					? productionPauseWitness({ intervalMs: interval, thresholdMs: threshold, now: untracedNow })
					: undefined;
			const timeout = Promise.withResolvers<never>();
			let deadlineTimer: Timer | undefined;
			const wd = new LoopWatchdog({
				now() {
					// Separate the scheduler's callback entry from the watchdog's observation by more than the
					// rounding unit, so a duration derived from callback entry cannot match.
					if (observing) burn(3);
					const now = performance.now();
					reads.push(now);
					if (observing) {
						observing = false;
						if (now >= deadline) deadline = now + interval;
					}
					return now;
				},
				pauseWitness: witnessFactory,
				schedule(cb, delay) {
					const scheduleRead = reads.at(-1)!;
					if (deadline === undefined) deadline = reads[0]! + interval;
					delays.push([delay, Math.max(0, deadline - scheduleRead)]);
					const timer = setTimeout(() => {
						unrefed.delete(timer);
						const entry = performance.now();
						const oldDeadline = deadline;
						const readIndex = reads.length;
						const published = warnings.length;
						observing = true;
						cb();
						// Bind each warning to the callback that earned it, before that callback returns.
						const observed = reads[readIndex]!;
						const qualifies = observed - oldDeadline > threshold;
						if (warnings.length - published !== (qualifies ? 1 : 0)) {
							unbound.push({ observed, oldDeadline, warned: warnings.length - published });
						}
						if (qualifies) {
							admitted.push(Math.round(observed - oldDeadline));
							schedulerDurations.push(Math.round(entry - oldDeadline));
							observation.resolve();
						}
					}, delay);
					unrefed.add(timer);
					return {
						unref() {
							timer.unref();
						},
						cancel() {
							clearTimeout(timer);
							unrefed.delete(timer);
						},
					};
				},
			});
			try {
				if (probeLease) await waitForCoverage(probeLease);
				deadlineTimer = setTimeout(
					() => timeout.reject(new Error("watchdog callback was not delivered")),
					3_000 + plants.reduce((sum, ms) => sum + ms, 0),
				);
				wd.start();
				const wait = new Int32Array(new SharedArrayBuffer(4));
				if (count === 1 && plants.length === 2) {
					Atomics.wait(wait, 0, 0, plants[0]);
					await Promise.resolve();
					Atomics.wait(wait, 0, 0, plants[1]);
					await Promise.race([observation.promise, timeout.promise]);
				} else {
					for (const ms of plants) {
						observation = Promise.withResolvers();
						burn(ms);
						await Promise.race([observation.promise, timeout.promise]);
					}
				}
				const durations = warnings.map(fields => Number(fields.blockedMs));
				expect(unbound).toEqual([]);
				expect(admitted).toHaveLength(count);
				expect(matchDurations(durations, admitted)).toBe(true);
				expect(matchDurations(durations, schedulerDurations)).toBe(false);
				expect(
					matchDurations(
						durations.map(ms => ms - 1),
						admitted,
					),
				).toBe(false);
				expect(matchDurations(durations.slice(1), admitted)).toBe(false);
				expect(matchDurations([...durations, durations[0]!], admitted)).toBe(false);
				expect(delays.every(([delay, remaining]) => delay === remaining)).toBe(true);
				// Main-thread blocks are not pauses. Positive coverage needs the warmed worker: with a null
				// witness every line is unknown, so the same coverage assertion must come out false.
				const pauses = warnings.map(fields => fields.pause);
				expect(pauses).not.toContain("possible");
				expect(pauses.some(pause => pause === undefined)).toBe(witnessMode === "ready");
				if (witnessMode === "null") expect(pauses.every(pause => pause === "unknown")).toBe(true);
			} finally {
				clearTimeout(deadlineTimer);
				wd.stop();
				probeLease?.release();
				for (const timer of unrefed) clearTimeout(timer);
				warn.mockRestore();
			}
		},
		15_000,
	);
}

function overrideProperty(target: object, key: string, value: unknown): () => void {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	Object.defineProperty(target, key, { value, configurable: true });
	return () => {
		if (descriptor) Object.defineProperty(target, key, descriptor);
		else delete (target as Record<string, unknown>)[key];
	};
}

test.each(["before", "after"] as const)("the real TUI decodes batched keys %s the late tick", async order => {
	// The TUI's own default watchdog backs the ProcessTerminal stall probe, which decides each
	// unbracketed multiline burst once the terminal confirms bracketed paste.
	const previousHeadless = setTerminalHeadless(false);
	const restores = [
		overrideProperty(process.stdin, "isTTY", true),
		overrideProperty(process.stdout, "isTTY", true),
		overrideProperty(process.stdin, "setRawMode", vi.fn()),
		overrideProperty(process.stdout, "columns", 40),
		overrideProperty(process.stdout, "rows", 10),
	];
	const spies = [
		vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin),
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin),
		vi.spyOn(process.stdin, "setEncoding").mockImplementation(() => process.stdin),
		vi.spyOn(process.stdout, "write").mockImplementation(() => true),
		vi.spyOn(process, "kill").mockImplementation(() => true),
	];
	const tui = new TUI(new ProcessTerminal());
	const received: string[] = [];
	const late = Promise.withResolvers<void>();
	const unlisten = logger.registerLogSink(event => {
		if (event.message === "ui.loop-blocked") late.resolve();
	});
	const removeListener = tui.addInputListener(data => {
		received.push(data);
		return { consume: true };
	});
	try {
		tui.start();
		process.stdin.emit("data", "\x1b[?2004;1$y");
		received.length = 0;
		process.stdin.emit("data", "1. a\r2. b\r3. c");
		expect(received).toEqual(["\x1b[200~1. a\r2. b\r3. c\x1b[201~"]);
		received.length = 0;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 380);
		if (order === "after")
			await Promise.race([
				late.promise,
				Bun.sleep(500).then(() => {
					throw new Error("late tick did not run");
				}),
			]);
		process.stdin.emit("data", "a\rb\rc");
		expect(received).toEqual(["a", "\r", "b", "\r", "c"]);
	} finally {
		removeListener();
		unlisten();
		tui.stop();
		for (const spy of spies) spy.mockRestore();
		for (const restore of restores) restore();
		setTerminalHeadless(previousHeadless);
	}
});
