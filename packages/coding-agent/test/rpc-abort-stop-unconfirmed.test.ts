/**
 * Contract: every RPC abort (`abort`, `abort_bash`, `abort_and_prompt`, `abort_and_restore_queue`,
 * `abort_and_deliver_queue`) answers "stopped" only once each manual bash run's end is confirmed. While one is not (the shell gave up on it
 * with no word of its end, so it may still run), each fails with code `stop_unconfirmed`, naming the
 * command, and a retry fails the same way: the state belongs to the run, not to the request. A run already
 * reported unconfirmed is never waited for again: a later abort answers at once.
 *
 * The fixture's `# abandoned-stop` command runs natively and goes on after its cancel, while the run's
 * promise ends with the shell's "no word of its end" result. Each row holds that command until the answer
 * has come, and reads the command's own `completed` marker at that moment, so an answer of success there
 * is an answer given while the command still ran. Each row's control is the same request with no such
 * command (it succeeds), so a row cannot pass by failing every abort.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient, RpcCommandError } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const fixture = path.join(import.meta.dir, "fixtures", "stop-unconfirmed-rpc-agent.ts");
/** Writes `ready`, runs until the test writes `release`, then writes `completed`. */
const HELD = ": > ready; until [[ -e release ]]; do sleep 0.05; done; printf done > completed # abandoned-stop";
/** What an answer names the held command by: its text, clipped. */
const HELD_NAME = ": > ready; until [[ -e release ]]";

let directory: string;
let client: RpcClient;

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-stop-unconfirmed-"));
	client = new RpcClient({
		command: [process.execPath, fixture],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	await client.start();
});

afterEach(async () => {
	await Bun.write(path.join(directory, "release"), "");
	await client.stop();
	await removeWithRetries(directory);
});

async function waitFor(name: string): Promise<void> {
	const file = Bun.file(path.join(directory, name));
	const deadline = performance.now() + 15_000;
	// The marker is written by the command the separate RPC process runs.
	while (!(await file.exists())) {
		if (performance.now() >= deadline) throw new Error(`the held command did not write ${name}`);
		await Bun.sleep(20);
	}
}

/**
 * Starts the held command and, once it is running, hands back the promise of its result, wrapped: an async
 * function that returned the promise itself would adopt it, and its caller would wait for the command to end.
 */
async function startHeld(): Promise<{ run: ReturnType<RpcClient["bash"]> }> {
	const run = client.bash(HELD);
	void run.catch(() => undefined);
	await waitFor("ready");
	return { run };
}

/** Whether the held command had really ended (its marker), read at the moment an answer came. */
function completed(): Promise<boolean> {
	return Bun.file(path.join(directory, "completed")).exists();
}

/** Lets the held command end, and waits until it has. */
async function release(): Promise<void> {
	await Bun.write(path.join(directory, "release"), "");
	await waitFor("completed");
}

/** The `stop_unconfirmed` failure of `request`: fails the row on success or any other failure. */
async function stopUnconfirmed(request: Promise<unknown>): Promise<RpcCommandError> {
	const error = await rejectionOf(request);
	expect(error).toBeInstanceOf(RpcCommandError);
	expect(error).toMatchObject({ code: "stop_unconfirmed" });
	return error as RpcCommandError;
}

function userTexts(messages: AgentMessage[]): string[] {
	return messages
		.filter(message => message.role === "user")
		.map(message =>
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		);
}

/** Waits until the session transcript holds a user turn `text`. */
async function recorded(text: string): Promise<void> {
	await withTimeout(
		(async () => {
			while (!userTexts(await client.getMessages()).includes(text)) await Bun.sleep(50);
		})(),
		15_000,
		`the transcript never recorded the user turn ${JSON.stringify(text)}`,
	);
}

/** Waits until no turn streams: a delivered queue's continuation has answered. */
async function idle(): Promise<void> {
	await withTimeout(
		(async () => {
			while ((await client.getState()).isStreaming) await Bun.sleep(50);
		})(),
		15_000,
		"the session never stopped streaming",
	);
}

