import { afterAll, afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Probe only: does a turn that an extension message starts after a failed switch_session end? The fixture writes its
// events (session and agent events, provider calls, a state snapshot each second) to GOAL_RPC_PROBE_FILE; this test
// adds the RPC frames it sees. Both sides stamp with performance.timeOrigin + performance.now().
// The longest a turn may take before it counts as hung; the summary checks it against the longest turn that ended.
const BOUND_MS = 20_000;
// A real wait on purpose: the earlier probes started the extension-message turn 3 s after the failed switch.
const GAP_MS = 3000;
// Each other request gets this long; a request that takes longer is recorded, and the probe goes on.
const STEP_MS = 8000;

const now = () => performance.timeOrigin + performance.now();
const endedTurnsMs: number[] = [];
const providerStallsMs: number[] = [];

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop().catch(() => undefined);
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

afterAll(() => {
	const longest = Math.max(0, ...endedTurnsMs);
	console.log(
		`PROBE-SUMMARY ended turns ${endedTurnsMs.length}, longest ${longest.toFixed(1)} ms; ` +
			`stalled provider calls (ended by abort or release) ${providerStallsMs.map(ms => ms.toFixed(1)).join(", ")} ms; ` +
			`bound ${BOUND_MS} ms, ${BOUND_MS > longest ? "longer" : "NOT longer"} than the longest ended turn`,
	);
});

type Scenario = "failed switch, then the turn 3 s later" | "failed switch, then the turn at once" | "no failed switch";

async function probeScenario(scenario: Scenario): Promise<boolean> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-failed-switch-turn-probe-"));
	const probeFile = path.join(directory, "probe.jsonl");
	const own: string[] = [];
	const note = (event: string, data: Record<string, unknown> = {}) => {
		const line = JSON.stringify({ t: now(), side: "test", event, ...data });
		own.push(line);
		console.log(`PROBE-LIVE ${scenario}: ${line}`);
	};
	// Races one request against `ms`; a timeout or rejection is recorded, not thrown, so the trace is always printed.
	const step = async <T>(label: string, request: Promise<T>, ms = STEP_MS): Promise<{ value?: T; ok: boolean }> => {
		const timer = Promise.withResolvers<"timeout">();
		const handle = setTimeout(() => timer.resolve("timeout"), ms);
		try {
			const outcome = await Promise.race([
				request.then(
					value => ({ value }),
					(error: unknown) => ({ error }),
				),
				timer.promise,
			]);
			if (outcome === "timeout") {
				note(`${label}: no answer within ${ms} ms`);
				return { ok: false };
			}
			if ("error" in outcome) {
				note(`${label}: rejected`, { error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) });
				return { ok: false };
			}
			note(`${label}: answered`);
			return { value: outcome.value, ok: true };
		} finally {
			clearTimeout(handle);
		}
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
	let agentEnds = 0;
	const agentEnded: Array<() => void> = [];
	let ended = false;
	try {
		await step("start", rpc.start());
		rpc.onEvent(event => {
			if (event.type === "agent_start") note("rpc frame agent_start");
			if (event.type === "agent_end") {
				agentEnds++;
				note("rpc frame agent_end", { agentEnds });
				for (const resolve of agentEnded.splice(0)) resolve();
			}
			if (event.type === "message_start" && event.message.role === "custom") {
				note("rpc frame message_start", { customType: event.message.customType });
			}
		});
		rpc.onSessionSettled(() => note("rpc frame session_settled"));
		rpc.onPromptResult(result => note("rpc frame prompt_result", { id: result.id, status: result.status }));
		const nextAgentEnd = () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			agentEnded.push(resolve);
			return promise;
		};
		const started = Promise.withResolvers<void>();
		const offStarted = rpc.onEvent(event => {
			if (event.type === "agent_start") started.resolve();
		});
		await step("goal create", rpc.goal("create", { objective: "long task" }));
		await step("the goal's first continuation turn starts", started.promise);
		offStarted();

		if (scenario === "no failed switch") {
			const releasedEnd = nextAgentEnd();
			note("test releases the stalled turn (/goaltest-release)");
			await step("/goaltest-release prompt", rpc.promptAndWait("/goaltest-release", undefined, STEP_MS));
			await step("the released turn's agent_end", releasedEnd);
		} else {
			const broken = path.join(directory, "not-a-session.jsonl");
			await Bun.write(broken, "not a session\n");
			note("test sends switch_session");
			await step("switch_session", rpc.switchSession({ sessionPath: broken }));
		}
		if (scenario !== "failed switch, then the turn at once") await Bun.sleep(GAP_MS);

		const wakeEnd = nextAgentEnd();
		note("test sends /goaltest-wake");
		const wakeAnswer = step("/goaltest-wake prompt answer", rpc.promptAndWait("/goaltest-wake", undefined, BOUND_MS), BOUND_MS);
		ended = (await step("the extension-message turn's agent_end", wakeEnd, BOUND_MS)).ok;
		await wakeAnswer;
		const state = await step("get_state", rpc.getState());
		if (state.value) {
			const { isStreaming, isSettled, sessionId } = state.value;
			note("get_state", { isStreaming, isSettled, sessionId });
		}
		return ended;
	} finally {
		const child = await Bun.file(probeFile)
			.text()
			.then(
				text => text.split("\n").filter(line => line.length > 0),
				() => [] as string[],
			);
		const events = [...own, ...child].map(line => JSON.parse(line) as { t: number } & Record<string, unknown>);
		events.sort((a, b) => a.t - b.t);
		const t0 = events.length > 0 ? events[0].t : 0;
		let turnStart: number | undefined;
		const turnMs: number[] = [];
		for (const { t, ...rest } of events) {
			if (rest.side === "child" && rest.event === "session agent_start") turnStart = t;
			if (rest.side === "child" && rest.event === "session agent_end" && turnStart !== undefined) {
				const ms = Number((t - turnStart).toFixed(1));
				rest.turnMs = ms;
				turnMs.push(ms);
				turnStart = undefined;
			}
			if (rest.event === "provider stalled call ends" && typeof rest.ms === "number") providerStallsMs.push(rest.ms);
			console.log(`PROBE ${scenario}: +${(t - t0).toFixed(1)}ms ${JSON.stringify(rest)}`);
		}
		// The first ended turn of each scenario is the stalled one (ended by abort or release): not a provider turn.
		endedTurnsMs.push(...turnMs.slice(1));
		console.log(`PROBE ${scenario}: the extension-message turn ${ended ? "ended" : "did NOT end"} within ${BOUND_MS} ms`);
	}
}

test("probe: an extension-message turn 3 s after a failed switch_session", async () => {
	await probeScenario("failed switch, then the turn 3 s later");
}, 60_000);

test("control: the same turn right after a failed switch_session, with no gap", async () => {
	expect(await probeScenario("failed switch, then the turn at once")).toBe(true);
}, 60_000);

test("control: the same turn 3 s after the stalled turn is released, with no failed switch", async () => {
	expect(await probeScenario("no failed switch")).toBe(true);
}, 60_000);
