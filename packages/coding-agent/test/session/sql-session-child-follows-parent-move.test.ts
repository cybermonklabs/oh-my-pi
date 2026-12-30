/**
 * A subagent transcript (`<parent stem>/Worker.jsonl`) open in this process goes where its parent's tree goes. The
 * parent's `moveTo` and `rollbackMove` carry the transcript to the same relative path under the parent's new stem, and
 * the subagent's next write lands there, where the parent's tree is: never at the key the move left, which no session
 * owns from then on. A subagent that follows its parent after the parent's lease is lost resolves where the parent is
 * after its last await: a move back of the parent while the follow reads its destination makes the follow land under
 * the parent where the move back put it, not at the key the parent left.
 *
 * The first rows open the subagent at the parent's tree and write after the parent moved (`forward`), after it moved
 * and moved back with the subagent opened at the moved tree (`back`), or after nothing (`none`, control). The last rows
 * move a session from `-project-` to `-moved-` while another writer appends to its journal there, so the move goes on in
 * a sibling with a new id. The subagent opened under the left journal's tree loses its lease and follows the sibling;
 * its follow is held while it reads its destination, and the sibling moves back (`rollback: true`) or stays (control).
 * SQLite always for the first rows; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL`
 * name a database.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager, type SessionManagerStateSnapshot } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { gate } from "../helpers/transition-journals";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

const MARK = "the child's entry after its parent's move";
const LATE = "the child's entry written while its follow waited";

/** The subagent transcript `Worker.jsonl` under the tree of the session at `parentFile`. */
function childAt(parentFile: string): string {
	return path.join(parentFile.slice(0, -".jsonl".length), "Worker.jsonl");
}

function outcomeOf(work: Promise<unknown>): Promise<string> {
	return work.then(
		() => "ran",
		(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent transcript open in this process goes with its parent's tree (${adapter})`, () => {
		it.each(["none", "forward", "back"] as const)(
			"writes where the parent's tree is after its %s move",
			async move => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using scope = new AsyncDisposableStack();
				const storage = await db.open({ lease: STILL });
				const cwd = db.dir.path();
				const movedCwd = db.dir.join("moved-cwd");
				await fs.mkdir(movedCwd);
				const parent = SessionManager.create(cwd, db.dir.join("source"), storage, { suppressBreadcrumb: true });
				scope.defer(async () => {
					await parent.close().catch(() => undefined);
				});
				parent.appendMessage(userTurn("the parent's turn"));
				await parent.ensureOnDisk();
				const before = parent.captureState();
				const openChild = async (childFile: string) => {
					await storage.writeText(childFile, transcript("worker", "the child's earlier turn", cwd));
					await storage.drain();
					const child = await SessionManager.open(childFile, undefined, storage, {
						suppressBreadcrumb: true,
						throwIfMissing: true,
					});
					scope.defer(async () => {
						await child.close().catch(() => undefined);
					});
					await child.claimOpenedSession();
					return child;
				};
				// `forward`: the subagent is open before the parent moves. `back`: it is opened at the moved tree, and the
				// parent moves back.
				let child = move === "forward" ? await openChild(childAt(parent.getSessionFile() ?? "")) : undefined;
				let movedOut = "none";
				let movedBack = "none";
				if (move !== "none") movedOut = await outcomeOf(parent.moveTo(movedCwd, db.dir.join("moved")));
				if (move === "back") {
					child = await openChild(childAt(parent.getSessionFile() ?? ""));
					movedBack = await outcomeOf(parent.rollbackMove(before));
				}
				child ??= await openChild(childAt(parent.getSessionFile() ?? ""));
				const expected = childAt(parent.getSessionFile() ?? "");
				const storedAt = async () => {
					const keys = await db.paths();
					const rows = await Promise.all(keys.map(key => db.row(key)));
					return keys.filter((_, index) => rows[index]?.content.includes(MARK));
				};

				child.appendMessage(userTurn(MARK));
				const ensured = await outcomeOf(child.ensureOnDisk());
				const storedAtEnsure = await storedAt();
				const flushed = await outcomeOf(child.flush());
				const stored = await storedAt();
				// If this fails with the entry stored at the key the parent's tree left, the subagent did not go with the
				// tree, and its entry is in a tree no session owns.
				expect({
					movedOut,
					movedBack,
					file: child.getSessionFile(),
					ensured,
					storedAtEnsure,
					flushed,
					stored,
				}).toEqual({
					movedOut: move === "none" ? "none" : "ran",
					movedBack: move === "back" ? "ran" : "none",
					file: expected,
					ensured: "ran",
					storedAtEnsure: [expected],
					flushed: "ran",
					stored: [expected],
				});
				const content = (await db.row(expected))?.content ?? "";
				expect(content).toContain("the child's earlier turn");
			},
		);
	});
}

interface MoveWorld {
	manager: SessionManager;
	storage: SqlSessionStorage;
	before: SessionManagerStateSnapshot;
	idA: string;
	outcome: string;
	child?: SessionManager;
	childFile?: string;
}

/**
 * A session of this process on `db`, moved from `-project-` to `-moved-`. Right after the journal's rename, a subagent
 * transcript is opened under the destination's tree (as the task tool starts one while the session is there). Another
 * writer (an older build, which claims nothing) appends to the journal at the destination before each whole write of
 * it, so the move's rewrite there moves the session off to a sibling, which copies the tree. Then another process takes
 * the left session's aged lease.
 */
