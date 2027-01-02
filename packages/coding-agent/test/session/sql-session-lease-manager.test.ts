/**
 * `SessionManager` on a SQL store that claims sessions: it claims a session
 * when it opens it, keeps writing through a stall of the database it cannot
 * confirm its claim through, and moves to a sibling at once when another
 * holder took the session over — unless the launcher named the session, which
 * then stops instead of writing a sibling. The sibling holds every entry,
 * those before a compaction too. On PostgreSQL a write whose lease check times out
 * keeps the session and its id, and a later write sends what it refused. The
 * exit record a session writes as it ends is logged as recorded only where the
 * store holds it. SQLite always; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SessionEntryEditConflictError,
	SessionExclusiveStopError,
	SessionManager,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	isSessionStoreOutage,
	type SessionClaimOptions,
	SessionLeaseFenceTimeoutError,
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
import { nextTurn as eventLoopTurn } from "../helpers/refusing-session-stores";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import {
	appendAsOlderBuild,
	type GatedClient,
	gatedClient,
	HELD_LEASE,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	ROW_GUARD_MS,
	ROW_LEASE_BACKENDS,
	rejection,
	reserveWrapped,
	STILL,
	TcpProxy,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";
import { generateSession, KiB, MiB } from "./resume-tail-fixture";

// These tests wait in real time on purpose: a lease expires and a heartbeat
// runs on the database clock and the store's own interval timer, which no
// fake timer reaches. The timings below keep each wait to seconds.

const ID = "01a1f100-0000-7000-8000-000000000001";
/** Short timings: a heartbeat every half second, an expiry in three. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };

/** A stored session row, as {@link LeaseDb.row} reads it. */
interface StoredRow {
	content: string;
	byteLen: number;
	title: string | null;
}

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

