/**
 * Runs dropped-refusal-worker.ts in a worker thread of this process (outside the test runner, which takes a worker's
 * unhandled rejections itself) and prints `ALIVE` when the worker reported itself alive, `ENDED` when it ended first.
 */
import { Worker } from "node:worker_threads";

const mode = process.argv[2] === "unrelated" ? "unrelated" : "dropped";
const worker = new Worker(new URL("./dropped-refusal-worker.ts", import.meta.url), { workerData: { mode } });
const alive = await new Promise<boolean>(resolve => {
	worker.on("message", message => resolve(message === "ALIVE"));
	worker.on("error", () => resolve(false));
	worker.on("exit", () => resolve(false));
	setTimeout(() => resolve(false), 15_000);
});
process.stdout.write(alive ? "ALIVE\n" : "ENDED\n");
await worker.terminate();
process.exit(0);
