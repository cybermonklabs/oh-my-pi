/**
 * `SessionManager` on a SQL store that claims sessions: it claims a session
 * when it opens it, keeps writing through a stall of the database it cannot
 * confirm its claim through, and moves to a sibling at once when another
 * holder took the session over — unless the launcher named the session, which
 * then stops instead of writing a sibling. A session it read from its newest
 * compaction on reads the entries before the cut before such a move, so the
 * sibling holds every entry. The exit record a session writes
 * as it ends is logged as recorded only where the store holds it. SQLite
 * always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	SessionExclusiveStopError,
	SessionManager,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	isPostgresLeaseFenceTimeout,
	isSessionStoreOutage,
	SessionLeaseLostError,
	SessionWriteConflictError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { collectGarbage, countHeapStringsMatching, takeV8HeapSnapshot } from "../helpers/heap-snapshot";
import {
	appendAsOlderBuild,
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	TcpProxy,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";
import { generateSession, KiB, MiB } from "./resume-tail-fixture";

// These tests wait in real time on purpose: a lease expires and a heartbeat
// runs on the database clock and the store's own interval timer, which no
// fake timer reaches. The timings below keep each wait to seconds.

const ID = "01a1f100-0000-7000-8000-000000000001";
/** Short timings: a heartbeat every half second, an expiry in three. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };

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

/** A size-checked full write of a session: the size it stated, and, when the store refused it, the size the store held. */
interface FullWrite {
	expectedSize: number | null | undefined;
	refusedAt?: number | null;
}

/** Every size-checked full write, synchronous or atomic, that `storage` takes of `file` from now on, in order. */
function recordFullWrites(storage: SqlSessionStorage, file: string): FullWrite[] {
	const writes: FullWrite[] = [];
	const atomic = storage.writeLinesAtomic.bind(storage);
	const sync = storage.writeLinesSync.bind(storage);
	storage.writeLinesAtomic = async (target, lines, options) => {
		if (target !== file) return atomic(target, lines, options);
		const write: FullWrite = { expectedSize: options?.expectedSize };
		writes.push(write);
		try {
			await atomic(target, lines, options);
		} catch (err) {
			if (err instanceof SessionWriteConflictError && err.path === file) write.refusedAt = err.actualSize;
			throw err;
		}
	};
	storage.writeLinesSync = (target, lines, options) => {
		if (target !== file) return sync(target, lines, options);
		const write: FullWrite = { expectedSize: options?.expectedSize };
		writes.push(write);
		try {
			sync(target, lines, options);
		} catch (err) {
			if (err instanceof SessionWriteConflictError && err.path === file) write.refusedAt = err.actualSize;
			throw err;
		}
	};
	return writes;
}

/**
 * The writes that follow a refused one without stating the size the store
 * held when it refused: the refused size again, or any size not read back.
 * Empty when every write after a refusal stated what the store held, and
 * when nothing was refused or nothing followed a refusal.
 */
function retriesOfAStaleSize(writes: readonly FullWrite[]): FullWrite[] {
	return writes.filter((write, index) => {
		const before = writes[index - 1];
		return before?.refusedAt !== undefined && write.expectedSize !== before.refusedAt;
	});
}

/**
 * A session a resume reads from its newest compaction's cut on: about 1.25 MiB with that compaction 300 KiB before
 * its end, generated through `SessionManager` on file storage under `db`'s directory, then stored in `db` as a long
 * session is, its first two lines whole and the rest in appends of about 64 KiB, by a store that claims nothing.
 * Returns where it is stored.
 */
async function storeCompactedSession(db: LeaseDb): Promise<string> {
	const generated = await generateSession(db.dir.join("generated"), 1.25 * MiB, { lastBefore: 300 * KiB });
	const file = path.join(db.dir.path(), "sessions", "-project-", path.basename(generated.file));
	const lines = (await Bun.file(generated.file).text()).split("\n");
	const seeder = await db.open({ claims: false });
	await seeder.writeText(file, `${lines.splice(0, 2).join("\n")}\n`);
	const writer = seeder.openWriter(file);
	let batch = "";
	for (const line of lines) {
		if (!line) continue;
		batch += `${line}\n`;
		if (batch.length < 64 * KiB) continue;
		await writer.append(batch);
		batch = "";
	}
	if (batch) await writer.append(batch);
	await writer.close();
	await seeder.drain();
	return file;
}

/** The session at `file` in `db` as a read of it whole gives it: its id, the session its header names, its entries' ids. */
async function readWhole(db: LeaseDb, file: string): Promise<{ id: string; parentSession?: string; ids: string[] }> {
	const storage = await db.open({ claims: false });
	Object.defineProperty(storage, "readChunks", { value: undefined });
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	try {
		return {
			id: manager.getSessionId(),
			parentSession: manager.getHeader()?.parentSession,
			ids: manager.getEntries().map(entry => entry.id),
		};
	} finally {
		await manager.close();
	}
}

/**
 * `client`, whose statements, its transactions' and a SQLite store's (which
 * runs its own BEGIN on the client), wait right before the first one `pause`
 * matches once the gate is closed, until the test opens it.
 */
