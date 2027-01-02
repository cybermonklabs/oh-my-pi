/**
 * The process test/task/running-subagent-heap-settle.test.ts reads, run as the CLI of the heap row is, under
 * `bun --preload` of running-subagent-heap-hook.ts: `bun --preload <hook> <this file> <kind> <url>`. It starts
 * {@link OPERATIONS} operations of `kind` that the test holds open, tells the test over IPC (`{ state: "gated", port }`,
 * the hook's port), and once every one has ended, `{ state: "completed", count }`. Kinds:
 * - `fetch`: requests to `<url>/gate/<n>`, which the test answers only when it releases them.
 * - `body`: requests to `<url>/body/<n>`, answered at once with a body the test ends only when it releases them; each
 *   body is read to the end through `response.body`, as the CLI reads a model's reply.
 * - `sql`: queries on a `Bun.SQL` pool of one connection at `url` (PostgreSQL), which this process holds reserved
 *   until the test sends `release`, so every query waits for it.
 * - `close`: reserved connections, through the hook's own reservation watch, whose `close()` ends only when the test
 *   releases it, and which nothing holds once `close()` started: a caller that keeps only the promise of
 *   `(await client.reserve()).close()`. The hook's readings force collections while those closes run.
 */
import { SQL } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";

const OPERATIONS = 256;
const [kind, url] = process.argv.slice(2);
const dir = process.env.OMP_TEST_HEAP_HOOK_DIR;
if (!dir || !url) throw new Error("running-subagent-heap-settle-child: needs OMP_TEST_HEAP_HOOK_DIR, a kind and a url");
const send = process.send?.bind(process);
if (!send) throw new Error("running-subagent-heap-settle-child: no IPC channel to the test");
const release = Promise.withResolvers<void>();
process.on("message", message => {
	if (message === "release") release.resolve();
});

async function readToEnd(body: ReadableStream<Uint8Array> | null): Promise<void> {
	if (!body) throw new Error("running-subagent-heap-settle-child: a held response came without a body");
	const reader = body.getReader();
	let done = false;
	while (!done) ({ done } = await reader.read());
}

let operations: Array<Promise<unknown>>;
let close = async (): Promise<void> => {};
if (kind === "fetch") {
	operations = Array.from({ length: OPERATIONS }, (_, index) =>
		fetch(`${url}/gate/${index}`).then(response => response.text()),
	);
} else if (kind === "body") {
	const responses = await Promise.all(Array.from({ length: OPERATIONS }, (_, index) => fetch(`${url}/body/${index}`)));
	operations = responses.map(response => readToEnd(response.body));
} else if (kind === "sql") {
	const sql = new SQL(url, { max: 1 });
	const held = await sql.reserve();
	operations = Array.from({ length: OPERATIONS }, (_, index) => sql.unsafe("SELECT $1::int AS n", [index]));
	void release.promise.then(() => held.release());
	close = () => sql.close();
} else if (kind === "close") {
	const watchReservation = Reflect.get(globalThis, Symbol.for("omp.test.runningSubagentHeapHook.watchReservation")) as
		| ((reserving: unknown) => Promise<{ close(): Promise<void> }>)
		| undefined;
	if (!watchReservation) throw new Error("running-subagent-heap-settle-child: the hook shares no reservation watch");
	const closing: Array<Promise<unknown>> = [];
	for (let index = 0; index < OPERATIONS; index++) {
		const reserved = await watchReservation({ release() {}, close: () => release.promise.then(() => {}) });
		closing.push(reserved.close());
	}
	operations = closing;
} else {
	throw new Error(`running-subagent-heap-settle-child: unknown kind ${kind}`);
}
// A query runs at its first `then`, which `Promise.all` calls: each then waits for the pool's one connection.
const all = Promise.all(operations);
send({ state: "gated", port: Number(fs.readFileSync(path.join(dir, "port"), "utf8")) });
const count = (await all).length;
await close();
send({ state: "completed", count });
