// Evaluated before the real entry. Stalls this worker's thread on request, as a worker busy in a synchronous native
// call is when it dies: a stall posted on the channel (executor-routing.test.ts and busy-worker-park.test.ts post one)
// blocks this thread for `ms` in `Bun.spawnSync` on a child that creates `marker` and then sleeps. A terminate does not
// interrupt that call, so the thread stops, and the OS closes its descriptors, only after the block. A terminate asked
// for before a thread enters a blocking call skips that call, so the test learns that the thread is blocked from the
// marker, which the child creates only once the thread waits on it. Tests import this module's types only: importing
// it would stall the importing thread too.

/** What a test posts on the channel. */
export interface SubagentStall {
	readonly ms: number;
	/** The file the block creates once this thread is inside it. */
	readonly marker: string;
}

function isStall(value: unknown): value is SubagentStall {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "ms") === "number" &&
		typeof Reflect.get(value, "marker") === "string"
	);
}

const channel = new BroadcastChannel("omp-test-subagent-stall");
channel.addEventListener("message", event => {
	const { data } = event as MessageEvent<unknown>;
	if (!isStall(data)) return;
	Bun.spawnSync(["sh", "-c", ': > "$0" && exec sleep "$1"', data.marker, String(data.ms / 1_000)]);
});
