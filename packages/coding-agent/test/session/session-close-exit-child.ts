/**
 * Child process of session-close-own-files.test.ts: session B has its last write held while the process ends the
 * normal way (`postmortem.exitAfterCleanup`, as `/exit` and the end of a `-p` run do), where a mode's teardown closes
 * session A, which knows nothing of B.
 *
 * Usage: bun session-close-exit-child.ts DIR HOLD [CASE] [DSN]
 * - HOLD: how long after the exit starts B's last write goes on, in ms; `never` holds it to the end; `none` holds
 *   nothing (the control). In `queue`, `many` and `stream`, how long each of their writes takes instead.
 * - CASE: `close` (the default), B's close is in flight; `open`, B is still open; `late`, B appends its last entry and
 *   closes only a turn of the event loop after the exit started; `bare`, the last write is a line written through the
 *   store into a file no session claims (`<DIR>/sessions/elsewhere/Worker.jsonl`); `busy`, B stays open and, from the
 *   exit's start on, appends an entry every 20 ms, each of whose writes takes 50 ms, so its queue is never empty;
 *   `queue`, B stays open with {@link QUEUE_WRITES} entries queued as as many writes, each HOLD ms, one after another;
 *   `many`, {@link MANY_SESSIONS} more sessions each close with a last entry queued, each write HOLD ms, two at a time;
 *   `stream`, a file no session claims (`<DIR>/sessions/elsewhere/Big.jsonl`) has a streamed full write of
 *   {@link STREAM_PART_COUNT} parts of 1 MiB queued, each part's insert HOLD ms (SQLite only); `awaited`, B stays
 *   open, and an exit step closes it and waits for that close, as print mode's session dispose does; `two`, as
 *   `close`, and session C of a second store on the same database (table `<table>_two`) has its last write held too.
 * - DSN: a PostgreSQL URL; without one, a SQLite file in DIR.
 * B's last entry names a stored blob; its write is held before it reaches the database. Writes `DIR/files.json` with
 * the table, the two files (in `stream`, the big file as B), the `many` sessions' files, in `two` the second table
 * and C's file, and the log file, then exits
 * through postmortem. Prints `exit took <ms>` from the exit's start. With `EXIT_CHILD_START=signal` in the
 * environment it installs postmortem's signal handlers, prints `awaiting signal` and waits for a signal to end it.
 */
import * as path from "node:path";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionManager } from "../../src/session/session-manager";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

/** Writes B has queued in `queue`. */
const QUEUE_WRITES = 12;
/** Sessions beside A and B in `many`. */
const MANY_SESSIONS = 128;
/** Parts of 1 MiB of the streamed write in `stream`: three transactions of the store's staging. */
const STREAM_PART_COUNT = 40;