function holdBefore(client: SqlSessionStorageClient, pause: RegExp): GatedClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const held = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (gate && pause.test(query)) {
				const waiting = gate;
				gate = undefined;
				reached.resolve();
				await waiting.promise;
			}
			return executor.unsafe(query, values);
		},
	});
	let open: (() => void) | undefined;
	return {
		client: {
			options: client.options,
			unsafe: held(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(held(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, held),
		},
		close() {
			gate = Promise.withResolvers<void>();
			open = gate.resolve;
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			open?.();
			open = undefined;
		},
	};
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

		it("releases the claim and the writer slot a switch took when the session's file is emptied between the header read and the load", async () => {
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
			// The writer slot: another writer of this store takes the old id at the copy only once the switch gave it back.
			const writer = await storage.acquireSessionClaim?.(ID, copy, { writer: true, waitMs: 0 });
			const writerSlotFree = typeof writer === "function";
			writer?.();
			await storage.drain();
			await using other = await LeaseProcess.start(
				{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
				db.dir.join("other"),
			);
			// The first store still lives: a claim it leaked would refuse this one for the life of the process.
			const claimed = await other.run({ op: "claim", sessionId: ID, path: copy });
			expect({ newSession, writerSlotFree, otherProcessHolds: claimed.held }).toEqual({
				newSession: true,
				writerSlotFree: true,
				otherProcessHolds: true,
			});
		}, 30_000);

		// If this regresses, a session whose stored size moved under it states the refused size again on every later
		// full write, each refused the same way, and none of its writes lands while the process lives. The row where
		// nothing changed the file is the control: the same check passes when no write is refused.
		for (const olderBuildAppended of [true, false]) {
			it(`states the size the store holds, never a refused one, on each rewrite a caller asks for (${olderBuildAppended ? "after an older build appended" : "on a file nobody else wrote"})`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const { manager, notices } = await resume(storage, file);
				manager.appendMessage(userTurn("mine before the change"));
				await manager.flush();
				if (olderBuildAppended) await appendAsOlderBuild(db, file, "older1", "the older build's turn");
				const writes = recordFullWrites(storage, file);

				// Two rewrites, as the close of a retry saga asked for one after each automatic retry.
				const outcomes: string[] = [];
				for (let attempt = 0; attempt < 2; attempt++) {
					outcomes.push(
						await manager.rewriteEntries().then(
							() => "stored",
							(err: unknown) => String(err),
						),
					);
				}

				const stored = await db.row(file);
				expect({
					outcomes,
					refused: writes.filter(write => write.refusedAt !== undefined).length,
					retriesOfAStaleSize: retriesOfAStaleSize(writes),
					notices,
					id: manager.getSessionId(),
					kept: ["mine before the change", "the older build's turn"].map(text => stored?.content.includes(text)),
					expectsWhatIsStored: manager.captureState().expectedDiskSize === stored?.byteLen,
				}).toEqual({
					outcomes: ["stored", "stored"],
					refused: olderBuildAppended ? 1 : 0,
					retriesOfAStaleSize: [],
					notices: [],
					id: ID,
					kept: [true, olderBuildAppended],
					expectsWhatIsStored: true,
				});
				await manager.close();
			});
		}

		// If this regresses, after a session listing reloads the store's index every entry is refused against the size
		// this manager expects, which nothing reads again, and none reaches storage while the process lives.
		it("keeps saving its entries after a session listing reloads the size an older build left", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the change"));
			await manager.flush();
			await appendAsOlderBuild(db, file, "older1", "the older build's turn");
			// What every session listing does before it lists.
			await storage.refresh();
			const writes = recordFullWrites(storage, file);

			const outcomes: string[] = [];
			for (const text of ["mine after the change", "and my next turn"]) {
				manager.appendMessage(userTurn(text));
				outcomes.push(
					await manager.flush().then(
						() => "stored",
						(err: unknown) => String(err),
					),
				);
			}

			const stored = await db.row(file);
			expect({
				outcomes,
				refused: writes.filter(write => write.refusedAt !== undefined).length,
				retriesOfAStaleSize: retriesOfAStaleSize(writes),
				notices,
				kept: ["mine before the change", "the older build's turn", "mine after the change", "and my next turn"].map(
					text => stored?.content.includes(text),
				),
				expectsWhatIsStored: manager.captureState().expectedDiskSize === stored?.byteLen,
			}).toEqual({
				outcomes: ["stored", "stored"],
				refused: 1,
				retriesOfAStaleSize: [],
				notices: [],
				kept: [true, true, true, true],
				expectsWhatIsStored: true,
			});
			await manager.close();
		});

		// If this regresses, an entry recorded while the session's own full rewrite is publishing is checked against
		// the body that rewrite already put in the store's index: it is refused, "Session persistence failed" is
		// reported for a write nothing else changed, and the rewrite is superseded, so the entry waits for a later write.
		it("appends an entry recorded during its own full rewrite once that rewrite lands, reporting no failure", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate!: GatedClient;
			const storage = await db.open({
				lease: STILL,
				// The size check that opens the swap of a full write, once its body is staged: the rewrite is publishing.
				wrap: client => (gate = holdBefore(client, /^SELECT byte_len FROM/)).client,
			});
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the rewrite"));
			await manager.flush();
			const failures: string[] = [];
			manager.onPersistenceError(error => failures.push(error.message));
			const turn = manager.getEntries().findLast(entry => entry.type === "message");
			if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the user turn");
			turn.message.content = "pruned before the rewrite";
			const writes = recordFullWrites(storage, file);

			gate.close();
			const rewrite = manager.rewriteEntries().then(
				() => "stored",
				(err: unknown) => String(err),
			);
			await gate.paused();
			manager.appendMessage(userTurn("recorded during the rewrite"));
			gate.open();
			const outcome = await rewrite;
			// What the store holds once its own queued writes land, before any later write of the session.
			await storage.confirmWrites(file);
			const withTheRewrite = (await db.row(file))?.content ?? "";
			await manager.flush();
			const stored = await db.row(file);

			expect({
				outcome,
				failures,
				notices,
				writes,
				landedWithTheRewrite: ["pruned before the rewrite", "recorded during the rewrite"].map(text =>
					withTheRewrite.includes(text),
				),
				copies: stored?.content.split("recorded during the rewrite").length,
				expectsWhatIsStored: manager.captureState().expectedDiskSize === stored?.byteLen,
			}).toEqual({
				outcome: "stored",
				failures: [],
				notices: [],
				writes: [{ expectedSize: writes[0]?.expectedSize }],
				landedWithTheRewrite: [true, true],
				// One copy: the text splits the transcript in two.
				copies: 2,
				expectsWhatIsStored: true,
			});
			await manager.close();
		});

		/**
		 * `storage`, whose in-place write of `file`'s title slot fails once: after the writes queued for the file
		 * settle, as the store's own title write waits for them, and after `before` runs.
		 */
		function failTitleSlotOnce(
			storage: SqlSessionStorage,
			file: string,
			before: () => void | Promise<void> = () => undefined,
		): void {
			const update = storage.updateSessionTitle.bind(storage);
			let failed = false;
			storage.updateSessionTitle = async (target, title) => {
				if (target !== file || failed) return update(target, title);
				failed = true;
				await storage.confirmWrites(file).catch(() => undefined);
				await before();
				throw new Error("the title slot write failed");
			};
		}

		// If this regresses, a rename whose title-slot write falls back to a full rewrite settles before the recovery of
		// a refused write publishes: it reports the rename as done although that recovery fails, or, when the fallback
		// states a size while a recovery reads the stored one, the session moves to a sibling as replaced.
		for (const { name, olderBuildAppends, recoveryPublishes, settled } of [
			{
				name: "the store refuses the fallback, and the recovery it hands the refusal to publishes",
				olderBuildAppends: "after the rename's entry",
				recoveryPublishes: true,
				settled: { renamed: true, refusals: [true, false] },
			},
			{
				name: "the store refuses the fallback, and the recovery it hands the refusal to fails",
				olderBuildAppends: "after the rename's entry",
				recoveryPublishes: false,
				settled: { rejected: "Error: the recovery's publish failed", refusals: [true, false] },
			},
			{
				// The store refuses the rename's own entry, so a recovery runs when the slot write fails.
				name: "a recovery reads the stored size when the slot write fails",
				olderBuildAppends: "before the rename",
				recoveryPublishes: true,
				settled: { renamed: true, refusals: [false, false] },
			},
		]) {
			it(`settles a rename whose title-slot write falls back to a full rewrite with the recovery (${name})`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				await storage.drain();
				const { manager, notices } = await resume(storage, file);
				manager.appendMessage(userTurn("mine before the change"));
				// The first name gives the file its title slot, so the rename below writes that slot in place.
				await manager.setSessionName("the first name", "user");
				await manager.flush();
				if (olderBuildAppends === "before the rename") {
					await appendAsOlderBuild(db, file, "older1", "the older build's turn");
					failTitleSlotOnce(storage, file);
				} else {
					failTitleSlotOnce(storage, file, () => appendAsOlderBuild(db, file, "older1", "the older build's turn"));
				}
				const writes = recordFullWrites(storage, file);
				if (!recoveryPublishes) {
					const atomic = storage.writeLinesAtomic.bind(storage);
					storage.writeLinesAtomic = async (target, lines, options) => {
						// The first full write is the refused fallback; the second is the recovery's publish.
						if (target === file && writes.length === 1) {
							writes.push({ expectedSize: options?.expectedSize });
							throw new Error("the recovery's publish failed");
						}
						return atomic(target, lines, options);
					};
				}

				// The full writes of the session, each refused or not, at the moment the rename settles.
				const outcome = await manager.setSessionName("the second name", "user").then(
					renamed => ({ renamed, refusals: writes.map(write => write.refusedAt !== undefined) }),
					(err: unknown) => ({
						rejected: String(err),
						refusals: writes.map(write => write.refusedAt !== undefined),
					}),
				);
				await storage.confirmWrites(file);
				const stored = (await db.row(file))?.content ?? "";

				expect({
					outcome,
					notices,
					kept: recoveryPublishes
						? ["the second name", "the older build's turn"].map(text => stored.includes(text))
						: undefined,
				}).toEqual({
					outcome: settled,
					notices: [],
					kept: recoveryPublishes ? [true, true] : undefined,
				});
				await manager.close().catch(() => undefined);
			});
		}

		// If this regresses, an entry recorded while a rename's fallback full rewrite publishes is not appended once that
		// rewrite lands: it waits for the session's next append, flush or close, and a crash before then loses it.
		it("appends an entry recorded during a rename's fallback full rewrite once that rewrite lands", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let gate!: GatedClient;
			const storage = await db.open({
				lease: STILL,
				// The size check that opens the swap of a full write, once its body is staged: the rewrite is publishing.
				wrap: client => (gate = holdBefore(client, /^SELECT byte_len FROM/)).client,
			});
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("mine before the rename"));
			await manager.setSessionName("the first name", "user");
			await manager.flush();
			const failures: string[] = [];
			manager.onPersistenceError(error => failures.push(error.message));
			// Closed once the rename's own entry has landed, so the fallback rewrite is the write it holds.
			const closed = Promise.withResolvers<void>();
			failTitleSlotOnce(storage, file, () => {
				gate.close();
				closed.resolve();
			});
			const writes = recordFullWrites(storage, file);

			const rename = manager.setSessionName("the second name", "user").then(
				renamed => ({ renamed }),
				(err: unknown) => ({ rejected: String(err) }),
			);
			await closed.promise;
			await gate.paused();
			manager.appendMessage(userTurn("recorded during the rename"));
			gate.open();
			const outcome = await rename;
			// What the store holds once its own queued writes land, before any later write of the session.
			await storage.confirmWrites(file);
			const withTheRename = (await db.row(file))?.content ?? "";

			expect({
				outcome,
				failures,
				notices,
				writes: writes.length,
				landedWithTheRename: ["the second name", "recorded during the rename"].map(text =>
					withTheRename.includes(text),
				),
			}).toEqual({
				outcome: { renamed: true },
				failures: [],
				notices: [],
				writes: 1,
				landedWithTheRename: [true, true],
			});
			await manager.close();
		});

		it("moves a second manager of this process off a journal another manager here writes, as file storage does", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open();
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const first = await resume(storage, file);
			const second = await resume(storage, file);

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
			const content = (await db.row(file))?.content ?? "";
			expect([content.includes("from the first"), content.includes("from the second")]).toEqual([true, false]);
			expect((await db.row(moved))?.content).toContain("from the second");
			await first.manager.close();
			await second.manager.close();
		});

		// If this regresses, a second manager that read the session from its newest compaction on moves to a sibling at
		// its refused claim before it reads the entries before the cut: its first write then meets the history fence, and
		// flush rejects with its entry in no row.
		it("moves a second manager that read the session from its newest compaction on once it read the older entries", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = await storeCompactedSession(db);
			const first = await resume(storage, file);
			first.manager.appendMessage(userTurn("from the first"));
			await first.manager.flush();
			const before = await db.row(file);
			const atOpen = await readWhole(db, file);
			const second = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			expect(second.isHistoryLoaded()).toBe(false);
			const moves: Array<{ notice: SessionPersistenceNotice; loaded: boolean }> = [];
			second.onPersistenceNotice(notice => moves.push({ notice, loaded: second.isHistoryLoaded() }));

			await second.claimOpenedSession();
			const sibling = second.getSessionFile() ?? "";
			expect(moves).toEqual([{ notice: { reason: "open-elsewhere", from: file, to: sibling }, loaded: true }]);
			const appended = second.appendMessage(userTurn("from the second"));
			await second.flush();

			expect(await readWhole(db, sibling)).toEqual({
				id: second.getSessionId(),
				parentSession: atOpen.id,
				ids: [...atOpen.ids, appended],
			});
			expect(await db.row(file)).toEqual(before);
			await first.manager.close();
			await second.close();
		}, 60_000);

		// If this regresses, every subagent session closed while its parent stays open leaves its path in the store's
		// lease records until the parent closes (a process that runs thousands of subagents under one parent grows with
		// them), and a move of a closed subagent's path covers the destination with the parent's claim again, so a write
		// there is refused with the parent's lease while a still held path's move keeps being covered.
		// Limit: a path that moves while its session is still open stays in the parent's claim after that session
		// closes, until the parent's claim ends. This case does not show that path leave the claim.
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

		// If this regresses, a write to a file moved as its claim's last release settles is refused as held elsewhere,
		// and the claim keeps the moved path until that release ends.
		it("moves a released path out of its claim while the claim's last release settles: a write there lands, and another process claims it once the release ends", async () => {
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
			let movedPathsHeld: number | undefined;
			try {
				release();
				await until(() => settling, 10_000);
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
				pause.mockRestore();
				settled.resolve();
				await storage.drain();
			}
			const otherHoldsMoved = (await other.run({ op: "claim", sessionId: ID, path: moved() })).held;

			expect({ otherHoldsWhileSettling, writes, movedPathsHeld, otherHoldsMoved }).toEqual({
				otherHoldsWhileSettling: false,
				writes: adapter === "sqlite" ? undefined : { moved: "stored", artifact: "lease lost" },
				movedPathsHeld: 0,
				otherHoldsMoved: true,
			});
		}, 60_000);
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

		// If this regresses, a session read from its newest compaction on that another holder took over moves to a
		// sibling before it reads the entries before the cut: the sibling's whole body meets the history fence, and the
		// entry the fence refused is in no row.
		it("writes an entry the fence refused in a sibling that holds every entry, once it read the older entries", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = await storeCompactedSession(db);
			const atOpen = await readWhole(db, file);
			const { manager } = await resume(storage, file);
			const moves: Array<{ notice: SessionPersistenceNotice; loaded: boolean }> = [];
			manager.onPersistenceNotice(notice => moves.push({ notice, loaded: manager.isHistoryLoaded() }));
			const kept = manager.appendMessage(userTurn("kept in the session"));
			await manager.flush();
			// The append of a session nobody else holds reads nothing before the cut.
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = await db.row(file);
			await db.ageLease(atOpen.id, STILL.expiryMs + 60_000);
			const releaseNext = await (await db.open({ lease: STILL })).acquireSessionClaim?.(atOpen.id, file);
			expect(releaseNext).toBeFunction();

			const refused = manager.appendMessage(userTurn("refused by the fence"));
			await until(() => manager.getSessionId() !== atOpen.id);
			await manager.flush();

			const sibling = manager.getSessionFile() ?? "";
			expect(moves).toEqual([{ notice: { reason: "open-elsewhere", from: file, to: sibling }, loaded: true }]);
			expect(await readWhole(db, sibling)).toEqual({
				id: manager.getSessionId(),
				parentSession: atOpen.id,
				ids: [...atOpen.ids, kept, refused],
			});
			expect(await db.row(file)).toEqual(before);
			await manager.close();
			releaseNext?.();
		}, 60_000);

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
			// Close's last publish is a full write, or an append past what storage holds (PostgreSQL's one statement,
			// `WITH size AS MATERIALIZED (SELECT byte_len FROM …`, which grows the row inside it).
			const sessionRowWrite = new RegExp(
				`^(?:INSERT (IGNORE )?INTO (?:"[^"]+"\\.)?${db.table} \\(|WITH size AS MATERIALIZED \\(SELECT byte_len FROM (?:"[^"]+"\\.)?${db.table} )`,
			);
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

