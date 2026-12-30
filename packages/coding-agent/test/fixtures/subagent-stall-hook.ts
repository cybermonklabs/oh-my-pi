// An acknowledgement lets the parent start a retirement while this thread cannot dispatch its next message.
const channel = new BroadcastChannel("omp-test-subagent-stall");
channel.addEventListener("message", event => {
	const { data } = event as MessageEvent<number | { id: string; gate: SharedArrayBuffer }>;
	if (typeof data === "number") {
		channel.postMessage("stalled");
		Bun.sleepSync(data);
	} else if (data?.gate instanceof SharedArrayBuffer) {
		channel.postMessage(data.id);
		Atomics.wait(new Int32Array(data.gate), 0, 0, 15_000);
	}
});
