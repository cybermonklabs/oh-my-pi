/**
 * `SessionManager` on a SQL store that claims sessions: it claims a session
 * when it opens it, keeps writing through a stall of the database it cannot
 * confirm its claim through, and moves to a sibling at once when another
 * holder took the session over — unless the launcher named the session, which
 * then stops instead of writing a sibling. SQLite always; PostgreSQL and MySQL
 * when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	SessionLeaseLostError,
	SessionWriteConflictError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { collectGarbage, countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	TcpProxy,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires and a heartbeat
// runs on the database clock and the store's own interval timer, which no
// fake timer reaches. The timings below keep each wait to seconds.

const ID = "01a1f100-0000-7000-8000-000000000001";
/** Short timings: a heartbeat every half second, an expiry in three. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/** Timings under which no heartbeat runs during a test. */
const STILL = { expiryMs: 600_000, heartbeatMs: 300_000 };

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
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
	const release = await storage.acquireSessionClaim?.("held-through-move", heldFrom);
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
	describe.skipIf(!url)(`SessionManager claims on SQL storage (${adapter})`, () => {
		it("takes in the entries an older build appended to its session, and keeps writing it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the change"));
			await manager.flush();
			// An older build, which claims nothing, appends to the session.
			const older = await db.open({ claims: false });
			const writer = older.openWriter(file);
			await writer.append(
				`${JSON.stringify({ type: "message", id: "older1", parentId: null, timestamp: "2026-11-17T00:00:09.000Z", message: userTurn("the older build's turn") })}\n`,
			);
			await writer.close();
			await older.drain();

			// The append meets the changed file; the recovery runs before flush() returns.
			manager.appendMessage(userTurn("mine after the change"));
			const outcome = await manager.flush().then(
				() => undefined,
				(err: unknown) => String(err),
			);

			const stored = (await db.row(file))?.content ?? "";
			expect({
				outcome,
				notices,
				id: manager.getSessionId(),
				stored: ["mine before the change", "the older build's turn", "mine after the change"].map(text =>
					stored.includes(text),
				),
				adopted: manager.getEntries().some(entry => entry.id === "older1"),
			}).toEqual({ outcome: undefined, notices: [], id: ID, stored: [true, true, true], adopted: true });
			await manager.close();
		});

		it("moves to a sibling naming replaced when an older build puts another session over its file, keeping every entry", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the change"));
			await manager.flush();
			const replacement = transcript("01a1f100-0000-7000-8000-0000000000d5", "another session");
			const older = await db.open({ claims: false });
			await older.writeText(file, replacement);
			await older.drain();

			manager.appendMessage(userTurn("mine after the change"));
			const outcome = await manager.flush().then(
				() => undefined,
				(err: unknown) => String(err),
			);

			const sibling = manager.getSessionFile() ?? "";
			const moved = (await db.row(sibling))?.content ?? "";
			expect({
				outcome,
				notices,
				kept: ["mine before the change", "mine after the change"].map(text => moved.includes(text)),
				untouched: (await db.row(file))?.content === replacement,
			}).toEqual({
				outcome: undefined,
				notices: [{ reason: "replaced", from: file, to: sibling }],
				kept: [true, true],
				untouched: true,
			});
			await manager.close();
		});

		it("releases the claim a switch took when the session's file is emptied between the header read and the load", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			// Another file of the same session, where another process claims it: a claim is keyed by the session id.
			const copy = path.join(path.dirname(file), `2026-11-17T00-00-01-000Z_${ID}.jsonl`);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.writeText(copy, transcript(ID, "a copy"));
			await storage.drain();
			// The hook the test controls: once the switch holds its claim, and before it loads, the file is emptied.
			const acquire = storage.acquireSessionClaim?.bind(storage);
			const emptying = new Proxy(storage, {
				get(target, prop) {
					if (prop === "acquireSessionClaim" && acquire) {
						return async (...args: Parameters<typeof acquire>) => {
							const release = await acquire(...args);
							await target.writeText(args[1], "");
							return release;
						};
					}
					const value: unknown = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const manager = SessionManager.create(db.dir.path(), path.dirname(file), emptying);
			await manager.setSessionFile(file, { claim: { waitMs: 0 } });
			// The emptied file starts a new session at the same path, whose writes claim the path's id again, so the
			// manager holds it while it runs; once it closes, nothing of this store may hold the old id. A store
			// deletes a released lease row once the writes queued under it land; drain() waits for that.
			const newSession = manager.getSessionId() !== ID;
			await manager.close();
			await storage.drain();
			await using other = await LeaseProcess.start(
				{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
				db.dir.join("other"),
			);
			// The first store still lives: a claim it leaked would refuse this one for the life of the process.
			const claimed = await other.run({ op: "claim", sessionId: ID, path: copy });
			expect({ newSession, otherProcessHolds: claimed.held }).toEqual({ newSession: true, otherProcessHolds: true });
		}, 30_000);

		for (const transition of ["switch", "reload"] as const) {
			it(`claims the loaded journal before the first write when a ${transition}'s header changes after claiming`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				const sourceId = transition === "reload" ? ID : Bun.randomUUIDv7();
				const source =
					transition === "reload"
						? file
						: path.join(path.dirname(file), `2026-11-17T00-00-00-000Z_${sourceId}.jsonl`);
				const replacementId = Bun.randomUUIDv7();
				await storage.writeText(file, transcript(ID, "before", db.dir.path()));
				if (source !== file) await storage.writeText(source, transcript(sourceId, "source", db.dir.path()));
				await storage.drain();
				const older = await db.open({ claims: false });
				const acquire = storage.acquireSessionClaim?.bind(storage);
				let armed = false;
				let replaced = false;
				const replacing = new Proxy(storage, {
					get(target, property) {
						if (property === "acquireSessionClaim" && acquire) {
							return async (...args: Parameters<typeof acquire>) => {
								const release = await acquire(...args);
								if (armed && args[0] === ID && path.resolve(args[1]) === path.resolve(file)) {
									armed = false;
									expect(release).toBeFunction();
									// Change only the id, not the byte length: isolate claim adoption.
									await older.writeText(file, transcript(replacementId, "before", db.dir.path()));
									await older.drain();
									replaced = true;
								}
								return release;
							};
						}
						const value: unknown = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const manager = await SessionManager.open(source, path.dirname(source), replacing, {
					suppressBreadcrumb: true,
				});
				let probeRelease: (() => void) | null | undefined;
				const errors: unknown[] = [];
				try {
					await manager.claimOpenedSession();
					manager.claimForWriting();
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					armed = true;

					await manager.setSessionFile(file, { claim: { waitMs: 0 } });

					expect({ replaced, id: manager.getSessionId(), file: manager.getSessionFile(), notices }).toEqual({
						replaced: true,
						id: replacementId,
						file,
						notices: [],
					});
					// No first append may hide the adoption gap by taking the writer slot.
					probeRelease = await storage.acquireSessionClaim?.(replacementId, file, { writer: true });
					expect(probeRelease).toBeNull();
					manager.appendMessage(userTurn("from the adopted writer"));
					await manager.flush();
					expect({ id: manager.getSessionId(), file: manager.getSessionFile(), notices }).toEqual({
						id: replacementId,
						file,
						notices: [],
					});
					expect((await db.row(file))?.content).toContain("from the adopted writer");
				} catch (error) {
					errors.push(error);
				} finally {
					try {
						probeRelease?.();
					} catch (error) {
						errors.push(error);
					}
					try {
						await manager.close();
					} catch (error) {
						errors.push(error);
					}
				}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1) throw new AggregateError(errors, "SQL adoption body and cleanup failed");
			}, 30_000);
		}

		it("rejects a caller's rewrite computed before an older build appended, and keeps that build's turn", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the change"));
			await manager.flush();
			const older = await db.open({ claims: false });
			const writer = older.openWriter(file);
			await writer.append(
				`${JSON.stringify({ type: "message", id: "older1", parentId: null, timestamp: "2026-11-17T00:00:09.000Z", message: userTurn("the older build's turn") })}\n`,
			);
			await writer.close();
			await older.drain();

			const rejected = await manager.rewriteEntries().then(
				() => undefined,
				(err: unknown) => err,
			);

			expect(rejected).toBeInstanceOf(SessionWriteConflictError);
			expect({
				notices,
				id: manager.getSessionId(),
				kept: ((await db.row(file))?.content ?? "").includes("the older build's turn"),
			}).toEqual({ notices: [], id: ID, kept: true });
			await manager.close().catch(() => undefined);
		});

		it("moves a second manager of this process off a journal another manager here writes, as file storage does", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const first = await resume(storage, file);
			let secondManager: SessionManager | undefined;
			const errors: unknown[] = [];
			try {
				const second = await resume(storage, file);
				secondManager = second.manager;

				first.manager.appendMessage(userTurn("from the first"));
				await first.manager.flush();
				second.manager.appendMessage(userTurn("from the second"));
				await second.manager.flush();
				const moved = second.manager.getSessionFile() ?? "";

				expect({
					first: first.manager.getSessionFile(),
					secondMoved: moved !== file,
					reasons: [...first.notices, ...second.notices].map(notice => notice.reason),
				}).toEqual({ first: file, secondMoved: true, reasons: ["open-elsewhere"] });
				expect(first.manager.getSessionId()).toBe(ID);
				expect(second.manager.getSessionId()).not.toBe(ID);
				const content = (await db.row(file))?.content ?? "";
				expect([content.includes("from the first"), content.includes("from the second")]).toEqual([true, false]);
				expect((await db.row(moved))?.content).toContain("from the second");
			} catch (error) {
				errors.push(error);
			} finally {
				const closed = await Promise.allSettled([first.manager.close(), secondManager?.close()]);
				for (const result of closed) if (result.status === "rejected") errors.push(result.reason);
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, "SQL session manager body and cleanup failed");
		});

		it("keeps an explicit same-file handover on its journal but refuses an equal-id copy", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const copy = db.dir.join("copy", path.basename(file));
			await storage.writeText(file, transcript(ID, "before"));
			await storage.writeText(copy, transcript(ID, "a copy"));
			await storage.drain();
			const first = await resume(storage, file);
			let clone: SessionManager | undefined;
			let copyRelease: (() => void) | null | undefined;
			const errors: unknown[] = [];
			try {
				copyRelease = await storage.acquireSessionClaim?.(ID, copy, { writer: true, handover: true });
				expect(copyRelease).toBeNull();
				first.manager.appendMessage(userTurn("from the original"));
				await first.manager.flush();

				clone = first.manager.cloneCurrentSession();
				const notices: SessionPersistenceNotice[] = [];
				clone.onPersistenceNotice(notice => notices.push(notice));
				clone.appendMessage(userTurn("from the explicit handover"));
				await clone.flush();

				expect({
					ids: [first.manager.getSessionId(), clone.getSessionId()],
					files: [first.manager.getSessionFile(), clone.getSessionFile()],
					notices: [...first.notices, ...notices],
				}).toEqual({ ids: [ID, ID], files: [file, file], notices: [] });
				const content = (await db.row(file))?.content ?? "";
				expect(content).toContain("from the original");
				expect(content).toContain("from the explicit handover");
				expect((await db.row(copy))?.content).toBe(transcript(ID, "a copy"));
			} catch (error) {
				errors.push(error);
			} finally {
				try {
					copyRelease?.();
				} catch (error) {
					errors.push(error);
				}
				const closed = await Promise.allSettled([first.manager.close(), clone?.close()]);
				for (const result of closed) if (result.status === "rejected") errors.push(result.reason);
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, "SQL handover body and cleanup failed");
		});

		// If this regresses, every subagent session closed while its parent stays open leaves its path in the store's
		// lease records until the parent closes (a process that runs thousands of subagents under one parent grows with
		// them), and a move of a closed subagent's path covers the destination with the parent's claim again, so a write
		// there is refused with the parent's lease while a still held path's move keeps being covered.
		it("leaves no lease path of a closed subagent session in the parent's claim, and moves only a path the claim still holds", async () => {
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
		}, 60_000);

		// If this regresses, a write to a file moved as its claim's last release settles is refused as held elsewhere.
		it("moves a released path out of its claim while the claim's last release settles: a write there lands, and another process claims it once the release ends", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const moved = db.dir.join("outside", "moved-while-released.jsonl");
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
			// The claim's last release waits for the store's queued writes under it; here that wait lasts until `settled`.
			const confirmWrites = storage.confirmWrites.bind(storage);
			const settled = Promise.withResolvers<void>();
			let settling = false;
			const pause = vi.spyOn(storage, "confirmWrites").mockImplementation(async target => {
				settling = true;
				await settled.promise;
				return confirmWrites(target);
			});
			let otherHoldsWhileSettling: boolean | undefined;
			let writes: { moved: FencedWrite; artifact: FencedWrite } | undefined;
			try {
				release();
				await until(() => settling, 10_000, { what: "the last release to wait for the claim's queued writes" });
				otherHoldsWhileSettling = (await other.run({ op: "claim", sessionId: ID, path: file })).held;
				await storage.rename(file, moved);
				if (adapter !== "sqlite") {
					await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
					// The moved file goes on holding the session's transcript, as the claim below expects.
					writes = {
						moved: await writeFenced(storage, moved, ID),
						artifact: await writeFenced(storage, artifact),
					};
				}
			} finally {
				pause.mockRestore();
				settled.resolve();
				await storage.drain();
			}
			const otherHoldsMoved = (await other.run({ op: "claim", sessionId: ID, path: moved })).held;

			expect({ otherHoldsWhileSettling, writes, otherHoldsMoved }).toEqual({
				otherHoldsWhileSettling: false,
				writes: adapter === "sqlite" ? undefined : { moved: "stored", artifact: "lease lost" },
				otherHoldsMoved: true,
			});
		}, 30_000);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SessionManager lease rows (${adapter})`, () => {
		it("keeps its session through a stall past the expiry that no other holder used", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const proxy = TcpProxy.for(url ?? "");
			try {
				const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: SHORT });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);

				proxy.freeze();
				await Bun.sleep(SHORT.expiryMs + 1500);
				manager.appendMessage(userTurn("written during the stall"));
				proxy.thaw();
				await manager.flush();

				expect([manager.getSessionId(), manager.getSessionFile(), notices]).toEqual([ID, file, []]);
				expect(storage.sessionClaimLost?.(ID)).toBe(false);
				expect((await db.row(file))?.content).toContain("written during the stall");
				await manager.close();
			} finally {
				proxy.stop();
			}
		}, 30_000);

		it("moves off at once when the stall let another holder take the session, writing its paused entry there", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const proxy = TcpProxy.for(url ?? "");
			try {
				const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: SHORT });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();
				const before = await db.row(file);

				proxy.freeze();
				await Bun.sleep(SHORT.expiryMs + 1500);
				const next = await db.open({ lease: SHORT });
				const releaseNext = await next.acquireSessionClaim?.(ID, file);
				expect(releaseNext).toBeFunction();
				manager.appendMessage(userTurn("paused by the stall"));
				proxy.thaw();
				await until(() => manager.getSessionId() !== ID);
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
				expect((await db.row(sibling))?.content).toContain("paused by the stall");
				expect(await db.row(file)).toEqual(before);
				await manager.close();
				releaseNext?.();
			} finally {
				proxy.stop();
			}
		}, 30_000);

		it("moves off without a write as soon as a heartbeat finds another holder", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const before = await db.row(file);

			await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
			await until(() => manager.getSessionId() !== ID, 5000);

			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: manager.getSessionFile() ?? "" }]);
			expect(await db.row(file)).toEqual(before);
			await manager.close();
		}, 30_000);

		it("counts its lease row gone after a stall as lost: it moves off, and X holds the other holder's turns", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const proxy = TcpProxy.for(url ?? "");
			try {
				const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: SHORT });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();

				// A pauses past the expiry; B resumes X, writes two turns and exits, releasing the row.
				proxy.freeze();
				await Bun.sleep(SHORT.expiryMs + 500);
				manager.appendMessage(userTurn("A's entry from the pause"));
				const b = await resume(await db.open({ lease: SHORT }), file);
				expect(b.manager.getSessionId()).toBe(ID);
				b.manager.appendMessage(userTurn("B's first turn"));
				b.manager.appendMessage(userTurn("B's second turn"));
				await b.manager.close();
				expect(await db.leases(ID)).toEqual([]);
				proxy.thaw();
				await until(() => manager.getSessionId() !== ID);
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
				expect((await db.row(sibling))?.content).toContain("A's entry from the pause");
				// X's next load holds B's turns on its branch, and nothing of A's after the pause.
				const reloaded = await SessionManager.open(file, path.dirname(file), await db.open({ claims: false }), {
					suppressBreadcrumb: true,
				});
				const branch = reloaded
					.getBranch()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
					);
				expect(branch).toEqual(["before", "B's first turn", "B's second turn"]);
				await manager.close();
			} finally {
				proxy.stop();
			}
		}, 30_000);

		it("pauses its writes through a 25 s outage past its self-fence, then claims again, writes what it kept and keeps its id", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const proxy = TcpProxy.for(url ?? "");
			try {
				// The real timings: a 30 s expiry, a 10 s heartbeat, a 20 s self-fence.
				const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: undefined });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();
				const before = await db.row(file);

				proxy.freeze();
				await Bun.sleep(21_000);
				manager.appendMessage(userTurn("kept through the outage"));
				await Bun.sleep(4000);
				// Nothing was written during the outage.
				expect(await db.row(file)).toEqual(before);
				proxy.thaw();
				await manager.flush();

				expect({ id: manager.getSessionId(), file: manager.getSessionFile(), notices }).toEqual({
					id: ID,
					file,
					notices: [],
				});
				expect((await db.row(file))?.content).toContain("kept through the outage");
				await manager.close();
			} finally {
				proxy.stop();
			}
		}, 60_000);

		it("fences itself on a frozen network: past its self-fence it sends no write at all", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const proxy = TcpProxy.for(url ?? "");
			try {
				const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: SHORT });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();

				proxy.freeze();
				// Past the self-fence (the expiry less one heartbeat) and inside the expiry.
				await Bun.sleep(SHORT.expiryMs - SHORT.heartbeatMs + 300);
				const queued = proxy.queuedToUpstreamBytes();
				manager.appendMessage(userTurn("held back by the self-fence"));
				await Bun.sleep(400);
				const sent = proxy.queuedToUpstreamBytes() - queued;
				proxy.thaw();
				await manager.flush();

				expect({ sent, id: manager.getSessionId(), notices }).toEqual({ sent: 0, id: ID, notices: [] });
				expect((await db.row(file))?.content).toContain("held back by the self-fence");
				await manager.close();
			} finally {
				proxy.stop();
			}
		}, 30_000);

		it("writes an entry the fence refused in a sibling, and nothing more in the session taken over", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("kept in the session"));
			await manager.flush();
			const before = await db.row(file);
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			const next = await db.open({ lease: STILL });
			const releaseNext = await next.acquireSessionClaim?.(ID, file);
			expect(releaseNext).toBeFunction();

			manager.appendMessage(userTurn("refused by the fence"));
			await until(() => manager.getSessionId() !== ID);
			await manager.flush();

			const sibling = manager.getSessionFile() ?? "";
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
			const moved = (await db.row(sibling))?.content ?? "";
			expect([moved.includes("kept in the session"), moved.includes("refused by the fence")]).toEqual([true, true]);
			// The sibling is a fork: it names the session it left, and nothing points a resume of it here.
			const header = JSON.parse(
				moved.slice(moved.indexOf('{"type":"session"'), moved.indexOf("\n", moved.indexOf('{"type":"session"'))),
			);
			expect({ parentSession: header.parentSession, continuationOf: header.continuationOf }).toEqual({
				parentSession: ID,
				continuationOf: undefined,
			});
			expect(await db.row(file)).toEqual(before);
			await manager.close();
			releaseNext?.();
		});

		it("reads the session again after an acquire when another holder wrote it since the open", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			// Between the open and the acquire, another holder writes a turn and lets go.
			const other = await db.open({ lease: STILL });
			const releaseOther = await other.acquireSessionClaim?.(ID, file);
			expect(releaseOther).toBeFunction();
			const writer = other.openWriter(file);
			await writer.append(
				`${JSON.stringify({ type: "message", id: "o1", parentId: "m1", timestamp: "2026-11-17T00:00:01.000Z", message: userTurn("from the other holder") })}\n`,
			);
			await writer.close();
			releaseOther?.();
			await other.drain();
			await storage.refresh();

			await manager.claimOpenedSession();
			manager.appendMessage(userTurn("after the acquire"));
			await manager.flush();

			const content = (await db.row(file))?.content ?? "";
			const mine = content.split("\n").find(line => line.includes("after the acquire")) ?? "";
			expect({
				kept: content.includes("from the other holder"),
				onTheOthersTurn: JSON.parse(mine || "{}").parentId,
				ids: manager.getSessionId(),
			}).toEqual({ kept: true, onTheOthersTurn: "o1", ids: ID });
			await manager.close();
		});

		it("keeps reporting the session it had while a switch waits for another holder's lease", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "held elsewhere"));
			await storage.drain();
			const holder = await db.open({ lease: SHORT });
			const releaseHolder = await holder.acquireSessionClaim?.(ID, file);
			expect(releaseHolder).toBeFunction();
			const manager = SessionManager.create(db.dir.path(), path.dirname(file), storage);
			const before = manager.getSessionId();
			// A listener, as an extension's heartbeat is, reads the id while the switch waits.
			const seen = new Set<string>();
			const listener = setInterval(() => seen.add(manager.getSessionId()), 20);
			let waited = false;
			const switched = manager.setSessionFile(file, { claim: { waitMs: 1500, onWait: () => (waited = true) } });
			await until(() => waited);
			await Bun.sleep(500);
			const duringWait = [...seen];
			await switched;
			clearInterval(listener);

			expect({ duringWait, after: manager.getSessionId() === ID }).toEqual({ duringWait: [before], after: false });
			releaseHolder?.();
			await manager.close();
		}, 30_000);

		it("claims a new session at its first write, so another store's open of it waits", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const manager = SessionManager.create(db.dir.path(), path.join(db.dir.path(), "sessions"), storage);
			manager.appendMessage(createAssistantMessage("first"));
			await manager.flush();
			const file = manager.getSessionFile() ?? "";
			const other = await db.open({ lease: STILL });

			expect(await other.acquireSessionClaim?.(manager.getSessionId(), file)).toBeNull();
			await manager.close();
		});

		it("keeps its claim through close's last publish, so nothing lands after another holder acquires the session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate: GatedClient | undefined;
			// Close's last publish is a full write, or an append past what storage holds (PostgreSQL's `WITH s AS (INSERT …`).
			const sessionRowWrite = new RegExp(`^(?:WITH s AS \\()?INSERT (IGNORE )?INTO (?:"[^"]+"\\.)?${db.table} \\(`);
			const storage = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, sessionRowWrite);
					return gate.client;
				},
			});
			if (!gate) throw new Error("expected a gated client");
			const manager = SessionManager.create(db.dir.path(), path.join(db.dir.path(), "sessions"), storage);
			// The first publish is deferred and held open; an entry appended meanwhile is owed to close.
			gate.close();
			manager.appendMessage(createAssistantMessage("first"));
			await gate.paused();
			manager.appendMessage(userTurn("late entry"));
			const file = manager.getSessionFile() ?? "";
			const id = manager.getSessionId();
			manager.seal();
			const closing = manager.close();
			gate.open();
			gate.close();
			// Close's last publish has begun and holds its transaction open.
			await gate.paused();
			const other = await db.open({ lease: STILL });
			const acquired = other
				.acquireSessionClaim?.(id, file, { waitMs: 20_000 })
				.then(async release => ({ release, content: (await db.row(file))?.content ?? "" }));
			await Bun.sleep(500);
			gate.open();
			await closing;
			const taken = await acquired;
			const after = (await db.row(file))?.content ?? "";

			expect({
				acquired: typeof taken?.release,
				lateAtAcquire: taken?.content.includes("late entry"),
				changedAfterAcquire: after !== taken?.content,
			}).toEqual({ acquired: "function", lateAtAcquire: true, changedAfterAcquire: false });
			taken?.release?.();
		}, 60_000);

		it("refuses to rename a session another store holds, and creates no sibling", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const holder = await db.open({ lease: STILL });
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const before = await db.row(file);
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(await db.open({ lease: STILL }));
			let renamed: string | null;
			try {
				renamed = await SessionManager.renameSessionTitle(file, "renamed elsewhere");
			} finally {
				setDefaultSessionStorage(previous);
			}

			expect({ renamed, paths: await db.paths(), unchanged: Bun.deepEquals(await db.row(file), before) }).toEqual({
				renamed: null,
				paths: [file],
				unchanged: true,
			});
			release?.();
		});

		it("refuses to delete a session another store holds, and keeps its rows", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const holder = await db.open({ lease: STILL });
			await holder.writeText(file, transcript(ID, "before"));
			await holder.drain();
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const before = await db.row(file);
			const other = SessionManager.create(db.dir.path(), path.dirname(file), await db.open({ lease: STILL }));

			const refused = await other.dropSession(file).then(
				() => undefined,
				(err: unknown) => err,
			);

			expect({
				refused: refused instanceof Error && refused.message,
				paths: await db.paths(),
				unchanged: Bun.deepEquals(await db.row(file), before),
			}).toEqual({
				refused: `Cannot delete session "${file}": another live omp process writes it. Nothing was deleted.`,
				paths: [file],
				unchanged: true,
			});
			release?.();
		});
	});
}
