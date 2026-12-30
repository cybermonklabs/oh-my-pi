/**
 * Fixture of `../auth-thread-death.test.ts`: what a subagent's auth client and the process see when the auth thread
 * dies or never opens. The host's death path ends the process, so each mode runs in a process of its own.
 *
 * AUTH_DEATH_MODE:
 *   kill     - start the thread, connect a second client as a subagent worker does, leave one lookup pending, then
 *              end the thread as a crash would (`host.thread.terminate()`).
 *   nokill   - the same, but the thread is never ended (control: the pending lookup never settles and the process
 *              reaches STILL-ALIVE, so the instrument can see a hang).
 *   blocked  - as kill, but main's loop is busy for AUTH_DEATH_BLOCK_MS right after the death.
 *   throw    - a bug inside the thread: a client message without its ports makes the thread's own handler throw.
 *   badopen  - the thread's agent dir is a regular file: the store cannot open.
 * Prints timestamped lines; STILL-ALIVE after 15 s means nothing ended the process.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { authThreadLink, connectAuthClient } from "@oh-my-pi/pi-coding-agent/session/auth-thread-client";
import { AuthThreadHost, authThreadHost } from "@oh-my-pi/pi-coding-agent/session/auth-thread-host";
import { postmortem } from "@oh-my-pi/pi-utils";

const mode = process.env.AUTH_DEATH_MODE ?? "kill";
const dir = process.env.AUTH_DEATH_DIR ?? "";
const t0 = performance.now();
const ms = (): number => Math.round(performance.now() - t0);
const out = (line: string): void => {
	process.stdout.write(`${line} @${ms()}\n`);
};
postmortem.installProcessHandlers();

if (mode === "badopen") {
	const file = path.join(dir, "not-a-dir");
	fs.writeFileSync(file, "x");
	const bound = setTimeout(() => out("START-PENDING-10S"), 10_000);
	try {
		const host = await AuthThreadHost.start({ agentDir: file, env: { ...process.env }, projectDir: dir });
		out(`START-RESOLVED ${host.main ? "client" : "none"}`);
		await host.shutdown();
	} catch (err) {
		const e = err as Error;
		out(`START-REJECTED ${e.name}: ${e.message.slice(0, 200)}`);
	}
	clearTimeout(bound);
	process.exit(0);
}

const host = await AuthThreadHost.start({ agentDir: dir, env: { ...process.env }, projectDir: dir });
// A subagent worker's own client, as `SubagentWorker` builds it (`clientEnds`, then `connectAuthClient`).
const { ends } = host.clientEnds("wdeath");
const client = await connectAuthClient(ends, error => {
	out(`SYNCFAIL ${error.name}: ${error.message.slice(0, 160)}`);
	// As `SubagentWorker` relays a worker's "auth-thread-fatal" message to main.
	authThreadHost()?.die(`reported by subagent worker wdeath: ${error.message}`);
	return error;
});
out("READY");
// The worker's lookup waits for a revision main has not applied yet: one lookup pending when the thread dies.
authThreadLink(client)?.notify("expectRevision", 1_000_000);
client.keys.get("anthropic").then(
	() => out("ASYNC-RESOLVED"),
	(err: Error) => out(`ASYNC-REJECTED ${err?.name}: ${String(err?.message).slice(0, 160)}`),
);
await Bun.sleep(300);
if (mode === "throw") {
	out("THROW");
	host.thread.postMessage({ type: "auth-thread-client", client: "bad", owner: false });
} else if (mode !== "nokill") {
	out("KILL");
	host.thread.terminate();
}
if (mode === "blocked") {
	const until = performance.now() + Number(process.env.AUTH_DEATH_BLOCK_MS ?? 5000);
	while (performance.now() < until) {}
	out("UNBLOCKED");
}
// Main hears of a terminated thread on its own loop (the worker's `close` event), and a sync call this thread makes
// before that blocks the loop, and so the notice, until its deadline: on a loaded node the close came later than a
// fixed 300 ms and the kill row read the 30 s deadline instead (run 20261229T153451Z-14d9c634-3c53). So the fixture
// waits asynchronously, as a worker thread's client would leave main free, for the death word (up to 5 s; the
// alive control and the in-thread throw wait 300 ms as before).
const deathWord = new Int32Array(ends.death);
const waitUntil = performance.now() + (mode === "kill" || mode === "blocked" ? 5_000 : 300);
while (Atomics.load(deathWord, 0) === 0 && performance.now() < waitUntil) await Bun.sleep(20);
if (mode === "throw") {
	// Does the thread still answer lookups after its own uncaught error (main's client, no revision wait)?
	const answer = await Promise.race([
		host.main.keys.get("auth-death-none").then(
			v => `RESOLVED ${String(v)}`,
			(e: Error) => `REJECTED ${e?.name}`,
		),
		Bun.sleep(5_000).then(() => "PENDING-5S"),
	]);
	out(`MAIN-LOOKUP ${answer}`);
}
try {
	const has = client.credentials.has("anthropic");
	out(`SYNC-RETURNED ${has}`);
} catch (err) {
	const e = err as Error;
	out(`SYNC-THREW ${e.name}: ${e.message.slice(0, 160)}`);
}
await Bun.sleep(15_000);
out("STILL-ALIVE");
process.exit(0);
