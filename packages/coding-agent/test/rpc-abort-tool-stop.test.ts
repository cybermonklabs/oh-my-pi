import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient, RpcCommandError } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const fixture = path.join(import.meta.dir, "fixtures", "bash-tool-stop-rpc-agent.ts");
/** A Bash tool command that ignores its cancel: writes `ready`, runs until `release` exists, then writes `completed`. */
const HELD = ": > ready; until [[ -e release ]]; do sleep 0.05; done; printf done > completed # ignores-cancel";
/** What an answer names the held command by: its text, clipped. */
const HELD_NAME = ": > ready; until [[ -e release ]]";

let directory: string;
let client: RpcClient;
/** The event types the session sent, for the message of a row that fails. */
let events: string[];

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-abort-tool-stop-"));
	client = new RpcClient({
		command: [process.execPath, fixture],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	events = [];
	client.onEvent(event => {
		events.push(event.type);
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
		if (performance.now() >= deadline) {
			throw new Error(
				`the tool's command did not write ${name}; events: ${events.join(",")}; stderr: ${client.getStderr().slice(-2000)}`,
			);
		}
		await Bun.sleep(20);
	}
}

test("a general abort fails with stop_unconfirmed while a Bash tool call it stopped may still run", async () => {
	// Control: a tool command that its cancel stops is a confirmed stop.
	await client.prompt("<cmd>: > control-ready; sleep 600</cmd>");
	await waitFor("control-ready");
	await client.abort();

	await client.prompt(`<cmd>${HELD}</cmd>`);
	await waitFor("ready");
	const error = await rejectionOf(client.abort());
	const completedAtAnswer = await Bun.file(path.join(directory, "completed")).exists();
	console.error(
		`tool abort: ${error instanceof Error ? error.message : String(error)}; completed=${completedAtAnswer}`,
	);
	expect(error).toBeInstanceOf(RpcCommandError);
	expect(error).toMatchObject({ code: "stop_unconfirmed" });
	expect((error as RpcCommandError).message).toContain(HELD_NAME);
	expect(completedAtAnswer).toBe(false);

	// Once the command really ended, its stop is confirmed: an abort succeeds again.
	await Bun.write(path.join(directory, "release"), "");
	await waitFor("completed");
	await withTimeout(
		(async () => {
			for (;;) {
				const outcome = await client.abort().then(
					() => "stopped",
					(failure: unknown) => failure,
				);
				if (outcome === "stopped") return;
				await Bun.sleep(50);
			}
		})(),
		15_000,
		"an abort kept failing after the tool's command ended",
	);
}, 60_000);