async function moveWithTakeover(db: LeaseDb, cleanup: AsyncDisposableStack): Promise<MoveWorld> {
	const storage = await db.open({ lease: STILL });
	const cwd = db.dir.join("project");
	const manager = SessionManager.create(cwd, db.dir.join("sessions", "-project-"), storage, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	manager.appendMessage(userTurn("A's turn"));
	manager.appendMessage(createAssistantMessage("A's reply"));
	await manager.flush();
	const source = manager.getSessionFile() ?? "";
	const idA = manager.getSessionId();
	const movedCwd = db.dir.join("moved-project");
	const movedDir = db.dir.join("sessions", "-moved-");
	const destination = path.join(movedDir, path.basename(source));
	const world: Partial<MoveWorld> = {};

	const renameNoReplace = storage.renameNoReplace.bind(storage);
	spyOn(storage, "renameNoReplace").mockImplementation(async (from, to) => {
		await renameNoReplace(from, to);
		if (path.resolve(from) !== path.resolve(source) || path.resolve(to) !== path.resolve(destination)) return;
		const childFile = childAt(destination);
		const child = await SessionManager.open(childFile, undefined, storage, {
			suppressBreadcrumb: true,
			initialCwd: movedCwd,
			parentSession: destination,
		});
		cleanup.defer(() => child.close().catch(() => undefined));
		child.appendMessage(createAssistantMessage("worker's first reply"));
		await child.flush();
		world.child = child;
		world.childFile = childFile;
	});
	let theirs = 0;
	for (const method of ["writeTextAtomic", "writeLinesAtomic"] as const) {
		const original = (storage[method] as (...args: unknown[]) => Promise<void>).bind(storage);
		spyOn(storage, method).mockImplementation((async (file: string, ...rest: unknown[]) => {
			if (path.resolve(file) === path.resolve(destination)) {
				theirs++;
				await appendAsOlderBuild(db, destination, `their${theirs}`, `their turn ${theirs}`);
			}
			return original(file, ...rest);
		}) as never);
	}

	const before = manager.captureState();
	const outcome = await outcomeOf(manager.moveTo(movedCwd, movedDir));
	vi.restoreAllMocks();
	await db.ageLease(idA, STILL.expiryMs + 30_000);
	const taker = await SessionManager.open(destination, undefined, await db.open({ lease: STILL }), {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => taker.close().catch(() => undefined));
	taker.appendMessage(userTurn("taker's turn"));
	await taker.flush();
	return { ...world, manager, storage, before, idA, outcome };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent's follow lands where its parent is after its last await (${adapter})`, () => {
		it.each([false, true])(
			"the subagent's write while its follow waits lands under the parent (move back: %p)",
			async rollback => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await using cleanup = new AsyncDisposableStack();
				const { manager, child, childFile, storage, before, outcome, idA } = await moveWithTakeover(db, cleanup);
				expect(outcome).toBe("ran");
				const sibling = manager.getSessionFile();
				if (!child || !childFile || !sibling) throw new Error("The parent or the still-open child is missing");
				expect(manager.getSessionId()).not.toBe(idA);
				const obsolete = childAt(sibling);
				// The follow's read of its destination waits until the parent moved back (or not, in the control).
				const hold = gate();
				let reached = false;
				const refresh = storage.refresh.bind(storage);
				spyOn(storage, "refresh").mockImplementation(async scope => {
					if (!reached && scope?.paths?.includes(obsolete)) {
						reached = true;
						await hold.pass();
					}
					return refresh(scope);
				});
				const claimLost = storage.sessionClaimLost?.bind(storage);
				const loss = spyOn(storage, "sessionClaimLost").mockImplementation(
					id => id === idA || claimLost?.(id) === true,
				);
				cleanup.defer(() => loss.mockRestore());
				child.appendMessage(userTurn("the child's entry that starts the follow"));
				const following = outcomeOf(child.flush());
				await Promise.race([hold.reached, following]);
				let movedBack = "control";
				try {
					expect(reached).toBe(true);
					if (rollback) movedBack = await outcomeOf(manager.rollbackMove(before));
					child.appendMessage(userTurn(LATE));
				} finally {
					hold.open();
				}
				const followed = await following;
				const persisted = await outcomeOf(child.ensureOnDisk());
				const parent = manager.getSessionFile() ?? "";
				const expected = childAt(parent);
				// If this fails with the entry at the obsolete key, the follow named its destination before its last
				// await, and the subagent writes under a tree the parent left.
				expect({
					movedBack,
					parentMoved: parent !== sibling,
					followed,
					persisted,
					file: child.getSessionFile(),
					atParent: ((await db.row(expected))?.content ?? "").includes(LATE),
					atObsolete: ((await db.row(obsolete))?.content ?? "").includes(LATE),
				}).toEqual({
					movedBack: rollback ? "ran" : "control",
					parentMoved: rollback,
					followed: "ran",
					persisted: "ran",
					file: expected,
					atParent: true,
					atObsolete: !rollback,
				});
			},
			25_000,
		);
	});
}
