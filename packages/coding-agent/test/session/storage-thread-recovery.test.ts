/**
 * Which transcript a recovery step of the session storage thread may change (`session/storage-thread-entry.ts`,
 * `session/storage-thread-spool.ts`): the rows for the thread's transcript identity and lifetime. Each row has its
 * control in this file, and `./session-recovery-base.test.ts` has the same rows on main's own store, with no thread.
 *
 * - F1: a committed recreation whose first read-back fails, with a tail accepted after the commit and a close at once:
 *   the takeover recovers the tail. Control: the first read-back is intact.
 * - F2: two managers on one worker client. While one recreates a dropped session's key (its read-back held), the
 *   other, still attached to the dropped session, appends with its old header or with no header; its entry never
 *   lands in the replacement, and the current manager's entry does. Control: only the current manager appends. The
 *   same in the spool's own calls, as the client makes them for a manager: the stale entry is refused (`false`).
 * - F3: a delete that removed the transcript loses its reply and its first outcome read; a replacement writer creates
 *   the key again, reads it back and gets its entry accepted. Whichever writer closes first, the replacement keeps
 *   its tail and the old entries stay out. Control: the same with a delete whose reply arrived.
 * - F4: a manager accepts an entry while its move's rename is held, the rename commits, and the worker ends before the
 *   manager hears of it: the entry lands at the destination only, and the source stays absent. Control: the rename is
 *   refused, and the entry is recovered at the source.
 * - L1: a delete whose outcome read keeps failing rejects by the thread's `dropDeadlineMs`, as
 *   `SessionDropUnresolvedError` with its `path`, and leaves no record: the thread's state does not grow with such
 *   deletes, and a later writer of the key is not fenced by it. Control: a refusal whose read proves the transcript
 *   still there answers with the store's own error, or the delete succeeds on a retry. Calibration of the state: the
 *   same deletes with no fault.
 * - L2: with spooling clients resident that never opened the paths, the thread's state after many successful
 *   deletes of other paths grows far below linearly. Control: a client that holds entries of a path keeps them
 *   through those deletes, and its takeover writes them. Calibration of the state: no spooling client resident.
 * - N1: a child worker with an accepted tail that no read-back showed; main deletes the root with its SQL
 *   descendants; the child's takeover does not publish the child again. Control: a key outside the exact prefix
 *   survives, and its takeover writes its tail.
 * - N2: a move A to B commits while entries are accepted, and its rollback moves B back to A; the worker ends before
 *   it hears of the rollback. The transcript is back at A with every pending entry once, B is absent, and a manager
 *   still bound to the original A binding (on another worker) has its entry refused. Controls: with no move, that
 *   manager's entry lands; the rollback fails because another transcript took A, and the entries are recovered at B.
 *   The same for a child main moves for another worker (control: the restore fails).
 *
 * PostgreSQL and the MySQL family (MySQL or MariaDB, whichever `OMP_TEST_SQL_MYSQL_URL` names): the thread opens its
 * SQL store on the row's own database. The faults and the `state` command are those of
 * `./fixtures/storage-thread-fault-entry.ts`. A row that hands entries to the thread itself does it as a manager's
 * client does: through a writer handle where the client issues them (`attachWriter`, each whole write naming it),
 * else through the client's spool calls (`spoolAccept`). A state row asserts on the thread's counts of its own
 * records where the thread has them (`storageThreadCounts()`), and on its heap's objects elsewhere.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type FaultThread, type StorageThreadState, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const BACKENDS: readonly { adapter: SqlSessionStorageAdapter; url: string | undefined }[] = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** The exit's bound in these rows: long enough for every takeover a row lets finish. */
const EXIT_BOUND_MS = 4_000;

/** The thread's deadline for a failed delete whose outcome stays unknown (`options.dropDeadlineMs`). */
const DROP_DEADLINE_MS = 1_500;

/** How late after {@link DROP_DEADLINE_MS} a delete may still answer: a busy test pod's scheduling. */
const DEADLINE_SLACK_MS = 2_500;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

/** A client of `thread` driven from this thread, as main's own client is (no spool). */
function client(thread: FaultThread, name: string): RemoteSessionStorage {
	const { ends } = thread.clientEnds(name);
	return new RemoteSessionStorage(ends, thread.capabilities, { onSyncFailure: err => err });
}

/** One entry a manager made, as a worker client hands it to the thread. */
interface SpoolEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly line: string;
}

/** How a worker client hands the thread a manager's entries, on either form of the client (see {@link writerOf}). */
interface SpoolingClient {
	readonly attachWriter?: (
		path: string,
		attach: { session: string; create: boolean },
	) => { readonly id: string; accept: SpoolAccept };
	readonly spoolAccept?: SpoolAccept;
}

type SpoolAccept = (
	path: string,
	entries: readonly SpoolEntry[],
	prefix: string | undefined,
	materialize: boolean,
) => boolean;

/** A manager's writer of one transcript on a worker client, made by {@link writerOf}. */
interface RowWriter {
	/** Hand the thread entries the manager made on `path`: whether the thread kept them (`undefined`: no spool). */
	accept(path: string, entries: readonly SpoolEntry[], prefix: string | undefined, materialize: boolean): unknown;
	/** What each whole write of the transcript by that manager names (its writer handle, where there is one). */
	readonly options: { readonly writerHandle?: string };
}

/**
 * The writer a manager of `session` holds for the transcript at `path` on `peer`: a writer handle where the client
 * issues them (`attachWriter`; `create`: the manager makes the transcript there, else it loaded the one there), else
 * the client's spool calls for the path (`spoolAccept`).
 */
function writerOf(peer: RemoteSessionStorage, path: string, session: string, create: boolean): RowWriter {
	const spooling = peer as unknown as SpoolingClient;
	const handle = spooling.attachWriter?.(path, { session, create });
	if (handle) return { accept: (...args) => handle.accept(...args), options: { writerHandle: handle.id } };
	return { accept: (...args) => spooling.spoolAccept?.(...args), options: {} };
}

/**
 * Close `peer` as the host does when its worker ends, and return once the thread has taken the close in: the shared
 * coordination slot the peer set clears only then.
 */
