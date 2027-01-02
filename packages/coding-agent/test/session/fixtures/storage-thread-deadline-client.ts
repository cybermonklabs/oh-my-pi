/**
 * A Bun worker that is one client of a session storage thread, as a subagent worker is, and makes synchronous
 * store calls on it. The test on the other end plays the storage thread, so it decides how long each call waits
 * for its reply. Used by `storage-thread-sync-deadline.test.ts`.
 *
 * It answers one `{ type: "called" }` per call with the call's outcome and the value of the shared death word
 * after it, so the test reads whether a missed deadline alone made the thread "dead".
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";

declare const self: Worker;

interface Open {
	type: "open";
	ends: StorageClientEnds;
	capabilities: StorageCapabilities;
	syncTimeoutMs?: number;
	syncProbeMs?: number;
}

interface Call {
	type: "call";
	path: string;
	label: string;
}

let storage: RemoteSessionStorage | undefined;
let death: Int32Array | undefined;
/** The error of a sync failure, which the host would turn into the process's death. */
let syncFailures = 0;

self.addEventListener("message", (event: MessageEvent) => {
	const data = event.data as Open | Call;
	if (data.type === "open") {
		death = new Int32Array(data.ends.death);
		storage = new RemoteSessionStorage(data.ends, data.capabilities, {
			onSyncFailure: error => {
				syncFailures++;
				return error;
			},
			syncTimeoutMs: data.syncTimeoutMs,
			syncProbeMs: data.syncProbeMs,
		});
		self.postMessage({ type: "opened" });
		return;
	}
	const started = Date.now();
	let ok = false;
	let value: unknown;
	let error: { name: string; message: string } | undefined;
	try {
		value = storage?.existsSync(data.path);
		ok = true;
	} catch (err) {
		error = err instanceof Error ? { name: err.name, message: err.message } : { name: "?", message: String(err) };
	}
	self.postMessage({
		type: "called",
		label: data.label,
		ok,
		value,
		error,
		ms: Date.now() - started,
		death: death ? Atomics.load(death, 0) : -1,
		syncFailures,
	});
});