/** Starts a turn that streams until aborted, and waits until it streams. */
async function holdTurn(text: string): Promise<void> {
	const started = Promise.withResolvers<void>();
	const unsubscribe = client.onEvent(event => {
		if (event.type === "agent_start") started.resolve();
	});
	try {
		await client.prompt(`hold the turn: ${text}`);
		await withTimeout(started.promise, 15_000, "the held turn never started streaming");
	} finally {
		unsubscribe();
	}
}

test("a general abort fails with stop_unconfirmed, naming the command, while it may still run", async () => {
	expect((await client.bash("printf control")).output).toBe("control");
	// Control: that command ended, so its stop is confirmed.
	await client.abort();

	const { run } = await startHeld();
	const error = await stopUnconfirmed(client.abort());
	const endedAtAnswer = await completed();
	const result = await run;
	console.error(`general abort: ${JSON.stringify(error.message)}; command ended at the answer=${endedAtAnswer}`);
	expect(endedAtAnswer).toBe(false);
	expect(result.stopUnconfirmed).toBe(true);
	expect(error.message).toContain(HELD_NAME);
	expect(error.message).toContain("the shell gave no word that it ended");
	expect(error.message).toContain("until the session restarts");
	await release();
}, 30_000);

test("a retried abort_bash fails again while the run's end is not confirmed", async () => {
	expect((await client.bash("printf control")).output).toBe("control");
	// Control: that command ended, so its stop is confirmed.
	await client.abortBash();

	const { run } = await startHeld();
	const first = await stopUnconfirmed(client.abortBash());
	const result = await run;
	const retry = await stopUnconfirmed(client.abortBash());
	const endedAtRetry = await completed();
	console.error(`abort_bash: ${JSON.stringify(first.message)}; retry ${JSON.stringify(retry.message)}`);
	expect(endedAtRetry).toBe(false);
	expect(result.stopUnconfirmed).toBe(true);
	expect(retry.message).toContain(HELD_NAME);
	await release();
	// The command has ended now, but the shell gave no word of it: nothing confirms it in this session.
	expect((await stopUnconfirmed(client.abortBash())).message).toContain("until the session restarts");
}, 30_000);

/**
 * The most a later abort may take once the only run left is one already reported unconfirmed. Nothing is
 * waited for then: the E9 base answered such an abort in 0-1 ms and round 8 in 5003 ms (the full stop
 * bound, `ABORT_STOP_WAIT_MS`, paid again for the same run). 1 s is far from both.
 */
const ANSWER_AT_ONCE_MS = 1_000;

/** The request's answer (`success` or its error code) and how long it took. */
async function timed(request: Promise<unknown>): Promise<{ code: string; ms: number }> {
	const started = performance.now();
	const code = await request.then(
		() => "success",
		(error: { code?: string; message?: string }) => error.code ?? `error: ${error.message}`,
	);
	return { code, ms: Math.round(performance.now() - started) };
}

test("a run already reported unconfirmed costs a later abort no wait, and the abort still ends a turn at once", async () => {
	expect((await client.bash("printf control")).output).toBe("control");
	// Control: an abort after a command that ended answers at once, so the clock can read "fast" here.
	const control = await timed(client.abort());

	const run = client.bash(": # never-ends");
	void run.catch(() => undefined);
	await waitFor("ready");
	// The first stop of the run is the one that waits the stop bound.
	const first = await timed(client.abortBash());
	const result = await run;
	const second = await timed(client.abort());
	const third = await timed(client.abort());
	const bashAgain = await timed(client.abortBash());
	// Esc on a model turn: the turn ends at once; the run only shapes the answer.
	await holdTurn("after the runaway");
	const esc = await timed(client.abort());
	const streamingAfterEsc = (await client.getState()).isStreaming;
	console.error(
		`abort latency: ${JSON.stringify({ control, first, stopUnconfirmed: result.stopUnconfirmed, second, third, bashAgain, esc, streamingAfterEsc })}`,
	);
	expect(result.stopUnconfirmed).toBe(true);
	expect(control).toMatchObject({ code: "success" });
	expect(control.ms).toBeLessThan(ANSWER_AT_ONCE_MS);
	expect(first.code).toBe("stop_unconfirmed");
	for (const later of [second, third, bashAgain, esc]) {
		expect(later.code).toBe("stop_unconfirmed");
		expect(later.ms).toBeLessThan(ANSWER_AT_ONCE_MS);
	}
	expect(streamingAfterEsc).toBe(false);
}, 45_000);