async function closePeer(thread: FaultThread, main: RemoteSessionStorage, peer: RemoteSessionStorage): Promise<void> {
	peer.coordination.put("recovery-row", peer.client, true);
	expect(await peer.coordination.get("recovery-row", peer.client)).toBe(true);
	const cleared = main.coordination.whenClear("recovery-row", peer.client);
	peer.close(`the row ended ${peer.client}`);
	thread.clientClosed(peer.client);
	await cleared;
}

/** A session's header line, as a manager writes it first. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/recovery" })}\n`;
}

/** One entry a manager made, as its spool holds it. */
function entry(
	id: string,
	parentId: string | null,
	data: string,
): { id: string; parentId: string | null; line: string } {
	return { id, parentId, line: `${JSON.stringify({ type: "custom", id, parentId, customType: "recovery", data })}\n` };
}

/** What the store holds at `path`, or `absent`. */
function stored(main: RemoteSessionStorage, path: string): Promise<string> {
	return main.readText(path).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : `unreadable: ${error.message}`),
	);
}

/** The objects of `text`'s lines, skipping a line that is not JSON. */
function lines(text: string): Record<string, unknown>[] {
	const objects: Record<string, unknown>[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (typeof value === "object" && value !== null) objects.push(value as Record<string, unknown>);
		} catch {}
	}
	return objects;
}

/** The session a stored transcript's header names, or `absent` / `none`. */
function sessionOf(text: string): string {
	if (text === "absent") return "absent";
	const found = lines(text).find(line => line.type === "session");
	return typeof found?.id === "string" ? found.id : "none";
}

/** How many lines of `text` hold an entry with each of `ids`. */
function counts(text: string, ids: readonly string[]): Record<string, number> {
	const all = lines(text);
	return Object.fromEntries(ids.map(id => [id, all.filter(line => line.id === id).length]));
}

/** A user turn, as a manager records one. */
function userTurn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

/** `call` once it settled, its answer or refusal dropped. */
function settled(call: Promise<unknown>): Promise<void> {
	return call.then(
		() => undefined,
		() => undefined,
	);
}

/** `"answered"`, or the message the call was refused with. */
function outcome(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "answered",
		(error: Error) => error.message,
	);
}

/** The growth of `after` over `before`: heap bytes, objects, and each object type that grew. */
function growth(before: StorageThreadState, after: StorageThreadState) {
	const types: Record<string, number> = {};
	for (const [type, count] of Object.entries(after.objectTypeCounts)) {
		const grew = count - (before.objectTypeCounts[type] ?? 0);
		if (grew > 0) types[type] = grew;
	}
	const grown = Object.entries(types)
		.sort(([, a], [, b]) => b - a)
		.slice(0, 12);
	return {
		heapSize: after.heapSize - before.heapSize,
		objectCount: after.objectCount - before.objectCount,
		types: Object.fromEntries(grown),
	};
}

/** Run `work` on each of `items`, `width` at a time. */
async function inBatches<T>(items: readonly T[], width: number, work: (item: T) => Promise<unknown>): Promise<void> {
	for (let start = 0; start < items.length; start += width) {
		await Promise.all(items.slice(start, start + width).map(work));
	}
}

/** The bound on one step of a row that waits for the thread or a manager: far past any step's own time. */
const STEP_BOUND_MS = 15_000;

/**
 * `step`'s value, or a failure naming `what` and every notice the thread gave so far when `step` does not settle
 * within {@link STEP_BOUND_MS}: a row then fails at the step that did not happen instead of at the test's timeout.
 */
