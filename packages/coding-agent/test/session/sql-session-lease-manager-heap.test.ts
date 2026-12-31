/**
 * `SessionManager` on a SQL store that claims sessions, read in V8 heap snapshots: which paths the store's claim
 * records still name. A subagent session closed while its parent stays open leaves its path in none of them, a move
 * covers its destination with the parent's claim only for a path that claim still holds, and a path moved while its
 * claim's last release settles leaves that claim. SQLite always; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database. The counts wait in real time: JSC and a
 * database client let go of a transient copy of a path on their own schedule, which no fake timer moves.
 *
 * Each case reads the heap in a `bun test` process of its own ({@link runInOwnProcess}).
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectGarbage, countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import { OWN_PROCESS_PROBE, runInOwnProcess } from "../helpers/own-process";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	ROW_GUARD_MS,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-000000000001";

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

/** Open the session at `file` in `storage` as a resume does, claiming it, and collect its notices. */
async function resume(
	storage: SqlSessionStorage,
	file: string,
): Promise<{ manager: SessionManager; notices: SessionPersistenceNotice[] }> {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.claimOpenedSession();
	return { manager, notices };
}

/** A path's name for a heap count: its two halves, joined only where a path is made, so no frame of a test holds the whole. */
type PathMarker = readonly [head: string, tag: string];

const randomTag = (): string => Math.random().toString(36).slice(2, 12);

/**
 * How long a heap count of a path waits for a transient holder of its string to let it go: JSC can keep a string past
 * a few full collections (a database client holds its last query's parameters until its next query), while a path
 * the store's claim records still hold stays counted for the whole wait.
 */
const SETTLE_MS = 5_000;

/** Whether `text` holds the path part `marker` names, found without joining its halves: a joined copy would be counted. */
function namesPath(text: string, [head, tag]: PathMarker): boolean {
	for (let at = text.indexOf(tag, head.length); at >= 0; at = text.indexOf(tag, at + 1)) {
		if (text.startsWith(head, at - head.length)) return true;
	}
	return false;
}

/**
 * How many strings of the heap name each marker's path, after full collections: once each count is at most its
 * `atMost`, or {@link SETTLE_MS} passed.
 */
async function settledPathCounts(bounds: ReadonlyArray<{ marker: PathMarker; atMost: number }>): Promise<number[]> {
	for (const deadline = Date.now() + SETTLE_MS; ;) {
		await collectGarbage();
		const heap = takeV8HeapSnapshot();
		const counts = bounds.map(({ marker, atMost }) => ({
			count: countHeapStringsMatching(heap, text => namesPath(text, marker)),
			atMost,
		}));
		if (counts.every(({ count, atMost }) => count <= atMost) || Date.now() >= deadline) {
			return counts.map(({ count }) => count);
		}
		await Bun.sleep(100);
	}
}

/** The row of `target` and its parts, removed straight from the database. */
async function removeRows(db: LeaseDb, target: string): Promise<void> {
	await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [target]);
	await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [target]);
}

/**
 * Opens, writes and closes `count` subagent sessions under the artifacts directory `stem` of a session that stays
 * open, then removes their rows from the database and the store's index, so that only the store's claim records can
 * still name their paths.
 */
async function runClosedSubagents(
	db: LeaseDb,
	storage: SqlSessionStorage,
	stem: string,
	marker: PathMarker,
	count: number,
): Promise<void> {
	for (let index = 0; index < count; index++) {
		const target = path.join(stem, `${marker[0]}${marker[1]}-${index}.jsonl`);
		await storage.writeText(target, transcript(`closed-subagent-${index}`, "its task"));
		await storage.drain();
		const child = await SessionManager.open(target, undefined, storage, { suppressBreadcrumb: true });
		child.appendMessage(userTurn(`its turn ${index}`));
		await child.flush();
		await child.close();
		await removeRows(db, target);
	}
	await storage.refresh();
	await storage.drain();
}

/** What a write of a transcript came to once the database no longer holds the lease row of session {@link ID}. */
type FencedWrite = "stored" | "lease lost";

/** Writes a transcript of session `sessionId` at `target`: the session a later claim of the path finds there. */
async function writeFenced(
	storage: SqlSessionStorage,
	target: string,
	sessionId = "moved-subagent",
): Promise<FencedWrite> {
	return storage.writeText(target, transcript(sessionId, "after the move")).then(
		() => "stored" as const,
		(err: unknown) => {
			if (err instanceof SessionLeaseLostError) return "lease lost" as const;
			throw err;
		},
	);
}

