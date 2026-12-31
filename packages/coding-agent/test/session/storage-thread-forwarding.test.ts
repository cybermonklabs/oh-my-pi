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
 * PostgreSQL only: the thread opens its SQL store on the row's own database. The faults are those of
 * `./fixtures/storage-thread-fault-entry.ts`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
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
});
