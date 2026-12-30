/**
 * What a client of the session storage thread tells its callers about the store on the far side, and who says a
 * drain's wait while it waits (`session/storage-thread-entry.ts`, `session/remote-session-storage.ts`).
 *
 * A session manager reads three members of its store that the thread must carry across: `saysOwnWaits` (without it
 * a caller adds its own wait line beside the thread's), `refusalPath` (without it a close names the path it drained,
 * which can be another session's), and `refusedWrites`. Each wait has one sayer: a store that says the waits of its
 * drains itself is left to say them, and the thread says the waits of any other store. And the exit coordinator's
 * drain says each write failure it took, since nothing else can.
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

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await Bun.sleep(50);
	}
	return check();
}

async function startThread(dsn: string): Promise<FaultThread> {
	const thread = await startFaultThread(dsn);
	cleanups.push(() => thread.terminate());
	return thread;
}

describe.skipIf(!POSTGRES_URL)("a client of the session storage thread (PostgreSQL)", () => {
	it("forwards saysOwnWaits, refusalPath and refusedWrites from the store on the far side", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		const storage = client(thread, "a");
		await thread.fault("refuse-drain");
		const refused = await storage.drain("/near/drained-session.jsonl").then(
			() => undefined,
			(err: unknown) => err,
		);
		const listed = storage.refusedWrites?.();
		expect({
			saysOwnWaits: storage.saysOwnWaits,
			refusal: (refused as Error | undefined)?.message,
			refusalPath: storage.refusalPath?.(refused),
			neverRecorded: storage.refusalPath?.(new Error("never recorded")),
			refusedWrites: listed?.map(({ path, error }) => ({ path, error: error.message })),
		}).toEqual({
			saysOwnWaits: { drain: true, drainSessions: true },
			refusal: "fixture fault: the store refused a write of another session",
			refusalPath: FAR_REFUSED_PATH,
			neverRecorded: undefined,
			refusedWrites: [
				{ path: FAR_REFUSED_PATH, error: "fixture fault: the store refused a write of another session" },
			],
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
				const lines = warn.mock.calls
					.filter(([message]) => message === CLOSE_REFUSAL_LINE)
					.map(([, details]) => {
						const { path, pathIs, error } = (details ?? {}) as { path?: string; pathIs?: string; error?: string };
						return { path, pathIs, error };
					});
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

	// One sayer per wait, with a whole-store drain held on the thread: a store that says its drains itself says
	// it, and the thread adds no line; for a store that says nothing, the thread says it. Before the fix the first
	// row failed: the thread said the wait beside the store.
	for (const storeSays of [false, true]) {
		it(`a held drain is said once, by ${storeSays ? "the store, which says its own drains" : "the thread, for a store that says nothing"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			const thread = await startThread(db.dsn);
			await thread.fault("say-drains");
			await thread.fault("hold-drain");
			if (storeSays) await thread.fault("store-says-drains");
			const drained = client(thread, "b")
				.drain()
				.then(
					() => "done",
					() => "failed",
				);
			await thread.drainHeld;
			// Each sayer that says it does so every 200 ms: by 1.5 s each has said it several times.
			const said = await waitFor(() => thread.drainsSaid.length >= 3, 10_000);
			await Bun.sleep(500);
			const byThread = thread.drainsSaid.filter(line => line.sayer === undefined).length;
			const byStore = thread.drainsSaid.filter(line => line.sayer === "store").length;
			await thread.fault("release-drain");
			expect({ said, byThread: byThread > 0, byStore: byStore > 0, drained: await drained }).toEqual({
				said: true,
				byThread: !storeSays,
				byStore: storeSays,
				drained: "done",
			});
		}, 60_000);
	}

	// The exit coordinator's drain of the whole store takes each failure it reports out of the store's record, and
	// the exit's outcome holds only whether the drain ended. Before the fix the thread said the failure nowhere.
	it("the exit drain says each write failure it took, with the path it was refused on", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		await thread.fault("say-drains");
		await thread.fault("refuse-exit-drain");
		const outcome = await client(thread, "main").drainAndRelease(3_000);
		await waitFor(() => thread.exitSaid.length > 0, 2_000);
		expect({
			drained: outcome.drained,
			said: thread.exitSaid.map(({ path, error, failures }) => ({ path, error, failures })),
		}).toEqual({
			drained: false,
			said: [
				{
					path: FAR_REFUSED_PATH,
					error: "fixture fault: the store refused a write of another session",
					failures: 1,
				},
			],
		});
	}, 60_000);
});