/**
 * Moves one closed and one still held subagent transcript of the session at `stem` to paths outside any session's
 * artifacts directory, so that only the parent's claim can fence a write there. Where the claim is a lease row it
 * then deletes the parent's row and writes each moved path: the write the claim still fences is refused. Removes the
 * moved rows and refreshes the index afterwards, as {@link runClosedSubagents} does.
 */
async function moveSubagentPaths(
	db: LeaseDb,
	storage: SqlSessionStorage,
	stem: string,
	closedTo: PathMarker,
	heldTo: PathMarker,
): Promise<{ release: () => void; writes: { closed: FencedWrite; held: FencedWrite } | undefined }> {
	const closedFrom = path.join(stem, "closed-before-move.jsonl");
	await storage.writeText(closedFrom, transcript("closed-before-move", "its task"));
	await storage.drain();
	const closed = await SessionManager.open(closedFrom, undefined, storage, { suppressBreadcrumb: true });
	closed.appendMessage(userTurn("its turn"));
	await closed.flush();
	await closed.close();

	const heldFrom = path.join(stem, "held-through-move.jsonl");
	await storage.writeText(heldFrom, transcript("held-through-move", "its task"));
	await storage.drain();
	// A subagent session still open: the claim it holds on its transcript, as its manager takes it.
	const release = await storage.acquireSessionClaim?.("held-through-move", heldFrom, { writer: true });
	if (!release) throw new Error("the store refused the claim of a subagent transcript");

	const closedDst = db.dir.join("outside", `${closedTo[0]}${closedTo[1]}.jsonl`);
	const heldDst = db.dir.join("outside", `${heldTo[0]}${heldTo[1]}.jsonl`);
	await storage.rename(closedFrom, closedDst);
	await storage.rename(heldFrom, heldDst);
	await storage.drain();

	let writes: { closed: FencedWrite; held: FencedWrite } | undefined;
	if (db.adapter !== "sqlite") {
		await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
		writes = { closed: await writeFenced(storage, closedDst), held: await writeFenced(storage, heldDst) };
	}
	await removeRows(db, closedDst);
	await removeRows(db, heldDst);
	await storage.refresh();
	await storage.drain();
	return { release, writes };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SessionManager claims on SQL storage: heap counts (${adapter})`, () => {
		/** The probe rows: each snapshots its process's heap, so each runs in a process of its own. */
		const leasePathsProbe = `closed subagent lease paths heap probe (${adapter})`;
		const movedPathProbe = `path moved while its claim settles heap probe (${adapter})`;

		// If this regresses, every subagent session closed while its parent stays open leaves its path in the store's
		// lease records until the parent closes (a process that runs thousands of subagents under one parent grows with
		// them), and a move of a closed subagent's path covers the destination with the parent's claim again, so a write
		// there is refused with the parent's lease while a still held path's move keeps being covered.
		// Limit: a path that moves while its session is still open stays in the parent's claim after that session
		// closes, until the parent's claim ends. This case does not show that path leave the claim.
		it.skipIf(OWN_PROCESS_PROBE !== undefined)(
			"leaves no lease path of a closed subagent session in the parent's claim, and moves only a path the claim still holds",
			() => runInOwnProcess(import.meta.path, leasePathsProbe, process.env),
			60_000,
		);

		it.skipIf(OWN_PROCESS_PROBE !== leasePathsProbe)(
			leasePathsProbe,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const { manager } = await resume(storage, file);
				const stem = file.slice(0, -".jsonl".length);
				const closed: PathMarker = ["closed-subagent-", randomTag()];
				const movedClosed: PathMarker = ["moved-closed-", randomTag()];
				const movedHeld: PathMarker = ["moved-held-", randomTag()];
				let release: (() => void) | undefined;
				try {
					await runClosedSubagents(db, storage, stem, closed, 5);
					const moved = await moveSubagentPaths(db, storage, stem, movedClosed, movedHeld);
					release = moved.release;
					const [closedPathsHeld, movedClosedPathsHeld, movedHeldPaths] = await settledPathCounts([
						{ marker: closed, atMost: 0 },
						{ marker: movedClosed, atMost: 0 },
						// The held path stays covered: its count has no bound to wait for.
						{ marker: movedHeld, atMost: Number.POSITIVE_INFINITY },
					]);

					expect({
						closedPathsHeld,
						movedClosedPathsHeld,
						movedHeldPathCovered: movedHeldPaths > 0,
						writes: moved.writes,
					}).toEqual({
						closedPathsHeld: 0,
						movedClosedPathsHeld: 0,
						movedHeldPathCovered: true,
						writes: adapter === "sqlite" ? undefined : { closed: "stored", held: "lease lost" },
					});
				} finally {
					release?.();
					await manager.close().catch(() => undefined);
				}
			},
			60_000,
		);

		// If this regresses, a write to a file moved as its claim's last release settles is refused as held elsewhere,
		// and the claim keeps the moved path until that release ends.
		it.skipIf(OWN_PROCESS_PROBE !== undefined)(
			"moves a released path out of its claim while the claim's last release settles: a write there lands, and another process claims it once the release ends",
			() => runInOwnProcess(import.meta.path, movedPathProbe, process.env),
			ROW_GUARD_MS,
		);

		it.skipIf(OWN_PROCESS_PROBE !== movedPathProbe)(
			movedPathProbe,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				const movedTo: PathMarker = ["moved-while-released-", randomTag()];
				// Made where it is used, so no frame of the case holds the moved path through the heap count below.
				const moved = (): string => db.dir.join("outside", `${movedTo[0]}${movedTo[1]}.jsonl`);
				// A subagent transcript's path, which the session's name still puts under its claim.
				const artifact = path.join(file.slice(0, -".jsonl".length), "queued-subagent.jsonl");
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const release = await storage.acquireSessionClaim?.(ID, file);
				if (!release) throw new Error("the store refused the claim of its session");
				await using other = await LeaseProcess.start(
					{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
					db.dir.join("other"),
				);
				// The claim's last release waits, scan by scan, for the writes queued on every path its lease fences. Here
				// the scans also report one more path under the session's name, which stays queued until `settled`, so the
				// release is held in that wait.
				const latch = path.join(file.slice(0, -".jsonl".length), "held-subagent.jsonl");
				const internals = storage as unknown as {
					_pathsWithQueuedWrites(): string[];
					_settleQueuedNow(target: string): Promise<void>;
				};
				const pathsWithQueuedWrites = internals._pathsWithQueuedWrites.bind(storage);
				const settleQueuedNow = internals._settleQueuedNow.bind(storage);
				let latched = true;
				const settled = Promise.withResolvers<void>();
				const settling = Promise.withResolvers<void>();
				const scan = vi
					.spyOn(internals, "_pathsWithQueuedWrites")
					.mockImplementation(() => (latched ? [...pathsWithQueuedWrites(), latch] : pathsWithQueuedWrites()));
				const pause = vi.spyOn(internals, "_settleQueuedNow").mockImplementation(async target => {
					if (target !== latch) return settleQueuedNow(target);
					settling.resolve();
					await settled.promise;
					latched = false;
				});
				let otherHoldsWhileSettling: boolean | undefined;
				let writes: { moved: FencedWrite; artifact: FencedWrite } | undefined;
				let movedPathsHeld: number | undefined;
				try {
					release();
					await settling.promise;
					otherHoldsWhileSettling = (await other.run({ op: "claim", sessionId: ID, path: file })).held;
					await storage.rename(file, moved());
					if (adapter !== "sqlite") {
						await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
						// The moved file is written with the session's own transcript, as the move left it there.
						writes = {
							moved: await writeFenced(storage, moved(), ID),
							artifact: await writeFenced(storage, artifact),
						};
					}
					// With its rows and its index entry gone, only the claim, still settling its last release, could name
					// the moved path: on SQLite, where no write is fenced, this count is what shows the path left it.
					await removeRows(db, moved());
					await storage.refresh();
					[movedPathsHeld] = await settledPathCounts([{ marker: movedTo, atMost: 0 }]);
				} finally {
					settled.resolve();
					pause.mockRestore();
					scan.mockRestore();
					await storage.drain();
				}
				const otherHoldsMoved = (await other.run({ op: "claim", sessionId: ID, path: moved() })).held;

				expect({ otherHoldsWhileSettling, writes, movedPathsHeld, otherHoldsMoved }).toEqual({
					otherHoldsWhileSettling: false,
					writes: adapter === "sqlite" ? undefined : { moved: "stored", artifact: "lease lost" },
					movedPathsHeld: 0,
					otherHoldsMoved: true,
				});
			},
			ROW_GUARD_MS,
		);
	});
}
