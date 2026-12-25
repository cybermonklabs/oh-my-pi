/**
 * A worker thread with the subagent worker's unhandled-rejection handler (session/transition-refusal.ts) that drops a
 * refused session transition's derived rejection (`dropped`), or an unrelated rejection (`unrelated`), then posts
 * `ALIVE` if it is still running. Run by session-transition-admission.test.ts.
 */
import { parentPort, workerData } from "node:worker_threads";
import { SessionTransitionReentryError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { installWorkerRefusalHandling } from "@oh-my-pi/pi-coding-agent/session/transition-refusal";

installWorkerRefusalHandling();
const mode = (workerData as { mode?: string } | undefined)?.mode === "unrelated" ? "unrelated" : "dropped";
if (mode === "dropped") {
	// A caller's async wrapper around a refused transition, dropped: its promise rejects with nothing handling it.
	void (async () => {
		throw new SessionTransitionReentryError("start a new session");
	})();
} else {
	void Promise.reject(new Error("unrelated rejection"));
}
setTimeout(() => parentPort?.postMessage("ALIVE"), 200);