/** An explicit wait lets a resumed manager survive a heartbeat already sent when its holder stalled. */
async function resume(
	storage: SqlSessionStorage,
	file: string,
	claim: { waitMs?: number } = {},
): Promise<{ manager: SessionManager; notices: SessionPersistenceNotice[] }> {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.claimOpenedSession(claim);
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
 * A session of about 1.25 MiB with a compaction 300 KiB before its end, whose older bodies a resume keeps in the cold
 * store: generated through `SessionManager` on file storage under `db`'s directory, then stored in `db` as a long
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

/** The session at `file` in `db`: its id, the session its header names, its entries' ids. */
async function readWhole(db: LeaseDb, file: string): Promise<{ id: string; parentSession?: string; ids: string[] }> {
	const storage = await db.open({ claims: false });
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

		it("refuses a sealed close while another session replaces its changed file, and writes nothing into that session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = sessionFile(db);
			await storage.writeText(file, transcript(ID, "before"));
			await storage.drain();
			const { manager, notices } = await resume(storage, file);
			await appendAsOlderBuild(db, file, "older1", "the older build's turn");
			const changed = (await db.row(file))?.content ?? "";
			const replacement = transcript("01a1f100-0000-7000-8000-0000000000d6", "another session");
			const older = await db.open({ claims: false });
			const readChunks = storage.readChunks?.bind(storage);
			if (!readChunks) throw new Error("expected a store that reads in chunks");
			let replaced = false;
			const reads = vi.spyOn(storage, "readChunks").mockImplementation(async function* (
				target: string,
				...rest: unknown[]
			) {
				yield* Reflect.apply(readChunks, storage, [target, ...rest]);
				if (target !== file || replaced) return;
				replaced = true;
				await older.writeText(file, replacement);
				await older.drain();
				// The index then states the new session's size, which a later append of this one would match.
				await storage.refresh({ paths: [file] });
			});

			// A transcript longer than the changed file: the close compares the two to the file's end.
			const mine = manager.appendMessage(userTurn("mine ".repeat(changed.length)));
			manager.seal({ keepEntries: true });
			const closed = await rejection(manager.close());
			reads.mockRestore();

			expect({
				replaced,
				refused: closed instanceof Error,
				notices,
				id: manager.getSessionId(),
				inMemory: manager.getEntries().some(entry => entry.id === mine),
				left: (await db.row(file))?.content,
			}).toEqual({ replaced: true, refused: true, notices: [], id: ID, inMemory: true, left: replacement });
			manager.releaseRetainedEntries();
		});

		it(
			"releases the claim and the writer slot a switch took when the session's file is emptied between the header read and the load",
			async () => {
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
			},
			ROW_GUARD_MS,
		);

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

		it("settles a restored moved-off path, keeping both writers' turns", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			await using cleanup = new AsyncDisposableStack();
			useAgentDir(cleanup, db.dir.join("agent"));
			const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
			cleanup.defer(() => restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive));
			delete process.env.OMP_SESSION_EXCLUSIVE;
			const storage = await db.open({ lease: STILL });
			const losses: Array<() => void> = [];
			const claimSession = storage.claimSession?.bind(storage);
			if (!claimSession) throw new Error("Expected a store that claims sessions");
			const claims = spyOn(storage, "claimSession").mockImplementation(
				(id: string, file: string, options?: SessionClaimOptions) => {
					if (options?.onLost) losses.push(options.onLost);
					return claimSession(id, file, options);
				},
			);
			cleanup.defer(() => claims.mockRestore());
			const manager = SessionManager.create("/project", path.join(db.dir.path(), "sessions", "-project-"), storage);
			const errors: unknown[] = [];
			cleanup.defer(async () => {
				try {
					await manager.close();
				} catch (error) {
					errors.push(error);
				}
			});
			try {
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				await manager.ensureOnDisk();
				const question = manager.appendMessage(userTurn("question"));
				await manager.flush();
				const source = manager.getSessionFile();
				const loseLease = losses.at(-1);
				if (!source || !loseLease) throw new Error("Expected a claimed session file");
				const id = manager.getSessionId();
				const snapshot = manager.captureState();
				const beforeLoss = await db.row(source);

				loseLease();
				const sibling = manager.getSessionFile();
				if (!sibling || sibling === source) throw new Error("Expected the session to move to a sibling");
				await storage.confirmWrites(sibling);
				expect(await db.row(source)).toEqual(beforeLoss);
				expect(manager.getSessionId()).not.toBe(id);
				const siblingRow = await db.row(sibling);
				expect(
					siblingRow && parseSessionContent(siblingRow.content).entries.filter(entry => entry.id === question),
				).toMatchObject([{ type: "message", id: question, message: { role: "user", content: "question" } }]);

				const other = await SessionManager.open(source, path.dirname(source), await db.open({ lease: STILL }));
				const theirTurn = other.appendMessage(userTurn("theirs"));
				await other.close();

				const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
				let atomicPublishes = 0;
				storage.writeLinesAtomic = async (file, lines, options) => {
					if (++atomicPublishes > 4) throw new Error("The session kept publishing a refused write");
					await writeLinesAtomic(file, lines, options);
				};

				manager.restoreState(snapshot);
				const ourTurn = manager.appendMessage(userTurn("ours, after the restore"));
				const flushed = await manager.flush().then(
					() => "settled",
					(error: unknown) => String(error),
				);
				const row = await db.row(source);
				const stored = row ? parseSessionContent(row.content).entries : [];
				expect({
					flushed,
					bounded: atomicPublishes <= 4,
					sessionFile: manager.getSessionFile(),
					sessionId: manager.getSessionId(),
					notices,
					turns: [question, theirTurn, ourTurn].map(turn =>
						stored.flatMap(entry =>
							entry.id === turn && entry.type === "message" && entry.message.role === "user"
								? [entry.message.content]
								: [],
						),
					),
				}).toEqual({
					flushed: "settled",
					bounded: true,
					sessionFile: source,
					sessionId: id,
					notices: [{ reason: "open-elsewhere", from: source, to: sibling }],
					turns: [["question"], ["theirs"], ["ours, after the restore"]],
				});
			} catch (error) {
				errors.push(error);
			}
			await cleanup.disposeAsync();
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, "Restored session body and cleanup failed");
		}, 60_000);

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
			(turn.message as UserMessage).content = "pruned before the rewrite";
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
		// rewrite lands: it waits for the session's next append, flush or close, and a crash before then loses it. The row
		// checks when the entry becomes visible in the database, and simulates no crash: it reads the transcript through
		// the fixture's admin client, a connection apart from the store's, which sees each committed transaction whether
		// or not the commit waited for fsync. So SQLite keeps the fixture's synchronous OFF. With FULL, each commit's
		// fsync holds the JavaScript thread, so a slow disk can make the row time out and can delay the rows after it
		// (see openTestSqlClient).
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
			// In a correct run, the rename waits for its fallback rewrite, which the gate holds. If the rename settles
			// first, the row fails at once with the rename's outcome, instead of waiting for a pause that cannot come.
			const settled = rename.then(early => ({ early }));
			try {
				const first = await Promise.race([closed.promise.then(() => gate.paused()).then(() => undefined), settled]);
				if (first) {
					throw new Error(
						`the rename settled (${JSON.stringify(first.early)}) before the gate held its fallback rewrite's size check`,
					);
				}
				manager.appendMessage(userTurn("recorded during the rename"));
			} finally {
				// A row that fails here leaves no transaction waiting at the gate.
				gate.open();
			}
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

		it("moves a second manager to a sibling that holds every entry of a compacted session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = await storeCompactedSession(db);
			const first = await resume(storage, file);
			first.manager.appendMessage(userTurn("from the first"));
			await first.manager.flush();
			const before = await db.row(file);
			const atOpen = await readWhole(db, file);
			const second = await resume(storage, file);
			await second.manager.claimOpenedSession();
			const sibling = second.manager.getSessionFile() ?? "";
			expect(second.notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
			const appended = second.manager.appendMessage(userTurn("from the second"));
			await second.manager.flush();

			expect(await readWhole(db, sibling)).toEqual({
				id: second.manager.getSessionId(),
				parentSession: atOpen.id,
				ids: [...atOpen.ids, appended],
			});
			expect(await db.row(file)).toEqual(before);
			await first.manager.close();
			await second.manager.close();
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

		it(
			"moves off at once when the stall let another holder take the session, writing its paused entry there",
			async () => {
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
					await db.ageLease(ID, SHORT.expiryMs + 60_000);
					const next = await db.open({ lease: SHORT });
					// A heartbeat sent before the proxy froze may land after aging; the claimant must wait for that lease too.
					const releaseNext = await next.acquireSessionClaim?.(ID, file, { waitMs: ROW_GUARD_MS });
					expect(releaseNext).toBeFunction();
					manager.appendMessage(userTurn("paused by the stall"));
					proxy.thaw();
					await until(() => manager.getSessionId() !== ID, ROW_GUARD_MS);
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
			},
			ROW_GUARD_MS,
		);

		it(
			"moves off without a write as soon as a heartbeat finds another holder",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: SHORT });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "before"));
				const { manager, notices } = await resume(storage, file);
				await manager.flush();
				const before = await db.row(file);

				await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
				await until(() => manager.getSessionId() !== ID, ROW_GUARD_MS);

				expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: manager.getSessionFile() ?? "" }]);
				expect(await db.row(file)).toEqual(before);
				await manager.close();
			},
			ROW_GUARD_MS,
		);

		it(
			"counts its lease row gone after a stall as lost: it moves off, and X holds the other holder's turns",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const proxy = TcpProxy.for(url ?? "");
				try {
					const storage = await db.open({ dsn: proxy.urlFor(url ?? ""), lease: SHORT });
					const file = sessionFile(db);
					await storage.writeText(file, transcript(ID, "before"));
					const { manager, notices } = await resume(storage, file);
					await manager.flush();

					// Aging drives database expiry; B can then resume X while A remains stalled.
					proxy.freeze();
					await db.ageLease(ID, SHORT.expiryMs + 60_000);
					manager.appendMessage(userTurn("A's entry from the pause"));
					// A heartbeat sent before the proxy froze may land after aging; B must wait for that lease too.
					const b = await resume(await db.open({ lease: SHORT }), file, { waitMs: ROW_GUARD_MS });
					expect(b.manager.getSessionId()).toBe(ID);
					b.manager.appendMessage(userTurn("B's first turn"));
					b.manager.appendMessage(userTurn("B's second turn"));
					await b.manager.close();
					expect(await db.leases(ID)).toEqual([]);
					proxy.thaw();
					await until(() => manager.getSessionId() !== ID, ROW_GUARD_MS);
					await manager.flush();

					const sibling = manager.getSessionFile() ?? "";
					expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
					expect((await db.row(sibling))?.content).toContain("A's entry from the pause");
					// X's next load must include B's turns, not A's paused entry.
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
			},
			ROW_GUARD_MS,
		);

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

		it(
			"writes an entry the fence refused in a sibling, and nothing more in the session taken over",
			async () => {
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
				await until(() => manager.getSessionId() !== ID, ROW_GUARD_MS);
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
				const moved = (await db.row(sibling))?.content ?? "";
				expect([moved.includes("kept in the session"), moved.includes("refused by the fence")]).toEqual([
					true,
					true,
				]);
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
			},
			ROW_GUARD_MS,
		);

		it("writes an entry the fence refused in a sibling that holds every entry of a compacted session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const file = await storeCompactedSession(db);
			const atOpen = await readWhole(db, file);
			const { manager, notices } = await resume(storage, file);
			const kept = manager.appendMessage(userTurn("kept in the session"));
			await manager.flush();
			const before = await db.row(file);
			await db.ageLease(atOpen.id, STILL.expiryMs + 60_000);
			const releaseNext = await (await db.open({ lease: STILL })).acquireSessionClaim?.(atOpen.id, file);
			expect(releaseNext).toBeFunction();

			const refused = manager.appendMessage(userTurn("refused by the fence"));
			await until(() => manager.getSessionId() !== atOpen.id);
			await manager.flush();

			const sibling = manager.getSessionFile() ?? "";
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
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

		it(
			"keeps reporting the session it had while a switch waits for another holder's lease",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: HELD_LEASE });
				const file = sessionFile(db);
				await storage.writeText(file, transcript(ID, "held elsewhere"));
				await storage.drain();
				const holder = await db.open({ lease: HELD_LEASE });
				const releaseHolder = await holder.acquireSessionClaim?.(ID, file);
				expect(releaseHolder).toBeFunction();
				const manager = SessionManager.create(db.dir.path(), path.dirname(file), storage);
				const before = manager.getSessionId();
				// Release only after a listener has read the id during the claim's actual wait, before the switch can take X.
				const seen = new Set<string>();
				let waiting = false;
				let released = false;
				let aged: Promise<void> | undefined;
				const listener = setInterval(() => {
					if (released) return;
					seen.add(manager.getSessionId());
					if (!waiting) return;
					released = true;
					releaseHolder?.();
					// A release delete gives up after 2 s. Aging also handles a row that delete left behind; on a deleted
					// row it does nothing, and a row the switch already took has no other claimant to lose it to.
					aged = db.ageLease(ID, HELD_LEASE.expiryMs + 60_000);
					aged.catch(() => undefined);
				}, 20);
				await manager.setSessionFile(file, {
					claim: {
						waitMs: ROW_GUARD_MS,
						onWait: () => {
							waiting = true;
						},
					},
				});
				clearInterval(listener);
				await aged;
				const duringWait = [...seen];

				expect({ released, duringWait, after: manager.getSessionId() === ID }).toEqual({
					released: true,
					duringWait: [before],
					after: true,
				});
				await manager.close();
			},
			ROW_GUARD_MS,
		);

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

