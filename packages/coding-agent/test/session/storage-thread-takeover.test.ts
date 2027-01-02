/**
 * A dead worker client's takeover on the session storage thread (`session/storage-thread-entry.ts`, `closePeer`;
 * `session/storage-thread-spool.ts`), against whole-body writes the client sent, drops and moves of its keys and
 * other clients' writes. Each row has its control.
 *
 * A worker's manager hands its entries to the thread through a writer handle bound to one transcript (a verified
 * open of the stored one, or the reservation of the one it makes); the rows attach handles as managers do. Two files
 * of one session are two transcripts: only a move (the thread's own rename) takes a transcript, and the entries it
 * holds, to another key.
 *
 * - Attempts: each whole body is an attempt of its own, and only its own answer settles it. Two refused bodies of one
 *   key, answered in either order, leave the client's entry for the takeover and no body; a takeover waits for a
 *   body still in flight after another body of the transcript was refused.
 * - Source retention: an entry stays spooled until a read of its transcript shows it; a body the store took and
 *   another client then rewrote before the read leaves the entries to the takeover. A body the caller cancelled
 *   leaves each entry to its own transcript's takeover, whether the client closed before or after the refusal, and a
 *   deleted transcript stays absent.
 * - Identity: an entry is known by its transcript and id together. Another session's body that holds an entry with
 *   the same id leaves the spooled entry to its own transcript, and no takeover writes after another session's
 *   transcript.
 * - Reservation: the takeover holds the destination of a body of the client still in flight, and every key it
 *   adopts, before the close returns: another client's atomic write of such a key waits until the takeover ended,
 *   and a synchronous write of it makes the takeover read the key again. A write that waited runs only if its client
 *   is still there. A reserved transcript is installed only by the read-back of its own create: while the create is
 *   in flight, no verified open binds to it.
 * - Drops: a drop that removed a transcript ends it, whatever drops follow; a handle of it keeps nothing more. A
 *   recreation is a new transcript, whose entries the takeover writes once a read shows its create landed (a refused
 *   body recreates nothing), also when it names the same session and lands while the delete still runs. A failed drop
 *   reads the store again until a read decides, and ends only what the drop found when it began: a reservation made
 *   while it read still holds. A delete of a session ends the transcripts under its directory too.
 * - Stale handles: moves of another client that take a transcript away and bring it back end the binding a handle
 *   was attached to; its accept and its whole-body writes are refused by name (`StaleWriterError`), where a drop's
 *   handle gets `false`. A handle the manager detached keeps nothing and binds nothing.
 * - Moves: a move's answer applies to the transcript the move found at the source, never to another session made at
 *   the source before the answer came; that body does not end the moving transcript, whose entries, spooled before
 *   and during the move, go with it to the destination.
 *
 * PostgreSQL and the MySQL family (MySQL or MariaDB, whichever `OMP_TEST_SQL_MYSQL_URL` names): the thread opens its
 * SQL store on the row's own database. The faults are those of `./fixtures/storage-thread-fault-entry.ts`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { SessionWriterHandle } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const BACKENDS: readonly { adapter: SqlSessionStorageAdapter; url: string | undefined }[] = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

/** The exit's bound in these rows: long enough for every takeover a row lets finish. */
const EXIT_BOUND_MS = 4_000;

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

async function startThread(dsn: string): Promise<FaultThread> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	return thread;
}

/**
 * Close `peer` as the host does when its worker ends, and return once the thread has taken the close in: the shared
 * coordination slot the peer set clears only then.
 */
async function closePeer(thread: FaultThread, main: RemoteSessionStorage, peer: RemoteSessionStorage): Promise<void> {
	peer.coordination.put("takeover-row", peer.client, true);
	expect(await peer.coordination.get("takeover-row", peer.client)).toBe(true);
	const cleared = main.coordination.whenClear("takeover-row", peer.client);
	peer.close(`the row ended ${peer.client}`);
	thread.clientClosed(peer.client);
	await cleared;
}

/** A session's header line, as a manager writes it first. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/takeover" })}\n`;
}

/**
 * `peer`'s writer handle for the transcript of session `id` at `path`: bound to the stored one (a manager's verified
 * open), or, with `create`, reserving the one it makes there (a lazy create).
 */
function writerOf(peer: RemoteSessionStorage, path: string, id: string, create = false): SessionWriterHandle {
	const writer = peer.attachWriter?.(path, { session: id, create });
	if (!writer) throw new Error("UNKNOWN: this client serves no attachWriter");
	return writer;
}

/** One entry a manager made, as its spool holds it. */
function entry(
	id: string,
	parentId: string | null,
	data: string,
): { id: string; parentId: string | null; line: string } {
	return { id, parentId, line: `${JSON.stringify({ type: "custom", id, parentId, customType: "takeover", data })}\n` };
}

/** What the store holds at `path`, or `absent`. */
function stored(main: RemoteSessionStorage, path: string): Promise<string> {
	return main.readText(path).then(
		text => text,
		(error: Error) => (error.message.includes("ENOENT") ? "absent" : error.message),
	);
}

/** `"answered"`, or the message the write was refused with. */
function outcome(write: Promise<unknown>): Promise<string> {
	return write.then(
		() => "answered",
		(error: Error) => error.message,
	);
}

