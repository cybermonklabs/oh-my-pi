/**
 * What the session storage thread answers for each entry a worker's manager hands it, when the entry's session was
 * dropped (`session/storage-thread-entry.ts`, `spoolAccept`, `beginPathDrop` and `notePathDropped`).
 *
 * The drop of a session wins over every write of its path, so an entry made on a dropped session is never written.
 * Each such entry gets an answer by its id: one made after the drop is refused in the call's receipt (canceled,
 * reason "dropped"), and one spooled before the drop is said dropped when the drop lands. Before the fix the first
 * call returned nothing at all, a success with no entry in it, and the second entry was forgotten without a word.
 * The control in each row is an entry on a session nobody dropped, in the same thread: it is spooled, and its
 * client's takeover adopts it.
 *
 * Only a drop that leaves no session there counts: a drop the store refused leaves the session readable, and the
 * answer must say what the store holds, so its entries stay spooled and later ones are accepted. Before the fix the
 * thread counted the drop before the store answered: a refused one canceled every later entry as dropped. The rows
 * of two drops the store made are that row's control.
 *
 * PostgreSQL only: the thread opens its SQL store on the row's own database. The thread is
 * `./fixtures/storage-thread-fault-entry.ts`, which forwards the lines it logs (`forward-lines`) and refuses one
 * drop on `refuse-one-unlink`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

/** The line the thread logs when it refuses entries made on a dropped session. */
const REFUSED_LINE = "Session storage thread: entries made on a dropped session were not spooled";

/** The line the thread logs when a drop lands on entries a client had spooled. */
const DROPPED_LINE =
	"Session storage thread: a session was dropped; the entries its client spooled there are not written";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

async function startThread(dsn: string): Promise<FaultThread> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	await thread.fault("forward-lines");
	return thread;
}

/** One entry as a manager spools it: its id, no parent, and its line. */
function entry(id: string) {
	return { id, parentId: null, line: `${JSON.stringify({ type: "message", id })}\n` };
}

