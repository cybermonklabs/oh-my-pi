/**
 * What the session storage thread does with an unhandled rejection, measured in a process of its own: under
 * `bun test` a worker's unhandled rejection goes to the worker's `error` event, which cannot be cancelled, whatever
 * the worker listens for (Bun 1.4: no `process` "unhandledRejection" listener is called and the worker ends), so only
 * a process that is not a test runner shows what the thread does with one in production.
 *
 * Over the database `STORAGE_THREAD_DSN` it starts the thread (`./storage-thread-fault-host.ts`), reads an absent
 * path, raises an expected cleanup rejection in the thread and reads again, then raises a plain one and waits for the
 * death word. It prints one JSON line, `{ before, afterExpected: { dead, served }, afterPlain: { dead } }`, and exits.
 */
import { startFaultThread } from "./storage-thread-fault-host";

const dsn = process.env.STORAGE_THREAD_DSN;
if (!dsn) throw new Error("storage-thread-rejection-process: STORAGE_THREAD_DSN is not set");
const thread = await startFaultThread(dsn);
const main = thread.client("main");
const absent = "/the-row/absent.jsonl";
const answers = (): Promise<unknown> =>
	Promise.race([
		main.exists(absent).then(
			value => value,
			() => "refused",
		),
		Bun.sleep(3_000).then(() => "no answer"),
	]);

const before = await answers();
await thread.fault("rejection-expected");
// Real time on purpose: Bun reports an unhandled rejection after the task that made it, at a point no message
// marks, so the process gives the thread a second before it reads the death word.
await Bun.sleep(1_000);
const afterExpected = { dead: thread.dead(), served: await answers() };
// A thread the expected rejection already ended cannot acknowledge another fault: the arm waits a bounded time.
if (!thread.dead()) await Promise.race([thread.fault("rejection-plain"), Bun.sleep(3_000)]);
const deadline = Date.now() + 8_000;
while (!thread.dead() && Date.now() < deadline) await Bun.sleep(100);
const afterPlain = { dead: thread.dead() };
process.stdout.write(`${JSON.stringify({ before, afterExpected, afterPlain })}\n`);
thread.terminate();
process.exit(0);