/** Whether `work` settled within `ms`. */
function settlesWithin(work: Promise<unknown>, ms: number): Promise<"settled" | "waiting"> {
	return Promise.race([work.then(() => "settled" as const), Bun.sleep(ms).then(() => "waiting" as const)]);
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`a dead client's takeover on the session storage thread (${adapter})`, () => {
		const open = async () => {
			const db = await cliDatabase(adapter, url ?? "");
			cleanups.push(async () => {
				await db[Symbol.asyncDispose]();
			});
			const tmp = TempDir.createSync("@storage-thread-takeover-");
			cleanups.push(() => tmp.removeSync());
			const thread = await startThread(db.dsn);
			return { thread, main: client(thread, "main"), peer: thread.client("peer"), dir: tmp.path() };
		};

		// Two transcripts of one session, at two keys. A delete of the first lost its reply after the store removed
		// it, and the first read of its outcome failed: the thread reads again, finds it gone, and ends it. A body of the
		// second that also holds the first's entry, which its caller cancelled (its guard turned false), brings nothing
		// of the first back. Before the fix another unread drop after it let the thread forget the first, and the
		// cancelled body's undo put the entry back, so the takeover wrote the deleted session back. Control: no other
		// drop.
		for (const laterDrop of [false, true]) {
			it(`keeps a session whose delete had an unread outcome absent after a cross-path body the caller cancelled${laterDrop ? ", with another unread drop after it" : " (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const old = `${dir}/undecided-deleted.jsonl`;
				const sibling = `${dir}/guard.jsonl`;
				const e1 = entry("b1000001", null, "accepted before the delete");
				const e2 = entry("b1000002", null, "accepted on the sibling");
				await main.writeText(old, header("f3"));
				await main.writeText(sibling, header("f3"));
				expect(writerOf(peer, old, "f3").accept(old, [e1], header("f3"), true)).toBe(true);
				const writer = writerOf(peer, sibling, "f3");
				expect(writer.accept(sibling, [e2], header("f3"), true)).toBe(true);
				await thread.fault("undecided-unlinks");
				await expect(main.unlink(old)).rejects.toThrow("the reply was lost after the store deleted");
				let valid = true;
				await thread.fault("hold-publish");
				const writing = outcome(
					peer.writeTextAtomic(sibling, header("f3") + e1.line + e2.line, {
						commitGuard: () => valid,
						writerHandle: writer.id,
					}),
				);
				await thread.held("publish");
				if (laterDrop) {
					await expect(main.unlink(`${dir}/undecided-later-1.jsonl`)).rejects.toThrow(
						"unreachable before it deleted",
					);
				}
				valid = false;
				peer.commitGuardsChanged?.();
				await thread.fault("release-publish");
				await thread.held("publish-settled");
				expect(await writing).toBe("answered");
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ old: await stored(main, old), sibling: await stored(main, sibling) }).toEqual({
					old: "absent",
					sibling: header("f3") + e2.line,
				});
			}, 60_000);
		}

		// Two transcripts of one session; a body of the second that also holds the first's entry, which its caller
		// cancelled, the client closed before the store refused it: the takeover holds both keys, waits for the body's
		// answer, and writes each entry into its own transcript. Before the fix the takeover of the first key ran while
		// the body held its entry, and wrote nothing there. Control: the client closed after the refusal.
		for (const closedFirst of [false, true]) {
			it(`writes each entry on its own path after a cross-path body the caller cancelled, the client closed ${closedFirst ? "before the refusal" : "after it (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const old = `${dir}/original-guard.jsonl`;
				const sibling = `${dir}/guard.jsonl`;
				const e1 = entry("b1000001", null, "accepted on the original");
				const e2 = entry("b1000002", null, "accepted on the sibling");
				await main.writeText(old, header("f5"));
				await main.writeText(sibling, header("f5"));
				expect(writerOf(peer, old, "f5").accept(old, [e1], header("f5"), true)).toBe(true);
				const writer = writerOf(peer, sibling, "f5");
				expect(writer.accept(sibling, [e2], header("f5"), true)).toBe(true);
				let valid = true;
				await thread.fault("hold-publish");
				const writing = outcome(
					peer.writeTextAtomic(sibling, header("f5") + e1.line + e2.line, {
						commitGuard: () => valid,
						writerHandle: writer.id,
					}),
				);
				await thread.held("publish");
				valid = false;
				peer.commitGuardsChanged?.();
				if (!closedFirst) {
					await thread.fault("release-publish");
					expect(await writing).toBe("answered");
				}
				await closePeer(thread, main, peer);
				if (closedFirst) {
					await thread.fault("release-publish");
					await thread.held("publish-settled");
				}
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ old: await stored(main, old), sibling: await stored(main, sibling) }).toEqual({
					old: header("f5") + e1.line,
					sibling: header("f5") + e2.line,
				});
			}, 60_000);
		}

		// Two whole bodies of one path, each refused (each states a size the store does not hold), answered in either
		// order: each refusal retires its own attempt only, the entry stays spooled, and the takeover writes it with no
		// body's content. Before the fix a refusal put back the spool's content from before the other body, so the
		// order decided what the takeover wrote. Control: the second body sent after the first was answered.
		for (const order of ["one after the other (control)", "a, then b", "b, then a"] as const) {
			it(`writes the client's entry, and no body, after two refused bodies of one path answered ${order}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/two-bodies.jsonl`;
				const e1 = entry("b1000001", null, "accepted on its own");
				const body = (name: "a" | "b"): string =>
					header("two-bodies") + e1.line + entry(`${name}0000001`, e1.id, `held-publish-${name}`).line;
				await main.writeText(path, header("two-bodies"));
				const writer = writerOf(peer, path, "two-bodies");
				expect(writer.accept(path, [e1], header("two-bodies"), true)).toBe(true);
				await thread.fault("hold-marked-publishes");
				const send = (name: "a" | "b"): Promise<string> =>
					outcome(peer.writeTextAtomic(path, body(name), { expectedSize: 1, writerHandle: writer.id }));
				const answers: string[] = [];
				if (order === "one after the other (control)") {
					for (const name of ["a", "b"] as const) {
						const writing = send(name);
						await thread.held(`publish-${name}`);
						await thread.fault(`release-publish-${name}`);
						answers.push(await writing);
					}
				} else {
					const a = send("a");
					await thread.held("publish-a");
					const b = send("b");
					await thread.held("publish-b");
					for (const name of order === "a, then b" ? (["a", "b"] as const) : (["b", "a"] as const)) {
						await thread.fault(`release-publish-${name}`);
						await thread.held(`publish-${name}-settled`);
					}
					answers.push(await a, await b);
				}
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ refused: answers.map(answer => answer !== "answered"), stored: await stored(main, path) }).toEqual(
					{
						refused: [true, true],
						stored: header("two-bodies") + e1.line,
					},
				);
			}, 60_000);
		}

		// A refused body answered while a later body of the same transcript, which holds an entry the manager handed over
		// before it moved the session (the thread's own rename took the transcript from the source key), is still in
		// flight: the refusal settles its own attempt, so the takeover waits for the later body, whose read-back shows
		// the entry, and writes nothing more. Control: the later body alone.
		for (const refusedFirst of [false, true]) {
			it(`leaves a moved transcript's entry to a body still in flight${refusedFirst ? " after an earlier body of it was refused" : ", with no earlier body (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/own-answer-source.jsonl`;
				const destination = `${dir}/own-answer.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				const markerA = entry("a0000001", null, "held-publish-a");
				const markerB = entry("b0000001", e1.id, "held-publish-b");
				await main.writeText(source, header("own-answer"));
				const writer = writerOf(peer, source, "own-answer");
				expect(writer.accept(source, [e1], header("own-answer"), true)).toBe(true);
				await peer.rename(source, destination);
				await thread.fault("hold-marked-publishes");
				const a = refusedFirst
					? outcome(
							peer.writeTextAtomic(destination, header("own-answer") + markerA.line, {
								expectedSize: 1,
								writerHandle: writer.id,
							}),
						)
					: undefined;
				if (a) await thread.held("publish-a");
				const body = header("own-answer") + e1.line + markerB.line;
				void outcome(
					peer.writeTextAtomic(destination, body, {
						expectedSize: Buffer.byteLength(header("own-answer")),
						writerHandle: writer.id,
					}),
				);
				await thread.held("publish-b");
				if (a) {
					await thread.fault("release-publish-a");
					await thread.held("publish-a-settled");
					expect(await a).not.toBe("answered");
				}
				await closePeer(thread, main, peer);
				await thread.fault("release-publish-b");
				await thread.held("publish-b-settled");
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ source: await stored(main, source), destination: await stored(main, destination) }).toEqual({
					source: "absent",
					destination: body,
				});
			}, 60_000);
		}

		// A drop the store confirmed ends its transcript, so a body of another transcript of the session that holds the
		// dropped one's entry, and was then refused, brings nothing of it back, however many keys were dropped after it.
		// Before the fix the thread remembered only the 256 newest drops, and the refused body's undo put the entry back
		// on a path it had forgotten, so the takeover wrote the deleted session back. Controls: 255 later drops, and a
		// body that lands.
		for (const [later, lands] of [
			[255, false],
			[256, false],
			[256, true],
		] as const) {
			it(`keeps a deleted session absent after ${later} later drops and a cross-path body that ${lands ? "lands (control)" : "was refused"}${later === 255 ? " (control)" : ""}`, async () => {
				const { thread, main, peer, dir } = await open();
				const old = `${dir}/deleted.jsonl`;
				const sibling = `${dir}/sibling.jsonl`;
				const e1 = entry("b1000001", null, "accepted before the delete");
				const e2 = entry("b1000002", null, "accepted on the sibling");
				await main.writeText(old, header("new2"));
				await main.writeText(sibling, header("new2"));
				expect(writerOf(peer, old, "new2").accept(old, [e1], header("new2"), true)).toBe(true);
				const writer = writerOf(peer, sibling, "new2");
				expect(writer.accept(sibling, [e2], header("new2"), true)).toBe(true);
				let valid = true;
				await thread.fault("hold-publish");
				const body = header("new2") + e1.line + e2.line;
				const writing = outcome(
					peer.writeTextAtomic(sibling, body, { commitGuard: () => valid, writerHandle: writer.id }),
				);
				await thread.held("publish");
				await main.unlink(old);
				for (let n = 0; n < later; n++) {
					const path = `${dir}/later-${n}.jsonl`;
					await main.writeText(path, header(`later-${n}`));
					await main.unlink(path);
				}
				if (!lands) {
					valid = false;
					peer.commitGuardsChanged?.();
				}
				await thread.fault("release-publish");
				await thread.held("publish-settled");
				expect(await writing).toBe("answered");
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ old: await stored(main, old), sibling: await stored(main, sibling) }).toEqual({
					old: "absent",
					sibling: lands ? body : header("new2") + e2.line,
				});
			}, 180_000);
		}

		// Another client's write of a path the takeover is writing waits until the takeover ended: an atomic one is held
		// at the thread, and a synchronous one (which the thread never holds) makes the takeover's own write refused at
		// its publish, so the takeover reads the path again. The live content has the stored content's length, so a
		// stated size cannot tell them apart. Before the fix the live write ran while the takeover waited, and the
		// takeover then wrote over it. Control: the live write after the takeover ended.
		for (const live of ["writeTextAtomic", "writeTextSync", "after the takeover (control)"] as const) {
			it(`keeps another client's ${live === "after the takeover (control)" ? "atomic write after the takeover ended (control)" : `${live} of a path the takeover is writing`}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/takeover-held.jsonl`;
				const e0 = entry("b1000000", null, "stored before the client ended, padded to leave room");
				const e1 = entry("b1000001", e0.id, "spooled after it");
				const before = header("takeover-held") + e0.line;
				await main.writeText(path, before);
				expect(writerOf(peer, path, "takeover-held").accept(path, [e1], undefined, true)).toBe(true);
				const base = header("takeover-live") + entry("c0000001", null, "").line;
				const liveText =
					header("takeover-live") +
					entry("c0000001", null, "x".repeat(Buffer.byteLength(before) - Buffer.byteLength(base))).line;
				expect(Buffer.byteLength(liveText)).toBe(Buffer.byteLength(before));
				await thread.fault("hold-takeover-write");
				await closePeer(thread, main, peer);
				await thread.held("takeover-write");
				let early: "settled" | "waiting" | "not raced" = "not raced";
				if (live === "writeTextAtomic") {
					const writing = main.writeTextAtomic(path, liveText);
					early = await settlesWithin(thread.held("live-write"), 1_000);
					await thread.fault("release-takeover-write");
					await writing;
				} else if (live === "writeTextSync") {
					main.writeTextSync?.(path, liveText);
					await thread.fault("release-takeover-write");
				} else {
					await thread.fault("release-takeover-write");
					await thread.held("takeover-write-settled");
					await main.drainAndRelease(EXIT_BOUND_MS);
					await main.writeTextAtomic(path, liveText);
				}
				await main.drainAndRelease(EXIT_BOUND_MS);
				const order = thread.heldLog.filter(what => what === "takeover-write-settled" || what === "live-write");
				expect({ early, stored: await stored(main, path), order }).toEqual({
					early: live === "writeTextAtomic" ? "waiting" : "not raced",
					stored: liveText,
					order: live === "writeTextSync" ? ["takeover-write-settled"] : ["takeover-write-settled", "live-write"],
				});
			}, 60_000);
		}

		// The takeover holds the destination of the dead client's body still in flight, though no transcript the client
		// spooled entries of is there: another client's write of it waits until the body was answered and the takeover
		// ended, while the takeover writes the client's entry into its own transcript at the source. Before the fix that
		// write ran at once, and the body published over it. Control: the body answered before the close.
		for (const inFlight of [false, true]) {
			it(`holds the destination of a body ${inFlight ? "still in flight" : "answered before the close (control)"} against another client's write`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/union-source.jsonl`;
				const destination = `${dir}/union-destination.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				await main.writeText(source, header("union"));
				await main.writeText(destination, header("union"));
				expect(writerOf(peer, source, "union").accept(source, [e1], header("union"), true)).toBe(true);
				await thread.fault("hold-publish");
				const writing = outcome(
					peer.writeTextAtomic(destination, header("union") + e1.line, { commitGuard: () => true }),
				);
				await thread.held("publish");
				if (!inFlight) {
					await thread.fault("release-publish");
					expect(await writing).toBe("answered");
				}
				await closePeer(thread, main, peer);
				const live = main.writeTextAtomic(destination, header("union-live"));
				const early = await settlesWithin(live, 1_000);
				if (inFlight) {
					await thread.fault("release-publish");
					await thread.held("publish-settled");
				}
				await live;
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({
					early,
					source: await stored(main, source),
					destination: await stored(main, destination),
				}).toEqual({
					early: inFlight ? "waiting" : "settled",
					source: header("union") + e1.line,
					destination: header("union-live"),
				});
			}, 60_000);
		}

		// A body the store took holds the entries a manager handed over at both keys of a move (the thread's own rename
		// took the transcript to the destination); another client then rewrote the destination, in the same session,
		// before the thread read the body back. The read shows another write's content, so the entries stay spooled,
		// and the takeover writes them after what the store holds. Before the fix an entry left its spool when the body
		// was staged, and nothing wrote it. Control: no rewrite, so the read shows both entries at the destination and
		// the takeover writes nothing.
		for (const overwritten of [false, true]) {
			it(`keeps a moved transcript's entries spooled ${overwritten ? "when another client rewrote it before the read-back" : "until the read-back shows them (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/retention-source.jsonl`;
				const destination = `${dir}/readback-held.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				const e2 = entry("b1000002", e1.id, "spooled on the destination");
				const live = header("retention") + entry("c0000001", null, "another client's rewrite").line;
				await main.writeText(source, header("retention"));
				const writer = writerOf(peer, source, "retention");
				expect(writer.accept(source, [e1], header("retention"), true)).toBe(true);
				await peer.rename(source, destination);
				expect(writer.accept(destination, [e2], undefined, true)).toBe(true);
				await thread.fault("hold-readback");
				const body = header("retention") + e1.line + e2.line;
				expect(await outcome(peer.writeTextAtomic(destination, body, { writerHandle: writer.id }))).toBe(
					"answered",
				);
				await settlesWithin(thread.held("readback"), 2_000);
				if (overwritten) await main.writeTextAtomic(destination, live);
				await thread.fault("release-readback");
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ source: await stored(main, source), destination: await stored(main, destination) }).toEqual(
					overwritten
						? { source: "absent", destination: live + e1.line + e2.line }
						: { source: "absent", destination: body },
				);
			}, 60_000);
		}

		// A drop the store confirmed ends the transcript at the key: every handle of it, of every client, keeps nothing
		// more. A body that recreates the session is a new transcript, reserved by a handle of its own (a manager's lazy
		// create), whose entries the thread keeps and the takeover writes. Before the fix a dropped path refused every
		// later entry, the recreated session's too. Control: no drop, and both clients' entries are written.
		for (const dropped of [false, true]) {
			it(`${dropped ? "keeps the entries of a session recreated after a drop, and refuses the dropped transcript's" : "keeps every entry of a session no drop ended (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const other = thread.client("other");
				const path = `${dir}/generation.jsonl`;
				const e1 = entry("b1000001", null, "spooled before the drop");
				const e2 = entry("b1000002", e1.id, "made after the drop");
				const e3 = entry("b1000003", null, "in the recreating body");
				const e4 = entry("b1000004", e3.id, "made after the recreation");
				const otherEntry = entry("c0000001", e2.id, "another client's");
				await main.writeText(path, header("generation"));
				const writer = writerOf(peer, path, "generation");
				const otherWriter = writerOf(other, path, "generation");
				expect(writer.accept(path, [e1], header("generation"), true)).toBe(true);
				if (dropped) await main.unlink(path);
				const accepted = {
					old: writer.accept(path, [e2], undefined, true),
					other: otherWriter.accept(path, [otherEntry], header("generation"), true),
				};
				if (dropped) {
					const recreating = writerOf(peer, path, "generation-2", true);
					const recreated = header("generation-2") + e3.line;
					expect(
						await outcome(
							peer.writeTextAtomic(path, recreated, { expectedSize: null, writerHandle: recreating.id }),
						),
					).toBe("answered");
					const next = recreating.accept(path, [e4], header("generation-2"), true);
					await closePeer(thread, main, peer);
					await closePeer(thread, main, other);
					await main.drainAndRelease(EXIT_BOUND_MS);
					expect({ accepted, next, stored: await stored(main, path) }).toEqual({
						accepted: { old: false, other: false },
						next: true,
						stored: recreated + e4.line,
					});
					return;
				}
				await closePeer(thread, main, peer);
				await closePeer(thread, main, other);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ accepted, stored: await stored(main, path) }).toEqual({
					accepted: { old: true, other: true },
					stored: header("generation") + e1.line + e2.line + otherEntry.line,
				});
			}, 60_000);
		}

		// Another session's body holds an entry with the id of an entry the client spooled for its transcript at another
		// key: ids are unique within one session only, and a read of another transcript retires nothing of this one, so
		// the takeover writes the spooled entry into its own transcript. Before the fix a body carried, and its
		// read-back retired, any spooled entry whose id it held, so the source entry was written nowhere. Control: the
		// other entry's id differs.
		for (const collide of [false, true]) {
			it(`keeps a spooled entry on its path after another session's body ${collide ? "that holds an entry with the same id" : "with no such id (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/identity-source.jsonl`;
				const destination = `${dir}/identity-other.jsonl`;
				const original = entry("b1000001", null, "spooled on the source, in no other transcript");
				const unrelated = entry(collide ? original.id : "c1000001", null, "an entry of another session");
				await main.writeText(source, header("identity-source"));
				await main.writeText(destination, header("identity-other"));
				expect(
					writerOf(peer, source, "identity-source").accept(source, [original], header("identity-source"), true),
				).toBe(true);
				const writer = writerOf(peer, destination, "identity-other");
				expect(writer.accept(destination, [unrelated], header("identity-other"), true)).toBe(true);
				const body = header("identity-other") + unrelated.line;
				expect(await outcome(peer.writeTextAtomic(destination, body, { writerHandle: writer.id }))).toBe(
					"answered",
				);
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ source: await stored(main, source), destination: await stored(main, destination) }).toEqual({
					source: header("identity-source") + original.line,
					destination: body,
				});
			}, 60_000);
		}

		// A drop ended the transcript a handle of the client is bound to, and the client's body that would have made the
		// file again was refused: the handle stays ended, so a later entry of it is not kept, and the takeover writes
		// nothing into the transcript another client made at the key since. Before the fix the refused body reopened the
		// spool. Control: no body was sent.
		for (const refused of [false, true]) {
			it(`keeps a dropped session's spool closed ${refused ? "after the client's recreating body was refused" : "with no recreating body (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/recreation-refused.jsonl`;
				const old = header("recreation-old");
				const replacement = header("recreation-new");
				const e1 = entry("b1000001", null, "accepted before the drop");
				const stale = entry("b1000002", null, "made after the refused body");
				await main.writeText(path, old);
				const writer = writerOf(peer, path, "recreation-old");
				expect(writer.accept(path, [e1], old, true)).toBe(true);
				await main.unlink(path);
				const answer = refused
					? await outcome(
							peer.writeTextAtomic(path, old + e1.line, { expectedSize: 10_000, writerHandle: writer.id }),
						)
					: "";
				await main.writeTextAtomic(path, replacement, { expectedSize: null });
				const accepted = writer.accept(path, [stale], old, true);
				await closePeer(thread, main, peer);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				expect({
					refused: answer !== "answered",
					accepted,
					stored: await stored(main, path),
					confirmed: exit.spool.confirmed,
				}).toEqual({ refused: true, accepted: false, stored: replacement, confirmed: 0 });
			}, 60_000);
		}

		// A delete removed the transcript, its reply was lost and the first read of its outcome failed; the thread read
		// again, found no file, and ended the transcript before the delete answered. Another client then made a new
		// session at the key: the old transcript's entry is written nowhere. Before the fix the takeover took the key's
		// existence for the old transcript and wrote the old session's entry into the new one. Control: the delete
		// failed before it removed anything, so the read shows the session's own transcript and the takeover writes the
		// entry after it.
		for (const removed of [false, true]) {
			it(`${removed ? "writes nothing into another session made at a path after a delete with an unread outcome" : "writes the entry after a delete with an unread outcome that removed nothing (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = removed ? `${dir}/undecided-deleted.jsonl` : `${dir}/undecided-later-1.jsonl`;
				const old = header("unread-old");
				const replacement = header("unread-new");
				const e1 = entry("b1000001", null, "accepted for the old session");
				await main.writeText(path, old);
				expect(writerOf(peer, path, "unread-old").accept(path, [e1], old, true)).toBe(true);
				await thread.fault("undecided-unlinks");
				await expect(main.unlink(path)).rejects.toThrow(
					removed ? "the reply was lost after the store deleted" : "unreachable before it deleted",
				);
				if (removed) await main.writeTextAtomic(path, replacement, { expectedSize: null });
				await closePeer(thread, main, peer);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const { confirmed, dropped, diverged } = exit.spool;
				expect({ stored: await stored(main, path), confirmed, dropped, diverged }).toEqual(
					removed
						? { stored: replacement, confirmed: 0, dropped: 0, diverged: 0 }
						: { stored: old + e1.line, confirmed: 1, dropped: 0, diverged: 0 },
				);
			}, 60_000);
		}

		// The same session made again at the key while a delete of it still runs: the delete removed the transcript,
		// its reply was lost, and the read of its outcome is held, so the thread has not ended the old transcript when
		// another client's body, fenced on no file, recreates the session there. The recreation is a new transcript:
		// the old one's entry is written nowhere. Without the fence and the running drop, the same session id made the
		// body read as the old transcript's rewrite, and the takeover wrote the old entry after the recreation. Control:
		// with no drop, a rewrite of the same session fenced on its size continues the transcript, and the takeover
		// writes the entry after it.
		for (const recreated of [true, false]) {
			it(`${recreated ? "writes nothing into the same session made again at a path while its delete runs" : "writes the entry after a rewrite of the same session fenced on its size (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/same-session/undecided-deleted.jsonl`;
				const old = header("unread-same");
				const e1 = entry("b1000001", null, "accepted for the first transcript");
				const body = old + entry("b2000001", null, "the body's own").line;
				await main.writeText(path, old);
				expect(writerOf(peer, path, "unread-same").accept(path, [e1], old, true)).toBe(true);
				if (recreated) {
					await thread.fault("undecided-unlinks");
					await thread.fault("hold-failed-readback", "/same-session/undecided-deleted.jsonl");
					const unlinking = outcome(main.unlink(path));
					await thread.held("failed-readback");
					await main.writeTextAtomic(path, body, { expectedSize: null });
					await thread.fault("release-failed-readback");
					expect(await unlinking).toContain("the reply was lost after the store deleted");
				} else {
					await main.writeTextAtomic(path, body, { expectedSize: Buffer.byteLength(old) });
				}
				await closePeer(thread, main, peer);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				console.log(JSON.stringify({ row: "same-session recreation", recreated, exit: exit.spool }));
				expect(await stored(main, path)).toBe(recreated ? body : body + e1.line);
			}, 60_000);
		}

		// Another client's atomic write of a path the takeover holds waits until the takeover ended; its client closed
		// while it waited, so it never runs, and the takeover's entry stays. Before the fix the write ran after the
		// takeover, for a client that had already heard the link's close, and wrote over the entry. Control: the client
		// stays, and its write runs after the takeover.
		for (const disconnect of [false, true]) {
			it(`${disconnect ? "drops a held write whose client closed while it waited" : "runs a held write after the takeover when its client stays (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const other = thread.client("other");
				const path = `${dir}/takeover-held.jsonl`;
				const initial = header("admission");
				const saved = entry("b1000001", null, "accepted before the close");
				const replacement = header("admission-live");
				await main.writeText(path, initial);
				expect(writerOf(peer, path, "admission").accept(path, [saved], initial, true)).toBe(true);
				await thread.fault("hold-takeover-write");
				await closePeer(thread, main, peer);
				await thread.held("takeover-write");
				const writing = outcome(other.writeTextAtomic(path, replacement));
				// A reply on the other client's link: the thread has taken its write in, and holds it.
				await other.coordination.get("admission-row", "barrier");
				if (disconnect) await closePeer(thread, main, other);
				await thread.fault("release-takeover-write");
				await thread.held("takeover-write-settled");
				const ran = await settlesWithin(thread.held("live-write"), 1_000);
				if (ran === "settled") await thread.held("live-write-settled");
				const answer = await writing;
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ ran, answered: answer === "answered", stored: await stored(main, path) }).toEqual(
					disconnect
						? { ran: "waiting", answered: false, stored: initial + saved.line }
						: { ran: "settled", answered: true, stored: replacement },
				);
			}, 60_000);
		}

		// A handle the manager detached is one the thread no longer holds: an accept that names it keeps nothing and
		// binds nothing, though another manager's handle keeps the transcript installed at the key, and the takeover
		// writes nothing of it. Control: a handle the client holds keeps the entry, and the takeover writes it.
		for (const detached of [true, false]) {
			it(`${detached ? "keeps nothing of an accept that names a handle the client detached" : "keeps an accept through a handle the client holds (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/detached-handle.jsonl`;
				const head = header("detached-handle");
				const e1 = entry("b1000001", null, "accepted through the handle");
				await main.writeText(path, head);
				const handle = writerOf(peer, path, "detached-handle");
				// Another manager of the session: its handle keeps the transcript installed after the first detached.
				writerOf(peer, path, "detached-handle");
				if (detached) handle.detach();
				const kept = handle.accept(path, [e1], head, true);
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ kept, stored: await stored(main, path) }).toEqual(
					detached ? { kept: false, stored: head } : { kept: true, stored: head + e1.line },
				);
			}, 60_000);
		}

		// A move's answer applies to the transcript the move found at the source, never to whatever the key holds when
		// the answer comes, and the transcript's spool goes with it. The store renamed A to B, and before the thread
		// heard it another client made another session at A, which a manager of that session then opened and wrote to.
		// The mover's manager spooled entries before the move and while its answer was held, before and after that
		// body. The new body is another transcript, not an end of the moving one: the new session stays at A with its
		// manager's entry, and each of the mover's entries lands at B once. When the rename's reply is lost after the
		// store renamed, no read can prove where the transcript is (a body landed at A): its entries are reported held,
		// never written and never dropped. Control: with no new session at A, the transcript goes to B with the entries
		// spooled before and during the move.
		for (const form of ["answered", "answer lost", "control"] as const) {
			it(`${form === "control" ? "moves the transcript the move found to the destination (control)" : `keeps a session made at the source before a move's answer where it was made (${form})`}`, async () => {
				const { thread, main, peer, dir } = await open();
				const other = thread.client("other");
				const a = `${dir}/late-answer/a.jsonl`;
				const b = `${dir}/late-answer/b.jsonl`;
				const moved = header("late-moved");
				const made = header("late-made");
				const e1 = entry("b1000001", null, "the mover's, before the move");
				const e3 = entry("b1000002", e1.id, "the mover's, while the answer is held");
				const e4 = entry("b1000003", e3.id, "the mover's, after the new body");
				const e2 = entry("b2000001", null, "the new session's");
				await main.writeText(a, moved);
				const mover = writerOf(peer, a, "late-moved");
				const kept = [mover.accept(a, [e1], moved, true)];
				await thread.fault("hold-rename-answers", "/late-answer/a.jsonl");
				const moving = outcome(peer.renameNoReplace?.(a, b) ?? Promise.reject(new Error("no renameNoReplace")));
				await thread.held("rename-answer-1");
				kept.push(mover.accept(a, [e3], moved, true));
				if (form !== "control") {
					await main.writeTextAtomic(a, made, { expectedSize: null });
					kept.push(writerOf(other, a, "late-made").accept(a, [e2], made, true));
					kept.push(mover.accept(a, [e4], moved, true));
				}
				await thread.fault(form === "answer lost" ? "release-rename-answer-lost-1" : "release-rename-answer-1");
				expect(await moving).toContain(form === "answer lost" ? "was lost after the store renamed" : "answered");
				await closePeer(thread, main, other);
				await closePeer(thread, main, peer);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				console.log(JSON.stringify({ row: "late move answer", form, exit: exit.spool }));
				const { held, diverged, dropped } = exit.spool;
				const mine = moved + e1.line + e3.line;
				const expected = {
					answered: { kept: [true, true, true, true], a: made + e2.line, b: mine + e4.line, held: 0 },
					"answer lost": { kept: [true, true, true, true], a: made + e2.line, b: moved, held: 1 },
					control: { kept: [true, true], a: "absent", b: mine, held: 0 },
				}[form];
				expect({ kept, a: await stored(main, a), b: await stored(main, b), held, diverged, dropped }).toEqual({
					...expected,
					diverged: 0,
					dropped: 0,
				});
			}, 60_000);
		}

		// A failed delete's outcome read ends only what the delete found at the key when it began. A manager reserved
		// the key for a lazy create while the read was held: the read then showed no file, the delete answered, and
		// the reservation still holds, so the manager's entry makes the file at the takeover. Control: a reservation
		// made before the delete began is the delete's, and ends with it: its entry is kept nowhere.
		for (const during of [true, false]) {
			it(`${during ? "keeps a reservation made while a failed delete's outcome is read" : "ends a reservation made before the delete began (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/later-reserved/undecided-deleted.jsonl`;
				const made = header("later-reserved");
				const e1 = entry("b1000001", null, "the new manager's");
				await main.writeText(path, header("later-old"));
				await thread.fault("undecided-unlinks");
				await thread.fault("hold-failed-readback", "/later-reserved/undecided-deleted.jsonl");
				const early = during ? undefined : writerOf(peer, path, "later-reserved", true);
				const unlinking = outcome(main.unlink(path));
				await thread.held("failed-readback");
				const handle = early ?? writerOf(peer, path, "later-reserved", true);
				await thread.fault("release-failed-readback");
				expect(await unlinking).toContain("the reply was lost after the store deleted");
				const kept = handle.accept(path, [e1], made, true);
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ kept, stored: await stored(main, path) }).toEqual(
					during ? { kept: true, stored: made + e1.line } : { kept: false, stored: "absent" },
				);
			}, 60_000);
		}

		// A reserved transcript is installed only by the read-back of its own create. While the create is held before
		// the store runs it, another manager's verified open of the session finds no file and keeps nothing: it binds
		// to no transcript the store has not shown. Control: once the create answered, the open binds to the
		// transcript the create made, and the takeover writes its entry.
		for (const inFlight of [true, false]) {
			it(`${inFlight ? "binds no verified open to a reserved transcript while its create is in flight" : "binds a verified open to the transcript a create made (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const other = thread.client("other");
				const path = `${dir}/reserved-open.jsonl`;
				const head = header("reserved-open");
				const body = head + entry("b1000001", null, "held-publish-a").line;
				const e2 = entry("b2000001", null, "the opener's");
				const creator = writerOf(peer, path, "reserved-open", true);
				await thread.fault("hold-marked-publishes");
				const options = { expectedSize: null, writerHandle: creator.id };
				const creating = outcome(peer.writeTextAtomic(path, body, options));
				await thread.held("publish-a");
				let kept: boolean | undefined;
				if (inFlight) kept = writerOf(other, path, "reserved-open").accept(path, [e2], head, true);
				await thread.fault("release-publish-a");
				expect(await creating).toBe("answered");
				if (!inFlight) kept = writerOf(other, path, "reserved-open").accept(path, [e2], head, true);
				await closePeer(thread, main, other);
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ kept, stored: await stored(main, path) }).toEqual(
					inFlight ? { kept: false, stored: body } : { kept: true, stored: body + e2.line },
				);
			}, 60_000);
		}

		// A delete of a session takes the transcripts under its directory (a subagent's) with it: a manager of such a
		// transcript keeps nothing after the delete. Control: an unlink of the session's file alone leaves the
		// transcript under its directory, whose entry the takeover writes.
		for (const root of [true, false]) {
			it(`${root ? "ends a transcript under a session's directory with the session's delete" : "keeps a transcript under a session's directory at an unlink of the session's file (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const session = `${dir}/root-drop.jsonl`;
				const child = `${dir}/root-drop/child.jsonl`;
				const childHead = header("root-child");
				const e1 = entry("b1000001", null, "the subagent's");
				await main.writeText(session, header("root-drop"));
				await main.writeText(child, childHead);
				const handle = writerOf(peer, child, "root-child");
				if (root) await main.deleteSessionWithArtifacts(session);
				else await main.unlink(session);
				const kept = handle.accept(child, [e1], childHead, true);
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ kept, stored: await stored(main, child) }).toEqual(
					root ? { kept: false, stored: "absent" } : { kept: true, stored: childHead + e1.line },
				);
			}, 60_000);
		}

		// Another client made a different session at a path the client spooled an entry on, with no drop: the takeover
		// writes nothing after another session's transcript, though the entry (with no parent) would follow it, and
		// reports the entry diverged. Before the fix it appended the entry to the other session. Control: the same
		// session's rewrite, after which the takeover writes the entry.
		for (const otherSession of [false, true]) {
			it(`${otherSession ? "writes nothing after another session's transcript at the path" : "writes the entry after its own session's rewrite of the path (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/replaced.jsonl`;
				const own = header("replaced-own");
				const e1 = entry("b1000001", null, "spooled with no parent");
				await main.writeText(path, own);
				expect(writerOf(peer, path, "replaced-own").accept(path, [e1], own, true)).toBe(true);
				const rewritten = otherSession ? header("replaced-other") : own;
				await main.writeTextAtomic(path, rewritten);
				await closePeer(thread, main, peer);
				const exit = await main.drainAndRelease(EXIT_BOUND_MS);
				const { confirmed, diverged } = exit.spool;
				expect({ stored: await stored(main, path), confirmed, diverged }).toEqual(
					otherSession
						? { stored: rewritten, confirmed: 0, diverged: 1 }
						: { stored: own + e1.line, confirmed: 1, diverged: 0 },
				);
			}, 60_000);
		}

		// A handle names the binding current when it was attached. Moves of another client that take the transcript
		// away and bring it back end that binding: the handle's accept, and a whole-body write that names the handle,
		// are refused by name (StaleWriterError), so its manager can tell them from a drop. Controls: after one move the
		// handle follows the transcript, and keeps entries and writes at its new key; a drop that removed the
		// transcript answers the accept with false.
		for (const form of ["round trip", "one move, control", "dropped, control"] as const) {
			it(`refuses a handle whose transcript another client moved away and back, by name (${form})`, async () => {
				const { thread, main, peer, dir } = await open();
				const mover = thread.client("mover");
				const a = `${dir}/a/stale-handle.jsonl`;
				const b = `${dir}/b/stale-handle.jsonl`;
				const head = header("stale-handle");
				await main.writeText(a, head);
				const handle = writerOf(peer, a, "stale-handle");
				// The mover's own manager holds the transcript too, as a verified open binds it.
				writerOf(mover, a, "stale-handle");
				if (form === "dropped, control") await main.unlink(a);
				else {
					await mover.rename(a, b);
					if (form === "round trip") await mover.rename(b, a);
				}
				let accepted: string;
				try {
					accepted = String(handle.accept(a, [entry("c1000001", null, "after the moves")], undefined, true));
				} catch (error) {
					accepted = (error as Error).name;
				}
				// The whole-body write goes to the key the transcript is at now, fenced on what it holds.
				const at = form === "one move, control" ? b : a;
				const body = head + entry("c1000002", null, "a whole body").line;
				const options = { expectedSize: Buffer.byteLength(head), writerHandle: handle.id };
				const written =
					form === "dropped, control"
						? "not written"
						: await peer.writeTextAtomic(at, body, options).then(
								() => "answered",
								(error: Error) => error.name,
							);
				expect({ accepted, written }).toEqual(
					{
						"round trip": { accepted: "StaleWriterError", written: "StaleWriterError" },
						"one move, control": { accepted: "true", written: "answered" },
						"dropped, control": { accepted: "false", written: "not written" },
					}[form],
				);
			}, 60_000);
		}
	});
}
