/**
 * What a client of the session storage thread tells its callers about the store on the far side, and who says a
 * drain's wait while it waits (`session/storage-thread-entry.ts`, `session/remote-session-storage.ts`).
 *
 * A session manager reads two members of its store that the thread must carry across: `refusalPath` (without it a
 * close names the path it drained, which can be another session's) and `refusedWrites`. No `saysOwnWaits` crosses:
 * each wait has one sayer, the client that waits, which times it from before it sends the request; the thread names
 * the phases it runs for it, a store's own timed drain among them, and says nothing itself
 * (`session/session-store-wait.ts`). And the exit coordinator's drain says each write failure it took, since nothing
 * else can, and each one a closed client's call took, which no answer carried to it.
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

/** The line every timed wait on the session store logs (`session/session-store-wait.ts`). */
const WAIT_SAID = "Still waiting for the session store";

/** The registry of waits, where this tree has one; on a tree without it no wait of this thread is said. */
const registry = import("@oh-my-pi/pi-coding-agent/session/session-store-wait").catch(() => undefined);

/** The `wait` a wait line names, read off its details. */
function waitOf(details: unknown): unknown {
	return details && typeof details === "object" && "wait" in details ? details.wait : undefined;
}

/** The path the fixture's `refuse-drain` faults record their refusal under (`FAR_REFUSED_PATH` there). */
const FAR_REFUSED_PATH = "/far/refused-session.jsonl";

/** The line a close writes for each failure its drains took (`SessionManager.close`). */
const CLOSE_REFUSAL_LINE = "The session store refused a write, maybe another session's, before a session closed";

/** The path and the error of the fixture's `hold-refuse-path-drain` fault (`HELD_REFUSED_PATH`, `HELD_REFUSAL`). */
const HELD_REFUSED_PATH = "/wait-reach/refused/session.jsonl";
const HELD_REFUSAL = "fixture fault: the store refused a queued write of this session";

/** The line the thread logs when a closed client's call failed (`noteUnreceivedFailure`). */
const UNRECEIVED_LINE = "Session storage thread: a closed client's call failed, and no answer reached it";

/** The line the exit logs for each write failure a closed client's call took (`sayUnreceivedFailures`). */
const EXIT_UNRECEIVED_LINE = "Session storage thread: the exit found a write failure a closed client's call took";

