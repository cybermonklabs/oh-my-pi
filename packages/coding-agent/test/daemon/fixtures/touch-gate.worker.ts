/**
 * Posts whether a worker thread of the test runner is kept from the user's daemon, and whether a bash or eval step
 * there would get a file-touch route. It asks for the route only once the gate holds: without the gate, the call would
 * start the user's daemon.
 */
import { testRunnerWithoutDaemonDir } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { openDaemonTouch } from "@oh-my-pi/pi-coding-agent/daemon/touch-client";

declare const self: Worker;

const gated = testRunnerWithoutDaemonDir();
const opened = gated ? (await openDaemonTouch("worker-step")) !== undefined : undefined;
self.postMessage({ gated, opened });
