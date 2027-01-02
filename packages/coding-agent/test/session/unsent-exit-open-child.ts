/**
 * Child process of unsent-exit-workers.test.ts: the next process after an exit that kept records. It keeps exit
 * records in DIR/unsent-sessions, as the command line does, and starts a subagent worker thread that begins a run, as a
 * revive in a worker does. The worker opens each session file DIR/files.json lists (open-sessions-hook.ts) and says
 * `opened` on stdout; the run holds this process until its parent stops it.
 *
 * Usage: bun unsent-exit-open-child.ts DIR, with OMP_TEST_OPEN_ROOT=DIR.
 */
import * as path from "node:path";
import { SessionManager } from "../../src/session/session-manager";
import { SubagentWorker } from "../../src/thread/subagent-worker";

const [dir] = process.argv.slice(2) as [string];
SessionManager.keepUnsentAtExit(path.join(dir, "unsent-sessions"));
const worker = new SubagentWorker({
	entry: new URL("../fixtures/open-sessions-worker.ts", import.meta.url),
	initTimeoutMs: 60_000,
});
worker.beginRun();
await worker.ready;
