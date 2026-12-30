/**
 * An RPC client is told when the end of a retry could not save the failed turn: the `retry` notice reaches it as a
 * session event frame. Drives a real SDK session in `runRpcMode` over the RPC client
 * (`fixtures/retry-end-read-rpc-agent.ts`); only the model is scripted, and the read of the stored branch's end is
 * refused inside the retry policy when the row asks for it, in each of its calls. The control is the same run with no
 * read refused.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "retry-end-read-rpc-agent.ts");
/** The fixture's model error and refused read, as it writes them. */
const OVERLOAD = "503 service unavailable: overloaded_error";
const REFUSAL = "The stored branch end could not be read";

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

/** Start the fixture, send one prompt, and return every session event frame it wrote. */
async function promptOverRpc(refuse: boolean): Promise<AgentSessionEvent[]> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-retry-end-"));
	client = new RpcClient({
		command: [process.execPath, FIXTURE],
		cwd: directory,
		env: {
			PI_CODING_AGENT_DIR: directory,
			PI_NO_TITLE: "1",
			OMP_TEST_REFUSE_BRANCH_END: refuse ? "1" : "0",
		},
	});
	const events: AgentSessionEvent[] = [];
	client.onSessionEvent(event => events.push(event));
	await client.start();
	// The run ends on its error; the prompt's result may say so.
	await client.promptAndWait("Answer while the server is down").catch(() => undefined);
	return events;
}

describe("RPC retry-end notice", () => {
	test("sends no retry notice when the end reads the stored branch (control)", async () => {
		const events = await promptOverRpc(false);
		const ends = events.filter(event => event.type === "auto_retry_end");
		expect(ends.map(event => event.type === "auto_retry_end" && event.success)).toEqual([false]);
		expect(events.filter(event => event.type === "notice" && event.source === "retry")).toEqual([]);
	}, 60_000);

	test("sends the retry notice that names the unsaved failed turn", async () => {
		const events = await promptOverRpc(true);
		const notices = events.flatMap(event =>
			event.type === "notice" && event.source === "retry" ? [{ level: event.level, message: event.message }] : [],
		);
		// The fixture refuses the read in every policy call, the first included: the first attempt's failed turn is
		// not written either, and is named as the attempt ends.
		expect(notices).toEqual([
			{
				level: "warning",
				message: `The attempt ended, but the session could not read the end of its saved conversation (${REFUSAL}). So it did not save the failed turn (${OVERLOAD}).`,
			},
			{
				level: "warning",
				message: `The retry ended, but the session could not read the end of its saved conversation (${REFUSAL}). So it did not save the failed turn (Retry budget exhausted after 1 retry: ${OVERLOAD}).`,
			},
		]);
	}, 60_000);
});
