/**
 * Two hang axes for a session store's drain, measured the way the pod stall happened.
 *
 * H1: a write this manager started that never settles. A close must end: at a deadline it names the path and reports a
 * failure. A close that waits for ever is the stall in a new place.
 * H2: a write of an unrelated session, outside this manager's subtree, that never settles. This manager's flush and
 * close must end, whatever that write does. A store-wide wait here is the 96-minute hold seen in pod
 * agent-session-01a2b507 on 2026-12-29.
 *
 * The holds are on the store's own writer (a map-backed backend, and SQL statements), not on a file whose position
 * another handle could move, so a pass means the wait ended, not that a shared position moved.
 * PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SESSION_WAIT_NOTICE_AFTER_MS,
	SessionFlushNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
	setSessionFlushDrainBoundMs,
	setSessionWaitSaysAfterMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const HELD = "a write that is never let go";
const MINE = "a line of the session that closes";
const OTHER = "a line of an unrelated session";
/** The header id of the session H3 opens from a file already in the store. */
const OWNER_ID = "01a1f000-0000-7000-8000-0000000000f1";
/** The interval H3 sets, a sixtieth of the default, so a line said on the default cannot pass for its own. */
const SAYS_AFTER_MS = 50;

/**
 * Poll `find` with real sleeps until it returns a value or `ms` have passed, and return what it found. Real sleeps,
 * not event-loop turns: the waits read here are said on a timer, and a turn-counting wait gives up before any timer
 * fires. The loop ends on both arms: a loop only a `Promise.race` gave up on went on reading the spy after the row
 * had restored it.
 */
async function pollFor<T>(find: () => T | undefined, ms: number): Promise<T | undefined> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = find();
		if (found !== undefined || Date.now() >= deadline) return found;
		await Bun.sleep(10);
	}
}
/**
 * How `step` ended within `ms`, or "hung" when it had not ended by then.
 *
 * A real deadline is the measurement here, not a guess at a race: the question is whether a wait that no event will
 * ever end returns anyway, so there is no signal to await, and a fake clock does not drive the store's writer. The
 * fixtures these probes sit beside measure the same way (`endsMeanwhile`).
 */
async function within(step: Promise<unknown>, ms: number): Promise<string> {
	const outcome = step.then(
		() => "ended",
		(error: unknown) => `failed: ${error instanceof Error ? error.constructor.name : String(error)}`,
	);
	return await Promise.race([outcome, Bun.sleep(ms).then(() => "hung")]);
}

/**
 * The window these probes give a wait before they call it hung. Long enough that an ended wait is the store's doing,
 * not a race.
 *
 * When a close takes a deadline of its own, set that deadline to {@link CLOSE_DEADLINE_MS} in the manager under test:
 * it is a third of the window, so a close that keeps its deadline ends well inside it and H1 goes green, while a close
 * with no deadline still reads as "hung". Both are set here, in the test, so a run needs no environment.
 */
const DEADLINE_MS = 3_000;

/** What a close's own deadline is set to where it has one; a third of {@link DEADLINE_MS}. */
export const CLOSE_DEADLINE_MS = DEADLINE_MS / 3;