const postgresLeaseUrl = ROW_LEASE_BACKENDS.find(({ adapter }) => adapter === "postgres")?.url;

describe.skipIf(!postgresLeaseUrl)("PostgreSQL lease fence", () => {
	it("persists an idle append after the lease row unlocks", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const file = sessionFile(db);
		const pending = "append waiting on the locked lease row";
		const storage = await db.open({ lease: STILL });
		await storage.writeText(file, transcript(ID, "original user turn"));
		await storage.drain();
		const { manager, notices } = await resume(storage, file);
		let timedOut = false;
		const unsubscribe = manager.onPersistenceError(error => {
			if (isPostgresLeaseFenceTimeout(error)) timedOut = true;
		});
		try {
			manager.appendMessage(userTurn("turn saved before the lease check"));
			await manager.flush();
			const before = await db.row(file);
			const leases = await db.leases(ID);
			expect(before?.content).toContain("original user turn");
			expect(leases).toHaveLength(1);
			const unlock = await db.lockLeaseRow(ID);
			try {
				manager.appendMessage(userTurn(pending));
				await until(() => timedOut, 8_000, { what: "the fenced append to time out" });
				expect(await db.row(file)).toEqual(before);
			} finally {
				await unlock();
			}
			await until(async () => (await db.row(file))?.content.includes(pending) ?? false, 8_000, {
				what: "the pending append to reach PostgreSQL without another write",
			});
			expect((await db.row(file))?.content.split(pending)).toHaveLength(2);
			expect(manager.getSessionId()).toBe(ID);
			expect(await db.paths()).toEqual([file]);
			expect((await db.leases(ID)).map(row => row.holder)).toEqual(leases.map(row => row.holder));
			expect(notices).toEqual([]);
		} finally {
			unsubscribe();
			await manager.close().catch(() => undefined);
		}
	}, 25_000);

	it("stops idle lease retries after three attempts and retains the append for an ordinary write", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const file = sessionFile(db);
		const pending = "pending after the idle retry budget";
		const next = "ordinary append after the idle retry budget";
		let timeouts = 0;
		const storage = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: client.unsafe.bind(client),
				transaction: client.transaction.bind(client),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query, values) {
						try {
							return await connection.unsafe(query, values);
						} catch (error) {
							if (
								query.includes(db.leaseTable) &&
								query.includes("FOR SHARE") &&
								query.includes(ID) &&
								error instanceof Error &&
								"errno" in error &&
								error.errno === "55P03"
							) {
								timeouts++;
							}
							throw error;
						}
					},
				})),
			}),
		});
		await storage.writeText(file, transcript(ID, "original user turn"));
		await storage.drain();
		const { manager } = await resume(storage, file);
		try {
			manager.appendMessage(userTurn("turn saved before the lease check"));
			await manager.flush();
			const before = await db.row(file);
			const unlock = await db.lockLeaseRow(ID);
			try {
				manager.appendMessage(userTurn(pending));
				await until(() => timeouts >= 4, 20_000, { what: "the initial refusal and three idle retries" });
				// PostgreSQL's real lock timeout and the retry timer must elapse together.
				// Observe long enough for a fourth retry to fail even with another doubling.
				await Bun.sleep(11_000);
				expect(timeouts).toBe(4);
				expect(await db.row(file)).toEqual(before);
			} finally {
				await unlock();
			}
			manager.appendMessage(userTurn(next));
			await manager.flush();
			const stored = (await db.row(file))?.content ?? "";
			expect(stored.split(pending)).toHaveLength(2);
			expect(stored.split(next)).toHaveLength(2);
			expect(stored.indexOf(pending)).toBeLessThan(stored.indexOf(next));
			expect(await db.paths()).toEqual([file]);
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 38_000);

	for (const olderClientEdits of [false, true]) {
		const outcome = olderClientEdits
			? "preserves another writer's same-length edit"
			: "saves the edit and releases the lease";
		it(`on repeated close after a lease timeout, ${outcome}`, async () => {
			await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
			const file = sessionFile(db);
			const original = "original user turn";
			const pending = "whole-transcript edit waiting for close";
			const storage = await db.open({ lease: STILL });
			await storage.writeText(file, transcript(ID, original));
			await storage.drain();
			const { manager } = await resume(storage, file);
			try {
				manager.appendMessage(userTurn("confirmed before the lease row was locked"));
				await manager.flush();
				const before = await db.row(file);
				if (!before) throw new Error("Expected the stored transcript");
				const turn = manager.getEntries().find(entry => entry.id === "m1");
				if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the original turn");
				turn.message.content = pending;
				const unlock = await db.lockLeaseRow(ID);
				try {
					const refusal = await manager.rewriteEntries().catch((error: unknown) => error);
					expect(isPostgresLeaseFenceTimeout(refusal)).toBe(true);
					manager.seal();
					await expect(manager.close()).rejects.toThrow();
					expect(manager.holdsTranscript()).toBe(true);
					expect(await db.row(file)).toEqual(before);
				} finally {
					await unlock();
				}

				if (olderClientEdits) {
					const older = await db.open({ claims: false });
					const external = "external user turn";
					await older.writeText(file, before.content.replace(original, external));
					await older.drain();
					const changed = await db.row(file);
					expect(changed?.content).toContain(external);
					expect(changed?.byteLen).toBe(before.byteLen);
					const error = await manager.close().catch((error: unknown) => error);
					expect({
						rejected: error instanceof Error,
						preserved: Bun.deepEquals(await db.row(file), changed),
					}).toEqual({
						rejected: true,
						preserved: true,
					});
					expect(await db.leases(ID)).toEqual([]);
				} else {
					await manager.close();
					expect((await db.row(file))?.content.split(pending)).toHaveLength(2);
					const leases = await db.leases(ID);
					await using next = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
						db.dir.join("repeated-close-next-holder"),
					);
					const claim = await next.run({ op: "claim", sessionId: ID, path: file });
					expect({ held: manager.holdsTranscript(), leases: leases.length, claimed: claim.held }).toEqual({
						held: false,
						leases: 0,
						claimed: true,
					});
				}
			} finally {
				manager.releaseRetainedEntries();
				await manager.close().catch(() => undefined);
			}
		}, 30_000);
	}

	const writeCases = [
		{ write: "optimized append", trigger: "flush", recovery: "" },
		{ write: "whole rewrite", trigger: "peer write", recovery: " and recovers when another session saves" },
		{ write: "whole rewrite", trigger: "next append", recovery: " and recovers on its next ordinary append" },
		{ write: "whole rewrite", trigger: "close", recovery: " and saves the edit on close after unlock" },
		{
			write: "whole rewrite",
			trigger: "disconnected retry",
			recovery: " and saves the edit on close after the idle retry disconnects",
		},
		{
			write: "whole rewrite",
			trigger: "refused close",
			recovery: " and reports the unsaved edit if close is still blocked",
		},
	] as const;
	for (const missingHolder of [true, false]) {
		for (const { write, trigger, recovery } of writeCases) {
			if (missingHolder && trigger !== "flush" && trigger !== "peer write") continue;
			const scenario = missingHolder ? "forks on a missing holder" : "keeps the session through a lock timeout";
			it(`${write} ${scenario}${missingHolder ? "" : recovery}`, async () => {
				await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
				const file = sessionFile(db);
				const original = "original user turn";
				const pending = "change waiting on the lease fence";
				const kept = "turn saved before the lease check";
				const fences: Array<{ form: "opening" | "standalone"; error: unknown }> = [];
				let holder: string | undefined;
				const disconnectRetry = Promise.withResolvers<void>();
				let disconnectOnFence = false;
				const storage = await db.open({
					lease: STILL,
					// Observe the server's answer before storage can translate it into a lease loss.
					wrap: client => ({
						options: client.options,
						unsafe: client.unsafe.bind(client),
						transaction: client.transaction.bind(client),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, connection => ({
							async unsafe(query, values) {
								const checksHolder =
									holder !== undefined &&
									query.includes("SELECT holder FROM ") &&
									query.includes(db.leaseTable) &&
									query.includes("FOR SHARE") &&
									(values?.includes(ID) || query.includes(`'${ID}'`)) &&
									(values?.includes(holder) || query.includes(`'${holder}'`));
								const form = query.startsWith("BEGIN ") ? "opening" : "standalone";
								try {
									if (checksHolder && disconnectOnFence) {
										disconnectOnFence = false;
										await disconnectRetry.promise;
										await connection.unsafe("SELECT pg_terminate_backend(pg_backend_pid())");
										throw new Error("Expected PostgreSQL to disconnect the retry");
									}
									const result = await connection.unsafe(query, values);
									if (checksHolder) fences.push({ form, error: undefined });
									return result;
								} catch (error) {
									if (checksHolder) fences.push({ form, error });
									throw error;
								}
							},
						})),
					}),
				});
				await storage.writeText(file, transcript(ID, original));
				await storage.drain();
				const { manager, notices } = await resume(storage, file);
				try {
					manager.appendMessage(userTurn(kept));
					await manager.flush();
					const before = await db.row(file);
					const [lease] = await db.leases(ID);
					if (!before || !lease) throw new Error("Expected the original transcript and its lease row");
					holder = lease.holder;
					const form = write === "optimized append" ? "opening" : "standalone";
					const persist =
						write === "optimized append" ? manager.flush.bind(manager) : manager.rewriteEntries.bind(manager);

					if (missingHolder) {
						await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1 AND holder = @2`, [ID, holder]);
						expect(await db.leases(ID)).toEqual([]);
					}
					const unlock = missingHolder ? undefined : await db.lockLeaseRow(ID);
					try {
						if (write === "optimized append") {
							manager.appendMessage(userTurn(pending));
						} else {
							const turn = manager.getEntries().find(entry => entry.id === "m1");
							if (turn?.type !== "message" || turn.message.role !== "user") {
								throw new Error("Expected the original user turn");
							}
							turn.message.content = pending;
						}

						// A fork can let flush succeed even when the original write was refused.
						let settled = false;
						const finish = () => {
							settled = true;
						};
						void persist().then(finish, finish);
						await until(() => settled, 12_000, { what: "the manager's fenced write to settle" });
						expect(fences[0]).toEqual({
							form,
							error: missingHolder ? undefined : expect.objectContaining({ errno: "55P03" }),
						});
						expect(await db.row(file)).toEqual(before);

						if (missingHolder) {
							const sibling = manager.getSessionFile() ?? "";
							expect(manager.getSessionId()).not.toBe(ID);
							expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
							await manager.flush();
							expect(await db.paths()).toEqual([file, sibling].sort());
							expect((await db.row(sibling))?.content.split(pending)).toHaveLength(2);
							expect(await db.row(file)).toEqual(before);
							return;
						}

						expect((await db.leases(ID)).map(row => row.holder)).toEqual([holder]);
						expect({
							id: manager.getSessionId(),
							file: manager.getSessionFile(),
							notices,
							paths: await db.paths(),
						}).toEqual({ id: ID, file, notices: [], paths: [file] });
						if (trigger === "refused close") {
							manager.seal();
							await expect(manager.close()).rejects.toThrow();
							expect(await db.row(file)).toEqual(before);
							return;
						}
					} finally {
						await unlock?.();
					}

					fences.length = 0;
					const expectedPaths = [file];
					const nextTurn = "ordinary turn after the refused rewrite";
					let atomicPaths: string[] = [];
					if (trigger === "flush") {
						await manager.flush();
					} else if (trigger === "close") {
						manager.seal();
						await manager.close();
					} else if (trigger === "disconnected retry") {
						disconnectOnFence = true;
						await until(() => !disconnectOnFence, 6_000, { what: "the idle rewrite to reach the lease fence" });
						manager.seal();
						const closing = manager.close();
						disconnectRetry.resolve();
						await closing;
						const retryError = fences.shift()?.error;
						expect(isSessionStoreOutage(retryError)).toBe(true);
						expect(isPostgresLeaseFenceTimeout(retryError)).toBe(false);
					} else if (trigger === "next append") {
						const atomic = spyOn(storage, "writeLinesAtomic");
						try {
							manager.appendMessage(userTurn(nextTurn));
							await manager.flush();
							atomicPaths = atomic.mock.calls.map(([target]) => target);
						} finally {
							atomic.mockRestore();
						}
					} else {
						const other = SessionManager.create(db.dir.path(), path.dirname(file), storage, {
							suppressBreadcrumb: true,
						});
						const otherTurn = "another session's saved turn";
						try {
							other.appendMessage(createAssistantMessage(otherTurn));
							await other.flush();
						} finally {
							// The other manager's close waits for the queued sends on this store to settle.
							await other.close();
						}
						const otherFile = other.getSessionFile();
						if (!otherFile || otherFile === file) throw new Error("Expected another session's own transcript");
						expect((await db.row(otherFile))?.content).toContain(otherTurn);
						expectedPaths.push(otherFile);
					}
					const stored = (await db.row(file))?.content ?? "";
					expect({ copies: stored.split(pending).length - 1, fence: fences[0] }).toEqual({
						copies: 1,
						fence: { form, error: undefined },
					});
					if (trigger === "next append") {
						expect(atomicPaths).toEqual([file]);
						expect(stored.split(nextTurn)).toHaveLength(2);
					}
					expect(stored).toContain(kept);
					expect(stored.includes(original)).toBe(write === "optimized append");
					expect(Bun.JSONL.parse(stored)).toContainEqual(expect.objectContaining({ type: "session", id: ID }));
					expect({
						id: manager.getSessionId(),
						file: manager.getSessionFile(),
						notices,
						paths: await db.paths(),
					}).toEqual({ id: ID, file, notices: [], paths: expectedPaths.sort() });
				} finally {
					disconnectRetry.resolve();
					await manager.close().catch(() => undefined);
				}
			}, 30_000);
		}
	}
});

/** What the exit recorder logs about its record: that it was recorded, or that it failed. */
const EXIT_RECORD_LOGS: Record<string, true> = { "Session exit recorded": true, "Failed to record session exit": true };

/** Spy on the logger and return what it logged of {@link EXIT_RECORD_LOGS}. */
function exitRecordLogs(): () => string[] {
	const spies = [spyOn(logger, "debug"), spyOn(logger, "warn"), spyOn(logger, "error")];
	return () =>
		spies
			.flatMap(spy => spy.mock.calls.map(call => call[0]))
			.filter(message => Object.hasOwn(EXIT_RECORD_LOGS, message));
}

/** An agent session on `manager`: it registers the exit recorder, which a cleanup pass (a signal's) runs. */
function agentSessionOn(manager: SessionManager): AgentSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, convertToLlm }),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the exit record of a session another holder took over (${adapter})`, () => {
		const exclusive = process.env.OMP_SESSION_EXCLUSIVE;

		afterEach(() => {
			if (exclusive === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
			else process.env.OMP_SESSION_EXCLUSIVE = exclusive;
			vi.restoreAllMocks();
		});

		/**
		 * A resumed session with a reply, wrapped in an agent session, whose
		 * lease another store then takes over: the fence refuses its next write.
		 */
		async function takenOver(db: LeaseDb): Promise<{ session: AgentSession; file: string; release?: () => void }> {
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager } = await resume(storage, file);
			// The recorder writes a record only for a session that holds a reply.
			manager.appendMessage(createAssistantMessage("done"));
			const session = agentSessionOn(manager);
			await manager.flush();
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			const release = await (await db.open({ lease: STILL })).acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			return { session, file, release: release ?? undefined };
		}

		it("with OMP_SESSION_EXCLUSIVE=1, logs the record as failed when the fence refused it and the session stopped", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { session, file, release } = await takenOver(db);
			const exits: unknown[] = [];
			// The stop ends the process; here it only records that it would.
			spyOn(process, "exit").mockImplementation(code => {
				exits.push(code);
				return undefined as never;
			});
			const logs = exitRecordLogs();
			process.env.OMP_SESSION_EXCLUSIVE = "1";

			// The pass a signal runs before the process ends: it runs the exit recorder.
			await postmortem.cleanup();
			await until(() => exits.length > 0);

			expect({
				logs: logs(),
				exits,
				inFile: ((await db.row(file))?.content ?? "").includes(SESSION_EXIT_CUSTOM_TYPE),
				paths: await db.paths(),
			}).toEqual({ logs: ["Failed to record session exit"], exits: [1], inFile: false, paths: [file] });
			// After the stop, close rejects with it while storage lacks an entry: here the record whose refused write
			// stopped the session.
			await expect(session.dispose()).rejects.toBeInstanceOf(SessionExclusiveStopError);
			release?.();
		}, 30_000);

		it("without OMP_SESSION_EXCLUSIVE, logs the record as recorded once the sibling the session moved to holds it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { session, file, release } = await takenOver(db);
			const logs = exitRecordLogs();
			delete process.env.OMP_SESSION_EXCLUSIVE;

			await postmortem.cleanup();

			const siblings = (await db.paths()).filter(stored => stored !== file);
			expect({
				logs: logs(),
				siblings: siblings.length,
				inSibling: ((await db.row(siblings[0] ?? ""))?.content ?? "").includes(SESSION_EXIT_CUSTOM_TYPE),
			}).toEqual({ logs: ["Session exit recorded"], siblings: 1, inSibling: true });
			await session.dispose();
			release?.();
		}, 30_000);
	});
}
