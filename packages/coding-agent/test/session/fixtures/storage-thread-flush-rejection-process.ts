/**
 * Whether the caller of a writer flush outside any wait gets its rejection, measured in a process of its own: under
 * `bun test` a rejection nobody handles is the runner's own failure, whatever the process listens for (Bun 1.4
 * reports it as an error of the test, or between tests, and the row's listener does not keep it from doing so), so
 * only a process that is not a test runner shows what a caller that drops the flush gets.
 *
 * Over the database `STORAGE_THREAD_DSN` it starts the thread (`./storage-thread-fault-host.ts`), opens a writer and
 * appends one line, then closes its client's link, so every call of the writer fails from then on. It listens for
 * unhandled rejections, raises one that nobody handles (the instrument's control: the listener sees what this
 * process leaves unhandled), awaits one flush (a caller that handles it), and drops another. It prints one JSON line,
 * `{ control, handled, dropped }` (the control's count, the awaited flush's outcome, and the message of each other
 * unhandled rejection), and exits.
 */
import { startFaultThread } from "./storage-thread-fault-host";

const dsn = process.env.STORAGE_THREAD_DSN;
if (!dsn) throw new Error("storage-thread-flush-rejection-process: STORAGE_THREAD_DSN is not set");
const CONTROL = "the process's own rejection, which nobody handles";
const messageOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));

const thread = await startFaultThread(dsn);
const storage = thread.client("rejection");
const dir = "/flush-rejection";
const path = `${dir}/session.jsonl`;
storage.ensureDirSync(dir);
await storage.refresh?.({ dirs: [dir] });
const writer = storage.openWriter(path, { flags: "a" });
await writer.append('{"row":"one"}\n');
storage.close("the process closed its client");

const seen: unknown[] = [];
process.on("unhandledRejection", reason => {
	seen.push(reason);
});
void Promise.reject(new Error(CONTROL));
const handled = await writer.flush().then(
	() => "done",
	(error: unknown) => `failed: ${messageOf(error)}`,
);
void writer.flush();
// Real time on purpose: a rejection nobody handles is reported after the task that made it, at a point no message
// marks.
await Bun.sleep(300);
const messages = seen.map(messageOf);
process.stdout.write(
	`${JSON.stringify({
		control: messages.filter(message => message === CONTROL).length,
		handled,
		dropped: messages.filter(message => message !== CONTROL),
	})}\n`,
);
thread.terminate();
process.exit(0);
