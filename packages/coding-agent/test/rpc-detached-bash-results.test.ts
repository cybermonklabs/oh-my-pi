/**
 * An RPC client that runs two Bash commands and then `new_session` hears of each result the transcript it left could
 * not store: the session names each one in an error notice once that transcript's close has failed. The switch
 * cancels both commands (their shell belongs to the session it left); each result still goes to that transcript.
 * The RPC process, its client, native Bash and the journals are real; only the storage's failed writes are injected
 * (see `fixtures/detached-bash-rpc-agent.ts`).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const WRITE_ERROR = "No space left on device (injected RPC journal write failure)";
const command = (name: "a" | "b") =>
	`touch started-${name}; until [ -e go-${name} ]; do sleep 0.05; done; printf detached-rpc-${name}`;
const A = command("a");
const B = command("b");

let client: RpcClient | undefined;
let directory: string;

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-detached-bash-"));
});

afterEach(async () => {
	await client?.stop();
	client = undefined;
	await removeWithRetries(directory);
});

async function until(condition: () => Promise<boolean> | boolean, what: string, ms = 20_000) {
	const deadline = Date.now() + ms;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`UNKNOWN: timed out waiting for ${what}`);
		await Bun.sleep(25);
	}
}

/**
 * Starts the fixture, runs A and B, switches to a new session once both run, and reads each command's answer, the
 * Bash results the left transcript holds, and the notices the client got.
 */
async function switchWhileTwoCommandsRun(failing: boolean) {
	client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "detached-bash-rpc-agent.ts")],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", DETACHED_BASH_FAIL: failing ? "yes" : "no" },
	});
	const notices: { source?: string; message: string }[] = [];
	client.onSessionEvent(event => {
		if (event.type === "notice" && event.level === "error")
			notices.push({ source: event.source, message: event.message });
	});
	await client.start();
	const answers = [A, B].map(text =>
		client!.bash(text).then(
			result => `output: ${result.output}`,
			(error: unknown) => `error: ${error instanceof Error ? error.message : String(error)}`,
		),
	);
	for (const name of ["a", "b"]) {
		await until(() => Bun.file(path.join(directory, `started-${name}`)).exists(), `command ${name} to start`);
	}
	expect(await client.newSession()).toEqual({ cancelled: false });
	const [a, b] = await Promise.all(answers);
	const named = () =>
		[A, B].filter(text => notices.some(n => n.source === "bash" && n.message.includes(`\`${text}\``)));
	if (failing) await until(() => named().length === 2, "a notice for each lost result", 5_000).catch(() => {});
	const leftFile = await Bun.file(path.join(directory, "left-file")).text();
	const saved = (await Bun.file(leftFile).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line))
		.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "bashExecution" ? [entry.message.command] : [],
		);
	return { answers: { a, b }, saved, notices, named: named() };
}

test("control: a left transcript that stores both results tells the RPC client of no loss", async () => {
	const row = await switchWhileTwoCommandsRun(false);
	expect(row.answers.a).toStartWith("output:");
	expect(row.answers.b).toStartWith("output:");
	expect([...row.saved].sort()).toEqual([A, B].sort());
	expect(row.notices).toEqual([]);
}, 60_000);

test("names to the RPC client each result the left transcript could not store", async () => {
	const row = await switchWhileTwoCommandsRun(true);
	expect(row.saved, "UNKNOWN: the left transcript holds a result the storage failed").toEqual([]);
	expect(row.named, JSON.stringify(row)).toEqual([A, B]);
	for (const notice of row.notices.filter(n => n.source === "bash")) expect(notice.message).toContain(WRITE_ERROR);
}, 60_000);