/** `work`'s outcome as text, bounded: a call that never settles reads "no answer" instead of holding the row. */
function outcomeOf(work: Promise<unknown>): Promise<string> {
	return Promise.race([
		work.then(
			value => `done: ${typeof value === "string" ? value : JSON.stringify(value)}`,
			(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
		),
		Bun.sleep(10_000).then(() => "no answer"),
	]);
}

/** A session header as a manager writes one, for a session the row stores before it drops it. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/a4" })}\n`;
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(25);
	}
	return check();
}

describe.skipIf(!POSTGRES_URL)("the spool's answer for entries of a dropped session (PostgreSQL)", () => {
	it("refuses by id each entry made on a session already dropped, and spools one made on another", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const main = thread.client("main");
		const peer = thread.client("w-a4");
		if (!peer.spoolAccept) throw new Error("UNKNOWN: this client serves no spoolAccept");
		const dropped = "/a4/dropped-before.jsonl";
		const kept = "/a4/kept.jsonl";
		// The drop reaches the thread first: main deletes the session's file.
		await main.unlink(dropped).catch(() => undefined);
		const refused = peer.spoolAccept(dropped, [entry("a4d00001"), entry("a4d00002")], undefined, true);
		const accepted = peer.spoolAccept(kept, [entry("a4c00001")], undefined, true);
		const said = await waitFor(() => thread.lines.some(line => line.message === REFUSED_LINE), 5_000);
		const refusedLines = thread.lines
			.filter(line => line.message === REFUSED_LINE)
			.map(line => ({ client: line.details?.client, path: line.details?.path, entries: line.details?.entries }));
		// The control: the entry on the session nobody dropped was spooled, so the client's takeover adopts it. With
		// no prefix and no stored file it cannot follow anything, which the exit report counts as diverged.
		peer.close("the worker ended");
		thread.clientClosed("w-a4");
		const exit = await main.drainAndRelease(5_000);
		expect({
			refused,
			accepted,
			said,
			refusedLines,
			adopted: { diverged: exit.spool.diverged, dropped: exit.spool.dropped, heldPaths: exit.spool.heldPaths },
		}).toEqual({
			refused: { path: dropped, accepted: [], canceled: ["a4d00001", "a4d00002"], reason: "dropped" },
			accepted: { path: kept, accepted: ["a4c00001"], canceled: [] },
			said: true,
			refusedLines: [{ client: "w-a4", path: dropped, entries: ["a4d00001", "a4d00002"] }],
			adopted: { diverged: 1, dropped: 0, heldPaths: [] },
		});
	}, 60_000);

	it("says dropped, by id, each entry a client had spooled on a session when its drop lands", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const main = thread.client("main");
		const peer = thread.client("w-a4b");
		if (!peer.spoolAccept) throw new Error("UNKNOWN: this client serves no spoolAccept");
		const dropped = "/a4/dropped-after.jsonl";
		const kept = "/a4/kept-after.jsonl";
		peer.spoolAccept(dropped, [entry("a4b00001"), entry("a4b00002")], undefined, true);
		peer.spoolAccept(kept, [entry("a4b0c001")], undefined, true);
		// The drop lands on entries the thread spooled for the peer.
		await main.unlink(dropped).catch(() => undefined);
		const said = await waitFor(() => thread.lines.some(line => line.message === DROPPED_LINE), 5_000);
		const droppedLines = thread.lines
			.filter(line => line.message === DROPPED_LINE)
			.map(line => ({
				client: line.details?.client,
				path: line.details?.path,
				entries: line.details?.entries,
				outcome: line.details?.outcome,
			}));
		peer.close("the worker ended");
		thread.clientClosed("w-a4b");
		const exit = await main.drainAndRelease(5_000);
		expect({
			said,
			droppedLines,
			// The control: the kept session's entry is adopted (diverged: it follows no stored file), and the dropped
			// one is not adopted a second time.
			adopted: { diverged: exit.spool.diverged, dropped: exit.spool.dropped, heldPaths: exit.spool.heldPaths },
		}).toEqual({
			said: true,
			droppedLines: [{ client: "w-a4b", path: dropped, entries: ["a4b00001", "a4b00002"], outcome: "dropped" }],
			adopted: { diverged: 1, dropped: 0, heldPaths: [] },
		});
	}, 60_000);

	it("drops two stored sessions: each later entry is refused, an earlier one is said dropped, reads fail", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const main = thread.client("main");
		const one = thread.client("w-del-1");
		const two = thread.client("w-del-2");
		if (!one.spoolAccept || !two.spoolAccept) throw new Error("UNKNOWN: this client serves no spoolAccept");
		const first = "/a4/deleted-one.jsonl";
		const second = "/a4/deleted-two.jsonl";
		const kept = "/a4/deleted-kept.jsonl";
		await main.writeText(first, header("a4-del-one"));
		await main.writeText(second, header("a4-del-two"));
		await main.writeText(kept, header("a4-del-kept"));
		// The control of the store: each session is there before its drop.
		const before = [await outcomeOf(main.readText(first)), await outcomeOf(main.readText(second))];
		one.spoolAccept(first, [entry("a4e00001")], undefined, true);
		const drops = [await outcomeOf(main.unlink(first)), await outcomeOf(main.unlink(second))];
		const said = await waitFor(() => thread.lines.some(line => line.message === DROPPED_LINE), 5_000);
		const afterFirst = one.spoolAccept(first, [entry("a4e00002")], undefined, true);
		const afterSecond = two.spoolAccept(second, [entry("a4e00003"), entry("a4e00004")], undefined, true);
		const reads = [await outcomeOf(main.readText(first)), await outcomeOf(main.readText(second))];
		one.close("the worker ended");
		two.close("the worker ended");
		thread.clientClosed("w-del-1");
		thread.clientClosed("w-del-2");
		const exit = await main.drainAndRelease(5_000);
		expect({
			before,
			drops,
			said,
			droppedLines: thread.lines
				.filter(line => line.message === DROPPED_LINE)
				.map(line => ({ client: line.details?.client, path: line.details?.path, entries: line.details?.entries })),
			receipts: [afterFirst, afterSecond],
			reads: reads.map(read => read.startsWith("failed: ") && read.includes("ENOENT")),
			// The control: the session nobody dropped is read back as stored.
			kept: await outcomeOf(main.readText(kept)),
			exit: { drained: exit.drained, dropped: exit.spool.dropped, heldPaths: exit.spool.heldPaths },
		}).toEqual({
			before: [`done: ${header("a4-del-one")}`, `done: ${header("a4-del-two")}`],
			drops: ["done: undefined", "done: undefined"],
			said: true,
			droppedLines: [{ client: "w-del-1", path: first, entries: ["a4e00001"] }],
			receipts: [
				{ path: first, accepted: [], canceled: ["a4e00002"], reason: "dropped" },
				{ path: second, accepted: [], canceled: ["a4e00003", "a4e00004"], reason: "dropped" },
			],
			reads: [true, true],
			kept: `done: ${header("a4-del-kept")}`,
			exit: { drained: true, dropped: 0, heldPaths: [] },
		});
	}, 60_000);

	it("keeps a session the store refused to drop: its spooled entry stays, and a later one is spooled", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const main = thread.client("main");
		const peer = thread.client("w-keep");
		if (!peer.spoolAccept) throw new Error("UNKNOWN: this client serves no spoolAccept");
		const path = "/a4/still-there.jsonl";
		await main.writeText(path, header("a4-still-there"));
		peer.spoolAccept(path, [entry("a4k00001")], undefined, true);
		await thread.fault("refuse-one-unlink");
		const drop = await outcomeOf(main.unlink(path));
		const read = await outcomeOf(main.readText(path));
		const later = peer.spoolAccept(path, [entry("a4k00002")], undefined, true);
		// Give a line about the drop time to arrive: none may come.
		await Bun.sleep(300);
		const droppedLines = thread.lines.filter(
			line => line.message === DROPPED_LINE || line.message === REFUSED_LINE,
		).length;
		peer.close("the worker ended");
		thread.clientClosed("w-keep");
		const exit = await main.drainAndRelease(5_000);
		const { confirmed, unmaterialized, diverged, held, lost, dropped } = exit.spool;
		expect({
			drop,
			read,
			later,
			droppedLines,
			// Both entries stayed spooled, so the client's takeover took them up: one path adopted, none dropped.
			adopted: { taken: confirmed + unmaterialized + diverged + held + lost, dropped },
		}).toEqual({
			drop: `failed: fixture fault: the store refused to drop ${path}`,
			read: `done: ${header("a4-still-there")}`,
			later: { path, accepted: ["a4k00002"], canceled: [] },
			droppedLines: 0,
			adopted: { taken: 1, dropped: 0 },
		});
	}, 60_000);
});
