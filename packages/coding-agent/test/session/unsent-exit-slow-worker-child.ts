/**
 * Child process of unsent-exit-workers.test.ts: subagent worker threads that answer the main thread's exit late or
 * never when the process gets SIGTERM. Nothing disposes of them, so the main thread's exit asks each for its exit
 * records.
 *
 * Usage: bun unsent-exit-slow-worker-child.ts DIR MODE, keeping exit records in DIR/unsent-sessions.
 * - `stuck`: two workers that never answer, one that ran a subagent and one that only booted. The child says `ready`
 *   on stdout once both booted.
 * - `late`: one worker that ran a subagent and answers just after the exit's time for records (late-at-exit-hook.ts).
 *   The worker says `unsent` on stdout once its sessions are unsent.
 */
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { SubagentWorker } from "../../src/thread/subagent-worker";

const [dir, mode] = process.argv.slice(2) as [string, "stuck" | "late"];
postmortem.installProcessHandlers();
SessionManager.keepUnsentAtExit(path.join(dir, "unsent-sessions"));
const spawn = (fixture: string): SubagentWorker =>
	new SubagentWorker({ entry: new URL(`../fixtures/${fixture}`, import.meta.url), initTimeoutMs: 60_000 });
if (mode === "stuck") {
	const ran = spawn("stuck-at-exit-worker.ts");
	const booted = spawn("stuck-at-exit-worker.ts");
	// A run in flight holds the worker until the process ends; so does a hold, which places no subagent there.
	ran.beginRun();
	booted.retain();
	await Promise.all([ran.ready, booted.ready]);
	process.stdout.write("ready\n");
} else {
	const late = spawn("late-at-exit-worker.ts");
	late.beginRun();
	await late.ready;
}
