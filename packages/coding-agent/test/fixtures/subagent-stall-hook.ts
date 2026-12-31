const channel = new BroadcastChannel("omp-test-subagent-stall");
channel.addEventListener("message", event => {
	const { data } = event as MessageEvent<{ id: string; gate: SharedArrayBuffer }>;
	if (!(data?.gate instanceof SharedArrayBuffer)) return;
	channel.postMessage(data.id);
	Atomics.wait(new Int32Array(data.gate), 0, 0, 15_000);
});
