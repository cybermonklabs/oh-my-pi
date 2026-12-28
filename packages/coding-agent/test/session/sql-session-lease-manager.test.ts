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
import * as fs from "node:fs";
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
	rejection,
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
const LOCK_WAIT_OPENED = "Session write waits behind a database lock; it is sent again until it lands";
const LOCK_WAIT_ENDED = "Session write's wait behind a database lock ended";
const LOCK_WAIT_ERRNOS: readonly unknown[] = ["55P03", 1205, 3572];
const CLOSE_HOST = path.join(import.meta.dir, "../fixtures/sql-session-lock-wait-close-host.ts");

function errnoOf(error: unknown): unknown {
	return error instanceof Error && "errno" in error ? error.errno : undefined;
}

function holdsLockWait(error: unknown): boolean {
	if (LOCK_WAIT_ERRNOS.includes(errnoOf(error))) return true;
	if (error instanceof AggregateError) return error.errors.some(holdsLockWait);
	return error instanceof Error && error.cause !== undefined && holdsLockWait(error.cause);
}

/** How many backends of this database wait for a lock: the store's fences, while the fixture's locker holds the lease row. */
async function lockWaiters(db: LeaseDb): Promise<number> {
	const rows = await db.sql(
		"SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' " +
			"AND datname = current_database() AND pid <> pg_backend_pid()",
	);
	return Number(rows[0]?.waiting ?? 0);
}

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

/**
 * The lock-wait window of the cases that set one on a still lease (see {@link withWindow}): a lease whose expiry
 * were the window would lapse its claim while the row is locked, and a lapsed claim's writes wait for its heartbeat.
 */
const WINDOW_MS = 3000;

/** `storage` with a lock-wait window of `windowMs` instead of its lease expiry. */
function withWindow(storage: SqlSessionStorage, windowMs = WINDOW_MS): SqlSessionStorage {
	Object.defineProperty(storage, "lockWaitWindowMs", { value: windowMs });
	return storage;
}

/** How many times `part` occurs in `text`. */
function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

/** The fence statements of claimed writes that a {@link watchFences} client sees. */
interface FenceWatch {
	client: SqlSessionStorageClient;
	/** When each fence statement was sent, in order. */
	starts: number[];
	/** The text of each fence statement, in order. */
	queries: string[];
	/** Hold every fence statement from now on before it is sent, until {@link release}. */
	hold(): void;
	/** Resolves once a held fence statement waits. */
	held(): Promise<void>;
	release(): void;
	/** Fail the next `times` fence statements with `error` instead of sending them. */
	failNext(error: Error, times: number): void;
}

/** `client`, watching the fence statement of each claimed write: its `FOR SHARE` read of the session's lease row. */
function watchFences(client: SqlSessionStorageClient): FenceWatch {
	const starts: number[] = [];
	const queries: string[] = [];
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	let failure: { error: Error; left: number } | undefined;
	const watched = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (/ FOR SHARE\b/.test(query)) {
				starts.push(performance.now());
				queries.push(query);
				if (failure) {
					const { error } = failure;
					if (--failure.left === 0) failure = undefined;
					throw error;
				}
				const waiting = gate;
				if (waiting) {
					reached.resolve();
					await waiting.promise;
				}
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: watched(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(watched(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watched),
		},
		starts,
		queries,
		hold() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		held: () => reached.promise,
		release() {
			gate?.resolve();
			gate = undefined;
		},
		failNext(error, times) {
			failure = { error, left: times };
		},
	};
}

/**
 * The session at {@link sessionFile}, resumed and flushed on a still-lease store with a `windowMs` window whose fence
 * statements `fences` watches, its persistence errors collected.
 */
async function windowRig(db: LeaseDb, windowMs = WINDOW_MS) {
	let fences: FenceWatch | undefined;
	const storage = withWindow(
		await db.open({
			lease: STILL,
			wrap: client => {
				fences = watchFences(client);
				return fences.client;
			},
		}),
		windowMs,
	);
	if (!fences) throw new Error("expected a watched client");
	const file = sessionFile(db);
	await storage.writeText(file, transcript(ID, "before"));
	const { manager, notices } = await resume(storage, file);
	await manager.flush();
	const errors: Error[] = [];
	manager.onPersistenceError(error => errors.push(error));
	return { storage, file, manager, notices, errors, fences };
}

/**
 * A new session on a still-lease store with a {@link WINDOW_MS} window whose fence statements `fences` watches,
 * claimed before its first write so that its lease row exists to lock, its notices and persistence errors collected.
 */
async function newSessionRig(db: LeaseDb) {
	let fences: FenceWatch | undefined;
	const storage = withWindow(
		await db.open({
			lease: STILL,
			wrap: client => {
				fences = watchFences(client);
				return fences.client;
			},
		}),
	);
	if (!fences) throw new Error("expected a watched client");
	const manager = SessionManager.create(db.dir.path(), path.join(db.dir.path(), "sessions"), storage);
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.claimOpenedSession();
	const errors: Error[] = [];
	manager.onPersistenceError(error => errors.push(error));
	return { manager, file: manager.getSessionFile() ?? "", id: manager.getSessionId(), notices, errors, fences };
}

/** Each write of `file` that `storage` is asked for from now on, in order: the session whole, or entries appended to it. */
function recordWriteKinds(storage: SqlSessionStorage, file: string): Array<"whole" | "append"> {
	const kinds: Array<"whole" | "append"> = [];
	const atomic = storage.writeLinesAtomic.bind(storage);
	const sync = storage.writeLinesSync.bind(storage);
	const openWriter = storage.openWriter.bind(storage);
	storage.writeLinesAtomic = (target, lines, options) => {
		if (target === file) kinds.push("whole");
		return atomic(target, lines, options);
	};
	storage.writeLinesSync = (target, lines, options) => {
		if (target === file) kinds.push("whole");
		sync(target, lines, options);
	};
	storage.openWriter = (target, options) => {
		const writer = openWriter(target, options);
		if (target !== file) return writer;
		const append = writer.append.bind(writer);
		const appendSync = writer.appendSync?.bind(writer);
		writer.append = line => {
			kinds.push("append");
			return append(line);
		};
		if (appendSync) {
			writer.appendSync = line => {
				kinds.push("append");
				appendSync(line);
			};
		}
		return writer;
	};
	return kinds;
}

/**
 * A {@link windowRig} whose lease row another connection holds locked until `unlock` runs. `edit` edits the stored
 * turn in place, appends an entry once the rewrite that carries the edit waits behind the lock, and returns what that
 * rewrite rejects with. `stored` counts the edited text, the text it replaced and the appended entry in the database.
 */
async function lockedEditRig(db: LeaseDb, windowMs = WINDOW_MS) {
	const rig = await windowRig(db, windowMs);
	const { file, manager } = rig;
	const writes = recordWriteKinds(rig.storage, file);
	const warn = spyOn(logger, "warn");
	const lock = await db.lockLeaseRow(ID);
	let unlocked: Promise<void> | undefined;
	return {
		...rig,
		writes,
		unlock: () => (unlocked ??= lock()),
		opened: () =>
			until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, { pollMs: 5 }),
		async edit(): Promise<unknown> {
			manager.updateEntryBody("m1", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited in place";
			});
			const refused = rejection(manager.rewriteEntries());
			await until(() => writes.length > 0, 10_000, { pollMs: 5 });
			manager.appendMessage(userTurn("appended behind the rewrite"));
			return refused;
		},
		async stored(): Promise<{ edited: number; replaced: number; appended: number }> {
			const content = (await db.row(file))?.content ?? "";
			return {
				edited: occurrences(content, "edited in place"),
				replaced: occurrences(content, '"content":"before"'),
				appended: occurrences(content, "appended behind the rewrite"),
			};
		},
	};
}

