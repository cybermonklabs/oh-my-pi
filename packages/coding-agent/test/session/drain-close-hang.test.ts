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
 *
 * Every session here is opened on a filename that carries neither an id nor a timestamp, the shape that hides a left
 * path from a lease matcher: a probe written on the default name can pass because the name alone groups the files.
 *
 * WHY H1'S CELLS ARE `it.failing`. A close has no deadline on any drain shipped so far, including this head, so H1
 * fails here and `.failing` is the statement of that: the suite stays green while the hold stands, and the day a close
 * takes a deadline the cell turns red with "marked as failing but it passed", which is the signal to drop the marker.
 * Do not delete a cell that turns red that way; take `.failing` off it. H2's cells carry no marker on this head: its
 * drain and close wait for the closing manager's own paths only, so an unrelated session's write no longer holds them.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

const HELD = "a write that is never let go";
const MINE = "a line of the session that closes";
const OTHER = "a line of an unrelated session";
/** The two session ids, carried in the headers alone: no filename here holds an id or a timestamp. */
const MINE_ID = "01a1f000-0000-7000-8000-0000000000e1";
const OTHER_ID = "01a1f000-0000-7000-8000-0000000000e2";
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
		dir = await mkdtemp(path.join(tmpdir(), "drain-close-hang-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		await rm(dir, { recursive: true, force: true });
	});

	it.failing(
		"H1: a close ends although a write this manager started never settles",
		async () => {
			const backend = new HeldBackend(HELD);
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const file = path.join(dir, "sessions", "-project-", "current.jsonl");
			await storage.writeText(file, transcript(MINE_ID, MINE, dir));
			const manager = await SessionManager.open(file, undefined, storage, {
				initialCwd: dir,
				suppressBreadcrumb: true,
			});
			manager.appendMessage(createAssistantMessage(HELD));
			await backend.issued.promise;
			// Which wait holds: a flush reaches the disk queue and the drain of this manager own file, and nothing else a
			// close waits for. A flush that ends while the close hangs puts the wait in one of the close own waits.
			const flushing = manager.flush();
			const flushed = await within(flushing, DEADLINE_MS);
			const closing = manager.close();
			const outcome = await within(closing, DEADLINE_MS);
			backend.release();
			await Promise.allSettled([flushing, closing]);
			// A close that ends is right whether it reports the unsettled write or not; a close that hangs is the stall.
			expect({ flushed, closed: outcome }).toEqual({ flushed: "ended", closed: "ended" });
		},
		30_000,
	);

	it("H2: a flush and a close end although an unrelated session's write never settles", async () => {
		const backend = new HeldBackend(HELD);
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const sessions = path.join(dir, "sessions", "-project-");
		const otherFile = path.join(sessions, "other.jsonl");
		const mineFile = path.join(sessions, "current.jsonl");
		await storage.writeText(otherFile, transcript(OTHER_ID, OTHER, dir));
		await storage.writeText(mineFile, transcript(MINE_ID, MINE, dir));
		const other = await SessionManager.open(otherFile, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		const mine = await SessionManager.open(mineFile, undefined, storage, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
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
		});

		afterEach(() => {
			AgentRegistry.resetGlobalForTests();
			AsyncJobManager.resetForTests();
		});

		it.failing(
			"H1: a close ends although a write this manager started never settles",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const hold = holdOn(HELD);
				// No claim here: a refused lease would move the manager to a new id, and the id is what the header carries.
				const storage = await db.open({ claims: false, lease: STILL, wrap: client => heldClient(client, hold) });
				const dir = db.dir.path();
				const file = path.join(dir, "sessions", "-project-", "current.jsonl");
				await storage.writeText(file, transcript(MINE_ID, MINE, dir));
				const manager = await SessionManager.open(file, undefined, storage, {
					initialCwd: dir,
					suppressBreadcrumb: true,
				});
				manager.appendMessage(createAssistantMessage(HELD));
				await hold.met;
				// Which wait holds; see the map-backed probe of the same name.
				const flushing = manager.flush();
				const flushed = await within(flushing, DEADLINE_MS);
				const closing = manager.close();
				const outcome = await within(closing, DEADLINE_MS);
				hold.open();
				await Promise.allSettled([flushing, closing]);
				expect({ flushed, closed: outcome }).toEqual({ flushed: "ended", closed: "ended" });
			},
			60_000,
		);

		it("H2: a flush and a close end although an unrelated session's write never settles", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD);
			const storage = await db.open({ claims: false, lease: STILL, wrap: client => heldClient(client, hold) });
			const dir = db.dir.path();
			const sessions = path.join(dir, "sessions", "-project-");
			const otherFile = path.join(sessions, "other.jsonl");
			const mineFile = path.join(sessions, "current.jsonl");
			await storage.writeText(otherFile, transcript(OTHER_ID, OTHER, dir));
			await storage.writeText(mineFile, transcript(MINE_ID, MINE, dir));
			const other = await SessionManager.open(otherFile, undefined, storage, {
				initialCwd: dir,
				suppressBreadcrumb: true,
			});
			const mine = await SessionManager.open(mineFile, undefined, storage, {
				initialCwd: dir,
				suppressBreadcrumb: true,
			});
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
	});
}
