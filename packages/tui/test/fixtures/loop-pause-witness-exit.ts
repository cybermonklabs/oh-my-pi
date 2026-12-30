import * as fs from "node:fs";
import { registerLogSink } from "@oh-my-pi/pi-utils/logger";
import { CONTROL, productionPauseWitness, RECORD, STOP } from "../../src/loop-pause-witness";
import { LoopWatchdog } from "../../src/loop-watchdog";
import { ScriptedWorker } from "./loop-pause-witness-scripted";

const scenario = process.argv[2];
const worker = new ScriptedWorker();
let constructions = 0;
Object.defineProperty(globalThis, "Worker", {
	value: function () {
		constructions++;
		return worker;
	},
});
Object.defineProperty(performance, "now", { value: () => 0 });
let now = 0;
let claims = 0;
let waits = 0;
let coverageStores = 0;
let stopStores = 0;
let coverageNotifies = 0;
let stopNotifies = 0;
const exchange = Atomics.compareExchange;
const wait = Atomics.wait;
const notify = Atomics.notify;
const store = Atomics.store;
Atomics.store = ((array: Int32Array | BigInt64Array, index: number, value: number | bigint) => {
	if (array instanceof BigInt64Array) return store(array, index, value as bigint);
	if (index === CONTROL.request && array.buffer === worker.init?.buffer) {
		if (value === STOP) stopStores++;
		else coverageStores++;
	}
	return store(array, index, value as number);
}) as typeof Atomics.store;
Atomics.compareExchange = ((array: Int32Array, index: number, expected: number, next: number) => {
	if (index === CONTROL.request && array.buffer === worker.init?.buffer) claims++;
	return exchange(array, index, expected, next);
}) as typeof Atomics.compareExchange;
Atomics.wait = ((array: Int32Array, index: number, expected: number, timeout?: number) => {
	if (index === CONTROL.request && array.buffer === worker.init?.buffer) waits++;
	return wait(array, index, expected, timeout);
}) as typeof Atomics.wait;
Atomics.notify = ((array: Int32Array, index: number, count?: number) => {
	if (index === CONTROL.request && array.buffer === worker.init?.buffer) {
		if (Atomics.load(array, index) === STOP) stopNotifies++;
		else coverageNotifies++;
	}
	return notify(array, index, count);
}) as typeof Atomics.notify;

const warnings: unknown[] = [];
registerLogSink(({ message, context }) => {
	if (message === "ui.loop-blocked") warnings.push(context);
});
const watchdog = new LoopWatchdog({
	intervalMs: 150,
	thresholdMs: 250,
	now: () => now,
	cpuNow: () => 0,
	schedule: () => ({ cancel() {}, unref() {} }),
	...(scenario === "implicit" ? {} : { pauseWitness: scenario === "null" ? null : productionPauseWitness }),
});
watchdog.start();
if (scenario !== "null" && scenario !== "implicit" && scenario !== "warming") {
	worker.ready(scenario === "late-first" ? 151 : 0, scenario === "open" ? 600 : 680);
	if (scenario === "stretch") worker.publish(0, 680, [[380, 680]]);
	if (scenario === "torn") Atomics.store(worker.views.record, RECORD.sequence, 3n);
	if (scenario === "failed") worker.dispatchEvent(new Event("error"));
}
stopStores = 0;
stopNotifies = 0;
now = 650;
process.on("exit", () => {
	fs.writeSync(
		1,
		JSON.stringify({
			warnings,
			constructions,
			claims,
			waits,
			coverageStores,
			stopStores,
			coverageNotifies,
			stopNotifies,
		}) + "\n",
	);
});
process.exit(0);