/** A path's name for a heap count: its two halves, joined only where a path is made, so no frame of a test holds the whole. */
type PathMarker = readonly [head: string, tag: string];

const randomTag = (): string => Math.random().toString(36).slice(2, 12);

/** Whether `text` holds the path part `marker` names, found without joining its halves: a joined copy would be counted. */
function namesPath(text: string, [head, tag]: PathMarker): boolean {
	for (let at = text.indexOf(tag, head.length); at >= 0; at = text.indexOf(tag, at + 1)) {
		if (text.startsWith(head, at - head.length)) return true;
	}
	return false;
}

/** How many strings of the heap name each of `markers`' paths, after full collections. */
async function pathCounts(markers: readonly PathMarker[]): Promise<number[]> {
	await collectGarbage();
	const heap = takeV8HeapSnapshot();
	return markers.map(marker => countHeapStringsMatching(heap, text => namesPath(text, marker)));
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
					expectsWhatIsStored: manager.getExpectedFile()?.size === stored?.byteLen,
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
				expectsWhatIsStored: manager.getExpectedFile()?.size === stored?.byteLen,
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
				expectsWhatIsStored: manager.getExpectedFile()?.size === stored?.byteLen,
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
				const [closedPathsHeld, movedClosedPathsHeld, movedHeldPaths] = await pathCounts([
					closed,
					movedClosed,
					movedHeld,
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
				[movedPathsHeld] = await pathCounts([movedTo]);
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

		// The row keeps the time of the write that left it beside its size: a whole rewrite by another holder that
		// leaves the size as this process loaded it shows only by that time. Read again, the next write builds on the
		// other holder's turn; not read again, it builds on what the open read, and a rewrite then drops that turn.
		it("reads the session again after an acquire when another holder rewrote it at the same size since the open", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			const theirTurn = `${JSON.stringify({ type: "message", id: "o1", parentId: "m1", timestamp: "2026-11-17T00:00:01.000Z", message: userTurn("from the other holder") })}\n`;
			const rewritten = transcript(ID, "short") + theirTurn;
			const padding = Buffer.byteLength(rewritten) - Buffer.byteLength(transcript(ID, ""));
			await storage.writeText(file, transcript(ID, "b".repeat(padding)));
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const opened = await storage.readStoredStat(file);
			// Between the open and the acquire, another holder rewrites the session whole with its turn, at the same size.
			const other = await db.open({ lease: STILL });
			const releaseOther = await other.acquireSessionClaim?.(ID, file);
			expect(releaseOther).toBeFunction();
			await other.writeText(file, rewritten);
			releaseOther?.();
			await other.drain();
			await storage.refresh();
			const stored = await storage.readStoredStat(file);
			expect({ size: stored.size, timeChanged: stored.mtimeMs !== opened.mtimeMs }).toEqual({
				size: opened.size,
				timeChanged: true,
			});

			await manager.claimOpenedSession();
			manager.appendMessage(userTurn("after the acquire"));
			await manager.flush();
			await manager.rewriteEntries();

			const content = (await db.row(file))?.content ?? "";
			const mine = content.split("\n").find(line => line.includes("after the acquire")) ?? "";
			expect({
				kept: content.includes("from the other holder"),
				onTheOthersTurn: JSON.parse(mine || "{}").parentId,
				ids: manager.getSessionId(),
			}).toEqual({ kept: true, onTheOthersTurn: "o1", ids: ID });
			await manager.close();
		});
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

		it("lands an entry appended behind a 3 s lock of its lease row once the lock goes, with no persistence error, the same id and no notice", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const unlock = await db.lockLeaseRow(ID);
			let unlockedAt = Number.POSITIVE_INFINITY;
			const unlocking = Bun.sleep(3000).then(() => {
				unlockedAt = performance.now();
				return unlock();
			});
			let landedAt = Number.NaN;
			try {
				manager.appendMessage(userTurn("appended behind the lock"));
				const landed = await until(
					async () => ((await db.row(file))?.content ?? "").includes("appended behind the lock"),
					15_000,
				).then(
					() => true,
					() => false,
				);
				if (landed) landedAt = performance.now();
			} finally {
				await unlocking;
			}
			const content = (await db.row(file))?.content ?? "";
			expect({
				errors,
				failure: manager.getPersistenceFailure(),
				landedAfterTheUnlock: landedAt >= unlockedAt,
				stored: content.split("appended behind the lock").length - 1,
				id: manager.getSessionId(),
				notices,
			}).toEqual({ errors: [], failure: undefined, landedAfterTheUnlock: true, stored: 1, id: ID, notices: [] });
			await manager.close();
		}, 30_000);

		it("reports a lock of its lease row held past one lock-wait window once, with the lock wait's error, keeping its id and its entry, and lands it with its next append once the lock goes", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const lease = { expiryMs: 3000, heartbeatMs: 300 };
			const storage = await db.open({ lease });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			const reported = Promise.withResolvers<number>();
			manager.onPersistenceError(error => {
				errors.push(error);
				reported.resolve(performance.now());
			});
			const unlock = await db.lockLeaseRow(ID);
			let reportedAfterMs = Number.NaN;
			try {
				const started = performance.now();
				manager.appendMessage(userTurn("kept through the lock"));
				reportedAfterMs =
					(await Promise.race([reported.promise, Bun.sleep(25_000).then(() => Number.NaN)])) - started;
			} finally {
				await unlock();
			}
			const kept = manager
				.getEntries()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "kept through the lock",
				);
			expect({
				errors: errors.map(error => LOCK_WAIT_ERRNOS.includes(errnoOf(error))),
				failure: LOCK_WAIT_ERRNOS.includes(errnoOf(manager.getPersistenceFailure())),
				afterTheWindow: reportedAfterMs >= lease.expiryMs,
				id: manager.getSessionId(),
				notices,
				kept,
			}).toEqual({ errors: [true], failure: true, afterTheWindow: true, id: ID, notices: [], kept: true });
			manager.appendMessage(userTurn("appended after the lock"));
			await manager.flush();
			const content = (await db.row(file))?.content ?? "";
			expect({
				stored: [content.includes("kept through the lock"), content.includes("appended after the lock")],
				failure: manager.getPersistenceFailure(),
				errors: errors.length,
			}).toEqual({ stored: [true, true], failure: undefined, errors: 1 });
			await manager.close();
		}, 45_000);

		it("resolves a flush during a 3 s lock of its lease row once the entry it waits for lands, with no persistence error", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const unlock = await db.lockLeaseRow(ID);
			let unlockedAt = Number.POSITIVE_INFINITY;
			const unlocking = Bun.sleep(3000).then(() => {
				unlockedAt = performance.now();
				return unlock();
			});
			let flushed: unknown;
			let flushedAt = Number.NaN;
			try {
				manager.appendMessage(userTurn("flushed behind the lock"));
				flushed = await manager.flush().then(
					() => "flushed",
					(err: unknown) => err,
				);
				flushedAt = performance.now();
			} finally {
				await unlocking;
			}
			expect({
				flushed,
				afterTheUnlock: flushedAt >= unlockedAt,
				errors,
				stored: ((await db.row(file))?.content ?? "").includes("flushed behind the lock"),
				id: manager.getSessionId(),
				notices,
			}).toEqual({ flushed: "flushed", afterTheUnlock: true, errors: [], stored: true, id: ID, notices: [] });
			await manager.close();
		}, 30_000);

		it("ends its lock wait when a second store takes the session over meanwhile: the next send is refused, and the session moves as before", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			manager.appendMessage(userTurn("kept in the session"));
			await manager.flush();
			const before = await db.row(file);
			await db.ageLease(ID, STILL.expiryMs + 60_000);
			let gate: GatedClient | undefined;
			const takeover = new RegExp(`^(?:INSERT INTO|UPDATE) (?:"[^"]+"\\.)?${db.leaseTable} `);
			const next = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(client, takeover);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the next store's client was not gated");
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const warn = spyOn(logger, "warn");
			const info = spyOn(logger, "info");
			try {
				gate.close();
				const taking = next.acquireSessionClaim?.(ID, file);
				await gate.paused();
				manager.appendMessage(userTurn("refused once the session was taken"));
				const opened = await until(
					() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED),
					10_000,
				).then(
					() => true,
					() => false,
				);
				gate.open();
				const releaseNext = await taking;
				await until(() => manager.getSessionId() !== ID, 15_000);
				await manager.flush();
				const sibling = manager.getSessionFile() ?? "";
				const ends = [...warn.mock.calls, ...info.mock.calls]
					.filter(([message]) => message === LOCK_WAIT_ENDED)
					.map(([, context]) => context);
				expect({ opened, notices, errors, taken: typeof releaseNext }).toEqual({
					opened: true,
					notices: [{ reason: "open-elsewhere", from: file, to: sibling }],
					errors: [],
					taken: "function",
				});
				expect(ends).toEqual([
					expect.objectContaining({
						outcome: "failed",
						error: expect.stringContaining("held by another omp process"),
					}),
				]);
				expect((await db.row(sibling))?.content).toContain("refused once the session was taken");
				expect(await db.row(file)).toEqual(before);
				await manager.close();
				releaseNext?.();
			} finally {
				gate.open();
				warn.mockRestore();
				info.mockRestore();
			}
		}, 45_000);

		it("throws the lock wait's error from flushSync while its entries wait for a scope load inside a lock-wait window, and lands them once the lock goes", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const warn = spyOn(logger, "warn");
			const info = spyOn(logger, "info");
			try {
				const unlock = await db.lockLeaseRow(ID);
				let thrown: unknown;
				try {
					manager.appendMessage(userTurn("flushed while the lock waits"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					const isLoaded = storage.isLoaded.bind(storage);
					let unloaded = false;
					storage.isLoaded = path => {
						if (path !== file || unloaded) return isLoaded(path);
						unloaded = true;
						return false;
					};
					try {
						manager.flushSync();
					} catch (error) {
						thrown = error;
					}
				} finally {
					await unlock();
				}
				const landed = await until(
					async () => ((await db.row(file))?.content ?? "").includes("flushed while the lock waits"),
					15_000,
				).then(
					() => true,
					() => false,
				);
				const ends = [...warn.mock.calls, ...info.mock.calls]
					.filter(([message]) => message === LOCK_WAIT_ENDED)
					.map(([, context]) => context?.outcome);
				expect({
					thrown: LOCK_WAIT_ERRNOS.includes(errnoOf(thrown)),
					landed,
					ends,
					errors,
					id: manager.getSessionId(),
					notices,
				}).toEqual({ thrown: true, landed: true, ends: ["landed"], errors: [], id: ID, notices: [] });
				await manager.close();
			} finally {
				warn.mockRestore();
				info.mockRestore();
			}
		}, 45_000);

		it.skipIf(adapter !== "postgres")(
			"keeps a process whose only work left is close() alive through a lock-wait window until the entry lands",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				const seeder = await db.open({ claims: false });
				await seeder.writeText(file, transcript(ID, "before"));
				await seeder.drain();
				const signal = db.dir.join("go");
				const child = Bun.spawn([process.execPath, CLOSE_HOST, db.dsn, db.table, db.leaseTable, file, signal], {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				});
				let exited = false;
				try {
					await until(() => fs.existsSync(`${signal}.ready`), 20_000);
					const unlock = await db.lockLeaseRow(ID);
					try {
						await Bun.write(signal, "");
						await Bun.sleep(5000);
					} finally {
						await unlock();
					}
					exited = await Promise.race([child.exited.then(() => true), Bun.sleep(20_000).then(() => false)]);
				} finally {
					if (!exited) child.kill();
				}
				const output = await new Response(child.stdout).text();
				expect({
					closed: output.includes("closed"),
					stored: ((await db.row(file))?.content ?? "").includes("closed behind the lock"),
				}).toEqual({ closed: true, stored: true });
			},
			45_000,
		);

		it("resolves a close called during a 5 s lock of its lease row once the entry lands, with no error", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const warn = spyOn(logger, "warn");
			const unlock = await db.lockLeaseRow(ID);
			let unlockedAt = Number.POSITIVE_INFINITY;
			const unlocking = Bun.sleep(5000).then(() => {
				unlockedAt = performance.now();
				return unlock();
			});
			let closed: unknown;
			let closedAt = Number.NaN;
			try {
				manager.appendMessage(userTurn("closed behind the lock"));
				await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
					pollMs: 5,
				});
				closed = await manager.close().then(
					() => "closed",
					(err: unknown) => err,
				);
				closedAt = performance.now();
			} finally {
				await unlocking;
				warn.mockRestore();
			}
			expect({
				closed,
				afterTheUnlock: closedAt >= unlockedAt,
				errors,
				stored: ((await db.row(file))?.content ?? "").includes("closed behind the lock"),
			}).toEqual({ closed: "closed", afterTheUnlock: true, errors: [], stored: true });
		}, 30_000);

		it("rejects a close called while a lock of its lease row outlasts the lock-wait window with the lock wait's error, and keeps the transcript until another session's write sends it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: { expiryMs: 3000, heartbeatMs: 300 } });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager } = await resume(storage, file);
			await manager.flush();
			const warn = spyOn(logger, "warn");
			const unlock = await db.lockLeaseRow(ID);
			let closed: unknown;
			try {
				manager.appendMessage(userTurn("closed past the window"));
				await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
					pollMs: 5,
				});
				closed = await Promise.race([
					manager.close().then(
						() => "closed",
						(err: unknown) => err,
					),
					Bun.sleep(25_000).then(() => "still closing"),
				]);
			} finally {
				await unlock();
				warn.mockRestore();
			}
			expect({ closed, lockWait: holdsLockWait(closed) }).toEqual({ closed: expect.any(Error), lockWait: true });
			const held = manager.holdsTranscript();
			const other = SessionManager.create(db.dir.path(), path.dirname(file), storage, { suppressBreadcrumb: true });
			other.appendMessage(createAssistantMessage("another session's turn"));
			await other.flush();
			// A close that lands waits for the sends of every session the store refused.
			await other.close();
			expect({
				held,
				stored: occurrences((await db.row(file))?.content ?? "", "closed past the window"),
				holds: manager.holdsTranscript(),
			}).toEqual({ held: true, stored: 1, holds: false });
		}, 45_000);

		// The entry behind the refused rewrite opens the window; if the window sent that entry alone, the store would keep
		// the old text while flush() resolves and no failure is reported.
		it("stores an in-place edit whose rewrite a lock of its lease row refused, and the entry appended behind it, in one whole write once the lock goes", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const rig = await lockedEditRig(db);
			let refused: unknown;
			try {
				refused = await rig.edit();
				await rig.opened();
			} finally {
				await rig.unlock();
				vi.restoreAllMocks();
			}
			await rig.manager.flush();
			expect({
				refused: LOCK_WAIT_ERRNOS.includes(errnoOf(refused)),
				stored: await rig.stored(),
				unsaved: rig.manager.holdsUnsavedChange(),
				failure: rig.manager.getPersistenceFailure(),
				errors: rig.errors,
				writes: rig.writes,
				id: rig.manager.getSessionId(),
				notices: rig.notices,
			}).toEqual({
				refused: true,
				stored: { edited: 1, replaced: 0, appended: 1 },
				unsaved: false,
				failure: undefined,
				errors: [],
				writes: ["whole", "whole"],
				id: ID,
				notices: [],
			});
			await rig.manager.close();
		}, 45_000);

		for (const via of ["its next append", "another session's write"] as const) {
			it(`reports an in-place edit a lock of its lease row kept out for a whole window, rejects a flush meanwhile, and stores it with ${via} once the lock goes`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const rig = await lockedEditRig(db, 1000);
				let flushed: unknown;
				let sent: string[] = [];
				try {
					await rig.edit();
					await until(() => rig.errors.length > 0, 15_000);
					sent = [...rig.writes];
					flushed = await rig.manager.flush().then(
						() => "flushed",
						(err: unknown) => err,
					);
				} finally {
					await rig.unlock();
					vi.restoreAllMocks();
				}
				expect({
					errors: rig.errors.map(error => LOCK_WAIT_ERRNOS.includes(errnoOf(error))),
					flushed: LOCK_WAIT_ERRNOS.includes(errnoOf(flushed)),
					stored: await rig.stored(),
					unsaved: rig.manager.holdsUnsavedChange(),
					sent: [...new Set(sent)],
				}).toEqual({
					errors: [true],
					flushed: true,
					stored: { edited: 0, replaced: 1, appended: 0 },
					unsaved: true,
					sent: ["whole"],
				});
				if (via === "its next append") rig.manager.appendMessage(userTurn("appended after the lock"));
				else {
					const other = SessionManager.create(db.dir.path(), path.dirname(rig.file), rig.storage, {
						suppressBreadcrumb: true,
					});
					other.appendMessage(createAssistantMessage("another session's turn"));
					await other.flush();
					await other.close();
				}
				await until(() => !rig.manager.holdsUnsavedChange(), 15_000);
				expect({
					stored: await rig.stored(),
					failure: rig.manager.getPersistenceFailure(),
					id: rig.manager.getSessionId(),
				}).toEqual({ stored: { edited: 1, replaced: 0, appended: 1 }, failure: undefined, id: ID });
				await rig.manager.close();
			}, 45_000);
		}

		it("resolves a close called while an in-place edit waits behind a lock of its lease row once one whole write stored it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const rig = await lockedEditRig(db);
			let closing: Promise<unknown> | undefined;
			try {
				await rig.edit();
				await rig.opened();
				closing = rig.manager.close().then(
					() => "closed",
					(err: unknown) => err,
				);
			} finally {
				await rig.unlock();
				vi.restoreAllMocks();
			}
			expect({
				closed: await closing,
				stored: await rig.stored(),
				errors: rig.errors,
				writes: rig.writes,
			}).toEqual({
				closed: "closed",
				stored: { edited: 1, replaced: 0, appended: 1 },
				errors: [],
				writes: ["whole", "whole"],
			});
		}, 45_000);

		it("keeps an entry that raced an atomic batch a lock of its lease row kept out, and owes only that entry's append after the batch is rolled back", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const rig = await lockedEditRig(db, 1000);
			let batch: unknown;
			try {
				const appending = rejection(
					rig.manager.appendEntriesAtomically(() => rig.manager.appendMessage(userTurn("staged in the batch"))),
				);
				await until(() => rig.writes.length > 0, 10_000, { pollMs: 5 });
				rig.manager.appendMessage(userTurn("appended behind the rewrite"));
				batch = await appending;
			} finally {
				await rig.unlock();
				vi.restoreAllMocks();
			}
			const reported = rig.errors.map(error => LOCK_WAIT_ERRNOS.includes(errnoOf(error)));
			const sent = rig.writes.length;
			await rig.manager.flush();
			expect({
				batch: LOCK_WAIT_ERRNOS.includes(errnoOf(batch)),
				reported,
				stored: await rig.stored(),
				staged: occurrences((await db.row(rig.file))?.content ?? "", "staged in the batch"),
				unsaved: rig.manager.holdsUnsavedChange(),
				failure: rig.manager.getPersistenceFailure(),
				writes: rig.writes.slice(sent),
			}).toEqual({
				batch: true,
				reported: [true],
				stored: { edited: 0, replaced: 1, appended: 1 },
				staged: 0,
				unsaved: false,
				failure: undefined,
				writes: ["append"],
			});
			await rig.manager.close();
		}, 45_000);

		it("sends a refused append again as one append, and nothing more, when no change is owed that needs a whole write", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const rig = await lockedEditRig(db);
			try {
				rig.manager.appendMessage(userTurn("appended behind the lock"));
				await rig.opened();
			} finally {
				await rig.unlock();
				vi.restoreAllMocks();
			}
			await rig.manager.flush();
			await rig.manager.close();
			expect({
				stored: occurrences((await db.row(rig.file))?.content ?? "", "appended behind the lock"),
				errors: rig.errors,
				writes: rig.writes,
			}).toEqual({ stored: 1, errors: [], writes: ["append", "append"] });
		}, 45_000);

		it.skipIf(adapter !== "postgres")(
			"settles an atomic append whose preflight flush meets a lock-wait window once the lock goes while no send waits, its entries stored",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();
				const errors: Error[] = [];
				manager.onPersistenceError(error => errors.push(error));
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(ID);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let outcome: unknown;
				try {
					manager.appendMessage(userTurn("appended before the atomic batch"));
					const appending = manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						);
					// The lock goes between two sends of the open window, so only a send the window starts after
					// that can land the entries.
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					await until(async () => (await lockWaiters(db)) > 0, 10_000, { pollMs: 5 });
					await until(async () => (await lockWaiters(db)) === 0, 10_000, { pollMs: 5 });
					await unlock();
					outcome = await Promise.race([appending, Bun.sleep(20_000).then(() => "still waiting")]);
				} finally {
					await unlock();
					warn.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					stored: [
						content.includes("appended before the atomic batch"),
						content.includes("appended in the atomic batch"),
					],
					errors,
					id: manager.getSessionId(),
					notices,
				}).toEqual({ outcome: "appended", stored: [true, true], errors: [], id: ID, notices: [] });
				await manager.close();
			},
			45_000,
		);

		it("settles an atomic append called while a lock-wait window is open once the lock goes, its entries stored", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager, notices } = await resume(storage, file);
			await manager.flush();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const warn = spyOn(logger, "warn");
			const unlock = await db.lockLeaseRow(ID);
			const unlocking = Bun.sleep(3000).then(unlock);
			let outcome: unknown;
			try {
				manager.appendMessage(userTurn("appended before the atomic batch"));
				await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
					pollMs: 5,
				});
				outcome = await Promise.race([
					manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						),
					Bun.sleep(20_000).then(() => "still waiting"),
				]);
			} finally {
				await unlocking;
				warn.mockRestore();
			}
			const content = (await db.row(file))?.content ?? "";
			expect({
				outcome,
				stored: [
					content.includes("appended before the atomic batch"),
					content.includes("appended in the atomic batch"),
				],
				errors,
				id: manager.getSessionId(),
				notices,
			}).toEqual({ outcome: "appended", stored: [true, true], errors: [], id: ID, notices: [] });
			await manager.close();
		}, 45_000);

		it("rejects an atomic append whose preflight flush meets a lock that outlasts the lock-wait window with the lock wait's error when the window expires", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: { expiryMs: 3000, heartbeatMs: 300 } });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			const { manager } = await resume(storage, file);
			await manager.flush();
			const warn = spyOn(logger, "warn");
			const unlock = await db.lockLeaseRow(ID);
			let outcome: unknown;
			let openedAt = Number.NaN;
			let settledAt = Number.NaN;
			try {
				manager.appendMessage(userTurn("appended before the atomic batch"));
				const opened = until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 20_000, {
					pollMs: 5,
				}).then(
					() => {
						openedAt = performance.now();
					},
					() => undefined,
				);
				outcome = await Promise.race([
					manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						),
					Bun.sleep(25_000).then(() => "still waiting"),
				]);
				settledAt = performance.now();
				await opened;
			} finally {
				await unlock();
				warn.mockRestore();
			}
			expect({ outcome, errno: LOCK_WAIT_ERRNOS.includes(errnoOf(outcome)) }).toEqual({
				outcome: expect.any(Error),
				errno: true,
			});
			// The window is the lease expiry, 3 s from the warning that opens it; a send on its way then settles first,
			// for at most one fence wait (2 s).
			expect(settledAt - openedAt).toBeGreaterThanOrEqual(2900);
			expect(settledAt - openedAt).toBeLessThan(3000 + 2000 + 500);
		}, 45_000);

		for (const via of ["a waiting flush()", "an atomic append"] as const) {
			it.skipIf(adapter !== "postgres")(
				`settles the send on its way when the window passes, so ${via} resolves once the lock goes within that send's fence wait, the entry stored once`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const { file, manager, notices, errors, fences } = await windowRig(db);
					const warn = spyOn(logger, "warn");
					const lock = await db.lockLeaseRow(ID);
					let unlocked: Promise<void> | undefined;
					const unlock = () => (unlocked ??= lock());
					let outcome: unknown;
					try {
						manager.appendMessage(userTurn("sent once behind the lock"));
						await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
							pollMs: 5,
						});
						const openedAt = performance.now();
						fences.hold();
						const settling = (
							via === "a waiting flush()"
								? manager.flush()
								: manager.appendEntriesAtomically(() =>
										manager.appendMessage(userTurn("appended in the atomic batch")),
									)
						).then(
							() => "settled",
							(err: unknown) => err,
						);
						await fences.held();
						// The window passes with that send still on its way; the lock goes within its fence wait.
						await Bun.sleep(Math.max(0, openedAt + WINDOW_MS + 300 - performance.now()));
						await unlock();
						fences.release();
						outcome = await Promise.race([settling, Bun.sleep(15_000).then(() => "still waiting")]);
					} finally {
						fences.release();
						await unlock();
						warn.mockRestore();
					}
					const content = (await db.row(file))?.content ?? "";
					expect({
						outcome,
						sent: occurrences(content, "sent once behind the lock"),
						errors,
						id: manager.getSessionId(),
						notices,
					}).toEqual({ outcome: "settled", sent: 1, errors: [], id: ID, notices: [] });
					await manager.close();
				},
				45_000,
			);
		}

		it.skipIf(adapter !== "postgres")(
			"ends the window one fence wait past its expiry when the send on its way has not settled, so an atomic append rejects with the lock error then, and the send lands once the lock goes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { file, manager, fences } = await windowRig(db);
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(ID);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let outcome: unknown;
				let openedAt = Number.NaN;
				let settledAt = Number.NaN;
				try {
					manager.appendMessage(userTurn("sent once behind the lock"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					openedAt = performance.now();
					fences.hold();
					outcome = await Promise.race([
						manager
							.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
							.then(
								() => "appended",
								(err: unknown) => err,
							),
						Bun.sleep(15_000).then(() => "still waiting"),
					]);
					settledAt = performance.now();
				} finally {
					await unlock();
					fences.release();
					warn.mockRestore();
				}
				await manager.flush();
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					errno: LOCK_WAIT_ERRNOS.includes(errnoOf(outcome)),
					sent: occurrences(content, "sent once behind the lock"),
					batch: occurrences(content, "appended in the atomic batch"),
				}).toEqual({ outcome: expect.any(Error), errno: true, sent: 1, batch: 0 });
				// The window's 3 s, then one fence wait (2 s) for the send on its way.
				expect(settledAt - openedAt).toBeGreaterThanOrEqual(WINDOW_MS + 2000 - 100);
				expect(settledAt - openedAt).toBeLessThan(WINDOW_MS + 2000 + 600);
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"stores the pending entries and an atomic batch started in a window that a refused first publish opened, with no frontier to append past, once the lock goes inside the window",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, file, id, notices, errors } = await newSessionRig(db);
				expect((await db.leases(id)).length).toBe(1);
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(id);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let outcome: unknown;
				try {
					manager.appendMessage(userTurn("pending behind the lock"));
					manager.appendMessage(createAssistantMessage("pending answer"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					const appending = manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						);
					await Bun.sleep(1000);
					await unlock();
					outcome = await Promise.race([appending, Bun.sleep(20_000).then(() => "still waiting")]);
				} finally {
					await unlock();
					warn.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					stored: [
						occurrences(content, "pending behind the lock"),
						occurrences(content, "appended in the atomic batch"),
					],
					errors,
					id: manager.getSessionId(),
					notices,
				}).toEqual({ outcome: "appended", stored: [1, 1], errors: [], id, notices: [] });
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"keeps one send schedule while an atomic append drives the window and an outside flush() waits on it, and settles both one fence wait past the expiry: the append rejects with the lock error, the flush resolves once the send lands",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { file, manager, fences } = await windowRig(db);
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(ID);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let appended: unknown;
				let flushed: unknown;
				let openedAt = Number.NaN;
				let appendSettledAt = Number.NaN;
				let sends: number[] = [];
				try {
					manager.appendMessage(userTurn("sent once behind the lock"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					openedAt = performance.now();
					const before = fences.starts.length;
					const appending = manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						)
						.finally(() => {
							appendSettledAt = performance.now();
						});
					await Bun.sleep(100);
					const flushing = manager.flush().then(
						() => "flushed",
						(err: unknown) => err,
					);
					// The window's second send is held, so it is on its way when the window passes.
					await until(() => fences.starts.length > before, 10_000, { pollMs: 5 });
					fences.hold();
					await fences.held();
					appended = await Promise.race([appending, Bun.sleep(15_000).then(() => "still waiting")]);
					sends = fences.starts.slice(before).map(start => Math.round(start - openedAt));
					await unlock();
					fences.release();
					flushed = await Promise.race([flushing, Bun.sleep(15_000).then(() => "still waiting")]);
				} finally {
					await unlock();
					fences.release();
					warn.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					appended: LOCK_WAIT_ERRNOS.includes(errnoOf(appended)),
					flushed,
					sends: sends.length,
					sent: occurrences(content, "sent once behind the lock"),
				}).toEqual({ appended: true, flushed: "flushed", sends: 2, sent: 1 });
				// One schedule: the second send waits for the first one's fence (2 s) and the 250 ms pace.
				expect(sends[1] - sends[0]).toBeGreaterThanOrEqual(2000);
				expect(appendSettledAt - openedAt).toBeLessThan(WINDOW_MS + 2000 + 600);
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"lands an atomic batch whose own publish meets a 3 s lock of its lease row once, after the lock goes, with the session id kept",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { file, manager, notices, errors } = await windowRig(db);
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(ID);
				const unlocking = Bun.sleep(3000).then(lock);
				let outcome: unknown;
				let joined = false;
				try {
					outcome = await Promise.race([
						manager
							.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
							.then(
								() => "appended",
								(err: unknown) => err,
							),
						Bun.sleep(20_000).then(() => "still waiting"),
					]);
					joined = warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED);
				} finally {
					await unlocking;
					warn.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					joined,
					batch: occurrences(content, "appended in the atomic batch"),
					errors,
					id: manager.getSessionId(),
					notices,
				}).toEqual({ outcome: "appended", joined: true, batch: 1, errors: [], id: ID, notices: [] });
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"rejects an atomic batch whose own publish meets a lock that outlasts the window with the lock error, writing nothing and keeping the session id",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { file, manager } = await windowRig(db);
				const before = (await db.row(file))?.content;
				const lock = await db.lockLeaseRow(ID);
				let outcome: unknown;
				let content: string | undefined;
				try {
					outcome = await Promise.race([
						manager
							.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
							.then(
								() => "appended",
								(err: unknown) => err,
							),
						Bun.sleep(20_000).then(() => "still waiting"),
					]);
					content = (await db.row(file))?.content;
				} finally {
					await lock();
				}
				expect({
					outcome,
					errno: LOCK_WAIT_ERRNOS.includes(errnoOf(outcome)),
					unchanged: content === before,
					kept: manager.getEntries().some(entry => JSON.stringify(entry).includes("appended in the atomic batch")),
					id: manager.getSessionId(),
				}).toEqual({ outcome: expect.any(Error), errno: true, unchanged: true, kept: false, id: ID });
				await manager.close().catch(() => undefined);
			},
			45_000,
		);

		for (const via of ["ensureOnDisk()", "an atomic append"] as const) {
			it.skipIf(adapter !== "postgres")(
				`lands the first write ${via} makes of a new session behind a 3 s lock of its lease row once, after the lock goes, with the session id kept`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const { manager, file, id, notices, errors } = await newSessionRig(db);
					expect((await db.leases(id)).length).toBe(1);
					manager.appendMessage(userTurn("written by the first write"));
					const lock = await db.lockLeaseRow(id);
					const unlocking = Bun.sleep(3000).then(lock);
					let outcome: unknown;
					try {
						outcome = await Promise.race([
							(via === "ensureOnDisk()"
								? manager.ensureOnDisk()
								: manager.appendEntriesAtomically(() =>
										manager.appendMessage(userTurn("appended in the atomic batch")),
									)
							).then(
								() => "written",
								(err: unknown) => err,
							),
							Bun.sleep(20_000).then(() => "still waiting"),
						]);
					} finally {
						await unlocking;
					}
					const content = (await db.row(file))?.content ?? "";
					expect({
						outcome,
						written: occurrences(content, "written by the first write"),
						errors,
						id: manager.getSessionId(),
						notices,
					}).toEqual({ outcome: "written", written: 1, errors: [], id, notices: [] });
					await manager.close();
				},
				45_000,
			);

			it.skipIf(adapter !== "postgres")(
				`rejects the first write ${via} makes of a new session with the lock error behind a lock that outlasts the window, writing nothing and keeping the session id`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const { manager, file, id } = await newSessionRig(db);
					expect((await db.leases(id)).length).toBe(1);
					manager.appendMessage(userTurn("written by the first write"));
					const lock = await db.lockLeaseRow(id);
					let outcome: unknown;
					let row: unknown;
					try {
						outcome = await Promise.race([
							(via === "ensureOnDisk()"
								? manager.ensureOnDisk()
								: manager.appendEntriesAtomically(() =>
										manager.appendMessage(userTurn("appended in the atomic batch")),
									)
							).then(
								() => "written",
								(err: unknown) => err,
							),
							Bun.sleep(20_000).then(() => "still waiting"),
						]);
						row = await db.row(file);
					} finally {
						await lock();
					}
					expect({
						outcome,
						errno: LOCK_WAIT_ERRNOS.includes(errnoOf(outcome)),
						row,
						id: manager.getSessionId(),
					}).toEqual({ outcome: expect.any(Error), errno: true, row: undefined, id });
					await manager.close().catch(() => undefined);
				},
				45_000,
			);
		}

		it.skipIf(adapter !== "postgres")(
			"ends a window as failed when a send meets an error other than a lock wait, and latches that error as before",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, errors, fences } = await windowRig(db);
				const warn = spyOn(logger, "warn");
				const lock = await db.lockLeaseRow(ID);
				let flushed: unknown;
				let ended: unknown;
				try {
					manager.appendMessage(userTurn("sent behind the lock"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					// The store runs an append again on a new connection, at most three more times, when its first round
					// trip fails before an answer; the fourth failure is the send's.
					fences.failNext(new Error("refused by the test"), 4);
					flushed = await Promise.race([
						manager.flush().then(
							() => "flushed",
							(err: unknown) => err,
						),
						Bun.sleep(15_000).then(() => "still waiting"),
					]);
					ended = warn.mock.calls
						.filter(([message]) => message === LOCK_WAIT_ENDED)
						.map(([, context]) => (context as { outcome?: unknown } | undefined)?.outcome);
				} finally {
					await lock();
					warn.mockRestore();
				}
				expect({
					flushed: flushed instanceof Error,
					errors: errors.map(error => error.message),
					ended,
				}).toEqual({
					flushed: true,
					errors: ["refused by the test"],
					ended: ["failed"],
				});
				await manager.close().catch(() => undefined);
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"sends from the atomic lock's holder while the timer's send only waits for that lock, so the holder's call settles once the database lock goes, long before the window passes",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const windowMs = 8000;
				const { storage, file, manager, errors } = await windowRig(db, windowMs);
				let opened = false;
				const warn = spyOn(logger, "warn").mockImplementation((message: string) => {
					if (message === LOCK_WAIT_OPENED) opened = true;
				});
				// The holder's flush waits in its first drain after the window opens, holding the atomic lock without
				// driving, so the window's timer asks for a send meanwhile and waits for that lock.
				const drain = storage.drain.bind(storage);
				let held = false;
				storage.drain = async (target?: string) => {
					if (opened && !held) {
						held = true;
						await Bun.sleep(1000);
					}
					return drain(target);
				};
				const lock = await db.lockLeaseRow(ID);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let outcome: unknown;
				let openedAt = Number.NaN;
				let settledAt = Number.NaN;
				try {
					manager.appendMessage(userTurn("sent behind the lock"));
					const appending = manager
						.appendEntriesAtomically(() => manager.appendMessage(userTurn("appended in the atomic batch")))
						.then(
							() => "appended",
							(err: unknown) => err,
						)
						.finally(() => {
							settledAt = performance.now();
						});
					await until(() => opened, 10_000, { pollMs: 5 });
					openedAt = performance.now();
					// After the held drain, the flush's own send waits its fence (2 s); the lock goes after that.
					await Bun.sleep(3500);
					await unlock();
					outcome = await Promise.race([appending, Bun.sleep(20_000).then(() => "still waiting")]);
				} finally {
					await unlock();
					warn.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					held,
					stored: [
						occurrences(content, "sent behind the lock"),
						occurrences(content, "appended in the atomic batch"),
					],
					errors,
				}).toEqual({ outcome: "appended", held: true, stored: [1, 1], errors: [] });
				expect(settledAt - openedAt).toBeLessThan(windowMs - 2000);
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"settles a whole publish the window sent with no frontier to append past across the expiry: it lands within the settle allowance and counts as landed, with no other send while it is unconfirmed",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, file, id, notices, errors, fences } = await newSessionRig(db);
				expect((await db.leases(id)).length).toBe(1);
				const warn = spyOn(logger, "warn");
				const info = spyOn(logger, "info");
				const lock = await db.lockLeaseRow(id);
				let unlocked: Promise<void> | undefined;
				const unlock = () => (unlocked ??= lock());
				let outcome: unknown;
				let sends = Number.NaN;
				let ended: unknown;
				try {
					manager.appendMessage(userTurn("published whole once"));
					manager.appendMessage(createAssistantMessage("pending answer"));
					await until(() => warn.mock.calls.some(([message]) => message === LOCK_WAIT_OPENED), 10_000, {
						pollMs: 5,
					});
					const openedAt = performance.now();
					const before = fences.starts.length;
					fences.hold();
					const flushing = manager.flush().then(
						() => "flushed",
						(err: unknown) => err,
					);
					await fences.held();
					// The window passes with that publish unconfirmed; the lock goes within its settle allowance.
					await Bun.sleep(Math.max(0, openedAt + WINDOW_MS + 300 - performance.now()));
					sends = fences.starts.length - before;
					await unlock();
					fences.release();
					outcome = await Promise.race([flushing, Bun.sleep(15_000).then(() => "still waiting")]);
					ended = [...warn.mock.calls, ...info.mock.calls]
						.filter(([message]) => message === LOCK_WAIT_ENDED)
						.map(([, context]) => {
							const { outcome, attempts } = context as { outcome?: unknown; attempts?: unknown };
							return { outcome, attempts };
						});
				} finally {
					fences.release();
					await unlock();
					warn.mockRestore();
					info.mockRestore();
				}
				const content = (await db.row(file))?.content ?? "";
				expect({
					outcome,
					sends,
					ended,
					published: occurrences(content, "published whole once"),
					errors,
					id: manager.getSessionId(),
					notices,
				}).toEqual({
					outcome: "flushed",
					sends: 1,
					// The refused first publish, then the one send the window made.
					ended: [{ outcome: "landed", attempts: 2 }],
					published: 1,
					errors: [],
					id,
					notices: [],
				});
				await manager.close();
			},
			45_000,
		);

		it.skipIf(adapter !== "postgres")(
			"gives a send on its way at the window's end the lock bound the store's own fence sets as its settle allowance",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, manager, fences } = await windowRig(db);
				manager.appendMessage(userTurn("fenced"));
				await manager.flush();
				const bounds = new Set(
					fences.queries.flatMap(query =>
						[...query.matchAll(/lock_timeout = (\d+)/g)].map(match => Number(match[1])),
					),
				);
				// One bound, the fence's, which the store also gives the manager as the settle allowance.
				expect([...bounds]).toEqual([storage.lockWaitSettleMs]);
				await manager.close();
			},
			30_000,
		);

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
	const writeCases = [
		{ write: "optimized append", trigger: "flush", recovery: "" },
		{ write: "whole rewrite", trigger: "peer write", recovery: " and recovers when another session saves" },
		{ write: "whole rewrite", trigger: "next append", recovery: " and recovers on its next ordinary append" },
	] as const;
	for (const missingHolder of [true, false]) {
		for (const { write, trigger, recovery } of writeCases) {
			if (missingHolder && trigger === "next append") continue;
			const scenario = missingHolder ? "forks on a missing holder" : "keeps the session through a lock timeout";
			it(`${write} ${scenario}${missingHolder ? "" : recovery}`, async () => {
				await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
				const file = sessionFile(db);
				const original = "original user turn";
				const pending = "change waiting on the lease fence";
				const kept = "turn saved before the lease check";
				const fences: Array<{ form: "opening" | "standalone"; error: unknown }> = [];
				let holder: string | undefined;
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
				// The manager sends a refused append again until its lock-wait window ends, and reports it then.
				withWindow(storage);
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
					} finally {
						await unlock?.();
					}

					fences.length = 0;
					const expectedPaths = [file];
					const nextTurn = "ordinary turn after the refused rewrite";
					let atomicPaths: string[] = [];
					if (trigger === "flush") {
						await manager.flush();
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