const [dir, hold = "none", scenario = "close", dsn] = process.argv.slice(2);
const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const table = `exit_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
/** How long each write of `queue` and `many`, and each part insert of `stream`, takes. */
const perWrite = scenario === "queue" || scenario === "many" || scenario === "stream" ? Number(hold) : undefined;

const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);
// `stream`: every insert of a part under a staging path (see SqlSessionStorageBackend.writeFullStream) takes `perWrite`.
const client =
	scenario === "stream"
		? new Proxy(sql, {
				get(target, key) {
					if (key === "unsafe") {
						return async (query: string, values?: unknown[]) => {
							const staged = values?.some(value => typeof value === "string" && value.includes("#staging-"));
							if (staged && /^INSERT INTO \S+_parts /.test(query)) await Bun.sleep(perWrite ?? 0);
							return target.unsafe(query, values);
						};
					}
					const value: unknown = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			})
		: sql;
const storage = await SqlSessionStorage.create({
	client,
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
// `queue` and `many`: a write that names the blob takes `perWrite`, as many at a time as `lanes`.
const lanes = scenario === "many" ? 2 : 1;
let writing = 0;
const waiting: Array<() => void> = [];
tier.land = async hashes => {
	const named = hashes === undefined ? [] : [...hashes];
	if (busy) await Bun.sleep(50);
	if (named.includes(hash) && perWrite !== undefined) {
		while (writing >= lanes) {
			const turn = Promise.withResolvers<void>();
			waiting.push(turn.resolve);
			await turn.promise;
		}
		writing++;
		try {
			await Bun.sleep(perWrite);
		} finally {
			writing--;
			waiting.shift()?.();
		}
	} else if (named.includes(hash)) {
		reached.resolve();
		await gate.promise;
	}
	return land(hashes === undefined ? undefined : named);
};

// `two`: a second store on the same database, whose blob tier holds C's last write as B's is held.
const table2 = scenario === "two" ? `${table}_two` : undefined;
const storage2 = table2
	? await SqlSessionStorage.create({ client, table: table2, leaseTable: `${table2}_leases`, claims: true })
	: undefined;
const reached2 = Promise.withResolvers<void>();
if (storage2) {
	await storage2.refresh();
	const tier2 = storage2.blobTier as unknown as typeof tier;
	tier2.store(hash, data, "image/png");
	await tier2.land([hash]);
	const land2 = tier2.land.bind(tier2);
	tier2.land = async hashes => {
		const named = hashes === undefined ? [] : [...hashes];
		if (named.includes(hash)) {
			reached2.resolve();
			await gate.promise;
		}
		return land2(hashes === undefined ? undefined : named);
	};
}

const sessions = path.join(dir, "sessions");
const a = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
a.appendMessage(userTurn("A: the session the mode closes"));
await a.ensureOnDisk();
await a.flush();
const b = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
b.appendMessage(userTurn("B: first entry"));
await b.ensureOnDisk();
await b.flush();
const many: SessionManager[] = [];
for (let i = 0; scenario === "many" && i < MANY_SESSIONS; i++) {
	const session = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
	session.appendMessage(userTurn(`M${i}: first entry`));
	await session.ensureOnDisk();
	await session.flush();
	many.push(session);
}
const c = storage2
	? SessionManager.create(dir, path.join(dir, "sessions-two"), storage2, { suppressBreadcrumb: true })
	: undefined;
if (c) {
	c.appendMessage(userTurn("C: first entry"));
	await c.ensureOnDisk();
	await c.flush();
}
const bare = path.join(sessions, "elsewhere", "Worker.jsonl");
const big = path.join(sessions, "elsewhere", "Big.jsonl");
const last = scenario === "bare" ? bare : scenario === "stream" ? big : (b.getSessionFile() as string);
// The log file is made at the first record; this one names it for files.json.
logger.warn("session-close-exit-child: sessions ready", { a: a.getSessionFile(), b: last });
await Bun.write(
	path.join(dir, "files.json"),
	JSON.stringify({
		table,
		a: a.getSessionFile(),
		b: last,
		many: many.map(session => session.getSessionFile()),
		table2,
		c: c?.getSessionFile(),
		log: logger.currentLogFile(),
	}),
);

const lastEntry = hold === "none" ? "B: LAST ENTRY" : `B: LAST ENTRY with blob:sha256:${hash}`;
const writeLast = (): void => {
	if (scenario === "bare") storage.writeTextSync(bare, `${JSON.stringify(userTurn(lastEntry))}\n`);
	else b.appendMessage(userTurn(lastEntry));
	if (scenario !== "open" && scenario !== "busy" && scenario !== "awaited") void b.close().catch(() => undefined);
};
if (scenario === "queue") {
	// Each entry its own write: a drain of the session seals the batch an entry would otherwise join.
	for (let i = 0; i < QUEUE_WRITES; i++) {
		b.appendMessage(userTurn(`B: QUEUED ${i} with blob:sha256:${hash}`));
		void storage.drainSessions(() => [last]).catch(() => undefined);
	}
} else if (scenario === "many") {
	for (const [i, session] of many.entries()) {
		session.appendMessage(userTurn(`M${i}: LAST ENTRY with blob:sha256:${hash}`));
		void session.close().catch(() => undefined);
	}
} else if (scenario === "stream") {
	const filler = "x".repeat(1024 * 1024 - 100);
	const lines = Array.from({ length: STREAM_PART_COUNT - 1 }, (_, i) =>
		JSON.stringify(userTurn(`BIG ${i} ${filler}`)),
	);
	lines.push(JSON.stringify(userTurn("BIG LAST LINE")));
	void storage.writeLinesAtomic(big, lines).catch(() => undefined);
} else if (scenario !== "late") {
	writeLast();
	if (hold !== "none") await reached.promise;
	if (c) {
		c.appendMessage(userTurn(`C: LAST ENTRY with blob:sha256:${hash}`));
		void c.close().catch(() => undefined);
		await reached2.promise;
	}
}
// `awaited`: an exit step closes B and waits for the close, whose write is the one held.
if (scenario === "awaited") postmortem.register("print-session", () => b.close().catch(() => undefined));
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
if (hold !== "none" && hold !== "never" && perWrite === undefined) setTimeout(gate.resolve, Number(hold));
// `busy`: B goes on writing all through the exit, as a session whose run nobody stopped does.
if (scenario === "busy") {
	busy = true;
	let n = 0;
	setInterval(() => b.appendMessage(userTurn(`B: busy entry ${n++}`)), 20);
}
const started = performance.now();
process.on("exit", () => process.stderr.write(`exit took ${Math.round(performance.now() - started)} ms\n`));
if (process.env.EXIT_CHILD_START === "signal") {
	postmortem.installProcessHandlers();
	process.stderr.write("awaiting signal\n");
	setInterval(() => {}, 1_000);
} else {
	await postmortem.exitAfterCleanup(0);
}
