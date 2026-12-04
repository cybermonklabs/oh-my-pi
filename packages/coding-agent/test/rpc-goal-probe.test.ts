import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

// Probe only: the order of goal-loop events after a switch_session that stops a continuation turn and then fails to
// load, and after one turn nobody prompted. The child writes its events to GOAL_RPC_PROBE_FILE; this test adds its own
// and prints both, each stamped with process.hrtime.bigint() of its own process.
// A real wait on purpose: the probe records whether a continuation turn starts within this bound, which no event signals.
const BOUND_MS = 3000;

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

test("probe: goal-loop events after a failed switch_session, then after an unprompted turn", async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-goal-probe-"));
	const probeFile = path.join(directory, "probe.jsonl");
	const own: string[] = [];
	let phase = "setup";
	const note = (event: string, data: Record<string, unknown> = {}) => {
		own.push(JSON.stringify({ t: process.hrtime.bigint().toString(), side: "test", phase, event, ...data }));
	};
	const rpc = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd: directory,
		env: {
			PI_CODING_AGENT_DIR: directory,
			PI_NO_TITLE: "1",
			GOAL_RPC_CONTINUATION: "1",
			GOAL_RPC_SCRIPT: "slow-idle",
			GOAL_RPC_PLAN: "0",
			GOAL_RPC_PERSIST: "1",
			GOAL_RPC_RESTRICT: "0",
			GOAL_RPC_PROBE_FILE: probeFile,
		},
	});
	client = rpc;
	await rpc.start();
	const continuations = async () =>
		(await rpc.getMessages()).filter(m => m.role === "custom" && m.customType === "goal-continuation").length;
	rpc.onEvent(event => {
		if (event.type === "agent_start" || event.type === "agent_end") note(`rpc frame ${event.type}`);
	});
	rpc.onSessionSettled(() => note("rpc frame session_settled"));
	const started = Promise.withResolvers<void>();
	const offStarted = rpc.onEvent(event => {
		if (event.type === "agent_start") started.resolve();
	});
	await rpc.goal("create", { objective: "long task" });
	await withTimeout(started.promise, 10_000, "Continuation turn never started");
	offStarted();
	const broken = path.join(directory, "not-a-session.jsonl");
	await Bun.write(broken, "not a session\n");

	phase = "switch";
	note("test sends switch_session");
	const failure = await rpc.switchSession({ sessionPath: broken }).then(
		() => undefined,
		(error: unknown) => error,
	);
	note("test gets the switch_session response", {
		error: failure instanceof Error ? failure.message : String(failure),
	});
	await Bun.sleep(BOUND_MS);
	note(`test: ${BOUND_MS} ms bound after the response ends`, { continuationMessages: await continuations() });

	phase = "wake";
	note("test sends /goaltest-wake");
	await rpc.promptAndWait("/goaltest-wake");
	note("test gets the /goaltest-wake result");
	await Bun.sleep(BOUND_MS);
	note(`test: ${BOUND_MS} ms bound after the wake result ends`, { continuationMessages: await continuations() });

	const child = (await Bun.file(probeFile).text()).split("\n").filter(line => line.length > 0);
	const events = [...own, ...child].map(line => JSON.parse(line) as { t: string } & Record<string, unknown>);
	events.sort((a, b) => (BigInt(a.t) < BigInt(b.t) ? -1 : BigInt(a.t) > BigInt(b.t) ? 1 : 0));
	const t0 = BigInt(events[0].t);
	for (const { t, ...rest } of events) {
		const ms = Number(BigInt(t) - t0) / 1e6;
		console.log(`PROBE t=${t} +${ms.toFixed(3)}ms ${JSON.stringify(rest)}`);
	}
	expect(child.length).toBeGreaterThan(0);
}, 30_000);
