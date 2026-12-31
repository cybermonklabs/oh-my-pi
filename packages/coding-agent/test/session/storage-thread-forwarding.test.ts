/**
 * What a client of the session storage thread tells its callers about the store on the far side
 * (`session/storage-thread-entry.ts`, `session/remote-session-storage.ts`).
 *
 * A session manager reads the store's `refusalPath` across the thread: without it a close names the path it
 * drained, which can be another session's. And the exit coordinator's drain returns each write failure it took, with
 * the key it was refused on, since nothing else can report it.
 *
 * Not ported from E9: its rows for `saysOwnWaits` and `refusedWrites` and for who says a held drain's wait. The join
 * has no drain-wait notice and no refused-writes list, so those rows test features the join does not have.
 *
 * Review fixes (B1 round 6), each row with its control:
 * - a writer's error callback whose client has gone fails as a notification, and the thread goes on serving;
 * - an unlink the store refused keeps what a client's spool accepted; one that removed the transcript drops it;
 * - a refusal that a closed client's drain took is in the exit's outcome;
 * - an atomic publish whose guard turned false is refused once the caller says its guards changed, and a manager's
 *   seal says so;
 * - a session scan reads the caller's list again after each wait;
 * - the exit's steps share one bound, and a release the store did not confirm reads as not released.
 *
 * PostgreSQL for the thread's rows: the thread opens its SQL store on the row's own database. The faults are those
 * of `./fixtures/storage-thread-fault-entry.ts`. The manager's seal row needs no server.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import { cliDatabase } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

/** The path the fixture's `refuse-drain` faults record their refusal under (`FAR_REFUSED_PATH` there). */
const FAR_REFUSED_PATH = "/far/refused-session.jsonl";

/** The line a close writes for each failure its drains took (`SessionManager.close`). */
const CLOSE_REFUSAL_LINE = "The session store refused a write, maybe another session's, before a session closed";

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
	peer.coordination.put("forwarding-row", peer.client, true);
	expect(await peer.coordination.get("forwarding-row", peer.client)).toBe(true);
	const cleared = main.coordination.whenClear("forwarding-row", peer.client);
	peer.close(`the row ended ${peer.client}`);
	thread.clientClosed(peer.client);
	await cleared;
}

