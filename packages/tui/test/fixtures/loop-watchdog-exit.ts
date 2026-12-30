import type { PauseWitnessFactory } from "../../src/loop-pause-witness";
import { LoopWatchdog } from "@oh-my-pi/pi-tui/loop-watchdog";
import { logger, pushLoopPhase, takeLoopPhaseAttribution } from "@oh-my-pi/pi-utils";
import { spyOn } from "bun:test";
import * as utils from "@oh-my-pi/pi-utils";

const realTake = takeLoopPhaseAttribution;
const [mode, logDir, fault] = process.argv.slice(2);
logger.setTransports({ file: logDir, console: false });
let now = 0;
let arms = 0;
let deliveries = 0;
const callbacks: Array<() => void> = [];
const calls: unknown[] = [];
const schedule = (cb: () => void) => {
	arms++;
	callbacks.push(() => {
		deliveries++;
		cb();
	});
	return {
		cancel() {
			calls.push("cancel");
		},
	};
};

function factory(name: string): PauseWitnessFactory {
	return () => ({
		classifyTick(d, t, next) {
			calls.push(["tick", name, d, t, next]);
			return { pause: "unknown" };
		},
		classifySnapshot(d, t) {
			calls.push(["snapshot", name, d, t]);
			return name === "A" ? { pause: "possible", possiblePauseMs: 30 } : {};
		},
		release() {
			calls.push(`release ${name}`);
		},
	});
}

if (mode === "real-timer") {
	const ready = Promise.withResolvers<void>();
	const NativeWorker = globalThis.Worker;
	globalThis.Worker = class extends NativeWorker {
		constructor(specifier: string | URL, options?: WorkerOptions) {
			super(specifier, options);
			this.addEventListener("message", event => {
				if (event.data?.type === "ready") ready.resolve();
			});
		}
		override unref(): void {
			if (fault !== "ref-worker") super.unref();
		}
	};
	const watchdog = new LoopWatchdog({
		intervalMs: 60_000,
		schedule(cb, delay) {
			const timer = setTimeout(cb, delay);
			return {
				unref() {
					if (fault !== "ref-timer") timer.unref();
				},
				cancel() {
					clearTimeout(timer);
				},
			};
		},
	});
	watchdog.start();
	const readyTimer = setTimeout(() => ready.reject(new Error("worker ready message missing")), 1_200);
	try {
		await ready.promise;
	} finally {
		clearTimeout(readyTimer);
	}
	process.stdout.write("ready\n");
} else if (mode === "debug-sink") {
	logger.registerLogSink(event => {
		if (event.level === "debug") process.exit(43);
	});
	const watchdog = new LoopWatchdog({
		now: () => now,
		schedule,
		cpuNow() {
			if (now) throw new Error("cpu fault");
			return 0;
		},
	});
	watchdog.start();
	now = 400;
	callbacks[0]!();
} else if (mode === "new-listener") {
	// A `newListener` observer runs synchronously inside the watchdog's exit-listener registration.
	const baseline = process.listenerCount("exit");
	const events: string[] = [];
	const resets: Array<number | null> = [];
	const realReset = utils.resetLoopPhaseWindow;
	spyOn(utils, "resetLoopPhaseWindow").mockImplementation((start, clock) => {
		resets.push(start ?? null);
		return realReset(start, clock);
	});
	const instrumented = (name: string, intervalMs = 50) =>
		new LoopWatchdog({
			intervalMs,
			now: () => now,
			cpuNow: () => {
				events.push(`${name}.cpu`);
				return 0;
			},
			schedule: () => {
				events.push(`${name}.arm`);
				return { cancel: () => events.push(`${name}.cancel`) };
			},
			pauseWitness: () => {
				events.push(`${name}.lease`);
				return {
					classifyTick: () => ({ pause: "unknown" }),
					classifySnapshot: () => ({ pause: "unknown" }),
					release: () => events.push(`${name}.release`),
				};
			},
		});
	const outer = instrumented("outer");
	const replacement = instrumented("replacement", fault === "newer" ? 500 : 50);
	const observer = (event: string | symbol) => {
		if (event !== "exit") return;
		events.push("observer");
		if (fault !== "newer") outer.stop();
		if (fault) replacement.start();
	};
	process.on("newListener", observer);
	outer.start();
	process.off("newListener", observer);
	const afterStart = [...events];
	const afterStartResets = [...resets];
	const afterStartListeners = process.listenerCount("exit") - baseline;
	outer.stop();
	replacement.stop();
	await Promise.resolve();
	process.stdout.write(
		`${JSON.stringify({ afterStart, afterStartResets, afterStartListeners, events, exitListeners: process.listenerCount("exit") - baseline })}\n`,
	);
} else if (mode === "listen-throw") {
	// Bun reports a throwing `newListener` observer instead of propagating it, so fail registration itself.
	const watchdog = new LoopWatchdog({ now: () => now, schedule, pauseWitness: null });
	const register = process.on;
	let registrations = 0;
	spyOn(process, "on").mockImplementation(function (
		this: typeof process,
		event: string | symbol,
		listener: (...args: unknown[]) => void,
	) {
		if (event === "exit" && registrations++ === 0) throw new Error("exit-listener registration fault");
		return Reflect.apply(register, this, [event, listener]);
	} as typeof process.on);
	let threw = false;
	try {
		watchdog.start();
	} catch {
		threw = true;
	}
	watchdog.stop();
	watchdog.start();
	process.stdout.write(`${JSON.stringify({ threw, registrations })}\n`);
	now = 400;
} else {
	const prior = mode?.endsWith("-prior");
	const batch = mode === "batch" || mode === "interrupt";
	const a = new LoopWatchdog({
		now: () => now,
		schedule,
		pauseWitness: factory("A"),
		...(mode === "strict" ? { intervalMs: 500, thresholdMs: 250 } : {}),
	});
	const b = new LoopWatchdog({
		now: () => now,
		schedule,
		pauseWitness: factory("B"),
	});
	if (mode === "disabled-first") new LoopWatchdog({ thresholdMs: Infinity, now: () => now, schedule }).start();
	let inExit = false;
	process.on("exit", () => {
		inExit = true;
	});
	if (batch) {
		spyOn(utils, "takeLoopPhaseAttribution").mockImplementation(end => {
			calls.push(["take", end]);
			return realTake(end);
		});
	}
	logger.registerLogSink(event => {
		if (event.message !== "ui.loop-blocked" || !inExit) return;
		const staleArms = arms;
		const stalled = [a.isStalled(), b.isStalled()];
		a.start();
		b.start();
		process.stdout.write(`${JSON.stringify({ calls, deliveries, stalled, newArms: arms - staleArms })}\n`);
		if (mode === "interrupt") process.exit(42);
	});
	a.start();
	if (batch) b.start();
	if (prior) {
		now = 400;
		callbacks[0]!();
	}
	pushLoopPhase("render");
	now = mode === "strict" ? Number(fault) : prior ? 800 : 400;
	if (mode?.startsWith("explicit") || batch || mode === "strict") process.exit(0);
}
