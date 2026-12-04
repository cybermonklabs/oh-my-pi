import { afterEach, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Probe only: the order of goal-loop events after a switch_session that stops a continuation turn and then fails to
// load, and after one turn nobody prompted. The child writes its events to GOAL_RPC_PROBE_FILE; this test prints its
// own as they happen, then every event of both sides sorted by stamp (process.hrtime.bigint() of each process).
// A real wait on purpose: the probe records whether a continuation turn starts within this bound, which no event signals.
const BOUND_MS = 3000;
// Each awaited request gets this long; a request that takes longer is recorded as timed out and the probe goes on.
const STEP_MS = 8000;

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop().catch(() => undefined);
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
		const line = JSON.stringify({ t: process.hrtime.bigint().toString(), side: "test", phase, event, ...data });
		own.push(line);
		console.log(`PROBE-LIVE ${line}`);
	};
	// Races one request against STEP_MS; a timeout is recorded, not thrown, so the trace is always printed.
	const step = async <T>(label: string, request: Promise<T>): Promise<T | undefined> => {
		const timer = Promise.withResolvers<"timeout">();
		const handle = setTimeout(() => timer.resolve("timeout"), STEP_MS);
		try {
			const outcome = await Promise.race([
				request.then(
					value => ({ value }),
					(error: unknown) => ({ error }),
				),
				timer.promise,
			]);
			if (outcome === "timeout") {
				note(`${label}: no answer within ${STEP_MS} ms`);
				return undefined;
			}
			if ("error" in outcome) {
				note(`${label}: rejected`, { error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) });
				return undefined;
			}
			note(`${label}: answered`);
			return outcome.value;
		} finally {
			clearTimeout(handle);
		}
	};
	const continuationMessages = async () => {
		const messages = await step("get_messages", rpc.getMessages());
		return messages?.filter(m => m.role === "custom" && m.customType === "goal-continuation").length;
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
	try {
		await step("start", rpc.start());
		rpc.onEvent(event => {
			if (event.type === "agent_start" || event.type === "agent_end") note(`rpc frame ${event.type}`);
			if (event.type === "message_start") {
				const message = event.message;
				note("rpc frame message_start", {
					role: message.role,
					customType: "customType" in message ? message.customType : undefined,
				});
			}
		});
		rpc.onSessionSettled(() => note("rpc frame session_settled"));
		rpc.onPromptResult(result => note("rpc frame prompt_result", { id: result.id, status: result.status }));
		const started = Promise.withResolvers<void>();
		const offStarted = rpc.onEvent(event => {
			if (event.type === "agent_start") started.resolve();
		});
		await step("goal create", rpc.goal("create", { objective: "long task" }));
		await step("first continuation turn's agent_start", started.promise);
		offStarted();
		const broken = path.join(directory, "not-a-session.jsonl");
		await Bun.write(broken, "not a session\n");

		phase = "switch";
		note("test sends switch_session");
		await step("switch_session", rpc.switchSession({ sessionPath: broken }));
		await Bun.sleep(BOUND_MS);
		note(`test: ${BOUND_MS} ms bound after the switch_session answer ends`, {
			continuationMessages: await continuationMessages(),
		});

		phase = "wake";
		note("test sends /goaltest-wake");
		await step("/goaltest-wake prompt", rpc.promptAndWait("/goaltest-wake", undefined, STEP_MS));
		await Bun.sleep(BOUND_MS);
		note(`test: ${BOUND_MS} ms bound after the wake answer ends`, {
			continuationMessages: await continuationMessages(),
		});
	} finally {
		const child = await Bun.file(probeFile)
			.text()
			.then(
				text => text.split("\n").filter(line => line.length > 0),
				() => [] as string[],
			);
		const events = [...own, ...child].map(line => JSON.parse(line) as { t: string } & Record<string, unknown>);
		events.sort((a, b) => (BigInt(a.t) < BigInt(b.t) ? -1 : BigInt(a.t) > BigInt(b.t) ? 1 : 0));
		const t0 = events.length > 0 ? BigInt(events[0].t) : 0n;
		console.log(`PROBE ${child.length} child events, ${own.length} test events`);
		for (const { t, ...rest } of events) {
			console.log(`PROBE t=${t} +${(Number(BigInt(t) - t0) / 1e6).toFixed(3)}ms ${JSON.stringify(rest)}`);
		}
	}
}, 60_000);