/** A session's header line, as a manager writes it first. */
function header(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, cwd: "/forwarding" })}\n`;
}

/** One entry line a manager made, with its id. */
function entryLine(id: string, data: string): string {
	return `${JSON.stringify({ type: "custom", id, parentId: null, customType: "forwarding", data })}\n`;
}

describe.skipIf(!POSTGRES_URL)("a client of the session storage thread (PostgreSQL)", () => {
	it("forwards refusalPath from the store on the far side", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const storage = client(thread, "a");
		await thread.fault("refuse-drain");
		const refused = await storage.drain("/near/drained-session.jsonl").then(
			() => undefined,
			(err: unknown) => err,
		);
		expect({
			refusal: refused instanceof Error ? refused.message : undefined,
			refusalPath: storage.refusalPath?.(refused),
			neverRecorded: storage.refusalPath?.(new Error("never recorded")),
		}).toEqual({
			refusal: "fixture fault: the store refused a write of another session",
			refusalPath: FAR_REFUSED_PATH,
			neverRecorded: undefined,
		});
	}, 60_000);

	// A close over the thread names the refusal its drain took. With the store's path carried, the line names the
	// refused session; a frozen error takes no field on its way across, so the line names the path the close
	// drained and says that is what it is, never presenting it as the refused one. Before the fix neither line
	// was written.
	for (const frozen of [false, true]) {
		it(`a close names the refusal its drain took on the thread, ${frozen ? "a frozen one as the path it drained" : "under the session that was refused"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			const thread = await startThread(db.dsn);
			const manager = SessionManager.create(tmp.path(), `${tmp.path()}/a`, client(thread, "a"));
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "a turn" }], timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("a reply"));
			await manager.flush();
			const file = manager.getSessionFile();
			await thread.fault(frozen ? "refuse-drain-frozen" : "refuse-drain");
			const warn = vi.spyOn(logger, "warn");
			try {
				await manager.close().catch(() => undefined);
				const field = (details: unknown, key: string): unknown =>
					typeof details === "object" && details !== null ? Reflect.get(details, key) : undefined;
				const lines = warn.mock.calls
					.filter(([message]) => message === CLOSE_REFUSAL_LINE)
					.map(([, details]) => ({
						path: field(details, "path"),
						pathIs: field(details, "pathIs"),
						error: field(details, "error"),
					}));
				expect(lines).toEqual([
					{
						path: frozen ? file : FAR_REFUSED_PATH,
						pathIs: frozen ? "drained" : "refused",
						error: "fixture fault: the store refused a write of another session",
					},
				]);
			} finally {
				warn.mockRestore();
			}
		}, 60_000);
	}

	// The exit coordinator's drain of the whole store takes each failure it reports out of the store's record: the
	// exit's outcome returns each one with its key, which the host then writes to standard error. Before the fix the
	// outcome held only whether the drain ended.
	it("the exit drain returns each write failure it took, with the key it was refused on", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		await thread.fault("refuse-exit-drain");
		const outcome = await client(thread, "main").drainAndRelease(3_000);
		expect({ drained: outcome.drained, refused: outcome.refused }).toEqual({
			drained: false,
			refused: [{ path: FAR_REFUSED_PATH, message: "fixture fault: the store refused a write of another session" }],
		});
	}, 60_000);

	// A write still on the wire when the exit's first drain settled can be refused while the held claims are released.
	// The exit drains the whole store once more after the release, so that refusal is in its outcome too; without that
	// second drain the outcome reads clean over it.
	it("the exit outcome returns a write failure the store recorded while the claims were released", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		await thread.fault("refuse-during-release");
		const outcome = await client(thread, "main").drainAndRelease(3_000);
		expect({ drained: outcome.drained, refused: outcome.refused }).toEqual({
			drained: false,
			refused: [{ path: FAR_REFUSED_PATH, message: "fixture fault: the store refused a write of another session" }],
		});
	}, 60_000);

	// Control: with no refusal, the exit's outcome reads clean, so the two rows above can tell the cases apart.
	it("the exit outcome reads clean when no write was refused (control)", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const outcome = await client(thread, "main").drainAndRelease(3_000);
		expect({ drained: outcome.drained, refused: outcome.refused }).toEqual({ drained: true, refused: [] });
	}, 60_000);

	// A writer's flush over the thread answers once the store's own flush has, so a caller that flushed may take its
	// lines as stored. A later call over the same link answers after the flush's answer would have, had the thread
	// answered the flush at once.
	it("a writer's flush over the thread settles only once the store's flush has", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		using tmp = TempDir.createSync("@storage-thread-forwarding-");
		const thread = await startThread(db.dsn);
		const storage = client(thread, "a");
		const path = `${tmp.path()}/flushed.jsonl`;
		await storage.writeTextAtomic(path, "first\n");
		await thread.fault("hold-writer-flush");
		const writer = storage.openWriter(path, { flags: "a" });
		await writer.append("second\n");
		let settled = false;
		const flushing = writer.flush().then(() => {
			settled = true;
		});
		await thread.writerFlushHeld;
		await storage.readText(path);
		const settledWhileHeld = settled;
		await thread.fault("release-writer-flush");
		await flushing;
		await writer.close();
		expect({ settledWhileHeld, settled, text: await storage.readText(path) }).toEqual({
			settledWhileHeld: false,
			settled: true,
			text: "first\nsecond\n",
		});
	}, 60_000);

	// The thread forwards a writer's error callback to the client that opened the writer. Once that client is gone,
	// the call to it rejects: before the fix that rejection was unhandled, and the thread died with every client's
	// store. The control shows the callback reaches a live client, so the row's thread really refused the append.
	for (const gone of [false, true]) {
		it(`an append refused ${gone ? "after its writer's client closed leaves the thread serving" : "for a live writer reaches its error callback and its caller (control)"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const peer = client(thread, "peer");
			const path = `${tmp.path()}/refused-append.jsonl`;
			await main.writeText(path, header("refused-append"));
			const told = Promise.withResolvers<string>();
			await thread.fault("refuse-writer-append");
			const writer = peer.openWriter(path, { onError: error => told.resolve(error.message) });
			const append = writer.append(entryLine("b1000001", "refused")).then(
				() => "stored",
				(error: Error) => error.message,
			);
			await thread.held("writer-append");
			if (gone) {
				await closePeer(thread, main, peer);
				expect(await append).toContain("closed");
			}
			await thread.fault("release-writer-append");
			if (!gone) {
				expect(await append).toBe("fixture fault: the store refused a writer's append");
				expect(await told.promise).toBe("fixture fault: the store refused a writer's append");
			}
			// The refusal's own later task runs only on a thread its callback's rejection did not end.
			const after = await Promise.race([
				thread.held("writer-append-refused").then(() => "refused, serving"),
				thread.died.then(message => `died: ${message}`),
			]);
			expect(after).toBe("refused, serving");
			expect({ errors: thread.errors, dead: thread.dead(), ping: await main.ping(42) }).toEqual({
				errors: [],
				dead: false,
				ping: 42,
			});
		}, 60_000);
	}

	// An unlink or a delete drops what every client spooled for the path only once the transcript is gone: a refused
	// unlink keeps the entries the dead client's spool accepted, and its takeover writes them; an unlink that landed,
	// and a delete that removed the transcript and then failed on the artifacts, leave the path absent at exit.
	for (const drop of ["refused unlink", "unlink (control)", "delete that failed on its artifacts"] as const) {
		it(`a dead client's accepted entries after a ${drop}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const peer = thread.client("peer");
			const path = `${tmp.path()}/dropped.jsonl`;
			await main.writeText(path, header("dropped"));
			const line = entryLine("b1000001", "accepted before the drop");
			expect(peer.spoolAccept?.(path, [{ id: "b1000001", parentId: null, line }], header("dropped"), true)).toBe(
				true,
			);
			if (drop === "refused unlink") {
				await thread.fault("refuse-unlink");
				await expect(main.unlink(path)).rejects.toThrow("fixture fault: the store refused to unlink");
				expect(await main.readText(path)).toBe(header("dropped"));
			} else if (drop === "unlink (control)") {
				await main.unlink(path);
			} else {
				await thread.fault("delete-then-fail");
				await expect(main.deleteSessionWithArtifacts(path)).rejects.toThrow("its artifacts were not");
			}
			await closePeer(thread, main, peer);
			const exit = await main.drainAndRelease(3_000);
			const stored = await main.readText(path).catch((error: Error) => error.message);
			expect(exit.drained).toBe(true);
			if (drop === "refused unlink") expect(stored).toBe(header("dropped") + line);
			else expect(stored).toContain("ENOENT");
		}, 60_000);
	}

	// A client's drain of a path takes the refusal it reports out of the store's record. When that client closed while
	// its drain waited, the reply cannot reach it: the exit's outcome carries the refusal, else no one reports it. The
	// control: a live client's drain gets the refusal itself, and the exit then reads clean.
	for (const gone of [false, true]) {
		it(`a refusal a ${gone ? "closed client's drain took is in the exit's outcome" : "live client's drain took reaches that client, and the exit reads clean (control)"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const peer = client(thread, "peer");
			await thread.fault("hold-path-drain-refusal");
			const drained = peer.drain("/near/drained-session.jsonl").then(
				() => undefined,
				(error: unknown) => error,
			);
			await thread.held("path-drain");
			if (!gone) {
				await thread.fault("release-path-drain");
				const error = await drained;
				expect({
					message: error instanceof Error ? error.message : undefined,
					path: peer.refusalPath?.(error),
				}).toEqual({
					message: "fixture fault: the store refused a write of another session",
					path: FAR_REFUSED_PATH,
				});
				expect(await main.drainAndRelease(3_000)).toMatchObject({ drained: true, released: true, refused: [] });
				return;
			}
			await closePeer(thread, main, peer);
			const closed = await drained;
			expect(closed instanceof Error ? closed.message : "").toContain("closed");
			await thread.fault("hold-release");
			const exit = main.drainAndRelease(4_000);
			await thread.held("release");
			await thread.fault("release-path-drain");
			await thread.held("path-drain-refused");
			await thread.fault("release-release");
			expect(await exit).toMatchObject({
				drained: false,
				released: true,
				refused: [
					{ path: FAR_REFUSED_PATH, message: "fixture fault: the store refused a write of another session" },
				],
			});
		}, 60_000);
	}

	// An atomic publish's guard crosses as a shared word, which the client clears when the guard reads false. A guard
	// that turned false with no call of this client after it (a manager's seal) is read again when the caller says
	// its guards changed: the publish is then refused. Control: a guard that stays true commits.
	for (const cancelled of [false, true]) {
		it(`an atomic publish whose guard ${cancelled ? "turned false is refused once the caller says its guards changed" : "stays true commits (control)"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const path = `${tmp.path()}/guarded.jsonl`;
			const before = header("guarded");
			const after = before + entryLine("b1000001", "guarded");
			await main.writeText(path, before);
			let valid = true;
			await thread.fault("hold-publish");
			const writing = main.writeTextAtomic(path, after, { commitGuard: () => valid });
			await thread.held("publish");
			if (cancelled) {
				valid = false;
				main.commitGuardsChanged?.();
			}
			await thread.fault("release-publish");
			await writing.catch(() => undefined);
			expect(await main.readText(path)).toBe(cancelled ? before : after);
		}, 60_000);
	}

	// A session scan's `files` is the caller's callback, which no port carries. The client sends the list and, once
	// the thread's scan of it ended, reads the callback again: a session the caller added during the wait is scanned
	// too. Control: the same session in the list from the start is waited for.
	for (const added of [false, true]) {
		it(`a session scan waits for a session ${added ? "the caller added during its wait" : "in its list from the start (control)"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const files = added ? ["/scan/first.jsonl"] : ["/scan/first.jsonl", "/scan/second.jsonl"];
			await thread.fault("hold-scan");
			const scan = main.drainSessions?.(() => files) ?? Promise.resolve();
			await thread.held("scan-first");
			if (added) files.push("/scan/second.jsonl");
			await thread.fault("release-scan-first");
			const outcome = await Promise.race([
				scan.then(() => "returned"),
				thread.held("scan-second").then(() => "waited for the second"),
			]);
			await thread.fault("release-scan-second");
			await scan;
			expect(outcome).toBe("waited for the second");
		}, 60_000);
	}

	// The exit coordinator's steps (adoption, drain, release of the claims, second drain) share one bound, so the
	// outcome comes back within it: main's own exit hold is that bound and the time to send the outcome. Before the
	// fix each step had the whole bound. The first assertion shows both steps were held.
	it("the exit's steps share one bound", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const main = client(thread, "main");
		await thread.fault("hold-drain");
		await thread.fault("hold-release");
		const started = performance.now();
		const outcome = await main.drainAndRelease(2_000);
		const elapsed = performance.now() - started;
		expect({ drained: outcome.drained, released: outcome.released }).toEqual({ drained: false, released: false });
		expect(elapsed).toBeLessThan(3_000);
	}, 60_000);

	// The adoption of a dead client's spooled entries, which the store refuses until exit, shares that one bound too:
	// before the fix the takeovers had the whole bound and the drain after them another. The first assertion shows the
	// adoption was held to the end and the drain held as well.
	it("an adoption the store refuses until exit shares the exit's one bound", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		using tmp = TempDir.createSync("@storage-thread-forwarding-");
		const thread = await startThread(db.dsn);
		const main = client(thread, "main");
		const peer = thread.client("peer");
		const path = `${tmp.path()}/held-adoption.jsonl`;
		await main.writeText(path, header("held-adoption"));
		const line = entryLine("b1000001", "spooled before the client ended");
		expect(peer.spoolAccept?.(path, [{ id: "b1000001", parentId: null, line }], header("held-adoption"), true)).toBe(
			true,
		);
		await thread.fault("refuse-adoptions");
		await closePeer(thread, main, peer);
		await thread.fault("hold-drain");
		const started = performance.now();
		const outcome = await main.drainAndRelease(2_000);
		const elapsed = performance.now() - started;
		expect({ drained: outcome.drained, held: outcome.spool?.held }).toEqual({ drained: false, held: 1 });
		expect(elapsed).toBeLessThan(3_000);
	}, 60_000);

	// A release of a held claim the store could not confirm (its lease row stayed locked past the release's bound)
	// reads as not released in the exit's outcome; before the fix the resolved release read as confirmed. Control:
	// with the row free, the same release reads as released.
	for (const locked of [false, true]) {
		it(`the exit's outcome reads ${locked ? "not released when the store could not delete a lease row" : "released when the store deleted every lease row (control)"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			const thread = await startThread(db.dsn);
			const main = client(thread, "main");
			const sessionId = crypto.randomUUID();
			const path = `${tmp.path()}/claimed.jsonl`;
			await main.writeText(path, header(sessionId));
			expect(typeof (await main.acquireSessionClaim?.(sessionId, path))).toBe("function");
			const locker = new SQL(db.dsn, { max: 1 });
			cleanups.push(() => locker.end());
			const rows =
				(await locker`SELECT holder FROM omp_session_leases WHERE session_id = ${sessionId}`) as unknown[];
			expect(rows.length).toBe(1);
			// Another connection's transaction holds the lease row, as a stuck client would, until the exit answered.
			const unlock = Promise.withResolvers<void>();
			const lockTaken = Promise.withResolvers<void>();
			const held = locked
				? locker.begin(async transaction => {
						await transaction`SELECT holder FROM omp_session_leases WHERE session_id = ${sessionId} FOR UPDATE`;
						lockTaken.resolve();
						await unlock.promise;
					})
				: Promise.resolve();
			held.catch((error: unknown) => lockTaken.reject(error));
			if (locked) await lockTaken.promise;
			try {
				const outcome = await main.drainAndRelease(6_000);
				expect(outcome.released).toBe(!locked);
			} finally {
				unlock.resolve();
				await held;
			}
		}, 60_000);
	}
});

describe("a session manager's commit guards", () => {
	// A seal turns every commit guard of the manager false with no store call after it, so the manager tells its
	// store, which reads its guards again (a client of the storage thread clears a false one). Control: ordinary
	// appends and a flush do not tell it.
	for (const sealed of [false, true]) {
		it(`tell the store they changed ${sealed ? "when the manager is sealed" : "only on a seal, not on appends and a flush (control)"}`, async () => {
			using tmp = TempDir.createSync("@storage-thread-forwarding-");
			let told = 0;
			const storage = Object.assign(new FileSessionStorage(), {
				commitGuardsChanged: () => {
					told++;
				},
			});
			const manager = SessionManager.create(tmp.path(), tmp.join("sessions"), storage);
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "a turn" }], timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("a reply"));
			await manager.flush();
			const before = told;
			if (sealed) manager.seal();
			else {
				manager.appendMessage({ role: "user", content: [{ type: "text", text: "a turn" }], timestamp: Date.now() });
				manager.appendMessage(createAssistantMessage("another reply"));
				await manager.flush();
			}
			expect(told - before).toBe(sealed ? 1 : 0);
			await manager.close().catch(() => undefined);
		});
	}
});
