/**
 * A dead worker client's takeover on the session storage thread (`session/storage-thread-entry.ts`, `closePeer`;
 * `session/storage-thread-spool.ts`), against whole-body writes the client sent, drops of its paths and other
 * clients' writes. Each row has its control.
 *
 * - Attempts: each whole body is an attempt of its own, and only its own answer settles it. Two refused bodies of one
 *   path, answered in either order, leave the client's entry for the takeover and no body; a takeover waits for a
 *   body still in flight after another body of the path was refused.
 * - Source retention: an entry a body carried stays on the path it was spooled for until a read shows it where the
 *   body went; a body the store took and another client then overwrote before the read leaves the entry to the
 *   takeover. A cross-path body the caller cancelled leaves each entry on its own path, whether the client closed
 *   before or after the refusal, and keeps a session whose delete had an unread outcome absent. A body carries an
 *   entry to another path only for the same session (a session moved there), so these rows write one session's
 *   header at both paths.
 * - Identity: an entry is known by its session and id together. Another session's body that holds an entry with the
 *   same id leaves the spooled entry on its path, and no takeover writes after another session's transcript.
 * - Reservation: the takeover holds the destination of a body of the client still in flight, and every path it
 *   adopts, before the close returns: another client's atomic write of such a path waits until the takeover ended,
 *   and a synchronous write of it makes the takeover read the path again. A write that waited runs only if its client
 *   is still there.
 * - Generations: a drop that removed the transcript closes every spooling client's spool of the path, however many
 *   paths were dropped after it; a body that recreates the session starts the next generation, whose entries the
 *   takeover writes, once a read shows the session it names there (a refused one reopens nothing). After a drop with
 *   an unread outcome, the transcript found at the path counts as the one the drop left only when it is the session's.
 *
 * PostgreSQL and the MySQL family (MySQL or MariaDB, whichever `OMP_TEST_SQL_MYSQL_URL` names): the thread opens its
 * SQL store on the row's own database. The faults are those of `./fixtures/storage-thread-fault-entry.ts`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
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

		// A cross-path body the caller cancelled (its guard turned false) while a delete of the source path had an
		// unread outcome: the carried entry stays on its source path, whose takeover reads the store first and finds
		// the session gone. Before the fix another unread drop after it let the thread forget the first, and the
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
				expect(peer.spoolAccept?.(old, [e1], header("f3"), true)).toBe(true);
				expect(peer.spoolAccept?.(sibling, [e2], header("f3"), true)).toBe(true);
				await thread.fault("undecided-unlinks");
				await expect(main.unlink(old)).rejects.toThrow("the reply was lost after the store deleted");
				let valid = true;
				await thread.fault("hold-publish");
				const writing = outcome(
					peer.writeTextAtomic(sibling, header("f3") + e1.line + e2.line, { commitGuard: () => valid }),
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

		// A cross-path body the caller cancelled, the client closed before the store refused it: the takeover holds
		// both paths, waits for the body's answer, and writes each entry on the path it was spooled for. Before the fix
		// the takeover of the source path ran while the body held its entry, and wrote nothing there. Control: the
		// client closed after the refusal.
		for (const closedFirst of [false, true]) {
			it(`writes each entry on its own path after a cross-path body the caller cancelled, the client closed ${closedFirst ? "before the refusal" : "after it (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const old = `${dir}/original-guard.jsonl`;
				const sibling = `${dir}/guard.jsonl`;
				const e1 = entry("b1000001", null, "accepted on the original");
				const e2 = entry("b1000002", null, "accepted on the sibling");
				await main.writeText(old, header("f5"));
				await main.writeText(sibling, header("f5"));
				expect(peer.spoolAccept?.(old, [e1], header("f5"), true)).toBe(true);
				expect(peer.spoolAccept?.(sibling, [e2], header("f5"), true)).toBe(true);
				let valid = true;
				await thread.fault("hold-publish");
				const writing = outcome(
					peer.writeTextAtomic(sibling, header("f5") + e1.line + e2.line, { commitGuard: () => valid }),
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
				expect(peer.spoolAccept?.(path, [e1], header("two-bodies"), true)).toBe(true);
				await thread.fault("hold-marked-publishes");
				const send = (name: "a" | "b"): Promise<string> =>
					outcome(peer.writeTextAtomic(path, body(name), { expectedSize: 1 }));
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

		// A refused body answered while a later body of the same destination, which carried an entry spooled on another
		// path, is still in flight: the refusal settles its own attempt, so the takeover of the entry's source path waits
		// for the later body, whose read-back shows the entry at the destination, and writes nothing on the source. (The
		// destination's own takeover waits for every write in flight on its path, whichever attempt a refusal settled.)
		// Control: the later body alone.
		for (const refusedFirst of [false, true]) {
			it(`leaves a carried entry to a body still in flight${refusedFirst ? " after an earlier body of its destination was refused" : ", with no earlier body (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/own-answer-source.jsonl`;
				const destination = `${dir}/own-answer.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				const markerA = entry("a0000001", null, "held-publish-a");
				const markerB = entry("b0000001", e1.id, "held-publish-b");
				await main.writeText(source, header("own-answer"));
				await main.writeText(destination, header("own-answer"));
				expect(peer.spoolAccept?.(source, [e1], header("own-answer"), true)).toBe(true);
				await thread.fault("hold-marked-publishes");
				const a = refusedFirst
					? outcome(peer.writeTextAtomic(destination, header("own-answer") + markerA.line, { expectedSize: 1 }))
					: undefined;
				if (a) await thread.held("publish-a");
				const body = header("own-answer") + e1.line + markerB.line;
				void outcome(
					peer.writeTextAtomic(destination, body, { expectedSize: Buffer.byteLength(header("own-answer")) }),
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
					source: header("own-answer"),
					destination: body,
				});
			}, 60_000);
		}

		// A drop the store confirmed closes the client's spool of the path, so a body that carried the path's entry and
		// was then refused puts nothing back there, however many paths were dropped after it. Before the fix the thread
		// remembered only the 256 newest drops, and the refused body's undo put the entry back on a path it had
		// forgotten, so the takeover wrote the deleted session back. Controls: 255 later drops, and a body that lands.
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
				expect(peer.spoolAccept?.(old, [e1], header("new2"), true)).toBe(true);
				expect(peer.spoolAccept?.(sibling, [e2], header("new2"), true)).toBe(true);
				let valid = true;
				await thread.fault("hold-publish");
				const body = header("new2") + e1.line + e2.line;
				const writing = outcome(peer.writeTextAtomic(sibling, body, { commitGuard: () => valid }));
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
				expect(peer.spoolAccept?.(path, [e1], undefined, true)).toBe(true);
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

		// The takeover holds the destination of the dead client's body still in flight, though the client spooled no
		// entry there: another client's write of it waits until the body was answered and the takeover ended. Before
		// the fix that write ran at once, and the body published over it. Control: the body answered before the close.
		for (const inFlight of [false, true]) {
			it(`holds the destination of a body ${inFlight ? "still in flight" : "answered before the close (control)"} against another client's write`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/union-source.jsonl`;
				const destination = `${dir}/union-destination.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				await main.writeText(source, header("union"));
				await main.writeText(destination, header("union"));
				expect(peer.spoolAccept?.(source, [e1], header("union"), true)).toBe(true);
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
					source: header("union"),
					destination: header("union-live"),
				});
			}, 60_000);
		}

		// A body the store took carried an entry spooled on another path; another client overwrote the body before
		// the thread read it back. The read does not show the entry, so it stays on its source path, and the takeover
		// writes it there; the destination keeps the live content (its own entry cannot follow it). Before the fix the
		// entry left its source path when the body was staged, and nothing wrote it. Control: no overwrite, so the read
		// shows both entries at the destination and the takeover writes nothing.
		for (const overwritten of [false, true]) {
			it(`keeps a carried entry on its source path ${overwritten ? "when another client overwrote the body before the read-back" : "until the read-back shows it landed (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/retention-source.jsonl`;
				const destination = `${dir}/readback-held.jsonl`;
				const e1 = entry("b1000001", null, "spooled on the source");
				const e2 = entry("b1000002", e1.id, "spooled on the destination");
				await main.writeText(source, header("retention"));
				await main.writeText(destination, header("retention"));
				expect(peer.spoolAccept?.(source, [e1], header("retention"), true)).toBe(true);
				expect(peer.spoolAccept?.(destination, [e2], header("retention"), true)).toBe(true);
				await thread.fault("hold-readback");
				const body = header("retention") + e1.line + e2.line;
				expect(await outcome(peer.writeTextAtomic(destination, body))).toBe("answered");
				await settlesWithin(thread.held("readback"), 2_000);
				if (overwritten) await main.writeTextAtomic(destination, header("retention-live"));
				await thread.fault("release-readback");
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ source: await stored(main, source), destination: await stored(main, destination) }).toEqual(
					overwritten
						? { source: header("retention") + e1.line, destination: header("retention-live") }
						: { source: header("retention"), destination: body },
				);
			}, 60_000);
		}

		// A drop the store confirmed ends the path's transcript generation: every spooling client's spool of the path
		// closes, also one that spooled nothing there, and refuses the old generation's entries. A body that recreates
		// the session starts the next generation, whose entries the thread keeps and the takeover writes. Before the
		// fix a dropped path refused every later entry, the recreated session's too. Control: no drop.
		for (const dropped of [false, true]) {
			it(`${dropped ? "keeps the entries of a session recreated after a drop, and refuses the old generation's" : "keeps every entry of a session no drop ended (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const other = thread.client("other");
				const path = `${dir}/generation.jsonl`;
				const e1 = entry("b1000001", null, "spooled before the drop");
				const e2 = entry("b1000002", e1.id, "made after the drop");
				const e3 = entry("b1000003", null, "in the recreating body");
				const e4 = entry("b1000004", e3.id, "made after the recreation");
				const otherEntry = entry("c0000001", e2.id, "another client's");
				await main.writeText(path, header("generation"));
				expect(peer.spoolAccept?.(path, [e1], header("generation"), true)).toBe(true);
				// A call of the other client's answered: the thread has taken in that it spools.
				expect(await other.exists(path)).toBe(true);
				if (dropped) await main.unlink(path);
				const accepted = {
					old: peer.spoolAccept?.(path, [e2], undefined, true),
					other: other.spoolAccept?.(path, [otherEntry], undefined, true),
				};
				if (dropped) {
					const recreated = header("generation-2") + e3.line;
					expect(await outcome(peer.writeTextAtomic(path, recreated, { expectedSize: null }))).toBe("answered");
					const next = peer.spoolAccept?.(path, [e4], undefined, true);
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

		// Another session's body holds an entry with the id of an entry the client spooled on another path: ids are
		// unique within one session only, so the body carries nothing, and the takeover writes the spooled entry on its
		// own path. Before the fix a body carried, and its read-back retired, any spooled entry whose id it held, so the
		// source entry was written nowhere. Control: the other entry's id differs.
		for (const collide of [false, true]) {
			it(`keeps a spooled entry on its path after another session's body ${collide ? "that holds an entry with the same id" : "with no such id (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const source = `${dir}/identity-source.jsonl`;
				const destination = `${dir}/identity-other.jsonl`;
				const original = entry("b1000001", null, "spooled on the source, in no other transcript");
				const unrelated = entry(collide ? original.id : "c1000001", null, "an entry of another session");
				await main.writeText(source, header("identity-source"));
				await main.writeText(destination, header("identity-other"));
				expect(peer.spoolAccept?.(source, [original], header("identity-source"), true)).toBe(true);
				expect(peer.spoolAccept?.(destination, [unrelated], header("identity-other"), true)).toBe(true);
				const body = header("identity-other") + unrelated.line;
				expect(await outcome(peer.writeTextAtomic(destination, body))).toBe("answered");
				await closePeer(thread, main, peer);
				await main.drainAndRelease(EXIT_BOUND_MS);
				expect({ source: await stored(main, source), destination: await stored(main, destination) }).toEqual({
					source: header("identity-source") + original.line,
					destination: body,
				});
			}, 60_000);
		}

		// A drop closed the client's spool of a path, and the client's body that would have made the file again was
		// refused: the spool stays closed, so a later entry of the old session is not kept, and the takeover writes
		// nothing into the transcript another client made at the path since. Before the fix the refused body reopened
		// the spool. Control: no body was sent.
		for (const refused of [false, true]) {
			it(`keeps a dropped session's spool closed ${refused ? "after the client's recreating body was refused" : "with no recreating body (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = `${dir}/recreation-refused.jsonl`;
				const old = header("recreation-old");
				const replacement = header("recreation-new");
				const e1 = entry("b1000001", null, "accepted before the drop");
				const stale = entry("b1000002", null, "made after the refused body");
				await main.writeText(path, old);
				expect(peer.spoolAccept?.(path, [e1], old, true)).toBe(true);
				await main.unlink(path);
				const answer = refused
					? await outcome(peer.writeTextAtomic(path, old + e1.line, { expectedSize: 10_000 }))
					: "";
				await main.writeTextAtomic(path, replacement, { expectedSize: null });
				const accepted = peer.spoolAccept?.(path, [stale], old, true);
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

		// A delete removed the transcript, its reply was lost and the read of its outcome failed; another client then
		// made a new session at the path. The takeover reads whose transcript the path holds: another session's, so the
		// drop removed the old one, and its entry is reported dropped and written nowhere. Before the fix the takeover
		// took the path's existence for the old transcript and wrote the old session's entry into the new one.
		// Control: the delete failed before it removed anything, so the path holds the session's own transcript and the
		// takeover writes the entry after it.
		for (const removed of [false, true]) {
			it(`${removed ? "writes nothing into another session made at a path after a delete with an unread outcome" : "writes the entry after a delete with an unread outcome that removed nothing (control)"}`, async () => {
				const { thread, main, peer, dir } = await open();
				const path = removed ? `${dir}/undecided-deleted.jsonl` : `${dir}/undecided-later-1.jsonl`;
				const old = header("unread-old");
				const replacement = header("unread-new");
				const e1 = entry("b1000001", null, "accepted for the old session");
				await main.writeText(path, old);
				expect(peer.spoolAccept?.(path, [e1], old, true)).toBe(true);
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
						? { stored: replacement, confirmed: 0, dropped: 1, diverged: 0 }
						: { stored: old + e1.line, confirmed: 1, dropped: 0, diverged: 0 },
				);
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
				expect(peer.spoolAccept?.(path, [saved], initial, true)).toBe(true);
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
				expect(peer.spoolAccept?.(path, [e1], own, true)).toBe(true);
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
	});
}