/**
 * Session {@link ID} resumed in a store of `db` with one more turn saved: the stored row then, and `edit`,
 * which sets its first user turn's text in place, as a maintenance pass edits a stored entry.
 */
async function resumedWithSavedTurn(db: LeaseDb, lease = STILL) {
	const storage = await db.open({ lease });
	const file = sessionFile(db);
	await storage.writeText(file, transcript(ID, "original user turn"));
	await storage.drain();
	const { manager, notices } = await resume(storage, file);
	manager.appendMessage(userTurn("turn saved before the lease check"));
	await manager.flush();
	const before = await db.row(file);
	const turn = manager.getEntries().find(entry => entry.id === "m1");
	if (!before || turn?.type !== "message" || turn.message.role !== "user") {
		throw new Error("Expected the stored transcript and its first user turn");
	}
	const message = turn.message;
	const edit = (text: string): void => {
		(message as UserMessage).content = text;
	};
	return { storage, file, manager, notices, before, edit };
}

describe.skipIf(!postgresLeaseUrl)("PostgreSQL lease fence", () => {
	it("keeps a turn when a delayed confirmation arrives after a second lapse admitted an older writer", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const confirmationCommitted = Promise.withResolvers<void>();
		const deliverConfirmation = Promise.withResolvers<void>();
		let blockHeartbeats = false;
		let delayConfirmation = false;
		let heartbeatCommits = 0;
		const storage = await db.open({
			lease: SHORT,
			wrap: client => {
				const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
					let confirming = false;
					return {
						async unsafe(query, values) {
							const heartbeat = query.includes(" SET heartbeat_at = ");
							if (heartbeat && blockHeartbeats) {
								throw Object.assign(new Error("Heartbeat disconnected"), {
									code: "ERR_POSTGRES_CONNECTION_CLOSED",
								});
							}
							if (delayConfirmation && query.includes("pg_try_advisory_xact_lock(")) confirming = true;
							const result = await connection.unsafe(query, values);
							if (heartbeat) heartbeatCommits++;
							if (query === "COMMIT" && confirming && delayConfirmation) {
								delayConfirmation = false;
								blockHeartbeats = true;
								confirmationCommitted.resolve();
								await deliverConfirmation.promise;
							}
							return result;
						},
					};
				};
				return {
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(connection => callback(watch(connection))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, watch),
				};
			},
		});
		const file = sessionFile(db);
		await storage.writeText(file, transcript(ID, "original user turn"));
		const { manager, notices } = await resume(storage, file);
		let gate!: GatedClient;
		const older = await db.open({
			lease: { ...SHORT, heartbeatMs: 1 },
			wrap: client => {
				gate = gatedClient(
					client,
					new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `),
				);
				return gate.client;
			},
		});
		const pending = "turn awaiting the delayed confirmation";
		const olderTurn = "turn saved by the older writer";
		let olderWrite: Promise<unknown> = Promise.resolve();
		try {
			blockHeartbeats = true;
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > SHORT.expiryMs, 10_000, {
				what: "the lease row to expire before confirmation",
			});
			delayConfirmation = true;
			blockHeartbeats = false;
			manager.appendMessage(userTurn(pending));
			await confirmationCommitted.promise;
			const firstWrite = storage.confirmWrites(file).then(
				() => undefined,
				(error: unknown) => error,
			);
			await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > SHORT.expiryMs, 10_000, {
				what: "the lease row to expire while the confirmation answer waits",
			});
			const beforeOlder = (await db.row(file))?.content ?? "";
			const olderEntry = JSON.stringify({
				type: "message",
				id: "older1",
				parentId: "m1",
				timestamp: "2026-11-17T00:00:09.000Z",
				message: userTurn(olderTurn),
			});
			gate.close();
			olderWrite = older.writeText(file, `${beforeOlder}${olderEntry}\n`).then(
				() => undefined,
				(error: unknown) => error,
			);
			await gate.paused();
			const beatsBefore = heartbeatCommits;
			blockHeartbeats = false;
			await until(() => heartbeatCommits > beatsBefore, 5000, { what: "a heartbeat to refresh the expired lease" });
			await eventLoopTurn();
			deliverConfirmation.resolve();
			const firstOutcome = await firstWrite;
			const whileOlderPaused = (await db.row(file))?.content;
			gate.open();
			const olderOutcome = await olderWrite;
			await manager.flush();
			const stored = (await db.row(file))?.content ?? "";
			expect({
				firstWriteRefused: isSessionStoreOutage(firstOutcome),
				whileOlderPaused,
				olderOutcome,
				pending: stored.split(pending).length - 1,
				olderTurn: stored.split(olderTurn).length - 1,
				id: manager.getSessionId(),
				notices,
				paths: await db.paths(),
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({
				firstWriteRefused: true,
				whileOlderPaused: transcript(ID, "original user turn"),
				olderOutcome: undefined,
				pending: 1,
				olderTurn: 1,
				id: ID,
				notices: [],
				paths: [file],
				lost: false,
			});
		} finally {
			deliverConfirmation.resolve();
			blockHeartbeats = false;
			gate.open();
			await olderWrite;
			await manager.close().catch(() => undefined);
		}
	}, 40_000);

	const repeatedCloses = [
		{ peer: "none", outcome: "saves the edit and releases the lease" },
		{ peer: "after unlock", outcome: "preserves another writer's same-length edit" },
		{
			peer: "before the first close",
			outcome: "preserves a same-length edit another writer made before the first close",
		},
		{
			peer: "after an unread hold",
			outcome: "preserves another writer's same-length edit when the first close could not read the store",
		},
		{
			peer: "between overlapping closes",
			outcome:
				"preserves another writer's same-length edit when an earlier close's read ends after a later close's hold",
		},
	] as const;
	for (const { peer, outcome } of repeatedCloses) {
		it(`on repeated close after a lease timeout, ${outcome}`, async () => {
			await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
			const file = sessionFile(db);
			const original = "original user turn";
			const external = "external user turn";
			const pending = "whole-transcript edit waiting for close";
			const storage = await db.open({ lease: SHORT });
			await storage.writeText(file, transcript(ID, original));
			await storage.drain();
			const { manager } = await resume(storage, file);
			const read = storage.readChunks;
			let failReads = false;
			let pauseNextRead: PromiseWithResolvers<void> | undefined;
			let readPaused = false;
			const reads = spyOn(storage, "readChunks").mockImplementation(((
				target: string,
				fromByte: number,
				view: "stored",
				maxBytes?: number,
			) => {
				if (target !== file || view !== "stored") return read.call(storage, target, fromByte, view, maxBytes);
				if (failReads) throw new Error("Expected the stored transcript to stay unread");
				const gate = pauseNextRead;
				if (!gate) return read.call(storage, target, fromByte, view, maxBytes);
				pauseNextRead = undefined;
				return (async function* () {
					readPaused = true;
					await gate.promise;
					yield* read.call(storage, target, fromByte, view, maxBytes);
				})();
			}) as unknown as typeof read);
			const overlapGate = Promise.withResolvers<void>();
			try {
				manager.appendMessage(userTurn("confirmed before the lease row was locked"));
				await manager.flush();
				const before = await db.row(file);
				if (!before) throw new Error("Expected the stored transcript");
				const turn = manager.getEntries().find(entry => entry.id === "m1");
				if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the original turn");
				(turn.message as UserMessage).content = pending;
				const older = await db.open({ claims: false });
				let changed: StoredRow | undefined;
				const peerEdits = async (): Promise<StoredRow | undefined> => {
					await older.writeText(file, before.content.replace(original, external));
					await older.drain();
					const row = await db.row(file);
					expect({ edited: row?.content.includes(external), byteLen: row?.byteLen }).toEqual({
						edited: true,
						byteLen: before.byteLen,
					});
					return row;
				};
				const unlock = await db.lockLeaseRow(ID);
				try {
					const refusal = await manager.rewriteEntries().catch((error: unknown) => error);
					expect(refusal).toBeInstanceOf(SessionLeaseFenceTimeoutError);
					if (peer === "before the first close") changed = await peerEdits();
					manager.seal();
					if (peer === "between overlapping closes") {
						pauseNextRead = overlapGate;
						const first = manager.close().catch((error: unknown) => error);
						await until(() => readPaused, 20_000, { what: "the first close to read the stored transcript" });
						await expect(manager.close()).rejects.toThrow();
						expect(manager.holdsTranscript()).toBe(true);
						changed = await peerEdits();
						overlapGate.resolve();
						expect(await first).toBeInstanceOf(Error);
					} else {
						failReads = peer === "after an unread hold";
						await expect(manager.close()).rejects.toThrow();
						failReads = false;
					}
					expect(manager.holdsTranscript()).toBe(true);
					expect(await db.row(file)).toEqual(changed ?? before);
				} finally {
					failReads = false;
					overlapGate.resolve();
					await unlock();
				}

				if (peer === "after unlock" || peer === "after an unread hold") changed = await peerEdits();
				if (changed) {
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
				overlapGate.resolve();
				reads.mockRestore();
				manager.releaseRetainedEntries();
				await manager.close().catch(() => undefined);
			}
		}, 45_000);
	}

	for (const closes of [false, true]) {
		const when = closes ? "on the first close after unlock" : "while the session is idle after unlock";
		it(`whole rewrite refused by a lock timeout keeps another writer's same-length edit ${when}`, async () => {
			await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
			const { file, manager, before, edit } = await resumedWithSavedTurn(db);
			const pending = "change waiting on the lease fence";
			const external = "external user turn";
			const reported: Error[] = [];
			manager.onPersistenceError(error => reported.push(error));
			const conflictReported = () => reported.some(error => error instanceof SessionEntryEditConflictError);
			try {
				const unlock = await db.lockLeaseRow(ID);
				try {
					edit(pending);
					expect(await rejection(manager.rewriteEntries())).toBeInstanceOf(SessionLeaseFenceTimeoutError);
					const older = await db.open({ claims: false });
					await older.writeText(file, before.content.replace("original user turn", external));
					await older.drain();
					const changed = await db.row(file);
					expect({ edited: changed?.content.includes(external), byteLen: changed?.byteLen }).toEqual({
						edited: true,
						byteLen: before.byteLen,
					});
				} finally {
					await unlock();
				}
				let rejected = false;
				if (closes) {
					manager.seal();
					rejected = (await manager.close().catch((error: unknown) => error)) instanceof Error;
				} else {
					await until(
						async () => conflictReported() || ((await db.row(file))?.content.includes(pending) ?? false),
						15_000,
						{ what: "the idle retry to report the refused edit or store it" },
					);
				}
				const stored = (await db.row(file))?.content ?? "";
				expect({
					kept: stored.includes(external),
					overwritten: stored.includes(pending),
					rejected,
					conflictReported: conflictReported(),
				}).toEqual({ kept: true, overwritten: false, rejected: closes, conflictReported: !closes });
			} finally {
				await manager.close().catch(() => undefined);
			}
		}, 30_000);
	}

	const writeCases = [
		{ write: "append", trigger: "flush", recovery: "" },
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
					lease: (write === "append" || trigger === "refused close") && !missingHolder ? SHORT : STILL,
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
					// An append sends its fence in its opening query; every other write sends it as a statement of its own.
					const form = write === "append" ? "opening" : "standalone";
					const persist = write === "append" ? manager.flush.bind(manager) : manager.rewriteEntries.bind(manager);

					if (missingHolder) {
						await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1 AND holder = @2`, [ID, holder]);
						expect(await db.leases(ID)).toEqual([]);
					}
					const unlock = missingHolder ? undefined : await db.lockLeaseRow(ID);
					try {
						if (write === "append") {
							manager.appendMessage(userTurn(pending));
						} else {
							const turn = manager.getEntries().find(entry => entry.id === "m1");
							if (turn?.type !== "message" || turn.message.role !== "user") {
								throw new Error("Expected the original user turn");
							}
							(turn.message as UserMessage).content = pending;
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
						const reported: Error[] = [];
						manager.onPersistenceError(error => reported.push(error));
						disconnectOnFence = true;
						await until(() => !disconnectOnFence, 6_000, { what: "the idle rewrite to reach the lease fence" });
						disconnectRetry.resolve();
						await until(
							() =>
								reported.some(
									error => isSessionStoreOutage(error) && !(error instanceof SessionLeaseFenceTimeoutError),
								),
							10_000,
							{ what: "the idle retry's disconnect to be reported" },
						);
						const retryError = fences.shift()?.error;
						expect(isSessionStoreOutage(retryError)).toBe(true);
						expect(retryError).not.toBeInstanceOf(SessionLeaseFenceTimeoutError);
						expect(await db.row(file)).toEqual(before);
						manager.seal();
						await manager.close();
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
					// The next ordinary append lands its own entry first, its fence in its opening query; the whole
					// rewrite it then queues checks the lease again with a fence of its own.
					const firstFence = trigger === "next append" ? "opening" : form;
					expect({ copies: stored.split(pending).length - 1, fence: fences[0] }).toEqual({
						copies: 1,
						fence: { form: firstFence, error: undefined },
					});
					if (trigger === "next append") {
						expect(atomicPaths).toEqual([file]);
						expect(stored.split(nextTurn)).toHaveLength(2);
					}
					expect(stored).toContain(kept);
					expect(stored.includes(original)).toBe(write === "append");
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

	// If this regresses, a takeover that lands while a refused rewrite waits gets the old holder's write.
	it("whole rewrite refused by a lock timeout moves to a sibling when another holder takes the session before the retry", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const { file, manager, notices, before, edit } = await resumedWithSavedTurn(db);
		const pending = "change waiting on the lease fence";
		const nextTurn = "turn that meets the new holder";
		try {
			let takeover: Promise<unknown> | undefined;
			const unlock = await db.lockLeaseRow(ID);
			try {
				edit(pending);
				const refusal = await rejection(manager.rewriteEntries());
				expect({
					outage: isSessionStoreOutage(refusal),
					id: manager.getSessionId(),
					notices: [...notices],
					paths: await db.paths(),
				}).toEqual({ outage: true, id: ID, notices: [], paths: [file] });
				expect(refusal).toMatchObject({ cause: { errno: "55P03" } });
				// Another process takes the session over; its update waits for the lock held here.
				takeover = db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, ["another holder", ID]);
			} finally {
				await unlock();
			}
			await takeover;
			manager.appendMessage(userTurn(nextTurn));
			await until(() => manager.getSessionId() !== ID, 10_000, { what: "the move to a sibling" });
			await manager.flush();
			const sibling = manager.getSessionFile() ?? "";
			const moved = (await db.row(sibling))?.content ?? "";
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
			expect(await db.row(file)).toEqual(before);
			expect({ pending: moved.split(pending).length - 1, nextTurn: moved.split(nextTurn).length - 1 }).toEqual({
				pending: 1,
				nextTurn: 1,
			});
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	// If this regresses, a flush says that a turn is saved while nothing stores it, and an exit then loses it.
	it("flush waits for the sibling of a session taken over meanwhile, on a store that has not loaded the sibling's key", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const storage = await db.open({ lease: STILL, load: false });
		const file = sessionFile(db);
		await storage.writeText(file, transcript(ID, "original user turn"));
		const { manager, notices } = await resume(storage, file);
		const nextTurn = "turn that meets the new holder";
		const loading = Promise.withResolvers<void>();
		const resumeLoad = Promise.withResolvers<void>();
		const load = storage.load.bind(storage);
		const loads = spyOn(storage, "load").mockImplementation(async scope => {
			loading.resolve();
			await resumeLoad.promise;
			await load(scope);
		});
		try {
			await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, ["another holder", ID]);
			manager.appendMessage(userTurn(nextTurn));
			let flushed = false;
			const flushing = manager.flush().then(() => {
				flushed = true;
			});
			await loading.promise;
			await Promise.race([flushing, Bun.sleep(1000)]);
			const flushedEarly = flushed;
			resumeLoad.resolve();
			await flushing;
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushedEarly,
				unsaved: manager.holdsUnsavedChange(),
				notices,
				stored: ((await db.row(sibling))?.content ?? "").split(nextTurn).length - 1,
			}).toEqual({
				flushedEarly: false,
				unsaved: false,
				notices: [{ reason: "open-elsewhere", from: file, to: sibling }],
				stored: 1,
			});
		} finally {
			resumeLoad.resolve();
			loads.mockRestore();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	// If this regresses, Ctrl+C's synchronous flush reports a failure instead of appending the turn.
	it("appends a turn in flushSync while a rewrite refused by a lock timeout is owed", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		// The flush below waits one lease expiry for the lock.
		const { file, manager, edit } = await resumedWithSavedTurn(db, SHORT);
		const pending = "change waiting on the lease fence";
		const nextTurn = "turn flushed synchronously";
		try {
			const unlock = await db.lockLeaseRow(ID);
			try {
				edit(pending);
				const refusal = await rejection(manager.rewriteEntries());
				expect({ outage: isSessionStoreOutage(refusal), id: manager.getSessionId() }).toEqual({
					outage: true,
					id: ID,
				});
				expect(refusal).toMatchObject({ cause: { errno: "55P03" } });
				// The turn's append and the rewrite it queues meet the lock too, so the turn waits unsaved and no
				// rewrite is pending when flushSync runs.
				manager.appendMessage(userTurn(nextTurn));
				await expect(manager.flush()).rejects.toMatchObject({ cause: { errno: "55P03" } });
			} finally {
				await unlock();
			}
			let thrown: unknown;
			try {
				manager.flushSync();
			} catch (error) {
				thrown = error;
			}
			await manager.flush();
			const stored = (await db.row(file))?.content ?? "";
			expect({
				thrown,
				pending: stored.split(pending).length - 1,
				nextTurn: stored.split(nextTurn).length - 1,
				id: manager.getSessionId(),
			}).toEqual({ thrown: undefined, pending: 1, nextTurn: 1, id: ID });
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 60_000);

	// If this regresses, a write of another session rewrites a session after its manager closed and gave its claim up.
	it("leaves the store's retry queue once its close lands, so another session's write does not rewrite it", async () => {
		await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
		const { storage, file, manager, edit } = await resumedWithSavedTurn(db);
		const pending = "change waiting on the lease fence";
		let refusal: unknown;
		const unlock = await db.lockLeaseRow(ID);
		try {
			edit(pending);
			refusal = await rejection(manager.rewriteEntries());
		} finally {
			await unlock();
		}
		await manager.close();
		const closed = await db.row(file);
		const other = SessionManager.create(db.dir.path(), path.dirname(file), storage, { suppressBreadcrumb: true });
		try {
			other.appendMessage(createAssistantMessage("another session's saved turn"));
			await other.flush();
		} finally {
			// Its close sends every session the store still counts as refused.
			await other.close();
		}
		const otherFile = other.getSessionFile();
		if (!otherFile || otherFile === file) throw new Error("Expected another session's own transcript");
		expect(refusal).toMatchObject({ cause: { errno: "55P03" } });
		expect({
			paths: await db.paths(),
			row: await db.row(file),
			edited: closed?.content.includes(pending),
		}).toEqual({ paths: [file, otherFile].sort(), row: closed, edited: true });
	}, 30_000);

	// If this regresses, a session left while its queued rewrite waits on a conflict recovery has that recovery
	// run against the successor's file, and the outgoing session never gets the edit or the older build's turn.
	for (const leave of ["newSession", "fork"] as const) {
		it(`${leave} keeps the outgoing session until its queued rewrite's conflict recovery has settled`, async () => {
			await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
			const { storage, file, manager, edit } = await resumedWithSavedTurn(db, SHORT);
			const pending = "change waiting on the lease fence";
			const appended = "turn whose rewrite meets an older build";
			const olderTurn = "the older build's turn";
			let parked = false;
			const resumeRecovery = Promise.withResolvers<void>();
			let parkRecovery = false;
			let olderBuildAppends = false;
			const events: string[] = [];
			const refresh = storage.refresh.bind(storage);
			const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
			// The recovery of the queued rewrite's conflict reloads the store's index before it reads the file again.
			const refreshes = spyOn(storage, "refresh").mockImplementation(async () => {
				if (parkRecovery) {
					parkRecovery = false;
					events.push("recovery parked");
					parked = true;
					await resumeRecovery.promise;
				}
				await refresh();
			});
			// Once armed, an older build appends right before the next whole rewrite publishes, so the store refuses it.
			const rewrites = spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
				if (!olderBuildAppends || target !== file) return writeLinesAtomic(target, lines, options);
				olderBuildAppends = false;
				await appendAsOlderBuild(db, file, "older1", olderTurn);
				parkRecovery = true;
				try {
					await writeLinesAtomic(target, lines, options);
					events.push("queued rewrite published");
				} catch (error) {
					events.push(
						error instanceof SessionWriteConflictError ? "queued rewrite refused" : "queued rewrite failed",
					);
					throw error;
				}
			});
			try {
				const reported: Error[] = [];
				manager.onPersistenceError(error => reported.push(error));
				const unlock = await db.lockLeaseRow(ID);
				try {
					edit(pending);
					expect(await rejection(manager.rewriteEntries())).toMatchObject({ cause: { errno: "55P03" } });
					await until(() => reported.length > 0, 15_000, { what: "the refused rewrite's retries to end" });
				} finally {
					await unlock();
				}
				// The turn's own append lands first; the whole rewrite it queues then meets the older build's turn.
				olderBuildAppends = true;
				manager.appendMessage(userTurn(appended));
				await until(() => parked, 15_000, { what: "the queued rewrite's conflict recovery to start" });
				const atPark = (await db.row(file))?.content ?? "";

				const left = leave === "newSession" ? manager.newSession() : manager.fork();
				// Nothing between the drain and the identity change waits on I/O, so without the wait for the queued
				// rewrite the identity has changed within these turns.
				for (let turn = 0; turn < 3; turn++) await eventLoopTurn();
				const duringRecovery = manager.getSessionId();
				resumeRecovery.resolve();
				await left;
				const stored = (await db.row(file))?.content ?? "";
				expect({
					events,
					atPark: [pending, appended, olderTurn].map(text => atPark.split(text).length - 1),
					duringRecovery,
					left: manager.getSessionId() !== ID && manager.getSessionFile() !== file,
					copies: [pending, appended, olderTurn].map(text => stored.split(text).length - 1),
				}).toEqual({
					events: ["queued rewrite refused", "recovery parked"],
					atPark: [0, 1, 1],
					duringRecovery: ID,
					left: true,
					copies: [1, 1, 1],
				});
			} finally {
				resumeRecovery.resolve();
				refreshes.mockRestore();
				rewrites.mockRestore();
				await manager.close().catch(() => undefined);
			}
		}, 30_000);
	}

	// If this regresses, the manager takes the next session's identity while the move that another holder's takeover
	// started is still being written.
	for (const leave of ["newSession", "fork"] as const) {
		it(`${leave} keeps the outgoing session until the sibling that a takeover moves it to is stored whole`, async () => {
			await using db = await openLeaseDb("postgres", postgresLeaseUrl ?? "");
			const file = await storeCompactedSession(db);
			const atOpen = await readWhole(db, file);
			const parked = Promise.withResolvers<string>();
			const resumeWrite = Promise.withResolvers<void>();
			let takenOver = false;
			const storage = await db.open({
				lease: STILL,
				wrap: client =>
					recordingClient(client, [], {
						recording: () => false,
						// The first statement that stores a transcript beside the session's own is the sibling's.
						before: (sql, values) => {
							if (!takenOver || !/\bINSERT INTO\b/.test(sql)) return undefined;
							const target = values.find(
								(value): value is string =>
									typeof value === "string" && value.endsWith(".jsonl") && value !== file,
							);
							if (!target) return undefined;
							parked.resolve(target);
							return resumeWrite.promise;
						},
					}),
			});
			const { manager, notices } = await resume(storage, file);
			const kept = manager.appendMessage(userTurn("kept in the session"));
			await manager.flush();
			await db.ageLease(atOpen.id, STILL.expiryMs + 60_000);
			const releaseNext = await (await db.open({ lease: STILL })).acquireSessionClaim?.(atOpen.id, file);
			expect(releaseNext).toBeFunction();
			takenOver = true;
			try {
				const refused = manager.appendMessage(userTurn("refused by the fence"));
				const sibling = await parked.promise;
				const leftFile = () => ![file, sibling].includes(manager.getSessionFile() ?? file);
				const leaving = leave === "newSession" ? manager.newSession() : manager.fork();
				// Nothing between the drain and the identity change waits on I/O, so without the wait for the sibling
				// the session has been left by the end of this read.
				const whileWriting = { stored: (await db.row(sibling)) !== undefined, left: leftFile() };
				resumeWrite.resolve();
				await leaving;
				await manager.flush();
				expect({
					whileWriting,
					notices,
					sibling: await readWhole(db, sibling),
					original: (await readWhole(db, file)).ids,
					left: leftFile(),
				}).toEqual({
					whileWriting: { stored: false, left: false },
					notices: [{ reason: "open-elsewhere", from: file, to: sibling }],
					sibling: { id: expect.any(String), parentSession: atOpen.id, ids: [...atOpen.ids, kept, refused] },
					original: [...atOpen.ids, kept],
					left: true,
				});
			} finally {
				resumeWrite.resolve();
				await manager.close().catch(() => undefined);
				releaseNext?.();
			}
		}, 60_000);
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
