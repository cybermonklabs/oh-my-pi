/**
 * Child process of session-close-own-files.test.ts: session B has its last write held while the process ends the
 * normal way (`postmortem.exitAfterCleanup`, as `/exit` and the end of a `-p` run do), where a mode's teardown closes
 * session A, which knows nothing of B.
 *
 * Usage: bun session-close-exit-child.ts DIR HOLD [CASE] [DSN]
 * - HOLD: how long after the exit starts B's last write goes on, in ms; `never` holds it to the end; `none` holds
 *   nothing (the control).
 * - CASE: `close` (the default), B's close is in flight; `open`, B is still open; `late`, B appends its last entry and
 *   closes only a turn of the event loop after the exit started; `bare`, the last write is a line written through the
 *   store into a file no session claims (`<DIR>/sessions/elsewhere/Worker.jsonl`); `busy`, B stays open and, from the
 *   exit's start on, appends an entry every 20 ms, each of whose writes takes 50 ms, so its queue is never empty;
 *   `behind`, B stays open, hears its last entry's answer 300 ms after the store settled it, and, once that write is
 *   held, records `B: BEHIND 1` and `B: BEHIND 2`, which wait in B behind it when the exit starts.
 * - DSN: a PostgreSQL or MySQL URL; without one, a SQLite file in DIR.
 * B's last entry names a stored blob; its write is held before it reaches the database. Writes `DIR/files.json` with
 * the table, the two files and the log file, then exits through postmortem. Prints `exit took <ms>` from the exit's
 * start.
 */
import * as path from "node:path";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionManager } from "../../src/session/session-manager";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

const [dir, hold = "none", scenario = "close", dsn] = process.argv.slice(2);
const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const table = `exit_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

const storage = await SqlSessionStorage.create({
	client: new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`),
	table,
	leaseTable: `${table}_leases`,
	claims: true,
});
await storage.refresh();

const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
const hash = new Bun.SHA256().update(data).digest("hex");
const tier = storage.blobTier as unknown as {
	store(hash: string, data: Buffer, mimeType: string | undefined): void;
	land(hashes?: Iterable<string>): Promise<void>;
};
tier.store(hash, data, "image/png");
await tier.land([hash]);
const land = tier.land.bind(tier);
const gate = Promise.withResolvers<void>();
const reached = Promise.withResolvers<void>();
let busy = false;
tier.land = async hashes => {
	const named = hashes === undefined ? [] : [...hashes];
	if (busy) await Bun.sleep(50);
	if (named.includes(hash)) {
		reached.resolve();
		await gate.promise;
	}
	return land(hashes === undefined ? undefined : named);
};

const sessions = path.join(dir, "sessions");
const a = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
a.appendMessage(userTurn("A: the session the mode closes"));
await a.ensureOnDisk();
await a.flush();
const b = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
b.appendMessage(userTurn("B: first entry"));
await b.ensureOnDisk();
await b.flush();
const bare = path.join(sessions, "elsewhere", "Worker.jsonl");
const last = scenario === "bare" ? bare : (b.getSessionFile() as string);
// The log file is made at the first record; this one names it for files.json.
logger.warn("session-close-exit-child: sessions ready", { a: a.getSessionFile(), b: last });
await Bun.write(
	path.join(dir, "files.json"),
	JSON.stringify({ table, a: a.getSessionFile(), b: last, log: logger.currentLogFile() }),
);

const lastEntry = hold === "none" ? "B: LAST ENTRY" : `B: LAST ENTRY with blob:sha256:${hash}`;
const writeLast = (): void => {
	if (scenario === "bare") storage.writeTextSync(bare, `${JSON.stringify(userTurn(lastEntry))}\n`);
	else b.appendMessage(userTurn(lastEntry));
	if (scenario !== "open" && scenario !== "busy" && scenario !== "behind") void b.close().catch(() => undefined);
};
if (scenario === "behind") {
	// B hears the answer of its last entry's append 300 ms after the store settled it: by then the store has no write
	// queued, and the two entries behind it are still in B.
	const queue = storage._queueAppend.bind(storage);
	let armed = true;
	Object.defineProperty(storage, "_queueAppend", {
		configurable: true,
		value: (...args: Parameters<typeof storage._queueAppend>) => {
			const queued = queue(...args);
			if (!armed) return queued;
			armed = false;
			const late = <T>(value: T): Promise<T> => Bun.sleep(300).then(() => value);
			const settled = queued.settled.then(late, (error: unknown) =>
				late(undefined).then(() => Promise.reject(error)),
			);
			return { ...queued, settled };
		},
	});
}
if (scenario !== "late") {
	writeLast();
	if (hold !== "none") await reached.promise;
	if (scenario === "behind") {
		b.appendMessage(userTurn("B: BEHIND 1"));
		b.appendMessage(userTurn("B: BEHIND 2"));
	}
}
// `late`: the last entry is appended, and B closed, a turn of the event loop after the exit started, while the mode's
// teardown still runs (it takes 20 ms before it closes A), as a run that a teardown aborted without waiting for it
// appends its last entry then. An entry appended after the whole exit pass ended is lost: nothing waits for it.
postmortem.register("mode-session", async () => {
	if (scenario === "late") await Bun.sleep(20);
	await a.close();
});
if (scenario === "late") setTimeout(writeLast, 0);
// The held write goes on a while after the exit started, as a slow store write does. A timer, since nothing in this
// process may wait for it: the exit must.
if (hold !== "none" && hold !== "never") setTimeout(gate.resolve, Number(hold));
// `busy`: B goes on writing all through the exit, as a session whose run nobody stopped does.
if (scenario === "busy") {
	busy = true;
	let n = 0;
	setInterval(() => b.appendMessage(userTurn(`B: busy entry ${n++}`)), 20);
}
const started = performance.now();
process.on("exit", () => process.stderr.write(`exit took ${Math.round(performance.now() - started)} ms\n`));
await postmortem.exitAfterCleanup(0);
