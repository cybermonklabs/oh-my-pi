/**
 * `navigate_tree` over RPC tells its client about a Bash result the navigation's flush lost, whether or not
 * `abort_branch_summary` cancelled that navigation: without the abort the append's error is the response's error, and
 * with it the cancellation names the lost command and that error. The RPC process, its client and the journal are
 * real; only the store's refusal and the moment of the abort are injected (see `fixtures/lost-bash-rpc-agent.ts`).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const COMMAND = "first Bash command";
const ERROR = "Entry missing-entry not found";

let client: RpcClient | undefined;
let directory: string;

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-lost-bash-"));
});

afterEach(async () => {
	await client?.stop();
	client = undefined;
	await removeWithRetries(directory);
});

/**
 * Starts the fixture, navigates twice (the store refuses the first Bash result each time), and reads the fixture's
 * witness. With `abort`, the abort lands as the second refusal happens.
 */
async function navigateWithARefusedBashResult(abort: boolean) {
	client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "lost-bash-rpc-agent.ts")],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", LOST_BASH_ABORT: abort ? "yes" : "no" },
	});
	await client.start();
	const target = await Bun.file(path.join(directory, "target")).text();
	// The first refusal keeps the result queued, and reaches the client as the append's error.
	await expect(client.navigateTree(target, { summarize: true })).rejects.toThrow(ERROR);
	const answer = await client.navigateTree(target, { summarize: true }).then(
		data => ({ data }),
		(failure: unknown) => ({ error: String(failure) }),
	);
	const witness = await Bun.file(path.join(directory, "witness.json")).json();
	expect(witness.attempts, "UNKNOWN: the flush did not try the first result twice").toEqual([
		COMMAND,
		COMMAND,
		"next Bash command",
	]);
	expect(witness.commands, "UNKNOWN: the lost result reached the journal").toEqual(["next Bash command"]);
	return { answer, witness };
}

test("control: with no abort, navigate_tree answers a second refusal with the append's error", async () => {
	const row = await navigateWithARefusedBashResult(false);
	expect(row.answer).toMatchObject({ error: expect.stringContaining(ERROR) });
}, 60_000);

test("navigate_tree names the lost Bash result in the cancellation it answers after an abort", async () => {
	const row = await navigateWithARefusedBashResult(true);
	const lost = { command: COMMAND, error: ERROR };
	expect(row.witness.result, "UNKNOWN: the session reported no lost result").toEqual({
		cancelled: true,
		aborted: true,
		lostBashResult: lost,
	});
	expect(row.answer).toEqual({ data: { cancelled: true, aborted: true, lostBashResult: lost } });
}, 60_000);