async function within<T>(thread: FaultThread, what: string, step: Promise<T>): Promise<T> {
	const late = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const notices = thread.heldLog.join(", ") || "none";
		late.reject(new Error(`UNKNOWN: ${what} did not happen within ${STEP_BOUND_MS} ms (notices: ${notices})`));
	}, STEP_BOUND_MS);
	try {
		return await Promise.race([step, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** How many deletes the state rows make between their two readings of the thread's state (200, then 4,000 in all). */
const MEASURED_DELETES = 3_800;

/**
 * The thread's objects may grow by at most this many over {@link MEASURED_DELETES} deletes of a state row: 1.5
 * objects per delete. About one string per key the store read stays with no record of the thread's own (the store's
 * view of the keys it loaded); a record or marker the thread keeps per delete adds at least one object more.
 * Measured at 5b0ddc94 on PostgreSQL, MySQL and MariaDB, between 200 and 4,000 deletes:
 * - L2, three resident spooling clients: +50,489 to +53,279 (Object +15,200, Array +11,400, string +5,829 to +7,605,
 *   Set +3,800, Cell Butterfly +3,792 to +3,800); none resident (calibration): +974 to +3,858, all but about 80 of
 *   them strings.
 * - L1, failed deletes whose outcome stays unknown: +15,160 to +15,219 (a string, an Object, a Set and a Cell
 *   Butterfly per delete); deletes the store answers (calibration): +3,753 to +3,820, all but about 50 of them strings.
 */
const OBJECT_GROWTH_BOUND = MEASURED_DELETES * 1.5;

/**
 * Where the thread counts its own records (`storageThreadCounts()`, in `counts` of its state), each count may grow by
 * at most this over {@link MEASURED_DELETES} deletes: a record per delete grows one by all of them.
 */
const COUNT_GROWTH_BOUND = MEASURED_DELETES / 100;

/** Each numeric count of the thread's own (see {@link COUNT_GROWTH_BOUND}) that grew from `before` to `after`. */
function countGrowth(before: StorageThreadState, after: StorageThreadState): Record<string, number> {
	const grown: Record<string, number> = {};
	for (const [name, value] of Object.entries(after.counts ?? {})) {
		const was = before.counts?.[name];
		if (typeof value === "number" && typeof was === "number" && value > was) grown[name] = value - was;
	}
	return grown;
}

/**
 * A state row's verdict. Where the thread counts its own records (numbers in `counts` of its state), each count grew
 * by at most {@link COUNT_GROWTH_BOUND}, and the heap's growth is only reported. Elsewhere the thread's objects grew
 * by less than {@link OBJECT_GROWTH_BOUND}.
 */
function stateVerdict(
	after: StorageThreadState,
	measured: { objectCount: number },
	counted: Record<string, number>,
): { by: string; bounded: boolean } {
	if (Object.values(after.counts ?? {}).some(value => typeof value === "number")) {
		return { by: "counts", bounded: Object.values(counted).every(value => value <= COUNT_GROWTH_BOUND) };
	}
	return { by: "objects", bounded: measured.objectCount < OBJECT_GROWTH_BOUND };
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`the storage thread's transcript identity and lifetime (${adapter})`, () => {
		const open = async () => {
			const db = await cliDatabase(adapter, url ?? "");
			cleanups.push(async () => {
				await db[Symbol.asyncDispose]();
			});
			const tmp = TempDir.createSync("@storage-thread-recovery-");
			cleanups.push(() => tmp.removeSync());
			const thread = await startFaultThread(db.dsn, { dropDeadlineMs: DROP_DEADLINE_MS });
			cleanups.push(() => thread.terminate());
			return { thread, main: client(thread, "main"), dir: tmp.path() };
		};

		// F1. A body that recreates a dropped session commits; its first read-back is held, the client's next entry is
		// accepted, and the client closes. When that read fails, the takeover must still reconcile the recreation and
		// write the tail; before the fix the closed spool of the drop decided first and the tail was lost. Control:
		// the read-back is intact.
		for (const unread of [true, false]) {
			it(`F1: recovers a tail accepted after a recreation committed (${unread ? "its first read-back fails" : "its first read-back intact, control"})`, async () => {
				const { thread, main, dir } = await open();
				const peer = thread.client("peer");
				const key = `${dir}/readback-held.jsonl`;
				const initial = header("recreated-session");
				const body = initial + entry("b1000001", null, "committed recreation").line;
				const accepted = entry("b1000002", "b1000001", "accepted after the commit, before the read-back");
				await main.writeText(key, initial);
				await main.unlink(key);
				expect(await stored(main, key)).toBe("absent");
				await thread.fault(
					unread ? "hold-failed-readback" : "hold-readback",
					unread ? "/readback-held.jsonl" : undefined,
				);
				const recreating = writerOf(peer, key, "recreated-session", true);
				await peer.writeTextAtomic(key, body, { expectedSize: null, ...recreating.options });
				await within(thread, "the recreation's read-back", thread.held(unread ? "failed-readback" : "readback"));
				// The recreation committed before its read-back.
				expect(await stored(main, key)).toBe(body);
				expect(recreating.accept(key, [accepted], initial, true)).toBe(true);
				await closePeer(thread, main, peer);
				await thread.fault(unread ? "release-failed-readback" : "release-readback");
				if (unread) await thread.held("failed-readback-thrown");
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = await stored(main, key);
				console.log(JSON.stringify({ row: "F1", adapter, unread, exit: exit.spool, actual }));
				expect(actual).toBe(body + accepted.line);
			}, 60_000);
		}

		// F2. One worker client serves two managers. A is attached to a session main then deletes; B opens the same key
		// and recreates it, and the thread's first read that shows B's body is held. A appends: with no header (it sent
		// its header with an earlier entry there) or with its old header (its first entry there). A's entry is kept by
		// no stored session: it must never land in B's replacement, while B's own entries do. Before the fix the thread
		// took A's entry into B's pending recreation. Control: only B appends.
		for (const form of ["no header", "old header", "current manager only, control"] as const) {
			it(`F2: keeps a stale manager's entry out of a recreation on the same client (${form})`, async () => {
				const { thread, main, dir } = await open();
				const worker = thread.client("worker");
				const sessions = `${dir}/sessions`;
				const key = `${sessions}/readback-held.jsonl`;
				// Each read of the key says so (`read-<n>`): a failure names the reads that happened.
				await thread.fault("say-reads");
				await main.writeText(key, header("removed-session"));
				const a = await within(thread, "A's open", SessionManager.open(key, sessions, worker));
				// A's first entry there sends its header; an entry it made before the delete leaves the next one without.
				const before = form === "no header" ? a.appendMessage(userTurn("A, before the delete")) : undefined;
				await within(thread, "A's flush", settled(a.flush()));
				await main.unlink(key);
				expect(await stored(main, key)).toBe("absent");
				// From here the first read that finds a transcript at the key (the read-back of B's body) is held.
				await thread.fault("hold-shown-readback");
				const b = await within(thread, "B's open of the deleted key", SessionManager.open(key, sessions, worker));
				b.appendMessage(userTurn("B recreates the key"));
				b.appendMessage(createAssistantMessage("B's reply"));
				const bFlushed = b.flush().catch((error: Error) => error.message);
				await within(thread, "the read-back of B's recreation", thread.held("shown-readback"));
				const recreated = await within(thread, "main's read of the recreation", stored(main, key));
				// B's body committed before its read-back: the key holds B's session, not A's.
				expect(sessionOf(recreated)).toBe(b.getSessionId());
				const current = b.appendMessage(userTurn("B, while its read-back is held"));
				const stale = form === "current manager only, control" ? undefined : a.appendMessage(userTurn("A, stale"));
				await within(thread, "the worker's close", closePeer(thread, main, worker));
				await thread.fault("release-shown-readback");
				const flushed = await within(thread, "B's flush", bFlushed);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = await stored(main, key);
				const ids = [current, ...(stale ? [stale] : []), ...(before ? [before] : [])];
				console.log(
					JSON.stringify({
						row: "F2",
						adapter,
						form,
						a: a.getSessionId(),
						b: b.getSessionId(),
						flushed,
						exit: exit.spool,
						held: thread.heldLog,
						actual,
					}),
				);
				expect({ session: sessionOf(actual), entries: counts(actual, ids) }).toEqual({
					session: b.getSessionId(),
					entries: Object.fromEntries(ids.map(id => [id, id === current ? 1 : 0])),
				});
			}, 120_000);
		}

		// F2 in the spool's own calls, as the thread's client makes them for a manager: one client recreates a deleted
		// key with another session's body, and while its read-back is held the same client hands the thread an entry
		// of the deleted session, with that session's header or with none (its header went with an entry before the
		// delete). The thread refuses it and it never lands. Control: the entry names the replacement's header, is
		// kept, and lands.
		for (const form of ["old header", "no header", "the replacement's header, control"] as const) {
			it(`F2: refuses an entry of the deleted session during a recreation on the same client (spool calls, ${form})`, async () => {
				const { thread, main, dir } = await open();
				const peer = thread.client("peer");
				const key = `${dir}/readback-held.jsonl`;
				const old = header("removed-session");
				const replacement = header("replacement-session");
				const earlier = entry("a1000001", null, "accepted for the removed session before the delete");
				await main.writeText(key, old);
				// The removed session's manager loaded it before the delete.
				const removed = writerOf(peer, key, "removed-session", false);
				if (form === "no header") expect(removed.accept(key, [earlier], old, true)).toBe(true);
				await main.unlink(key);
				expect(await stored(main, key)).toBe("absent");
				await thread.fault("hold-readback");
				const replacing = writerOf(peer, key, "replacement-session", true);
				await peer.writeTextAtomic(key, replacement, { expectedSize: null, ...replacing.options });
				await within(thread, "the recreation's read-back", thread.held("readback"));
				expect(await stored(main, key)).toBe(replacement);
				const control = form === "the replacement's header, control";
				const pending = control
					? entry("b1000001", null, "accepted for the replacement session")
					: entry("a1000002", form === "no header" ? earlier.id : null, "accepted for the removed session");
				const prefix = form === "no header" ? undefined : control ? replacement : old;
				const kept = (control ? replacing : removed).accept(key, [pending], prefix, true);
				await within(thread, "the client's close", closePeer(thread, main, peer));
				await thread.fault("release-readback");
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = await stored(main, key);
				console.log(JSON.stringify({ row: "F2 spool", adapter, form, kept, exit: exit.spool, actual }));
				const expected = control ? replacement + pending.line : replacement;
				expect({ kept, actual }).toEqual({ kept: control, actual: expected });
			}, 60_000);
		}

		// F3. A delete removes the transcript, then loses its reply and its first outcome read. A replacement writer
		// creates the key again with another session, reads it back, and has its entry accepted. Whichever writer closes
		// first, the replacement keeps its tail and the old writer's entry stays out: resolving the old delete settles
		// only the old writer's records. Before the fix, the old writer's close resolved the drop by the key's
		// generation and erased the replacement's tail. Control: the same with a delete whose reply arrived.
		for (const { unread, oldFirst } of [
			{ unread: true, oldFirst: true },
			{ unread: true, oldFirst: false },
			{ unread: false, oldFirst: true },
		]) {
			it(`F3: keeps a replacement's tail after ${unread ? "a delete with a lost reply and outcome read" : "a delete whose reply arrived (control)"}, ${oldFirst ? "the old writer closing first" : "the replacement closing first"}`, async () => {
				const { thread, main, dir } = await open();
				const prior = thread.client("prior");
				const next = thread.client("next");
				const key = `${dir}/${unread ? "undecided-deleted" : "deleted"}.jsonl`;
				const old = header("old-session");
				const replacement = header("new-session");
				const oldEntry = entry("b1000001", null, "accepted for the old session");
				const current = entry("b1000001", null, "accepted for the replacement session");
				await main.writeText(key, old);
				expect(writerOf(prior, key, "old-session", false).accept(key, [oldEntry], old, true)).toBe(true);
				if (unread) await thread.fault("undecided-unlinks");
				// The store's answer to the delete is the thread's to decide: a lost reply may end as the store's error or
				// as a delete proved done. The transcript is gone either way.
				await main.unlink(key).catch(() => undefined);
				expect(await stored(main, key)).toBe("absent");
				await thread.fault("say-reads", `/${path.basename(key)}`);
				const replacing = writerOf(next, key, "new-session", true);
				await next.writeTextAtomic(key, replacement, { expectedSize: null, ...replacing.options });
				// The replacement's read-back settled (its first read of the key), before its entry is accepted. The bound
				// is for a thread that reads the body back by another call: the row then goes on without the notice.
				const readBack = await Promise.race([
					thread.held("read-1").then(() => "read back"),
					Bun.sleep(3_000).then(() => "no read-back seen"),
				]);
				expect(await stored(main, key)).toBe(replacement);
				expect(replacing.accept(key, [current], replacement, true)).toBe(true);
				await closePeer(thread, main, oldFirst ? prior : next);
				await closePeer(thread, main, oldFirst ? next : prior);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = await stored(main, key);
				console.log(JSON.stringify({ row: "F3", adapter, unread, oldFirst, readBack, exit: exit.spool, actual }));
				expect(actual).toBe(replacement + current.line);
			}, 60_000);
		}

		// F4. A real manager moves its session to another directory; while the store's rename is held it records an
		// entry (the spool takes it under the source key, and the manager holds its own publish until the rename
		// settles). The rename commits, and the worker ends before the manager hears of it. The entry lands at the
		// destination alone, and the source stays absent. Before the fix the takeover read the source as a file it may
		// make, or as a removal of its own transcript, and the entry was written at the old key or lost. Control: the
		// destination holds another session, the store refuses the rename, and the entry is recovered at the source.
		for (const moved of [true, false]) {
			it(`F4: places an entry accepted during a move where the rename left the session (${moved ? "the rename commits" : "the rename is refused, control"})`, async () => {
				const { thread, main, dir } = await open();
				const worker = thread.client("worker");
				const manager = SessionManager.create(dir, `${dir}/a`, worker);
				manager.appendMessage(userTurn("before the move"));
				manager.appendMessage(createAssistantMessage("a reply before the move"));
				await manager.flush();
				const source = manager.getSessionFile();
				if (!source) throw new Error("UNKNOWN: the manager allocated no session file");
				const destination = path.join(`${dir}/b`, path.basename(source));
				const other = header("unrelated-session");
				if (!moved) await main.writeText(destination, other);
				await thread.fault("hold-renames", `/${path.basename(source)}`);
				const moving = outcome(manager.moveTo(dir, `${dir}/b`));
				await thread.held("rename-1");
				const pending = manager.appendMessage(userTurn("recorded while the rename is held"));
				await closePeer(thread, main, worker);
				await thread.fault("release-rename-1");
				await thread.held("rename-1-settled");
				const move = await moving;
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = { source: await stored(main, source), destination: await stored(main, destination) };
				console.log(JSON.stringify({ row: "F4", adapter, moved, move, exit: exit.spool, actual }));
				const session = manager.getSessionId();
				expect({
					source: { session: sessionOf(actual.source), entries: counts(actual.source, [pending]) },
					destination: { session: sessionOf(actual.destination), entries: counts(actual.destination, [pending]) },
				}).toEqual(
					moved
						? {
								source: { session: "absent", entries: { [pending]: 0 } },
								destination: { session, entries: { [pending]: 1 } },
							}
						: {
								source: { session, entries: { [pending]: 1 } },
								destination: { session: "unrelated-session", entries: { [pending]: 0 } },
							},
				);
			}, 60_000);
		}

		// L1. A delete fails before the store deletes anything, and every read of its outcome fails too. The caller's
		// call rejects by the thread's deadline, named, with the key; after it the thread keeps no record of the
		// delete: once the store answers again, a later writer of the key is recovered as any other. Before the fix
		// the call rejected at once with the store's own error, and the thread kept the key fenced with no end.
		it("L1: ends a delete whose outcome stays unknown at its deadline, named, with no record left", async () => {
			const { thread, main, dir } = await open();
			const key = `${dir}/unresolved-drop-kept.jsonl`;
			const kept = header("kept-session");
			await main.writeText(key, kept);
			await thread.fault("unresolved-drops");
			const started = performance.now();
			const refusal = await main.unlink(key).then(
				() => undefined,
				(error: unknown) => error,
			);
			const elapsedMs = Math.round(performance.now() - started);
			const named = refusal instanceof Error ? refusal : undefined;
			await thread.fault("release-unresolved-drops");
			// A later writer of the key: a worker accepts an entry of the session still stored there, and ends.
			const later = thread.client("later");
			const tail = entry("b1000001", null, "accepted after the delete ended");
			expect(writerOf(later, key, "kept-session", false).accept(key, [tail], kept, true)).toBe(true);
			await closePeer(thread, main, later);
			const exit = await main.drainAndRelease(EXIT_BOUND_MS);
			const actual = await stored(main, key);
			console.log(
				JSON.stringify({
					row: "L1",
					adapter,
					elapsedMs,
					name: named?.name,
					message: named?.message,
					path: named ? Reflect.get(named, "path") : undefined,
					exit: exit.spool,
					actual,
				}),
			);
			expect({
				name: named?.name,
				path: named ? Reflect.get(named, "path") : undefined,
				byDeadline: elapsedMs <= DROP_DEADLINE_MS + DEADLINE_SLACK_MS,
				stored: actual,
			}).toEqual({ name: "SessionDropUnresolvedError", path: key, byDeadline: true, stored: kept + tail.line });
		}, 60_000);

		// L1, the state: 200 such deletes, then 3,800 more. Each count the thread keeps of its own records grows by at
		// most COUNT_GROWTH_BOUND between the two; where it counts none, its objects after a full collection grow by
		// at most OBJECT_GROWTH_BOUND (see stateVerdict). Its objects after a full collection grow by at most
		// OBJECT_GROWTH_BOUND here in any case: a drop's outcome wait kept no count, and at a8a73151 each failed
		// delete kept about 190 objects (+726,332 over the 3,800: its outcome waits raced a promise that settles only
		// at exit, which kept each racer, its reads' errors included), and each delete the store answered about 31
		// (+117,835). Calibration: the same deletes of keys never written, with no fault, which the store answers;
		// what its own view keeps of the keys it read is allowed as in L2.
		for (const failing of [true, false]) {
			it(`L1: keeps no state for ${failing ? "failed deletes whose outcome stays unknown" : "deletes the store answers (calibration)"}`, async () => {
				const { thread, main, dir } = await open();
				const deleting = async (from: number, to: number) => {
					const keys = Array.from({ length: to - from }, (_, i) => `${dir}/unresolved-drop-${from + i}.jsonl`);
					await inBatches(keys, 500, key => main.unlink(key).catch(() => undefined));
				};
				if (failing) await thread.fault("unresolved-drops");
				await deleting(0, 200);
				const at200 = await thread.state();
				await deleting(200, 200 + MEASURED_DELETES);
				const at4000 = await thread.state();
				const measured = growth(at200, at4000);
				const counted = countGrowth(at200, at4000);
				const verdict = stateVerdict(at4000, measured, counted);
				const heap = { bound: OBJECT_GROWTH_BOUND, bounded: measured.objectCount < OBJECT_GROWTH_BOUND };
				console.log(
					JSON.stringify({
						row: "L1 state",
						adapter,
						failing,
						at200: at200.objectCount,
						measured,
						counted,
						counts: at4000.counts,
						verdict,
						heap,
					}),
				);
				expect({ verdict, heap }).toEqual({
					verdict: { by: verdict.by, bounded: true },
					heap: { bound: OBJECT_GROWTH_BOUND, bounded: true },
				});
			}, 300_000);
		}

		// L1, control: the store refuses the delete before it deletes anything, once, and a read proves the transcript
		// still there. The caller sees the store's own error (a definite refusal), or the delete done on a retry, well
		// within the deadline, and never the unresolved name.
		it("L1 control: answers a refused delete whose transcript a read shows with the store's own error or a retry", async () => {
			const { thread, main, dir } = await open();
			const key = `${dir}/refused-unlink.jsonl`;
			await main.writeText(key, header("refused-session"));
			await thread.fault("refuse-unlink");
			const started = performance.now();
			const answer = await main.unlink(key).then(
				() => ({ name: "done", message: "" }),
				(error: Error) => ({ name: error.name, message: error.message }),
			);
			const elapsedMs = Math.round(performance.now() - started);
			const actual = await stored(main, key);
			console.log(JSON.stringify({ row: "L1 control", adapter, elapsedMs, answer, actual }));
			const contract =
				answer.name === "done"
					? actual === "absent"
					: answer.message.includes("the store refused to unlink") &&
						answer.name !== "SessionDropUnresolvedError" &&
						actual === header("refused-session");
			expect({ contract, byDeadline: elapsedMs <= DROP_DEADLINE_MS + DEADLINE_SLACK_MS }).toEqual({
				contract: true,
				byDeadline: true,
			});
		}, 60_000);

		// L2. Three worker clients that spool stay resident and never open the paths main deletes. Between 200 and
		// 4,000 ordinary deletes each count the thread keeps of its own records grows by at most COUNT_GROWTH_BOUND;
		// where it counts none, its objects after a full collection grow by at most OBJECT_GROWTH_BOUND (see
		// stateVerdict). Before the fix each delete left a marker in every spooling client and a path record they
		// kept alive. Calibration: the same deletes with the three clients closed first, whose records the thread
		// reclaims at once.
		for (const resident of [true, false]) {
			it(`L2: keeps bounded state over many deletes of paths ${resident ? "resident spooling clients never opened" : "with no spooling client resident (calibration)"}`, async () => {
				const { thread, main, dir } = await open();
				const clients = [thread.client("resident-1"), thread.client("resident-2"), thread.client("resident-3")];
				if (!resident) for (const gone of clients) await closePeer(thread, main, gone);
				// A round trip on each resident client's own link: the thread has taken each in before the deletes.
				else for (const live of clients) await live.coordination.get("recovery-row", live.client);
				const deleting = async (from: number, to: number) => {
					const keys = Array.from({ length: to - from }, (_, i) => `${dir}/deleted-${from + i}.jsonl`);
					await inBatches(keys, 100, async key => {
						await main.writeText(key, header("deleted-session"));
						await main.unlink(key);
					});
				};
				await deleting(0, 200);
				const at200 = await thread.state();
				await deleting(200, 200 + MEASURED_DELETES);
				const at4000 = await thread.state();
				const measured = growth(at200, at4000);
				const counted = countGrowth(at200, at4000);
				const verdict = stateVerdict(at4000, measured, counted);
				console.log(
					JSON.stringify({
						row: "L2 state",
						adapter,
						resident,
						at200: at200.objectCount,
						measured,
						counted,
						counts: at4000.counts,
						verdict,
					}),
				);
				expect(verdict).toEqual({ by: verdict.by, bounded: true });
			}, 300_000);
		}

		// L2, control: a client that opened a path and holds entries of it keeps them through many deletes of other
		// paths, and its takeover writes them once.
		it("L2 control: keeps a client's entries of its own path through many deletes of other paths", async () => {
			const { thread, main, dir } = await open();
			const peer = thread.client("peer");
			const key = `${dir}/kept.jsonl`;
			const kept = header("kept-session");
			const tail = entry("b1000001", null, "held through the deletes");
			await main.writeText(key, kept);
			expect(writerOf(peer, key, "kept-session", false).accept(key, [tail], kept, true)).toBe(true);
			const keys = Array.from({ length: 400 }, (_, i) => `${dir}/deleted-${i}.jsonl`);
			await inBatches(keys, 100, async other => {
				await main.writeText(other, header("deleted-session"));
				await main.unlink(other);
			});
			await closePeer(thread, main, peer);
			const exit = await main.drainAndRelease(EXIT_BOUND_MS);
			const actual = await stored(main, key);
			console.log(JSON.stringify({ row: "L2 control", adapter, exit: exit.spool, actual }));
			expect(actual).toBe(kept + tail.line);
		}, 120_000);

		// N1. A child worker spooled an entry of a child transcript under the root's artifacts directory, and no read of
		// the thread has shown the child. Main deletes the root with its SQL descendants. The child's takeover must not
		// publish the child again: the delete removed it. Before the fix only the root's drop was recorded, and the
		// takeover made the child from its header. Control: a key outside the exact prefix (`rooted/`, not `root/`)
		// survives the delete, and its takeover writes its tail.
		for (const inside of [true, false]) {
			it(`N1: ${inside ? "keeps a child the root's delete removed absent after its worker's takeover" : "keeps a key outside the root's exact prefix, and writes its tail (control)"}`, async () => {
				const { thread, main, dir } = await open();
				const child = thread.client("child");
				const root = `${dir}/root.jsonl`;
				const inner = `${dir}/root/child.jsonl`;
				const outer = `${dir}/rooted/child.jsonl`;
				const innerEntry = entry("b1000001", null, "the child's tail");
				const outerEntry = entry("b1000001", null, "the outer key's tail");
				await main.writeText(root, header("root-session"));
				await main.writeText(inner, header("child-session"));
				await main.writeText(outer, header("outer-session"));
				const innerWriter = writerOf(child, inner, "child-session", false);
				const outerWriter = writerOf(child, outer, "outer-session", false);
				expect(innerWriter.accept(inner, [innerEntry], header("child-session"), true)).toBe(true);
				expect(outerWriter.accept(outer, [outerEntry], header("outer-session"), true)).toBe(true);
				await main.deleteSessionWithArtifacts?.(root);
				expect({
					root: await stored(main, root),
					inner: await stored(main, inner),
					outer: await stored(main, outer),
				}).toEqual({ root: "absent", inner: "absent", outer: header("outer-session") });
				await closePeer(thread, main, child);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = { inner: await stored(main, inner), outer: await stored(main, outer) };
				console.log(JSON.stringify({ row: "N1", adapter, inside, exit: exit.spool, actual }));
				if (inside) expect(actual.inner).toBe("absent");
				else expect(actual.outer).toBe(header("outer-session") + outerEntry.line);
			}, 60_000);
		}

		// N2. A real manager moves its session A to another directory. The rename A to B commits while an entry is
		// accepted; moving its subagent transcripts then fails (their destination is taken), and the rollback moves B
		// back to A. Another entry is accepted while that rollback is held, and the worker ends before the manager
		// hears of it. The newest binding at A wins: A holds the session with each pending entry once, and B is absent.
		// A manager on another worker, still bound to the original A binding, appends after the round trip: its entry
		// is refused. Controls: with no move, that other manager's entry lands at A (the refusal is the round trip's);
		// and while the rollback is held another session takes A, the rollback fails, and the entries are recovered at
		// B, where the move left the session.
		for (const form of ["round trip", "no move, control", "rollback refused, control"] as const) {
			it(`N2: places the entries of a move that rolled back at the newest binding of the key (${form})`, async () => {
				const { thread, main, dir } = await open();
				const worker = thread.client("worker");
				const other = thread.client("other-worker");
				const manager = SessionManager.create(dir, `${dir}/a`, worker);
				manager.appendMessage(userTurn("before the move"));
				manager.appendMessage(createAssistantMessage("a reply before the move"));
				await within(thread, "the manager's first flush", manager.flush());
				const a = manager.getSessionFile();
				if (!a) throw new Error("UNKNOWN: the manager allocated no session file");
				const b = path.join(`${dir}/b`, path.basename(a));
				// A subagent transcript under A's artifacts directory, and another session's at its place under B's: the
				// tree's move fails after the session's own rename committed, and the move rolls back.
				const childA = `${a.slice(0, -".jsonl".length)}/child.jsonl`;
				const childB = `${b.slice(0, -".jsonl".length)}/child.jsonl`;
				await main.writeText(childA, header("child-session"));
				await main.writeText(childB, header("blocking-session"));
				manager.appendMessage(userTurn("before the other manager loads"));
				await within(thread, "the manager's second flush", manager.flush());
				// Bound to the original A binding: it loads A before the move, current then; with no move it stays
				// current, so its entry lands, as the control shows.
				const taken = form === "rollback refused, control";
				const stale = taken
					? undefined
					: await within(thread, "the other manager's open", SessionManager.open(a, `${dir}/a`, other));
				let move = "no move";
				let duringMove: string | undefined;
				let duringRollback: string | undefined;
				if (form !== "no move, control") {
					await thread.fault("hold-renames", `/${path.basename(a)}`);
					const moving = outcome(manager.moveTo(dir, `${dir}/b`));
					await within(thread, "the rename A to B", thread.held("rename-1"));
					duringMove = manager.appendMessage(userTurn("recorded while A moves to B"));
					await thread.fault("release-rename-1");
					await within(thread, "the rename A to B settling", thread.held("rename-1-settled"));
					await within(thread, "the rollback B to A", thread.held("rename-2"));
					if (taken) await main.writeText(a, header("taking-session"));
					duringRollback = manager.appendMessage(userTurn("recorded while B moves back to A"));
					await within(thread, "the worker's close", closePeer(thread, main, worker));
					await thread.fault("release-rename-2");
					await within(thread, "the rollback settling", thread.held("rename-2-settled"));
					move = await within(thread, "the move's answer", moving);
				} else {
					// As in the round trip, the manager's worker ends before the other manager appends.
					await within(thread, "the worker's close", closePeer(thread, main, worker));
				}
				const staleEntry = stale?.appendMessage(userTurn("from the original A binding"));
				if (stale) await within(thread, "the other manager's flush", settled(stale.flush()));
				await within(thread, "the other worker's close", closePeer(thread, main, other));
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = { a: await stored(main, a), b: await stored(main, b) };
				const pending = [duringMove, duringRollback].filter((id): id is string => id !== undefined);
				const ids = [...pending, ...(staleEntry ? [staleEntry] : [])];
				console.log(
					JSON.stringify({ row: "N2", adapter, form, move, held: thread.heldLog, exit: exit.spool, actual }),
				);
				const session = manager.getSessionId();
				// How often each pending entry and the other manager's entry may appear at a path.
				const tally = (pendingCount: number, staleCount: number): Record<string, number> =>
					Object.fromEntries([
						...pending.map(id => [id, pendingCount]),
						...(staleEntry ? [[staleEntry, staleCount]] : []),
					]);
				const expected = {
					"round trip": { a: { session, entries: tally(1, 0) }, b: { session: "absent", entries: tally(0, 0) } },
					"no move, control": {
						a: { session, entries: tally(1, 1) },
						b: { session: "absent", entries: tally(0, 0) },
					},
					"rollback refused, control": {
						a: { session: "taking-session", entries: tally(0, 0) },
						b: { session, entries: tally(1, 0) },
					},
				}[form];
				expect({
					a: { session: sessionOf(actual.a), entries: counts(actual.a, ids) },
					b: { session: sessionOf(actual.b), entries: counts(actual.b, ids) },
				}).toEqual(expected);
			}, 120_000);
		}

		// N2 for a child main moves for another worker. Main's manager moves its session; the subagent transcript under
		// its artifacts directory, written by a child manager on a worker, moves with it. A second transcript there has
		// its destination taken, so the tree's move restores the child: B back to A. The child's manager records an
		// entry during each rename, and its worker ends while the restore is held. The child is back at A with both
		// entries once, and B is absent. Control: while the restore is held another session takes the child's A key, the
		// restore fails, and the entries are recovered at B.
		for (const taken of [false, true]) {
			it(`N2: places a child's entries after main moved its tree and restored it ${taken ? "where a failed restore left the child (control)" : "once, at the child's newest binding"}`, async () => {
				const { thread, main, dir } = await open();
				const worker = thread.client("worker");
				const parent = SessionManager.create(dir, `${dir}/a`, main);
				parent.appendMessage(userTurn("the parent's turn"));
				parent.appendMessage(createAssistantMessage("the parent's reply"));
				await within(thread, "the parent's flush", parent.flush());
				const root = parent.getSessionFile();
				if (!root) throw new Error("UNKNOWN: the parent allocated no session file");
				const treeA = root.slice(0, -".jsonl".length);
				const treeB = path.join(`${dir}/b`, path.basename(treeA));
				// The child's own manager on the worker makes its transcript under the parent's artifacts directory; its
				// name starts with the time it was made, so it sorts before `z-blocked.jsonl` and moves first.
				const child = SessionManager.create(dir, treeA, worker);
				child.appendMessage(userTurn("the child's turn"));
				child.appendMessage(createAssistantMessage("the child's reply"));
				await within(thread, "the child's flush", child.flush());
				const childA = child.getSessionFile();
				if (!childA) throw new Error("UNKNOWN: the child allocated no session file");
				const childB = path.join(treeB, path.basename(childA));
				// This one's destination is taken: its move fails, and the child's move is undone.
				await main.writeText(`${treeA}/z-blocked.jsonl`, header("blocked-child-session"));
				await main.writeText(`${treeB}/z-blocked.jsonl`, header("blocking-session"));
				await thread.fault("hold-renames", `/${path.basename(childA)}`);
				const moving = outcome(parent.moveTo(dir, `${dir}/b`));
				await within(thread, "the child's rename A to B", thread.held("rename-1"));
				const duringMove = child.appendMessage(userTurn("recorded while main moves the child to B"));
				await thread.fault("release-rename-1");
				await within(thread, "the child's rename settling", thread.held("rename-1-settled"));
				await within(thread, "the child's restore B to A", thread.held("rename-2"));
				if (taken) await main.writeText(childA, header("taking-session"));
				const duringRestore = child.appendMessage(userTurn("recorded while main moves the child back"));
				await within(thread, "the worker's close", closePeer(thread, main, worker));
				await thread.fault("release-rename-2");
				await within(thread, "the child's restore settling", thread.held("rename-2-settled"));
				const move = await within(thread, "the move's answer", moving);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const actual = { a: await stored(main, childA), b: await stored(main, childB) };
				const ids = [duringMove, duringRestore];
				console.log(
					JSON.stringify({
						row: "N2 child",
						adapter,
						taken,
						move,
						held: thread.heldLog,
						exit: exit.spool,
						actual,
					}),
				);
				const session = child.getSessionId();
				const once = { [duringMove]: 1, [duringRestore]: 1 };
				const none = { [duringMove]: 0, [duringRestore]: 0 };
				expect({
					a: { session: sessionOf(actual.a), entries: counts(actual.a, ids) },
					b: { session: sessionOf(actual.b), entries: counts(actual.b, ids) },
				}).toEqual(
					taken
						? { a: { session: "taking-session", entries: none }, b: { session, entries: once } }
						: { a: { session, entries: once }, b: { session: "absent", entries: none } },
				);
			}, 120_000);
		}

		// N2 for each write of the manager still bound to the original A binding. A manager on a worker makes A, and a
		// manager on another worker opens it. The first moves A to B; the tree's move fails and the move rolls back, so
		// the transcript is back at A at a new placement, and the first manager's worker ends. The other manager then
		// writes: an entry, or its whole body (a header change). The thread refuses its writer handle by name, and the
		// manager continues in a sibling that holds the write once: no error reports the write lost, and A holds none
		// of it. Control: with no move, the write lands at A and the manager stays there.
		for (const write of ["an entry", "its whole body"] as const) {
			for (const moved of [true, false]) {
				it(`N2: keeps the write of a manager bound to the original A binding in a sibling once (${write}${moved ? "" : ", no move, control"})`, async () => {
					const { thread, main, dir } = await open();
					const worker = thread.client("worker");
					const other = thread.client("other-worker");
					const manager = SessionManager.create(dir, `${dir}/a`, worker);
					manager.appendMessage(userTurn("before the move"));
					manager.appendMessage(createAssistantMessage("a reply before the move"));
					await within(thread, "the manager's flush", manager.flush());
					const a = manager.getSessionFile();
					if (!a) throw new Error("UNKNOWN: the manager allocated no session file");
					const session = manager.getSessionId();
					const b = path.join(`${dir}/b`, path.basename(a));
					// The tree's move fails after the session's own rename committed, and the move rolls back.
					await main.writeText(`${a.slice(0, -".jsonl".length)}/child.jsonl`, header("child-session"));
					await main.writeText(`${b.slice(0, -".jsonl".length)}/child.jsonl`, header("blocking-session"));
					const stale = await within(
						thread,
						"the other manager's open",
						SessionManager.open(a, `${dir}/a`, other),
					);
					const errors: string[] = [];
					const notices: string[] = [];
					stale.onPersistenceError(error => errors.push(`${error.name}: ${error.message}`));
					const place = (file: string): string => (file === a ? "A" : file);
					stale.onPersistenceNotice(notice => notices.push(`${notice.reason} from ${place(notice.from)}`));
					const move = moved
						? await within(thread, "the move", outcome(manager.moveTo(dir, `${dir}/b`)))
						: "no move";
					// The moving manager's worker ends before the other manager writes, as in the rows above.
					await within(thread, "the worker's close", closePeer(thread, main, worker));
					const before = { a: sessionOf(await stored(main, a)), b: sessionOf(await stored(main, b)) };
					const key = "set by the manager bound to the original A binding";
					let written = "answered";
					let entryId = "";
					if (write === "an entry") entryId = stale.appendMessage(userTurn("from the original A binding"));
					else written = await within(thread, "the whole write", outcome(stale.setTaskPromptCacheKey(key)));
					const flushed = await within(thread, "the other manager's flush", outcome(stale.flush()));
					const file = stale.getSessionFile();
					await within(thread, "the other worker's close", closePeer(thread, main, other));
					const exit = await main.drainAndRelease(EXIT_BOUND_MS);
					const actual = {
						a: await stored(main, a),
						sibling: file && file !== a ? await stored(main, file) : "none",
					};
					console.log(
						JSON.stringify({
							row: "N2 stale writer",
							adapter,
							write,
							moved,
							move,
							before,
							written,
							flushed,
							file,
							errors,
							notices,
							exit: exit.spool,
							actual,
						}),
					);
					// How many times `text` holds the write: the entry, or the header the whole write set.
					const holds = (text: string): number =>
						write === "an entry"
							? (counts(text, [entryId])[entryId] ?? 0)
							: lines(text).filter(line => line.type === "session" && line.taskPromptCacheKey === key).length;
					expect({
						before,
						written,
						flushed,
						left: file !== a,
						a: holds(actual.a),
						sibling: holds(actual.sibling),
						errors,
						notices,
					}).toEqual({
						before: { a: session, b: "absent" },
						written: "answered",
						flushed: "answered",
						left: moved,
						a: moved ? 0 : 1,
						sibling: moved ? 1 : 0,
						errors: [],
						notices: moved ? ["replaced from A"] : [],
					});
				}, 120_000);
			}
		}
	});
}
