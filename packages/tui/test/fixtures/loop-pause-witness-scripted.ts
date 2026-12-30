import { CONTROL, type PauseWitnessInit, RECORD, witnessViews } from "../../src/loop-pause-witness";

const load = Atomics.load;
const store = Atomics.store;
const micros = (ms: number) => BigInt(Math.round(ms * 1000));

export const workerGlobal = globalThis as unknown as {
	Worker: (...args: ConstructorParameters<typeof Worker>) => Worker;
};

export class ScriptedWorker extends EventTarget {
	init!: PauseWitnessInit;
	terminated = 0;

	postMessage(init: PauseWitnessInit) {
		this.init = init;
	}
	unref() {}
	terminate() {
		this.terminated++;
	}
	get views() {
		return witnessViews(this.init.buffer);
	}
	publish(first: number, last: number, stretches: readonly (readonly [number, number])[] = []) {
		const { record } = this.views;
		const sequence = load(record, RECORD.sequence);
		store(record, RECORD.sequence, sequence + 1n);
		store(record, RECORD.first, micros(first));
		store(record, RECORD.last, micros(last));
		store(record, RECORD.evictedEnd, -1n);
		store(record, RECORD.head, 0n);
		store(record, RECORD.count, BigInt(stretches.length));
		stretches.forEach(([start, end], index) => {
			store(record, RECORD.stretches + index * 2, micros(start));
			store(record, RECORD.stretches + index * 2 + 1, micros(end));
		});
		store(record, RECORD.sequence, sequence + 2n);
	}
	reply(first: number, overrides: Record<string, unknown> = {}) {
		this.dispatchEvent(
			new MessageEvent("message", {
				data: { type: "ready", version: 1, route: "direct", first: micros(first), ...overrides },
			}),
		);
	}
	ready(first: number, last = first) {
		this.publish(first, last);
		store(this.views.control, CONTROL.published, 1);
		this.reply(first);
	}
}
