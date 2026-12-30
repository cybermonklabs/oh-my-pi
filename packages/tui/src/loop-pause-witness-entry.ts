import * as threads from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type PauseWitnessInit, runPauseWitnessHeartbeat } from "./loop-pause-witness";

const port = threads.parentPort;
if (!port) throw new Error("loop-pause witness requires a worker parent port");

const inbox = consumeWorkerInbox();
const route = inbox ? "cli-inbox" : "direct";
function receive(init: PauseWitnessInit): void {
	// Let the CLI's lazy module finish evaluating before entering the blocking heartbeat loop.
	setImmediate(() => {
		runPauseWitnessHeartbeat(
			init,
			route,
			message => port?.postMessage(message),
			() => performance.now(),
		);
		process.exit(0);
	});
}
if (inbox) inbox.bind(message => receive(message as PauseWitnessInit));
else port.once("message", receive);
