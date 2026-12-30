import * as fs from "node:fs";
import * as threads from "node:worker_threads";
import {
	CONTROL,
	type PauseWitnessInit,
	runPauseWitnessHeartbeat,
	STOP,
	witnessViews,
} from "../../src/loop-pause-witness";

const port = threads.parentPort;
if (!port) throw new Error("controlled heartbeat fixture requires a worker parent port");

port.once("message", (init: PauseWitnessInit & { testBuffer: SharedArrayBuffer; samples: number[] | null }) => {
	const testState = new Int32Array(init.testBuffer);
	const threadId = Number(fs.readlinkSync("/proc/thread-self").split("/").at(-1));
	Atomics.store(testState, 0, threadId);
	if (!init.samples) {
		setInterval(() => {}, 1000);
		return;
	}

	const { control } = witnessViews(init.buffer);
	const samples = init.samples;
	let count = 0;
	runPauseWitnessHeartbeat(
		init,
		"direct",
		message => {
			port.postMessage(message);
			while (Atomics.load(testState, 1) === 0 && Atomics.load(control, CONTROL.request) !== STOP) {
				Atomics.wait(testState, 1, 0, 10);
			}
		},
		() => {
			while (count > Atomics.load(testState, 1)) {
				if (Atomics.load(control, CONTROL.request) === STOP) return samples[count - 1];
				Atomics.wait(testState, 1, Atomics.load(testState, 1), 10);
			}
			return samples[count++];
		},
	);
	Atomics.store(testState, 2, Atomics.load(control, CONTROL.request));
	process.exit(0);
});