function messageOf(reason: unknown): string {
	return reason instanceof Error ? reason.message : String(reason);
}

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
	it("forwards refusalPath and refusedWrites from the store on the far side, and no saysOwnWaits", async () => {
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
			saysOwnWaits: Reflect.get(storage, "saysOwnWaits"),
			refusal: (refused as Error | undefined)?.message,
			refusalPath: storage.refusalPath?.(refused),
			neverRecorded: storage.refusalPath?.(new Error("never recorded")),
			refusedWrites: listed?.map(({ path, error }) => ({ path, error: error.message })),
		}).toEqual({
			saysOwnWaits: undefined,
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

	// One sayer per wait, with a whole-store drain held on the thread: the client that waits says it, every 200 ms
	// under one wait id, naming the phase the thread runs (the thread's drain, or the store's own timed drain inside
	// it), and the thread says nothing. Before the fix the thread said the wait (`drainSaying`) and the client said
	// nothing, and a store that said its own drains was a second sayer the thread had to step aside for.
	for (const storeTimes of [false, true]) {
		it(`a held drain is said once, by the client that waits, ${storeTimes ? "naming the store's own timed drain" : "naming the thread's drain"}`, async () => {
			await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
			const thread = await startThread(db.dsn);
			const waits = await registry;
			waits?.setSessionWaitSaysAfterMs(200);
			cleanups.push(() => waits?.setSessionWaitSaysAfterMs());
			const warn = vi.spyOn(logger, "warn");
			cleanups.push(() => warn.mockRestore());
			const root = "the drain of the whole store on the storage thread";
			const said = () =>
				warn.mock.calls
					.filter(([message, details]) => message === WAIT_SAID && waitOf(details) === root)
					.map(([, details]) => details as Record<string, unknown>);
			await thread.fault("say-drains");
			await thread.fault("hold-drain");
			if (storeTimes) await thread.fault("store-times-drains");
			const drained = client(thread, "b")
				.drain()
				.then(
					() => "done",
					() => "failed",
				);
			await thread.drainHeld;
			// The phase's note and the hold's message cross on two ports: let the note land before lines are read.
			await Bun.sleep(100);
			const heldAt = said().length;
			// A sayer that says it does so every 200 ms: by 2 s it has said it several times.
			const saidOnTime = await waitFor(() => said().length - heldAt >= 3, 10_000);
			await Bun.sleep(500);
			const lines = said().slice(heldAt);
			const byThread = thread.drainsSaid.length;
			await thread.fault("release-drain");
			const outcome = await drained;
			const afterEnd = said().length;
			await Bun.sleep(600);
			expect({
				saidOnTime,
				waitIds: new Set(lines.map(line => line.waitId)).size,
				phases: [...new Set(lines.map(line => line.phase))],
				byThread,
				drained: outcome,
				saidAfterEnd: said().length - afterEnd,
			}).toEqual({
				saidOnTime: true,
				waitIds: 1,
				phases: [storeTimes ? "the store's own drain of the whole store" : "the drain of the whole store"],
				byThread: 0,
				drained: "done",
				saidAfterEnd: 0,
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

	// A drain of a path takes the write refusals of that path out of the store's record and rejects with them. When
	// its client closed while it ran, the rejection reaches no one: the link is closed. Before the fix the thread
	// said it nowhere, and the exit then reported the store drained.
	it("says a write refusal a drain took after its client closed, and the exit does not report the store drained", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		await thread.fault("say-drains");
		await thread.fault("forward-lines");
		await thread.fault("hold-refuse-path-drain");
		const main = client(thread, "main");
		const closing = client(thread, "closing");
		const drained = closing.drain(HELD_REFUSED_PATH).then(
			() => "done",
			(err: unknown) => `failed: ${messageOf(err)}`,
		);
		await thread.drainHeld;
		const recordedWhileHeld = main.refusedWrites?.().map(write => write.path);
		closing.close("the row closed the waiting client");
		thread.clientClosed("closing");
		await thread.fault("release-drain");
		const callerGot = await drained;
		await waitFor(() => thread.lines.some(line => line.message === UNRECEIVED_LINE), 5_000);
		const exit = await main.drainAndRelease(4_000);
		await waitFor(() => thread.exitSaid.length > 0, 2_000);
		expect({
			recordedWhileHeld,
			callerGot,
			said: thread.lines
				.filter(line => line.message === UNRECEIVED_LINE)
				.map(line => ({
					level: line.level,
					client: line.details?.client,
					method: line.details?.method,
					path: line.details?.path,
					error: line.details?.error,
					write: line.details?.write,
				})),
			recordedAfter: main.refusedWrites?.(),
			drained: exit.drained,
			exitSaid: thread.exitSaid.map(({ line, client, path, error }) => ({ line, client, path, error })),
		}).toEqual({
			recordedWhileHeld: [HELD_REFUSED_PATH],
			callerGot: expect.stringContaining("the row closed the waiting client"),
			said: [
				{
					level: "error",
					client: "closing",
					method: "drain",
					path: HELD_REFUSED_PATH,
					error: HELD_REFUSAL,
					write: true,
				},
			],
			recordedAfter: [],
			drained: false,
			exitSaid: [{ line: EXIT_UNRECEIVED_LINE, client: "closing", path: HELD_REFUSED_PATH, error: HELD_REFUSAL }],
		});
	}, 60_000);

	// The control of the row above: the same refusal, taken by the drain of a client that still lives, reaches its
	// caller with its path, and the thread keeps nothing for the exit, which reports the store drained.
	it("control: the same refusal reaches a living caller, and the exit reports the store drained", async () => {
		await using db = await cliDatabase("postgres", POSTGRES_URL ?? "");
		const thread = await startThread(db.dsn);
		await thread.fault("say-drains");
		await thread.fault("forward-lines");
		await thread.fault("hold-refuse-path-drain");
		const main = client(thread, "main");
		const living = client(thread, "living");
		const drained = living.drain(HELD_REFUSED_PATH).then(
			() => undefined,
			(err: unknown) => err,
		);
		await thread.drainHeld;
		await thread.fault("release-drain");
		const error = await drained;
		const exit = await main.drainAndRelease(4_000);
		await Bun.sleep(300);
		expect({
			message: messageOf(error),
			path: living.refusalPath?.(error, HELD_REFUSED_PATH),
			said: thread.lines.filter(line => line.message === UNRECEIVED_LINE).length,
			drained: exit.drained,
			exitSaid: thread.exitSaid.length,
		}).toEqual({ message: HELD_REFUSAL, path: HELD_REFUSED_PATH, said: 0, drained: true, exitSaid: 0 });
	}, 60_000);
});