describe("a close and a flush against a write that never settles (map-backed store)", () => {
	let dir: string;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		// The close's own deadline, set here as this file's doc says, so a run needs no environment.
		setSessionCloseDrainBoundMs(CLOSE_DEADLINE_MS);
		// The flush's own deadline too: under `bun test` the preload strips every `OMP_*` name but `OMP_TEST_*`.
		setSessionFlushDrainBoundMs(CLOSE_DEADLINE_MS);
		dir = await mkdtemp(path.join(tmpdir(), "drain-close-hang-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		setSessionCloseDrainBoundMs(undefined);
		setSessionFlushDrainBoundMs(undefined);
		await rm(dir, { recursive: true, force: true });
	});

	it("H1: a close ends although a write this manager started never settles", async () => {
		const backend = new HeldBackend(HELD);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const project = path.join(dir, "project");
		const sessions = path.join(dir, "sessions", "-project-");
		const manager = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		manager.appendMessage(createAssistantMessage(HELD));
		await backend.issued.promise;
		const closing = manager.close();
		const outcome = await within(closing, DEADLINE_MS);
		backend.release();
		await closing.catch(() => undefined);
		// A close that ends is right whether it reports the unsettled write or not; a close that hangs is the stall.
		expect(outcome).not.toBe("hung");
	}, 30_000);

	it("H1: a flush ends although a write this manager started never settles", async () => {
		// H1 for the flush: the pod's 96-minute holds were flushes, reached through flush() and through the
		// route-hold path, not through close(). A flush that waits for ever is that stall in its own place.
		const backend = new HeldBackend(HELD);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const project = path.join(dir, "project");
		const sessions = path.join(dir, "sessions", "-project-");
		const manager = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		manager.appendMessage(createAssistantMessage(HELD));
		await backend.issued.promise;
		const flushing = manager.flush();
		const outcome = await within(flushing, DEADLINE_MS);
		const refusal = await flushing.catch((error: unknown) => error);
		backend.release();
		await manager.close().catch(() => undefined);
		expect({ outcome, named: refusal instanceof SessionFlushNotDrainedError }).toEqual({
			outcome: "failed: SessionFlushNotDrainedError",
			named: true,
		});
	}, 30_000);

	it("H2: a flush and a close end although an unrelated session's write never settles", async () => {
		const backend = new HeldBackend(HELD);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const project = path.join(dir, "project");
		const sessions = path.join(dir, "sessions", "-project-");
		const other = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
		await other.ensureOnDisk();
		const mine = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
		await mine.ensureOnDisk();
		other.appendMessage(createAssistantMessage(`${OTHER} ${HELD}`));
		await backend.issued.promise;
		mine.appendMessage(createAssistantMessage(MINE));
		const flushing = mine.flush();
		const flushed = await within(flushing, DEADLINE_MS);
		const closing = mine.close();
		const closed = await within(closing, DEADLINE_MS);
		backend.release();
		await Promise.allSettled([flushing, closing, other.close()]);
		expect({ flushed, closed }).toEqual({ flushed: "ended", closed: "ended" });
	}, 30_000);
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a close and a flush against a write that never settles (${adapter})`, () => {
		beforeEach(() => {
			AgentRegistry.resetGlobalForTests();
			// The close's own deadline, set here as this file's doc says, so a run needs no environment.
			setSessionCloseDrainBoundMs(CLOSE_DEADLINE_MS);
			// The flush's own deadline too: under `bun test` the preload strips every `OMP_*` name but `OMP_TEST_*`.
			setSessionFlushDrainBoundMs(CLOSE_DEADLINE_MS);
		});

		afterEach(() => {
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
			setSessionCloseDrainBoundMs(undefined);
			setSessionFlushDrainBoundMs(undefined);
		});

		it("H1: a close ends although a write this manager started never settles", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			const storage = await db.open({ lease: STILL, wrap: client => heldClient(client, hold) });
			const project = db.dir.join("project");
			const sessions = db.dir.join("sessions", "-project-");
			const manager = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
			manager.appendMessage(userTurn("start"));
			await manager.flush();
			manager.appendMessage(createAssistantMessage(HELD));
			await hold.met;
			const closing = manager.close();
			const outcome = await within(closing, DEADLINE_MS);
			hold.open();
			await closing.catch(() => undefined);
			expect(outcome).not.toBe("hung");
		}, 60_000);

		it("H1: a flush ends although a write this manager started never settles", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			const storage = await db.open({ lease: STILL, wrap: client => heldClient(client, hold) });
			const project = db.dir.join("project");
			const sessions = db.dir.join("sessions", "-project-");
			const manager = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
			manager.appendMessage(userTurn("start"));
			await manager.flush();
			manager.appendMessage(createAssistantMessage(HELD));
			await hold.met;
			const flushing = manager.flush();
			const outcome = await within(flushing, DEADLINE_MS);
			const refusal = await flushing.catch((error: unknown) => error);
			hold.open();
			await manager.close().catch(() => undefined);
			expect({ outcome, named: refusal instanceof SessionFlushNotDrainedError }).toEqual({
				outcome: "failed: SessionFlushNotDrainedError",
				named: true,
			});
		}, 60_000);

		it("H2: a flush and a close end although an unrelated session's write never settles", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			const storage = await db.open({ lease: STILL, wrap: client => heldClient(client, hold) });
			const project = db.dir.join("project");
			const sessions = db.dir.join("sessions", "-project-");
			const other = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
			other.appendMessage(userTurn("other"));
			await other.flush();
			const mine = SessionManager.create(project, sessions, storage, { suppressBreadcrumb: true });
			mine.appendMessage(userTurn("mine"));
			await mine.flush();
			other.appendMessage(createAssistantMessage(`${OTHER} ${HELD}`));
			await hold.met;
			mine.appendMessage(createAssistantMessage(MINE));
			const flushing = mine.flush();
			const flushed = await within(flushing, DEADLINE_MS);
			const closing = mine.close();
			const closed = await within(closing, DEADLINE_MS);
			hold.open();
			await Promise.allSettled([flushing, closing, other.close()]);
			expect({ flushed, closed }).toEqual({ flushed: "ended", closed: "ended" });
		}, 60_000);

		// MEASURED BEFORE THE STORE SAID ITS OWN WAITS: on PostgreSQL this close produced NO line in ten seconds.
		// It never reached a wait the manager wraps; it stopped earlier, in the close of the session's writer,
		// whose flush waits for the held append, and nothing there said anything. That is the case for the STORE
		// being the sayer: a guarantee owned by a few call sites held for those call sites and for nothing else.
		//
		// The session is opened from a file already in the store, with no claim, as the writer's own wait needs:
		// a session the manager creates and claims here sends its held line through a path the store drains, and
		// its close says the store's "the drain of <path>" instead, with no writer waiting at all. A row on that
		// setup asked for the writer's line, which never comes there, and stayed red on the fixed store.
		it("H3: a close held by this engine says which path its writer waits for", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			// No claim: a refused lease would move the manager to a new id, and the id lives in the header here.
			const storage = await db.open({ claims: false, lease: STILL, wrap: client => heldClient(client, hold) });
			const dir = db.dir.path();
			const file = path.join(dir, "sessions", "-project-", "current.jsonl");
			await storage.writeText(file, transcript(OWNER_ID, "the owner", dir));
			const manager = await SessionManager.open(file, undefined, storage, {
				initialCwd: dir,
				suppressBreadcrumb: true,
			});
			// Set BEFORE the append, in process, as this file's doc says: the preload strips every OMP_ name that is
			// not OMP_TEST_. The manager confirms the append with a flush of its writer, the writer's wait starts at
			// that flush and reads the interval there, and the close's own flush joins that same wait. Set after the
			// append, the line ran on the default, still landed in the window, and a store that ignored the knob passed.
			setSessionWaitSaysAfterMs(SAYS_AFTER_MS);
			const warn = vi.spyOn(logger, "warn");
			let closing: Promise<string> | undefined;
			try {
				manager.appendMessage(createAssistantMessage(HELD));
				await hold.met;
				// Only what is said once the close waits counts.
				const sinceClose = warn.mock.calls.length;
				// The close keeps its own bound (CLOSE_DEADLINE_MS) and refuses at it, well before this row's window
				// ends; its writer's flush still waits on the held append after that, which is the wait this row is
				// about. The outcome is read at once, so a refusal at the bound is not an unhandled one.
				closing = manager.close().then(
					() => "ended",
					(error: unknown) => `failed: ${error instanceof Error ? error.constructor.name : String(error)}`,
				);
				// The whole window, not its first line: the close is inside the manager's own disk-work queue AND
				// inside the store's writer at once, and which timer fires first is a race no row may rest on.
				const writerWait = `the drain of the writer appending to ${file}`;
				const line = await pollFor(
					() =>
						warn.mock.calls
							.slice(sinceClose)
							.filter(([message]) => message === "A session is still waiting for the session store")
							.map(([, fields]) => fields as { wait?: unknown; path?: unknown; waitedMs?: unknown } | undefined)
							.find(fields => fields?.wait === writerWait),
					10_000,
				);
				// ONE line carries all of it: the writer's wait, the closing path and the time waited. Read as the
				// union of the window, another phase's line supplied the path and a closing writer that said nothing
				// passed.
				expect(line).toBeDefined();
				expect(line?.path).toBe(file);
				expect(line?.waitedMs).toBeTypeOf("number");
				// On the interval this row set: a wait armed on the default says nothing before it.
				expect(line?.waitedMs as number).toBeLessThan(SESSION_WAIT_NOTICE_AFTER_MS);
			} finally {
				setSessionWaitSaysAfterMs(undefined);
				hold.open();
				await closing;
				warn.mockRestore();
			}
		}, 90_000);
	});
}