test("abort_and_prompt fails with stop_unconfirmed and submits nothing", async () => {
	// Control: with no run whose stop is unconfirmed, the prompt is submitted and recorded.
	await client.abortAndPrompt("control prompt");
	await recorded("control prompt");

	await startHeld();
	const error = await stopUnconfirmed(client.abortAndPrompt("withheld prompt"));
	expect(await completed()).toBe(false);
	expect(error.message).toContain(HELD_NAME);
	// A later prompt runs behind any input submitted before it: once that prompt is recorded, a
	// submitted "withheld prompt" would be in the transcript ahead of it.
	await client.prompt("after the failed abort");
	await recorded("after the failed abort");
	const texts = userTexts(await client.getMessages());
	console.error(`abort_and_prompt: ${JSON.stringify(error.message)}; user turns ${JSON.stringify(texts)}`);
	expect(texts).toEqual(["control prompt", "after the failed abort"]);
	await release();
}, 30_000);

// The restore-queue row below holds a manual bash command while a turn streams, which needs RPC `bash`
// to run beside the turn rather than behind it. This row measures that ordering alone: it fails when the
// command waits for the turn to end (the turn streams until aborted, so the wait would never end).
test("a manual bash command runs while a turn still streams", async () => {
	await holdTurn("measure");
	const ran = await withTimeout(
		client.bash("printf during-turn"),
		15_000,
		"the bash command waited for the streaming turn",
	);
	const state = await client.getState();
	console.error(`bash during a turn: output=${JSON.stringify(ran.output)}; streaming after it=${state.isStreaming}`);
	expect(ran.output).toBe("during-turn");
	expect(state.isStreaming).toBe(true);
	// That command ended, so this abort's stop is confirmed.
	await client.abort();
	expect((await client.getState()).isStreaming).toBe(false);
}, 30_000);

test("abort_and_restore_queue fails with stop_unconfirmed and still hands back the withdrawn input", async () => {
	// Control: with no run whose stop is unconfirmed, the withdrawn input is the answer.
	await holdTurn("control");
	await client.steer("control steer");
	expect(await client.abortAndRestoreQueue()).toMatchObject({ steering: [{ text: "control steer" }], followUp: [] });

	await holdTurn("treatment");
	await client.steer("queued steer");
	await client.followUp("queued follow-up");
	await startHeld();
	// The command runs beside the turn (row above): the queue is still the turn's when the abort comes.
	expect(await client.getState()).toMatchObject({ isStreaming: true, queuedMessageCount: 2 });
	const error = await stopUnconfirmed(client.abortAndRestoreQueue());
	expect(await completed()).toBe(false);
	console.error(`abort_and_restore_queue: ${JSON.stringify(error.message)}; data ${JSON.stringify(error.data)}`);
	expect(error.message).toContain(HELD_NAME);
	// The input is withdrawn either way: lost, unless the failure hands it back.
	expect(error.data).toMatchObject({ steering: [{ text: "queued steer" }], followUp: [{ text: "queued follow-up" }] });
	expect((await client.getState()).queuedMessageCount).toBe(0);
	await release();
}, 30_000);

test("abort_and_deliver_queue fails with stop_unconfirmed and still delivers the queued input", async () => {
	// Control: with no run whose stop is unconfirmed, the queue is delivered and the answer is success.
	await holdTurn("control");
	await client.steer("control steer");
	expect(await client.abortAndDeliverQueue()).toBe(true);
	await recorded("control steer");
	await idle();

	await holdTurn("treatment");
	await client.steer("delivered steer");
	await startHeld();
	expect(await client.getState()).toMatchObject({ isStreaming: true, queuedMessageCount: 1 });
	const error = await stopUnconfirmed(client.abortAndDeliverQueue());
	expect(await completed()).toBe(false);
	console.error(`abort_and_deliver_queue: ${JSON.stringify(error.message)}; data ${JSON.stringify(error.data)}`);
	expect(error.message).toContain(HELD_NAME);
	// The abort happened and the queue went on to the model either way: the failure says so.
	expect(error.data).toEqual({ aborted: true });
	await recorded("delivered steer");
	await release();
}, 30_000);
