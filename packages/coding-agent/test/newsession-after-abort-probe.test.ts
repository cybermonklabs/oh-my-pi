import { afterAll, afterEach, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Probe only: after an RPC new_session that throws after it stopped the agent and before the new session is in place,
// does the session still answer a prompt? The child writes its session and agent events to GOAL_RPC_PROBE_FILE; this
// test adds the RPC frames and answers it sees. Both sides stamp with performance.timeOrigin + performance.now().
// How long a prompt may take before it counts as unanswered; the summary checks it against the longest answered turn.
const BOUND_MS = 15_000;
// Each other request gets this long; a request that takes longer is recorded, and the probe goes on.
const STEP_MS = 8000;

const now = () => performance.timeOrigin + performance.now();
const answeredTurnsMs: number[] = [];

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop().catch(() => undefined);
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

afterAll(() => {
	const longest = Math.max(0, ...answeredTurnsMs);
	console.log(
		`PROBE-SUMMARY answered prompts ${answeredTurnsMs.length}, longest ${longest.toFixed(1)} ms; bound ${BOUND_MS} ms, ` +
			`${BOUND_MS > longest ? "longer" : "NOT longer"} than the longest answered prompt`,
	);
});

type Scenario = "new_session throws after abort()" | "control: new_session succeeds";

async function probeScenario(scenario: Scenario): Promise<void> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-newsession-probe-"));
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
		const started = now();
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
			note(`${label}: answered`, { ms: Number((now() - started).toFixed(1)) });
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
			GOAL_RPC_CONTINUATION: "0",
			GOAL_RPC_SCRIPT: "idle",
			GOAL_RPC_PLAN: "0",
			GOAL_RPC_PERSIST: "1",
			GOAL_RPC_RESTRICT: "0",
			GOAL_RPC_MEMORY: "mnemopi",
			GOAL_RPC_PROBE_FILE: probeFile,
		},
	});
	client = rpc;
	const prompt = async (label: string, text: string) => {
		const started = now();
		const answer = await step(label, rpc.promptAndWait(text, undefined, BOUND_MS), BOUND_MS);
		if (answer.ok) answeredTurnsMs.push(now() - started);
		return answer.ok;
	};
	try {
		await step("start", rpc.start());
		rpc.onEvent(event => {
			if (event.type === "agent_start" || event.type === "agent_end") note(`rpc frame ${event.type}`);
			if (event.type === "message_end") note("rpc frame message_end", { role: event.message.role });
		});
		rpc.onPromptResult(result => note("rpc frame prompt_result", { id: result.id, status: result.status }));
		await prompt("first prompt", "first");
		const before = await step("get_state before new_session", rpc.getState());
		note("state before new_session", { sessionId: before.value?.sessionId, isStreaming: before.value?.isStreaming });
		if (scenario === "new_session throws after abort()") {
			await step("arm the failing prompt rebuild", rpc.promptAndWait("/goaltest-fail-next-session-prompt"));
		}
		note("test sends new_session");
		await step("new_session", rpc.newSession());
		const after = await step("get_state after new_session", rpc.getState());
		note("state after new_session", {
			sessionId: after.value?.sessionId,
			isStreaming: after.value?.isStreaming,
			isSettled: after.value?.isSettled,
		});
		const answered = await prompt("second prompt", "second");
		const last = await step("get_state after the second prompt", rpc.getState());
		note("state after the second prompt", {
			sessionId: last.value?.sessionId,
			isStreaming: last.value?.isStreaming,
			isSettled: last.value?.isSettled,
		});
		const messages = await step("get_messages", rpc.getMessages());
		note("messages", { roles: messages.value?.map(message => message.role) });
		note(`the second prompt was ${answered ? "answered" : "NOT answered"} within ${BOUND_MS} ms`);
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
		for (const { t, ...rest } of events) console.log(`PROBE ${scenario}: +${(t - t0).toFixed(1)}ms ${JSON.stringify(rest)}`);
	}
}

test("probe: a prompt after an RPC new_session that throws after it stopped the agent", async () => {
	await probeScenario("new_session throws after abort()");
}, 60_000);

test("control: a prompt after an RPC new_session that succeeds", async () => {
	await probeScenario("control: new_session succeeds");
}, 60_000);
